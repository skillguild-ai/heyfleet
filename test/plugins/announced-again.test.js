// Each app tells a chat again of what it left unread, in the app's own way
// (2026-12-24): Claude Code by its waiter and its prompt hook, Codex, Copilot and
// Antigravity by their wakers and their hint hooks. Orca does not: there each
// message comes as a mail of its own, and none may come twice.
// Spec: message-delivery "A chat is told by a fixed hint, as the wake table says".
// The rules of taking back: test/core/announced-again.test.js.
//
// Each app is run with its own copy of the core, the one it ships with. Every
// waker is given a stand-in for the app: nothing is started here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scratch, repoRoot } from '../core/helpers/procs.js';
import { A, T0, MINUTE, HOUR, DAY, ACCOUNT_A } from '../core/helpers/messages.js';
import { setChat } from '../../core/chats.js';
import * as claude from '../claude-code/helpers.js';
import * as codex from './codex/helpers.js';
import * as copilot from './copilot/helpers.js';
import { sendRecorder as copilotSends } from './copilot/waker-helpers.js';
import * as antigravity from './antigravity/helpers.js';
import * as orca from './orca/helpers.js';

const T = { timeout: 60_000 };
const FIVE = 5 * MINUTE;
const load = (...parts) => import(pathToFileURL(path.join(repoRoot, 'plugins', ...parts)).href);

// The count a chat was told, or null: from a line that begins with the hint, in a
// message, in a hook's JSON or in what the waiter prints.
const toldIn = (text) => {
  const found = /heyfleet: (\d+) unread for kb(?![a-z0-9-])/.exec(text ?? '');
  return found ? Number(found[1]) : null;
};
const toldBy = (calls, before) => {
  assert.ok(calls.length - before <= 1, 'one message at most');
  return calls.length > before ? toldIn(calls.at(-1)[1]) : null;
};

function storeOf(t, make) {
  const s = scratch(t, 'again-');
  const home = path.join(s.dir, 'home');
  return { s, home, ctx: make(s, home) };
}
const seedThree = (ctx) => ctx.seed([1, 2, 3].map((n) => ({ n, toBot: 'kb', wake: true, expires: T0 + DAY })));

// Each gives: chat, start (the clock at the start), store, folder (its plugin
// folder), app (as in its address), onInboxRead (as its tool server passes it),
// and two ways to tell the chat, each (now) => the count told, or null.
const APPS = {
  async 'Claude Code'(t) {
    const ctx = claude.makeHome(t, { prefix: 'again-' });
    const db = claude.holdStore(ctx);
    for (let i = 0; i < 3; i += 1) await db.put({ wake: true });
    const { waiter, promptHook } = await claude.plugin();
    const env = claude.envOf(ctx.home, claude.ON_ENV);
    const chat = 'chat-1';
    return {
      chat, start: Date.now(), store: db.store, folder: 'claude-code', app: 'claude-code',
      ways: {
        waiter: async (now) => toldIn((await waiter({
          env, home: ctx.home, input: claude.stopInput(chat), parentPid: 4_100_001, selfPid: 4_100_002, isAlive: () => true,
          pollMs: 20, lifetimeMs: 300, now: () => now,
        })).stderr),
        'prompt hook': async (now) => toldIn(await promptHook({
          env, home: ctx.home, input: claude.promptInput(chat), parentPid: 4_100_001, isAlive: () => true, now: () => now,
        })),
      },
    };
  },
  async Codex(t) {
    const { s, home, ctx } = storeOf(t, codex.codexStore);
    await seedThree(ctx);
    const { wakeDue, inboxRead } = await load('codex', 'scripts', 'waker.js');
    const { hintFor } = await load('codex', 'scripts', 'hint.js');
    const transcriptPath = codex.transcript(s.dir, 'Codex Desktop');
    const chat = 'chat-1';
    const { queue, calls } = codex.queueRecorder(true);
    return {
      chat, start: T0 + 3 * MINUTE, store: ctx.store, folder: 'codex', app: 'codex',
      onInboxRead: (store, id) => inboxRead(store, id),
      ways: {
        waker: async (now) => {
          const before = calls.length;
          await wakeDue(ctx.store, { lease: ctx.lease, queue, now, log: () => {} });
          return toldBy(calls, before);
        },
        'prompt hook': async (now) => toldIn(hintFor({ input: codex.hookInput({ session: chat, transcriptPath }), env: {}, home, now })),
      },
    };
  },
  async 'GitHub Copilot'(t) {
    const { home, ctx } = storeOf(t, copilot.copilotStore);
    await seedThree(ctx);
    const { wakeDue, clearWake } = await load('copilot', 'core', 'copilot-waker.js');
    const { sessionStartFor } = await copilot.loadSessionStart();
    const chat = copilot.CHAT_1;
    const { send, calls } = copilotSends(true);
    return {
      chat, start: T0 + 3 * MINUTE, store: ctx.store, folder: 'copilot', app: 'copilot',
      onInboxRead: (store, id) => clearWake(store, id),
      ways: {
        waker: async (now) => {
          const before = calls.length;
          await wakeDue(ctx.store, { lease: ctx.lease, send, now, log: () => {} });
          return toldBy(calls, before);
        },
        'session start hook': async (now) => toldIn(sessionStartFor({
          input: copilot.sessionStartInput({ sessionId: chat }), env: {}, home, now, ...copilot.lookups(copilot.appAncestry()),
        })),
      },
    };
  },
  async Antigravity(t) {
    const { home, ctx } = storeOf(t, antigravity.antigravityStore);
    await seedThree(ctx);
    const { wakeDue } = await antigravity.loadWaker();
    const { preInvocationFor } = await antigravity.loadPreInvocation();
    const chat = 'conv-1';
    const { sendMessage, calls } = antigravity.sendRecorder(true);
    const { checkChat } = antigravity.checkRecorder();
    return {
      chat, start: T0 + 3 * MINUTE, store: ctx.store, folder: 'antigravity', app: 'antigravity',
      ways: {
        waker: async (now) => {
          const before = calls.length;
          await wakeDue(ctx.store, { lease: ctx.lease, checkChat, sendMessage, now, log: () => {} });
          return toldBy(calls, before);
        },
        'invocation hook': async (now) => toldIn(preInvocationFor({ input: antigravity.preInvocationInput({ conversationId: chat }), env: {}, home, now })),
      },
    };
  },
};

// The app's own tools on that store, with the clock that the test moves.
async function toolsOf(a, time) {
  const { createTools } = await load(a.folder, 'core', 'tools.js');
  const { announceAgain } = await load(a.folder, 'core', 'notices.js');
  const tools = createTools({
    store: a.store, identity: A, address: `owner/mac-a/${a.app}`, account: ACCOUNT_A, clock: () => time.now,
    ...(a.onInboxRead ? { onInboxRead: a.onInboxRead } : {}),
  });
  return { tools, again: () => announceAgain(a.store, { now: time.now }) };
}

for (const [app, make] of Object.entries(APPS)) {
  for (const way of [0, 1]) {
    test(`${app}: told, reads one of three, is told again after five minutes by the ${['waker', 'hook'][way]}, and not a third time`, T, async (t) => {
      const a = await make(t);
      assert.equal(setChat(a.store, { chat: a.chat, bot: 'kb', name: 'home', now: a.start }).status, 'set', 'set-up');
      const time = { now: a.start };
      const { tools, again } = await toolsOf(a, time);
      const tell = () => Object.values(a.ways)[way](time.now);

      assert.equal(await tell(), 3);
      time.now += 1000;
      assert.equal(await tell(), null, 'once');

      const read = await tools.inbox({}, { chat: a.chat });
      assert.equal(read.notices.length, 1);
      const answered = time.now;
      time.now = answered + FIVE - 1;
      assert.equal(again(), 0);
      assert.equal(await tell(), null, 'not before the five minutes');

      time.now = answered + FIVE;
      assert.equal(again(), 1);
      assert.equal(await tell(), 2, 'told again, with what waits now');

      // It reads nothing: no third time, also long after the hold of a wake is over.
      for (const after of [FIVE, HOUR, 10 * HOUR]) {
        time.now = answered + FIVE + after;
        assert.equal(again(), 0);
        assert.equal(await tell(), null, `not a third time, ${after / MINUTE} minutes later`);
      }

      // But when it reads the next one and stops again, it is told of the last one.
      assert.equal((await tools.inbox({}, { chat: a.chat })).notices.length, 1);
      time.now += FIVE;
      assert.equal(again(), 1);
      assert.equal(await tell(), 1);
    });
  }

  test(`${app}: what is taken back is told by one of its two ways, not by both`, T, async (t) => {
    for (const order of [[0, 1], [1, 0]]) {
      const a = await make(t);
      setChat(a.store, { chat: a.chat, bot: 'kb', name: 'home', now: a.start });
      const time = { now: a.start };
      const { tools, again } = await toolsOf(a, time);
      const ways = Object.values(a.ways);
      assert.equal(await ways[order[0]](time.now), 3, 'set-up');
      await tools.inbox({}, { chat: a.chat });
      time.now += FIVE;
      assert.equal(again(), 1);
      assert.deepEqual([await ways[order[0]](time.now), await ways[order[1]](time.now + 1000)], [2, null], `${Object.keys(a.ways)[order[0]]} first`);
    }
  });
}

test('Orca: a mail whose delivery was not certain is not sent again because its chat read another one', T, async (t) => {
  const { ctx } = storeOf(t, orca.orcaStore);
  const { wakeDue } = await load('orca', 'lib', 'waker.js');
  const made = await seedThree(ctx);
  orca.holdHome(ctx.store, 'kb');
  const chat = 'orca-home:kb';
  const time = { now: T0 + 3 * MINUTE };
  const { tools, again } = await toolsOf({ store: ctx.store, folder: 'orca', app: 'orca' }, time);
  const sent = [];
  const bots = new Map([['kb', { name: 'kb', id: orca.KB_ID, path: '/Users/someone/.orca/bots/kb' }]]);
  const wake = () => wakeDue(ctx.store, {
    lease: ctx.lease, bots, now: time.now, log: () => {},
    deliver: async (mail) => {
      sent.push(mail);
      return { outcome: 'uncertain' };
    },
  });
  await wake();
  assert.equal(sent.length, 3, 'each message is a mail of its own');
  assert.deepEqual(made.map((m) => orca.messageState(ctx.store, m.id)), ['unread', 'unread', 'unread'], 'set-up: it may have arrived');
  assert.equal((await tools.inbox({}, { chat })).notices.length, 1);
  for (const after of [FIVE, HOUR]) {
    time.now = T0 + 3 * MINUTE + after;
    assert.equal(again(), 0);
    await wake();
    assert.equal(sent.length, 3, 'no mail comes twice');
  }
});
