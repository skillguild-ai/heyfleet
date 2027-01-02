// Tests of the topic check right before a send, around the SQLite write lock.
//
// Part 1: a notice records its send attempt in a BEGIN IMMEDIATE
// transaction inside the final guard, right before the request. While the
// guard waits there for the SQLite write lock, setup can change config.json.
// The topic must be checked again once the lock is held: on a change, or on
// a config.json that cannot be read or is invalid, nothing is sent, no
// attempt or audit line is written, and the row stays pending.
//
// Part 2: a notice deferred for a topic change goes out promptly on its
// next round, with the mailroom's default timings, before a five-second
// lifetime runs out, and without spinning.
//
// No real time decides a result (2027-01-01). node:sqlite is synchronous:
// while the store's connection waits in SQLite for the write lock, no
// JavaScript of this thread runs, and nothing can watch that wait. So for the
// cases where the guard waits and then gets the lock ((a), (d) and the mailroom
// cases), secondWriter below fixes the order by explicit events, on this
// thread: it takes the write lock on a connection of its own during the
// notice's token lookup; SQLite calls an authorizer on the store's connection
// while it prepares the notice's own BEGIN IMMEDIATE, right before it asks for
// the lock, and there a third connection finds the lock held, config.json is
// rewritten, and the second writer lets go; then the guard gets the lock and
// reads the topic inside its transaction. No test can see SQLite wait, so each
// of these cases checks that the store's connection is set to wait for another
// writer, as test/core/store.test.js does. For the lock-failure cases ((b) and
// (c)), lockTimeoutPublisher sets PRAGMA busy_timeout = 0 on the store
// connection and holds BEGIN IMMEDIATE on a second connection, so the guard
// gets SQLITE_BUSY at once.
//
// The mailroom cases and part 2 run on the test's own clock
// (fixtures/held-clock.js): Date, setTimeout, setInterval and performance.now
// move only when the test moves them, one millisecond at a time. "Within 4 s"
// and "nothing in the 3 s after" are counted on that clock, and an absence is
// checked at every millisecond of its span. Each mailroom is stopped on that
// clock; a stop that is late, or a call to the fake Pub/Sub client after it,
// fails the test.
//
// Written from the requirement and the public interface only: createPublisher,
// runOutbox, attemptCount, startMailroom with topicsReader over a config.json
// in a scratch folder (helpers/procs.js), createPubSub with global fetch
// stubbed. No request leaves this machine; nothing touches ~/.heyfleet.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, constants } from 'node:sqlite';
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
import { heldClock } from './fixtures/held-clock.js';

const PROJECT = 'example-project';
const ENDPOINT = 'http://pubsub.test.invalid';
const ADDRESS_A = 'owner/mac-a/codex';
const REPLY_A = 'owner/mac-a/codex/kq-a/home';
const T = { timeout: 30_000 };
const LONG = { timeout: 60_000 };
// renewMs is longer than any of these tests on their clock, so that no lease
// renewal (a write) falls inside the lock window; takeoverMs is long compared
// with the 2 s bound of the lease test.
const FAST = { takeoverMs: 30_000, renewMs: 20_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
// How far the clock goes on after a stop, to see that no call follows: past
// every period of the mailroom's timings (FAST, and the defaults, whose
// longest is retryMs 30000).
const AFTER_STOP_FAST_MS = 200;
const AFTER_STOP_DEFAULT_MS = 31_000;
// How long the fake client holds an empty pull, on the test's clock.
const EMPTY_WAIT_MS = 20;
// How long the store's connection waits for another writer (core/store.js,
// docs/design.md "On each machine": a second writer waits instead of failing).
const STORE_BUSY_TIMEOUT_MS = 5000;
const NO_ROBOT_TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests');
  },
  async accessToken() {
    throw new Error('the fake Pub/Sub client asks for no token');
  },
};
// The request timeout of createPubSub: a signal that never fires, so no real
// timer is made (the stubbed fetch answers at once).
const NO_TIMEOUT = () => new AbortController().signal;

// ------------------------------------------------------------ set-up

// A scratch folder with A's store, a held lease and a config.json. With
// `held`, the test's clock is held from that instant on, before the store and
// the lease are made (the lease renews on setInterval and reads Date).
// node:test runs after hooks in the order they were added: the cleanups
// registered here run first, then scratch's own hook closes the store, the
// clock is put back, and the folder is removed.
function room(t, { held = null, topics = { messagesTopic: 'm-one', directoryTopic: 'd-one' } } = {}) {
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
  });
  const s = scratch(t, 'issue122-lock-');
  const clock = held === null ? null : heldClock(t, held);
  const file = path.join(s.dir, 'store.db');
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, 'set-up: the test lease is taken');
  const config = writeConfig(s.dir, topics);
  return { dir: s.dir, file, store, lease, config, clock, onCleanup: (fn) => cleanups.push(fn) };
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

const busyTimeoutOf = (db) => Object.values(db.prepare('PRAGMA busy_timeout').get())[0];

// The second writer, on a connection of its own, and the lock step at the
// notice's own BEGIN IMMEDIATE. Its steps are synchronous calls on this
// thread, at fixed points; none waits for time:
// - take(), called in the notice's token lookup, opens BEGIN IMMEDIATE on the
//   second writer's connection, and sets an authorizer on the store's
//   connection.
// - SQLite calls that authorizer while it prepares each statement of the
//   store's connection. At the first BEGIN that comes while the notice's
//   guard runs (inGuard()), the notice's own, right before SQLite asks for
//   the lock: a third connection tries for the lock and records its answer,
//   config.json is rewritten to `change`, and the second writer lets go.
//   SQLite then takes the lock for the guard.
// - Any other BEGIN or write that comes to the store's connection while the
//   lock is held is recorded, and the second writer lets go at once, so that
//   nothing waits on it; assertLockStep then fails the test.
// `record` is what the test checks afterwards (assertLockStep).
function secondWriter(ctx, { change, inGuard }) {
  const configFile = path.join(ctx.dir, 'config.json');
  const db = ctx.store.db;
  const writer = new DatabaseSync(ctx.file, { timeout: 0 });
  const tester = new DatabaseSync(ctx.file, { timeout: 0 });
  const record = { busyTimeout: null, taken: null, step: null, others: [] };
  let armed = false;
  const lockAnswer = () => {
    try {
      tester.exec('BEGIN IMMEDIATE');
      tester.exec('ROLLBACK'); // given up at once
      return 'the lock was free';
    } catch (error) {
      return error.message;
    }
  };
  const letGo = () => {
    if (writer.isTransaction) writer.exec('ROLLBACK');
  };
  const WRITES = new Set([constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE]);
  const authorizer = (action, arg1) => {
    if (!writer.isTransaction) return constants.SQLITE_OK;
    const begin = action === constants.SQLITE_TRANSACTION && arg1 === 'BEGIN';
    if (begin && record.step === null && inGuard()) {
      const lock = lockAnswer();
      const guardInTransaction = db.isTransaction;
      const before = fs.readFileSync(configFile, 'utf8');
      fs.writeFileSync(configFile, change, { mode: 0o600 });
      const after = fs.readFileSync(configFile, 'utf8');
      letGo();
      record.step = { lock, guardInTransaction, changed: before !== after && after === change, letGo: !writer.isTransaction };
    } else if (begin || WRITES.has(action)) {
      record.others.push(begin ? 'BEGIN' : `write (authorizer action ${action})`);
      letGo();
    }
    return constants.SQLITE_OK;
  };
  const disarm = () => {
    if (armed && db.isOpen) db.setAuthorizer(null);
    armed = false;
  };
  ctx.onCleanup(() => {
    disarm();
    letGo();
    writer.close();
    tester.close();
  });
  return {
    record,
    get stepped() {
      return record.step !== null;
    },
    take() {
      record.busyTimeout = busyTimeoutOf(db);
      writer.exec('BEGIN IMMEDIATE');
      record.taken = lockAnswer();
      db.setAuthorizer(authorizer);
      armed = true;
    },
    disarm,
  };
}

// Checks that the lock step of secondWriter really happened: the second
// writer held the lock from the token lookup on; the notice's guard asked for
// the lock while it was held, and config.json changed at that point, before
// the guard had it; the second writer let go only then; nothing else asked
// for the lock meanwhile; and the store's connection is set to wait for
// another writer, so that the guard waits while the lock is held.
function assertLockStep(ctx, w) {
  const { busyTimeout, taken, step, others } = w.record;
  assert.equal(taken, 'database is locked', 'set-up: the second writer took the write lock during the token lookup');
  assert.notEqual(step, null, "set-up: the notice's guard asked for the write lock while the second writer held it");
  assert.equal(step.lock, 'database is locked', 'set-up: when the guard asked for the write lock, another connection held it');
  assert.equal(step.guardInTransaction, false, 'set-up: the guard did not have the lock yet when config.json was rewritten');
  assert.equal(step.changed, true, 'set-up: config.json changed while the guard asked for the lock');
  assert.equal(step.letGo, true, 'set-up: the second writer let go of the lock only after that change');
  assert.deepEqual(others, [], 'set-up: nothing else asked for the write lock while the second writer held it');
  assert.equal(busyTimeout, STORE_BUSY_TIMEOUT_MS, 'set-up: the store\'s connection waits up to 5 s for another writer, so the guard waits while the second writer holds the lock');
  assert.equal(busyTimeoutOf(ctx.store.db), STORE_BUSY_TIMEOUT_MS, 'set-up: the store\'s connection still waits up to 5 s for another writer after the guard');
}

// The topics of config.json, read by topicsReader, and a record of each read:
// whether it ran inside a transaction on the store's connection and inside
// the notice's guard, whether it came after the lock step, and what it found.
// A test can then check that its read under the write lock really happened.
function recordedTopics(ctx, { writer = null, inGuard = () => false } = {}) {
  const read = topicsReader(ctx.dir, ctx.config);
  const reads = [];
  const topics = () => {
    const entry = { inTransaction: ctx.store.db.isTransaction, inGuard: inGuard(), afterStep: writer?.stepped ?? false };
    try {
      const value = read();
      Object.assign(entry, { ok: true, messagesTopic: value.messagesTopic });
      return value;
    } catch (error) {
      entry.ok = false;
      throw error;
    } finally {
      reads.push(entry);
    }
  };
  return { topics, reads };
}

// The read that proves the path a test claims: before the lock step,
// config.json named m-one; after it, one read inside the notice's write
// transaction found the new topic, or found config.json unreadable or invalid.
// Without it the test's set-up did not happen, and the test fails as such.
function assertReadUnderLock(reads, expected) {
  const before = reads.filter((r) => !r.afterStep);
  assert.ok(
    before.some((r) => !r.inTransaction && r.ok && r.messagesTopic === 'm-one'),
    `set-up: before the lock step, config.json was read and named m-one (reads before it: ${JSON.stringify(before)})`,
  );
  const under = reads.filter((r) => r.inTransaction && r.inGuard && r.afterStep);
  const found = under.filter((r) => (expected === 'bad' ? !r.ok : r.ok && r.messagesTopic === expected));
  assert.ok(
    found.length >= 1,
    `set-up: config.json was read inside the notice's write transaction and found ${expected === 'bad' ? 'unreadable or invalid' : expected} (reads inside it: ${JSON.stringify(under)})`,
  );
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

// A Pub/Sub client that marks, in marks.guarding, the kinds of the publish
// whose guard runs, while it runs.
function guardMarked(pubsub, marks) {
  return {
    ...pubsub,
    publish: (topic, messages, opts = {}) =>
      pubsub.publish(topic, messages, {
        ...opts,
        guard: () => {
          marks.guarding = messages.map((m) => m.attributes?.k);
          try {
            opts.guard?.();
          } finally {
            marks.guarding = null;
          }
        },
      }),
  };
}

// The publisher of A over a real Pub/Sub client (core/pubsub.js), whose
// messages topic is read from config.json each time. The first token lookup
// has the second writer take the write lock; config.json becomes `change` at
// the notice's BEGIN IMMEDIATE (secondWriter).
function lockedPublisher(ctx, change) {
  const marks = { guarding: null };
  const inGuard = () => marks.guarding?.includes('notice') === true;
  const writer = secondWriter(ctx, { change, inGuard });
  const { topics, reads } = recordedTopics(ctx, { writer, inGuard });
  let lookups = 0;
  const tokens = {
    async accessToken() {
      lookups += 1;
      if (lookups === 1) writer.take();
      return 'test-access-token';
    },
  };
  const raw = createPubSub({ project: PROJECT, account: ACCOUNT_A, tokens, endpoint: ENDPOINT, attempts: 1, sleep: async () => {}, timeoutSignal: NO_TIMEOUT });
  const handler = createPublisher({
    lease: ctx.lease,
    identity: A,
    pubsub: guardMarked(raw, marks),
    account: ACCOUNT_A,
    tokens: NO_ROBOT_TOKENS,
    clock: () => NOW,
    topic: () => topics().messagesTopic,
  });
  return { handler, writer, reads };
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
  const rawPubsub = createPubSub({ project: PROJECT, account: ACCOUNT_A, tokens, endpoint: ENDPOINT, attempts: 1, sleep: async () => {}, timeoutSignal: NO_TIMEOUT });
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
    const { handler, writer, reads } = lockedPublisher(ctx, CHANGES['a new messages topic']());

    const first = await drain(ctx.lease, handler);
    writer.disarm();
    assertLockStep(ctx, writer);
    assertReadUnderLock(reads, 'm-two');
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
      const { handler, writer, reads } = lockedPublisher(ctx, CHANGES[change]());

      // The handler may defer or throw; either way nothing may go out.
      const first = await drain(ctx.lease, handler);
      writer.disarm();
      assertLockStep(ctx, writer);
      assertReadUnderLock(reads, 'bad');
      assert.deepEqual(requests.map((r) => r.topic), [], 'no request went out');
      assert.equal(rowOf(ctx.store, requestId).status, 'pending', `the row stays pending (handler gave ${show(first.returned[0])})`);
      assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 0, refused: 0 }, 'no attempt recorded');
      assert.deepEqual(outLines(ctx.store), [], 'no out audit line');
    });
  }
});

// ------------------------------------------------------------ through startMailroom

// Waits ms on this process's setTimeout (the test's clock in these tests), or
// until the signal aborts.
const emptyWait = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

// Waits for promise, or until the signal aborts.
const orAbort = (promise, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      signal?.removeEventListener('abort', done);
      resolve();
    };
    signal?.addEventListener('abort', done, { once: true });
    promise.then(done);
  });

// A fake Pub/Sub client in the shape the mailroom uses. Like core/pubsub.js,
// publish awaits the token lookup (here onLookup, which may have the second
// writer take the lock), then runs the caller's guard right before the
// request; a guard that throws stops it, and nothing is recorded. While the
// guard runs, `guarding` holds the kinds of that publish.
// A publish of a kind in failKinds reaches the request and is then refused
// with HTTP 503: it is recorded in `failed`, not in `published`.
// A pull waits EMPTY_WAIT_MS of the test's clock and gives nothing; one that
// comes while the gate is shut parks until it opens. Either ends at once when
// its signal aborts, as the real client's does.
// `calls` holds every call with the time it began; once `stopped` is set
// (right before the mailroom's stop()), each call that comes is also put in
// `late`. Each publish call carries `done`, which settles with it.
function fakeClient() {
  const published = [];
  const failed = [];
  const calls = [];
  const late = [];
  const client = {
    published,
    failed,
    calls,
    late,
    failKinds: new Set(),
    onLookup: null,
    guarding: null,
    parked: 0,
    gate: null,
    stopped: false,
    record(call) {
      calls.push(call);
      if (client.stopped) late.push({ op: call.op, topic: call.topic, subscription: call.subscription });
    },
    async publish(topic, messages, opts = {}) {
      const kinds = messages.map((m) => m.attributes?.k);
      let settle;
      const call = { op: 'publish', topic, kinds, at: Date.now(), done: new Promise((resolve) => { settle = resolve; }) };
      client.record(call);
      try {
        const hook = client.onLookup;
        if (hook) await hook(topic, messages);
        client.guarding = kinds;
        try {
          opts?.guard?.();
        } finally {
          client.guarding = null;
        }
        if (kinds.some((k) => client.failKinds.has(k))) {
          failed.push({ topic, kinds, at: Date.now() });
          throw new PubSubError('UNAVAILABLE', `publish ${topic}: HTTP 503 UNAVAILABLE`, 503);
        }
        published.push({ topic, kinds, at: Date.now() });
        return messages.map((_, i) => `fake-${published.length}-${i}`);
      } finally {
        settle();
      }
    },
    async pull(subscription, opts = {}) {
      client.record({ op: 'pull', subscription, at: Date.now() });
      opts?.guard?.();
      const signal = opts?.signal;
      if (client.gate) {
        client.parked += 1;
        try {
          await orAbort(client.gate.promise, signal);
        } finally {
          client.parked -= 1;
        }
      } else {
        await emptyWait(EMPTY_WAIT_MS, signal);
      }
      if (signal?.aborted) throw new PubSubError('ABORTED', `pull ${subscription}: aborted`);
      opts?.guard?.();
      return [];
    },
    // Holds every pull until unquiet(). The test then waits until the inbox
    // and the directory loops are both parked in one. Their loops write
    // nothing while parked (the inbox loop commits before each pull), so in
    // the lock window the outbox's notice is the one thing that writes.
    quiet() {
      let open;
      client.gate = { promise: new Promise((resolve) => { open = resolve; }), open };
    },
    unquiet() {
      const gate = client.gate;
      client.gate = null;
      gate?.open();
    },
    async acknowledge(subscription, ackIds, opts = {}) {
      client.record({ op: 'acknowledge', subscription, at: Date.now() });
      opts?.guard?.();
    },
    async seek(subscription, time, opts = {}) {
      client.record({ op: 'seek', subscription, at: Date.now() });
      opts?.guard?.();
    },
  };
  return client;
}

const ofKind = (client, kind) => client.published.filter((p) => p.kinds.includes(kind));
const noticeCall = (client, topic) => client.calls.find((c) => c.op === 'publish' && c.topic === topic && c.kinds.includes('notice'));

// Starts A's mailroom over the fake client, on the test's clock (ctx.clock),
// runs fn, and then stops it on that clock: stop() must end without the clock
// moving, and for afterStopMs of the clock after it no call may reach the
// client. The stop runs in a finally block, so the mailroom also ends when fn
// fails; its checks come after, so they do not hide fn's failure.
async function withMailroom(ctx, client, { topics, timings = FAST, clock, afterStopMs }, fn) {
  ctx.lease.release(); // the mailroom takes the lease itself
  const errors = [];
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
  let stopped = false; // true once stop() ended, else its error
  try {
    await fn({ m, errors });
  } finally {
    client.stopped = true;
    m.stop().then(() => { stopped = true; }, (error) => { stopped = error; });
    await ctx.clock.runDue();
  }
  assert.equal(stopped, true, `stop() of the mailroom ends without the test's clock moving (got ${stopped})`);
  assert.equal(m.state, 'stopped');
  assert.deepEqual(client.late, [], 'no call reaches the Pub/Sub client once stop() was asked');
  for (let ms = 1; ms <= afterStopMs; ms += 1) {
    await ctx.clock.advance(1);
    assert.deepEqual(client.late, [], `no call reaches the Pub/Sub client ${ms} ms after the stop`);
  }
  return { m, errors };
}

// Starts the mailroom, waits for its card, makes the pull loops quiet, then
// arms the second writer on the first notice publish to m-one and queues one
// notice. Once that publish is over (the lock step came in its guard), checks
// the lock step and lets the pulls go on; then runs fn, and stops the
// mailroom.
async function noticeUnderLock(t, change, fn) {
  const ctx = room(t, { held: NOW });
  befriendOn(ctx.store, A, B);
  const client = fakeClient();
  const inGuard = () => client.guarding?.includes('notice') === true;
  const writer = secondWriter(ctx, { change: CHANGES[change](), inGuard });
  const { topics, reads } = recordedTopics(ctx, { writer, inGuard });
  const { clock } = ctx;
  await withMailroom(ctx, client, { topics, timings: FAST, clock: () => NOW, afterStopMs: AFTER_STOP_FAST_MS }, async ({ m, errors }) => {
    await clock.until(() => m.state === 'active' && ofKind(client, 'card').length > 0, 'mailroom active with its card out');
    client.quiet();
    await clock.until(() => client.parked >= 2, 'set-up: the inbox and directory loops parked in a pull', 3000);
    client.onLookup = (topic, messages) => {
      if (topic === 'm-one' && messages.some((x) => x.attributes?.k === 'notice')) {
        client.onLookup = null;
        writer.take();
      }
    };
    const payload = noticePayload(0x31, { created: NOW, expires: NOW + HOUR });
    const requestId = enqueue(ctx.store, { kind: 'notice', payload });
    m.kick();
    await clock.until(() => noticeCall(client, 'm-one') !== undefined, "set-up: the notice's first publish, to m-one, began", 1000);
    // The lock step comes inside that publish; its end is the event waited
    // for here, with the clock standing still.
    await noticeCall(client, 'm-one').done;
    writer.disarm();
    assertLockStep(ctx, writer);
    client.unquiet();
    await fn({ ctx, client, m, errors, reads, payload, requestId });
  });
}

describe('a running mailroom checks the topic after the notice gets the write lock', () => {
  test('(a) config.json switches the messages topic while the guard waits for the write lock: nothing goes to m-one, and the notice goes out once on m-two', T, async (t) => {
    await noticeUnderLock(t, 'a new messages topic', async ({ ctx, client, reads, payload, requestId }) => {
      const { clock } = ctx;
      await clock.until(() => ofKind(client, 'notice').length > 0 && rowOf(ctx.store, requestId)?.status === 'done', 'the notice published and its row done', 5000);
      // A few more rounds: at each millisecond the notice went out once, on m-two.
      for (let ms = 0; ms <= 300; ms += 1) {
        if (ms > 0) await clock.advance(1);
        assert.deepEqual(ofKind(client, 'notice').map((p) => p.topic), ['m-two'], `the notice went out once, on m-two, never on m-one (${ms} ms after it went out)`);
      }
      assert.deepEqual(rowOf(ctx.store, requestId), { kind: 'notice', status: 'done', result: { status: 'published', messageId: payload.messageId } });
      assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 1, refused: 0 }, 'only the attempt that went out is recorded');
      assert.deepEqual(outLines(ctx.store, 'notice'), [auditOut(payload.messageId)]);
      assertReadUnderLock(reads, 'm-two');
    });
  });

  for (const change of ['truncated JSON', 'a colliding topic pair']) {
    test(`(d) config.json becomes ${change} while the guard waits for the write lock: nothing is sent, the row stays pending, no attempt, no audit line`, T, async (t) => {
      await noticeUnderLock(t, change, async ({ ctx, client, reads, payload, requestId }) => {
        // The mailroom sees the bad config.json; at each millisecond nothing went out.
        for (let ms = 0; ms <= 500; ms += 1) {
          if (ms > 0) await ctx.clock.advance(1);
          assert.deepEqual(ofKind(client, 'notice').map((p) => p.topic), [], `no notice went out (${ms} ms after the lock step)`);
        }
        assert.equal(rowOf(ctx.store, requestId).status, 'pending', 'the row stays pending');
        assert.deepEqual(attempts(ctx.store, payload.messageId), { publish: 0, refused: 0 }, 'no attempt recorded');
        assert.deepEqual(outLines(ctx.store, 'notice'), [], 'no out audit line');
        assertReadUnderLock(reads, 'bad');
      });
    });
  }

  test('(e) a bad config.json found while the notice waits for the write lock gives the lease up promptly', T, async (t) => {
    await noticeUnderLock(t, 'truncated JSON', async ({ ctx, reads }) => {
      const other = openStore(ctx.file);
      const rival = new Lease(other, { holder: 'rival', takeoverMs: 30_000, renewMs: 60_000 });
      ctx.onCleanup(() => {
        rival.release();
        other.close();
      });
      // From the end of the lock step on, another Lease tries at each
      // millisecond of the test's clock, for 2 s at most.
      const from = Date.now();
      let acquired = rival.tryAcquire();
      while (!acquired && Date.now() - from < 2000) {
        await ctx.clock.advance(1);
        acquired = rival.tryAcquire();
      }
      assert.ok(acquired, `another Lease could not take the lease within 2 s of the lock being let go (the mailroom's takeoverMs is ${FAST.takeoverMs} ms)`);
      assertReadUnderLock(reads, 'bad');
    });
  });
});

// ------------------------------------------------------------ part 2: a deferred notice

describe('a deferred notice goes out on its next round with the default timings', () => {
  test('a five-second notice whose messages topic switches during its first token lookup goes out once on the new topic before it expires, and nothing spins after', LONG, async (t) => {
    const ctx = room(t, { held: NOW });
    const { clock } = ctx;
    const now = Date.now();
    befriendOn(ctx.store, A, B, { now: now - HOUR, cardOpts: { now: now - HOUR } });
    const client = fakeClient();
    const { topics } = recordedTopics(ctx);
    // Default timings: no pollMs, retryMs, acquireEveryMs or other override.
    await withMailroom(ctx, client, { topics, timings: {}, afterStopMs: AFTER_STOP_DEFAULT_MS }, async ({ m }) => {
      await clock.until(() => m.state === 'active' && ofKind(client, 'card').length > 0, 'mailroom active with its card out');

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

      await clock.until(() => switchedAt !== null, 'the first attempt of the notice', 3000);
      while (Date.now() < switchedAt + 4000 && ofKind(client, 'notice').length === 0) await clock.advance(1);
      const sent = ofKind(client, 'notice');
      assert.deepEqual(sent.map((p) => p.topic), ['m-two'], `the notice went out on m-two within 4 s of the switch (it expires 5 s after it was made); sent: ${JSON.stringify(sent.map((p) => p.topic))}`);
      assert.ok(sent[0].at < payload.expires, `it went out ${sent[0].at - created} ms after it was made, before it expired`);
      await clock.until(() => rowOf(ctx.store, requestId)?.status === 'done', 'the notice row done', 2000);
      assert.deepEqual(rowOf(ctx.store, requestId), { kind: 'notice', status: 'done', result: { status: 'published', messageId: payload.messageId } });

      const count = client.published.length;
      for (let ms = 1; ms <= 3000; ms += 1) {
        await clock.advance(1);
        assert.equal(client.published.length, count, `no further publish in the 3 s after (after ${ms} ms got ${JSON.stringify(client.published.slice(count).map((p) => p.topic))})`);
      }
      assert.equal(ofKind(client, 'notice').length, 1, 'the notice went out exactly once');
    });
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
      const ctx = room(t, { held: NOW });
      const { clock } = ctx;
      putCard(ctx.store, B);
      const client = fakeClient();
      client.failKinds.add('hello');
      const { topics } = recordedTopics(ctx);
      // Default timings: no pollMs, retryMs, acquireEveryMs or other override.
      await withMailroom(ctx, client, { topics, timings: {}, clock: () => NOW, afterStopMs: AFTER_STOP_DEFAULT_MS }, async ({ m }) => {
        await clock.until(() => m.state === 'active' && ofKind(client, 'card').length > 0, 'mailroom active with its card out');

        addOn(ctx.store, A, B, { now: NOW - 60_000, keepRows: true }); // queues the hello; no kick
        const hellos = () => client.failed.filter((p) => p.kinds.includes('hello'));
        await clock.until(() => hellos().length > 0, 'the first attempt of the hello', 3000);
        assert.deepEqual(hellos().map((p) => p.topic), ['m-one'], 'set-up: one first attempt, on m-one');
        const row = ctx.store.db.prepare(`SELECT status FROM outbox WHERE kind = 'hello'`).get();
        assert.equal(row.status, 'pending', 'set-up: the hello stays pending (deferred)');

        if (switchTopic) writeConfig(ctx.dir, { messagesTopic: 'm-two', directoryTopic: 'd-one' });
        // The 4 s from here, checked at each millisecond of the clock.
        for (let ms = 1; ms <= 4000; ms += 1) {
          await clock.advance(1);
          const later = hellos().slice(1);
          assert.ok(
            later.length <= most,
            `the hello was tried ${later.length} more times in ${ms} ms (at most ${most} allowed in 4 s): ${JSON.stringify(later.map((p) => p.topic))}`,
          );
        }
        const later = hellos().slice(1);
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
    });
  }
});
