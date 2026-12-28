// Tests of round 5 of the retry in Codex: each line keeps its own retry
// (plugins/codex/scripts/waker.js wakeDue, promptSeen, inboxRead, openWaiting,
// wakeRecords; the prompt hook hint.js hintFor; the read of the tool server's
// inbox through core/tools.js).
//
// Requirement: the maintainer's promise, passed on by the Home Chat on
// 2026-12-28: "A notice that is not read gets its retry 5 minutes after its
// own first wake, never later because other notices came; each notice causes
// at most two wakes; a new notice gets its first reminder at once. Sharing one
// retry line among notices that are due together is fine, but no later
// arrival may push an earlier notice's due time back." And the round-5 design
// of the change (one row per chat with a list of line records; the sweep with
// its recovery of a round that lost the lease; each record due 5 minutes after
// its own line's first seen start, else after the later of its queueing and
// its opening; the opening decided by the oldest line that waits; the start of
// a text given to the oldest line with that text). It answers the fifth code
// review's findings 1 to 5 and its notes on the boundary, the takeover before
// dispatch and the mutations that survived.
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

// ============================================================ finding 1: each line keeps its own retry

test('first lines at minutes 0, 4, 8 and 12, no read: each retry at its own time, 5, 9, 13 and 17, never later; eight lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      let from = 0;
      for (const x of [0, 240, 480, 720]) {
        await w.rounds(from, x);
        await w.notice(s(x));
        from = x;
      }
      await w.rounds(from, 1800);
      assert.deepEqual(w.timeline(), [
        q(0, 1), q(240, 2), qa(300, 2),
        q(480, 3), qa(540, 3),
        q(720, 4), qa(780, 4),
        qa(1020, 4),
      ]);
    });
  }
});

// The two lines' retries each count from their own queueing or opening: A's
// at 300, from its queueing (its chat was not opened by then); B's from the
// opening at 530, which came after B's queueing at 240, so at 830.
test('two lines at 0 and 240, the chat opened at 530: A\'s retry at 300, B\'s at 830; four lines in all', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 240);
  await w.notice(s(240));
  await w.rounds(240, 530);
  assert.deepEqual(w.timeline(), [q(0, 1), q(240, 2), qa(300, 2)], 'A\'s retry at 300, from A\'s own queueing');
  assert.equal(await w.open(s(530)), CHAT, 'set-up: the chat is opened at 530');
  await w.rounds(530, 830);
  assert.deepEqual(await w.round(s(830) - 1), [], 'B\'s retry not a moment before 830');
  await w.rounds(830, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), q(240, 2), qa(300, 2), qa(830, 2)]);
});

// One notice every 240 s, each current for 120 s; notice 3 is read at 500.
// After each round no record keeps a notice that expired or was read, and no
// retry comes: each notice is gone before its 5 minutes are over.
test('bounded state: notices every 240 s that expire after 120 s, one of them read: no record keeps a notice that is gone, and no retry comes', async (t) => {
  const w = world(t);
  for (let x = 0; x < 1800; x += 10) {
    if (x % 240 === 0) await w.notice(s(x), { expires: s(x + 120) });
    if (x === 500) assert.equal(await w.readAll(s(500)), 1, 'set-up: notice 3 is read at 500');
    await w.round(s(x));
    const current = new Set(listUnread(w.store, { chat: CHAT, fallback: 'main', now: s(x) }).map((m) => m.messageId));
    for (const record of w.records()) {
      for (const id of record.ids) assert.ok(current.has(id), `at ${x}: a record keeps ${id}, which is gone`);
    }
  }
  assert.ok(w.timeline().every(([, text]) => !text.endsWith(' Again.')), `no retry: ${JSON.stringify(w.timeline())}`);
  assert.equal(w.timeline().length, 8, 'one first line for each notice');
});

// ============================================================ finding 2: the opening

test('the opening: a line at 0 opens at 30; lines at 0 and 20, or six lines 20 s apart, still open first at 30', async (t) => {
  for (const [what, times] of [['one line at 0', [0]], ['lines at 0 and 20', [0, 20]], ['six lines 20 s apart', [0, 20, 40, 60, 80, 100]]]) {
    await t.test(what, async (st) => {
      const w = world(st);
      for (let x = 0; x < 160; x += 1) {
        if (times.includes(x)) await w.notice(s(x));
        await w.round(s(x));
        await w.open(s(x));
      }
      assert.equal(w.timeline().length, times.length, 'set-up: one line for each notice');
      assert.equal(w.opened[0], 30, `the first opening at 30: ${JSON.stringify(w.opened)}`);
    });
  }
});

test('after one opening, a line queued later gets its own opening, 30 s after it: openings at 30 and 130', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.ticks(0, 100);
  await w.notice(s(100));
  await w.ticks(100, 290);
  assert.deepEqual(w.opened, [30, 130]);
});

// The first line starts at 0, so its retry is due at 300, and the chat is busy
// until then; the retry's line then waits, and is opened 30 s after it.
test('after the retry at 300, a new first queue that fails at 310 leaves the opening for the retry\'s line at 330', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.round(s(0));
  assert.equal(w.prompt(s(0), line(1)), '', 'set-up: the first line starts at once');
  await w.ticks(1, 310);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1)], 'set-up: the first line and its retry');
  assert.deepEqual(w.opened, [], 'set-up: no opening yet');
  await w.notice(s(310));
  w.answer = () => false;
  assert.deepEqual(brief(await w.round(s(310))), [{ bot: 'kq', chat: CHAT, ok: false }], 'set-up: the new first queue fails');
  w.answer = () => true;
  await w.open(s(310));
  await w.ticks(311, 400);
  assert.deepEqual(w.opened, [330]);
});

test('an uncertain first queue at 0, then a queue that fails at 10: the chat is opened at 30', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  w.answer = () => 'unknown';
  assert.deepEqual(brief(await w.round(s(0))), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: uncertain');
  await w.open(s(0));
  await w.ticks(1, 10);
  await w.notice(s(10));
  w.answer = () => false;
  assert.deepEqual(brief(await w.round(s(10))), [{ bot: 'kq', chat: CHAT, ok: false }], 'set-up: the second queue fails');
  w.answer = () => true;
  await w.open(s(10));
  await w.ticks(11, 100);
  assert.deepEqual(w.opened, [30]);
});

// ============================================================ finding 3: a later queue does not move an earlier clock

// A's chat is opened at 60, so A's retry is due at 360. B's queue at 120 loses
// the lease while it is in flight; a successor takes over. A's retry comes at
// 360, and B, which was launched, gets no retry of its own.
test('a later queue whose lease is lost in flight, then a successor: A\'s retry at A\'s own time, 360; no retry for B; three lines in all', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 60);
  assert.equal(await w.open(s(60)), CHAT, 'set-up: the chat is opened for A\'s line at 60');
  await w.rounds(60, 120);
  await w.notice(s(120));
  w.answer = (x) => {
    x.ctx.lease.release();
    return true;
  };
  assert.deepEqual(await w.round(s(120)), [], 'set-up: the round stops, lost in flight');
  w.answer = () => true;
  w.takeOver();
  await w.rounds(130, 360);
  assert.deepEqual(await w.round(s(360) - 1), [], 'not at 300, not a moment before 360');
  await w.rounds(360, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(360, 2)]);
});

// A's start is never seen (its hook is missing). B's queue runs from 120 to
// 135; B's line starts at 121, during it; the queue's outcome is uncertain. A's
// retry comes at A's own time, 300: B's start is not A's, and an uncertain B
// takes nothing over.
test('with A\'s hook missing, B\'s line starts at 121 during its queue, which is uncertain at 135: A\'s retry at 300; three lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      await w.rounds(0, 120);
      await w.notice(s(120));
      w.answer = (x) => {
        assert.equal(x.prompt(s(121), line(2)), '', 'set-up: B\'s line starts at 121');
        x.now = s(135);
        return 'unknown';
      };
      assert.deepEqual(brief(await w.round(s(120))), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: B is uncertain');
      w.answer = () => true;
      await w.rounds(140, 300);
      assert.deepEqual(await w.round(s(300) - 1), [], 'not a moment before 300');
      await w.rounds(300, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(300, 2)]);
    });
  }
});

// A's line (count 1) starts at 121 while B's queue (count 2) runs; B's queue
// ends well at 122. A's retry comes 5 minutes after A's start, at 421. B's
// line still waits: once the chat is idle for 5 minutes after that prompt
// (421), it is opened, and B's own retry counts from that opening, at 721.
test('A\'s line starts at 121 during B\'s queue, which ends well at 122: A\'s retry at 421; B still waits, is opened at 421, and has its own retry at 721', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 120);
  await w.notice(s(120));
  w.answer = (x) => {
    assert.equal(x.prompt(s(121), line(1)), '', 'set-up: A\'s line starts at 121');
    x.now = s(122);
    return true;
  };
  assert.deepEqual(brief(await w.round(s(120))), WOKEN, 'set-up: B went out');
  w.answer = () => true;
  await w.ticks(130, 421);
  assert.deepEqual(w.opened, [], 'no opening while the chat was busy');
  assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)], 'no retry before 421');
  await w.ticks(421, 722);
  assert.deepEqual(w.opened, [421], 'B\'s line is opened at 421');
  assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(421, 2), qa(721, 2)]);
});

// The round's lease is lost before the launch, the chat reads one of the two
// notices, and then a successor recovers the round. The recovery gives back
// what the lost round took, but not what the read did: the read emptied the
// round's record, so the recovery has no attempts to give back, and no line
// comes at all (round-5 design: the read empties every record, a pending one
// too; the recovery deletes the attempts of the record's ids).
test('a recovery does not undo a read: the lease lost before the launch, one inbox call, then a successor: no line for the read notice', async (t) => {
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
  assert.deepEqual(await w.round(s(0), lease), [], 'set-up: the round stops before its launch');
  assert.deepEqual(w.timeline(), [], 'set-up: nothing was queued');
  assert.equal((await w.read(s(10))).notices.length, 1, 'set-up: the chat reads one notice');
  const readId = w.store.db.prepare("SELECT message_id FROM messages WHERE state = 'read'").get().message_id;
  w.takeOver();
  await w.rounds(20, 3600);
  assert.equal(w.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(readId).state, 'read', 'the read stays');
  assert.deepEqual(w.timeline(), [], 'nothing is woken again');
});

// ============================================================ finding 7: a takeover after the reservation, before the launch

test('a takeover after the select commit and before the launch: the successor\'s first round announces the notice with a new first line, which has its own retry', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  let commits = 0;
  const lease = watchLease(w.ctx.lease, {
    afterCommit: () => {
      commits += 1;
      if (commits === 2) w.ctx.lease.release();
    },
  });
  assert.deepEqual(await w.round(s(0), lease), [], 'set-up: the round stops before its launch');
  assert.deepEqual(w.timeline(), [], 'set-up: nothing was queued');
  w.takeOver();
  await w.rounds(10, 3600);
  assert.deepEqual(w.timeline(), [q(10, 1), qa(310, 1)]);
});

test('a takeover while the queue is in flight, after the launch: no second line and no retry', async (t) => {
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

// A at 0, read at 60; B at 120 has the same text as A's line. A's line starts
// at 130, B's at 390: B's retry is due 5 minutes after B's own start, at 690.
test('identical first lines: A read at 60, B at 120 with A\'s text; A starts at 130, B at 390: B\'s retry at 690, nothing at 430; a read after B\'s start cancels it', async (t) => {
  for (const [what, read] of [['no read', null], ['a read at 435', 435]]) {
    for (const [how, opens] of OPENERS) {
      await t.test(`${what}, ${how}`, async (st) => {
        const w = world(st, { opens });
        await w.notice(s(0));
        await w.rounds(0, 60);
        assert.equal(await w.readAll(s(60)), 1, 'set-up: the chat reads A at 60');
        await w.rounds(60, 120);
        await w.notice(s(120));
        await w.rounds(120, 130);
        assert.deepEqual(w.timeline(), [q(0, 1), q(120, 1)], 'set-up: B\'s line has A\'s text');
        assert.equal(w.prompt(s(130), line(1)), '', 'set-up: A\'s line starts at 130');
        await w.rounds(130, 390);
        assert.equal(w.prompt(s(390), line(1)), '', 'set-up: B\'s line starts at 390');
        await w.rounds(390, 440);
        assert.deepEqual(w.timeline(), [q(0, 1), q(120, 1)], 'nothing at 430');
        if (read !== null) assert.equal(await w.readAll(s(read)), 1, 'set-up: the chat reads B');
        await w.rounds(440, 690);
        assert.deepEqual(await w.round(s(690) - 1), [], 'not a moment before 690');
        await w.rounds(690, 3600);
        assert.deepEqual(w.timeline(), read === null ? [q(0, 1), q(120, 1), qa(690, 1)] : [q(0, 1), q(120, 1)]);
      });
    }
  }
});

// Two lines with the same text both wait; the starts at 130 and 140 go to
// them in queue order, so B's retry counts from 140, not from B's queueing.
test('two waiting lines with the same text start at 130 and 140: each start goes to its own line, in queue order; B\'s retry at 440', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      await w.rounds(0, 60);
      assert.equal(await w.readAll(s(60)), 1, 'set-up: the chat reads A at 60');
      await w.rounds(60, 120);
      await w.notice(s(120));
      await w.rounds(120, 130);
      assert.equal(w.prompt(s(130), line(1)), '', 'set-up: the first start, A\'s line');
      assert.equal(w.prompt(s(140), line(1)), '', 'set-up: the second start, B\'s line');
      await w.rounds(140, 440);
      assert.deepEqual(await w.round(s(440) - 1), [], 'not at 420, not a moment before 440');
      await w.rounds(440, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 1), qa(440, 1)]);
    });
  }
});

// ============================================================ the boundary: the round's selection decides

test('the boundary: B comes at 299 and is unread when the round at 300 selects: B is first announced in A\'s retry, and B\'s own retry comes at 600', async (t) => {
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

test('the boundary: B comes at 301, after the retry at 300: B\'s own first line in the next round, at 310, and its own retry at 610', async (t) => {
  const w = world(t);
  await w.notice(s(0));
  await w.rounds(0, 310);
  await w.notice(s(301));
  await w.rounds(310, 3600);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(300, 1), q(310, 2), qa(610, 2)]);
});

// ============================================================ the mutations that survived the review

test('A at 0, B at 120, B expires at 200: A\'s one retry at 300, counting A alone; three lines in all', async (t) => {
  for (const [what, opens] of OPENERS) {
    await t.test(what, async (st) => {
      const w = world(st, { opens });
      await w.notice(s(0));
      await w.rounds(0, 120);
      await w.notice(s(120), { expires: s(200) });
      await w.rounds(120, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2), qa(300, 1)]);
    });
  }
});

test('A at 0 expires at 180, B at 120 fails or is uncertain: no retry at 300, and none later', async (t) => {
  for (const [how, answer] of [['B fails', () => false], ['B is uncertain', () => 'unknown']]) {
    await t.test(how, async (st) => {
      const w = world(st);
      await w.notice(s(0), { expires: s(180) });
      await w.rounds(0, 120);
      await w.notice(s(120));
      w.answer = answer;
      await w.round(s(120));
      w.answer = () => true;
      await w.rounds(130, 3600);
      assert.deepEqual(w.timeline(), [q(0, 1), q(120, 2)]);
    });
  }
});
