// Tests for the lease clock helpers of procs.js: holdLeaseClock(t),
// moveLeaseClock(t, ms, onStep, { waiting }) and
// keepsLease(t, store, lease, takeoverMs, { waiting }). The move runs on the
// mock clock and on event-loop turns only: no real timer and no real time.
// After each 10 ms tick it kicks each waiting mailroom, lets what that started
// run, then awaits onStep. keepsLease reads the stored lease after each step
// and ages the heartbeat on the test's own clock. Written from the
// requirement and the public interface, before the code (2027-01-01).
//
// Where a broken move would hang on a held setTimeout, the test lets a fixed
// number of event-loop turns go by and then asserts that it ended, so the
// fault shows as a failed assertion.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { holdLeaseClock, moveLeaseClock, keepsLease, scratch } from './procs.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';

// Captured before any test can mock timers.
const realSetImmediate = globalThis.setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const turns = async (n) => {
  for (let i = 0; i < n; i++) await turn();
};

// A hang-safety bound for each test, never a verdict.
const T = { timeout: 60_000 };
// Event-loop turns a move of up to 60 steps may take; far more than it needs.
const BUDGET = 50_000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function watch(promise) {
  const w = { settled: false, ok: undefined, value: undefined, error: undefined };
  w.done = Promise.resolve(promise).then(
    (value) => Object.assign(w, { settled: true, ok: true, value }),
    (error) => Object.assign(w, { settled: true, ok: false, error }),
  );
  return w;
}

async function turnsUntil(done, limit = BUDGET) {
  for (let i = 0; i < limit && !done(); i++) await turn();
  return done();
}

// Lets turns go by until the promise settled; asserts that it did, so a move
// that waits on a real or held timer fails here instead of hanging.
async function within(promise, what, limit = BUDGET) {
  const w = watch(promise);
  await turnsUntil(() => w.settled, limit);
  assert.equal(w.settled, true, `${what} ended within ${limit} event-loop turns, with setTimeout held and nobody moving it`);
  return w;
}

// holdLeaseClock plus setTimeout on the mock clock too: anything that sleeps
// on a real timer then never wakes.
function holdAllTimers(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
}

// A real store in a scratch folder, closed when the test ends.
function leaseStore(t, prefix) {
  const s = scratch(t, prefix);
  const file = path.join(s.dir, 'lease.db');
  const store = openStore(file);
  s.onCleanup(() => store.close());
  return { s, file, store };
}

function takeLease(s, store, options) {
  const lease = new Lease(store, options);
  assert.equal(lease.tryAcquire(), true, 'set-up: the lease is taken');
  s.onCleanup(() => lease.release());
  return lease;
}

// ------------------------------------------------------------ moveLeaseClock

test('moveLeaseClock steps by 10 ms up to the largest multiple of 10 not above ms; Date.now() moves by exactly 10 per step', T, async (t) => {
  holdLeaseClock(t);
  const start = Date.now();
  const seen = [];
  await moveLeaseClock(t, 35, (passed) => {
    seen.push([passed, Date.now() - start]);
  });
  assert.deepEqual(seen, [[10, 10], [20, 20], [30, 30]]);
  assert.equal(Date.now() - start, 30, 'no move past the last step');

  const none = [];
  await moveLeaseClock(t, 9, (passed) => none.push(passed));
  assert.deepEqual(none, [], 'under 10 ms: no step');
  assert.equal(Date.now() - start, 30);

  await moveLeaseClock(t, 20); // onStep may be left out
  assert.equal(Date.now() - start, 50);
});

test('a mock setInterval callback due at a step has run before that step\'s onStep', T, async (t) => {
  holdLeaseClock(t);
  const start = Date.now();
  const fired = [];
  const seen = [];
  const handle = setInterval(() => fired.push(Date.now() - start), 20);
  try {
    await moveLeaseClock(t, 50, (passed) => {
      seen.push([passed, [...fired]]);
    });
  } finally {
    clearInterval(handle);
  }
  assert.deepEqual(seen, [[10, []], [20, [20]], [30, [20]], [40, [20, 40]], [50, [20, 40]]]);
});

test('each waiting mailroom is kicked once per step, in order, after the tick and before onStep', T, async (t) => {
  holdLeaseClock(t);
  const start = Date.now();
  const log = [];
  const room = (name) => ({
    name,
    kick() {
      log.push([`kick ${this.name}`, Date.now() - start]);
    },
  });
  await moveLeaseClock(t, 30, (passed) => {
    log.push(['step', passed]);
  }, { waiting: [room('a'), room('b')] });
  assert.deepEqual(log, [
    ['kick a', 10], ['kick b', 10], ['step', 10],
    ['kick a', 20], ['kick b', 20], ['step', 20],
    ['kick a', 30], ['kick b', 30], ['step', 30],
  ]);
});

test('the work a kick starts with promise turns, and with one event-loop turn, has run before onStep', T, async (t) => {
  holdLeaseClock(t);
  const start = Date.now();
  // As a mailroom on standby does on kick(): a wait resolves, and the loop
  // goes on over a few promise turns.
  const chained = {
    done: [],
    kick() {
      const wake = deferred();
      wake.promise
        .then(() => 1)
        .then((x) => x + 1)
        .then((x) => x + 1)
        .then(() => this.done.push(Date.now() - start));
      wake.resolve();
    },
  };
  // Work that goes through one setImmediate before its promise turns.
  const hopped = {
    done: [],
    kick() {
      realSetImmediate(() => {
        Promise.resolve()
          .then(() => null)
          .then(() => this.done.push(Date.now() - start));
      });
    },
  };
  const seen = [];
  await moveLeaseClock(t, 30, (passed) => {
    seen.push([passed, [...chained.done], [...hopped.done]]);
  }, { waiting: [chained, hopped] });
  assert.deepEqual(seen, [
    [10, [10], [10]],
    [20, [10, 20], [10, 20]],
    [30, [10, 20, 30], [10, 20, 30]],
  ]);
});

test('an async onStep is awaited before the next tick', T, async (t) => {
  holdAllTimers(t);
  const start = Date.now();
  const gate = deferred();
  const seen = [];
  const w = watch(moveLeaseClock(t, 30, (passed) => {
    seen.push([passed, Date.now() - start]);
    if (passed === 10) return gate.promise;
    return undefined;
  }));
  await turnsUntil(() => seen.length >= 1);
  assert.deepEqual(seen, [[10, 10]], 'onStep(10) was called, on event-loop turns alone');
  await turns(5000);
  assert.deepEqual(seen, [[10, 10]], 'no next step while onStep(10) is pending');
  assert.equal(Date.now() - start, 10, 'the clock did not move on while onStep(10) is pending');
  assert.equal(w.settled, false);
  gate.resolve();
  await turnsUntil(() => w.settled);
  assert.equal(w.settled, true, 'the move ended once onStep(10) resolved');
  assert.equal(w.ok, true, `the move resolved: ${w.error}`);
  assert.deepEqual(seen, [[10, 10], [20, 20], [30, 30]]);
});

test('a throwing onStep stops the move at that step and rejects with the error', T, async (t) => {
  holdLeaseClock(t);
  const start = Date.now();
  const boom = new Error('step 20 failed');
  const seen = [];
  await assert.rejects(moveLeaseClock(t, 50, (passed) => {
    seen.push(passed);
    if (passed === 20) throw boom;
  }), (error) => error === boom);
  assert.deepEqual(seen, [10, 20]);
  assert.equal(Date.now() - start, 20, 'no tick after the failed step');
});

test('an async onStep that rejects stops the move at that step and rejects with the error', T, async (t) => {
  holdAllTimers(t);
  const start = Date.now();
  const boom = new Error('async step 20 failed');
  const seen = [];
  const w = await within(moveLeaseClock(t, 50, async (passed) => {
    seen.push(passed);
    await turn();
    if (passed === 20) throw boom;
  }), 'the move');
  assert.equal(w.ok, false, 'the move rejected');
  assert.equal(w.error, boom, 'with the error itself');
  await turns(2000);
  assert.deepEqual(seen, [10, 20], 'no step after the failed one');
  assert.equal(Date.now() - start, 20, 'no tick after the failed step');
});

test('moveLeaseClock needs no real timer: it completes while setTimeout is on the mock clock too and nobody ticks it', T, async (t) => {
  holdAllTimers(t);
  const start = Date.now();
  let kicks = 0;
  const seen = [];
  const w = await within(moveLeaseClock(t, 40, (passed) => {
    seen.push([passed, Date.now() - start, kicks]);
  }, { waiting: [{ kick() { kicks += 1; } }] }), 'moveLeaseClock');
  assert.equal(w.ok, true, `the move resolved: ${w.error}`);
  assert.deepEqual(seen, [[10, 10, 1], [20, 20, 2], [30, 30, 3], [40, 40, 4]]);
});

// ------------------------------------------------------------ keepsLease

test('keepsLease: a lease that renews every 50 ms keeps it over twice takeoverMs (300 ms) and resolves', T, async (t) => {
  holdLeaseClock(t);
  const { s, store } = leaseStore(t, 'keeps-renews-');
  const lease = takeLease(s, store, { holder: 'keeper', takeoverMs: 300, renewMs: 50 });
  const start = Date.now();
  await keepsLease(t, store, lease, 300);
  assert.equal(Date.now() - start, 600, 'the clock moved over twice takeoverMs');
  assert.equal(lease.held, true);
});

test('keepsLease needs no real timer: with setTimeout held too, the renewing lease still resolves', T, async (t) => {
  holdAllTimers(t);
  const { s, store } = leaseStore(t, 'keeps-no-timer-');
  const lease = takeLease(s, store, { holder: 'keeper', takeoverMs: 300, renewMs: 50 });
  const start = Date.now();
  const w = await within(keepsLease(t, store, lease, 300), 'keepsLease');
  assert.equal(w.ok, true, `keepsLease resolved: ${w.error?.message}`);
  assert.equal(Date.now() - start, 600);
});

test('keepsLease: a lease that never renews in the window rejects at 300 ms with a heartbeat 300 ms old', T, async (t) => {
  holdLeaseClock(t);
  const { s, store } = leaseStore(t, 'keeps-quiet-');
  const lease = takeLease(s, store, { holder: 'quiet', takeoverMs: 300, renewMs: 60_000 });
  const start = Date.now();
  await assert.rejects(keepsLease(t, store, lease, 300), {
    message: "after 300 ms the lease's heartbeat is 300 ms old, not younger than takeoverMs (300 ms): its holder did not renew in time",
  });
  assert.equal(Date.now() - start, 300, 'the move stopped at that step');
});

test('keepsLease: a waiting mailroom whose kick takes the lease makes it reject with the generation message at the first step', T, async (t) => {
  holdLeaseClock(t);
  const { s, file, store } = leaseStore(t, 'keeps-stolen-');
  const lease = takeLease(s, store, { holder: 'keeper', takeoverMs: 300, renewMs: 50 });
  const thief = openStore(file); // its own connection
  s.onCleanup(() => thief.close());
  const before = lease.generation;
  let kicks = 0;
  const other = {
    kick() {
      kicks += 1;
      if (kicks === 1) thief.db.prepare('UPDATE lease SET generation = generation + 1 WHERE one = 1').run();
    },
  };
  await assert.rejects(keepsLease(t, store, lease, 300, { waiting: [other] }), {
    message: `after 10 ms the lease has generation ${before + 1}, not ${before}: its holder lost it`,
  });
  assert.equal(kicks, 1, 'kicked once, at the first step');
});

test('keepsLease with only setInterval held (Date real) rejects and names holdLeaseClock', T, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { s, store } = leaseStore(t, 'keeps-date-real-');
  const lease = takeLease(s, store, { holder: 'keeper', takeoverMs: 300, renewMs: 50 });
  await assert.rejects(keepsLease(t, store, lease, 300), /holdLeaseClock/);
});

test('keepsLease with a Date.now that stands still (not the held clock) rejects and names holdLeaseClock', T, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const frozen = Date.now();
  t.mock.method(Date, 'now', () => frozen);
  const { s, store } = leaseStore(t, 'keeps-date-frozen-');
  const lease = takeLease(s, store, { holder: 'keeper', takeoverMs: 300, renewMs: 50 });
  await assert.rejects(keepsLease(t, store, lease, 300), /holdLeaseClock/);
});
