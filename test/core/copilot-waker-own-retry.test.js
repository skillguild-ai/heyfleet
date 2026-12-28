// Tests of round 5 of the retry in Copilot: the chat's one retry is due from
// the earliest wake that still owes one (core/copilot-waker.js wakeDue and
// wakeRecords, with the read of the tool server's inbox through
// core/tools.js).
//
// Requirement: the change's spec, "A wake that nobody read is retried once"
// (scenarios "A stream of notices", "A notice just before a retry", "A notice
// just after a retry", "The later wake is not sent"), and its decisions 4, 14
// and 15 (2026-12-28): one row per chat with a record for each wake; the
// notices of a chat share one retry (the maintainer's answer of that day), due
// 5 minutes after the earliest send whose notices still owe one, and it counts
// for every wake that went out by then; no later arrival moves it later. A
// lease lost before the send leaves nothing to recover: nothing is sent, and
// those notices get no retry. For a while on 2026-12-28 each wake had a retry
// of its own, and a recovery announced a stopped round's notice anew; both
// were taken back that day. It answers the fifth code review's findings 1 and
// 3 and its notes on the boundary and the mutations that survived.
//
// Written from the requirement and the public interface only (2026-12-28). No
// test waits on real time: every round is one wakeDue call at a `now` the test
// gives, and every read, send outcome and takeover is an explicit event. Times
// are seconds after the first send. Each test pins every send, in the order of
// the stand-in send's calls; the state only where the review asks for it,
// through wakeRecords.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as waker from '../../core/copilot-waker.js';
import { createTools } from '../../core/tools.js';
import { listUnread } from '../../core/notices.js';
import { scratch } from './helpers/procs.js';
import { A, T0, SECOND, MINUTE, HOUR } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { intruderOn, watchLease } from '../plugins/copilot/waker-helpers.js';

const { wakeDue, clearWake } = waker;
// wakeRecords is new (2026-12-28). It is looked up when it is called, so that
// where it is missing each test fails by name, after its set-up ran.
const wakeRecords = (...args) => {
  assert.equal(typeof waker.wakeRecords, 'function', 'the waker exports wakeRecords');
  return waker.wakeRecords(...args);
};

const CHAT = 'chat-1';
const START = T0 + 10 * MINUTE; // second 0 of each timeline
const s = (seconds) => START + seconds * SECOND;
const EXPIRES = START + 3 * HOUR;

// The fixed line, written out here.
const line = (n, bot = 'kq') =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;
const sent = (seconds, n) => [seconds, line(n)];
const brief = (result) => result.map(({ bot, chat, ok, unknown }) => ({ bot, chat, ok, ...(unknown ? { unknown } : {}) }));
const WOKEN = [{ bot: 'kq', chat: CHAT, ok: true }];

// CHAT holds kq/home. The send stand-in records { at, line } and answers
// w.answer(w), true unless the test sets it. w.mailroom is the store and lease
// the rounds use: the seed lease, or a successor's after w.takeOver().
async function world(t) {
  const dir = scratch(t, 'wake-own-copilot-');
  const ctx = codexStore(dir, path.join(dir.dir, 'home'));
  const { store } = ctx;
  const w = { dir, ctx, store, sends: [], now: START, answer: () => true, mailroom: { store, lease: ctx.lease } };
  w.send = async (chat, text) => {
    w.sends.push({ at: w.now, chat, line: text });
    return w.answer(w);
  };
  w.round = (when, lease = w.mailroom.lease) => {
    w.now = when;
    return wakeDue(w.mailroom.store, { lease, send: w.send, now: when, log: () => {} });
  };
  // Rounds every `step` seconds from `from` to before `to`.
  w.rounds = async (from, to, step = 10) => {
    for (let x = from; x < to; x += step) await w.round(s(x));
  };
  let n = 0;
  w.notice = async (when, over = {}) => {
    n += 1;
    const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when, seedLease: w.mailroom.lease });
    return made;
  };
  const tools = createTools({
    store,
    identity: A,
    address: 'owner/mac-a/copilot',
    account: 'a-msg@example.com',
    clock: () => w.now,
    onInboxRead: (db, chat) => clearWake(db, chat),
  });
  w.read = (when) => {
    w.now = when;
    return tools.inbox({}, { chat: CHAT });
  };
  w.takeOver = () => {
    const { other, intruder } = intruderOn(dir, ctx.file);
    assert.equal(intruder.tryAcquire(), true, 'set-up: a successor holds the lease');
    w.mailroom = { store: other, lease: intruder };
  };
  // A lease that is lost right after the round's select commit (its second).
  w.lostAfterSelect = () => {
    let commits = 0;
    return watchLease(ctx.lease, {
      afterCommit: () => {
        commits += 1;
        if (commits === 2) ctx.lease.release();
      },
    });
  };
  w.timeline = () => w.sends.map((x) => [(x.at - START) / SECOND, x.line]);
  await setIdentity(store, CHAT, 'kq');
  return w;
}

// ============================================================ finding 1: the retry is due from the earliest wake

// Spec scenario "A stream of notices": the retries come at 5, for the first
// two, and at 13, for the last two, never at 17 as when the shared retry was
// due from the latest wake (2026-12-28).
test('first wakes at minutes 0, 4, 8 and 12, no read: retries at 5, for the first two, and at 13, for the last two, never later; six sends in all', async (t) => {
  const w = await world(t);
  let from = 0;
  for (const x of [0, 240, 480, 720]) {
    await w.rounds(from, x);
    await w.notice(s(x));
    from = x;
  }
  await w.rounds(from, 1800);
  assert.deepEqual(w.timeline(), [
    sent(0, 1), sent(240, 2), sent(300, 2),
    sent(480, 3), sent(720, 4), sent(780, 4),
  ]);
});

// One notice every 240 s, each current for 120 s; notice 3 is read at 500.
// After each round no record keeps a notice that is gone, and no retry comes.
test('bounded state: notices every 240 s that expire after 120 s, one of them read: no record keeps a notice that is gone, and no retry comes', async (t) => {
  const w = await world(t);
  for (let x = 0; x < 1800; x += 10) {
    if (x % 240 === 0) await w.notice(s(x), { expires: s(x + 120) });
    if (x === 500) assert.equal((await w.read(s(500))).notices.length, 1, 'set-up: notice 3 is read at 500');
    await w.round(s(x));
    const current = new Set(listUnread(w.store, { chat: CHAT, fallback: 'main', now: s(x) }).map((m) => m.messageId));
    for (const record of wakeRecords(w.store, CHAT)) {
      for (const id of record.ids) assert.ok(current.has(id), `at ${x}: a record keeps ${id}, which is gone`);
    }
  }
  assert.equal(w.timeline().length, 8, `one send for each notice, no retry: ${JSON.stringify(w.timeline())}`);
});

// ============================================================ finding 3: a later send does not move an earlier clock

test('a later send whose lease is lost in flight, then a successor: A\'s retry at its time, 300; no record of B with a retry; three sends in all', async (t) => {
  const w = await world(t);
  await w.notice(s(0));
  await w.rounds(0, 120);
  const b = await w.notice(s(120));
  w.answer = (x) => {
    x.ctx.lease.release();
    return true;
  };
  assert.deepEqual(await w.round(s(120)), [], 'set-up: the round stops, lost in flight');
  w.answer = () => true;
  w.takeOver();
  await w.round(s(130));
  assert.ok(wakeRecords(w.store, CHAT).every((record) => !record.ids.includes(b.id)), `no record of B with a retry: ${JSON.stringify(wakeRecords(w.store, CHAT))}`);
  await w.rounds(140, 300);
  assert.deepEqual(await w.round(s(300) - 1), [], 'not a moment before 300');
  await w.rounds(300, 3600);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(120, 2), sent(300, 2)]);
});

// A round that lost the lease before its send leaves its notices claimed,
// with no retry; a read and a successor bring no send either (spec scenario
// "Mailroom takeover before or during send", 2026-12-28).
test('the lease lost before the send, one inbox call, then a successor: nothing is sent', async (t) => {
  const w = await world(t);
  await w.notice(s(0));
  await w.notice(s(0));
  assert.deepEqual(await w.round(s(0), w.lostAfterSelect()), [], 'set-up: the round stops before its send');
  assert.equal((await w.read(s(10))).notices.length, 1, 'set-up: the chat reads one notice');
  w.takeOver();
  await w.rounds(20, 3600);
  assert.deepEqual(w.timeline(), []);
});

// ============================================================ a takeover after the reservation

// Spec scenario "Mailroom takeover before or during send" (2026-12-28):
// before the send nothing is sent, and the notice keeps its claim and gets no
// retry; the successor's sweep drops the record left pending. For a while
// that day a recovery announced it anew; the change's decision 15 took that
// back, on the maintainer's word to add nothing for rare cases.
test('a takeover after the select commit and before the send: nothing is sent, by either mailroom, and no retry', async (t) => {
  const w = await world(t);
  await w.notice(s(0));
  assert.deepEqual(await w.round(s(0), w.lostAfterSelect()), [], 'set-up: the round stops before its send');
  assert.deepEqual(w.timeline(), [], 'set-up: nothing was sent');
  w.takeOver();
  await w.rounds(10, 3600);
  assert.deepEqual(w.timeline(), []);
  assert.deepEqual(wakeRecords(w.store, CHAT), [], 'the pending record was dropped, with no retry');
});

test('a takeover while the send is in flight: no second send and no retry', async (t) => {
  const w = await world(t);
  await w.notice(s(0));
  w.answer = (x) => {
    x.ctx.lease.release();
    return true;
  };
  assert.deepEqual(await w.round(s(0)), [], 'set-up: lost in flight');
  w.answer = () => true;
  w.takeOver();
  await w.rounds(10, 3600);
  assert.deepEqual(w.timeline(), [sent(0, 1)]);
});

// ============================================================ the boundary: the round's selection decides

// Spec scenario "A notice just before a retry".
test('the boundary: B comes at 299 and is unread when the round at 300 selects: B is first announced in A\'s retry, and B\'s retry comes at 600', async (t) => {
  const w = await world(t);
  await w.notice(s(0));
  await w.rounds(0, 300);
  await w.notice(s(299));
  assert.deepEqual(brief(await w.round(s(300))), WOKEN, 'the round at 300');
  await w.rounds(310, 600);
  assert.deepEqual(await w.round(s(600) - 1), [], 'not a moment before 600');
  await w.rounds(600, 3600);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(300, 2), sent(600, 2)]);
});

// Spec scenario "A notice just after a retry".
test('the boundary: B comes at 301, after the retry at 300: B\'s own first wake in the next round, at 310, and its retry at 610', async (t) => {
  const w = await world(t);
  await w.notice(s(0));
  await w.rounds(0, 310);
  await w.notice(s(301));
  await w.rounds(310, 3600);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(300, 1), sent(310, 2), sent(610, 2)]);
});

// ============================================================ the mutations that survived the review

test('A at 0, B at 120, B expires at 200: A\'s one retry at 300, counting A alone; three sends in all', async (t) => {
  const w = await world(t);
  await w.notice(s(0));
  await w.rounds(0, 120);
  await w.notice(s(120), { expires: s(200) });
  await w.rounds(120, 3600);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(120, 2), sent(300, 1)]);
});

test('A at 0 expires at 180, B at 120 fails or is uncertain: no retry at 300, and none later', async (t) => {
  for (const [how, answer] of [['B fails', () => false], ['B is uncertain', () => 'unknown']]) {
    await t.test(how, async (st) => {
      const w = await world(st);
      await w.notice(s(0), { expires: s(180) });
      await w.rounds(0, 120);
      await w.notice(s(120));
      w.answer = answer;
      await w.round(s(120));
      w.answer = () => true;
      await w.rounds(130, 3600);
      assert.deepEqual(w.timeline(), [sent(0, 1), sent(120, 2)]);
    });
  }
});
