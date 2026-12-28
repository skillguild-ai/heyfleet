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
// join goes") a notice that comes in those 5 minutes gets its own line at once,
// behind the first, and the two lines share one retry, due 5 minutes after the
// later line (its start, or its queueing or opening); until then it waited for
// the retry and was announced in it.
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

// Since the maintainer's promise of 2026-12-28 ("never later because other
// notices came") each first line keeps its own retry: A's at 5, B's at 7.
// Until then the two shared one retry, 5 minutes after the later line.
test('a notice that came in the 5 minutes gets its line at once, behind the first, counting both; each line has its own retry, A\'s at 5 and B\'s at 7; no third line', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(at(0));
  await w.round(at(0));
  await w.rounds(1, 1);
  await w.notice(at(2));
  assert.deepEqual(brief(await w.round(at(2))), WOKEN, 'B\'s line at once');
  assert.deepEqual(w.timeline(), [q(0, 1), q(2 * MIN, 2)], 'counting both');
  assert.equal(w.prompt(at(2) + SECOND, 'hello'), '', 'B was announced in its line: no hint');
  await w.rounds(3, 4);
  assert.deepEqual(await w.round(at(5) - 1), [], 'no retry before 5');
  assert.deepEqual(brief(await w.round(at(5))), WOKEN, 'A\'s own retry at 5');
  assert.deepEqual(w.timeline(), [q(0, 1), q(2 * MIN, 2), qa(5 * MIN, 2)], 'A\'s retry counts both unread');
  await w.rounds(6, 6);
  assert.deepEqual(await w.round(at(7) - 1), [], 'B\'s retry not before 7');
  assert.deepEqual(brief(await w.round(at(7))), WOKEN, 'B\'s own retry at 7');
  assert.deepEqual(w.timeline(), [q(0, 1), q(2 * MIN, 2), qa(5 * MIN, 2), qa(7 * MIN, 2)]);
  await w.rounds(8, 119);
  assert.deepEqual(w.timeline(), [q(0, 1), q(2 * MIN, 2), qa(5 * MIN, 2), qa(7 * MIN, 2)], 'no third line for A or B');
});

// Since 2026-12-28 each first line keeps its own retry (see above): A's at 5,
// B's at 7. Until then A and B shared one retry at 7.
test('A at 0, B at 2 at once, A\'s retry at 5 and B\'s at 7, C at 21 and its retry at 26, each with the count 3 at the end; A and B cause nothing after 7', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(at(0));
  await w.rounds(0, 1);
  await w.notice(at(2));
  await w.rounds(2, 20);
  await w.notice(at(21));
  await w.rounds(21, 119);
  assert.deepEqual(w.timeline(), [q(0, 1), q(2 * MIN, 2), qa(5 * MIN, 2), qa(7 * MIN, 2), q(21 * MIN, 3), qa(26 * MIN, 3)]);
});

// ============================================================ the notices of the first line are gone

// Since the maintainer's rule of 2026-12-28 ("the join goes") B gets its line
// at 2; until then B waited for minute 5 and had its own first line there.
// Since the same day B's line has its own retry, at 7, which counts B alone;
// A's line keeps no notice once A expired, so it gives no retry at 5.
test('A expired before minute 5 without a read: no retry at 5, B, which came at minute 2, gets its line at 2, and B\'s own retry at 7 counts B alone', async (t) => {
  const w = world(t, { opens: false });
  await w.notice(at(0), { expires: at(4) });
  await w.round(at(0));
  await w.rounds(1, 1);
  await w.notice(at(2));
  await w.rounds(2, 30);
  assert.deepEqual(w.timeline(), [q(0, 1), q(2 * MIN, 2), qa(7 * MIN, 1)]);
});

// Since the maintainer's rule of 2026-12-28 ("the join goes") B gets its line
// at 2; until then B waited for minute 5 and had its own first line there,
// with a retry at 10. Since the same day the first chat's retry at 7 is B's
// own line's, and counts B alone: A no longer routes there.
test('A now routes to a second chat before minute 5, without a read: B\'s line at 2, B\'s own retry at 7 in the first chat counts B alone, and the second chat gets its own first line and retry', async (t) => {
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
    q(2 * MIN, 2, CHAT, 'main'),
    q(3 * MIN, 1, OTHER, 'kx'),
    qa(7 * MIN, 1, CHAT, 'main'),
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

// Spec scenario "A read while a Codex line waits". Until the maintainer's
// rule of 2026-12-28 ("no reminder waits") the waiting line kept B back until
// it started or counted as lost; now B gets its line in the next round,
// behind the waiting one.
test('a read while the line still waits cancels the retry, and a new notice gets its line at once, behind the waiting one', async (t) => {
  const w = world(t);
  await w.notice(at(0));
  await w.round(at(0));
  const out = await w.read(at(2));
  assert.equal(out.notices.length, 1, 'set-up: the notice is read');
  await w.round(at(2));
  await w.notice(at(3));
  await w.rounds(3, 59);
  assert.deepEqual(w.timeline(), [q(0, 1), q(3 * MIN, 1), qa(8 * MIN, 1)], 'no retry of A; B\'s line at 3, and its own retry at 8');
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

test('a read during the queue is not undone when the queue then ends well: without an opener a later notice is queued at once', async (t) => {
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
  assert.deepEqual(w.timeline(), [q(0, 1), q(1 * MIN, 1), qa(6 * MIN, 1)], 'the later notice has a first line of its own and its own retry');
});

// ============================================================ outcomes of the first line

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") B waited
// for a hold of 15 minutes here; now B gets its line in the next round.
test('no retry after a first line whose outcome is uncertain (a time limit, or a stop during the queue); a new notice gets its line in the next round', async (t) => {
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
      assert.deepEqual(w.timeline(), [q(0, 1), q(2 * MIN, 2), qa(7 * MIN, 2)], 'B queues a first line at 2, behind the uncertain one, with its own retry');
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

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") a hold of
// 15 minutes followed the uncertain retry; now a new notice gets its line in
// the next round.
test('a retry whose outcome is uncertain (a time limit, or a stop): one line with every notice of the retry, no further attempt, no hint of its own, and no hold from it', async (t) => {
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
      assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 2), q(6 * MIN, 3), qa(11 * MIN, 3)], 'the new notice at once, behind the retry, and its own retry');
    });
  }
});

// Since 2026-12-28 (the design of the round's launch): a round stopped before
// its line was launched sent nothing, and the mailroom that takes over undoes
// it. Its first round then wakes again: A's retry, which was not used, and B's
// first announcement, in one line at 6; B's own retry follows at 11. Each
// notice still causes two lines at most. Until then the round stopped before
// the queue counted as used, and nothing more came. A round lost while its
// line was queued may have sent it: no line follows from either mailroom.
test('a retry stopped by a lost lease, before or while it is queued: one line with every notice of the retry, and no third line from either mailroom', async (t) => {
  const cases = [
    ['before the queue', 'lost-before', (w) => ({ lease: watchLease(w.ctx.lease, { check: () => false }) }), [qa(6 * MIN, 2), qa(11 * MIN, 2)]],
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

// Spec scenario "The line of a retry". Until the maintainer's rule of
// 2026-12-28 ("no reminder waits") a new notice waited here until the
// retry's line counted as lost, or for 15 minutes after its start; now it
// gets its line in the next round, behind the retry's line.
test('the line of a retry that never starts: no further line for those notices; a new notice is queued at once, behind it', async (t) => {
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
      assert.deepEqual(w.timeline(), [q(0, 1), qa(5 * MIN, 1), q(6 * MIN, 2), qa(11 * MIN, 2)], 'the new notice at 6, and its own retry at 11; nothing more for A');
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
