// Tests of the Codex plugin's PostToolUse hook (plugins/codex/scripts/tool-hint.js),
// its wiring in plugins/codex/hooks/hooks.json, and its interaction with the
// prompt hook (plugins/codex/scripts/hint.js), the waker (plugins/codex/scripts/waker.js),
// and the inbox tool (core/tools.js).
//
// Requirements:
//   openspec/changes/handle-a-reminder-at-the-next-step/specs/harness-plugins/spec.md
//     - "A Codex chat in a turn gets its reminder after a tool call"
//     - MODIFIED "Codex plugin in the Codex app"
//   openspec/changes/handle-a-reminder-at-the-next-step/specs/message-delivery/spec.md
//     - "A reminder for a chat in a turn comes at its next step"
//
// Written from the requirements and public interface before implementation.
// No real sleeps or clock races: all timeline tests drive time with explicit `now`
// or an injected clock. SQLite lock contention uses an explicit second DatabaseSync
// connection holding BEGIN IMMEDIATE. Expected JSON and hint strings are literals,
// never computed from the code under test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { wakeDue, inboxRead } from '../../../plugins/codex/scripts/waker.js';
import { createTools } from '../../../core/tools.js';
import { setChat } from '../../../core/chats.js';
import { removeFriend } from '../../../core/friends.js';
import { scratch } from '../../core/helpers/procs.js';
import { A, C, T0, SECOND, MINUTE, HOUR, DAY } from '../../core/helpers/messages.js';
import {
  pluginDir,
  scriptsDir,
  codexStore,
  codexStoreFile,
  transcript,
  hookInput,
  listTree,
  setIdentity,
} from './helpers.js';

const CHAT = '019b3a51-0c0d-7e21-9a01-0a1b2c3d4e60';
const START = T0 + 10 * MINUTE;
const at = (minutes) => START + minutes * MINUTE;
const AGAIN = 5 * MINUTE;
const EXPIRES = at(120);

const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

// Dynamically load tool-hint.js per test so a missing file fails each test by name.
async function loadToolHint() {
  const mod = await import(pathToFileURL(path.join(scriptsDir, 'tool-hint.js')).href);
  assert.equal(typeof mod.toolHintFor, 'function', 'plugins/codex/scripts/tool-hint.js must export toolHintFor');
  return mod.toolHintFor;
}

// The PostToolUse stdin Codex gives after a tool call.
function postToolInput({
  session = CHAT,
  transcriptPath,
  toolName = 'shell',
  toolInput = { command: 'ls' },
  toolResponse = { exitCode: 0, stdout: 'ok' },
  ...rest
} = {}) {
  const input = {
    session_id: session,
    cwd: '/Users/someone/project',
    hook_event_name: 'PostToolUse',
    model: 'gpt-6.3-astra',
    permission_mode: 'default',
    turn_id: 'turn-1',
    tool_name: toolName,
    tool_use_id: 'call_1',
    tool_input: toolInput,
    tool_response: toolResponse,
    ...rest,
  };
  if (transcriptPath !== undefined) input.transcript_path = transcriptPath;
  return input;
}

// Asserts single-line PostToolUse JSON with ONLY { hookSpecificOutput: { hookEventName, additionalContext } }.
function assertPostToolHint(raw, expectedContext, label = 'PostToolUse hint') {
  assert.notEqual(raw, '', `${label}: expected a hint`);
  assert.equal(raw.trim().split('\n').length, 1, `${label}: single-line JSON`);
  const obj = JSON.parse(raw);
  assert.deepEqual(Object.keys(obj), ['hookSpecificOutput'], `${label}: no extra top-level keys (must never change tool call/result)`);
  assert.deepEqual(
    Object.keys(obj.hookSpecificOutput).sort(),
    ['additionalContext', 'hookEventName'],
    `${label}: no extra hookSpecificOutput keys`,
  );
  assert.equal(obj.hookSpecificOutput.hookEventName, 'PostToolUse', `${label}: hookEventName`);
  assert.equal(obj.hookSpecificOutput.additionalContext, expectedContext, `${label}: additionalContext`);
  for (const forbidden of ['decision', 'continue', 'reason', 'updatedInput', 'updatedMCPToolOutput', 'suppressOutput']) {
    assert.equal(obj[forbidden], undefined, `${label}: must not set ${forbidden}`);
    assert.equal(obj.hookSpecificOutput[forbidden], undefined, `${label}: hookSpecificOutput must not set ${forbidden}`);
  }
  return obj;
}

function assertStopped(raw, label = 'queued line is stopped before the model runs') {
  assert.notEqual(raw, '', `${label}: expected block JSON`);
  const obj = JSON.parse(raw);
  assert.equal(obj.decision, 'block', `${label}: decision must be "block"`);
}

function assertNotStopped(raw, label = 'prompt is not stopped') {
  if (raw === '') return;
  const obj = JSON.parse(raw);
  assert.notEqual(obj.decision, 'block', `${label}: must not block`);
}

// Reads the PostToolUse command from plugins/codex/hooks/hooks.json.
function postToolHookCommand() {
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks', 'hooks.json'), 'utf8'));
  const groups = hooks.hooks?.PostToolUse;
  assert.ok(Array.isArray(groups) && groups.length === 1, 'hooks.json must define one PostToolUse group');
  assert.equal(groups[0].matcher, undefined, 'PostToolUse group must have no matcher');
  const commands = (groups[0].hooks ?? []).filter((h) => h.type === 'command');
  assert.equal(commands.length, 1, 'one PostToolUse command hook');
  return commands[0].command;
}

function runPostToolHook(s, { home, stdin, env = {}, timeout }) {
  const cwd = path.join(s.dir, 'unrelated-project');
  fs.mkdirSync(cwd, { recursive: true });
  const result = spawnSync('/bin/sh', ['-c', postToolHookCommand()], {
    cwd,
    env: {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      PLUGIN_ROOT: pluginDir,
      ...env,
    },
    input: stdin,
    encoding: 'utf8',
    ...(timeout === undefined ? {} : { timeout }),
  });
  assert.equal(result.error, undefined, `spawn: ${result.error?.message}`);
  return result;
}

// Timeline world with real Codex store, waker, prompt hook, inbox tool, and dynamically loaded toolHintFor.
async function world(t, { opens = true, name = 'kq', bind = true } = {}) {
  const toolHintFor = await loadToolHint();
  const s = scratch(t, 'issue170-tool-hint-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const { store } = ctx;
  const desktop = transcript(s.dir, 'Codex Desktop');
  const w = { s, home, ctx, store, desktop, toolHintFor, queued: [], logs: [], now: START };
  w.queue = async (chat, text) => {
    w.queued.push({ at: w.now, chat, line: text });
    return true;
  };
  w.round = (when, options = {}) => {
    w.now = when;
    return wakeDue(store, {
      lease: ctx.lease,
      queue: w.queue,
      now: when,
      log: (text, detail) => w.logs.push({ text, detail }),
      opens,
      ...options,
    });
  };
  let seq = 0;
  w.notice = async (when, over = {}) => {
    seq += 1;
    const [made] = await ctx.seed([{ n: seq, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when });
    return made;
  };
  w.tool = (when, callOpts = {}) => {
    const { chat = CHAT, env = {}, inputOver = {}, transcriptPath: _tp, ...opts } = callOpts;
    const transcriptPath = Object.hasOwn(callOpts, 'transcriptPath') ? callOpts.transcriptPath : desktop;
    w.now = when;
    return toolHintFor({
      input: postToolInput({ session: chat, transcriptPath, ...inputOver }),
      env,
      home,
      now: when,
      ...opts,
    });
  };
  w.prompt = (when, prompt, callOpts = {}) => {
    const { chat = CHAT, env = {} } = callOpts;
    const transcriptPath = Object.hasOwn(callOpts, 'transcriptPath') ? callOpts.transcriptPath : desktop;
    w.now = when;
    return hintFor({
      input: hookInput({ session: chat, transcriptPath, prompt }),
      env,
      home,
      now: when,
    });
  };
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
  w.take = (chat, bot, chatName = 'home') => setIdentity(store, chat, bot, chatName);
  if (bind) {
    assert.equal(setChat(store, { chat: CHAT, bot: name, name: 'home', now: T0 - DAY }).status, 'set', `set-up: ${CHAT} takes ${name}/home`);
  }
  return w;
}

// ============================================================ Req 1: hooks.json

test('Req 1: plugins/codex/hooks/hooks.json defines PostToolUse command hook with no matcher, timeout 10, running tool-hint.js via run-node.sh', () => {
  const hooksPath = path.join(pluginDir, 'hooks', 'hooks.json');
  const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  const groups = hooks.hooks?.PostToolUse;
  assert.ok(Array.isArray(groups) && groups.length === 1, 'PostToolUse must have one group');
  assert.equal('matcher' in groups[0], false, 'PostToolUse group must not specify a matcher');
  assert.deepEqual(groups[0].hooks, [
    {
      type: 'command',
      command: '/bin/sh "${PLUGIN_ROOT}/scripts/run-node.sh" "${PLUGIN_ROOT}/scripts/tool-hint.js"',
      timeout: 10,
    },
  ]);
});

// ============================================================ Req 2: first reminder after a tool call

test('Req 2: after a tool call, shows the fixed hint once for an unread notice when no line has been queued yet', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  const out = w.tool(at(0) + 5 * SECOND);
  assertPostToolHint(out, 'heyfleet: 1 unread for kq', 'first tool call without queued line');
  assert.equal(w.tool(at(0) + 10 * SECOND), '', 'not repeated at next tool call');
});

test('Req 2: after a tool call, shows the fixed hint once for an unread notice whose line still waits in Codex queue', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  const woken = await w.round(at(0));
  assert.equal(woken.length, 1, 'set-up: waker queued a waiting line');
  assert.equal(w.queued.length, 1);

  const out = w.tool(at(0) + 10 * SECOND);
  assertPostToolHint(out, 'heyfleet: 1 unread for kq', 'first tool call while line waits');
  assert.equal(w.tool(at(0) + 20 * SECOND), '', 'not repeated at next tool call');
});

test('Req 2: routes notices to the chat holding the bot/named chat or fallback, counts all current unread notices, and skips expired/removed-friend notices', async (t) => {
  const w = await world(t, { bind: false });
  await w.take('chat-home', 'kq', 'home');
  await w.take('chat-rev', 'kq', 'review');
  await w.take('chat-fb', 'main', 'home');

  await w.notice(at(0), { toBot: 'kq' });
  await w.notice(at(0) + 100, { toBot: 'kq', toChat: 'nobody' });
  await w.notice(at(0) + 200, { toBot: 'kq', toChat: 'review' });
  await w.notice(at(0) + 300, { toBot: 'kx' }); // falls back to main/home
  await w.notice(at(0) + 400, { toBot: 'kq', expires: at(1) }); // expires before at(2)
  await w.notice(at(0) + 500, { toBot: 'kq', from: C });
  removeFriend(w.store, { peerId: C.id, now: at(1) });

  assertPostToolHint(w.tool(at(2), { chat: 'chat-home' }), 'heyfleet: 2 unread for kq', 'kq/home gets kq + kq/nobody only');
  assertPostToolHint(w.tool(at(2), { chat: 'chat-rev' }), 'heyfleet: 1 unread for kq', 'kq/review gets kq/review');
  assertPostToolHint(w.tool(at(2), { chat: 'chat-fb' }), 'heyfleet: 1 unread for main', 'fallback main/home gets kx');
});

test('Req 2: a notice already shown by a started queued line in UserPromptSubmit is not shown again by PostToolUse before retry is due', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.round(at(0));
  assertNotStopped(w.prompt(at(0) + 5 * SECOND, w.queued[0].line), 'set-up: queued line starts');
  assert.equal(w.tool(at(0) + 15 * SECOND), '', 'already shown by started line');
  assert.equal(w.tool(at(4)), '', 'still nothing before 5-minute retry');
  assertPostToolHint(w.tool(at(0) + 5 * SECOND + AGAIN), 'heyfleet: 1 unread for kq', 'contrast: retry at 5 minutes');
});

test('Req 2: supports injected clock when now is omitted', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  let fakeNow = at(0) + 10 * SECOND;
  const out = w.toolHintFor({
    input: postToolInput({ session: CHAT, transcriptPath: w.desktop }),
    env: {},
    home: w.home,
    clock: () => fakeNow,
  });
  assertPostToolHint(out, 'heyfleet: 1 unread for kq', 'clock used for first reminder');
  fakeNow = at(0) + 10 * SECOND + AGAIN - 1;
  assert.equal(
    w.toolHintFor({
      input: postToolInput({ session: CHAT, transcriptPath: w.desktop }),
      env: {},
      home: w.home,
      clock: () => fakeNow,
    }),
    '',
    '1 ms before retry via clock',
  );
  fakeNow = at(0) + 10 * SECOND + AGAIN;
  assertPostToolHint(
    w.toolHintFor({
      input: postToolInput({ session: CHAT, transcriptPath: w.desktop }),
      env: {},
      home: w.home,
      clock: () => fakeNow,
    }),
    'heyfleet: 1 unread for kq',
    'retry due at 5 min via clock',
  );
});

// ============================================================ Req 3: nothing before retry is due

test('Req 3: nothing at intermediate tool calls or 1 ms before 5 minutes; retry appears at exact 5-minute boundary', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  const shownAt = at(0) + 12 * SECOND;
  assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'first reminder');

  for (const when of [shownAt + 1, shownAt + 30 * SECOND, shownAt + 2 * MINUTE, shownAt + 4 * MINUTE, shownAt + AGAIN - 1]) {
    assert.equal(w.tool(when), '', `no reminder at +${when - shownAt} ms`);
  }
  assertPostToolHint(w.tool(shownAt + AGAIN), 'heyfleet: 1 unread for kq', 'retry at exact 5-minute mark');
});

// ============================================================ Req 4: retry shown once, never a third

test('Req 4: retry is shown once at >= 5 minutes when waker has not queued a retry line, and never a third time', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  const shownAt = at(0) + 10 * SECOND;
  assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'first reminder');

  assertPostToolHint(w.tool(shownAt + AGAIN + MINUTE), 'heyfleet: 1 unread for kq', 'retry shown at minute 6');
  assert.equal(w.tool(shownAt + AGAIN + 2 * MINUTE), '', 'no third reminder at minute 7');
  assert.equal(w.tool(shownAt + 2 * AGAIN + MINUTE), '', 'no third reminder at minute 11');
  assert.equal(w.tool(shownAt + 4 * AGAIN), '', 'no third reminder at minute 20');

  // Waker also queues nothing further for this notice.
  for (let m = 7; m <= 25; m += 1) {
    assert.deepEqual(await w.round(at(m)), [], `waker queues nothing at minute ${m}`);
  }
  assert.equal(w.queued.length, 0);
});

test('Req 4: retry is shown once by the hook when the waker already queued an "Again." retry line while the turn was running, and never a third time', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.round(at(0));
  assert.equal(w.queued.length, 1, 'set-up: first line waiting');

  const shownAt = at(0) + 10 * SECOND;
  assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'first reminder by hook');

  // At 5m 10s, the first line has waited >= 5m and retry is due: waker queues "Again." while turn still runs.
  const retryQueuedAt = shownAt + AGAIN;
  const retryRes = await w.round(retryQueuedAt);
  assert.equal(retryRes.length, 1, 'set-up: waker queued the retry line');
  assert.equal(w.queued.length, 2);
  assert.ok(w.queued[1].line.endsWith('Again.'), `set-up: retry line ends with Again., got ${w.queued[1].line}`);

  // Turn is still running; a tool call ends 10 s later while "Again." waits in queue.
  assertPostToolHint(w.tool(retryQueuedAt + 10 * SECOND), 'heyfleet: 1 unread for kq', 'hook shows retry once while Again. waits');
  assert.equal(w.tool(retryQueuedAt + 20 * SECOND), '', 'not shown again right after');
  assert.equal(w.tool(retryQueuedAt + AGAIN + MINUTE), '', 'never a third reminder');
  assert.deepEqual(await w.round(retryQueuedAt + AGAIN + 2 * MINUTE), [], 'waker never queues a third line');
});

// ============================================================ Req 5: nothing after read

test('Req 5: full inbox read cancels the retry in both hook and waker', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  const shownAt = at(0) + 10 * SECOND;
  assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'first reminder');

  const readRes = await w.read(at(2));
  assert.equal(readRes.notices.length, 1, 'set-up: read the notice');

  assert.equal(w.tool(shownAt + AGAIN), '', 'no hook retry after full read');
  assert.equal(w.tool(shownAt + AGAIN + MINUTE), '', 'still nothing later');
  assert.deepEqual(await w.round(shownAt + AGAIN + 2 * MINUTE), [], 'no waker retry after full read');
});

test('Req 5: partial inbox read cancels the retry while leaving the remaining notice unread; a brand-new notice afterwards is still shown', async (t) => {
  const w = await world(t);
  const a = await w.notice(at(0));
  const b = await w.notice(at(0) + 100);
  const shownAt = at(0) + 10 * SECOND;
  assertPostToolHint(w.tool(shownAt), 'heyfleet: 2 unread for kq', 'first reminder for both');

  // Read only one notice (partial read): A is read, B stays unread.
  const firstRead = await w.read(at(2));
  assert.equal(firstRead.notices.length, 1, 'set-up: partial read reads one notice');
  assert.equal(firstRead.notices[0].messageId, a.id, 'set-up: notice order preserved (A first)');

  // Retry for B is cancelled by the inbox read.
  assert.equal(w.tool(shownAt + AGAIN), '', 'no hook retry at minute 5 after partial read');
  assert.equal(w.tool(shownAt + AGAIN + MINUTE), '', 'no hook retry at minute 6 after partial read');
  assert.deepEqual(await w.round(shownAt + AGAIN + 2 * MINUTE), [], 'no waker retry after partial read');

  // Positive contrast: a new notice C arrives -> hook shows N = 2 (B + C), and inbox still gives B before C.
  await w.notice(at(8));
  assertPostToolHint(w.tool(at(8) + 5 * SECOND), 'heyfleet: 2 unread for kq', 'new notice C triggers hint counting B and C');
  const secondRead = await w.read(at(8) + 10 * SECOND);
  assert.equal(secondRead.notices[0].messageId, b.id, 'inbox returns B in original sender order');
});

test('Req 5: partial inbox read settles a waiting "Again." retry line so PostToolUse adds nothing afterwards', async (t) => {
  const w = await world(t);
  const a = await w.notice(at(0));
  const b = await w.notice(at(0) + 100);
  await w.round(at(0));
  assert.equal(w.queued.length, 1, 'set-up: first line queued');

  const startedAt = at(0) + 10 * SECOND;
  assertNotStopped(w.prompt(startedAt, w.queued[0].line), 'set-up: first line starts a turn');

  // While that turn is still running and 5 minutes have passed, waker queues the "Again." retry line.
  const retryQueuedAt = startedAt + AGAIN;
  const retryRes = await w.round(retryQueuedAt);
  assert.equal(retryRes.length, 1, 'set-up: waker queued retry line');
  assert.equal(w.queued.length, 2, 'set-up: two lines queued');
  assert.ok(w.queued[1].line.endsWith('Again.'), `set-up: retry line ends with Again., got ${w.queued[1].line}`);

  // Running turn calls inbox once (partial read: A read, B still unread).
  const partial = await w.read(retryQueuedAt + 10 * SECOND);
  assert.equal(partial.notices.length, 1, 'set-up: partial read reads one notice');
  assert.equal(partial.notices[0].messageId, a.id, 'set-up: notice A read first');

  // Tool call ends after the partial read: retry was settled by the read even though B is still unread.
  assert.equal(w.tool(retryQueuedAt + 20 * SECOND), '', 'PostToolUse adds nothing after partial read settled waiting retry');

  // Confirm B remained unread when PostToolUse ran.
  const remaining = await w.read(retryQueuedAt + 30 * SECOND);
  assert.equal(remaining.notices.length, 1, 'notice B was still unread');
  assert.equal(remaining.notices[0].messageId, b.id);
});

test('Req 5: a refused inbox call without chat identity is not a read and does not cancel the retry', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  const shownAt = at(0) + 10 * SECOND;
  assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'first reminder');

  const refused = await w.read(at(2), null);
  assert.equal(refused.status, 'no-identity', 'set-up: refused call');
  assertPostToolHint(w.tool(shownAt + AGAIN), 'heyfleet: 1 unread for kq', 'retry still comes after refused read');
});

// ============================================================ Req 6: retry counts from hook's hint

test('Req 6: retry shown by the hook counts 5 minutes from the hook hint, not from the earlier queued line', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.round(at(0));
  assert.equal(w.queued.length, 1, 'set-up: first line queued at minute 0');

  const shownAt = at(2);
  assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'hook shows at minute 2');

  assert.equal(w.tool(at(5)), '', 'not due at minute 5 (5 min after queued line, only 3 min after hook)');
  assert.equal(w.tool(shownAt + AGAIN - 1), '', 'not due 1 ms before 5 min after hook');
  assertPostToolHint(w.tool(shownAt + AGAIN), 'heyfleet: 1 unread for kq', 'retry due at minute 7 (5 min after hook)');
  assert.equal(w.tool(shownAt + AGAIN + MINUTE), '', 'nothing after retry');
});

test('Req 6: retry queued by wakeDue when idle counts 5 minutes from the hook hint, not from the earlier queued line', async (t) => {
  for (const lineStarted of [true, false]) {
    await t.test(lineStarted ? 'waiting line started and was stopped' : 'waiting line never started', async (st) => {
      const w = await world(st, { opens: false });
      await w.notice(at(0));
      await w.round(at(0));
      assert.equal(w.queued.length, 1, 'set-up: line queued at minute 0');

      const shownAt = at(2);
      assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'hook shows at minute 2');

      if (lineStarted) {
        assertStopped(w.prompt(at(2) + 10 * SECOND, w.queued[0].line), 'redundant waiting line stopped');
      }

      assert.deepEqual(await w.round(at(5)), [], 'no waker retry at minute 5 (only 3 min after hook)');
      assert.deepEqual(await w.round(at(6)), [], 'no waker retry at minute 6');
      assert.deepEqual(await w.round(shownAt + AGAIN - 1), [], 'no waker retry 1 ms before minute 7');

      const retryRes = await w.round(shownAt + AGAIN);
      assert.equal(retryRes.length, 1, 'waker queues retry at minute 7 (5 min after hook)');
      assert.equal(w.queued.length, 2);
      assert.ok(w.queued[1].line.endsWith('Again.'), 'queued retry line ends with Again.');
      assert.deepEqual(await w.round(shownAt + 2 * AGAIN), [], 'never a third line');
    });
  }
});

// ============================================================ Req 7: shared retry and one waiting line

test('Req 7: shared retry and one waiting line — B arrives while A line waits; wakeDue queues no second line; hook shows B (N=2); shared retry due 5 min after A hook hint for both A and B', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.round(at(0));
  assert.equal(w.queued.length, 1, 'set-up: one line queued for A');

  const aShownAt = at(0) + 10 * SECOND;
  assertPostToolHint(w.tool(aShownAt), 'heyfleet: 1 unread for kq', 'hook shows A at 0:10');

  await w.notice(at(2));
  assert.deepEqual(await w.round(at(2)), [], 'wakeDue queues no second line while first line waits');
  assert.equal(w.queued.length, 1, 'still only one waiting line');

  const bShownAt = at(2) + 10 * SECOND;
  assertPostToolHint(w.tool(bShownAt), 'heyfleet: 2 unread for kq', 'hook shows B at 2:10 with N = 2');

  // Nothing before A's 5-minute retry mark.
  assert.equal(w.tool(at(3)), '', 'nothing at minute 3');
  assert.equal(w.tool(aShownAt + AGAIN - 1), '', 'nothing 1 ms before 5 min after A');

  // Shared retry due 5 min after A (NOT moved later by B).
  assertPostToolHint(w.tool(aShownAt + AGAIN), 'heyfleet: 2 unread for kq', 'shared retry at 5:10 counts both A and B');

  // Counts for both A and B: nothing at B's 5-min mark (7:10) or later.
  assert.equal(w.tool(bShownAt + AGAIN), '', 'no separate retry at 5 min after B');
  assert.equal(w.tool(bShownAt + AGAIN + 5 * MINUTE), '', 'no third reminder later');
  assert.deepEqual(await w.round(bShownAt + AGAIN + MINUTE), [], 'waker queues nothing further for A or B');

  // Next first reminder after the shared retry sets the next due time.
  await w.notice(at(8));
  assertPostToolHint(w.tool(at(8) + 10 * SECOND), 'heyfleet: 3 unread for kq', 'new notice C shown with N = 3');
  assert.equal(w.tool(at(8) + 10 * SECOND + AGAIN - 1), '', 'C retry not early');
  assertPostToolHint(w.tool(at(8) + 10 * SECOND + AGAIN), 'heyfleet: 3 unread for kq', 'C retry at 13:10');
});

test('Req 7: shared retry queued by wakeDue when idle is due 5 min after A hook hint (never moved later by B) and counts both', async (t) => {
  const w = await world(t, { opens: false });
  await w.notice(at(0));
  await w.round(at(0));
  const aShownAt = at(0) + 10 * SECOND;
  assertPostToolHint(w.tool(aShownAt), 'heyfleet: 1 unread for kq', 'hook shows A');

  await w.notice(at(2));
  assert.deepEqual(await w.round(at(2)), [], 'no second line while first waits');
  assertPostToolHint(w.tool(at(2) + 10 * SECOND), 'heyfleet: 2 unread for kq', 'hook shows B');

  // Turn ends; waiting line starts at 2:20 and is stopped because both A and B were shown.
  assertStopped(w.prompt(at(2) + 20 * SECOND, w.queued[0].line), 'waiting line stopped');

  assert.deepEqual(await w.round(aShownAt + AGAIN - 1), [], 'no retry before 5 min after A');
  const retry = await w.round(aShownAt + AGAIN);
  assert.equal(retry.length, 1, 'shared retry queued at 5 min after A');
  assert.ok(w.queued[1].line.includes('2 unread for kq'), 'counts both A and B');
  assert.ok(w.queued[1].line.endsWith('Again.'), 'is a retry line');
  assert.deepEqual(await w.round(at(2) + 10 * SECOND + AGAIN), [], 'no separate retry 5 min after B');
});

// ============================================================ Req 8: UserPromptSubmit stops redundant queued lines

test('Req 8: first queued line starting when hook already showed every unread notice and no retry is due is stopped (decision: "block") even though unread mail exists', async (t) => {
  const w = await world(t);
  const a = await w.notice(at(0));
  await w.round(at(0));
  const firstLine = w.queued[0].line;

  const shownAt = at(0) + 10 * SECOND;
  assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'hook shows A');

  // A is still unread, < 5 min after shownAt: queued line starts and must be stopped.
  assertStopped(w.prompt(at(2), firstLine), 'first line stopped while A is still unread');

  // Notice A is still unread for inbox.
  const readRes = await w.read(at(3));
  assert.equal(readRes.notices.length, 1);
  assert.equal(readRes.notices[0].messageId, a.id);
});

test('Req 8: retry line ("Again.") starting after hook already showed the retry is stopped (decision: "block") even though unread mail exists', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.round(at(0));

  const shownAt = at(0) + 10 * SECOND;
  assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'hook shows A');

  // Waker queues "Again." at 5:10 while turn still runs.
  const retryAt = shownAt + AGAIN;
  await w.round(retryAt);
  assert.equal(w.queued.length, 2, 'set-up: retry line queued');
  const retryLine = w.queued[1].line;
  assert.ok(retryLine.endsWith('Again.'), 'set-up: retry line');

  // Hook shows the retry at 5:20 in the running turn.
  assertPostToolHint(w.tool(retryAt + 10 * SECOND), 'heyfleet: 1 unread for kq', 'hook shows retry');

  // Turn ends, retry line starts at 5:30 while A is still unread -> must be stopped.
  assertStopped(w.prompt(retryAt + 20 * SECOND, retryLine), 'retry line stopped after hook already showed retry');
});

test('Req 8: first line starting after a partial read when every remaining unread notice was already shown by hook and no retry is due is stopped', async (t) => {
  for (const startAt of [at(2), at(6)]) {
    await t.test(startAt === at(2) ? 'before 5 minutes' : 'past 5 minutes (retry cancelled by partial read)', async (st) => {
      const w = await world(st);
      await w.notice(at(0));
      await w.notice(at(0) + 100);
      await w.round(at(0));
      const firstLine = w.queued[0].line;

      assertPostToolHint(w.tool(at(0) + 10 * SECOND), 'heyfleet: 2 unread for kq', 'hook shows A and B');
      const partial = await w.read(at(1));
      assert.equal(partial.notices.length, 1, 'set-up: read A, leaving B unread');

      assertStopped(w.prompt(startAt, firstLine), 'first line stopped with remaining unread B already shown');
    });
  }
});

test('Req 8 (contrasts): queued line is NOT stopped when an unshown notice exists or a retry is due; user prompt is NEVER stopped', async (t) => {
  await t.test('newer unread notice B was not shown by hook yet -> queued line NOT stopped', async (st) => {
    const w = await world(st);
    await w.notice(at(0));
    await w.round(at(0));
    const firstLine = w.queued[0].line;
    assertPostToolHint(w.tool(at(0) + 10 * SECOND), 'heyfleet: 1 unread for kq', 'hook shows A');

    // B arrives with no subsequent tool call.
    await w.notice(at(1));
    assertNotStopped(w.prompt(at(2), firstLine), 'queued line must run to deliver unshown notice B');
  });

  await t.test('retry is due and was not shown by hook -> queued first line NOT stopped', async (st) => {
    const w = await world(st);
    await w.notice(at(0));
    await w.round(at(0));
    const firstLine = w.queued[0].line;
    const shownAt = at(0) + 10 * SECOND;
    assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'hook shows A');

    assertNotStopped(w.prompt(shownAt + AGAIN, firstLine), 'first line must run when retry is due');
  });

  await t.test('retry is due and was not shown by hook -> queued retry line ("Again.") NOT stopped', async (st) => {
    const w = await world(st, { opens: false });
    await w.notice(at(0));
    await w.round(at(0));
    const shownAt = at(0) + 10 * SECOND;
    assertPostToolHint(w.tool(shownAt), 'heyfleet: 1 unread for kq', 'hook shows A');
    assertStopped(w.prompt(at(2), w.queued[0].line), 'set-up: first line stopped while nothing due');

    await w.round(shownAt + AGAIN);
    assert.equal(w.queued.length, 2, 'set-up: retry line queued');
    assert.ok(w.queued[1].line.endsWith('Again.'));
    assertNotStopped(w.prompt(shownAt + AGAIN + 10 * SECOND, w.queued[1].line), 'retry line must run when hook did not show retry');
  });

  await t.test('user own prompt is never stopped even when all unread notices were shown by hook', async (st) => {
    const w = await world(st);
    await w.notice(at(0));
    await w.round(at(0));
    assertPostToolHint(w.tool(at(0) + 10 * SECOND), 'heyfleet: 1 unread for kq', 'hook shows A');

    for (const userPrompt of ['continue with step 2', 'heyfleet: 1 unread for kq', '']) {
      assertNotStopped(w.prompt(at(1), userPrompt), `user prompt ${JSON.stringify(userPrompt)} must never be stopped`);
    }
  });
});

// ============================================================ Req 9: gate & no-name / no-store

test('Req 9: a chat with no name or missing/empty session_id gets nothing and claims nothing', async (t) => {
  const w = await world(t);
  await w.notice(at(0), { toBot: 'kq' });
  await w.notice(at(0) + 100, { toBot: 'ops' });

  // Unbound chat gets nothing.
  assert.equal(w.tool(at(1), { chat: 'unbound-chat' }), '', 'unbound chat');
  // Missing or empty session_id gets nothing.
  const noSession = postToolInput({ transcriptPath: w.desktop });
  delete noSession.session_id;
  assert.equal(w.toolHintFor({ input: noSession, env: {}, home: w.home, now: at(1) }), '', 'missing session_id');
  assert.equal(w.toolHintFor({ input: { ...noSession, session_id: '' }, env: {}, home: w.home, now: at(1) }), '', 'empty session_id');

  // Contrast: nothing was claimed.
  await w.take('unbound-chat', 'ops');
  assertPostToolHint(w.tool(at(1) + SECOND, { chat: 'unbound-chat' }), 'heyfleet: 1 unread for ops', 'unbound chat takes ops/home');
  assertPostToolHint(w.tool(at(1) + SECOND, { chat: CHAT }), 'heyfleet: 1 unread for kq', 'bound chat gets kq');
});

test('Req 9: off inside Orca (any non-computer-use ORCA_ var or orca_desktop originator), ON under Orca computer-use launch vars', async (t) => {
  const w = await world(t);
  await w.notice(at(0));

  const offCases = [
    ['ORCA_AGENT_SESSION_ID', w.desktop, { ORCA_AGENT_SESSION_ID: 'sess-1' }],
    ['unknown empty ORCA_ var', w.desktop, { ORCA_CUSTOM_EMPTY: '' }],
    ['computer-use var combined with other ORCA_ var', w.desktop, { ORCA_APP_VERSION: '1.4.326', ORCA_BOT: 'x' }],
    ['orca_desktop transcript originator', transcript(w.s.dir, 'orca_desktop'), {}],
  ];
  for (const [label, transcriptPath, env] of offCases) {
    assert.equal(w.tool(at(1), { transcriptPath, env }), '', `off: ${label}`);
  }

  // Positive contrast: computer-use launch vars only -> stays ON, and notice was not claimed by off calls!
  const computerUseEnv = {
    ORCA_COMPUTER_USE: '1',
    ORCA_COMPUTER_DISPLAY: '2',
    ORCA_APP_VERSION: '1.4.326',
    ORCA_USER_DATA_PATH: '/Users/someone/Library/Application Support/orca',
    ORCA_WSL_HOSTS_GATE_STATE: '0',
  };
  assertPostToolHint(w.tool(at(1) + SECOND, { env: computerUseEnv }), 'heyfleet: 1 unread for kq', 'computer-use launch vars stay ON');
});

test('Req 9: off in standalone Codex CLI (codex-tui, codex_exec, missing/empty/garbled/absent transcript) and claims nothing', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  const emptyFile = path.join(w.s.dir, 'empty.jsonl');
  fs.writeFileSync(emptyFile, '');

  const offCases = [
    ['codex-tui', transcript(w.s.dir, 'codex-tui')],
    ['codex_exec', transcript(w.s.dir, 'codex_exec')],
    ['missing transcript', path.join(w.s.dir, 'missing.jsonl')],
    ['empty transcript', emptyFile],
    ['garbled transcript', transcript(w.s.dir, null, { name: 'garbled.jsonl', firstLine: '{"type":"session_me' })],
    ['no transcript_path', undefined],
  ];
  for (const [label, transcriptPath] of offCases) {
    assert.equal(w.tool(at(1), { transcriptPath }), '', `off: ${label}`);
  }

  // Contrast: same chat in Codex Desktop gets the notice (nothing claimed by off calls).
  assertPostToolHint(w.tool(at(1) + SECOND), 'heyfleet: 1 unread for kq', 'Codex Desktop stays ON');
});

test('Req 9: when no store.db exists yet, returns nothing and creates nothing under home', async (t) => {
  const toolHintFor = await loadToolHint();
  const s = scratch(t, 'issue170-nostore-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const desktop = transcript(s.dir, 'Codex Desktop');

  assert.equal(toolHintFor({ input: postToolInput({ transcriptPath: desktop }), env: {}, home, now: at(0) }), '');
  assert.deepEqual(listTree(home), [], 'nothing created in empty home');

  const dir = path.dirname(codexStoreFile(home));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}\n');
  assert.equal(toolHintFor({ input: postToolInput({ transcriptPath: desktop }), env: {}, home, now: at(0) }), '');
  assert.deepEqual(listTree(home), ['.heyfleet', '.heyfleet/codex', '.heyfleet/codex/config.json'], 'no store.db created');
});

// ============================================================ Req 10: busy store

test('Req 10: busy store (BEGIN IMMEDIATE lock) adds nothing within busyTimeoutMs and leaves notice unread/unclaimed until lock releases', async (t) => {
  const w = await world(t);
  await w.notice(at(0));

  const locker = new DatabaseSync(w.ctx.file);
  w.s.onCleanup(() => {
    try { locker.exec('ROLLBACK'); } catch { /* already released */ }
    locker.close();
  });
  locker.exec('BEGIN IMMEDIATE');

  const whileLocked = w.tool(at(1), { busyTimeoutMs: 50 });
  assert.equal(whileLocked, '', 'returns empty string without throwing while store is locked');

  locker.exec('ROLLBACK');

  // Notice was left unread and unclaimed: next call shows it.
  assertPostToolHint(w.tool(at(1) + SECOND), 'heyfleet: 1 unread for kq', 'notice arrives once lock is released');
});

test('Req 10 (CLI): real hook command exits 0 with empty stdout when store is locked by BEGIN IMMEDIATE, and shows notice after release', { skip: process.platform === 'win32' }, async (t) => {
  const s = scratch(t, 'issue170-busy-cli-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setIdentity(ctx.store, CHAT, 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq' }], { now: base + 1000 });
  const desktop = transcript(s.dir, 'Codex Desktop');
  const stdin = JSON.stringify(postToolInput({ session: CHAT, transcriptPath: desktop }));

  const locker = new DatabaseSync(ctx.file);
  s.onCleanup(() => {
    try { locker.exec('ROLLBACK'); } catch { /* already released */ }
    locker.close();
  });
  locker.exec('BEGIN IMMEDIATE');

  const locked = runPostToolHook(s, { home, stdin });
  assert.equal(locked.signal, null, `must exit cleanly; stderr: ${locked.stderr}`);
  assert.equal(locked.status, 0, `exit 0 when locked; stderr: ${locked.stderr}`);
  assert.equal(locked.stdout, '', 'empty stdout when locked');

  locker.exec('ROLLBACK');

  const unlocked = runPostToolHook(s, { home, stdin });
  assert.equal(unlocked.status, 0, `exit 0 after unlock; stderr: ${unlocked.stderr}`);
  assertPostToolHint(unlocked.stdout, 'heyfleet: 1 unread for kq', 'notice still arrives after lock release');
});

// ============================================================ Req 11 & 12: never modifies tool call/result, bad stdin, no notice text

test('Req 11 & 12: tool call and result are never modified, malformed inputs never throw, and no notice text appears in stdout or stderr', async (t) => {
  const w = await world(t);
  const sentinel = 'SECRET-BODY-SENTINEL-7391-DO-NOT-LEAK';
  await w.notice(at(0), { body: sentinel });

  // Malformed unit inputs return "" without throwing.
  assert.equal(w.toolHintFor(), '');
  assert.equal(w.toolHintFor({ input: null, env: {}, home: w.home, now: at(1) }), '');
  assert.equal(w.toolHintFor({ input: {}, env: {}, home: w.home, now: at(1) }), '');

  // Works for any tool name without modifying tool_input or tool_response, and leaks no body text.
  const out = w.tool(at(1), {
    inputOver: {
      toolName: 'mcp__other__fetch',
      toolInput: { url: 'https://example.test' },
      toolResponse: { status: 200, body: 'ok' },
    },
  });
  assertPostToolHint(out, 'heyfleet: 1 unread for kq', 'only additionalContext returned');
  assert.equal(out.includes(sentinel), false, 'no notice body in output');
});

test('Req 11, 12 & 13 (CLI): real hook command from hooks.json runs via /bin/sh with PLUGIN_ROOT from an unrelated cwd, leaks no notice text, and handles bad/empty stdin', posixOnly, async (t) => {
  const s = scratch(t, 'issue170-cli-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setIdentity(ctx.store, CHAT, 'kq');
  const sentinel = 'CLI-SECRET-BODY-SENTINEL-9482-NEVER-PRINT';
  await ctx.seed(
    [
      { n: 1, toBot: 'kq', body: sentinel },
      { n: 2, toBot: 'kq', body: 'second notice body' },
      { n: 3, toBot: 'ops', body: 'other bot body' },
    ],
    { now: base + 1000 },
  );
  const desktop = transcript(s.dir, 'Codex Desktop');

  // Bad or empty stdin exits 0 with empty stdout and claims nothing.
  for (const bad of ['{not json', '', 'null', '[]', '"text"', '{"session_id":']) {
    const r = runPostToolHook(s, { home, stdin: bad });
    assert.equal(r.status, 0, `bad stdin ${JSON.stringify(bad)}: exit 0; stderr: ${r.stderr}`);
    assert.equal(r.stdout, '', `bad stdin ${JSON.stringify(bad)}: empty stdout`);
  }

  // Under Orca: exits 0, empty stdout, claims nothing.
  const stdin = JSON.stringify(postToolInput({ session: CHAT, transcriptPath: desktop }));
  const underOrca = runPostToolHook(s, { home, stdin, env: { ORCA_AGENT_SESSION_ID: 'x' } });
  assert.equal(underOrca.status, 0, `under Orca: stderr: ${underOrca.stderr}`);
  assert.equal(underOrca.stdout, '', 'under Orca: empty stdout');

  // Under Orca computer-use launch vars: stays ON, prints exact hint JSON, leaks no notice body.
  const first = runPostToolHook(s, { home, stdin, env: { ORCA_APP_VERSION: '1.4.326', ORCA_COMPUTER_USE: '1' } });
  assert.equal(first.status, 0, `first run: stderr: ${first.stderr}`);
  assertPostToolHint(first.stdout, 'heyfleet: 2 unread for kq', 'CLI first hint');
  assert.equal(first.stdout.includes(sentinel), false, 'sentinel absent from stdout');
  assert.equal(first.stderr.includes(sentinel), false, 'sentinel absent from stderr');

  // Second tool call right after: prints nothing.
  const second = runPostToolHook(s, { home, stdin });
  assert.equal(second.status, 0, `second run: stderr: ${second.stderr}`);
  assert.equal(second.stdout, '', 'CLI second call adds nothing');
});

test('Req 13 (CLI): real hook command with no store prints nothing and creates nothing', posixOnly, (t) => {
  const s = scratch(t, 'issue170-cli-nostore-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  const r = runPostToolHook(s, { home, stdin: JSON.stringify(postToolInput({ session: CHAT, transcriptPath: desktop })) });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.equal(r.stdout, '');
  assert.deepEqual(listTree(home), [], 'nothing created under home');
});
