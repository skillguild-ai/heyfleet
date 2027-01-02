// Tests that the wake reads the time after the write lock is
// taken (carried over from the
// desktop notifier to the wake).
// Requirement:
//   wakeDue({ lease, queue, now, clock }) reads the time inside lease.commit's
//   write transaction unless `now` is given; startWaker passes its clock to
//   every round.
// Spec: docs/design.md normative rules under the wake table (check again that the
//   notice is unexpired before announcing); openspec/specs/secure-messages/spec.md "No
//   duplicates, nothing stale" (expired at or after expires).
// How the deterministic lock handoff and clock work: see lock.js. Each call
// starts while the lock is held (checked: no marker yet).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { wakeDue, startWaker } from '../../../plugins/codex/scripts/waker.js';
import { attemptCount } from '../../../core/notices.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { setIdentity, queueRecorder, unreadLine } from './helpers.js';
import { EXPIRES, holdWriteLock, markerClock, world } from './lock.js';

// ------------------------------------------------------------ the wake

// chat-1 holds kq/home, as whoami leaves it.
async function bindKq(w) {
  await setIdentity(w.ctx.store, 'chat-1', 'kq');
}

test('wakeDue with no now, without a lock: the clock says current, so it wakes', async (t) => {
  const w = world(t);
  await bindKq(w);
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, expires: EXPIRES }]);
  const { clock, reads } = markerClock(w.marker);
  const q = queueRecorder(true);
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, clock }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.ok(q.calls[0][1].startsWith(unreadLine(1, 'kq')));
  assert.ok(reads.length >= 1, 'the clock was read');
  assert.ok(reads.every((released) => released === false), 'every read saw the time before expiry');
});

test('wakeDue with no now, started while another process holds the write lock past expiry: nothing queued or recorded', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  await bindKq(w);
  const [kq] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, expires: EXPIRES }]);
  const { clock, reads } = markerClock(w.marker);
  const q = queueRecorder(true);
  const lock = holdWriteLock(w, { db: w.ctx.store.db });
  assert.equal(fs.existsSync(w.marker), false, 'set-up: the lock is still held as the call starts');
  let result;
  try {
    result = await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, clock });
  } finally {
    lock.disarm();
  }
  lock.assertStep();
  assert.ok(reads.length >= 1, 'the clock was read');
  assert.ok(reads.every(Boolean), `every clock read happened after the lock was released (reads: ${JSON.stringify(reads)})`);
  assert.deepEqual(result, []);
  assert.deepEqual(q.calls, []);
  assert.equal(attemptCount(w.ctx.store, { messageId: kq.id, chat: 'chat-1', channel: 'queue' }), 0, 'no attempt recorded');

  // It was due before expiry: with an earlier time it is woken now.
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: EXPIRES - 1000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
});

test('a waker round started while another process holds the write lock past expiry queues nothing and records nothing', { timeout: 30_000 }, async (t) => {
  const clock = heldClock(t, EXPIRES - 400);
  const w = world(t);
  await bindKq(w);
  const [kq] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, expires: EXPIRES }]);
  const { clock: readClock, reads } = markerClock(w.marker);
  const q = queueRecorder(true);
  const lock = holdWriteLock(w, { db: w.ctx.store.db });
  assert.equal(fs.existsSync(w.marker), false, 'set-up: the lock is still held as the waker starts');
  const waker = startWaker({ store: w.ctx.store, lease: w.ctx.lease, queue: q.queue, everyMs: 10, clock: readClock });
  let stopped = false;
  w.s.onCleanup(() => {
    if (!stopped) waker.stop();
  });
  try {
    lock.assertStep();
    // Rounds after the release read the clock too; step the fake clock for three more reads.
    const readsAtRelease = reads.length;
    await clock.until(() => reads.length >= readsAtRelease + 3, 'three waker rounds after the release', 200);
  } finally {
    lock.disarm();
    if (!stopped) {
      stopped = true;
      await clock.finish(waker.stop(), 'waker to stop', 200);
    }
  }
  assert.ok(reads.length >= 1, 'the clock was read');
  assert.ok(reads.every(Boolean), `every clock read happened after the lock was released (reads: ${JSON.stringify(reads)})`);
  assert.deepEqual(q.calls, [], 'nothing queued');
  assert.equal(attemptCount(w.ctx.store, { messageId: kq.id, chat: 'chat-1', channel: 'queue' }), 0, 'no attempt recorded');
});
