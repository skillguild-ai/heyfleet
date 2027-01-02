// Independent tests of a stop or a lost lease while requests are under way:
//   1 — card publish on stop (core/directory.js startCardRefresh,
//       core/mailroom.js startMailroom)
//   2 — pull waiting on access token (core/pubsub.js pull,
//       core/mailroom.js startMailroom)
//   3 — preserve unrelated errors (core/pubsub.js call/pull,
//       core/receive.js runInbox, core/directory.js readDirectory,
//       core/mailroom.js startMailroom)
//
// Written from openspec/specs/message-delivery/spec.md and the public interface.
// All HTTP traffic stays on 127.0.0.1 (port 0). All scratch files and stores
// live under <repo>/.tmp via scratch().
//
// Time (2027-01-01): no real time decides a result. Every test holds the clock
// (helpers/held-google.js) before it makes a client, a lease or a loop. "At
// once" means with that clock not moved at all, so that a delay of 1 ms fails.
// "Stays open" and "no further request" are checked while the clock goes on in
// small steps.
// A request count to hold against after a shutdown is read before the call
// that starts it, so that a request begun during the shutdown shows (2027-01-01).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import util from 'node:util';
import { createPubSub, PubSubError, topicsReader, DIRECTORY_TOPIC } from '../../core/pubsub.js';
import { createTokenHelper } from '../../core/gcloud-tokens.js';
import { runInbox } from '../../core/receive.js';
import {
  CARD_REFRESH_MS,
  startCardRefresh,
  readDirectory,
  makeCard,
  storeCard,
  recordPublishedCard,
  cardKeys,
} from '../../core/directory.js';
import { startMailroom } from '../../core/mailroom.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { friendCode } from '../../core/friend-code.js';
import { setChat } from '../../core/chats.js';
import { scratch } from './helpers/procs.js';
import { holdTime, noDeadline, deferred, follow, sendJson, turn } from './helpers/held-google.js';
import {
  A,
  B,
  C,
  NOW,
  ACCOUNT_A,
  SUBSCRIPTION,
  certs,
  notice,
  setup as setupReceive,
  befriend,
} from './helpers/messages.js';
import { idText, cardOf, befriendOn } from './helpers/peers.js';
import { received } from './helpers/google-http.js';

const PROJECT = 'heyfleet-test';
const OWNER = 'owner@example.com';
const TOPIC = 'messages';
const SUB = 'test-sub';
const INBOX_A = `inbox-${idText(A.id)}`;
const DIR_A = `dir-${idText(A.id)}`;
const ADDRESS_A = 'owner/mac-a/claude-code';
// No test here is about a take-over, so the time for it is far longer than a busy
// machine stands still: a live holder keeps its lease, and only a release frees it.
const FAST = { takeoverMs: 600_000, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const T = { timeout: 25_000 };
// How far the clock goes on to see that something stays open, or that no request
// comes late: past the first pause after a failed pull (1 s), past several card
// intervals of these tests and past every pause of FAST.
const AFTER_MS = 1_000;
const POSIX = { skip: process.platform === 'win32' ? 'fake gcloud is a shebang script' : false, timeout: 25_000 };

const TOKEN_PREFIX = 'ya29.ISSUE160R1-TOKEN-SECRET-';
const BODY_SECRET = 'ISSUE160R1-BODY-SECRET-54321';
const SECRETS = ['ISSUE160R1-TOKEN-SECRET', BODY_SECRET];

function assertClean(text, what) {
  for (const secret of SECRETS) {
    assert.ok(!String(text).includes(secret), `${what} must not leak ${secret}`);
  }
}

function assertCleanPubSubError(err, code) {
  assert.ok(err instanceof PubSubError, `expected PubSubError, got ${err?.name}: ${err?.message}`);
  assert.equal(err.code, code);
  assertClean(err.message, 'error message');
  assertClean(err.stack, 'error stack');
  assertClean(util.inspect(err, { depth: 10, showHidden: true }), 'inspected error');
  for (let c = err.cause, d = 0; c !== undefined && d < 10; c = c?.cause, d += 1) {
    assertClean(util.inspect(c, { depth: 10, showHidden: true }), 'error cause');
  }
  return err;
}

function fakeTokens() {
  let n = 0;
  return {
    get calls() { return n; },
    async accessToken() {
      n += 1;
      return `${TOKEN_PREFIX}${n}-zz`;
    },
    async idToken() {
      throw new Error('no robot ID token in these tests');
    },
  };
}

const leaseHolder = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;

// Pre-seed A's own card as freshly published so startMailroom's initial card
// refresh sees 'fresh' and does not publish a card during tests that focus on
// pull token waits or config changes.
function seedFreshOwnCard(store, { now = NOW } = {}) {
  const { card } = makeCard({ identity: A, address: ADDRESS_A, account: ACCOUNT_A, now });
  storeCard(store, card);
  recordPublishedCard(store, {
    project: PROJECT,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    code: friendCode({ id: A.id, ...cardKeys(A) }),
  });
}

function writeConfig(dir, over = {}) {
  const cfg = {
    v: 1,
    harness: 'claude-code',
    person: 'owner',
    machine: 'mac-a',
    project: PROJECT,
    account: ACCOUNT_A,
    robot: null,
    ...over,
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  return cfg;
}

function startRealRoom(s, file, pubsub, extra = {}) {
  const roomStore = openStore(file);
  s.onCleanup(() => roomStore.close());
  const errors = [];
  const states = [];
  const m = startMailroom({
    store: roomStore,
    identity: A,
    project: PROJECT,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    pubsub,
    tokens: fakeTokens(),
    inboxSubscription: INBOX_A,
    directorySubscription: DIR_A,
    certs,
    clock: () => NOW,
    holder: 'room-160-r1',
    ...FAST,
    onError: (e) => errors.push(e),
    onState: (st) => states.push(st),
    ...extra,
  });
  return { m, store: roomStore, errors, states };
}

// Spy on addEventListener / removeEventListener on a real AbortSignal instance
// (preserving `signal instanceof AbortSignal`) while accurately tracking
// `{ once: true }` auto-removal when the abort event fires.
function spyAbortSignal(signal) {
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  const active = new Map(); // listener -> { once }
  let added = 0;
  let removed = 0;

  signal.addEventListener = function (type, listener, options) {
    if (type === 'abort' && listener) {
      added += 1;
      const once = Boolean(options && typeof options === 'object' && options.once);
      active.set(listener, { once });
    }
    return origAdd(type, listener, options);
  };
  signal.removeEventListener = function (type, listener, options) {
    if (type === 'abort' && listener && active.has(listener)) {
      removed += 1;
      active.delete(listener);
    }
    return origRemove(type, listener, options);
  };
  // Track once-listeners cleared by the platform when abort fires.
  origAdd('abort', () => {
    for (const [fn, meta] of [...active.entries()]) {
      if (meta.once) active.delete(fn);
    }
  }, { once: true });

  return {
    get added() { return added; },
    get removed() { return removed; },
    get activeCount() { return active.size; },
  };
}

const pullCalls = (h) => h.calls.filter((c) => c.op === 'pull');
const openPullCalls = (h) => pullCalls(h).filter((c) => !c.done);
const abortedFlags = (calls) => calls.map((c) => c.signal.aborted);
const publishCall = (h) => h.calls.find((c) => c.op === 'publish');

// ============================================================ 1. Card publish on stop

describe('card publish on stop (core/directory.js & core/mailroom.js)', () => {
  test('startCardRefresh: stop() and .done resolve only after an in-flight publish finishes, and cancel future ticks even when kick() arrived during the publish', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160r1-cardref-', holdClock: () => holdTime(t, NOW) });
    const { h } = ctx;
    const pubArrived = deferred();
    const pubGate = deferred();
    const g = await h.google((rec, res) => {
      if (rec.op === 'publish' && rec.topic === DIRECTORY_TOPIC) {
        if (g.publishesFor(DIRECTORY_TOPIC).length === 1) {
          rec.held = true;
          pubArrived.resolve(rec);
          pubGate.promise.then(() => sendJson(res, 200, { messageIds: ['card-1'] }));
          return;
        }
        return sendJson(res, 200, { messageIds: ['card-extra'] });
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      timeoutSignal: noDeadline,
    });
    const errors = [];
    const refresh = startCardRefresh({
      lease: ctx.lease,
      pubsub,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      project: PROJECT,
      intervalMs: 40,
      retryMs: 20,
      onError: (e) => errors.push(e),
    });

    try {
      await h.runDue(); // the first tick is due at once
      const pubRec = await h.result(pubArrived.promise, 'first card publish to reach server');
      await h.settle();
      // Kick while the publish is in flight (would normally schedule an immediate follow-up tick).
      refresh.kick();

      const doneBefore = refresh.done;
      assert.equal(typeof doneBefore?.then, 'function', 'refresh.done must be a Promise');
      const stopPromise = refresh.stop();
      assert.equal(typeof stopPromise?.then, 'function', 'refresh.stop() must return a Promise');
      assert.equal(refresh.running, false, 'running becomes false on stop()');

      const seenStop = follow(stopPromise);
      const seenDone = follow(doneBefore);

      // Hold the publish open: neither stop() nor .done may settle early.
      await h.advance(AFTER_MS);
      assert.equal(seenStop.settled, false, 'stop() must wait for the running card publish tick');
      assert.equal(seenDone.settled, false, '.done must wait for the running card publish tick');
      assert.equal(pubRec.abortedByClient, false, 'in-flight card publish must not be cut');
      assert.equal(publishCall(h).signal.aborted, false, 'nothing ends the request of the card publish');

      // Release the publish response.
      pubGate.resolve();
      await h.result(Promise.all([stopPromise, doneBefore]), 'stop() and .done after publish completes');
      await h.settle();
      assert.equal(pubRec.finished, true, 'HTTP card publish finished cleanly');
      assert.equal(pubRec.abortedByClient, false);

      // Kick again after stop and go past several intervalMs: no second tick may start.
      refresh.kick();
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, 1, 'no second request after stop()');
      assert.equal(g.publishesFor(DIRECTORY_TOPIC).length, 1, 'no second card tick after stop()');
      assert.deepEqual(errors, [], 'no errors');

      // Calling stop() / reading .done when idle returns a resolved promise immediately.
      await h.result(refresh.stop(), 'idle stop()');
      await h.result(refresh.done, 'idle .done');
    } finally {
      pubGate.resolve();
      await g.close();
      await h.drain(refresh.stop());
    }
  });

  test('startMailroom: stop() during an in-flight card publish releases the lease at once, aborts both pulls, waits for the card publish to finish, and starts no second tick even if kicked', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-cardstop-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());

    const cardArrived = deferred();
    const cardGate = deferred();
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish' && rec.topic === DIRECTORY_TOPIC) {
        if (g.publishesFor(DIRECTORY_TOPIC).length === 1) {
          rec.held = true;
          cardArrived.resolve(rec);
          cardGate.promise.then(() => sendJson(res, 200, { messageIds: ['card-1'] }));
          return;
        }
        return sendJson(res, 200, { messageIds: ['card-extra'] });
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await h.until(() => room.m.state === 'active', 'mailroom active');
      await h.runDue(); // the card goes out
      const cardReq = await h.result(cardArrived.promise, 'directory card publish to reach server');
      await h.until(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        'both inbox and directory pulls held open',
      );
      await h.settle();
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);
      const pulls = openPullCalls(h);

      // Kick during the running card publish.
      room.m.kick();

      const atStop = h.calls.length;
      const stopping = room.m.stop();
      const seen = follow(stopping);

      // Lease is released IMMEDIATELY before waiting for the card publish.
      assert.equal(leaseHolder(check), null, 'SQLite lease released at once on stop()');
      const nextLease = new Lease(check, { holder: 'successor' });
      assert.equal(nextLease.tryAcquire(), true, 'another mailroom can take the lease at once');
      nextLease.release();

      // Both pulls abort at once while the card publish stays uncut and stop() keeps waiting.
      assert.deepEqual(abortedFlags(pulls), [true, true], 'stop() reaches both pulls at once');
      assert.equal(publishCall(h).signal.aborted, false, 'stop() does not reach the card publish');
      await h.settle();
      assert.equal(inboxReq.abortedByClient && dirReq.abortedByClient, true, 'both held pulls aborted');
      await h.advance(AFTER_MS);
      assert.equal(seen.settled, false, 'stop() must NOT resolve before the in-flight card publish finishes');
      assert.equal(cardReq.abortedByClient, false, 'in-flight card publish must NOT be cut by stop()');

      // Server finishes the card publish reply.
      cardGate.resolve();
      await h.result(stopping, 'stop() to resolve after card publish completes');
      await h.settle();
      assert.equal(cardReq.finished, true, 'card publish received server 200 response');
      assert.equal(cardReq.abortedByClient, false);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, [], 'zero onError calls');

      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, atStop, 'no request after stop()');
      assert.equal(g.publishesFor(DIRECTORY_TOPIC).length, 1, 'no second card publish started after stop()');
    } finally {
      cardGate.resolve();
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('startMailroom: stop() called shortly after a lost lease while that session card publish is still in flight still waits for the running card publish', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-lost-then-stop-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const other = openStore(file);
    s.onCleanup(() => other.close());

    const cardArrived = deferred();
    const cardGate = deferred();
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish' && rec.topic === DIRECTORY_TOPIC) {
        rec.held = true;
        cardArrived.resolve(rec);
        cardGate.promise.then(() => sendJson(res, 200, { messageIds: ['card-1'] }));
        return;
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub);
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    s.onCleanup(() => intruder.release());

    try {
      await h.until(() => room.m.state === 'active', 'mailroom active');
      await h.runDue(); // the card goes out
      const cardReq = await h.result(cardArrived.promise, 'card publish in flight');
      await h.until(() => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A), 'both pulls open');

      // Intruder steals the lease; mailroom transitions to standby while card publish is still running.
      await h.advance(1); // the holder's heartbeat is now older than this moment
      assert.equal(intruder.tryAcquire(), true, 'intruder to take lease');
      await h.within(FAST.renewMs, () => !room.m.lease.held, 'the mailroom to find its lease gone');
      assert.equal(room.m.state, 'standby', 'mailroom standby after lease loss');
      assert.equal(cardReq.finished, false, 'card publish is still in flight');
      assert.equal(cardReq.abortedByClient, false);

      // Now call stop() shortly after the lost lease.
      const atStop = h.calls.length;
      const stopping = room.m.stop();
      const seen = follow(stopping);
      await h.advance(AFTER_MS);
      assert.equal(seen.settled, false, 'stop() must still wait for the running card publish from the previous session');
      assert.equal(cardReq.abortedByClient, false, 'card publish still uncut');
      assert.equal(publishCall(h).signal.aborted, false, 'stop() does not reach the card publish');

      cardGate.resolve();
      await h.result(stopping, 'stop() to resolve once card publish finishes');
      await h.settle();
      assert.equal(cardReq.finished, true);
      assert.equal(cardReq.abortedByClient, false);
      assert.equal(room.m.state, 'stopped');
      assert.deepEqual(room.errors, [], 'zero onError calls');
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, atStop, 'no request after stop()');
    } finally {
      cardGate.resolve();
      intruder.release();
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('startMailroom: lost lease WITHOUT stop() transitions to standby at once without waiting for the running card publish, and the publish completes on its own', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-lost-nowait-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const other = openStore(file);
    s.onCleanup(() => other.close());

    const cardArrived = deferred();
    const cardGate = deferred();
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish' && rec.topic === DIRECTORY_TOPIC) {
        rec.held = true;
        cardArrived.resolve(rec);
        cardGate.promise.then(() => sendJson(res, 200, { messageIds: ['card-1'] }));
        return;
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub);
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    s.onCleanup(() => intruder.release());

    try {
      await h.until(() => room.m.state === 'active', 'mailroom active');
      await h.runDue(); // the card goes out
      const cardReq = await h.result(cardArrived.promise, 'card publish in flight');
      await h.until(() => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A), 'both pulls open');
      await h.settle();
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);
      const pulls = openPullCalls(h);

      await h.advance(1); // the holder's heartbeat is now older than this moment
      assert.equal(intruder.tryAcquire(), true, 'intruder to take lease');

      // Must reach standby and abort both pulls while the card publish is STILL held open!
      await h.within(FAST.renewMs, () => !room.m.lease.held, 'the mailroom to find its lease gone');
      assert.deepEqual(abortedFlags(pulls), [true, true], 'both pulls are ended as the lease is found gone');
      assert.equal(publishCall(h).signal.aborted, false, 'the lost lease does not reach the card publish');
      assert.equal(room.m.state, 'standby', 'standby without waiting for card publish');
      assert.equal(inboxReq.abortedByClient && dirReq.abortedByClient, true, 'both held pulls aborted');
      assert.equal(cardReq.finished, false, 'standby arrived before card publish finished');
      assert.equal(cardReq.abortedByClient, false, 'card publish was NOT cut');
      assert.deepEqual(room.errors, []);

      // Release the card publish and verify it completes cleanly on its own.
      cardGate.resolve();
      await h.until(() => cardReq.finished, 'card publish to finish on its own');
      assert.equal(cardReq.abortedByClient, false);
      await h.advance(AFTER_MS);
      assert.equal(pullCalls(h).length, 2, 'no request for a pull while in standby');
      assert.equal(g.publishesFor(DIRECTORY_TOPIC).length, 1, 'no second card publish');
      assert.deepEqual(room.errors, []);
    } finally {
      cardGate.resolve();
      intruder.release();
      await g.close();
      await h.drain(room.m.stop());
    }
  });
});

// ============================================================ 2. Pull waiting on access token

describe('pull stops waiting on accessToken on abort (core/pubsub.js & core/mailroom.js)', () => {
  test('pull({ signal }) aborts while tokens.accessToken is pending: rejects ABORTED at once, frees BUSY lock at once, sends no HTTP request on late token', T, async (t) => {
    const h = holdTime(t, NOW);
    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const t1Entered = deferred();
    const t1Gate = deferred();
    let calls = 0;
    const tokens = {
      async accessToken() {
        calls += 1;
        if (calls === 1) {
          t1Entered.resolve();
          return t1Gate.promise;
        }
        return `${TOKEN_PREFIX}${calls}-ok`;
      },
      async idToken() {
        throw new Error('unused');
      },
    };
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    pending.catch(() => {});
    await h.result(t1Entered.promise, 'first pull to wait on accessToken');

    ac.abort();
    const err = await h.rejection(pending, 'pull abort while waiting on accessToken');
    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(err.status, undefined);
    assert.equal(h.calls.length, 0, 'no request was begun');
    assert.equal(g.requests.length, 0, 'no HTTP request before late token');

    // Subscription BUSY lock must be free at once — even BEFORE t1 resolves!
    const next = await h.result(pubsub.pull(SUB), 'follow-up pull on same subscription while t1 still pending');
    assert.deepEqual(next, []);
    assert.equal(g.requests.length, 1, 'only the follow-up pull hit HTTP');

    // Now resolve the abandoned token lookup late: no HTTP request may start for pull 1.
    t1Gate.resolve(`${TOKEN_PREFIX}late-1`);
    await h.advance(AFTER_MS);
    assert.equal(h.calls.length, 1, 'late token from aborted pull began no request');
    assert.equal(g.requests.length, 1, 'late token from aborted pull started no HTTP request');
  });

  test('pull({ signal }) abandoned token lookup rejecting late after abort causes no unhandledRejection', T, async (t) => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));

    const h = holdTime(t, NOW);
    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const t1Entered = deferred();
    const t1Gate = deferred();
    const tokens = {
      async accessToken() {
        t1Entered.resolve();
        return t1Gate.promise;
      },
      async idToken() {
        throw new Error('unused');
      },
    };
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    pending.catch(() => {});
    await h.result(t1Entered.promise, 'pull to enter accessToken');

    ac.abort();
    const err = await h.rejection(pending, 'pull to reject ABORTED');
    assertCleanPubSubError(err, 'ABORTED');

    // Reject the abandoned token promise late.
    t1Gate.reject(new Error(`late gcloud failure ${TOKEN_PREFIX}secret`));
    await h.advance(AFTER_MS); // Node reports an unhandled rejection within a turn
    assert.deepEqual(unhandled, [], `expected zero unhandledRejections, got ${unhandled.length}`);
    assert.equal(g.requests.length, 0);
  });

  test('pull({ signal }) removes the abort listener added for the token wait on normal settlement, token error, and abort (no listener leak)', T, async (t) => {
    const h = holdTime(t, NOW);
    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    let mode = 'ok';
    let pauseGate = null;
    let pauseEntered = null;
    let n = 0;
    const tokens = {
      async accessToken() {
        n += 1;
        if (mode === 'ok') {
          await turn(); // the token comes a turn of the event loop later
          return `${TOKEN_PREFIX}${n}`;
        }
        if (mode === 'fail') {
          await turn();
          throw new Error('token lookup failed');
        }
        pauseEntered.resolve();
        return pauseGate.promise;
      },
      async idToken() {
        throw new Error('unused');
      },
    };
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens,
      attempts: 1,
      sleep: async () => {},
      timeoutSignal: noDeadline,
    });

    // Case A: normal token resolution across multiple pulls must add and remove listeners with zero accumulation.
    const ac1 = new AbortController();
    const spy1 = spyAbortSignal(ac1.signal);
    for (let i = 0; i < 4; i += 1) {
      assert.deepEqual(await h.result(pubsub.pull(SUB, { signal: ac1.signal }), `pull ${i + 1}`), []);
      assert.equal(spy1.activeCount, 0, `pull ${i + 1}: abort listener must be removed after normal settlement`);
    }
    assert.ok(spy1.added >= 4, `expected at least 4 abort listeners added across 4 pulls, saw ${spy1.added}`);
    assert.ok(spy1.removed >= 4, `expected abort listeners explicitly removed on normal settlement, saw ${spy1.removed}`);

    // Case B: token lookup rejects -> abort listener still removed.
    mode = 'fail';
    const beforeFailAdded = spy1.added;
    await h.result(
      assert.rejects(() => pubsub.pull(SUB, { signal: ac1.signal }), /token lookup failed/),
      'the pull with a failing token lookup',
    );
    assert.ok(spy1.added > beforeFailAdded, 'listener was registered for the failing token wait');
    assert.equal(spy1.activeCount, 0, 'abort listener must be removed when token lookup rejects');

    // Case C: signal aborts while token lookup is pending -> listener cleared immediately.
    mode = 'pause';
    pauseEntered = deferred();
    pauseGate = deferred();
    const ac2 = new AbortController();
    const spy2 = spyAbortSignal(ac2.signal);
    const pending = pubsub.pull(SUB, { signal: ac2.signal });
    pending.catch(() => {});
    await h.result(pauseEntered.promise, 'paused token lookup');
    assert.ok(spy2.added >= 1, 'abort listener registered during pending token lookup');

    ac2.abort();
    const err = await h.rejection(pending, 'abort during token lookup');
    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(spy2.activeCount, 0, 'abort listener must be removed on abort');
    pauseGate.resolve(`${TOKEN_PREFIX}late`);
    await h.advance(AFTER_MS);
    assert.equal(spy2.activeCount, 0);
  });

  test('concurrent publish and acknowledge sharing a real createTokenHelper lookup with an aborted pull still get the token and succeed', POSIX, async (t) => {
    const s = scratch(t, 'issue160r1-shared-tok-');
    const h = holdTime(t, NOW);
    const binDir = path.join(s.dir, 'bin');
    fs.mkdirSync(binDir);
    // The fake gcloud says that it runs by connecting here, and prints its
    // token when the test writes to that socket: no file polls and no timer.
    // Every run is released, also one more than there should be, so that none
    // is left waiting.
    const gcloudStarted = deferred();
    const gcloudEnded = deferred();
    const sockets = new Set();
    let released = false;
    const gate = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => gcloudEnded.resolve());
      socket.resume();
      if (released) socket.write('go\n');
      gcloudStarted.resolve();
    });
    const releaseGcloud = () => {
      released = true;
      for (const socket of sockets) socket.write('go\n');
    };
    await new Promise((resolve) => gate.listen(0, '127.0.0.1', resolve));
    const endGcloud = () => {
      for (const socket of sockets) socket.destroy();
      if (gate.listening) gate.close();
    };
    t.after(endGcloud);
    const logFile = path.join(s.dir, 'gcloud.log');
    const expiryIso = new Date(Date.now() + 3_600_000).toISOString();
    const expectedToken = `${TOKEN_PREFIX}shared-single-flight`;

    const fakeGcloud = `#!/usr/bin/env node
const fs = process.getBuiltinModule('node:fs');
const net = process.getBuiltinModule('node:net');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const gate = net.connect(${gate.address().port}, '127.0.0.1');
gate.once('data', () => {
  process.stdout.write(JSON.stringify({
    credential: { access_token: ${JSON.stringify(expectedToken)}, token_expiry: ${JSON.stringify(expiryIso)} },
  }) + '\\n');
  gate.end();
});
`;
    fs.writeFileSync(path.join(binDir, 'gcloud'), fakeGcloud);
    fs.chmodSync(path.join(binDir, 'gcloud'), 0o755);

    const g = await h.google((rec, res) => {
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['pub-shared-1'] });
      sendJson(res, 200, {});
    });

    const helper = createTokenHelper({
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      timeoutMs: 0, // no deadline for gcloud: it would run on the real clock
    });
    // The first lookup is the one that runs gcloud. That run is real work, and
    // the test waits for it by itself, with no bound but its own timeout.
    let lookup;
    const tokens = {
      accessToken(options) {
        const asked = helper.accessToken(options);
        lookup ??= asked;
        return asked;
      },
    };
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const pullP = pubsub.pull(SUB, { signal: ac.signal });
    const pubP = pubsub.publish(TOPIC, [{ data: Buffer.from('hello shared') }]);
    const ackP = pubsub.acknowledge(SUB, ['ack-shared-1']);
    pullP.catch(() => {});
    pubP.catch(() => {});
    ackP.catch(() => {});

    try {
      await h.external(gcloudStarted.promise, 'shared fake gcloud to start');

      // Abort the pull while the shared gcloud lookup is still paused.
      ac.abort();
      const pullErr = await h.rejection(pullP, 'aborted pull during shared token lookup');
      assertCleanPubSubError(pullErr, 'ABORTED');

      // Release the single-flight fake gcloud process: publish and acknowledge must receive the token and succeed.
      releaseGcloud();
      await h.external(lookup, 'the gcloud run to hand out its token');
      const [ids, ackRes] = await h.result(
        Promise.all([pubP, ackP]),
        'concurrent publish and acknowledge to complete on shared token',
      );
      await h.external(gcloudEnded.promise, 'the fake gcloud to end');
      assert.deepEqual(ids, ['pub-shared-1']);
      assert.equal(ackRes, undefined);

      // Verify exact HTTP traffic: zero pulls, one publish and one ack both bearing the shared token, one gcloud run.
      assert.equal(g.pullsFor(SUB).length, 0, 'aborted pull sent no HTTP request');
      assert.equal(g.publishesFor(TOPIC).length, 1);
      assert.equal(g.acksFor(SUB).length, 1);
      assert.equal(g.publishesFor(TOPIC)[0].headers.authorization, `Bearer ${expectedToken}`);
      assert.equal(g.acksFor(SUB)[0].headers.authorization, `Bearer ${expectedToken}`);

      const gcloudRuns = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
      assert.equal(gcloudRuns.length, 1, 'shared token lookup ran gcloud only once');
    } finally {
      endGcloud();
      await g.close();
      await h.drain(pullP, pubP, ackP);
    }
  });

  test('startMailroom: stop() while both inbox and directory pulls wait on paused tokens.accessToken finishes at once, calls onError zero times, sends zero pulls after late token, and leaves subscriptions usable', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-tokstop-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const tokenGate = deferred();
    let pausedCalls = 0;
    let holdTokens = true;
    const tokens = {
      async accessToken() {
        if (holdTokens) {
          pausedCalls += 1;
          return tokenGate.promise;
        }
        return `${TOKEN_PREFIX}after`;
      },
      async idToken() {
        throw new Error('unused');
      },
    };
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub, { tokens });

    try {
      await h.until(
        () => room.m.state === 'active' && pausedCalls >= 2,
        'both inbox and directory pulls waiting on accessToken',
      );
      await h.runDue();

      await h.result(room.m.stop(), 'mailroom.stop() while both pulls wait on accessToken');
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null, 'lease released');
      assert.deepEqual(room.errors, [], 'zero onError calls');

      // Release the late token: zero HTTP pulls may be sent for the stopped mailroom.
      holdTokens = false;
      tokenGate.resolve(`${TOKEN_PREFIX}late-room-stop`);
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, 0, 'no request was begun after the late token');
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, 0, 'zero HTTP pull requests after late token');

      // New pulls on both subscriptions work immediately (no stuck BUSY lock).
      assert.deepEqual(await h.result(pubsub.pull(INBOX_A), 'new inbox pull'), []);
      assert.deepEqual(await h.result(pubsub.pull(DIR_A), 'new directory pull'), []);
      assert.equal(g.pullsFor(INBOX_A).length, 1);
      assert.equal(g.pullsFor(DIR_A).length, 1);
    } finally {
      holdTokens = false;
      tokenGate.resolve(`${TOKEN_PREFIX}cleanup`);
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('startMailroom: lost lease while both inbox and directory pulls wait on paused tokens.accessToken reaches standby at once, calls onError zero times, sends zero pulls after late token, and leaves subscriptions usable', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-toklost-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const other = openStore(file);
    s.onCleanup(() => other.close());

    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const tokenGate = deferred();
    let pausedCalls = 0;
    let holdTokens = true;
    const tokens = {
      async accessToken() {
        if (holdTokens) {
          pausedCalls += 1;
          return tokenGate.promise;
        }
        return `${TOKEN_PREFIX}after`;
      },
      async idToken() {
        throw new Error('unused');
      },
    };
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub, { tokens });
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    s.onCleanup(() => intruder.release());

    try {
      await h.until(
        () => room.m.state === 'active' && pausedCalls >= 2,
        'both pulls waiting on accessToken',
      );
      await h.runDue();

      await h.advance(1); // the holder's heartbeat is now older than this moment
      assert.equal(intruder.tryAcquire(), true, 'intruder to take lease');

      await h.within(FAST.renewMs, () => !room.m.lease.held, 'the mailroom to find its lease gone');
      assert.equal(room.m.state, 'standby', 'standby transition while pulls wait on accessToken');
      assert.deepEqual(room.errors, [], 'zero onError calls on lease loss');

      // Late token resolves: zero HTTP pulls may start.
      holdTokens = false;
      tokenGate.resolve(`${TOKEN_PREFIX}late-room-lost`);
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, 0, 'no request was begun after the late token');
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, 0, 'zero HTTP pull requests after late token');
      assert.deepEqual(room.errors, []);

      // Both subscriptions are free for new pulls.
      assert.deepEqual(await h.result(pubsub.pull(INBOX_A), 'new inbox pull after lease loss'), []);
      assert.deepEqual(await h.result(pubsub.pull(DIR_A), 'new dir pull after lease loss'), []);
    } finally {
      holdTokens = false;
      tokenGate.resolve(`${TOKEN_PREFIX}cleanup`);
      intruder.release();
      await g.close();
      await h.drain(room.m.stop());
    }
  });
});

// ============================================================ 3. Preserve unrelated errors

describe('preserve unrelated errors (core/pubsub.js, core/receive.js, core/directory.js, core/mailroom.js)', () => {
  test('core/pubsub.js pull({ signal }): guard aborting signal and throwing HEYFLEET_CONFIG_CHANGED propagates that exact guard error (NOT ABORTED), both on first attempt and on retry', T, async (t) => {
    const h = holdTime(t, NOW);
    let failFirst = false;
    const g = await h.google((rec, res) => {
      if (failFirst) {
        failFirst = false;
        return sendJson(res, 503, { error: { code: 503, message: 'busy', status: 'UNAVAILABLE' } });
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 2,
      sleep: async () => {},
      timeoutSignal: noDeadline,
    });

    // Attempt 1: guard aborts signal and throws HEYFLEET_CONFIG_CHANGED.
    const ac1 = new AbortController();
    const cfgErr1 = Object.assign(new Error('config changed: quit Claude and open it again'), {
      code: 'HEYFLEET_CONFIG_CHANGED',
    });
    const caught1 = await h.rejection(
      pubsub.pull(SUB, {
        signal: ac1.signal,
        guard: () => {
          ac1.abort();
          throw cfgErr1;
        },
      }),
      'the pull with a guard error',
    );
    assert.equal(caught1, cfgErr1, 'must propagate exact guard error, not ABORTED');
    assert.equal(caught1.code, 'HEYFLEET_CONFIG_CHANGED');
    assert.equal(g.requests.length, 0);

    // Retry attempt 2: attempt 1 gets 503, then attempt 2 guard aborts signal and throws HEYFLEET_CONFIG_CHANGED.
    failFirst = true;
    const ac2 = new AbortController();
    const cfgErr2 = Object.assign(new Error('config changed on retry'), {
      code: 'HEYFLEET_CONFIG_CHANGED',
    });
    let guardCalls = 0;
    const caught2 = await h.rejection(
      pubsub.pull(SUB, {
        signal: ac2.signal,
        guard: () => {
          guardCalls += 1;
          if (guardCalls === 2) {
            ac2.abort();
            throw cfgErr2;
          }
        },
      }),
      'the retried pull with a guard error',
    );
    assert.equal(caught2, cfgErr2, 'retry guard error must propagate unchanged, not ABORTED');
    assert.equal(g.requests.length, 1);

    // BUSY lock is free afterwards.
    assert.deepEqual(await h.result(pubsub.pull(SUB), 'follow-up pull'), []);
    assert.equal(g.requests.length, 2);
  });

  test('core/pubsub.js pull({ signal }): final non-retryable HTTP 403 propagates as PERMISSION_DENIED even when signal aborts concurrently, whereas retryable HTTP 503 after abort becomes ABORTED', T, async (t) => {
    const h = holdTime(t, NOW);
    let statusToSend = 403;
    const g = await h.google((rec, res) => {
      if (statusToSend === 403) {
        return sendJson(res, 403, { error: { code: 403, message: BODY_SECRET, status: 'PERMISSION_DENIED' } });
      }
      return sendJson(res, 503, { error: { code: 503, message: BODY_SECRET, status: 'UNAVAILABLE' } });
    });

    const sleeps = [];
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 3,
      sleep: async (ms) => { sleeps.push(ms); },
      timeoutSignal: noDeadline,
    });

    // Case A: HTTP 403 arrives and signal aborts concurrently -> must preserve PERMISSION_DENIED.
    statusToSend = 403;
    const ac403 = new AbortController();
    h.afterResponse = () => ac403.abort(); // the signal aborts as the answer arrives
    const err403 = await h.rejection(pubsub.pull(SUB, { signal: ac403.signal }), 'the pull that Google refuses');
    assert.equal(ac403.signal.aborted, true, 'the abort came with the answer');
    assertCleanPubSubError(err403, 'PERMISSION_DENIED');
    assert.equal(err403.status, 403);
    assert.equal(err403.retryable, false);
    assert.deepEqual(sleeps, [], 'no retry sleep on 403');

    // Case B (contrast): retryable HTTP 503 arrives and signal aborts concurrently -> becomes ABORTED with no retry.
    statusToSend = 503;
    const ac503 = new AbortController();
    h.afterResponse = () => ac503.abort();
    const reqsBefore503 = g.requests.length;
    const err503 = await h.rejection(pubsub.pull(SUB, { signal: ac503.signal }), 'the pull answered with a retryable 503');
    assert.equal(ac503.signal.aborted, true, 'the abort came with the answer');
    assertCleanPubSubError(err503, 'ABORTED');
    assert.equal(err503.retryable, false);
    await h.advance(AFTER_MS);
    assert.equal(g.requests.length, reqsBefore503 + 1, 'no retry attempt after abort');
    assert.deepEqual(sleeps, [], 'no backoff sleep after abort');
  });

  test('startMailroom: config.json machine changes BEFORE a pull -> HEYFLEET_CONFIG_CHANGED is reported via onError, lease released, standby reached fast without backoff', T, async (t) => {
    const s = scratch(t, 'issue160r1-cfg-before-');
    const h = holdTime(t, NOW);
    const initial = writeConfig(s.dir);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const firstPullsGate = deferred();
    let inboxPulls = 0;
    let dirPulls = 0;
    const g = await h.google((rec, res) => {
      if (rec.op === 'pull') {
        if (rec.sub === INBOX_A) {
          inboxPulls += 1;
          if (inboxPulls === 1) {
            rec.held = true;
            firstPullsGate.promise.then(() => sendJson(res, 200, {}));
            return;
          }
        }
        if (rec.sub === DIR_A) {
          dirPulls += 1;
          if (dirPulls === 1) {
            rec.held = true;
            firstPullsGate.promise.then(() => sendJson(res, 200, {}));
            return;
          }
        }
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    // Long pollMs / acquireEveryMs / retryMs so ONLY the pull path sees the
    // config change; any backoff sleep would outlast the steps of the clock here.
    const room = startRealRoom(s, file, pubsub, {
      topics: topicsReader(s.dir, initial),
      pollMs: 60_000,
      acquireEveryMs: 60_000,
      retryMs: 60_000,
      minEmptyGapMs: 5,
    });

    try {
      await h.until(
        () => room.m.state === 'active' && inboxPulls === 1 && dirPulls === 1,
        'initial pulls in flight',
      );
      await h.runDue();

      // Change machine in config.json BEFORE the second pull starts.
      writeConfig(s.dir, { machine: 'mac-b' });
      firstPullsGate.resolve();

      // Each loop waits the empty-pull gap of 5 ms before it pulls again; no
      // retry backoff may keep it alive after that.
      await h.within(5, () => room.m.state === 'standby', 'standby after config change before pull #2');
      // Restore config immediately after entering standby so standby cannot supply the error.
      writeConfig(s.dir, { machine: 'mac-a' });

      assert.equal(leaseHolder(check), null, 'lease released');
      const cfgErr = room.errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
      assert.ok(
        cfgErr,
        `expected HEYFLEET_CONFIG_CHANGED in onError, got: ${JSON.stringify(room.errors.map((e) => ({ code: e?.code, msg: e?.message })))}`,
      );
      await h.advance(AFTER_MS);
      assert.equal(pullCalls(h).length, 2, 'no further request for a pull');
      assert.equal(inboxPulls, 1, 'no second inbox HTTP pull sent after config changed');
      assert.equal(dirPulls, 1, 'no second directory HTTP pull sent after config changed');
    } finally {
      firstPullsGate.resolve();
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('startMailroom: config.json machine changes DURING a pull token lookup -> HEYFLEET_CONFIG_CHANGED is reported via onError, lease released, standby reached fast without backoff', T, async (t) => {
    const s = scratch(t, 'issue160r1-cfg-during-tok-');
    const h = holdTime(t, NOW);
    const initial = writeConfig(s.dir);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const tokenGate = deferred();
    let tokenCalls = 0;
    const tokens = {
      async accessToken() {
        tokenCalls += 1;
        await tokenGate.promise;
        return `${TOKEN_PREFIX}${tokenCalls}`;
      },
      async idToken() {
        throw new Error('unused');
      },
    };
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub, {
      tokens,
      topics: topicsReader(s.dir, initial),
      pollMs: 60_000,
      acquireEveryMs: 60_000,
      retryMs: 60_000,
      minEmptyGapMs: 5,
    });

    try {
      await h.until(
        () => room.m.state === 'active' && tokenCalls >= 2,
        'both pulls paused inside tokens.accessToken',
      );
      await h.runDue();

      // Change config.json WHILE the pulls are waiting for their access token.
      writeConfig(s.dir, { machine: 'mac-b' });
      tokenGate.resolve();

      // With the clock not moved: no backoff may keep the loop alive.
      await h.until(() => room.m.state === 'standby', 'standby after config changed during token lookup');
      // Restore config right away so standby cannot mask a missing pull error.
      writeConfig(s.dir, { machine: 'mac-a' });

      assert.equal(leaseHolder(check), null, 'lease released');
      const cfgErr = room.errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
      assert.ok(
        cfgErr,
        `expected HEYFLEET_CONFIG_CHANGED in onError, got: ${JSON.stringify(room.errors.map((e) => ({ code: e?.code, msg: e?.message })))}`,
      );
      await h.advance(AFTER_MS);
      assert.equal(pullCalls(h).length, 0, 'no request for a pull was begun');
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, 0, 'no HTTP pull sent after config changed during token lookup');
    } finally {
      tokenGate.resolve();
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('core/receive.js runInbox: in-flight ack answered with HTTP 403 after signal abort reports PERMISSION_DENIED with zero backoff sleep', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160r1-rx-ack403-', holdClock: () => holdTime(t, NOW) });
    const { h } = ctx;
    befriend(ctx.store, B);
    const m = notice({ n: 1, body: 'inbox ack 403 after abort' });
    const ackArrived = deferred();
    const ackGate = deferred();
    let pulls = 0;
    const g = await h.google((rec, res) => {
      if (rec.op === 'pull') {
        pulls += 1;
        if (pulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return sendJson(res, 200, {});
      }
      if (rec.op === 'acknowledge') {
        rec.held = true;
        ackArrived.resolve(rec);
        ackGate.promise.then(() =>
          sendJson(res, 403, { error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' } }),
        );
        return;
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      timeoutSignal: noDeadline,
    });
    const ac = new AbortController();
    const errors = [];
    const sleeps = [];
    const loop = runInbox({
      lease: ctx.lease,
      pubsub,
      subscription: SUBSCRIPTION,
      identity: A,
      clock: () => NOW,
      sleep: async (ms) => { sleeps.push(ms); },
      certs,
      signal: ac.signal,
      onError: (e) => errors.push(e),
    });
    loop.catch(() => {});

    try {
      await h.result(ackArrived.promise, 'inbox acknowledge to reach HTTP server');
      await h.settle();
      ac.abort();
      assert.equal(h.calls.find((c) => c.op === 'acknowledge').signal.aborted, false, 'the abort does not reach the acknowledgement');
      ackGate.resolve();
      await h.result(loop, 'runInbox to exit after ack 403');
      await h.advance(AFTER_MS);
      assert.equal(errors.length, 1, `expected 1 onError (PERMISSION_DENIED), got ${errors.length}`);
      assertCleanPubSubError(errors[0], 'PERMISSION_DENIED');
      assert.equal(errors[0].status, 403);
      assert.deepEqual(sleeps, [], 'must NOT sleep in backoff after reporting error on aborted signal');
      assert.equal(pulls, 1, 'no second pull started');
    } finally {
      ackGate.resolve();
      await g.close();
      ctx.lease.release();
      await h.drain(loop);
    }
  });

  test('core/directory.js readDirectory: in-flight ack answered with HTTP 403 after signal abort propagates PERMISSION_DENIED', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160r1-dir-ack403-', holdClock: () => holdTime(t, NOW) });
    const { h } = ctx;
    const cCard = cardOf(C);
    const ackArrived = deferred();
    const ackGate = deferred();
    let pulls = 0;
    const g = await h.google((rec, res) => {
      if (rec.op === 'pull') {
        pulls += 1;
        if (pulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, { data: cCard.data, attributes: cCard.attributes })] });
        return sendJson(res, 200, {});
      }
      if (rec.op === 'acknowledge') {
        rec.held = true;
        ackArrived.resolve(rec);
        ackGate.promise.then(() =>
          sendJson(res, 403, { error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' } }),
        );
        return;
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      timeoutSignal: noDeadline,
    });
    const ac = new AbortController();
    const loop = readDirectory({
      lease: ctx.lease,
      pubsub,
      subscription: DIR_A,
      clock: () => NOW,
      signal: ac.signal,
    });
    loop.catch(() => {});

    try {
      await h.result(ackArrived.promise, 'directory acknowledge to reach HTTP server');
      await h.settle();
      ac.abort();
      assert.equal(h.calls.find((c) => c.op === 'acknowledge').signal.aborted, false, 'the abort does not reach the acknowledgement');
      ackGate.resolve();
      const err = await h.rejection(loop, 'readDirectory to reject after ack 403');
      assertCleanPubSubError(err, 'PERMISSION_DENIED');
      assert.equal(err.status, 403);
      await h.advance(AFTER_MS);
      assert.equal(pulls, 1, 'no second directory pull started');
    } finally {
      ackGate.resolve();
      await g.close();
      ctx.lease.release();
      await h.drain(loop);
    }
  });

  test('core/directory.js readDirectory: non-ABORTED pull error while signal.aborted is true propagates unchanged (does not silently return caughtUp: false)', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160r1-dir-pullerr-', holdClock: () => holdTime(t, NOW) });
    const { h } = ctx;
    const ac = new AbortController();
    const permErr = new PubSubError('PERMISSION_DENIED', 'pull dir: HTTP 403 PERMISSION_DENIED', 403);
    const pubsub = {
      async pull() {
        ac.abort();
        throw permErr;
      },
      async acknowledge() {},
    };
    const caught = await h.rejection(
      readDirectory({
        lease: ctx.lease,
        pubsub,
        subscription: DIR_A,
        clock: () => NOW,
        signal: ac.signal,
      }),
      'readDirectory to reject with PERMISSION_DENIED',
    );
    assert.equal(caught, permErr, 'readDirectory must silence only code === ABORTED, not arbitrary errors when signal.aborted is true');
  });

  test('startMailroom: in-flight inbox acknowledgement answered with HTTP 403 after stop() is reported via onError (PERMISSION_DENIED) and exits at once without backoff', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-inbox-ack403-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);
    befriendOn(check, A, B);
    setChat(check, { chat: 'chat-kq', bot: 'kq', now: NOW });

    const m = notice({ n: 1, body: 'mailroom inbox ack 403 after stop' });
    const ackArrived = deferred();
    const ackGate = deferred();
    let inboxPulls = 0;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull' && rec.sub === INBOX_A) {
        inboxPulls += 1;
        if (inboxPulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return hold(rec, res);
      }
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'acknowledge' && rec.sub === INBOX_A) {
        rec.held = true;
        ackArrived.resolve(rec);
        ackGate.promise.then(() =>
          sendJson(res, 403, { error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' } }),
        );
        return;
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub, { retryMs: 60_000 });

    try {
      await h.result(ackArrived.promise, 'inbox acknowledge to reach HTTP server');
      await h.until(() => g.openPullFor(DIR_A), 'directory pull held open');
      await h.runDue();
      const dirReq = g.openPullFor(DIR_A);
      const pulls = openPullCalls(h);

      const stopping = room.m.stop();
      assert.deepEqual(abortedFlags(pulls), [true], 'stop() reaches the held pull at once');
      assert.equal(h.calls.find((c) => c.op === 'acknowledge').signal.aborted, false, 'stop() does not reach the acknowledgement');
      await h.settle();
      assert.equal(dirReq.abortedByClient, true, 'directory pull aborted');

      // Server answers the in-flight inbox acknowledge with 403 AFTER stop() aborted signal.
      ackGate.resolve();
      await h.result(stopping, 'mailroom.stop() to finish without backoff after inbox ack 403');
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);

      const permErr = room.errors.find((e) => e instanceof PubSubError && e.code === 'PERMISSION_DENIED');
      assert.ok(
        permErr,
        `expected PERMISSION_DENIED in onError, got: ${JSON.stringify(room.errors.map((e) => ({ code: e?.code, msg: e?.message })))}`,
      );
      assert.equal(permErr.status, 403);
      await h.advance(AFTER_MS);
      assert.equal(inboxPulls, 1, 'no second inbox pull after stop');
    } finally {
      ackGate.resolve();
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('startMailroom: in-flight directory acknowledgement answered with HTTP 403 after stop() is reported via onError (PERMISSION_DENIED) and exits at once without backoff', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-dir-ack403-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const cCard = cardOf(C);
    const ackArrived = deferred();
    const ackGate = deferred();
    let dirPulls = 0;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull' && rec.sub === DIR_A) {
        dirPulls += 1;
        if (dirPulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, { data: cCard.data, attributes: cCard.attributes })] });
        return hold(rec, res);
      }
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'acknowledge' && rec.sub === DIR_A) {
        rec.held = true;
        ackArrived.resolve(rec);
        ackGate.promise.then(() =>
          sendJson(res, 403, { error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' } }),
        );
        return;
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    // The clock stands still below, so any backoff sleep in directoryLoop fails.
    const room = startRealRoom(s, file, pubsub, { retryMs: 60_000 });

    try {
      await h.result(ackArrived.promise, 'directory acknowledge to reach HTTP server');
      await h.until(() => g.openPullFor(INBOX_A), 'inbox pull held open');
      await h.runDue();
      const inboxReq = g.openPullFor(INBOX_A);
      const pulls = openPullCalls(h);

      const stopping = room.m.stop();
      assert.deepEqual(abortedFlags(pulls), [true], 'stop() reaches the held pull at once');
      assert.equal(h.calls.find((c) => c.op === 'acknowledge').signal.aborted, false, 'stop() does not reach the acknowledgement');
      await h.settle();
      assert.equal(inboxReq.abortedByClient, true, 'inbox pull aborted');

      // Server answers the in-flight directory acknowledge with 403 AFTER stop() aborted signal.
      ackGate.resolve();
      await h.result(stopping, 'mailroom.stop() to finish without backoff after directory ack 403');
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);

      const permErr = room.errors.find((e) => e instanceof PubSubError && e.code === 'PERMISSION_DENIED');
      assert.ok(
        permErr,
        `expected PERMISSION_DENIED in onError, got: ${JSON.stringify(room.errors.map((e) => ({ code: e?.code, msg: e?.message })))}`,
      );
      assert.equal(permErr.status, 403);
      await h.advance(AFTER_MS);
      assert.equal(dirPulls, 1, 'no second directory pull after stop');
    } finally {
      ackGate.resolve();
      await g.close();
      await h.drain(room.m.stop());
    }
  });
});
