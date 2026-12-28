// Tests of the one retry of a Copilot wake that nobody read, for the points a
// review found (core/copilot-waker.js wakeDue and copilotSend, with the read
// of the tool server's inbox through core/tools.js).
//
// Requirement: openspec/changes/announce-an-unread-wake-again, harness-plugins
// "A wake that nobody read is retried once" (agreed by the maintainer on
// 2026-12-28):
// - "In Copilot the 5 minutes SHALL count from the end of the send": the end
//   of `github session send`, which copilotSend tells by calling the `sent`
//   it is given, before it looks at the chat's queue. A send that never calls
//   `sent` counts from its return.
// - "When none of them is left, there SHALL be no retry: the hold of the first
//   wake SHALL end": also when the round that sees it has nothing else to do,
//   and also with `ready`; a later change that routes the notice back brings
//   no retry. With the notice still there and the app alone not ready, the
//   retry stays.
// - The change's tasks.md: a read between the end of the send and the
//   promotion, a lost lease at the promotion and an interruption at the
//   promotion leave no retry.
//
// Written from the requirement, the review report and the public interface
// (2026-12-28). No test waits on real time: every round is one wakeDue call
// whose `clock` the test moves, and every event (the end of the send, a read,
// the answer of the send, a takeover) is made by the test at its own clock
// time. Times are seconds from the first wake. The retry row
// (copilot-wake-again:<chat>) and the hold (copilot-wake-chat:<chat>) are
// named by the change's design; only whether they are there, and the row's
// `pending`, are read.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, clearWake, copilotSend } from '../../core/copilot-waker.js';
import { LEASE_LOST } from '../../core/lease.js';
import { createTools } from '../../core/tools.js';
import { scratch } from './helpers/procs.js';
import { A, T0, SECOND, MINUTE } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { APP, runRecorder, intruderOn } from '../plugins/copilot/waker-helpers.js';

const CHAT = 'chat-1';
const START = T0 + 10 * MINUTE; // second 0: the first wake
const sec = (s) => START + s * SECOND;
const at = (minutes) => START + minutes * MINUTE;
const EXPIRES = at(120);
const AGAIN_KEY = `copilot-wake-again:${CHAT}`;
const HOLD_KEY = `copilot-wake-chat:${CHAT}`;

const line = (n, bot = 'kq') =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;

// CHAT holds `name`/home. send records { at, chat, line } at the clock of its
// call and answers w.answer(chat, line, options), true unless the test sets it.
// Every round reads the time from the clock w.now, which the test and the
// stand-ins move; no round is given a fixed `now`.
async function world(t, { name = 'kq' } = {}) {
  const s = scratch(t, 'wake-again-review-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  const { store } = ctx;
  const w = { s, ctx, store, sends: [], logs: [], now: START, fallback: 'main', answer: () => true };
  w.log = (...args) => w.logs.push(args.join(' '));
  w.clock = () => w.now;
  w.send = async (chat, text, options) => {
    w.sends.push({ at: w.now, chat, line: text });
    return w.answer(chat, text, options);
  };
  w.round = (when, options = {}) => {
    w.now = when;
    return wakeDue(store, { lease: ctx.lease, send: w.send, clock: w.clock, fallback: () => w.fallback, log: w.log, ...options });
  };
  let n = 0;
  w.notice = async (when, over = {}) => {
    n += 1;
    const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when });
    return made;
  };
  const tools = createTools({
    store,
    identity: A,
    address: 'owner/mac-a/copilot',
    account: 'a-msg@example.com',
    clock: () => w.now,
    fallback: () => w.fallback,
    onInboxRead: (db, chat) => clearWake(db, chat),
  });
  w.read = (when, chat = CHAT) => {
    w.now = when;
    return tools.inbox({}, { chat });
  };
  w.row = () => {
    const raw = store.getState(AGAIN_KEY);
    return raw == null ? null : JSON.parse(raw);
  };
  w.hold = () => store.getState(HOLD_KEY);
  // The sends as [second, chat, line].
  w.timeline = () => w.sends.map((x) => [(x.at - START) / SECOND, x.chat, x.line]);
  await setIdentity(store, CHAT, name);
  return w;
}

const sent = (second, n, bot = 'kq') => [second, CHAT, line(n, bot)];

// ============================================================ 1. the 5 minutes count from the end of the send

test('the retry is due 5 minutes after the send said it ended (sent() at 2), not after it returned (at 14): none at 301, one at 302', async (t) => {
  const w = await world(t);
  await w.notice(sec(0));
  w.answer = async (chat, text, options) => {
    assert.equal(typeof options?.sent, 'function', 'set-up: the send is given sent');
    w.now = sec(2);
    options.sent(); // `github session send` ended with exit 0
    w.now = sec(14); // the queue looked at, the line moved into a turn
    return true;
  };
  assert.deepEqual(await w.round(sec(0)), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: the first wake went out');
  w.answer = () => true;
  for (let s = 60; s <= 240; s += 60) assert.deepEqual(await w.round(sec(s)), [], `nothing at ${s}`);
  assert.deepEqual(await w.round(sec(301)), [], 'not a second before 5 minutes from the end of the send');
  assert.deepEqual(w.timeline(), [sent(0, 1)]);
  assert.deepEqual(await w.round(sec(302)), [{ bot: 'kq', chat: CHAT, ok: true }], 'the retry 5 minutes after the end of the send, at 302');
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(302, 1)]);
});

test('with the real copilotSend: `session send` exits at 2, the queue work ends at 14; the retry comes at 302, not at 314', async (t) => {
  const w = await world(t);
  await w.notice(sec(0));
  const r = runRecorder(async (file, args) => {
    if (args[1] === 'send') {
      w.now = sec(2);
      return { stdout: '', stderr: '' };
    }
    // `session queue <chat> --json`: the chat is in a turn and the queue
    // answers at 14 with nothing of ours.
    w.now = sec(14);
    return { stdout: JSON.stringify({ items: [] }), stderr: '' };
  });
  const real = copilotSend(APP, { run: r.run });
  const send = async (chat, text, options) => {
    w.sends.push({ at: w.now, chat, line: text });
    return real(chat, text, options);
  };
  assert.deepEqual(await w.round(sec(0), { send }), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: the first wake went out');
  assert.deepEqual(r.runs.map(([, args]) => args.slice(0, 2)), [['session', 'send'], ['session', 'queue']], 'set-up: the send, then the queue');
  assert.deepEqual(await w.round(sec(301), { send }), [], 'not before 5 minutes from the exit of `session send`');
  assert.deepEqual(await w.round(sec(302), { send }), [{ bot: 'kq', chat: CHAT, ok: true }], 'the retry at 302');
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(302, 1)]);
});

test('a send that never calls sent() and returns true at 14: the 5 minutes count from 14, none at 313, one at 314', async (t) => {
  const w = await world(t);
  await w.notice(sec(0));
  w.answer = async () => {
    w.now = sec(14);
    return true;
  };
  await w.round(sec(0));
  w.answer = () => true;
  assert.deepEqual(await w.round(sec(313)), [], 'not before 5 minutes from the return');
  assert.deepEqual(await w.round(sec(314)), [{ bot: 'kq', chat: CHAT, ok: true }], 'the retry at 314');
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(314, 1)]);
});

// Also the change's tasks.md "a read between the send and the arming".
test('a read between the end of the send (sent() at 2) and its return (14) cancels the retry: the row is gone, no retry, and a later notice wakes at once', async (t) => {
  const w = await world(t);
  await w.notice(sec(0));
  w.answer = async (chat, text, options) => {
    w.now = sec(2);
    options.sent();
    const out = await w.read(sec(5));
    assert.equal(out.notices.length, 1, 'set-up: the read at 5 is tied to the chat and gives the notice');
    w.now = sec(14);
    return true;
  };
  assert.deepEqual(await w.round(sec(0)), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: the send ended well');
  w.answer = () => true;
  assert.equal(w.row(), null, 'the read deleted the retry row, and the end of the send did not bring it back');
  for (let m = 1; m <= 30; m += 1) await w.round(at(m));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no retry');
  await w.notice(at(31));
  await w.round(at(31));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(31 * 60, 1)], 'the read ended the hold: a later notice wakes at once');
});

// ============================================================ 2. a retry whose notices left does not come back

// The notice is for kx; CHAT holds main/home, the fallback, so the notice goes
// there. At 300 the fallback changes to a name no chat holds, and the round
// sees no notice for CHAT; at 360 it changes back.
const READY_CASES = [
  ['without ready', null],
  ['with ready answering true', true],
  ['with ready answering false', false],
];

test('the first wake\'s notice routed away at 300 by a change of the fallback: that round ends the hold and the retry, and when it routes back at 360 no retry comes', async (t) => {
  for (const [what, answer] of READY_CASES) {
    await t.test(what, async (st) => {
      const w = await world(st, { name: 'main' });
      await w.notice(sec(0), { toBot: 'kx' });
      const ready = () => async () => answer;
      const yes = async () => true;
      assert.deepEqual(await w.round(sec(0), answer === null ? {} : { ready: yes }), [{ bot: 'main', chat: CHAT, ok: true }], 'set-up: the first wake, through the fallback');
      assert.equal(w.row()?.pending, undefined, 'set-up: the retry row is promoted');
      w.fallback = 'nobody';
      assert.deepEqual(await w.round(sec(300), answer === null ? {} : { ready: ready(300) }), [], 'nothing sent at 300');
      const rowAt300 = w.row();
      const holdAt300 = w.hold();
      w.fallback = 'main';
      for (let s = 360; s <= 30 * 60; s += 60) await w.round(sec(s), answer === null ? {} : { ready: yes });
      assert.deepEqual(w.timeline(), [sent(0, 1, 'main')], 'no retry at 360 or later');
      assert.equal(rowAt300, null, 'the retry row was gone after the round at 300: none of its notices was left');
      assert.equal(holdAt300, null, 'and the hold of the first wake had ended');
    });
  }
});

test('with the notice still routed there and ready answering false at 300, the retry stays, and is sent once ready answers true at 360', async (t) => {
  const w = await world(t, { name: 'main' });
  await w.notice(sec(0), { toBot: 'kx' });
  await w.round(sec(0), { ready: async () => true });
  assert.deepEqual(await w.round(sec(300), { ready: async () => false }), [], 'the app is not ready at 300');
  assert.notEqual(w.row(), null, 'the retry row stays');
  assert.notEqual(w.hold(), null, 'the hold stays');
  assert.deepEqual(await w.round(sec(360), { ready: async () => true }), [{ bot: 'main', chat: CHAT, ok: true }]);
  assert.deepEqual(w.timeline(), [sent(0, 1, 'main'), sent(360, 1, 'main')]);
});

// ============================================================ 3. the promotion of the retry row

// The real lease, except that the first commit after the send ended (the
// stand-in sets ended() before it calls sent()) goes to atPromotion(lease, fn).
function promotionLease(real, ended, atPromotion) {
  let done = false;
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          if (ended() && !done) {
            done = true;
            return atPromotion(target, fn);
          }
          return target.commit(fn);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('a lease lost at the promotion: one line logged, the retry row stays pending, and no retry comes from either mailroom', async (t) => {
  const w = await world(t);
  await w.notice(sec(0));
  let ended = false;
  w.answer = async (chat, text, options) => {
    w.now = sec(2);
    ended = true;
    options.sent();
    return true;
  };
  const { other, intruder } = intruderOn(w.s, w.ctx.file);
  const lease = promotionLease(w.ctx.lease, () => ended, (target, fn) => {
    // Another mailroom takes the lease between the send and the promotion.
    target.release();
    assert.equal(intruder.tryAcquire(), true, 'set-up: the other mailroom takes the lease');
    return target.commit(fn);
  });
  assert.deepEqual(await w.round(sec(0), { lease }), [], 'the round stops');
  w.answer = () => true;
  assert.equal(w.logs.length, 1, `one line logged: ${JSON.stringify(w.logs)}`);
  assert.ok(!w.logs[0].includes('\n'), 'on one line');
  assert.match(w.logs[0], /\blease\b/);
  assert.equal(w.row()?.pending, true, 'the retry row stays pending');
  for (let m = 1; m <= 30; m += 1) {
    w.now = at(m);
    await wakeDue(other, { lease: intruder, send: w.send, clock: w.clock, log: () => {} });
  }
  intruder.release();
  assert.equal(w.ctx.lease.tryAcquire(), true, 'set-up: the first mailroom again');
  for (let m = 31; m <= 60; m += 1) await w.round(at(m));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no retry');
});

test('an interruption at the promotion (its write is rolled back): the retry row stays pending, and no retry comes', async (t) => {
  const w = await world(t);
  await w.notice(sec(0));
  let ended = false;
  w.answer = async (chat, text, options) => {
    w.now = sec(2);
    ended = true;
    options.sent();
    return true;
  };
  const lease = promotionLease(w.ctx.lease, () => ended, (target, fn) =>
    target.commit((db) => {
      fn(db);
      throw new Error('interrupted at the promotion');
    }));
  await assert.rejects(w.round(sec(0), { lease }), (error) => error?.code !== LEASE_LOST && /interrupted at the promotion/.test(error.message));
  w.answer = () => true;
  assert.equal(w.row()?.pending, true, 'the retry row stays pending');
  for (let m = 1; m <= 30; m += 1) await w.round(at(m));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no retry');
});
