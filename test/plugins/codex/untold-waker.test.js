// Tests that the Codex waker gives each of its five outcome lines to `log`
// with a second argument, { kind, chat, messages }, so that the background
// process can keep it for a tool server (plugins/codex/scripts/waker.js
// wakeDue and openWaiting).
// Requirement: openspec/changes/codex-mailroom-lives-with-the-app
//   (specs/harness-plugins/spec.md, scenario "A wake fails while no chat with
//   the plugin is loaded"), agreed by the maintainer on 2026-12-27; the
//   interface: not-queued, unknown, lost-before and lost-in-flight name the
//   notices this wake claimed for that chat, not-opened the chat's unread
//   notices at that moment; the text of each line is unchanged.
//
// Written from the requirement and the public interface only, before the code.
// Real stores and leases over two connections to one scratch store.db under
// <repo>/.tmp; a stand-in queue and opener.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, openWaiting } from '../../../plugins/codex/scripts/waker.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { setChat } from '../../../core/chats.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { T0, MINUTE, SECOND, DAY } from '../../core/helpers/messages.js';
import { codexStore, queueRecorder } from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const CHAT = '019b3a51-7d10-7c21-9a01-0a1b2c3d4e5f'; // a chat id as the app gives it
const FRONT_APP = { app: 'com.apple.finder', askedAt: NOW };
const T = { timeout: 30_000 };

const LINES = {
  'not-queued': (bot, chat) => `heyfleet: wake for ${bot} not queued to chat ${chat}; the hint shows at its next prompt`,
  unknown: (bot, chat) => `heyfleet: wake for ${bot} in chat ${chat} may not have been queued; its notices stay unread for inbox`,
  'lost-before': (bot, chat) => `heyfleet: lease lost before the wake for ${bot} was queued to chat ${chat}; nothing queued, nothing changed, this round stops; its notices stay unread for inbox`,
  'lost-in-flight': (bot, chat) => `heyfleet: lease lost while the wake for ${bot} was being queued to chat ${chat}; it may have been queued; nothing changed, this round stops`,
  'not-opened': (bot, chat) => `heyfleet: chat ${chat} could not be opened; its queued wake starts once the chat is open`,
};

// CHAT holds kq/home; two notices for kq are seeded.
async function world(t) {
  const s = scratch(t, 'issue121-wlog-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  assert.equal(setChat(ctx.store, { chat: CHAT, bot: 'kq', name: 'home', now: T0 - DAY }).status, 'set', 'set-up: the chat takes kq/home');
  const made = await ctx.seed([
    { n: 1, toBot: 'kq', wake: true, expires: T0 + DAY, body: 'the first secret body' },
    { n: 2, toBot: 'kq', wake: true, expires: T0 + DAY, body: 'the second secret body' },
  ], { now: NOW - SECOND });
  const calls = [];
  const log = (...args) => calls.push(args);
  return { s, ctx, store: ctx.store, ids: made.map((m) => m.id).sort(), calls, log };
}

// Another connection with a Lease that takes the lease over from a live holder.
function intruderOn(s, file) {
  const other = openStore(file);
  s.onCleanup(() => other.close());
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
  s.onCleanup(() => intruder.release());
  return { other, intruder };
}

// The real lease, with a hook right after each commit.
function afterEachCommit(real, afterCommit) {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          const result = target.commit(fn);
          afterCommit(result);
          return result;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// The one call of log for the chat: [line, detail], checked.
function assertOneDetailed(calls, kind, { bot = 'kq', chat = CHAT, messages }) {
  const about = calls.filter(([line]) => String(line).includes(chat));
  assert.equal(about.length, 1, `one line for the chat: ${JSON.stringify(calls)}`);
  const [line, detail, ...rest] = about[0];
  assert.equal(line, LINES[kind](bot, chat), 'the text is unchanged');
  assert.deepEqual(rest, [], 'two arguments');
  assert.ok(detail && typeof detail === 'object', `a second argument: ${JSON.stringify(about[0])}`);
  assert.deepEqual(Object.keys(detail).sort(), ['chat', 'kind', 'messages']);
  assert.equal(detail.kind, kind);
  assert.equal(detail.chat, chat);
  assert.ok(Array.isArray(detail.messages), 'messages is a list');
  assert.deepEqual([...detail.messages].sort(), [...messages].sort(), 'the message ids');
  assert.ok(!JSON.stringify(about[0]).includes('secret body'), 'no notice text');
}

test('a definite failure: log(line, { kind: not-queued, chat, messages: the claimed ids })', T, async (t) => {
  const w = await world(t);
  const q = queueRecorder(false);
  const tried = await wakeDue(w.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: w.log });
  assert.deepEqual(tried, [{ bot: 'kq', chat: CHAT, ok: false }], 'set-up: the queue failed');
  assertOneDetailed(w.calls, 'not-queued', { messages: w.ids });
});

test('an uncertain outcome: log(line, { kind: unknown, chat, messages: the claimed ids })', T, async (t) => {
  const w = await world(t);
  const q = queueRecorder('unknown');
  const tried = await wakeDue(w.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: w.log });
  assert.equal(tried[0]?.unknown, true, 'set-up: the outcome is unknown');
  assertOneDetailed(w.calls, 'unknown', { messages: w.ids });
});

test('the lease lost before the queue: log(line, { kind: lost-before, chat, messages: the claimed ids })', T, async (t) => {
  const w = await world(t);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  let taken = false;
  const claimed = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM announced WHERE chat_id = ?').get(CHAT).n;
  const lease = afterEachCommit(w.ctx.lease, () => {
    if (taken || claimed() === 0) return;
    taken = true;
    assert.equal(intruder.tryAcquire(), true, 'set-up: taken over right after the selection commit');
  });
  const q = queueRecorder(true);
  await wakeDue(w.store, { lease, queue: q.queue, now: NOW, log: w.log });
  assert.equal(taken, true, 'set-up: the selection was committed');
  assert.deepEqual(q.calls, [], 'set-up: nothing queued');
  assertOneDetailed(w.calls, 'lost-before', { messages: w.ids });
});

test('the lease lost while the queue is in flight: log(line, { kind: lost-in-flight, chat, messages: the claimed ids })', T, async (t) => {
  const w = await world(t);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let answer;
  const gate = new Promise((resolve) => { answer = resolve; });
  const queue = async () => {
    entered();
    return gate;
  };
  const round = wakeDue(w.store, { lease: w.ctx.lease, queue, now: NOW, log: w.log });
  await started;
  await waitFor(() => intruder.tryAcquire() === true, { timeoutMs: 3000, intervalMs: 2, what: 'the intruder to take the lease' });
  answer(true);
  await round;
  assertOneDetailed(w.calls, 'lost-in-flight', { messages: w.ids });
});

test('a chat that could not be opened: log(line, { kind: not-opened, chat, messages: the chat\'s unread notices })', T, async (t) => {
  const w = await world(t);
  const q = queueRecorder(true);
  const queued = await wakeDue(w.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: w.log, opens: true });
  assert.deepEqual(queued, [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: the line waits');
  // A third notice arrives later: it is unread too when the open fails.
  const [third] = await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true, expires: T0 + DAY, body: 'the third secret body' }], { now: NOW + SECOND });
  const opened = [];
  const opener = {
    behind: async () => FRONT_APP,
    open: async (chat) => {
      opened.push(chat);
      return false;
    },
  };
  const result = await openWaiting(w.store, { lease: w.ctx.lease, opener, now: NOW + 31 * SECOND, log: w.log });
  assert.equal(result, null, 'set-up: not opened');
  assert.deepEqual(opened, [CHAT], 'set-up: the open was tried');
  assertOneDetailed(w.calls, 'not-opened', { messages: [...w.ids, third.id] });
});

test('a queued wake logs nothing', T, async (t) => {
  const w = await world(t);
  const q = queueRecorder(true);
  await wakeDue(w.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, log: w.log });
  assert.deepEqual(w.calls, []);
});
