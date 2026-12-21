// Tests for issue 16.1, review of the queue wake (PR 39 review 6424391727):
// one bot at a time, its (message, chat) pairs reserved before the queue,
// and three outcomes of a queue call.
// Requirement: work/issue-16-codex/interface-round4.md "R5 changed: one bot
//   at a time, its pairs reserved before the queue": for each bot, right
//   before its queue, one selection transaction takes its current untried
//   wake-on notices (none: skipped), the chat bound now (none: no wake),
//   honours the hold, counts attempts, reserves the pairs of every current
//   unread notice in that chat, sets the hold; N = those notices, never 0.
//   true: pairs and hold stay. Definite failures (false / throws) while still
//   holding the lease: only this attempt's new pairs are released, its hold
//   cleared, one log line. Lost lease (issue 96, before or during queue):
//   nothing more is written, claims and hold stay intact, one log line, and
//   the round stops. 'unknown': claims and hold stay, one log line, result
//   unknown: true.
// Review: work/pr39-queue-review/review.md, the two must-fix points and the
//   timeout point.
// Spec: design.md normative rules under the wake table (claim once per chat;
//   keep the claim when delivery is uncertain); specs/message-delivery/spec.md
//   "Bots are told by a fixed hint".
//
// Issue 43 (work/issue-43-chat-identity/interface.md "scripts/waker.js"):
// the same, per receiving chat: chats hold an identity (core setChat, as
// whoami leaves it) in place of a binding; attempts, claims and holds are per
// chat; inbox reads per chat.
//
// The queue is a stand-in. pausedQueue() holds its first call until the test
// releases it, so the test can act while that queue call is outstanding.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, wakeHold } from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { markRead, readInbox, attemptCount } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE, HOUR } from '../../core/helpers/messages.js';
import { codexStore, transcript, hookInput, hintObject, setIdentity, unreadLine } from './helpers.js';

const NOW = T0 + 5 * MINUTE;

function world(t) {
  const s = scratch(t, 'issue16-reserve-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  // `chat` takes bot/home, as a whoami from it does.
  const bind = (chat, bot) => setIdentity(ctx.store, chat, bot);
  const hint = (chat, now = NOW) => hintFor({ input: hookInput({ session: chat, transcriptPath: desktop }), env: {}, home, now });
  return { s, home, ctx, desktop, bind, hint };
}

// A queue whose first call waits until release(answer); later calls answer
// `later` at once. `started` resolves when the first call has begun.
function pausedQueue({ later = true } = {}) {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const queue = async (chat, message) => {
    calls.push([chat, message]);
    if (calls.length === 1) {
      entered();
      return gate;
    }
    return later;
  };
  return { calls, queue, started, release: (answer = true) => release(answer) };
}

const botOf = (message) => /^agent-msg: \d+ unread for ([a-z0-9-]+)/.exec(message)?.[1];

// ------------------------------------------------------------ one bot at a time (must-fix 1)

// Issue 43: a pair moves (set once per chat, so a move is another chat
// taking it); the chat that lost it is not woken for it.
test('R5 a chat whose pair moved to another chat while an earlier queue runs is not woken for it', async (t) => {
  const w = world(t);
  await w.bind('chat-a', 'alpha');
  await w.bind('chat-z', 'zeta');
  await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true },
    { n: 2, toBot: 'zeta', wake: true },
  ]);
  const q = pausedQueue();
  const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: () => {} });
  await q.started;
  const first = botOf(q.calls[0][1]);
  const [second, secondChat] = first === 'alpha' ? ['zeta', 'chat-z'] : ['alpha', 'chat-a'];

  // While the first queue is outstanding, a new chat takes the second bot's home.
  const moved = await setIdentity(w.ctx.store, 'chat-new', second);
  assert.equal(moved.moved, secondChat, 'set-up: the pair moved');
  q.release(true);
  const result = await round;

  assert.ok(!q.calls.some(([chat]) => chat === secondChat), `nothing queued to ${secondChat}: ${JSON.stringify(q.calls.map(([c]) => c))}`);
  assert.ok(!result.some((r) => r.chat === secondChat), JSON.stringify(result));
});

test('R5 a bot whose only wake-on notice was read while an earlier queue ran is not woken, and never "0 unread"', async (t) => {
  const w = world(t);
  await w.bind('chat-a', 'alpha');
  await w.bind('chat-z', 'zeta');
  // Each bot: one wake-on notice, and one wake-off notice that stays unread
  // (a positive count by itself).
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true },
    { n: 2, toBot: 'alpha', wake: false },
    { n: 3, toBot: 'zeta', wake: true },
    { n: 4, toBot: 'zeta', wake: false },
  ]);
  const wakeOn = { alpha: made[0].id, zeta: made[2].id };
  const q = pausedQueue();
  const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: () => {} });
  await q.started;
  const first = botOf(q.calls[0][1]);
  const second = first === 'alpha' ? 'zeta' : 'alpha';
  // The second bot's wake-on notice is read; its wake-off notice stays unread.
  assert.equal(markRead(w.ctx.store, [wakeOn[second]]), 1, 'set-up: read');
  q.release(true);
  const result = await round;

  assert.deepEqual(q.calls.map(([, message]) => botOf(message)), [first], `${second} is not woken`);
  assert.deepEqual(result.map((r) => r.bot), [first]);
  for (const [, message] of q.calls) assert.ok(!/\b0 unread\b/.test(message), message);
});

test('R5 a bot whose wake-on notice expired while an earlier queue ran is not woken, beside an unread wake-off notice', async (t) => {
  const w = world(t);
  await w.bind('chat-a', 'alpha');
  await w.bind('chat-z', 'zeta');
  // For both bots: a wake-on notice that expires at T0 + HOUR and a wake-off
  // notice that lives on. The clock jumps past T0 + HOUR while the first
  // bot's queue is outstanding, so the second bot's selection sees only its
  // wake-off notice.
  await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, expires: T0 + HOUR },
    { n: 2, toBot: 'alpha', wake: false, expires: T0 + 2 * HOUR },
    { n: 3, toBot: 'zeta', wake: true, expires: T0 + HOUR },
    { n: 4, toBot: 'zeta', wake: false, expires: T0 + 2 * HOUR },
  ]);
  let time = NOW;
  const q = pausedQueue();
  const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, clock: () => time, log: () => {} });
  await q.started;
  const first = botOf(q.calls[0][1]);
  time = T0 + HOUR + 1;
  q.release(true);
  const result = await round;

  assert.deepEqual(q.calls.map(([, message]) => botOf(message)), [first], 'the second bot is not woken');
  assert.deepEqual(result.map((r) => r.bot), [first]);
  for (const [, message] of q.calls) assert.ok(!/\b0 unread\b/.test(message), message);
});

test('R5 a bot skipped because its notice was read meanwhile sets no hold: its next wake-on notice wakes at once', async (t) => {
  const w = world(t);
  await w.bind('chat-a', 'alpha');
  await w.bind('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true },
    { n: 2, toBot: 'zeta', wake: true },
  ]);
  const q = pausedQueue();
  const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, holdMs: 600_000, log: () => {} });
  await q.started;
  const first = botOf(q.calls[0][1]);
  const second = first === 'alpha' ? 'zeta' : 'alpha';
  const secondId = made[second === 'alpha' ? 0 : 1].id;
  assert.equal(markRead(w.ctx.store, [secondId]), 1);
  q.release(true);
  await round;

  await w.ctx.seed([{ n: 3, toBot: second, wake: true }], { now: NOW + 1000 });
  const next = await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async () => true, now: NOW + 2000, holdMs: 600_000, log: () => {} });
  assert.deepEqual(next.map((r) => r.bot), [second], `${second} has no hold left from the skipped round`);
});

// ------------------------------------------------------------ the pairs reserved before the queue (must-fix 2)

test('R5 a prompt in the chat while its queue runs gives no hint for the reserved notices', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true }]);
  const q = pausedQueue();
  const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: () => {} });
  await q.started;
  assert.equal(w.hint('chat-1', NOW + 100), '', 'no hint during the queue');
  q.release(true);
  assert.deepEqual(await round, [{ bot: 'kb', chat: 'chat-1', ok: true }]);
  assert.equal(w.hint('chat-1', NOW + 200), '', 'nor after it');
});

test('R5 a notice that arrives while the queue runs is not claimed by that wake: the next prompt hints it', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true }]);
  const q = pausedQueue();
  const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: () => {} });
  await q.started;
  assert.ok(q.calls[0][1].startsWith(unreadLine(1, 'kb')), q.calls[0][1]);
  await w.ctx.seed([{ n: 2, toBot: 'kb', wake: true }], { now: NOW + 100 });
  q.release(true);
  assert.deepEqual(await round, [{ bot: 'kb', chat: 'chat-1', ok: true }]);
  const hint = w.hint('chat-1', NOW + 200);
  assert.notEqual(hint, '', 'the new notice is hinted, not claimed by the wake');
  // N counts every unread notice of kb (as the prompt hint does).
  assert.deepEqual(JSON.parse(hint), hintObject(unreadLine(2, 'kb')));
});

test('R5 a failed queue after an earlier hint: the new notice is released for the hint, the hold is cleared', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true }]);
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject(unreadLine(1, 'kb')), 'set-up: notice 1 hinted in chat-1');
  await w.ctx.seed([{ n: 2, toBot: 'kb', wake: true }], { now: NOW });
  const logged = [];
  const calls = [];
  const result = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease, queue: async (chat, message) => { calls.push([chat, message]); return false; }, now: NOW + 1000, holdMs: 600_000,
    log: (...a) => logged.push(a),
  });
  assert.deepEqual(result, [{ bot: 'kb', chat: 'chat-1', ok: false }]);
  assert.equal(calls.length, 1);
  assert.equal(logged.length, 1, 'one log line');
  // Notice 2's claim was released: the next prompt hints (N counts both unread).
  assert.deepEqual(JSON.parse(w.hint('chat-1', NOW + 2000)), hintObject(unreadLine(2, 'kb')));
  // The hold was cleared: a fresh wake-on notice wakes at once.
  await w.ctx.seed([{ n: 3, toBot: 'kb', wake: true }], { now: NOW + 3000 });
  const next = await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async () => true, now: NOW + 4000, holdMs: 600_000, log: () => {} });
  assert.deepEqual(next, [{ bot: 'kb', chat: 'chat-1', ok: true }]);
});

test('R5 a failed queue keeps the earlier hint of a notice: it is not hinted a second time', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true }]);
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject(unreadLine(1, 'kb')), 'set-up: notice 1 hinted in chat-1');
  const [second] = await w.ctx.seed([{ n: 2, toBot: 'kb', wake: true }], { now: NOW });
  const result = await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async () => false, now: NOW + 1000, log: () => {} });
  assert.deepEqual(result, [{ bot: 'kb', chat: 'chat-1', ok: false }]);
  // With notice 2 read, only notice 1 is unread: it was hinted before and stays announced.
  assert.equal(markRead(w.ctx.store, [second.id]), 1);
  assert.equal(w.hint('chat-1', NOW + 2000), '', 'notice 1 is not hinted again');
});

test('R5 a queue that throws counts as a definite failure: the claim is released for the hint', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true }]);
  const logged = [];
  const result = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease, queue: async () => { throw new Error('spawn failed'); }, now: NOW, log: (...a) => logged.push(a),
  });
  assert.deepEqual(result, [{ bot: 'kb', chat: 'chat-1', ok: false }]);
  assert.equal(logged.length, 1);
  assert.deepEqual(JSON.parse(w.hint('chat-1', NOW + 1000)), hintObject(unreadLine(1, 'kb')));
});

// ------------------------------------------------------------ an unknown outcome (timeout)

test("R5 a queue that answers 'unknown' keeps the claim and the hold: no hint in that chat, the notice stays for inbox", async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'the body of notice 1' }]);
  const logged = [];
  const result = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease, queue: async () => 'unknown', now: NOW, holdMs: 600_000, log: (...a) => logged.push(a),
  });
  assert.deepEqual(result, [{ bot: 'kb', chat: 'chat-1', ok: false, unknown: true }]);
  assert.equal(logged.length, 1, 'one log line');
  assert.ok(!logged[0].join(' ').includes('the body of notice 1'), 'no notice text in the log');

  assert.equal(w.hint('chat-1', NOW + 1000), '', 'the claim is kept: no hint in chat-1');

  // The hold is kept too: a new wake-on notice is not woken yet.
  await w.ctx.seed([{ n: 2, toBot: 'kb', wake: true }], { now: NOW + 2000 });
  const calls = [];
  assert.deepEqual(
    await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async (...a) => { calls.push(a); return true; }, now: NOW + 3000, holdMs: 600_000, log: () => {} }),
    [],
  );
  assert.deepEqual(calls, []);

  // Still unread: inbox returns it.
  const read = readInbox(w.ctx.store, { chat: 'chat-1', now: NOW + 4000 });
  assert.deepEqual(read.map((x) => x.body), ['the body of notice 1', 'notice 2 body']);
});

test("R5 an 'unknown' notice is not queued again after the hold", async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true }]);
  const holdMs = 60_000;
  assert.deepEqual(
    await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async () => 'unknown', now: NOW, holdMs, log: () => {} }),
    [{ bot: 'kb', chat: 'chat-1', ok: false, unknown: true }],
  );
  const calls = [];
  assert.deepEqual(
    await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async (...a) => { calls.push(a); return true; }, now: NOW + holdMs, holdMs, log: () => {} }),
    [],
  );
  assert.deepEqual(calls, []);
});


// ------------------------------------------------------------ no wake leaves nothing reserved (step 5)

// interface-round4.md step 5: "If no notice of step 1 was newly inserted (all
// were hinted in that chat already), no wake, and nothing else changes." So a
// wake-off notice that the round would have reserved beside it is still free
// for the next prompt in that chat.
test('R5 a round with no wake, because its wake-on notice was hinted already, leaves the other notices free for the hint', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true }]);
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject(unreadLine(1, 'kb')), 'set-up: the wake-on notice hinted in chat-1');
  await w.ctx.seed([{ n: 2, toBot: 'kb', wake: false }], { now: NOW });

  const calls = [];
  const result = await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async (...a) => { calls.push(a); return true; }, now: NOW + 1000, log: () => {} });
  assert.deepEqual(calls, [], 'no wake: the wake-on notice was hinted in chat-1 already');
  assert.ok(!result.some((r) => r.ok), JSON.stringify(result));

  const hint = w.hint('chat-1', NOW + 2000);
  assert.notEqual(hint, '', 'the wake-off notice is not left reserved for chat-1');
  assert.deepEqual(JSON.parse(hint), hintObject(unreadLine(2, 'kb')));
});

// ------------------------------------------------------------ lease lost after the selection (lease.check before queue)

// Issue 96 (38.1): when lease.check() returns false right after the selection
// commit and before calling queue(...), even if commits would otherwise
// succeed, the round MUST NOT release claims or hold, MUST write nothing
// further to store.db, MUST NOT call queue(...), MUST process no further
// chats, MUST log one line naming the lost lease (no notice body text), and
// MUST resolve with tried so far ([]).
test('38.1 lease.check() false after the selection commit and before queue: nothing queued, nothing written (claims and hold stay), no further chat, one log line, resolves []', async (t) => {
  const w = world(t);
  await w.bind('chat-a', 'alpha');
  await w.bind('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const pairs = [[made[0].id, 'chat-a'], [made[1].id, 'chat-z']];
  const tried = () => pairs.filter(([id, chat]) => attemptCount(w.ctx.store, { messageId: id, chat, channel: 'queue' }) > 0);
  const snap = () => {
    const all = (sql) => w.ctx.store.db.prepare(sql).all().map((row) => ({ ...row }));
    return {
      announced: all('SELECT message_id, chat_id FROM announced ORDER BY chat_id, message_id'),
      attempts: all('SELECT message_id, chat_id, channel, count FROM attempts ORDER BY chat_id, message_id, channel'),
      state: all('SELECT key, value FROM state ORDER BY key'),
      messages: all('SELECT message_id, state FROM messages ORDER BY message_id'),
      chats: all('SELECT chat_id, bot, name FROM chats ORDER BY chat_id'),
      totalChanges: Number(w.ctx.store.db.prepare('SELECT total_changes() AS n').get().n),
    };
  };
  const real = w.ctx.lease;
  let afterSelection = null;
  let checksAfterSelection = 0;
  const lease = new Proxy(real, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          const out = target.commit(fn);
          if (!afterSelection && tried().length > 0) afterSelection = snap();
          return out;
        };
      }
      if (prop === 'check') {
        return () => {
          if (tried().length > 0) {
            checksAfterSelection += 1;
            return false;
          }
          return target.check();
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const calls = [];
  const logged = [];
  const result = await wakeDue(w.ctx.store, {
    lease, queue: async (...a) => { calls.push(a); return true; }, now: NOW,
    log: (...a) => logged.push(a.join(' ')),
  });
  assert.ok(afterSelection, 'set-up: the selection commit went through');
  assert.ok(checksAfterSelection > 0, 'set-up: check() was asked after the selection');
  assert.deepEqual(calls, [], 'nothing queued');
  assert.deepEqual(result, [], 'resolves with nothing tried');
  assert.deepEqual(snap(), afterSelection, 'nothing written after the selection commit');
  assert.equal(tried().length, 1, 'no further chat processed');
  const [[, selectedChat]] = tried();
  assert.notEqual(wakeHold(w.ctx.store, selectedChat), null, 'the hold stays');
  assert.equal(w.hint(selectedChat, NOW + 1000), '', 'the reserved claim stays: no hint');
  assert.equal(logged.length, 1, `exactly one log line: ${JSON.stringify(logged)}`);
  assert.ok(!logged[0].trim().includes('\n'), `single line with no newline inside: ${JSON.stringify(logged[0])}`);
  // Whole word "lease" + loss word so unrelated phrases like "claims not released" do not pass.
  assert.match(logged[0], /\blease\b/i, `the one log line names the lease (whole word): ${JSON.stringify(logged[0])}`);
  assert.match(logged[0], /\b(lost|loss|replaced|taken over)\b/i, `the one log line says the lease was lost: ${JSON.stringify(logged[0])}`);
  assert.ok(!logged[0].includes('the alpha secret body'), `no notice body text in the log: ${JSON.stringify(logged[0])}`);
  assert.ok(!logged[0].includes('the zeta secret body'), `no notice body text in the log: ${JSON.stringify(logged[0])}`);
});
