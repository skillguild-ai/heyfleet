// Tests of the one retry of a Codex line that nobody read
// (plugins/codex/scripts/waker.js wakeDue, promptSeen, inboxRead, openWaiting;
// the prompt hook hint.js hintFor; the read of the tool server's inbox through
// core/tools.js).
//
// Requirement: openspec/changes/announce-an-unread-wake-again, harness-plugins
// "A wake that nobody read is retried once" and the changed sentences of
// "Codex plugin in the Codex app" and "A Codex chat that is not loaded is woken
// too" (agreed by the maintainer on 2026-12-28). In short: a first line that
// went out is queued once more 5 minutes after it started a turn, or, when no
// start was seen, 5 minutes after it was queued or its chat was opened for it,
// whichever is later, when no read of the chat followed and one of its notices
// is still unread and routed there. The retry counts all unread notices;
// nothing causes a third line. Since the maintainer's rule of 2026-12-28 ("the
// join goes") a notice that comes in those 5 minutes is not kept for the
// retry, and the notices of a chat share one retry, due 5 minutes after the
// earliest first line that owes one. Since the maintainer's yes of the same
// day, at most one line of ours waits in a chat's queue: a line waits while it
// is queued (well or uncertain), not seen starting, not lost, and less than 5
// minutes past its queueing or its chat's opening for it. While one waits, no
// other line is queued there, also not the retry's: a new notice is announced
// by the waiting line and owes its retry from it, and a retry that falls due
// goes in the first round after that line started or stopped waiting. Before
// that yes, the new notice got a line of its own at once, behind the waiting
// one.
//
// Written from the requirement and the public interface only, before the code
// (2026-12-28). No test waits on real time: every round is one wakeDue or
// openWaiting call at a `now` the test gives, and every event (a start, a
// read, a takeover, a stop) is made by the test at a known point. The 5
// minutes, the 15 minutes and the hour are written out here and never read
// from the code. The rows of the retry are not looked at: only what is
// queued, hinted, stopped and logged.
//
// Notices are stored through receiveBatch in a real store under <repo>/.tmp.
// The queue and the opener are stand-ins; no program runs. The read is the
// real inbox tool with the hold callback that the Codex tool server passes
// (plugins/codex/scripts/server.js: inboxRead), here given the test's clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, inboxRead, openWaiting } from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { createTools } from '../../../core/tools.js';
import { setChat } from '../../../core/chats.js';
import { recordAttempt } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { A, T0, SECOND, MINUTE, HOUR, DAY } from '../../core/helpers/messages.js';
import { codexStore, transcript, hookInput, hintObject, unreadLine } from './helpers.js';
import { intruderOn, watchLease, claimedIds } from '../copilot/waker-helpers.js';

const CHAT = '019b3a51-0c0d-7e21-9a01-0a1b2c3d4e60'; // chat ids as the app gives them
const OTHER = '019b3a52-2e00-7abc-8def-223344556677';
const START = T0 + 10 * MINUTE; // minute 0 of each timeline
const at = (minutes) => START + minutes * MINUTE;
const AGAIN = 5 * MINUTE; // the retry is due this long after its start
const HOLD = 15 * MINUTE; // the hold after a start, until 2026-12-28 ("no reminder waits"): rounds run past it
const LOST = HOUR; // a line that never starts counts as lost
const GIVEN = 30 * SECOND; // a line waits this long before its chat is opened
const EXPIRES = at(120); // the notices' expiry, unless a test gives another

// The fixed line, written out here.
const line = (n, bot = 'kq') =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;

// What a round gave, by the fields that a first line gives today; a retry may
// add others.
const brief = (result) => result.map(({ bot, chat, ok, unknown }) => ({ bot, chat, ok, ...(unknown ? { unknown } : {}) }));
const WOKEN = [{ bot: 'kq', chat: CHAT, ok: true }];

function assertStopped(out, what = 'the prompt is stopped') {
  assert.notEqual(out, '', what);
  assert.equal(JSON.parse(out).decision, 'block', what);
}

// CHAT holds kq/home (or `name`). queue is a stand-in that records
// { at, chat, line } and answers w.answer(chat, line, options), true unless the
// test sets it. With opens (the default), a line waits until its start is seen,
// as with the app's opener.
function world(t, { opens = true, name = 'kq' } = {}) {
  const s = scratch(t, 'wake-again-codex-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const { store } = ctx;
  const desktop = transcript(s.dir, 'Codex Desktop');
  const w = { s, home, ctx, store, queued: [], logs: [], opened: [], now: START, answer: () => true };
  w.log = (text, detail) => w.logs.push({ text, detail });
  w.queueAs = () => async (chat, text, options) => {
    w.queued.push({ at: w.now, chat, line: text });
    return w.answer(chat, text, options);
  };
  w.queue = w.queueAs();
  // One round of the waker at `when`.
  w.round = (when, options = {}) => {
    w.now = when;
    return wakeDue(store, { lease: ctx.lease, queue: w.queue, now: when, log: w.log, opens, ...options });
  };
  // One round each minute from `from` to `to`, both included.
  w.rounds = async (from, to, options = {}) => {
    for (let m = from; m <= to; m += 1) await w.round(at(m), options);
  };
  // One round of the opener at `when`: another app is in front, nobody types.
  const opener = {
    behind: async () => ({ app: 'com.apple.finder', askedAt: w.now }),
    open: async (chat) => {
      w.opened.push({ at: w.now, chat });
      return true;
    },
  };
  w.open = (when) => {
    w.now = when;
    return openWaiting(store, { lease: ctx.lease, opener, now: when, log: w.log });
  };
  let n = 0;
  // A notice for kq (or as given), made and stored at `when`.
  w.notice = async (when, over = {}) => {
    n += 1;
    const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when });
    return made;
  };
  // The prompt hook of the chat, at `when`.
  w.prompt = (when, prompt, chat = CHAT) =>
    hintFor({ input: hookInput({ session: chat, transcriptPath: desktop, prompt }), env: {}, home, now: when });
  // The last line queued to the chat starts a turn there.
  w.start = (when, chat = CHAT) => w.prompt(when, w.queued.findLast((x) => x.chat === chat).line, chat);
  // The inbox tool of the Codex tool server. chat null: a call that came with
  // no ticket, because the plugin's hooks did not run.
  const tools = createTools({
    store,
    identity: A,
    address: 'owner/mac-a/codex',
    account: 'a-msg@example.com',
    clock: () => w.now,
    onInboxRead: (db, chat) => inboxRead(db, chat, { now: w.now }),
  });
  w.read = (when, chat = CHAT, args = {}) => {
    w.now = when;
    return tools.inbox(args, { chat: chat ?? undefined });
  };
  // The queued lines as [second, chat, line]: easy to compare.
  w.timeline = () => w.queued.map((x) => [(x.at - START) / SECOND, x.chat, x.line]);
  w.detailsOf = (kind) => w.logs.filter((x) => x.detail?.kind === kind).map((x) => x.detail);
  assert.equal(setChat(store, { chat: CHAT, bot: name, name: 'home', now: T0 - DAY }).status, 'set', `set-up: the chat takes ${name}/home`);
  return w;
}

const q = (seconds, n, chat = CHAT, bot = 'kq') => [seconds, chat, line(n, bot)];
// Since 2026-12-28 (the maintainer's decision) the retry's line in Codex is
// the fixed line with " Again." at the end, so that the prompt hook can tell
// it from a first line with the same count. A first line stays the fixed
// line. qa is a retry's line in the timelines below.
const qa = (seconds, n, chat = CHAT, bot = 'kq') => [seconds, chat, `${line(n, bot)} Again.`];
const MIN = 60; // seconds in a minute, for the timelines

// ============================================================ when the retry is due

// Spec scenario "A Codex line that started but was not read".
test('a first line that started a turn and that no read followed is queued once more 5 minutes after that start, not before', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  assert.deepEqual(brief(await w.round(at(0))), WOKEN, 'set-up: the first line');
  const started = at(0) + 9 * SECOND;
  assert.equal(w.start(started), '', 'set-up: the line starts, and is not stopped');
  await w.rounds(1, 5);
  assert.deepEqual(await w.round(started + AGAIN - 1), [], 'not a moment before 5 minutes after the start');
  assert.deepEqual(w.timeline(), [q(0, 1)]);
  assert.deepEqual(brief(await w.round(started + AGAIN)), WOKEN, 'the retry');
  assert.deepEqual(w.timeline(), [q(0, 1), qa(309, 1)], 'the same fixed line, with the count');
});

// Spec scenario "A Codex line that started without hooks".
test('a first line whose start was not seen and whose chat was not opened is queued once more 5 minutes after it was queued', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  await w.round(at(0));
  await w.rounds(1, 4);
  assert.deepEqual(await w.round(at(0) + AGAIN - 1), [], 'not a moment before');
  assert.deepEqual(brief(await w.round(at(0) + AGAIN)), WOKEN);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1)]);
});

test('a first line whose start was not seen and whose chat was opened for it later: the 5 minutes count from the opening', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  await w.round(at(0));
  const opened = at(0) + GIVEN;
  assert.equal(await w.open(opened), CHAT, 'set-up: the chat is opened for the line');
  assert.deepEqual(await w.round(at(0) + AGAIN), [], '5 minutes after the queueing are not enough');
  assert.deepEqual(await w.round(opened + AGAIN - 1), [], 'not a moment before 5 minutes after the opening');
  assert.deepEqual(brief(await w.round(opened + AGAIN)), WOKEN);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN + 30, 1)]);
});

test('without an opener the retry comes 5 minutes after the queueing too', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(at(0));
  await w.round(at(0));
  await w.rounds(1, 4);
  assert.deepEqual(await w.round(at(0) + AGAIN - 1), []);
  assert.deepEqual(brief(await w.round(at(0) + AGAIN)), WOKEN);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1)]);
});

// The prompt hook sees the line start while `codex queue` still runs: the
// stand-in queue runs the hook at 3 s and returns at 11 s. That start is no
// read, and the 5 minutes count from it. Since 2026-12-28 each event has its
// own time, read by the round from the injected clock: before, the round's
// time stood at 0 while the hook ran at 3, so the end of the queue was never
// later than the start.
test('the prompt hook seeing the line start before the queue ended does not cancel the retry: it comes 5 minutes after that start', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  const started = at(0) + 3 * SECOND;
  const ticking = { now: undefined, clock: () => w.now };
  w.answer = (chat, text) => {
    w.now = started;
    assert.equal(w.prompt(started, text), '', 'set-up: the line starts during the queue');
    w.now = at(0) + 11 * SECOND; // the queue command returns
    return true;
  };
  assert.deepEqual(brief(await w.round(at(0), ticking)), WOKEN);
  w.answer = () => true;
  assert.deepEqual(await w.round(at(0) + AGAIN, ticking), [], '5 minutes after the queueing are not enough');
  assert.deepEqual(await w.round(started + AGAIN - 1, ticking), []);
  assert.deepEqual(brief(await w.round(started + AGAIN, ticking)), WOKEN, '5 minutes after the start, not after the end of the queue');
  assert.deepEqual(w.timeline(), [q(0, 1), qa(303, 1)]);
});

// ============================================================ what the retry counts

// Spec scenario "A notice behind an unread wake": the notices of a chat share
// one retry, due 5 minutes after the earliest first line that owes one, A's,
// so at 5, and it counts for B too (2026-12-28). A's line, never seen
// starting, still waits at 2, so B is announced by it, with no line of its
// own (the maintainer's yes of 2026-12-28: one waiting line per chat). Before
// that yes B had a line of its own at 2, behind A's.
test('a notice that came in the 5 minutes while the first line waits gets no line of its own: it is announced by the waiting line; one retry at 5, for both; no third line', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(at(0));
  await w.round(at(0));
  await w.rounds(1, 1);
  await w.notice(at(2));
  assert.deepEqual(await w.round(at(2)), [], 'no line for B while A\'s line waits');
  assert.deepEqual(w.timeline(), [q(0, 1)], 'one line in the queue');
  assert.equal(w.prompt(at(2) + SECOND, 'hello'), '', 'B was announced by the waiting line: no hint');
  await w.rounds(3, 4);
  assert.deepEqual(await w.round(at(5) - 1), [], 'no retry before 5');
  assert.deepEqual(brief(await w.round(at(5))), WOKEN, 'the retry at 5');
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 2)], 'the retry counts both unread');
  await w.rounds(6, 119);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 2)], 'nothing at 7, and no third line for A or B');
});

// Spec scenario "Never a third wake for a notice", in Codex: A and B share
// the retry at 5 (2026-12-28; see above). B comes while A's line waits, so it
// has no line of its own; C comes after the retry's line stopped waiting, at
// 10, so it has one.
test('A at 0, B at 2 announced by A\'s waiting line, their retry at 5, C at 21 and its retry at 26, each with the count 3 at the end; A and B cause nothing after 5', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(at(0));
  await w.rounds(0, 1);
  await w.notice(at(2));
  await w.rounds(2, 20);
  await w.notice(at(21));
  await w.rounds(21, 119);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 2), q(21 * MIN, 3), qa(26 * MIN, 3)]);
});

// ============================================================ the notices of the first line are gone

// B comes at 2 while A's line waits, so B is announced by that line and owes
// its retry from it, at 5 (the maintainer's yes of 2026-12-28: one waiting
// line per chat). A expired at 4, so the retry at 5 is B's and counts B alone.
// Before that yes B had a line of its own at 2 and its retry at 7.
test('A expired before minute 5 without a read: B, which came at minute 2 while A\'s line waited, is announced by that line, and the retry at 5 counts B alone', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(at(0), { expires: at(4) });
  await w.round(at(0));
  await w.rounds(1, 1);
  await w.notice(at(2));
  await w.rounds(2, 30);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1)]);
});

// B comes at 2 while A's line waits in the first chat, so B is announced by
// that line and owes its retry from it, at 5 (the maintainer's yes of
// 2026-12-28: one waiting line per chat); that retry counts B alone, as A no
// longer routes there. Before that yes B had a line of its own at 2 and its
// retry at 7.
test('A now routes to a second chat before minute 5, without a read: B, announced by A\'s waiting line, gets the first chat\'s retry at 5, counting B alone, and the second chat gets its own first line and retry', async (t) => {
  const w = world(t, { opens: false, name: 'main' }); // main is the default fallback
  await w.notice(at(0), { toBot: 'kx' });
  await w.round(at(0));
  await w.rounds(1, 1);
  await w.notice(at(2), { toBot: 'main' });
  await w.rounds(2, 2);
  assert.equal(setChat(w.store, { chat: OTHER, bot: 'kx', name: 'home', now: at(3) - SECOND }).status, 'set', 'set-up: the second chat takes kx/home');
  await w.rounds(3, 30);
  assert.deepEqual(w.timeline(), [
    q(0, 1, CHAT, 'main'),
    q(3 * MIN, 1, OTHER, 'kx'),
    qa(5 * MIN, 1, CHAT, 'main'),
    qa(8 * MIN, 1, OTHER, 'kx'),
  ]);
});

test('a report of Heyfleet itself as the only message that woke the chat is retried as a notice is', async (t) => {
  const w = world(t, { opens: false });
  // The row as core/sent.js reportUnread writes it.
  w.store.db
    .prepare(
      `INSERT INTO messages (message_id, kind, to_bot, to_chat, body, created, expires, wake, state)
       VALUES (?, 'report', ?, ?, ?, ?, ?, 1, 'unread')`,
    )
    .run('report-0001', 'kq', '', 'Your notice to someone was not read within 30 minutes.', at(0), at(0) + DAY);
  await w.rounds(0, 30);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1)]);
});

// ============================================================ a read

test('a read after the line started cancels the retry, also a read of one of two notices or one refused for its id; a later notice is then queued at once', async (t) => {
  const cases = [
    ['the whole read', 1, {}],
    ['one of two notices read', 2, {}],
    ['a read refused for its id', 1, { id: 'zz' }],
  ];
  for (const [what, count, args] of cases) {
    await t.test(what, async (st) => {
      const w = world(st);
      for (let i = 0; i < count; i += 1) await w.notice(at(0));
      await w.round(at(0));
      w.start(at(0) + 9 * SECOND);
      const out = await w.read(at(2), CHAT, args);
      assert.notEqual(out.status, 'no-identity', 'set-up: the call is tied to the chat');
      await w.rounds(3, 10);
      assert.deepEqual(w.timeline(), [q(0, count)], 'no retry');
      await w.notice(at(11));
      await w.round(at(11));
      const left = args.id ? count + 1 : count; // a refused read reads nothing
      assert.deepEqual(w.timeline(), [q(0, count), q(11 * MIN, left)], 'the next notice is queued at once');
    });
  }
});

// Spec scenario "A refused call is no read".
test('an inbox call answered with "the hooks did not run" is no read: the retry still comes', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  await w.round(at(0));
  const out = await w.read(at(2), null);
  assert.equal(out.status, 'no-identity', 'set-up: answered without knowing the chat');
  assert.match(out.text, /hooks did not run/, 'set-up: the answer about the hooks');
  await w.rounds(3, 5);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1)]);
});

// Spec scenario "A read while a Codex line waits": no retry for A, and B,
// which comes while A's line still waits, is announced by that line with no
// line of its own and owes its retry from it, at 5 (the maintainer's yes of
// 2026-12-28: one waiting line per chat). Before that yes B had a line of its
// own at 3 and its retry at 8; before the rule "no reminder waits" of the same
// day the waiting line kept B back until it started or counted as lost.
test('a read while the line still waits cancels its retry; a new notice is announced by the waiting line and owes its retry from it', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  await w.round(at(0));
  const out = await w.read(at(2));
  assert.equal(out.notices.length, 1, 'set-up: the notice is read');
  await w.round(at(2));
  await w.notice(at(3));
  assert.deepEqual(await w.round(at(3)), [], 'no line for B while A\'s line waits');
  assert.equal(w.prompt(at(3) + SECOND, 'hello'), '', 'B was announced by the waiting line: no hint');
  await w.rounds(4, 59);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1)], 'no line for B at 3; one retry at 5, from A\'s line, counting B alone; nothing more');
});

// Spec scenario "A read during the queue": the stand-in queue makes the read
// before it answers true.
test('a read during the queue of the first line cancels its retry, also when the queue then ends well', async (t) => {
  for (const opens of [true, false]) {
    await t.test(opens ? 'with an opener' : 'without an opener', async (st) => {
      const w = world(st, { opens });
      await w.notice(at(0));
      let reads = 0;
      w.answer = async () => {
        if (reads === 0) {
          reads += 1;
          const out = await w.read(at(0));
          assert.equal(out.notices.length, 1, 'set-up: the read during the queue gives the notice');
        }
        return true;
      };
      assert.deepEqual(brief(await w.round(at(0))), WOKEN, 'set-up: the queue ended well');
      await w.rounds(1, 10);
      assert.deepEqual(w.timeline(), [q(0, 1)], 'no retry');
    });
  }
});

// The read during the queue is not undone, but A's line still waits after
// the queue, so the later notice is announced by it and owes its retry from it
// (the maintainer's yes of 2026-12-28: one waiting line per chat). Before that
// yes the later notice had a line of its own at 1 and its retry at 6.
test('a read during the queue is not undone when the queue then ends well: without an opener a later notice is announced by the waiting line, and the retry at 5 counts it alone', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(at(0));
  let reads = 0;
  w.answer = async () => {
    if (reads === 0) {
      reads += 1;
      await w.read(at(0));
    }
    return true;
  };
  await w.round(at(0));
  await w.notice(at(1));
  await w.rounds(1, 10);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1)], 'no line for the later notice while A\'s line waits; the retry at 5 counts it alone');
});

// ============================================================ outcomes of the first line

// An uncertain line counts as waiting too (the maintainer's yes of
// 2026-12-28: one waiting line per chat), so B at 2 is announced by it and
// owes its retry from it, at 5; A itself gets no retry, but the retry counts
// all unread. Before that yes B had a line of its own at 2 and its retry at
// 7; before the rule "no reminder waits" of the same day B waited for a hold
// of 15 minutes.
test('no retry of its own after a first line whose outcome is uncertain (a time limit, or a stop during the queue); a new notice while it waits is announced by it, and its retry at 5 counts both', async (t) => {
  const cases = [
    ['a time limit', () => async () => 'unknown'],
    ['a stop during the queue', (controller) => async () => {
      controller.abort();
      return 'unknown';
    }],
  ];
  for (const [what, make] of cases) {
    await t.test(what, async (st) => {
      const w = world(st, { opens: false });
      const controller = new AbortController();
      await w.notice(at(0));
      w.answer = make(controller);
      assert.deepEqual(brief(await w.round(at(0), { signal: controller.signal })), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }]);
      w.answer = () => true;
      await w.rounds(1, 1);
      assert.deepEqual(w.timeline(), [q(0, 1)], 'no retry');
      await w.notice(at(2));
      await w.rounds(2, 20);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 2)], 'no line for B while the uncertain line waits; B\'s retry at 5, from that line');
    });
  }
});

test('no retry after a first line whose lease was lost while it was queued, also by the mailroom that took over', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  w.answer = () => {
    w.ctx.lease.release();
    return true;
  };
  assert.deepEqual(await w.round(at(0)), [], 'set-up: the round stops');
  const { other, intruder } = intruderOn(w.s, w.ctx.file);
  assert.equal(intruder.tryAcquire(), true, 'set-up: another mailroom holds the lease');
  w.answer = () => true;
  for (let m = 1; m <= 30; m += 1) {
    w.now = at(m);
    await wakeDue(other, { lease: intruder, queue: w.queue, now: at(m), log: () => {}, opens: true });
  }
  assert.deepEqual(w.timeline(), [q(0, 1)]);
});

// ============================================================ the retry itself

test('the retry needs the lease: a mailroom without it queues nothing, and the retry comes once the lease is held again', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(at(0));
  await w.round(at(0));
  w.ctx.lease.release();
  assert.deepEqual(await w.round(at(5)), [], 'no lease');
  assert.equal(w.ctx.lease.tryAcquire(), true, 'set-up: the lease again');
  assert.deepEqual(brief(await w.round(at(6))), WOKEN);
  assert.deepEqual(w.timeline(), [q(0, 1), qa(6 * MIN, 1)]);
});

// A retry that does not go out is logged in one line, and the background
// process keeps that line for the next tool server with every notice of the
// retry: wakeDue gives log a second argument { kind, chat, messages }.
test('a retry that definitely failed: one line with every notice of the retry, B released for the hint, A not hinted, nothing tried a third time, and the hold ends', async (t) => {
  const w = world(t, { opens: false });
  const a = await w.notice(at(0));
  await w.round(at(0));
  const b = await w.notice(at(2));
  w.answer = () => false;
  w.logs.length = 0;
  assert.deepEqual(brief(await w.round(at(5))), [{ bot: 'kq', chat: CHAT, ok: false }]);
  assert.equal(w.logs.length, 1, 'one line');
  assert.ok(!w.logs[0].text.includes('\n'), 'on one line');
  // Which claims were released, before any hook runs: the hint below counts
  // all unread notices, so it cannot tell (2026-12-28).
  assert.deepEqual(claimedIds(w.store, CHAT), [a.id], 'B released, A kept');
  // Since 2026-12-28 the line says what is true: B was released for the hint
  // and A kept its claim (not-queued-some).
  const [detail] = w.detailsOf('not-queued-some');
  assert.equal(detail?.chat, CHAT, 'kept for the next tool server');
  assert.deepEqual([...detail.messages].sort(), [a.id, b.id].sort(), 'with every notice of the retry');
  w.answer = () => true;
  assert.deepEqual(await w.round(at(5) + SECOND), [], 'not tried a third time');
  assert.deepEqual(JSON.parse(w.prompt(at(6), 'hello')), hintObject(unreadLine(2, 'kq')), 'the next turn hints B');
  assert.equal(w.prompt(at(6) + SECOND, 'hello'), '', 'once');
  await w.notice(at(7));
  await w.round(at(7));
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 2), q(7 * MIN, 3)], 'the hold ended: a new notice is queued at once');
});

test('a retry that definitely failed and claimed no new notice is logged with its notices too', async (t) => {
  const w = world(t, { opens: false });
  const a = await w.notice(at(0));
  await w.round(at(0));
  w.answer = () => false;
  w.logs.length = 0;
  await w.round(at(5));
  assert.equal(w.logs.length, 1, 'one line');
  assert.deepEqual(claimedIds(w.store, CHAT), [a.id], 'A keeps its claim');
  // Since 2026-12-28 the line says what is true: nothing was released
  // (not-queued-held).
  const [detail] = w.detailsOf('not-queued-held');
  assert.deepEqual(detail?.messages, [a.id]);
  assert.equal(w.prompt(at(6), 'hello'), '', 'A keeps its claim: no hint of its own');
});

// The uncertain retry's line counts as waiting until 5 minutes after its
// queueing (the maintainer's yes of 2026-12-28: one waiting line per chat), so
// the new notice at 6 is announced by it and owes its retry from it, at 10.
// Before that yes the new notice had a line of its own at 6 and its retry at
// 11; before the rule "no reminder waits" of the same day a hold of 15
// minutes followed the uncertain retry.
test('a retry whose outcome is uncertain (a time limit, or a stop): one line with every notice of the retry, no further attempt, no hint of its own; a new notice while it waits is announced by it', async (t) => {
  const cases = [
    ['a time limit', () => async () => 'unknown'],
    ['a stop during the queue', (controller) => async () => {
      controller.abort();
      return 'unknown';
    }],
  ];
  for (const [what, make] of cases) {
    await t.test(what, async (st) => {
      const w = world(st, { opens: false });
      const a = await w.notice(at(0));
      await w.round(at(0));
      const b = await w.notice(at(2));
      const controller = new AbortController();
      w.answer = make(controller);
      w.logs.length = 0;
      assert.deepEqual(brief(await w.round(at(5), { signal: controller.signal })), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }]);
      assert.equal(w.logs.length, 1, 'one line');
      assert.deepEqual([...(w.detailsOf('unknown')[0]?.messages ?? [])].sort(), [a.id, b.id].sort(), 'with every notice of the retry');
      w.answer = () => true;
      assert.equal(w.prompt(at(5) + SECOND, 'hello'), '', 'no hint of its own');
      await w.rounds(5, 5);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 2)], 'nothing tried again');
      await w.notice(at(6));
      await w.rounds(6, 30);
      assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 2), qa(10 * MIN, 3)], 'no line for the new notice while the retry\'s line waits; its retry at 10, from that line; nothing more');
    });
  }
});

// The retry's use is recorded in the commit that selects it, before the queue
// (the change's spec), so a round stopped before the queue counts as used, and
// nothing more comes: B, first announced in that round, keeps its claim and
// attempt and gets no retry. A round lost while its line was queued may have
// sent it: no line follows from either mailroom. (On 2026-12-28 a launch step
// and a recovery that woke such a round again were built and taken back the
// same day, decision 15.)
test('a retry stopped by a lost lease, before or while it is queued: one line with every notice of the retry, and no third line from either mailroom', async (t) => {
  const cases = [
    ['before the queue', 'lost-before', (w) => ({ lease: watchLease(w.ctx.lease, { check: () => false }) }), []],
    ['while it is queued', 'lost-in-flight', (w) => {
      w.answer = () => {
        w.ctx.lease.release();
        return true;
      };
      return {};
    }, []],
  ];
  for (const [what, kind, make, after] of cases) {
    await t.test(what, async (st) => {
      const w = world(st, { opens: false });
      const a = await w.notice(at(0));
      await w.round(at(0));
      const b = await w.notice(at(2));
      w.logs.length = 0;
      assert.deepEqual(await w.round(at(5), make(w)), [], 'set-up: the round stops');
      assert.equal(w.logs.length, 1, 'one line');
      assert.deepEqual([...(w.detailsOf(kind)[0]?.messages ?? [])].sort(), [a.id, b.id].sort(), 'with every notice of the retry');
      w.answer = () => true;
      const queuedBefore = w.timeline().length;
      const { other, intruder } = intruderOn(w.s, w.ctx.file);
      w.ctx.lease.release();
      assert.equal(intruder.tryAcquire(), true, 'set-up: another mailroom holds the lease');
      for (let m = 6; m <= 40; m += 1) {
        w.now = at(m);
        await wakeDue(other, { lease: intruder, queue: w.queue, now: at(m), log: () => {}, opens: false });
      }
      assert.deepEqual(w.timeline().slice(queuedBefore), after, 'what the mailroom that took over queued');
      assert.deepEqual(w.timeline().slice(0, queuedBefore), what === 'before the queue' ? [q(0, 1)] : [q(0, 1), qa(5 * MIN, 2)], 'set-up: what went out before');
    });
  }
});

// ============================================================ the line of the retry

// Spec scenario "The line of a retry": the new notice at 6 is announced by
// the retry's line while it waits, and owes its retry from it: 5 minutes after
// its queueing at 5, or after its chat's opening at 5:30, so in the first
// round after, at 11 (the maintainer's yes of 2026-12-28: one waiting line per
// chat). Before that yes the new notice had a line of its own at 6 and its
// retry at 11; before the rule "no reminder waits" of the same day it waited
// until the retry's line counted as lost, or for 15 minutes after its start.
test('the line of a retry that never starts: no further line for those notices; a new notice is announced by it while it waits, and its retry comes once it waited 5 minutes', async (t) => {
  for (const opened of [false, true]) {
    await t.test(opened ? 'its chat was opened for it' : 'its chat was never opened', async (st) => {
      const w = world(st);
      await w.notice(at(0));
      await w.round(at(0));
      assert.deepEqual(brief(await w.round(at(5))), WOKEN, 'set-up: the retry');
      const since = opened ? at(5) + GIVEN : at(5);
      if (opened) assert.equal(await w.open(since), CHAT, 'set-up: the chat is opened for the retry');
      await w.notice(at(6));
      for (let m = 6; at(m) < since + LOST + 10 * MINUTE; m += 1) await w.round(at(m));
      assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1), qa((opened ? 11 : 10) * MIN, 2)], 'no line for the new notice while the retry\'s line waits; its retry at 10, or at 11 after the opening at 5:30; nothing more for A');
    });
  }
});

test('the line of a retry that started: a new notice gets its line at once, with no 15 minutes', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  await w.round(at(0));
  await w.round(at(5));
  const started = at(5) + 9 * SECOND;
  assert.equal(w.start(started), '', 'set-up: the retry\'s line starts');
  await w.notice(at(6));
  for (let m = 6; at(m) < started + HOLD + MINUTE; m += 1) await w.round(at(m));
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1), q(6 * MIN, 2), qa(11 * MIN, 2)], 'the new notice at 6, and its own retry at 11');
});

test('the line of a retry that started, and then a read: a later notice is queued at once', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  await w.round(at(0));
  await w.round(at(5));
  w.start(at(5) + 9 * SECOND);
  assert.equal((await w.read(at(6))).notices.length, 1, 'set-up: read');
  await w.notice(at(7));
  await w.round(at(7));
  assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1), q(7 * MIN, 1)]);
});

// The first line started late, after the retry was queued behind it (a turn of
// the user's ran long). The two lines start one after the other.
test('both lines start: the retry\'s line is stopped by the prompt hook when the chat read in between, and runs when a notice is still unread', async (t) => {
  await t.test('read in between', async (st) => {
    const w = world(st);
    await w.notice(at(0));
    await w.round(at(0));
    await w.round(at(5));
    assert.equal(w.timeline().length, 2, 'set-up: two lines wait');
    const [first, second] = w.queued.map((x) => x.line);
    assert.equal(w.prompt(at(5) + 30 * SECOND, first), '', 'the first line starts');
    await w.read(at(5) + 40 * SECOND);
    assertStopped(w.prompt(at(5) + 50 * SECOND, second), 'the retry\'s line, with nothing unread');
    await w.notice(at(6));
    await w.round(at(6));
    assert.deepEqual(w.timeline().at(-1), q(6 * MIN, 1), 'the next notice is queued at once');
  });
  await t.test('no read in between', async (st) => {
    const w = world(st);
    await w.notice(at(0));
    await w.round(at(0));
    await w.round(at(5));
    assert.equal(w.timeline().length, 2, 'set-up: two lines wait');
    const [first, second] = w.queued.map((x) => x.line);
    assert.equal(w.prompt(at(5) + 30 * SECOND, first), '');
    assert.equal(w.prompt(at(5) + 50 * SECOND, second), '', 'not stopped: a notice is unread');
    assert.equal((await w.read(at(6))).notices.length, 1, 'and it is read');
  });
});

// ============================================================ an older version's hold

test('a hold that an older version wrote repeats nothing, also one of a line that waits or whose chat was opened', async (t) => {
  const rows = [
    ['a line that started', { chat: CHAT, at: at(0) }],
    ['a line that waits', { chat: CHAT, at: at(0), waiting: true }],
    ['a line whose chat was opened', { chat: CHAT, at: at(0), waiting: true, opened: at(0) + GIVEN }],
  ];
  for (const [what, row] of rows) {
    await t.test(what, async (st) => {
      const w = world(st);
      const a = await w.notice(at(0));
      // What a version before this change left after a line that went out.
      recordAttempt(w.store, { messageId: a.id, chat: CHAT, channel: 'queue' });
      w.store.db.prepare('INSERT INTO announced (message_id, chat_id) VALUES (?, ?)').run(a.id, CHAT);
      w.store.setState(`codex-wake-chat:${CHAT}`, JSON.stringify(row));
      await w.rounds(1, 119);
      assert.deepEqual(w.timeline(), []);
    });
  }
});
