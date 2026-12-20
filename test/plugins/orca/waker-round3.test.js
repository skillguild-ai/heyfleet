// Round 3 tests for the Orca waker (group 29 in PR 53: names and the
// fallback): plugins/orca/lib/waker.js wakeDue.
// Requirement: work/issue-17-orca-plugin/interface-round3.md
//   section 2 "Waker": wakeDue(store, { lease, bots, deliver, fallback,
//   botFather, now, clock, log }); fallback and botFather are each a string
//   or a function returning one, botFather the older alias; neither given:
//   main. The fallback is resolved inside each claim transaction, not once
//   per round, so a change between two claims of one round routes the next
//   claim by the new value. Routing: the named chat, else the name's home,
//   else the fallback's home (in Orca: orca-home:<bot> of an Orca bot); the
//   mail text names the original addressee when the fallback got it.
//   Section 3, new tests 1 (fallback under the lease) and 3 (no value: main).
// Spec: design.md "Names, the fallback and the first question (task 29)";
//   tasks.md 29.2 (a notice for a name nobody set up routed to main/home;
//   fallback triage with an old botFather ops: triage/home only).
//
// As in waker.test.js: a real store (helpers orcaStore), home rows written
// with core setChat (helpers holdHome), deliver a stand-in that records its
// calls; the expected text is core's wrapNotice over core's listUnread.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue } from '../../../plugins/orca/lib/waker.js';
import { wrapNotice } from '../../../core/tools.js';
import { listUnread, attemptCount } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE } from '../../core/helpers/messages.js';
import { KB_ID, BF_ID, OPS_ID, orcaStore, holdHome, announcedRows, messageState } from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const TRIAGE_ID = '0b5e8c1a-5555-4aaa-8bbb-00000000000e';
const MAIN_ID = '0b5e8c1a-6666-4aaa-8bbb-00000000000f';
const orcaBot = (name, id) => ({ name, id, path: `/Users/someone/.orca/bots/${name}` });
const KB = orcaBot('kb', KB_ID);
const BF = orcaBot('bot-father', BF_ID);
const OPS = orcaBot('ops', OPS_ID);
const TRIAGE = orcaBot('triage', TRIAGE_ID);
const MAIN = orcaBot('main', MAIN_ID);

function world(t, bots) {
  const s = scratch(t, 'orca-wake3-');
  const ctx = orcaStore(s, path.join(s.dir, 'home'));
  const map = new Map(bots.map((b) => [b.name, b]));
  for (const b of bots) holdHome(ctx.store, b.name);
  const calls = [];
  const deliver = (during) => async (args) => {
    calls.push(args);
    await during?.(calls.length);
    return { outcome: 'delivered', messageId: `orca-${calls.length}` };
  };
  const wake = (d, opts = {}) => wakeDue(ctx.store, { lease: ctx.lease, bots: map, deliver: d, now: NOW, log: () => {}, ...opts });
  // The inbox text for each current notice routed to `fallback`'s home with that fallback.
  const textsAt = (fallback) =>
    Object.fromEntries(
      listUnread(ctx.store, { chat: `orca-home:${fallback}`, fallback, now: NOW }).map((n) => [n.messageId, wrapNotice(n, fallback)]),
    );
  return { s, ctx, store: ctx.store, map, calls, deliver, wake, textsAt };
}

// ------------------------------------------------------------ 1. the fallback under the lease

// The note promises that the next claim reads the new value; it does not
// promise that every chat is visited again in the same round. So: after the
// change, no claim at triage takes n2, and by the next round at the latest n2
// is mailed to ops, once, whatever order the chats are visited in.
test('round 3 #1 fallback as a function that changes between two claims of one round: the next claim no longer routes the second notice to the old fallback, and it reaches the new fallback\'s Orca Home Chat by the next round', async (t) => {
  const w = world(t, [KB, TRIAGE, OPS]);
  const [n1, n2] = await w.ctx.seed([
    { n: 1, toBot: 'kx', wake: true, body: 'for kx' },
    { n: 2, toBot: 'ky', wake: true, body: 'for ky' },
  ]);
  const triageTexts = w.textsAt('triage');
  const opsTexts = w.textsAt('ops');
  let value = 'triage';
  const fallback = () => value;
  const isN2 = (c) => c.text === opsTexts[n2.id] || c.text === triageTexts[n2.id];
  await w.wake(w.deliver((n) => { if (n === 1) value = 'ops'; }), { fallback });

  assert.deepEqual(w.calls[0], { botId: TRIAGE_ID, chatId: null, text: triageTexts[n1.id], path: TRIAGE.path }, 'the first claim, under triage, mails n1 to triage');
  assert.deepEqual(w.calls.filter((c) => isN2(c) && c.botId === TRIAGE_ID), [], 'after the change no claim mails n2 to triage');
  assert.equal(announcedRows(w.store).some((r) => r.message_id === n2.id && r.chat_id === 'orca-home:triage'), false, 'n2 is not claimed at triage');
  assert.equal(attemptCount(w.store, { messageId: n2.id, chat: 'orca-home:triage', channel: 'orca-mail' }), 0, 'no attempt at triage');

  // n2 may already have gone to ops in this round (if ops came after triage); else the next round sends it.
  if (!w.calls.some(isN2)) {
    assert.equal(messageState(w.store, n2.id), 'unread', 'not sent yet: still unread');
    await w.wake(w.deliver(), { fallback, now: NOW + 1000 });
  }
  const toN2 = w.calls.filter(isN2);
  assert.deepEqual(toN2, [{ botId: OPS_ID, chatId: null, text: opsTexts[n2.id], path: OPS.path }], 'n2 is mailed once, to ops');
  assert.ok(toN2[0].text.includes('for ky'), 'the mail names the original addressee');
  assert.equal(messageState(w.store, n2.id), 'read');
  assert.equal(messageState(w.store, n1.id), 'read');
});

test('round 3 #1 fallback as a function that changes between rounds: the next round\'s notice goes to the new fallback', async (t) => {
  const w = world(t, [KB, TRIAGE, OPS]);
  let value = 'triage';
  const fallback = () => value;
  const [n1] = await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  await w.wake(w.deliver(), { fallback });
  assert.deepEqual(w.calls.map((c) => c.botId), [TRIAGE_ID]);
  value = 'ops';
  const [n2] = await w.ctx.seed([{ n: 2, toBot: 'ky', wake: true }], { now: NOW });
  const result = await w.wake(w.deliver(), { fallback, now: NOW + 1000 });
  assert.deepEqual(w.calls.map((c) => c.botId), [TRIAGE_ID, OPS_ID]);
  assert.deepEqual(result, [{ bot: 'ops', chat: 'orca-home:ops', messageId: n2.id, outcome: 'delivered' }]);
  assert.equal(messageState(w.store, n1.id), 'read');
});

test('round 3 #1/#2 fallback triage given beside botFather ops: the mail goes to triage\'s Home Chat only', async (t) => {
  const w = world(t, [KB, TRIAGE, OPS]);
  const [n1] = await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const result = await w.wake(w.deliver(), { fallback: 'triage', botFather: 'ops' });
  assert.deepEqual(w.calls.map((c) => c.botId), [TRIAGE_ID]);
  assert.deepEqual(result, [{ bot: 'triage', chat: 'orca-home:triage', messageId: n1.id, outcome: 'delivered' }]);
});

test('round 3 #1 fallback ops as a string: a notice for an unknown name goes to ops\'s Home Chat, not to a bot-father there is', async (t) => {
  const w = world(t, [KB, OPS, BF]);
  const [n1] = await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const result = await w.wake(w.deliver(), { fallback: 'ops' });
  assert.deepEqual(w.calls.map((c) => c.botId), [OPS_ID]);
  assert.deepEqual(result, [{ bot: 'ops', chat: 'orca-home:ops', messageId: n1.id, outcome: 'delivered' }]);
});

// ------------------------------------------------------------ 3. no value: main

test('round 3 #3 neither fallback nor botFather given: a notice for a name nobody holds goes to the Orca bot main\'s Home Chat', async (t) => {
  const w = world(t, [KB, BF, MAIN]);
  const [n1] = await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true, body: 'for kx' }]);
  const texts = w.textsAt('main');
  const result = await w.wake(w.deliver());
  assert.deepEqual(w.calls, [{ botId: MAIN_ID, chatId: null, text: texts[n1.id], path: MAIN.path }]);
  assert.ok(w.calls[0].text.includes('for kx'));
  assert.deepEqual(result, [{ bot: 'main', chat: 'orca-home:main', messageId: n1.id, outcome: 'delivered' }]);
});

test('round 3 #3 neither given and no Orca bot main: the notice stays unread, mailed to no one (not to bot-father)', async (t) => {
  const w = world(t, [KB, BF]);
  const [n1] = await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  for (let i = 0; i < 2; i++) await w.wake(w.deliver(), { now: NOW + i * 1000 });
  assert.deepEqual(w.calls, [], 'no mail');
  assert.equal(messageState(w.store, n1.id), 'unread');
  assert.deepEqual(announcedRows(w.store), [], 'no claim');

  // The contrast: the same notice once the Orca bot main has a home.
  w.map.set('main', MAIN);
  holdHome(w.store, 'main');
  await w.wake(w.deliver(), { now: NOW + 5000 });
  assert.deepEqual(w.calls.map((c) => c.botId), [MAIN_ID]);
});
