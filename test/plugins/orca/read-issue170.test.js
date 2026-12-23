// Orca mail and the sender's side of a notice (2026-12-22): a notice counts as
// read when Orca took it as Orca mail, and its sender hears that; a report of
// heyfleet itself goes to the bot as Orca mail too, and causes nothing.
// Spec: openspec message-delivery "Reading a notice" (one `read`, in the
//   transaction that marks the notice read, at Orca's delivery too) and "The
//   sender is told when nobody read a notice" (it wakes that chat as a notice does).
//
// wakeDue runs over the store of core/ with a deliver stand-in, as in
// waker.test.js. The plugin runs its own copy of core/ (npm run build).

process.env.TZ = 'UTC'; // the report prints local times

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue } from '../../../plugins/orca/lib/waker.js';
import { scratch } from '../../core/helpers/procs.js';
import { B, C, T0, NOW as SENT, MINUTE, ADDRESS, hex } from '../../core/helpers/messages.js';
import { world as sendingSide, readRequests, failOnQueuedRead } from '../../core/helpers/read-report.js';
import { KB_ID, HELPER_ID, OWN_S, orcaStore, holdHome, messageState } from './helpers.js';

const NOW = T0 + 5 * MINUTE; // the round's time
const bot = (name, id) => ({ name, id, path: `/Users/someone/.orca/bots/${name}` });
const BOTS = new Map([bot('kb', KB_ID), bot('shop-helper', HELPER_ID)].map((b) => [b.name, b]));

function deliverer(answer) {
  const calls = [];
  return { calls, deliver: async (args) => { calls.push(args); return answer; } };
}
const wake = (ctx, deliver, over = {}) => wakeDue(ctx.store, { lease: ctx.lease, bots: BOTS, deliver, now: NOW, log: () => {}, ...over });
const queued = (store) => readRequests(store).map((r) => ({ ...r.payload, created: r.created, status: r.status }));

function receiving(t) {
  const s = scratch(t, 'orca-read-');
  const ctx = orcaStore(s, path.join(s.dir, 'home'));
  holdHome(ctx.store, 'kb');
  return ctx;
}

const DELIVERED = { outcome: 'delivered', messageId: 'orca-msg' };

test('Orca took the notice as Orca mail: one read is queued for its sender, created in that round, and no later round adds one', async (t) => {
  const ctx = receiving(t);
  const [one, two] = await ctx.seed([{ n: 1, wake: true }, { n: 2, from: C, wake: true }]);
  const { deliver, calls } = deliverer(DELIVERED);
  await wake(ctx, deliver);
  assert.equal(calls.length, 2, 'set-up: both went to Orca');
  assert.deepEqual(queued(ctx.store), [
    { to: hex(B.id), notice: one.id, created: NOW, status: 'pending' },
    { to: hex(C.id), notice: two.id, created: NOW, status: 'pending' },
  ]);
  await wake(ctx, deliver, { now: NOW + MINUTE });
  assert.equal(queued(ctx.store).length, 2);
});

test('For information, no read: Orca took the mail, and only the notice beside it that expects something causes one', async (t) => {
  const ctx = receiving(t);
  const [quiet, asks] = await ctx.seed([{ n: 1, wake: false }, { n: 2, wake: true }]);
  await wake(ctx, deliverer(DELIVERED).deliver);
  assert.equal(messageState(ctx.store, quiet.id), 'read', 'set-up');
  assert.deepEqual(queued(ctx.store).map((r) => r.notice), [asks.id]);
});

// Alone these cases pass without the feature; the delivery after them shows that a read would have been seen.
for (const answer of [{ outcome: 'refused', errorCode: 'runtime_error' }, { outcome: 'failed' }, { outcome: 'uncertain' }]) {
  test(`${answer.outcome}: the notice stays unread and no read is queued; a delivered one after it causes its own`, async (t) => {
    const ctx = receiving(t);
    const [made] = await ctx.seed([{ n: 1, wake: true }]);
    const { deliver, calls } = deliverer(answer);
    await wake(ctx, deliver);
    assert.equal(calls.length, 1, 'set-up: it was tried');
    assert.equal(messageState(ctx.store, made.id), 'unread');
    assert.deepEqual(queued(ctx.store), []);
    const [next] = await ctx.seed([{ n: 2, wake: true }]);
    await wake(ctx, deliverer(DELIVERED).deliver);
    assert.deepEqual(queued(ctx.store).map((r) => r.notice), [next.id]);
  });
}

test('when marking the delivered notice read fails, no read is queued', async (t) => {
  const ctx = receiving(t);
  const [made] = await ctx.seed([{ n: 1, wake: true }]);
  failOnQueuedRead(ctx.store);
  const { deliver, calls } = deliverer(DELIVERED);
  await assert.rejects(wake(ctx, deliver), /lets no read be queued/);
  assert.equal(calls.length, 1, 'set-up: Orca took it');
  assert.equal(messageState(ctx.store, made.id), 'unread');
  assert.deepEqual(queued(ctx.store), []);
});

test('a report goes as one Orca mail to the chat that waits, with the text of inbox, is then read, and queues no read', async (t) => {
  const w = await sendingSide(t, { holds: [['orca-home:kb', 'kb'], [OWN_S, 'kb', 'review']] });
  const { messageId } = await w.send({}, { chat: OWN_S });
  await w.run([{ at: SENT + 20 * MINUTE }, { at: SENT + 31 * MINUTE }]);
  assert.equal(w.reports().length, 1, 'set-up: reported');
  const { deliver, calls } = deliverer(DELIVERED);
  const done = await wake(w, deliver, { now: w.time.now });
  const id = `report-${messageId}`;
  assert.deepEqual(done, [{ bot: 'kb', chat: OWN_S, messageId: id, outcome: 'delivered' }]);
  assert.deepEqual([calls[0].botId, calls[0].chatId], [KB_ID, OWN_S]);
  const lines = calls[0].text.split('\n');
  assert.equal(lines[0], '[heyfleet report — sent 2027-01-15 08:32]');
  assert.equal(lines[1], 'This is from Heyfleet itself, not from another agent. There is nothing to answer.');
  assert.ok(lines[2].startsWith(`Your notice to ${ADDRESS.get(B)}/kb-b, sent 2027-01-15 08:01, was not read within 30 minutes`), lines[2]);
  assert.equal(messageState(w.store, id), 'read');
  assert.deepEqual(queued(w.store), []);
  assert.deepEqual(await wake(w, deliver, { now: w.time.now + MINUTE }), [], 'once');
});
