// The outbox (design.md "Mailroom: one per identity"): tools in other
// processes of the same identity write a request here; only the lease
// holder carries it out and writes back the result. `submit` waits for that
// result, up to 10 s by default.

import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { leaseLostError } from './lease.js';

export function enqueue(store, { kind, payload, now = Date.now() } = {}) {
  if (typeof kind !== 'string' || kind === '') throw new TypeError('outbox: kind must be a non-empty string');
  const json = JSON.stringify(payload ?? null);
  const requestId = randomBytes(16).toString('hex');
  store.db
    .prepare(
      `INSERT INTO outbox (request_id, kind, payload, status, created) VALUES (?, ?, ?, 'pending', ?)`,
    )
    .run(requestId, kind, json, now);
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

// A handler returns DEFER to leave its row pending: the same drain goes on
// with the next row, and a later drain hands the deferred row over again
// (a hello whose card has not arrived, a publish that failed; issue 14).
export const DEFER = Symbol('agent-msg outbox defer');

// A handler returns inCommit(fn) when its own change must go in the same
// transaction as the row's completion (a friend add and the hello it queues;
// issue 14 review): the drain runs fn(store) inside its pinned result commit,
// only while the row is still pending, and writes fn's return value as the
// result. A row cancelled meanwhile runs nothing; a lost lease rolls it all
// back, so the next holder's replay applies it once.
const IN_COMMIT = Symbol('agent-msg outbox in-commit');

export function inCommit(fn) {
  if (typeof fn !== 'function') throw new TypeError('inCommit needs a function');
  return { [IN_COMMIT]: fn };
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

async function drainRow(lease, generation, row, handler) {
  const result = await handler({
    requestId: row.request_id,
    kind: row.kind,
    payload: JSON.parse(row.payload),
    created: row.created,
  });
  if (result === DEFER) return 0;
  const { changes } = lease.commit((store) => {
    if (lease.generation !== generation) throw leaseLostError();
    const apply = result?.[IN_COMMIT];
    let value = result;
    if (apply) {
      const pending = store.db
        .prepare(`SELECT 1 FROM outbox WHERE request_id = ? AND status = 'pending'`)
        .get(row.request_id);
      if (!pending) return { changes: 0 };
      value = apply(store);
    }
    return store.db
      .prepare(`UPDATE outbox SET status = 'done', result = ? WHERE request_id = ? AND status = 'pending'`)
      .run(JSON.stringify(value ?? null), row.request_id);
  });
  return Number(changes);
}

// Drains only the single pending outbox row matching requestId under the
// pinned lease generation, leaving every other pending row untouched.
export async function runOutboxRequest(lease, requestId, handler) {
  if (!lease.check()) throw leaseLostError();
  if (typeof requestId !== 'string' || requestId === '') return 0;
  const generation = lease.generation;
  const row = lease.store.db
    .prepare(`SELECT seq, request_id, kind, payload, created FROM outbox WHERE request_id = ? AND status = 'pending'`)
    .get(requestId);
  if (!row) return 0;
  return drainRow(lease, generation, row, handler);
}

async function drain(lease, generation, handler) {
  const stillMine = () => lease.check() && lease.generation === generation;
  const db = lease.store.db;
  const next = db.prepare(
    `SELECT seq, request_id, kind, payload, created FROM outbox
     WHERE status = 'pending' AND seq > ? ORDER BY seq LIMIT 1`,
  );
  let completed = 0;
  let after = 0;
  for (;;) {
    if (!stillMine()) throw leaseLostError();
    const row = next.get(after);
    if (!row) return completed;
    after = row.seq;
    completed += await drainRow(lease, generation, row, handler);
  }
}
