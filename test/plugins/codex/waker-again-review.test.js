// Tests of the retry of a Codex line that nobody read, for the points that a
// review of the built change found on 2026-12-28
// (plugins/codex/scripts/waker.js wakeDue, promptSeen, inboxRead, openWaiting,
// wakeHold; plugins/codex/scripts/untold.js recordUntold, readUntold,
// tellUntold, untoldLine, UNTOLD_KINDS; the prompt hook hint.js hintFor; the
// read of the tool server's inbox through core/tools.js).
//
// Requirement: openspec/changes/announce-an-unread-wake-again, harness-plugins
// "A wake that nobody read is retried once" (agreed by the maintainer on
// 2026-12-28). The points tested here:
// - the hold of the retry's line waits until that line starts or counts as
//   lost; a late start of the first line does not take that hold, and a retry
//   that definitely failed ends the hold. Since the maintainer's rule of
//   2026-12-28 ("no reminder waits") no hold keeps a new notice back: it gets
//   its line in the next round, behind the lines that still wait;
// - the 5 minutes count from the moment the line started a turn, and only
//   when no start was seen from the queueing or the opening, whichever is later;
// - when none of the first line's notices is left, there is no retry, also
//   when one of them is routed to the chat again later;
// - every line that a failed, uncertain or lost retry owes reaches the next
//   tool server, beside the line of an opening that failed, and the line of a
//   failed queue says what is true of its notices.
//
// Written from the requirement, the review's scenarios and the public
// interface only (2026-12-28). No test waits on real time: every round,
// prompt, read, queue outcome and opening is an explicit event at a clock time
// the test sets. The rounds take their time from an injected clock, so that a
// queue stand-in can let time pass while it runs. Times in the names are
// seconds after the first line. The 5 and 15 minutes and the hour are written
// out here and never read from the code.
//
// Notices are stored through receiveBatch in a real store under <repo>/.tmp.
// The queue and the opener are stand-ins; no program runs. The waker's log
// goes to the store as the Codex mailroom's background process sends it there
// (plugins/codex/scripts/mailroom.js wakeLog: recordUntold with the log's
// detail and the clock's time).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, inboxRead, openWaiting, wakeHold, isWakeMessage } from '../../../plugins/codex/scripts/waker.js';
import { recordUntold, readUntold, tellUntold, untoldLine, UNTOLD_KINDS, UNTOLD_PREFIX } from '../../../plugins/codex/scripts/untold.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { createTools } from '../../../core/tools.js';
import { setChat } from '../../../core/chats.js';
import { attemptCount, recordAttempt } from '../../../core/notices.js';
import { leaseLostError } from '../../../core/lease.js';
import { scratch } from '../../core/helpers/procs.js';
import { A, T0, SECOND, MINUTE, HOUR, DAY } from '../../core/helpers/messages.js';
import { codexStore, transcript, hookInput } from './helpers.js';
import { claimedIds } from '../copilot/waker-helpers.js';

const CHAT = '019b3a51-0c0d-7e21-9a01-0a1b2c3d4e60'; // a chat id as the app gives it
const START = T0 + 10 * MINUTE; // second 0 of each timeline
const s = (seconds) => START + seconds * SECOND;
const LOST = HOUR; // a line that never starts counts as lost
const GIVEN = 30 * SECOND; // a line waits this long before its chat is opened
const EXPIRES = START + 2 * HOUR;

// The fixed line, written out here.
const line = (n, bot = 'kq') =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;

// The lines of the log, written out here.
const LINES = {
  'not-queued': (bot, chat) => `heyfleet: wake for ${bot} not queued to chat ${chat}; the hint shows at its next prompt`,
  'not-queued-held': (bot, chat) => `heyfleet: wake for ${bot} not queued to chat ${chat}; its notices stay unread for inbox`,
  'not-queued-some': (bot, chat) =>
    `heyfleet: wake for ${bot} not queued to chat ${chat}; the hint shows its new notices at its next prompt, the others stay unread for inbox`,
  unknown: (bot, chat) => `heyfleet: wake for ${bot} in chat ${chat} may not have been queued; its notices stay unread for inbox`,
  'not-opened': (bot, chat) => `heyfleet: chat ${chat} could not be opened; its queued wake starts once the chat is open`,
};

function assertStopped(out, what) {
  assert.notEqual(out, '', what);
  assert.equal(JSON.parse(out).decision, 'block', what);
}

const brief = (result) => result.map(({ bot, chat, ok, unknown }) => ({ bot, chat, ok, ...(unknown ? { unknown } : {}) }));
const WOKEN = [{ bot: 'kq', chat: CHAT, ok: true }];
const q = (seconds, n, bot = 'kq') => [seconds, CHAT, line(n, bot)];
// Since 2026-12-28 (the maintainer's decision) the retry's line in Codex is
// the fixed line with " Again." at the end, so that the prompt hook can tell
// it from a first line with the same count. A first line stays the fixed
// line. qa is a retry's line in the timelines, and again its text where the
// hook sees the retry's line start.
const again = (n, bot = 'kq') => `${line(n, bot)} Again.`;
const qa = (seconds, n, bot = 'kq') => [seconds, CHAT, again(n, bot)];

// The chat (CHAT unless given) holds kq/home (or `name`). The rounds read the time from w.now, which
// each event sets; the queue stand-in records { at, line } and answers
// w.answer(chat, line), true unless the test sets it, and may move w.now.
function world(t, { opens = true, name = 'kq', chat = CHAT } = {}) {
  const dir = scratch(t, 'wake-review-codex-');
  const home = path.join(dir.dir, 'home');
  const ctx = codexStore(dir, home);
  const { store } = ctx;
  const desktop = transcript(dir.dir, 'Codex Desktop');
  const w = { ctx, store, queued: [], logs: [], now: START, answer: () => true, openAnswer: true, fallback: 'main' };
  // As the mailroom's wakeLog: the detail goes to the store for the next tool server.
  w.log = (text, detail) => {
    w.logs.push({ text, detail });
    if (detail) recordUntold(store, { ...detail, now: w.now });
  };
  w.queue = async (chat, text) => {
    w.queued.push({ at: w.now, chat, line: text });
    return w.answer(chat, text);
  };
  w.lease = ctx.lease;
  w.round = (when, options = {}) => {
    w.now = when;
    return wakeDue(store, { lease: w.lease, queue: w.queue, clock: () => w.now, log: w.log, opens, fallback: () => w.fallback, ...options });
  };
  // Rounds every `step` seconds from `from` to before `to`.
  w.rounds = async (from, to, step = 10) => {
    for (let x = from; x < to; x += step) await w.round(s(x));
  };
  const opener = {
    behind: async () => ({ app: 'com.apple.finder', askedAt: w.now }),
    open: async () => w.openAnswer,
  };
  w.open = (when) => {
    w.now = when;
    return openWaiting(store, { lease: w.lease, opener, clock: () => w.now, log: w.log, fallback: () => w.fallback });
  };
  let n = 0;
  w.notice = async (when, over = {}) => {
    n += 1;
    const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when });
    return made;
  };
  // The prompt hook of the chat at `when`, for that prompt text.
  w.prompt = (when, prompt) => {
    w.now = when;
    return hintFor({ input: hookInput({ session: chat, transcriptPath: desktop, prompt }), env: {}, home, now: when });
  };
  const tools = createTools({
    store,
    identity: A,
    address: 'owner/mac-a/codex',
    account: 'a-msg@example.com',
    clock: () => w.now,
    onInboxRead: (db, chat) => inboxRead(db, chat, { now: w.now }),
  });
  w.read = (when) => {
    w.now = when;
    return tools.inbox({}, { chat });
  };
  // The inbox gives one notice a call: read until none is left, and give the count.
  w.readAll = async (when) => {
    let count = 0;
    while ((await w.read(when)).notices.length > 0) count += 1;
    return count;
  };
  w.timeline = () => w.queued.map((x) => [(x.at - START) / SECOND, x.chat, x.line]);
  w.times = () => w.queued.map((x) => (x.at - START) / SECOND);
  // The lines that the next tool server writes, at `when`.
  w.drain = (when) => {
    const texts = [];
    const written = tellUntold(store, { write: (text) => texts.push(text), now: when });
    return { texts, written };
  };
  assert.equal(setChat(store, { chat, bot: name, name: 'home', now: T0 - DAY }).status, 'set', `set-up: the chat takes ${name}/home`);
  return w;
}

// A first line for A at 0 that is not seen starting; B at 120; the retry's
// line at 300, with another count. retry answers the retry's queue. No round
// runs from B's coming to 300 (the Mac slept, say), so that B is counted in
// the retry: since the maintainer's rule of 2026-12-28 ("the join goes") a
// round in between would give B a line of its own at once. Until then the
// rounds ran every 30 seconds up to 300 and B waited for the retry.
async function twoLines(w, { retry = () => true } = {}) {
  const a = await w.notice(s(0));
  assert.deepEqual(brief(await w.round(s(0))), WOKEN, 'set-up: the first line');
  await w.rounds(30, 120, 30);
  const b = await w.notice(s(120));
  w.answer = retry;
  const out = await w.round(s(300));
  w.answer = () => true;
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2)], 'set-up: two lines wait, with the counts 1 and 2');
  return { a, b, out };
}

// ============================================================ the retry's line owns the hold

// Review point 1. The first line starts late, after the retry's line was
// queued behind it: that start is not the retry's.
// Until the maintainer's rule of 2026-12-28 ("no reminder waits") a new
// notice waited here; now it gets its line in the next round, behind the
// lines that still wait. The checks of the hold itself stay.
test('a late start of the first line is not the start of the retry: a read then does not end the hold while the retry\'s line waits, and a new notice gets its line at once', async (t) => {
  const w = world(t);
  await twoLines(w);
  assert.equal(w.prompt(s(310), line(1)), '', 'set-up: the first line starts at 310');
  assert.equal(await w.readAll(s(315)), 2, 'set-up: the chat reads A and B at 315');
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the retry\'s line');
  await w.notice(s(320));
  await w.rounds(320, 600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(320, 1)], 'C at 320 gets its line at once, behind the retry\'s line');
  w.prompt(s(600), again(2)); // the retry's line starts
  await w.notice(s(610));
  await w.rounds(610, 1500);
  // Since the maintainer's rule of 2026-12-28 ("the join goes") D gets its
  // own line at once and shares the retry of C's line, 5 minutes after D's
  // line; until then D joined that retry at 620.
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(320, 1), q(610, 2), qa(910, 2)], 'D at 610 gets its line at once and shares the retry of C\'s line, at 910; nothing more');
});

// The chat read everything another way while both lines waited: the first
// line then starts with nothing unread, and the hook stops it. The retry's
// line still waits, and keeps the hold (2026-12-28).
// Until the maintainer's rule of 2026-12-28 ("no reminder waits") a new
// notice waited here; now it gets its line in the next round, behind the
// lines that still wait. The checks of the hold itself stay.
test('the first line starts with nothing unread while the retry\'s line waits: the hook stops it, the hold still waits for the retry\'s line, and a new notice gets its line at once', async (t) => {
  const w = world(t);
  await twoLines(w);
  assert.equal(await w.readAll(s(305)), 2, 'set-up: the chat reads A and B while both lines wait');
  assertStopped(w.prompt(s(310), line(1)), 'the first line, with nothing unread, is stopped');
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the retry\'s line');
  await w.notice(s(320));
  await w.rounds(320, 600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(320, 1)], 'C at 320 gets its line at once, behind the retry\'s line');
  w.prompt(s(600), again(2)); // the retry's line starts, with C unread
  await w.notice(s(610));
  await w.rounds(610, 1500);
  // Since the maintainer's rule of 2026-12-28 ("the join goes") D gets its
  // own line at once and shares the retry of C's line, 5 minutes after D's
  // line; until then D joined that retry at 620.
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(320, 1), q(610, 2), qa(910, 2)], 'D at 610 gets its line at once and shares the retry of C\'s line, at 910; nothing more');
});

// Holds today too: with no other line of ours waiting, a stopped line ends the hold.
test('a line of ours that starts with nothing unread while no other line of ours waits is stopped, and ends the hold', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  assert.deepEqual(brief(await w.round(s(0))), WOKEN, 'set-up: one line waits');
  assert.equal(await w.readAll(s(10)), 1, 'set-up: the chat reads A another way');
  assertStopped(w.prompt(s(20), line(1)), 'the line, with nothing unread, is stopped');
  await w.notice(s(30));
  await w.round(s(30));
  assert.deepEqual(w.timeline(), [q(0, 1), q(30, 1)], 'the hold ended: a new notice is queued at once');
});

// The same with a round of the waker between the retry's queue and the first
// line's start: a round, with no new mail, does not make the hold forget the
// first line while the retry's line can still wait (2026-12-28).
test('a round between the retry\'s queue and the late first start changes nothing: that start and a read still leave the hold waiting for the retry\'s line', async (t) => {
  const w = world(t);
  await twoLines(w);
  assert.deepEqual(await w.round(s(305)), [], 'set-up: a round at 305, with no new mail');
  assert.equal(w.prompt(s(310), line(1)), '', 'set-up: the first line starts at 310');
  assert.equal(await w.readAll(s(315)), 2, 'set-up: the chat reads A and B at 315');
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the retry\'s line');
  // Since 2026-12-28 ("no reminder waits") C no longer waits for that line.
  await w.notice(s(320));
  await w.rounds(320, 600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(320, 1)], 'C at 320 gets its line at once, behind the retry\'s line');
});

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") the hold of
// the retry's line ran 15 minutes from its own start here, and C and D waited
// until 1500; now C and D each get their line at once.
test('a late start of the first line, no read: a new notice gets its line at once, with no 15 minutes from either start', async (t) => {
  const w = world(t);
  await twoLines(w);
  assert.equal(w.prompt(s(310), line(1)), '', 'set-up: the first line starts at 310');
  await w.notice(s(320));
  await w.rounds(320, 600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(320, 3)], 'C at 320, behind the retry\'s line, counting A, B and C');
  w.prompt(s(600), again(2)); // the retry's line starts
  await w.notice(s(610));
  await w.rounds(610, 1500);
  // Since the maintainer's rule of 2026-12-28 ("the join goes") D gets its
  // own line at once and shares the retry of C's line, 5 minutes after D's
  // line; until then D joined that retry at 620.
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(320, 3), q(610, 4), qa(910, 4)], 'D at 610 gets its line at once and shares the retry of C\'s line, at 910; nothing more');
});

// Holds today too; kept so that the fix keeps it.
test('a late start of the first line, then the retry\'s line starts and the chat reads: a new notice is queued at once', async (t) => {
  const w = world(t);
  await twoLines(w);
  w.prompt(s(310), line(1));
  w.prompt(s(600), again(2));
  assert.equal(await w.readAll(s(610)), 2, 'set-up: the read');
  await w.notice(s(620));
  await w.round(s(620));
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(620, 1)]);
});

// Holds today too; kept so that the fix keeps it.
test('the first line\'s hook never runs: the hold starts when the retry\'s line starts, and a read ends it', async (t) => {
  // Until the maintainer's rule of 2026-12-28 ("no reminder waits") D waited
  // 15 minutes from the retry's start; now D gets its line at once.
  await t.test('no read', async (st) => {
    const w = world(st);
    await twoLines(w);
    await w.rounds(330, 600, 30);
    w.prompt(s(600), again(2));
    assert.deepEqual(wakeHold(w.store, CHAT), { chat: CHAT, at: s(600) }, 'the hold starts when the retry\'s line starts');
    await w.notice(s(610));
    await w.rounds(610, 1500);
    assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(610, 3), qa(910, 3)], 'D at 610, and its own retry at 910');
  });
  await t.test('a read after the start', async (st) => {
    const w = world(st);
    await twoLines(w);
    w.prompt(s(600), again(2));
    assert.equal(await w.readAll(s(610)), 2, 'set-up: the read');
    await w.notice(s(620));
    await w.round(s(620));
    assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(620, 1)]);
  });
});

test('a retry whose queue definitely failed ends the hold, also when the first line started while that queue ran: a new notice is queued in the next round', async (t) => {
  for (const [what, during] of [
    ['no start during the queue', () => {}],
    ['the first line starts during the queue', (w) => assert.equal(w.prompt(s(305), line(1)), '', 'set-up: the first line starts at 305')],
  ]) {
    await t.test(what, async (st) => {
      const w = world(st);
      const { out } = await twoLines(w, {
        retry: () => {
          during(w);
          w.now = s(306); // the queue ends, with an error
          return false;
        },
      });
      assert.deepEqual(brief(out), [{ bot: 'kq', chat: CHAT, ok: false }], 'set-up: the retry failed');
      await w.notice(s(310));
      await w.round(s(310));
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 2), q(310, 3)], 'the hold ended');
    });
  }
});

// A hold that 0.6.0 wrote, before this change. Until the maintainer's rule of
// 2026-12-28 ("no reminder waits") it kept its rules: 15 minutes, or an hour
// while it waited. Now it holds nothing back, as no hold does, and its notice
// gets no retry.
test('a hold written by the version before the retry holds nothing back: a new notice gets its line at once, and the old notice no retry', async (t) => {
  const old = async (st, hold) => {
    const w = world(st);
    const a = await w.notice(s(0));
    recordAttempt(w.store, { messageId: a.id, chat: CHAT, channel: 'queue' });
    w.store.db.prepare('INSERT INTO announced (message_id, chat_id) VALUES (?, ?)').run(a.id, CHAT);
    w.store.setState(`codex-wake-chat:${CHAT}`, JSON.stringify(hold));
    return w;
  };
  await t.test('{chat, at}: a new notice at once, also with no read', async (st) => {
    const w = await old(st, { chat: CHAT, at: s(0) });
    await w.notice(s(60));
    await w.rounds(60, 900, 60);
    assert.deepEqual(w.timeline(), [q(60, 2), qa(360, 2)], 'the new notice at 60, and its own retry');
    const r = await old(st, { chat: CHAT, at: s(0) });
    assert.equal((await r.read(s(30))).notices.length, 1, 'set-up: the read');
    await r.notice(s(60));
    await r.round(s(60));
    assert.deepEqual(r.timeline(), [q(60, 1)], 'the read ended it');
  });
  await t.test('{chat, at, waiting}: a new notice at once while it waits, and after it starts', async (st) => {
    const w = await old(st, { chat: CHAT, at: s(0), waiting: true });
    await w.notice(s(60));
    await w.rounds(60, 3600, 60);
    assert.deepEqual(w.timeline(), [q(60, 2), qa(360, 2)], 'the new notice at 60, and its own retry');
    const r = await old(st, { chat: CHAT, at: s(0), waiting: true });
    r.prompt(s(600), line(1)); // its line starts
    await r.notice(s(660));
    await r.rounds(660, 1500, 60);
    assert.deepEqual(r.timeline(), [q(660, 2), qa(960, 2)], 'the new notice at 660, and its own retry');
  });
  await t.test('{chat, at, waiting, opened}: a new notice at once', async (st) => {
    const w = await old(st, { chat: CHAT, at: s(0), waiting: true, opened: s(0) + GIVEN });
    await w.notice(s(60));
    await w.rounds(60, 3630, 60);
    assert.deepEqual(w.timeline(), [q(60, 2), qa(360, 2)], 'the new notice at 60, and its own retry');
  });
});

// ============================================================ when the 5 minutes start

// Review point 2: the start was seen before `codex queue` returned.
test('a start seen before the queue command returned: the retry is due 5 minutes after the start, not after the end of the queue', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  w.answer = (chat, text) => {
    assert.equal(w.prompt(s(3), text), '', 'set-up: the line starts at 3');
    w.now = s(11); // the queue command returns at 11
    return true;
  };
  assert.deepEqual(brief(await w.round(s(0))), WOKEN);
  w.answer = () => true;
  assert.deepEqual(await w.round(s(302)), [], 'none at 302');
  assert.deepEqual(brief(await w.round(s(303))), WOKEN, 'one at 303');
  assert.deepEqual(w.timeline(), [q(0, 1), qa(303, 1)]);
});

// Holds today too; kept so that the fix keeps it.
test('no start seen: the retry is due 5 minutes after the end of the queue, or after the opening when that is later', async (t) => {
  await t.test('the queue ends at 11', async (st) => {
    const w = world(st);
    await w.notice(s(0));
    w.answer = () => {
      w.now = s(11);
      return true;
    };
    await w.round(s(0));
    w.answer = () => true;
    assert.deepEqual(await w.round(s(311) - 1), []);
    assert.deepEqual(brief(await w.round(s(311))), WOKEN);
  });
  await t.test('the queue ends at 11, the chat is opened at 40', async (st) => {
    const w = world(st);
    await w.notice(s(0));
    w.answer = () => {
      w.now = s(11);
      return true;
    };
    await w.round(s(0));
    w.answer = () => true;
    assert.equal(await w.open(s(40)), CHAT, 'set-up: opened at 40');
    assert.deepEqual(await w.round(s(340) - 1), []);
    assert.deepEqual(brief(await w.round(s(340))), WOKEN);
  });
});

// ============================================================ a retry whose notices left

// Review point 3. A notice for kx goes to the chat that holds the fallback
// name (main) while no chat holds kx.
test('a retry whose notices left the chat does not come back when they are routed there again: its row and the hold are gone', async (t) => {
  const w = world(t, { name: 'main' });
  await w.notice(s(0), { toBot: 'kx' });
  assert.deepEqual(brief(await w.round(s(0))), [{ bot: 'main', chat: CHAT, ok: true }], 'set-up: the first line');
  w.fallback = 'ops'; // no chat holds ops: the notice goes to no chat
  assert.deepEqual(await w.round(s(300)), [], 'no mail for the chat at 300');
  assert.equal(w.store.getState(`codex-wake-again:${CHAT}`), null, 'the retry row is gone after the round at 300');
  assert.equal(wakeHold(w.store, CHAT), null, 'and the hold');
  w.fallback = 'main';
  await w.rounds(360, 3 * 3600, 60);
  assert.deepEqual(w.timeline(), [q(0, 1, 'main')], 'no retry at 360 or later');
});

// The fallback name is one the user set (boss here, not the default): a
// notice to an unknown name reaches the chat that holds it, and so counts as
// left for that chat in every round, also in the sweep at its start
// (2026-12-28).
test('a notice routed to the chat through a fallback name that the user set counts as left: the retry comes, and an uncertain first line keeps its pending row', async (t) => {
  await t.test('the retry comes once due', async (st) => {
    const w = world(st, { name: 'boss' });
    w.fallback = 'boss';
    await w.notice(s(0), { toBot: 'kx' });
    assert.deepEqual(brief(await w.round(s(0))), [{ bot: 'boss', chat: CHAT, ok: true }], 'set-up: the first line');
    await w.rounds(60, 300, 60);
    assert.deepEqual(brief(await w.round(s(300))), [{ bot: 'boss', chat: CHAT, ok: true }], 'the retry at 300');
    assert.deepEqual(w.timeline(), [q(0, 1, 'boss'), qa(300, 1, 'boss')]);
  });
  await t.test('an uncertain first line keeps its pending row while the notice is unread', async (st) => {
    const w = world(st, { name: 'boss' });
    w.fallback = 'boss';
    await w.notice(s(0), { toBot: 'kx' });
    w.answer = () => 'unknown';
    assert.deepEqual(brief(await w.round(s(0))), [{ bot: 'boss', chat: CHAT, ok: false, unknown: true }], 'set-up: uncertain');
    w.answer = () => true;
    await w.round(s(60));
    assert.notEqual(w.store.getState(`codex-wake-again:${CHAT}`), null, 'the pending row stays after the round at 60');
  });
});

// Holds today too; kept so that the fix keeps it.
test('with the notice still routed to the chat, the retry comes at 300', async (t) => {
  const w = world(t, { name: 'main' });
  await w.notice(s(0), { toBot: 'kx' });
  await w.round(s(0));
  assert.deepEqual(brief(await w.round(s(300))), [{ bot: 'main', chat: CHAT, ok: true }]);
  assert.deepEqual(w.timeline(), [q(0, 1, 'main'), qa(300, 1, 'main')]);
});

// ============================================================ every owed line reaches the drain

// Review point 4: one outcome after another, for the same notice and chat.
test('an uncertain retry at 300, then a failed opening at 330: the next tool server writes both lines, once each, in time order', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.round(s(0));
  w.answer = () => 'unknown';
  assert.deepEqual(brief(await w.round(s(300))), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: the retry is uncertain');
  w.openAnswer = false;
  assert.equal(await w.open(s(330)), null, 'set-up: the opening failed');
  const { texts } = w.drain(s(340));
  assert.deepEqual(texts, [`${LINES.unknown('kq', CHAT)}\n`, `${LINES['not-opened']('kq', CHAT)}\n`]);
  assert.deepEqual(readUntold(w.store), [], 'nothing left');
  assert.deepEqual(w.drain(s(350)).texts, [], 'and nothing written twice');
});

test('a failed opening at 30, then a definitely failed retry at 330: both lines arrive, once each', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.round(s(0));
  w.openAnswer = false;
  assert.equal(await w.open(s(30)), null, 'set-up: the opening failed');
  w.answer = () => false;
  assert.deepEqual(brief(await w.round(s(330))), [{ bot: 'kq', chat: CHAT, ok: false }], 'set-up: the retry failed at 330');
  const { texts } = w.drain(s(340));
  assert.deepEqual(texts, [`${LINES['not-opened']('kq', CHAT)}\n`, `${LINES['not-queued-held']('kq', CHAT)}\n`]);
  assert.deepEqual(readUntold(w.store), [], 'nothing left');
});

// Holds today too (the later outcome replaces the earlier); kept so that the
// fix, which keeps both, still lets each one expire on its own.
test('each owed line expires on its own: one 7 days old is dropped, a younger one for the same notice and chat is written', async (t) => {
  const w = world(t);
  const a = await w.notice(s(0));
  recordUntold(w.store, { kind: 'not-opened', chat: CHAT, messages: [a.id], now: s(0) });
  recordUntold(w.store, { kind: 'unknown', chat: CHAT, messages: [a.id], now: s(0) + 2 * DAY });
  const { texts } = w.drain(s(0) + 7 * DAY);
  assert.deepEqual(texts, [`${LINES.unknown('kq', CHAT)}\n`]);
  assert.deepEqual(readUntold(w.store), []);
});

// Holds today too; kept so that the fix keeps it.
test('a row of an owed line as the version before wrote it is still written once, and deleted', async (t) => {
  const w = world(t);
  const a = await w.notice(s(0));
  const key = `${UNTOLD_PREFIX}${a.id}:${CHAT}`;
  w.store.setState(key, JSON.stringify({ kind: 'unknown', at: s(0) }));
  assert.deepEqual(w.drain(s(10)).texts, [`${LINES.unknown('kq', CHAT)}\n`]);
  assert.equal(w.store.getState(key), null, 'deleted');
  assert.deepEqual(w.drain(s(20)).texts, [], 'once');
});

// ============================================================ the line of a failed queue says what is true

const lineOf = (kind) => (UNTOLD_KINDS.includes(kind) ? untoldLine(kind, { bot: 'kq', chat: CHAT }) : `(no kind ${kind})`);

test('two new kinds of a failed queue, with their lines: none released (not-queued-held), some released (not-queued-some)', () => {
  assert.ok(UNTOLD_KINDS.includes('not-queued-held'), `not-queued-held is a kind: ${UNTOLD_KINDS}`);
  assert.ok(UNTOLD_KINDS.includes('not-queued-some'), `not-queued-some is a kind: ${UNTOLD_KINDS}`);
  for (const kind of ['not-queued', 'not-queued-held', 'not-queued-some']) assert.equal(lineOf(kind), LINES[kind]('kq', CHAT), kind);
});

test('the one line of a failed queue: not-queued for a first line, not-queued-held for a retry that released nothing, not-queued-some for one that released its new notices', async (t) => {
  await t.test('a failed first line', async (st) => {
    const w = world(st, { opens: false });
    await w.notice(s(0));
    w.answer = () => false;
    await w.round(s(0));
    assert.deepEqual(w.logs.map((x) => [x.text, x.detail?.kind]), [[LINES['not-queued']('kq', CHAT), 'not-queued']]);
  });
  await t.test('a failed retry with A alone', async (st) => {
    const w = world(st, { opens: false });
    const a = await w.notice(s(0));
    await w.round(s(0));
    w.answer = () => false;
    await w.round(s(300));
    assert.deepEqual(claimedIds(w.store, CHAT), [a.id], 'A keeps its claim');
    assert.deepEqual(w.logs.map((x) => [x.text, x.detail?.kind]), [[LINES['not-queued-held']('kq', CHAT), 'not-queued-held']]);
    assert.equal(w.prompt(s(310), 'hello'), '', 'and the next prompt shows no hint for it');
  });
  await t.test('a failed retry with A and a new B', async (st) => {
    const w = world(st, { opens: false });
    const a = await w.notice(s(0));
    await w.round(s(0));
    await w.notice(s(120));
    w.answer = () => false;
    await w.round(s(300));
    assert.deepEqual(claimedIds(w.store, CHAT), [a.id], 'B was released, A kept');
    assert.deepEqual(w.logs.map((x) => [x.text, x.detail?.kind]), [[LINES['not-queued-some']('kq', CHAT), 'not-queued-some']]);
  });
});

// ============================================================ the promotion

// The change's tasks: a read between the end of the queue and the promotion,
// and a lost lease or an interruption at the promotion.
test('a read after the queue ran, before the round marks the line as gone out, leaves no retry', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(s(0));
  w.answer = async () => {
    w.now = s(2); // the queue ran
    assert.equal((await w.read(s(2))).notices.length, 1, 'set-up: the read');
    return true;
  };
  assert.deepEqual(brief(await w.round(s(0))), WOKEN);
  w.answer = () => true;
  await w.rounds(60, 1800, 60);
  assert.deepEqual(w.timeline(), [q(0, 1)], 'no retry');
});

// A lease whose first commit after the queue ended fails: the promotion's.
function failingAfterQueue(w, error) {
  const real = w.ctx.lease;
  let armed = false;
  w.answer = () => {
    armed = true;
    return true;
  };
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          if (armed) {
            armed = false;
            throw error();
          }
          return target.commit(fn);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const pendingRow = (w) => JSON.parse(w.store.getState(`codex-wake-again:${CHAT}`) ?? 'null');

test('a lease lost at the promotion: one line, the row stays pending, and no retry comes', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(s(0));
  w.lease = failingAfterQueue(w, leaseLostError);
  assert.deepEqual(await w.round(s(0)), [], 'set-up: the round stops');
  assert.equal(w.logs.length, 1, 'one line');
  assert.equal(w.logs[0].detail?.kind, 'lost-in-flight');
  assert.equal(pendingRow(w)?.pending, true, 'the row stays pending');
  w.lease = w.ctx.lease;
  w.answer = () => true;
  await w.rounds(60, 1800, 60);
  assert.deepEqual(w.timeline(), [q(0, 1)], 'no retry');
});

test('an interruption at the promotion: the row stays pending, and no retry comes', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(s(0));
  w.lease = failingAfterQueue(w, () => new Error('disk I/O error'));
  await w.round(s(0)).catch(() => {}); // the round may end with the error; its startWaker reports it
  assert.equal(pendingRow(w)?.pending, true, 'the row stays pending');
  w.lease = w.ctx.lease;
  w.answer = () => true;
  await w.rounds(60, 1800, 60);
  assert.deepEqual(w.timeline(), [q(0, 1)], 'no retry');
});

// ============================================================ second review (2026-12-28)

const OTHER = '019b3a52-2e00-7abc-8def-223344556677';
const linesTo = (w, chat) => w.queued.filter((x) => x.chat === chat).map((x) => [(x.at - START) / SECOND, x.line]);
const takes = (w, chat, when) =>
  assert.equal(setChat(w.store, { chat, bot: 'kq', name: 'home', now: when }).status, 'set', `set-up: ${chat} takes kq/home`);
const againOf = (w, chat = CHAT) => w.store.getState(`codex-wake-again:${chat}`);

// A name that moves to another chat takes its notices there, and the old chat
// then holds no name, so no round looks at it until it takes the name back.
test('a name moved to another chat and back: the old chat never gets the old retry, and its retry row and hold are gone after the due round', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  assert.deepEqual(brief(await w.round(s(0))), WOKEN, 'set-up: the first line');
  takes(w, OTHER, s(120));
  assert.deepEqual(brief(await w.round(s(301))), [{ bot: 'kq', chat: OTHER, ok: true }], 'set-up: the new holder gets its own first line at 301');
  assert.equal(againOf(w), null, 'the old chat\'s retry row is gone after the round at 301');
  assert.equal(wakeHold(w.store, CHAT), null, 'and its hold');
  takes(w, CHAT, s(360));
  await w.rounds(360, 7200, 60);
  assert.deepEqual(linesTo(w, CHAT), [[0, line(1)]], 'no retry for the old chat at 360 or later');
});

// Holds today too; kept so that the fix keeps it.
test('a name moved away and back before the 5 minutes are over, its notice still unread there: the retry comes at its time', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.round(s(0));
  takes(w, OTHER, s(120));
  takes(w, CHAT, s(240));
  assert.deepEqual(brief(await w.round(s(300))), WOKEN);
  assert.deepEqual(linesTo(w, CHAT), [[0, line(1)], [300, again(1)]]);
});

// An uncertain first line leaves its retry row pending, and a pending row
// never retries. It goes once none of its notices is left for the chat.
test('the pending row of an uncertain first line goes in the next round once none of its notices is left; while one is unread it stays, and never retries', async (t) => {
  await t.test('its only notice expired', async (st) => {
    const w = world(st);
    await w.notice(s(0), { expires: s(200) });
    w.answer = () => 'unknown';
    assert.deepEqual(brief(await w.round(s(0))), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: uncertain');
    assert.notEqual(againOf(w), null, 'set-up: the row is there');
    w.answer = () => true;
    await w.round(s(260));
    assert.equal(againOf(w), null, 'gone after the round at 260');
  });
  await t.test('one of its two notices is left', async (st) => {
    const w = world(st);
    await w.notice(s(0), { expires: s(200) });
    await w.notice(s(0));
    w.answer = () => 'unknown';
    await w.round(s(0));
    w.answer = () => true;
    await w.round(s(260));
    assert.notEqual(againOf(w), null, 'it stays while a notice is unread');
    await w.rounds(300, 7200, 60);
    assert.deepEqual(w.times(), [0], 'and never retries');
  });
});

// The hold of a retry that was queued while the first line still waited knows
// the first line by its count. That is kept only while the line it protects
// can still be waiting: an hour after the queueing, when the chat was never
// opened for it, that line counts as lost.
test('the retry\'s hold does not keep the first line\'s count once the retry\'s line counts as lost, also in a round with no new mail', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  assert.notEqual(w.prompt(s(1), 'hello'), '', 'set-up: the first notice is hinted, so claimed');
  await w.notice(s(2));
  assert.deepEqual(brief(await w.round(s(10))), WOKEN, 'set-up: the first line, count 2, one cause');
  await w.notice(s(100));
  assert.deepEqual(brief(await w.round(s(310))), WOKEN, 'set-up: the retry, count 3');
  assert.deepEqual(w.timeline(), [q(10, 2), qa(310, 3)], 'set-up: two lines with different counts');
  assert.equal(await w.readAll(s(320)), 3, 'set-up: the chat reads everything');
  await w.round(s(310) + LOST);
  const hold = wakeHold(w.store, CHAT);
  assert.ok(hold === null || !Object.hasOwn(hold, 'before'), `no earlier count kept: ${JSON.stringify(hold)}`);
  assert.deepEqual(w.times(), [10, 310], 'and nothing queued');
});

// The first start that the prompt hook sees counts for the retry's clock,
// whether or not the chat can be opened for its line.
test('a start seen in a chat whose line cannot wait for an opening: the retry is due 5 minutes after it; a second start does not move it', async (t) => {
  for (const [what, options] of [
    ['a chat id that is no UUID, the opener on', { chat: 'chat-1', opens: true }],
    ['a UUID chat, the opener off', { chat: CHAT, opens: false }],
  ]) {
    for (const again of [false, true]) {
      await t.test(`${what}${again ? ', a second start at 200' : ''}`, async (st) => {
        const w = world(st, options);
        await w.notice(s(0));
        assert.equal((await w.round(s(0))).length, 1, 'set-up: the first line');
        assert.equal(w.prompt(s(120), line(1)), '', 'set-up: the line starts at 120');
        if (again) w.prompt(s(200), line(1));
        assert.deepEqual(await w.round(s(300)), [], 'not 5 minutes after the queueing');
        assert.deepEqual(await w.round(s(419)), [], 'none at 419');
        assert.equal((await w.round(s(420))).length, 1, 'one at 420');
        assert.deepEqual(w.times(), [0, 420]);
      });
    }
  }
});

// The change's tasks: a read during the queue cancels the retry, also while
// the line still waits and a notice is left unread.
test('the opener on, two notices, a read of only one during the queue: the retry row is gone, the hold still waits, and no retry comes', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.notice(s(0));
  w.answer = async () => {
    w.now = s(1);
    assert.equal((await w.read(s(1))).notices.length, 1, 'set-up: the chat reads one notice during the queue');
    w.now = s(2);
    return true;
  };
  assert.deepEqual(brief(await w.round(s(0))), WOKEN);
  assert.deepEqual(w.timeline(), [q(0, 2)], 'set-up: the line counts 2');
  w.answer = () => true;
  assert.equal(againOf(w), null, 'the retry row is gone');
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the line');
  await w.rounds(300, 3600, 60);
  assert.deepEqual(w.times(), [0], 'no retry at 300 or later');
});

// ============================================================ third review (2026-12-28)

// A line of an earlier wake still waits in Codex's queue when a later wake's
// first line is queued. A line names the count of the chat's unread notices,
// so a line whose count is not that of the outstanding first line is another
// wake's line: its start is neither that first line's start (for the 5
// minutes) nor the end of that line's waiting hold.
const notBlocked = (out, what) => assert.ok(out === '' || JSON.parse(out).decision !== 'block', `${what}: ${out}`);
const MODES = [
  ['the opener on, a UUID chat', { chat: CHAT, opens: true }],
  ['the opener off', { chat: CHAT, opens: false }],
  ['a chat id that is no UUID', { chat: 'chat-1', opens: true }],
];

// A at 0 (expires at 200) gets its line, count 1. B and C come at 120 and
// 121. The round at 300 retires A's row and queues a first line for B and C,
// count 2.
async function earlierLine(w) {
  await w.notice(s(0), { expires: s(200) });
  assert.equal((await w.round(s(0))).length, 1, 'set-up: A\'s line, count 1');
  await w.notice(s(120));
  await w.notice(s(121));
  assert.equal((await w.round(s(300))).length, 1, 'set-up: at 300 a first line for B and C');
  assert.deepEqual(w.queued.map((x) => [(x.at - START) / SECOND, x.line]), [[0, line(1)], [300, line(2)]], 'set-up: count 1, then count 2');
}

test('an earlier wake\'s line that starts late does not start the 5 minutes of the waiting first line: its retry comes 5 minutes after its own start', async (t) => {
  for (const [what, options] of MODES) {
    await t.test(what, async (st) => {
      const w = world(st, options);
      await earlierLine(w);
      notBlocked(w.prompt(s(310), line(1)), 'the count-1 line starts at 310, with 2 unread');
      w.prompt(s(540), line(2)); // the count-2 line starts
      assert.deepEqual(await w.round(s(610)), [], 'none at 610: the start at 310 was another line\'s');
      assert.deepEqual(await w.round(s(839)), [], 'none at 839');
      assert.equal((await w.round(s(840))).length, 1, 'the retry at 840');
      assert.deepEqual(w.times(), [0, 300, 840]);
    });
  }
});

test('an earlier wake\'s line that starts late, then the real start and a read: no retry at all', async (t) => {
  for (const [what, options] of MODES) {
    await t.test(what, async (st) => {
      const w = world(st, options);
      await earlierLine(w);
      notBlocked(w.prompt(s(310), line(1)), 'the count-1 line starts at 310');
      await w.rounds(320, 540, 60);
      w.prompt(s(540), line(2)); // the count-2 line starts
      await w.rounds(560, 670, 60);
      assert.equal(await w.readAll(s(670)), 2, 'set-up: the chat reads at 670');
      await w.rounds(680, 7200, 60);
      assert.deepEqual(w.times(), [0, 300], 'no retry');
    });
  }
});

test('an earlier wake\'s line that starts late does not end the waiting hold of the first line: after a read, the hold still waits, and a new notice gets its line at once', async (t) => {
  const w = world(t);
  await earlierLine(w);
  notBlocked(w.prompt(s(310), line(1)), 'the count-1 line starts at 310');
  assert.equal((await w.read(s(315))).notices.length, 1, 'set-up: the chat reads one notice at 315');
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the count-2 line');
  // Since 2026-12-28 ("no reminder waits") D no longer waits for that line.
  await w.notice(s(320));
  await w.rounds(320, 540);
  assert.deepEqual(w.timeline(), [q(0, 1), q(300, 2), q(320, 2)], 'D at 320, behind the count-2 line, counting the notice left and D');
});

// What is built today, as at 0.6.0 (2026-12-28): after a full read the retry
// row goes, and with it the count of the waiting line, as the stored data that
// the maintainer agreed to requires. Nothing then tells the earlier line from
// the waiting one, so a line of ours that starts with nothing unread is
// blocked and ends the hold, and a new notice gets a line at once. Since the
// maintainer's rule of 2026-12-28 ("no reminder waits") a new notice gets its
// line in the next round whatever the hold says, so the stopped line changes
// no timing; an extra line, and with it an extra turn, is accepted by that
// rule.
test('after a full read, a line of ours that starts with nothing unread is blocked and ends the hold, as at 0.6.0: a new notice gets its line at once, and no retry comes for the notices read', async (t) => {
  const w = world(t);
  await earlierLine(w);
  assert.equal(await w.readAll(s(305)), 2, 'set-up: the chat reads all at 305');
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the full read does not end the hold of the waiting line');
  assert.equal(againOf(w), null, 'and the retry row is gone');
  assertStopped(w.prompt(s(306), line(1)), 'the count-1 line, with nothing unread, is blocked');
  assert.equal(wakeHold(w.store, CHAT), null, 'and the hold ends');
  await w.notice(s(320));
  assert.equal((await w.round(s(320))).length, 1, 'D gets a line in the next round');
  await w.rounds(330, 620, 10);
  assert.deepEqual(w.times(), [0, 300, 320], 'nothing more while D\'s line waits, up to its retry\'s time');
  await w.round(s(620));
  await w.rounds(680, 7200, 60);
  // After 320 only D's own lines: its first line and, unread and unseen
  // starting, its one retry 5 minutes later. Each counts D alone.
  assert.deepEqual(w.timeline(), [q(0, 1), q(300, 2), q(320, 1), qa(620, 1)], 'no line for A, B or C after 300');
});

// A retry queued while its first line was not seen starting. The maintainer
// was told of a small row of a time and notice ids, gone when the retry is
// used or the chat has read, so the hold keeps no count of the first line, at
// no time. As built since the change of 2026-12-28, the retry's line ends
// with "Again." and the waiting hold of a retry's line says so with
// `again: true`; that tells the first line's late start from the retry's. The
// tests below check that no count (`before`) is left, as a guard.
async function countKept(w) {
  await w.notice(s(0));
  assert.notEqual(w.prompt(s(1), 'hello'), '', 'set-up: the first notice is hinted, so claimed');
  await w.notice(s(2));
  assert.deepEqual(brief(await w.round(s(10))), WOKEN, 'set-up: the first line, count 2, one cause');
  await w.notice(s(100));
  assert.deepEqual(brief(await w.round(s(310))), WOKEN, 'set-up: the retry, count 3');
  assert.deepEqual(w.timeline(), [q(10, 2), qa(310, 3)], 'set-up: two lines with different counts');
}

const noCount = (w, what) => {
  const hold = wakeHold(w.store, CHAT);
  assert.ok(hold === null || !Object.hasOwn(hold, 'before'), `${what}: ${JSON.stringify(hold)}`);
};

// Since 2026-12-28 ("no reminder waits") D no longer waits for the retry's line.
test('after an inbox call of the chat no count of the first line is left, the hold still waits for the retry\'s line, and a new notice gets its line at once', async (t) => {
  const w = world(t);
  await countKept(w);
  assert.equal((await w.read(s(320))).notices.length, 1, 'set-up: an inbox call at 320');
  noCount(w, 'no count of the first line after the inbox call');
  await w.notice(s(330));
  notBlocked(w.prompt(s(340), line(2)), 'the first line starts at 340, with something unread');
  await w.readAll(s(350));
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the retry\'s line');
  await w.notice(s(360));
  await w.rounds(360, 1800);
  assert.deepEqual(w.timeline(), [q(10, 2), qa(310, 3), q(360, 1), qa(660, 1)], 'D at 360, and its own retry at 660');
});

test('the first line\'s count lives at most an hour from the queueing of the retry\'s line, also when the chat is opened for it later', async (t) => {
  for (const [what, opened] of [['no opening', null], ['an opening at 340', 340], ['an opening at 310 + 3590', 310 + 3590]]) {
    await t.test(what, async (st) => {
      const w = world(st);
      await countKept(w);
      if (opened !== null) assert.equal(await w.open(s(opened)), CHAT, `set-up: the chat is opened at ${opened}`);
      await w.round(s(310 + 3600));
      noCount(w, 'no count left after the round at 310 + 3600');
    });
  }
  await t.test('before the hour, a late first-line start still keeps the hold waiting', async (st) => {
    const w = world(st);
    await countKept(w);
    assert.equal(await w.open(s(340)), CHAT, 'set-up: the chat is opened at 340');
    await w.round(s(310 + 1800));
    notBlocked(w.prompt(s(310 + 1800), line(2)), 'the first line starts at 310 + 1800');
    assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the retry\'s line');
  });
});

// After an inbox call and a later opening, nothing of the first line is left
// in the hold once the retry's line counts as lost: no count (`before`) and no
// mark (`ahead`), neither of which is built any more since the change that
// ended the retry's line with "Again." (2026-12-28); a guard.
test('after an inbox call and a later opening, no count and no mark of the first line are left after the round at 310 + 3600', async (t) => {
  const w = world(t);
  await countKept(w);
  assert.equal((await w.read(s(320))).notices.length, 1, 'set-up: an inbox call at 320');
  // A chat is not opened within 5 minutes of its last inbox call, so the
  // first opening this allows is at 620 or later.
  assert.equal(await w.open(s(640)), CHAT, 'set-up: the chat is opened at 640');
  await w.round(s(310 + 3600));
  const hold = wakeHold(w.store, CHAT);
  assert.ok(hold === null || (!Object.hasOwn(hold, 'before') && !Object.hasOwn(hold, 'ahead')), `nothing of the first line left: ${JSON.stringify(hold)}`);
});

// ============================================================ "Again." at the end of the retry's line

// The maintainer decided on 2026-12-28: in Codex the retry's line ends with
// one more word, "Again.", after the fixed line, so that the prompt hook can
// tell it from a first line also when both name the same count. The hook still
// takes the fixed lines of the versions before as lines of ours. The texts are
// written out here. The tests below start each line by the text that was
// queued, so that they test the hook's rules and not only the text.
const small = (text) => text.replaceAll('Heyfleet', 'heyfleet'); // as versions up to 0.5.1 wrote it
const firstText = (w) => w.queued[0].line;
const retryText = (w) => w.queued[1].line;

// A first line for A at 0, not seen starting; its retry's line at 300 with
// the same count.
async function equalLines(w) {
  await w.notice(s(0));
  assert.deepEqual(brief(await w.round(s(0))), WOKEN, 'set-up: the first line');
  await w.rounds(30, 300, 30);
  assert.deepEqual(brief(await w.round(s(300))), WOKEN, 'set-up: the retry');
  assert.deepEqual(w.times(), [0, 300], 'set-up: two lines wait');
}

test('the retry\'s line in Codex is the first line\'s text for its count with " Again." at the end; a first line never ends with it', async (t) => {
  await t.test('the same count', async (st) => {
    const w = world(st);
    await equalLines(w);
    assert.deepEqual(w.queued.map((x) => x.line), [line(1), again(1)]);
  });
  await t.test('another count', async (st) => {
    const w = world(st);
    await w.notice(s(0));
    await w.round(s(0));
    await w.notice(s(120));
    await w.round(s(300));
    assert.deepEqual(w.queued.map((x) => x.line), [line(1), again(2)]);
  });
});

test('equal counts, the first line starts late: a read does not end the hold while the retry\'s line waits, and new notices get their lines at once', async (t) => {
  const w = world(t);
  await equalLines(w);
  notBlocked(w.prompt(s(310), firstText(w)), 'the first line starts at 310, with 1 unread');
  assert.equal(await w.readAll(s(315)), 1, 'set-up: the chat reads at 315');
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the retry\'s line');
  // Since 2026-12-28 ("no reminder waits") C no longer waits for that line.
  await w.notice(s(320));
  await w.rounds(320, 400);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(320, 1)], 'C at 320, behind the retry\'s line');
  notBlocked(w.prompt(s(400), retryText(w)), 'the retry\'s line starts at 400, with something unread');
  assert.equal(await w.readAll(s(410)), 1, 'set-up: the chat reads at 410');
  await w.notice(s(420));
  await w.round(s(420));
  assert.deepEqual(w.times(), [0, 300, 320, 420], 'a new notice gets its line at once');
});

// Holds today too, where the retry's line has the first line's text; kept so
// that the fix keeps it.
test('equal counts, the first line\'s hook did not run: the retry\'s start and a read end the hold; a later plain first line with nothing unread is stopped and changes nothing', async (t) => {
  const w = world(t);
  await equalLines(w);
  notBlocked(w.prompt(s(310), retryText(w)), 'the retry\'s line starts at 310');
  assert.equal(await w.readAll(s(315)), 1, 'set-up: the chat reads at 315');
  assert.equal(wakeHold(w.store, CHAT), null, 'the hold ended');
  assertStopped(w.prompt(s(316), firstText(w)), 'the first line, with nothing unread, is stopped');
  assert.equal(wakeHold(w.store, CHAT), null, 'and changes nothing');
  await w.notice(s(320));
  await w.round(s(320));
  assert.deepEqual(w.times(), [0, 300, 320], 'a new notice gets its line in the next round');
});

test('equal counts, nothing unread: a plain first line that starts while the retry\'s line waits is stopped, the hold still waits, and a new notice gets its line at once', async (t) => {
  const w = world(t);
  await equalLines(w);
  assert.equal(await w.readAll(s(305)), 1, 'set-up: the chat reads at 305');
  assertStopped(w.prompt(s(306), firstText(w)), 'the first line, with nothing unread, is stopped');
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the retry\'s line');
  // Since 2026-12-28 ("no reminder waits") C no longer waits for that line.
  await w.notice(s(320));
  await w.rounds(320, 400);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(320, 1)], 'C at 320, behind the retry\'s line');
});

// Holds today too, where the retry's line has the first line's text; kept so
// that the fix keeps it.
test('equal counts, nothing unread: the retry\'s line that starts is stopped and the hold ends, so a new notice is queued at once', async (t) => {
  const w = world(t);
  await equalLines(w);
  assert.equal(await w.readAll(s(305)), 1, 'set-up: the chat reads at 305');
  assertStopped(w.prompt(s(306), retryText(w)), 'the retry\'s line, with nothing unread, is stopped');
  assert.equal(wakeHold(w.store, CHAT), null, 'the hold ended');
  await w.notice(s(320));
  await w.round(s(320));
  assert.deepEqual(w.times(), [0, 300, 320]);
});

// A first line of the form that versions up to 0.5.1 wrote, with the name in
// small letters, can still wait in Codex's queue after an update.
test('a first line in the small-letter form of the versions before starts while the retry\'s line waits: it is the first line\'s start, and the hold still waits', async (t) => {
  const w = world(t);
  await equalLines(w);
  notBlocked(w.prompt(s(310), small(line(1))), 'the small-letter line starts at 310');
  assert.equal(await w.readAll(s(315)), 1, 'set-up: the chat reads at 315');
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold still waits for the retry\'s line');
  // Since 2026-12-28 ("no reminder waits") C no longer waits for that line.
  await w.notice(s(320));
  await w.rounds(320, 400);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(320, 1)], 'C at 320, behind the retry\'s line');
});

test('lines of ours: today\'s line, the small-letter line and the retry\'s line, each stopped by the hook with nothing unread; another word at the end is not ours', async (t) => {
  const ours = [['today\'s line', line(1)], ['the small-letter line', small(line(1))], ['the retry\'s line', again(1)]];
  const others = [
    ['" Again." after the small-letter line', `${small(line(1))} Again.`],
    ['another word at the end', `${line(1)} Later.`],
    ['"again." in small letters', `${line(1)} again.`],
  ];
  for (const [what, text] of ours) assert.equal(isWakeMessage(text), true, `${what} is ours`);
  for (const [what, text] of others) assert.equal(isWakeMessage(text), false, `${what} is not ours`);
  for (const [what, text] of ours) {
    await t.test(`the hook stops ${what} with nothing unread`, async (st) => {
      const w = world(st);
      assertStopped(w.prompt(s(10), text), what);
    });
  }
  for (const [what, text] of others) {
    await t.test(`the hook lets ${what} through`, async (st) => {
      const w = world(st);
      assert.equal(w.prompt(s(10), text), '', what);
    });
  }
});

// While a first line's retry row is there, a retry's line is another wake's
// line: an earlier retry's that still waited in Codex's queue. Its start
// neither starts the new first line's 5 minutes nor ends that line's waiting
// hold (decision 8 of the change, 2026-12-28).
test('an earlier retry\'s line that starts late, after a new first line: it starts neither that line\'s 5 minutes nor ends its waiting hold', async (t) => {
  for (const [what, opens, b] of [['the opener off', false, 1260], ['the opener on', true, 3960]]) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0), { expires: s(1100) });
      await w.round(s(0));
      assert.equal((await w.round(s(300))).length, 1, 'set-up: A\'s retry at 300, never seen starting');
      // B comes once A has expired and the retry's hold is over (15 minutes
      // without an opener; an hour for a line that waits, with one).
      await w.notice(s(b));
      assert.equal((await w.round(s(b))).length, 1, `set-up: B's first line at ${b}`);
      const [, oldRetry, bLine] = w.queued.map((x) => x.line);
      assert.deepEqual([oldRetry, bLine], [again(1), line(1)], 'set-up: the old retry\'s line and B\'s first line, both count 1');
      notBlocked(w.prompt(s(b + 40), oldRetry), 'the old retry\'s line starts, with B unread');
      if (opens) assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'B\'s hold still waits');
      w.prompt(s(b + 140), bLine); // B's real first line starts
      assert.deepEqual(await w.round(s(b + 340)), [], 'none 5 minutes after the old line\'s start');
      assert.deepEqual(await w.round(s(b + 440) - 1), [], 'none before 5 minutes after the real start');
      assert.equal((await w.round(s(b + 440))).length, 1, 'B\'s retry 5 minutes after its real start');
      assert.deepEqual(w.times(), [0, 300, b, b + 440]);
    });
  }
});

// ============================================================ fourth review (2026-12-28)

const NAME32 = 'k'.repeat(32); // the longest name (core/chats.js isName)
const NAME33 = 'k'.repeat(33);

// A line of ours names its destination. While a first line's retry row is
// there, a line that names another destination than that first line is
// another wake's line, also with the same count: its start neither starts the
// retry's 5 minutes nor ends the waiting hold.
test('a line for another destination with the same count starts late: it starts neither the new first line\'s 5 minutes nor ends its waiting hold', async (t) => {
  for (const [what, opens] of [['the opener on', true], ['the opener off', false]]) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0), { expires: s(200) });
      assert.equal((await w.round(s(0))).length, 1, 'set-up: the kq line, count 1');
      takes(w, OTHER, s(100)); // kq moves to another chat
      assert.equal(setChat(w.store, { chat: CHAT, bot: 'ops', name: 'home', now: s(110) }).status, 'set', 'set-up: the chat takes ops/home');
      await w.notice(s(120), { toBot: 'ops' });
      assert.equal((await w.round(s(300))).length, 1, 'set-up: the ops line at 300');
      assert.deepEqual(linesTo(w, CHAT), [[0, line(1, 'kq')], [300, line(1, 'ops')]], 'set-up: both count 1, for kq and for ops');
      notBlocked(w.prompt(s(310), line(1, 'kq')), 'the old kq line starts at 310, with the ops notice unread');
      if (opens) assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the hold of the ops line still waits');
      w.prompt(s(540), line(1, 'ops')); // the ops line starts
      assert.deepEqual(await w.round(s(610)), [], 'none at 610: the start at 310 was another line\'s');
      assert.deepEqual(await w.round(s(839)), [], 'none at 839');
      assert.equal((await w.round(s(840))).length, 1, 'the retry for ops at 840');
    });
  }
});

// A waiting hold of a first line waits for a line without "Again."; one of a
// retry waits for a line with it. A line of the other kind is not the hold's
// line, also when no retry row is there (after a read).
// Since 2026-12-28 ("no reminder waits") D no longer waits for the newer
// first line; the check of that line's hold stays.
test('an old retry\'s line after a read does not take the newer first line\'s waiting hold, and a new notice gets its line at once', async (t) => {
  const reads = [
    ['a full read, the old line stopped', async (w) => {
      assert.equal(await w.readAll(s(3965)), 2, 'set-up: the chat reads everything at 3965');
      assertStopped(w.prompt(s(3970), again(1)), 'the old retry\'s line, with nothing unread, is stopped');
    }],
    ['a partial read, the old line let through, another read', async (w) => {
      assert.equal((await w.read(s(3965))).notices.length, 1, 'set-up: the chat reads one notice at 3965');
      notBlocked(w.prompt(s(3970), again(1)), 'the old retry\'s line starts, with mail still unread');
      assert.equal(await w.readAll(s(3972)), 1, 'set-up: the chat reads the rest at 3972');
    }],
  ];
  for (const [what, read] of reads) {
    await t.test(what, async (st) => {
      const w = world(st);
      await w.notice(s(0));
      await w.round(s(0));
      assert.equal((await w.round(s(300))).length, 1, 'set-up: the retry\'s line at 300, never seen starting');
      await w.notice(s(3960));
      assert.equal((await w.round(s(3960))).length, 1, 'set-up: a new first line at 3960, after the retry\'s line counts as lost');
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(3960, 2)], 'set-up: the three lines');
      await read(w);
      assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'the newer first line\'s hold still waits');
      await w.notice(s(3975));
      await w.rounds(3975, 4500, 15);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(3960, 2), q(3975, 1), qa(4275, 1)], 'D at 3975, behind the newer first line, and its own retry');
    });
  }
});

// A waiting hold whose line counts as lost goes in the first round after
// that, also with no new mail; and no chat is opened for a lost line.
test('a retry\'s line that counts as lost: the next round ends its waiting hold with no new mail, no opening revives it, and a new notice gets its line at once', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.round(s(0));
  w.prompt(s(1), line(1)); // the first line starts
  assert.deepEqual(w.timeline(), [q(0, 1)], 'set-up');
  assert.equal((await w.round(s(301))).length, 1, 'set-up: the retry\'s line at 301, never seen starting');
  assert.deepEqual(await w.round(s(3901)), [], 'set-up: a round at 3901, no new mail');
  assert.notEqual(wakeHold(w.store, CHAT)?.waiting, true, 'the lost wait is over after the round at 3901');
  assert.equal(await w.open(s(3910)), null, 'no chat is opened for a lost line at 3910');
  await w.notice(s(3920));
  assert.equal((await w.round(s(3920))).length, 1, 'the new notice is queued at 3920');
  assert.deepEqual(w.times(), [0, 301, 3920], 'A gets no further line');
});

test('no chat is opened for a retry\'s line that counts as lost, also when no round of the waker ran since it did', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.round(s(0));
  w.prompt(s(1), line(1));
  assert.equal((await w.round(s(301))).length, 1, 'set-up: the retry\'s line at 301, never seen starting');
  assert.equal(await w.open(s(3910)), null, 'nothing opened at 3910, with no round since 301');
});

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") the opening
// held a new notice an hour from it; now the notice gets its line at once.
test('an opening before the hour is over: a new notice still gets its line at once', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.round(s(0));
  w.prompt(s(1), line(1));
  assert.equal((await w.round(s(301))).length, 1, 'set-up: the retry\'s line at 301');
  assert.equal(await w.open(s(3900)), CHAT, 'set-up: the chat is opened at 3900');
  await w.notice(s(3920), { expires: s(4 * 3600) }); // current beyond 7500
  await w.rounds(3920, 7500, 60);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(301, 1), q(3920, 2), qa(4220, 2)], 'the new notice at 3920, and its own retry; A gets no further line of its own');
});

// Names are 1 to 32 characters of [a-z0-9-] (core/chats.js isName); a line
// that names no possible name is not ours, in any of its three forms.
test('a line of ours names a possible name: with 32 characters each form is ours and stopped with nothing unread; with 33 none is', async (t) => {
  const forms = (name) => [['today\'s line', line(1, name)], ['the small-letter line', small(line(1, name))], ['the retry\'s line', again(1, name)]];
  for (const [what, text] of forms(NAME32)) assert.equal(isWakeMessage(text), true, `${what}, a 32-character name, is ours`);
  for (const [what, text] of forms(NAME33)) assert.equal(isWakeMessage(text), false, `${what}, a 33-character name, is not ours`);
  for (const [what, text] of forms(NAME32)) {
    await t.test(`the hook stops ${what} with a 32-character name`, async (st) => {
      assertStopped(world(st).prompt(s(10), text), what);
    });
  }
  for (const [what, text] of forms(NAME33)) {
    await t.test(`the hook lets ${what} with a 33-character name through`, async (st) => {
      assert.equal(world(st).prompt(s(10), text), '', what);
    });
  }
});

// The complete hold right after the retry's line was queued while the first
// line still waits: nothing beyond the time, the wait and the mark of a
// retry's line (no count, for example).
test('right after the retry\'s line is queued while the first line waits, the hold is exactly { chat, at, waiting, again }', async (t) => {
  await t.test('the same count', async (st) => {
    const w = world(st);
    await equalLines(w);
    assert.deepEqual(wakeHold(w.store, CHAT), { chat: CHAT, at: s(300), waiting: true, again: true });
  });
  await t.test('another count', async (st) => {
    const w = world(st);
    await twoLines(w);
    assert.deepEqual(wakeHold(w.store, CHAT), { chat: CHAT, at: s(300), waiting: true, again: true });
  });
});

// A lost wait goes whole (2026-12-28): the round that finds a waiting hold
// whose line counts as lost removes the hold together with the chat's retry
// row, which holds notice ids and the retry's marker, so that neither outlives
// the wait. A first line whose queue answer was uncertain gets no retry and so
// keeps its pending row while its notice is unread; its line never starts.
test('an uncertain first line that never starts: the round an hour after the queueing removes its waiting hold and its pending retry row, and the notice gets no new line', async (t) => {
  const w = world(t);
  const a = await w.notice(s(0));
  w.answer = () => 'unknown';
  assert.deepEqual(brief(await w.round(s(0))), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: uncertain');
  w.answer = () => true;
  assert.deepEqual(wakeHold(w.store, CHAT), { chat: CHAT, at: s(0), waiting: true }, 'set-up: the line waits');
  assert.equal(JSON.parse(againOf(w) ?? 'null')?.pending, true, 'set-up: the pending retry row is there');
  const attempts = () => attemptCount(w.store, { messageId: a.id, chat: CHAT, channel: 'queue' });
  assert.equal(attempts(), 1, 'set-up: one attempt');
  await w.rounds(60, 3600, 60);
  await w.round(s(3600) - 1);
  assert.equal(wakeHold(w.store, CHAT)?.waiting, true, 'just before the hour the line still waits');
  assert.notEqual(againOf(w), null, 'and its row is there');
  await w.round(s(3600));
  assert.equal(wakeHold(w.store, CHAT), null, 'the hold is gone at the hour');
  assert.equal(againOf(w), null, 'and the retry row with it');
  await w.rounds(3660, 5400, 60);
  assert.equal((await w.read(s(5400))).notices.length, 1, 'the notice is still unread and current');
  assert.equal(attempts(), 1, 'its attempt stays');
  assert.deepEqual(w.times(), [0], 'no new line for it');
});
