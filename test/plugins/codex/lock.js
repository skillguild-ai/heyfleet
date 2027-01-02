// Shared by lock-clock.test.js and lock-wake.test.js (not a test file): a
// deterministic SQLite write-lock handoff using DatabaseSync.setAuthorizer, and
// a clock that says "400 ms before expiry" while the marker file is missing and
// "400 ms after expiry" once it exists. A time read before waiting for the
// lock sees the notice as current; a time read after taking the lock sees it
// expired.
//
// node:sqlite is synchronous, so no JavaScript runs on this thread while SQLite
// waits on busy_timeout. Instead, a dedicated writer connection holds BEGIN
// IMMEDIATE, a third tester connection (timeout: 0) confirms the write lock is
// held ('database is locked'), and the target connection's authorizer runs
// right before its own BEGIN asks SQLite for the lock: it verifies the lock is
// still held and the target is not yet in a transaction, writes the marker so
// markerClock flips past expiry, and commits the writer so the target proceeds
// immediately. PRAGMA busy_timeout === 5000 is checked before and after with no
// authorizer attached so a zeroed busy timeout fails by assertion without
// re-entrant authorizer calls (2027-01-02).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, constants } from 'node:sqlite';
import { scratch } from '../../core/helpers/procs.js';
import { T0, HOUR } from '../../core/helpers/messages.js';
import { codexStore, transcript } from './helpers.js';

export const EXPIRES = T0 + HOUR; // the seeded notice's expiry
const BEFORE = EXPIRES - 400;
const AFTER = EXPIRES + 400;
const STORE_BUSY_TIMEOUT_MS = 5000;

const busyTimeoutOf = (db) => Object.values(db.prepare('PRAGMA busy_timeout').get())[0];

// Arms a deterministic write-lock handoff. Pass `db` when the caller already
// holds the target connection (waker tests), or `{ interceptOpen: true }` when
// the code under test opens its own store synchronously (hintFor).
export function holdWriteLock(w, { db = null, interceptOpen = false } = {}) {
  assert.ok(db !== null || interceptOpen, 'holdWriteLock needs db or interceptOpen');
  const writer = new DatabaseSync(w.ctx.file, { timeout: 0 });
  const tester = new DatabaseSync(w.ctx.file, { timeout: 0 });
  const record = {
    busyTimeoutBefore: null,
    busyTimeoutAfter: null,
    taken: null,
    step: null,
  };
  let targetDb = db;
  let armed = false;
  let restored = false;

  const origExec = interceptOpen ? DatabaseSync.prototype.exec : null;
  const origClose = interceptOpen ? DatabaseSync.prototype.close : null;

  const lockAnswer = () => {
    try {
      tester.exec('BEGIN IMMEDIATE');
      tester.exec('ROLLBACK');
      return 'the lock was free';
    } catch (error) {
      return error.message;
    }
  };

  const releaseWriter = () => {
    if (writer.isTransaction) writer.exec('COMMIT');
  };

  const authorizer = (action, arg1) => {
    if (!writer.isTransaction) return constants.SQLITE_OK;
    if (action === constants.SQLITE_TRANSACTION && arg1 === 'BEGIN' && record.step === null) {
      const lock = lockAnswer();
      const targetInTransaction = targetDb.isTransaction;
      fs.writeFileSync(w.marker, 'released');
      releaseWriter();
      record.step = {
        lock,
        targetInTransaction,
        markerWritten: fs.existsSync(w.marker),
        released: !writer.isTransaction,
      };
    }
    return constants.SQLITE_OK;
  };

  const armTarget = (connection) => {
    targetDb = connection;
    record.busyTimeoutBefore = busyTimeoutOf(targetDb);
    writer.exec('BEGIN IMMEDIATE');
    record.taken = lockAnswer();
    targetDb.setAuthorizer(authorizer);
    armed = true;
  };

  const readBusyAfter = () => {
    if (targetDb?.isOpen && record.busyTimeoutAfter === null) {
      if (armed) {
        targetDb.setAuthorizer(null);
        armed = false;
      }
      record.busyTimeoutAfter = busyTimeoutOf(targetDb);
    }
  };

  const restorePrototype = () => {
    if (!interceptOpen || restored) return;
    DatabaseSync.prototype.exec = origExec;
    DatabaseSync.prototype.close = origClose;
    restored = true;
  };

  const disarm = () => {
    if (armed && targetDb?.isOpen) {
      targetDb.setAuthorizer(null);
      armed = false;
    }
    readBusyAfter();
    restorePrototype();
    if (writer.isTransaction) writer.exec('ROLLBACK');
  };

  w.s.onCleanup(() => {
    try {
      disarm();
    } finally {
      if (writer.isOpen) writer.close();
      if (tester.isOpen) tester.close();
    }
  });

  if (interceptOpen) {
    // Wait until openStore finishes its own schema setup COMMIT so the write
    // lock fires on the target operation's BEGIN IMMEDIATE rather than on
    // openStore's constructor transaction.
    DatabaseSync.prototype.exec = function exec(sql) {
      const result = origExec.call(this, sql);
      if (
        targetDb === null &&
        this !== writer &&
        this !== tester &&
        sql === 'COMMIT' &&
        this.location() === w.ctx.file
      ) {
        armTarget(this);
      }
      return result;
    };
    DatabaseSync.prototype.close = function close() {
      if (this === targetDb) {
        if (armed && this.isOpen) {
          this.setAuthorizer(null);
          armed = false;
        }
        if (this.isOpen && record.busyTimeoutAfter === null) {
          record.busyTimeoutAfter = busyTimeoutOf(this);
        }
      }
      return origClose.call(this);
    };
  } else {
    armTarget(db);
  }

  return {
    record,
    disarm,
    assertStep() {
      disarm();
      assert.equal(record.taken, 'database is locked', 'set-up: the writer connection held the write lock');
      assert.notEqual(record.step, null, 'set-up: the target connection asked for BEGIN while the write lock was held');
      assert.equal(record.step.lock, 'database is locked', 'set-up: the tester still saw the lock held at BEGIN');
      assert.equal(record.step.targetInTransaction, false, 'set-up: the target was not yet in a transaction at BEGIN');
      assert.equal(record.step.markerWritten, true, 'set-up: the marker was written before releasing the lock');
      assert.equal(record.step.released, true, 'set-up: the writer released the lock by committing');
      assert.equal(record.busyTimeoutBefore, STORE_BUSY_TIMEOUT_MS, 'set-up: busy_timeout is 5000 ms before the lock step');
      assert.equal(record.busyTimeoutAfter, STORE_BUSY_TIMEOUT_MS, 'set-up: busy_timeout is 5000 ms after the lock step');
    },
  };
}

// The clock described above. reads records, per call, whether the lock was released.
export function markerClock(marker) {
  const reads = [];
  const clock = () => {
    const released = fs.existsSync(marker);
    reads.push(released);
    return released ? AFTER : BEFORE;
  };
  return { clock, reads };
}

export function world(t) {
  const s = scratch(t, 'issue16-lock-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const marker = path.join(s.dir, 'released');
  return { s, home, ctx, marker, desktop: transcript(s.dir, 'Codex Desktop') };
}
