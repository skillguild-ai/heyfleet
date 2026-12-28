// A closed store as an older version left it, for the tests that a launch
// nobody asked for reads nothing (not a test file; 2026-12-28, the reviews of
// the change). The second review upgraded such a store through a relay: two
// setup reads, both -wal and -shm while SQLite had it open, gone again on
// close, and a schema one version newer. So the check is twofold: the side
// files are looked for over and over while the process runs (observed during
// the open), and the store's bytes are compared afterwards (a migration that
// left no side file still shows there).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../../core/store.js';
import { claimMailroomProcess } from '../../../plugins/codex/scripts/mailroom.js';
import { codexStoreFile } from './helpers.js';

// Made by the current code, with a claim (of its own token, or none when
// claim is false), closed, then one column of the current schema dropped
// (friends.jobs_since), so that any open by the current code adds it back and
// changes the file. No -wal or -shm is left. Gives the file, its bytes and the
// claimed token.
export function olderStore(s, home, { claim = true } = {}) {
  const file = codexStoreFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const store = openStore(file);
  const token = claim ? claimMailroomProcess(store) : null;
  store.close();
  if (claim) assert.ok(token, 'set-up: a claimed token');
  const db = new DatabaseSync(file);
  db.exec('ALTER TABLE friends DROP COLUMN jobs_since');
  db.close();
  for (const f of [`${file}-wal`, `${file}-shm`]) assert.equal(fs.existsSync(f), false, `set-up: no ${path.basename(f)} is left`);
  const bytes = fs.readFileSync(file);
  // That it is older: the current code's open of a copy changes the copy.
  const probe = path.join(s.dir, `probe-${path.basename(home)}`, 'store.db');
  fs.mkdirSync(path.dirname(probe), { recursive: true });
  fs.copyFileSync(file, probe);
  openStore(probe, { create: false }).close();
  assert.equal(fs.readFileSync(probe).equals(bytes), false, 'set-up: the store is older (an open by the current code upgrades it)');
  return { file, bytes, token };
}

// Throws as soon as the store has a -wal or -shm, or other bytes: for a
// waitFor that runs while the process runs. what names the case; also()
// adds the process's first message to the text.
export function storeUntouched(old, what, also = () => '') {
  for (const f of [`${old.file}-wal`, `${old.file}-shm`]) {
    if (fs.existsSync(f)) throw new Error(`${what}: ${path.basename(f)} was created (the store was opened) instead of an exit at once${also()}`);
  }
  if (!fs.readFileSync(old.file).equals(old.bytes)) throw new Error(`${what}: the older store was changed instead of an exit at once${also()}`);
  return true;
}

export function assertSameStore(old, what) {
  for (const f of [`${old.file}-wal`, `${old.file}-shm`]) {
    assert.equal(fs.existsSync(f), false, `${what}: ${path.basename(f)} must not be created (the store is not opened)`);
  }
  assert.equal(fs.readFileSync(old.file).equals(old.bytes), true, `${what}: the older store stays byte for byte as it was (not opened, not upgraded)`);
}
