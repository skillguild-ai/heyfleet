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
import { enqueue, waitForResult, submit, runOutbox, inCommit } from '../../core/outbox.js';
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
    // Issue 14 adds `created` to what the handler gets; it is tested below.
    seen.push({ requestId: req.requestId, kind: req.kind, payload: req.payload });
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

// ---- issue 14: DEFER, and `created` for the handler ----
// Interface: work/issue-14-tools/interface.md section 1. A handler may return
// DEFER: the row stays pending, the same drain goes on with the next pending
// row, a later drain hands the deferred row over again, and deferred rows are
// not counted. The handler gets { requestId, kind, payload, created }, created
// being the row's `created` column in ms.

test('issue 14: the handler gets the row created time in ms', async (t) => {
  const { addFriend } = await import('../../core/friends.js');
  const { cardKeys } = await import('../../core/directory.js');
  const { friendCodeRaw } = await import('../../core/friend-code.js');
  const s = scratch(t, 'issue14-');
  const store = open(s);
  const before = Date.now();
  const id = enqueue(store, { kind: 'k', payload: { n: 1 } });
  const after = Date.now();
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
  assert.equal(await runOutbox(lease, async (req) => { seen.push(req); return 'ok'; }), 2);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].requestId, id);
  assert.equal(typeof seen[0].created, 'number');
  assert.ok(seen[0].created >= before && seen[0].created <= after, `created ${seen[0].created} within the enqueue (${before}..${after})`);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['created', 'kind', 'payload', 'requestId']);
  assert.equal(seen[1].kind, 'hello');
  assert.equal(seen[1].created, T, 'the created column of a row friends.js queued');
});

test('issue 14: DEFER leaves the row pending and the drain goes on with the next row', async (t) => {
  const { DEFER } = await import('../../core/outbox.js');
  assert.ok(DEFER !== undefined && DEFER !== null, 'outbox.js exports DEFER');
  const s = scratch(t, 'issue14-');
  const store = open(s);
  const ids = [];
  for (const n of [1, 2, 3]) {
    ids.push(enqueue(store, { kind: 'k', payload: { n } }));
    await sleep(5);
  }
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);

  const seen = [];
  const n = await runOutbox(lease, async ({ requestId, payload }) => {
    seen.push(requestId);
    return payload.n === 2 ? DEFER : `done ${payload.n}`;
  });
  assert.deepEqual(seen, ids, 'one drain handed every row over once, in order');
  assert.equal(n, 2, 'the deferred row is not counted');
  assert.deepEqual(await waitForResult(store, ids[0], { timeoutMs: 1000, pollMs: 20 }), { status: 'done', result: 'done 1' });
  assert.deepEqual(await waitForResult(store, ids[2], { timeoutMs: 1000, pollMs: 20 }), { status: 'done', result: 'done 3' });
  assert.deepEqual(await waitForResult(store, ids[1], { timeoutMs: 150, pollMs: 20 }), { status: 'timeout' }, 'the deferred row has no result');
  const row = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(ids[1]);
  assert.equal(row.status, 'pending');
  assert.equal(row.result, null, 'no result written for a deferred row');

  // A later drain hands the deferred row over again, and only that one.
  const again = [];
  const n2 = await runOutbox(lease, async ({ requestId }) => { again.push(requestId); return 'done 2 later'; });
  assert.deepEqual(again, [ids[1]]);
  assert.equal(n2, 1);
  assert.deepEqual(await waitForResult(store, ids[1], { timeoutMs: 1000, pollMs: 20 }), { status: 'done', result: 'done 2 later' });
});

test('issue 14: a drain where every row defers ends and returns 0', async (t) => {
  const { DEFER } = await import('../../core/outbox.js');
  const s = scratch(t, 'issue14-');
  const store = open(s);
  const ids = [enqueue(store, { kind: 'k', payload: 1 }), enqueue(store, { kind: 'k', payload: 2 })];
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  for (let round = 0; round < 3; round += 1) {
    const seen = [];
    const n = await runOutbox(lease, async ({ requestId }) => { seen.push(requestId); return DEFER; });
    assert.equal(n, 0, `round ${round}: nothing completed`);
    assert.deepEqual(seen, ids, `round ${round}: each row handed over once per drain`);
  }
  const rows = store.db.prepare(`SELECT status FROM outbox ORDER BY seq`).all().map((r) => r.status);
  assert.deepEqual(rows, ['pending', 'pending']);
});

test('issue 14: a row queued during a drain behind a deferred row is handed over in the same drain', async (t) => {
  const { DEFER } = await import('../../core/outbox.js');
  const s = scratch(t, 'issue14-');
  const store = open(s);
  const first = enqueue(store, { kind: 'add', payload: {} });
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  let later = null;
  const seen = [];
  const n = await runOutbox(lease, async ({ requestId, kind }) => {
    seen.push(kind);
    if (requestId === first) {
      later = enqueue(store, { kind: 'hello', payload: {} });
      return DEFER;
    }
    return 'sent';
  });
  assert.deepEqual(seen, ['add', 'hello']);
  assert.equal(n, 1);
  assert.deepEqual(await waitForResult(store, later, { timeoutMs: 1000, pollMs: 20 }), { status: 'done', result: 'sent' });
});

// ---- inCommit (issue 14 review round, R3) ----
// work/issue-14-tools/interface-round2.md R3: a handler may return
// inCommit(fn). Inside the drain's own pinned result commit, the drain checks
// the row is still pending; only then it runs fn(store) and writes its return
// value as the row's result. If the row is no longer pending, fn does not run
// and nothing is written.

const resultOf = (store, id) => {
  const row = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(id);
  return { status: row.status, result: row.result == null ? null : JSON.parse(row.result) };
};
const stateOf = (store, key) => store.getState(key);

test('issue 14 R3: inCommit runs fn once inside the result commit and writes its return value as the result', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  const id = enqueue(store, { kind: 'add', payload: {} });
  const seen = [];
  const n = await runOutbox(lease, async () =>
    inCommit((st) => {
      seen.push({ inTransaction: st.db.isTransaction, pending: resultOf(st, id).status });
      st.setState('in-commit-wrote', 'yes');
      return { status: 'added', n: 1 };
    }),
  );
  assert.equal(n, 1);
  assert.deepEqual(seen, [{ inTransaction: true, pending: 'pending' }], 'fn ran once, inside a transaction, while the row was pending');
  assert.deepEqual(resultOf(store, id), { status: 'done', result: { status: 'added', n: 1 } });
  assert.equal(stateOf(store, 'in-commit-wrote'), 'yes', "fn's writes are committed");
});

test('issue 14 R3: a row cancelled before the commit: fn does not run and nothing is written', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const lease = holderLease(s, store);
  assert.equal(lease.tryAcquire(), true);
  const id = enqueue(store, { kind: 'add', payload: {} });
  const next = enqueue(store, { kind: 'add', payload: {} });
  let ran = 0;
  await runOutbox(lease, async ({ requestId }) => {
    if (requestId === id) {
      // Cancelled after the drain picked the row, as the friends tool's remove does.
      store.db.prepare(`UPDATE outbox SET status = 'done', result = ? WHERE request_id = ?`).run(JSON.stringify({ status: 'cancelled' }), id);
    }
    return inCommit((st) => {
      ran += 1;
      st.setState(`wrote-${requestId}`, 'yes');
      return { status: 'added' };
    });
  });
  assert.equal(ran, 1, 'fn ran for the next row only');
  assert.deepEqual(resultOf(store, id), { status: 'done', result: { status: 'cancelled' } }, 'the cancelled result stays');
  assert.equal(stateOf(store, `wrote-${id}`), null, 'nothing of fn was written for the cancelled row');
  assert.deepEqual(resultOf(store, next), { status: 'done', result: { status: 'added' } }, 'the drain went on');
});

test('issue 14 R3: a lease lost before the commit: fn does not run, nothing is written, and the row stays pending', async (t) => {
  const s = scratch(t);
  const { storeA, storeB, a, b } = stalePair(s);
  assert.equal(a.tryAcquire(), true);
  const id = enqueue(storeA, { kind: 'add', payload: {} });
  let ran = 0;
  await assert.rejects(
    runOutbox(a, async () => {
      await waitFor(() => b.tryAcquire() === true, { timeoutMs: 3000, what: 'B to take over' });
      return inCommit((st) => {
        ran += 1;
        st.setState('wrote-old', 'yes');
        return { status: 'added' };
      });
    }),
    (e) => e.code === 'AGENT_MSG_LEASE_LOST',
  );
  assert.equal(ran, 0, 'fn did not run');
  assert.equal(stateOf(storeB, 'wrote-old'), null);
  assert.equal(resultOf(storeB, id).status, 'pending', 'the row stays pending for the new holder');

  assert.equal(await runOutbox(b, async () => inCommit(() => ({ status: 'by B' }))), 1);
  assert.deepEqual(resultOf(storeB, id), { status: 'done', result: { status: 'by B' } });
});

test('issue 14 R3: a drain whose Lease took the lease again under a new generation does not run fn', async (t) => {
  const s = scratch(t);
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
  await waitFor(() => started === 1, { timeoutMs: 2000, what: 'the old handler to start' });
  await waitFor(() => b.tryAcquire() === true, { timeoutMs: 3000, what: 'B to take over' });
  assert.equal(a.check(), false);
  b.release();
  assert.equal(a.tryAcquire(), true, 'A takes the lease again');
  letGo();
  await assert.rejects(oldDrain, (e) => e.code === 'AGENT_MSG_LEASE_LOST');
  assert.equal(ran, 0, 'fn of the old generation did not run');
  assert.equal(resultOf(storeA, id).status, 'pending');
});
