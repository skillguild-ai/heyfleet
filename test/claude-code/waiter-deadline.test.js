// Tests for issue 59: the home chat renewal lock test failed now and then.
// The Stop hook's waiter (plugins/claude-code/lib/plugin.js: waiter) makes no
// extra look just before its deadline when Date.now() reads behind the
// timers, and a look that finds the store write-locked by another connection
// never makes it reject.
//
// Interface: work/issue-59-renewal-lock-flake/interface.md ("New behaviour"
//   1 and 2).
// Spec: specs/harness-plugins/spec.md "The Claude Code home chat keeps
//   listening"; design.md, the Claude Code row of the wake table (task 25.1).
//
// The seam is home-listening.test.js's: the waiter in this process, with short
// lifetimes; identities set with whoami (helpers whoamiAs); pids made up and
// isAlive injected. Each look calls isAlive(parentPid) once, inside its write
// transaction; the arming transaction calls isAlive only for a recorded other
// waiter's pid, and no test here has one, so the isAlive calls for P1 count
// the looks.
//
// Date.now() reading behind the timers (part 1) is made by hand, with no real
// time in it: setTimeout is Node's mock timer (t.mock.timers, as
// home-listening.test.js's default-lifetime test does), and Date.now is a stub
// that reads a value the test sets. The clock stands at C while the waiter
// arms and makes its first look, so its deadline is C + lifetimeMs. The test
// then sets the clock to 1 ms before that deadline and advances the timers
// through the lifetime once: the last sleep's timer fires while Date.now()
// still reads early. Then it checks the result and the looks, with the clock
// still reading early. The tool server is ended before the timers are mocked,
// so only the waiter's timers are on them; setImmediate stays real and the
// test yields with it.
//
// A lock held by another connection (part 2): a DatabaseSync on the store
// file with a zero busy timeout, in BEGIN IMMEDIATE, as home-listening.test.js
// does. A look that meets it waits out the store's 5 s busy timeout; this
// process is blocked meanwhile (node:sqlite is synchronous), so timers of the
// test fire only after that look gives up. The tests of the last look have the
// waiter on the test's clock (helpers holdClock; issue 106); a look's busy
// timeout is SQLite's own and stays real, and the held clock stands still
// through it. The test with a busy look during the wait moves the clock by hand
// inside that look (busyLookTakes); after the last look nothing reads it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  plugin, makeHome, holdStore, startServer, envOf, ON_ENV, storeFile,
  stopInput, hintText, whoamiAs, settlesWithin, within, turn, turnsUntil, holdClock, advance, follow, endsIn,
} from './helpers.js';

const P1 = 70001; // the chat's Claude Code process
const W1 = 72001; // waiter pid
const SLOW = { pollMs: 5000 }; // no poll between arming and the lifetime end
const T = { timeout: 60_000 };
const LIFE = 600; // the lifetime of a waiter on the hand clock, in ms

const realNow = Date.now; // the real clock, kept before any stub
const waiterKey = (chat) => `claude-code/waiter/${chat}`;

// A set-up home, the test's store, a tool server for whoami, and a waiter
// starter (its promise, not awaited). Waiters still running when the test ends
// are aborted.
async function world(t) {
  const ctx = makeHome(t, { prefix: 'issue59-cc-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx, { parentPid: P1, serverPid: 71001 });
  const env = envOf(ctx.home, ON_ENV);
  const P = await plugin();
  const stop = new AbortController();
  t.after(() => stop.abort());
  const waiter = (session, selfPid, extra = {}) =>
    P.waiter({ env, home: ctx.home, input: stopInput(session), parentPid: P1, selfPid, isAlive: () => true, signal: stop.signal, ...extra });
  const record = () => db.store.db.prepare('SELECT value FROM state WHERE key = ?').get(waiterKey('chat-1'))?.value;
  return { ctx, db, srv, P, waiter, record };
}

function renewal(P) {
  assert.equal(typeof P.RENEW_LINE, 'string', 'plugin.js exports RENEW_LINE, a string');
  return { code: 2, stderr: P.RENEW_LINE + '\n' };
}

// Another connection on the store, with a zero busy timeout, that can take
// and let go of the write lock. Let go and closed when the test cleans up.
function otherConnection(ctx) {
  const other = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  let holding = false;
  const lock = () => {
    other.exec('BEGIN IMMEDIATE');
    holding = true;
    return realNow();
  };
  const release = () => {
    if (holding) other.exec('ROLLBACK');
    holding = false;
    return realNow();
  };
  ctx.s.onCleanup(() => {
    release();
    other.close();
  });
  return { lock, release, holding: () => holding };
}

// ------------------------------------------------------------ the hand clock

// Mocks setTimeout (Node's mock timers) and stubs Date.now to read clock.now,
// which only the test changes. Both are put back when the test ends.
function handClock(t, now) {
  const clock = { now };
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return clock;
}

// A home chat's waiter on the hand clock: armed and through its first look at
// clock C, then the clock set to C + lifetimeMs - 1 and the timers advanced
// through the lifetime once. `onHome` gets the set-up home; `onArmed` runs
// after the first look, before the clock moves. Returns what the test checks,
// read while the clock still reads 1 ms before the deadline.
async function lastSleepWakesEarly(t, { pollMs, lifetimeMs = LIFE, isAlive: wrapped, onHome = () => {}, onArmed = () => {} }) {
  const { ctx, srv, P, waiter, record } = await world(t);
  onHome(ctx);
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  await srv.end();
  const looks = [];
  const isAlive = (pid) => {
    if (pid === P1) looks.push(realNow());
    return wrapped ? wrapped(pid) : true;
  };

  const C = realNow();
  const clock = handClock(t, C);
  let result;
  let resolvedAt = null;
  let recordAtResolve;
  const running = waiter('chat-1', W1, { pollMs, lifetimeMs, isAlive });
  running.then((value) => {
    resolvedAt = realNow();
    recordAtResolve = record();
    result = value;
  }, (error) => { result = { error }; });
  assert.ok(await turnsUntil(() => looks.length >= 1 || result !== undefined), 'set-up: the waiter made its first look');
  for (let i = 0; i < 50; i += 1) await turn(); // let it schedule its sleep
  assert.equal(result, undefined, 'pending after its first look');
  assert.equal(looks.length, 1, 'set-up: one look at once');
  assert.notEqual(record(), undefined, 'set-up: the armed waiter has its record');
  onArmed();

  clock.now = C + lifetimeMs - 1; // the last sleep's timer fires 1 ms before Date.now() reaches the deadline
  const tickedAt = realNow();
  t.mock.timers.tick(lifetimeMs);
  await turnsUntil(() => result !== undefined);
  assert.equal(Date.now(), C + lifetimeMs - 1, 'set-up: the clock still reads 1 ms before the deadline');
  return { P, result, looks: looks.length, tickedAt, resolvedAt, recordAtResolve };
}

// ============================================================ 1. no extra look before the deadline

// Interface, new behaviour 1: with pollMs at least lifetimeMs, exactly two
// looks after arming (one at once, the last at the lifetime end), even when
// Date.now() still reads a little before the deadline at that end. Here the
// time left after the first look (lifetimeMs) is shorter than pollMs.
test('when the last sleep\'s timer fires while Date.now() reads 1 ms before the deadline, a home chat\'s waiter has made exactly two looks and renews', T, async (t) => {
  const { P, result, looks } = await lastSleepWakesEarly(t, { ...SLOW });
  assert.deepEqual(result, renewal(P), 'the renewal once the last sleep is over, with no further timer');
  assert.equal(looks, 2, 'exactly two looks, no extra look before the deadline');
});

// Interface, new behaviour 1, the corner where the time left after a look is
// exactly pollMs: that sleep reaches the deadline, so the look after it is the
// last look. pollMs = lifetimeMs, and the clock stands still from before the
// waiter starts to after its first look, so the time left after that look is
// exactly pollMs.
test('when the time left after a look is exactly pollMs, the look after that sleep is the last one: exactly two looks and the renewal, with Date.now() 1 ms before the deadline', T, async (t) => {
  const { P, result, looks } = await lastSleepWakesEarly(t, { pollMs: LIFE, lifetimeMs: LIFE });
  assert.deepEqual(result, renewal(P), 'the renewal once the sleep of exactly pollMs is over, with no further timer');
  assert.equal(looks, 2, 'exactly two looks, no extra look after the sleep of exactly pollMs');
});

// The trigger of the flaky test in home-listening.test.js ("renewal: the
// waiter's record is cleared with its last look ..."), on the hand clock:
// another connection takes the write lock right after the first look after
// arming (a microtask queued from inside that look, through isAlive) and holds
// it. That look must be the last one, so the held lock must not delay the
// result. A look that met the lock would block this process for the store's
// 5 s busy timeout; the bound below is under it.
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
  const { P, result, resolvedAt, recordAtResolve } = await lastSleepWakesEarly(t, {
    ...SLOW,
    isAlive,
    onHome: (ctx) => { other = otherConnection(ctx); },
    onArmed: () => { armed = true; },
  });
  other.release();
  assert.equal(lockError, null, `the other connection took the write lock right after the look (${lockError?.message})`);
  assert.notEqual(lockedAt, null, 'the lock was taken');
  assert.deepEqual(result, renewal(P), 'the renewal');
  assert.ok(resolvedAt - lockedAt < 4000, `the held lock did not delay the result (${resolvedAt - lockedAt} ms after the lock was taken)`);
  assert.equal(recordAtResolve, undefined, 'the waiter\'s record is gone when it resolves');
});

// ============================================================ 2. a locked store never makes the waiter reject

// Takes the write lock on `other` and holds it until a look of the waiter has
// met it. A look that meets it blocks this process for the store's 5 s busy
// timeout, so a timer of the test that fires 4 s or more late shows that a
// look met the lock; then the lock is let go. Gives up after 15 s.
function holdUntilALookMeetsIt(other) {
  const lockedAt = other.lock();
  return new Promise((resolve) => {
    let due = realNow() + 100;
    const check = () => {
      const now = realNow();
      const met = now - due >= 4000;
      if (met || now - lockedAt > 15_000) {
        resolve({ met, lockedAt, releasedAt: other.release() });
        return;
      }
      due = now + 100;
      setTimeout(check, 100);
    };
    setTimeout(check, 100);
  });
}

// On the test's clock, a look that meets the lock takes no time. This lets `ms`
// pass inside it, before control returns to the waiter. setTime moves Date and
// fires no timer, as a blocked process does.
function busyLookTakes(t, ms) {
  const { exec } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    try {
      return exec.call(this, sql);
    } catch (error) {
      if (sql === 'BEGIN IMMEDIATE' && (error.errcode & 0xff) === 5) t.mock.timers.setTime(Date.now() + ms); // 5: SQLITE_BUSY
      throw error;
    }
  });
}

// Interface, new behaviour 2, during the wait: a look that finds the store
// write-locked counts as a look that saw nothing; the waiter goes on waiting,
// looks again at its next poll, and renews at its lifetime end. The lock is
// held across one poll. On the test's clock, because the busy timeout can last
// far longer than 5 s on a slow machine and would use up a real lifetime. That
// look takes 5 s of the test's clock: the lifetime end stays where it was.
test('a write lock held by another connection across a look during the wait does not make the waiter reject; it renews at its lifetime end', T, async (t) => {
  const { ctx, db, srv, P, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  const other = otherConnection(ctx);
  const looks = [];
  const isAlive = (pid) => {
    if (pid === P1) looks.push(realNow());
    return true;
  };
  await srv.end();
  holdClock(t);
  const pollMs = 100;
  const lifetimeMs = 8000;
  const busyMs = 5000;
  busyLookTakes(t, busyMs);
  const start = Date.now();
  const running = follow(waiter('chat-1', W1, { pollMs, lifetimeMs, isAlive }));
  await advance(t, 2 * pollMs, pollMs);
  assert.equal(running.settled, false, 'armed');

  const lockedAt = other.lock();
  await advance(t, pollMs); // the next poll: its look waits out the busy timeout
  const releasedAt = other.release();
  const looksAtRelease = looks.length;
  assert.equal(running.error, undefined, `the waiter did not reject (${running.error?.message}); the lock was held ${releasedAt - lockedAt} ms`);
  assert.ok(releasedAt - lockedAt >= 4000, `set-up: a look during the wait met the lock (held ${releasedAt - lockedAt} ms)`);
  assert.equal(Date.now() - start, 3 * pollMs + busyMs, 'set-up: that look, and no other, took its time on the clock');
  await advance(t, pollMs - 1);
  assert.equal(looks.length, looksAtRelease, 'no look before the next poll');
  await advance(t, 1);
  assert.equal(looks.length, looksAtRelease + 1, 'it looks again one poll after the busy look');
  assert.deepEqual(await endsIn(t, running, lifetimeMs - busyMs - 4 * pollMs, pollMs), renewal(P), 'the renewal at the lifetime end');
  assert.ok(Date.now() - start >= lifetimeMs - 50, `it waited out its full lifetime (${Date.now() - start} ms of ${lifetimeMs})`);
  assert.ok(looks.length - looksAtRelease >= 2, `it went on looking after the lock was let go (${looks.length - looksAtRelease} looks after, the last one included)`);
  assert.deepEqual(db.announced(), [], 'the renewal claims nothing');
});

test('a write lock held by another connection across a look during the wait does not make the waiter reject; a wake-on notice after it still wakes the chat', T, async (t) => {
  const { ctx, db, srv, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  const other = otherConnection(ctx);
  const running = waiter('chat-1', W1, { pollMs: 50 }); // the default lifetime
  running.catch(() => {});
  assert.equal((await settlesWithin(running, 150)).settled, false, 'armed');

  const { met, lockedAt, releasedAt } = await holdUntilALookMeetsIt(other);
  const after = await settlesWithin(running.then((v) => ({ v }), (error) => ({ error })), 0);
  assert.ok(!after.settled || after.value.error === undefined, `the waiter did not reject while the store was locked (${after.value?.error?.message}); the lock was held ${releasedAt - lockedAt} ms`);
  assert.ok(met, `set-up: a look during the wait met the lock (held ${releasedAt - lockedAt} ms)`);
  assert.equal(after.settled, false, 'the waiter is still waiting after the lock is let go');

  const id = await db.put({ bot: 'kb', wake: true });
  assert.deepEqual(await within(running, 10_000, 'the waiter to wake for the notice'), { code: 2, stderr: `${hintText('kb', 1)}\n` }, 'the hint for the wake-on notice');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed for chat 1');
  assert.equal(db.stateOf(id), 'unread');
});

// Interface, new behaviour 2, at the last look: the waiter resolves
// { code: 0, stderr: '' }: no renewal, no hint, nothing claimed, nothing read.
// pollMs is far longer than the lifetime, so the look at the lifetime end is
// the only look that meets the lock.
test('a write lock held across the last look: a home chat\'s waiter resolves { code: 0, stderr: "" }, not the renewal, and does not reject', T, async (t) => {
  const { ctx, db, srv, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  await srv.end();
  const other = otherConnection(ctx);
  holdClock(t);
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 600 }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'armed');
  other.lock(); // held until the waiter ends

  const value = await endsIn(t, running, 450);
  other.release();
  assert.deepEqual(value, { code: 0, stderr: '' }, 'no renewal when the last look meets the lock');
  assert.deepEqual(db.announced(), [], 'nothing claimed');
});

// Interface, new behaviour 2: "Any other error still rejects as today." An
// isAlive that throws a plain Error (no SQLite errcode) inside a look: the
// waiter rejects with that same error, during the wait and at the last look.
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
  const { ctx, srv, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  const { boom, isAlive, calls } = throwingAt(2); // the first poll after the look at once
  const running = waiter('chat-1', W1, { pollMs: 50, isAlive }); // the default lifetime
  await assert.rejects(within(running, 10_000, 'the waiter to settle'), (error) => error === boom, 'rejects with isAlive\'s own error');
  assert.equal(calls(), 2, 'it rejected at the look that threw, with no look after it');
});

test('an error other than a locked store at the last look still makes the waiter reject with that error', T, async (t) => {
  const { ctx, db, srv, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  const { boom, isAlive, calls } = throwingAt(2); // with no poll before the end, look 2 is the last look
  await srv.end();
  holdClock(t);
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 600, isAlive }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'armed');
  assert.equal(calls(), 1, 'set-up: one look at once');
  await assert.rejects(endsIn(t, running, 450), (error) => error === boom, 'rejects with isAlive\'s own error, not { code: 0 } or the renewal');
  assert.equal(calls(), 2, 'the error came at the last look');
  assert.deepEqual(db.announced(), [], 'nothing claimed');
});

test('a write lock held across the last look: a wake-on notice stored before it gets no hint, is not claimed and stays unread; the waiter resolves { code: 0, stderr: "" }', T, async (t) => {
  const { ctx, db, srv, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  await srv.end();
  const other = otherConnection(ctx);
  holdClock(t);
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 600 }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'armed');
  const id = await db.put({ bot: 'kb', wake: true }); // due at the last look, with no poll before it
  other.lock(); // held until the waiter ends

  const value = await endsIn(t, running, 450);
  other.release();
  assert.deepEqual(value, { code: 0, stderr: '' }, 'no hint and no renewal when the last look meets the lock');
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assert.equal(db.stateOf(id), 'unread', 'nothing read');
});
