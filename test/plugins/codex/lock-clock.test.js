// Tests of the time in the hint hook: the time is read
// after the write lock is taken, not before waiting for it.
// Requirement: hintFor({ input, env, home, now, clock })
//   reads clock() inside the write transaction when `now` is not given.
//   (The same guard for the wake is in lock-wake.test.js; the desktop
//   notifier these tests also covered is gone.)
// The fault these tests came from: a notice close to expiry, with another
//   writer holding the write lock past expiry: the hook hinted after expiry.
// Spec: docs/design.md normative rules under the wake table (check again that the
//   notice is unexpired before announcing); openspec/specs/secure-messages/spec.md "No
//   duplicates, nothing stale" (expired at or after expires).
//
// So that no real time decides the result, lock.js uses a deterministic SQLite
// write-lock handoff via DatabaseSync.setAuthorizer: a writer connection holds
// BEGIN IMMEDIATE, writes the marker file at hintFor's BEGIN, and commits so
// hintFor proceeds immediately; markerClock returns "400 ms before expiry"
// while the marker is missing and "400 ms after expiry" once it exists.
// Only a chat with an identity gets a hint, so chat-1 holds kq/home (core
// setChat, as whoami leaves it).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { hookInput, hintObject, setIdentity } from './helpers.js';
import { EXPIRES, holdWriteLock, markerClock, world } from './lock.js';

// ------------------------------------------------------------ the hint

test('hintFor with no now, without a lock: the clock says current, so it hints', async (t) => {
  const w = world(t);
  await setIdentity(w.ctx.store, 'chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', expires: EXPIRES }]);
  const { clock, reads } = markerClock(w.marker);
  const out = hintFor({ input: hookInput({ session: 'chat-1', transcriptPath: w.desktop }), env: {}, home: w.home, clock });
  assert.deepEqual(JSON.parse(out), hintObject('heyfleet: 1 unread for kq'));
  assert.ok(reads.length >= 1, 'the clock was read');
  assert.ok(reads.every((released) => released === false), 'every read saw the time before expiry');
});

test('hintFor with no now, started while another process holds the write lock past expiry: no hint, nothing claimed', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  await setIdentity(w.ctx.store, 'chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', expires: EXPIRES }]);
  const { clock, reads } = markerClock(w.marker);
  const lock = holdWriteLock(w, { interceptOpen: true });
  assert.equal(fs.existsSync(w.marker), false, 'set-up: the lock is still held as the call starts');
  let out;
  try {
    out = hintFor({ input: hookInput({ session: 'chat-1', transcriptPath: w.desktop }), env: {}, home: w.home, clock });
  } finally {
    lock.disarm();
  }
  lock.assertStep();
  assert.ok(reads.length >= 1, 'the clock was read');
  assert.ok(reads.every(Boolean), `every clock read happened after the lock was released (reads: ${JSON.stringify(reads)})`);
  assert.equal(out, '', 'the notice expired while the call waited for the lock');

  // Nothing was claimed in chat-1: at a time before expiry it is hinted there.
  const later = hintFor({ input: hookInput({ session: 'chat-1', transcriptPath: w.desktop }), env: {}, home: w.home, now: EXPIRES - 1000 });
  assert.deepEqual(JSON.parse(later), hintObject('heyfleet: 1 unread for kq'));
});
