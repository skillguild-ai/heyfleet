// Key rotation for one identity (spec identity-and-friends "New
// keys keep the same inbox", harness-plugins "Setup and doctor"; docs/design.md
// "On each machine" and "Friend states").
//
// `heyfleet rotate --harness <h>` may be run by an AI agent on explicit user
// request and impact confirmation, or in a terminal:
// - Phase 1 checks everything and writes nothing: harness, Node 26, valid
//   identity.json, valid config.json (person and machine matching the wire
//   address rule, project, account), store.db, valid clock, and gcloud login
//   (and robot impersonation when configured).
// - Phase 2 stages the transition durably before replacing identity.json so a
//   crash or failed outbox insert can be recovered without losing the old-key
//   signatures or keeping any old signing seed on disk:
//   1. If `state['pending-rotation']` already exists in store.db, recover it
//      (finish renaming identity.next.json if needed, insert all staged rotate
//      rows into outbox and clear `pending-rotation` in one transaction).
//   2. Otherwise prepare new seeds in `identity.next.json` (mode 0600, no old
//      signing seeds), encode the new card and sign every current friend's
//      rotate message in memory using the old signing seeds, commit the staged
//      rotate rows under `state['pending-rotation']` (no seeds in store.db),
//      atomically rename `identity.next.json` -> `identity.json`, then commit
//      all staged rotate rows to `outbox` and delete `pending-rotation` in one
//      SQLite transaction.
// - Phase 3 publishes the new card under the lease (and drains the outbox)
//   when the lease is free, or waits up to leaseWaitMs for a running mailroom
//   to publish it. It never steals a live holder's lease. Reports exact
//   queued, published and pending counts from the outbox.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { heyfleetDir, readIdentity, prepareRotation, finishRotation } from './identity.js';
import { createTokenHelper } from './gcloud-tokens.js';
import { appNameFor, CONFIG_CHANGED, createPubSub, DIRECTORY_TOPIC, topicsFromConfig, topicsReader } from './pubsub.js';
import { openStore, inTransaction } from './store.js';
import { Lease } from './lease.js';
import {
  cardKeys,
  getCard,
  publishCard,
  publishedCard,
  CARD_LIFETIME_MS,
  CARD_REFRESH_MS,
} from './directory.js';
import { encodeSigned, isAccountLabel } from './wire.js';
import { signBoth } from './signature.js';
import { friendCode } from './friend-code.js';
import { idText, idFromText } from './friends.js';
import { runOutbox } from './outbox.js';
import { createPublisher } from './publisher.js';
import { resolveOwnVersion } from './version.js';
import {
  HARNESSES,
  CONFIG_FILE,
  googleStep,
  identityProblem,
  readConfig,
  storeRights,
  storeStep,
  validProject,
} from './setup.js';

const STORE_FILE = 'store.db';
const PENDING_ROTATION_KEY = 'pending-rotation';
const NEED_NODE = 26;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const ZERO_ID = Buffer.alloc(16);
const PART = /^[a-z0-9-]{1,32}$/;
const LOGIN = 'run: gcloud auth login';

const major = (version) => Number(/^v?(\d+)\./.exec(String(version))?.[1] ?? NaN);
const text = (value) => (typeof value === 'string' && value ? value : undefined);
const appName = (harness) => appNameFor(harness) ?? harness;
const setUpAppAgain = (harness) => `ask your agent to set up ${appName(harness)} again`;
const finishSetupApp = (harness) => `ask your agent to finish setup for ${appName(harness)}`;

function needHarness(harness) {
  if (!HARNESSES.includes(harness)) {
    throw new TypeError(`rotate needs a harness: one of ${HARNESSES.join(', ')}`);
  }
}

function executable(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const namesOf = (name, platform) => (platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name]);

function findGcloud(gcloud, env, platform) {
  if (gcloud.includes('/') || gcloud.includes(path.sep)) {
    const file = path.resolve(gcloud);
    return executable(file, platform) ? file : null;
  }
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of namesOf(gcloud, platform)) {
      const file = path.resolve(dir, n);
      if (executable(file, platform)) return file;
    }
  }
  return null;
}

const topicOf = (card) => (Object.hasOwn(card, 'topic') ? card.topic : DIRECTORY_TOPIC);
const sameCard = (a, b) =>
  a !== null &&
  b !== null &&
  a.project === b.project &&
  a.address === b.address &&
  a.account === b.account &&
  a.code === b.code &&
  topicOf(a) === topicOf(b);
const sameKeys = (a, b) => Object.keys(b).every((k) => a?.[k] && Buffer.from(a[k]).equals(Buffer.from(b[k])));

function cardFresh(store, { identity, wanted, now }) {
  if (!sameCard(publishedCard(store), wanted)) return false;
  const own = getCard(store, { id: identity.id }, { now });
  return (
    own !== null &&
    !own.stale &&
    now - own.created < CARD_REFRESH_MS &&
    own.address === wanted.address &&
    own.account === wanted.account &&
    sameKeys(own.keys, cardKeys(identity))
  );
}

function outboxCounts(store, requestIds) {
  if (!store || requestIds.length === 0) {
    return { friendsQueued: 0, friendsPublished: 0, friendsPending: 0 };
  }
  const select = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?');
  let friendsQueued = 0;
  let friendsPublished = 0;
  let friendsPending = 0;
  for (const requestId of requestIds) {
    const row = select.get(requestId);
    if (!row) continue;
    friendsQueued += 1;
    if (row.status === 'pending') {
      friendsPending += 1;
    } else if (row.status === 'done') {
      try {
        if (JSON.parse(row.result ?? 'null')?.status === 'published') friendsPublished += 1;
      } catch {
        // leave uncounted
      }
    }
  }
  return { friendsQueued, friendsPublished, friendsPending };
}

function pendingRotateNote({ harness, counts, error }) {
  const howMany = `${counts.friendsPending} of ${counts.friendsQueued} rotate notice(s) are not sent yet`;
  if (!error) {
    return `${howMany}; do not run rotate again — the mailroom will send them later.`;
  }
  const reason = error?.message ?? String(error);
  if (error?.code === CONFIG_CHANGED) {
    return `${howMany} (${reason}); do not run rotate again — once restarted, the mailroom will send them.`;
  }
  if (typeof error?.message === 'string' && error.message.startsWith(CONFIG_FILE)) {
    return `${howMany} (${reason}); do not run rotate again — have the user repair ${CONFIG_FILE} or ${finishSetupApp(harness)}, and the mailroom will send them.`;
  }
  return `${howMany} (${reason}); do not run rotate again — the mailroom will send them later.`;
}

const gcloudMissing = (gcloud) => `${gcloud} was not found: install the Google Cloud CLI (gcloud), sign in, then try again.`;
const gcloudBroken = (error) => `gcloud could not be run (${error?.message ?? error}): check the gcloud install, then try again.`;

export async function rotate(options = {}) {
  const { harness } = options;
  needHarness(harness);
  const ownVersion = resolveOwnVersion({ version: options.version, versionBaseUrl: options.versionBaseUrl });
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const gcloud = options.gcloud ?? 'gcloud';
  const platform = options.platform ?? process.platform;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? delay;
  const leaseWaitMs = options.leaseWaitMs ?? 60_000;
  const leasePollMs = options.leasePollMs ?? 1000;
  const dir = heyfleetDir(harness, { home });
  const storeFile = path.join(dir, STORE_FILE);
  const problems = [];

  // ---------------- phase 1: checks; nothing is written

  if (!(major(nodeVersion) >= NEED_NODE)) {
    problems.push(`this is Node ${nodeVersion}; Heyfleet needs Node 26 or newer.`);
  }

  let at;
  try {
    at = now();
    if (!Number.isSafeInteger(at) || at < 0) {
      problems.push('clock must return a non-negative safe integer.');
    }
  } catch (error) {
    problems.push(`clock failed: ${error?.message ?? error}`);
  }

  let existing = null;
  try {
    existing = readIdentity(dir);
    if (!existing) problems.push(`not set up: ask your agent to set Heyfleet up for ${appName(harness)}.`);
  } catch (error) {
    problems.push(identityProblem(error, { harness, dir }));
  }

  const saved = readConfig(dir, harness);
  let person;
  let machine;
  let project;
  let account;
  let robot = null;
  let topics = null;
  let validLabel = true;
  if (saved.damaged) {
    problems.push(saved.damaged);
  } else if (!saved.config) {
    problems.push(`${CONFIG_FILE} is missing: ${setUpAppAgain(harness)}.`);
  } else {
    person = text(saved.config.person);
    machine = text(saved.config.machine);
    const hasRawProject =
      saved.config.project !== undefined && saved.config.project !== null && saved.config.project !== '';
    project = validProject(saved.config.project);
    account = text(saved.config.account);
    robot = text(saved.config.robot) ?? null;
    topics = topicsFromConfig(saved.config);
    if (!project && hasRawProject) {
      problems.push(
        `${CONFIG_FILE} project is not a supported Google Cloud project ID (6 to 30 lowercase letters, digits or hyphens, starting with a letter and not ending with a hyphen; legacy domain-scoped IDs are not supported): ${setUpAppAgain(harness)} with a valid project ID (--project).`,
      );
    }
    if (!person || !machine || (!project && !hasRawProject) || !account) {
      problems.push(`${CONFIG_FILE} is incomplete: ${setUpAppAgain(harness)}.`);
    }
    if (person && !PART.test(person)) {
      problems.push(`person "${person}" must be 1 to 32 of a-z, 0-9 and -: have the user fix ${CONFIG_FILE} or ${setUpAppAgain(harness)}.`);
    }
    if (machine && !PART.test(machine)) {
      problems.push(`machine "${machine}" must be 1 to 32 of a-z, 0-9 and -: have the user fix ${CONFIG_FILE} or ${setUpAppAgain(harness)}.`);
    }
    if (topics.problems.length > 0) {
      problems.push(`${CONFIG_FILE} has invalid topics (${topics.problems.join(' ')}): ${setUpAppAgain(harness)}.`);
    }
    const label = robot ?? account;
    if (label && !isAccountLabel(label)) {
      validLabel = false;
      problems.push(
        `${robot ? 'the robot account' : 'the account'} "${label.replace(/[^\x20-\x7e\p{L}]/gu, '?')}" in ${CONFIG_FILE} cannot be used: it must be an email address or a ` +
          `principal:// name of 1 to 320 characters, with no space, bracket or letter outside a-z: have the user fix ${CONFIG_FILE} or ${setUpAppAgain(harness)}.`,
      );
    }
  }

  const rights = storeRights(dir);
  if (rights) {
    problems.push(rights);
  } else if (!fs.existsSync(storeFile)) {
    problems.push(`${STORE_FILE} is missing: ${finishSetupApp(harness)}.`);
  }

  let tokens = options.tokens ?? null;
  if (account && project && validLabel) {
    if (!tokens) {
      const gcloudPath = findGcloud(gcloud, env, platform);
      if (!gcloudPath) problems.push(gcloudMissing(gcloud));
      else tokens = createTokenHelper({ command: gcloudPath, env, platform });
    }
    if (tokens) {
      let signedIn = false;
      try {
        await tokens.accessToken({ account });
        signedIn = true;
      } catch (error) {
        problems.push(error?.reason === 'exit' ? `gcloud has no valid login for ${account}: ${LOGIN}` : gcloudBroken(error));
      }
      if (signedIn && robot) {
        try {
          await tokens.accessToken({ account, impersonate: robot });
        } catch (error) {
          problems.push(
            error?.reason === 'exit'
              ? `${account} cannot act as the robot account ${robot}: check its name, and give ${account} ` +
                  'the Service Account Token Creator role on it.'
              : gcloudBroken(error),
          );
        }
      }
    }
  }

  if (problems.length > 0) return { ok: false, rotated: false, problems, notes: [] };

  // ---------------- phase 2: durable staging, atomic switch, and outbox commit

  const address = `${person}/${machine}/${harness}`;
  const label = robot ?? account;
  const makePubSub =
    options.makePubSub ??
    (({ project: p, account: a, impersonate }) => createPubSub({ project: p, account: a, impersonate, tokens }));

  let store = null;
  let lease = null;
  let rotated = false;
  let id;
  let code;
  let previousCode;
  let current = null;
  let requestIds = [];
  let outboxCommitted = false;
  let card = null;
  const notes = [];

  try {
    store = openStore(storeFile);
    let staged = null;
    const savedStaged = store.getState(PENDING_ROTATION_KEY);

    if (savedStaged !== null) {
      // Recover an interrupted rotation without rotating keys a second time.
      staged = JSON.parse(savedStaged);
      const onDisk = readIdentity(dir);
      const onDiskCode = friendCode({ id: onDisk.id, ...cardKeys(onDisk) });
      if (onDiskCode === staged.previousCode) {
        current = finishRotation(dir);
      } else {
        current = onDisk;
      }
      rotated = true;
      id = idText(current.id);
      code = staged.code;
      previousCode = staged.previousCode;
    } else {
      // Prepare all new keys, card, and old-key rotate signatures BEFORE touching
      // identity.json, and durably stage the signed rows in store.db first.
      const prepared = prepareRotation(dir, { now: at });
      try {
        const previous = prepared.previous;
        const nextCurrent = prepared.current;
        previousCode = friendCode({ id: previous.id, ...cardKeys(previous) });
        const newKeys = cardKeys(nextCurrent);
        code = friendCode({ id: nextCurrent.id, ...newKeys });

        const newCardSigned = encodeSigned({
          kind: 'card',
          from: nextCurrent.id,
          to: ZERO_ID,
          id: randomBytes(16),
          created: at,
          expires: at + CARD_LIFETIME_MS,
          account: label,
          payload: { address, ...newKeys },
        });
        const newCardSig = signBoth(newCardSigned, { ed25519: nextCurrent.ed25519Seed, mldsa: nextCurrent.mldsaSeed });

        // One transaction from reading the friends to the marker: a friend made
        // by another process comes before it and gets its rotate notice, or
        // after it and sees the marker.
        inTransaction(store, () => {
          const peers = store.db.prepare(`SELECT id FROM friends WHERE state = 'friend' ORDER BY id`).all();
          const rows = [];
          for (const peer of peers) {
            const peerId = idFromText(peer.id);
            const messageId = randomBytes(16);
            const messageIdHex = messageId.toString('hex');
            const expires = at + WEEK;
            const signed = encodeSigned({
              kind: 'rotate',
              from: previous.id,
              to: peerId,
              id: messageId,
              created: at,
              expires,
              account: label,
              payload: {
                card: newCardSigned,
                ed25519: newCardSig.ed25519,
                mldsa: newCardSig.mldsa,
              },
            });
            const outerSig = signBoth(signed, { ed25519: previous.ed25519Seed, mldsa: previous.mldsaSeed });
            rows.push({
              requestId: `rotate-${messageIdHex}`,
              payload: {
                to: peerId.toString('hex'),
                messageId: messageIdHex,
                expires,
                signed: signed.toString('base64'),
                ed25519: outerSig.ed25519.toString('base64'),
                mldsa: outerSig.mldsa.toString('base64'),
              },
            });
          }
          staged = { code, previousCode, at, rows };
          // No private seeds are stored in store.db: only public codes, timestamp,
          // and the pre-signed rotate payloads.
          store.setState(PENDING_ROTATION_KEY, JSON.stringify(staged));
        });
      } catch (error) {
        fs.rmSync(prepared.nextFile, { force: true });
        throw error;
      }

      // Now both identity.next.json (0600) and state['pending-rotation'] are
      // durable on disk: atomically switch identity.json.
      current = finishRotation(dir);
      rotated = true;
      id = idText(current.id);
    }

    // Commit all staged rotate outbox rows and clear pending-rotation in one
    // SQLite transaction. If this rolls back, pending-rotation stays intact
    // for recovery on the next run.
    inTransaction(store, () => {
      const insert = store.db.prepare(
        `INSERT OR IGNORE INTO outbox (request_id, kind, payload, status, created)
         VALUES (?, 'rotate', ?, 'pending', ?)`,
      );
      for (const row of staged.rows) {
        insert.run(row.requestId, JSON.stringify(row.payload), staged.at);
      }
      store.db.prepare('DELETE FROM state WHERE key = ?').run(PENDING_ROTATION_KEY);
    });
    outboxCommitted = true;
    requestIds = staged.rows.map((r) => r.requestId);

    // ---------------- phase 3: publish new card (and drain outbox if lease is free)

    const readTopics = topicsReader(dir, { harness, ...saved.config });
    const wantedNow = () => {
      const { directoryTopic } = readTopics();
      return {
        project,
        address,
        account: label,
        code,
        ...(directoryTopic !== DIRECTORY_TOPIC ? { topic: directoryTopic } : {}),
      };
    };
    let drainError = null;
    lease = new Lease(store);
    for (let waited = 0; card === null; waited += leasePollMs) {
      if (cardFresh(store, { identity: current, wanted: wantedNow(), now: now() })) {
        card = 'mailroom';
        break;
      }
      if (lease.tryAcquire()) {
        const publisher = makePubSub({ project, account, impersonate: robot ?? undefined });
        await publishCard({
          lease,
          pubsub: publisher,
          identity: current,
          address,
          account: label,
          topic: () => readTopics().directoryTopic,
          now: now(),
          project,
          version: ownVersion,
        });
        card = 'published';
        const handler = createPublisher({
          lease,
          identity: current,
          pubsub: publisher,
          account,
          robot,
          tokens,
          clock: now,
          topic: () => readTopics().messagesTopic,
          version: ownVersion,
        });
        try {
          await runOutbox(lease, handler);
        } catch (error) {
          drainError = error;
        }
        break;
      }
      if (waited + leasePollMs > leaseWaitMs) {
        const counts = outboxCounts(store, requestIds);
        return {
          ok: false,
          rotated: true,
          harness,
          id,
          code,
          previousCode,
          address,
          project,
          account,
          robot,
          card: 'pending',
          ...counts,
          notes,
          problems: [
            `keys rotated and ${counts.friendsQueued} rotate notice(s) queued, but the new card is not published yet ` +
              `(another process holds the mailroom lease); do not run rotate again — let the running mailroom ` +
              `publish it or ${finishSetupApp(harness)}.`,
          ],
        };
      }
      await sleep(leasePollMs);
      if (cardFresh(store, { identity: current, wanted: wantedNow(), now: now() })) {
        card = 'mailroom';
        break;
      }
    }

    const counts = outboxCounts(store, requestIds);
    if (counts.friendsPending > 0) {
      if (!drainError) {
        try {
          readTopics();
        } catch (error) {
          drainError = error;
        }
      }
      notes.push(pendingRotateNote({ harness, counts, error: drainError }));
    }
    return {
      ok: true,
      rotated: true,
      problems: [],
      notes,
      harness,
      id,
      code,
      previousCode,
      address,
      project,
      account,
      robot,
      card,
      ...counts,
    };
  } catch (error) {
    if (!rotated) {
      if (error?.code === 'ERR_SQLITE_ERROR') {
        const again = `ask your agent to try rotating keys for ${appName(harness)} again`;
        return {
          ok: false,
          rotated: false,
          problems: [`${storeFile} could not be read (${error.message}): ${storeStep(error, { dir, harness, again })}`],
          notes,
        };
      }
      return { ok: false, rotated: false, problems: [`rotate failed: ${error?.message ?? error}`], notes };
    }
    const counts = outboxCommitted
      ? outboxCounts(store, requestIds)
      : { friendsQueued: 0, friendsPublished: 0, friendsPending: 0 };
    const googleAdvice =
      error?.name === 'PubSubError' || error?.name === 'TokenError'
        ? ` ${googleStep(error, { project, ...(robot ? { who: 'the robot account' } : {}) })}, then`
        : '';
    const detail = outboxCommitted
      ? `keys rotated and ${counts.friendsQueued} rotate notice(s) queued, but it is not confirmed that the new card is published ` +
        `(${error?.message ?? error}); do not run rotate again —${googleAdvice} let the mailroom publish it or ${finishSetupApp(harness)}.`
      : `keys rotated, but queueing the staged rotate notices failed (${error?.message ?? error}); ` +
        `the signed notices are staged in store.db — ask your agent to finish rotating keys for ${appName(harness)} to recover them.`;
    return {
      ok: false,
      rotated: true,
      harness,
      id,
      code,
      previousCode,
      address,
      project,
      account,
      robot,
      card: 'pending',
      ...counts,
      notes,
      problems: [detail],
    };
  } finally {
    lease?.release();
    store?.close();
  }
}
