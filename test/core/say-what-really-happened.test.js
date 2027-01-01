// Independent tests that setup, rotate, friends and inbox say what really
// happened.
//
// Requirements covered:
//   1. `rotate` uses dynamic topics (`topicsReader`) for messages, cards, and
//      mailroom card-wait; stops without publishing to the old topic on
//      config identity/project changes.
//   2. `friends list` shows exact-matching stored card address and account for
//      `waiting-for-card` entries (sorted by address), and stays `(no card yet)`
//      when no card or only a card for another code of the same identity exists.
//   3. Second `setup` when a running mailroom publishes a stale/missing card
//      reports `card: 'mailroom'`, `changes: ['card']`, `alreadySetUp: false`,
//      and CLI prints `card: the running mailroom published it` + `done: ...`.
//   4. `setup` refuses `--robot ""` / whitespace / non-string in Phase 1 before
//      writes, preserving existing `config.json` (including saved `robot`).
//   5. `friends add` cancelled while waiting (by `friends remove` or mailroom
//      `addFriend` returning `cancelled`) returns `status: 'cancelled'` with
//      `cancelled: <address> was removed`.
//   6. `inbox` reads calling chat identity inside the same transaction as
//      `readInbox`, avoiding raw chat-id leak on 0 notices and spurious
//      `for <bot>` headers when another chat takes `(bot, name)` during
//      `onInboxRead`.
//   7. `rotate` reports all three post-rotation outcomes truthfully (card not
//      published -> `ok: false, card: 'pending'`; card published & outbox drain
//      stopped -> `ok: true, card: 'published', notes: [...]`, CLI exit 0;
//      all sent -> `ok: true, card: 'published', notes: []`).
//   8. `validProject` exported from `core/setup.js` and enforced in `rotate`
//      (Phase 1 refusal before key generation) and `connect` / `pairsToConnect`
//      (left out with `reason: 'setup'`, no leaked raw value/account/key, and
//      mid-run invalidation skipped without writes).
//   9. 24-hour (`86_400_000` ms) boundary on second `setup`: 1 ms before does
//      not republish (`card: 'fresh'`); at exactly 24 hours republishes
//      (`card: 'published'`, `changes: ['card']`, `alreadySetUp: false`).
//
// All temp folders live under `<repo>/.tmp` via `scratch(t)` / `world(t)`.
// No real network or Google calls; no reads/writes outside scratch folders.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as setupMod from '../../core/setup.js';
import { setup as runSetup, CONFIG_FILE } from '../../core/setup.js';
import { rotate } from '../../core/rotate.js';
import { connect, pairsToConnect } from '../../core/connect.js';
import { main as cliMain } from '../../core/cli.js';
import { assertNoCliOrder, assertNoCliOrders, PLAIN_SETUP_RETRY } from './helpers/cli-diagnostics.js';
import { createPubSub, PubSubError } from '../../core/pubsub.js';
import { createTools } from '../../core/tools.js';
import { createPublisher } from '../../core/publisher.js';
import { publishCard, publishedCard } from '../../core/directory.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { enqueue, runOutbox } from '../../core/outbox.js';
import { removeFriend } from '../../core/friends.js';
import { setChat, chatIdentity } from '../../core/chats.js';
import { readIdentity } from '../../core/identity.js';
import * as receive from '../../core/receive.js';
import {
  SKIP,
  OWNER,
  OTHER,
  ROBOT,
  PROJECT,
  DAY,
  world,
  identityFromFile,
  snapshot,
  assertNoSecrets,
  deepText,
  sink,
  setLeaseRow,
} from './helpers/setup-fakes.js';
import {
  A,
  B,
  C,
  B2,
  T0,
  NOW,
  HOUR,
  MINUTE,
  ACCOUNT_A,
  ACCOUNT_B,
  ACCOUNT_C,
  ADDRESS,
  certs,
  hex,
  mid,
  notice,
  setup as setupStore,
  fakePubSub,
} from './helpers/messages.js';
import {
  idText,
  peer,
  codeOf,
  putCard,
  befriendOn,
  keptHelloOn,
  ACCOUNT,
  assertNoSecret,
} from './helpers/peers.js';
import { waitFor } from './helpers/procs.js';
import { connectHome, editConfig, pairOf, outcomes, assertNames } from './helpers/connect-home.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { insideOneLook } from './helpers/stop-points.js';

const ENDPOINT = 'http://pubsub.test.invalid';
const ADDRESS_A = 'owner/mac-a/claude-code';
const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];
const T = { timeout: 30_000 };

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });

async function runCli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await cliMain(argv, { stdout, stderr, ...w.deps(extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

// Stubs global fetch for the Pub/Sub REST publish endpoint; restores in t.after.
// If `onRequest` returns a Response, that Response is returned; if it throws,
// the error propagates out of fetch.
function stubFetch(t, { onRequest } = {}) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(String(url));
    const match = /\/topics\/([^/]+):publish$/.exec(pathname);
    if (!match) throw new Error(`unexpected fetch ${init.method ?? 'GET'} ${pathname}`);
    const body = JSON.parse(init.body);
    const rec = {
      topic: decodeURIComponent(match[1]),
      kinds: body.messages.map((m) => m.attributes.k),
      messages: body.messages,
    };
    requests.push(rec);
    const custom = await onRequest?.(rec, requests.length);
    if (custom instanceof Response) return custom;
    const messageIds = body.messages.map((_, i) => `stub-${requests.length}-${i}`);
    return new Response(JSON.stringify({ messageIds }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return requests;
}

// Runs `fn()` once right after a transaction writing `card-published` to `state`
// in `storeFile` commits (i.e. right after `publishCard` finishes committing and
// before `runOutbox` begins). Restores DatabaseSync.prototype in `t.after`.
function afterCardPublishedCommit(t, storeFile, fn) {
  const proto = DatabaseSync.prototype;
  const { prepare, exec } = proto;
  const realFile = fs.realpathSync(storeFile);
  const sawWrite = new WeakSet();
  let fired = 0;
  let quiet = false;
  const maybeFire = (db) => {
    if (quiet || fired || !sawWrite.has(db) || db.isTransaction) return;
    sawWrite.delete(db);
    fired += 1;
    quiet = true;
    try {
      fn();
    } finally {
      quiet = false;
    }
  };
  proto.exec = function watchedExec(sql) {
    const out = exec.call(this, sql);
    maybeFire(this);
    return out;
  };
  proto.prepare = function watchedPrepare(sql, ...rest) {
    const stmt = prepare.call(this, sql, ...rest);
    const db = this;
    const origRun = stmt.run;
    stmt.run = (...args) => {
      const out = origRun.apply(stmt, args);
      if (!quiet && !fired) {
        let loc;
        try { loc = fs.realpathSync(db.location()); } catch { loc = db.location(); }
        if (loc === realFile && /\bstate\b/i.test(sql) && args.includes('card-published')) {
          sawWrite.add(db);
        }
        maybeFire(db);
      }
      return out;
    };
    return stmt;
  };
  const stop = () => {
    proto.prepare = prepare;
    proto.exec = exec;
  };
  t.after(stop);
  return { stop, get fired() { return fired; } };
}

// Builds a real core/pubsub.js client backed by stubFetch whose accessToken
// hook runs `duringToken(callNumber)` right before returning a token (so
// `opts.guard()` runs immediately after `duringToken` and before `fetch`).
function realPubSubFactory({ duringToken, onMake } = {}) {
  const tokens = {
    calls: 0,
    async accessToken() {
      this.calls += 1;
      await duringToken?.(this.calls);
      return `stub-access-token-${this.calls}`;
    },
    async idToken() {
      throw new Error('no robot ID token expected in this test');
    },
  };
  const makePubSub = (args) => {
    onMake?.(args);
    return createPubSub({
      project: args.project,
      account: args.account,
      impersonate: args.impersonate,
      tokens,
      endpoint: ENDPOINT,
      attempts: 1,
      sleep: async () => {},
    });
  };
  return { makePubSub, tokens };
}

function patchConfig(dir, patch) {
  const file = path.join(dir, CONFIG_FILE);
  const cfg = readJson(file);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete cfg[k];
    else cfg[k] = v;
  }
  writeJson(file, cfg);
}

async function setUpCodex(t, extra = {}) {
  const w = world(t);
  const r = await runSetup({ harness: 'codex', ...w.deps(), ...extra });
  assert.equal(r.ok, true, `set-up failed: ${JSON.stringify(r.problems)}`);
  return { w, r, dir: w.dir('codex') };
}

function queueWaitingNotice(dir, { toPeer = B, now, n = 7 } = {}) {
  const store = openStore(path.join(dir, 'store.db'), { now: () => now });
  try {
    const payload = {
      messageId: hex(mid(n)),
      to: hex(toPeer.id),
      fromBot: 'kq-a',
      toBot: 'kq',
      toChat: '',
      replyTo: 'owner/mac-mini/codex/kq-a/home',
      wake: false,
      body: `waiting notice ${n}`,
      created: now - 1000,
      expires: now + HOUR,
    };
    const requestId = enqueue(store, { kind: 'notice', payload });
    return { requestId, messageId: payload.messageId };
  } finally {
    store.close();
  }
}

function readOutboxRow(dir, requestId) {
  const store = openStore(path.join(dir, 'store.db'));
  try {
    const row = store.db.prepare('SELECT kind, status, result FROM outbox WHERE request_id = ?').get(requestId);
    return row ? { kind: row.kind, status: row.status, result: row.result == null ? null : JSON.parse(row.result) } : null;
  } finally {
    store.close();
  }
}

function readPublishedCard(dir) {
  const store = openStore(path.join(dir, 'store.db'));
  try {
    return publishedCard(store);
  } finally {
    store.close();
  }
}

function withDirStore(dir, fn) {
  const store = openStore(path.join(dir, 'store.db'));
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

// ============================================================
// Item 1: Rotate + dynamic topics (core/rotate.js)
// ============================================================

describe('rotate re-reads topics dynamically via topicsReader', { skip: SKIP }, () => {
  // Requirement: item 1 — changing messagesTopic right before outbox drain sends waiting notice + rotate to NEW topic, never old.
  test('1a. messagesTopic changed right before outbox drain sends waiting notice and rotate row to new topic, never old', T, async (t) => {
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);
    withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));
    const waiting = queueWaitingNotice(dir, { toPeer: B, now: w.T });

    const requests = stubFetch(t, {
      onRequest(rec) {
        // Right after card publishes on directory, setup changes messagesTopic before outbox drain starts.
        if (rec.topic === 'directory') {
          patchConfig(dir, { messagesTopic: 'messages-v2' });
        }
      },
    });
    const { makePubSub } = realPubSubFactory();

    const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.rotated, true);
    assert.equal(res.card, 'published');
    assert.equal(res.friendsQueued, 1);
    assert.equal(res.friendsPublished, 1);
    assert.equal(res.friendsPending, 0);

    assert.deepEqual(
      requests.filter((r) => r.topic === 'messages'),
      [],
      `nothing may be published to old topic "messages": ${JSON.stringify(requests)}`,
    );
    const newMsgReqs = requests.filter((r) => r.topic === 'messages-v2');
    assert.deepEqual(
      newMsgReqs.flatMap((r) => r.kinds).sort(),
      ['notice', 'rotate'],
      `both waiting notice and rotate row must go to "messages-v2": ${JSON.stringify(requests)}`,
    );
    const row = readOutboxRow(dir, waiting.requestId);
    assert.equal(row.status, 'done');
    assert.equal(row.result.status, 'published');
  });

  // Requirement: item 1 (no retry loop) — changing messagesTopic during token lookup of waiting notice
  // sends nothing to old topic, does NOT run a second drain pass (notice stays pending), and subsequent rotate row goes to new topic.
  test('1b. messagesTopic changed during token lookup of waiting notice sends nothing to old topic, leaves deferred notice pending (no retry loop), and sends rotate row to new topic', T, async (t) => {
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);
    withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));
    const waiting = queueWaitingNotice(dir, { toPeer: B, now: w.T });

    const requests = stubFetch(t);
    const { makePubSub, tokens } = realPubSubFactory({
      duringToken(callNo) {
        // Call 1: publishCard (directory). Call 2: waiting notice row (messages).
        if (callNo === 2) {
          patchConfig(dir, { messagesTopic: 'messages-v2' });
        }
      },
    });

    const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
    assert.ok(tokens.calls >= 2, `set-up: token lookup ran for outbox (${tokens.calls})`);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.rotated, true);
    assert.equal(res.card, 'published');

    assert.deepEqual(
      requests.filter((r) => r.topic === 'messages'),
      [],
      `must NEVER publish to old topic "messages" after change during token lookup: ${JSON.stringify(requests)}`,
    );

    const waitingRow = readOutboxRow(dir, waiting.requestId);
    assert.equal(waitingRow.status, 'pending', 'no second drain pass: deferred waiting notice must stay pending');
    assert.equal(
      requests.some((r) => r.topic === 'messages-v2' && r.kinds.includes('notice')),
      false,
      'no retry loop may re-drain the deferred waiting notice during rotate',
    );

    const rotateOnNew = requests.some((r) => r.topic === 'messages-v2' && r.kinds.includes('rotate'));
    assert.equal(rotateOnNew, true, `subsequent rotate row must publish to messages-v2: ${JSON.stringify(requests)}`);
    assert.equal(res.friendsPublished, 1);
    assert.equal(res.friendsPending, 0);
    assert.deepEqual(res.notes, [], 'all rotate notices sent -> no note');
  });

  // Requirement: item 1 (no retry loop) — rotate notice whose messagesTopic changes during its OWN
  // token lookup is never sent to old topic, is NOT retried in a second drain pass, stays pending, and exits 0 with pending note.
  test('1b2. messagesTopic changed during rotate notice token lookup sends nothing to old topic, stays pending (no retry loop), and exits 0 with pending note', T, async (t) => {
    // API check
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      const requests = stubFetch(t);
      const { makePubSub, tokens } = realPubSubFactory({
        duringToken(callNo) {
          // Call 1: publishCard (directory). Call 2: rotate notice (messages).
          if (callNo === 2) {
            patchConfig(dir, { messagesTopic: 'messages-v2' });
          }
        },
      });

      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
      assert.ok(tokens.calls >= 2, 'set-up: token lookup ran for rotate notice');
      assert.deepEqual(
        requests.filter((r) => r.topic !== 'directory'),
        [],
        `no retry loop: nothing sent to old or new messages topic in this rotate run: ${JSON.stringify(requests)}`,
      );
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'published');
      assert.deepEqual(res.problems, []);
      assert.equal(res.friendsQueued, 1);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 1);
      assert.equal(res.notes.length, 1, `expected one pending note: ${JSON.stringify(res.notes)}`);
      const note = res.notes[0];
      assert.match(note, /1 of 1 rotate notice/i, note);
      assert.match(note, /not sent yet/i, note);
      assert.match(note, /do not run rotate again/i, note);
      assert.match(note, /mailroom will send them later/i, note);
    }

    // CLI check
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      stubFetch(t);
      const { makePubSub } = realPubSubFactory({
        duringToken(callNo) {
          if (callNo === 2) patchConfig(dir, { messagesTopic: 'messages-v2' });
        },
      });

      const cli = await runCli(w, ['rotate', '--harness', 'codex'], { makePubSub });
      assert.equal(cli.code, 0, `OUT:\n${cli.out}\nERR:\n${cli.err}`);
      assert.ok(cli.outLines.includes('card: published'), cli.out);
      assert.ok(cli.outLines.includes('rotate notices: 1 queued (0 published, 1 pending)'), cli.out);
      assert.ok(
        cli.outLines.some((l) => l.startsWith('note: ') && /1 of 1 rotate notice/i.test(l) && /do not run rotate again/i.test(l)),
        `expected pending note on stdout:\n${cli.out}`,
      );
      assert.ok(!cli.errLines.some((l) => l.startsWith('problem: ')), cli.err);
    }
  });

  // Requirement: item 1 — changing directoryTopic before publishCard publishes card to NEW topic and records it.
  test('1c. directoryTopic changed before publishCard publishes card to new topic and records new topic in card-published', T, async (t) => {
    const { w, dir } = await setUpCodex(t);
    const requests = stubFetch(t);
    const { makePubSub } = realPubSubFactory({
      onMake() {
        // Runs in Phase 3 after Phase 1 read config.json, before publishCard runs.
        patchConfig(dir, { directoryTopic: 'directory-v2' });
      },
    });

    const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.rotated, true);
    assert.equal(res.card, 'published');

    assert.deepEqual(
      requests.filter((r) => r.topic === 'directory'),
      [],
      `must NEVER publish card to old directory topic: ${JSON.stringify(requests)}`,
    );
    const newDirReqs = requests.filter((r) => r.topic === 'directory-v2' && r.kinds.includes('card'));
    assert.equal(newDirReqs.length, 1, `expected card published to directory-v2: ${JSON.stringify(requests)}`);
    const published = readPublishedCard(dir);
    assert.equal(published?.topic, 'directory-v2', `card-published must record new topic: ${JSON.stringify(published)}`);
    assert.equal(published?.code, res.code);
  });

  // Requirement: item 1 (no retry loop) — changing directoryTopic during publishCard token lookup
  // publishes nothing to old (or new) topic, fails with card: 'pending', and uses unconfirmed-card wording with reason.
  test('1d. directoryTopic changed during publishCard token lookup publishes nothing (no retry loop), fails with card pending and unconfirmed wording', T, async (t) => {
    const { w, dir } = await setUpCodex(t);
    const requests = stubFetch(t);
    const { makePubSub, tokens } = realPubSubFactory({
      duringToken(callNo) {
        if (callNo === 1) {
          patchConfig(dir, { directoryTopic: 'directory-v2' });
        }
      },
    });

    const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
    assert.ok(tokens.calls >= 1, 'set-up: token lookup ran for publishCard');
    assert.equal(res.rotated, true);
    assert.deepEqual(
      requests,
      [],
      `no retry loop: nothing may be published when directoryTopic changes during publishCard token lookup: ${JSON.stringify(requests)}`,
    );
    assert.equal(res.ok, false, `must fail without retrying publishCard: ${JSON.stringify(res)}`);
    assert.equal(res.card, 'pending');
    assert.deepEqual(res.notes, []);
    const published = readPublishedCard(dir);
    assert.notEqual(published?.code, res.code, 'old card-published must not claim new code on old topic');
    assert.equal(res.problems.length, 1, JSON.stringify(res.problems));
    const problem = res.problems[0];
    assert.match(problem, /not confirmed that the new card is published/i, problem);
    assert.doesNotMatch(problem, /was not published/i, problem);
    assert.match(problem, /directory topic changed/i, problem);
    assert.match(problem, /do not run rotate again/i, problem);
    assert.match(problem, /mailroom|finish setup|set up/i, problem);
    assertNoCliOrder(problem, '1d unconfirmed card problem');
  });

  // Requirement: item 1 — directoryTopic changes while rotate waits for a running mailroom:
  // old-topic card does NOT satisfy cardFresh; new-topic card DOES (`card: 'mailroom'`).
  test('1e. while rotate waits for a running mailroom, a card on the old directoryTopic does not satisfy cardFresh, and a card on the new directoryTopic does', T, async (t) => {
    // Part A: mailroom only publishes on old topic after config.json switches directoryTopic -> times out as card: 'pending'.
    {
      const { w, dir } = await setUpCodex(t);
      const holdStore = openStore(path.join(dir, 'store.db'));
      w.s.onCleanup(() => holdStore.close());
      const lease = new Lease(holdStore, { holder: 'live-mailroom', renewMs: 60_000 });
      w.s.onCleanup(() => lease.release());
      assert.equal(lease.tryAcquire(), true);

      let fakeNow = w.T + 1000;
      let sleeps = 0;
      const res = await rotate({
        harness: 'codex',
        ...w.deps({
          now: () => fakeNow,
          leaseWaitMs: 60,
          leasePollMs: 15,
          sleep: async (ms) => {
            sleeps += 1;
            fakeNow += ms;
            if (sleeps === 1) {
              patchConfig(dir, { directoryTopic: 'directory-v2' });
              await publishCard({
                lease,
                pubsub: w.google.makePubSub({ project: PROJECT, account: OWNER }),
                identity: readIdentity(dir),
                address: 'owner/mac-mini/codex',
                account: OWNER,
                project: PROJECT,
                topic: 'directory',
                now: fakeNow,
              });
            }
          },
        }),
      });

      assert.equal(res.rotated, true);
      assert.equal(res.ok, false, `old-topic card must NOT satisfy cardFresh: ${JSON.stringify(res)}`);
      assert.equal(res.card, 'pending');
    }

    // Part B (positive contrast): old-topic card on sleep 1 is ignored, then new-topic card on sleep 3 satisfies cardFresh -> card: 'mailroom'.
    {
      const { w, dir } = await setUpCodex(t);
      const holdStore = openStore(path.join(dir, 'store.db'));
      w.s.onCleanup(() => holdStore.close());
      const lease = new Lease(holdStore, { holder: 'live-mailroom', renewMs: 60_000 });
      w.s.onCleanup(() => lease.release());
      assert.equal(lease.tryAcquire(), true);

      let fakeNow = w.T + 1000;
      let sleeps = 0;
      const res = await rotate({
        harness: 'codex',
        ...w.deps({
          now: () => fakeNow,
          leaseWaitMs: 200,
          leasePollMs: 15,
          sleep: async (ms) => {
            sleeps += 1;
            fakeNow += ms;
            if (sleeps === 1) {
              patchConfig(dir, { directoryTopic: 'directory-v2' });
              await publishCard({
                lease,
                pubsub: w.google.makePubSub({ project: PROJECT, account: OWNER }),
                identity: readIdentity(dir),
                address: 'owner/mac-mini/codex',
                account: OWNER,
                project: PROJECT,
                topic: 'directory',
                now: fakeNow,
              });
            } else if (sleeps === 3) {
              await publishCard({
                lease,
                pubsub: w.google.makePubSub({ project: PROJECT, account: OWNER }),
                identity: readIdentity(dir),
                address: 'owner/mac-mini/codex',
                account: OWNER,
                project: PROJECT,
                topic: 'directory-v2',
                now: fakeNow,
              });
            }
          },
        }),
      });

      assert.ok(sleeps >= 3, `rotate must wait past the old-topic card until new-topic card arrives (sleeps=${sleeps})`);
      assert.equal(res.ok, true, JSON.stringify(res.problems));
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'mailroom');
    }
  });

  // Requirement: item 1 — changing project, account, robot, person, or machine in config.json during Phase 3
  // (before publishCard AND after publishCard during outbox drain).
  for (const [field, value] of [
    ['project', 'other-project'],
    ['account', OTHER],
    ['robot', ROBOT],
    ['person', 'otherperson'],
    ['machine', 'other-mac'],
  ]) {
    test(`1f. config.json changes ${field} before publishCard: nothing published to old topics, truthful report, never says to rotate again`, T, async (t) => {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      const requests = stubFetch(t);
      const { makePubSub } = realPubSubFactory({
        duringToken(callNo) {
          if (callNo === 1) patchConfig(dir, { [field]: value });
        },
      });

      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
      assert.deepEqual(requests, [], `nothing may be published after ${field} changed: ${JSON.stringify(requests)}`);
      assert.equal(res.ok, false);
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'pending');
      assert.deepEqual(res.notes, []);
      assert.equal(res.friendsQueued, 1);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 1);
      assert.equal(res.problems.length, 1, 'expected one problem explaining what happened');
      const msg = res.problems[0];
      assert.match(msg, /not confirmed that the new card is published/i, msg);
      assert.doesNotMatch(msg, /was not published/i, msg);
      assert.match(msg, /do not run rotate again/i, msg);
      assert.match(msg, /rotated|new keys/i, msg);
      assert.match(msg, /queued/i, msg);
      assert.match(msg, /mailroom|finish setup|set up/i, msg);
      assertNoCliOrder(msg, `1f ${field} unconfirmed card problem`);
    });

    test(`1g. config.json changes ${field} after publishCard during outbox drain: nothing published to old messages topic, card stays published, truthful note with restart prerequisite, never says to rotate again`, T, async (t) => {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      const requests = stubFetch(t);
      const { makePubSub } = realPubSubFactory({
        duringToken(callNo) {
          // Call 1: publishCard succeeds on directory. Call 2: rotate notice in outbox drain.
          if (callNo === 2) patchConfig(dir, { [field]: value });
        },
      });

      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
      assert.deepEqual(
        requests.filter((r) => r.topic === 'messages'),
        [],
        `nothing may be published to old messages topic after ${field} changed: ${JSON.stringify(requests)}`,
      );
      assert.equal(
        requests.filter((r) => r.topic === 'directory' && r.kinds.includes('card')).length,
        1,
        'card was already published before the config change',
      );
      assert.equal(res.ok, true, `card is published so rotate succeeds: ${JSON.stringify(res)}`);
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'published');
      assert.deepEqual(res.problems, []);
      assert.equal(res.friendsQueued, 1);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 1);
      assert.equal(res.notes.length, 1, `expected one truthful note: ${JSON.stringify(res)}`);
      const note = res.notes[0];
      assert.match(note, /1 of 1 rotate notice/i, note);
      assert.match(note, /not sent yet/i, note);
      assert.match(note, /quit Codex and open it again|config\.json changed/i, note);
      assert.match(note, /do not run rotate again/i, note);
      assert.match(note, /once restarted/i, note);
      assert.doesNotMatch(note, /mailroom will send them later/i, note);
    });
  }
});

// ============================================================
// Item 2: `friends list` for `waiting-for-card` (core/tools.js)
// ============================================================

describe('friends list shows exact-matching card address and account for waiting-for-card', () => {
  const PEER_A = peer(0x61, 'owner/mac-a-first/codex', 'a1-msg@my-gcp-project.iam.gserviceaccount.com');
  const PEER_M = peer(0x62, 'owner/mac-m-middle/orca', 'm1-msg@my-gcp-project.iam.gserviceaccount.com');
  const PEER_Z = peer(0x63, 'owner/mac-z-last/codex', 'z1-msg@my-gcp-project.iam.gserviceaccount.com');
  const PEER_NONE = peer(0x64, 'owner/mac-none/codex', 'none-msg@my-gcp-project.iam.gserviceaccount.com');

  function makeToolHome(t) {
    const ctx = setupStore(t, { prefix: 'issue146-friends-' });
    const tools = createTools({
      store: ctx.store,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      robot: null,
      submitTimeoutMs: 50,
      pollMs: 10,
      clock: () => NOW,
    });
    return { ...ctx, tools };
  }

  // Requirement: item 2 — waiting-for-card with exact stored card shows address, account, sorts by address;
  // contrast with no card AND with card for same identity id but different code.
  test('2a. waiting-for-card shows address and account when exact card is stored, sorts by address, and stays (no card yet) when no card or only another code for the same identity is stored', T, async (t) => {
    const ctx = makeToolHome(t);

    // Two confirmed friends that bracket PEER_M alphabetically by address.
    befriendOn(ctx.store, A, PEER_A);
    befriendOn(ctx.store, A, PEER_Z);

    // 1) PEER_M: queued as waiting-for-card, then its EXACT card arrives before mailroom processes it.
    const addM = await ctx.tools.friends({ action: 'add', code: codeOf(PEER_M) });
    assert.equal(addM.status, 'waiting-for-card');
    putCard(ctx.store, PEER_M);

    // 2) PEER_NONE: queued as waiting-for-card, NO card stored at all.
    const addNone = await ctx.tools.friends({ action: 'add', code: codeOf(PEER_NONE) });
    assert.equal(addNone.status, 'waiting-for-card');

    // 3) B: queued as waiting-for-card for codeOf(B), while cards holds B2 (SAME identity id as B, DIFFERENT friend code!).
    const addB = await ctx.tools.friends({ action: 'add', code: codeOf(B) });
    assert.equal(addB.status, 'waiting-for-card');
    putCard(ctx.store, B2);
    assert.equal(idText(B.id), idText(B2.id), 'set-up: B and B2 share the same identity id');
    assert.notEqual(codeOf(B), codeOf(B2), 'set-up: B and B2 have different friend codes');

    const out = await ctx.tools.friends({ action: 'list' });

    const nullEntries = [
      { address: null, code: codeOf(PEER_NONE), state: 'waiting-for-card', account: null },
      { address: null, code: codeOf(B), state: 'waiting-for-card', account: null },
    ].sort((x, y) => (x.code < y.code ? -1 : 1));

    const expected = [
      // A friend also gives its jobs setting (2026-12-25); new friends ask.
      { address: ADDRESS.get(PEER_A), code: codeOf(PEER_A), state: 'friend', account: ACCOUNT.get(PEER_A), jobs: 'ask' },
      { address: ADDRESS.get(PEER_M), code: codeOf(PEER_M), state: 'waiting-for-card', account: ACCOUNT.get(PEER_M) },
      { address: ADDRESS.get(PEER_Z), code: codeOf(PEER_Z), state: 'friend', account: ACCOUNT.get(PEER_Z), jobs: 'ask' },
      ...nullEntries,
    ];

    assert.deepEqual(out.friends, expected);
    assert.equal(
      out.text,
      expected
        .map((f) => `${f.address ?? '(no card yet)'} — ${f.state} — ${f.code}${f.account ? ` — account ${f.account}` : ''}${f.jobs ? ` — jobs: ${f.jobs}` : ''}`)
        .join('\n'),
    );
    assert.ok(
      !out.text.includes(ADDRESS.get(B2)),
      `must not leak B2's address for B's code: ${out.text}`,
    );
  });
});

// ============================================================
// Item 3: Second setup when running mailroom publishes the card
// ============================================================

describe('second setup when running mailroom publishes a stale/missing card', { skip: SKIP }, () => {
  // Requirement: item 3 — stale (24h old) or missing card published by running mailroom while setup waits ->
  // card: 'mailroom', changes includes 'card', alreadySetUp: false; CLI prints past tense & done: (not already set up).
  test('3a. stale (24h old) card published by running mailroom during setup wait: setup() and CLI report change and past-tense mailroom publish', T, async (t) => {
    // API check
    {
      const w = world(t);
      let clock = w.T;
      const first = await runSetup({ harness: 'codex', ...w.deps({ now: () => clock }) });
      assert.equal(first.ok, true, JSON.stringify(first.problems));

      // Advance 24 hours so the card is due for republish, and hold a live mailroom lease.
      clock = w.T + DAY;
      const dir = w.dir('codex');
      const holdStore = openStore(path.join(dir, 'store.db'), { now: () => clock });
      w.s.onCleanup(() => holdStore.close());
      const lease = new Lease(holdStore, { holder: 'live-mailroom', renewMs: 60_000 });
      w.s.onCleanup(() => lease.release());
      assert.equal(lease.tryAcquire(), true);

      let sleeps = 0;
      const second = await runSetup({
        harness: 'codex',
        ...w.deps({
          now: () => clock,
          leaseWaitMs: 200,
          leasePollMs: 10,
          sleep: async (ms) => {
            sleeps += 1;
            clock += ms;
            if (sleeps === 1) {
              await publishCard({
                lease,
                pubsub: w.google.makePubSub({ project: PROJECT, account: OWNER }),
                identity: readIdentity(dir),
                address: 'owner/mac-mini/codex',
                account: OWNER,
                project: PROJECT,
                now: clock,
              });
            }
          },
        }),
      });

      assert.equal(second.ok, true, JSON.stringify(second.problems));
      assert.equal(second.card, 'mailroom');
      assert.deepEqual(second.changes, ['card']);
      assert.equal(second.alreadySetUp, false);
    }

    // CLI check
    {
      const w = world(t);
      let clock = w.T;
      const first = await runCli(w, ['setup', '--harness', 'codex'], { now: () => clock });
      assert.equal(first.code, 0, first.err);

      clock = w.T + DAY;
      const dir = w.dir('codex');
      const holdStore = openStore(path.join(dir, 'store.db'), { now: () => clock });
      w.s.onCleanup(() => holdStore.close());
      const lease = new Lease(holdStore, { holder: 'live-mailroom', renewMs: 60_000 });
      w.s.onCleanup(() => lease.release());
      assert.equal(lease.tryAcquire(), true);

      let sleeps = 0;
      const second = await runCli(w, ['setup', '--harness', 'codex'], {
        now: () => clock,
        leaseWaitMs: 200,
        leasePollMs: 10,
        sleep: async (ms) => {
          sleeps += 1;
          clock += ms;
          if (sleeps === 1) {
            await publishCard({
              lease,
              pubsub: w.google.makePubSub({ project: PROJECT, account: OWNER }),
              identity: readIdentity(dir),
              address: 'owner/mac-mini/codex',
              account: OWNER,
              project: PROJECT,
              now: clock,
            });
          }
        },
      });

      assert.equal(second.code, 0, second.err);
      assert.ok(
        second.outLines.includes('card: the running mailroom published it'),
        `expected past-tense card line:\n${second.out}`,
      );
      assert.ok(!second.out.includes('publishes it'), `must not use present tense "publishes it":\n${second.out}`);
      assert.ok(
        second.outLines.some((l) => l.startsWith('done: ') && l.includes('card')),
        `expected done: line including card:\n${second.out}`,
      );
      assert.ok(!second.outLines.includes('already set up'), `must NOT print "already set up":\n${second.out}`);
    }
  });

  // Positive contrast: card already fresh from the start -> card: 'fresh', changes: [], alreadySetUp: true; CLI prints card: fresh & already set up.
  test('3b. contrast: when card is already fresh from the start, setup() and CLI report fresh and already set up', T, async (t) => {
    const w = world(t);
    const first = await runCli(w, ['setup', '--harness', 'codex']);
    assert.equal(first.code, 0, first.err);

    const api = await runSetup({ harness: 'codex', ...w.deps() });
    assert.equal(api.ok, true);
    assert.equal(api.card, 'fresh');
    assert.deepEqual(api.changes, []);
    assert.equal(api.alreadySetUp, true);

    const cli = await runCli(w, ['setup', '--harness', 'codex']);
    assert.equal(cli.code, 0, cli.err);
    assert.ok(cli.outLines.includes('card: fresh'), cli.out);
    assert.ok(cli.outLines.includes('already set up'), cli.out);
    assert.ok(!cli.out.includes('the running mailroom published it'), cli.out);
  });
});

// ============================================================
// Item 4: `setup --robot ""` and blank/non-string values
// ============================================================

describe('setup refuses empty, blank, or non-string --robot in Phase 1', { skip: SKIP }, () => {
  const BAD_ROBOTS = [
    ['empty string', ''],
    ['spaces only', '   '],
    ['tabs and newline', '\t\n'],
    ['null', null],
    ['number', 42],
  ];

  // Requirement: item 4 — first run refuses blank/non-string robot in Phase 1 and writes nothing.
  test('4a. first run refuses empty, blank, and non-string robot in Phase 1 without writing anything', T, async (t) => {
    for (const [label, bad] of BAD_ROBOTS) {
      await t.test(label, async (st) => {
        const w = world(st);
        const r = await runSetup({ harness: 'codex', robot: bad, ...w.deps() });
        assert.equal(r.ok, false, `expected refusal for robot=${JSON.stringify(bad)}`);
        assert.ok(!r.incomplete, `must be Phase 1 refusal, not incomplete: ${JSON.stringify(r)}`);
        assert.deepEqual(r.changes, []);
        assert.ok(
          r.problems.some((p) => p.includes('--robot')),
          `problem must name --robot: ${JSON.stringify(r.problems)}`,
        );
        assert.equal(fs.existsSync(w.dir('codex')), false, 'must write nothing on first run');
        assert.deepEqual(
          w.google.calls.filter((c) => WRITES.includes(c.op)),
          [],
          'must make no Pub/Sub writes',
        );
      });
    }
  });

  // Requirement: item 4 — repeat run refuses blank/non-string robot in Phase 1 and preserves saved robot in config.json.
  test('4b. repeat run refuses empty, blank, and non-string robot and leaves existing config.json (and saved robot) untouched', T, async (t) => {
    for (const [label, bad] of BAD_ROBOTS) {
      await t.test(label, async (st) => {
        const { w, dir } = await setUpCodex(st, { robot: ROBOT });
        const beforeSnap = snapshot(w.home);
        const mark = w.google.mark();

        const r = await runSetup({ harness: 'codex', robot: bad, ...w.deps() });
        assert.equal(r.ok, false, `expected refusal for repeat robot=${JSON.stringify(bad)}`);
        assert.ok(!r.incomplete, `must be Phase 1 refusal: ${JSON.stringify(r)}`);
        assert.deepEqual(r.changes, []);
        assert.ok(
          r.problems.some((p) => p.includes('--robot')),
          `problem must name --robot: ${JSON.stringify(r.problems)}`,
        );
        assert.deepEqual(snapshot(w.home), beforeSnap, 'existing files must remain untouched');
        assert.equal(readJson(path.join(dir, CONFIG_FILE)).robot, ROBOT, 'saved robot must remain intact');
        assert.deepEqual(
          w.google.since(mark).filter((c) => WRITES.includes(c.op)),
          [],
          'must make no Pub/Sub writes',
        );
      });
    }
  });

  // Requirement: item 4 — CLI --robot "" and --robot "   " exit 1 with problem: on stderr and write nothing.
  test('4c. CLI setup --robot "" and --robot "   " exit 1 with problem: on stderr and write nothing (first run and repeat run)', T, async (t) => {
    for (const bad of ['', '   ']) {
      await t.test(`first run --robot ${JSON.stringify(bad)}`, async (st) => {
        const w = world(st);
        const res = await runCli(w, ['setup', '--harness', 'codex', '--robot', bad]);
        assert.equal(res.code, 1, `OUT:\n${res.out}\nERR:\n${res.err}`);
        assert.ok(
          res.errLines.some((l) => l.startsWith('problem: ') && l.includes('--robot')),
          `expected problem naming --robot on stderr:\n${res.err}`,
        );
        assert.equal(fs.existsSync(w.dir('codex')), false, 'must write nothing');
      });

      await t.test(`repeat run --robot ${JSON.stringify(bad)}`, async (st) => {
        const { w, dir } = await setUpCodex(st, { robot: ROBOT });
        const beforeSnap = snapshot(w.home);
        const res = await runCli(w, ['setup', '--harness', 'codex', '--robot', bad]);
        assert.equal(res.code, 1, `OUT:\n${res.out}\nERR:\n${res.err}`);
        assert.ok(
          res.errLines.some((l) => l.startsWith('problem: ') && l.includes('--robot')),
          `expected problem naming --robot on stderr:\n${res.err}`,
        );
        assert.deepEqual(snapshot(w.home), beforeSnap);
        assert.equal(readJson(path.join(dir, CONFIG_FILE)).robot, ROBOT);
      });
    }
  });

  // Positive contrast: omitting --robot on rerun keeps saved robot (or null if none).
  test('4d. contrast: omitting --robot on rerun keeps saved robot or null', T, async (t) => {
    {
      const { w, dir } = await setUpCodex(t, { robot: ROBOT });
      const r = await runSetup({ harness: 'codex', ...w.deps() });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.equal(r.alreadySetUp, true);
      assert.equal(readJson(path.join(dir, CONFIG_FILE)).robot, ROBOT);
    }
    {
      const { w, dir } = await setUpCodex(t);
      const r = await runSetup({ harness: 'codex', ...w.deps() });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.equal(r.alreadySetUp, true);
      assert.equal(readJson(path.join(dir, CONFIG_FILE)).robot, null);
    }
  });
});

// ============================================================
// Item 5: Cancelled `friends add` while waiting (core/tools.js)
// ============================================================

describe('friends add cancelled while waiting returns cancelled, not queued', () => {
  // Requirement: item 5 — friends remove cancels pending add while add is waiting -> status: 'cancelled'.
  test('5a. friends remove cancels an in-flight friends add while waiting for the mailroom', T, async (t) => {
    const ctx = setupStore(t, { prefix: 'issue146-cancel-remove-', acquire: false });
    putCard(ctx.store, C);
    let removeDone;
    const tools = createTools({
      store: ctx.store,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      robot: null,
      submitTimeoutMs: 3000,
      pollMs: 10,
      clock: () => NOW,
      kick() {
        // As soon as `add` queues its row and kicks the mailroom, remove cancels it while `add` waits.
        removeDone = tools.friends({ action: 'remove', code: codeOf(C) });
      },
    });

    const addRes = await tools.friends({ action: 'add', code: codeOf(C) });
    const remRes = await removeDone;
    assert.equal(remRes.status, 'removed');
    assert.equal(addRes.status, 'cancelled', `expected cancelled, got ${JSON.stringify(addRes)}`);
    assert.equal(addRes.text, `cancelled: ${ADDRESS.get(C)} was removed`);
  });

  // Requirement: item 5 — mailroom processes add and addFriend returns { outcome: 'cancelled' } (removed_at > queued).
  test('5b. mailroom addFriend returning cancelled (removed_at > queued) resolves waiting friends add as cancelled', T, async (t) => {
    const ctx = setupStore(t, { prefix: 'issue146-cancel-mailroom-', acquire: false });
    putCard(ctx.store, C);
    // Give C a kept hello so removeFriend records removed_at cleanly.
    keptHelloOn(ctx.store, A, C, { now: NOW - MINUTE });

    const tools = createTools({
      store: ctx.store,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      robot: null,
      submitTimeoutMs: 3000,
      pollMs: 10,
      clock: () => NOW,
    });

    const pendingAdd = tools.friends({ action: 'add', code: codeOf(C) });

    // Wait until the pending `add` row is in the outbox (created at NOW).
    await waitFor(
      () => ctx.store.db.prepare(`SELECT 1 FROM outbox WHERE kind = 'add' AND status = 'pending'`).get(),
      { timeoutMs: 2000, what: 'pending add row in outbox' },
    );

    // Record a removal strictly after the add was queued (without touching the outbox row directly).
    const rem = removeFriend(ctx.store, { peerId: C.id, now: NOW + 1000 });
    assert.equal(rem.outcome, 'removed', 'set-up: peer marked removed after add was queued');

    // Now the real publisher processes the pending add row; addFriend returns { outcome: 'cancelled' }.
    const lease = new Lease(ctx.store, { holder: 'test-holder', takeoverMs: 60_000, renewMs: 60_000 });
    ctx.s.onCleanup(() => lease.release());
    assert.equal(lease.tryAcquire(), true, 'set-up: test holder takes lease');
    const handler = createPublisher({
      lease,
      identity: A,
      pubsub: {
        async publish(topic, messages, opts) {
          opts?.guard?.();
          return messages.map((_, i) => `srv-${i}`);
        },
      },
      account: ACCOUNT_A,
      tokens: {
        async idToken() { throw new Error('no robot'); },
        async accessToken() { throw new Error('no access token'); },
      },
      clock: () => NOW + 2000,
    });
    await runOutbox(lease, handler);

    const addRes = await pendingAdd;
    assert.equal(addRes.status, 'cancelled', `expected cancelled, got ${JSON.stringify(addRes)}`);
    assert.equal(addRes.text, `cancelled: ${ADDRESS.get(C)} was removed`);
  });
});

// ============================================================
// Item 6: `inbox` single-transaction identity read (core/tools.js)
// ============================================================

describe('inbox resolves chat identity in the same transaction as readInbox', () => {
  const C1 = '0b7f9a52-6c1e-4d0b-8f3e-146000000001';
  const C2 = '0b7f9a52-6c1e-4d0b-8f3e-146000000002';

  async function deliver(ctx, messages, now = NOW) {
    const out = await receive.receiveBatch({
      lease: ctx.lease,
      pubsub: fakePubSub(),
      subscription: `inbox-${idText(A.id)}`,
      identity: A,
      batch: messages.map((m) => m.pulled),
      now,
      certs,
    });
    for (const r of out.results) assert.equal(r.result, 'stored', `set-up: stored (${JSON.stringify(r)})`);
  }

  // The first lines of notices, not Heyfleet's closing line below a text, which starts the same way.
  const firstLines = (text) => text.split('\n').filter((l) => l.startsWith('[heyfleet notice — ') && !l.startsWith('[heyfleet notice — end of the text of the sender.'));

  // Requirement: item 6 — 0 unread notices when another chat takes (bot, name) during onInboxRead:
  // returns `no unread notices for <bot>/<name>`, never leaking raw chat id.
  test('6a. 0 unread notices when another chat takes (bot, name) during onInboxRead returns bot/name and never leaks raw chat id', T, async (t) => {
    const ctx = setupStore(t, { prefix: 'issue146-inbox-empty-' });
    assert.equal(setChat(ctx.store, { chat: C1, bot: 'kq', name: 'home', now: NOW }).status, 'set');

    let moved = false;
    const tools = createTools({
      store: ctx.store,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      robot: null,
      clock: () => NOW,
      onInboxRead(store) {
        const res = setChat(store, { chat: C2, bot: 'kq', name: 'home', now: NOW + 1 });
        assert.equal(res.status, 'set');
        moved = true;
      },
    });

    const out = await tools.inbox({}, { chat: C1 });
    assert.equal(moved, true, 'set-up: onInboxRead moved kq/home to C2');
    assert.deepEqual(chatIdentity(ctx.store, C2), { bot: 'kq', name: 'home' });
    assert.equal(chatIdentity(ctx.store, C1), null);
    assert.equal(out.status, 'ok');
    assert.deepEqual(out.notices, []);
    assert.equal(out.text, 'no unread notices for kq/home');
    assert.ok(!out.text.includes(C1), `must never leak raw harness chat id: ${out.text}`);
  });

  // Requirement: item 6 — unread direct notice + fallback notice when another chat takes (main, home) during onInboxRead:
  // direct notice has NO spurious `for main` header; fallback notice keeps `for kx`.
  test('6b. unread notices when another chat takes (main, home) during onInboxRead wrap direct notice without spurious "for main" and keep "for kx" on fallback', T, async (t) => {
    // An answer holds one notice (2026-12-24), and the chat has lost its name after
    // the first one: so each notice comes first once, in a store of its own.
    const headers = [];
    for (const [toBot, body] of [['main', 'direct to main'], ['kx', 'fallback for kx']]) {
      const ctx = setupStore(t, { prefix: 'issue146-inbox-unread-', acquire: true });
      befriendOn(ctx.store, A, B);
      assert.equal(setChat(ctx.store, { chat: C1, bot: 'main', name: 'home', now: NOW }).status, 'set');

      await deliver(ctx, [notice({ n: 1, toBot, body })]);

      let moved = false;
      const tools = createTools({
        store: ctx.store,
        identity: A,
        address: ADDRESS_A,
        account: ACCOUNT_A,
        robot: null,
        clock: () => NOW,
        onInboxRead(store) {
          const res = setChat(store, { chat: C2, bot: 'main', name: 'home', now: NOW + 1 });
          assert.equal(res.status, 'set');
          moved = true;
        },
      });

      const out = await tools.inbox({}, { chat: C1 });
      assert.equal(moved, true, 'set-up: onInboxRead moved main/home to C2');
      assert.equal(out.status, 'ok');
      assert.deepEqual(out.notices.map((n) => n.body), [body]);
      assert.equal(firstLines(out.text).length, 1, out.text);
      headers.push(...firstLines(out.text));
    }

    assert.doesNotMatch(headers[0], /\bfor main[,\]]/, `direct notice must not get spurious "for main": ${headers[0]}`);
    assert.match(headers[1], /\bfor kx[,\]]/, `fallback notice must still show "for kx": ${headers[1]}`);
  });
});

// ============================================================
// Item 7: `rotate` three truthful post-rotation outcomes
// ============================================================

describe('rotate reports all three post-rotation outcomes truthfully', { skip: SKIP }, () => {
  // Requirement: item 7 case 1 — card publish threw -> ok: false, card: 'pending', unconfirmed wording, CLI exits 1.
  test('7a. case 1 (card publish threw): ok false, rotated true, card pending, unconfirmed wording with reason and warning not to rotate again, CLI exits 1', T, async (t) => {
    // API check
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));
      w.google.fail('publish', { code: 'PERMISSION_DENIED' });

      const res = await rotate({ harness: 'codex', ...w.deps() });
      const after = identityFromFile(dir);

      assert.equal(res.ok, false);
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'pending');
      assert.equal(res.code, after.code);
      assert.equal(res.friendsQueued, 1);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 1);
      assert.equal(res.problems.length, 1, JSON.stringify(res));
      assert.deepEqual(res.notes, []);
      assert.match(res.problems[0], /not confirmed that the new card is published/i, res.problems[0]);
      assert.doesNotMatch(res.problems[0], /was not published/i, res.problems[0]);
      assert.match(res.problems[0], /PERMISSION_DENIED/i, res.problems[0]);
      assert.match(res.problems[0], /do not run rotate again/i, res.problems[0]);
      assert.match(res.problems[0], /mailroom|finish setup|set up/i, res.problems[0]);
      assertNoCliOrder(res.problems[0], '7a unconfirmed card problem');
    }

    // CLI check
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));
      w.google.fail('publish', { code: 'PERMISSION_DENIED' });

      const cli = await runCli(w, ['rotate', '--harness', 'codex']);
      const after = identityFromFile(dir);

      assert.equal(cli.code, 1);
      assert.ok(
        cli.errLines.some(
          (l) =>
            l.startsWith('problem: ') &&
            /not confirmed that the new card is published/i.test(l) &&
            /do not run rotate again/i.test(l),
        ),
        `expected problem with unconfirmed wording and do not run rotate again on stderr:\n${cli.err}`,
      );
      assert.ok(!cli.err.includes('was not published'), cli.err);
      assert.ok(
        (cli.out + cli.err).includes(`new friend code: ${after.code}`),
        `expected new friend code:\nOUT:\n${cli.out}\nERR:\n${cli.err}`,
      );
    }
  });

  // Requirement: item 7 case 2 — card published, sending queued rotate notices stops (LEASE_LOST) ->
  // ok: true, card: 'published', problems: [], one note with pending count + exact reason + do not run rotate again + mailroom sends later; CLI exits 0.
  test('7b. case 2 (card published, outbox drain stops on LEASE_LOST): ok true, card published, truthful note with pending count and reason, CLI exits 0', T, async (t) => {
    // API check (with 2 friends: 1 published before lease lost, 1 pending -> verifies exact counts and reason)
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => {
        befriendOn(store, before.identity, B, { now: w.T - DAY });
        befriendOn(store, before.identity, C, { now: w.T - DAY });
      });

      const requests = stubFetch(t);
      const { makePubSub } = realPubSubFactory({
        duringToken(callNo) {
          // Call 1: publishCard succeeds. Call 2: first rotate notice succeeds. Call 3: lease lost before second rotate notice!
          if (callNo === 3) {
            setLeaseRow(path.join(dir, 'store.db'), { holder: 'other-mailroom', heartbeat: Date.now() });
          }
        },
      });

      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
      assert.equal(requests.filter((r) => r.topic === 'directory').length, 1, 'card was published');
      assert.equal(res.ok, true, `must succeed when card is published: ${JSON.stringify(res)}`);
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'published');
      assert.deepEqual(res.problems, []);
      assert.equal(res.friendsQueued, 2);
      assert.equal(res.friendsPublished, 1);
      assert.equal(res.friendsPending, 1);
      assert.equal(res.notes.length, 1, `expected one note: ${JSON.stringify(res)}`);
      const note = res.notes[0];
      assert.match(note, /1 of 2 rotate notice/i, note);
      assert.match(note, /not sent yet/i, note);
      assert.match(note, /no longer holds the mailroom lease/i, note);
      assert.match(note, /do not run rotate again/i, note);
      assert.match(note, /mailroom will send them later/i, note);
      assert.doesNotMatch(note, /publishing the new card failed/i, note);
    }

    // CLI check (1 friend, lease lost right before rotate notice)
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      stubFetch(t);
      const { makePubSub } = realPubSubFactory({
        duringToken(callNo) {
          // Call 1: publishCard succeeds. Call 2: lease lost before rotate notice.
          if (callNo === 2) {
            setLeaseRow(path.join(dir, 'store.db'), { holder: 'other-mailroom', heartbeat: Date.now() });
          }
        },
      });

      const cli = await runCli(w, ['rotate', '--harness', 'codex'], { makePubSub });
      const after = identityFromFile(dir);

      assert.equal(cli.code, 0, `expected exit 0 when card is published:\nOUT:\n${cli.out}\nERR:\n${cli.err}`);
      assert.ok(cli.outLines.includes('card: published'), cli.out);
      assert.ok(cli.outLines.includes('rotate notices: 1 queued (0 published, 1 pending)'), cli.out);
      const noteLine = cli.outLines.find((l) => l.startsWith('note: '));
      assert.ok(noteLine, `expected note: line:\n${cli.out}`);
      assert.match(noteLine, /1 of 1 rotate notice/i, noteLine);
      assert.match(noteLine, /not sent yet/i, noteLine);
      assert.match(noteLine, /no longer holds the mailroom lease/i, noteLine);
      assert.match(noteLine, /do not run rotate again/i, noteLine);
      assert.match(noteLine, /mailroom will send them later/i, noteLine);
      assert.ok(cli.outLines.includes(`previous friend code: ${before.code}`), cli.out);
      assert.ok(cli.outLines.includes(`new friend code: ${after.code}`), cli.out);
      assert.ok(/confirm/i.test(cli.out), `expected confirm reminder:\n${cli.out}`);
      assert.ok(!(cli.out + cli.err).includes('publishing the new card failed'), cli.out + cli.err);
      assert.ok(!cli.errLines.some((l) => l.startsWith('problem: ')), `must not print problem: on stderr:\n${cli.err}`);
    }
  });

  // Requirement: item 7 case 3 — all sent -> ok: true, card: 'published', problems: [], notes: [], CLI exit 0 with no note: line.
  test('7c. case 3 (all sent): ok true, card published, problems empty, notes empty, CLI exits 0 with no note: line', T, async (t) => {
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, true, JSON.stringify(res.problems));
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'published');
      assert.equal(res.friendsQueued, 1);
      assert.equal(res.friendsPublished, 1);
      assert.equal(res.friendsPending, 0);
      assert.deepEqual(res.problems, []);
      assert.deepEqual(res.notes, []);
    }

    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      const cli = await runCli(w, ['rotate', '--harness', 'codex']);
      assert.equal(cli.code, 0, cli.err);
      assert.ok(cli.outLines.includes('card: published'), cli.out);
      assert.ok(cli.outLines.includes('rotate notices: 1 queued (1 published, 0 pending)'), cli.out);
      assert.ok(!cli.outLines.some((l) => l.startsWith('note: ')), `must not print note: when all sent:\n${cli.out}`);
    }
  });

  // Requirement: item 7 — 1 friend, config.json changes (project or account) right after the last rotate notice went out
  // (friendsPublished: 1, friendsPending: 0, drain throws on a trailing row) -> ok: true, notes: [], CLI exits 0 with NO note:.
  test('7d. config.json changes project or account right after the last rotate notice went out -> notes empty, CLI exits 0 with no note:', T, async (t) => {
    for (const [field, value] of [['project', 'other-project'], ['account', OTHER]]) {
      await t.test(`API config ${field} changed after last rotate notice`, async (st) => {
        const { w, dir } = await setUpCodex(st);
        const before = identityFromFile(dir);
        withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

        stubFetch(st, {
          onRequest(rec) {
            // Right as the rotate notice goes out, enqueue a trailing user notice so runOutbox
            // hits a next row after committing the rotate notice as done.
            if (rec.kinds.includes('rotate')) {
              queueWaitingNotice(dir, { toPeer: B, now: w.T, n: 88 });
            }
          },
        });
        const { makePubSub, tokens } = realPubSubFactory({
          duringToken(callNo) {
            // Call 1: publishCard. Call 2: rotate notice (succeeds & commits).
            // Call 3: trailing user notice -> config changes, causing runOutbox to throw CONFIG_CHANGED!
            if (callNo === 3) patchConfig(dir, { [field]: value });
          },
        });

        const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
        assert.equal(tokens.calls, 3, `set-up: third token lookup ran so runOutbox threw after last rotate notice (calls=${tokens.calls})`);
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.rotated, true);
        assert.equal(res.card, 'published');
        assert.equal(res.friendsQueued, 1);
        assert.equal(res.friendsPublished, 1);
        assert.equal(res.friendsPending, 0);
        assert.deepEqual(res.problems, []);
        assert.deepEqual(res.notes, [], `nothing pending -> must emit no note: ${JSON.stringify(res.notes)}`);
      });
    }

    // CLI check
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      stubFetch(t, {
        onRequest(rec) {
          if (rec.kinds.includes('rotate')) {
            queueWaitingNotice(dir, { toPeer: B, now: w.T, n: 89 });
          }
        },
      });
      const { makePubSub, tokens } = realPubSubFactory({
        duringToken(callNo) {
          if (callNo === 3) patchConfig(dir, { project: 'other-project' });
        },
      });

      const cli = await runCli(w, ['rotate', '--harness', 'codex'], { makePubSub });
      assert.equal(tokens.calls, 3, 'set-up: trailing row triggered CONFIG_CHANGED');
      assert.equal(cli.code, 0, `OUT:\n${cli.out}\nERR:\n${cli.err}`);
      assert.ok(cli.outLines.includes('rotate notices: 1 queued (1 published, 0 pending)'), cli.out);
      assert.ok(!cli.outLines.some((l) => l.startsWith('note: ')), `must not print note: when friendsPending === 0:\n${cli.out}`);
    }
  });

  // Requirement: item 7 — 0 friends, lease lost or config.json account changed right after publishCard ->
  // ok: true, friendsQueued: 0, friendsPending: 0, notes: [], CLI exits 0 with NO note:.
  test('7e. 0 friends with lease lost or config account changed right after publishCard -> notes empty, CLI exits 0 with no note:', T, async (t) => {
    // Subtest A: 0 friends, empty outbox, lease lost right after publishCard commits card-published (API + CLI).
    await t.test('0 friends, lease lost right after publishCard commit (API)', async (st) => {
      const { w, dir } = await setUpCodex(st);
      const storeFile = path.join(dir, 'store.db');
      const watch = afterCardPublishedCommit(st, storeFile, () => {
        setLeaseRow(storeFile, { holder: 'other-mailroom', heartbeat: Date.now() });
      });

      const res = await rotate({ harness: 'codex', ...w.deps() });
      watch.stop();
      assert.equal(watch.fired, 1, 'set-up: lease stolen right after card-published committed');
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'published');
      assert.equal(res.friendsQueued, 0);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 0);
      assert.deepEqual(res.problems, []);
      assert.deepEqual(res.notes, [], `0 friends pending -> must emit no note: ${JSON.stringify(res.notes)}`);
    });

    await t.test('0 friends, lease lost right after publishCard commit (CLI)', async (st) => {
      const { w, dir } = await setUpCodex(st);
      const storeFile = path.join(dir, 'store.db');
      const watch = afterCardPublishedCommit(st, storeFile, () => {
        setLeaseRow(storeFile, { holder: 'other-mailroom', heartbeat: Date.now() });
      });

      const cli = await runCli(w, ['rotate', '--harness', 'codex']);
      watch.stop();
      assert.equal(watch.fired, 1, 'set-up: lease stolen right after card-published committed');
      assert.equal(cli.code, 0, `OUT:\n${cli.out}\nERR:\n${cli.err}`);
      assert.ok(cli.outLines.includes('card: published'), cli.out);
      assert.ok(!cli.outLines.some((l) => l.startsWith('note: ')), `must not print note: with 0 friends:\n${cli.out}`);
    });

    // Subtest B: 0 friends, waiting non-rotate notice in outbox, config account changes during drain -> runOutbox throws CONFIG_CHANGED, yet 0 friends pending -> no note.
    await t.test('0 friends, config.json account changed after publishCard during outbox drain -> notes empty', async (st) => {
      const { w, dir } = await setUpCodex(st);
      // Queue a non-rotate notice row so runOutbox invokes topicsReader and throws CONFIG_CHANGED while friendsQueued is 0.
      queueWaitingNotice(dir, { toPeer: B, now: w.T, n: 91 });

      stubFetch(st);
      const { makePubSub } = realPubSubFactory({
        onMake() {},
        duringToken(callNo) {
          if (callNo === 2) patchConfig(dir, { account: OTHER });
        },
      });
      // Make sure config changes right after publishCard commit even if waiting notice doesn't reach token lookup (not friends).
      const storeFile = path.join(dir, 'store.db');
      const watch = afterCardPublishedCommit(st, storeFile, () => {
        patchConfig(dir, { account: OTHER });
      });

      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
      watch.stop();
      assert.equal(watch.fired, 1, 'set-up: account changed right after card-published committed');
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.card, 'published');
      assert.equal(res.friendsQueued, 0);
      assert.equal(res.friendsPending, 0);
      assert.deepEqual(res.problems, []);
      assert.deepEqual(res.notes, [], `0 friends pending -> must emit no note: ${JSON.stringify(res.notes)}`);
    });
  });

  // Requirement: item 7 — Google answers HTTP 503 (2 friends) and offline ENOTFOUND (1 friend) on messages
  // while directory card publish succeeds -> ok: true, card: 'published', exact counts, one pending note, CLI exits 0.
  test('7f. HTTP 503 (2 friends) and offline ENOTFOUND (1 friend) on messages only -> ok true, card published, exact counts, pending note, CLI exits 0', T, async (t) => {
    // Subtest A: HTTP 503 on messages with 2 friends (API + CLI)
    await t.test('HTTP 503 on messages (2 friends) — API', async (st) => {
      const { w, dir } = await setUpCodex(st);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => {
        befriendOn(store, before.identity, B, { now: w.T - DAY });
        befriendOn(store, before.identity, C, { now: w.T - DAY });
      });

      stubFetch(st, {
        onRequest(rec) {
          if (rec.topic === 'messages') {
            return new Response(
              JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'Service Unavailable' } }),
              { status: 503, headers: { 'Content-Type': 'application/json' } },
            );
          }
        },
      });
      const { makePubSub } = realPubSubFactory();

      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'published');
      assert.deepEqual(res.problems, []);
      assert.equal(res.friendsQueued, 2);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 2);
      assert.equal(res.notes.length, 1, `expected one pending note: ${JSON.stringify(res.notes)}`);
      const note = res.notes[0];
      assert.match(note, /2 of 2 rotate notice/i, note);
      assert.match(note, /not sent yet/i, note);
      assert.match(note, /do not run rotate again/i, note);
      assert.match(note, /mailroom will send them later/i, note);
    });

    await t.test('HTTP 503 on messages (2 friends) — CLI', async (st) => {
      const { w, dir } = await setUpCodex(st);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => {
        befriendOn(store, before.identity, B, { now: w.T - DAY });
        befriendOn(store, before.identity, C, { now: w.T - DAY });
      });

      stubFetch(st, {
        onRequest(rec) {
          if (rec.topic === 'messages') {
            return new Response(
              JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'Service Unavailable' } }),
              { status: 503, headers: { 'Content-Type': 'application/json' } },
            );
          }
        },
      });
      const { makePubSub } = realPubSubFactory();

      const cli = await runCli(w, ['rotate', '--harness', 'codex'], { makePubSub });
      assert.equal(cli.code, 0, `OUT:\n${cli.out}\nERR:\n${cli.err}`);
      assert.ok(cli.outLines.includes('card: published'), cli.out);
      assert.ok(cli.outLines.includes('rotate notices: 2 queued (0 published, 2 pending)'), cli.out);
      const noteLine = cli.outLines.find((l) => l.startsWith('note: '));
      assert.ok(noteLine, `expected note: line:\n${cli.out}`);
      assert.match(noteLine, /2 of 2 rotate notice/i, noteLine);
      assert.match(noteLine, /not sent yet/i, noteLine);
      assert.match(noteLine, /do not run rotate again/i, noteLine);
      assert.match(noteLine, /mailroom will send them later/i, noteLine);
      assert.ok(!cli.errLines.some((l) => l.startsWith('problem: ')), cli.err);
    });

    // Subtest B: offline ENOTFOUND on messages with 1 friend (API + CLI)
    await t.test('offline ENOTFOUND on messages (1 friend) — API', async (st) => {
      const { w, dir } = await setUpCodex(st);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      stubFetch(st, {
        onRequest(rec) {
          if (rec.topic === 'messages') {
            throw Object.assign(new TypeError('fetch failed'), {
              cause: Object.assign(new Error('getaddrinfo ENOTFOUND pubsub.googleapis.com'), { code: 'ENOTFOUND' }),
            });
          }
        },
      });
      const { makePubSub } = realPubSubFactory();

      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'published');
      assert.deepEqual(res.problems, []);
      assert.equal(res.friendsQueued, 1);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 1);
      assert.equal(res.notes.length, 1, `expected one pending note: ${JSON.stringify(res.notes)}`);
      const note = res.notes[0];
      assert.match(note, /1 of 1 rotate notice/i, note);
      assert.match(note, /not sent yet/i, note);
      assert.match(note, /do not run rotate again/i, note);
      assert.match(note, /mailroom will send them later/i, note);
    });

    await t.test('offline ENOTFOUND on messages (1 friend) — CLI', async (st) => {
      const { w, dir } = await setUpCodex(st);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      stubFetch(st, {
        onRequest(rec) {
          if (rec.topic === 'messages') {
            throw Object.assign(new TypeError('fetch failed'), {
              cause: Object.assign(new Error('getaddrinfo ENOTFOUND pubsub.googleapis.com'), { code: 'ENOTFOUND' }),
            });
          }
        },
      });
      const { makePubSub } = realPubSubFactory();

      const cli = await runCli(w, ['rotate', '--harness', 'codex'], { makePubSub });
      assert.equal(cli.code, 0, `OUT:\n${cli.out}\nERR:\n${cli.err}`);
      assert.ok(cli.outLines.includes('card: published'), cli.out);
      assert.ok(cli.outLines.includes('rotate notices: 1 queued (0 published, 1 pending)'), cli.out);
      const noteLine = cli.outLines.find((l) => l.startsWith('note: '));
      assert.ok(noteLine, `expected note: line:\n${cli.out}`);
      assert.match(noteLine, /1 of 1 rotate notice/i, noteLine);
      assert.match(noteLine, /do not run rotate again/i, noteLine);
      assert.match(noteLine, /mailroom will send them later/i, noteLine);
    });
  });

  // Requirement: item 7 — running mailroom publishes card (card: 'mailroom') while 1 rotate notice is still pending
  // -> ok: true, card: 'mailroom', friendsPending: 1, notes.length === 1 with same pending note; CLI exits 0.
  test('7g. running mailroom publishes card while rotate notice is still pending -> ok true, card mailroom, pending note', T, async (t) => {
    // API check
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      const holdStore = openStore(path.join(dir, 'store.db'));
      w.s.onCleanup(() => holdStore.close());
      const lease = new Lease(holdStore, { holder: 'live-mailroom', renewMs: 60_000 });
      w.s.onCleanup(() => lease.release());
      assert.equal(lease.tryAcquire(), true);

      let fakeNow = w.T + 1000;
      let sleeps = 0;
      const res = await rotate({
        harness: 'codex',
        ...w.deps({
          now: () => fakeNow,
          leaseWaitMs: 200,
          leasePollMs: 15,
          sleep: async (ms) => {
            sleeps += 1;
            fakeNow += ms;
            if (sleeps === 1) {
              // Mailroom publishes the new card, leaving the queued rotate notice still pending.
              await publishCard({
                lease,
                pubsub: w.google.makePubSub({ project: PROJECT, account: OWNER }),
                identity: readIdentity(dir),
                address: 'owner/mac-mini/codex',
                account: OWNER,
                project: PROJECT,
                now: fakeNow,
              });
            }
          },
        }),
      });

      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'mailroom');
      assert.deepEqual(res.problems, []);
      assert.equal(res.friendsQueued, 1);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 1);
      assert.equal(res.notes.length, 1, `expected one pending note when mailroom published card with pending rotate notice: ${JSON.stringify(res.notes)}`);
      const note = res.notes[0];
      assert.match(note, /1 of 1 rotate notice/i, note);
      assert.match(note, /not sent yet/i, note);
      assert.match(note, /do not run rotate again/i, note);
      assert.match(note, /mailroom will send them later/i, note);
    }

    // CLI check
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      const holdStore = openStore(path.join(dir, 'store.db'));
      w.s.onCleanup(() => holdStore.close());
      const lease = new Lease(holdStore, { holder: 'live-mailroom', renewMs: 60_000 });
      w.s.onCleanup(() => lease.release());
      assert.equal(lease.tryAcquire(), true);

      let fakeNow = w.T + 1000;
      let sleeps = 0;
      const cli = await runCli(w, ['rotate', '--harness', 'codex'], {
        now: () => fakeNow,
        leaseWaitMs: 200,
        leasePollMs: 15,
        sleep: async (ms) => {
          sleeps += 1;
          fakeNow += ms;
          if (sleeps === 1) {
            await publishCard({
              lease,
              pubsub: w.google.makePubSub({ project: PROJECT, account: OWNER }),
              identity: readIdentity(dir),
              address: 'owner/mac-mini/codex',
              account: OWNER,
              project: PROJECT,
              now: fakeNow,
            });
          }
        },
      });

      assert.equal(cli.code, 0, `OUT:\n${cli.out}\nERR:\n${cli.err}`);
      assert.ok(cli.outLines.includes('card: the running mailroom published it'), cli.out);
      assert.ok(cli.outLines.includes('rotate notices: 1 queued (0 published, 1 pending)'), cli.out);
      assert.ok(
        cli.outLines.some((l) => l.startsWith('note: ') && /1 of 1 rotate notice/i.test(l) && /do not run rotate again/i.test(l)),
        `expected note: line:\n${cli.out}`,
      );
    }
  });

  // Requirement: item 7 — lease lost AFTER Google accepted the card and before local commit,
  // AND publishCard timing out -> both return ok: false, card: 'pending', notes: [], unconfirmed wording (NOT "was not published").
  test('7h. lease lost after Google accepted card before commit, and publishCard timeout -> unconfirmed wording (never "was not published")', T, async (t) => {
    // Subtest A: lease lost AFTER Google accepted the card and before publishCard commits locally
    await t.test('lease lost after Google accepted card and before commit', async (st) => {
      const { w, dir } = await setUpCodex(st);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      const requests = stubFetch(st, {
        onRequest(rec) {
          // Google accepts the card publish, and before publishCard commits card-published,
          // another mailroom takes the lease -> lease.commit throws HEYFLEET_LEASE_LOST!
          if (rec.topic === 'directory') {
            setLeaseRow(path.join(dir, 'store.db'), { holder: 'other-mailroom', heartbeat: Date.now() });
          }
        },
      });
      const { makePubSub } = realPubSubFactory();

      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
      assert.equal(requests.filter((r) => r.topic === 'directory').length, 1, 'set-up: Google accepted the card');
      assert.equal(res.ok, false);
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'pending');
      assert.deepEqual(res.notes, []);
      assert.equal(res.problems.length, 1, JSON.stringify(res.problems));
      const problem = res.problems[0];
      assert.match(problem, /not confirmed that the new card is published/i, problem);
      assert.doesNotMatch(problem, /was not published/i, problem);
      assert.match(problem, /no longer holds the mailroom lease/i, problem);
      assert.match(problem, /do not run rotate again/i, problem);
      assert.match(problem, /mailroom|finish setup|set up/i, problem);
      assertNoCliOrder(problem, '7h lease-lost unconfirmed card problem');
    });

    // Subtest B: publishCard timing out (TIMEOUT) — API + CLI
    await t.test('publishCard times out (TIMEOUT) — API & CLI', async (st) => {
      const makeTimeoutPubSub = () => ({
        async publish() {
          throw new PubSubError('TIMEOUT', 'publish directory: request timed out');
        },
      });

      // API
      {
        const { w, dir } = await setUpCodex(st);
        const before = identityFromFile(dir);
        withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

        const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub: makeTimeoutPubSub }) });
        assert.equal(res.ok, false);
        assert.equal(res.rotated, true);
        assert.equal(res.card, 'pending');
        assert.deepEqual(res.notes, []);
        assert.equal(res.problems.length, 1, JSON.stringify(res.problems));
        const problem = res.problems[0];
        assert.match(problem, /not confirmed that the new card is published/i, problem);
        assert.doesNotMatch(problem, /was not published/i, problem);
        assert.match(problem, /timed out/i, problem);
        assert.match(problem, /do not run rotate again/i, problem);
        assert.match(problem, /mailroom|finish setup|set up/i, problem);
        assertNoCliOrder(problem, '7h timeout unconfirmed card problem');
      }

      // CLI
      {
        const { w, dir } = await setUpCodex(st);
        const before = identityFromFile(dir);
        withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

        const cli = await runCli(w, ['rotate', '--harness', 'codex'], { makePubSub: makeTimeoutPubSub });
        const after = identityFromFile(dir);
        assert.equal(cli.code, 1);
        assert.ok(
          cli.errLines.some(
            (l) =>
              l.startsWith('problem: ') &&
              /not confirmed that the new card is published/i.test(l) &&
              /timed out/i.test(l) &&
              /do not run rotate again/i.test(l),
          ),
          `expected unconfirmed timeout problem on stderr:\n${cli.err}`,
        );
        assert.ok(!cli.err.includes('was not published'), cli.err);
        assert.ok((cli.out + cli.err).includes(`new friend code: ${after.code}`), cli.out + cli.err);
      }
    });
  });

  // Requirement: item 7 — damaged config.json (invalid JSON) written right after publishCard with 1 friend ->
  // nothing sent to messages, ok: true, card: 'published', friendsPending: 1, one note with reason + repair/setup prerequisite
  // (NOT promising "the mailroom will send them later" without repair first).
  test('7i. damaged config.json (invalid JSON) written after publishCard -> ok true, card published, note states repair/setup prerequisite with reason', T, async (t) => {
    // API check
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      const requests = stubFetch(t);
      const { makePubSub } = realPubSubFactory({
        duringToken(callNo) {
          // Call 1: publishCard succeeds. Call 2: rotate notice token lookup -> config.json damaged!
          if (callNo === 2) {
            fs.writeFileSync(path.join(dir, CONFIG_FILE), '{ not valid json', { mode: 0o600 });
          }
        },
      });

      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub }) });
      assert.deepEqual(
        requests.filter((r) => r.topic === 'messages'),
        [],
        `nothing may be published to messages after config.json is damaged: ${JSON.stringify(requests)}`,
      );
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.rotated, true);
      assert.equal(res.card, 'published');
      assert.deepEqual(res.problems, []);
      assert.equal(res.friendsQueued, 1);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 1);
      assert.equal(res.notes.length, 1, `expected one note: ${JSON.stringify(res.notes)}`);
      const note = res.notes[0];
      assert.match(note, /1 of 1 rotate notice/i, note);
      assert.match(note, /not sent yet/i, note);
      assert.match(note, /config\.json could not be read or is not valid JSON/i, note);
      assert.match(note, /do not run rotate again/i, note);
      assert.match(note, /repair config\.json/i, note);
      assert.match(note, PLAIN_SETUP_RETRY, note);
      assertNoCliOrder(note, '7i damaged config pending rotate note (API)');
      assert.doesNotMatch(note, /mailroom will send them later/i, note);
    }

    // CLI check
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));

      stubFetch(t);
      const { makePubSub } = realPubSubFactory({
        duringToken(callNo) {
          if (callNo === 2) {
            fs.writeFileSync(path.join(dir, CONFIG_FILE), '{ not valid json', { mode: 0o600 });
          }
        },
      });

      const cli = await runCli(w, ['rotate', '--harness', 'codex'], { makePubSub });
      assert.equal(cli.code, 0, `OUT:\n${cli.out}\nERR:\n${cli.err}`);
      assert.ok(cli.outLines.includes('card: published'), cli.out);
      assert.ok(cli.outLines.includes('rotate notices: 1 queued (0 published, 1 pending)'), cli.out);
      const noteLine = cli.outLines.find((l) => l.startsWith('note: '));
      assert.ok(noteLine, `expected note: line:\n${cli.out}`);
      assert.match(noteLine, /config\.json could not be read or is not valid JSON/i, noteLine);
      assert.match(noteLine, /repair config\.json/i, noteLine);
      assert.match(noteLine, PLAIN_SETUP_RETRY, noteLine);
      assert.match(noteLine, /do not run rotate again/i, noteLine);
      assertNoCliOrder(noteLine, '7i damaged config pending rotate note (CLI)');
      assert.doesNotMatch(noteLine, /mailroom will send them later/i, noteLine);
      assert.ok(!cli.errLines.some((l) => l.startsWith('problem: ')), cli.err);
    }
  });
});

// ============================================================
// Item 8: Project ID check via `validProject` in `rotate` and `connect`
// ============================================================

describe('validProject exported and enforced in rotate and connect', { skip: SKIP }, () => {
  // Requirement: item 8 — validProject exported from core/setup.js with exact boundary & invalid rules.
  test('8a. setupMod.validProject validates standard GCP project IDs (6–30 chars, boundaries, invalid cases)', () => {
    assert.equal(typeof setupMod.validProject, 'function', 'core/setup.js must export validProject');

    const valid30 = `a${'0-123456789'.repeat(2)}abcdefz`;
    assert.equal(valid30.length, 30);
    for (const ok of ['a12345', 'a-b-c0', 'example-project', valid30]) {
      assert.equal(setupMod.validProject(ok), ok, `valid project rejected: ${JSON.stringify(ok)}`);
    }

    const tooLong31 = `a${'b'.repeat(29)}c`;
    assert.equal(tooLong31.length, 31);
    for (const bad of [
      'a1234', // 5 chars
      tooLong31, // 31 chars
      'BadProj',
      'bad/id',
      '1abcde',
      '-abcde',
      'abcdef-',
      'example.com:proj',
      'bad proj',
      ' proj-a',
      'proj-a ',
      'proj-a\n',
      'bad_id',
      'bad.id',
      '',
      '   ',
      '(unset)',
      null,
      undefined,
      123456,
      { id: 'proj-a' },
    ]) {
      assert.equal(setupMod.validProject(bad), undefined, `invalid project accepted: ${JSON.stringify(bad)}`);
    }
  });

  // Requirement: item 8 — rotate refuses invalid saved config.project in Phase 1 before making keys or Pub/Sub calls.
  test('8b. rotate refuses invalid saved config.project in Phase 1, leaves identity.json unchanged, makes no Pub/Sub calls; CLI exits 1 without new friend code', T, async (t) => {
    const INVALID_SAVED = ['BadProj', 'bad/id', 'a1234', 'abcdef-', 'example.com:proj', 'bad proj', 123456];

    for (const bad of INVALID_SAVED) {
      await t.test(`rotate API project=${JSON.stringify(bad)}`, async (st) => {
        const { w, dir } = await setUpCodex(st);
        const before = identityFromFile(dir);
        withDirStore(dir, (store) => befriendOn(store, before.identity, B, { now: w.T - DAY }));
        patchConfig(dir, { project: bad });

        const idBytesBefore = fs.readFileSync(path.join(dir, 'identity.json'));
        const madeBefore = w.google.made.length;
        const callsBefore = w.google.calls.length;

        const res = await rotate({ harness: 'codex', ...w.deps() });
        assert.equal(res.ok, false, `expected Phase 1 refusal for ${JSON.stringify(bad)}: ${JSON.stringify(res)}`);
        assert.equal(res.rotated, false);
        assert.ok(
          res.problems.some((p) => p.includes('--project')),
          `problem must name --project: ${JSON.stringify(res.problems)}`,
        );
        assertNoCliOrders(res.problems, `8b rotate invalid project ${JSON.stringify(bad)}`);
        assert.ok(fs.readFileSync(path.join(dir, 'identity.json')).equals(idBytesBefore), 'identity.json must be byte-for-byte unchanged');
        assert.equal(fs.existsSync(path.join(dir, 'identity.next.json')), false, 'no identity.next.json created');
        withDirStore(dir, (store) => {
          assert.equal(store.getState('pending-rotation'), null, 'no pending-rotation state');
          assert.equal(
            store.db.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE kind = 'rotate'`).get().n,
            0,
            'no rotate outbox rows',
          );
        });
        assert.equal(w.google.made.length, madeBefore, 'no Pub/Sub client created');
        assert.equal(w.google.calls.length, callsBefore, 'no Pub/Sub call made');
      });
    }

    // CLI check
    {
      const { w, dir } = await setUpCodex(t);
      const idBytesBefore = fs.readFileSync(path.join(dir, 'identity.json'));
      patchConfig(dir, { project: 'BadProj' });

      const cli = await runCli(w, ['rotate', '--harness', 'codex']);
      assert.equal(cli.code, 1);
      assert.ok(
        cli.errLines.some((l) => l.startsWith('problem: ') && l.includes('--project')),
        `expected problem naming --project on stderr:\n${cli.err}`,
      );
      assertNoCliOrder(cli.err, '8b CLI rotate invalid project');
      assert.ok(!(cli.out + cli.err).includes('new friend code:'), `must not print new friend code:\n${cli.out}\n${cli.err}`);
      assert.ok(fs.readFileSync(path.join(dir, 'identity.json')).equals(idBytesBefore));
      assert.equal(fs.existsSync(path.join(dir, 'identity.next.json')), false);
    }
  });

  // Requirement: item 8 — connect and pairsToConnect leave out an identity whose config.project fails validProject
  // (even when card-published also records that exact same invalid project string), leak nothing, connect valid peers,
  // and skip mid-run invalidation without writes.
  test('8c. connect and pairsToConnect leave out invalid config.project (even when card-published matches it) without leaking raw project/account/keys, while connecting valid peers', { timeout: 120_000 }, async (t) => {
    const CC = 'claude-code';
    const CX = 'codex';
    const OR = 'orca';

    for (const bad of ['BadProj', 'bad/id', 'a1234', 'abcdef-', 'example.com:proj', 123456]) {
      await t.test(`connect project=${JSON.stringify(bad)}`, async (st) => {
        const h = connectHome(st);
        await h.installAll(CC, CX, OR);

        // Set BOTH config.json AND store.db card-published to the exact same invalid project string!
        editConfig(h, CX, { project: bad });
        h.withStore(CX, (store) => {
          const rec = JSON.parse(store.getState('card-published'));
          rec.project = bad;
          store.setState('card-published', JSON.stringify(rec));
        });

        const cxBefore = h.dump(CX);
        const cxMe = h.me(CX);

        assert.equal(pairsToConnect({ home: h.home }), 1, 'only claude-code+orca should count');

        const r = connect({ home: h.home, now: h.now });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.deepEqual(
          r.left.map((l) => [l.harness, l.reason]),
          [[CX, 'setup']],
          `codex must be left out with reason setup: ${JSON.stringify(r)}`,
        );

        const text = r.left[0].text;
        assert.ok(text.startsWith('codex: left out:'), `must start with "codex: left out:": ${text}`);
        assertNames(text, CX, 'connect the apps again');
        assert.match(text, /\binvalid Google Cloud project ID\b/i, text);
        assert.match(text, /\bask\s+(?:your|their)\s+agent\b.*\b(?:update|fix|set|change)\b.*\bproject\b/i, text);
        assert.doesNotMatch(text, FORBIDDEN_CLI, `must not name any CLI command: ${text}`);
        assert.ok(!text.includes(String(bad)), `must NOT quote raw invalid project value "${bad}": ${text}`);
        assert.ok(!text.includes(OWNER), `must NOT leak owner account: ${text}`);
        assertNoSecret(text, cxMe.identity, 'connect left-out text');
        assertNoSecrets(deepText(r), 'connect result', cxMe.seedForms);

        assert.deepEqual(outcomes(r), { 'claude-code+orca': 'connected' });
        h.assertFriends(CC, OR);
        assert.deepEqual(h.dump(CX), cxBefore, 'left-out identity store must not be written');
      });
    }
  });

  // Requirement: item 8 — mid-run invalidation of config.project skips the pair with reason 'setup' and writes nothing.
  test('8d. connect skips pair with reason setup without writing when config.project becomes invalid mid-run', T, async (t) => {
    const CC = 'claude-code';
    const CX = 'codex';
    const h = connectHome(t);
    await h.installAll(CC, CX);
    const bad = 'BadMidRunProj';

    let spoiled = null;
    const look = insideOneLook(t, { at: 'between', afterWrites: false }, ({ second }) => {
      spoiled = second;
      editConfig(h, second, { project: bad });
      h.withStore(second, (store) => {
        const rec = JSON.parse(store.getState('card-published'));
        rec.project = bad;
        store.setState('card-published', JSON.stringify(rec));
      });
    });

    const r = connect({ home: h.home, now: h.now });
    look.stop();

    assert.equal(look.fired, 1, `set-up: stop point fired mid-run (${JSON.stringify(r)})`);
    assert.ok(spoiled, 'set-up: spoiled one side mid-run');
    const p = pairOf(r, CC, CX);
    assert.equal(p.outcome, 'skipped', JSON.stringify(p));
    assert.equal(p.reason, 'setup', JSON.stringify(p));
    assert.ok(!p.text.includes(bad), `must NOT quote raw invalid project "${bad}": ${p.text}`);
    assert.ok(!p.text.includes(OWNER), `must NOT leak account: ${p.text}`);
    assert.equal(h.rowOf(CC, CX), null, 'claude-code store must not be written');
    assert.equal(h.rowOf(CX, CC), null, 'codex store must not be written');
  });
});

// ============================================================
// Item 9: 24-hour boundary on second setup (core/setup.js)
// ============================================================

describe('24-hour (86,400,000 ms) boundary on second setup', { skip: SKIP }, () => {
  // Requirement: item 9 — 1 ms before 24 hours does NOT republish; at exactly 24 hours DOES republish.
  test('9a. second setup at T + 86,400,000 - 1 is fresh (no publish); at T + 86,400,000 republishes card', T, async (t) => {
    const w = world(t);
    let clock = w.T;

    const first = await runSetup({ harness: 'codex', ...w.deps({ now: () => clock }) });
    assert.equal(first.ok, true, JSON.stringify(first.problems));
    assert.equal(first.card, 'published');

    // 1 ms before 24 hours: fresh, no publish.
    clock = w.T + 86_400_000 - 1;
    const markBefore = w.google.mark();
    const justBefore = await runSetup({ harness: 'codex', ...w.deps({ now: () => clock }) });
    assert.equal(justBefore.ok, true, JSON.stringify(justBefore.problems));
    assert.equal(justBefore.card, 'fresh');
    assert.deepEqual(justBefore.changes, []);
    assert.equal(justBefore.alreadySetUp, true);
    assert.deepEqual(
      w.google.ops(w.google.since(markBefore), 'publish'),
      [],
      'must not publish 1 ms before 24 hours',
    );

    // Exactly 24 hours: publishes card again.
    clock = w.T + 86_400_000;
    const markAt = w.google.mark();
    const at24h = await runSetup({ harness: 'codex', ...w.deps({ now: () => clock }) });
    assert.equal(at24h.ok, true, JSON.stringify(at24h.problems));
    assert.equal(at24h.card, 'published');
    assert.deepEqual(at24h.changes, ['card']);
    assert.equal(at24h.alreadySetUp, false);
    assert.equal(
      w.google.ops(w.google.since(markAt), 'publish').length,
      1,
      'must publish card at exactly 24 hours',
    );
  });
});
