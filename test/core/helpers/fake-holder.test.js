// Tests for fakeHolder(s, store, handler, { everyMs }) in peers.js: a fake
// mailroom that holds the lease and runs the outbox. As before, with the
// default everyMs it runs runOutbox every everyMs on setInterval while no run
// is going on, errors of a run go to `errors`, and stop() ends it and releases
// the lease. New: kick() starts a run at once (several kicks during a run give
// exactly one more run after it; none after stop()), idle() resolves once no
// run is going on or pending, and everyMs: null sets up no interval at all.
// Written from the requirement and the public interface, before the code
// (2027-01-01).
//
// A handler that returns DEFER leaves its row pending, so each run hands the
// same row over again: the number of handler calls counts the runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fakeHolder } from './peers.js';
import { scratch } from './procs.js';
import { openStore } from '../../../core/store.js';
import { enqueue, DEFER } from '../../../core/outbox.js';

// Captured before any test can mock timers.
const realSetImmediate = globalThis.setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const turns = async (n) => {
  for (let i = 0; i < n; i++) await turn();
};

// A hang-safety bound for each test, never a verdict.
const T = { timeout: 30_000 };
const BUDGET = 20_000;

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

async function within(promise, what, limit = BUDGET) {
  const w = watch(promise);
  await turnsUntil(() => w.settled, limit);
  assert.equal(w.settled, true, `${what} ended within ${limit} event-loop turns, on no timer`);
  return w;
}

// A store in a scratch folder, closed when the test ends (after the holder,
// whose stop is registered later and so runs first).
function holderStore(t, prefix) {
  const s = scratch(t, prefix);
  const store = openStore(path.join(s.dir, 'outbox.db'));
  s.onCleanup(() => store.close());
  return { s, store };
}

// A plain copy: node:sqlite rows have no prototype.
const rowOf = (store, id) => ({ ...store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(id) });

// A handler that records the rows it gets and answers { status: 'handled' }.
function recorder() {
  const seen = [];
  const handler = async (row) => {
    seen.push(row.requestId);
    return { status: 'handled' };
  };
  return { seen, handler };
}

test('everyMs: null sets up no interval: ticking the mock setInterval runs nothing', T, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { s, store } = holderStore(t, 'holder-null-');
  const id = enqueue(store, { kind: 'job', payload: { n: 1 } });
  const { seen, handler } = recorder();
  // Every setInterval the holder sets up (the lease's renewal among them)
  // must have a real period: one with none would fire without end on a tick.
  const mocked = globalThis.setInterval;
  const delays = [];
  globalThis.setInterval = function (fn, ms, ...rest) {
    delays.push(ms);
    return mocked.call(this, fn, ms, ...rest);
  };
  let h;
  try {
    h = fakeHolder(s, store, handler, { everyMs: null });
  } finally {
    globalThis.setInterval = mocked;
  }
  for (const ms of delays) assert.ok(Number.isFinite(ms) && ms > 0, `no interval without a period (got ${ms})`);
  t.mock.timers.tick(120_000);
  await turns(200);
  assert.deepEqual(seen, [], 'no run without a kick');
  assert.equal(rowOf(store, id).status, 'pending');
  assert.deepEqual(h.errors, []);
});

test('kick() starts a run and idle() resolves once it is done: an outbox row is handled', T, async (t) => {
  const { s, store } = holderStore(t, 'holder-kick-');
  const id = enqueue(store, { kind: 'job', payload: { n: 2 } });
  const { seen, handler } = recorder();
  const h = fakeHolder(s, store, handler, { everyMs: null });
  h.kick();
  const w = await within(h.idle(), 'idle()');
  assert.equal(w.ok, true, `idle() resolved: ${w.error}`);
  assert.deepEqual(seen, [id]);
  assert.deepEqual(rowOf(store, id), { status: 'done', result: JSON.stringify({ status: 'handled' }) });
  assert.deepEqual(h.errors, []);
});

test('idle() resolves at once when no run was ever started', T, async (t) => {
  const { s, store } = holderStore(t, 'holder-idle-');
  const h = fakeHolder(s, store, recorder().handler, { everyMs: null });
  const w = await within(h.idle(), 'idle()');
  assert.equal(w.ok, true, `idle() resolved: ${w.error}`);
});

test('several kicks during a run give exactly one more run after it, and idle() waits for both', T, async (t) => {
  const { s, store } = holderStore(t, 'holder-coalesce-');
  const id = enqueue(store, { kind: 'job', payload: { n: 3 } });
  const gate = deferred();
  const handed = [];
  const h = fakeHolder(s, store, async (row) => {
    handed.push(row.requestId);
    if (handed.length === 1) await gate.promise;
    // One event-loop turn per run, so runs that never end cannot starve the
    // test's own turns: they show as a failed assertion, not a hang.
    else await turn();
    return DEFER; // the row stays pending: each run hands it over again
  }, { everyMs: null });

  h.kick();
  await turnsUntil(() => handed.length === 1);
  assert.equal(handed.length, 1, 'set-up: the first run got the row and is held');
  h.kick();
  h.kick();
  h.kick();
  const idle = watch(h.idle());
  await turns(500);
  assert.equal(handed.length, 1, 'no second run while the first goes on');
  assert.equal(idle.settled, false, 'idle() waits for the run that goes on');

  gate.resolve();
  await turnsUntil(() => idle.settled);
  assert.equal(idle.settled, true, 'idle() resolved after the runs');
  assert.equal(idle.ok, true, `idle() resolved: ${idle.error}`);
  assert.deepEqual(handed, [id, id], 'exactly one more run after the one that went on');
  await turns(500);
  assert.equal(handed.length, 2, 'and no further run');

  h.kick();
  const again = await within(h.idle(), 'idle() after a new kick');
  assert.equal(again.ok, true);
  assert.equal(handed.length, 3, 'a kick after idle starts a new run');
  assert.deepEqual(h.errors, []);
});

test('after stop(), kick() does nothing: no run, no error, and idle() resolves', T, async (t) => {
  const { s, store } = holderStore(t, 'holder-stopped-');
  const id = enqueue(store, { kind: 'job', payload: { n: 4 } });
  const { seen, handler } = recorder();
  const h = fakeHolder(s, store, handler, { everyMs: null });
  h.stop();
  assert.equal(h.lease.held, false, 'stop() released the lease');
  h.kick();
  const w = await within(h.idle(), 'idle()');
  assert.equal(w.ok, true, `idle() resolved: ${w.error}`);
  await turns(200);
  assert.deepEqual(seen, []);
  assert.deepEqual(h.errors, [], 'no run on the released lease (it would fail with a lost lease)');
  assert.equal(rowOf(store, id).status, 'pending');
});

test('the error of a run started by kick() goes to errors, and idle() still resolves', T, async (t) => {
  const { s, store } = holderStore(t, 'holder-error-');
  enqueue(store, { kind: 'job', payload: { n: 5 } });
  const boom = new Error('handler failed');
  const h = fakeHolder(s, store, async () => {
    throw boom;
  }, { everyMs: null });
  h.kick();
  const w = await within(h.idle(), 'idle()');
  assert.equal(w.ok, true, `idle() resolved: ${w.error}`);
  assert.deepEqual(h.errors, [boom]);
});

test('kick() works with the default interval too, without a tick', T, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { s, store } = holderStore(t, 'holder-kick-default-');
  const id = enqueue(store, { kind: 'job', payload: { n: 6 } });
  const { seen, handler } = recorder();
  const h = fakeHolder(s, store, handler);
  h.kick();
  const w = await within(h.idle(), 'idle()');
  assert.equal(w.ok, true, `idle() resolved: ${w.error}`);
  assert.deepEqual(seen, [id]);
});

test('as before: the default everyMs (20) runs the outbox on the mock setInterval', T, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { s, store } = holderStore(t, 'holder-default-');
  const id = enqueue(store, { kind: 'job', payload: { n: 7 } });
  const { seen, handler } = recorder();
  const h = fakeHolder(s, store, handler);
  t.mock.timers.tick(19);
  await turns(200);
  assert.deepEqual(seen, [], 'nothing before the first period');
  t.mock.timers.tick(1);
  await turnsUntil(() => rowOf(store, id).status === 'done');
  assert.deepEqual(seen, [id]);
  assert.deepEqual(rowOf(store, id), { status: 'done', result: JSON.stringify({ status: 'handled' }) });
  assert.deepEqual(h.errors, []);
});

test('as before: a given everyMs sets the period of the interval', T, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { s, store } = holderStore(t, 'holder-every-');
  const id = enqueue(store, { kind: 'job', payload: { n: 8 } });
  const { seen, handler } = recorder();
  fakeHolder(s, store, handler, { everyMs: 50 });
  t.mock.timers.tick(49);
  await turns(200);
  assert.deepEqual(seen, []);
  t.mock.timers.tick(1);
  await turnsUntil(() => seen.length === 1);
  assert.deepEqual(seen, [id]);
});

test('as before: the holder takes the lease as test-holder, and stop() releases it', T, async (t) => {
  const { s, store } = holderStore(t, 'holder-lease-');
  const h = fakeHolder(s, store, recorder().handler, { everyMs: null });
  assert.equal(h.lease.held, true);
  assert.equal(store.db.prepare('SELECT holder FROM lease WHERE one = 1').get().holder, 'test-holder');
  h.stop();
  assert.equal(h.lease.held, false);
  assert.equal(store.db.prepare('SELECT holder FROM lease WHERE one = 1').get().holder, null);
});
