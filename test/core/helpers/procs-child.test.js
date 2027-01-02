// Tests for a child started through scratch(t) (procs.js): a request waits for
// its reply, and waitMessage for the message it names, with no timer at all.
// Only the child ends such a wait: by its reply or message, or by its exit,
// at which every request and every wait for a message still pending rejects,
// with the child's exit code or signal and its standard error. A child that
// is gone leaves no timer behind. Written from the requirement and the public
// interface (2027-01-02).
//
// Reading taken: "no timer" is checked two ways. No setTimeout is called for
// a wait, and with this process's timers on a clock of the test's own, a wait
// is still pending after that clock has moved a whole day. "At once" is
// checked without a clock: once child.exited has resolved, a few turns of the
// event loop later, each wait has ended. So a helper that leaves a wait
// pending fails on an assertion, and never hangs the test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { scratch } from './procs.js';

// A hang-safety bound for each test, never a verdict.
const T = { timeout: 30_000 };
const DAY_MS = 24 * 60 * 60 * 1000;

// Kept before any test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const turns = async (n = 4) => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => realSetImmediate(resolve));
};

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
  // The open child answers only 'open': these two wait until it exits.
  const first = watch(child.request('never'));
  const second = watch(child.request('never'));
  assert.equal(setSpy.mock.calls.length, 0, 'no request sets a timer: only its reply or the child\'s exit ends its wait');
  setSpy.mock.restore();

  assert.equal(child.kill('SIGKILL'), true);
  await child.exited;
  await turns();
  for (const [name, w] of [['first', first], ['second', second]]) {
    assert.equal(w.settled, true, `the ${name} request has ended once the child has exited`);
    assert.equal(w.ok, false, `the ${name} request rejects when the child exits`);
    assert.match(w.error.message, /child exited/, `the ${name} request says that the child exited`);
    assert.match(w.error.message, /signal SIGKILL/, `the ${name} request names how the child ended`);
  }
});

test('no timer ends a wait: after a whole day on the test\'s clock a request and a wait for a message still wait, and the child still answers', T, async (t) => {
  const s = scratch(t, 'child-wait-');
  const child = await s.openChild();
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const reply = watch(child.request('never'));
  const message = watch(child.waitMessage('never'));
  t.mock.timers.tick(DAY_MS);
  await turns();
  assert.equal(reply.settled, false, `the request still waits after a day (${reply.error?.message})`);
  assert.equal(message.settled, false, `the wait for a message still waits after a day (${message.error?.message})`);

  const opened = await child.request('open', { file: path.join(s.dir, 'store.db') });
  assert.equal(opened.ok, true, `the child still answers: ${JSON.stringify(opened.error)}`);
  assert.equal(opened.mode, 'wal');

  assert.equal(child.kill('SIGKILL'), true);
  await child.exited;
  await turns();
  assert.equal(reply.settled, true, 'the request has ended once the child has exited');
  assert.equal(message.settled, true, 'the wait for a message has ended once the child has exited');
  assert.equal(reply.ok, false, 'the request rejects once the child has exited');
  assert.match(reply.error.message, /child exited/);
  assert.equal(message.ok, false, 'the wait for a message rejects once the child has exited');
  assert.match(message.error.message, /child exited/);
});

test('a child that exits rejects its pending waits for a message at once, with its exit code and its standard error; a wait or request after that rejects too', T, async (t) => {
  const s = scratch(t, 'child-crash-');
  const child = await s.openChild();
  const first = watch(child.waitMessage('never'));
  const second = watch(child.waitMessage('armed'));
  // The open child reads m.cmd of every message: a null message makes it
  // throw, so it writes the error to its standard error and exits with code 1.
  child.send(null);
  await child.exited;
  await turns();
  for (const [name, w] of [['first', first], ['second', second]]) {
    assert.equal(w.settled, true, `the ${name} wait for a message has ended once the child has exited`);
    assert.equal(w.ok, false, `the ${name} wait for a message rejects`);
    assert.match(w.error.message, /child exited \(code 1, signal null\)/, `the ${name} wait names the exit code`);
    assert.match(w.error.message, /TypeError/, `the ${name} wait carries the child's standard error`);
  }
  const laterWait = watch(child.waitMessage('later'));
  const laterRequest = watch(child.request('open', { file: path.join(s.dir, 'late.db') }));
  await turns();
  for (const [name, w] of [['a wait for a message after the exit', laterWait], ['a request after the exit', laterRequest]]) {
    assert.equal(w.settled, true, `${name} ends at once`);
    assert.equal(w.ok, false, `${name} rejects`);
    assert.match(w.error.message, /child exited \(code 1, signal null\)[\s\S]*TypeError/, `${name} names the exit and the standard error`);
  }
});
