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
// - From a second review (2026-12-28): a retry whose notices left is ended by
//   the round in which it is due also when its chat no longer holds a name
//   (the name moved to another chat) or when the round stopped earlier on a
//   readiness no; and the row of an uncertain first wake, which never
//   retries, is kept no longer than one of its notices is left for that chat.
//
// Written from the requirement, the review report and the public interface
// (2026-12-28). No test waits on real time: every round is one wakeDue call
// whose `clock` the test moves, and every event (the end of the send, a read,
// the answer of the send, a takeover) is made by the test at its own clock
// time. Times are seconds from the first wake. Since 2026-12-28 the retry
// row and the hold are gone: each wake keeps a record of its own, which
// wakeRecords gives, and only the record's notices, the time its send ended
// and whether it is pending are read; a `launched` mark is shown too, so that
// one would fail the checks, since there is no launch step (decision 15 of
// the change). A wake whose send was uncertain keeps no record that could
// retry.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as waker from '../../core/copilot-waker.js';
import { LEASE_LOST } from '../../core/lease.js';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { scratch } from './helpers/procs.js';
import { A, T0, SECOND, MINUTE } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { APP, runRecorder, intruderOn } from '../plugins/copilot/waker-helpers.js';

const CHAT = 'chat-1';
const START = T0 + 10 * MINUTE; // second 0: the first wake
const sec = (s) => START + s * SECOND;
const at = (minutes) => START + minutes * MINUTE;
const EXPIRES = at(120);
const { wakeDue, clearWake, copilotSend } = waker;

// wakeRecords is new (2026-12-28), looked up when it is called, so that a
// missing export fails the test that needs it, by name, after its set-up ran.
// Only these fields are compared, so that a field left out or set to
// undefined decides nothing.
const kept = (store, chat) => {
  assert.equal(typeof waker.wakeRecords, 'function', 'copilot-waker.js exports wakeRecords');
  return waker.wakeRecords(store, chat).map((r) => ({
    ids: [...r.ids].sort(),
    ...(r.at === undefined ? {} : { at: r.at }),
    ...(r.pending ? { pending: true } : {}),
    ...(r.launched ? { launched: true } : {}),
  }));
};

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
  // The chat's wake records (2026-12-28), and only those with notices, the
  // ones that can still give a retry.
  w.records = (chat = CHAT) => kept(store, chat);
  w.retries = (chat = CHAT) => kept(store, chat).filter((x) => x.ids.length > 0);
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
test('a read between the end of the send (sent() at 2) and its return (14) cancels the retry: the record is gone, no retry, and a later notice wakes at once', async (t) => {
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
  assert.deepEqual(w.records(), [], 'the read deleted the wake\'s record, and the end of the send did not bring it back');
  for (let m = 1; m <= 30; m += 1) await w.round(at(m));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no retry');
  await w.notice(at(31));
  await w.round(at(31));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(31 * 60, 1)], 'a later notice wakes at once');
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

test('the first wake\'s notice routed away at 300 by a change of the fallback: that round ends the wake\'s record and its retry, and when it routes back at 360 no retry comes', async (t) => {
  for (const [what, answer] of READY_CASES) {
    await t.test(what, async (st) => {
      const w = await world(st, { name: 'main' });
      const made = await w.notice(sec(0), { toBot: 'kx' });
      const ready = () => async () => answer;
      const yes = async () => true;
      assert.deepEqual(await w.round(sec(0), answer === null ? {} : { ready: yes }), [{ bot: 'main', chat: CHAT, ok: true }], 'set-up: the first wake, through the fallback');
      assert.deepEqual(w.records(), [{ ids: [made.id], at: sec(0) }], 'set-up: the wake\'s record is promoted');
      w.fallback = 'nobody';
      assert.deepEqual(await w.round(sec(300), answer === null ? {} : { ready: ready(300) }), [], 'nothing sent at 300');
      const recordsAt300 = w.records();
      w.fallback = 'main';
      for (let s = 360; s <= 30 * 60; s += 60) await w.round(sec(s), answer === null ? {} : { ready: yes });
      assert.deepEqual(w.timeline(), [sent(0, 1, 'main')], 'no retry at 360 or later');
      assert.deepEqual(recordsAt300, [], 'the wake\'s record was gone after the round at 300: none of its notices was left');
    });
  }
});

test('with the notice still routed there and ready answering false at 300, the retry stays, and is sent once ready answers true at 360', async (t) => {
  const w = await world(t, { name: 'main' });
  const made = await w.notice(sec(0), { toBot: 'kx' });
  await w.round(sec(0), { ready: async () => true });
  assert.deepEqual(await w.round(sec(300), { ready: async () => false }), [], 'the app is not ready at 300');
  assert.deepEqual(w.records(), [{ ids: [made.id], at: sec(0) }], 'the wake\'s record stays (2026-12-28)');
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

// Since 2026-12-28 there is no launch step (the change's decision 15): the
// record stays pending, and the next round's sweep drops it with no retry.
test('a lease lost at the promotion: one line logged, the wake\'s record stays pending, and no retry comes from either mailroom', async (t) => {
  const w = await world(t);
  const made = await w.notice(sec(0));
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
  assert.deepEqual(w.records(), [{ ids: [made.id], pending: true }], 'the record stays pending (2026-12-28)');
  for (let m = 1; m <= 30; m += 1) {
    w.now = at(m);
    await wakeDue(other, { lease: intruder, send: w.send, clock: w.clock, log: () => {} });
  }
  intruder.release();
  assert.equal(w.ctx.lease.tryAcquire(), true, 'set-up: the first mailroom again');
  for (let m = 31; m <= 60; m += 1) await w.round(at(m));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no retry');
});

test('an interruption at the promotion (its write is rolled back): the wake\'s record stays pending, and no retry comes', async (t) => {
  const w = await world(t);
  const made = await w.notice(sec(0));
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
  assert.deepEqual(w.records(), [{ ids: [made.id], pending: true }], 'the record stays pending (2026-12-28)');
  for (let m = 1; m <= 30; m += 1) await w.round(at(m));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no retry');
});

// ============================================================ 4. a name moved away and back (second review)

const OTHER = 'chat-2';
const sentTo = (chat, second, n, bot = 'kq') => [second, chat, line(n, bot)];
const sendsTo = (w, chat) => w.timeline().filter(([, to]) => to === chat);
const take = (w, chat, when) => {
  const r = setChat(w.store, { chat, bot: 'kq', name: 'home', now: when });
  assert.equal(r.status, 'set', `set-up: ${chat} takes kq/home at ${(when - START) / SECOND}`);
};

test('a name moved to another chat at 120: the round at 300 ends the old chat\'s record and retry, and when the name comes back at 360 the old chat gets no old retry', async (t) => {
  const w = await world(t);
  const made = await w.notice(sec(0));
  assert.deepEqual(await w.round(sec(0)), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: the first wake of the first chat');
  assert.deepEqual(w.records(), [{ ids: [made.id], at: sec(0) }], 'set-up: its record is promoted');
  take(w, OTHER, sec(120)); // the first chat now holds no name
  assert.deepEqual(await w.round(sec(300)), [{ bot: 'kq', chat: OTHER, ok: true }], 'set-up: the new holder gets its own first wake at 300');
  const recordsAt300 = w.records();
  take(w, CHAT, sec(360));
  for (let s = 360; s <= 30 * 60; s += 60) await w.round(sec(s));
  assert.deepEqual(sendsTo(w, CHAT), [sentTo(CHAT, 0, 1)], 'the first chat never gets the old retry');
  assert.deepEqual(recordsAt300, [], 'the first chat\'s record was gone after the round at 300');
});

// Until 2026-12-28 this was the contrast: a row that was not yet due was not
// ended because its chat held no name for a while, and the retry came at 300.
// Since then every round's sweep keeps in a record only the notices that are
// still routed to its chat (the change's design, "The sweep"), so the round
// at 180, while A is routed to the other chat, ends the first chat's record:
// no old retry comes at 300 when the name is back. A was announced in both
// chats by then, and is still unread for the inbox.
test('a name moved away at 120 and back at 240, before the 5 minutes are over: the round at 180 ends the first chat\'s record, so no old retry comes at 300', async (t) => {
  const w = await world(t);
  const made = await w.notice(sec(0));
  await w.round(sec(0));
  take(w, OTHER, sec(120));
  assert.deepEqual(await w.round(sec(180)), [{ bot: 'kq', chat: OTHER, ok: true }], 'set-up: the other chat gets a first wake while it holds the name');
  assert.deepEqual(w.records(), [], 'the first chat\'s record ended at 180: its notice was routed away');
  take(w, CHAT, sec(240));
  for (let s = 240; s <= 30 * 60; s += 60) await w.round(sec(s));
  assert.deepEqual(sendsTo(w, CHAT), [sentTo(CHAT, 0, 1)], 'no old retry in the first chat');
  assert.deepEqual(sendsTo(w, OTHER), [sentTo(OTHER, 180, 1)], 'nor in the other chat, whose notice was routed away again at 240');
  assert.equal(w.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(made.id).state, 'unread', 'A is still unread for the inbox');
});

// ============================================================ 5. a readiness stop does not keep a spent row (second review)

// FIRST holds aa/home, which sorts before main: the round looks at it first.
// CHAT holds main/home, the fallback, and was woken at 0 for a notice to kx.
// At 300 the fallback is changed away, a notice for aa needs a wake, and
// ready says no, so the round stops at FIRST.
const FIRST = 'chat-0';
async function twoChats(t) {
  const w = await world(t, { name: 'main' });
  await setIdentity(w.store, FIRST, 'aa');
  w.kx = await w.notice(sec(0), { toBot: 'kx' });
  assert.deepEqual(await w.round(sec(0), { ready: async () => true }), [{ bot: 'main', chat: CHAT, ok: true }], 'set-up: the first wake, through the fallback');
  assert.deepEqual(w.records(), [{ ids: [w.kx.id], at: sec(0) }], 'set-up: its record is promoted');
  await w.notice(sec(250), { toBot: 'aa' });
  return w;
}

test('a round that stops at 300 on a readiness no for an earlier chat still ends the record and retry of a later chat whose notices were routed away, and no old retry comes at 360', async (t) => {
  const w = await twoChats(t);
  let asked = 0;
  w.fallback = 'nobody';
  assert.deepEqual(await w.round(sec(300), { ready: async () => { asked += 1; return false; } }), [], 'nothing sent at 300');
  assert.ok(asked >= 1, 'set-up: ready was asked, for the earlier chat');
  const recordsAt300 = w.records();
  w.fallback = 'main';
  for (let s = 360; s <= 30 * 60; s += 60) await w.round(sec(s), { ready: async () => true });
  assert.deepEqual(sendsTo(w, FIRST)[0], sentTo(FIRST, 360, 1, 'aa'), 'set-up: the earlier chat is woken once ready says yes');
  assert.deepEqual(sendsTo(w, CHAT), [sentTo(CHAT, 0, 1, 'main')], 'no old retry for the later chat');
  assert.deepEqual(recordsAt300, [], 'the later chat\'s record was gone after the round at 300');
});

test('the contrast: with the later chat\'s notice still routed there, its record stays through the readiness no at 300, and the retry comes at 360', async (t) => {
  const w = await twoChats(t);
  assert.deepEqual(await w.round(sec(300), { ready: async () => false }), [], 'nothing sent at 300');
  assert.deepEqual(w.records(), [{ ids: [w.kx.id], at: sec(0) }], 'the record stays (2026-12-28)');
  await w.round(sec(360), { ready: async () => true });
  assert.deepEqual(sendsTo(w, CHAT), [sentTo(CHAT, 0, 1, 'main'), sentTo(CHAT, 360, 1, 'main')]);
});

// ============================================================ 6. an uncertain wake keeps nothing that could retry (second review)

// Until 2026-12-28 an uncertain first wake kept a pending retry row as long as
// one of its notices was left for its chat. Since then it keeps no record with
// notices: a record of it gives no retry, and none is left after the next
// round's sweep. These two tests keep their intent (the state of an uncertain
// wake is bounded by its notices, and it never retries) under that rule.
test('an uncertain first wake keeps no record that could retry, also while its notice is left, and none after its notice is gone', async (t) => {
  const cases = [
    ['its notice expired', { expires: sec(600) }, () => {}],
    ['its notice is routed to no chat', { toBot: 'kx' }, (w) => { w.fallback = 'nobody'; }],
  ];
  for (const [what, over, away] of cases) {
    await t.test(what, async (st) => {
      const w = await world(st, { name: 'main' });
      await w.notice(sec(0), over);
      w.answer = () => 'unknown';
      assert.deepEqual(await w.round(sec(0)), [{ bot: 'main', chat: CHAT, ok: false, unknown: true }], 'set-up: the outcome of the first wake is uncertain');
      w.answer = () => true;
      assert.deepEqual(w.retries(), [], 'no record with notices after the uncertain send');
      await w.round(sec(540));
      assert.deepEqual(w.records(), [], 'nothing kept while the notice is left');
      away(w);
      await w.round(sec(660));
      assert.deepEqual(w.records(), [], 'nothing kept after the notice is gone');
      assert.deepEqual(w.timeline(), [sent(0, 1, 'main')], 'and nothing was sent again');
    });
  }
});

test('an uncertain first wake with one of its notices still unread there never retries, and keeps nothing that could', async (t) => {
  const w = await world(t);
  await w.notice(sec(0), { expires: sec(600) });
  await w.notice(sec(0));
  w.answer = () => 'unknown';
  assert.deepEqual(await w.round(sec(0)), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: uncertain');
  w.answer = () => true;
  for (let m = 1; m <= 60; m += 1) await w.round(at(m));
  assert.deepEqual(w.records(), [], 'no record is kept, though one of its notices is still unread (2026-12-28)');
  assert.deepEqual(w.timeline(), [sent(0, 2)], 'and it never retries');
});

// ============================================================ fourth review (2026-12-28)

// The review's case: the sole cause of a first wake expires at 301, while a
// readiness check runs from 300 (when the retry is due) to 302 (its yes),
// with a new notice waiting. Only the first wake's own notices are its causes,
// so the send at 302 is the new notice's first wake, with its own retry at
// 602. Since the maintainer's rule of 2026-12-28 ("the join goes") a notice
// that came at 120 has its own send at once, so the new notice here comes at
// 301, during the readiness check; until then it came at 120 and waited.
test('the sole cause expires during the readiness check of its retry: the send at 302 is the new notice\'s first wake, and its retry comes at 602', async (t) => {
  const w = await world(t);
  await w.notice(sec(0), { expires: sec(301) });
  const yes = async () => true;
  assert.deepEqual(await w.round(sec(0), { ready: yes }), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: the first wake');
  for (let s = 60; s < 300; s += 60) await w.round(sec(s), { ready: yes });
  const slow = async () => {
    w.now = sec(301);
    await w.notice(sec(301)); // the new notice comes during the check
    w.now = sec(302); // the readiness check answers yes at 302
    return true;
  };
  assert.deepEqual(await w.round(sec(300), { ready: slow }), [{ bot: 'kq', chat: CHAT, ok: true }], 'a send at 302');
  for (let s = 360; s < 602; s += 60) await w.round(sec(s), { ready: yes });
  assert.deepEqual(await w.round(sec(601), { ready: yes }), [], 'none at 601');
  assert.deepEqual(await w.round(sec(602), { ready: yes }), [{ bot: 'kq', chat: CHAT, ok: true }], 'the new notice\'s retry at 602');
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(302, 1), sent(602, 1)]);
});
