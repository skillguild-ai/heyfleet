// Tests of the looks of a home chat's waiter near its deadline.
// The Stop hook's waiter (plugins/claude-code/lib/plugin.js: waiter) makes no
// extra look just before its deadline when Date.now() reads behind the
// timers, and a look that finds the store write-locked by another connection
// never makes it reject.
//
// Spec: openspec/specs/harness-plugins/spec.md "The Claude Code home chat keeps
//   listening"; docs/design.md, the Claude Code row of the wake table.
//
// The seam is home-listening.test.js's: the waiter in this process, with short
// lifetimes (or the default lifetime on a mock clock); identities set with
// whoami (helpers whoamiAs); pids made up and isAlive injected. Each look calls
// isAlive(parentPid) once, inside its write transaction; the arming transaction
// calls isAlive only for a recorded other waiter's pid, and no test here has
// one, so the isAlive calls for P1 count the looks.
//
// No real clock decides any result (2026-12-31). Every test shares BASE_TIME
// for the home fixture, notices, and mock clock so notice expiry never depends
// on the host date. The tool server is ended before mocking timers, so only the
// waiter's timers sit on the mock clock; setImmediate stays real and the test
// yields with it.
//
// Date.now() reading behind the timers (part 1) uses Node's mock setTimeout
// with Date.now stubbed to a value the test sets. The clock stands at BASE_TIME
// while the waiter arms and makes its first look, then moves to 1 ms before the
// deadline and the timers advance through the lifetime once.
//
// A lock held by another connection (part 2) uses a DatabaseSync on the store
// file with a zero busy timeout in BEGIN IMMEDIATE. To keep every test
// deterministic with zero real SQLite waits while still covering the default
// PRAGMA busy_timeout (2026-12-31), each test observes PRAGMA busy_timeout on
// every waiter store open and every BEGIN IMMEDIATE transaction, temporarily
// sets it to 0 only around the real lock attempt, restores the observed timeout
// in finally, and records busy events instead of throwing inside the exec
// wrapper (which a production catch block around cleanup could swallow). After
// the waiter settles, every observed open and transaction timeout is asserted
// to equal 5000 ms. When simulating a busy look's elapsed time on the mock
// clock, the test advances Date.now by the actual observed timeout rather than
// a hardcoded constant. Only the per-test timeout safety limit uses real time.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  plugin, makeHome, holdStore, startServer, envOf, ON_ENV, storeFile,
  stopInput, hintText, whoamiAs, turn, turnsUntil, advance, follow, endsIn, DAY, MINUTE,
} from './helpers.js';

const P1 = 70001; // the chat's Claude Code process
const W1 = 72001; // waiter pid
const SLOW = { pollMs: 5000 }; // no poll between arming and the lifetime end
const T = { timeout: 60_000 };
const LIFE = 600; // the lifetime of a waiter on the hand clock, in ms
const BUSY_TIMEOUT = 5000; // the store's default PRAGMA busy_timeout (docs/design.md)
const BASE_TIME = Date.UTC(2026, 11, 30);

const waiterKey = (chat) => `claude-code/waiter/${chat}`;

// A set-up home anchored at BASE_TIME, the test's store, a tool server for
// whoami, a waiter starter (its promise, not awaited), and an observer factory
// that checks waiter DB connections while excluding the test's own store and any
// lock connection added to `ignored`. Waiters still running when the test ends
// are aborted.
async function world(t) {
  const ctx = makeHome(t, { prefix: 'issue59-cc-', base: BASE_TIME });
  const db = holdStore(ctx);
  const ignored = new Set([db.store.db]);
  const srv = await startServer(ctx);
  const env = envOf(ctx.home, ON_ENV);
  const P = await plugin();
  const stop = new AbortController();
  t.after(() => stop.abort());
  const waiter = (session, selfPid, extra = {}) =>
    P.waiter({ env, home: ctx.home, input: stopInput(session), parentPid: P1, selfPid, isAlive: () => true, signal: stop.signal, ...extra });
  const record = () => db.store.db.prepare('SELECT value FROM state WHERE key = ?').get(waiterKey('chat-1'))?.value;
  const startObserver = (opts) => observeBusyTimeout(t, { ignored, ...opts });
  return { ctx, db, srv, P, waiter, record, ignored, startObserver };
}

function renewal(P) {
  assert.equal(typeof P.RENEW_LINE, 'string', 'plugin.js exports RENEW_LINE, a string');
  return { code: 2, stderr: P.RENEW_LINE + '\n' };
}

// Store a wake notice anchored to the given controlled clock timestamp rather
// than the host clock.
const putNotice = (db, at, extra = {}) =>
  db.put({ bot: 'kq', wake: true, created: at - MINUTE, expires: at + DAY, now: at, ...extra });

// Another connection on the store, with a zero busy timeout, that can take
// and let go of the write lock. Excluded from waiter busy-timeout observations
// via `ignored`. Let go and closed when the test cleans up.
function otherConnection(ctx, ignored) {
  const other = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  ignored.add(other);
  let holding = false;
  const lock = () => {
    other.exec('BEGIN IMMEDIATE');
    holding = true;
    return Date.now();
  };
  const release = () => {
    if (holding) other.exec('ROLLBACK');
    holding = false;
    return Date.now();
  };
  ctx.s.onCleanup(() => {
    release();
    other.close();
  });
  return { lock, release, holding: () => holding };
}

// Records PRAGMA busy_timeout on every waiter store open and BEGIN IMMEDIATE
// transaction, suppresses the native SQLite busy wait only around the lock
// attempt, restores the observed timeout in finally, and records SQLITE_BUSY
// events in an array so assertions run after waiter() settles.
function observeBusyTimeout(t, { ignored, onBusy } = {}) {
  const opens = [];
  const transactions = [];
  const busy = [];
  const { exec } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (ignored?.has(this)) return exec.call(this, sql);
    const open = typeof sql === 'string' && sql.startsWith('BEGIN IMMEDIATE;');
    const transaction = sql === 'BEGIN IMMEDIATE';
    let observed;
    let savedTimeout = false;
    if (open || transaction) {
      observed = this.prepare('PRAGMA busy_timeout').get().timeout;
      if (open) opens.push(observed);
      if (transaction) transactions.push(observed);
      if (observed > 0) {
        exec.call(this, 'PRAGMA busy_timeout = 0');
        savedTimeout = true;
      }
    }
    try {
      return exec.call(this, sql);
    } catch (error) {
      if ((open || transaction) && (error?.errcode & 0xff) === 5) {
        const event = { kind: open ? 'open' : 'transaction', observed };
        busy.push(event);
        onBusy?.(event);
      }
      throw error;
    } finally {
      if (savedTimeout) exec.call(this, `PRAGMA busy_timeout = ${observed}`);
    }
  });
  return { opens, transactions, busy };
}

function assertBusyTimeouts(obs, label = 'waiter') {
  assert.ok(obs.opens.length >= 1, `${label}: observed at least one store open`);
  assert.ok(
    obs.opens.every((ms) => ms === BUSY_TIMEOUT),
    `${label}: every store open used PRAGMA busy_timeout = ${BUSY_TIMEOUT} (got ${JSON.stringify(obs.opens)})`,
  );
  assert.ok(obs.transactions.length >= 1, `${label}: observed at least one BEGIN IMMEDIATE transaction`);
  assert.ok(
    obs.transactions.every((ms) => ms === BUSY_TIMEOUT),
    `${label}: every BEGIN IMMEDIATE transaction used PRAGMA busy_timeout = ${BUSY_TIMEOUT} (got ${JSON.stringify(obs.transactions)})`,
  );
}

// ------------------------------------------------------------ mock clocks

// Mocks setTimeout (Node's mock timers) and stubs Date.now to read clock.now,
// which only the test changes. Both are put back when the test ends.
function handClock(t, now) {
  const clock = { now };
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return clock;
}

// Puts Date and setTimeout on Node's mock timers starting at `now`.
function holdClockAt(t, now) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
}

// A home chat's waiter on the hand clock: armed and through its first look at
// BASE_TIME, then the clock set to BASE_TIME + lifetimeMs - 1 and the timers
// advanced through the lifetime once. `onHome` gets the set-up home and its
// ignored DB set; `onArmed` runs after the first look, before the clock moves.
// Returns what the test checks, read while the clock still reads 1 ms before
// the deadline.
async function lastSleepWakesEarly(t, { pollMs, lifetimeMs = LIFE, isAlive: wrapped, onHome = () => {}, onArmed = () => {} }) {
  const { ctx, srv, P, waiter, record, ignored, startObserver } = await world(t);
  onHome(ctx, ignored);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  const looks = [];
  const isAlive = (pid) => {
    if (pid === P1) looks.push(Date.now());
    return wrapped ? wrapped(pid) : true;
  };

  const obs = startObserver();
  const clock = handClock(t, BASE_TIME);
  let result;
  let recordAtResolve;
  const running = waiter('chat-1', W1, { pollMs, lifetimeMs, isAlive });
  running.then((value) => {
    recordAtResolve = record();
    result = value;
  }, (error) => { result = { error }; });
  assert.ok(await turnsUntil(() => looks.length >= 1 || result !== undefined), 'set-up: the waiter made its first look');
  for (let i = 0; i < 50; i += 1) await turn(); // let it schedule its sleep
  assert.equal(result, undefined, 'pending after its first look');
  assert.equal(looks.length, 1, 'set-up: one look at once');
  assert.notEqual(record(), undefined, 'set-up: the armed waiter has its record');
  onArmed();

  clock.now = BASE_TIME + lifetimeMs - 1; // the last sleep's timer fires 1 ms before Date.now() reaches the deadline
  t.mock.timers.tick(lifetimeMs);
  await turnsUntil(() => result !== undefined);
  assert.equal(Date.now(), BASE_TIME + lifetimeMs - 1, 'set-up: the clock still reads 1 ms before the deadline');
  return { P, result, looks: looks.length, recordAtResolve, obs };
}

// ============================================================ 1. no extra look before the deadline

// With pollMs at least lifetimeMs, exactly two looks after arming (one at once,
// the last at the lifetime end), even when Date.now() still reads a little
// before the deadline at that end. Here the time left after the first look
// (lifetimeMs) is shorter than pollMs.
test('when the last sleep\'s timer fires while Date.now() reads 1 ms before the deadline, a home chat\'s waiter has made exactly two looks and renews', T, async (t) => {
  const { P, result, looks, obs } = await lastSleepWakesEarly(t, { ...SLOW });
  assert.deepEqual(result, renewal(P), 'the renewal once the last sleep is over, with no further timer');
  assert.equal(looks, 2, 'exactly two looks, no extra look before the deadline');
  assertBusyTimeouts(obs);
});

// The corner where the time left after a look is exactly pollMs: that sleep
// reaches the deadline, so the look after it is the last look. pollMs =
// lifetimeMs, and the clock stands still from before the waiter starts to after
// its first look, so the time left after that look is exactly pollMs.
test('when the time left after a look is exactly pollMs, the look after that sleep is the last one: exactly two looks and the renewal, with Date.now() 1 ms before the deadline', T, async (t) => {
  const { P, result, looks, obs } = await lastSleepWakesEarly(t, { pollMs: LIFE, lifetimeMs: LIFE });
  assert.deepEqual(result, renewal(P), 'the renewal once the sleep of exactly pollMs is over, with no further timer');
  assert.equal(looks, 2, 'exactly two looks, no extra look after the sleep of exactly pollMs');
  assertBusyTimeouts(obs);
});

// The trigger of the flaky renewal test in home-listening.test.js, on the hand
// clock: another connection takes the write lock right after the first look
// after arming (a microtask queued from inside that look, through isAlive) and
// holds it. That look must be the last one, so neither a follow-up look nor a
// separate cleanup transaction may meet the lock.
test('when the last sleep\'s timer fires while Date.now() reads 1 ms before the deadline, a write lock taken right after the first look after arming does not delay the renewal', T, async (t) => {
  let other;
  let armed = false;
  let queued = false;
  let lockedAt = null;
  let lockError = null;
  const isAlive = () => {
    if (armed && !queued) {
      queued = true;
      queueMicrotask(() => {
        try {
          lockedAt = other.lock();
        } catch (error) {
          lockError = error;
        }
      });
    }
    return true;
  };
  const { P, result, looks, recordAtResolve, obs } = await lastSleepWakesEarly(t, {
    ...SLOW,
    isAlive,
    onHome: (ctx, ignored) => { other = otherConnection(ctx, ignored); },
    onArmed: () => { armed = true; },
  });
  other.release();
  assert.equal(lockError, null, `the other connection took the write lock right after the look (${lockError?.message})`);
  assert.notEqual(lockedAt, null, 'the lock was taken');
  assert.deepEqual(result, renewal(P), 'the renewal');
  assert.equal(looks, 2, 'exactly two looks');
  assert.equal(obs.busy.length, 0, `no look or cleanup transaction met the lock (got ${JSON.stringify(obs.busy)})`);
  assert.equal(recordAtResolve, undefined, 'the waiter\'s record is gone when it resolves');
  assertBusyTimeouts(obs);
});

// ============================================================ 2. a locked store never makes the waiter reject

// During the wait: a look that finds the store write-locked counts as a look
// that saw nothing; the waiter goes on waiting, looks again at its next poll,
// and renews at its lifetime end. The lock is held across one poll. On the
// mock clock, the busy look advances Date.now by the actual observed
// PRAGMA busy_timeout (no real sleep, no hardcoded constant): the lifetime end
// stays where it was.
test('a write lock held by another connection across a look during the wait does not make the waiter reject; it renews at its lifetime end', T, async (t) => {
  const { ctx, db, srv, P, waiter, ignored, startObserver } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  const other = otherConnection(ctx, ignored);
  const looks = [];
  const isAlive = (pid) => {
    if (pid === P1) looks.push(Date.now());
    return true;
  };
  await srv.end();
  const obs = startObserver({
    onBusy(event) {
      if (event.kind === 'transaction') t.mock.timers.setTime(Date.now() + event.observed);
    },
  });
  holdClockAt(t, BASE_TIME);
  const pollMs = 100;
  const lifetimeMs = 8000;
  const start = Date.now();
  const running = follow(waiter('chat-1', W1, { pollMs, lifetimeMs, isAlive }));
  await advance(t, 2 * pollMs, pollMs);
  assert.equal(running.settled, false, 'armed');

  other.lock();
  await advance(t, pollMs); // the next poll: its look meets the lock and advances by observed busy_timeout
  other.release();
  const looksAtRelease = looks.length;
  assert.equal(running.error, undefined, `the waiter did not reject (${running.error?.message})`);
  assert.equal(obs.busy.length, 1, `set-up: one look during the wait met the lock (got ${JSON.stringify(obs.busy)})`);
  assert.equal(obs.busy[0].kind, 'transaction', 'the busy event was a BEGIN IMMEDIATE transaction');
  const observedBusyMs = obs.busy[0].observed;
  assert.equal(Date.now() - start, 3 * pollMs + observedBusyMs, 'set-up: that look, and no other, took its time on the clock');
  await advance(t, pollMs - 1);
  assert.equal(looks.length, looksAtRelease, 'no look before the next poll');
  await advance(t, 1);
  assert.equal(looks.length, looksAtRelease + 1, 'it looks again one poll after the busy look');
  assert.deepEqual(await endsIn(t, running, lifetimeMs - observedBusyMs - 4 * pollMs, pollMs), renewal(P), 'the renewal at the lifetime end');
  assert.equal(Date.now() - start, lifetimeMs, `it waited out its full lifetime (${Date.now() - start} ms of ${lifetimeMs})`);
  assert.ok(looks.length - looksAtRelease >= 2, `it went on looking after the lock was let go (${looks.length - looksAtRelease} looks after, the last one included)`);
  assert.deepEqual(db.announced(), [], 'the renewal claims nothing');
  assertBusyTimeouts(obs);
});

test('a write lock held by another connection across a look during the wait does not make the waiter reject; a notice after it still wakes the chat', T, async (t) => {
  const { ctx, db, srv, waiter, ignored, startObserver } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  const other = otherConnection(ctx, ignored);
  const obs = startObserver({
    onBusy(event) {
      if (event.kind === 'transaction') t.mock.timers.setTime(Date.now() + event.observed);
    },
  });
  holdClockAt(t, BASE_TIME);
  const running = follow(waiter('chat-1', W1, { pollMs: 50 })); // the default lifetime
  await advance(t, 50);
  assert.equal(running.settled, false, 'armed');

  other.lock();
  await advance(t, 50);
  assert.equal(running.settled, false, 'the waiter is still waiting and did not reject after the busy look');
  assert.ok(obs.busy.some((event) => event.kind === 'transaction'), `a look during the wait met the lock (got ${JSON.stringify(obs.busy)})`);
  other.release();

  const id = await putNotice(db, Date.now());
  await advance(t, 50);
  assert.equal(running.settled, true, 'the waiter woke for the notice');
  assert.equal(running.error, undefined, 'the waiter did not reject');
  assert.deepEqual(running.value, { code: 2, stderr: `${hintText('kq', 1)}\n` }, 'the hint for the notice');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed for chat 1');
  assert.equal(db.stateOf(id), 'unread');
  assertBusyTimeouts(obs);
});

// At the last look: the waiter resolves { code: 0, stderr: '' }: no renewal,
// no hint, nothing claimed, nothing read. pollMs is far longer than the
// lifetime, so the look at the lifetime end is the only look that meets the
// lock. The lock stays held until after endsIn so cleanup also meets it.
test('a write lock held across the last look: a home chat\'s waiter resolves { code: 0, stderr: "" }, not the renewal, and does not reject', T, async (t) => {
  const { ctx, db, srv, waiter, ignored, startObserver } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  const other = otherConnection(ctx, ignored);
  const obs = startObserver();
  holdClockAt(t, BASE_TIME);
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 600 }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'armed');
  other.lock(); // held until the waiter ends

  const value = await endsIn(t, running, 450);
  other.release();
  assert.deepEqual(value, { code: 0, stderr: '' }, 'no renewal when the last look meets the lock');
  assert.ok(obs.busy.length >= 2, `the last look and cleanup both met the lock (got ${JSON.stringify(obs.busy)})`);
  assert.ok(obs.busy.every((event) => event.kind === 'transaction'), `only transactions met the lock (got ${JSON.stringify(obs.busy)})`);
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assertBusyTimeouts(obs);
});

// Any other error still rejects. An isAlive that throws a plain Error (no
// SQLite errcode) inside a look: the waiter rejects with that same error,
// during the wait and at the last look.
function throwingAt(n) {
  const boom = new Error('isAlive failed (a plain error, not SQLITE_BUSY)');
  let calls = 0;
  const isAlive = (pid) => {
    if (pid === P1) {
      calls += 1;
      if (calls === n) throw boom;
    }
    return true;
  };
  return { boom, isAlive, calls: () => calls };
}

test('an error other than a locked store in a look during the wait still makes the waiter reject with that error', T, async (t) => {
  const { ctx, db, srv, waiter, startObserver } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  const { boom, isAlive, calls } = throwingAt(2); // the first poll after the look at once
  const obs = startObserver();
  holdClockAt(t, BASE_TIME);
  const running = follow(waiter('chat-1', W1, { pollMs: 50, isAlive })); // the default lifetime
  for (let i = 0; i < 20; i += 1) await turn();
  assert.equal(running.settled, false, 'armed');
  assert.equal(calls(), 1, 'set-up: one look at once');
  await assert.rejects(endsIn(t, running, 50), (error) => error === boom, 'rejects with isAlive\'s own error');
  assert.equal(calls(), 2, 'it rejected at the look that threw, with no look after it');
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assertBusyTimeouts(obs);
});

test('an error other than a locked store at the last look still makes the waiter reject with that error', T, async (t) => {
  const { ctx, db, srv, waiter, startObserver } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  const { boom, isAlive, calls } = throwingAt(2); // with no poll before the end, look 2 is the last look
  const obs = startObserver();
  holdClockAt(t, BASE_TIME);
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 600, isAlive }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'armed');
  assert.equal(calls(), 1, 'set-up: one look at once');
  await assert.rejects(endsIn(t, running, 450), (error) => error === boom, 'rejects with isAlive\'s own error, not { code: 0 } or the renewal');
  assert.equal(calls(), 2, 'the error came at the last look');
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assertBusyTimeouts(obs);
});

test('a write lock held across the last look: a notice stored before it gets no hint, is not claimed and stays unread; the waiter resolves { code: 0, stderr: "" }', T, async (t) => {
  const { ctx, db, srv, waiter, ignored, startObserver } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  const other = otherConnection(ctx, ignored);
  const obs = startObserver();
  holdClockAt(t, BASE_TIME);
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 600 }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'armed');
  const id = await putNotice(db, Date.now()); // due at the last look, with no poll before it
  other.lock(); // held until the waiter ends

  const value = await endsIn(t, running, 450);
  other.release();
  assert.deepEqual(value, { code: 0, stderr: '' }, 'no hint and no renewal when the last look meets the lock');
  assert.ok(obs.busy.length >= 2, `the last look and cleanup both met the lock (got ${JSON.stringify(obs.busy)})`);
  assert.ok(obs.busy.every((event) => event.kind === 'transaction'), `only transactions met the lock (got ${JSON.stringify(obs.busy)})`);
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assert.equal(db.stateOf(id), 'unread', 'nothing read');
  assertBusyTimeouts(obs);
});
