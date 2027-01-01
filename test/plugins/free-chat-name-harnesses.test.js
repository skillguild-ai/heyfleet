// Harness-level tests for freeing a held chat name across all five plugins:
//   - Orca tool server (plugins/orca/bin/server.js): friends free skips
//     callerOf(), allows <bot>/<chat> from any Orca chat, refuses <bot>/home
//     (orca-home:<bot>), and enforces Orca reuse eligibility (workers and
//     other bots still cannot take another bot's named chat)
//   - Copilot waker & sessionStart hook (core/copilot-waker.js,
//     plugins/copilot/scripts/session-start.js): no new wake/hint/NO_TOOLS_LINE
//     after free, waiting waits:true row preserved through its 5-minute window
//     so immediate same-chat reuse sends zero duplicate second line
//   - Codex waker, hint.js & tool-hint.js (plugins/codex/scripts/hint.js,
//     waker.js, tool-hint.js): no new wake/open/tool-hint after free, two-line
//     nameless start in hint.js retires ONLY the matching started line while
//     preserving a later waiting retry line and its queueId (verified for both
//     immediate reuse zero-duplicate AND zero-unread sweep withdrawal), plus
//     single-line nameless start clearing the row so next name is not held up
//   - Orca Claude Code reopener (plugins/orca/lib/reopen.js): final
//     synchronous Home binding check right after await idleMs() immediately
//     before open(), restoring/removing the attempt via putBack() and making
//     zero open() calls when the binding disappears during idleMs()
//   - Already-dispatched Orca delivery (plugins/orca/lib/waker.js): delivery
//     accepted after free still marks read and queues its genuine read receipt
//   - Claude Code waiter, promptHook & toolHook (plugins/claude-code/lib/plugin.js):
//     waiter exits quietly on its next successful poll when still nameless and
//     clears its own claude-code/waiter/<id> row
//   - Antigravity waker & pre-invocation hook (plugins/antigravity/): skips
//     freed chat, including when freed during async checkConversation before
//     claimForSend
//   - All five plugins' hooks.json registrations stay unchanged (Codex stays
//     at 3 registered hooks, friends never matched by ticket hooks)
//
// Spec: openspec/changes/free-chat-name/specs/{identity-and-friends,harness-plugins}/spec.md
//   and openspec/changes/free-chat-name/design.md (2026-12-31).
//
// Written by a separate test author before implementation. Zero real-time
// sleeps or deadlines: fixed timestamps, injected clocks, fake timers
// (t.mock.timers), and explicit deferred gates only.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as chats from '../../core/chats.js';
import * as copilotWaker from '../../core/copilot-waker.js';
import * as codexWaker from '../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../plugins/codex/scripts/hint.js';
import { toolHintFor } from '../../plugins/codex/scripts/tool-hint.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { wakeDue as orcaWakeDue } from '../../plugins/orca/lib/waker.js';
import { attemptCount, claimAnnouncements } from '../../core/notices.js';
import { repoRoot, scratch } from '../core/helpers/procs.js';
import { T0, SECOND, MINUTE, HOUR } from '../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { codexStore, transcript, hookInput, setIdentity } from './codex/helpers.js';
import { claimedIds } from './copilot/waker-helpers.js';
import {
  CHAT_1 as COPILOT_CHAT_1,
  loadSessionStart,
  appAncestry,
  lookups,
  sessionStartInput,
  copilotStore,
  envWithoutOrca,
} from './copilot/helpers.js';
import {
  KQ_ID, HELPER_ID, HOME_S, OWN_S, OWN2_S, WORKER_S, HELPER_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, workerChat, fakeOrca, orcaStore, holdHome, messageState,
} from './orca/helpers.js';
import {
  world as reopenWorld,
  assertNothing as assertReopenNothing,
  assertOpened as assertReopenOpened,
  reopenKey,
  GAP as REOPEN_GAP,
  MIN as REOPEN_MIN,
  HOUR as REOPEN_HOUR,
  T0 as REOPEN_T0,
} from './orca/reopen-world.js';
import {
  plugin as claudePlugin,
  makeHome as makeClaudeHome,
  holdStore as holdClaudeStore,
  envOf as claudeEnvOf,
  ON_ENV as CLAUDE_ON_ENV,
  promptInput as claudePromptInput,
  stopInput as claudeStopInput,
  postToolInput as claudePostToolInput,
  advance,
  follow,
  endsIn,
} from '../claude-code/helpers.js';
import {
  loadWaker as loadAntigravityWaker,
  loadPreInvocation as loadAntigravityPreInvocation,
  antigravityStore,
  preInvocationInput,
  sendRecorder,
  checkRecorder,
} from './antigravity/helpers.js';

const T = { timeout: 30_000 };
const NOW = T0 + 10 * MINUTE;
const AGAIN = 5 * MINUTE;
const EXPIRES = NOW + 2 * HOUR;
const CHAT1 = '019b3a51-f001-7000-8000-000000000001';
const CHAT2 = '019b3a51-f002-7000-8000-000000000002';
const CHAT_OTHER = '019b3a51-f003-7000-8000-000000000003';

function requireFreeChat() {
  assert.equal(typeof chats.freeChat, 'function', 'core/chats.js must export freeChat()');
  return chats.freeChat;
}

function defer() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const textOf = (result) => result.content.map((c) => c.text).join('');

// ============================================================ 1. Orca tool server

test('Orca tool server skips callerOf() for friends free, allows <bot>/<chat> from any Orca chat, refuses <bot>/home, and keeps Orca reuse eligibility', T, async (t) => {
  const s = scratch(t, 'free-orca-srv-');
  const home = path.join(s.dir, 'home');
  const base = NOW;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const helper = makeBotFolder(home, 'shop-helper', HELPER_ID);
  holdHome(ctx.store, 'kq');
  holdHome(ctx.store, 'shop-helper');
  chats.setChat(ctx.store, { chat: OWN_S, bot: 'kq', name: 'review', now: base });
  ctx.lease.release();

  const kqChats = chatsOf('kq', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }, { id: OWN2_S, home: false }]);
  const helperChats = chatsOf('Shop Helper', [{ id: HELPER_S, home: true }]);
  const fake = fakeOrca({
    ps: psOf([
      botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S), ownChat(OWN2_S), workerChat(WORKER_S)]),
      botHome(helper.path, 'Shop Helper', [ownChat(HELPER_S)]),
    ]),
    chats: { [KQ_ID]: kqChats, kq: kqChats, [HELPER_ID]: helperChats, 'shop-helper': helperChats },
  });

  // Spy orca CLI that counts every invocation.
  const orcaCalls = [];
  const spyOrca = async (args) => {
    orcaCalls.push(args);
    return fake.orca(args);
  };

  const serve = async (env, orca = spyOrca) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: null });
    const server = await startOrcaToolServer({ home, env, orca, input, output, submitTimeoutMs: 300 });
    s.onCleanup(async () => {
      client.end();
      await server.closed;
    });
    await client.initialize();
    return client;
  };

  // Client belonging to shop-helper (a DIFFERENT bot), calling friends free on kq/home and kq/review.
  const otherBotClient = await serve({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: HELPER_S });
  assert.equal(orcaCalls.length, 0);

  // Verify Orca's tool server exposes action 'free' and mailbox on friends.
  const listed = (await otherBotClient.request('tools/list')).result.tools;
  const friendsDef = listed.find((d) => d.name === 'friends');
  assert.ok(friendsDef?.inputSchema?.properties?.action?.enum?.includes('free'), 'Orca friends schema must include action free');
  assert.equal(friendsDef?.inputSchema?.properties?.mailbox?.type, 'string', 'Orca friends schema must include mailbox');

  // Refusing <bot>/home (orca-home:kq) without invoking callerOf() / orca CLI.
  const homeRefused = await otherBotClient.call('friends', { action: 'free', mailbox: 'kq' });
  assert.equal(homeRefused.isError, true, `kq/home refused: ${textOf(homeRefused)}`);
  assert.match(textOf(homeRefused), /Home Chat.*cannot be freed/i, textOf(homeRefused));
  assert.deepEqual(orcaCalls, [], 'friends free must skip callerOf() (zero orca CLI calls on refusal)');
  assert.deepEqual(chats.chatIdentity(ctx.store, 'orca-home:kq'), { bot: 'kq', name: 'home' }, 'orca-home:kq stays');

  // Freeing another bot's named chat kq/review skips callerOf() too!
  const freed = await otherBotClient.call('friends', { action: 'free', mailbox: 'kq/review' });
  assert.notEqual(freed.isError, true, `kq/review freed: ${textOf(freed)}`);
  assert.ok(textOf(freed).includes(`Freed kq/review from chat ${OWN_S}.`), textOf(freed));
  assert.deepEqual(orcaCalls, [], 'friends free must skip callerOf() (zero orca CLI calls on free)');
  assert.equal(chats.chatIdentity(ctx.store, OWN_S), null, 'kq/review freed');

  // Immediate reuse eligibility:
  // 1) A worker of kq STILL cannot take kq/review.
  const workerClient = await serve({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: WORKER_S });
  const workerTry = await workerClient.call('whoami', { name: 'kq', chat: 'review' });
  assert.equal(workerTry.isError, true, `worker refused: ${textOf(workerTry)}`);
  assert.equal(chats.chatIdentity(ctx.store, WORKER_S), null);

  // 2) A chat of shop-helper STILL cannot take kq/review.
  const otherBotTry = await otherBotClient.call('whoami', { name: 'kq', chat: 'review' });
  assert.equal(otherBotTry.isError, true, `other bot refused: ${textOf(otherBotTry)}`);
  assert.equal(chats.chatIdentity(ctx.store, HELPER_S), null);

  // 3) Another own chat of kq (OWN2_S) CAN immediately take the freed kq/review.
  const own2Client = await serve({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: OWN2_S });
  const took = await own2Client.call('whoami', { name: 'kq', chat: 'review' });
  assert.notEqual(took.isError, true, `kq own chat takes freed name: ${textOf(took)}`);
  assert.deepEqual(chats.chatIdentity(ctx.store, OWN2_S), { bot: 'kq', name: 'review' });
});

// ============================================================ 2. Copilot waker & session-start

// Direct test of the core/copilot-waker.js waiting-row preservation fix (fails
// on unmodified origin/main because sweep drops a waits:true record once its
// earlier notices route away).
test('Copilot waker preserves a waiting waits:true wake record through its 5-minute window when earlier notices route away, preventing a duplicate second line on immediate same-chat reuse', T, async (t) => {
  const s = scratch(t, 'free-copilot-waits-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  const { store, lease } = ctx;
  const START = T0 + 10 * MINUTE;
  const at = (m) => START + m * MINUTE;
  const sends = [];
  let now = START;
  const send = async (chat, text, options = {}) => {
    sends.push({ at: now, chat, text });
    if (sends.length === 1) options.waits?.();
    return true;
  };
  const round = (when) => {
    now = when;
    return copilotWaker.wakeDue(store, { lease, send, now: when, log: () => {} });
  };

  await setIdentity(store, CHAT1, 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq', wake: true, created: at(0), expires: at(120) }], { now: at(0) });
  await round(at(0));
  assert.equal(sends.length, 1, 'set-up: line 1 sent and waiting');

  // Move kq/home away so CHAT1 is nameless and notice 1 routes away from CHAT1.
  chats.setChat(store, { chat: CHAT_OTHER, bot: 'kq', now: at(1) });
  await round(at(1));
  assert.equal(sends.length, 2, 'set-up: CHAT_OTHER received its own wake for kq/home');
  assert.equal(
    copilotWaker.wakeRecords(store, CHAT1).some((w) => w.waits === true),
    true,
    'waiting waits:true record on CHAT1 must survive sweep within its 5-minute window',
  );

  // CHAT1 immediately reuses another mailbox qa/home with a new unread notice B.
  await setIdentity(store, CHAT1, 'qa');
  const [b] = await ctx.seed([{ n: 2, toBot: 'qa', wake: true, created: at(2), expires: at(120) }], { now: at(2) });
  await round(at(2));

  const chat1Sends = sends.filter((x) => x.chat === CHAT1);
  assert.equal(chat1Sends.length, 1, 'ZERO duplicate second line on CHAT1 while line 1 still waits');
  assert.ok(claimedIds(store, CHAT1).includes(b.id), 'notice B claimed under waiting line 1');
  assert.equal(attemptCount(store, { messageId: b.id, chat: CHAT1, channel: 'send' }), 1, 'notice B attempt recorded');

  // At minute 5 (end of waiting window), the shared retry fires once for B.
  await round(at(4));
  assert.equal(sends.filter((x) => x.chat === CHAT1).length, 1, 'still no duplicate before minute 5');
  await round(at(5));
  assert.equal(sends.filter((x) => x.chat === CHAT1).length, 2, 'shared retry at minute 5');
});

test('Copilot after freeChat: nameless chat gets zero wakes and sessionStart returns {}, immediate reuse sends zero duplicate line, and expired waiting row clears after 5 minutes', T, async (t) => {
  const freeChat = requireFreeChat();
  const s = scratch(t, 'free-copilot-e2e-');
  const home = path.join(s.dir, 'home');
  const ctx = copilotStore(s, home);
  const { store, lease } = ctx;
  const START = T0 + 10 * MINUTE;
  const at = (m) => START + m * MINUTE;
  const sends = [];
  let now = START;
  const send = async (chat, text, options = {}) => {
    sends.push({ at: now, chat, text });
    if (sends.length === 1) options.waits?.();
    return true;
  };

  chats.setChat(store, { chat: COPILOT_CHAT_1, bot: 'kq', now: at(0) });
  await ctx.seed([{ n: 1, toBot: 'kq', wake: true, created: at(0), expires: at(120) }], { now: at(0) });
  await copilotWaker.wakeDue(store, { lease, send, now: at(0), log: () => {} });
  assert.equal(sends.length, 1);

  // Free kq/home -> copilot-wake-chat preserved, sessionStart returns {} (no hint, no NO_TOOLS_LINE).
  assert.equal(freeChat(store, { bot: 'kq', now: at(1) }).status, 'freed');
  const { sessionStartAnswer } = await loadSessionStart();
  const anc = lookups(appAncestry());
  const hookOut = await sessionStartAnswer({
    input: { ...sessionStartInput({ sessionId: COPILOT_CHAT_1 }), source: 'resume' },
    env: envWithoutOrca(),
    home,
    now: at(1),
    ...anc,
    isAlive: () => false,
    sleep: async () => {},
  });
  assert.equal(hookOut, '{}', 'freed Copilot chat gets {} on sessionStart resume (no hint, no NO_TOOLS_LINE)');

  // Sweep while nameless at minute 1: zero new wakes, waiting record kept.
  await copilotWaker.wakeDue(store, { lease, send, now: at(1), log: () => {} });
  assert.equal(sends.length, 1);
  assert.equal(copilotWaker.wakeRecords(store, COPILOT_CHAT_1).length, 1);

  // Reuse immediately at minute 2 with qa/home -> zero duplicate second line.
  chats.setChat(store, { chat: COPILOT_CHAT_1, bot: 'qa', now: at(2) });
  await ctx.seed([{ n: 2, toBot: 'qa', wake: true, created: at(2), expires: at(120) }], { now: at(2) });
  await copilotWaker.wakeDue(store, { lease, send, now: at(2), log: () => {} });
  assert.equal(sends.length, 1, 'no duplicate second line after freeChat + immediate reuse');

  // Free qa/home and advance past 5-minute window: waiting record clears cleanly on sweep.
  assert.equal(freeChat(store, { bot: 'qa', now: at(3) }).status, 'freed');
  await copilotWaker.wakeDue(store, { lease, send, now: at(6), log: () => {} });
  assert.deepEqual(copilotWaker.wakeRecords(store, COPILOT_CHAT_1), [], 'expired waiting record dropped after 5-minute window');
});

// ============================================================ 3. Codex waker, hint.js & tool-hint.js

function codexWorld(t, prefix = 'free-codex-') {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  let seq = 0;
  return {
    s,
    home,
    ctx,
    store: ctx.store,
    lease: ctx.lease,
    desktop,
    async seedOne({ toBot = 'kq', toChat = '', wake = true, created = NOW, expires = EXPIRES } = {}) {
      seq += 1;
      const [made] = await ctx.seed([{ n: seq, toBot, toChat, wake, created, expires }], { now: created });
      return made;
    },
    prompt: (chat, prompt, at) =>
      hintFor({ input: hookInput({ session: chat, transcriptPath: desktop, prompt }), env: {}, home, now: at }),
    toolHint: (chat, at) =>
      toolHintFor({
        input: {
          session_id: chat,
          transcript_path: desktop,
          hook_event_name: 'PostToolUse',
          cwd: '/Users/someone/project',
          turn_id: 'turn-1',
          tool_name: 'shell',
        },
        env: {},
        home,
        now: at,
      }),
  };
}

// Direct test of the plugins/codex/scripts/hint.js + waker.js two-line nameless
// retirement fix (fails on unmodified origin/main because hint.js calls
// clearWake and wipes the still-waiting retry line and its queueId!).
test('Codex two-line nameless start in hint.js retires ONLY the matching started line and preserves the waiting retry line and queueId for (a) immediate reuse and (b) sweep withdrawal', T, async (t) => {
  // Branch (a): immediate reuse with another mailbox and unread notice -> ZERO duplicate third line!
  await t.test('branch (a): immediate reuse queues zero duplicate third line', async (st) => {
    const w = codexWorld(st, 'free-codex-2line-reuse-');
    await setIdentity(w.store, CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq', created: NOW });

    const queued = [];
    const queue = async (chat, text) => {
      const id = `sub-${queued.length + 1}`;
      queued.push({ chat, text, id });
      return { ok: true, queueId: id };
    };

    // t = 0: initial wake line 1 (sub-1).
    await codexWaker.wakeDue(w.store, { lease: w.lease, queue, now: NOW, log: () => {} });
    // t = 300s: 5-minute retry line 2 (sub-2).
    await codexWaker.wakeDue(w.store, { lease: w.lease, queue, now: NOW + AGAIN, log: () => {} });
    assert.deepEqual(
      codexWaker.wakeRecords(w.store, CHAT1).map((r) => r.queueId),
      ['sub-1', 'sub-2'],
      'set-up: line 1 and retry line 2 queued',
    );
    const line1Text = queued[0].text;

    // Make CHAT1 nameless while preserving codex-wake-chat:CHAT1.
    chats.setChat(w.store, { chat: CHAT_OTHER, bot: 'kq', now: NOW + AGAIN + 5 * SECOND });

    // Line 1 starts in CHAT1 while nameless: hint.js MUST block line 1 and keep line 2 + sub-2!
    const out = w.prompt(CHAT1, line1Text, NOW + AGAIN + 10 * SECOND);
    assert.notEqual(out, '', 'stale wake line 1 blocked');
    assert.equal(JSON.parse(out).decision, 'block');
    const kept = codexWaker.wakeRecords(w.store, CHAT1);
    assert.equal(kept.length, 1, 'only line 1 retired; retry line 2 preserved');
    assert.equal(kept[0].queueId, 'sub-2', 'retry line 2 keeps its queueId');

    // Immediate reuse on CHAT1 with qa/home and new unread notice -> ZERO duplicate third line!
    await setIdentity(w.store, CHAT1, 'qa');
    await w.seedOne({ toBot: 'qa', created: NOW + AGAIN + 15 * SECOND });
    const countBefore = queued.filter((q) => q.chat === CHAT1).length;
    await codexWaker.wakeDue(w.store, { lease: w.lease, queue, now: NOW + AGAIN + 20 * SECOND, log: () => {} });
    assert.equal(queued.filter((q) => q.chat === CHAT1).length, countBefore, 'zero duplicate third line queued on CHAT1');
  });

  // Branch (b): stays nameless (0 unread at sweep) -> wakeDue STILL withdraws retry's queueId sub-2!
  await t.test('branch (b): zero unread at sweep still withdraws retry queueId via dequeue', async (st) => {
    const w = codexWorld(st, 'free-codex-2line-withdraw-');
    await setIdentity(w.store, CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq', created: NOW });

    const queued = [];
    const queue = async (chat, text) => {
      const id = `sub-${queued.length + 1}`;
      queued.push({ chat, text, id });
      return { ok: true, queueId: id };
    };

    await codexWaker.wakeDue(w.store, { lease: w.lease, queue, now: NOW, log: () => {} });
    await codexWaker.wakeDue(w.store, { lease: w.lease, queue, now: NOW + AGAIN, log: () => {} });
    const line1Text = queued[0].text;

    chats.setChat(w.store, { chat: CHAT_OTHER, bot: 'kq', now: NOW + AGAIN + 5 * SECOND });
    const out = w.prompt(CHAT1, line1Text, NOW + AGAIN + 10 * SECOND);
    assert.equal(JSON.parse(out).decision, 'block');
    assert.deepEqual(
      codexWaker.wakeRecords(w.store, CHAT1).map((r) => r.queueId),
      ['sub-2'],
      'retry line 2 and its queueId survive nameless start of line 1',
    );

    const dequeued = [];
    await codexWaker.wakeDue(w.store, {
      lease: w.lease,
      queue,
      dequeue: async (chat, id) => {
        dequeued.push([chat, id]);
        return true;
      },
      now: NOW + AGAIN + 20 * SECOND,
      log: () => {},
    });
    assert.deepEqual(dequeued, [[CHAT1, 'sub-2']], 'sweep still withdraws retry submission ID sub-2');
    assert.deepEqual(codexWaker.wakeRecords(w.store, CHAT1), [], 'withdrawn retry line removed');
  });

  // Branch (c): FIFO earlier unstarted non-pending line and legacy text === null line retirement while preserving later retry line.
  await t.test('branch (c): FIFO earlier unstarted line and legacy text===null line retired while preserving later retry line', async (st) => {
    const w = codexWorld(st, 'free-codex-fifo-');
    const wake1 = codexWaker.wakeMessage('kq', 1);
    const wake2 = codexWaker.wakeMessage('kq', 1, { again: true });
    // Seed a wake row with: an earlier legacy (text: null) unstarted line, a matching wake1 line, and a later retry wake2 line.
    w.store.setState(
      `codex-wake-chat:${CHAT1}`,
      JSON.stringify({
        chat: CHAT1,
        shown: ['m-old'],
        lines: [
          { token: 'tok-0', text: null, ids: ['m-old'], at: NOW - 10 * SECOND, queueId: 'sub-0' },
          { token: 'tok-1', text: wake1, ids: ['m-old'], at: NOW, queueId: 'sub-1' },
          { token: 'tok-2', text: wake2, ids: ['m-old'], at: NOW + AGAIN, queueId: 'sub-2' },
        ],
      }),
    );

    // CHAT1 is nameless; wake1 starts -> blocks, retires tok-0 (earlier FIFO) and tok-1 (matching), clears shown, preserves tok-2 + sub-2.
    const out = w.prompt(CHAT1, wake1, NOW + AGAIN + 10 * SECOND);
    assert.equal(JSON.parse(out).decision, 'block');
    const rawText = w.store.getState(`codex-wake-chat:${CHAT1}`);
    assert.ok(rawText, 'codex-wake-chat row must remain for preserved retry line');
    const raw = JSON.parse(rawText);
    assert.equal(raw.shown, undefined, 'shown cleared on nameless wake start');
    assert.deepEqual(raw.lines.map((l) => l.token), ['tok-2'], 'earlier FIFO and matching line retired; later retry preserved');
    assert.equal(raw.lines[0].queueId, 'sub-2', 'later retry keeps queueId');

    // Legacy fallback: when no exact text matches, a legacy text === null unstarted line is retired while preserving any later line.
    w.store.setState(
      `codex-wake-chat:${CHAT2}`,
      JSON.stringify({
        chat: CHAT2,
        lines: [
          { token: 'leg-1', text: null, ids: [], at: NOW, queueId: 'sub-leg' },
          { token: 'later-2', text: wake2, ids: [], at: NOW + AGAIN, queueId: 'sub-later' },
        ],
      }),
    );
    const outLegacy = w.prompt(CHAT2, wake1, NOW + AGAIN + 10 * SECOND);
    assert.equal(JSON.parse(outLegacy).decision, 'block');
    const recsLegacy = codexWaker.wakeRecords(w.store, CHAT2);
    assert.deepEqual(recsLegacy.map((l) => [l.token, l.queueId]), [['later-2', 'sub-later']], 'legacy text===null retired while later line survives');
  });
});

test('Codex after freeChat: single-line nameless start clears wake row so next name is not held up, two-line freeChat preserves retry, and nameless chat gets zero wake/open/tool-hint', T, async (t) => {
  const freeChat = requireFreeChat();

  // Single-line nameless start clears row -> next name gets queued cleanly.
  await t.test('single-line nameless start clears wake row', async (st) => {
    const w = codexWorld(st, 'free-codex-1line-');
    await setIdentity(w.store, CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq', created: NOW });
    const queued = [];
    const queue = async (chat, text) => {
      const id = `sub-${queued.length + 1}`;
      queued.push({ chat, text, id });
      return { ok: true, queueId: id };
    };
    await codexWaker.wakeDue(w.store, { lease: w.lease, queue, now: NOW, log: () => {} });
    assert.equal(queued.length, 1);

    assert.equal(freeChat(w.store, { bot: 'kq', now: NOW + 10 * SECOND }).status, 'freed');

    // Nameless chat gets zero tool-hint and zero opener selection.
    assert.equal(w.toolHint(CHAT1, NOW + 15 * SECOND), '', 'no tool hint while nameless');
    let opened = 0;
    await codexWaker.openWaiting(w.store, {
      lease: w.lease,
      opener: { behind: async () => 'Chrome', open: async () => { opened += 1; return true; } },
      now: NOW + 10 * MINUTE,
      log: () => {},
    });
    assert.equal(opened, 0, 'opener never opens nameless chat');

    // Single waiting line starts while nameless -> blocked AND row deleted.
    const out = w.prompt(CHAT1, queued[0].text, NOW + 20 * SECOND);
    assert.equal(JSON.parse(out).decision, 'block');
    assert.equal(w.store.getState(`codex-wake-chat:${CHAT1}`), null, 'empty wake row deleted so next name is not held up');

    // CHAT1 immediately takes qa/home and gets a new unread notice -> queues cleanly!
    await setIdentity(w.store, CHAT1, 'qa');
    await w.seedOne({ toBot: 'qa', created: NOW + 25 * SECOND });
    const res = await codexWaker.wakeDue(w.store, { lease: w.lease, queue, now: NOW + 30 * SECOND, log: () => {} });
    assert.deepEqual(res, [{ bot: 'qa', chat: CHAT1, ok: true }], 'next name queues cleanly after single-line nameless start');
  });

  // Two-line end-to-end with freeChat (both FIFO retirement and preservation).
  await t.test('two-line freeChat preserves retry line across nameless start of first line', async (st) => {
    const w = codexWorld(st, 'free-codex-2line-free-');
    await setIdentity(w.store, CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq', created: NOW });
    const queued = [];
    const queue = async (chat, text) => {
      const id = `sub-${queued.length + 1}`;
      queued.push({ chat, text, id });
      return { ok: true, queueId: id };
    };
    await codexWaker.wakeDue(w.store, { lease: w.lease, queue, now: NOW, log: () => {} });
    await codexWaker.wakeDue(w.store, { lease: w.lease, queue, now: NOW + AGAIN, log: () => {} });
    assert.equal(freeChat(w.store, { bot: 'kq', now: NOW + AGAIN + 5 * SECOND }).status, 'freed');

    // Start line 1 while nameless -> blocks, retires only line 1, preserves line 2 + sub-2.
    const out = w.prompt(CHAT1, queued[0].text, NOW + AGAIN + 10 * SECOND);
    assert.equal(JSON.parse(out).decision, 'block');
    assert.deepEqual(codexWaker.wakeRecords(w.store, CHAT1).map((r) => r.queueId), ['sub-2']);
  });
});

// ============================================================ 4. Orca Claude Code reopener (plugins/orca/lib/reopen.js)

// Direct test of the plugins/orca/lib/reopen.js final synchronous Home binding
// check right after await idleMs() (fails on unmodified origin/main because
// lastChecks() only reads chats BEFORE await idleMs()!).
test('Orca reopener re-checks Home binding synchronously after await idleMs() right before open(), restores/removes attempt via putBack(), ends pass, and calls open() zero times', T, async (t) => {
  const FIRST_BEFORE = JSON.stringify({ at: REOPEN_T0 - 3 * REOPEN_HOUR });
  const SECOND_BEFORE = JSON.stringify({ at: REOPEN_T0 - 2 * REOPEN_HOUR });

  // Subtest A: binding lost during await idleMs() with an earlier attempt -> putBack restores FIRST_BEFORE.
  await t.test('binding lost during await idleMs() restores earlier attempt and ends pass without opening', async (st) => {
    const w = reopenWorld(st, { prefix: 'free-reopen-restore-' });
    const second = w.stopped('sess-a', 'aa');
    const first = w.stopped('sess-b', 'bb');
    w.setState(reopenKey(first.local), FIRST_BEFORE);
    w.setState(reopenKey(second.local), SECOND_BEFORE);

    let hit = false;
    w.onCall = (called) => {
      // Trigger inside lastChecks()'s await idleMs() — AFTER first's new attempt is written.
      if (hit || called !== 'idleMs' || w.state(reopenKey(first.local)) === FIRST_BEFORE) return;
      hit = true;
      // Move bb/home to another session so first.session loses its Home binding during idleMs().
      chats.setChat(w.store, { chat: 'sess-other', bot: 'bb', name: 'home', now: w.clock });
    };

    const result = await w.run();
    assert.equal(hit, true, 'set-up: reached final idleMs() after attempt write');
    assertReopenNothing(w, result, 'must NOT call open() when Home binding disappeared during idleMs()');
    assert.equal(w.state(reopenKey(first.local)), FIRST_BEFORE, 'putBack() restored first attempt');
    assert.equal(w.state(reopenKey(second.local)), SECOND_BEFORE, 'second chat was not tried in the same pass');
    assert.deepEqual(w.named('sleep'), [['sleep', REOPEN_GAP]], 'only the look gap sleep ran');

    // Next pass opens second cleanly.
    w.clock += 5 * REOPEN_MIN;
    assertReopenOpened(w, await w.run(), second);
  });

  // Subtest B: freed via freeChat during await idleMs() with NO earlier attempt -> putBack deletes attempt row.
  await t.test('freeChat during await idleMs() removes fresh attempt row and calls open() zero times', async (st) => {
    const freeChat = requireFreeChat();
    const w = reopenWorld(st, { prefix: 'free-reopen-delete-' });
    const first = w.stopped('sess-b', 'bb');
    assert.equal(w.state(reopenKey(first.local)), null, 'set-up: no prior attempt row');

    let hit = false;
    w.onCall = (called) => {
      if (hit || called !== 'idleMs' || w.state(reopenKey(first.local)) === null) return;
      hit = true;
      assert.equal(freeChat(w.store, { bot: 'bb', name: 'home', now: w.clock }).status, 'freed');
    };

    const result = await w.run();
    assert.equal(hit, true, 'set-up: reached final idleMs() after attempt write');
    assertReopenNothing(w, result, 'zero open() calls after freeChat during idleMs()');
    assert.equal(w.state(reopenKey(first.local)), null, 'putBack() removed fresh attempt row');
  });

  // Subtest C: microtask gap between async lastChecks() returning and open() starting ->
  // final synchronous Home binding check must sit right before open() with zero awaits in between.
  await t.test('freeChat in microtask after lastChecks() resolves and before open() starts removes attempt row and calls open() zero times', async (st) => {
    const freeChat = requireFreeChat();
    const w = reopenWorld(st, { prefix: 'free-reopen-microtask-' });
    const first = w.stopped('sess-b', 'bb');
    assert.equal(w.state(reopenKey(first.local)), null, 'set-up: no prior attempt row');

    let hit = false;
    const result = await w.run({
      idleMs() {
        w.calls.push(['idleMs']);
        const value = w.clock - w.lastInput;
        if (!hit && w.state(reopenKey(first.local)) !== null) {
          hit = true;
          const idle = Promise.resolve(value);
          // Registered before await idleMs() attaches its continuation so
          // queueMicrotask commits freeChat after lastChecks() resumes and
          // resolves, right before runPass resumes to call open().
          idle.then(() =>
            queueMicrotask(() => {
              assert.equal(freeChat(w.store, { bot: 'bb', name: 'home', now: w.clock }).status, 'freed');
            }),
          );
          return idle;
        }
        return Promise.resolve(value);
      },
    });
    assert.equal(hit, true, 'set-up: reached final idleMs() after attempt write');
    assertReopenNothing(w, result, 'zero open() calls when freeChat commits in microtask before open()');
    assert.equal(w.state(reopenKey(first.local)), null, 'putBack() removed fresh attempt row');
  });
});

// ============================================================ 5. Already-dispatched Orca delivery

test('Orca waker: already-dispatched delivery accepted after freeChat still marks read and queues genuine read receipt, while a second notice routes to Home Chat', T, async (t) => {
  const freeChat = requireFreeChat();
  const s = scratch(t, 'free-orca-inflight-');
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home);
  const KQ = { name: 'kq', id: KQ_ID, path: '/Users/someone/.orca/bots/kq' };
  const bots = new Map([['kq', KQ]]);
  holdHome(ctx.store, 'kq');
  chats.setChat(ctx.store, { chat: OWN_S, bot: 'kq', name: 'review', now: NOW - MINUTE });

  const [n1] = await ctx.seed([{ n: 1, toBot: 'kq', toChat: 'review', wake: true, body: 'in-flight notice 1' }], { now: NOW - 10 * SECOND });

  const entered = defer();
  const release = defer();
  const deliveries = [];
  const deliver = async (args) => {
    deliveries.push(args);
    if (deliveries.length === 1) {
      entered.resolve();
      return release.promise;
    }
    return { outcome: 'delivered', messageId: `orca-${deliveries.length}` };
  };

  const round = orcaWakeDue(ctx.store, { lease: ctx.lease, bots, deliver, now: NOW, log: () => {} });
  await entered.promise;

  // Free kq/review while deliver() for n1 is already in flight, and seed n2.
  assert.equal(freeChat(ctx.store, { bot: 'kq', name: 'review', now: NOW + SECOND }).status, 'freed');
  const [n2] = await ctx.seed([{ n: 2, toBot: 'kq', toChat: 'review', wake: true, body: 'post-free notice 2' }], { now: NOW + 2 * SECOND });

  // Orca accepts the already-dispatched delivery of n1.
  release.resolve({ outcome: 'delivered', messageId: 'orca-1' });
  const results = await round;

  assert.equal(messageState(ctx.store, n1.id), 'read', 'accepted in-flight notice 1 still marked read');
  const readReceipts = ctx.store.db
    .prepare(`SELECT payload FROM outbox WHERE kind = 'read'`)
    .all()
    .map((r) => JSON.parse(r.payload));
  assert.equal(readReceipts.some((p) => p.notice === n1.id), true, 'genuine read receipt queued and never suppressed');

  // Notice 2 was NOT delivered to freed OWN_S; it routes to kq's Home Chat (chatId: null) instead.
  assert.equal(
    deliveries.some((d) => d.chatId === OWN_S && d.text.includes('post-free notice 2')),
    false,
    'freed chat receives no post-free delivery',
  );
  // Ensure n2 goes to Home Chat on next round if not already picked up in round 1.
  if (messageState(ctx.store, n2.id) === 'unread') {
    await orcaWakeDue(ctx.store, { lease: ctx.lease, bots, deliver, now: NOW + 3 * SECOND, log: () => {} });
  }
  assert.equal(messageState(ctx.store, n2.id), 'read');
  assert.equal(
    deliveries.some((d) => d.chatId === null && d.text.includes('post-free notice 2')),
    true,
    `post-free notice 2 routed to Home Chat (results: ${JSON.stringify(results)})`,
  );
});

// ============================================================ 6. Claude Code waiter, promptHook & toolHook

test('Claude Code waiter exits quietly on its next successful poll after freeChat and clears its own waiter row, while promptHook and toolHook return empty', T, async (t) => {
  const freeChat = requireFreeChat();
  const ctx = makeClaudeHome(t, { prefix: 'free-claude-waiter-', base: NOW });
  const db = holdClaudeStore(ctx);
  const env = claudeEnvOf(ctx.home, CLAUDE_ON_ENV);
  const P = await claudePlugin();
  const stop = new AbortController();
  t.after(() => stop.abort());

  chats.setChat(db.store, { chat: 'chat-1', bot: 'kq', name: 'home', now: NOW });
  // One fixed timeline starting at NOW (no wall-clock Date.now()).
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });

  const running = follow(
    P.waiter({
      env,
      home: ctx.home,
      input: claudeStopInput('chat-1'),
      parentPid: 70001,
      selfPid: 72001,
      isAlive: () => true,
      pollMs: 20,
      lifetimeMs: 800,
      now: NOW,
      signal: stop.signal,
    }),
  );
  await advance(t, 40, 20);
  assert.equal(running.settled, false, 'set-up: waiter is armed');
  assert.notEqual(db.store.getState('claude-code/waiter/chat-1'), null, 'set-up: waiter row present');
  assert.notEqual(db.store.getState('claude-code/chat/chat-1'), null, 'set-up: chat process row present');

  // Free kq/home: chat process metadata deleted, live waiter row preserved until next poll.
  assert.equal(freeChat(db.store, { bot: 'kq', name: 'home', now: NOW + MINUTE }).status, 'freed');
  assert.equal(db.store.getState('claude-code/chat/chat-1'), null, 'claude-code/chat/<id> cleared on free');
  assert.notEqual(db.store.getState('claude-code/waiter/chat-1'), null, 'claude-code/waiter/<id> preserved by freeChat');

  // Next poll sees nameless chat, exits 0 quietly (no wake, no renewal), and clears its own waiter row.
  const outcome = await endsIn(t, running, 20, 20);
  assert.deepEqual(outcome, { code: 0, stderr: '' }, 'waiter exits quietly on next poll');
  assert.equal(db.store.getState('claude-code/waiter/chat-1'), null, 'waiter cleared its own row on exit');

  // Seed unread notice for kq on the same fixed timeline: promptHook and toolHook on freed chat-1 return empty and claim nothing.
  const hookAt = NOW + 2 * MINUTE;
  await db.put({ bot: 'kq', wake: true, created: hookAt - SECOND, expires: NOW + HOUR, now: hookAt });
  assert.equal(P.promptHook({ env, home: ctx.home, input: claudePromptInput('chat-1'), parentPid: 70001, now: hookAt }), '');
  assert.equal(P.toolHook({ env, home: ctx.home, input: claudePostToolInput('chat-1'), now: hookAt }), '');
  assert.deepEqual(db.announced(), [], 'freed chat claimed nothing');

  // Positive control: prove the notice IS eligible at hookAt when chat-1 holds kq/home,
  // so a broken promptHook that rebinds chat-1 would never falsely pass.
  chats.setChat(db.store, { chat: 'chat-1', bot: 'kq', name: 'home', now: hookAt });
  assert.equal(
    P.promptHook({ env, home: ctx.home, input: claudePromptInput('chat-1'), parentPid: 70001, now: hookAt }),
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'heyfleet: 1 unread for kq' } }),
    'positive control: seeded notice is genuinely eligible at hookAt once rebound',
  );
});

// ============================================================ 7. Antigravity waker & pre-invocation

test('Antigravity waker and preInvocation skip freed chat, including when freed during async checkConversation before claimForSend', T, async (t) => {
  const freeChat = requireFreeChat();
  const s = scratch(t, 'free-agy-');
  const home = path.join(s.dir, 'home');
  const ctx = antigravityStore(s, home);
  const { wakeDue } = await loadAntigravityWaker();
  const { preInvocationFor } = await loadAntigravityPreInvocation();

  chats.setChat(ctx.store, { chat: CHAT1, bot: 'kq', name: 'home', now: NOW });
  await ctx.seed([{ n: 1, toBot: 'kq', wake: true, created: NOW, expires: EXPIRES }], { now: NOW });

  // Free CHAT1 during async checkConversation (before claimForSend).
  const sender = sendRecorder(async () => true);
  const checker = checkRecorder(async () => {
    assert.equal(freeChat(ctx.store, { bot: 'kq', name: 'home', now: NOW + SECOND }).status, 'freed');
    return { status: 'open', runState: 'CONVERSATION_RUN_STATE_IDLE' };
  });

  const tried = await wakeDue(ctx.store, {
    lease: ctx.lease,
    checkChat: checker.checkChat,
    sendMessage: sender.sendMessage,
    now: NOW + 2 * SECOND,
    log: () => {},
  });
  assert.equal(checker.calls.length, 1, 'checkChat ran once and freed the chat before claimForSend');
  assert.deepEqual(tried, [], 'no wake after free during checkConversation');
  assert.deepEqual(sender.calls, [], 'zero agentapi send calls');

  // PreInvocation on freed CHAT1 returns {} and claims nothing.
  const out = preInvocationFor({
    input: preInvocationInput({ conversationId: CHAT1, invocationNum: 0 }),
    env: {},
    home,
    now: NOW + 3 * SECOND,
  });
  assert.equal(out, '{}');
  assert.equal(claimAnnouncements(ctx.store, { chat: CHAT1, now: NOW + 3 * SECOND }).claimed, 0);
});

// ============================================================ 8. Unchanged hooks.json registrations across all 5 plugins

test('all five plugins keep existing hooks.json registrations unchanged (Codex stays at 3 hooks, friends never matched by ticket hooks)', () => {
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8'));

  // Codex: exact 3 registered hooks; PreToolUse matches only whoami|inbox|send, never friends.
  const codexHooks = readJson('plugins/codex/hooks/hooks.json');
  assert.deepEqual(Object.keys(codexHooks.hooks).sort(), ['PostToolUse', 'PreToolUse', 'UserPromptSubmit']);
  const codexTotal = Object.values(codexHooks.hooks).reduce((n, groups) => n + groups.reduce((m, g) => m + g.hooks.length, 0), 0);
  assert.equal(codexTotal, 3, 'Codex stays at 3 registered hooks');
  const codexMatcher = new RegExp(codexHooks.hooks.PreToolUse[0].matcher);
  assert.equal(codexMatcher.test('mcp__heyfleet__whoami'), true);
  assert.equal(codexMatcher.test('mcp__heyfleet__friends'), false, 'Codex PreToolUse does not match friends');

  // Claude Code: PreToolUse ticket matcher matches only whoami|send|inbox, not friends.
  const claudeHooks = readJson('plugins/claude-code/hooks/hooks.json');
  const claudeTicket = claudeHooks.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command.includes('chat.js')));
  assert.ok(claudeTicket, 'Claude Code has chat.js PreToolUse hook');
  const claudeMatcher = new RegExp(claudeTicket.matcher);
  assert.equal(claudeMatcher.test('mcp__plugin_heyfleet_heyfleet__whoami'), true);
  assert.equal(claudeMatcher.test('mcp__plugin_heyfleet_heyfleet__friends'), false, 'Claude Code chat.js does not match friends');

  // Copilot: exact 3 hook events unchanged.
  const copilotHooks = readJson('plugins/copilot/com.github.copilot/hooks/hooks.json');
  assert.deepEqual(Object.keys(copilotHooks.hooks).sort(), ['permissionRequest', 'preToolUse', 'sessionStart']);

  // Antigravity: exact 3 hook groups unchanged.
  const agyHooks = readJson('plugins/antigravity/hooks.json');
  assert.deepEqual(Object.keys(agyHooks).sort(), ['heyfleet-hint', 'heyfleet-session', 'heyfleet-ticket']);

  // Orca: no hooks.json.
  assert.equal(fs.existsSync(path.join(repoRoot, 'plugins/orca/hooks.json')), false);
  assert.equal(fs.existsSync(path.join(repoRoot, 'plugins/orca/hooks/hooks.json')), false);
});
