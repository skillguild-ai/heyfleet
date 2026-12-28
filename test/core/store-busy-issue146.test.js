// openStore(file, { busyTimeoutMs }): how long the store's connection waits
// for another writer's lock, the opening's own one included (2026-12-28: the
// Codex tool server opens a store for a clean-up before its lease, and a
// caller that tries again later passes 0, so that no try waits five seconds).
//
// The interface: openStore(file, { busyTimeoutMs: 0 }) opens a store whose
// connection waits for no lock; left out, the wait is 5000 ms as before. The
// open itself takes the write lock (its schema runs under BEGIN IMMEDIATE),
// so with 0 an open while another connection holds the lock throws a busy
// error.
//
// Written from the interface only. No clock decides a result: the wait is
// read from SQLite's own setting, and the held lock makes the open fail.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../core/store.js';
import { scratch } from './helpers/procs.js';

const SQLITE_BUSY = 5;
const busyTimeoutOf = (store) => Object.values(store.db.prepare('PRAGMA busy_timeout').get())[0];

test('openStore(file, { busyTimeoutMs }) sets the connection\'s busy timeout: 0, 250, and 5000 when left out', { timeout: 30_000 }, (t) => {
  const s = scratch(t, 'issue146-store-busy-');
  const file = path.join(s.dir, 'store.db');
  for (const [what, options, expected] of [
    ['left out', {}, 5000],
    ['0', { busyTimeoutMs: 0 }, 0],
    ['250', { busyTimeoutMs: 250 }, 250],
    ['0, with create: false', { busyTimeoutMs: 0, create: false }, 0],
  ]) {
    const store = openStore(file, options);
    try {
      assert.equal(busyTimeoutOf(store), expected, `${what}: PRAGMA busy_timeout is ${expected}`);
    } finally {
      store.close();
    }
  }
});

test('openStore(file, { busyTimeoutMs: 0 }) on an existing store whose write lock another connection holds throws a busy error at the open', { timeout: 30_000 }, (t) => {
  const s = scratch(t, 'issue146-store-busy-');
  const file = path.join(s.dir, 'store.db');
  openStore(file).close();
  const other = new DatabaseSync(file);
  s.onCleanup(() => {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  });
  other.exec('BEGIN IMMEDIATE');
  for (const options of [{ busyTimeoutMs: 0 }, { busyTimeoutMs: 0, create: false }]) {
    let opened = null;
    let error = null;
    try {
      opened = openStore(file, options);
    } catch (e) {
      error = e;
    }
    opened?.close();
    assert.ok(error, `${JSON.stringify(options)}: the open throws while another connection holds the write lock`);
    assert.equal(error.errcode & 0xff, SQLITE_BUSY, `${JSON.stringify(options)}: a busy error (got ${error.message}, errcode ${error.errcode})`);
  }
  other.exec('COMMIT');
  const store = openStore(file, { busyTimeoutMs: 0 });
  store.close(); // the contrast: once the lock is gone, it opens
});
