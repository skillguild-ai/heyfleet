// The mailroom lease (docs/design.md "Mailroom: one per identity"): one row in
// the identity's database with holder, generation and heartbeat.
//
// - Take-over is one statement: UPDATE ... SET generation = generation + 1
//   WHERE heartbeat < now - takeoverMs. At most one process wins it.
// - The holder renews the heartbeat every renewMs on its own timer, only
//   while the generation is still its own.
// - Before every commit (inside the same transaction) and every
//   acknowledgement, the holder checks its generation. If it changed, the
//   holder stops at once: a paused holder that resumes after a take-over
//   commits and acknowledges nothing.
//
// Take-over, renewal, check and ack use the lease's own connection, which
// never has a statement left open. A read cursor still open on store.db
// pins an old snapshot (SQLite snapshot isolation), and a check made
// through it could miss a take-over.

import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const LEASE_LOST = 'HEYFLEET_LEASE_LOST';
export const DEFAULT_TAKEOVER_MS = 45_000;
export const DEFAULT_RENEW_MS = 15_000;
const SQLITE_BUSY = 5;
const BUSY_TIMEOUT_MS = 5000;

export function leaseLostError() {
  const error = new Error('heyfleet: this process no longer holds the mailroom lease');
  error.code = LEASE_LOST;
  return error;
}

export class Lease {
  #store;
  #db = null; // the lease's own connection
  #holder;
  #takeoverMs;
  #renewMs;
  #clock;
  #onLost;
  #generation = null;
  #state = 'idle'; // idle | held | lost | released
  #timer = null;

  constructor(
    store,
    {
      holder = `${os.hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`,
      takeoverMs = DEFAULT_TAKEOVER_MS,
      renewMs = DEFAULT_RENEW_MS,
      clock = Date.now,
      onLost,
    } = {},
  ) {
    this.#store = store;
    this.#holder = holder;
    this.#takeoverMs = takeoverMs;
    this.#renewMs = renewMs;
    this.#clock = clock;
    this.#onLost = onLost;
  }

  get store() {
    return this.#store;
  }

  get held() {
    return this.#state === 'held';
  }

  get generation() {
    return this.#generation;
  }

  tryAcquire() {
    if (this.#state === 'held') return this.check();
    const now = this.#clock();
    let row;
    try {
      row = this.#connection()
        .prepare(
          `UPDATE lease SET holder = ?, generation = generation + 1, heartbeat = ?
           WHERE one = 1 AND heartbeat < ? RETURNING generation`,
        )
        .get(this.#holder, now, now - this.#takeoverMs);
    } catch (error) {
      if ((error.errcode & 0xff) === SQLITE_BUSY) return false;
      throw error;
    }
    if (!row) return false;
    this.#generation = row.generation;
    this.#state = 'held';
    this.#timer = setInterval(() => this.#renew(), this.#renewMs);
    this.#timer.unref();
    return true;
  }

  check() {
    if (this.#state !== 'held') return false;
    if (this.#storedGeneration(this.#connection()) === this.#generation) return true;
    this.#lose();
    return false;
  }

  // Runs fn(store) in one BEGIN IMMEDIATE transaction on store.db, after
  // checking the generation inside that transaction (the write lock gives
  // it the newest snapshot, or fails if its snapshot is old).
  commit(fn) {
    if (this.#state !== 'held') throw leaseLostError();
    const db = this.#store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#storedGeneration(db) !== this.#generation) {
        this.#lose();
        throw leaseLostError();
      }
      const result = fn(this.#store);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  async ack(fn) {
    if (!this.check()) throw leaseLostError();
    return await fn();
  }

  release() {
    this.#stopTimer();
    if (this.#state === 'held') {
      try {
        this.#connection()
          .prepare('UPDATE lease SET holder = NULL, heartbeat = 0 WHERE one = 1 AND generation = ?')
          .run(this.#generation);
      } catch {
        // The heartbeat then simply runs out after takeoverMs.
      }
    }
    this.#state = 'released';
    if (this.#db?.isOpen) this.#db.close();
    this.#db = null;
  }

  #connection() {
    if (!this.#db) this.#db = new DatabaseSync(this.#store.file, { timeout: BUSY_TIMEOUT_MS });
    return this.#db;
  }

  #storedGeneration(db) {
    return db.prepare('SELECT generation FROM lease WHERE one = 1').get().generation;
  }

  #renew() {
    if (this.#state !== 'held') return;
    let changes;
    try {
      ({ changes } = this.#connection()
        .prepare('UPDATE lease SET heartbeat = ? WHERE one = 1 AND generation = ?')
        .run(this.#clock(), this.#generation));
    } catch {
      return; // busy: try again on the next tick
    }
    if (changes === 0) this.#lose();
  }

  #lose() {
    if (this.#state !== 'held') return;
    this.#state = 'lost';
    this.#stopTimer();
    this.#onLost?.();
  }

  #stopTimer() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
