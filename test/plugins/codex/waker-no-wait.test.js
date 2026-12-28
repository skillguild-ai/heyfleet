// Tests of the rule that no reminder waits, in Codex
// (plugins/codex/scripts/waker.js wakeDue, promptSeen, inboxRead, openWaiting,
// wakeRecords through ./wake-lines.js; the prompt hook hint.js hintFor; the
// read of the tool server's inbox through core/tools.js).
//
// Requirement: openspec/changes/announce-an-unread-wake-again, as the
// maintainer settled it on 2026-12-28 ("no reminder waits", and the same day
// "the join goes"). In short: no hold follows a wake any more, and no notice
// waits for a retry. A notice not yet announced in a chat gets a line in the
// next round, with no wait for a read and no wait for an earlier line: the new
// line is queued behind the lines that are there. Since the maintainer's
// promise of 2026-12-28 ("never later because other notices came") each first
// line keeps its own retry, for the notices it first announced: due 5 minutes
// after that line's first seen start, or, with no start seen, after its
// queueing or the opening of its chat, whichever is later. A later line never
// moves an earlier line's time; a round in which several are due queues one
// line for them all. Until then two first lines in a row shared one retry,
// after the later line. A read cancels the retries. The retry itself, its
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

// B, which comes at 120 while A's first line waits, gets its own line in that
// round, behind A's line, and its own retry, due 5 minutes after B's queueing.
// A is no longer eligible at 300, so A's line gives no retry; B still is, so
// B's retry comes, with the count of what is unread. (Until the join went, B
// waited for the check at 300; until the promise of 2026-12-28 the two lines
// shared one retry, here at the same time as B's own.)
test('the conflict case: A\'s first line waits, B comes at 120, A expires or routes away: B\'s line at 120, behind A\'s, no retry at 300, and B\'s own retry at 420; three lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(`A expires, ${what}`, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0), { expires: s(200) });
      await w.rounds(0, 120);
      await w.notice(s(120));
      assert.deepEqual(brief(await w.round(s(120))), WOKEN, 'B\'s line in the round at 120');
      await w.rounds(130, 420);
      assert.deepEqual(await w.round(s(420) - 1), [], 'not a moment before 420');
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)], 'nothing at 300: A expired');
      await w.rounds(420, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(420, 1)]);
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
      assert.deepEqual(w.timeline(), [q(0, 1, 'main'), q(120, 1, 'main'), qa(420, 1, 'main')], 'B\'s line at once, B\'s own retry at 420, none at 300 for A; nothing for A once it is routed back');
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
// line reads exactly as the old first line; the old line starts at 310. What
// is seen: the hook takes that start for the start of B's line, whose text it
// has, so B's retry is due 5 minutes after 310 (at 610), not after B's queueing
// (606). Holds today too; kept so that the fix keeps it.
test('the overlap: B\'s line at once after 306, behind the old line; the old line\'s start at 310 counts as the start of B\'s line, whose retry comes at 610', async (t) => {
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
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(306, 1), qa(610, 1)], 'no retry at 606 to 609; B\'s retry at 610; four lines in all');
});

// A's line starts late, at 310, after B's line was queued at 120 and after
// A's own retry at 300: that is not the start of B's line (its count is not
// B's), so B's own retry stays due 5 minutes after B's queueing. (Until the
// join went, B waited for the retry at 300; until the promise of 2026-12-28
// A and B shared one retry at 420, and there was none at 300.)
test('a late start of the first line, after new mail: B\'s line at 120, behind it; A\'s own retry at 300; A\'s start at 310 does not move B\'s retry from 420; four lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      await w.rounds(0, 120);
      await w.notice(s(120));
      await w.rounds(120, 310);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(300, 2)], 'set-up: B\'s line at once, A\'s own retry at 300');
      assert.equal(w.prompt(s(310), line(1)), '', 'set-up: the first line starts late, at 310');
      await w.rounds(310, 420);
      assert.deepEqual(await w.round(s(420) - 1), [], 'not a moment before 420');
      await w.rounds(420, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(300, 2), qa(420, 2)]);
    });
  }
});

test('a read while the first line waits, then new mail: B at 120 gets its line at once, behind the waiting line, and its own retry; three lines in all', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 60);
  assert.equal(await w.readAll(s(60)), 1, 'set-up: the chat reads A at 60');
  assert.equal(waiting(w.store, CHAT), true, 'set-up: the line still waits'); // its record, since 2026-12-28
  await w.rounds(60, 120);
  await w.notice(s(120));
  await w.rounds(120, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), q(120, 1), qa(420, 1)]);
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

test('a first line whose outcome is uncertain: B at 60 gets its line at once, behind it, and its own retry; three lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      w.answer = () => 'unknown';
      assert.deepEqual(brief(await w.round(s(0))), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: uncertain');
      w.answer = () => true;
      await w.rounds(10, 60);
      await w.notice(s(60));
      await w.rounds(60, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(60, 2), qa(360, 2)]);
    });
  }
});

test('after a retry that went out, started, still waits, or was uncertain: C gets its line at once, behind it, and its own retry; four lines in all', async (t) => {
  const cases = [
    ['its line started at 320', (w) => assert.equal(w.prompt(s(320), again(1)), '', 'set-up: the retry\'s line starts'), () => true],
    ['its line still waits', () => {}, () => true],
    ['its outcome was uncertain', () => {}, () => 'unknown'],
  ];
  for (const [what, after, retry] of cases) {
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
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(330, 2), qa(630, 2)]);
    });
  }
});

// ============================================================ two first lines, each its own retry

// A at 0, B at 120, nobody reads. B's line goes out in the round at 120,
// behind A's line, with the count of both. Since the maintainer's promise of
// 2026-12-28 each line keeps its own retry: A's at 300 and B's at 420, each
// counting what is unread and ending with "Again.", and nothing more for A or
// B after them. Until then the two shared one retry at 420, and none came at
// 300.
// keepA: note A's record before B's line, for the test that compares it after
// (read only there, so that the other tests check behaviour alone).
async function twoLines(t, opens, { answerB = () => true, before, keepA = false } = {}) {
  const w = world(t, { opens });
  w.a = await w.notice(s(0));
  await w.round(s(0));
  if (before) await before(w);
  await w.rounds(10, 120);
  if (keepA) w.held = w.lines();
  w.b = await w.notice(s(120));
  w.answer = () => answerB(w);
  w.outB = brief(await w.round(s(120)));
  w.answer = () => true;
  assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)], 'B\'s line in the round at 120, behind A\'s, counting both');
  return w;
}

test('two first lines in a row, each its own retry: A at 0, B at 120, no read: A\'s retry at 300, B\'s at 420; four lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = await twoLines(st, opens);
      assert.deepEqual(w.outB, WOKEN, 'B\'s line went out');
      await w.rounds(130, 300);
      assert.deepEqual(await w.round(s(300) - 1), [], 'not a moment before 300');
      assert.deepEqual(brief(await w.round(s(300))), WOKEN, 'A\'s own retry at 300');
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(300, 2)], 'B\'s line does not move A\'s retry');
      await w.rounds(310, 420);
      assert.deepEqual(await w.round(s(420) - 1), [], 'not a moment before 420');
      assert.deepEqual(brief(await w.round(s(420))), WOKEN, 'B\'s own retry at 420');
      await w.rounds(430, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(300, 2), qa(420, 2)], 'nothing more for A or B');
    });
  }
});

// The opener on, and no line seen starting: the chat is opened at 200 for the
// lines that wait, both more than 30 s old then, so each line's own retry is
// due 5 minutes after that opening, the later of its queueing and its
// opening (2026-12-28). Both are due in the same round: one line for both.
// Until then the two shared one retry, after the opening, too.
test('two first lines in a row, the chat opened at 200 for them: both retries due at 500, in one line; three lines in all', async (t) => {
  const w = await twoLines(t, true);
  await w.rounds(130, 200);
  assert.equal(await w.open(s(200)), CHAT, 'set-up: the chat is opened at 200');
  await w.rounds(200, 500);
  assert.deepEqual(await w.round(s(500) - 1), [], 'not at 300 or 420, not a moment before 500');
  assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)]);
  await w.rounds(500, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(500, 2)]);
});

// B's line is seen starting at 150, before A's line (which starts at 160):
// each start goes to its own line, by its text, so B's retry is due 5
// minutes after B's start (450) and A's 5 minutes after A's (460); neither
// start moves the other line's time (2026-12-28). Until then the two shared
// one retry, at 450.
test('two first lines in a row, B\'s line seen starting before A\'s: B\'s retry at 450 and A\'s at 460, each 5 minutes after its own start; four lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = await twoLines(st, opens);
      await w.rounds(130, 150);
      assert.equal(w.prompt(s(150), line(2)), '', 'set-up: B\'s line starts at 150');
      assert.equal(w.prompt(s(160), line(1)), '', 'set-up: A\'s line starts at 160');
      await w.rounds(160, 450);
      assert.deepEqual(await w.round(s(450) - 1), [], 'not at 300 or 420, not a moment before 450');
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)]);
      assert.deepEqual(brief(await w.round(s(450))), WOKEN, 'B\'s own retry at 450');
      assert.deepEqual(await w.round(s(460) - 1), [], 'A\'s not a moment before 460');
      await w.rounds(460, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(450, 2), qa(460, 2)]);
    });
  }
});

// B's line is seen starting at 130 while B's own queue is still in flight
// (the stand-in queue answers only at 140): that start, seen before the queue
// returned, is the first start of B's line, so B's own retry is due 5
// minutes after it, at 430, not 5 minutes after the end of the queue (440).
// A's line, never seen starting, has its own retry at 300 (since the promise
// of 2026-12-28; until then the two shared the one at 430). The queue is held
// in flight by the stand-in itself: it runs the prompt hook and moves the
// clock before it answers (2026-12-28).
test('two first lines in a row, B\'s line seen starting while its own queue is in flight: A\'s retry at 300, B\'s 5 minutes after that start, at 430, not at 440; four lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = await twoLines(st, opens, {
        answerB: async (x) => {
          assert.equal(x.prompt(s(130), line(2)), '', 'set-up: B\'s line starts at 130, during its queue');
          x.now = s(140); // the queue ends well at 140
          return true;
        },
      });
      assert.deepEqual(w.outB, WOKEN, 'B\'s line went out');
      await w.rounds(150, 430);
      assert.deepEqual(await w.round(s(430) - 1), [], 'not a moment before 430');
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(300, 2)], 'A\'s own retry at 300');
      assert.deepEqual(brief(await w.round(s(430))), WOKEN, 'B\'s own retry at 430');
      await w.rounds(440, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(300, 2), qa(430, 2)], 'nothing more, and nothing at 440');
    });
  }
});

// B's queue is uncertain, or definitely fails: B gets no retry of its own. A
// keeps its record as it was (since 2026-12-28 the record stands for the
// hold), so A's retry comes at A's own time: 300
// with the opener off, 360 with the opener on and A's chat opened for it at
// 60. It counts what is unread; B gets no retry of its own. A definitely
// failed B is released for the hint (it is no longer claimed in the chat),
// until the retry announces it.
test('two first lines in a row, B\'s queue uncertain or failed: A\'s retry at A\'s own time, A\'s record as it was, no retry for B; three lines in all', async (t) => {
  const outcomes = [
    ['uncertain', () => 'unknown', [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }]],
    ['failed', () => false, [{ bot: 'kq', chat: CHAT, ok: false }]],
  ];
  const openers = [
    ['the opener off', false, null, 300],
    ['the opener on, A\'s chat opened at 60', true, async (w) => {
      await w.rounds(10, 60);
      assert.equal(await w.open(s(60)), CHAT, 'set-up: the chat is opened for A\'s line at 60');
    }, 360],
  ];
  for (const [how, answerB, outB] of outcomes) {
    for (const [what, opens, before, due] of openers) {
      await t.test(`${how}, ${what}`, async (st) => {
        const w = await twoLines(st, opens, { answerB, before, keepA: true });
        assert.deepEqual(w.outB, outB, `set-up: B's queue is ${how}`);
        assert.equal(w.held.length, 1, 'set-up: A\'s record alone before B\'s line');
        assert.deepEqual(w.lines()[0], w.held[0], 'A\'s record as it was before B\'s line');
        assert.deepEqual(w.lines().filter((l) => l.ids > 0), w.held, 'and no other record keeps a notice');
        if (how === 'failed') assert.deepEqual(claimedIds(w.store, CHAT), [w.a.id], 'B released for the hint');
        await w.rounds(130, due);
        assert.deepEqual(await w.round(s(due) - 1), [], `not a moment before ${due}`);
        assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)]);
        assert.deepEqual(brief(await w.round(s(due))), WOKEN, `A's retry at ${due}`);
        await w.rounds(due + 10, 3600);
        assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(due, 2)], 'no retry for B');
      });
    }
  }
});

// A read cancels both lines' retries: at 200, after B's line, or during B's
// queue (2026-12-28; until then the one shared retry).
test('two first lines in a row and a read, at 200 or during B\'s queue: no retry; two lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(`a read at 200, ${what}`, async (st) => {
      const w = await twoLines(st, opens);
      await w.rounds(130, 200);
      assert.equal(await w.readAll(s(200)), 2, 'set-up: the chat reads A and B at 200');
      await w.rounds(200, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)]);
    });
    await t.test(`a read during B's queue, ${what}`, async (st) => {
      const w = await twoLines(st, opens, {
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
