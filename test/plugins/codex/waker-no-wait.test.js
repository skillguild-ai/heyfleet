// Tests of the rule that no reminder waits, in Codex
// (plugins/codex/scripts/waker.js wakeDue, promptSeen, inboxRead, openWaiting,
// wakeRecords through ./wake-lines.js; the prompt hook hint.js hintFor; the
// read of the tool server's inbox through core/tools.js).
//
// Requirement: openspec/changes/announce-an-unread-wake-again, as the
// maintainer settled it on 2026-12-28 ("no reminder waits", and the same day
// "the join goes"). In short: no hold follows a wake any more, and no notice
// waits for a retry. A notice not yet announced in a chat gets a line in the
// next round, with no wait for a read, unless a line of ours still waits in
// that chat: at most one line of ours waits in a chat's queue at a time (the
// maintainer's yes, 2026-12-28). A line waits while it is queued (well or
// uncertain), not seen starting, not lost, and less than 5 minutes past its
// queueing or the opening of its chat for it, whichever is later. While it
// waits, a new notice is announced by it, with no line of its own, and owes
// its retry from it; a retry that falls due meanwhile goes in the first round
// after that line started or stopped waiting. The notices of a chat share
// one retry (the maintainer's own answer, 2026-12-28): it is due 5 minutes
// after the earliest first line whose notices still owe one, counted from
// that line's first seen start, or, with no start seen, from its queueing or
// the opening of its chat, whichever is later; when it goes it counts as the
// retry of every line that went out by then. A later line never moves that
// time later. Earlier the same day the shared retry was due from the later
// line, and for a while after that each line had a retry of its own. A read
// cancels the retry. The retry itself, its
// "Again.", the limit of two lines a notice, the opener and the hour after
// which a waiting line counts as lost stay as they were.
//
// Written from the requirement and the public interface only (2026-12-28). No
// test waits on real time: every round, prompt, read, queue outcome and opening
// is an explicit event at a clock time the test sets. Times are seconds after
// the first line. The 5 minutes and the hour are written out here and never
// read from the code. Each test pins every line that the rule gives, from the
// first to the last, in the order of the stand-in queue's calls.
//
// Notices are stored through receiveBatch in a real store under <repo>/.tmp.
// The queue and the opener are stand-ins; no program runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, inboxRead, openWaiting } from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { createTools } from '../../../core/tools.js';
import { setChat } from '../../../core/chats.js';
import { scratch } from '../../core/helpers/procs.js';
import { A, T0, SECOND, MINUTE, HOUR, DAY } from '../../core/helpers/messages.js';
import { codexStore, transcript, hookInput } from './helpers.js';
import { claimedIds } from '../copilot/waker-helpers.js';
import { lines, waiting } from './wake-lines.js';

const CHAT = '019b3a51-0c0d-7e21-9a01-0a1b2c3d4e61'; // a chat id as the app gives it
const START = T0 + 10 * MINUTE; // second 0 of each timeline
const s = (seconds) => START + seconds * SECOND;
const EXPIRES = START + 2 * HOUR;

// The fixed line, and the retry's line with " Again." at the end, written out here.
const line = (n, bot = 'kq') =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;
const again = (n, bot = 'kq') => `${line(n, bot)} Again.`;
const q = (seconds, n, bot = 'kq') => [seconds, line(n, bot)];
const qa = (seconds, n, bot = 'kq') => [seconds, again(n, bot)];

const brief = (result) => result.map(({ bot, chat, ok, unknown }) => ({ bot, chat, ok, ...(unknown ? { unknown } : {}) }));
const WOKEN = [{ bot: 'kq', chat: CHAT, ok: true }];

// CHAT holds kq/home (or `name`). The rounds read the time from w.now, which
// each event sets; the queue stand-in records { at, line } and answers
// w.answer(), true unless the test sets it.
function world(t, { opens = true, name = 'kq' } = {}) {
  const dir = scratch(t, 'wake-no-wait-codex-');
  const home = path.join(dir.dir, 'home');
  const ctx = codexStore(dir, home);
  const { store } = ctx;
  const desktop = transcript(dir.dir, 'Codex Desktop');
  const w = { ctx, store, queued: [], now: START, answer: () => true, fallback: 'main' };
  const log = () => {};
  w.queue = async (chat, text) => {
    w.queued.push({ at: w.now, chat, line: text });
    return w.answer(chat, text);
  };
  w.round = (when) => {
    w.now = when;
    return wakeDue(store, { lease: ctx.lease, queue: w.queue, clock: () => w.now, log, opens, fallback: () => w.fallback });
  };
  // Rounds every `step` seconds from `from` to before `to`.
  w.rounds = async (from, to, step = 10) => {
    for (let x = from; x < to; x += step) await w.round(s(x));
  };
  const opener = {
    behind: async () => ({ app: 'com.apple.finder', askedAt: w.now }),
    open: async () => true,
  };
  w.open = (when) => {
    w.now = when;
    return openWaiting(store, { lease: ctx.lease, opener, clock: () => w.now, log, fallback: () => w.fallback });
  };
  let n = 0;
  w.notice = async (when, over = {}) => {
    n += 1;
    const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when });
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
  // Every line queued, as [second, text], in the order of the queue's calls.
  w.timeline = () => w.queued.map((x) => [(x.at - START) / SECOND, x.line]);
  w.lines = () => lines(store, CHAT);
  assert.equal(setChat(store, { chat: CHAT, bot: name, name: 'home', now: T0 - DAY }).status, 'set', `set-up: the chat takes ${name}/home`);
  return w;
}

const OPENERS = [['the opener on', true], ['the opener off', false]];

// ============================================================ the cases that used to wait

// B comes at 120 while A's first line waits: B gets no line of its own, A's
// line announces it, and B owes its retry from A's line, at 300. A is no
// longer eligible then; B still is, so the retry comes at 300, with the count
// of what is unread. (Until the join went, B waited for the check at 300; for
// a while on 2026-12-28 B got its own line at 120, behind A's, and its own
// retry at 420; since the one-waiting-line rule of that day, no line goes
// behind a line that waits.)
test('the conflict case: A\'s first line waits, B comes at 120, A expires or routes away: no line for B while A\'s line waits; the retry at 300, for B; two lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(`A expires, ${what}`, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0), { expires: s(200) });
      await w.rounds(0, 120);
      await w.notice(s(120));
      assert.deepEqual(await w.round(s(120)), [], 'no line for B in the round at 120: A\'s line still waits');
      await w.rounds(130, 300);
      assert.deepEqual(await w.round(s(300) - 1), [], 'not a moment before 300');
      assert.deepEqual(w.timeline(), [q(0, 1)], 'A\'s line alone so far');
      await w.rounds(300, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1)], 'the retry at 300, for B alone: A expired');
    });
    await t.test(`A routes away and back, ${what}`, async (st) => {
      const w = world(st, { opens, name: 'main' }); // main is the default fallback
      await w.notice(s(0), { toBot: 'kx' }); // to the chat that holds the fallback name
      await w.rounds(0, 100);
      w.fallback = 'ops'; // no chat holds ops: A goes to no chat
      await w.rounds(100, 120);
      await w.notice(s(120), { toBot: 'main' });
      await w.rounds(120, 700);
      w.fallback = 'main'; // A is routed to the chat again
      await w.rounds(700, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1, 'main'), qa(300, 1, 'main')], 'no line for B while A\'s line waits; the retry at 300, for B alone; nothing for A once it is routed back');
    });
  }
});

// Holds today too; kept so that the fix keeps it.
test('a retry whose queue definitely fails while the first line waits: fresh mail at 310 gets its line at once, behind both, and its own retry; four lines in all', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 300);
  w.answer = () => false;
  assert.deepEqual(brief(await w.round(s(300))), [{ bot: 'kq', chat: CHAT, ok: false }], 'set-up: the retry fails');
  w.answer = () => true;
  await w.notice(s(310));
  await w.rounds(310, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(310, 2), qa(610, 2)]);
});

// The overlap of the maintainer's example: A's first line at 0, never seen
// starting; the retry at 300 fails; A expires at 305; B comes at 306, so B's
// line reads exactly as the old first line; the old line starts at 310.
// Codex starts queued lines in order, so that start is the old line's, the
// oldest line with that text that has not started (spec scenario "Two Codex
// lines with the same text", 2026-12-28), and B's retry is due 5 minutes after
// B's queueing, at 606. Until then the hook took the start for B's line, and
// B's retry came at 610.
test('the overlap: B\'s line at once after 306, behind the old line; the old line\'s start at 310 is the old line\'s, so B\'s retry comes at 606', async (t) => {
  const w = world(t);
  await w.notice(s(0), { expires: s(305) });
  await w.rounds(0, 300);
  w.answer = () => false;
  assert.deepEqual(brief(await w.round(s(300))), [{ bot: 'kq', chat: CHAT, ok: false }], 'set-up: the retry fails at 300');
  w.answer = () => true;
  await w.round(s(305));
  await w.notice(s(306));
  assert.deepEqual(brief(await w.round(s(306))), WOKEN, 'B\'s line in the round at 306');
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(306, 1)], 'behind the earlier lines; the same text as the old first line');
  await w.rounds(307, 310, 1);
  assert.equal(w.prompt(s(310), line(1)), '', 'the old first line starts at 310, with B unread');
  await w.rounds(310, 700, 1);
  await w.rounds(700, 3600, 60);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(306, 1), qa(606, 1)], 'no retry before 606; B\'s retry at 606, from its queueing; four lines in all');
});

// A's line starts late, at 310, after B came at 120 and after the retry at
// 300, which was due from A and counted for B too. B got no line of its own:
// A's line still waited at 120 and announced it. The late start brings
// nothing more. (Until the join went, B waited for the retry at 300; earlier
// on 2026-12-28 B got its own line at 120, and for a while its own retry at
// 420.)
test('a late start of the first line, after new mail: no line for B at 120, A\'s line announces it; the retry at 300, for both; A\'s start at 310 brings nothing at 420; two lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      await w.rounds(0, 120);
      await w.notice(s(120));
      await w.rounds(120, 310);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2)], 'set-up: no line for B, the retry at 300');
      assert.equal(w.prompt(s(310), line(1)), '', 'set-up: the first line starts late, at 310');
      await w.rounds(310, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2)], 'nothing at 420 or later');
    });
  }
});

// Spec scenario "A read while a Codex line waits" (2026-12-28): the read
// cancels A's retry; B, not yet announced, is announced by the waiting line,
// with no line of its own, and owes its retry from it, at 300.
test('a read while the first line waits, then new mail: B at 120 gets no line while that line waits; it is announced by it, and its retry comes at 300; two lines in all', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 60);
  assert.equal(await w.readAll(s(60)), 1, 'set-up: the chat reads A at 60');
  assert.equal(waiting(w.store, CHAT), true, 'set-up: the line still waits'); // its record, since 2026-12-28
  await w.rounds(60, 120);
  await w.notice(s(120));
  assert.deepEqual(await w.round(s(120)), [], 'no line for B in the round at 120: the line still waits');
  await w.rounds(130, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1)]);
});

test('a waiting line that is lost, with and without an opening: mail before and after the hour gets its line at once; three lines in all', async (t) => {
  for (const [what, opened] of [['never opened', null], ['opened at 30', 30]]) {
    await t.test(what, async (st) => {
      const w = world(st);
      await w.notice(s(0));
      await w.round(s(0));
      if (opened !== null) assert.equal(await w.open(s(opened)), CHAT, 'set-up: the chat is opened for the line');
      assert.equal(await w.readAll(s(60)), 1, 'set-up: the chat reads A at 60; the line still waits, with no retry');
      await w.rounds(60, 1800, 60);
      await w.notice(s(1800));
      assert.deepEqual(brief(await w.round(s(1800))), WOKEN, 'B at 1800, before the hour');
      assert.equal(await w.readAll(s(1810)), 1, 'set-up: the chat reads B');
      await w.rounds(1860, 3700, 60);
      await w.notice(s(3700));
      assert.deepEqual(brief(await w.round(s(3700))), WOKEN, 'C at 3700, after the hour');
      assert.equal(await w.readAll(s(3710)), 1, 'set-up: the chat reads C');
      await w.rounds(3760, 7200, 60);
      assert.deepEqual(w.timeline(), [q(0, 1), q(1800, 1), q(3700, 1)]);
    });
  }
});

// An uncertain line counts as waiting (2026-12-28), so B, at 60, gets no line
// of its own: it is announced by that line and owes its retry from it, at
// 300. A, whose own wake was uncertain, gets no retry of its own (spec
// scenario "An uncertain first wake"); the retry counts what is unread.
test('a first line whose outcome is uncertain: B at 60 gets no line while it waits, is announced by it, and owes its retry from it, at 300; two lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      w.answer = () => 'unknown';
      assert.deepEqual(brief(await w.round(s(0))), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: uncertain');
      w.answer = () => true;
      await w.rounds(10, 60);
      await w.notice(s(60));
      assert.deepEqual(await w.round(s(60)), [], 'no line for B: the uncertain line still waits');
      await w.rounds(70, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2)]);
    });
  }
});

// C comes at 330. When the retry's line started at 320, C gets its own line
// and its own retry. While the retry's line still waits (until 600, also
// when its outcome was uncertain), C is announced by it and owes its retry
// from it, at 600 (2026-12-28, one waiting line).
test('after a retry that went out: C at 330 gets its line at once once the retry\'s line started, and is announced by that line while it still waits', async (t) => {
  const cases = [
    ['its line started at 320', (w) => assert.equal(w.prompt(s(320), again(1)), '', 'set-up: the retry\'s line starts'), () => true, [q(0, 1), qa(300, 1), q(330, 2), qa(630, 2)]],
    ['its line still waits', () => {}, () => true, [q(0, 1), qa(300, 1), qa(600, 2)]],
    ['its outcome was uncertain', () => {}, () => 'unknown', [q(0, 1), qa(300, 1), qa(600, 2)]],
  ];
  for (const [what, after, retry, expected] of cases) {
    await t.test(what, async (st) => {
      const w = world(st);
      await w.notice(s(0));
      await w.rounds(0, 300);
      w.answer = retry;
      await w.round(s(300));
      w.answer = () => true;
      await w.rounds(310, 320);
      after(w);
      await w.rounds(320, 330);
      await w.notice(s(330));
      await w.rounds(330, 3600);
      assert.deepEqual(w.timeline(), expected);
    });
  }
});

// ============================================================ two notices, one waiting line, one shared retry

// A at 0, B at 120, nobody reads. While A's line waits (not seen starting,
// less than 5 minutes past its queueing or its chat's opening), B gets no line
// of its own: A's line announces it, and B owes its retry from it. With
// startA, A's line is seen starting at 10, so it no longer waits and B gets
// its own line in the round at 120, behind A's, with the count of both. The
// shared retry is due from A, the earliest line, and counts for B too
// (2026-12-28; earlier that day B always got its own line at 120, and for a
// while each line had a retry of its own).
// keepA: note A's record before B comes, for the test that compares it after
// (read only there, so that the other tests check behaviour alone).
async function twoNotices(t, opens, { answerB = () => true, before, keepA = false, startA = false } = {}) {
  const w = world(t, { opens });
  w.a = await w.notice(s(0));
  await w.round(s(0));
  if (startA) assert.equal(w.prompt(s(10), line(1)), '', 'set-up: A\'s line starts at 10');
  if (before) await before(w);
  await w.rounds(10, 120);
  if (keepA) w.held = w.lines();
  w.b = await w.notice(s(120));
  w.answer = () => answerB(w);
  w.outB = brief(await w.round(s(120)));
  w.answer = () => true;
  if (startA) assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)], 'B\'s line in the round at 120, behind A\'s, counting both');
  else assert.deepEqual(w.timeline(), [q(0, 1)], 'no line for B in the round at 120: A\'s line still waits');
  return w;
}

// The maintainer's example 2026-12-28 for the one waiting line, last part.
test('two notices, A\'s line waits: A at 0, B at 120, no read: no line for B, the retry at 300, for both; nothing at 420; two lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = await twoNotices(st, opens);
      assert.deepEqual(w.outB, [], 'nothing woken for B');
      await w.rounds(130, 300);
      assert.deepEqual(await w.round(s(300) - 1), [], 'not a moment before 300');
      assert.deepEqual(brief(await w.round(s(300))), WOKEN, 'the retry at 300, from A');
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2)], 'B does not move the retry later');
      await w.rounds(310, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2)], 'nothing more for A or B');
    });
  }
});

// The opener on, and no line seen starting: the chat is opened at 200 for A's
// line, so that line waits until 500, and the shared retry, due from the
// later of its queueing and that opening, comes at 500: one line for both.
test('two notices, the chat opened at 200 for A\'s line: no line for B; the retry at 500, for both; two lines in all', async (t) => {
  const w = await twoNotices(t, true);
  await w.rounds(130, 200);
  assert.equal(await w.open(s(200)), CHAT, 'set-up: the chat is opened at 200');
  await w.rounds(200, 500);
  assert.deepEqual(await w.round(s(500) - 1), [], 'not at 300 or 420, not a moment before 500');
  assert.deepEqual(w.timeline(), [q(0, 1)]);
  await w.rounds(500, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(500, 2)]);
});

// The maintainer's example 2026-12-28 for the one waiting line: A's line,
// queued at 0 and not started, waits when B comes at 120, so B gets no line;
// A's line is seen starting at 130 and nobody reads: one retry, for A and B,
// 5 minutes after that start, at 430.
test('two notices, A\'s line seen starting at 130, after B came at 120: no line for B; the retry at 430, 5 minutes after that start, for both; two lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = await twoNotices(st, opens);
      assert.equal(w.prompt(s(130), line(1)), '', 'set-up: A\'s line starts at 130, with B unread');
      await w.rounds(130, 430);
      assert.deepEqual(await w.round(s(430) - 1), [], 'not at 300, not a moment before 430');
      assert.deepEqual(w.timeline(), [q(0, 1)]);
      assert.deepEqual(brief(await w.round(s(430))), WOKEN, 'the retry at 430');
      await w.rounds(440, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(430, 2)], 'nothing more: the retry counted for A and B');
    });
  }
});

// The maintainer's example 2026-12-28: A's line started at 10 (seen), so it no
// longer waits and B, at 120, gets its own line. B's line is seen starting at
// 130 while B's own queue is still in flight (the stand-in queue answers only
// at 140). The shared retry is due from the earliest start, A's at 10, so it
// comes at 310 and counts for B too: nothing at 430 or 440. The queue is held
// in flight by the stand-in itself: it runs the prompt hook and moves the
// clock before it answers.
test('two notices, A\'s line started at 10, B\'s line seen starting while its own queue is in flight: the retry at 310, from A\'s start, for both; nothing at 430 or 440; three lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = await twoNotices(st, opens, {
        startA: true,
        answerB: async (x) => {
          assert.equal(x.prompt(s(130), line(2)), '', 'set-up: B\'s line starts at 130, during its queue');
          x.now = s(140); // the queue ends well at 140
          return true;
        },
      });
      assert.deepEqual(w.outB, WOKEN, 'B\'s line went out');
      await w.rounds(150, 310);
      assert.deepEqual(await w.round(s(310) - 1), [], 'not a moment before 310');
      assert.deepEqual(brief(await w.round(s(310))), WOKEN, 'the retry at 310');
      await w.rounds(320, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(310, 2)], 'nothing more, and nothing at 430 or 440');
    });
  }
});

// A's line started at 10, so B, at 120, gets its own line, and B's queue is
// uncertain or definitely fails: B gets no retry of its own. A keeps its
// record as it was (since 2026-12-28 the record stands for the line), and the
// shared retry is due from A's start, at 310. An uncertain B line counts as
// waiting until 420, 5 minutes after its queueing, so the retry, due while it
// waits, goes in the first round after that, at 420; a failed B line does
// not wait, so the retry comes at 310. It counts what is unread. A definitely
// failed B is released for the hint (it is no longer claimed in the chat),
// until the retry announces it.
test('two notices, A\'s line started at 10, B\'s queue uncertain or failed: A\'s record as it was, the retry from A\'s start, held while an uncertain B line waits; no retry for B; three lines in all', async (t) => {
  const outcomes = [
    ['uncertain', () => 'unknown', [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 420],
    ['failed', () => false, [{ bot: 'kq', chat: CHAT, ok: false }], 310],
  ];
  for (const [how, answerB, outB, due] of outcomes) {
    for (const [what, opens] of OPENERS) {
      await t.test(`${how}, ${what}`, async (st) => {
        const w = await twoNotices(st, opens, { answerB, keepA: true, startA: true });
        assert.deepEqual(w.outB, outB, `set-up: B's queue is ${how}`);
        assert.equal(w.held.length, 1, 'set-up: A\'s record alone before B\'s line');
        assert.deepEqual(w.lines()[0], w.held[0], 'A\'s record as it was before B\'s line');
        assert.deepEqual(w.lines().filter((l) => l.ids > 0), w.held, 'and no other record keeps a notice');
        if (how === 'failed') assert.deepEqual(claimedIds(w.store, CHAT), [w.a.id], 'B released for the hint');
        await w.rounds(130, due);
        assert.deepEqual(await w.round(s(due) - 1), [], `not a moment before ${due}`);
        assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)]);
        assert.deepEqual(brief(await w.round(s(due))), WOKEN, `the retry at ${due}`);
        await w.rounds(due + 10, 3600);
        assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(due, 2)], 'no retry for B');
      });
    }
  }
});

// A read cancels the retry: at 200, while A's line still waits and announces
// B, or during B's own queue once A's line started (2026-12-28).
test('two notices and a read, at 200 or during B\'s queue: no retry', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(`a read at 200, ${what}`, async (st) => {
      const w = await twoNotices(st, opens);
      await w.rounds(130, 200);
      assert.equal(await w.readAll(s(200)), 2, 'set-up: the chat reads A and B at 200');
      await w.rounds(200, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1)]);
    });
    await t.test(`a read during B's queue, ${what}`, async (st) => {
      const w = await twoNotices(st, opens, {
        startA: true,
        answerB: async (w) => {
          assert.equal(await w.readAll(s(120)), 2, 'set-up: the chat reads A and B while B\'s line is queued');
          return true;
        },
      });
      assert.deepEqual(w.outB, WOKEN, 'B\'s line went out');
      await w.rounds(130, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)]);
    });
  }
});
