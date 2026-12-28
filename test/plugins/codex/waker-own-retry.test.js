// Tests of round 5 of the retry in Codex: the chat's one shared retry, due
// from the earliest line that still owes one (plugins/codex/scripts/waker.js wakeDue, promptSeen, inboxRead, openWaiting,
// wakeRecords; the prompt hook hint.js hintFor; the read of the tool server's
// inbox through core/tools.js).
//
// Requirement: the change's spec, "A wake that nobody read is retried once"
// and "A Codex chat that is not loaded is woken too", as of 2026-12-28: the
// notices of a chat share one retry (the maintainer's own answer), due 5
// minutes after the earliest first line whose notices still owe one, counted
// from that line's start, else from the later of its queueing and its
// opening; when it goes it counts as the retry of every line that went out by
// then; no later line or notice moves that time later; the opening is decided
// by the oldest line that waits; the start of a text goes to the oldest line
// with that text. At most one line of ours waits in a chat's queue at a time
// (the maintainer's yes, 2026-12-28): a line waits while it is queued (well or
// uncertain), not seen starting, not lost, and less than 5 minutes past its
// queueing or its chat's opening for it, whichever is later; while it waits, a
// new notice gets no line of its own, is announced by it and owes its retry
// from it, and a retry that falls due goes in the first round after that line
// started or stopped waiting. A round that lost the lease before its queue sends nothing
// and writes nothing more; there is no recovery (decision 15). Until earlier
// that day each line kept a retry of its own, and these tests pinned that;
// they now pin the shared retry. They answer the fifth code review's findings
// 1 to 5 and its notes on the boundary and the mutations that survived.
//
// Written from the requirement and the public interface only (2026-12-28). No
// test waits on real time: every round, opening, prompt, read, queue outcome
// and takeover is an explicit event at a clock time the test sets. Times are
// seconds after the first line. The 5 minutes, the 30 seconds and the hour
// are written out here and never read from the code. Each test pins the lines
// of the stand-in queue, in the order of its calls, and the openings of the
// stand-in opener; the state only where the review asks for it, through
// wakeRecords.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as waker from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { createTools } from '../../../core/tools.js';
import { setChat } from '../../../core/chats.js';
import { listUnread } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { A, T0, SECOND, MINUTE, HOUR, DAY } from '../../core/helpers/messages.js';
import { codexStore, transcript, hookInput } from './helpers.js';
import { intruderOn, watchLease } from '../copilot/waker-helpers.js';

const { wakeDue, inboxRead, openWaiting } = waker;
// wakeRecords is new (2026-12-28). It is looked up when it is called, so that
// where it is missing each test fails by name, after its set-up ran.
const wakeRecords = (...args) => {
  assert.equal(typeof waker.wakeRecords, 'function', 'the waker exports wakeRecords');
  return waker.wakeRecords(...args);
};

const CHAT = '019b3a51-0c0d-7e21-9a01-0a1b2c3d4e62'; // a chat id as the app gives it
const START = T0 + 10 * MINUTE; // second 0 of each timeline
const s = (seconds) => START + seconds * SECOND;
const EXPIRES = START + 3 * HOUR;

// The fixed line, and the retry's line with " Again." at the end, written out here.
const line = (n, bot = 'kq') =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;
const again = (n, bot = 'kq') => `${line(n, bot)} Again.`;
const q = (seconds, n) => [seconds, line(n)];
const qa = (seconds, n) => [seconds, again(n)];

const brief = (result) => result.map(({ bot, chat, ok, unknown }) => ({ bot, chat, ok, ...(unknown ? { unknown } : {}) }));
const WOKEN = [{ bot: 'kq', chat: CHAT, ok: true }];
const OPENERS = [['the opener on', true], ['the opener off', false]];

// CHAT holds kq/home. The rounds read the time from w.now, which each event
// sets; the queue stand-in records { at, line } and answers w.answer(w, text),
// true unless the test sets it. w.mailroom is the store and lease the rounds
// use: the seed lease, or a successor's after a takeover (w.takeOver()).
function world(t, { opens = true } = {}) {
  const dir = scratch(t, 'wake-own-codex-');
  const home = path.join(dir.dir, 'home');
  const ctx = codexStore(dir, home);
  const { store } = ctx;
  const desktop = transcript(dir.dir, 'Codex Desktop');
  const w = { dir, ctx, store, queued: [], opened: [], logs: [], now: START, answer: () => true, mailroom: { store, lease: ctx.lease } };
  w.log = (text, detail) => w.logs.push({ text, detail });
  w.queue = async (chat, text) => {
    w.queued.push({ at: w.now, chat, line: text });
    return w.answer(w, text);
  };
  w.round = (when, lease = w.mailroom.lease) => {
    w.now = when;
    return wakeDue(w.mailroom.store, { lease, queue: w.queue, clock: () => w.now, log: w.log, opens, fallback: () => 'main' });
  };
  // Rounds every `step` seconds from `from` to before `to`.
  w.rounds = async (from, to, step = 10) => {
    for (let x = from; x < to; x += step) await w.round(s(x));
  };
  // The opener: another app is in front and nobody types, at every call.
  const opener = {
    behind: async () => ({ app: 'com.apple.finder', askedAt: w.now }),
    open: async (chat) => {
      w.opened.push((w.now - START) / SECOND);
      return w.opens(chat);
    },
  };
  w.opens = () => true;
  w.open = (when) => {
    w.now = when;
    return openWaiting(w.mailroom.store, { lease: w.mailroom.lease, opener, clock: () => w.now, log: w.log, fallback: () => 'main' });
  };
  // Each second from `from` to before `to`: a round of the waker, then one of
  // the opener, which is eligible at every second.
  w.ticks = async (from, to) => {
    for (let x = from; x < to; x += 1) {
      await w.round(s(x));
      await w.open(s(x));
    }
  };
  let n = 0;
  w.notice = async (when, over = {}) => {
    n += 1;
    const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when, seedLease: w.mailroom.lease });
    return made;
  };
  w.prompt = (when, prompt) => {
    w.now = when;
    return hintFor({ input: hookInput({ session: CHAT, transcriptPath: desktop, prompt }), env: {}, home, now: when });
  };
  const tools = createTools({
    store,
    identity: A,
    address: 'owner/mac-a/codex',
    account: 'a-msg@example.com',
    clock: () => w.now,
    onInboxRead: (db, chat) => inboxRead(db, chat, { now: w.now }),
  });
  // One inbox call: the inbox gives one notice a call.
  w.read = (when) => {
    w.now = when;
    return tools.inbox({}, { chat: CHAT });
  };
  w.readAll = async (when) => {
    let count = 0;
    while ((await w.read(when)).notices.length > 0) count += 1;
    return count;
  };
  // Another mailroom takes the lease over, once the seed lease is gone.
  w.takeOver = () => {
    const { other, intruder } = intruderOn(dir, ctx.file);
    assert.equal(intruder.tryAcquire(), true, 'set-up: a successor holds the lease');
    w.mailroom = { store: other, lease: intruder };
  };
  w.timeline = () => w.queued.map((x) => [(x.at - START) / SECOND, x.line]);
  w.records = () => wakeRecords(store, CHAT);
  assert.equal(setChat(store, { chat: CHAT, bot: 'kq', name: 'home', now: T0 - DAY }).status, 'set', 'set-up: the chat takes kq/home');
  return w;
}

// ============================================================ finding 1: the shared retry is due from the earliest line

// Spec scenario "A stream of notices". Each line is seen starting at once, as
// a turn that starts and does not read, so no line of ours waits when the
// next notice comes and each gets a first line of its own. The retry at 5
// counts for the lines at 0 and 4, the one at 13 for those at 8 and 12. Until
// 2026-12-28 the shared retry was due from the latest line, and came only at
// 17.
test('first lines at minutes 0, 4, 8 and 12, each seen starting, no read: the retries at 5, for the first two, and at 13, for the last two, never later; six lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      // Each line starts at once, in the second it was queued.
      const started = async (from, to) => {
        for (let x = from; x < to; x += 10) {
          const before = w.queued.length;
          await w.round(s(x));
          for (const { line: text } of w.queued.slice(before)) assert.equal(w.prompt(s(x), text), '', `set-up: the line of ${x} starts`);
        }
      };
      let from = 0;
      for (const x of [0, 240, 480, 720]) {
        await started(from, x);
        await w.notice(s(x));
        from = x;
      }
      await started(from, 1800);
      assert.deepEqual(w.timeline(), [
        q(0, 1), q(240, 2), qa(300, 2),
        q(480, 3), q(720, 4), qa(780, 4),
      ]);
    });
  }
});

// The maintainer's example 2026-12-28 for the one waiting line: A's line,
// queued at 0, is never seen starting, and notices come at 60, 120 and 180.
// No other line goes while A's line waits; at 300 the retry's line goes, for
// all of them, with "Again.".
test('a line never seen starting and notices at 60, 120 and 180: no other line until 300; at 300 one retry, for all four; two lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      let from = 0;
      for (const x of [0, 60, 120, 180]) {
        await w.rounds(from, x);
        await w.notice(s(x));
        from = x;
      }
      await w.rounds(from, 300);
      assert.deepEqual(w.timeline(), [q(0, 1)], 'no other line before 300');
      await w.rounds(300, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 4)]);
    });
  }
});

// The shared retry is due from A, the earliest line: at 300, from its
// queueing (its chat was not opened by then), and it counts for B too, which
// came at 240 while A's line waited and was announced by it. The opening at
// 530, for the retry's line, brings no further retry. In the fifth code
// review the shared retry of that round came at 830, after the opening.
test('notices at 0 and 240, the chat opened at 530: one retry at 300, for both; none at 830; two lines in all', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 240);
  await w.notice(s(240));
  await w.rounds(240, 530);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2)], 'no line for B while A\'s line waits; the retry at 300, from A\'s queueing');
  assert.equal(await w.open(s(530)), CHAT, 'set-up: the chat is opened at 530');
  await w.rounds(530, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2)], 'nothing after the retry: it counted for B too');
});

// One notice every 240 s, each current for 50 s; notice 3 is read at 500.
// After each round no record keeps a notice that expired or was read, and no
// retry comes: each notice is gone before its retry is due. Since the one
// waiting line (2026-12-28) every other notice comes while the line of the
// one before still waits, so it is announced by that line and owes its retry
// from it: one first line for each two notices.
test('bounded state: notices every 240 s that expire after 50 s, one of them read: no record keeps a notice that is gone, and no retry comes', async (t) => {
  const w = world(t);
  for (let x = 0; x < 1800; x += 10) {
    if (x % 240 === 0) await w.notice(s(x), { expires: s(x + 50) });
    if (x === 500) assert.equal(await w.readAll(s(500)), 1, 'set-up: notice 3 is read at 500');
    await w.round(s(x));
    const current = new Set(listUnread(w.store, { chat: CHAT, fallback: 'main', now: s(x) }).map((m) => m.messageId));
    for (const record of w.records()) {
      for (const id of record.ids) assert.ok(current.has(id), `at ${x}: a record keeps ${id}, which is gone`);
    }
  }
  assert.ok(w.timeline().every(([, text]) => !text.endsWith(' Again.')), `no retry: ${JSON.stringify(w.timeline())}`);
  assert.deepEqual(w.timeline(), [q(0, 1), q(480, 1), q(960, 1), q(1440, 1)], 'one first line for each two notices');
});

// ============================================================ finding 2: the opening

// Since the one waiting line (2026-12-28) the later notices get no line of
// their own while the line at 0 waits, so that line alone is queued.
test('the opening: a line at 0 opens at 30; notices at 0 and 20, or six notices 20 s apart, give that line alone, still opened first at 30', async (t) => {
  for (const [what, times] of [['one notice at 0', [0]], ['notices at 0 and 20', [0, 20]], ['six notices 20 s apart', [0, 20, 40, 60, 80, 100]]]) {
    await t.test(what, async (st) => {
      const w = world(st);
      for (let x = 0; x < 160; x += 1) {
        if (times.includes(x)) await w.notice(s(x));
        await w.round(s(x));
        await w.open(s(x));
      }
      assert.deepEqual(w.timeline(), [q(0, 1)], 'one line, the one at 0');
      assert.equal(w.opened[0], 30, `the first opening at 30: ${JSON.stringify(w.opened)}`);
    });
  }
});

// The first line, opened at 30, is read at 60 and never seen starting, so it
// waits until 330, 5 minutes after that opening, and gives no retry. The
// notice at 400 then gets a line of its own (2026-12-28, one waiting line;
// until then the notice came at 100 and its line went behind the first).
test('after one opening, a line queued later gets its own opening, 30 s after it: openings at 30 and 430', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.ticks(0, 60);
  assert.equal(await w.readAll(s(60)), 1, 'set-up: the chat reads the first notice at 60');
  await w.ticks(60, 400);
  await w.notice(s(400));
  await w.ticks(400, 590);
  assert.deepEqual(w.timeline(), [q(0, 1), q(400, 1)], 'set-up: the second line at 400');
  assert.deepEqual(w.opened, [30, 430]);
});

// The first line starts at 0, so its retry is due at 300, and the chat is busy
// until then; the retry's line then waits, and is opened 30 s after it. The
// notice at 310 comes while it waits, so it gets no line of its own and no
// queue runs for it (2026-12-28, one waiting line; until then its own first
// queue failed at 310).
test('after the retry at 300, a new notice at 310 gets no line of its own while the retry\'s line waits; that line is opened at 330', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.round(s(0));
  assert.equal(w.prompt(s(0), line(1)), '', 'set-up: the first line starts at once');
  await w.ticks(1, 310);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1)], 'set-up: the first line and its retry');
  assert.deepEqual(w.opened, [], 'set-up: no opening yet');
  await w.notice(s(310));
  assert.deepEqual(await w.round(s(310)), [], 'no line for the new notice: the retry\'s line waits');
  await w.open(s(310));
  await w.ticks(311, 400);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1)], 'no other line');
  assert.deepEqual(w.opened, [330]);
});

// The uncertain line counts as waiting, so the notice at 10 gets no line and
// no queue of its own (2026-12-28, one waiting line; until then its queue
// failed at 10).
test('an uncertain first queue at 0, then a notice at 10 with no line of its own: the chat is opened at 30', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  w.answer = () => 'unknown';
  assert.deepEqual(brief(await w.round(s(0))), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: uncertain');
  await w.open(s(0));
  await w.ticks(1, 10);
  w.answer = () => true;
  await w.notice(s(10));
  assert.deepEqual(await w.round(s(10)), [], 'no line for the notice at 10: the uncertain line waits');
  await w.open(s(10));
  await w.ticks(11, 100);
  assert.deepEqual(w.timeline(), [q(0, 1)], 'no other line');
  assert.deepEqual(w.opened, [30]);
});

// ============================================================ finding 3: a later queue does not move an earlier clock

// A's line is seen starting at 60, so A's retry is due at 360, and B, at 120,
// gets a line of its own. B's queue loses the lease while it is in flight; a
// successor takes over, and its first round, at 130, keeps B's line as an
// uncertain line, which counts as waiting for 5 minutes from then, as the end
// of its queue is not known. A's retry, due at 360 while that line waits,
// goes in the first round after it, at 430; B, whose outcome is uncertain,
// causes no retry of its own. (Until the one waiting line, 2026-12-28, A's
// chat was opened at 60 instead, and A's retry came at 360.)
test('a later queue whose lease is lost in flight, then a successor: A\'s retry, due at 360, held while B\'s uncertain line waits, at 430; no retry for B; three lines in all', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 60);
  assert.equal(w.prompt(s(60), line(1)), '', 'set-up: A\'s line starts at 60');
  await w.rounds(60, 120);
  await w.notice(s(120));
  w.answer = (x) => {
    x.ctx.lease.release();
    return true;
  };
  assert.deepEqual(await w.round(s(120)), [], 'set-up: the round stops, lost in flight');
  w.answer = () => true;
  w.takeOver();
  await w.rounds(130, 430);
  assert.deepEqual(await w.round(s(430) - 1), [], 'not at 300 or 360, not a moment before 430');
  await w.rounds(430, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(430, 2)]);
});

// A's start is never seen (its hook is missing). B comes at 120 while A's
// line waits: no line and no queue for B, A's line announces it, and B owes
// its retry from it. The retry comes at A's own time, 300, for both.
// (Until the one waiting line, 2026-12-28, B got a line at 120 that started
// during its uncertain queue, and the test showed that start was not A's.)
test('with A\'s hook missing, B at 120 while A\'s line waits: no line for B; A\'s retry at 300, for both; two lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      await w.rounds(0, 120);
      await w.notice(s(120));
      assert.deepEqual(await w.round(s(120)), [], 'no line for B: A\'s line waits');
      await w.rounds(130, 300);
      assert.deepEqual(await w.round(s(300) - 1), [], 'not a moment before 300');
      await w.rounds(300, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2)]);
    });
  }
});

// B comes at 120 while A's line (count 1) waits, so A's line announces it.
// A's line starts at 121. The shared retry comes 5 minutes after A's start,
// at 421, and counts for B too. No line waits between 121 and 421, so the
// chat is not opened then. (Until the one waiting line, 2026-12-28, B got a
// line at 120, A started during its queue, and B's line was opened at 421;
// until earlier that day B had a retry of its own, at 721.)
test('B at 120 while A\'s line waits, A\'s line starts at 121: the retry at 421, for both; no opening while nothing waits; nothing at 721', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 120);
  await w.notice(s(120));
  assert.deepEqual(await w.round(s(120)), [], 'no line for B: A\'s line waits');
  assert.equal(w.prompt(s(121), line(1)), '', 'set-up: A\'s line starts at 121');
  await w.ticks(130, 421);
  assert.deepEqual(w.opened, [], 'no opening while the chat was busy');
  assert.deepEqual(w.timeline(), [q(0, 1)], 'no retry before 421');
  await w.ticks(421, 722);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(421, 2)], 'one retry, for both');
  assert.deepEqual(w.opened, [451], 'the retry\'s line is opened 30 s after it');
});

// The round's lease is lost after its selection, before its queue; the chat
// reads one of the two notices; then a successor takes over. Nothing was
// queued, and the read stays (spec scenario "Mailroom takeover before or
// during queue"; since 2026-12-28 there is no recovery, decision 15).
test('the lease lost before the queue, one inbox call, then a successor: nothing is queued, and the read stays', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.notice(s(0));
  let commits = 0;
  const lease = watchLease(w.ctx.lease, {
    afterCommit: () => {
      commits += 1;
      if (commits === 2) w.ctx.lease.release(); // right after the select commit
    },
  });
  assert.deepEqual(await w.round(s(0), lease), [], 'set-up: the round stops before its queue');
  assert.deepEqual(w.timeline(), [], 'set-up: nothing was queued');
  assert.equal((await w.read(s(10))).notices.length, 1, 'set-up: the chat reads one notice');
  const readId = w.store.db.prepare("SELECT message_id FROM messages WHERE state = 'read'").get().message_id;
  w.takeOver();
  await w.rounds(20, 3600);
  assert.equal(w.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(readId).state, 'read', 'the read stays');
  assert.deepEqual(w.timeline(), [], 'nothing is queued for those notices');
});

// ============================================================ a takeover after the selection, before the queue

// Spec scenario "Mailroom takeover before or during queue": nothing is
// queued, the notice keeps its claim and attempt, stays unread for inbox and
// gets no retry; a later line counts it. Rounds run for two hours after it.
// (2026-12-28, decision 15: a launch step and a recovery that announced such
// a notice anew were built and taken back the same day.)
test('a takeover after the selection and before the queue: nothing is queued for that notice and it gets no retry; it stays unread, and the next notice\'s line counts it', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  let commits = 0;
  const lease = watchLease(w.ctx.lease, {
    afterCommit: () => {
      commits += 1;
      if (commits === 2) w.ctx.lease.release();
    },
  });
  assert.deepEqual(await w.round(s(0), lease), [], 'set-up: the round stops before its queue');
  assert.deepEqual(w.timeline(), [], 'set-up: nothing was queued');
  w.takeOver();
  await w.rounds(10, 7200);
  assert.deepEqual(w.timeline(), [], 'no line and no retry for it');
  assert.equal(listUnread(w.store, { chat: CHAT, fallback: 'main', now: s(7200) }).length, 1, 'it stays unread for inbox');
  await w.notice(s(7200));
  await w.round(s(7200));
  assert.deepEqual(w.timeline(), [q(7200, 2)], 'the next notice\'s line counts it');
});

test('a takeover while the queue is in flight: no second line and no retry', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  w.answer = (x) => {
    x.ctx.lease.release();
    return true;
  };
  assert.deepEqual(await w.round(s(0)), [], 'set-up: lost in flight');
  w.answer = () => true;
  w.takeOver();
  await w.rounds(10, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1)]);
});

// ============================================================ finding 5: identical successive first lines

// Spec scenario "A read while a Codex line waits" (2026-12-28): A at 0 is read
// at 60 while its line waits; B at 120 gets no line of its own, as A's line
// still waits, and owes its retry from it. A's line starts at 130, with B
// unread, so B's retry is due 5 minutes after that start, at 430; a read
// before then cancels it. (Until the one waiting line, B got a line with A's
// text at 120, started at 390, and its retry came at 690.)
test('A read at 60 while its line waits, B at 120: no line for B; A\'s line starts at 130: B\'s retry at 430; a read before then cancels it', async (t) => {
  for (const [what, read] of [['no read', null], ['a read at 400', 400]]) {
    for (const [how, opens] of OPENERS) {
      await t.test(`${what}, ${how}`, async (st) => {
        const w = world(st, { opens });
        await w.notice(s(0));
        await w.rounds(0, 60);
        assert.equal(await w.readAll(s(60)), 1, 'set-up: the chat reads A at 60');
        await w.rounds(60, 120);
        await w.notice(s(120));
        await w.rounds(120, 130);
        assert.deepEqual(w.timeline(), [q(0, 1)], 'no line for B: A\'s line waits');
        assert.equal(w.prompt(s(130), line(1)), '', 'set-up: A\'s line starts at 130');
        await w.rounds(130, 400);
        if (read !== null) assert.equal(await w.readAll(s(read)), 1, 'set-up: the chat reads B');
        await w.rounds(400, 430);
        assert.deepEqual(await w.round(s(430) - 1), [], 'not at 300, not a moment before 430');
        await w.rounds(430, 3600);
        assert.deepEqual(w.timeline(), read === null ? [q(0, 1), qa(430, 1)] : [q(0, 1)]);
      });
    }
  }
});

// A at 0 is read at 60; its line is never seen starting, so it waits until
// 300 and then no longer counts as waiting. B, at 320, gets a line of its own
// with the same text. The starts at 330 and 340 go to the two lines in queue
// order (spec scenario "Two Codex lines with the same text"), so B's retry
// counts from 340, not from B's queueing. (Until the one waiting line,
// 2026-12-28, B came at 120 and both lines waited together.)
test('two lines with the same text, the second queued after the first stopped waiting, start at 330 and 340: each start goes to its own line, in queue order; B\'s retry at 640', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      await w.rounds(0, 60);
      assert.equal(await w.readAll(s(60)), 1, 'set-up: the chat reads A at 60');
      await w.rounds(60, 320);
      await w.notice(s(320));
      await w.rounds(320, 330);
      assert.deepEqual(w.timeline(), [q(0, 1), q(320, 1)], 'set-up: B\'s line has A\'s text');
      assert.equal(w.prompt(s(330), line(1)), '', 'set-up: the first start, A\'s line');
      assert.equal(w.prompt(s(340), line(1)), '', 'set-up: the second start, B\'s line');
      await w.rounds(340, 640);
      assert.deepEqual(await w.round(s(640) - 1), [], 'not at 620, not a moment before 640');
      await w.rounds(640, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(320, 1), qa(640, 1)]);
    });
  }
});

// ============================================================ the boundary: the round's selection decides

test('the boundary: B comes at 299 and is unread when the round at 300 selects: B is first announced in A\'s retry, and the next retry comes at 600, for B', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      await w.rounds(0, 300);
      await w.notice(s(299));
      assert.deepEqual(brief(await w.round(s(300))), WOKEN, 'the round at 300');
      await w.rounds(310, 600);
      assert.deepEqual(await w.round(s(600) - 1), [], 'not a moment before 600');
      await w.rounds(600, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), qa(600, 2)]);
    });
  }
});

// Spec scenario "A notice just after a retry", with the one waiting line
// (2026-12-28): the retry's line, queued at 300, still waits when B comes, so
// B gets no line of its own; that line announces it, and B's retry is due 5
// minutes after it, at 600. (Until then B got its own line at 310 and its
// retry at 610.)
test('the boundary: B comes at 301, after the retry at 300: no line for B while the retry\'s line waits; B\'s retry at 600', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 310);
  await w.notice(s(301));
  await w.rounds(310, 600);
  assert.deepEqual(await w.round(s(600) - 1), [], 'not a moment before 600');
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1)], 'no line for B at 310');
  await w.rounds(600, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), qa(600, 2)]);
});

// ============================================================ the mutations that survived the review

test('A at 0, B at 120 while A\'s line waits, B expires at 200: no line for B; A\'s one retry at 300, counting A alone; two lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      await w.rounds(0, 120);
      await w.notice(s(120), { expires: s(200) });
      await w.rounds(120, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1)]);
    });
  }
});

// A's line is seen starting at 10, so B, at 120, gets a line of its own
// (2026-12-28, one waiting line).
test('A at 0, started at 10, expires at 180, B at 120 fails or is uncertain: no retry at 310, and none later', async (t) => {
  for (const [how, answer] of [['B fails', () => false], ['B is uncertain', () => 'unknown']]) {
    await t.test(how, async (st) => {
      const w = world(st);
      await w.notice(s(0), { expires: s(180) });
      await w.round(s(0));
      assert.equal(w.prompt(s(10), line(1)), '', 'set-up: A\'s line starts at 10');
      await w.rounds(10, 120);
      await w.notice(s(120));
      w.answer = answer;
      await w.round(s(120));
      w.answer = () => true;
      await w.rounds(130, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)]);
    });
  }
});
