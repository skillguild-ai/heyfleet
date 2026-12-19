// Tests for issue 16.1: the wake reads the time after the write lock is
// taken (carried over from review round 1 of PR 39, must-fix 2, from the
// desktop notifier to the wake).
// Requirement: work/issue-16-codex/interface-round3.md "R5 new: the wake":
//   wakeDue({ lease, queue, now, clock }) reads the time inside lease.commit's
//   write transaction unless `now` is given; startWaker passes its clock to
//   every round. interface-round2.md "R4 and R5: the time is read after the
//   write lock".
// Review: work/review-pr-39/review.md, second must-fix.
// Spec: design.md normative rules under the wake table (check again that the
//   notice is unexpired before announcing); specs/secure-messages/spec.md "No
//   duplicates, nothing stale" (expired at or after expires).
// How the lock and the clock work: see lock.js. Each call starts while the
// lock is held (checked: no marker yet).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { wakeDue, startWaker } from '../../../plugins/codex/scripts/waker.js';
import { bindFor } from '../../../plugins/codex/scripts/bind.js';
import { attemptCount } from '../../../core/notices.js';
import { waitFor } from '../../core/helpers/procs.js';
import { T0 } from '../../core/helpers/messages.js';
import { toolCall, queueRecorder, unreadLine } from './helpers.js';
import { EXPIRES, holdWriteLock, markerClock, world } from './lock.js';

// ------------------------------------------------------------ the wake (R5)

// kb bound to chat-1, as the PostToolUse hook leaves it.
function bindKb(w) {
  assert.equal(bindFor({ input: toolCall({ session: 'chat-1', transcriptPath: w.desktop, args: { bot: 'kb' } }), env: {}, home: w.home, now: T0 }), 'kb');
}

test('R5 wakeDue with no now, without a lock: the clock says current, so it wakes', async (t) => {
  const w = world(t);
  bindKb(w);
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true, expires: EXPIRES }]);
  const { clock } = markerClock(w.marker);
  const q = queueRecorder(true);
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, clock }), [{ bot: 'kb', chat: 'chat-1', ok: true }]);
  assert.ok(q.calls[0][1].startsWith(unreadLine(1, 'kb')));
});

test('R5 wakeDue with no now, started while another process holds the write lock past expiry: nothing queued or recorded', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  bindKb(w);
  const [kb] = await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true, expires: EXPIRES }]);
  const { clock } = markerClock(w.marker);
  const q = queueRecorder(true);
  const holder = await holdWriteLock(t, w.ctx.file, w.marker);
  assert.equal(fs.existsSync(w.marker), false, 'set-up: the lock is still held as the call starts');
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, clock }), []);
  assert.deepEqual(q.calls, []);
  assert.equal(attemptCount(w.ctx.store, { messageId: kb.id, channel: 'queue' }), 0, 'no attempt recorded');
  assert.equal((await holder.exited).code, 0, 'the holder committed');

  // It was due before expiry: with an earlier time it is woken now.
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: EXPIRES - 1000 }), [{ bot: 'kb', chat: 'chat-1', ok: true }]);
});

test('R5 a waker round started while another process holds the write lock past expiry queues nothing and records nothing', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  bindKb(w);
  const [kb] = await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true, expires: EXPIRES }]);
  const { clock, reads } = markerClock(w.marker);
  const q = queueRecorder(true);
  const holder = await holdWriteLock(t, w.ctx.file, w.marker);
  assert.equal(fs.existsSync(w.marker), false, 'set-up: the lock is still held as the waker starts');
  const waker = startWaker({ store: w.ctx.store, lease: w.ctx.lease, queue: q.queue, everyMs: 10, clock });
  let stopped = false;
  t.after(() => {
    if (!stopped) waker.stop();
  });
  assert.equal((await holder.exited).code, 0, 'the holder committed');
  // Rounds after the release read the clock too; wait for three more reads.
  const readsAtRelease = reads.length;
  await waitFor(() => reads.length >= readsAtRelease + 3, { timeoutMs: 5000, what: 'three waker rounds after the release' });
  waker.stop();
  stopped = true;
  assert.deepEqual(q.calls, [], 'nothing queued');
  assert.equal(attemptCount(w.ctx.store, { messageId: kb.id, channel: 'queue' }), 0, 'no attempt recorded');
});
