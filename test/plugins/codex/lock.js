// Shared by lock-clock.test.js and lock-wake.test.js (not a test file): a
// second process that holds the store's write lock (BEGIN IMMEDIATE) for a
// while, writes a marker file, and only then commits; and a clock that says
// "400 ms before expiry" while the marker is missing and "400 ms after
// expiry" once it exists. A time read before waiting for the lock sees the
// notice as current; a time read after taking the lock sees it expired.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { T0, HOUR } from '../../core/helpers/messages.js';
import { codexStore, transcript } from './helpers.js';

export const EXPIRES = T0 + HOUR; // the seeded notice's expiry
const BEFORE = EXPIRES - 400;
const AFTER = EXPIRES + 400;

const HOLDER = `
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const [file, marker, holdMs] = process.argv.slice(1);
const db = new DatabaseSync(file, { timeout: 5000 });
db.exec('BEGIN IMMEDIATE');
process.stdout.write('locked\\n');
setTimeout(() => {
  fs.writeFileSync(marker, 'released');
  db.exec('COMMIT');
  db.close();
  process.exit(0);
}, Number(holdMs));
`;

// Starts the lock holder and resolves once it holds the write lock.
export async function holdWriteLock(t, file, marker, holdMs = 800) {
  const child = spawn(process.execPath, ['-e', HOLDER, file, marker, String(holdMs)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { err += d; });
  await waitFor(() => out.includes('locked') || child.exitCode !== null, { timeoutMs: 10_000, intervalMs: 2, what: 'the lock holder' });
  assert.ok(out.includes('locked'), `set-up: the holder took the write lock; stderr: ${err}`);
  return { exited };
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

