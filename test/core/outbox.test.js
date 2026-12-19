// Tests for issue #9.3 (second half): the outbox from tools to the holder,
// with send waiting for its result.
// Spec: design.md "Mailroom: one per identity" (outbox bullet): only the
//   holder talks to Google; tools in other processes write to an `outbox`
//   table; the holder publishes from it and writes back the result; `send`
//   waits up to 10 s for that result. Lease bullet: before every commit the
//   holder checks the generation; a holder that lost it commits nothing.
// design.md "On each machine": outbox (request id, kind, payload, status, result).
// Interface: work/issue-9-store/interface.md, core/outbox.js.
// Not tested: the 10 s default wait of submit and waitForResult. Checking it
// costs a 10 s test; the same timeout path is tested with a short timeoutMs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { enqueue, waitForResult, submit, runOutbox } from '../../core/outbox.js';
import { scratch, sleep, waitFor } from './helpers/procs.js';

const HEX32 = /^[0-9a-f]{32}$/;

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
// second connection whose lease B can take over once A is stale.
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

// ---- enqueue ----

// interface: enqueue returns a random request id of 32 lowercase hex characters.
test('enqueue returns a random 32-hex request id', (t) => {
  const s = scratch(t);
  const store = open(s);
  const r1 = enqueue(store, { kind: 'notice', payload: { text: 'checked' } });
  const r2 = enqueue(store, { kind: 'notice', payload: { text: 'checked' } });
  assert.match(String(r1), HEX32);
  assert.match(String(r2), HEX32);
  assert.notEqual(r1, r2);
});

// interface: kind must be a non-empty string, else TypeError.
test('enqueue refuses a missing, empty or non-string kind', (t) => {
  const s = scratch(t);
  const store = open(s);
  for (const kind of [undefined, '', 7, null]) {
    assert.throws(() => enqueue(store, { kind, payload: {} }), TypeError, `kind ${String(kind)} must be refused`);
  }
});

// ---- holder side, one process ----

// interface: runOutbox hands each pending row to handler, oldest first, once; returns the count.
test('runOutbox hands pending rows over oldest first, each once', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const ids = [];
  const payloads = [{ text: 'one' }, ['two', 2], 'three'];
  for (const [i, payload] of payloads.entries()) {
    ids.push(enqueue(store, { kind: `k${i}`, payload }));
    await sleep(5); // distinct enqueue times, so "oldest" is unambiguous
  }
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);

  const seen = [];
  const n = await runOutbox(lease, async (req) => {
    seen.push({ ...req });
    return { handled: req.requestId };
  });
  assert.equal(n, 3);
  assert.deepEqual(seen, [
    { requestId: ids[0], kind: 'k0', payload: { text: 'one' } },
    { requestId: ids[1], kind: 'k1', payload: ['two', 2] },
    { requestId: ids[2], kind: 'k2', payload: 'three' },
  ]);

  let again = 0;
  const n2 = await runOutbox(lease, async () => { again += 1; return null; });
  assert.equal(n2, 0, 'nothing left to do');
  assert.equal(again, 0, 'rows already done are not handed over again');
});

// interface: the holder writes back the result; waitForResult returns { status: 'done', result }.
test('waitForResult returns the result the holder wrote', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const id = enqueue(store, { kind: 'notice', payload: { n: 1 } });
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  assert.equal(await runOutbox(lease, async ({ payload }) => ({ published: true, n: payload.n })), 1);
  const out = await waitForResult(store, id, { timeoutMs: 1000, pollMs: 20 });
  assert.deepEqual(out, { status: 'done', result: { published: true, n: 1 } });
});

// interface: if handler throws, the row stays pending and the error is rethrown.
test('a handler that throws leaves the row pending for a later run', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const id = enqueue(store, { kind: 'notice', payload: { n: 1 } });
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  const boom = new Error('publish failed');
  await assert.rejects(runOutbox(lease, async () => { throw boom; }), (e) => e === boom);
  assert.deepEqual(await waitForResult(store, id, { timeoutMs: 150, pollMs: 20 }), { status: 'timeout' }, 'no result yet');

  const seen = [];
  const n = await runOutbox(lease, async ({ requestId }) => { seen.push(requestId); return 'ok'; });
  assert.equal(n, 1);
  assert.deepEqual(seen, [id], 'the row is handed over again');
  assert.deepEqual(await waitForResult(store, id, { timeoutMs: 1000, pollMs: 20 }), { status: 'done', result: 'ok' });
});

// interface: runOutbox with a lost lease throws AGENT_MSG_LEASE_LOST without calling handler.
test('runOutbox with a lost lease does not call the handler', async (t) => {
  const s = scratch(t);
  const { storeA, storeB, a, b } = stalePair(s);
  assert.equal(a.tryAcquire(), true);
  const id = enqueue(storeA, { kind: 'notice', payload: {} });
  await waitFor(() => b.tryAcquire() === true, { timeoutMs: 3000, what: 'B to take over' });

  let called = false;
  await assert.rejects(runOutbox(a, async () => { called = true; return 'x'; }), (e) => e.code === 'AGENT_MSG_LEASE_LOST');
  assert.equal(called, false, 'handler not called');

  const seen = [];
  assert.equal(await runOutbox(b, async ({ requestId }) => { seen.push(requestId); return 'by B'; }), 1);
  assert.deepEqual(seen, [id], 'the row stayed pending for the new holder');
  assert.deepEqual(await waitForResult(storeB, id, { timeoutMs: 1000, pollMs: 20 }), { status: 'done', result: 'by B' });
});

// design.md lease bullet: check before every commit; interface: a lease lost by
// the time of the commit leaves the result unwritten and the row pending.
test('a lease lost while the handler runs writes no result', async (t) => {
  const s = scratch(t);
  const { storeA, storeB, a, b } = stalePair(s);
  assert.equal(a.tryAcquire(), true);
  const id = enqueue(storeA, { kind: 'notice', payload: {} });

  let calls = 0;
  await assert.rejects(
    runOutbox(a, async () => {
      calls += 1;
      // While A is busy here, B takes over.
      await waitFor(() => b.tryAcquire() === true, { timeoutMs: 3000, what: 'B to take over' });
      return 'from A';
    }),
    (e) => e.code === 'AGENT_MSG_LEASE_LOST',
  );
  assert.equal(calls, 1, 'the handler ran once');
  assert.deepEqual(await waitForResult(storeB, id, { timeoutMs: 150, pollMs: 20 }), { status: 'timeout' }, 'A wrote no result');

  const seen = [];
  assert.equal(await runOutbox(b, async ({ requestId }) => { seen.push(requestId); return 'from B'; }), 1);
  assert.deepEqual(seen, [id], 'the row stayed pending');
  assert.deepEqual(await waitForResult(storeB, id, { timeoutMs: 1000, pollMs: 20 }), { status: 'done', result: 'from B' });
});

// ---- waiting ----

// interface: unknown requestId -> { status: 'timeout' } after timeoutMs.
test('waitForResult on an unknown request times out after timeoutMs', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const timeoutMs = 400;
  const start = Date.now();
  const out = await waitForResult(store, '0123456789abcdef0123456789abcdef', { timeoutMs, pollMs: 20 });
  const took = Date.now() - start;
  assert.deepEqual(out, { status: 'timeout' });
  assert.ok(took >= timeoutMs - 20, `did not return early (${took} ms)`);
  assert.ok(took < timeoutMs + 1000, `did not hang (${took} ms)`);
});

// design.md: send waits for the holder's result; interface: submit with no holder -> timeout after timeoutMs.
test('submit with no holder returns timeout after about timeoutMs', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const timeoutMs = 400;
  const start = Date.now();
  const out = await submit(store, { kind: 'notice', payload: { text: 'nobody home' } }, { timeoutMs, pollMs: 20 });
  const took = Date.now() - start;
  assert.ok(out && typeof out === 'object', 'submit returns an object');
  assert.match(String(out.requestId), HEX32);
  assert.deepEqual({ ...out, requestId: undefined }, { requestId: undefined, status: 'timeout' });
  assert.ok(took >= timeoutMs - 20, `did not return early (${took} ms)`);
  assert.ok(took < timeoutMs + 1000, `did not hang (${took} ms)`);
});

// design.md outbox bullet: a tool in another process writes to the outbox,
// the holder handles it and writes back the result; send gets it.
test('submit from one process gets the result of the holder in another process', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const holder = await s.worker({ file: store.file, lease: true, holder: 'H', takeoverMs: 5000, renewMs: 1000 });
  assert.equal(holder.startError, null, `holder could not start: ${JSON.stringify(holder.startError)}`);
  const got = await holder.request('tryAcquire');
  assert.equal(got.value, true, 'the holder takes the lease');
  const loop = await holder.request('runOutboxLoop', { intervalMs: 30 });
  assert.equal(loop.ok, true, JSON.stringify(loop.error));

  const timeoutMs = 5000;
  const start = Date.now();
  const out = await submit(store, { kind: 'notice', payload: { text: 'checked' } }, { timeoutMs, pollMs: 20 });
  const took = Date.now() - start;
  assert.ok(out && typeof out === 'object', 'submit returns an object');
  assert.match(String(out.requestId), HEX32);
  assert.equal(out.status, 'done', `holder errors: ${JSON.stringify(holder.messages.filter((m) => m.type === 'outboxError'))}`);
  assert.deepEqual(out.result, { handledBy: 'H', kind: 'notice', payload: { text: 'checked' } });
  assert.ok(took < 2000, `the result came well inside the timeout (${took} ms of ${timeoutMs})`);
});

// Review of PR 25, finding 2; interface "Changes after the review round", item 2:
// runOutbox pins the generation it started with. The same Lease object loses
// the lease and takes it again (a new generation) while an old handler is
// still running; that old result must not be written.
// A's renewMs (60 s) is far above takeoverMs (200 ms), so A's renewal timer
// cannot refresh the heartbeat and hide B's take-over.
test('a drain from an older generation writes nothing after the same Lease took the lease again', async (t) => {
  const s = scratch(t);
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
  await waitFor(() => calls === 1, { timeoutMs: 2000, what: 'the old handler to start' });

  await waitFor(() => b.tryAcquire() === true, { timeoutMs: 3000, what: 'B to take over' });
  assert.equal(a.check(), false, 'A learns it lost the lease');
  b.release();
  assert.equal(a.tryAcquire(), true, 'A takes the lease again');
  assert.ok(a.generation > genOld + 1, `A holds a newer generation (${a.generation} after ${genOld})`);

  letGo();
  await assert.rejects(oldDrain, (e) => e.code === 'AGENT_MSG_LEASE_LOST', 'the old drain is refused');
  const now = await waitForResult(storeA, id, { timeoutMs: 150, pollMs: 20 });
  assert.notDeepEqual(now, { status: 'done', result: 'old generation' }, 'the old result was not written');

  const n = await runOutbox(a, async () => 'new generation');
  assert.equal(n, 1, 'the row was still pending for the new drain');
  assert.deepEqual(await waitForResult(storeA, id, { timeoutMs: 1000, pollMs: 20 }), { status: 'done', result: 'new generation' });
});

// Review of PR 25, finding 3; interface "Changes after the review round", item 3:
// one drain per lease at a time; a second runOutbox while one runs returns 0
// at once; each request reaches the handler once; the counts add up.
test('two runOutbox calls at once on one Lease hand each request over once', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const ids = [];
  for (const n of [1, 2]) {
    ids.push(enqueue(store, { kind: 'notice', payload: { n } }));
    await sleep(5); // distinct enqueue times
  }
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);

  const seen = [];
  const handler = async ({ requestId }) => {
    seen.push(requestId);
    await sleep(50); // keep the first drain running while the second one starts
    return `done ${requestId}`;
  };
  const [first, second] = await Promise.all([runOutbox(lease, handler), runOutbox(lease, handler)]);
  assert.deepEqual([...seen].sort(), [...ids].sort(), 'each request reached the handler exactly once');
  assert.equal(first + second, 2, `the counts add up to the rows done (${first} + ${second})`);
  assert.equal(second, 0, 'the second call returns 0 while the first runs');
  for (const id of ids) {
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 1000, pollMs: 20 }), { status: 'done', result: `done ${id}` });
  }
});
