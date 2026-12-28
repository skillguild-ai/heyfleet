// Tests of the topic check right before a send, around the SQLite write lock.
//
// Part 1: a notice records its send attempt in a BEGIN IMMEDIATE
// transaction inside the final guard, right before the request. While the
// guard waits there for the SQLite write lock, setup can change config.json.
// The topic must be checked again once the lock is held: on a change, or on
// a config.json that cannot be read or is invalid, nothing is sent, no
// attempt or audit line is written, and the row stays pending.
//
// For the cases where the guard waits and then acquires the lock ((a), (d) and
// the mailroom cases), that wait is synchronous (node:sqlite), so the event
// loop of this process stands still. The second writer that holds the lock, and
// the change to config.json, therefore come from a worker thread (lockHolder
// below), which takes the lock during the token lookup, changes config.json
// only once this process is seen blocked on the lock (a heartbeat that stops),
// and lets the lock go later. For the lock-failure cases ((b) and (c)),
// lockTimeoutPublisher sets PRAGMA busy_timeout = 0 on the store connection and
// holds BEGIN IMMEDIATE on a second connection in this process, so the guard
// gets SQLITE_BUSY immediately with no worker thread or timer.
//
// Part 2: a notice deferred for a topic change goes out promptly on its
// next round, with the mailroom's default timings, before a five-second
// lifetime runs out, and without spinning.
//
// Written from the requirement and the public interface only: createPublisher,
// runOutbox, attemptCount, startMailroom with topicsReader over a config.json
// in a scratch folder (helpers/procs.js), createPubSub with global fetch
// stubbed. No request leaves this machine; nothing touches ~/.heyfleet.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { createPublisher } from '../../core/publisher.js';
import { DEFER, enqueue, runOutbox } from '../../core/outbox.js';
import { attemptCount } from '../../core/notices.js';
import { PubSubError, createPubSub, topicsReader } from '../../core/pubsub.js';
import { startMailroom } from '../../core/mailroom.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { A, B, T0, NOW, HOUR, ACCOUNT_A, certs, hex, mid } from './helpers/messages.js';
import { idText, befriendOn, putCard, addOn } from './helpers/peers.js';
import { scratch } from './helpers/procs.js';

const PROJECT = 'example-project';
const ENDPOINT = 'http://pubsub.test.invalid';
const ADDRESS_A = 'owner/mac-a/codex';
const REPLY_A = 'owner/mac-a/codex/kq-a/home';
const T = { timeout: 30_000 };
const LONG = { timeout: 60_000 };
// renewMs is longer than any of these tests, so that no lease renewal (a
// write) falls inside the lock window; takeoverMs is long compared with the
// 2 s bound of the lease test.
const FAST = { takeoverMs: 30_000, renewMs: 20_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const NO_ROBOT_TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests');
  },
  async accessToken() {
    throw new Error('the fake Pub/Sub client asks for no token');
  },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeoutMs = 5000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(10);
  }
}

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

// ------------------------------------------------------------ set-up

// A scratch folder with A's store, a held lease and a config.json.
// node:test runs after hooks in the order they were added: the async
// cleanups run first, then scratch's own hook closes the store and removes
// the folder.
function room(t, topics = { messagesTopic: 'm-one', directoryTopic: 'd-one' }) {
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
  });
  const s = scratch(t, 'issue122-lock-');
  const file = path.join(s.dir, 'store.db');
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, 'set-up: the test lease is taken');
  const config = writeConfig(s.dir, topics);
  return { dir: s.dir, file, store, lease, config, onCleanup: (fn) => cleanups.push(fn) };
}

function configText(topics) {
  const config = {
    v: 1,
    harness: 'codex',
    person: 'owner',
    machine: 'mac-a',
    project: PROJECT,
    account: ACCOUNT_A,
    robot: null,
    fallback: 'main',
    ...topics,
  };
  return { config, text: `${JSON.stringify(config, null, 2)}\n` };
}

function writeConfig(dir, topics) {
  const { config, text } = configText(topics);
  fs.writeFileSync(path.join(dir, 'config.json'), text, { mode: 0o600 });
  return config;
}

// What config.json becomes while the guard waits for the lock.
const CHANGES = {
  'a new messages topic': () => configText({ messagesTopic: 'm-two', directoryTopic: 'd-one' }).text,
  'truncated JSON': () => configText({ messagesTopic: 'm-two', directoryTopic: 'd-one' }).text.slice(0, 40),
  'a colliding topic pair': () => configText({ messagesTopic: 'm-one', directoryTopic: 'm-one' }).text,
};

// A worker thread that is the second writer. hold() takes BEGIN IMMEDIATE on
// the store's file and resolves once it is held. The worker then waits until
// this process is really blocked: this process bumps a shared counter every
// 10 ms (a heartbeat on its event loop), and the worker waits until that
// counter has not moved for 150 ms, which, while the worker holds the write
// lock, is this process waiting in BEGIN IMMEDIATE. Only then does it write
// `config` (if given) to config.json, waits 300 ms while this process still
// waits, and lets go. Its report says whether the rewrite came in the blocked
// state (`blocked`) and whether this process stayed blocked until the release
// (`stillBlocked`), so a test can check that its set-up really happened.
const LOCKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const beat = new Int32Array(workerData.beat);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function frozenFor(ms, limitMs) {
  const deadline = Date.now() + limitMs;
  let last = Atomics.load(beat, 0);
  let since = Date.now();
  while (Date.now() < deadline) {
    await sleep(5);
    const now = Atomics.load(beat, 0);
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= ms) {
      return since;
    }
  }
  return null;
}
parentPort.on('message', (m) => {
  hold(m).catch((error) => parentPort.postMessage({ type: 'error', message: String(error?.message ?? error) }));
});
async function hold(m) {
  // A busy timeout, so that a write of this process that is under way when
  // the worker asks (on a loaded machine) makes it wait, not fail.
  const db = new DatabaseSync(workerData.file, { timeout: 5000 });
  db.exec('BEGIN IMMEDIATE');
  parentPort.postMessage({ type: 'held', at: Date.now() });
  const blockedSince = await frozenFor(150, 10000);
  const blocked = blockedSince !== null;
  const beatAtChange = Atomics.load(beat, 0);
  const changedAt = Date.now();
  if (blocked && m.config !== undefined) fs.writeFileSync(workerData.configFile, m.config, { mode: 0o600 });
  await sleep(300);
  const stillBlocked = Atomics.load(beat, 0) === beatAtChange;
  db.exec('ROLLBACK');
  db.close();
  parentPort.postMessage({ type: 'released', at: Date.now(), changedAt, blocked, blockedSince, stillBlocked });
}
`;

function lockHolder(ctx) {
  const beat = new SharedArrayBuffer(4);
  const counter = new Int32Array(beat);
  const heartbeat = setInterval(() => Atomics.add(counter, 0, 1), 10);
  heartbeat.unref();
  const worker = new Worker(LOCKER, { eval: true, workerData: { file: ctx.file, configFile: path.join(ctx.dir, 'config.json'), beat } });
  // A worker that fails or ends early fails every wait on it at once.
  let fail;
  const failed = new Promise((_, reject) => {
    fail = reject;
  });
  failed.catch(() => {});
  worker.on('error', (error) => fail(new Error(`set-up: the lock holder failed: ${error?.message}`)));
  worker.on('exit', (code) => fail(new Error(`set-up: the lock holder ended (exit code ${code})`)));
  let released = null;
  const releasedP = new Promise((resolve) => {
    worker.on('message', (m) => {
      if (m.type === 'error') fail(new Error(`set-up: the lock holder failed: ${m.message}`));
      if (m.type === 'released') {
        released = m;
        resolve(m);
      }
    });
  });
  ctx.onCleanup(async () => {
    clearInterval(heartbeat);
    await worker.terminate();
  });
  return {
    get released() {
      return released;
    },
    whenReleased: () => Promise.race([releasedP, failed]),
    hold({ config } = {}) {
      const held = new Promise((resolve) => {
        const onHeld = (m) => {
          if (m.type !== 'held') return;
          worker.off('message', onHeld);
          resolve(m);
        };
        worker.on('message', onHeld);
        worker.postMessage({ config });
      });
      return within(Promise.race([held, failed]), 10_000, 'set-up: the lock holder taking the write lock');
    },
  };
}

// Waits for the second writer to let go and checks that its set-up happened:
// the rewrite came while this process was blocked on the write lock, and it
// stayed so until the release.
async function lockReleased(locker) {
  const rel = await within(locker.whenReleased(), 15_000, 'set-up: the second writer holding the lock and letting go');
  assert.equal(rel.blocked, true, 'set-up: this process was blocked on the write lock when config.json was rewritten');
  assert.equal(rel.stillBlocked, true, 'set-up: this process stayed blocked on the write lock until the release');
  return rel;
}

// Stubs global fetch for the Pub/Sub REST publish call; puts it back after.
function stubFetch(t) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(String(url));
    const match = /\/topics\/([^/]+):publish$/.exec(pathname);
    if (!match) throw new Error(`unexpected request ${init.method} ${pathname}`);
    const body = JSON.parse(init.body);
    requests.push({ topic: decodeURIComponent(match[1]), kinds: body.messages.map((m) => m.attributes.k) });
    const messageIds = body.messages.map((_, i) => `pubsub-${requests.length}-${i}`);
    return new Response(JSON.stringify({ messageIds }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return requests;
}

const outLines = (store, kind) =>
  store.auditLog().filter((l) => l.direction === 'out' && (kind === undefined || l.kind === kind)).map(({ time, ...rest }) => rest);

const rowOf = (store, requestId) => {
  const row = store.db.prepare('SELECT kind, status, result FROM outbox WHERE request_id = ?').get(requestId);
  return row ? { kind: row.kind, status: row.status, result: row.result == null ? null : JSON.parse(row.result) } : null;
};

const attempts = (store, messageId) => ({
  publish: attemptCount(store, { messageId, channel: 'publish' }),
  refused: attemptCount(store, { messageId, channel: 'publish-refused' }),
});

const noticePayload = (n = 7, { created = T0, expires = T0 + HOUR } = {}) => ({
  messageId: hex(mid(n)),
  to: hex(B.id),
  fromBot: 'kq-a',
  toBot: 'kq',
  toChat: '',
  replyTo: REPLY_A,
  wake: false,
  body: `issue 122 lock notice ${n}`,
  created,
  expires,
});

const auditOut = (messageId, result = 'published') => ({
  direction: 'out',
  id: messageId,
  kind: 'notice',
  from: idText(A.id),
  to: idText(B.id),
  account: ACCOUNT_A,
  outcome: 'label only',
  result,
});

// Runs one drain; gives back what the handler returned (or threw) per row,
// and whether the drain itself threw.
async function drain(lease, handler) {
  const returned = [];
  let error = null;
  try {
    await runOutbox(lease, async (row) => {
      try {
        const value = await handler(row);
        returned.push(value);
        return value;
      } catch (e) {
        returned.push({ threw: e?.message ?? String(e) });
        throw e;
      }
    });
  } catch (e) {
    error = e;
  }
  return { returned, error };
}

const show = (value) => (value === DEFER ? 'DEFER' : JSON.stringify(value));

// The publisher of A over a real Pub/Sub client (core/pubsub.js), whose
// messages topic is read from config.json each time. The first token lookup
// starts the lock holder and waits until it holds the lock.
function lockedPublisher(ctx, locker, holdOpts) {
  const read = topicsReader(ctx.dir, ctx.config);
  let lookups = 0;
  const tokens = {
    async accessToken() {
      lookups += 1;
      if (lookups === 1) await locker.hold(holdOpts);
      return 'test-access-token';
    },
  };
  const pubsub = createPubSub({ project: PROJECT, account: ACCOUNT_A, tokens, endpoint: ENDPOINT, attempts: 1, sleep: async () => {} });
  const handler = createPublisher({
    lease: ctx.lease,
    identity: A,
    pubsub,
    account: ACCOUNT_A,
    tokens: NO_ROBOT_TOKENS,
    clock: () => NOW,
    topic: () => read().messagesTopic,
  });
  return { handler, lookups: () => lookups };
}

// A publisher whose store connection has busy_timeout = 0, paired with a
// second SQLite connection in this process that takes BEGIN IMMEDIATE during
// the token lookup and rolls back only after pubsub.publish settles.
// That drives SQLite's own SQLITE_BUSY error deterministically on explicit
// events without waiting on the real 5 s busy timeout or racing a timer
// (2026-12-28). When `config` is given, config.json is rewritten right as
// BEGIN IMMEDIATE fails with SQLITE_BUSY, so the post-lock catch path sees
// the change while any check before BEGIN IMMEDIATE still sees the old topic.
function lockTimeoutPublisher(ctx, { config } = {}) {
  ctx.store.db.exec('PRAGMA busy_timeout = 0');
  const other = new DatabaseSync(ctx.file, { timeout: 0 });
  ctx.onCleanup(() => {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  });
  let lockHit = false;
  let released = false;
  const origExec = ctx.store.db.exec.bind(ctx.store.db);
  ctx.store.db.exec = (sql) => {
    try {
      return origExec(sql);
    } catch (error) {
      if (sql === 'BEGIN IMMEDIATE' && other.isTransaction && (error.errcode & 0xff) === 5) {
        lockHit = true;
        if (config !== undefined) fs.writeFileSync(path.join(ctx.dir, 'config.json'), config, { mode: 0o600 });
      }
      throw error;
    }
  };
  ctx.onCleanup(() => {
    ctx.store.db.exec = origExec;
  });

  const read = topicsReader(ctx.dir, ctx.config);
  let lookups = 0;
  const tokens = {
    async accessToken() {
      lookups += 1;
      if (lookups === 1) other.exec('BEGIN IMMEDIATE');
      return 'test-access-token';
    },
  };
  const rawPubsub = createPubSub({ project: PROJECT, account: ACCOUNT_A, tokens, endpoint: ENDPOINT, attempts: 1, sleep: async () => {} });
  const pubsub = {
    ...rawPubsub,
    async publish(...args) {
      try {
        return await rawPubsub.publish(...args);
      } finally {
        if (other.isTransaction) {
          other.exec('ROLLBACK');
          released = true;
        }
      }
    },
  };
  const handler = createPublisher({
    lease: ctx.lease,
    identity: A,
    pubsub,
    account: ACCOUNT_A,
    tokens: NO_ROBOT_TOKENS,
    clock: () => NOW,
    topic: () => read().messagesTopic,
  });
  return {
    handler,
    assertTimedOut() {
      assert.equal(lockHit, true, 'set-up: the guard met the held write lock and hit SQLITE_BUSY');
      assert.equal(released, true, 'set-up: the second writer released the write lock after publish settled');
    },
  };
}

// ------------------------------------------------------------ createPublisher

describe('the topic is checked again after the notice gets the write lock (createPublisher)', () => {
  test('(a) the messages topic changes while the guard waits for the write lock: nothing is sent, the row is deferred with no attempt or audit line, and a later drain sends it once on the new topic', T, async (t) => {
    const ctx = room(t);
    const requests = stubFetch(t);
    befriendOn(ctx.store, A, B);
    const payload = noticePayload();
    const requestId = enqueue(ctx.store, { kind: 'notice', payload });
    const locker = lockHolder(ctx);
    const { handler } = lockedPublisher(ctx, locker, { config: CHANGES['a new messages topic']() });

    const first = await drain(ctx.lease, handler);
    await lockReleased(locker);
    assert.deepEqual(requests.map((r) => r.topic), [], 'no request went out, to m-one or to m-two');
    assert.equal(first.returned.length, 1, 'set-up: the drain handed over the row');
    assert.equal(first.returned[0], DEFER, `the handler defers the row (got ${show(first.returned[0])})`);
    assert.equal(rowOf(ctx.store, requestId).status, 'pending', 'the row stays pending');
    assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 0, refused: 0 }, 'no attempt recorded');
    assert.deepEqual(outLines(ctx.store), [], 'no out audit line');

    const second = await drain(ctx.lease, handler);
    assert.deepEqual(requests.map((r) => ({ topic: r.topic, kinds: r.kinds })), [{ topic: 'm-two', kinds: ['notice'] }], 'one request, on m-two');
    assert.deepEqual(second.returned, [{ status: 'published', messageId: payload.messageId }]);
    assert.deepEqual(rowOf(ctx.store, requestId), { kind: 'notice', status: 'done', result: { status: 'published', messageId: payload.messageId } });
    assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 1, refused: 0 });
    assert.deepEqual(outLines(ctx.store), [auditOut(payload.messageId)]);
  });

  test('(b) the messages topic changes when the guard gets SQLITE_BUSY: nothing is sent, the row stays pending, no attempt, no audit line', T, async (t) => {
    const ctx = room(t);
    const requests = stubFetch(t);
    befriendOn(ctx.store, A, B);
    const payload = noticePayload();
    const requestId = enqueue(ctx.store, { kind: 'notice', payload });
    const { handler, assertTimedOut } = lockTimeoutPublisher(ctx, { config: CHANGES['a new messages topic']() });

    const first = await drain(ctx.lease, handler);
    assertTimedOut();
    assert.deepEqual(requests.map((r) => r.topic), [], 'no request went out');
    assert.equal(rowOf(ctx.store, requestId).status, 'pending', `the row stays pending (handler gave ${show(first.returned[0])})`);
    assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 0, refused: 0 }, 'no attempt recorded');
    assert.deepEqual(outLines(ctx.store), [], 'no out audit line');
  });

  // (c) pins what the code did before the topic was checked again under the
  // write lock: the lock times out inside the guard, before any
  // attempt is recorded; nothing goes out; the notice is finished as
  // outcome unknown with one audit line.
  test('(c) a lock timeout with no topic change keeps today\'s result', T, async (t) => {
    const ctx = room(t);
    const requests = stubFetch(t);
    befriendOn(ctx.store, A, B);
    const payload = noticePayload();
    const requestId = enqueue(ctx.store, { kind: 'notice', payload });
    const { handler, assertTimedOut } = lockTimeoutPublisher(ctx);

    const first = await drain(ctx.lease, handler);
    assertTimedOut();
    const result = { status: 'unknown', reason: 'the publish failed', messageId: payload.messageId };
    assert.equal(first.error, null, `the drain finishes (got ${first.error?.message})`);
    assert.deepEqual(first.returned, [result]);
    assert.deepEqual(requests, [], 'no request went out');
    assert.deepEqual(rowOf(ctx.store, requestId), { kind: 'notice', status: 'done', result });
    assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 0, refused: 0 });
    assert.deepEqual(outLines(ctx.store), [auditOut(payload.messageId, 'outcome unknown: the publish failed')]);
  });

  for (const change of ['truncated JSON', 'a colliding topic pair']) {
    test(`(d) config.json becomes ${change} while the guard waits for the write lock: nothing is sent, the row stays pending, no attempt, no audit line`, T, async (t) => {
      const ctx = room(t);
      const requests = stubFetch(t);
      befriendOn(ctx.store, A, B);
      const payload = noticePayload();
      const requestId = enqueue(ctx.store, { kind: 'notice', payload });
      const locker = lockHolder(ctx);
      const { handler } = lockedPublisher(ctx, locker, { config: CHANGES[change]() });

      // The handler may defer or throw; either way nothing may go out.
      const first = await drain(ctx.lease, handler);
      await lockReleased(locker);
      assert.deepEqual(requests.map((r) => r.topic), [], 'no request went out');
      assert.equal(rowOf(ctx.store, requestId).status, 'pending', `the row stays pending (handler gave ${show(first.returned[0])})`);
      assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 0, refused: 0 }, 'no attempt recorded');
      assert.deepEqual(outLines(ctx.store), [], 'no out audit line');
    });
  }
});

// ------------------------------------------------------------ through startMailroom

// A fake Pub/Sub client in the shape the mailroom uses. Like core/pubsub.js,
// publish awaits the token lookup (here onLookup, which may start the lock
// holder), then runs the caller's guard right before the request; a guard
// that throws stops it, and nothing is recorded.
// A publish of a kind in failKinds reaches the request and is then refused
// with HTTP 503: it is recorded in `failed`, not in `published`.
function fakeClient() {
  const published = [];
  const failed = [];
  const client = {
    published,
    failed,
    failKinds: new Set(),
    onLookup: null,
    parked: 0,
    gate: null,
    async publish(topic, messages, opts = {}) {
      const hook = client.onLookup;
      if (hook) await hook(topic, messages);
      await sleep(1);
      opts?.guard?.();
      const kinds = messages.map((m) => m.attributes?.k);
      if (kinds.some((k) => client.failKinds.has(k))) {
        failed.push({ topic, kinds, at: Date.now() });
        throw new PubSubError('UNAVAILABLE', `publish ${topic}: HTTP 503 UNAVAILABLE`, 503);
      }
      published.push({ topic, kinds: messages.map((m) => m.attributes?.k), at: Date.now() });
      return messages.map((_, i) => `fake-${published.length}-${i}`);
    },
    async pull(subscription, opts = {}) {
      opts?.guard?.();
      if (client.gate) {
        client.parked += 1;
        await client.gate.promise;
        client.parked -= 1;
      } else {
        await sleep(20);
      }
      opts?.guard?.();
      return [];
    },
    // Holds every pull until unquiet(), and waits until the inbox and the
    // directory loops are both parked in one. Their loops write nothing
    // while parked (the inbox loop commits before each pull), so in the
    // lock window the outbox's notice is the one thing that writes.
    async quiet() {
      let open;
      client.gate = { promise: new Promise((resolve) => { open = resolve; }), open };
      await waitFor(() => client.parked >= 2, { timeoutMs: 3000, what: 'set-up: the inbox and directory loops parked in a pull' });
    },
    unquiet() {
      const gate = client.gate;
      client.gate = null;
      gate?.open();
    },
    async acknowledge(subscription, ackIds, opts = {}) {
      opts?.guard?.();
    },
    async seek(subscription, time, opts = {}) {
      opts?.guard?.();
    },
  };
  return client;
}

// The mailroom's `topics`: topicsReader over config.json, and a record of
// each read: whether it ran inside a transaction on the mailroom's store,
// and what it found. A test can then check that its read under the write
// lock really happened.
function recordedTopics(ctx) {
  const read = topicsReader(ctx.dir, ctx.config);
  const reads = [];
  const topics = () => {
    const inTransaction = ctx.store.db.isTransaction;
    try {
      const value = read();
      reads.push({ inTransaction, ok: true, messagesTopic: value.messagesTopic });
      return value;
    } catch (error) {
      reads.push({ inTransaction, ok: false });
      throw error;
    }
  };
  return { topics, reads };
}

function mailroomOf(ctx, client, timings = FAST, { clock } = {}) {
  ctx.lease.release(); // the mailroom takes the lease itself
  const errors = [];
  const { topics, reads } = recordedTopics(ctx);
  const m = startMailroom({
    store: ctx.store,
    identity: A,
    project: PROJECT,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    pubsub: client,
    tokens: NO_ROBOT_TOKENS,
    inboxSubscription: `inbox-${idText(A.id)}`,
    directorySubscription: `dir-${idText(A.id)}`,
    topics,
    certs,
    ...(clock ? { clock } : {}),
    onError: (e) => errors.push(e),
    ...timings,
  });
  ctx.onCleanup(() => within(m.stop(), 10_000, 'mailroom stop'));
  return { m, errors, reads };
}

const ofKind = (client, kind) => client.published.filter((p) => p.kinds.includes(kind));

// Starts the mailroom, waits for its card, makes the pull loops quiet, then
// arms the lock holder on the first notice publish to m-one and queues one
// notice. The pulls go on once the lock is let go.
async function noticeUnderLock(t, change) {
  const ctx = room(t);
  befriendOn(ctx.store, A, B);
  const client = fakeClient();
  const locker = lockHolder(ctx);
  const { m, errors, reads } = mailroomOf(ctx, client, FAST, { clock: () => NOW });
  ctx.onCleanup(() => client.unquiet());
  await waitFor(() => m.state === 'active' && ofKind(client, 'card').length > 0, { what: 'mailroom active with its card out' });
  await client.quiet();
  client.onLookup = async (topic, messages) => {
    if (topic === 'm-one' && messages.some((x) => x.attributes?.k === 'notice')) {
      client.onLookup = null;
      await locker.hold({ config: CHANGES[change]() });
    }
  };
  const payload = noticePayload(0x31, { created: NOW, expires: NOW + HOUR });
  const requestId = enqueue(ctx.store, { kind: 'notice', payload });
  m.kick();
  await lockReleased(locker);
  client.unquiet();
  return { ctx, client, m, errors, reads, payload, requestId, locker };
}

// The read that proves the path a test claims: one made inside the
// notice's write transaction, which found the new topic, or found
// config.json unreadable or invalid. Without it the test's set-up did not
// happen, and the test fails as such.
function assertReadUnderLock(reads, expected) {
  const found = reads.filter((r) => r.inTransaction).filter((r) => (expected === 'bad' ? !r.ok : r.ok && r.messagesTopic === expected));
  assert.ok(
    found.length >= 1,
    `set-up: config.json was read inside the notice's write transaction and found ${expected === 'bad' ? 'unreadable or invalid' : expected} (reads inside a transaction: ${JSON.stringify(reads.filter((r) => r.inTransaction))})`,
  );
}

describe('a running mailroom checks the topic after the notice gets the write lock', () => {
  test('(a) config.json switches the messages topic while the guard waits for the write lock: nothing goes to m-one, and the notice goes out once on m-two', T, async (t) => {
    const { ctx, client, reads, payload, requestId } = await noticeUnderLock(t, 'a new messages topic');
    await waitFor(() => ofKind(client, 'notice').length > 0 && rowOf(ctx.store, requestId)?.status === 'done', {
      timeoutMs: 5000,
      what: 'the notice published and its row done',
    });
    await sleep(300); // a few more rounds
    assert.deepEqual(ofKind(client, 'notice').map((p) => p.topic), ['m-two'], 'the notice went out once, on m-two, never on m-one');
    assert.deepEqual(rowOf(ctx.store, requestId), { kind: 'notice', status: 'done', result: { status: 'published', messageId: payload.messageId } });
    assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 1, refused: 0 }, 'only the attempt that went out is recorded');
    assert.deepEqual(outLines(ctx.store, 'notice'), [auditOut(payload.messageId)]);
    assertReadUnderLock(reads, 'm-two');
  });

  for (const change of ['truncated JSON', 'a colliding topic pair']) {
    test(`(d) config.json becomes ${change} while the guard waits for the write lock: nothing is sent, the row stays pending, no attempt, no audit line`, T, async (t) => {
      const { ctx, client, reads, payload, requestId } = await noticeUnderLock(t, change);
      await sleep(500); // the mailroom has seen the bad config.json
      assert.deepEqual(ofKind(client, 'notice').map((p) => p.topic), [], 'no notice went out');
      assert.equal(rowOf(ctx.store, requestId).status, 'pending', 'the row stays pending');
      assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 0, refused: 0 }, 'no attempt recorded');
      assert.deepEqual(outLines(ctx.store, 'notice'), [], 'no out audit line');
      assertReadUnderLock(reads, 'bad');
    });
  }

  test('(e) a bad config.json found while the notice waits for the write lock gives the lease up promptly', T, async (t) => {
    const { ctx, locker, reads } = await noticeUnderLock(t, 'truncated JSON');
    const other = openStore(ctx.file);
    const rival = new Lease(other, { holder: 'rival', takeoverMs: 30_000, renewMs: 60_000 });
    ctx.onCleanup(() => {
      rival.release();
      other.close();
    });
    const releasedAt = locker.released.at;
    let acquired = false;
    while (Date.now() - releasedAt < 2000) {
      if (rival.tryAcquire()) {
        acquired = true;
        break;
      }
      await sleep(20);
    }
    assert.ok(acquired, `another Lease could not take the lease within 2 s of the lock being let go (the mailroom's takeoverMs is ${FAST.takeoverMs} ms)`);
    assertReadUnderLock(reads, 'bad');
  });
});

// ------------------------------------------------------------ part 2: a deferred notice

describe('a deferred notice goes out on its next round with the default timings', () => {
  test('a five-second notice whose messages topic switches during its first token lookup goes out once on the new topic before it expires, and nothing spins after', LONG, async (t) => {
    const ctx = room(t);
    const now = Date.now();
    befriendOn(ctx.store, A, B, { now: now - HOUR, cardOpts: { now: now - HOUR } });
    const client = fakeClient();
    // Default timings: no pollMs, retryMs, acquireEveryMs or other override.
    const { m } = mailroomOf(ctx, client, {});
    await waitFor(() => m.state === 'active' && ofKind(client, 'card').length > 0, { what: 'mailroom active with its card out' });

    let switchedAt = null;
    client.onLookup = (topic, messages) => {
      if (topic === 'm-one' && messages.some((x) => x.attributes?.k === 'notice')) {
        client.onLookup = null;
        writeConfig(ctx.dir, { messagesTopic: 'm-two', directoryTopic: 'd-one' });
        switchedAt = Date.now();
      }
    };
    const created = Date.now();
    const payload = noticePayload(0x32, { created, expires: created + 5000 });
    const requestId = enqueue(ctx.store, { kind: 'notice', payload }); // no kick: the mailroom finds it by polling

    await waitFor(() => switchedAt !== null, { timeoutMs: 3000, what: 'the first attempt of the notice' });
    const deadline = switchedAt + 4000;
    while (Date.now() < deadline && ofKind(client, 'notice').length === 0) await sleep(20);
    const sent = ofKind(client, 'notice');
    assert.deepEqual(sent.map((p) => p.topic), ['m-two'], `the notice went out on m-two within 4 s of the switch (it expires 5 s after it was made); sent: ${JSON.stringify(sent.map((p) => p.topic))}`);
    assert.ok(sent[0].at < payload.expires, `it went out ${sent[0].at - created} ms after it was made, before it expired`);
    await waitFor(() => rowOf(ctx.store, requestId)?.status === 'done', { timeoutMs: 2000, what: 'the notice row done' });
    assert.deepEqual(rowOf(ctx.store, requestId), { kind: 'notice', status: 'done', result: { status: 'published', messageId: payload.messageId } });

    const count = client.published.length;
    await sleep(3000);
    assert.equal(client.published.length, count, `no further publish in the 3 s after (got ${JSON.stringify(client.published.slice(count).map((p) => p.topic))})`);
    assert.equal(ofKind(client, 'notice').length, 1, 'the notice went out exactly once');
  });
});

// A row that keeps deferring (a hello whose publish Google keeps refusing
// with HTTP 503: core/publisher.js defers it) is handed to the publisher on
// the mailroom's rounds. Each hand-over is one publish attempt, so the
// fake's refused publishes count the rounds. With the default timings
// (pollMs 500, retryMs 30000) a pending row is tried again only every 30 s;
// a messages topic switch may add one prompt round, not one per poll.
describe('a topic switch adds at most one prompt round, with the default timings', () => {
  for (const [what, switchTopic, most] of [
    ['a messages topic switch in config.json', true, 2],
    ['no topic change', false, 0],
  ]) {
    test(`a hello that keeps deferring is tried again ${switchTopic ? 'at most twice' : 'not at all'} in the 4 s after its first attempt, with ${what}`, LONG, async (t) => {
      const ctx = room(t);
      putCard(ctx.store, B);
      const client = fakeClient();
      client.failKinds.add('hello');
      // Default timings: no pollMs, retryMs, acquireEveryMs or other override.
      const { m } = mailroomOf(ctx, client, {}, { clock: () => NOW });
      await waitFor(() => m.state === 'active' && ofKind(client, 'card').length > 0, { what: 'mailroom active with its card out' });

      addOn(ctx.store, A, B, { now: NOW - 60_000, keepRows: true }); // queues the hello; no kick
      const hellos = () => client.failed.filter((p) => p.kinds.includes('hello'));
      await waitFor(() => hellos().length > 0, { timeoutMs: 3000, what: 'the first attempt of the hello' });
      assert.deepEqual(hellos().map((p) => p.topic), ['m-one'], 'set-up: one first attempt, on m-one');
      const row = ctx.store.db.prepare(`SELECT status FROM outbox WHERE kind = 'hello'`).get();
      assert.equal(row.status, 'pending', 'set-up: the hello stays pending (deferred)');

      if (switchTopic) writeConfig(ctx.dir, { messagesTopic: 'm-two', directoryTopic: 'd-one' });
      await sleep(4000);
      const later = hellos().slice(1);
      assert.ok(
        later.length <= most,
        `the hello was tried ${later.length} more times in 4 s (at most ${most} allowed): ${JSON.stringify(later.map((p) => p.topic))}`,
      );
      if (switchTopic) {
        assert.ok(later.length >= 1, 'the switch gave the hello one prompt round');
        assert.deepEqual(later.map((p) => p.topic), later.map(() => 'm-two'), 'every later attempt went to m-two');
      }
      assert.equal(
        outLines(ctx.store, 'hello').length,
        hellos().length,
        'one out audit line per attempt',
      );
    });
  }
});
