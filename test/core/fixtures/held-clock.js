// One clock for a test that runs whole mailrooms and tool servers (used by
// address-change.test.js and address-change-harnesses.test.js). Date,
// setTimeout, setInterval and performance.now of this process move only when
// the test moves them (Node's mock timers), and so does the promise sleep that
// a module imports by name from node:timers/promises. No real time passes on
// purpose, so the load on a machine decides nothing. Each wait is a number of
// milliseconds of this clock, moved one at a time with a few event-loop turns
// after each. One that runs out is an assertion, so code that does not do what
// a test waits for fails, and does not hang.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';

// The real setImmediate, kept before any test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const TURNS = 4;

// Holds the clock of test t, from `now` on; put back when the test ends. Call
// it before anything under test starts, and after the test's scratch(): what
// scratch cleans up first may then still move the clock.
export function heldClock(t, now) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
  syncBuiltinESMExports();
  t.mock.method(performance, 'now', () => Date.now());
  t.after(() => {
    t.mock.timers.reset();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const settle = async () => {
    for (let i = 0; i < TURNS; i += 1) await turn();
  };
  // Runs what is due at this instant, without moving the clock.
  const runDue = async () => {
    t.mock.timers.tick(0);
    await settle();
  };
  const advance = async (ms) => {
    for (let i = 0; i < ms; i += 1) {
      t.mock.timers.tick(1);
      await settle();
    }
  };
  // Moves the clock until done() holds, by limitMs at most.
  const until = async (done, what, limitMs = 5000) => {
    await settle();
    for (let i = 0; i < limitMs && !done(); i += 1) await advance(1);
    assert.ok(done(), `${what}: not within ${limitMs} ms of the test's clock`);
  };
  // The result of a promise that may wait on this clock.
  const finish = async (promise, what, limitMs = 60_000) => {
    let settled = false;
    const result = Promise.resolve(promise);
    const mark = () => { settled = true; };
    result.then(mark, mark);
    await until(() => settled, what, limitMs);
    return result;
  };
  return { runDue, advance, until, finish };
}

// Counts the reads of `file` from now on. Each standby round of a mailroom
// reads config.json, so the count proves that rounds ran.
export function countReads(t, file) {
  const read = fs.readFileSync;
  let n = 0;
  t.mock.method(fs, 'readFileSync', (name, ...rest) => {
    if (name === file) n += 1;
    return read(name, ...rest);
  });
  return () => n;
}
