// The outbox (design.md "Mailroom: one per identity"): tools in other
// processes of the same identity write a request here; only the lease
// holder carries it out and writes back the result. `submit` waits for that
// result, up to 10 s by default.

import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { leaseLostError } from './lease.js';

export function enqueue(store, { kind, payload } = {}) {
  if (typeof kind !== 'string' || kind === '') throw new TypeError('outbox: kind must be a non-empty string');
  const json = JSON.stringify(payload ?? null);
  const requestId = randomBytes(16).toString('hex');
  store.db
    .prepare(
      `INSERT INTO outbox (request_id, kind, payload, status, created) VALUES (?, ?, ?, 'pending', ?)`,
    )
    .run(requestId, kind, json, Date.now());
  return requestId;
}

export async function waitForResult(store, requestId, { timeoutMs = 10000, pollMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const query = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?');
  for (;;) {
    const row = query.get(requestId);
    if (row?.status === 'done') return { status: 'done', result: JSON.parse(row.result) };
    const left = deadline - Date.now();
    if (left <= 0) return { status: 'timeout' };
    await sleep(Math.min(pollMs, left));
  }
}

export async function submit(store, request = {}, options = {}) {
  const requestId = enqueue(store, request);
  return { requestId, ...(await waitForResult(store, requestId, options)) };
}

// One drain per lease generation at a time, so a request goes to the
// handler once per drain. A second call while one runs returns 0 at once.
const draining = new WeakMap(); // lease -> Set of generations being drained

// The drain pins the generation it started with. Before each row, and inside
// the commit of each result, that generation must still be the stored one:
// a drain whose holder lost the lease, even if the same Lease object took it
// again since, writes nothing more.
//
// After a take-over, the new holder may hand the same pending request to its
// handler again, because a local commit cannot undo a publish. So the
// publisher (issue 14) must reuse one stable message id for a request, and
// Google sees a retry, not a second notice.
export async function runOutbox(lease, handler) {
  if (!lease.check()) throw leaseLostError();
  const generation = lease.generation;
  if (!draining.has(lease)) draining.set(lease, new Set());
  const running = draining.get(lease);
  if (running.has(generation)) return 0;
  running.add(generation);
  try {
    return await drain(lease, generation, handler);
  } finally {
    running.delete(generation);
  }
}

async function drain(lease, generation, handler) {
  const stillMine = () => lease.check() && lease.generation === generation;
  const db = lease.store.db;
  const next = db.prepare(
    `SELECT request_id, kind, payload FROM outbox WHERE status = 'pending' ORDER BY seq LIMIT 1`,
  );
  let completed = 0;
  for (;;) {
    if (!stillMine()) throw leaseLostError();
    const row = next.get();
    if (!row) return completed;
    const result = await handler({
      requestId: row.request_id,
      kind: row.kind,
      payload: JSON.parse(row.payload),
    });
    const { changes } = lease.commit((store) => {
      if (lease.generation !== generation) throw leaseLostError();
      return store.db
        .prepare(`UPDATE outbox SET status = 'done', result = ? WHERE request_id = ? AND status = 'pending'`)
        .run(JSON.stringify(result ?? null), row.request_id);
    });
    completed += Number(changes);
  }
}
