// Tests of the time in the hint hook: the time is read
// after the write lock is taken, not before waiting for it.
// Requirement: hintFor({ input, env, home, now, clock })
//   reads clock() inside the write transaction when `now` is not given.
//   (The same guard for the wake is in lock-wake.test.js; the desktop
//   notifier these tests also covered is gone.)
// The fault these tests came from: a notice about 400 ms
//   from expiry, a second process holding the write lock for 800 ms: the hook
//   hinted after expiry, the notifier fired late.
// Spec: docs/design.md normative rules under the wake table (check again that the
//   notice is unexpired before announcing); openspec/specs/secure-messages/spec.md "No
//   duplicates, nothing stale" (expired at or after expires).
//
// So that no margin of real time decides the result, the clock given to the
// code under test looks at the world (lock.js): a second process holds the
// store's write lock for 800 ms, writes a marker file and only then commits;
// the clock says "400 ms before expiry" while the marker is missing and "400
// ms after expiry" once it exists. Each call starts while the lock is held
// (checked: no marker). Only a chat with an identity gets a hint,
// so chat-1 holds kq/home (core setChat, as whoami leaves it).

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
  const { clock } = markerClock(w.marker);
  const out = hintFor({ input: hookInput({ session: 'chat-1', transcriptPath: w.desktop }), env: {}, home: w.home, clock });
  assert.deepEqual(JSON.parse(out), hintObject('heyfleet: 1 unread for kq'));
});

test('hintFor with no now, started while another process holds the write lock past expiry: no hint, nothing claimed', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  await setIdentity(w.ctx.store, 'chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', expires: EXPIRES }]);
  const { clock } = markerClock(w.marker);
  const holder = await holdWriteLock(t, w.ctx.file, w.marker);
  assert.equal(fs.existsSync(w.marker), false, 'set-up: the lock is still held as the call starts');
  const out = hintFor({ input: hookInput({ session: 'chat-1', transcriptPath: w.desktop }), env: {}, home: w.home, clock });
  assert.equal(out, '', 'the notice expired while the call waited for the lock');
  assert.equal((await holder.exited).code, 0, 'the holder committed');

  // Nothing was claimed in chat-1: at a time before expiry it is hinted there.
  const later = hintFor({ input: hookInput({ session: 'chat-1', transcriptPath: w.desktop }), env: {}, home: w.home, now: EXPIRES - 1000 });
  assert.deepEqual(JSON.parse(later), hintObject('heyfleet: 1 unread for kq'));
});
