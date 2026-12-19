// Tests for issue 16.1, review round 1 of PR 39, R9: which bot a chat is.
// plugins/codex/scripts/bind.js (bindFor, chatBot), hintFor with a bound
// chat, and the real PostToolUse command from plugins/codex/hooks/hooks.json.
// Requirement: work/issue-16-codex/interface-round2.md "R9 new": a successful
//   whoami/inbox (tool_input.bot) or send (tool_input.from) call binds the
//   chat (session_id) to that bot; gate first; off, no store, no session_id,
//   another tool, a failed call or a bad name record nothing and create
//   nothing; a later call naming another bot replaces the binding and writes
//   one stderr line naming the old and new bot; per chat. A bound chat's hint
//   has only its own bot's line and claims only that bot's notices. As a
//   script: nothing on stdout, exit 0, also on bad stdin.
// Review: work/review-pr-39/review.md, note "Routing" (bind a validated bot
//   name to session_id on a successful agent-msg tool call).
// Spec: specs/message-delivery/spec.md "Bots are told by a fixed hint".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bindFor, chatBot } from '../../../plugins/codex/scripts/bind.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE } from '../../core/helpers/messages.js';
import { codexStore, codexStoreFile, transcript, hookInput, hintObject, listTree, pluginDir } from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const tool = (name) => `mcp__agent-msg__${name}`;

// The PostToolUse stdin Codex gives (interface-round2.md R9).
function toolCall({ session = 'chat-1', transcriptPath, name = tool('whoami'), args = { bot: 'kb' }, isError = false, text = 'ok' } = {}) {
  const input = {
    session_id: session,
    cwd: '/Users/someone/project',
    hook_event_name: 'PostToolUse',
    model: 'gpt-6.3-astra',
    permission_mode: 'default',
    turn_id: 'turn-1',
    tool_name: name,
    tool_use_id: 'call_1',
    tool_input: args,
    tool_response: { content: [{ type: 'text', text }], isError },
  };
  if (transcriptPath !== undefined) input.transcript_path = transcriptPath;
  return input;
}

function world(t) {
  const s = scratch(t, 'issue16-bind-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  const bind = (opts, env = {}) => bindFor({ input: toolCall({ transcriptPath: desktop, ...opts }), env, home });
  const bound = (chat) => chatBot(ctx.store, chat);
  const hint = (session, now = NOW) => hintFor({ input: hookInput({ session, transcriptPath: desktop }), env: {}, home, now });
  return { s, home, ctx, desktop, bind, bound, hint };
}

// ------------------------------------------------------------ bindFor and chatBot

test('R9 whoami and inbox bind the chat to tool_input.bot, send to tool_input.from', (t) => {
  const w = world(t);
  assert.equal(w.bind({ session: 'chat-1', name: tool('whoami'), args: { bot: 'kb' } }), 'kb');
  assert.equal(w.bind({ session: 'chat-2', name: tool('inbox'), args: { bot: 'ops' } }), 'ops');
  assert.equal(
    w.bind({ session: 'chat-3', name: tool('send'), args: { from: 'rev', to: 'owner/mac-a/claude-code/kb', body: 'done, see PR #4', wake: true } }),
    'rev',
  );
  assert.equal(w.bound('chat-1'), 'kb');
  assert.equal(w.bound('chat-2'), 'ops');
  assert.equal(w.bound('chat-3'), 'rev');
  assert.equal(w.bound('chat-unknown'), null, 'a chat never bound');
});

test('R9 a name must be [a-z0-9-]{1,32}: good names bind, others bind nothing', (t) => {
  const w = world(t);
  const good = ['a', 'kb-2', 'a'.repeat(32), '0-9'];
  good.forEach((bot, i) => {
    assert.equal(w.bind({ session: `good-${i}`, args: { bot } }), bot, JSON.stringify(bot));
    assert.equal(w.bound(`good-${i}`), bot);
  });
  const bad = ['', 'KB', 'k b', 'kb_x', 'kb.x', 'a'.repeat(33), 'kb\n', 42, null];
  bad.forEach((bot, i) => {
    assert.equal(w.bind({ session: `bad-${i}`, args: { bot } }), null, JSON.stringify(bot));
    assert.equal(w.bound(`bad-${i}`), null, JSON.stringify(bot));
  });
});

test('R9 a failed call, another tool, or a call without the name binds nothing', (t) => {
  const w = world(t);
  const none = [
    ['failed whoami', { name: tool('whoami'), args: { bot: 'kb' }, isError: true, text: 'not set up' }],
    ['failed send', { name: tool('send'), args: { from: 'kb', to: 'owner/mac-a/claude-code/x', body: 'hi' }, isError: true }],
    ['friends', { name: tool('friends'), args: { action: 'list', bot: 'kb' } }],
    ['another server', { name: 'mcp__other__send', args: { from: 'kb', to: 'x', body: 'hi' } }],
    ['another server whoami', { name: 'mcp__other__whoami', args: { bot: 'kb' } }],
    ['a shell call', { name: 'shell', args: { command: ['echo', 'kb'], bot: 'kb' } }],
    ['whoami without bot', { name: tool('whoami'), args: {} }],
    ['send names bot, not from', { name: tool('send'), args: { bot: 'kb', to: 'owner/mac-a/claude-code/x', body: 'hi' } }],
    ['inbox names from, not bot', { name: tool('inbox'), args: { from: 'kb' } }],
  ];
  for (const [what, opts] of none) {
    assert.equal(w.bind({ session: 'chat-1', ...opts }), null, what);
    assert.equal(w.bound('chat-1'), null, what);
  }
  // The contrast: the same chat, a successful whoami.
  assert.equal(w.bind({ session: 'chat-1', name: tool('whoami'), args: { bot: 'kb' } }), 'kb');
  assert.equal(w.bound('chat-1'), 'kb');
});

test('R9 off (under Orca, not the app, no record) binds nothing', (t) => {
  const w = world(t);
  const cases = [
    ['ORCA_ variable', { transcriptPath: w.desktop }, { ORCA_AGENT_SESSION_ID: 'x' }],
    ['orca_desktop', { transcriptPath: transcript(w.s.dir, 'orca_desktop') }, {}],
    ['codex-tui', { transcriptPath: transcript(w.s.dir, 'codex-tui') }, {}],
    ['missing record', { transcriptPath: path.join(w.s.dir, 'missing.jsonl') }, {}],
  ];
  for (const [what, opts, env] of cases) {
    assert.equal(bindFor({ input: toolCall({ session: 'chat-1', ...opts }), env, home: w.home }), null, what);
    assert.equal(w.bound('chat-1'), null, what);
  }
  const noPath = toolCall({ session: 'chat-1' });
  assert.equal(bindFor({ input: noPath, env: {}, home: w.home }), null, 'no transcript_path');
  assert.equal(w.bound('chat-1'), null, 'no transcript_path');
  // The contrast.
  assert.equal(w.bind({ session: 'chat-1' }), 'kb');
});

test('R9 no session_id binds nothing', (t) => {
  const w = world(t);
  const input = toolCall({ transcriptPath: w.desktop });
  delete input.session_id;
  assert.equal(bindFor({ input, env: {}, home: w.home }), null);
  assert.equal(bindFor({ input: { ...input, session_id: '' }, env: {}, home: w.home }), null, 'empty session_id');
  assert.equal(bindFor({ input: { ...input, session_id: 'chat-1' }, env: {}, home: w.home }), 'kb', 'the contrast');
});

test('R9 no store: binds nothing and creates nothing', (t) => {
  const s = scratch(t, 'issue16-bind-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  assert.equal(bindFor({ input: toolCall({ transcriptPath: desktop }), env: {}, home }), null);
  assert.deepEqual(listTree(home), []);
  // The identity's folder without a store.db: still no store.db.
  const dir = path.dirname(codexStoreFile(home));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}\n');
  assert.equal(bindFor({ input: toolCall({ transcriptPath: desktop }), env: {}, home }), null);
  assert.deepEqual(listTree(home), ['.agent-msg', '.agent-msg/codex', '.agent-msg/codex/config.json']);
});

test('R9 a later successful call naming another bot replaces the binding of that chat only', (t) => {
  const w = world(t);
  assert.equal(w.bind({ session: 'chat-1', args: { bot: 'kb' } }), 'kb');
  assert.equal(w.bind({ session: 'chat-2', args: { bot: 'ops' } }), 'ops');
  assert.equal(w.bind({ session: 'chat-1', name: tool('inbox'), args: { bot: 'rev' } }), 'rev');
  assert.equal(w.bound('chat-1'), 'rev');
  assert.equal(w.bound('chat-2'), 'ops', 'the other chat keeps its bot');
  // A failed or bad later call does not replace it.
  assert.equal(w.bind({ session: 'chat-1', args: { bot: 'zz' }, isError: true }), null);
  assert.equal(w.bind({ session: 'chat-1', args: { bot: 'Bad Name' } }), null);
  assert.equal(w.bound('chat-1'), 'rev');
});

// ------------------------------------------------------------ the hint of a bound chat

test('R9 a bound chat is hinted only for its own bot; other bots stay unclaimed there until the chat is rebound', async (t) => {
  const w = world(t);
  await w.ctx.seed([
    { n: 1, toBot: 'kb' },
    { n: 2, toBot: 'kb' },
    { n: 3, toBot: 'ops' },
  ]);
  w.bind({ session: 'chat-1', args: { bot: 'kb' } });
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject('agent-msg: 2 unread for kb'));
  assert.equal(w.hint('chat-1'), '', 'kb already announced in chat-1');

  // Rebound to ops: ops' notice was not claimed in chat-1, so it shows now.
  w.bind({ session: 'chat-1', name: tool('whoami'), args: { bot: 'ops' } });
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject('agent-msg: 1 unread for ops'));

  // An unbound chat gets the per-bot lines.
  assert.deepEqual(JSON.parse(w.hint('chat-2')), hintObject('agent-msg: 2 unread for kb', 'agent-msg: 1 unread for ops'));
});

test('R9 a bound chat with nothing for its bot gets no hint, even when another bot has notices', async (t) => {
  const w = world(t);
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  w.bind({ session: 'chat-1', args: { bot: 'quiet' } });
  assert.equal(w.hint('chat-1'), '');
  // A notice for its own bot is hinted, with that bot's count only.
  await w.ctx.seed([{ n: 2, toBot: 'quiet' }], { now: NOW });
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject('agent-msg: 1 unread for quiet'));
});

// ------------------------------------------------------------ the real PostToolUse command

function postToolUseCommand() {
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks', 'hooks.json'), 'utf8'));
  const commands = (hooks.hooks.PostToolUse ?? []).flatMap((g) => g.hooks ?? []).filter((h) => h.type === 'command');
  assert.equal(commands.length, 1, 'one PostToolUse command hook');
  return commands[0].command;
}

// Run as Codex runs a hook command: through /bin/sh, PLUGIN_ROOT set, in the
// chat's folder (an unrelated one here), the hook JSON on stdin.
function runBindHook(s, { home, stdin, env = {} }) {
  const cwd = path.join(s.dir, 'some-project');
  fs.mkdirSync(cwd, { recursive: true });
  const result = spawnSync('/bin/sh', ['-c', postToolUseCommand()], {
    cwd,
    env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PLUGIN_ROOT: pluginDir, ...env },
    input: stdin,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.error, undefined, `spawn: ${result.error?.message}`);
  return result;
}

const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };
const lines = (text) => text.split('\n').filter((l) => l.trim() !== '');

test('R9 the real PostToolUse command binds the chat, prints nothing, and writes one stderr line when the bot changes', posixOnly, (t) => {
  const w = world(t);
  const first = runBindHook(w.s, { home: w.home, stdin: JSON.stringify(toolCall({ transcriptPath: w.desktop, args: { bot: 'kb' } })) });
  assert.equal(first.status, 0, `exit 0; stderr: ${first.stderr}`);
  assert.equal(first.stdout, '');
  assert.deepEqual(lines(first.stderr), [], 'no line for a first binding');
  assert.equal(w.bound('chat-1'), 'kb');

  const same = runBindHook(w.s, { home: w.home, stdin: JSON.stringify(toolCall({ transcriptPath: w.desktop, name: tool('inbox'), args: { bot: 'kb' } })) });
  assert.equal(same.status, 0, `stderr: ${same.stderr}`);
  assert.deepEqual(lines(same.stderr), [], 'no line when the bot stays the same');

  const other = runBindHook(w.s, { home: w.home, stdin: JSON.stringify(toolCall({ transcriptPath: w.desktop, name: tool('inbox'), args: { bot: 'ops' } })) });
  assert.equal(other.status, 0, `stderr: ${other.stderr}`);
  assert.equal(other.stdout, '');
  const [line, ...more] = lines(other.stderr);
  assert.deepEqual(more, [], `one stderr line: ${JSON.stringify(other.stderr)}`);
  assert.match(line ?? '', /\bkb\b/, 'names the old bot');
  assert.match(line ?? '', /\bops\b/, 'names the new bot');
  assert.equal(w.bound('chat-1'), 'ops');
});

test('R9 the real PostToolUse command exits 0 with no output on bad stdin and when off', posixOnly, (t) => {
  const w = world(t);
  for (const stdin of ['{not json', '', 'null', '[]', '"text"']) {
    const r = runBindHook(w.s, { home: w.home, stdin });
    assert.equal(r.status, 0, `stdin ${JSON.stringify(stdin)}: exit 0; stderr: ${r.stderr}`);
    assert.equal(r.stdout, '', `stdin ${JSON.stringify(stdin)}: no output`);
  }
  const off = runBindHook(w.s, { home: w.home, stdin: JSON.stringify(toolCall({ transcriptPath: w.desktop })), env: { ORCA_AGENT_SESSION_ID: 'x' } });
  assert.equal(off.status, 0, `stderr: ${off.stderr}`);
  assert.equal(off.stdout, '');
  assert.equal(w.bound('chat-1'), null, 'under Orca: not bound');
  // The contrast: the same call in the app binds.
  const on = runBindHook(w.s, { home: w.home, stdin: JSON.stringify(toolCall({ transcriptPath: w.desktop })) });
  assert.equal(on.status, 0, `stderr: ${on.stderr}`);
  assert.equal(w.bound('chat-1'), 'kb');
});
