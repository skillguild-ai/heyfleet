// Tests for waitFor(fn, { timeoutMs, intervalMs, what, now, pause }) in
// procs.js. Its bound is only a hang-safety limit: it ends a wait only when
// more than timeoutMs has passed on now() AND fn was called at least
// Math.ceil(timeoutMs / intervalMs) times, so a busy, frozen or jumping clock
// cannot end a wait early. Written from the requirement and the public
// interface, before the code (2027-01-01).
//
// Time is driven by an injected now and pause, by mocking the clocks, or by
// Node's mock timers; no real timer decides a result. Tests that inject now
// also freeze performance.now and Date.now, so a waitFor that ignores the
// injected now never times out and fails an assertion instead of passing by
// luck.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { waitFor } from './procs.js';

// Captured before any test can mock timers.
const realSetImmediate = globalThis.setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const turns = async (n) => {
  for (let i = 0; i < n; i++) await turn();
};

// A hang-safety bound for each test, never a verdict.
const T = { timeout: 60_000 };

// A pause that records its argument and yields one real event-loop turn, so
// a loop of polls never starves the event loop and no real time passes.
function recordingPause() {
  const args = [];
  return {
    args,
    pause(ms) {
      args.push(ms);
      return turn();
    },
  };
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

// Follows a promise without leaving a rejection unhandled.
function watch(promise) {
  const w = { settled: false, ok: undefined, value: undefined, error: undefined };
  w.done = Promise.resolve(promise).then(
    (value) => Object.assign(w, { settled: true, ok: true, value }),
    (error) => Object.assign(w, { settled: true, ok: false, error }),
  );
  return w;
}

// Lets event-loop turns go by until the promise settled, at most `limit`
// turns: a broken waitFor that would hang shows as a failed assertion.
async function within(promise, limit = 20_000) {
  const w = watch(promise);
  for (let i = 0; i < limit && !w.settled; i++) await turn();
  assert.equal(w.settled, true, `waitFor ended within ${limit} event-loop turns (a real sleep, or an injected pause or now that is not used, shows here)`);
  return w;
}

// Freezes the wall clocks a waitFor must not use (restored when the test ends).
function freezeWallClocks(t) {
  const perf = performance.now();
  const date = Date.now();
  t.mock.method(performance, 'now', () => perf);
  t.mock.method(Date, 'now', () => date);
}

// fn that counts its calls and gives up loudly after `cap` calls, so a wait
// that should have ended never loops for ever.
function counted(result, cap) {
  const f = () => {
    f.calls += 1;
    if (f.calls > cap) throw new Error(`still polling after ${cap} calls`);
    return result(f.calls);
  };
  f.calls = 0;
  return f;
}

test('returns the first truthy value, stops calling, and awaits pause(intervalMs) between two calls', T, async (t) => {
  freezeWallClocks(t);
  const { args, pause } = recordingPause();
  const values = [0, '', null, 'found', 'later'];
  const fn = counted((n) => values[n - 1], 10);
  const w = await within(waitFor(fn, { intervalMs: 35, now: () => 0, pause }));
  assert.equal(w.ok, true, `waitFor resolved: ${w.error}`);
  assert.equal(w.value, 'found');
  assert.equal(fn.calls, 4, 'no call after the first truthy value');
  assert.deepEqual(args, [35, 35, 35], 'the injected pause, with intervalMs, between each two calls');
});

test('an async fn: resolves with the first truthy value it resolves to', T, async (t) => {
  freezeWallClocks(t);
  const { pause } = recordingPause();
  const found = { id: 'row-1' };
  let calls = 0;
  const w = await within(waitFor(async () => (++calls === 3 ? found : undefined), { now: () => 0, pause }));
  assert.equal(w.ok, true, `waitFor resolved: ${w.error}`);
  assert.equal(w.value, found, 'the value itself');
  assert.equal(calls, 3);
});

test('the next call waits until the pause has resolved', T, async (t) => {
  freezeWallClocks(t);
  const gates = [];
  const pause = () => {
    const gate = deferred();
    gates.push(gate);
    return gate.promise;
  };
  const fn = counted((n) => (n === 3 ? 'third' : false), 10);
  const w = watch(waitFor(fn, { now: () => 0, pause }));
  await turns(50);
  assert.equal(gates.length, 1, 'after the first falsy result, waitFor awaits the injected pause');
  assert.equal(fn.calls, 1, 'no second call while the pause is held');
  gates[0].resolve();
  await turns(50);
  assert.equal(fn.calls, 2, 'the second call once the pause resolved');
  assert.equal(gates.length, 2);
  gates[1].resolve();
  await turns(50);
  assert.equal(w.settled, true);
  assert.deepEqual({ ok: w.ok, value: w.value }, { ok: true, value: 'third' });
});

test("the default pause sleeps intervalMs on this process's setTimeout, looked up at the call, so mock timers hold it", T, async (t) => {
  freezeWallClocks(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // An interval no real timer reaches while the test runs: only the mock
  // clock can end this pause.
  const fn = counted((n) => (n === 2 ? 'second' : false), 5);
  const w = watch(waitFor(fn, { intervalMs: 30_000, now: () => 0 }));
  await turns(50);
  assert.equal(fn.calls, 1, 'no second call before the mock clock moves');
  t.mock.timers.tick(29_999);
  await turns(50);
  assert.equal(fn.calls, 1, 'no second call before intervalMs has passed on the mock clock');
  t.mock.timers.tick(1);
  for (let i = 0; i < 20_000 && !w.settled; i++) await turn();
  assert.equal(fn.calls, 2, 'the second call once intervalMs has passed on the mock clock');
  assert.deepEqual({ settled: w.settled, ok: w.ok, value: w.value }, { settled: true, ok: true, value: 'second' });
});

test('a performance.now that jumps 5000 ms per call and a Date.now that jumps do not end the wait', T, async (t) => {
  // The default now is the monotonic clock; hold it still so no real time
  // can decide this test.
  const frozen = process.hrtime.bigint();
  const hr = t.mock.method(process.hrtime, 'bigint', () => frozen);
  let perf = performance.now();
  t.mock.method(performance, 'now', () => (perf += 5000));
  let date = Date.now();
  t.mock.method(Date, 'now', () => (date += 5000));
  const { pause } = recordingPause();
  const fn = counted((n) => (n === 6 ? 'sixth' : false), 50);
  try {
    const w = await within(waitFor(fn, { timeoutMs: 1000, intervalMs: 1000, what: 'the probe', pause }));
    assert.equal(w.ok, true, `a jumping performance.now or Date.now must not end the wait: ${w.error?.message}`);
    assert.equal(w.value, 'sixth');
    assert.equal(fn.calls, 6);
  } finally {
    hr.mock.restore();
  }
});

test('the default now is process.hrtime.bigint(): more than timeoutMs on it, with enough polls, ends the wait', T, async (t) => {
  freezeWallClocks(t);
  const base = process.hrtime.bigint();
  let calls = 0;
  // Before and right after the first call the monotonic clock reads base;
  // from the second call on it reads 1001 ms later.
  const hr = t.mock.method(process.hrtime, 'bigint', () => (calls >= 2 ? base + 1_001_000_000n : base));
  const { pause } = recordingPause();
  const fn = () => {
    calls += 1;
    if (calls > 50) throw new Error('still polling after 50 calls');
    return false;
  };
  try {
    const w = await within(waitFor(fn, { timeoutMs: 1000, intervalMs: 1000, what: 'the probe', pause }));
    assert.equal(w.ok, false, 'waitFor rejected');
    assert.equal(w.error.message, 'timed out after 1000 ms waiting for the probe');
    assert.equal(calls, 2, 'it ends after the first falsy result with more than timeoutMs passed on the monotonic clock');
  } finally {
    hr.mock.restore();
  }
});

test('time passed but too few polls: it keeps polling', T, async (t) => {
  freezeWallClocks(t);
  let clock = 0;
  const { pause } = recordingPause();
  // Math.ceil(100 / 20) = 5 polls are needed; from the second call on the
  // clock is far past the bound.
  const fn = counted((n) => {
    if (n >= 2) clock = 1000;
    return n === 5 ? 'fifth' : false;
  }, 50);
  const w = await within(waitFor(fn, { timeoutMs: 100, intervalMs: 20, now: () => clock, pause }));
  assert.equal(w.ok, true, `four polls are too few to end the wait: ${w.error?.message}`);
  assert.equal(w.value, 'fifth');
  assert.equal(fn.calls, 5);
});

test('both conditions hold: it rejects with the exact message after the falsy result of the last poll needed', T, async (t) => {
  freezeWallClocks(t);
  let clock = 0;
  const { pause } = recordingPause();
  const fn = counted((n) => {
    if (n >= 2) clock = 1000;
    return false;
  }, 50);
  const w = await within(waitFor(fn, { timeoutMs: 100, intervalMs: 20, what: 'the flag', now: () => clock, pause }));
  assert.equal(w.ok, false, 'waitFor rejected');
  assert.equal(w.error.message, 'timed out after 100 ms waiting for the flag');
  assert.equal(fn.calls, 5, 'rejected after exactly Math.ceil(100 / 20) = 5 calls');
});

test('enough polls but not enough time: it keeps polling', T, async (t) => {
  freezeWallClocks(t);
  const { pause } = recordingPause();
  const fn = counted((n) => (n === 21 ? 'late' : false), 50);
  const w = await within(waitFor(fn, { timeoutMs: 100, intervalMs: 20, now: () => 0, pause }));
  assert.equal(w.ok, true, `20 polls on a clock that stands still must not end the wait: ${w.error?.message}`);
  assert.equal(w.value, 'late');
  assert.equal(fn.calls, 21);
});

test('exactly timeoutMs passed does not end the wait; more than timeoutMs does', T, async (t) => {
  freezeWallClocks(t);
  let clock = 0;
  const { pause } = recordingPause();
  const fn = counted((n) => {
    if (n >= 2) clock = 100;
    if (n >= 8) clock = 101;
    return false;
  }, 50);
  const w = await within(waitFor(fn, { timeoutMs: 100, intervalMs: 20, now: () => clock, pause }));
  assert.equal(w.ok, false, 'waitFor rejected');
  assert.equal(w.error.message, 'timed out after 100 ms waiting for condition', 'what defaults to condition');
  assert.equal(fn.calls, 8, 'calls 5 to 7 saw exactly 100 ms passed and went on');
});

test('the polls needed are Math.ceil(timeoutMs / intervalMs)', T, async (t) => {
  freezeWallClocks(t);
  let clock = 0;
  const { pause } = recordingPause();
  const fn = counted((n) => {
    if (n >= 2) clock = 1000;
    return false;
  }, 50);
  const w = await within(waitFor(fn, { timeoutMs: 100, intervalMs: 30, what: 'the file', now: () => clock, pause }));
  assert.equal(w.ok, false, 'waitFor rejected');
  assert.equal(w.error.message, 'timed out after 100 ms waiting for the file');
  assert.equal(fn.calls, 4, 'Math.ceil(100 / 30) = 4 calls');
});

test('the defaults: timeoutMs 5000 and intervalMs 20, so 250 polls are needed', T, async (t) => {
  freezeWallClocks(t);
  let clock = 0;
  const { args, pause } = recordingPause();
  const fn = counted((n) => {
    if (n >= 2) clock = 10_000;
    return false;
  }, 260);
  const w = await within(waitFor(fn, { now: () => clock, pause }), 50_000);
  assert.equal(w.ok, false, 'waitFor rejected');
  assert.equal(w.error.message, 'timed out after 5000 ms waiting for condition');
  assert.equal(fn.calls, 250, 'Math.ceil(5000 / 20) = 250 calls');
  assert.ok(args.length > 0 && args.every((ms) => ms === 20), 'each pause gets the default intervalMs 20');
});

test('fn is called at least once, even with timeoutMs 0 and a clock already past it', T, async (t) => {
  freezeWallClocks(t);
  let reads = 0;
  const { pause } = recordingPause();
  const fn = counted(() => 'at once', 5);
  const w = await within(waitFor(fn, { timeoutMs: 0, now: () => (reads++ === 0 ? 0 : 1000), pause }));
  assert.equal(w.ok, true, `waitFor resolved: ${w.error?.message}`);
  assert.equal(w.value, 'at once');
  assert.equal(fn.calls, 1);
});

test('a throw of fn rejects waitFor with that error', T, async (t) => {
  freezeWallClocks(t);
  const { pause } = recordingPause();
  const boom = new Error('fn failed');
  const fn = counted((n) => {
    if (n === 2) throw boom;
    return false;
  }, 10);
  const w = await within(waitFor(fn, { now: () => 0, pause }));
  assert.equal(w.ok, false);
  assert.equal(w.error, boom, 'the error itself');
  assert.equal(fn.calls, 2);
});

test('a rejection of an async fn rejects waitFor with that error', T, async (t) => {
  freezeWallClocks(t);
  const { pause } = recordingPause();
  const boom = new Error('async fn failed');
  let calls = 0;
  const w = await within(waitFor(async () => {
    calls += 1;
    throw boom;
  }, { now: () => 0, pause }));
  assert.equal(w.ok, false);
  assert.equal(w.error, boom, 'the error itself');
  assert.equal(calls, 1);
});
