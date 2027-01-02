// Tests of core/rotate.js, core/cli.js (`heyfleet rotate`),
// and the end-to-end two-tool-server live rotation flow without restart.
// Spec:
//   - openspec/specs/identity-and-friends/spec.md
//     ("New keys keep the same inbox", "Private keys stay inside Heyfleet's code")
//   - openspec/specs/harness-plugins/spec.md
//     ("Setup and doctor", "The same tools everywhere")
//   - docs/design.md
//     ("On each machine", "Friend states")
//
// core/rotate.js is imported dynamically so every test runs to a clean failure
// even before the module exists. All temp folders live under scratch(t).

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { main as cliMain } from '../../core/cli.js';
import { TokenError } from '../../core/gcloud-tokens.js';
import { setup as runSetup, doctor as runDoctor } from '../../core/setup.js';
import { loadOrCreateIdentity, readIdentity } from '../../core/identity.js';
import * as identityMod from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { idText, isFriend, removeFriend } from '../../core/friends.js';
import { cardKeys, getCard, readCard } from '../../core/directory.js';
import { friendCode } from '../../core/friend-code.js';
import { startMailroom } from '../../core/mailroom.js';
import { startToolServer } from '../../core/tool-server.js';
import * as receive from '../../core/receive.js';
import { issueTicket } from '../../core/chats.js';
import { scratch, holdLeaseClock } from './helpers/procs.js';
import { heldClock } from './fixtures/held-clock.js';
import { fakeGoogle as fakeLiveGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { A, B, C, NOW, T0, SECOND, DAY, certs, fakePubSub } from './helpers/messages.js';
import { befriendOn, addOn, peer, codeOf, assertNoSecret } from './helpers/peers.js';
import {
  SKIP,
  OWNER,
  ROBOT,
  PROJECT,
  HARNESS_NAMES,
  world,
  identityFromFile,
  snapshot,
  modeOf,
  assertNoSecrets,
  deepText,
  captureOutput,
  sink,
} from './helpers/setup-fakes.js';
import {
  assertNoCliOrder,
  assertNoCliOrders,
  assertProjectToken,
  assertSetupRetryAction,
  assertUserOnlyDeletion,
  hasServiceToken,
  PLAIN_SETUP_RETRY,
} from './helpers/cli-diagnostics.js';
import { withoutCheckoutPath } from './helpers/checkout-path.js';

const rotateMod = () => import('../../core/rotate.js');
const D = peer(0x41, 'owner/mac-d/codex');
const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const SQLITE_BUSY = 5;
const HELD_MS = 2000; // how long another writer may hold the lock: a store set to wait less would give up
const isWindows = process.platform === 'win32';
const NO_ROOT = process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a user whom file modes bind' : false;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const named = (name) => new RegExp(`(?<![\\w.-])${escapeRe(name)}(?![\\w-])`);
const folderOf = (dir) => new RegExp(`(${escapeRe(dir)}|~/\\.heyfleet/codex)(?!/?[\\w.-]*\\w)`);

function assertInOrder(text, words) {
  let from = 0;
  for (const word of words) {
    const found = text.slice(from).search(word);
    assert.ok(found >= 0, `expected ${word} after "${text.slice(0, from)}": ${text}`);
    from += found + 1;
  }
}

function assertDeletesNothing(text) {
  assert.doesNotMatch(withoutCheckoutPath(text), /delet|remov|\brm\b|erase/i, `must tell nobody to delete anything: ${text}`);
}

async function setUpCodex(t, extra = {}) {
  const w = world(t);
  const r = await runSetup({ harness: 'codex', ...w.deps(), ...extra });
  assert.equal(r.ok, true, `setup failed: ${JSON.stringify(r.problems)}`);
  return { w, r, dir: w.dir('codex') };
}

async function runCli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await cliMain(argv, { stdout, stderr, ...w.deps(extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

// ============================================================ 1. core/rotate.js

describe('core/rotate.js: validation, Phase 1 checks, Phase 2/3 rotation with and without mailroom', { skip: SKIP }, () => {
  // Requirement: invalid harness throws TypeError.
  test('throws TypeError when harness is missing or unknown', async (t) => {
    const { rotate } = await rotateMod();
    const w = world(t);
    for (const harness of [undefined, '', 'vscode', 'CLAUDE-CODE', 42]) {
      await assert.rejects(() => rotate({ harness, ...w.deps() }), TypeError, `harness=${String(harness)}`);
    }
  });

  // Requirement: Phase 1 failures write nothing and return { ok: false, rotated: false, problems }.
  test('Phase 1 failures (not set up, missing config, missing store, Node < 26, gcloud signed out, robot fail, corrupt identity) write nothing', async (t) => {
    const { rotate } = await rotateMod();

    // 1. Not set up at all
    {
      const w = world(t);
      const before = snapshot(w.home);
      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, false);
      assert.equal(res.rotated, false);
      assert.ok(
        res.problems.some((p) => /^not set up\b/i.test(p) && /codex/i.test(p) && PLAIN_SETUP_RETRY.test(p)),
        JSON.stringify(res.problems),
      );
      assertNoCliOrders(res.problems, 'rotate not set up');
      assert.deepEqual(snapshot(w.home), before, 'nothing created');
      assert.equal(w.google.published.length, 0);
    }

    // 2. Missing config.json
    {
      const { w, dir } = await setUpCodex(t);
      fs.rmSync(path.join(dir, 'config.json'));
      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, false);
      assert.equal(res.rotated, false);
      assert.ok(res.problems.length > 0);
      assertNoCliOrders(res.problems, 'rotate missing config.json');
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
    }

    // 3. Missing store.db
    {
      const { w, dir } = await setUpCodex(t);
      fs.rmSync(path.join(dir, 'store.db'));
      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, false);
      assert.equal(res.rotated, false);
      assert.ok(res.problems.length > 0);
      assertNoCliOrders(res.problems, 'rotate missing store.db');
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
    }

    // 4. Node < 26
    {
      const { w } = await setUpCodex(t);
      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const res = await rotate({ harness: 'codex', ...w.deps({ nodeVersion: '24.11.0' }) });
      assert.equal(res.ok, false);
      assert.equal(res.rotated, false);
      assert.ok(res.problems.some((p) => /node/i.test(p)), JSON.stringify(res.problems));
      assertNoCliOrders(res.problems, 'rotate node < 26');
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
    }

    // 5. gcloud signed out -> problem says "run: gcloud auth login"
    {
      const { w } = await setUpCodex(t);
      w.setGcloud({ helper: 'fail' });
      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, false);
      assert.equal(res.rotated, false);
      assert.ok(res.problems.some((p) => p.includes('run: gcloud auth login')), JSON.stringify(res.problems));
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
      assertNoSecrets(deepText(res), 'signed-out rotate result');
    }

    // 6. Robot impersonation fails
    {
      const { w } = await setUpCodex(t, { robot: ROBOT });
      w.setGcloud({ impersonate: 'fail' });
      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, false);
      assert.equal(res.rotated, false);
      assert.ok(res.problems.length > 0);
      assertNoCliOrders(res.problems, 'rotate robot fail');
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
      assertNoSecrets(deepText(res), 'robot-fail rotate result');
    }

    // 7. Damaged identity.json -> writes nothing and leaks nothing
    {
      const { w, dir } = await setUpCodex(t);
      const file = path.join(dir, 'identity.json');
      const broken = 'CORRUPT-IDENTITY-MARKER-112233445566 {{{';
      fs.writeFileSync(file, broken, { mode: 0o600 });
      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, false);
      assert.equal(res.rotated, false);
      assert.ok(res.problems.length > 0);
      assertNoCliOrders(res.problems, 'rotate damaged identity.json');
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
      assert.ok(!deepText(res).includes('CORRUPT-IDENTITY-MARKER'), 'must not leak file contents');
    }
  });

  // Requirement: identity-and-friends "New keys keep the same inbox", harness-plugins "Setup and doctor".
  test('rotate with no mailroom running: rotates keys, queues rotate only for current friends, publishes card, drains outbox, doctor ok', async (t) => {
    const { rotate } = await rotateMod();
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);

    // Populate store: B is current friend, C is added (not friend), D was removed.
    const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
    befriendOn(store, before.identity, B, { now: w.T - DAY });
    addOn(store, before.identity, C, { now: w.T - DAY });
    befriendOn(store, before.identity, D, { now: w.T - DAY });
    removeFriend(store, { peerId: D.id, now: w.T - 1000 });
    store.close();

    const pubMark = w.google.published.length;
    const cap = await captureOutput(() => rotate({ harness: 'codex', ...w.deps() }));
    assert.equal(cap.error, undefined);
    const res = cap.result;
    const after = identityFromFile(dir);

    assert.equal(res.ok, true, JSON.stringify(res.problems));
    assert.equal(res.rotated, true);
    assert.deepEqual(res.problems, []);
    assert.equal(res.harness, 'codex');
    assert.equal(res.id, before.id, 'identity id unchanged');
    assert.equal(res.previousCode, before.code);
    assert.equal(res.code, after.code);
    assert.notEqual(res.code, before.code, 'new friend code differs');
    assert.equal(res.address, 'owner/mac-mini/codex');
    assert.equal(res.project, PROJECT);
    assert.equal(res.account, OWNER);
    assert.equal(res.robot, null);
    assert.equal(res.card, 'published');
    assert.equal(res.friendsQueued, 1, 'only current friend B queued (not added C or removed D)');

    // Check identity.json on disk: mode 0600, previous.xwingSeed matches old, NO old signing seeds!
    if (!isWindows) assert.equal(modeOf(path.join(dir, 'identity.json')).toString(8), '600');
    const rawId = fs.readFileSync(path.join(dir, 'identity.json'), 'utf8');
    const idJson = JSON.parse(rawId);
    assert.equal(idJson.id, before.identity.id.toString('hex'));
    assert.equal(idJson.previous.xwingSeed, before.identity.xwingSeed.toString('hex'));
    assert.equal(idJson.previous.rotatedAt, w.T);
    assert.ok(!rawId.includes(before.identity.ed25519Seed.toString('hex')), 'no old ed25519Seed on disk');
    assert.ok(!rawId.includes(before.identity.mldsaSeed.toString('hex')), 'no old mldsaSeed on disk');

    // Check Pub/Sub publishes: 1 new card on directory, 1 rotate on messages (for B only).
    const recent = w.google.published.slice(pubMark);
    const dirPubs = recent.filter((p) => p.topic === 'directory');
    const msgPubs = recent.filter((p) => p.topic === 'messages');
    assert.equal(dirPubs.length, 1, 'one new card published');
    const publishedCard = readCard(dirPubs[0].messages[0]);
    assert.equal(publishedCard.id, before.id);
    assert.equal(publishedCard.code, res.code);

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

    assert.equal(msgPubs.length, 1, 'one rotate message published (for B only)');
    const rotMsg = msgPubs[0].messages[0];
    assert.deepEqual(rotMsg.attributes, { v: '1', k: 'rotate', to: idText(B.id), heyfleet: PKG_VERSION });

    // Verify B's receiveBatch actually accepts the published rotate message!
    const bStore = openStore(path.join(w.s.dir, 'b-store.db'), { now: () => w.T });
    w.s.onCleanup(() => bStore.close());
    const bLease = new Lease(bStore, { holder: 'B', renewMs: 60_000 });
    w.s.onCleanup(() => bLease.release());
    assert.equal(bLease.tryAcquire(), true);
    befriendOn(bStore, B, before.identity, {
      now: w.T - DAY,
      cardOpts: { now: w.T - DAY, address: 'owner/mac-mini/codex', account: OWNER },
    });
    const got = await receive.receiveBatch({
      lease: bLease,
      pubsub: fakePubSub(),
      subscription: `inbox-${idText(B.id)}`,
      identity: B,
      batch: [{ ackId: 'ack-1', messageId: 'm-rot', data: rotMsg.data, attributes: rotMsg.attributes }],
      now: w.T + 1000,
      certs,
    });
    assert.equal(got.results[0].result, 'applied', JSON.stringify(got.results[0]));
    assert.equal(got.results[0].reason, 'pending');

    // Lease was released and doctor reports ok with new code and unchanged inbox subscription!
    const doc = await runDoctor({ harness: 'codex', ...w.deps() });
    assert.equal(doc.ok, true, JSON.stringify(doc.problems));
    assert.equal(doc.harnesses[0].id, before.id);
    assert.equal(doc.harnesses[0].code, res.code);
    assert.equal(doc.harnesses[0].checks.find((c) => c.name === 'mailroom').text, 'not running');

    // No secrets anywhere in result or captured output!
    assertNoSecrets(deepText(res) + '\n' + cap.written, 'rotate result & output', [...before.seedForms, ...after.seedForms]);
  });

  // Requirement: when a live mailroom holds the lease: never steals lease; waits for mailroom ('mailroom') or reports 'pending' on timeout.
  // The mailroom and rotate run on one clock that only the test moves
  // (held-clock.js), and only rotate's own pauses move it: each pause of
  // leasePollMs runs what the mailroom has due in that time. So the mailroom
  // publishes within rotate's wait by its own steps, not by how busy the
  // machine is, and one that never publishes leaves rotate to give up after
  // leaseWaitMs of that clock, which fails an assertion (2027-01-01).
  test('rotate while a live mailroom holds the lease: never steals lease, waits for mailroom to publish card', { timeout: 20_000 }, async (t) => {
    const { rotate } = await rotateMod();
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);
    const clock = heldClock(t, w.T + SECOND);

    const liveGoogle = fakeLiveGoogle({ emptyWaitMs: 10 });
    const inbox = `inbox-${before.id}`;
    const directory = `dir-${before.id}`;
    liveGoogle.addSubscription(inbox);
    liveGoogle.addSubscription(directory);

    const roomStore = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => roomStore.close());
    const room = startMailroom({
      store: roomStore,
      identity: identityMod.identityReader(dir),
      project: PROJECT,
      address: 'owner/mac-mini/codex',
      account: OWNER,
      pubsub: liveGoogle.client('room'),
      tokens: {
        async idToken() { throw new Error('no robot'); },
        async accessToken() { throw new Error('no access'); },
      },
      inboxSubscription: inbox,
      directorySubscription: directory,
      certs,
      holder: 'live-room',
      ...FAST,
    });
    w.s.onCleanup(() => clock.finish(room.stop(), 'mailroom stop', 5000));

    await clock.until(
      () => roomStore.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder === 'live-room',
      'live mailroom to acquire lease',
    );
    await clock.until(() => room.state === 'active', 'live mailroom active');
    // The mailroom runs its first rounds: pulls, the check that the card from
    // setup is still fresh, and two renewals of the lease. rotate then starts
    // between two renewals, as it would at any moment.
    await clock.advance(2 * FAST.renewMs + FAST.renewMs / 2);
    assert.equal(liveGoogle.published.filter((p) => p.topic === 'directory').length, 0, 'set-up: the card from setup is fresh, so the mailroom published none yet');
    const heartbeat = roomStore.db.prepare('SELECT heartbeat FROM lease WHERE one = 1').get().heartbeat;
    assert.ok(Date.now() - heartbeat > 0, `set-up: the lease's heartbeat is ${Date.now() - heartbeat} ms old when rotate starts`);

    const genBefore = roomStore.db.prepare('SELECT generation, holder FROM lease WHERE one = 1').get();
    const rotatePubSub = liveGoogle.client('rotate-cmd');
    const LEASE_WAIT_MS = 5000;
    const LEASE_POLL_MS = 30;
    const pauses = [];
    const res = await rotate({
      harness: 'codex',
      ...w.deps({
        now: () => Date.now(),
        // A pause moves the test's clock by what rotate asked for.
        sleep: async (ms) => {
          pauses.push(ms);
          assert.ok(pauses.length * LEASE_POLL_MS <= LEASE_WAIT_MS, `rotate paused past leaseWaitMs: ${pauses.length} pauses`);
          await clock.advance(ms);
        },
        makePubSub: () => rotatePubSub,
        leaseWaitMs: LEASE_WAIT_MS,
        leasePollMs: LEASE_POLL_MS,
      }),
    });

    assert.equal(res.ok, true, JSON.stringify(res.problems));
    assert.equal(res.rotated, true);
    assert.equal(res.card, 'mailroom', 'card published by running mailroom');
    assert.ok(pauses.length > 0, 'rotate waited for the mailroom');
    assert.deepEqual(pauses, pauses.map(() => LEASE_POLL_MS), 'rotate paused leasePollMs at a time');
    assert.equal(rotatePubSub.publishes.length, 0, 'rotate did not publish directly while mailroom held lease');
    assert.ok(
      liveGoogle.published.some((p) => p.topic === 'directory' && readCard(p.message).code === res.code),
      'live mailroom published the rotated card to directory',
    );
    const genAfter = roomStore.db.prepare('SELECT generation, holder FROM lease WHERE one = 1').get();
    assert.equal(genAfter.holder, genBefore.holder, 'lease holder was never stolen');
    assert.equal(genAfter.generation, genBefore.generation, 'lease generation unchanged');

    await clock.finish(room.stop(), 'mailroom stop', 5000);
  });

  // Requirement: timeout waiting for mailroom returns ok: false, rotated: true, card: 'pending' and warns not to run rotate again.
  test('rotate when a lease holder never publishes times out with rotated: true, card: pending, and warning not to run rotate again', async (t) => {
    const { rotate } = await rotateMod();
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);

    // Date is held from here on, so the holder's heartbeat never ages and the
    // count of rotate's pauses alone ends its wait, not how long the machine
    // takes (2027-01-01).
    holdLeaseClock(t);

    // Hold the lease with a non-publishing holder
    const store = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    const holder = new Lease(store, { holder: 'busy-mailroom', renewMs: 60_000 });
    w.s.onCleanup(() => holder.release());
    assert.equal(holder.tryAcquire(), true);
    const genBefore = holder.generation;

    // A pause is recorded and lets other work run, with no timer. A pause past
    // leaseWaitMs is refused, so a rotate that never gives up still ends, and
    // the pauses below then show it (2027-01-01).
    const pauses = [];
    const res = await rotate({
      harness: 'codex',
      ...w.deps({
        now: () => Date.now(),
        sleep: async (ms) => {
          pauses.push(ms);
          assert.ok(pauses.length * 15 <= 60, `rotate paused past leaseWaitMs: ${pauses.length} pauses`);
          await new Promise((resolve) => setImmediate(resolve));
        },
        leaseWaitMs: 60,
        leasePollMs: 15,
      }),
    });
    const after = identityFromFile(dir);
    // rotate gives up when one more pause would pass leaseWaitMs: four pauses
    // of 15 ms make the 60 ms, and a fifth would make 75.
    assert.deepEqual(pauses, [15, 15, 15, 15], 'rotate paused leasePollMs at a time, leaseWaitMs in all');

    assert.equal(res.ok, false);
    assert.equal(res.rotated, true);
    assert.equal(res.card, 'pending');
    assert.equal(res.id, before.id);
    assert.equal(res.code, after.code);
    assert.equal(res.previousCode, before.code);
    assert.ok(res.problems.some((p) => /do not run.*rotate.*again|don't run.*rotate/i.test(p)), JSON.stringify(res.problems));
    assertNoCliOrders(res.problems, 'rotate lease timeout');
    assert.equal(store.db.prepare('SELECT generation FROM lease WHERE one = 1').get().generation, genBefore, 'lease never stolen');
  });
});

// ============================================================ 1b. rotate store.db recovery before key switch

describe('core/rotate.js: bad, unreadable, and locked store.db before key switch', { skip: SKIP }, () => {
  function assertCorruptedStoreAdvice(text, label) {
    assert.ok(text.includes('store.db'), `${label}: must name store.db: ${text}`);
    assertInOrder(text, [/\bquit\b/i, /\b(?:try\s+again|again|retry|finish\s+rotat)/i, /\bdelet/i, PLAIN_SETUP_RETRY]);
    assert.match(
      text,
      /\bonly if\b[^.;\n]*(?:stays?|persists?|remains?|still)|\bif (?:the problem|it) (?:stays?|persists?|remains?)/i,
      `${label}: deletion must be strictly conditional on the problem staying: ${text}`,
    );
    assertUserOnlyDeletion(text, label);
    for (const lost of [/\bfriends\b/i, /\bchat names\b/i, /\bunread notices\b/i, /\blost\b|\blose\b/i]) {
      assert.match(text, lost, `${label}: must warn of what is lost: ${text}`);
    }
    assert.doesNotMatch(text, /new friend code/i, `${label}: friend code stays the same: ${text}`);
    assertSetupRetryAction(text, { harness: 'codex' }, label);
  }

  test('corrupted store.db before key switch leaves identity unchanged, publishes nothing, and gives conditional user-only store recovery advice (API and CLI)', async (t) => {
    const { rotate } = await rotateMod();
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);
    const beforeIdentityBytes = fs.readFileSync(path.join(dir, 'identity.json'));
    const storeFile = path.join(dir, 'store.db');
    fs.writeFileSync(storeFile, 'this is no database, and it is longer than the header of one: '.repeat(40));
    const pubMark = w.google.published.length;

    const res = await rotate({ harness: 'codex', ...w.deps() });
    assert.equal(res.ok, false);
    assert.equal(res.rotated, false);
    assert.equal(res.problems.length, 1, JSON.stringify(res.problems));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'identity.json')), beforeIdentityBytes, 'identity.json must stay unchanged');
    assert.equal(w.google.published.length, pubMark, 'nothing published');
    assertCorruptedStoreAdvice(res.problems[0], 'rotate corrupted store.db');
    assertNoSecrets(deepText(res), 'rotate corrupted store.db', before.seedForms);

    const cli = await runCli(w, ['rotate', '--harness', 'codex']);
    assert.equal(cli.code, 1, cli.out + cli.err);
    const problemLines = cli.errLines.filter((l) => l.startsWith('problem: '));
    assert.equal(problemLines.length, 1, cli.err);
    assertCorruptedStoreAdvice(problemLines[0], 'cli rotate corrupted store.db');
    assert.ok(!(cli.out + cli.err).includes('new friend code:'), 'must not print new friend code when not rotated');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'identity.json')), beforeIdentityBytes);
    assert.equal(w.google.published.length, pubMark);
    assertNoSecrets(cli.out + '\n' + cli.err, 'cli rotate corrupted store.db', before.seedForms);
  });

  test('unreadable or read-only store.db, side file, or app folder before key switch names the path and owner-only mode without deletion, and restoring permissions lets rotate succeed', { skip: NO_ROOT }, async (t) => {
    const { rotate } = await rotateMod();
    const FAMILY = ['identity.json', 'store.db', 'store.db-wal', 'store.db-shm'];

    const cases = [
      {
        label: 'store.db unreadable (0o000)',
        prepare: (dir) => path.join(dir, 'store.db'),
        badMode: 0o000,
        expectedMode: '600',
        restoreMode: 0o600,
        checkCli: true,
      },
      {
        label: 'store.db read-only (0o400)',
        prepare: (dir) => path.join(dir, 'store.db'),
        badMode: 0o400,
        expectedMode: '600',
        restoreMode: 0o600,
        checkCli: false,
      },
      {
        label: 'store.db-wal unreadable (0o000)',
        prepare: (dir) => {
          const wal = path.join(dir, 'store.db-wal');
          fs.writeFileSync(wal, '', { mode: 0o600 });
          return wal;
        },
        badMode: 0o000,
        expectedMode: '600',
        restoreMode: 0o600,
        checkCli: false,
      },
      {
        label: 'app folder read-only (0o500)',
        prepare: (dir) => dir,
        badMode: 0o500,
        expectedMode: '700',
        restoreMode: 0o700,
        checkCli: false,
      },
    ];

    function assertRightsAdvice(text, target, dir, expectedMode, label) {
      assertNoCliOrder(text, label);
      assertDeletesNothing(text);
      assert.doesNotMatch(text, /damaged|not a database|corrupt/i, `${label}: file is whole: ${text}`);
      assert.doesNotMatch(text, /friends|\blost\b|backup/i, `${label}: nothing is lost: ${text}`);
      const about = text.split(/; |\. |: /).filter((part) => /\brights?\b|\bpermissions?\b|not allowed/i.test(part));
      assert.ok(about.length > 0, `${label}: must state read/write rights or permissions are missing: ${text}`);
      if (target === dir) {
        assert.match(text, folderOf(dir), `${label}: must name the app folder: ${text}`);
      } else {
        const base = path.basename(target);
        assert.ok(about.some((part) => named(base).test(part)), `${label}: must name ${base}: ${text}`);
        for (const other of FAMILY) {
          if (other !== base) assert.ok(!about.some((part) => named(other).test(part)), `${label}: must not name ${other}: ${text}`);
        }
      }
      assert.match(text, /\bowner[-\s]*only\b|\bonly\s+(?:the\s+)?(?:owner|you)\b/i, `${label}: must name owner-only permissions: ${text}`);
      assert.match(text, new RegExp(`\\b0?${expectedMode}\\b`), `${label}: must name mode ${expectedMode} without chmod: ${text}`);
    }

    for (const c of cases) {
      await t.test(c.label, async (st) => {
        const { w, dir } = await setUpCodex(st);
        const before = identityFromFile(dir);
        const beforeIdentityBytes = fs.readFileSync(path.join(dir, 'identity.json'));
        const target = c.prepare(dir);
        w.s.onCleanup(() => {
          try { fs.chmodSync(dir, 0o700); } catch {}
          try { fs.chmodSync(target, c.restoreMode); } catch {}
        });
        fs.chmodSync(target, c.badMode);
        const pubMark = w.google.published.length;

        const res = await rotate({ harness: 'codex', ...w.deps() });
        assert.equal(res.ok, false);
        assert.equal(res.rotated, false);
        assert.equal(res.problems.length, 1, JSON.stringify(res.problems));
        assert.deepEqual(fs.readFileSync(path.join(dir, 'identity.json')), beforeIdentityBytes, 'identity.json must stay unchanged');
        assert.equal(w.google.published.length, pubMark, 'nothing published');
        assertRightsAdvice(res.problems[0], target, dir, c.expectedMode, `rotate ${c.label}`);
        assertNoSecrets(deepText(res), `rotate ${c.label}`, before.seedForms);

        if (c.checkCli) {
          const cli = await runCli(w, ['rotate', '--harness', 'codex']);
          assert.equal(cli.code, 1, cli.out + cli.err);
          const problemLines = cli.errLines.filter((l) => l.startsWith('problem: '));
          assert.equal(problemLines.length, 1, cli.err);
          assertRightsAdvice(problemLines[0], target, dir, c.expectedMode, `cli rotate ${c.label}`);
          assert.ok(!(cli.out + cli.err).includes('new friend code:'), 'must not print new friend code when not rotated');
        }

        // Restoring owner-only mode lets rotation succeed.
        fs.chmodSync(target, c.restoreMode);
        const ok = await rotate({ harness: 'codex', ...w.deps() });
        assert.equal(ok.ok, true, JSON.stringify(ok.problems));
        assert.equal(ok.rotated, true);
        assert.equal(ok.card, 'published');
        assert.notEqual(ok.code, before.code);
      });
    }
  });

  test('locked / busy store.db before key switch gives quit-apps, retry, and disk advice without deletion, and succeeds once unlocked', { timeout: 30_000 }, async (t) => {
    const { rotate } = await rotateMod();
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);
    const beforeIdentityBytes = fs.readFileSync(path.join(dir, 'identity.json'));
    const storeFile = path.join(dir, 'store.db');
    const other = new DatabaseSync(storeFile);
    w.s.onCleanup(() => { if (other.isOpen) other.close(); });
    other.exec('BEGIN IMMEDIATE');
    const pubMark = w.google.published.length;

    // The other connection holds the lock for the whole call, so the store's
    // wait for it can only end in SQLITE_BUSY. The wait that rotate's store
    // has set is read when it first asks for the lock; that ask is then made
    // with no wait, so the refusal comes at once and shows that the lock is
    // real. No 5 s of real time pass (2027-01-01).
    const lock = { asks: [], wait: undefined }; // what the first ask met, and the ms set for it
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql) { // put back when the test ends
      if (this === other || lock.asks.length > 0 || !String(sql).startsWith('BEGIN IMMEDIATE')) return exec.call(this, sql);
      lock.wait = this.prepare('PRAGMA busy_timeout').get().timeout;
      exec.call(this, 'PRAGMA busy_timeout = 0');
      try {
        const result = exec.call(this, sql);
        lock.asks.push('the lock was free');
        return result;
      } catch (error) {
        lock.asks.push(error.errcode);
        throw error;
      } finally {
        exec.call(this, `PRAGMA busy_timeout = ${lock.wait}`);
      }
    });

    const res = await rotate({ harness: 'codex', ...w.deps() });
    assert.deepEqual(lock.asks, [SQLITE_BUSY], 'set-up: rotate met the write lock of the other connection');
    assert.ok(lock.wait >= HELD_MS, `rotate's store was set to wait for the lock: ${lock.wait} ms`);
    assert.equal(res.ok, false);
    assert.equal(res.rotated, false);
    assert.equal(res.problems.length, 1, JSON.stringify(res.problems));
    const [text] = res.problems;
    assert.deepEqual(fs.readFileSync(path.join(dir, 'identity.json')), beforeIdentityBytes, 'identity.json must stay unchanged');
    assert.equal(w.google.published.length, pubMark, 'nothing published');
    assert.equal(fs.existsSync(path.join(dir, 'identity.next.json')), false, 'staged identity.next.json cleaned up');
    assertInOrder(text, [/\bquit\b/i, /\b(?:try\s+again|again|retry|finish\s+rotat)/i]);
    assert.match(text, /\bdisk\b/i, `must mention checking free disk space: ${text}`);
    assertDeletesNothing(text);
    assertNoCliOrder(text, 'rotate busy store.db');
    assert.doesNotMatch(text, /damaged|chat names|\blost\b/i, `store is whole: ${text}`);
    assertNoSecrets(deepText(res), 'rotate busy store.db', before.seedForms);

    other.exec('ROLLBACK');
    other.close();
    const ok = await rotate({ harness: 'codex', ...w.deps() });
    assert.equal(ok.ok, true, JSON.stringify(ok.problems));
    assert.equal(ok.rotated, true);
    assert.equal(ok.card, 'published');
    assert.notEqual(ok.code, before.code);
  });

  // Requirement: openspec/specs/harness-plugins/spec.md ("Only a damaged file SHALL suggest deleting anything").
  test('malformed account or robot in config.json before key switch does not blame store.db or advise deletion, leaves identity unchanged, and recovers when only config.json is restored (API and CLI)', async (t) => {
    const { rotate } = await rotateMod();

    function assertConfigAccountProblem(text, label) {
      assertNoCliOrder(text, label);
      assertDeletesNothing(text);
      assert.doesNotMatch(text, /\bstore\.db\b/i, `${label}: healthy store.db must not be blamed: ${text}`);
      assert.doesNotMatch(text, /\bfriends\b|\bchat names\b|\bunread notices\b/i, `${label}: must not warn of store data loss: ${text}`);
      assert.match(
        text,
        /\b(?:account|robot|config\.json)\b|surrogate|cannot be used/i,
        `${label}: must describe the account or config.json problem plainly: ${text}`,
      );
    }

    const cases = [
      {
        label: 'malformed account in config.json',
        setupExtra: {},
        field: 'account',
        badValue: 'name\ud800@example.com',
        expectedCardAccount: OWNER,
      },
      {
        label: 'malformed robot in config.json',
        setupExtra: { robot: ROBOT },
        field: 'robot',
        badValue: 'bot\ud800@example.com',
        expectedCardAccount: ROBOT,
      },
    ];

    for (const c of cases) {
      await t.test(c.label, async (st) => {
        const { w, dir } = await setUpCodex(st, c.setupExtra);
        const before = identityFromFile(dir);

        // Keep a real friend in store.db so recovery proves the store stayed intact without deletion.
        const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
        befriendOn(store, before.identity, B, { now: w.T - DAY });
        store.close();

        const configFile = path.join(dir, 'config.json');
        const identityFile = path.join(dir, 'identity.json');
        const beforeConfigBytes = fs.readFileSync(configFile);
        const beforeIdentityBytes = fs.readFileSync(identityFile);

        const cfg = JSON.parse(beforeConfigBytes.toString('utf8'));
        cfg[c.field] = c.badValue;
        fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
        assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8'))[c.field].isWellFormed(), false, 'fixture: config carries a lone surrogate');

        const pubMark = w.google.published.length;

        const res = await rotate({ harness: 'codex', ...w.deps() });
        assert.equal(res.ok, false);
        assert.equal(res.rotated, false);
        assert.ok(res.problems.length >= 1, JSON.stringify(res.problems));
        assert.deepEqual(fs.readFileSync(identityFile), beforeIdentityBytes, 'identity.json must stay byte-identical');
        assert.equal(fs.existsSync(path.join(dir, 'identity.next.json')), false, 'no staged identity.next.json left behind');
        assert.equal(w.google.published.length, pubMark, 'nothing published');
        assertConfigAccountProblem(res.problems.join('\n'), `rotate ${c.label}`);
        assertNoSecrets(deepText(res), `rotate ${c.label}`, before.seedForms);

        for (const attempt of [1, 2]) {
          const cli = await runCli(w, ['rotate', '--harness', 'codex']);
          assert.equal(cli.code, 1, `attempt ${attempt}: ${cli.out + cli.err}`);
          const problemLines = cli.errLines.filter((l) => l.startsWith('problem: '));
          assert.ok(problemLines.length >= 1, `attempt ${attempt}: ${cli.err}`);
          assertConfigAccountProblem(problemLines.join('\n'), `cli rotate ${c.label} attempt ${attempt}`);
          const fullCli = cli.out + '\n' + cli.err;
          assertNoCliOrder(fullCli, `cli rotate ${c.label} attempt ${attempt}`);
          assertDeletesNothing(fullCli);
          assert.doesNotMatch(fullCli, /\bstore\.db\b/i, `cli rotate ${c.label} attempt ${attempt}: healthy store.db must not be blamed: ${fullCli}`);
          assert.ok(!fullCli.includes('new friend code:'), `attempt ${attempt}: must not print new friend code when not rotated`);
          assert.deepEqual(fs.readFileSync(identityFile), beforeIdentityBytes, `attempt ${attempt}: identity.json must stay unchanged`);
          assert.equal(w.google.published.length, pubMark, `attempt ${attempt}: nothing published`);
          assertNoSecrets(fullCli, `cli rotate ${c.label} attempt ${attempt}`, before.seedForms);
        }

        // Recovery contrast: restore ONLY config.json (leave store.db completely untouched).
        fs.writeFileSync(configFile, beforeConfigBytes, { mode: 0o600 });
        const ok = await runCli(w, ['rotate', '--harness', 'codex']);
        assert.equal(ok.code, 0, ok.out + ok.err);
        const after = identityFromFile(dir);
        assert.equal(after.id, before.id, 'identity id unchanged after recovery');
        assert.notEqual(after.code, before.code, 'new rotated keys after recovery');
        assert.ok(ok.outLines.includes(`new friend code: ${after.code}`), ok.out);
        assert.ok(ok.outLines.includes('card: published'), ok.out);
        if (c.field === 'account') {
          assert.ok(
            ok.outLines.includes('rotate notices: 1 queued (1 published, 0 pending)'),
            `store.db friend must stay intact without deletion: ${ok.out}`,
          );
        } else {
          // Fake gcloud in setup-fakes.js implements config-helper, not print-identity-token
          // for robot outbox notices, so the notice stays queued/pending while card publishes.
          assert.ok(
            ok.outLines.some((l) => l.startsWith('rotate notices: 1 queued (')),
            `store.db friend must stay intact without deletion: ${ok.out}`,
          );
        }
        const checkStore = openStore(path.join(dir, 'store.db'), { now: () => w.T });
        try {
          assert.equal(isFriend(checkStore, B.id), true, 'friend B must remain in store.db untouched');
        } finally {
          checkStore.close();
        }

        const dirPubs = w.google.published.slice(pubMark).filter((p) => p.topic === 'directory');
        assert.equal(dirPubs.length, 1, 'one rotated card published after restoring config.json');
        const publishedCard = readCard(dirPubs[0].messages[0]);
        assert.equal(publishedCard.id, before.id);
        assert.equal(publishedCard.code, after.code);
        assert.equal(publishedCard.account, c.expectedCardAccount);
        assertNoSecrets(ok.out + '\n' + ok.err, `cli rotate recovery ${c.label}`, [...before.seedForms, ...after.seedForms]);
      });
    }
  });
});

// ============================================================ 1c. rotate Phase 3 card publication failures

describe('core/rotate.js: post-key-switch card publication failures (Phase 3)', { skip: SKIP }, () => {
  const ROT_PROJECT = 'proj-rot';

  function assertPostRotatePendingBase(text, label) {
    assert.match(text, /\bnot confirmed\b|\bnot published\b/i, `${label}: must state card publication is not confirmed: ${text}`);
    assert.match(text, /\bdo not run rotate again\b|\bdon't run rotate again\b/i, `${label}: must warn not to run rotate again: ${text}`);
    assert.match(text, /\bmailroom\b/i, `${label}: must name the mailroom: ${text}`);
    assertSetupRetryAction(text, { harness: 'codex' }, label);
  }

  test('post-rotate UNAUTHENTICATED on publishCard returns rotated: true, card: pending, and includes run: gcloud auth login (API and CLI)', async (t) => {
    const { rotate } = await rotateMod();
    const { w, dir } = await setUpCodex(t, { project: ROT_PROJECT });
    const before = identityFromFile(dir);
    w.google.fail('publish', { code: 'UNAUTHENTICATED' });

    const res = await rotate({ harness: 'codex', ...w.deps() });
    const after = identityFromFile(dir);
    assert.equal(res.ok, false);
    assert.equal(res.rotated, true);
    assert.equal(res.card, 'pending');
    assert.equal(res.previousCode, before.code);
    assert.equal(res.code, after.code);
    assert.notEqual(res.code, before.code, 'keys switched before publishCard failed');
    assert.equal(res.problems.length, 1, JSON.stringify(res.problems));

    const [text] = res.problems;
    assertPostRotatePendingBase(text, 'post-rotate UNAUTHENTICATED');
    assert.ok(text.includes('run: gcloud auth login'), `must include exact login command: ${text}`);
    assert.ok(!hasServiceToken(text, 'pubsub.googleapis.com'), `must not give 403 API advice on 401: ${text}`);
    assert.doesNotMatch(text, /Pub\/Sub Editor|roles\/pubsub\.editor|\brobot\b/i, text);
    assertNoSecrets(deepText(res), 'post-rotate UNAUTHENTICATED', [...before.seedForms, ...after.seedForms]);

    // CLI check on a fresh setup so Phase 1 login passes and Phase 3 fails with UNAUTHENTICATED.
    const { w: wCli, dir: dirCli } = await setUpCodex(t, { project: ROT_PROJECT });
    const beforeCli = identityFromFile(dirCli);
    wCli.google.fail('publish', { code: 'UNAUTHENTICATED' });
    const cli = await runCli(wCli, ['rotate', '--harness', 'codex']);
    const afterCli = identityFromFile(dirCli);
    assert.equal(cli.code, 1, cli.out + cli.err);
    const problemLines = cli.errLines.filter((l) => l.startsWith('problem: '));
    assert.equal(problemLines.length, 1, cli.err);
    assertPostRotatePendingBase(problemLines[0], 'cli post-rotate UNAUTHENTICATED');
    assert.ok(problemLines[0].includes('run: gcloud auth login'), problemLines[0]);
    assert.ok((cli.out + cli.err).includes(`new friend code: ${afterCli.code}`), cli.out + cli.err);
    assertNoSecrets(cli.out + '\n' + cli.err, 'cli post-rotate UNAUTHENTICATED', [...beforeCli.seedForms, ...afterCli.seedForms]);
  });

  test('post-rotate TokenError on publishCard returns rotated: true, card: pending, and includes run: gcloud auth login', async (t) => {
    const { rotate } = await rotateMod();
    const { w, dir } = await setUpCodex(t, { project: ROT_PROJECT });
    const before = identityFromFile(dir);
    const baseMakePubSub = w.google.makePubSub;

    const res = await rotate({
      harness: 'codex',
      ...w.deps({
        makePubSub: (args) => {
          const client = baseMakePubSub(args);
          return {
            ...client,
            async publish() {
              throw new TokenError('gcloud exited with code 1', 'exit');
            },
          };
        },
      }),
    });
    const after = identityFromFile(dir);
    assert.equal(res.ok, false);
    assert.equal(res.rotated, true);
    assert.equal(res.card, 'pending');
    assert.equal(res.previousCode, before.code);
    assert.equal(res.code, after.code);
    assert.notEqual(res.code, before.code);
    assert.equal(res.problems.length, 1, JSON.stringify(res.problems));

    const [text] = res.problems;
    assertPostRotatePendingBase(text, 'post-rotate TokenError');
    assert.ok(text.includes('run: gcloud auth login'), `must include exact login command: ${text}`);
    assertNoSecrets(deepText(res), 'post-rotate TokenError', [...before.seedForms, ...after.seedForms]);
  });

  test('post-rotate PERMISSION_DENIED on publishCard without robot gives Pub/Sub API and Pub/Sub Editor advice for your account (not robot)', async (t) => {
    const { rotate } = await rotateMod();
    const { w, dir } = await setUpCodex(t, { project: ROT_PROJECT });
    const before = identityFromFile(dir);
    w.google.fail('publish', { code: 'PERMISSION_DENIED' });

    const res = await rotate({ harness: 'codex', ...w.deps() });
    const after = identityFromFile(dir);
    assert.equal(res.ok, false);
    assert.equal(res.rotated, true);
    assert.equal(res.card, 'pending');
    assert.equal(res.robot, null);
    assert.equal(res.previousCode, before.code);
    assert.equal(res.code, after.code);
    assert.notEqual(res.code, before.code);
    assert.equal(res.problems.length, 1, JSON.stringify(res.problems));

    const [text] = res.problems;
    assertPostRotatePendingBase(text, 'post-rotate PERMISSION_DENIED (owner)');
    assert.match(text, /\benable\b/i, text);
    assert.ok(hasServiceToken(text, 'pubsub.googleapis.com'), `must name whole-token pubsub.googleapis.com: ${text}`);
    assertProjectToken(text, ROT_PROJECT, 'post-rotate PERMISSION_DENIED (owner)');
    assert.ok(text.includes('Pub/Sub Editor'), `must name Pub/Sub Editor: ${text}`);
    assert.ok(text.includes('roles/pubsub.editor'), `must name roles/pubsub.editor: ${text}`);
    assert.match(text, /\byour account\b/i, `must name your account: ${text}`);
    assert.doesNotMatch(text, /\brobot\b/i, `must not blame robot when none is configured: ${text}`);
    assert.ok(!text.includes('gcloud auth login'), `must not ask to log in on 403: ${text}`);
    assertNoSecrets(deepText(res), 'post-rotate PERMISSION_DENIED (owner)', [...before.seedForms, ...after.seedForms]);
  });

  test('post-rotate PERMISSION_DENIED on publishCard with robot gives Pub/Sub API and Pub/Sub Editor advice for robot account (API and CLI)', async (t) => {
    const { rotate } = await rotateMod();
    const { w, dir } = await setUpCodex(t, { project: ROT_PROJECT, robot: ROBOT });
    const before = identityFromFile(dir);
    w.google.fail('publish', { code: 'PERMISSION_DENIED' });

    const res = await rotate({ harness: 'codex', ...w.deps() });
    const after = identityFromFile(dir);
    assert.equal(res.ok, false);
    assert.equal(res.rotated, true);
    assert.equal(res.card, 'pending');
    assert.equal(res.robot, ROBOT);
    assert.equal(res.previousCode, before.code);
    assert.equal(res.code, after.code);
    assert.notEqual(res.code, before.code);
    assert.equal(res.problems.length, 1, JSON.stringify(res.problems));

    const [text] = res.problems;
    assertPostRotatePendingBase(text, 'post-rotate PERMISSION_DENIED (robot)');
    assert.match(text, /\benable\b/i, text);
    assert.ok(hasServiceToken(text, 'pubsub.googleapis.com'), `must name whole-token pubsub.googleapis.com: ${text}`);
    assertProjectToken(text, ROT_PROJECT, 'post-rotate PERMISSION_DENIED (robot)');
    assert.ok(text.includes('Pub/Sub Editor'), `must name Pub/Sub Editor: ${text}`);
    assert.ok(text.includes('roles/pubsub.editor'), `must name roles/pubsub.editor: ${text}`);
    assert.match(text, /\brobot account\b/i, `must name robot account: ${text}`);
    assert.doesNotMatch(text, /\byour account\b/i, `must blame robot account, not your account: ${text}`);
    assert.ok(!text.includes('gcloud auth login'), `must not ask to log in on 403: ${text}`);
    assertNoSecrets(deepText(res), 'post-rotate PERMISSION_DENIED (robot)', [...before.seedForms, ...after.seedForms]);

    // CLI check with robot configured
    const { w: wCli, dir: dirCli } = await setUpCodex(t, { project: ROT_PROJECT, robot: ROBOT });
    const beforeCli = identityFromFile(dirCli);
    wCli.google.fail('publish', { code: 'PERMISSION_DENIED' });
    const cli = await runCli(wCli, ['rotate', '--harness', 'codex']);
    const afterCli = identityFromFile(dirCli);
    assert.equal(cli.code, 1, cli.out + cli.err);
    const problemLines = cli.errLines.filter((l) => l.startsWith('problem: '));
    assert.equal(problemLines.length, 1, cli.err);
    assertPostRotatePendingBase(problemLines[0], 'cli post-rotate PERMISSION_DENIED (robot)');
    assert.ok(hasServiceToken(problemLines[0], 'pubsub.googleapis.com'), problemLines[0]);
    assertProjectToken(problemLines[0], ROT_PROJECT, 'cli post-rotate PERMISSION_DENIED (robot)');
    assert.ok(problemLines[0].includes('Pub/Sub Editor'), problemLines[0]);
    assert.ok(problemLines[0].includes('roles/pubsub.editor'), problemLines[0]);
    assert.match(problemLines[0], /\brobot account\b/i, problemLines[0]);
    assert.ok((cli.out + cli.err).includes(`new friend code: ${afterCli.code}`), cli.out + cli.err);
    assertNoSecrets(cli.out + '\n' + cli.err, 'cli post-rotate PERMISSION_DENIED (robot)', [...beforeCli.seedForms, ...afterCli.seedForms]);
  });
});

// ============================================================ 2. core/cli.js (`heyfleet rotate`)

describe('core/cli.js: heyfleet rotate --harness <h>', { skip: SKIP }, () => {
  // Requirement: usage errors exit 2 with usage naming rotate and the five harnesses.
  for (const argv of [
    ['rotate'],
    ['rotate', '--harness'],
    ['rotate', '--harness', 'vscode'],
    ['rotate', '--harness', 'codex', '--harness', 'orca'],
    ['rotate', '--harness', 'codex', '--bogus', '1'],
  ]) {
    test(`usage error ${JSON.stringify(argv)} exits 2 without writing or running gcloud`, async (t) => {
      const w = world(t);
      const res = await runCli(w, argv);
      assert.equal(res.code, 2, res.err);
      assert.ok(res.err.includes('rotate'), `usage must name rotate: ${res.err}`);
      for (const h of HARNESS_NAMES) assert.ok(res.err.includes(h), `usage must name ${h}`);
      assert.equal(fs.existsSync(path.join(w.home, '.heyfleet')), false, 'nothing written');
      assert.deepEqual(w.gcloudRuns(), [], 'gcloud not run');
    });
  }

  // Requirement: exit 0 output lines and no secrets.
  test('heyfleet rotate --harness codex exits 0 with all required lines and no secrets', async (t) => {
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);
    const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
    befriendOn(store, before.identity, B, { now: w.T - DAY });
    store.close();

    const res = await runCli(w, ['rotate', '--harness', 'codex']);
    assert.equal(res.code, 0, res.err);
    const after = identityFromFile(dir);

    assert.ok(res.outLines.includes('heyfleet rotate: codex'), res.out);
    assert.ok(res.outLines.includes(`id: ${before.id}`), res.out);
    assert.ok(res.outLines.includes('address: owner/mac-mini/codex'), res.out);
    assert.ok(res.outLines.includes(`project: ${PROJECT}`), res.out);
    assert.ok(res.outLines.includes(`account: ${OWNER}`), res.out);
    assert.ok(res.outLines.some((l) => l.startsWith('card: ')), res.out);
    assert.ok(res.outLines.includes('rotate notices: 1 queued (1 published, 0 pending)'), res.out);
    assert.ok(!res.out.includes('friends notified:'), res.out);
    assert.ok(res.outLines.includes(`previous friend code: ${before.code}`), res.out);
    assert.ok(res.outLines.includes(`new friend code: ${after.code}`), res.out);
    assert.ok(/confirm/i.test(res.out), `expected reminder to confirm on each friend side: ${res.out}`);
    assertNoSecrets(res.out + '\n' + res.err, 'cli rotate output', [...before.seedForms, ...after.seedForms]);
  });

  // Requirement: exit 1 on failure (phase 1 vs phase 3 with rotated: true), no secrets.
  test('heyfleet rotate exits 1 with problem: on failure, and prints new friend code only when rotated is true', async (t) => {
    // Phase 1 failure (signed out) -> no new friend code
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      w.setGcloud({ helper: 'fail' });
      const res = await runCli(w, ['rotate', '--harness', 'codex']);
      assert.equal(res.code, 1);
      assert.ok(res.errLines.some((l) => l.startsWith('problem: ') && l.includes('run: gcloud auth login')), res.err);
      assert.ok(!(res.out + res.err).includes('new friend code:'), 'must not print new friend code when not rotated');
      assertNoSecrets(res.out + '\n' + res.err, 'cli phase-1 failure', before.seedForms);
    }

    // Phase 3 failure (publish denied after local rotation) -> exit 1, problem:, AND new friend code
    {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      w.google.fail('publish', { code: 'PERMISSION_DENIED' });
      const res = await runCli(w, ['rotate', '--harness', 'codex']);
      const after = identityFromFile(dir);
      assert.equal(res.code, 1);
      assert.ok(res.errLines.some((l) => l.startsWith('problem: ')), res.err);
      assertNoCliOrder(res.err, 'cli phase-3 rotate failure');
      assert.ok((res.out + res.err).includes(`new friend code: ${after.code}`), `expected new friend code:\nOUT:\n${res.out}\nERR:\n${res.err}`);
      assertNoSecrets(res.out + '\n' + res.err, 'cli phase-3 failure', [...before.seedForms, ...after.seedForms]);
    }
  });
});

// ============================================================ 3. End-to-end two-tool-server live rotation

describe('End-to-end two-tool-server key rotation without restarting either server', () => {
  // Requirement: identity-and-friends "New keys keep the same inbox" (all four scenarios),
  // harness-plugins "The same tools everywhere".
  // Both tool servers, their mailrooms and rotate run on one clock that only
  // the test moves (held-clock.js). Every wait is a number of milliseconds of
  // that clock, and rotate's pauses move it by what rotate asks for: A's
  // mailroom publishes the new card within rotate's wait by its own steps,
  // not by how busy the machine is. What never comes fails an assertion
  // (2027-01-01).
  test('A rotates while both A and B tool servers stay running: whoami updates, unconfirmed rejected, in-flight old-key mail opens, confirm switches keys and bidirectional mail flows', { timeout: 90_000 }, async (t) => {
    const { rotate } = await rotateMod();
    const s = scratch(t, 'issue18-e2e-');
    const clock = heldClock(t, NOW);
    const SESSION_A = 'e2e-session-a-18';
    const SESSION_B = 'e2e-session-b-18';
    const WAIT_MS = 15_000; // of the test's clock, for mail and cards between the two servers
    const CALL_MS = 30_000; // of the test's clock, for one tool call: longer than a send's submit wait

    function makeHome(name, harness, { machine, account }) {
      const home = path.join(s.dir, name);
      const dir = path.join(home, '.heyfleet', harness);
      const identity = loadOrCreateIdentity(dir);
      fs.writeFileSync(
        path.join(dir, 'config.json'),
        JSON.stringify({ v: 1, harness, person: 'owner', machine, project: PROJECT, account, robot: null }, null, 2) + '\n',
      );
      const id = idText(identity.id);
      return {
        home,
        dir,
        harness,
        identity,
        id,
        code: friendCode({ id: identity.id, ...cardKeys(identity) }),
        address: `owner/${machine}/${harness}`,
        account,
      };
    }

    // Looks again after each 10 ms of the test's clock, WAIT_MS of it at most.
    async function eventually(look, what) {
      for (let waited = 0; ; waited += 10) {
        const value = await look();
        if (value) return value;
        assert.ok(waited < WAIT_MS, `${what}: not within ${WAIT_MS} ms of the test's clock`);
        await clock.advance(10);
      }
    }

    const a = makeHome('home-a', 'claude-code', { machine: 'mac-a', account: 'a-msg@example.com' });
    const b = makeHome('home-b', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = fakeLiveGoogle({ emptyWaitMs: 20 });
    for (const x of [a, b]) {
      google.addSubscription(`inbox-${x.id}`);
      google.addSubscription(`dir-${x.id}`);
    }

    const checkA = openStore(path.join(a.dir, 'store.db'));
    const checkB = openStore(path.join(b.dir, 'store.db'));
    s.onCleanup(() => checkA.close());
    s.onCleanup(() => checkB.close());

    const TOKENS = {
      async idToken() { throw new Error('no robot'); },
      async accessToken() { return 'fake-e2e-token'; },
    };

    const ends = [];
    const allToolText = [];
    const start = async (who) => {
      const { input, output } = mcpStreams();
      // No timer of its own: each reply is waited for on the test's clock.
      const client = mcpClient(input, output, { timeoutMs: null });
      const errors = [];
      const server = await clock.finish(startToolServer({
        harness: who.harness,
        home: who.home,
        input,
        output,
        pubsub: google.client(who.harness),
        tokens: TOKENS,
        certs,
        mailroom: { ...FAST, onError: (e) => errors.push(e) },
      }), `${who.harness} tool server start`, 10_000);
      ends.push(async () => {
        client.end();
        await clock.finish(server.closed, `${who.harness} closed`, 10_000);
      });
      await clock.finish(client.initialize(), `${who.harness} initialize`, 10_000);
      const call = (name, args = {}) => clock.finish(client.call(name, args), `the answer to ${name} on ${who.harness}`, CALL_MS);
      const callText = async (name, args = {}) => {
        const text = await clock.finish(client.text(name, args), `the answer to ${name} on ${who.harness}`, CALL_MS);
        allToolText.push(text);
        return text;
      };
      return { call, callText, server, errors };
    };

    let passed = false;
    try {
      const srvA = await start(a);
      const srvB = await start(b);

      // 1. Both chats set kq/home via whoami.
      const wA1 = await srvA.callText('whoami', { bot: 'kq', chat_ticket: issueTicket(checkA, { chat: SESSION_A }) });
      assert.ok(wA1.includes(a.code), wA1);
      const wB1 = await srvB.callText('whoami', { bot: 'kq', chat_ticket: issueTicket(checkB, { chat: SESSION_B }) });
      assert.ok(wB1.includes(b.code), wB1);

      // Wait for cards and befriend each other.
      await clock.until(() => getCard(checkA, { code: b.code }) !== null, "B's card on A", WAIT_MS);
      await clock.until(() => getCard(checkB, { code: a.code }) !== null, "A's card on B", WAIT_MS);
      await srvA.callText('friends', { action: 'add', code: b.code });
      await srvB.callText('friends', { action: 'add', code: a.code });
      await eventually(
        async () => (await srvA.callText('friends', { action: 'list' })).includes(' — friend — ') &&
          (await srvB.callText('friends', { action: 'list' })).includes(' — friend — '),
        'mutual friendship on A and B',
      );

      // 2. Rotate A's keys while BOTH tool servers stay running (NO restart!).
      const LEASE_WAIT_MS = 10_000;
      const LEASE_POLL_MS = 30;
      const pauses = [];
      const rotRes = await rotate({
        harness: 'claude-code',
        home: a.home,
        nodeVersion: '26.11.1',
        tokens: TOKENS,
        makePubSub: () => google.client('rotate-a'),
        leaseWaitMs: LEASE_WAIT_MS,
        leasePollMs: LEASE_POLL_MS,
        // A pause moves the test's clock by what rotate asked for.
        sleep: async (ms) => {
          pauses.push(ms);
          assert.ok(pauses.length * LEASE_POLL_MS <= LEASE_WAIT_MS, `rotate paused past leaseWaitMs: ${pauses.length} pauses`);
          await clock.advance(ms);
        },
      });
      assert.equal(rotRes.ok, true, JSON.stringify(rotRes.problems));
      assert.equal(rotRes.rotated, true);
      assert.equal(rotRes.id, a.id, 'A keeps the same identity id');
      assert.equal(rotRes.card, 'mailroom', "A's live tool server published the new card");
      assert.ok(pauses.length > 0, "rotate waited for A's mailroom");
      assert.deepEqual(pauses, pauses.map(() => LEASE_POLL_MS), 'rotate paused leasePollMs at a time');
      assert.equal(rotRes.friendsQueued, 1);
      const newCodeA = rotRes.code;
      assert.notEqual(newCodeA, a.code);
      const newIdentityA = readIdentity(a.dir);

      // 3. A's running tool server immediately returns the new friend code from whoami!
      const wA2 = await srvA.callText('whoami', { chat_ticket: issueTicket(checkA, { chat: SESSION_A }) });
      assert.ok(wA2.includes(newCodeA), `running A whoami must show new code ${newCodeA}: ${wA2}`);

      // Wait for A's rotate notice to arrive on B and show up in B's friends list.
      await eventually(
        async () => (await srvB.callText('friends', { action: 'list' })).includes(`pending rotation ${newCodeA}`),
        "A's pending rotation in B's friends list",
      );

      // 4. Before B confirms:
      // 4a. A sends a notice signed with A's NEW keys -> B refuses & logs it; B's inbox stays empty!
      const earlySend = await srvA.callText('send', {
        to: `${b.address}/kq`,
        body: 'before confirm from A new keys',
        chat_ticket: issueTicket(checkA, { chat: SESSION_A }),
      });
      assert.ok(earlySend.includes('published'), earlySend);
      await clock.until(
        () => checkB.auditLog().some((l) => l.direction === 'in' && l.result === 'refused: signature'),
        'B refusing notice signed with unconfirmed new keys',
        WAIT_MS,
      );
      const bInboxBefore = await srvB.callText('inbox', { chat_ticket: issueTicket(checkB, { chat: SESSION_B }) });
      assert.ok(!bInboxBefore.includes('before confirm from A new keys'), `unconfirmed notice leaked to B inbox: ${bInboxBefore}`);

      // 4b. Meanwhile B sends a notice to A -> sealed to A's OLD pinned X-Wing key -> A opens with previous.xwingSeed!
      const inFlightSend = await srvB.callText('send', {
        to: `${a.address}/kq`,
        body: 'in flight to A old key',
        chat_ticket: issueTicket(checkB, { chat: SESSION_B }),
      });
      assert.ok(inFlightSend.includes('published'), inFlightSend);
      const aInboxInFlight = await eventually(
        async () => {
          const text = await srvA.callText('inbox', { chat_ticket: issueTicket(checkA, { chat: SESSION_A }) });
          return text.includes('in flight to A old key') ? text : null;
        },
        'A reading notice sealed to previous X-Wing key',
      );
      assert.ok(aInboxInFlight.includes('in flight to A old key'));

      // 5. B's owner confirms A's new friend code via friends confirm!
      const confirmRes = await srvB.call('friends', { action: 'confirm', code: newCodeA });
      assert.ok(!confirmRes.isError, JSON.stringify(confirmRes));
      const confirmText = confirmRes.content.map((c) => c.text).join('');
      allToolText.push(confirmText);
      assert.ok(confirmText.includes(a.address), confirmText);

      const bListAfter = await srvB.callText('friends', { action: 'list' });
      assert.ok(bListAfter.includes(newCodeA), bListAfter);
      assert.ok(!bListAfter.includes('pending rotation'), bListAfter);

      // 6. After B confirms:
      // 6a. A sends a notice signed with A's NEW keys -> B reads it in inbox!
      const postSend = await srvA.callText('send', {
        to: `${b.address}/kq`,
        body: 'after confirm from A new keys',
        chat_ticket: issueTicket(checkA, { chat: SESSION_A }),
      });
      assert.ok(postSend.includes('published'), postSend);
      const bInboxAfter = await eventually(
        async () => {
          const text = await srvB.callText('inbox', { chat_ticket: issueTicket(checkB, { chat: SESSION_B }) });
          return text.includes('after confirm from A new keys') ? text : null;
        },
        'B reading A notice after confirm',
      );
      assert.ok(bInboxAfter.includes('after confirm from A new keys'));

      // 6b. B replies -> sealed to A's NEW X-Wing key -> A reads it in its unchanged inbox!
      const replySend = await srvB.callText('send', {
        to: `${a.address}/kq`,
        body: 'reply sealed to A new key',
        chat_ticket: issueTicket(checkB, { chat: SESSION_B }),
      });
      assert.ok(replySend.includes('published'), replySend);
      const aInboxReply = await eventually(
        async () => {
          const text = await srvA.callText('inbox', { chat_ticket: issueTicket(checkA, { chat: SESSION_A }) });
          return text.includes('reply sealed to A new key') ? text : null;
        },
        'A reading B reply sealed to new key',
      );
      assert.ok(aInboxReply.includes('reply sealed to A new key'));

      // 7. Secret hygiene: no old or new private seeds in any tool output, and no old signing seeds on disk.
      const combined = allToolText.join('\n');
      assertNoSecret(combined, a.identity, 'tool outputs (old A)');
      assertNoSecret(combined, newIdentityA, 'tool outputs (new A)');
      assertNoSecret(combined, b.identity, 'tool outputs (B)');
      const rawA = fs.readFileSync(path.join(a.dir, 'identity.json'), 'utf8');
      assert.ok(!rawA.includes(a.identity.ed25519Seed.toString('hex')), 'no old ed25519Seed in A identity.json');
      assert.ok(!rawA.includes(a.identity.mldsaSeed.toString('hex')), 'no old mldsaSeed in A identity.json');
      assert.deepEqual(srvA.errors, [], 'no mailroom errors on A');
      assert.deepEqual(srvB.errors, [], 'no mailroom errors on B');
      passed = true;
    } finally {
      // Both servers are closed on the test's clock, also after a failure; a
      // failure to close is reported only when nothing failed before it.
      const failures = [];
      for (const end of ends) {
        try {
          await end();
        } catch (error) {
          failures.push(error);
        }
      }
      if (passed && failures.length > 0) throw failures[0];
    }
  });
});
