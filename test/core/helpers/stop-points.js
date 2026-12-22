// Stop points for the tests of `heyfleet connect`: they run another party (a rotate, a
// connect, a removal) at an exact point of the code under test, without a hook
// in the product and without a timer. DatabaseSync.prototype is wrapped, each
// statement is recognised by what it does to `friends`, and the other party
// runs synchronously there, on its own connections. While it runs, its own
// statements are not looked at. Everything is put back when the test ends.
// Not a test file (no .test.js suffix).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROTATE_CHILD = fileURLToPath(new URL('./rotate-child.js', import.meta.url));
const SETUP_CHILD = fileURLToPath(new URL('./setup-child.js', import.meta.url));
const WRITES_FRIENDS = /\b(?:INSERT|REPLACE|UPDATE|DELETE)\b[^;]*?\bfriends\b/i;
const READS_FRIENDS = /^\s*SELECT\b[^;]*\bfriends\b/i;
const COMMITS = /^\s*(?:COMMIT|END)\b/i;

const real = (file) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
};

// Calls seen({ db, sql, args, op, file }) after each statement ran, and
// before(...) with the same right before it runs.
function watchSql(t, seen, before = () => {}) {
  const proto = DatabaseSync.prototype;
  const { prepare, exec } = proto;
  let quiet = false;
  const tell = (event, listener = seen) => {
    if (quiet) return;
    quiet = true;
    try {
      listener({ ...event, file: real(event.db.location()) });
    } finally {
      quiet = false;
    }
  };
  proto.exec = function watchedExec(sql) {
    const out = exec.call(this, sql);
    tell({ db: this, sql, args: [], op: 'exec' });
    return out;
  };
  proto.prepare = function watchedPrepare(sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest);
    const db = this;
    for (const op of ['run', 'get', 'all']) {
      const original = statement[op];
      statement[op] = (...args) => {
        tell({ db, sql, args, op }, before);
        const out = original.apply(statement, args);
        tell({ db, sql, args, op });
        return out;
      };
    }
    return statement;
  };
  const stop = () => {
    proto.prepare = prepare;
    proto.exec = exec;
  };
  t.after(stop);
  return stop;
}

// Runs fn once, right after the first list of friends was read from
// storeFile. The read that opens every store (friends joined with cards) is
// not that list.
export function afterFriendsAreRead(t, storeFile, fn) {
  let fired = 0;
  const stop = watchSql(t, ({ sql, op, file }) => {
    if (fired || op === 'exec' || file !== real(storeFile)) return;
    if (!READS_FRIENDS.test(sql) || /\bcards\b/i.test(sql)) return;
    fired += 1;
    fn();
  });
  return { stop, get fired() { return fired; } };
}

// Calls fn({ file, n }) each time a transaction that wrote to `friends` was
// committed (n counts them from 1), before the caller goes on.
export function afterFriendWrites(t, fn) {
  const written = new WeakSet();
  let n = 0;
  const stop = watchSql(t, ({ db, sql, op, file }) => {
    if (WRITES_FRIENDS.test(sql) && op !== 'all' && !/^\s*CREATE\b/i.test(sql) && !/CREATE TABLE/i.test(sql)) written.add(db);
    if (!written.has(db)) return;
    if (db.isTransaction) return;
    written.delete(db);
    if (!COMMITS.test(sql) && op === 'exec' && !WRITES_FRIENDS.test(sql)) return; // rolled back
    n += 1;
    fn({ file, n });
  });
  return { stop, get count() { return n; } };
}

// Runs fn({ first, second }) once inside one look of connect at a pair, which
// reads the friends of two stores: first and second are the harnesses in the
// order in which it reads them.
// - at 'between': after the reads of the first store, right before the first
//   read of the second one;
// - at 'during': right after the first read of the second store.
// afterWrites: not before both stores had a committed write to `friends`, so
// the look is the last one; without it, it is the first look.
export function insideOneLook(t, { at, afterWrites }, fn) {
  const written = new WeakSet();
  const committed = new Set();
  let first = null;
  let fired = 0;
  const isLook = ({ sql, op }) =>
    !fired && op !== 'exec' && READS_FRIENDS.test(sql) && !/\bcards\b/i.test(sql) && (!afterWrites || committed.size === 2);
  const fire = (file) => {
    fired += 1;
    fn({ first: harnessOf(first), second: harnessOf(file) });
  };
  const stop = watchSql(
    t,
    (event) => {
      const { db, sql, op, file } = event;
      if (WRITES_FRIENDS.test(sql) && op === 'run') written.add(db);
      if (written.has(db) && !db.isTransaction) {
        written.delete(db);
        committed.add(file);
        return;
      }
      if (at === 'during' && isLook(event) && first !== null && file !== first) fire(file);
    },
    (event) => {
      if (!isLook(event)) return;
      first ??= event.file;
      if (at === 'between' && event.file !== first) fire(event.file);
    },
  );
  return { stop, get fired() { return fired; } };
}

// Calls fn({ file }) at each statement that writes to `friends`, while its
// transaction is still open.
export function duringFriendWrites(t, fn) {
  const stop = watchSql(t, ({ db, sql, op, file }) => {
    if (op === 'run' && WRITES_FRIENDS.test(sql) && db.isTransaction) fn({ file });
  });
  return { stop };
}

// The harness whose store a file is: <home>/.heyfleet/<harness>/store.db.
export const harnessOf = (file) => path.basename(path.dirname(file));

// A whole `heyfleet rotate` in another process, with the fake gcloud and a
// fake Pub/Sub, finished before this returns. crash: true: it stops after the
// pending-rotation marker, before identity.json is replaced; 'after-switch':
// the process ends right after identity.json is replaced, with the marker set.
export function rotateInChild(h, harness, { crash = false } = {}) {
  const input = { harness, home: h.home, env: h.w.env, at: h.tick(), crash };
  const child = spawnSync(process.execPath, [ROTATE_CHILD, JSON.stringify(input)], { encoding: 'utf8', timeout: 60_000 });
  if (child.status !== 0) throw new Error(`rotate child: ${child.status} ${child.signal} ${child.stderr}`);
  return JSON.parse(child.stdout);
}

// A whole `heyfleet setup` with these options in another process, with fakes,
// finished before this returns.
export function setupInChild(h, harness, options) {
  const input = { harness, home: h.home, env: h.w.env, at: h.tick(), options };
  const child = spawnSync(process.execPath, [SETUP_CHILD, JSON.stringify(input)], { encoding: 'utf8', timeout: 60_000 });
  if (child.status !== 0) throw new Error(`setup child: ${child.status} ${child.signal} ${child.stderr}`);
  const result = JSON.parse(child.stdout);
  if (!result.ok) throw new Error(`setup child: ${JSON.stringify(result.problems)}`);
  return result;
}

// Makes the switch of identity.json (the rename of identity.next.json) fail
// while on; returns the function that puts it back. A rotate stopped there
// has set pending-rotation and still has its old keys.
export function failIdentitySwitch() {
  const { renameSync } = fs;
  fs.renameSync = (from, to) => {
    if (path.basename(String(to)) === 'identity.json') throw new Error('stopped before the switch (test)');
    return renameSync(from, to);
  };
  return () => {
    fs.renameSync = renameSync;
  };
}
