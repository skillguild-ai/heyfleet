// Tests of core/outbox.js: the outbox from tools to the holder,
// with send waiting for its result.
// Spec: docs/design.md "Mailroom: one per identity" (outbox bullet): only the
//   holder talks to Google; tools in other processes write to an `outbox`
//   table; the holder publishes from it and writes back the result; `send`
//   waits up to 10 s for that result. Lease bullet: before every commit the
//   holder checks the generation; a holder that lost it commits nothing.
// docs/design.md "On each machine": outbox (request id, kind, payload, status, result).
//
// No real time decides a result here (2027-01-01). Every test that makes a
// lease or waits runs on one clock that only the test moves (heldClock in
// fixtures/held-clock.js): Date, the lease's renewal timer and the pause of
// waitForResult. So a lease ages, and a wait ends, when the test says, and a
// wait is checked as an exact window on that clock, the 10 s default too.
// The one test with a holder in another process waits for it as a real
// event, with a safety bound only, and counts time on a clock of its own.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { enqueue, waitForResult, submit, runOutbox, inCommit } from '../../core/outbox.js';
import { heldClock } from './fixtures/held-clock.js';
import { scratch, waitFor } from './helpers/procs.js';

const HEX32 = /^[0-9a-f]{32}$/;
const UNKNOWN = '0123456789abcdef0123456789abcdef';
// Where the test's clock starts.
const NOW = 1_797_000_000_000;
// How far the test's clock moves at most while the test waits for a drain or a
// take-over: a safety limit, far above the 200 ms after which B can take over.
// A drain has no wait of its own, so it only bounds a drain that waits on the
// clock: that one fails by an assertion, and does not hang.
const CLOCK_LIMIT_MS = 1000;
const lost = (e) => e.code === 'HEYFLEET_LEASE_LOST';

function open(s, name = 'store.db') {
  const store = openStore(path.join(s.dir, name));
  assert.ok(store && typeof store === 'object' && store.db, 'openStore returns a Store');
  s.onCleanup(() => store.close());
  return store;
}

function holderLease(s, store, opts = {}) {
  const lease = new Lease(store, { holder: 'H', takeoverMs: 5000, renewMs: 1000, ...opts });
  s.onCleanup(() => lease.release());
  return lease;
}

// A lease A that has stopped renewing (renewMs far above takeoverMs), and a
// second connection whose lease B can take over once A is stale: once A's
// heartbeat is more than 200 ms old on the test's clock.
function stalePair(s) {
  const file = path.join(s.dir, 'store.db');
  const storeA = open(s);
  const storeB = openStore(file);
  s.onCleanup(() => storeB.close());
  const a = new Lease(storeA, { holder: 'A', takeoverMs: 200, renewMs: 60000 });
  const b = new Lease(storeB, { holder: 'B', takeoverMs: 200, renewMs: 50 });
  s.onCleanup(() => a.release());
  s.onCleanup(() => b.release());
  return { storeA, storeB, a, b };
}

// A holder in another process: helpers/worker.js, forked here and not with
// scratch().worker, whose waits for the child end on real 10 s timers that a
// run with every timer cut short fires at once. Each wait here is for an event
// of the child (a message, the reply to a command), through waitFor, whose
// bound is a safety net only: it counts its looks as well as the monotonic
// clock. The child is killed when the test ends (2027-01-01).
function holderProcess(t, cfg) {
  const proc = fork(fileURLToPath(new URL('./helpers/worker.js', import.meta.url)), [JSON.stringify(cfg)], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await exited;
  });
  const messages = [];
  const replies = new Map();
  proc.on('message', (m) => {
    if (m?.rid) replies.set(m.rid, m);
    else messages.push(m);
  });
  const alive = () => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`the holder process ended (${proc.exitCode ?? proc.signalCode}). stderr: ${stderr}`);
    }
  };
  let rid = 0;
  return {
    messages,
    ready: () => waitFor(() => { alive(); return messages.find((m) => m?.type === 'ready'); }, { timeoutMs: 20_000, what: 'the holder process to start' }),
    request(cmd, args = {}) {
      rid += 1;
      const mine = rid;
      proc.send({ rid: mine, cmd, ...args });
      return waitFor(() => { alive(); return replies.get(mine); }, { timeoutMs: 20_000, what: `the reply of the holder process to ${cmd}` });
    },
  };
}

// Moves the test's clock until B has taken the lease over from A.
const takeOver = (clock, b) => clock.until(() => b.tryAcquire() === true, 'B to take over', CLOCK_LIMIT_MS);

// The result of a drain, on the test's clock.
const drained = (clock, promise, what = 'the drain') => clock.finish(promise, what, CLOCK_LIMIT_MS);

// What waitForResult gives for a row that the holder has already done: the
// result, at once, with no move of the test's clock.
async function resultNow(clock, store, id) {
  const before = Date.now();
  const out = await clock.finish(waitForResult(store, id, { timeoutMs: 1000, pollMs: 20 }), `the result of ${id}`, 1000);
  assert.equal(Date.now() - before, 0, `the result was there at once (${JSON.stringify(out)})`);
  return out;
}

// What a wait gives that must last exactly ms on the test's clock: it is still
// waiting 1 ms before, and has ended at ms. For a wait that must end with no
// result, the whole window is watched: a result written at any time in it
// would end the wait early.
async function lasts(clock, promise, ms, what) {
  let out;
  promise.then((value) => { out = { value }; }, (error) => { out = { error }; });
  const start = Date.now();
  await clock.runDue();
  await clock.advance(ms - 1);
  assert.equal(out, undefined, `${what}: still waiting after ${ms - 1} ms, not ended with ${JSON.stringify(out?.value ?? out?.error?.message)}`);
  await clock.advance(1);
  assert.ok(out !== undefined, `${what}: ended at ${ms} ms`);
  assert.equal(Date.now() - start, ms);
  return promise;
}

// ---- enqueue ----

// enqueue returns a random request id of 32 lowercase hex characters.
test('enqueue returns a random 32-hex request id', (t) => {
  const s = scratch(t);
  const store = open(s);
  const r1 = enqueue(store, { kind: 'notice', payload: { text: 'checked' } });
  const r2 = enqueue(store, { kind: 'notice', payload: { text: 'checked' } });
  assert.match(String(r1), HEX32);
  assert.match(String(r2), HEX32);
  assert.notEqual(r1, r2);
});

// kind must be a non-empty string, else TypeError.
test('enqueue refuses a missing, empty or non-string kind', (t) => {
  const s = scratch(t);
  const store = open(s);
  for (const kind of [undefined, '', 7, null]) {
    assert.throws(() => enqueue(store, { kind, payload: {} }), TypeError, `kind ${String(kind)} must be refused`);
  }
});

// ---- holder side, one process ----

// runOutbox hands each pending row to handler, oldest first, once; returns the count.
test('runOutbox hands pending rows over oldest first, each once', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const store = open(s);
  const ids = [];
  const payloads = [{ text: 'one' }, ['two', 2], 'three'];
  for (const [i, payload] of payloads.entries()) {
    // distinct enqueue times, so "oldest" is unambiguous
    ids.push(enqueue(store, { kind: `k${i}`, payload, now: NOW + i }));
  }
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);

  const seen = [];
  const n = await drained(clock, runOutbox(lease, async (req) => {
    // The handler also gets `created`; it is tested below.
    seen.push({ requestId: req.requestId, kind: req.kind, payload: req.payload });
    return { handled: req.requestId };
  }));
  assert.equal(n, 3);
  assert.deepEqual(seen, [
    { requestId: ids[0], kind: 'k0', payload: { text: 'one' } },
    { requestId: ids[1], kind: 'k1', payload: ['two', 2] },
    { requestId: ids[2], kind: 'k2', payload: 'three' },
  ]);

  let again = 0;
  const n2 = await drained(clock, runOutbox(lease, async () => { again += 1; return null; }));
  assert.equal(n2, 0, 'nothing left to do');
  assert.equal(again, 0, 'rows already done are not handed over again');
});

// the holder writes back the result; waitForResult returns { status: 'done', result }.
test('waitForResult returns the result the holder wrote', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const store = open(s);
  const id = enqueue(store, { kind: 'notice', payload: { n: 1 } });
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  assert.equal(await drained(clock, runOutbox(lease, async ({ payload }) => ({ published: true, n: payload.n }))), 1);
  const out = await resultNow(clock, store, id);
  assert.deepEqual(out, { status: 'done', result: { published: true, n: 1 } });
});

// if handler throws, the row stays pending and the error is rethrown.
test('a handler that throws leaves the row pending for a later run', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const store = open(s);
  const id = enqueue(store, { kind: 'notice', payload: { n: 1 } });
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  const boom = new Error('publish failed');
  await assert.rejects(drained(clock, runOutbox(lease, async () => { throw boom; })), (e) => e === boom);
  // 150 ms of the test's clock in which a late write would end the wait.
  assert.deepEqual(await lasts(clock, waitForResult(store, id, { timeoutMs: 150, pollMs: 20 }), 150, 'no result yet'), { status: 'timeout' }, 'no result yet');

  const seen = [];
  const n = await drained(clock, runOutbox(lease, async ({ requestId }) => { seen.push(requestId); return 'ok'; }));
  assert.equal(n, 1);
  assert.deepEqual(seen, [id], 'the row is handed over again');
  assert.deepEqual(await resultNow(clock, store, id), { status: 'done', result: 'ok' });
});

// runOutbox with a lost lease throws HEYFLEET_LEASE_LOST without calling handler.
test('runOutbox with a lost lease does not call the handler', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const { storeA, storeB, a, b } = stalePair(s);
  assert.equal(a.tryAcquire(), true);
  const id = enqueue(storeA, { kind: 'notice', payload: {} });
  await takeOver(clock, b);

  let called = false;
  await assert.rejects(drained(clock, runOutbox(a, async () => { called = true; return 'x'; })), lost);
  assert.equal(called, false, 'handler not called');

  const seen = [];
  assert.equal(await drained(clock, runOutbox(b, async ({ requestId }) => { seen.push(requestId); return 'by B'; })), 1);
  assert.deepEqual(seen, [id], 'the row stayed pending for the new holder');
  assert.deepEqual(await resultNow(clock, storeB, id), { status: 'done', result: 'by B' });
});

// docs/design.md lease bullet: check before every commit; a lease lost by
// the time of the commit leaves the result unwritten and the row pending.
test('a lease lost while the handler runs writes no result', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const { storeA, storeB, a, b } = stalePair(s);
  assert.equal(a.tryAcquire(), true);
  const id = enqueue(storeA, { kind: 'notice', payload: {} });

  let calls = 0;
  let letGo;
  const gate = new Promise((resolve) => { letGo = resolve; });
  const drainA = runOutbox(a, async () => {
    calls += 1;
    await gate; // A is busy here until the test lets it go
    return 'from A';
  });
  drainA.catch(() => {}); // awaited below; avoid an unhandled rejection meanwhile
  await clock.until(() => calls === 1, 'the handler of A to start', 0);
  // While A is busy in its handler, B takes over.
  await takeOver(clock, b);
  letGo();
  await assert.rejects(drained(clock, drainA, 'the drain of A'), lost);
  assert.equal(calls, 1, 'the handler ran once');
  // 150 ms of the test's clock in which a late write by A would end the wait.
  assert.deepEqual(await lasts(clock, waitForResult(storeB, id, { timeoutMs: 150, pollMs: 20 }), 150, 'A wrote no result'), { status: 'timeout' }, 'A wrote no result');

  const seen = [];
  assert.equal(await drained(clock, runOutbox(b, async ({ requestId }) => { seen.push(requestId); return 'from B'; })), 1);
  assert.deepEqual(seen, [id], 'the row stayed pending');
  assert.deepEqual(await resultNow(clock, storeB, id), { status: 'done', result: 'from B' });
});

// ---- waiting ----

// unknown requestId -> { status: 'timeout' } after timeoutMs.
// Exact on the test's clock: still waiting at 399 ms, ended at 400 ms.
test('waitForResult on an unknown request times out after timeoutMs', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const store = open(s);
  const timeoutMs = 400;
  const out = await lasts(clock, waitForResult(store, UNKNOWN, { timeoutMs, pollMs: 20 }), timeoutMs, 'waitForResult');
  assert.deepEqual(out, { status: 'timeout' });
});

// docs/design.md: send waits for the holder's result; submit with no holder -> timeout after timeoutMs.
// Exact on the test's clock: still waiting at 399 ms, ended at 400 ms.
test('submit with no holder returns timeout after about timeoutMs', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const store = open(s);
  const timeoutMs = 400;
  const out = await lasts(clock, submit(store, { kind: 'notice', payload: { text: 'nobody home' } }, { timeoutMs, pollMs: 20 }), timeoutMs, 'submit');
  assert.ok(out && typeof out === 'object', 'submit returns an object');
  assert.match(String(out.requestId), HEX32);
  assert.deepEqual({ ...out, requestId: undefined }, { requestId: undefined, status: 'timeout' });
});

// docs/design.md outbox bullet: send waits up to 10 s for the result. With no
// options, waitForResult and submit wait exactly 10 s on the test's clock.
test('waitForResult and submit wait 10 s by default', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const store = open(s);
  assert.deepEqual(await lasts(clock, waitForResult(store, UNKNOWN), 10_000, 'waitForResult'), { status: 'timeout' });
  const out = await lasts(clock, submit(store, { kind: 'notice', payload: { text: 'nobody home' } }), 10_000, 'submit');
  assert.match(String(out.requestId), HEX32);
  assert.deepEqual({ ...out, requestId: undefined }, { requestId: undefined, status: 'timeout' });
  assert.equal(store.db.prepare('SELECT status FROM outbox WHERE request_id = ?').get(out.requestId)?.status, 'pending', 'submit queued its request');
});

// docs/design.md outbox bullet: a tool in another process writes to the outbox,
// the holder handles it and writes back the result; send gets it.
// The holder is a real process, so the test waits for it as a real event (its
// result in the store), with a safety bound only. submit counts time on the
// test's own clock, which stands still during that wait and then moves by the
// pause that submit asked for. The holder starts only once submit has looked
// and waits, so submit looks exactly twice (2027-01-01).
test('submit from one process gets the result of the holder in another process', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const holder = holderProcess(t, { file: store.file, lease: true, holder: 'H', takeoverMs: 5000, renewMs: 1000 });
  const { startError } = await holder.ready();
  assert.equal(startError, null, `holder could not start: ${JSON.stringify(startError)}`);
  const got = await holder.request('tryAcquire');
  assert.equal(got.value, true, 'the holder takes the lease');

  let now = NOW;
  const pauses = [];
  let loop = null;
  const resultWritten = store.db.prepare(`SELECT 1 FROM outbox WHERE status = 'done'`);
  const pause = async (ms) => {
    pauses.push(ms);
    if (!loop) loop = await holder.request('runOutboxLoop', { intervalMs: 30 });
    await waitFor(() => resultWritten.get(), { timeoutMs: 10_000, what: 'the holder in the other process to write the result' });
    now += ms;
  };
  const timeoutMs = 20_000;
  const out = await submit(store, { kind: 'notice', payload: { text: 'checked' } }, { timeoutMs, pollMs: 20, clock: () => now, sleep: pause });
  assert.ok(out && typeof out === 'object', 'submit returns an object');
  assert.match(String(out.requestId), HEX32);
  assert.equal(out.status, 'done', `holder errors: ${JSON.stringify(holder.messages.filter((m) => m.type === 'outboxError'))}`);
  assert.deepEqual(out.result, { handledBy: 'H', kind: 'notice', payload: { text: 'checked' } });
  assert.equal(loop?.ok, true, JSON.stringify(loop?.error));
  assert.deepEqual(pauses, [20], 'submit looked, paused once while the holder ran, and looked again');
  assert.equal(now - NOW, 20, `the result came well inside the timeout: after 20 ms of ${timeoutMs} ms on the test's clock`);
});

// runOutbox pins the generation it started with. The same Lease object loses
// the lease and takes it again (a new generation) while an old handler is
// still running; that old result must not be written.
// A's renewMs (60 s) is far above takeoverMs (200 ms), so A's renewal timer
// cannot refresh the heartbeat and hide B's take-over.
test('a drain from an older generation writes nothing after the same Lease took the lease again', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const { storeA, a, b } = stalePair(s);
  assert.equal(a.tryAcquire(), true, 'A takes the fresh lease');
  const genOld = a.generation;
  const id = enqueue(storeA, { kind: 'notice', payload: {} });

  let letGo;
  const gate = new Promise((resolve) => { letGo = resolve; });
  let calls = 0;
  const oldDrain = runOutbox(a, async () => {
    calls += 1;
    await gate;
    return 'old generation';
  });
  oldDrain.catch(() => {}); // awaited below; avoid an unhandled rejection meanwhile
  await clock.until(() => calls === 1, 'the old handler to start', 0);

  await takeOver(clock, b);
  assert.equal(a.check(), false, 'A learns it lost the lease');
  b.release();
  assert.equal(a.tryAcquire(), true, 'A takes the lease again');
  assert.ok(a.generation > genOld + 1, `A holds a newer generation (${a.generation} after ${genOld})`);

  letGo();
  await assert.rejects(drained(clock, oldDrain, 'the old drain'), lost, 'the old drain is refused');
  // 150 ms of the test's clock in which a late write of the old result would end the wait.
  const now = await lasts(clock, waitForResult(storeA, id, { timeoutMs: 150, pollMs: 20 }), 150, 'the old result was not written');
  assert.deepEqual(now, { status: 'timeout' }, 'the old result was not written');

  const n = await drained(clock, runOutbox(a, async () => 'new generation'));
  assert.equal(n, 1, 'the row was still pending for the new drain');
  assert.deepEqual(await resultNow(clock, storeA, id), { status: 'done', result: 'new generation' });
});

// one drain per lease at a time; a second runOutbox while one runs returns 0
// at once; each request reaches the handler once; the counts add up.
// The first drain is held in its handler by a gate until the second has
// returned, so the second provably starts while the first runs.
test('two runOutbox calls at once on one Lease hand each request over once', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const store = open(s);
  const ids = [];
  for (const n of [1, 2]) {
    ids.push(enqueue(store, { kind: 'notice', payload: { n }, now: NOW + n })); // distinct enqueue times
  }
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);

  let letGo;
  const gate = new Promise((resolve) => { letGo = resolve; });
  const seen = [];
  const handler = async ({ requestId }) => {
    seen.push(requestId);
    await gate; // keeps the first drain running while the second one starts
    return `done ${requestId}`;
  };
  let firstEnded = false;
  const firstDrain = runOutbox(lease, handler);
  firstDrain.then(() => { firstEnded = true; }, () => { firstEnded = true; });
  await clock.until(() => seen.length === 1, 'the first drain to hand over its first row', 0);
  const second = await drained(clock, runOutbox(lease, handler), 'the second drain');
  assert.equal(second, 0, 'the second call returns 0 while the first runs');
  assert.equal(firstEnded, false, 'the first drain was still running when the second returned');
  assert.equal(seen.length, 1, 'the second call handed nothing over');
  letGo();
  const first = await drained(clock, firstDrain, 'the first drain');
  assert.deepEqual([...seen].sort(), [...ids].sort(), 'each request reached the handler exactly once');
  assert.equal(first + second, 2, `the counts add up to the rows done (${first} + ${second})`);
  for (const id of ids) {
    assert.deepEqual(await resultNow(clock, store, id), { status: 'done', result: `done ${id}` });
  }
});

// ---- DEFER, and `created` for the handler ----
// A handler may return
// DEFER: the row stays pending, the same drain goes on with the next pending
// row, a later drain hands the deferred row over again, and deferred rows are
// not counted. The handler gets { requestId, kind, payload, created }, created
// being the row's `created` column in ms.

// created is exact: the test's clock at the enqueue, not at the drain.
test('the handler gets the row created time in ms', async (t) => {
  const { addFriend } = await import('../../core/friends.js');
  const { cardKeys } = await import('../../core/directory.js');
  const { friendCodeRaw } = await import('../../core/friend-code.js');
  const s = scratch(t, 'issue14-');
  const clock = heldClock(t, NOW);
  const store = open(s);
  const id = enqueue(store, { kind: 'k', payload: { n: 1 } });
  await clock.advance(5); // the drain comes later than the enqueue
  // A row queued by core/friends.js carries the `now` it was given.
  const who = (n) => ({ id: Buffer.alloc(16, n), xwingSeed: Buffer.alloc(32, n + 1), ed25519Seed: Buffer.alloc(32, n + 2), mldsaSeed: Buffer.alloc(32, n + 3) });
  const me = who(0x11);
  const peer = who(0x22);
  const codeOf = (w) => friendCodeRaw({ id: w.id, ...cardKeys(w) });
  const T = 1_800_000_000_000;
  addFriend(store, { self: { id: me.id, code: codeOf(me) }, peer: { id: peer.id, code: codeOf(peer) }, now: T });
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  const seen = [];
  assert.equal(await drained(clock, runOutbox(lease, async (req) => { seen.push(req); return 'ok'; })), 2);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].requestId, id);
  assert.equal(typeof seen[0].created, 'number');
  assert.equal(seen[0].created, NOW, `created ${seen[0].created} is the clock at the enqueue (${NOW})`);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['created', 'kind', 'payload', 'requestId']);
  assert.equal(seen[1].kind, 'hello');
  assert.equal(seen[1].created, T, 'the created column of a row friends.js queued');
});

test('DEFER leaves the row pending and the drain goes on with the next row', async (t) => {
  const { DEFER } = await import('../../core/outbox.js');
  assert.ok(DEFER !== undefined && DEFER !== null, 'outbox.js exports DEFER');
  const s = scratch(t, 'issue14-');
  const clock = heldClock(t, NOW);
  const store = open(s);
  const ids = [];
  for (const n of [1, 2, 3]) {
    ids.push(enqueue(store, { kind: 'k', payload: { n }, now: NOW + n }));
  }
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);

  const seen = [];
  const n = await drained(clock, runOutbox(lease, async ({ requestId, payload }) => {
    seen.push(requestId);
    assert.ok(seen.length <= ids.length, 'one drain hands each row over once'); // a drain that loops fails here
    return payload.n === 2 ? DEFER : `done ${payload.n}`;
  }));
  assert.deepEqual(seen, ids, 'one drain handed every row over once, in order');
  assert.equal(n, 2, 'the deferred row is not counted');
  assert.deepEqual(await resultNow(clock, store, ids[0]), { status: 'done', result: 'done 1' });
  assert.deepEqual(await resultNow(clock, store, ids[2]), { status: 'done', result: 'done 3' });
  // 150 ms of the test's clock in which a late write would end the wait.
  assert.deepEqual(await lasts(clock, waitForResult(store, ids[1], { timeoutMs: 150, pollMs: 20 }), 150, 'the deferred row has no result'), { status: 'timeout' }, 'the deferred row has no result');
  const row = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(ids[1]);
  assert.equal(row.status, 'pending');
  assert.equal(row.result, null, 'no result written for a deferred row');

  // A later drain hands the deferred row over again, and only that one.
  const again = [];
  const n2 = await drained(clock, runOutbox(lease, async ({ requestId }) => {
    again.push(requestId);
    assert.ok(again.length <= 1, 'the later drain hands the deferred row over once');
    return 'done 2 later';
  }));
  assert.deepEqual(again, [ids[1]]);
  assert.equal(n2, 1);
  assert.deepEqual(await resultNow(clock, store, ids[1]), { status: 'done', result: 'done 2 later' });
});

test('a drain where every row defers ends and returns 0', async (t) => {
  const { DEFER } = await import('../../core/outbox.js');
  const s = scratch(t, 'issue14-');
  const clock = heldClock(t, NOW);
  const store = open(s);
  const ids = [enqueue(store, { kind: 'k', payload: 1 }), enqueue(store, { kind: 'k', payload: 2 })];
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  for (let round = 0; round < 3; round += 1) {
    const seen = [];
    const n = await drained(clock, runOutbox(lease, async ({ requestId }) => {
      seen.push(requestId);
      assert.ok(seen.length <= ids.length, `round ${round}: a drain hands each row over once`); // a drain that loops fails here
      return DEFER;
    }));
    assert.equal(n, 0, `round ${round}: nothing completed`);
    assert.deepEqual(seen, ids, `round ${round}: each row handed over once per drain`);
  }
  const rows = store.db.prepare(`SELECT status FROM outbox ORDER BY seq`).all().map((r) => r.status);
  assert.deepEqual(rows, ['pending', 'pending']);
});

test('a row queued during a drain behind a deferred row is handed over in the same drain', async (t) => {
  const { DEFER } = await import('../../core/outbox.js');
  const s = scratch(t, 'issue14-');
  const clock = heldClock(t, NOW);
  const store = open(s);
  const first = enqueue(store, { kind: 'add', payload: {} });
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  let later = null;
  const seen = [];
  const n = await drained(clock, runOutbox(lease, async ({ requestId, kind }) => {
    seen.push(kind);
    assert.ok(seen.length <= 2, 'the drain hands each row over once'); // a drain that loops fails here
    if (requestId === first) {
      later = enqueue(store, { kind: 'hello', payload: {} });
      return DEFER;
    }
    return 'sent';
  }));
  assert.deepEqual(seen, ['add', 'hello']);
  assert.equal(n, 1);
  assert.deepEqual(await resultNow(clock, store, later), { status: 'done', result: 'sent' });
});

// ---- inCommit ----
// A handler may return
// inCommit(fn). Inside the drain's own pinned result commit, the drain checks
// the row is still pending; only then it runs fn(store) and writes its return
// value as the row's result. If the row is no longer pending, fn does not run
// and nothing is written.

const resultOf = (store, id) => {
  const row = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(id);
  return { status: row.status, result: row.result == null ? null : JSON.parse(row.result) };
};
const stateOf = (store, key) => store.getState(key);

test('inCommit runs fn once inside the result commit and writes its return value as the result', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const store = open(s);
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  const id = enqueue(store, { kind: 'add', payload: {} });
  const seen = [];
  const n = await drained(clock, runOutbox(lease, async () =>
    inCommit((st) => {
      seen.push({ inTransaction: st.db.isTransaction, pending: resultOf(st, id).status });
      st.setState('in-commit-wrote', 'yes');
      return { status: 'added', n: 1 };
    }),
  ));
  assert.equal(n, 1);
  assert.deepEqual(seen, [{ inTransaction: true, pending: 'pending' }], 'fn ran once, inside a transaction, while the row was pending');
  assert.deepEqual(resultOf(store, id), { status: 'done', result: { status: 'added', n: 1 } });
  assert.equal(stateOf(store, 'in-commit-wrote'), 'yes', "fn's writes are committed");
});

test('inCommit: a row cancelled before the commit: fn does not run and nothing is written', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const store = open(s);
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  const id = enqueue(store, { kind: 'add', payload: {} });
  const next = enqueue(store, { kind: 'add', payload: {} });
  let ran = 0;
  await drained(clock, runOutbox(lease, async ({ requestId }) => {
    if (requestId === id) {
      // Cancelled after the drain picked the row, as the friends tool's remove does.
      store.db.prepare(`UPDATE outbox SET status = 'done', result = ? WHERE request_id = ?`).run(JSON.stringify({ status: 'cancelled' }), id);
    }
    return inCommit((st) => {
      ran += 1;
      st.setState(`wrote-${requestId}`, 'yes');
      return { status: 'added' };
    });
  }));
  assert.equal(ran, 1, 'fn ran for the next row only');
  assert.deepEqual(resultOf(store, id), { status: 'done', result: { status: 'cancelled' } }, 'the cancelled result stays');
  assert.equal(stateOf(store, `wrote-${id}`), null, 'nothing of fn was written for the cancelled row');
  assert.deepEqual(resultOf(store, next), { status: 'done', result: { status: 'added' } }, 'the drain went on');
});

test('inCommit: a lease lost before the commit: fn does not run, nothing is written, and the row stays pending', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const { storeA, storeB, a, b } = stalePair(s);
  assert.equal(a.tryAcquire(), true);
  const id = enqueue(storeA, { kind: 'add', payload: {} });
  let started = 0;
  let ran = 0;
  let letGo;
  const gate = new Promise((resolve) => { letGo = resolve; });
  const drainA = runOutbox(a, async () => {
    started += 1;
    await gate; // A is busy here until the test lets it go
    return inCommit((st) => {
      ran += 1;
      st.setState('wrote-old', 'yes');
      return { status: 'added' };
    });
  });
  drainA.catch(() => {}); // awaited below; avoid an unhandled rejection meanwhile
  await clock.until(() => started === 1, 'the handler of A to start', 0);
  // While A is busy in its handler, B takes over.
  await takeOver(clock, b);
  letGo();
  await assert.rejects(drained(clock, drainA, 'the drain of A'), lost);
  assert.equal(ran, 0, 'fn did not run');
  assert.equal(stateOf(storeB, 'wrote-old'), null);
  assert.equal(resultOf(storeB, id).status, 'pending', 'the row stays pending for the new holder');

  assert.equal(await drained(clock, runOutbox(b, async () => inCommit(() => ({ status: 'by B' })))), 1);
  assert.deepEqual(resultOf(storeB, id), { status: 'done', result: { status: 'by B' } });
});

test('inCommit: a drain whose Lease took the lease again under a new generation does not run fn', async (t) => {
  const s = scratch(t);
  const clock = heldClock(t, NOW);
  const { storeA, a, b } = stalePair(s);
  assert.equal(a.tryAcquire(), true);
  const id = enqueue(storeA, { kind: 'add', payload: {} });
  let letGo;
  const gate = new Promise((resolve) => { letGo = resolve; });
  let started = 0;
  let ran = 0;
  const oldDrain = runOutbox(a, async () => {
    started += 1;
    await gate;
    return inCommit(() => {
      ran += 1;
      return { status: 'old generation' };
    });
  });
  oldDrain.catch(() => {});
  await clock.until(() => started === 1, 'the old handler to start', 0);
  await takeOver(clock, b);
  assert.equal(a.check(), false);
  b.release();
  assert.equal(a.tryAcquire(), true, 'A takes the lease again');
  letGo();
  await assert.rejects(drained(clock, oldDrain, 'the old drain'), lost);
  assert.equal(ran, 0, 'fn of the old generation did not run');
  assert.equal(resultOf(storeA, id).status, 'pending');
});
