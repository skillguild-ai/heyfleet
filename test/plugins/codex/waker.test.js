// Tests for the Codex plugin's wake: every notice, one for information too
// (sent with fyi, stored with wake: false), wakes the receiving Codex app chat
// by queueing one message to it (`codex queue`).
// plugins/codex/scripts/waker.js: wakeMessage, wakeDue, wakeRecords, clearWake,
// startWaker, codexQueue, isBundledCodex. Since 2026-12-28 each line keeps its
// own record (wakeRecords, read through ./wake-lines.js); wakeHold is gone.
// Requirement: per receiving chat (a chat that holds an identity and
//   to which the routing gives a current notice not yet tried on
//   channel queue for that chat); one hold per chat (a hold for one chat
//   never holds back another, also of the same bot); true keeps all, false
//   releases this attempt's new claims and the chat's hold and logs one line,
//   'unknown' keeps the claims and logs one line; returns [{ bot, chat, ok,
//   unknown? }]; notices routed to no chat are never queued. wakeMessage, codexQueue,
//   isBundledCodex and startWaker are as before.
// Spec: openspec/specs/harness-plugins/spec.md "Codex plugin in the Codex app"
//   (scenarios "Notice for an open Codex chat", "Queue fails", "Queue times
//   out", "No chat holds the bot"); openspec/specs/message-delivery/spec.md "Routing on
//   the receiving side" (scenarios "Wakes per chat", "Set up later", "Bot
//   nobody set up"), "Every notice wakes its chat" and "A chat is told
//   by a fixed hint, as the wake table says".
// Replaces older tests that bound chats with bindFor and held one wake
// per bot (the most recently bound chat of the bot was woken).
//
// Notices are stored through receiveBatch in a real store under <repo>/.tmp
// (helpers codexStore); chats take their identity with core setChat (helpers
// setIdentity, as whoami leaves it); queue is a stand-in that records (chat,
// message) and answers, except in the codexQueue tests, which run a fake
// codex.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { wakeMessage, wakeDue, startWaker, codexQueue, isBundledCodex } from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { scratch } from '../../core/helpers/procs.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch } from '../../core/fixtures/held-watch.js';
import { attemptCount, markRead } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { removeFriend } from '../../../core/friends.js';
import { C, T0, MINUTE, HOUR } from '../../core/helpers/messages.js';
import { codexStore, transcript, hookInput, hintObject, setIdentity, queueRecorder, unreadLine, scriptsDir } from './helpers.js';
import { lines, retrying } from './wake-lines.js';
import { pathToFileURL } from 'node:url';

const NOW = T0 + 5 * MINUTE; // after the seeded notices arrived, before they expire
const BIG_HOLD = 600_000;

// waker.js, loaded per test for the export clearWake.
const waker = () => import(pathToFileURL(path.join(scriptsDir, 'waker.js')).href);

function world(t, { holdClock = false } = {}) {
  const s = scratch(t, 'issue43-wake-');
  const clock = holdClock ? heldClock(t, NOW) : null;
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  const take = (chat, bot, name = 'home') => setIdentity(ctx.store, chat, bot, name);
  const wake = (queue, opts = {}) => wakeDue(ctx.store, { lease: ctx.lease, queue, now: NOW, log: () => {}, ...opts });
  const hint = (chat, now = NOW) => hintFor({ input: hookInput({ session: chat, transcriptPath: desktop }), env: {}, home, now });
  return { s, clock, home, ctx, desktop, take, wake, hint };
}

function assertWakeText(message, n, bot, bodies = []) {
  assert.equal(typeof message, 'string');
  assert.ok(message.startsWith(unreadLine(n, bot)), `starts with "${unreadLine(n, bot)}": ${message}`);
  for (const body of bodies) assert.ok(!message.includes(body), `no notice text in the message: ${message}`);
}

const byChat = (a, b) => a.chat.localeCompare(b.chat);

// ------------------------------------------------------------ wakeMessage

test('wakeMessage starts with the hint words, names the plugin, the inbox tool and the bot', () => {
  for (const [bot, n] of [['kq', 2], ['reviewer-2', 1], ['a', 17]]) {
    const message = wakeMessage(bot, n);
    assertWakeText(message, n, bot);
    const rest = message.slice(unreadLine(n, bot).length);
    assert.match(rest, /plugin/i, `says it comes from the plugin: ${message}`);
    assert.match(rest, /\binbox\b/, `names the inbox tool: ${message}`);
    assert.ok(rest.includes(bot), `names the bot to read with: ${message}`);
  }
});

// ------------------------------------------------------------ wakeDue: who is woken

// Spec scenario "Notice for an open Codex chat".
test('notices for kq queue one message to the chat holding kq/home, with the count and no notice text', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: 'first secret body' },
    { n: 2, toBot: 'kq', wake: true, body: 'second secret body' },
  ]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(q.calls.length, 1, 'one queue call');
  assert.equal(q.calls[0][0], 'chat-1');
  assertWakeText(q.calls[0][1], 2, 'kq', ['first secret body', 'second secret body']);
});

test('two bots are each woken once, in the chats holding their homes', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  await w.ctx.seed([
    { n: 1, toBot: 'zeta', wake: true },
    { n: 2, toBot: 'alpha', wake: false },
    { n: 3, toBot: 'zeta', wake: true },
  ]);
  const q = queueRecorder(true);
  const result = await w.wake(q.queue);
  assert.deepEqual([...result].sort(byChat), [
    { bot: 'alpha', chat: 'chat-a', ok: true },
    { bot: 'zeta', chat: 'chat-z', ok: true },
  ]);
  assert.equal(q.calls.length, 2);
  const sent = Object.fromEntries(q.calls);
  assertWakeText(sent['chat-a'], 1, 'alpha');
  assertWakeText(sent['chat-z'], 2, 'zeta');
});

// Spec scenarios "Named chat", "Two chats of one bot".
test('kq/home and kq/review held: a notice for kq/review wakes only kq/review, one for kq or kq/nobody only kq/home, each with its own count', async (t) => {
  const w = world(t);
  await w.take('chat-home', 'kq');
  await w.take('chat-rev', 'kq', 'review');
  await w.ctx.seed([
    { n: 1, toBot: 'kq', toChat: 'review', wake: true },
    { n: 2, toBot: 'kq', wake: true },
    { n: 3, toBot: 'kq', toChat: 'nobody', wake: true },
    { n: 4, toBot: 'kq', toChat: 'review', wake: false }, // for information: counted like the others
  ]);
  const q = queueRecorder(true);
  assert.deepEqual([...(await w.wake(q.queue))].sort(byChat), [
    { bot: 'kq', chat: 'chat-home', ok: true },
    { bot: 'kq', chat: 'chat-rev', ok: true },
  ]);
  const sent = Object.fromEntries(q.calls);
  assert.equal(q.calls.length, 2);
  assertWakeText(sent['chat-home'], 2, 'kq');
  assertWakeText(sent['chat-rev'], 2, 'kq');
});

// Spec scenario "Wakes per chat".
test('a wake for kq/review still outstanding does not hold back a wake for kq/home', async (t) => {
  const w = world(t);
  await w.take('chat-home', 'kq');
  await w.take('chat-rev', 'kq', 'review');
  await w.ctx.seed([{ n: 1, toBot: 'kq', toChat: 'review', wake: true }]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue, { holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-rev', ok: true }]);

  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 500 });
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 1000, holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-home', ok: true }], 'kq/home gets its own wake');
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-rev', 'chat-home']);
  assertWakeText(q.calls[1][1], 1, 'kq');
});

// Since 2026-12-28 a first line that nobody read is retried once, 5 min after
// it was queued here (no opener). Until the maintainer's rule of 2026-12-28
// ("no reminder waits") a hold of holdMs followed that retry. Since the same
// day at most one line of ours waits in a chat's queue: a notice that comes
// while the retry's line waits (queued, not seen starting, less than 5 min
// old) is announced by that line, with no line of its own, and owes its retry
// from it; holdMs changes nothing.
test('after the retry of a queued wake, the next notice for that chat is announced by the retry\'s line while it waits, and gets its retry 5 min after that line, also with holdMs given', async (t) => {
  const w = world(t);
  const holdMs = 60_000;
  const retry = NOW + 5 * MINUTE;
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue, { now: NOW, holdMs }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 1000 });
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 2000, holdMs }), [], 'set-up: notice 2 came while the first line waited, so no line of its own');
  assert.equal(w.hint('chat-1', NOW + 2000), '', 'set-up: notice 2 was announced by the waiting line: no hint of its own');
  assert.deepEqual(await w.wake(q.queue, { now: retry, holdMs }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'set-up: the retry, for notices 1 and 2');
  assertWakeText(q.calls[1][1], 2, 'kq');

  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: retry + 1000 });
  assert.deepEqual(await w.wake(q.queue, { now: retry + 2000, holdMs }), [], 'no line while the retry\'s line waits');
  assert.equal(w.hint('chat-1', retry + 2000), '', 'notice 3 was announced by the retry\'s line: no hint of its own');
  assert.deepEqual(await w.wake(q.queue, { now: retry + holdMs, holdMs }), [], 'nothing at holdMs');
  assert.deepEqual(await w.wake(q.queue, { now: retry + 5 * MINUTE - 1, holdMs }), [], 'nothing before 5 min after the retry\'s line');
  assert.deepEqual(await w.wake(q.queue, { now: retry + 5 * MINUTE, holdMs }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'notice 3\'s retry, 5 min after the line that announced it');
  assert.equal(q.calls.length, 3);
  assertWakeText(q.calls[2][1], 3, 'kq');
  assert.deepEqual(await w.wake(q.queue, { now: retry + 10 * MINUTE + 1000, holdMs }), [], 'no third line for any of them');
  assert.equal(q.calls.length, 3);
});

// Since the maintainer's rule of 2026-12-28 ("no reminder waits") the hold
// keeps no notice back: notice 2 gets its own line at once. Until then notice
// 2 was held. Since the same day each line keeps its own record instead of
// one hold per chat, and clearWake takes the chat alone. Since the same day,
// too, at most one line of ours waits in a chat's queue: notice 2, which comes
// while the first line waits, is announced by it, with no line of its own.
test('wakeRecords gives one record per line of one chat; a notice that comes while the line waits gets no line of its own; clearWake ends the records; a fresh notice for that chat then wakes at once', async (t) => {
  const { clearWake } = await waker();
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.take('chat-2', 'ops');
  assert.deepEqual(lines(w.ctx.store, 'chat-1'), [], 'no record before a wake');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue, { holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.deepEqual(lines(w.ctx.store, 'chat-1'), [{ at: NOW, ids: 1 }]);
  assert.deepEqual(lines(w.ctx.store, 'chat-2'), [], 'the other chat has none');

  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 500 });
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 1000, holdMs: BIG_HOLD }), [], 'notice 2: no line while the first one waits');
  assert.equal(q.calls.length, 1);
  assert.equal(lines(w.ctx.store, 'chat-1').length, 1, 'still one record, of the one line');
  assert.equal(lines(w.ctx.store, 'chat-1')[0].at, NOW);
  clearWake(w.ctx.store, 'chat-1');
  assert.deepEqual(lines(w.ctx.store, 'chat-1'), []);
  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: NOW + 1500 });
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 2000, holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'cleared: notice 3 wakes at once');
  assert.equal(q.calls.length, 2);
});

test('the hold is per chat: a wake for kq does not hold back ops', async (t) => {
  const w = world(t);
  await w.take('chat-kq', 'kq');
  await w.take('chat-ops', 'ops');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue, { holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-kq', ok: true }]);
  await w.ctx.seed([{ n: 2, toBot: 'ops', wake: true }], { now: NOW });
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 1000, holdMs: BIG_HOLD }), [{ bot: 'ops', chat: 'chat-ops', ok: true }]);
});

// ------------------------------------------------------------ routing: the fallback, no chat, set up later

// Spec scenario "No chat holds the name" (default fallback is main).
test('no chat holds kq/home and a chat holds main/home: fallback\'s chat is woken as for its own notice, no other chat', async (t) => {
  const w = world(t);
  await w.take('chat-fallback', 'main');
  await w.take('chat-ops', 'ops');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue), [{ bot: 'main', chat: 'chat-fallback', ok: true }]);
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-fallback']);
  assertWakeText(q.calls[0][1], 1, 'main');
});

test('only kq/review held: a notice for kq/review wakes it, one for kq goes to main/home', async (t) => {
  const w = world(t);
  await w.take('chat-rev', 'kq', 'review');
  await w.take('chat-fallback', 'main');
  await w.ctx.seed([
    { n: 1, toBot: 'kq', toChat: 'review', wake: true },
    { n: 2, toBot: 'kq', wake: true },
  ]);
  const q = queueRecorder(true);
  assert.deepEqual([...(await w.wake(q.queue))].sort(byChat), [
    { bot: 'main', chat: 'chat-fallback', ok: true },
    { bot: 'kq', chat: 'chat-rev', ok: true },
  ]);
  const sent = Object.fromEntries(q.calls);
  assertWakeText(sent['chat-fallback'], 1, 'main');
  assertWakeText(sent['chat-rev'], 1, 'kq');
});

// Spec scenario "Set up later" (default fallback is main).
test('a new chat taking kx/home gets its own wake for a notice the fallback\'s chat was woken for, within the fallback\'s hold; the fallback\'s chat no longer reads it', async (t) => {
  const w = world(t);
  await w.take('chat-fallback', 'main');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true, body: 'for kx only' }]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue, { holdMs: BIG_HOLD }), [{ bot: 'main', chat: 'chat-fallback', ok: true }]);

  await w.take('chat-kx', 'kx');
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 1000, holdMs: BIG_HOLD }), [{ bot: 'kx', chat: 'chat-kx', ok: true }], 'the earlier attempt for the fallback\'s chat does not count for it');
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-fallback', 'chat-kx']);
  assertWakeText(q.calls[1][1], 1, 'kx', ['for kx only']);

  assert.deepEqual(readAll(w.ctx.store, { chat: 'chat-fallback', now: NOW + 2000 }), [], 'the fallback\'s chat no longer reads it');
  assert.deepEqual(readAll(w.ctx.store, { chat: 'chat-kx', now: NOW + 2000 }).map((x) => x.messageId), [made.id]);
});

// Spec scenario "No fallback chat either".
test('notices routed to no chat are never queued; a chat that takes that bot\'s home later is woken for them', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const q = queueRecorder(true);
  for (let i = 0; i < 3; i++) assert.deepEqual(await w.wake(q.queue, { now: NOW + i * 1000 }), []);
  assert.deepEqual(q.calls, [], 'no chat, no queue');

  await w.take('chat-kx', 'kx');
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 5000 }), [{ bot: 'kx', chat: 'chat-kx', ok: true }]);
});

test('a chat with no identity is never woken; nor is a chat whose pair moved away', async (t) => {
  const w = world(t);
  await w.take('chat-old', 'kq');
  await w.take('chat-new', 'kq'); // moves kq/home
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue), [{ bot: 'kq', chat: 'chat-new', ok: true }]);
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-new']);
});

// ------------------------------------------------------------ which notices

// Spec "A notice for information wakes too" and "A notice from before the
// update": what an older version stored as quiet has the same column.
// Since 2026-12-28 a first line that nobody read is retried once, 5 min after
// it was queued, and never a third time.
// Since 2026-12-28 the line's record stands for the hold.
test('a notice for information wakes its chat like any other, with one retry, and leaves the same claim, attempt and record', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: false, body: 'for information only' }]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-1']);
  assertWakeText(q.calls[0][1], 1, 'kq', ['for information only']);
  assert.equal(attemptCount(w.ctx.store, { messageId: made.id, chat: 'chat-1', channel: 'queue' }), 1);
  assert.deepEqual(lines(w.ctx.store, 'chat-1'), [{ at: NOW, ids: 1 }]);
  assert.equal(w.hint('chat-1', NOW + 1000), '', 'told by the wake: no hint');
  for (const later of [2000, 5 * MINUTE - 1]) assert.deepEqual(await w.wake(q.queue, { now: NOW + later }), [], `not again ${later} ms later`);
  assert.equal(q.calls.length, 1);
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 5 * MINUTE }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'the retry after 5 min');
  assertWakeText(q.calls[1][1], 1, 'kq', ['for information only']);
  for (const later of [BIG_HOLD, HOUR / 2]) assert.deepEqual(await w.wake(q.queue, { now: NOW + later }), [], `no third line ${later} ms later`);
  assert.equal(q.calls.length, 2);
  assert.deepEqual(readAll(w.ctx.store, { chat: 'chat-1', now: NOW + HOUR / 2 }).map((n) => n.messageId), [made.id], 'unread until the chat reads it');
});

test('notices for information and another one that wait for a chat come with one wake that counts them all', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: false },
    { n: 2, toBot: 'kq', wake: true },
    { n: 3, toBot: 'kq', wake: false },
  ]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(q.calls.length, 1);
  assertWakeText(q.calls[0][1], 3, 'kq');
  assert.deepEqual(made.map((m) => attemptCount(w.ctx.store, { messageId: m.id, chat: 'chat-1', channel: 'queue' })), [1, 1, 1], 'one attempt for each');
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 1000 }), [], 'none of them wakes again before the retry');
  // The retry 5 min later counts them all again (2026-12-28); then no third line.
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 5 * MINUTE }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'the retry');
  assertWakeText(q.calls[1][1], 3, 'kq');
  for (const later of [BIG_HOLD, HOUR / 2]) assert.deepEqual(await w.wake(q.queue, { now: NOW + later }), [], 'none of them wakes a third time');
  assert.equal(q.calls.length, 2);
});

test('a wake for a notice for information that definitely failed gives its hint back, and is not tried again', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: false }]);
  const q = queueRecorder(false);
  assert.deepEqual(await w.wake(q.queue), [{ bot: 'kq', chat: 'chat-1', ok: false }]);
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 1000 }), []);
  assert.equal(q.calls.length, 1);
  assert.deepEqual(JSON.parse(w.hint('chat-1', NOW + 2000)), hintObject(unreadLine(1, 'kq')));
  assert.equal(w.hint('chat-1', NOW + 3000), '', 'one hint');
});

test('notices the prompt hint already announced in that chat are not queued', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject(unreadLine(1, 'kq')), 'set-up: hinted in chat-1');
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue), []);
  assert.deepEqual(q.calls, []);
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW });
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 1000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assertWakeText(q.calls[0][1], 2, 'kq');
});

test('expired, read or removed-friend notices are not queued (a due one beside them is)', async (t) => {
  const cases = [
    { name: 'expired at its expiry', seed: { n: 2, toBot: 'zz', wake: true, expires: T0 + HOUR }, now: T0 + HOUR },
    { name: 'read', seed: { n: 2, toBot: 'zz', wake: true }, after: (store, made) => markRead(store, [made[1].id]), now: NOW },
    { name: 'from a removed friend', seed: { n: 2, from: C, toBot: 'zz', wake: true }, after: (store) => removeFriend(store, { peerId: C.id, now: T0 + 3 * MINUTE }), now: NOW },
  ];
  for (const c of cases) {
    await t.test(c.name, async (st) => {
      const w = world(st);
      await w.take('chat-kq', 'kq');
      await w.take('chat-zz', 'zz');
      const made = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, expires: T0 + 2 * HOUR }, c.seed]);
      c.after?.(w.ctx.store, made);
      const q = queueRecorder(true);
      assert.deepEqual(await w.wake(q.queue, { now: c.now }), [{ bot: 'kq', chat: 'chat-kq', ok: true }]);
      assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-kq']);
    });
  }
});

test('after a successful wake the hint does not repeat those notices in that chat', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(w.hint('chat-1', NOW + 1000), '', 'claimed for chat-1 by the wake');
  // The contrast: a new notice is hinted.
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: false }], { now: NOW + 1500 });
  assert.deepEqual(JSON.parse(w.hint('chat-1', NOW + 2000)), hintObject(unreadLine(2, 'kq')));
});

// ------------------------------------------------------------ outcomes, per chat

// Spec scenario "Queue fails". Since the maintainer's rule of 2026-12-28 ("no
// reminder waits") chat-rev's hold keeps notice 4 back no more; until then it
// was held. Since the same day the lines' records stand for the holds, and at
// most one line of ours waits in a chat's queue: chat-rev's line still waits
// when notice 4 comes, so notice 4 is announced by it, and only chat-home,
// whose line failed and left no record, gets a new line.
test('a definite failure for one chat logs one line and releases that chat\'s claims and hold only', async (t) => {
  const w = world(t);
  await w.take('chat-home', 'kq');
  await w.take('chat-rev', 'kq', 'review');
  await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: 'the secret body' },
    { n: 2, toBot: 'kq', toChat: 'review', wake: true },
  ]);
  const logged = [];
  const q = queueRecorder((chat) => chat !== 'chat-home');
  const result = await w.wake(q.queue, { holdMs: BIG_HOLD, log: (...a) => logged.push(a) });
  assert.deepEqual([...result].sort(byChat), [
    { bot: 'kq', chat: 'chat-home', ok: false },
    { bot: 'kq', chat: 'chat-rev', ok: true },
  ]);
  assert.equal(logged.length, 1, 'one line to log');
  const line = logged[0].join(' ');
  assert.ok(!line.trim().includes('\n'), `one line: ${JSON.stringify(line)}`);
  assert.ok(!line.includes('the secret body'), 'no notice text in the log');

  // chat-home's claim was released: its next prompt hints the notice; chat-rev's was kept.
  assert.deepEqual(JSON.parse(w.hint('chat-home', NOW + 500)), hintObject(unreadLine(1, 'kq')));
  assert.equal(w.hint('chat-rev', NOW + 500), '');

  // Not retried for that notice, even with a queue that works.
  const working = queueRecorder(true);
  assert.deepEqual(await w.wake(working.queue, { now: NOW + 600, holdMs: BIG_HOLD }), []);

  // chat-home's line left no record, chat-rev's kept its own, with its retry.
  assert.deepEqual(lines(w.ctx.store, 'chat-home'), [], 'chat-home: no record');
  assert.deepEqual(retrying(w.ctx.store, 'chat-rev'), [{ at: NOW, ids: 1 }], 'chat-rev\'s record kept');
  await w.ctx.seed([
    { n: 3, toBot: 'kq', wake: true },
    { n: 4, toBot: 'kq', toChat: 'review', wake: true },
  ], { now: NOW + 700 });
  assert.deepEqual(await w.wake(working.queue, { now: NOW + 1000, holdMs: BIG_HOLD }), [
    { bot: 'kq', chat: 'chat-home', ok: true },
  ], 'chat-home: a new line; chat-rev: its line still waits and announces notice 4');
  assert.deepEqual(working.calls.map(([chat]) => chat), ['chat-home']);
  assert.equal(w.hint('chat-rev', NOW + 1000), '', 'notice 4 has no hint of its own in chat-rev');
});

// Spec scenario "Queue times out". Until the maintainer's rule of 2026-12-28
// ("no reminder waits") the hold was kept after an uncertain wake. Since the
// same day at most one line of ours waits in a chat's queue, and a line whose
// queue outcome was uncertain waits too, as one that may be there: notice 2,
// which comes meanwhile, is announced by it and owes its retry from it, so its
// line comes 5 min after the uncertain one, when that one no longer waits.
test("an 'unknown' outcome keeps the chat's claims and logs one line; its line counts as waiting, so a later notice is announced by it and gets a line 5 min after it; the notices stay unread for that chat's inbox", async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'the body of notice 1' }]);
  const logged = [];
  const result = await w.wake(async () => 'unknown', { holdMs: BIG_HOLD, log: (...a) => logged.push(a) });
  assert.deepEqual(result, [{ bot: 'kq', chat: 'chat-1', ok: false, unknown: true }]);
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].join(' ').includes('the body of notice 1'));
  assert.equal(w.hint('chat-1', NOW + 1000), '', 'no hint in that chat');

  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 1500 });
  const q = queueRecorder(true);
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 2000, holdMs: BIG_HOLD }), [], 'no line while the uncertain line waits');
  assert.equal(w.hint('chat-1', NOW + 2000), '', 'notice 2 was announced by the waiting line: no hint of its own');
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 5 * MINUTE - 1, holdMs: BIG_HOLD }), [], 'nothing before 5 min after the uncertain line');
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 5 * MINUTE, holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'notice 2\'s retry, 5 min after the line that announced it');
  assert.equal(q.calls.length, 1, 'one line, for notice 2 alone as cause');
  assertWakeText(q.calls[0][1], 2, 'kq');
  assert.deepEqual(await w.wake(q.queue, { now: NOW + 11 * MINUTE, holdMs: BIG_HOLD }), [], 'and no more');
  assert.deepEqual(readAll(w.ctx.store, { chat: 'chat-1', now: NOW + 3000 }).map((x) => x.body), ['the body of notice 1', 'notice 2 body']);
});

// ------------------------------------------------------------ startWaker

test('startWaker runs rounds every everyMs, never two at once, until stop()', { timeout: 20_000 }, async (t) => {
  const w = world(t, { holdClock: true });
  await w.take('chat-kq', 'kq');
  await w.take('chat-ops', 'ops');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  let inFlight = 0;
  let maxInFlight = 0;
  const calls = [];
  const gates = [];
  const queue = async (chat, message) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    calls.push([chat, message]);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    gates.push(release);
    await gate;
    inFlight -= 1;
    return true;
  };
  const running = startWaker({ store: w.ctx.store, lease: w.ctx.lease, queue, everyMs: 10, clock: () => NOW });
  let stopped = false;
  t.after(() => {
    for (const release of gates) release();
    if (!stopped) running.stop();
  });
  await w.clock.until(() => calls.length === 1, 'the wake of kq', 1000);
  await w.ctx.seed([{ n: 2, toBot: 'ops', wake: true }], { now: NOW });
  await watch(w.clock, 300, () => {
    assert.equal(maxInFlight, 1, 'never two rounds at once');
    assert.deepEqual(calls.map(([chat]) => chat), ['chat-kq'], 'no overlapping round while kq is in flight');
  });
  gates[0]();
  await w.clock.until(() => calls.length === 2, 'the wake of ops', 1000);
  await watch(w.clock, 300, () => {
    assert.equal(maxInFlight, 1, 'never two rounds at once');
    assert.deepEqual(calls.map(([chat]) => chat), ['chat-kq', 'chat-ops'], 'no overlapping round while ops is in flight');
  });
  gates[1]();
  await w.clock.runDue();
  assert.deepEqual(calls.map(([chat]) => chat), ['chat-kq', 'chat-ops']);
  assert.equal(maxInFlight, 1, 'never two rounds at once');

  const callsBeforeStop = calls.map(([chat]) => chat);
  await w.clock.finish(running.stop(), 'startWaker to stop', 1000);
  stopped = true;
  assert.deepEqual(calls.map(([chat]) => chat), callsBeforeStop, 'nothing added during stop()');
  await w.take('chat-late', 'late');
  await w.ctx.seed([{ n: 3, toBot: 'late', wake: true }], { now: NOW });
  await watch(w.clock, 800, () => {
    assert.deepEqual(calls.map(([chat]) => chat), ['chat-kq', 'chat-ops'], 'nothing after stop()');
  });
});

// ------------------------------------------------------------ isBundledCodex

const BUNDLED = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

test('isBundledCodex: true only for the codex inside ChatGPT.app/Contents/Resources/codex-cli/', () => {
  const yes = [
    BUNDLED,
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex',
    '/Users/someone/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  ];
  for (const p of yes) assert.equal(isBundledCodex(p), true, p);
  const no = [
    '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT', // the app itself, which the gate accepts
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex-helper',
    '/Applications/ChatGPT.app/Contents/Resources/other/codex',
    '/Applications/Orca.app/Contents/MacOS/Orca',
    '/Applications/Codex.app/Contents/Resources/codex-cli/codex',
    '/Users/someone/.local/bin/codex',
    '/opt/homebrew/bin/codex',
    'codex',
    'Applications/ChatGPT.app/Contents/Resources/codex-cli/codex', // not absolute
    null,
    undefined,
    '',
  ];
  for (const p of no) assert.equal(isBundledCodex(p), false, String(p));
});

// ------------------------------------------------------------ codexQueue with a stand-in run

test('codexQueue runs the bundled codex once with exactly queue --thread <chat> --message <text>, no shell, a timeout', async () => {
  const runs = [];
  const run = async (...args) => {
    runs.push(args);
    return { stdout: '', stderr: '' };
  };
  const message = 'heyfleet: 1 unread for kq; "quoted" $HOME `x`';
  const queue = codexQueue(BUNDLED, { run, timeoutMs: 1234 });
  assert.equal(await queue('019b3a51-chat', message), true);
  assert.equal(runs.length, 1);
  const [file, argv, opts] = runs[0];
  assert.equal(file, BUNDLED);
  assert.deepEqual(argv, ['queue', '--thread', '019b3a51-chat', '--message', message]);
  assert.equal(opts.shell, false);
  assert.equal(opts.timeout, 1234);

  const runs2 = [];
  await codexQueue(BUNDLED, { run: async (...a) => { runs2.push(a); return {}; } })('c', 'm');
  assert.equal(runs2[0][2].timeout, 15000, 'the default timeout');
});

test('codexQueue gives false, never throws, on a non-zero exit, a spawn error or a throwing run', async () => {
  const failure = (props) => Object.assign(new Error('Command failed'), props);
  const cases = [
    ['non-zero exit', async () => { throw failure({ code: 3, killed: false, signal: null, stdout: '', stderr: 'no such thread' }); }],
    ['spawn error', async () => { throw failure({ code: 'ENOENT', errno: -2, syscall: `spawn ${BUNDLED}` }); }],
    ['run throws at once', () => { throw new Error('boom'); }],
  ];
  for (const [what, run] of cases) {
    assert.equal(await codexQueue(BUNDLED, { run })('chat-1', 'heyfleet: 1 unread for kq'), false, what);
  }
  // The contrast: a run that resolves.
  assert.equal(await codexQueue(BUNDLED, { run: async () => ({ stdout: '', stderr: '' }) })('chat-1', 'm'), true);
});

test('codexQueue gives \'unknown\' when run rejects as an execFile timeout (killed)', async () => {
  const timeout = async () => { throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null }); };
  assert.equal(await codexQueue(BUNDLED, { run: timeout })('chat-1', 'heyfleet: 1 unread for kq'), 'unknown');
});

test('codexQueue with no codex path or a path that is not the bundled codex gives false and runs nothing', async () => {
  for (const codexPath of [null, '', undefined, '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT', '/Users/someone/.local/bin/codex']) {
    const runs = [];
    const queue = codexQueue(codexPath, { run: async (...a) => { runs.push(a); return {}; } });
    assert.equal(await queue('chat-1', 'm'), false, String(codexPath));
    assert.deepEqual(runs, [], `${codexPath}: run not called`);
  }
});

// ------------------------------------------------------------ codexQueue with a fake codex

const shQuote = (str) => `'${str.replace(/'/g, `'\\''`)}'`;

// Static Node script for the fake codex hang case: writes args, signals ready,
// and waits on fs.watch with no timers or shell sleeps (2027-01-01).
const HANG_SCRIPT = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "const argsFile = process.env.ARGS_FILE;",
  "const watchDir = process.env.WATCH_DIR;",
  "const signalDir = process.env.SIGNAL_DIR;",
  "const readyName = process.env.READY_NAME;",
  "const args = process.argv.slice(2);",
  "fs.writeFileSync(argsFile, args.map((a) => `${a}\\n`).join(''));",
  "fs.watch(watchDir, () => {});",
  "fs.writeFileSync(path.join(signalDir, readyName), 'ready');",
].join('\n');

// Static preload wrapping child_process.execFile (and promisify.custom) so
// codexQueue tests run with timeout: 0 on the real child while verifying the
// exact options passed. When READY_NAME is set, waits for it via fs.watch,
// tracks ready/killAttempted/killSucceeded/childClosed in RECORD_FILE, and
// signals the child with options.killSignal ?? 'SIGTERM' to simulate a timeout
// deterministically. When SETTLE_LIMIT_MS is set, holds JS timers while real
// child I/O and fs.watch stay live (2027-01-01).
const EXECFILE_PRELOAD_SCRIPT = [
  "import assert from 'node:assert/strict';",
  "import childProcess from 'node:child_process';",
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { syncBuiltinESMExports } from 'node:module';",
  "import { performance } from 'node:perf_hooks';",
  "import { mock } from 'node:test';",
  "import { promisify } from 'node:util';",
  "const realSetImmediate = setImmediate;",
  "const turn = () => new Promise((resolve) => realSetImmediate(resolve));",
  "const origExecFile = childProcess.execFile;",
  "const recordFile = process.env.RECORD_FILE;",
  "const signalDir = process.env.SIGNAL_DIR;",
  "const readyName = process.env.READY_NAME;",
  "const pidFile = process.env.PID_FILE;",
  "const settleLimitMs = process.env.SETTLE_LIMIT_MS ? Number(process.env.SETTLE_LIMIT_MS) : null;",
  "if (settleLimitMs !== null) {",
  "  const startNow = Number(process.env.CLOCK_NOW) || Date.now();",
  "  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: startNow });",
  "  syncBuiltinESMExports();",
  "  mock.method(performance, 'now', () => Date.now());",
  "}",
  "const settle = async (turns) => {",
  "  for (let i = 0; i < turns; i += 1) await turn();",
  "};",
  "const finish = async (promise, what, limitMs) => {",
  "  let done = false;",
  "  const result = Promise.resolve(promise);",
  "  const mark = () => { done = true; };",
  "  result.then(mark, mark);",
  "  await settle(4);",
  "  for (let i = 0; i < limitMs && !done; i += 1) {",
  "    mock.timers.tick(1);",
  "    await settle(2);",
  "  }",
  "  assert.ok(done, `${what}: not within ${limitMs} ms of the test's clock`);",
  "  return result;",
  "};",
  "const watchForReady = (dir, name, child) => {",
  "  const target = path.join(dir, name);",
  "  let done = false;",
  "  let watcher = null;",
  "  const stop = () => {",
  "    if (done) return;",
  "    done = true;",
  "    try { watcher?.close(); } catch {}",
  "  };",
  "  const promise = new Promise((resolve) => {",
  "    const check = () => {",
  "      if (done) return;",
  "      if (fs.existsSync(target)) {",
  "        stop();",
  "        resolve(true);",
  "      }",
  "    };",
  "    const onExit = () => {",
  "      if (done) return;",
  "      stop();",
  "      resolve(false);",
  "    };",
  "    watcher = fs.watch(dir, check);",
  "    child.once('exit', onExit);",
  "    child.once('error', onExit);",
  "    check();",
  "    if (done) {",
  "      child.removeListener('exit', onExit);",
  "      child.removeListener('error', onExit);",
  "    }",
  "  });",
  "  return { promise, stop };",
  "};",
  "const recorded = [];",
  "const children = [];",
  "const watchers = [];",
  "const closedPromises = [];",
  "const persist = () => fs.writeFileSync(recordFile, JSON.stringify(recorded));",
  "const wrapped = (file, args, options, callback) => {",
  "  let argv = args;",
  "  let opts = options;",
  "  let cb = callback;",
  "  if (typeof argv === 'function') { cb = argv; argv = []; opts = {}; }",
  "  else if (typeof opts === 'function') { cb = opts; opts = {}; }",
  "  const entry = {",
  "    file,",
  "    args: Array.isArray(argv) ? [...argv] : [],",
  "    options: opts ? { timeout: opts.timeout, shell: opts.shell, killSignal: opts.killSignal } : null,",
  "    ready: false,",
  "    killAttempted: false,",
  "    killSucceeded: false,",
  "    childClosed: false,",
  "  };",
  "  recorded.push(entry);",
  "  persist();",
  "  const childOpts = opts ? { ...opts, timeout: 0 } : { timeout: 0 };",
  "  const child = origExecFile(file, argv, childOpts, cb);",
  "  if (child?.pid && pidFile) fs.writeFileSync(pidFile, String(child.pid));",
  "  children.push(child);",
  "  const closed = new Promise((resolve) => {",
  "    if (child.exitCode !== null || child.signalCode !== null) {",
  "      entry.childClosed = true;",
  "      persist();",
  "      resolve();",
  "      return;",
  "    }",
  "    child.once('close', () => {",
  "      entry.childClosed = true;",
  "      persist();",
  "      resolve();",
  "    });",
  "  });",
  "  closedPromises.push(closed);",
  "  if (signalDir && readyName) {",
  "    const readyWatch = watchForReady(signalDir, readyName, child);",
  "    watchers.push(readyWatch);",
  "    readyWatch.promise.then((ready) => {",
  "      if (!ready) return;",
  "      entry.ready = true;",
  "      if (child.exitCode === null && child.signalCode === null) {",
  "        entry.killAttempted = true;",
  "        entry.killSucceeded = child.kill(opts?.killSignal ?? 'SIGTERM') === true;",
  "      }",
  "      persist();",
  "    });",
  "    child.once('close', () => readyWatch.stop());",
  "  }",
  "  return child;",
  "};",
  "wrapped[promisify.custom] = (file, args, options) => {",
  "  let child;",
  "  const promise = new Promise((resolve, reject) => {",
  "    child = wrapped(file, args, options, (error, stdout, stderr) => {",
  "      if (error) {",
  "        error.stdout = stdout;",
  "        error.stderr = stderr;",
  "        reject(error);",
  "        return;",
  "      }",
  "      resolve({ stdout, stderr });",
  "    });",
  "  });",
  "  promise.child = child;",
  "  return promise;",
  "};",
  "childProcess.execFile = wrapped;",
  "syncBuiltinESMExports();",
  "globalThis[Symbol.for('heyfleet.testExecFile')] = {",
  "  hasChild: () => closedPromises.length > 0,",
  "  waitForChildrenClosed: () => Promise.all(closedPromises),",
  "  finish,",
  "  cleanup: async () => {",
  "    for (const w of watchers) w.stop();",
  "    for (const child of children) {",
  "      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');",
  "    }",
  "    await Promise.all(closedPromises);",
  "    if (settleLimitMs !== null) {",
  "      mock.timers.reset();",
  "      mock.restoreAll();",
  "      syncBuiltinESMExports();",
  "    }",
  "  },",
  "};",
].join('\n');

const CODEX_QUEUE_DRIVER_SCRIPT = [
  "const wakerUrl = process.env.WAKER_URL;",
  "const codexPath = process.env.CODEX_PATH;",
  "const timeoutMs = Number(process.env.TIMEOUT_MS);",
  "const chat = process.env.CHAT;",
  "const message = process.env.MESSAGE;",
  "const settleLimitMs = process.env.SETTLE_LIMIT_MS ? Number(process.env.SETTLE_LIMIT_MS) : null;",
  "const hook = globalThis[Symbol.for('heyfleet.testExecFile')];",
  "const { codexQueue } = await import(wakerUrl);",
  "let answer;",
  "try {",
  "  const answerPromise = codexQueue(codexPath, { timeoutMs })(chat, message);",
  "  answerPromise.catch(() => {});",
  "  if (settleLimitMs !== null && hook) {",
  "    if (hook.hasChild()) await hook.waitForChildrenClosed();",
  "    answer = await hook.finish(answerPromise, 'codexQueue to settle after kill', settleLimitMs);",
  "  } else {",
  "    answer = await answerPromise;",
  "  }",
  "} finally {",
  "  await hook?.cleanup();",
  "}",
  "process.stdout.write(JSON.stringify({ answer }));",
].join('\n');

// A fake bundled `codex` at <dir>/ChatGPT.app/Contents/Resources/codex-cli/codex:
// writes each argument on its own line to <dir>/args, then exits `code` (or,
// with hang, waits on fs.watch until signalled).
function fakeCodex(s, name, { code = 0, hang = false } = {}) {
  const dir = path.join(s.dir, name);
  const binDir = path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'codex');
  const argsFile = path.join(dir, 'args');
  const pidFile = path.join(dir, 'pid');
  if (hang) {
    const hangFile = path.join(dir, 'hang.mjs');
    fs.writeFileSync(hangFile, HANG_SCRIPT);
    fs.writeFileSync(
      file,
      `#!/bin/sh\necho $$ > ${shQuote(pidFile)}\nexec ${shQuote(process.execPath)} ${shQuote(hangFile)} "$@"\n`,
    );
  } else {
    fs.writeFileSync(file, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${argsFile}"\nexit ${code}\n`);
  }
  fs.chmodSync(file, 0o755);
  return { file, argsFile, pidFile };
}

async function runCodexQueueDriver(t, s, { codexPath, timeoutMs, chat = 'chat-1', message, argsFile, pidFile, hang = false }) {
  const preloadFile = path.join(s.dir, 'execfile-preload.mjs');
  const driverFile = path.join(s.dir, 'driver.mjs');
  const recordFile = path.join(s.dir, 'recorded.json');
  fs.writeFileSync(preloadFile, EXECFILE_PRELOAD_SCRIPT);
  fs.writeFileSync(driverFile, CODEX_QUEUE_DRIVER_SCRIPT);
  const env = {
    ...process.env,
    WAKER_URL: pathToFileURL(path.join(scriptsDir, 'waker.js')).href,
    CODEX_PATH: codexPath,
    TIMEOUT_MS: String(timeoutMs),
    CHAT: chat,
    MESSAGE: message,
    RECORD_FILE: recordFile,
  };
  if (argsFile) env.ARGS_FILE = argsFile;
  if (pidFile) env.PID_FILE = pidFile;
  if (hang) {
    const watchDir = path.join(s.dir, 'watch');
    const signalDir = path.join(s.dir, 'signal');
    fs.mkdirSync(watchDir, { recursive: true });
    fs.mkdirSync(signalDir, { recursive: true });
    env.WATCH_DIR = watchDir;
    env.SIGNAL_DIR = signalDir;
    env.READY_NAME = 'ready';
    env.CLOCK_NOW = String(NOW);
    // Count the simulated timeout once against the original < 10_000 ms total limit (2027-01-01).
    env.SETTLE_LIMIT_MS = String(10_000 - 1 - timeoutMs);
  }
  const proc = spawn(
    process.execPath,
    ['--import', pathToFileURL(preloadFile).href, driverFile],
    { stdio: ['ignore', 'pipe', 'pipe'], env },
  );
  let stdout = '';
  let stderr = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => { stdout += d; });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => { stderr += d; });
  const closed = new Promise((resolve) => proc.once('close', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await closed;
    if (!pidFile || !fs.existsSync(pidFile)) return;
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 1) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
  });
  const exit = await closed;
  assert.equal(exit.code, 0, `driver exited ${exit.code} (signal ${exit.signal}); stderr: ${stderr}`);
  const { answer } = JSON.parse(stdout);
  const recorded = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.equal(recorded.length, 1, 'execFile called once');
  assert.equal(recorded[0].file, codexPath);
  assert.deepEqual(recorded[0].args, ['queue', '--thread', chat, '--message', message]);
  assert.equal(recorded[0].options.timeout, timeoutMs);
  assert.equal(recorded[0].options.shell, false);
  assert.equal(recorded[0].options.killSignal, 'SIGKILL');
  return { answer, recorded: recorded[0] };
}

const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

test('codexQueue runs a real codex program: exit 0 gives true with the exact arguments', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-queue-');
  const codex = fakeCodex(s, 'ok', { code: 0 });
  const message = 'heyfleet: 1 unread for kq. "quoted" $HOME `x` *';
  const { answer } = await runCodexQueueDriver(t, s, { codexPath: codex.file, timeoutMs: 10_000, message, argsFile: codex.argsFile });
  assert.equal(answer, true);
  assert.equal(fs.readFileSync(codex.argsFile, 'utf8'), ['queue', '--thread', 'chat-1', '--message', message].join('\n') + '\n');
});

test('codexQueue runs a real codex program: exit 3 gives false', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-queue-');
  const codex = fakeCodex(s, 'fail', { code: 3 });
  const { answer } = await runCodexQueueDriver(t, s, { codexPath: codex.file, timeoutMs: 10_000, message: 'm', argsFile: codex.argsFile });
  assert.equal(answer, false);
  assert.ok(fs.existsSync(codex.argsFile), 'it did run');
});

test('codexQueue gives \'unknown\' when a real codex program runs past timeoutMs', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-queue-');
  const codex = fakeCodex(s, 'slow', { hang: true });
  const { answer, recorded } = await runCodexQueueDriver(t, s, {
    codexPath: codex.file, timeoutMs: 300, message: 'm', argsFile: codex.argsFile, pidFile: codex.pidFile, hang: true,
  });
  assert.equal(recorded.childClosed, true, 'child must close');
  assert.equal(recorded.ready, true, 'stand-in must report ready before exit');
  assert.equal(recorded.killAttempted, true, 'test must trigger the kill itself');
  assert.equal(recorded.killSucceeded, true, 'test-triggered kill must succeed');
  assert.equal(answer, 'unknown');
  assert.equal(fs.readFileSync(codex.argsFile, 'utf8'), ['queue', '--thread', 'chat-1', '--message', 'm'].join('\n') + '\n');
});

test('codexQueue gives false for a bundled codex path that does not exist', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-queue-');
  const missing = path.join(s.dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'codex');
  const { answer } = await runCodexQueueDriver(t, s, { codexPath: missing, timeoutMs: 10_000, message: 'm' });
  assert.equal(answer, false);
});
