// Tests for a child started through scratch(t) (procs.js) that exits while
// requests to it wait for their reply: each of them rejects, and the timer
// that bounds its wait is cleared when the child exits, so a child that is
// gone leaves no timer behind. Written from the requirement and the public
// interface (2027-01-01).
//
// Reading taken: each request bounds its wait with one setTimeout of its
// timeoutMs, and the helper clears it with clearTimeout; the test follows
// both on this process's globals.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scratch } from './procs.js';

// Kept before the test puts its spies in place.
const realClearTimeout = clearTimeout;

// A hang-safety bound for each test, never a verdict.
const T = { timeout: 30_000 };
// The requests' own bound: far beyond any run of this test, so only the
// child's exit can end their wait.
const LONG_MS = 120_000;

function watch(promise) {
  const w = { settled: false, ok: undefined, value: undefined, error: undefined };
  w.done = Promise.resolve(promise).then(
    (value) => Object.assign(w, { settled: true, ok: true, value }),
    (error) => Object.assign(w, { settled: true, ok: false, error }),
  );
  return w;
}

test('a child that exits rejects its pending requests and clears their timers', T, async (t) => {
  const s = scratch(t, 'child-exit-');
  const child = await s.openChild();
  const setSpy = t.mock.method(globalThis, 'setTimeout');
  const clearSpy = t.mock.method(globalThis, 'clearTimeout');
  let timers = [];
  try {
    // The open child answers only 'open': these two wait until it exits.
    const first = watch(child.request('never', {}, { timeoutMs: LONG_MS }));
    const second = watch(child.request('never', {}, { timeoutMs: LONG_MS }));
    timers = setSpy.mock.calls.filter((c) => c.arguments[1] === LONG_MS).map((c) => c.result);
    assert.equal(timers.length, 2, 'set-up: each request has a timer of its timeoutMs');

    assert.equal(child.kill('SIGKILL'), true);
    await Promise.all([first.done, second.done]);
    for (const [name, w] of [['first', first], ['second', second]]) {
      assert.equal(w.ok, false, `the ${name} request rejects when the child exits`);
      assert.match(w.error.message, /child exited/, `the ${name} request says that the child exited`);
    }
    const cleared = new Set(clearSpy.mock.calls.map((c) => c.arguments[0]));
    timers.forEach((timer, i) => {
      assert.equal(cleared.has(timer), true, `the timer of request ${i + 1} is cleared when the child exits`);
    });
  } finally {
    // A timer left behind would keep this process alive for LONG_MS.
    for (const timer of timers) realClearTimeout(timer);
  }
});
