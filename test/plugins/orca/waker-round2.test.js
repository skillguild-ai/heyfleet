// More tests for the Orca waker: plugins/orca/lib/waker.js wakeDue.
// Requirement:
//   - one notice per transaction, right before its own send: routing,
//     eligibility (unread, unexpired, from a friend now) and the attempt
//     count read again then. A change made while the first notice
//     is being sent (inside `deliver`) decides the second: (a) the pair
//     moved -> not sent to the old chat, delivered to the new one and read
//     only after that; (b) expired, (c) sender removed, (d) the chat read
//     its inbox -> not sent at all; no deliver call, claim or attempt for it.
//   - every store write of the waker under lease.commit with the generation
//     it started with: a takeover during a send means the old holder writes
//     nothing more (refused/failed release nothing, delivered marks nothing
//     read) and makes no further deliver call; the new holder later sends
//     what was never sent, and not again the one in flight.
// Spec: docs/design.md the normative rules under the wake table (check again
//   before announcing; at most once per chat; attempts per message, chat and
//   channel); docs/design.md "Mailroom: one per identity" (the lease checks).
//
// Changes during a send are made from a second connection to the store, as
// another process (a tool server, setup) would make them. Notices are stored
// through receiveBatch (helpers orcaStore).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue } from '../../../plugins/orca/lib/waker.js';
import { setChat } from '../../../core/chats.js';
import { attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { removeFriend } from '../../../core/friends.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { LAST_MAIL, split } from '../../core/helpers/answers.js';
import { C, T0, MINUTE } from '../../core/helpers/messages.js';
import { KB_ID, HELPER_ID, OWN_S, OWN2_S, orcaStore, holdHome, announcedRows, messageState } from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const REVIEW = OWN_S; // the Orca chat that holds kb/review first
const NEW = OWN2_S; // the Orca chat the pair moves to
const KB = { name: 'kb', id: KB_ID, path: '/Users/someone/.orca/bots/kb' };
const HELPER = { name: 'shop-helper', id: HELPER_ID, path: '/Users/someone/.orca/bots/shop-helper' };

function world(t) {
  const s = scratch(t, 'orca-wake2-');
  const ctx = orcaStore(s, path.join(s.dir, 'home'));
  const bots = new Map([['kb', KB], ['shop-helper', HELPER]]);
  holdHome(ctx.store, 'kb');
  holdHome(ctx.store, 'shop-helper');
  // Another process's connection to the same store.
  const other = openStore(ctx.file);
  s.onCleanup(() => other.close());
  return { s, ctx, store: ctx.store, other, bots };
}

const announced = (store, id, chat) => announcedRows(store).some((r) => r.message_id === id && r.chat_id === chat);
const attempts = (store, id, chat) => attemptCount(store, { messageId: id, chat, channel: 'orca-mail' });

// ------------------------------------------------------------ (a) the pair moves during the first send

test('(a) kb/review moves to another chat while the first of two notices is sent: the second is not sent to the old chat, is delivered to the new one, and is read only after that', async (t) => {
  const w = world(t);
  setChat(w.store, { chat: REVIEW, bot: 'kb', name: 'review' });
  const [n1, n2] = await w.ctx.seed([
    { n: 1, toBot: 'kb', toChat: 'review', wake: true, body: 'first for review' },
    { n: 2, toBot: 'kb', toChat: 'review', wake: true, body: 'second for review' },
  ]);
  const calls = [];
  const stateAtNewSend = [];
  const deliver = async (args) => {
    calls.push(args);
    if (calls.length === 1) setChat(w.other, { chat: NEW, bot: 'kb', name: 'review' });
    if (args.chatId === NEW) stateAtNewSend.push(messageState(w.other, n2.id));
    return { outcome: 'delivered', messageId: `orca-${calls.length}` };
  };
  const run = (now) => wakeDue(w.store, { lease: w.ctx.lease, bots: w.bots, deliver, now, log: () => {} });

  await run(NOW);
  assert.equal(calls[0].chatId, REVIEW, 'set-up: the first notice went to the old chat');
  // 2026-12-25: closing line of Heyfleet stands below the sender's text.
  assert.equal(split(calls[0].text, LAST_MAIL).text, 'first for review');
  const toOld = calls.filter((c) => c.chatId === REVIEW);
  assert.equal(toOld.length, 1, `the second notice is not sent to the old chat: ${JSON.stringify(toOld.map((c) => c.text.slice(-20)))}`);
  assert.equal(announced(w.store, n2.id, REVIEW), false, 'no claim for the old chat');
  assert.equal(attempts(w.store, n2.id, REVIEW), 0, 'no attempt for the old chat');

  if (!calls.some((c) => c.chatId === NEW)) await run(NOW + 1000); // in that round or the next
  const toNew = calls.filter((c) => c.chatId === NEW);
  assert.equal(toNew.length, 1, 'delivered to the new chat once');
  assert.equal(split(toNew[0].text, LAST_MAIL).text, 'second for review');
  assert.equal(toNew[0].botId, KB_ID);
  assert.deepEqual(stateAtNewSend, ['unread'], 'still unread when its send started');
  assert.equal(messageState(w.store, n2.id), 'read', 'read after its delivery');
  assert.equal(messageState(w.store, n1.id), 'read');
});

// ------------------------------------------------------------ (b)(c)(d) the second notice is no longer due

const NOT_DUE = [
  {
    what: '(b) it expires during the first send',
    second: { n: 2, toBot: 'kb', toChat: 'review', wake: true, body: 'second', expires: T0 + 10 * MINUTE },
    during: (w, clock) => { clock.now = T0 + 10 * MINUTE; },
  },
  {
    what: '(c) its sender is removed as a friend during the first send',
    second: { n: 2, from: C, toBot: 'kb', toChat: 'review', wake: true, body: 'second' },
    during: (w) => removeFriend(w.other, { peerId: C.id, now: T0 + 3 * MINUTE }),
  },
  {
    what: '(d) the chat reads its inbox during the first send',
    second: { n: 2, toBot: 'kb', toChat: 'review', wake: true, body: 'second' },
    during: (w) => readAll(w.other, { chat: REVIEW, now: NOW }),
  },
];

for (const c of NOT_DUE) {
  test(`${c.what}: the second notice is not sent at all, with no claim and no attempt`, async (t) => {
    const w = world(t);
    setChat(w.store, { chat: REVIEW, bot: 'kb', name: 'review' });
    const [, n2] = await w.ctx.seed([{ n: 1, toBot: 'kb', toChat: 'review', wake: true, body: 'first' }, c.second]);
    const clock = { now: NOW };
    const calls = [];
    const deliver = async (args) => {
      calls.push(args);
      if (calls.length === 1) c.during(w, clock);
      return { outcome: 'delivered', messageId: `orca-${calls.length}` };
    };
    // The waker reads the time from clock in each transaction (no fixed now).
    const run = () => wakeDue(w.store, { lease: w.ctx.lease, bots: w.bots, deliver, clock: () => clock.now, log: () => {} });
    await run();
    assert.equal(split(calls[0].text, LAST_MAIL).text, 'first', 'set-up: the first notice was sent');
    assert.equal(calls.length, 1, `no deliver call for the second: ${JSON.stringify(calls.map((x) => x.text.slice(-10)))}`);
    assert.equal(announced(w.store, n2.id, REVIEW), false, 'no claim');
    assert.equal(attempts(w.store, n2.id, REVIEW), 0, 'no attempt');
    clock.now += 1000;
    await run();
    assert.equal(calls.length, 1, 'nor in a later round');
  });
}

// ------------------------------------------------------------ the lease is taken over during a send

for (const [outcome, answer] of [
  ['refused', { outcome: 'refused', errorCode: 'runtime_error' }],
  ['failed', { outcome: 'failed' }],
  ['delivered', { outcome: 'delivered', messageId: 'orca-1' }],
]) {
  test(`the lease is taken over during the first send, which comes back ${outcome}: the old holder writes nothing more and sends nothing more; the new holder sends the rest, not that one again`, { timeout: 20_000 }, async (t) => {
    const w = world(t);
    const [n1, n2, n3] = await w.ctx.seed([
      { n: 1, toBot: 'kb', wake: true, body: 'one' },
      { n: 2, toBot: 'kb', wake: true, body: 'two' },
      { n: 3, toBot: 'kb', wake: true, body: 'three' },
    ]);
    const storeB = openStore(w.ctx.file);
    w.s.onCleanup(() => storeB.close());
    const leaseB = new Lease(storeB, { holder: 'B', takeoverMs: 50, renewMs: 60_000 });
    w.s.onCleanup(() => leaseB.release());

    const calls = [];
    const deliver = async (args) => {
      calls.push(args);
      if (calls.length === 1) await waitFor(() => leaseB.tryAcquire() === true, { timeoutMs: 5000, what: 'B to take the lease over' });
      return answer;
    };
    try {
      await wakeDue(w.store, { lease: w.ctx.lease, bots: w.bots, deliver, now: NOW, log: () => {} });
    } catch {
      // stopping with the lease lost is allowed
    }
    assert.equal(calls.length, 1, 'no further deliver call by the old holder');
    const first = [n1, n2, n3].find((n) => split(calls[0].text, LAST_MAIL).text === n.body);
    assert.equal(first?.id, n1.id, 'set-up: the oldest notice was sent first');
    assert.equal(announced(w.store, n1.id, 'orca-home:kb'), true, `${outcome}: the claim of the one in flight stays`);
    assert.equal(attempts(w.store, n1.id, 'orca-home:kb'), 1, 'its attempt stays');
    assert.equal(messageState(w.store, n1.id), 'unread', `${outcome}: nothing marked read`);
    for (const n of [n2, n3]) {
      assert.equal(announced(w.store, n.id, 'orca-home:kb'), false, 'no claim for the ones never sent');
      assert.equal(attempts(w.store, n.id, 'orca-home:kb'), 0, 'no attempt for the ones never sent');
    }

    // A later round by the new holder.
    const later = [];
    await wakeDue(storeB, {
      lease: leaseB,
      bots: w.bots,
      deliver: async (args) => {
        later.push(args);
        return { outcome: 'delivered', messageId: `orca-b-${later.length}` };
      },
      now: NOW + 1000,
      log: () => {},
    });
    // 2026-12-25: closing line of Heyfleet stands below the sender's text.
    assert.deepEqual(later.map((c) => split(c.text, LAST_MAIL).text).sort(), ['three', 'two'], 'the new holder sends the two never sent, not the one in flight');
    assert.equal(attempts(storeB, n1.id, 'orca-home:kb'), 1, 'the one in flight is not tried again');
    assert.equal(messageState(storeB, n2.id), 'read');
    assert.equal(messageState(storeB, n3.id), 'read');
  });
}
