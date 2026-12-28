// Tests of the one retry of a Copilot wake that nobody read (core/copilot-waker.js
// wakeDue, with the read of the tool server's inbox through core/tools.js and
// the session start's claim through core/notices.js claimAnnouncements).
//
// Requirement: openspec/changes/announce-an-unread-wake-again, harness-plugins
// "A wake that nobody read is retried once" and the changed sentences of
// "Copilot plugin in the desktop app only" and "Copilot's mailroom in the Orca
// plugin" (agreed by the maintainer on 2026-12-28). In short: a first wake that
// went out is sent once more 5 minutes after its send ended, when no read of
// the chat followed and one of its notices is still unread and routed there;
// the retry counts all unread notices; nothing causes a third wake. Since the
// maintainer's rule of 2026-12-28 ("the join goes") a notice that comes in
// those 5 minutes is sent at once; until then it waited for the retry and was
// announced in it. Since the same day the notices of a chat share one retry,
// due 5 minutes after the earliest first wake whose notices still owe one, and
// it counts as the retry of every wake that went out by then: no later
// arrival moves it later. Until then the shared retry was due 5 minutes after
// the later send, and for a while each first wake had a retry of its own.
//
// Written from the requirement and the public interface only, before the code
// (2026-12-28). No test waits on real time: every round is one wakeDue call at
// a `now` the test gives, and every event (a read, a takeover, a stop) is made
// by the test at a known point. The 5 minutes are written out here and
// never read from the code. Mostly only what is sent, claimed and logged is
// looked at; where the state matters, through wakeRecords (since
// 2026-12-28).
//
// Notices are stored through receiveBatch in a real store under <repo>/.tmp
// (codexStore: the file name is cosmetic). The send is a stand-in; no program
// runs. The read is the real inbox tool with the hold callback that the
// Copilot tool server passes (core/copilot-server.js: clearWake).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as waker from '../../core/copilot-waker.js';
import { claimAnnouncements, recordAttempt } from '../../core/notices.js';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { scratch } from './helpers/procs.js';
import { A, T0, SECOND, MINUTE, DAY } from './helpers/messages.js';
import { codexStore, setIdentity, unreadLine } from '../plugins/codex/helpers.js';
import { intruderOn, watchLease, snapshot, claimedIds } from '../plugins/copilot/waker-helpers.js';

const { wakeDue, clearWake } = waker;

// wakeRecords is new (2026-12-28), looked up when it is called, so that a
// missing export fails the test that needs it, by name, after its set-up ran.
// Only the record's notices and the time its send ended are compared.
const kept = (store, chat) => {
  assert.equal(typeof waker.wakeRecords, 'function', 'copilot-waker.js exports wakeRecords');
  return waker.wakeRecords(store, chat).map((r) => ({
    ids: [...r.ids].sort(), ...(r.at === undefined ? {} : { at: r.at }), ...(r.pending ? { pending: true } : {}),
  }));
};

const CHAT = 'chat-1';
const OTHER = 'chat-2';
const START = T0 + 10 * MINUTE; // minute 0 of each timeline
const at = (minutes) => START + minutes * MINUTE;
const AGAIN = 5 * MINUTE; // the retry is due this long after the send ended
const EXPIRES = at(120); // the notices' expiry, unless a test gives another

// The fixed line, written out here.
const line = (n, bot = 'kq') =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;

// CHAT holds kq/home. send is a stand-in that records { at, chat, line, by }
// and answers w.answer(chat, line, options), true unless the test sets it.
async function world(t, { name = 'kq' } = {}) {
  const s = scratch(t, 'wake-again-copilot-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  const { store } = ctx;
  const w = { s, ctx, store, sends: [], logs: [], now: START, answer: () => true };
  w.log = (...args) => w.logs.push(args.join(' '));
  w.sendAs = (by) => async (chat, text, options) => {
    w.sends.push({ at: w.now, chat, line: text, by });
    return w.answer(chat, text, options);
  };
  w.send = w.sendAs('first');
  // One round of the mailroom at `when`.
  w.round = (when, options = {}) => {
    w.now = when;
    return wakeDue(store, { lease: ctx.lease, send: w.send, now: when, log: w.log, ...options });
  };
  // One round each minute from `from` to `to`, both included.
  w.rounds = async (from, to, options = {}) => {
    for (let m = from; m <= to; m += 1) await w.round(at(m), options);
  };
  let n = 0;
  // A notice for kq (or as given), made and stored at `when`.
  w.notice = async (when, over = {}) => {
    n += 1;
    const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when });
    return made;
  };
  // The inbox tool of the Copilot tool server, with the clock at `when`.
  const tools = createTools({
    store,
    identity: A,
    address: 'owner/mac-a/copilot',
    account: 'a-msg@example.com',
    clock: () => w.now,
    onInboxRead: (db, chat) => clearWake(db, chat),
  });
  // chat null: a call that came with no ticket, so Heyfleet does not know the chat.
  w.read = (when, chat = CHAT, args = {}) => {
    w.now = when;
    return tools.inbox(args, { chat: chat ?? undefined });
  };
  w.sessionStart = (when, chat = CHAT) => claimAnnouncements(store, { chat, now: when });
  w.claimed = (chat = CHAT) => claimedIds(store, chat);
  // The sends as [minute, chat, count]: easy to compare.
  w.timeline = () => w.sends.map((x) => [(x.at - START) / MINUTE, x.chat, x.line]);
  await setIdentity(store, CHAT, name);
  return w;
}

const sent = (minute, n, chat = CHAT, bot = 'kq') => [minute, chat, line(n, bot)];

// What a round gave, by the fields that a first wake gives today; a retry may
// add others.
const brief = (result) => result.map(({ bot, chat, ok, unknown }) => ({ bot, chat, ok, ...(unknown ? { unknown } : {}) }));
const WOKEN = [{ bot: 'kq', chat: CHAT, ok: true }];

// ============================================================ the retry and its time

test('a first wake that went out and that no read followed is sent once more 5 minutes after the send ended, not before', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  assert.deepEqual(brief(await w.round(at(0))), WOKEN, 'set-up: the first wake');
  await w.rounds(1, 4);
  assert.deepEqual(await w.round(at(0) + AGAIN - 1), [], 'not a moment before 5 minutes');
  assert.deepEqual(w.timeline(), [sent(0, 1)]);
  assert.deepEqual(brief(await w.round(at(0) + AGAIN)), WOKEN, 'the retry at 5 minutes');
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)], 'the same fixed line, with the count');
});

test('never a third wake for a notice: after the retry, rounds up to its expiry send nothing when no other notice comes', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.rounds(0, 119);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)]);
});

// Since 2026-12-28 the chat's one retry is due 5 minutes after the earliest
// wake that still owes one, A's, and it counts as B's retry too: one retry at
// 5. Until then the shared retry was due after the latest wake, at 7, and for
// a while in between each wake had a retry of its own, at 5 and at 7.
test('a notice that came in the 5 minutes is sent at once, counting both, and the two share one retry at 5, from A\'s wake; no third wake', async (t) => {
  const w = await world(t);
  const a = await w.notice(at(0));
  assert.deepEqual(brief(await w.round(at(0))), WOKEN);
  await w.rounds(1, 1);
  const b = await w.notice(at(2));
  assert.deepEqual(brief(await w.round(at(2))), WOKEN, 'B is sent at once');
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2)], 'counting both');
  assert.deepEqual(w.claimed(), [a.id, b.id].sort(), 'B was announced in its own send');
  const start = w.sessionStart(at(2) + SECOND);
  assert.equal(start.claimed, 0, 'so a session start has nothing to claim');
  await w.rounds(3, 4);
  assert.deepEqual(await w.round(at(5) - 1), [], 'none before 5');
  assert.deepEqual(brief(await w.round(at(5))), WOKEN, 'the shared retry at 5, from A\'s wake');
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(5, 2)], 'it counts both');
  await w.rounds(6, 119);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(5, 2)], 'nothing at 7: the retry at 5 was B\'s too; no third wake of A or B');
});

// Spec scenario "Never a third wake for a notice". Since 2026-12-28 A and B
// share one retry at 5, due from A's wake, the earliest; until then the shared
// retry came at 7, and for a while each had its own, at 5 and 7.
test('A at 0, B at 2 at once, their shared retry at 5, C at 21 and its retry at 26, each with the count 3 at the end; A and B cause nothing after 5', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.rounds(0, 1);
  await w.notice(at(2));
  await w.rounds(2, 20);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(5, 2)], 'nothing more after the retry');
  await w.notice(at(21));
  await w.rounds(21, 119);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(5, 2), sent(21, 3), sent(26, 3)]);
});

// ============================================================ the notices of the first wake are gone

// Spec scenario "The notice of the first wake is gone": no read here. Since
// the maintainer's rule of 2026-12-28 ("the join goes") B is sent at 2. A's
// wake, with no notice left that owes a retry, sets no time, so the chat's
// retry is due from B's wake, at 7, and counts B alone (the shared retry of
// 2026-12-28, due from the earliest wake that still owes one). Before that B
// waited for minute 5 and had its own first wake there.
test('A expired before minute 5 without a read: no retry at 5, B, which came at minute 2, is sent at 2, and the chat\'s retry at 7, due from B\'s wake, counts B alone', async (t) => {
  const w = await world(t);
  await w.notice(at(0), { expires: at(4) });
  await w.round(at(0));
  await w.rounds(1, 1);
  await w.notice(at(2));
  await w.rounds(2, 6);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2)], 'B at 2, counting both; nothing at 5');
  await w.rounds(7, 30);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(7, 1)], 'the retry for B, and nothing more');
});

// Since the maintainer's rule of 2026-12-28 ("the join goes") B is sent at 2
// and the first chat's retry is due from B's wake, at 7, for B alone, since
// A's wake there, whose notice moved away, owes none (the shared retry of
// 2026-12-28, due from the earliest wake that still owes one). Before that B
// waited for minute 5 and had its own first wake there, with a retry at 10.
test('A now routes to a second chat before minute 5, without a read: B was sent at 2, the first chat\'s retry at 7 counts B alone, and the second chat gets its own first wake and retry', async (t) => {
  // The first chat holds main/home, the default fallback: a notice for kx goes
  // there until a chat takes kx/home.
  const w = await world(t, { name: 'main' });
  await w.notice(at(0), { toBot: 'kx' });
  await w.round(at(0));
  await w.rounds(1, 1);
  await w.notice(at(2), { toBot: 'main' });
  await w.rounds(2, 2);
  assert.equal(setChat(w.store, { chat: OTHER, bot: 'kx', name: 'home', now: at(3) - SECOND }).status, 'set', 'set-up: the second chat takes kx/home');
  await w.rounds(3, 30);
  assert.deepEqual(w.timeline(), [
    sent(0, 1, CHAT, 'main'),
    sent(2, 2, CHAT, 'main'),
    sent(3, 1, OTHER, 'kx'),
    sent(7, 1, CHAT, 'main'),
    sent(8, 1, OTHER, 'kx'),
  ]);
});

// Only the notices that the first wake newly announced cause its retry. H was
// hinted in the chat by a session start before A came, so it is counted in
// A's wake but causes nothing: once A is gone, H still unread brings no retry.
// No round runs between the claim of H and A, so that H is still a notice that
// no wake tried when A's wake goes out.
test('a notice that a session start had already hinted is counted in the first wake but causes no retry: with the new notice gone, nothing is sent at 5 minutes and nothing waits', async (t) => {
  const w = await world(t);
  const h = await w.notice(at(0));
  const start = w.sessionStart(at(0));
  assert.equal(start.claimed, 1, 'set-up: the session start hinted H');
  await w.notice(at(1), { expires: at(3) });
  await w.round(at(1));
  assert.deepEqual(w.timeline(), [sent(1, 2)], 'set-up: the first wake is for A and counts H');
  await w.rounds(2, 5);
  assert.deepEqual(await w.round(at(6)), [], 'nothing at 5 minutes: A expired, and H is no cause');
  assert.deepEqual(w.timeline(), [sent(1, 2)]);
  assert.equal(w.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(h.id).state, 'unread', 'H is still unread');
  assert.ok(w.claimed().includes(h.id), 'and still claimed in the chat');
  await w.notice(at(7));
  await w.round(at(7));
  assert.deepEqual(w.timeline(), [sent(1, 2), sent(7, 2)], 'a later notice wakes the chat at once');
});

// Spec scenario "A report of Heyfleet itself".
test('a report of Heyfleet itself as the only message that woke the chat is retried as a notice is', async (t) => {
  const w = await world(t);
  // The row as core/sent.js reportUnread writes it.
  w.store.db
    .prepare(
      `INSERT INTO messages (message_id, kind, to_bot, to_chat, body, created, expires, wake, state)
       VALUES (?, 'report', ?, ?, ?, ?, ?, 1, 'unread')`,
    )
    .run('report-0001', 'kq', '', 'Your notice to someone was not read within 30 minutes.', at(0), at(0) + DAY);
  await w.rounds(0, 30);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)]);
});

// ============================================================ a read

// Spec scenario "A read in time".
test('a read in the 5 minutes cancels the retry, also a read of one of two notices or one refused for its id; a later notice then wakes the chat at once', async (t) => {
  const cases = [
    ['the whole read', 1, {}],
    ['one of two notices read', 2, {}],
    ['a read refused for its id', 1, { id: 'zz' }],
  ];
  for (const [what, count, args] of cases) {
    await t.test(what, async (st) => {
      const w = await world(st);
      for (let i = 0; i < count; i += 1) await w.notice(at(0));
      await w.round(at(0));
      const out = await w.read(at(2), CHAT, args);
      assert.notEqual(out.status, 'no-identity', 'set-up: the call is tied to the chat');
      await w.rounds(3, 10);
      assert.deepEqual(w.timeline(), [sent(0, count)], 'no retry');
      await w.notice(at(11));
      await w.round(at(11));
      const left = args.id ? count + 1 : count; // a refused read reads nothing
      assert.deepEqual(w.timeline(), [sent(0, count), sent(11, left)], 'the next notice wakes at once');
    });
  }
});

test('an inbox call that Heyfleet cannot tie to a chat (no ticket) is no read: the retry still comes', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.round(at(0));
  const out = await w.read(at(2), null);
  assert.equal(out.status, 'no-identity', 'set-up: answered without knowing the chat');
  await w.rounds(3, 5);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)]);
});

// A read while the send is still running, after the round recorded the wake:
// the stand-in send makes the read before it answers true.
test('a read during the send of the first wake cancels its retry, and is not undone when the send then ends well: a later notice wakes the chat at once', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  let reads = 0;
  w.answer = async () => {
    if (reads === 0) {
      reads += 1;
      const out = await w.read(at(0), CHAT);
      assert.equal(out.notices.length, 1, 'set-up: the read during the send gives the notice');
    }
    return true;
  };
  assert.deepEqual(brief(await w.round(at(0))), WOKEN, 'set-up: the send ended well');
  await w.notice(at(1));
  await w.rounds(1, 10);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(1, 1), sent(6, 1)], 'no retry of the first wake; the later notice has a first wake of its own and its own retry');
});

// Since 2026-12-28 the retry lives in the chat's wake records (wakeRecords),
// under the old hold key, and no copilot-wake-again row is written. A read
// deletes the chat's records; these two tests ask the store through
// wakeRecords, and the timeline shows what that changes.
test('a read after a first wake went out deletes that chat\'s wake records, and leaves those of another chat', async (t) => {
  const w = await world(t);
  await setIdentity(w.store, OTHER, 'ops');
  const a = await w.notice(at(0));
  const o = await w.notice(at(0), { toBot: 'ops' });
  await w.round(at(0));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(0, 1, OTHER, 'ops')], 'set-up: both chats woken');
  assert.deepEqual(kept(w.store, CHAT), [{ ids: [a.id], at: at(0) }], 'set-up: the first chat has its record');
  assert.deepEqual(kept(w.store, OTHER), [{ ids: [o.id], at: at(0) }], 'set-up: the second chat has its record');
  assert.equal(w.store.getState(`copilot-wake-again:${CHAT}`), null, 'no retry row is written');
  const out = await w.read(at(2), CHAT);
  assert.equal(out.notices.length, 1, 'set-up: the read is tied to the first chat');
  assert.deepEqual(kept(w.store, CHAT), [], 'the read deleted the first chat\'s records');
  assert.deepEqual(kept(w.store, OTHER), [{ ids: [o.id], at: at(0) }], 'the second chat\'s record stays');
  await w.rounds(3, 5);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(0, 1, OTHER, 'ops'), sent(5, 1, OTHER, 'ops')], 'only the second chat is retried');
});

test('a read while the first wake is still being sent deletes the pending record that the round wrote, and the end of the send does not bring it back', async (t) => {
  const w = await world(t);
  const a = await w.notice(at(0));
  w.answer = async () => {
    assert.deepEqual(kept(w.store, CHAT), [{ ids: [a.id], pending: true }], 'set-up: the round wrote its pending record before the send');
    const out = await w.read(at(0), CHAT);
    assert.equal(out.notices.length, 1, 'set-up: the read is tied to the chat');
    assert.deepEqual(kept(w.store, CHAT), [], 'the read deleted the record');
    return true;
  };
  assert.deepEqual(brief(await w.round(at(0))), WOKEN, 'set-up: the send ended well');
  assert.deepEqual(kept(w.store, CHAT), [], 'still gone after the send ended');
  await w.rounds(1, 10);
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no retry');
});

// ============================================================ outcomes of the first wake

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") B waited
// for a hold of 15 minutes here; now B is sent in the next round.
test('no retry after a first wake whose outcome is uncertain (a time limit, or a stop during the send); a new notice is sent in the next round', async (t) => {
  const cases = [
    ['a time limit', () => async () => 'unknown'],
    ['a stop during the send', (controller) => async () => {
      controller.abort();
      return 'unknown';
    }],
  ];
  for (const [what, make] of cases) {
    await t.test(what, async (st) => {
      const w = await world(st);
      const controller = new AbortController();
      await w.notice(at(0));
      w.answer = make(controller);
      assert.deepEqual(brief(await w.round(at(0), { signal: controller.signal })), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }]);
      w.answer = () => true;
      await w.rounds(1, 1);
      assert.deepEqual(w.timeline(), [sent(0, 1)], 'no retry');
      await w.notice(at(2));
      await w.rounds(2, 20);
      assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(7, 2)], 'B wakes as a first wake at 2, after the uncertain one, and has its own retry');
    });
  }
});

test('no retry after a first wake whose lease was lost while it was sent, also by the mailroom that took over', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  w.answer = () => {
    w.ctx.lease.release(); // the lease is lost while the send runs
    return true;
  };
  assert.deepEqual(await w.round(at(0)), [], 'set-up: the round stops');
  assert.equal(w.logs.length, 1, 'one line logged');
  const { other, intruder } = intruderOn(w.s, w.ctx.file);
  assert.equal(intruder.tryAcquire(), true, 'set-up: another mailroom holds the lease');
  w.answer = () => true;
  const send = w.sendAs('second');
  for (let m = 1; m <= 30; m += 1) {
    w.now = at(m);
    await wakeDue(other, { lease: intruder, send, now: at(m), log: () => {} });
  }
  assert.deepEqual(w.timeline(), [sent(0, 1)]);
});

// A takeover after the selection commit and before the send: nothing was
// sent. As the spec says (scenario "Mailroom takeover before or during
// send"), the old round writes nothing more, and its notice keeps its claim
// and attempt, stays unread for inbox, gets no hint of its own and no retry;
// the next round's sweep drops the record that the stopped round left
// pending. For a while on 2026-12-28 a launch step and a recovery made the
// successor announce the notice anew; the maintainer's word of that day to
// add nothing for rare cases took them back (the change's decision 15). The
// round stops either at the selection's own commit check (another mailroom
// took the lease, or the same Lease object won it back under a new
// generation) or because lease.check() says no before the send.
test('no retry after a first wake that a takeover stopped after its selection and before its send: nothing was sent, by either mailroom, and the notice keeps its claim', async (t) => {
  const variants = [
    ['another mailroom took the lease', 'other'],
    ['the same Lease object won it back under a new generation', 'same'],
    ['lease.check() said no before the send', 'check'],
  ];
  for (const [what, how] of variants) {
    await t.test(what, async (st) => {
      const w = await world(st);
      const a = await w.notice(at(0));
      const { other, intruder } = intruderOn(w.s, w.ctx.file);
      const real = w.ctx.lease;
      let stopped = false;
      const lease = watchLease(real, {
        afterCommit: () => {
          if (stopped || how === 'check' || w.claimed().length === 0) return;
          stopped = true; // right after the selection commit
          assert.equal(intruder.tryAcquire(), true, 'set-up: taken over after the selection commit');
          if (how === 'same') {
            intruder.release();
            assert.equal(real.check(), false, 'set-up: the round\'s Lease sees the takeover');
            assert.equal(real.tryAcquire(), true, 'set-up: the same Lease object takes the lease again');
          }
        },
        check: how === 'check' ? () => false : undefined,
      });
      assert.deepEqual(await w.round(at(0), { lease }), [], 'set-up: stopped before the send');
      assert.deepEqual(w.timeline(), [], 'set-up: nothing sent');
      assert.deepEqual(w.claimed(), [a.id], 'set-up: the selection reserved the notice');
      if (how === 'other') {
        const send = w.sendAs('second');
        for (let m = 1; m <= 30; m += 1) {
          w.now = at(m);
          await wakeDue(other, { lease: intruder, send, now: at(m), log: () => {} });
        }
      } else {
        await w.rounds(1, 30);
      }
      assert.deepEqual(w.timeline(), [], 'no send and no retry, from either mailroom');
      assert.deepEqual(w.claimed(), [a.id], 'the notice keeps its claim');
      assert.equal(w.sessionStart(at(31)).claimed, 0, 'and gets no hint of its own');
    });
  }
});

test('a first wake that definitely failed is as today: released for the session start, not tried again, and no retry', async (t) => {
  const w = await world(t);
  const a = await w.notice(at(0));
  w.answer = () => false;
  assert.deepEqual(brief(await w.round(at(0))), [{ bot: 'kq', chat: CHAT, ok: false }]);
  w.answer = () => true;
  await w.rounds(1, 30);
  assert.deepEqual(w.timeline(), [sent(0, 1)]);
  assert.deepEqual(w.claimed(), [], 'released');
  assert.equal(w.sessionStart(at(31)).claimed, 1, 'the session start hints it');
  assert.deepEqual(w.claimed(), [a.id]);
});

// ============================================================ the retry itself

test('the retry asks ready again: a no defers it and writes nothing, the next yes sends it', async (t) => {
  const w = await world(t);
  let answer = true;
  let asked = 0;
  const ready = async () => {
    asked += 1;
    return answer;
  };
  await w.notice(at(0));
  assert.deepEqual(brief(await w.round(at(0), { ready })), WOKEN);
  asked = 0;
  await w.rounds(1, 4, { ready });
  assert.equal(asked, 0, 'not asked while no wake is due');
  answer = false;
  const before = snapshot(w.store);
  assert.deepEqual(await w.round(at(5), { ready }), [], 'the app is not ready');
  assert.ok(asked >= 1, 'asked for the retry');
  assert.deepEqual(snapshot(w.store), before, 'nothing written');
  answer = true;
  assert.deepEqual(brief(await w.round(at(6), { ready })), WOKEN);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(6, 1)]);
});

test('the retry needs the lease: a mailroom without it sends nothing, and the retry comes once the lease is held again', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.round(at(0));
  w.ctx.lease.release();
  assert.deepEqual(await w.round(at(5)), [], 'no lease');
  assert.equal(w.ctx.lease.tryAcquire(), true, 'set-up: the lease again');
  assert.deepEqual(brief(await w.round(at(6))), WOKEN);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(6, 1)]);
});

// Spec scenario "Copilot's mailroom changes hands": a loaded chat's tool server
// and the Orca plugin are two mailrooms on two connections to one store.
test('the retry passes to the mailroom that holds the lease when it is due: it sends it once, and neither sends it again', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  assert.deepEqual(brief(await w.round(at(0))), WOKEN, 'set-up: the first mailroom wakes the chat');
  w.ctx.lease.release(); // that chat unloads
  const { other, intruder } = intruderOn(w.s, w.ctx.file);
  assert.equal(intruder.tryAcquire(), true, 'set-up: the second mailroom takes the lease');
  const second = (m) => {
    w.now = at(m);
    return wakeDue(other, { lease: intruder, send: w.sendAs('second'), now: at(m), log: () => {} });
  };
  for (let m = 1; m <= 5; m += 1) {
    assert.deepEqual(await w.round(at(m)), [], `the first mailroom sends nothing at minute ${m}`);
    await second(m);
  }
  assert.deepEqual(w.sends.map((x) => [(x.at - START) / MINUTE, x.by]), [[0, 'first'], [5, 'second']]);
  for (let m = 6; m <= 10; m += 1) await second(m);
  intruder.release();
  assert.equal(w.ctx.lease.tryAcquire(), true, 'set-up: the first mailroom again');
  await w.rounds(11, 40);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)], 'sent once');
});

test('a takeover during the send of the retry: one line logged, and no third wake from either mailroom', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.round(at(0));
  w.answer = () => {
    w.ctx.lease.release();
    return true;
  };
  w.logs.length = 0;
  assert.deepEqual(await w.round(at(5)), [], 'set-up: the round stops');
  assert.equal(w.logs.length, 1, 'one line logged');
  assert.ok(!w.logs[0].includes('\n'), 'on one line');
  assert.match(w.logs[0], /\blease\b/);
  const { other, intruder } = intruderOn(w.s, w.ctx.file);
  assert.equal(intruder.tryAcquire(), true, 'set-up: another mailroom holds the lease');
  w.answer = () => true;
  for (let m = 6; m <= 40; m += 1) {
    w.now = at(m);
    await wakeDue(other, { lease: intruder, send: w.sendAs('second'), now: at(m), log: () => {} });
  }
  intruder.release();
  assert.equal(w.ctx.lease.tryAcquire(), true);
  await w.rounds(41, 60);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)]);
});

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") a hold of
// 15 minutes followed the uncertain retry; now a new notice is sent in the
// next round.
test('a retry whose outcome is uncertain: one line logged, no further attempt, no hint of its own, and no hold from it', async (t) => {
  const cases = [
    ['a time limit', () => async () => 'unknown'],
    ['a stop during the send', (controller) => async () => {
      controller.abort();
      return 'unknown';
    }],
  ];
  for (const [what, make] of cases) {
    await t.test(what, async (st) => {
      const w = await world(st);
      await w.notice(at(0));
      await w.round(at(0));
      await w.notice(at(2));
      const controller = new AbortController();
      w.answer = make(controller);
      w.logs.length = 0;
      assert.deepEqual(brief(await w.round(at(5), { signal: controller.signal })), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }]);
      assert.equal(w.logs.length, 1, 'one line logged');
      w.answer = () => true;
      const start = w.sessionStart(at(5) + SECOND);
      assert.equal(start.claimed, 0, 'no hint of its own');
      assert.equal(start.hint, null);
      await w.rounds(5, 5);
      assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 2)], 'nothing tried again');
      await w.notice(at(6));
      await w.rounds(6, 30);
      assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 2), sent(6, 3), sent(11, 3)], 'the new notice at once, after the retry, and its own retry');
    });
  }
});

// Spec scenario "The retry fails".
test('a retry that definitely failed: one line logged, B released for the session start, A keeps its claim, nothing tried a third time, and nothing waits', async (t) => {
  const w = await world(t);
  const a = await w.notice(at(0));
  await w.round(at(0));
  const b = await w.notice(at(2));
  w.answer = () => false;
  w.logs.length = 0;
  assert.deepEqual(brief(await w.round(at(5))), [{ bot: 'kq', chat: CHAT, ok: false }]);
  assert.equal(w.logs.length, 1, 'one line logged');
  assert.ok(!w.logs[0].includes('\n'), 'on one line');
  assert.deepEqual(w.claimed(), [a.id], 'B is released, A keeps its claim');
  w.answer = () => true;
  assert.deepEqual(await w.round(at(5) + SECOND), [], 'not tried a third time');
  const start = w.sessionStart(at(6));
  assert.equal(start.claimed, 1, 'the session start hints B');
  assert.equal(start.hint, unreadLine(2, 'kq'));
  assert.deepEqual(w.claimed(), [a.id, b.id].sort());
  await w.notice(at(7));
  await w.round(at(7));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 2), sent(7, 3)], 'a new notice wakes at once');
});

// ============================================================ an older version's hold

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") that hold
// kept the new notice back for 15 minutes; now the new notice is sent in the
// next round. Since the same day such a row, { chat, at } as 0.7.0 wrote it,
// reads as no wake record, and the next round deletes it.
test('a hold that an older version wrote repeats nothing: no retry for its notices, and a new notice is sent in the next round', async (t) => {
  const w = await world(t);
  const a = await w.notice(at(0));
  // What a version before this change left after a wake that went out.
  recordAttempt(w.store, { messageId: a.id, chat: CHAT, channel: 'send' });
  w.store.db.prepare('INSERT INTO announced (message_id, chat_id) VALUES (?, ?)').run(a.id, CHAT);
  w.store.setState(`copilot-wake-chat:${CHAT}`, JSON.stringify({ chat: CHAT, at: at(0) }));
  assert.deepEqual(kept(w.store, CHAT), [], 'read as no wake record');
  await w.rounds(1, 1);
  assert.deepEqual(w.timeline(), [], 'no retry');
  assert.equal(w.store.getState(`copilot-wake-chat:${CHAT}`), null, 'the round deleted the old row');
  await w.notice(at(2));
  await w.rounds(2, 14);
  assert.deepEqual(w.timeline(), [sent(2, 2), sent(7, 2)], 'the new notice at once, counting both, and its own retry');
});

test('notices that are left unread after their retry stay unread for the chat\'s inbox', async (t) => {
  const w = await world(t);
  await w.notice(at(0), { body: 'the body of A' });
  await w.rounds(0, 30);
  const out = await w.read(at(31));
  assert.deepEqual(out.notices.map((x) => x.body), ['the body of A']);
});
