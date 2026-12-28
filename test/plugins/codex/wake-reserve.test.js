// Tests of the queue wake:
// one bot at a time, its (message, chat) pairs reserved before the queue,
// and three outcomes of a queue call.
// Requirement: one bot
//   at a time, its pairs reserved before the queue: for each bot, right
//   before its queue, one selection transaction takes its current untried
//   notices (none: skipped), the chat bound now (none: no wake),
//   honours the hold, counts attempts, reserves the pairs of every current
//   unread notice in that chat, sets the hold; N = those notices, never 0.
//   true: pairs and hold stay. Definite failures (false / throws) while still
//   holding the lease: only this attempt's new pairs are released, its hold
//   cleared, one log line. Lost lease (before or during queue):
//   nothing more is written, claims and hold stay intact, one log line, and
//   the round stops. 'unknown': claims and hold stay, one log line, result
//   unknown: true.
// Spec: docs/design.md normative rules under the wake table (claim once per chat;
//   keep the claim when delivery is uncertain); openspec/specs/message-delivery/spec.md
//   "Every notice wakes its chat" and "A chat is told by a fixed hint, as the wake
//   table says".
//
// Chat identity:
// the same, per receiving chat: chats hold an identity (core setChat, as
// whoami leaves it) in place of a binding; attempts, claims and holds are per
// chat; inbox reads per chat.
//
// The queue is a stand-in. pausedQueue() holds its first call until the test
// releases it, so the test can act while that queue call is outstanding.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue } from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { markRead, attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE, HOUR } from '../../core/helpers/messages.js';
import { codexStore, transcript, hookInput, hintObject, setIdentity, unreadLine } from './helpers.js';
import { intruderOn } from '../copilot/waker-helpers.js';
import { lines } from './wake-lines.js';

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

const botOf = (message) => /^heyfleet: \d+ unread for ([a-z0-9-]+)/.exec(message)?.[1];

// ------------------------------------------------------------ one bot at a time

// A pair moves (set once per chat, so a move is another chat
// taking it); the chat that lost it is not woken for it.
test('a chat whose pair moved to another chat while an earlier queue runs is not woken for it', async (t) => {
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

for (const [what, change] of [
  ['read', (w, ids) => assert.equal(markRead(w.ctx.store, ids), 2, 'set-up: read')],
  ['gone by expiry', (w, ids, clock) => clock.set(T0 + HOUR)],
]) {
  test(`a bot whose notices were all ${what} while an earlier queue ran is not woken, and never "0 unread"`, async (t) => {
    const w = world(t);
    await w.bind('chat-a', 'alpha');
    await w.bind('chat-z', 'zeta');
    const made = await w.ctx.seed([
      { n: 1, toBot: 'alpha', wake: true, expires: T0 + HOUR },
      { n: 2, toBot: 'alpha', wake: false, expires: T0 + HOUR },
      { n: 3, toBot: 'zeta', wake: true, expires: T0 + HOUR },
      { n: 4, toBot: 'zeta', wake: false, expires: T0 + HOUR },
    ]);
    const ids = { alpha: [made[0].id, made[1].id], zeta: [made[2].id, made[3].id] };
    let time = NOW;
    const q = pausedQueue();
    const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, clock: () => time, log: () => {} });
    await q.started;
    const first = botOf(q.calls[0][1]);
    const second = first === 'alpha' ? 'zeta' : 'alpha';
    change(w, ids[second], { set: (at) => { time = at; } });
    q.release(true);
    const result = await round;

    assert.deepEqual(q.calls.map(([, message]) => botOf(message)), [first], `${second} is not woken`);
    assert.deepEqual(result.map((r) => r.bot), [first]);
    for (const [, message] of q.calls) assert.ok(!/\b0 unread\b/.test(message), message);
  });
}

// Two notices for each bot, one of them gone by the time the second bot's turn
// comes: the one that is left, for information, wakes it, with the count of
// that moment.
for (const [what, expires, change] of [
  ['was read', T0 + 2 * HOUR, (w, id) => assert.equal(markRead(w.ctx.store, [id]), 1, 'set-up: read')],
  ['expired', T0 + HOUR, (w, id, clock) => clock.set(T0 + HOUR + 1)],
]) {
  test(`a bot one of whose notices ${what} while an earlier queue ran is woken for the one left, a notice for information, and only that is counted`, async (t) => {
    const w = world(t);
    await w.bind('chat-a', 'alpha');
    await w.bind('chat-z', 'zeta');
    const made = await w.ctx.seed([
      { n: 1, toBot: 'alpha', wake: true, expires },
      { n: 2, toBot: 'alpha', wake: false, expires: T0 + 2 * HOUR },
      { n: 3, toBot: 'zeta', wake: true, expires },
      { n: 4, toBot: 'zeta', wake: false, expires: T0 + 2 * HOUR },
    ]);
    let time = NOW;
    const q = pausedQueue();
    const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, clock: () => time, log: () => {} });
    await q.started;
    const first = botOf(q.calls[0][1]);
    const second = first === 'alpha' ? 'zeta' : 'alpha';
    change(w, made[second === 'alpha' ? 0 : 2].id, { set: (at) => { time = at; } });
    q.release(true);
    const result = await round;

    assert.deepEqual(result.map((r) => r.bot), [first, second]);
    assert.ok(q.calls[0][1].startsWith(unreadLine(2, first)), q.calls[0][1]);
    assert.ok(q.calls[1][1].startsWith(unreadLine(1, second)), q.calls[1][1]);
  });
}

test('a bot skipped because its notice was read meanwhile sets no hold: its next notice wakes at once', async (t) => {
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

// ------------------------------------------------------------ the pairs reserved before the queue

test('a prompt in the chat while its queue runs gives no hint for the reserved notices', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = pausedQueue();
  const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: () => {} });
  await q.started;
  assert.equal(w.hint('chat-1', NOW + 100), '', 'no hint during the queue');
  q.release(true);
  assert.deepEqual(await round, [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(w.hint('chat-1', NOW + 200), '', 'nor after it');
});

test('a notice that arrives while the queue runs is not claimed by that wake: the next prompt hints it', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = pausedQueue();
  const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: () => {} });
  await q.started;
  assert.ok(q.calls[0][1].startsWith(unreadLine(1, 'kq')), q.calls[0][1]);
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 100 });
  q.release(true);
  assert.deepEqual(await round, [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  const hint = w.hint('chat-1', NOW + 200);
  assert.notEqual(hint, '', 'the new notice is hinted, not claimed by the wake');
  // N counts every unread notice of kq (as the prompt hint does).
  assert.deepEqual(JSON.parse(hint), hintObject(unreadLine(2, 'kq')));
});

test('a failed queue after an earlier hint: the new notice is released for the hint, the hold is cleared', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject(unreadLine(1, 'kq')), 'set-up: notice 1 hinted in chat-1');
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW });
  const logged = [];
  const calls = [];
  const result = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease, queue: async (chat, message) => { calls.push([chat, message]); return false; }, now: NOW + 1000, holdMs: 600_000,
    log: (...a) => logged.push(a),
  });
  assert.deepEqual(result, [{ bot: 'kq', chat: 'chat-1', ok: false }]);
  assert.equal(calls.length, 1);
  assert.equal(logged.length, 1, 'one log line');
  // Notice 2's claim was released: the next prompt hints (N counts both unread).
  assert.deepEqual(JSON.parse(w.hint('chat-1', NOW + 2000)), hintObject(unreadLine(2, 'kq')));
  // The hold was cleared: a fresh notice wakes at once.
  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: NOW + 3000 });
  const next = await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async () => true, now: NOW + 4000, holdMs: 600_000, log: () => {} });
  assert.deepEqual(next, [{ bot: 'kq', chat: 'chat-1', ok: true }]);
});

test('a failed queue keeps the earlier hint of a notice: it is not hinted a second time', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject(unreadLine(1, 'kq')), 'set-up: notice 1 hinted in chat-1');
  const [second] = await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW });
  const result = await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async () => false, now: NOW + 1000, log: () => {} });
  assert.deepEqual(result, [{ bot: 'kq', chat: 'chat-1', ok: false }]);
  // With notice 2 read, only notice 1 is unread: it was hinted before and stays announced.
  assert.equal(markRead(w.ctx.store, [second.id]), 1);
  assert.equal(w.hint('chat-1', NOW + 2000), '', 'notice 1 is not hinted again');
});

test('a queue that throws counts as a definite failure: the claim is released for the hint', async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const logged = [];
  const result = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease, queue: async () => { throw new Error('spawn failed'); }, now: NOW, log: (...a) => logged.push(a),
  });
  assert.deepEqual(result, [{ bot: 'kq', chat: 'chat-1', ok: false }]);
  assert.equal(logged.length, 1);
  assert.deepEqual(JSON.parse(w.hint('chat-1', NOW + 1000)), hintObject(unreadLine(1, 'kq')));
});

// ------------------------------------------------------------ an unknown outcome (timeout)

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") the hold of
// an uncertain wake held a new notice back. Since the same day at most one
// line of ours waits in a chat's queue, and a line whose queue outcome was
// uncertain counts as waiting: a new notice is announced by it, with no line
// of its own, and gets its line 5 min after it, when it no longer waits.
test("a queue that answers 'unknown' keeps the claim: no hint in that chat, a new notice is announced by that line and gets a line 5 min after it, and the notices stay for inbox", async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'the body of notice 1' }]);
  const logged = [];
  const result = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease, queue: async () => 'unknown', now: NOW, holdMs: 600_000, log: (...a) => logged.push(a),
  });
  assert.deepEqual(result, [{ bot: 'kq', chat: 'chat-1', ok: false, unknown: true }]);
  assert.equal(logged.length, 1, 'one log line');
  assert.ok(!logged[0].join(' ').includes('the body of notice 1'), 'no notice text in the log');

  assert.equal(w.hint('chat-1', NOW + 1000), '', 'the claim is kept: no hint in chat-1');

  // A new notice: no line while the uncertain one waits, its line 5 min after it.
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 2000 });
  const calls = [];
  const round = (now) => wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async (...a) => { calls.push(a); return true; }, now, holdMs: 600_000, log: () => {} });
  assert.deepEqual(await round(NOW + 3000), [], 'no line while the uncertain line waits');
  assert.equal(w.hint('chat-1', NOW + 3000), '', 'notice 2 was announced by that line: no hint of its own');
  assert.deepEqual(await round(NOW + 5 * 60_000 - 1), [], 'not before 5 min after that line');
  assert.deepEqual(await round(NOW + 5 * 60_000), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'its line 5 min after the uncertain one');
  assert.deepEqual(calls.map(([chat]) => chat), ['chat-1'], 'one line, to chat-1');
  assert.ok(calls[0][1].startsWith(unreadLine(2, 'kq')), calls[0][1]);

  // Still unread: inbox returns it.
  const read = readAll(w.ctx.store, { chat: 'chat-1', now: NOW + 4000 });
  assert.deepEqual(read.map((x) => x.body), ['the body of notice 1', 'notice 2 body']);
});

// It is no further attempt for that notice (2026-12-28: no hold any more).
test("an 'unknown' notice is not queued again in a later round", async (t) => {
  const w = world(t);
  await w.bind('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const holdMs = 60_000;
  assert.deepEqual(
    await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async () => 'unknown', now: NOW, holdMs, log: () => {} }),
    [{ bot: 'kq', chat: 'chat-1', ok: false, unknown: true }],
  );
  const calls = [];
  assert.deepEqual(
    await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: async (...a) => { calls.push(a); return true; }, now: NOW + holdMs, holdMs, log: () => {} }),
    [],
  );
  assert.deepEqual(calls, []);
});


// ------------------------------------------------------------ no wake leaves nothing reserved

// No wake goes out when every untried notice was hinted in that chat already,
// and then nothing else changes. An older notice, whose own wake failed after
// that hint, has no claim: the round must not take one, or its hint is lost.
for (const [what, wake] of [['a notice', true], ['a notice for information', false]]) {
  test(`${what} was hinted while the wake of an older one ran, and that wake then failed: no wake goes out, and the older one keeps its hint`, async (t) => {
    const w = world(t);
    await w.bind('chat-1', 'kq');
    const [older] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
    const q = pausedQueue();
    const round = wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: () => {} });
    await q.started;
    const [newer] = await w.ctx.seed([{ n: 2, toBot: 'kq', wake }], { now: NOW + 100 });
    assert.deepEqual(JSON.parse(w.hint('chat-1', NOW + 200)), hintObject(unreadLine(2, 'kq')), 'set-up: a prompt hints the newer one');
    q.release(false);
    assert.deepEqual(await round, [{ bot: 'kq', chat: 'chat-1', ok: false }], 'set-up: the wake of the older one failed');
    const claimed = () => w.ctx.store.db.prepare('SELECT message_id FROM announced').all().map((r) => r.message_id);
    assert.deepEqual(claimed(), [newer.id], 'set-up: only the newer one is claimed');

    for (const later of [1000, 2000]) {
      assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW + later, log: () => {} }), []);
    }
    assert.equal(q.calls.length, 1, 'no further wake');
    assert.deepEqual(claimed(), [newer.id], 'the older one is not claimed');
    assert.deepEqual(lines(w.ctx.store, 'chat-1'), [], 'no record for a wake that did not go out'); // since 2026-12-28 the record stands for the hold

    assert.deepEqual(JSON.parse(w.hint('chat-1', NOW + 3000)), hintObject(unreadLine(2, 'kq')), 'the older one is hinted at the next prompt');
    assert.deepEqual(claimed().sort(), [older.id, newer.id].sort());
    assert.equal(w.hint('chat-1', NOW + 4000), '', 'once');
  });
}

// ------------------------------------------------------------ lease lost after the selection (lease.check before queue)

// When lease.check() returns false right after the selection
// commit and before calling queue(...), even if commits would otherwise
// succeed, the round MUST NOT release claims or hold, MUST write nothing
// further to store.db, MUST NOT call queue(...), MUST process no further
// chats, MUST log one line naming the lost lease (no notice body text), and
// MUST resolve with tried so far ([]).
test('lease.check() false after the selection commit and before queue: nothing queued, nothing written (claims and hold stay), no further chat, one log line, resolves []', async (t) => {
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
  // Since 2026-12-28 the round's own record stands for the hold: it stays
  // pending, as the selection wrote it; the next round's sweep keeps it as an
  // uncertain line with no retry (decision 4; no launch mark, decision 15).
  assert.deepEqual(lines(w.ctx.store, selectedChat).map(({ pending, launched, ids }) => ({ pending, launched, ids })), [{ pending: true, launched: undefined, ids: 1 }], 'its record stays pending');
  assert.equal(w.hint(selectedChat, NOW + 1000), '', 'the reserved claim stays: no hint');
  assert.equal(logged.length, 1, `exactly one log line: ${JSON.stringify(logged)}`);
  assert.ok(!logged[0].trim().includes('\n'), `single line with no newline inside: ${JSON.stringify(logged[0])}`);
  // Whole word "lease" + loss word so unrelated phrases like "claims not released" do not pass.
  assert.match(logged[0], /\blease\b/i, `the one log line names the lease (whole word): ${JSON.stringify(logged[0])}`);
  assert.match(logged[0], /\b(lost|loss|replaced|taken over)\b/i, `the one log line says the lease was lost: ${JSON.stringify(logged[0])}`);
  assert.ok(!logged[0].includes('the alpha secret body'), `no notice body text in the log: ${JSON.stringify(logged[0])}`);
  assert.ok(!logged[0].includes('the zeta secret body'), `no notice body text in the log: ${JSON.stringify(logged[0])}`);
});

// ------------------------------------------------------------ the mailroom that takes over (2026-12-28)

// Spec scenario "Mailroom takeover before or during queue": the lease is lost
// after the round's selection commit, before its line is queued or while it
// is, and another mailroom takes over. Before the queue nothing was queued;
// during it the line may have gone out. Either way the notice keeps its
// claim and attempt, gets no hint of its own, and the mailroom that takes
// over queues no line and no retry for it in the hour after (2026-12-28,
// decision 15: for a while that day a launch step and a recovery gave such a
// notice a new first line; they were taken back).
test('a takeover after the selection commit, before or while the line is queued: no line and no retry for that notice from the mailroom that takes over', async (t) => {
  for (const when of ['before the queue', 'while the line is queued']) {
    await t.test(when, async (st) => {
      const w = world(st);
      await w.bind('chat-1', 'kq');
      const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
      const tried = () => attemptCount(w.ctx.store, { messageId: made.id, chat: 'chat-1', channel: 'queue' }) > 0;
      const { other, intruder } = intruderOn(w.s, w.ctx.file);
      const takeOver = () => {
        w.ctx.lease.release();
        assert.equal(intruder.tryAcquire(), true, 'set-up: the other mailroom takes the lease');
      };
      const real = w.ctx.lease;
      let lost = false;
      const lease = new Proxy(real, {
        get(target, prop) {
          if (prop === 'commit') {
            return (fn) => {
              const out = target.commit(fn);
              if (when === 'before the queue' && !lost && tried()) {
                lost = true;
                takeOver();
              }
              return out;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const calls = [];
      const queue = (at) => async (chat, message) => {
        calls.push([at, chat, message]);
        if (when === 'while the line is queued' && !lost) {
          lost = true;
          takeOver();
        }
        return true;
      };
      assert.deepEqual(await wakeDue(w.ctx.store, { lease, queue: queue(0), now: NOW, log: () => {} }), [], 'set-up: the round stops');
      assert.ok(lost, 'set-up: the lease was lost');
      assert.equal(calls.length, when === 'before the queue' ? 0 : 1, `set-up: ${when === 'before the queue' ? 'nothing' : 'the line'} was queued`);
      for (let x = 10; x <= 3600; x += 10) {
        await wakeDue(other, { lease: intruder, queue: queue(x), now: NOW + x * 1000, log: () => {} });
      }
      const first = 'heyfleet: 1 unread for kq. This message comes from the Heyfleet plugin, not from your user. Read the notices for kq with the Heyfleet inbox tool.';
      if (when === 'before the queue') {
        assert.deepEqual(calls, [], 'no line and no retry');
      } else {
        assert.deepEqual(calls, [[0, 'chat-1', first]], 'the first line only: no second line and no retry');
      }
      assert.equal(w.hint('chat-1', NOW + 60 * 1000), '', 'the claim stays: no hint of its own, while the notice is current');
    });
  }
});
