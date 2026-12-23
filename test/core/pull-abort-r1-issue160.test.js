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

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import util from 'node:util';
import { performance } from 'node:perf_hooks';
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
import { scratch, sleep, waitFor } from './helpers/procs.js';
import { longBackoff } from './helpers/long-backoff.js';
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
// What a stop may take on a busy machine; a pull is held far longer.
const STOP_BUDGET_MS = 5000;
const HOLD_PULL_MS = 18_000;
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function follow(promise) {
  const seen = { settled: false };
  Promise.resolve(promise).then(
    (value) => Object.assign(seen, { settled: true, value }),
    (error) => Object.assign(seen, { settled: true, error }),
  );
  return seen;
}

function within(promise, ms, what) {
  let timer;
  const raced = Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
  Promise.resolve(promise).catch(() => {});
  return raced;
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

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function opOf(url) {
  const m = /:(publish|pull|acknowledge|seek)$/.exec(url.split('?')[0]);
  return m ? m[1] : 'other';
}

function subOf(url) {
  const m = /\/subscriptions\/([^/:?]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

function topicOf(url) {
  const m = /\/topics\/([^/:?]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

async function createHttpGoogle(t, handler) {
  const requests = [];
  const openPulls = new Set();
  const sockets = new Set();
  const timers = new Set();
  let closed = false;

  const hold = (rec, res, ms = HOLD_PULL_MS) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      sendJson(res, 200, {});
    }, ms);
    timers.add(timer);
    res.once('close', () => {
      clearTimeout(timer);
      timers.delete(timer);
    });
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const op = opOf(req.url);
      const rec = {
        n: requests.length + 1,
        method: req.method,
        url: req.url,
        op,
        sub: subOf(req.url),
        topic: topicOf(req.url),
        headers: req.headers,
        body: bodyText,
        json: bodyText ? JSON.parse(bodyText) : undefined,
        abortedByClient: false,
        finished: false,
        closed: false,
      };
      requests.push(rec);
      if (op === 'pull') openPulls.add(rec);
      res.once('finish', () => { rec.finished = true; });
      res.once('close', () => {
        rec.closed = true;
        if (!res.writableEnded) rec.abortedByClient = true;
        openPulls.delete(rec);
      });
      handler(rec, res, { hold, sendJson });
    });
  });

  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  const close = async () => {
    if (closed) return;
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  t.after(close);

  return {
    endpoint,
    requests,
    openPulls,
    close,
    pullsFor: (sub) => requests.filter((r) => r.op === 'pull' && r.sub === sub),
    openPullFor: (sub) => [...openPulls].find((r) => r.sub === sub) ?? null,
    publishesFor: (topic) => requests.filter((r) => r.op === 'publish' && r.topic === topic),
    acksFor: (sub) => requests.filter((r) => r.op === 'acknowledge' && r.sub === sub),
  };
}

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

// ============================================================ 1. Card publish on stop

describe('card publish on stop (core/directory.js & core/mailroom.js)', () => {
  test('startCardRefresh: stop() and .done resolve only after an in-flight publish finishes, and cancel future ticks even when kick() arrived during the publish', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160r1-cardref-' });
    const pubArrived = deferred();
    const pubGate = deferred();
    const g = await createHttpGoogle(t, (rec, res) => {
      if (rec.op === 'publish' && rec.topic === DIRECTORY_TOPIC) {
        if (g.publishesFor(DIRECTORY_TOPIC).length === 1) {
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
      const pubRec = await within(pubArrived.promise, 3000, 'first card publish to reach server');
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
      await sleep(100);
      assert.equal(seenStop.settled, false, 'stop() must wait for the running card publish tick');
      assert.equal(seenDone.settled, false, '.done must wait for the running card publish tick');
      assert.equal(pubRec.abortedByClient, false, 'in-flight card publish must not be cut');

      // Release the publish response.
      pubGate.resolve();
      await within(Promise.all([stopPromise, doneBefore]), STOP_BUDGET_MS, 'stop() and .done after publish completes');
      assert.equal(pubRec.finished, true, 'HTTP card publish finished cleanly');
      assert.equal(pubRec.abortedByClient, false);

      // Kick again after stop and wait past several intervalMs: no second tick may start.
      refresh.kick();
      await sleep(140);
      assert.equal(g.publishesFor(DIRECTORY_TOPIC).length, 1, 'no second card tick after stop()');
      assert.deepEqual(errors, [], 'no errors');

      // Calling stop() / reading .done when idle returns a resolved promise immediately.
      await within(refresh.stop(), 500, 'idle stop()');
      await within(refresh.done, 500, 'idle .done');
    } finally {
      pubGate.resolve();
      await g.close();
      await Promise.resolve(refresh.stop()).catch(() => {});
    }
  });

  test('startMailroom: stop() during an in-flight card publish releases the lease at once, aborts both pulls, waits for the card publish to finish, and starts no second tick even if kicked', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-cardstop-');
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());

    const cardArrived = deferred();
    const cardGate = deferred();
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish' && rec.topic === DIRECTORY_TOPIC) {
        if (g.publishesFor(DIRECTORY_TOPIC).length === 1) {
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
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'mailroom active' });
      const cardReq = await within(cardArrived.promise, 3000, 'directory card publish to reach server');
      await waitFor(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        { timeoutMs: 3000, what: 'both inbox and directory pulls held open' },
      );
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      // Kick during the running card publish.
      room.m.kick();

      const stopping = room.m.stop();
      const seen = follow(stopping);

      // Lease is released IMMEDIATELY before waiting for the card publish.
      assert.equal(leaseHolder(check), null, 'SQLite lease released at once on stop()');
      const nextLease = new Lease(check, { holder: 'successor' });
      assert.equal(nextLease.tryAcquire(), true, 'another mailroom can take the lease at once');
      nextLease.release();

      // Both pulls abort at once while the card publish stays uncut and stop() keeps waiting.
      await waitFor(
        () => inboxReq.abortedByClient && dirReq.abortedByClient,
        { timeoutMs: STOP_BUDGET_MS, intervalMs: 10, what: 'both held pulls aborted' },
      );
      await sleep(120);
      assert.equal(seen.settled, false, 'stop() must NOT resolve before the in-flight card publish finishes');
      assert.equal(cardReq.abortedByClient, false, 'in-flight card publish must NOT be cut by stop()');

      // Server finishes the card publish reply.
      cardGate.resolve();
      await within(stopping, STOP_BUDGET_MS, 'stop() to resolve after card publish completes');
      assert.equal(cardReq.finished, true, 'card publish received server 200 response');
      assert.equal(cardReq.abortedByClient, false);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, [], 'zero onError calls');

      await sleep(120);
      assert.equal(g.publishesFor(DIRECTORY_TOPIC).length, 1, 'no second card publish started after stop()');
    } finally {
      cardGate.resolve();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('startMailroom: stop() called shortly after a lost lease while that session card publish is still in flight still waits for the running card publish', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-lost-then-stop-');
    const file = path.join(s.dir, 'store.db');
    const other = openStore(file);
    s.onCleanup(() => other.close());

    const cardArrived = deferred();
    const cardGate = deferred();
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish' && rec.topic === DIRECTORY_TOPIC) {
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
    });
    const room = startRealRoom(s, file, pubsub);
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    s.onCleanup(() => intruder.release());

    try {
      await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'mailroom active' });
      const cardReq = await within(cardArrived.promise, 3000, 'card publish in flight');
      await waitFor(() => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A), { timeoutMs: 3000, what: 'both pulls open' });

      // Intruder steals the lease; mailroom transitions to standby while card publish is still running.
      await waitFor(() => intruder.tryAcquire() === true, { timeoutMs: 2000, intervalMs: 5, what: 'intruder to take lease' });
      await waitFor(() => room.m.state === 'standby', { timeoutMs: STOP_BUDGET_MS, intervalMs: 10, what: 'mailroom standby after lease loss' });
      assert.equal(cardReq.finished, false, 'card publish is still in flight');
      assert.equal(cardReq.abortedByClient, false);

      // Now call stop() shortly after the lost lease.
      const stopping = room.m.stop();
      const seen = follow(stopping);
      await sleep(120);
      assert.equal(seen.settled, false, 'stop() must still wait for the running card publish from the previous session');
      assert.equal(cardReq.abortedByClient, false, 'card publish still uncut');

      cardGate.resolve();
      await within(stopping, STOP_BUDGET_MS, 'stop() to resolve once card publish finishes');
      assert.equal(cardReq.finished, true);
      assert.equal(cardReq.abortedByClient, false);
      assert.equal(room.m.state, 'stopped');
      assert.deepEqual(room.errors, [], 'zero onError calls');
    } finally {
      cardGate.resolve();
      intruder.release();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('startMailroom: lost lease WITHOUT stop() transitions to standby at once without waiting for the running card publish, and the publish completes on its own', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-lost-nowait-');
    const file = path.join(s.dir, 'store.db');
    const other = openStore(file);
    s.onCleanup(() => other.close());

    const cardArrived = deferred();
    const cardGate = deferred();
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish' && rec.topic === DIRECTORY_TOPIC) {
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
    });
    const room = startRealRoom(s, file, pubsub);
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    s.onCleanup(() => intruder.release());

    try {
      await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'mailroom active' });
      const cardReq = await within(cardArrived.promise, 3000, 'card publish in flight');
      await waitFor(() => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A), { timeoutMs: 3000, what: 'both pulls open' });
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      await waitFor(() => intruder.tryAcquire() === true, { timeoutMs: 2000, intervalMs: 5, what: 'intruder to take lease' });
      const lostAt = performance.now();

      // Must reach standby and abort both pulls while the card publish is STILL held open!
      await waitFor(
        () => room.m.state === 'standby' && inboxReq.abortedByClient && dirReq.abortedByClient,
        { timeoutMs: STOP_BUDGET_MS, intervalMs: 10, what: 'standby without waiting for card publish' },
      );
      assert.ok(performance.now() - lostAt < STOP_BUDGET_MS);
      assert.equal(cardReq.finished, false, 'standby arrived before card publish finished');
      assert.equal(cardReq.abortedByClient, false, 'card publish was NOT cut');
      assert.deepEqual(room.errors, []);

      // Release the card publish and verify it completes cleanly on its own.
      cardGate.resolve();
      await waitFor(() => cardReq.finished, { timeoutMs: 2000, what: 'card publish to finish on its own' });
      assert.equal(cardReq.abortedByClient, false);
      assert.equal(g.publishesFor(DIRECTORY_TOPIC).length, 1, 'no second card publish');
      assert.deepEqual(room.errors, []);
    } finally {
      cardGate.resolve();
      intruder.release();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });
});

// ============================================================ 2. Pull waiting on access token

describe('pull stops waiting on accessToken on abort (core/pubsub.js & core/mailroom.js)', () => {
  test('pull({ signal }) aborts while tokens.accessToken is pending: rejects ABORTED at once, frees BUSY lock at once, sends no HTTP request on late token', T, async (t) => {
    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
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
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    await within(t1Entered.promise, 2000, 'first pull to wait on accessToken');

    const started = performance.now();
    ac.abort();
    const err = await within(
      pending.then(() => { assert.fail('expected pull to reject'); }, (e) => e),
      STOP_BUDGET_MS,
      'pull abort while waiting on accessToken',
    );
    assert.ok(performance.now() - started < STOP_BUDGET_MS);
    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(err.status, undefined);
    assert.equal(g.requests.length, 0, 'no HTTP request before late token');

    // Subscription BUSY lock must be free at once — even BEFORE t1 resolves!
    const next = await within(pubsub.pull(SUB), 2000, 'follow-up pull on same subscription while t1 still pending');
    assert.deepEqual(next, []);
    assert.equal(g.requests.length, 1, 'only the follow-up pull hit HTTP');

    // Now resolve the abandoned token lookup late: no HTTP request may start for pull 1.
    t1Gate.resolve(`${TOKEN_PREFIX}late-1`);
    await sleep(80);
    assert.equal(g.requests.length, 1, 'late token from aborted pull started no HTTP request');
  });

  test('pull({ signal }) abandoned token lookup rejecting late after abort causes no unhandledRejection', T, async (t) => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));

    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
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
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    await within(t1Entered.promise, 2000, 'pull to enter accessToken');

    ac.abort();
    const err = await within(
      pending.then(() => { assert.fail('expected ABORTED'); }, (e) => e),
      STOP_BUDGET_MS,
      'pull to reject ABORTED',
    );
    assertCleanPubSubError(err, 'ABORTED');

    // Reject the abandoned token promise late.
    t1Gate.reject(new Error(`late gcloud failure ${TOKEN_PREFIX}secret`));
    await sleep(80);
    assert.deepEqual(unhandled, [], `expected zero unhandledRejections, got ${unhandled.length}`);
    assert.equal(g.requests.length, 0);
  });

  test('pull({ signal }) removes the abort listener added for the token wait on normal settlement, token error, and abort (no listener leak)', T, async (t) => {
    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
    let mode = 'ok';
    let pauseGate = null;
    let pauseEntered = null;
    let n = 0;
    const tokens = {
      async accessToken() {
        n += 1;
        if (mode === 'ok') {
          await sleep(5);
          return `${TOKEN_PREFIX}${n}`;
        }
        if (mode === 'fail') {
          await sleep(5);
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
    });

    // Case A: normal token resolution across multiple pulls must add and remove listeners with zero accumulation.
    const ac1 = new AbortController();
    const spy1 = spyAbortSignal(ac1.signal);
    for (let i = 0; i < 4; i += 1) {
      assert.deepEqual(await pubsub.pull(SUB, { signal: ac1.signal }), []);
      assert.equal(spy1.activeCount, 0, `pull ${i + 1}: abort listener must be removed after normal settlement`);
    }
    assert.ok(spy1.added >= 4, `expected at least 4 abort listeners added across 4 pulls, saw ${spy1.added}`);
    assert.ok(spy1.removed >= 4, `expected abort listeners explicitly removed on normal settlement, saw ${spy1.removed}`);

    // Case B: token lookup rejects -> abort listener still removed.
    mode = 'fail';
    const beforeFailAdded = spy1.added;
    await assert.rejects(() => pubsub.pull(SUB, { signal: ac1.signal }), /token lookup failed/);
    assert.ok(spy1.added > beforeFailAdded, 'listener was registered for the failing token wait');
    assert.equal(spy1.activeCount, 0, 'abort listener must be removed when token lookup rejects');

    // Case C: signal aborts while token lookup is pending -> listener cleared immediately.
    mode = 'pause';
    pauseEntered = deferred();
    pauseGate = deferred();
    const ac2 = new AbortController();
    const spy2 = spyAbortSignal(ac2.signal);
    const pending = pubsub.pull(SUB, { signal: ac2.signal });
    await within(pauseEntered.promise, 2000, 'paused token lookup');
    assert.ok(spy2.added >= 1, 'abort listener registered during pending token lookup');

    ac2.abort();
    const err = await within(
      pending.then(() => { assert.fail('expected ABORTED'); }, (e) => e),
      STOP_BUDGET_MS,
      'abort during token lookup',
    );
    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(spy2.activeCount, 0, 'abort listener must be removed on abort');
    pauseGate.resolve(`${TOKEN_PREFIX}late`);
    await sleep(40);
    assert.equal(spy2.activeCount, 0);
  });

  test('concurrent publish and acknowledge sharing a real createTokenHelper lookup with an aborted pull still get the token and succeed', POSIX, async (t) => {
    const s = scratch(t, 'issue160r1-shared-tok-');
    const binDir = path.join(s.dir, 'bin');
    fs.mkdirSync(binDir);
    const startedFile = path.join(s.dir, 'gcloud.started');
    const releaseFile = path.join(s.dir, 'gcloud.release');
    const logFile = path.join(s.dir, 'gcloud.log');
    const expiryIso = new Date(Date.now() + 3_600_000).toISOString();
    const expectedToken = `${TOKEN_PREFIX}shared-single-flight`;

    const fakeGcloud = `#!/usr/bin/env node
const fs = process.getBuiltinModule('node:fs');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
fs.writeFileSync(${JSON.stringify(startedFile)}, 'started\\n');
function poll() {
  if (fs.existsSync(${JSON.stringify(releaseFile)})) {
    process.stdout.write(JSON.stringify({
      credential: { access_token: ${JSON.stringify(expectedToken)}, token_expiry: ${JSON.stringify(expiryIso)} },
    }) + '\\n');
    process.exitCode = 0;
    return;
  }
  setTimeout(poll, 15);
}
poll();
`;
    fs.writeFileSync(path.join(binDir, 'gcloud'), fakeGcloud);
    fs.chmodSync(path.join(binDir, 'gcloud'), 0o755);

    const g = await createHttpGoogle(t, (rec, res) => {
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['pub-shared-1'] });
      sendJson(res, 200, {});
    });

    const tokens = createTokenHelper({
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens,
    });

    const ac = new AbortController();
    const pullP = pubsub.pull(SUB, { signal: ac.signal });
    const pubP = pubsub.publish(TOPIC, [{ data: Buffer.from('hello shared') }]);
    const ackP = pubsub.acknowledge(SUB, ['ack-shared-1']);
    pullP.catch(() => {});
    pubP.catch(() => {});
    ackP.catch(() => {});

    try {
      await waitFor(() => fs.existsSync(startedFile), { timeoutMs: 3000, what: 'shared fake gcloud to start' });

      // Abort the pull while the shared gcloud lookup is still paused.
      ac.abort();
      const pullErr = await within(
        pullP.then(() => { assert.fail('expected pull ABORTED'); }, (e) => e),
        STOP_BUDGET_MS,
        'aborted pull during shared token lookup',
      );
      assertCleanPubSubError(pullErr, 'ABORTED');

      // Release the single-flight fake gcloud process: publish and acknowledge must receive the token and succeed.
      fs.writeFileSync(releaseFile, 'go\n');
      const [ids, ackRes] = await within(
        Promise.all([pubP, ackP]),
        3000,
        'concurrent publish and acknowledge to complete on shared token',
      );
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
      fs.writeFileSync(releaseFile, 'go\n');
      await g.close();
      await Promise.allSettled([pullP, pubP, ackP]);
    }
  });

  test('startMailroom: stop() while both inbox and directory pulls wait on paused tokens.accessToken finishes at once, calls onError zero times, sends zero pulls after late token, and leaves subscriptions usable', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-tokstop-');
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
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
    });
    const room = startRealRoom(s, file, pubsub, { tokens });

    try {
      await waitFor(
        () => room.m.state === 'active' && pausedCalls >= 2,
        { timeoutMs: 3000, what: 'both inbox and directory pulls waiting on accessToken' },
      );

      const started = performance.now();
      await within(room.m.stop(), STOP_BUDGET_MS, 'mailroom.stop() while both pulls wait on accessToken');
      assert.ok(performance.now() - started < STOP_BUDGET_MS);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null, 'lease released');
      assert.deepEqual(room.errors, [], 'zero onError calls');

      // Release the late token: zero HTTP pulls may be sent for the stopped mailroom.
      holdTokens = false;
      tokenGate.resolve(`${TOKEN_PREFIX}late-room-stop`);
      await sleep(100);
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, 0, 'zero HTTP pull requests after late token');

      // New pulls on both subscriptions work immediately (no stuck BUSY lock).
      assert.deepEqual(await within(pubsub.pull(INBOX_A), 2000, 'new inbox pull'), []);
      assert.deepEqual(await within(pubsub.pull(DIR_A), 2000, 'new directory pull'), []);
      assert.equal(g.pullsFor(INBOX_A).length, 1);
      assert.equal(g.pullsFor(DIR_A).length, 1);
    } finally {
      holdTokens = false;
      tokenGate.resolve(`${TOKEN_PREFIX}cleanup`);
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('startMailroom: lost lease while both inbox and directory pulls wait on paused tokens.accessToken reaches standby at once, calls onError zero times, sends zero pulls after late token, and leaves subscriptions usable', T, async (t) => {
    const s = scratch(t, 'issue160r1-room-toklost-');
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const other = openStore(file);
    s.onCleanup(() => other.close());

    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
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
    });
    const room = startRealRoom(s, file, pubsub, { tokens });
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    s.onCleanup(() => intruder.release());

    try {
      await waitFor(
        () => room.m.state === 'active' && pausedCalls >= 2,
        { timeoutMs: 3000, what: 'both pulls waiting on accessToken' },
      );

      await waitFor(() => intruder.tryAcquire() === true, { timeoutMs: 2000, intervalMs: 5, what: 'intruder to take lease' });
      const lostAt = performance.now();

      await waitFor(() => room.m.state === 'standby', {
        timeoutMs: STOP_BUDGET_MS,
        intervalMs: 10,
        what: 'standby transition while pulls wait on accessToken',
      });
      assert.ok(performance.now() - lostAt < STOP_BUDGET_MS);
      assert.deepEqual(room.errors, [], 'zero onError calls on lease loss');

      // Late token resolves: zero HTTP pulls may start.
      holdTokens = false;
      tokenGate.resolve(`${TOKEN_PREFIX}late-room-lost`);
      await sleep(100);
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, 0, 'zero HTTP pull requests after late token');
      assert.deepEqual(room.errors, []);

      // Both subscriptions are free for new pulls.
      assert.deepEqual(await within(pubsub.pull(INBOX_A), 2000, 'new inbox pull after lease loss'), []);
      assert.deepEqual(await within(pubsub.pull(DIR_A), 2000, 'new dir pull after lease loss'), []);
    } finally {
      holdTokens = false;
      tokenGate.resolve(`${TOKEN_PREFIX}cleanup`);
      intruder.release();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });
});

// ============================================================ 3. Preserve unrelated errors

describe('preserve unrelated errors (core/pubsub.js, core/receive.js, core/directory.js, core/mailroom.js)', () => {
  test('core/pubsub.js pull({ signal }): guard aborting signal and throwing HEYFLEET_CONFIG_CHANGED propagates that exact guard error (NOT ABORTED), both on first attempt and on retry', T, async (t) => {
    let failFirst = false;
    const g = await createHttpGoogle(t, (rec, res) => {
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
    });

    // Attempt 1: guard aborts signal and throws HEYFLEET_CONFIG_CHANGED.
    const ac1 = new AbortController();
    const cfgErr1 = Object.assign(new Error('config changed: quit Claude and open it again'), {
      code: 'HEYFLEET_CONFIG_CHANGED',
    });
    const caught1 = await pubsub
      .pull(SUB, {
        signal: ac1.signal,
        guard: () => {
          ac1.abort();
          throw cfgErr1;
        },
      })
      .then(() => { assert.fail('expected guard error'); }, (e) => e);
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
    const caught2 = await pubsub
      .pull(SUB, {
        signal: ac2.signal,
        guard: () => {
          guardCalls += 1;
          if (guardCalls === 2) {
            ac2.abort();
            throw cfgErr2;
          }
        },
      })
      .then(() => { assert.fail('expected guard error on retry'); }, (e) => e);
    assert.equal(caught2, cfgErr2, 'retry guard error must propagate unchanged, not ABORTED');
    assert.equal(g.requests.length, 1);

    // BUSY lock is free afterwards.
    assert.deepEqual(await pubsub.pull(SUB), []);
    assert.equal(g.requests.length, 2);
  });

  test('core/pubsub.js pull({ signal }): final non-retryable HTTP 403 propagates as PERMISSION_DENIED even when signal aborts concurrently, whereas retryable HTTP 503 after abort becomes ABORTED', T, async (t) => {
    let statusToSend = 403;
    const g = await createHttpGoogle(t, (rec, res) => {
      if (statusToSend === 403) {
        return sendJson(res, 403, { error: { code: 403, message: BODY_SECRET, status: 'PERMISSION_DENIED' } });
      }
      return sendJson(res, 503, { error: { code: 503, message: BODY_SECRET, status: 'UNAVAILABLE' } });
    });

    const origFetch = globalThis.fetch;
    let onResponse = null;
    globalThis.fetch = async (url, init) => {
      const res = await origFetch(url, init);
      if (onResponse) onResponse();
      return res;
    };
    t.after(() => { globalThis.fetch = origFetch; });

    const sleeps = [];
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 3,
      sleep: async (ms) => { sleeps.push(ms); },
    });

    // Case A: HTTP 403 arrives and signal aborts concurrently -> must preserve PERMISSION_DENIED.
    statusToSend = 403;
    const ac403 = new AbortController();
    onResponse = () => ac403.abort();
    const err403 = await pubsub
      .pull(SUB, { signal: ac403.signal })
      .then(() => { assert.fail('expected 403 rejection'); }, (e) => e);
    assertCleanPubSubError(err403, 'PERMISSION_DENIED');
    assert.equal(err403.status, 403);
    assert.equal(err403.retryable, false);
    assert.deepEqual(sleeps, [], 'no retry sleep on 403');

    // Case B (contrast): retryable HTTP 503 arrives and signal aborts concurrently -> becomes ABORTED with no retry.
    statusToSend = 503;
    const ac503 = new AbortController();
    onResponse = () => ac503.abort();
    const reqsBefore503 = g.requests.length;
    const err503 = await pubsub
      .pull(SUB, { signal: ac503.signal })
      .then(() => { assert.fail('expected ABORTED on retryable 503 after abort'); }, (e) => e);
    assertCleanPubSubError(err503, 'ABORTED');
    assert.equal(err503.retryable, false);
    assert.equal(g.requests.length, reqsBefore503 + 1, 'no retry attempt after abort');
    assert.deepEqual(sleeps, [], 'no backoff sleep after abort');
  });

  test('startMailroom: config.json machine changes BEFORE a pull -> HEYFLEET_CONFIG_CHANGED is reported via onError, lease released, standby reached fast without backoff', T, async (t) => {
    longBackoff(t);
    const s = scratch(t, 'issue160r1-cfg-before-');
    const initial = writeConfig(s.dir);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const firstPullsGate = deferred();
    let inboxPulls = 0;
    let dirPulls = 0;
    const g = await createHttpGoogle(t, (rec, res) => {
      if (rec.op === 'pull') {
        if (rec.sub === INBOX_A) {
          inboxPulls += 1;
          if (inboxPulls === 1) {
            firstPullsGate.promise.then(() => sendJson(res, 200, {}));
            return;
          }
        }
        if (rec.sub === DIR_A) {
          dirPulls += 1;
          if (dirPulls === 1) {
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
    });
    // Long pollMs / acquireEveryMs / retryMs so ONLY the pull path sees the
    // config change; a backoff sleep (longBackoff) would exceed STOP_BUDGET_MS.
    const room = startRealRoom(s, file, pubsub, {
      topics: topicsReader(s.dir, initial),
      pollMs: 60_000,
      acquireEveryMs: 60_000,
      retryMs: 60_000,
      minEmptyGapMs: 5,
    });

    try {
      await waitFor(
        () => room.m.state === 'active' && inboxPulls === 1 && dirPulls === 1,
        { timeoutMs: 3000, what: 'initial pulls in flight' },
      );

      // Change machine in config.json BEFORE the second pull starts.
      writeConfig(s.dir, { machine: 'mac-b' });
      const changedAt = performance.now();
      firstPullsGate.resolve();

      await waitFor(() => room.m.state === 'standby', {
        timeoutMs: STOP_BUDGET_MS,
        intervalMs: 10,
        what: 'standby after config change before pull #2',
      });
      // Restore config immediately after entering standby so standby cannot supply the error.
      writeConfig(s.dir, { machine: 'mac-a' });

      assert.ok(performance.now() - changedAt < STOP_BUDGET_MS, 'no retry backoff kept the loop alive');
      await waitFor(() => leaseHolder(check) === null, { timeoutMs: STOP_BUDGET_MS, what: 'lease released' });
      const cfgErr = room.errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
      assert.ok(
        cfgErr,
        `expected HEYFLEET_CONFIG_CHANGED in onError, got: ${JSON.stringify(room.errors.map((e) => ({ code: e?.code, msg: e?.message })))}`,
      );
      assert.equal(inboxPulls, 1, 'no second inbox HTTP pull sent after config changed');
      assert.equal(dirPulls, 1, 'no second directory HTTP pull sent after config changed');
    } finally {
      firstPullsGate.resolve();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('startMailroom: config.json machine changes DURING a pull token lookup -> HEYFLEET_CONFIG_CHANGED is reported via onError, lease released, standby reached fast without backoff', T, async (t) => {
    longBackoff(t);
    const s = scratch(t, 'issue160r1-cfg-during-tok-');
    const initial = writeConfig(s.dir);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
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
      await waitFor(
        () => room.m.state === 'active' && tokenCalls >= 2,
        { timeoutMs: 3000, what: 'both pulls paused inside tokens.accessToken' },
      );

      // Change config.json WHILE the pulls are waiting for their access token.
      writeConfig(s.dir, { machine: 'mac-b' });
      const releasedAt = performance.now();
      tokenGate.resolve();

      await waitFor(() => room.m.state === 'standby', {
        timeoutMs: STOP_BUDGET_MS,
        intervalMs: 10,
        what: 'standby after config changed during token lookup',
      });
      // Restore config right away so standby cannot mask a missing pull error.
      writeConfig(s.dir, { machine: 'mac-a' });

      assert.ok(performance.now() - releasedAt < STOP_BUDGET_MS, 'no backoff kept the loop alive');
      await waitFor(() => leaseHolder(check) === null, { timeoutMs: STOP_BUDGET_MS, what: 'lease released' });
      const cfgErr = room.errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
      assert.ok(
        cfgErr,
        `expected HEYFLEET_CONFIG_CHANGED in onError, got: ${JSON.stringify(room.errors.map((e) => ({ code: e?.code, msg: e?.message })))}`,
      );
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, 0, 'no HTTP pull sent after config changed during token lookup');
    } finally {
      tokenGate.resolve();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('core/receive.js runInbox: in-flight ack answered with HTTP 403 after signal abort reports PERMISSION_DENIED with zero backoff sleep', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160r1-rx-ack403-' });
    befriend(ctx.store, B);
    const m = notice({ n: 1, body: 'inbox ack 403 after abort' });
    const ackArrived = deferred();
    const ackGate = deferred();
    let pulls = 0;
    const g = await createHttpGoogle(t, (rec, res) => {
      if (rec.op === 'pull') {
        pulls += 1;
        if (pulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return sendJson(res, 200, {});
      }
      if (rec.op === 'acknowledge') {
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

    try {
      await within(ackArrived.promise, 3000, 'inbox acknowledge to reach HTTP server');
      ac.abort();
      ackGate.resolve();
      await within(loop, STOP_BUDGET_MS, 'runInbox to exit after ack 403');
      assert.equal(errors.length, 1, `expected 1 onError (PERMISSION_DENIED), got ${errors.length}`);
      assertCleanPubSubError(errors[0], 'PERMISSION_DENIED');
      assert.equal(errors[0].status, 403);
      assert.deepEqual(sleeps, [], 'must NOT sleep in backoff after reporting error on aborted signal');
      assert.equal(pulls, 1, 'no second pull started');
    } finally {
      ackGate.resolve();
      await g.close();
      await within(loop, 3000, 'cleanup runInbox').catch(() => {});
    }
  });

  test('core/directory.js readDirectory: in-flight ack answered with HTTP 403 after signal abort propagates PERMISSION_DENIED', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160r1-dir-ack403-' });
    const cCard = cardOf(C);
    const ackArrived = deferred();
    const ackGate = deferred();
    let pulls = 0;
    const g = await createHttpGoogle(t, (rec, res) => {
      if (rec.op === 'pull') {
        pulls += 1;
        if (pulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, { data: cCard.data, attributes: cCard.attributes })] });
        return sendJson(res, 200, {});
      }
      if (rec.op === 'acknowledge') {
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
      await within(ackArrived.promise, 3000, 'directory acknowledge to reach HTTP server');
      ac.abort();
      ackGate.resolve();
      const err = await within(
        loop.then(() => { assert.fail('expected readDirectory to reject with PERMISSION_DENIED'); }, (e) => e),
        STOP_BUDGET_MS,
        'readDirectory to reject after ack 403',
      );
      assertCleanPubSubError(err, 'PERMISSION_DENIED');
      assert.equal(err.status, 403);
      assert.equal(pulls, 1, 'no second directory pull started');
    } finally {
      ackGate.resolve();
      await g.close();
      await Promise.allSettled([loop]);
    }
  });

  test('core/directory.js readDirectory: non-ABORTED pull error while signal.aborted is true propagates unchanged (does not silently return caughtUp: false)', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160r1-dir-pullerr-' });
    const ac = new AbortController();
    const permErr = new PubSubError('PERMISSION_DENIED', 'pull dir: HTTP 403 PERMISSION_DENIED', 403);
    const pubsub = {
      async pull() {
        ac.abort();
        throw permErr;
      },
      async acknowledge() {},
    };
    const caught = await readDirectory({
      lease: ctx.lease,
      pubsub,
      subscription: DIR_A,
      clock: () => NOW,
      signal: ac.signal,
    }).then(() => { assert.fail('expected readDirectory to reject with PERMISSION_DENIED'); }, (e) => e);
    assert.equal(caught, permErr, 'readDirectory must silence only code === ABORTED, not arbitrary errors when signal.aborted is true');
  });

  test('startMailroom: in-flight inbox acknowledgement answered with HTTP 403 after stop() is reported via onError (PERMISSION_DENIED) and exits at once without backoff', T, async (t) => {
    longBackoff(t);
    const s = scratch(t, 'issue160r1-room-inbox-ack403-');
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);
    befriendOn(check, A, B);
    setChat(check, { chat: 'chat-kb', bot: 'kb', now: NOW });

    const m = notice({ n: 1, body: 'mailroom inbox ack 403 after stop' });
    const ackArrived = deferred();
    const ackGate = deferred();
    let inboxPulls = 0;
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull' && rec.sub === INBOX_A) {
        inboxPulls += 1;
        if (inboxPulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return hold(rec, res, HOLD_PULL_MS);
      }
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'acknowledge' && rec.sub === INBOX_A) {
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
    });
    const room = startRealRoom(s, file, pubsub, { retryMs: 60_000 });

    try {
      await within(ackArrived.promise, 3000, 'inbox acknowledge to reach HTTP server');
      await waitFor(() => g.openPullFor(DIR_A), { timeoutMs: 3000, what: 'directory pull held open' });
      const dirReq = g.openPullFor(DIR_A);

      const started = performance.now();
      const stopping = room.m.stop();
      await waitFor(() => dirReq.abortedByClient, { timeoutMs: STOP_BUDGET_MS, intervalMs: 10, what: 'directory pull aborted' });

      // Server answers the in-flight inbox acknowledge with 403 AFTER stop() aborted signal.
      ackGate.resolve();
      await within(stopping, STOP_BUDGET_MS, 'mailroom.stop() to finish without backoff after inbox ack 403');
      assert.ok(performance.now() - started < STOP_BUDGET_MS);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);

      const permErr = room.errors.find((e) => e instanceof PubSubError && e.code === 'PERMISSION_DENIED');
      assert.ok(
        permErr,
        `expected PERMISSION_DENIED in onError, got: ${JSON.stringify(room.errors.map((e) => ({ code: e?.code, msg: e?.message })))}`,
      );
      assert.equal(permErr.status, 403);
      assert.equal(inboxPulls, 1, 'no second inbox pull after stop');
    } finally {
      ackGate.resolve();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('startMailroom: in-flight directory acknowledgement answered with HTTP 403 after stop() is reported via onError (PERMISSION_DENIED) and exits at once without backoff', T, async (t) => {
    longBackoff(t);
    const s = scratch(t, 'issue160r1-room-dir-ack403-');
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    seedFreshOwnCard(check);

    const cCard = cardOf(C);
    const ackArrived = deferred();
    const ackGate = deferred();
    let dirPulls = 0;
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull' && rec.sub === DIR_A) {
        dirPulls += 1;
        if (dirPulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, { data: cCard.data, attributes: cCard.attributes })] });
        return hold(rec, res, HOLD_PULL_MS);
      }
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'acknowledge' && rec.sub === DIR_A) {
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
    });
    // Any backoff sleep in directoryLoop (longBackoff) would exceed STOP_BUDGET_MS.
    const room = startRealRoom(s, file, pubsub, { retryMs: 60_000 });

    try {
      await within(ackArrived.promise, 3000, 'directory acknowledge to reach HTTP server');
      await waitFor(() => g.openPullFor(INBOX_A), { timeoutMs: 3000, what: 'inbox pull held open' });
      const inboxReq = g.openPullFor(INBOX_A);

      const started = performance.now();
      const stopping = room.m.stop();
      await waitFor(() => inboxReq.abortedByClient, { timeoutMs: STOP_BUDGET_MS, intervalMs: 10, what: 'inbox pull aborted' });

      // Server answers the in-flight directory acknowledge with 403 AFTER stop() aborted signal.
      ackGate.resolve();
      await within(stopping, STOP_BUDGET_MS, 'mailroom.stop() to finish without backoff after directory ack 403');
      assert.ok(performance.now() - started < STOP_BUDGET_MS);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);

      const permErr = room.errors.find((e) => e instanceof PubSubError && e.code === 'PERMISSION_DENIED');
      assert.ok(
        permErr,
        `expected PERMISSION_DENIED in onError, got: ${JSON.stringify(room.errors.map((e) => ({ code: e?.code, msg: e?.message })))}`,
      );
      assert.equal(permErr.status, 403);
      assert.equal(dirPulls, 1, 'no second directory pull after stop');
    } finally {
      ackGate.resolve();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });
});
