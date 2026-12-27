// Tests for issue 93: desktop apps started through Orca computer use keep
// the Heyfleet plugin on, while Orca chats and terminals keep it off.
//
// Spec: openspec/changes/apps-started-by-orca-keep-heyfleet/specs/harness-plugins/spec.md
//   - "Claude Code plugin in the desktop app only" (Started through Orca computer use, Inside Orca, Command line, Deny access to ~/.heyfleet)
//   - "Codex plugin in the Codex app" (Started through Orca computer use, Inside Orca, Command line)
//   - "Antigravity plugin in the desktop app only" (Started through Orca computer use, Inside Orca, Command line)
//   - "Copilot plugin in the desktop app only" (Started through Orca computer use, Inside Orca, Command line)
//
// Written independently from the spec and public interface only (plugins/ and
// core/ source files were not read). Every test uses scratch homes under
// <repo>/.tmp and in-memory fakes for Google/MCP/process ancestry.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { scratch, repoRoot } from '../core/helpers/procs.js';
import { T0, MINUTE, certs, HEX32 } from '../core/helpers/messages.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';

import * as claudeHelpers from '../claude-code/helpers.js';
import * as codexHelpers from './codex/helpers.js';
import * as agyHelpers from './antigravity/helpers.js';
import * as copilotHelpers from './copilot/helpers.js';

const T = { timeout: 30_000 };
const NOW = T0 + 5 * MINUTE;
const CLAUDE_TOOL_NAMES = ['friends', 'inbox', 'log', 'send', 'whoami'];
const PANEL_TOOL_NAMES = ['friends', 'inbox', 'log', 'open_panel', 'panel_change', 'panel_state', 'send', 'whoami'];
// After the first round of live checks (2026-12-26), Codex also lists the
// three choice tools by default, and Antigravity after the second round
// (2026-12-26). GitHub Copilot lists only the five tools (2026-12-26): a
// Copilot chat that the app brought back after its idle unload got no
// Heyfleet tool server while page tools were offered.
const PANEL_AND_CHOICE_TOOL_NAMES = [...PANEL_TOOL_NAMES, 'choice_press', 'choice_state', 'show_choice'].sort();
const QUIET = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 60_000, pollMs: 50, retryMs: 1000, minEmptyGapMs: 10 };
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

const load = (rel) => import(pathToFileURL(path.join(repoRoot, rel)).href);
const loadCodexGate = () => load('plugins/codex/scripts/gate.js');
const loadCodexHint = () => load('plugins/codex/scripts/hint.js');
const loadCodexServer = () => load('plugins/codex/scripts/server.js');
const loadCopilotServer = () => load('plugins/copilot/scripts/server.js');

// ============================================================ Shared environment fixtures

// Six environment variables inherited by desktop apps started through Orca
// computer use (none of these marks an Orca chat, pane, or terminal).
const COMPUTER_USE_VARS = [
  ['ORCA_COMPUTER_SIDECAR', '/Applications/Orca.app/Contents/Resources/orca-computer'],
  ['ORCA_COMPUTER_SIDECAR_DEV_BUILD', '0'],
  ['ORCA_COMPUTER_USE_SCK_SCREENSHOTS', '1'],
  ['ORCA_APP_VERSION', '1.4.308'],
  ['ORCA_USER_DATA_PATH', '/Users/someone/Library/Application Support/orca'],
  ['ORCA_WSL_HOSTS_GATE_STATE', '0'],
];

const COMPUTER_USE_ENV = Object.freeze(Object.fromEntries(COMPUTER_USE_VARS));

// Each computer-use variable individually (non-empty and empty "") plus
// future/unknown ORCA_COMPUTER_* prefix names that MUST also be ignored.
const SINGLE_COMPUTER_USE_ENVS = [
  ...COMPUTER_USE_VARS.flatMap(([k, v]) => [
    [`${k}=${v}`, { [k]: v }],
    [`${k}="" (empty)`, { [k]: '' }],
  ]),
  ['ORCA_COMPUTER_FUTURE_FLAG=1', { ORCA_COMPUTER_FUTURE_FLAG: '1' }],
  ['ORCA_COMPUTER_EXTRA="" (empty)', { ORCA_COMPUTER_EXTRA: '' }],
  ['computer-use + future ORCA_COMPUTER_*', { ...COMPUTER_USE_ENV, ORCA_COMPUTER_FUTURE_FLAG: '1', ORCA_COMPUTER_EXTRA: '' }],
];

// Six environment variables that mark an Orca chat, pane, or terminal.
const ORCA_CHAT_MARKERS = [
  ['ORCA_AGENT_SESSION_ID', 'orca-sess-1'],
  ['ORCA_AGENT_SESSION_SPAWN_TOKEN', 'orca-spawn-tok-1'],
  ['ORCA_PANE_KEY', 'orca-pane-1'],
  ['ORCA_AGENT_PANE', '1'],
  ['ORCA_TERMINAL_HANDLE', 'orca-term-1'],
  ['ORCA_STRUCTURED_SESSION', '1'],
];

// Each Orca chat/pane/terminal marker individually (non-empty and empty "")
// plus combined with all computer-use variables.
const SINGLE_ORCA_MARKER_ENVS = ORCA_CHAT_MARKERS.flatMap(([k, v]) => [
  [`${k} non-empty`, { [k]: v }],
  [`${k}="" (empty)`, { [k]: '' }],
  [`computer-use + ${k} non-empty`, { ...COMPUTER_USE_ENV, [k]: v }],
  [`computer-use + ${k}="" (empty)`, { ...COMPUTER_USE_ENV, [k]: '' }],
]);

// Unknown/made-up ORCA_ names, other Orca chat vars, and near-miss names that
// must NOT be ignored under the exclusion rule.
const UNKNOWN_AND_NEARMISS_ORCA_ENVS = [
  ['ORCA_X=1', { ORCA_X: '1' }],
  ['ORCA_X="" (empty)', { ORCA_X: '' }],
  ['ORCA_UNKNOWN_FLAG=1', { ORCA_UNKNOWN_FLAG: '1' }],
  ['ORCA_="" (empty)', { ORCA_: '' }],
  ['ORCA_CHAT_SCRATCH_DIR=/scratch', { ORCA_CHAT_SCRATCH_DIR: '/scratch' }],
  ['near-miss ORCA_COMPUTER=1', { ORCA_COMPUTER: '1' }],
  ['near-miss ORCA_APP_VERSION_EXTRA=1', { ORCA_APP_VERSION_EXTRA: '1' }],
  ['near-miss ORCA_USER_DATA_PATH_2=/x', { ORCA_USER_DATA_PATH_2: '/x' }],
  ['near-miss ORCA_WSL_HOSTS_GATE_STATE_X=1', { ORCA_WSL_HOSTS_GATE_STATE_X: '1' }],
  ['computer-use + ORCA_X=""', { ...COMPUTER_USE_ENV, ORCA_X: '' }],
  ['computer-use + ORCA_CHAT_SCRATCH_DIR=/scratch', { ...COMPUTER_USE_ENV, ORCA_CHAT_SCRATCH_DIR: '/scratch' }],
  ['computer-use + near-miss ORCA_COMPUTER=1', { ...COMPUTER_USE_ENV, ORCA_COMPUTER: '1' }],
];

// Realistic 16-variable Orca Claude chat environment (from interface.md).
const ORCA_CLAUDE_CHAT_ORCA_VARS = Object.freeze({
  ORCA_AGENT_SESSION_ID: 'orca-sess-claude-1',
  ORCA_AGENT_SESSION_SPAWN_TOKEN: 'spawn-tok-1',
  ORCA_APP_VERSION: '1.4.308',
  ORCA_BOT_TOOLS_TOKEN: 'bot-tok-1',
  ORCA_CHAT_SCRATCH_DIR: '/Users/someone/orca-scratch/chat-1',
  ORCA_CLAUDE_INJECTED_CONFIG_DIR: '/Users/someone/orca-claude-cfg',
  ORCA_CLAUDE_PROFILE_POINTER: '/Users/someone/orca-claude-profile',
  ORCA_CLI_BIN_DIR: '/Applications/Orca.app/Contents/Resources/bin',
  ORCA_CLI_COMMAND: '/Applications/Orca.app/Contents/Resources/bin/orca',
  ORCA_ENVIRONMENT: 'production',
  ORCA_PAIRING_CODE: 'pair-1',
  ORCA_PROVIDER_TREE: 'tree-1',
  ORCA_REMOTE_PAIRING: '0',
  ORCA_STRUCTURED_SESSION: '1',
  ORCA_USER_DATA_PATH: '/Users/someone/Library/Application Support/orca',
  ORCA_WSL_HOSTS_GATE_STATE: '0',
});

const ORCA_CLAUDE_CHAT_ENV = Object.freeze({
  CLAUDE_CODE_ENTRYPOINT: 'orca',
  ...ORCA_CLAUDE_CHAT_ORCA_VARS,
});

// Realistic 16-variable Orca Antigravity `agy acp` chat environment (from interface.md).
const ORCA_AGY_ACP_ENV = Object.freeze({
  ORCA_ACP_DIRECT_MCP_AGENT: '1',
  ORCA_AGENT_SESSION_ID: 'orca-sess-agy-1',
  ORCA_AGENT_SESSION_SPAWN_TOKEN: 'spawn-tok-2',
  ORCA_APP_VERSION: '1.4.308',
  ORCA_BOT_TOOLS_TOKEN: 'bot-tok-2',
  ORCA_CHAT_SCRATCH_DIR: '/Users/someone/orca-scratch/chat-2',
  ORCA_CLI_BIN_DIR: '/Applications/Orca.app/Contents/Resources/bin',
  ORCA_CLI_COMMAND: '/Applications/Orca.app/Contents/Resources/bin/orca',
  ORCA_ENVIRONMENT: 'production',
  ORCA_PAIRING_CODE: 'pair-2',
  ORCA_PROVIDER_TREE: 'tree-2',
  ORCA_REMOTE_PAIRING: '0',
  ORCA_STRUCTURED_SESSION: '1',
  ORCA_TERMINAL_HANDLE: 'term-2',
  ORCA_USER_DATA_PATH: '/Users/someone/Library/Application Support/orca',
  ORCA_WSL_HOSTS_GATE_STATE: '0',
});

const ALL_OFF_ORCA_ENVS = [
  ['full 16-var Orca Claude chat ORCA_* vars', ORCA_CLAUDE_CHAT_ORCA_VARS],
  ['full 16-var Orca Antigravity agy acp env', ORCA_AGY_ACP_ENV],
  ...SINGLE_ORCA_MARKER_ENVS,
  ...UNKNOWN_AND_NEARMISS_ORCA_ENVS,
];

function googleFor(...ids) {
  const google = fakeGoogle({ emptyWaitMs: 20 });
  for (const id of ids) {
    google.addSubscription(`inbox-${id}`);
    google.addSubscription(`dir-${id}`);
  }
  return google;
}

// ============================================================ 1. Claude Code plugin

test('Claude Code pluginOn: ON with claude-desktop + computer-use vars (all 6 and each individually, non-empty and empty)', T, async () => {
  const { pluginOn } = await claudeHelpers.plugin();
  assert.equal(
    pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ...COMPUTER_USE_ENV }),
    true,
    'all 6 computer-use vars with claude-desktop',
  );
  for (const [label, extra] of SINGLE_COMPUTER_USE_ENVS) {
    assert.equal(
      pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ...extra }),
      true,
      `claude-desktop + ${label}`,
    );
  }
});

test('Claude Code pluginOn: OFF under Orca chat/pane/terminal markers (full envs, single non-empty/empty, combined with computer-use) and non-desktop entrypoints with computer-use vars', T, async () => {
  const { pluginOn } = await claudeHelpers.plugin();
  // Full 16-var Orca Claude chat env (real entrypoint 'orca' AND even with 'claude-desktop').
  assert.equal(pluginOn(ORCA_CLAUDE_CHAT_ENV), false, 'full 16-var Orca Claude chat env');
  for (const [label, orcaVars] of ALL_OFF_ORCA_ENVS) {
    assert.equal(
      pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ...orcaVars }),
      false,
      `claude-desktop + ${label}`,
    );
  }
  // Non-desktop entrypoints MUST stay off even when computer-use vars are set.
  for (const [label, env] of [
    ['sdk-cli + computer-use', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', ...COMPUTER_USE_ENV }],
    ['orca + computer-use', { CLAUDE_CODE_ENTRYPOINT: 'orca', ...COMPUTER_USE_ENV }],
    ['cli + computer-use', { CLAUDE_CODE_ENTRYPOINT: 'cli', ...COMPUTER_USE_ENV }],
    ['unset entrypoint + computer-use', { ...COMPUTER_USE_ENV }],
  ]) {
    assert.equal(pluginOn(env), false, label);
  }
});

test('Claude Code entry points stay ON under computer-use env: tool server lists tools, chatHook issues ticket, promptHook hints, guardHook denies ~/.heyfleet', T, async (t) => {
  const { chatHook, promptHook, guardHook } = await claudeHelpers.plugin();
  const ctx = claudeHelpers.makeHome(t, { prefix: 'issue93-cc-on-' });
  const db = claudeHelpers.holdStore(ctx);
  const env = claudeHelpers.envOf(ctx.home, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ...COMPUTER_USE_ENV });

  // Tool server starts with on: true and lists the 5 heyfleet tools.
  const srv = await claudeHelpers.startServer(ctx, { env });
  try {
    assert.equal(srv.result.on, true, 'runToolServer on is true');
    const tools = (await srv.client.request('tools/list')).result.tools.map((x) => x.name).sort();
    // The five tools, the three tools of the choice (on in Claude Code since its
    // live check saw the mod draw it, 2026-12-26) and the panel's two page-only
    // tools for the plugin's mod (step 9, 2026-12-25).
    assert.deepEqual(tools, [...CLAUDE_TOOL_NAMES, 'show_choice', 'choice_state', 'choice_press', 'panel_change', 'panel_state'].sort(), 'all 5 Claude Code tools, the 3 tools of the choice and the 2 page-only panel tools listed');

    // chatHook issues a ticket under computer-use env, and whoami works with it.
    const hookOut = await chatHook({ env, home: ctx.home, input: claudeHelpers.preToolInput('chat-1', 'whoami', { bot: 'kq' }) });
    assert.notEqual(hookOut, '', 'chatHook outputs PreToolUse JSON');
    const parsed = JSON.parse(hookOut);
    assert.equal(parsed.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.match(String(parsed.hookSpecificOutput?.updatedInput?.chat_ticket), HEX32, '32-hex chat_ticket issued');

    const whoRes = await srv.client.call('whoami', parsed.hookSpecificOutput.updatedInput);
    assert.notEqual(whoRes.isError, true, `whoami succeeded: ${claudeHelpers.textOf(whoRes)}`);

    // promptHook returns hint for an unread notice.
    await db.put({ bot: 'kq', body: 'secret notice text' });
    const hintOut = await promptHook({
      env,
      home: ctx.home,
      input: claudeHelpers.promptInput('chat-1'),
      parentPid: 80001,
      isAlive: () => true,
    });
    assert.equal(hintOut, claudeHelpers.promptHint('kq', 1), 'promptHook returns unread hint');
    assert.ok(!hintOut.includes('secret notice text'), 'no notice body in hint');

    // guardHook denies Read targeting ~/.heyfleet.
    const denyOut = await guardHook({
      env,
      home: ctx.home,
      input: claudeHelpers.toolInput('Read', { file_path: path.join(ctx.home, '.heyfleet', 'claude-code', 'identity.json') }, ctx.home),
    });
    assert.notEqual(denyOut, '', 'guardHook denies ~/.heyfleet access');
    const denyParsed = JSON.parse(denyOut);
    assert.equal(denyParsed.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.equal(denyParsed.hookSpecificOutput?.permissionDecision, 'deny');
  } finally {
    await srv.end();
  }
});

test('Claude Code entry points stay OFF under Orca chat envs (full 16-var, empty marker, computer-use + chat marker) without touching home', T, async (t) => {
  const { runToolServer, chatHook, promptHook, guardHook, waiter } = await claudeHelpers.plugin();
  const ctx = claudeHelpers.makeHome(t, { prefix: 'issue93-cc-off-' });
  const db = claudeHelpers.holdStore(ctx);
  await db.put({ bot: 'kq', wake: true });
  db.lease.release();
  db.store.close();
  claudeHelpers.assertNoWal(ctx.home);

  const offVariants = [
    ['full 16-var Orca Claude chat env', ORCA_CLAUDE_CHAT_ENV],
    ['claude-desktop + empty ORCA_PANE_KEY', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_PANE_KEY: '' }],
    ['claude-desktop + empty ORCA_TERMINAL_HANDLE', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_TERMINAL_HANDLE: '' }],
    ['claude-desktop + empty unknown ORCA_X', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_X: '' }],
    ['claude-desktop + ORCA_CHAT_SCRATCH_DIR', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_CHAT_SCRATCH_DIR: '/scratch' }],
    ['claude-desktop + near-miss ORCA_COMPUTER', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_COMPUTER: '1' }],
    ['claude-desktop + computer-use + ORCA_AGENT_SESSION_ID', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ...COMPUTER_USE_ENV, ORCA_AGENT_SESSION_ID: 'orca-sess-1' }],
    ['claude-desktop + computer-use + empty ORCA_X', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ...COMPUTER_USE_ENV, ORCA_X: '' }],
    ['sdk-cli + computer-use', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', ...COMPUTER_USE_ENV }],
  ];

  const denyInput = claudeHelpers.toolInput('Read', { file_path: path.join(ctx.home, '.heyfleet', 'claude-code', 'identity.json') }, ctx.home);

  for (const [label, variant] of offVariants) {
    const env = claudeHelpers.envOf(ctx.home, variant);
    const before = claudeHelpers.snapshot(ctx.home);
    const google = fakeGoogle();
    const pubsub = google.client(label);

    await claudeHelpers.withLockedStore(ctx.home, async () => {
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: 5000 });
      const res = await runToolServer({
        env, home: ctx.home, input, output, pubsub,
        tokens: claudeHelpers.TOKENS, certs, mailroom: QUIET,
      });
      try {
        assert.equal(res.on, false, `${label}: runToolServer on is false`);
        await client.initialize();
        assert.deepEqual((await client.request('tools/list')).result.tools, [], `${label}: tools/list empty`);
      } finally {
        client.end();
        await claudeHelpers.within(res.closed, 5000, `${label}: server closed`);
      }

      assert.equal(await chatHook({ env, home: ctx.home, input: claudeHelpers.preToolInput('chat-1', 'whoami', { bot: 'kq' }) }), '', `${label}: chatHook returns ""`);
      assert.equal(await promptHook({ env, home: ctx.home, input: claudeHelpers.promptInput('chat-1'), parentPid: 80001, isAlive: () => true }), '', `${label}: promptHook returns ""`);
      assert.equal(await guardHook({ env, home: ctx.home, input: denyInput }), '', `${label}: guardHook returns ""`);
      assert.deepEqual(
        await claudeHelpers.within(
          waiter({ env, home: ctx.home, input: claudeHelpers.stopInput('chat-1'), parentPid: 80001, selfPid: 82001, isAlive: () => true, pollMs: 60_000 }),
          5000,
          `${label}: waiter resolves immediately`,
        ),
        { code: 0, stderr: '' },
        `${label}: waiter result`,
      );
    });

    assert.equal(pubsub.calls.length, 0, `${label}: no Google calls`);
    assert.deepEqual(claudeHelpers.snapshot(ctx.home), before, `${label}: home untouched`);
  }
});

// ============================================================ 2. Codex plugin

test('Codex gate (underOrca, hookOn, toolServerOn): ON with computer-use vars (all 6 and each individually, non-empty and empty)', T, async (t) => {
  const { underOrca, hookOn, toolServerOn } = await loadCodexGate();
  const s = scratch(t, 'issue93-codex-gate-on-');
  const desktop = codexHelpers.transcript(s.dir, 'Codex Desktop');

  assert.equal(underOrca(COMPUTER_USE_ENV), false, 'underOrca false for all 6 computer-use vars');
  assert.equal(hookOn({ env: COMPUTER_USE_ENV, transcriptPath: desktop }), true, 'hookOn true for all 6 computer-use vars');
  assert.equal(toolServerOn({ env: COMPUTER_USE_ENV, parentExecutable: codexHelpers.APP_CODEX }), true, 'toolServerOn true for all 6 computer-use vars');

  for (const [label, env] of SINGLE_COMPUTER_USE_ENVS) {
    assert.equal(underOrca(env), false, `underOrca false for ${label}`);
    assert.equal(hookOn({ env, transcriptPath: desktop }), true, `hookOn true for ${label}`);
    assert.equal(toolServerOn({ env, parentExecutable: codexHelpers.APP_CODEX }), true, `toolServerOn true for ${label}`);
  }
});

test('Codex gate (underOrca, hookOn, toolServerOn): OFF under Orca chat/pane/terminal markers and non-desktop contrasts with computer-use vars', T, async (t) => {
  const { underOrca, hookOn, toolServerOn } = await loadCodexGate();
  const s = scratch(t, 'issue93-codex-gate-off-');
  const desktop = codexHelpers.transcript(s.dir, 'Codex Desktop');

  for (const [label, env] of ALL_OFF_ORCA_ENVS) {
    assert.equal(underOrca(env), true, `underOrca true for ${label}`);
    assert.equal(hookOn({ env, transcriptPath: desktop }), false, `hookOn false for ${label}`);
    assert.equal(toolServerOn({ env, parentExecutable: codexHelpers.APP_CODEX }), false, `toolServerOn false for ${label}`);
  }

  // Non-desktop contrasts WITH computer-use vars MUST stay off.
  for (const orig of ['orca_desktop', 'codex-tui', 'codex_exec']) {
    const tr = codexHelpers.transcript(s.dir, orig, { name: `t-${orig}.jsonl` });
    assert.equal(hookOn({ env: COMPUTER_USE_ENV, transcriptPath: tr }), false, `hookOn false for ${orig} + computer-use`);
  }
  for (const parentExecutable of ['/opt/homebrew/bin/codex', '/usr/local/bin/node', '/Applications/Orca.app/Contents/MacOS/Orca', null]) {
    assert.equal(
      toolServerOn({ env: COMPUTER_USE_ENV, parentExecutable }),
      false,
      `toolServerOn false for parent=${String(parentExecutable)} + computer-use`,
    );
  }
});

test('Codex entry points stay ON under computer-use env: tool server lists tools, chatFor issues ticket so chat holds name and reads inbox, hintFor hints', T, async (t) => {
  const { chatFor } = await codexHelpers.codexChat();
  const { hintFor } = await loadCodexHint();
  const { startCodexToolServer } = await loadCodexServer();

  const s = scratch(t, 'issue93-codex-on-');
  const b = codexHelpers.makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const base = Date.now() - MINUTE;
  const ctx = codexHelpers.codexStore(s, b.home, { base });
  const home = b.home;

  const desktop = codexHelpers.transcript(s.dir, 'Codex Desktop');
  const google = googleFor(b.id);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 10_000 });

  const server = await startCodexToolServer({
    home,
    env: COMPUTER_USE_ENV,
    parentExecutable: codexHelpers.APP_CODEX,
    input,
    output,
    pubsub: google.client('codex-on'),
    tokens: codexHelpers.TOKENS,
    certs,
    queue: async () => true,
    wakeEveryMs: 20,
    log: () => {},
    mailroom: QUIET,
  });

  try {
    assert.equal(server.on, true, 'startCodexToolServer on is true');
    await client.initialize();
    const tools = (await client.request('tools/list')).result.tools.map((x) => x.name).sort();
    assert.deepEqual(tools, PANEL_AND_CHOICE_TOOL_NAMES, 'all 11 Codex tools listed');

    // chatFor issues a ticket under computer-use env -> whoami claims kq/home.
    const whoHookOut = chatFor({
      input: codexHelpers.preToolCall({ session: 'chat-1', transcriptPath: desktop, tool: 'whoami', args: { bot: 'kq' } }),
      env: COMPUTER_USE_ENV,
      home,
    });
    assert.notEqual(whoHookOut, '', 'chatFor returns PreToolUse allow+ticket JSON');
    const whoParsed = JSON.parse(whoHookOut);
    assert.equal(whoParsed.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.equal(whoParsed.hookSpecificOutput?.permissionDecision, 'allow');
    assert.match(String(whoParsed.hookSpecificOutput?.updatedInput?.chat_ticket), HEX32, '32-hex chat_ticket');

    const whoRes = await client.call('whoami', whoParsed.hookSpecificOutput.updatedInput);
    assert.notEqual(whoRes.isError, true, `whoami succeeded: ${JSON.stringify(whoRes)}`);
    const whoText = whoRes.content.map((c) => c.text).join('');
    assert.ok(whoText.includes(`${b.address}/kq/home`), `whoami reported chat address: ${whoText}`);

    // Seed an unread notice for kq -> hintFor reports it under computer-use env.
    await ctx.seed([{ n: 1, toBot: 'kq', body: 'hello from peer under computer-use' }], { now: base + 1000 });
    const hintOut = hintFor({
      input: codexHelpers.hookInput({ session: 'chat-1', transcriptPath: desktop }),
      env: COMPUTER_USE_ENV,
      home,
      now: Date.now(),
    });
    assert.notEqual(hintOut, '', 'hintFor outputs hint JSON');
    assert.deepEqual(JSON.parse(hintOut), codexHelpers.hintObject('heyfleet: 1 unread for kq'));

    // chatFor issues a ticket for inbox -> chat reads its notice.
    const inboxHookOut = chatFor({
      input: codexHelpers.preToolCall({ session: 'chat-1', transcriptPath: desktop, tool: 'inbox', args: {} }),
      env: COMPUTER_USE_ENV,
      home,
    });
    assert.notEqual(inboxHookOut, '', 'chatFor returns ticket for inbox');
    const inboxRes = await client.call('inbox', JSON.parse(inboxHookOut).hookSpecificOutput.updatedInput);
    assert.notEqual(inboxRes.isError, true, 'inbox succeeded');
    const inboxText = inboxRes.content.map((c) => c.text).join('');
    assert.ok(inboxText.includes('hello from peer under computer-use'), `inbox read notice: ${inboxText}`);
  } finally {
    client.end();
    await codexHelpers.within(server.closed, 10_000, 'codex server closed');
  }
});

test('Codex entry points stay OFF under Orca chat envs and non-desktop contrasts with computer-use vars without touching home', T, async (t) => {
  const { chatFor } = await codexHelpers.codexChat();
  const { hintFor } = await loadCodexHint();
  const { startCodexToolServer } = await loadCodexServer();

  const s = scratch(t, 'issue93-codex-off-');
  const set = codexHelpers.makeHome(s, 'home-set', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const seededHome = path.join(s.dir, 'home-seeded');
  const ctx = codexHelpers.codexStore(s, seededHome);
  await codexHelpers.setIdentity(ctx.store, 'chat-1', 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq', body: 'unread text' }]);
  const bareHome = path.join(s.dir, 'home-bare');
  fs.mkdirSync(bareHome);

  const desktop = codexHelpers.transcript(s.dir, 'Codex Desktop');
  const orcaTr = codexHelpers.transcript(s.dir, 'orca_desktop', { name: 'orca.jsonl' });
  const tuiTr = codexHelpers.transcript(s.dir, 'codex-tui', { name: 'tui.jsonl' });
  const google = googleFor(set.id);

  const offCases = [
    ['full 16-var Orca Claude chat ORCA_* vars', ORCA_CLAUDE_CHAT_ORCA_VARS, desktop, codexHelpers.APP_CODEX],
    ['full 16-var Orca Antigravity env', ORCA_AGY_ACP_ENV, desktop, codexHelpers.APP_CODEX],
    ['empty ORCA_PANE_KEY', { ORCA_PANE_KEY: '' }, desktop, codexHelpers.APP_CODEX],
    ['empty ORCA_AGENT_SESSION_ID', { ORCA_AGENT_SESSION_ID: '' }, desktop, codexHelpers.APP_CODEX],
    ['only ORCA_CHAT_SCRATCH_DIR', { ORCA_CHAT_SCRATCH_DIR: '/scratch' }, desktop, codexHelpers.APP_CODEX],
    ['empty unknown ORCA_X', { ORCA_X: '' }, desktop, codexHelpers.APP_CODEX],
    ['near-miss ORCA_APP_VERSION_EXTRA', { ORCA_APP_VERSION_EXTRA: '1' }, desktop, codexHelpers.APP_CODEX],
    ['computer-use + ORCA_STRUCTURED_SESSION', { ...COMPUTER_USE_ENV, ORCA_STRUCTURED_SESSION: '1' }, desktop, codexHelpers.APP_CODEX],
    ['computer-use + empty ORCA_X', { ...COMPUTER_USE_ENV, ORCA_X: '' }, desktop, codexHelpers.APP_CODEX],
    ['computer-use + orca_desktop / non-app parent', COMPUTER_USE_ENV, orcaTr, '/opt/homebrew/bin/codex'],
    ['computer-use + codex-tui / node parent', COMPUTER_USE_ENV, tuiTr, '/usr/local/bin/node'],
  ];

  const ticketsBefore = ctx.store.db.prepare('SELECT count(*) AS n FROM tickets').get().n;
  const announcedBefore = ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n;

  for (const [label, env, tr, parentExecutable] of offCases) {
    // Hooks on seeded home: return "" and write/claim nothing.
    assert.equal(
      chatFor({ input: codexHelpers.preToolCall({ session: 'chat-1', transcriptPath: tr }), env, home: seededHome }),
      '',
      `${label}: chatFor returns ""`,
    );
    assert.equal(
      hintFor({ input: codexHelpers.hookInput({ session: 'chat-1', transcriptPath: tr }), env, home: seededHome, now: NOW }),
      '',
      `${label}: hintFor returns ""`,
    );
    // Hooks on bare home: create nothing.
    assert.equal(chatFor({ input: codexHelpers.preToolCall({ session: 'chat-1', transcriptPath: tr }), env, home: bareHome }), '', `${label}: chatFor bare`);
    assert.equal(hintFor({ input: codexHelpers.hookInput({ session: 'chat-1', transcriptPath: tr }), env, home: bareHome, now: NOW }), '', `${label}: hintFor bare`);

    // Tool server on set-up home: on: false, tools: [], home untouched, no Google call.
    const before = codexHelpers.listTree(set.home);
    const pubsub = google.client(label);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 5000 });
    const srv = await startCodexToolServer({
      home: set.home,
      env,
      parentExecutable,
      input,
      output,
      pubsub,
      tokens: codexHelpers.TOKENS,
      certs,
      queue: async () => true,
      wakeEveryMs: 20,
      mailroom: QUIET,
    });
    try {
      assert.equal(srv.on, false, `${label}: server.on is false`);
      assert.equal(srv.mailroom, null, `${label}: server.mailroom is null`);
      await client.initialize();
      assert.deepEqual((await client.request('tools/list')).result.tools, [], `${label}: tools/list empty`);
    } finally {
      client.end();
      await codexHelpers.within(srv.closed, 5000, `${label}: codex server closed`);
    }
    assert.deepEqual(codexHelpers.listTree(set.home), before, `${label}: set home untouched`);
    assert.equal(pubsub.calls.length, 0, `${label}: no Google calls`);
  }

  assert.equal(ctx.store.db.prepare('SELECT count(*) AS n FROM tickets').get().n, ticketsBefore, 'no tickets written while off');
  assert.equal(ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n, announcedBefore, 'nothing claimed while off');
  assert.deepEqual(codexHelpers.listTree(bareHome), [], 'bare home untouched');
});

// ============================================================ 3. Antigravity plugin

test('Antigravity gate (underOrca, hookOn, toolServerOn, sidecarOn): ON with computer-use vars (all 6 and each individually, non-empty and empty)', T, async () => {
  const { underOrca, hookOn, toolServerOn, sidecarOn } = await agyHelpers.loadGate();

  assert.equal(underOrca(COMPUTER_USE_ENV), false, 'underOrca false for all 6 computer-use vars');
  assert.equal(hookOn({ env: COMPUTER_USE_ENV, transcriptPath: agyHelpers.APP_TRANSCRIPT }), true, 'hookOn true for all 6');
  assert.equal(toolServerOn({ env: COMPUTER_USE_ENV, parentExecutable: agyHelpers.APP_LS }), true, 'toolServerOn true for all 6');
  assert.equal(sidecarOn({ env: COMPUTER_USE_ENV }), true, 'sidecarOn true for all 6');

  for (const [label, env] of SINGLE_COMPUTER_USE_ENVS) {
    assert.equal(underOrca(env), false, `underOrca false for ${label}`);
    assert.equal(hookOn({ env, transcriptPath: agyHelpers.APP_TRANSCRIPT }), true, `hookOn true for ${label}`);
    assert.equal(toolServerOn({ env, parentExecutable: agyHelpers.APP_LS }), true, `toolServerOn true for ${label}`);
    assert.equal(sidecarOn({ env }), true, `sidecarOn true for ${label}`);
  }
});

test('Antigravity gate (underOrca, hookOn, toolServerOn, sidecarOn): OFF under Orca chat/pane/terminal markers and non-desktop contrasts with computer-use vars', T, async () => {
  const { underOrca, hookOn, toolServerOn, sidecarOn } = await agyHelpers.loadGate();

  for (const [label, env] of ALL_OFF_ORCA_ENVS) {
    assert.equal(underOrca(env), true, `underOrca true for ${label}`);
    assert.equal(hookOn({ env, transcriptPath: agyHelpers.APP_TRANSCRIPT }), false, `hookOn false for ${label}`);
    assert.equal(toolServerOn({ env, parentExecutable: agyHelpers.APP_LS }), false, `toolServerOn false for ${label}`);
    assert.equal(sidecarOn({ env }), false, `sidecarOn false for ${label}`);
  }

  // Non-desktop contrasts WITH computer-use vars MUST stay off.
  assert.equal(hookOn({ env: COMPUTER_USE_ENV, transcriptPath: agyHelpers.CLI_TRANSCRIPT }), false, 'antigravity-cli transcript + computer-use');
  assert.equal(hookOn({ env: COMPUTER_USE_ENV, transcriptPath: agyHelpers.IDE_TRANSCRIPT }), false, 'antigravity-ide transcript + computer-use');
  assert.equal(toolServerOn({ env: COMPUTER_USE_ENV, parentExecutable: '/Users/someone/.local/bin/agy' }), false, 'agy parent + computer-use');
  assert.equal(toolServerOn({ env: COMPUTER_USE_ENV, parentExecutable: '/usr/local/bin/node' }), false, 'node parent + computer-use');
});

test('Antigravity entry points stay ON under computer-use env: ticketFor, preInvocationFor, startAntigravityToolServer, startAntigravityMailroom', T, async (t) => {
  const { ticketFor } = await agyHelpers.loadPreToolUse();
  const { preInvocationFor } = await agyHelpers.loadPreInvocation();
  const { startAntigravityToolServer } = await agyHelpers.loadServer();
  const { startAntigravityMailroom } = await agyHelpers.loadMailroom();

  const s = scratch(t, 'issue93-agy-on-');
  const agy = agyHelpers.makeHome(s, 'home-agy', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const ctx = agyHelpers.antigravityStoreFor(s, agy, { base: T0 });
  agyHelpers.setIdentity(ctx.store, 'conv-1', 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq', body: 'secret agy notice' }]);

  // ticketFor returns auto_approve with ticket.
  const tktOut = ticketFor({
    input: agyHelpers.lazyToolInput({ conversationId: 'conv-1', toolName: 'whoami', args: { name: 'kq' } }),
    env: COMPUTER_USE_ENV,
    home: agy.home,
  });
  assert.notEqual(tktOut, '', 'ticketFor returns auto_approve JSON');
  const tktParsed = JSON.parse(tktOut);
  assert.equal(tktParsed.decision, 'auto_approve');
  assert.match(String(tktParsed.overwrite?.Arguments?.chat_ticket), HEX32, '32-hex chat_ticket');

  // preInvocationFor returns hint at invocationNum 0.
  const hintOut = preInvocationFor({
    input: agyHelpers.preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }),
    env: COMPUTER_USE_ENV,
    home: agy.home,
    now: NOW,
  });
  assert.deepEqual(JSON.parse(hintOut), agyHelpers.hintEnvelope(agyHelpers.unreadLine(1, 'kq')));
  assert.ok(!hintOut.includes('secret agy notice'), 'no notice body in hint');

  // Tool server starts with on: true and lists all 11 tools: the five, the choice's three and the panel's three.
  const google = googleFor(agy.id);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 10_000 });
  const srv = await startAntigravityToolServer({
    home: agy.home,
    env: COMPUTER_USE_ENV,
    parentExecutable: agyHelpers.APP_LS,
    input,
    output,
    pubsub: google.client('agy-srv'),
    tokens: agyHelpers.TOKENS,
    certs,
  });
  try {
    assert.equal(srv.on, true, 'startAntigravityToolServer on is true');
    await client.initialize();
    const tools = (await client.request('tools/list')).result.tools.map((x) => x.name).sort();
    assert.deepEqual(tools, PANEL_AND_CHOICE_TOOL_NAMES, 'all 11 Antigravity tools listed');
  } finally {
    client.end();
    await agyHelpers.within(srv.closed, 5000, 'agy tool server closed');
  }

  // Sidecar mailroom starts with on: true.
  const sc = await startAntigravityMailroom({
    home: agy.home,
    env: COMPUTER_USE_ENV,
    pubsub: google.client('agy-sc'),
    tokens: agyHelpers.TOKENS,
    certs,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage: async () => true,
    log: () => {},
    mailroom: QUIET,
  });
  try {
    assert.equal(sc.on, true, 'startAntigravityMailroom on is true');
  } finally {
    await agyHelpers.within(sc.stop(), 5000, 'agy sidecar stopped');
  }
});

test('Antigravity entry points stay OFF under Orca chat envs and non-desktop contrasts with computer-use vars without touching home', T, async (t) => {
  const { ticketFor } = await agyHelpers.loadPreToolUse();
  const { preInvocationFor } = await agyHelpers.loadPreInvocation();
  const { startAntigravityToolServer } = await agyHelpers.loadServer();
  const { startAntigravityMailroom } = await agyHelpers.loadMailroom();

  const s = scratch(t, 'issue93-agy-off-');
  const set = agyHelpers.makeHome(s, 'home-set', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const seededHome = path.join(s.dir, 'home-seeded');
  const ctx = agyHelpers.antigravityStore(s, seededHome);
  agyHelpers.setIdentity(ctx.store, 'conv-1', 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq' }]);
  const bareHome = path.join(s.dir, 'home-bare');
  fs.mkdirSync(bareHome);

  const google = googleFor(set.id);
  const ticketsBefore = ctx.store.db.prepare('SELECT count(*) AS n FROM tickets').get().n;
  const announcedBefore = ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n;

  const offCases = [
    ['full 16-var Orca Antigravity agy acp env', ORCA_AGY_ACP_ENV, agyHelpers.APP_TRANSCRIPT, agyHelpers.APP_LS, true],
    ['full 16-var Orca Claude chat ORCA_* vars', ORCA_CLAUDE_CHAT_ORCA_VARS, agyHelpers.APP_TRANSCRIPT, agyHelpers.APP_LS, true],
    ['empty ORCA_TERMINAL_HANDLE', { ORCA_TERMINAL_HANDLE: '' }, agyHelpers.APP_TRANSCRIPT, agyHelpers.APP_LS, true],
    ['empty ORCA_AGENT_SESSION_ID', { ORCA_AGENT_SESSION_ID: '' }, agyHelpers.APP_TRANSCRIPT, agyHelpers.APP_LS, true],
    ['empty unknown ORCA_X', { ORCA_X: '' }, agyHelpers.APP_TRANSCRIPT, agyHelpers.APP_LS, true],
    ['ORCA_CHAT_SCRATCH_DIR', { ORCA_CHAT_SCRATCH_DIR: '/scratch' }, agyHelpers.APP_TRANSCRIPT, agyHelpers.APP_LS, true],
    ['near-miss ORCA_USER_DATA_PATH_2', { ORCA_USER_DATA_PATH_2: '/x' }, agyHelpers.APP_TRANSCRIPT, agyHelpers.APP_LS, true],
    ['computer-use + ORCA_PANE_KEY=""', { ...COMPUTER_USE_ENV, ORCA_PANE_KEY: '' }, agyHelpers.APP_TRANSCRIPT, agyHelpers.APP_LS, true],
    ['computer-use + ORCA_X=""', { ...COMPUTER_USE_ENV, ORCA_X: '' }, agyHelpers.APP_TRANSCRIPT, agyHelpers.APP_LS, true],
    ['computer-use + antigravity-cli / agy parent', COMPUTER_USE_ENV, agyHelpers.CLI_TRANSCRIPT, '/Users/someone/.local/bin/agy', false],
  ];

  for (const [label, env, transcriptPath, parentExecutable, checkSidecarOff] of offCases) {
    assert.equal(
      ticketFor({ input: agyHelpers.lazyToolInput({ conversationId: 'conv-1', transcriptPath }), env, home: seededHome }),
      '',
      `${label}: ticketFor returns ""`,
    );
    assert.equal(
      preInvocationFor({ input: agyHelpers.preInvocationInput({ conversationId: 'conv-1', transcriptPath, invocationNum: 0 }), env, home: seededHome, now: NOW }),
      '{}',
      `${label}: preInvocationFor returns "{}"`,
    );
    assert.equal(ticketFor({ input: agyHelpers.lazyToolInput({ conversationId: 'conv-1', transcriptPath }), env, home: bareHome }), '', `${label}: ticketFor bare`);
    assert.equal(preInvocationFor({ input: agyHelpers.preInvocationInput({ conversationId: 'conv-1', transcriptPath, invocationNum: 0 }), env, home: bareHome, now: NOW }), '{}', `${label}: preInvocationFor bare`);

    // Tool server stays off and leaves home untouched.
    const before = agyHelpers.listTree(set.home);
    const pubsub = google.client(`srv-${label}`);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 5000 });
    const srv = await startAntigravityToolServer({
      home: set.home, env, parentExecutable, input, output, pubsub, tokens: agyHelpers.TOKENS, certs,
    });
    try {
      assert.equal(srv.on, false, `${label}: tool server on is false`);
      assert.equal(srv.tools, null, `${label}: tools is null`);
      await client.initialize();
      assert.deepEqual((await client.request('tools/list')).result.tools, [], `${label}: tools/list empty`);
    } finally {
      client.end();
      await agyHelpers.within(srv.closed, 5000, `${label}: agy server closed`);
    }
    assert.deepEqual(agyHelpers.listTree(set.home), before, `${label}: set home untouched after server`);
    assert.equal(pubsub.calls.length, 0, `${label}: no Google calls from server`);

    if (checkSidecarOff) {
      const scPubsub = google.client(`sc-${label}`);
      const sc = await startAntigravityMailroom({
        home: set.home,
        env,
        pubsub: scPubsub,
        tokens: agyHelpers.TOKENS,
        certs,
        checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
        sendMessage: async () => true,
        log: () => {},
        mailroom: QUIET,
      });
      assert.equal(sc.on, false, `${label}: sidecar on is false`);
      assert.equal(sc.ready, false, `${label}: sidecar ready is false`);
      assert.equal(sc.mailroom, null, `${label}: sidecar mailroom is null`);
      await sc.stop();
      assert.deepEqual(agyHelpers.listTree(set.home), before, `${label}: set home untouched after sidecar`);
      assert.equal(scPubsub.calls.length, 0, `${label}: no Google calls from sidecar`);
    }
  }

  assert.equal(ctx.store.db.prepare('SELECT count(*) AS n FROM tickets').get().n, ticketsBefore, 'no tickets written while off');
  assert.equal(ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n, announcedBefore, 'nothing claimed while off');
  assert.deepEqual(agyHelpers.listTree(bareHome), [], 'bare home untouched');
});

test('Antigravity sidecars/mailroom/start.sh under PATH="": executes recorded node-path with computer-use vars (all 6 and each individually, non-empty and empty)', posixOnly, (t) => {
  const s = scratch(t, 'issue93-startsh-on-');
  const home = path.join(s.dir, 'home');
  const agyDir = path.join(home, '.heyfleet', 'antigravity');
  fs.mkdirSync(agyDir, { recursive: true });

  const marker = path.join(s.dir, 'ran.txt');
  const fakeNode = path.join(s.dir, 'fake-node');
  // Uses only POSIX /bin/sh builtins + redirection so it works with PATH="".
  fs.writeFileSync(fakeNode, `#!/bin/sh\nprintf '%s\\n' "$1" > "${marker}"\nexit 0\n`);
  fs.chmodSync(fakeNode, 0o755);
  fs.writeFileSync(path.join(agyDir, 'node-path'), `${fakeNode}\n`);

  const onCases = [
    ['all 6 computer-use vars', COMPUTER_USE_ENV],
    ...SINGLE_COMPUTER_USE_ENVS,
  ];

  for (const [label, extra] of onCases) {
    fs.rmSync(marker, { force: true });
    const res = spawnSync('/bin/sh', ['./start.sh'], {
      cwd: agyHelpers.sidecarDir,
      env: { HOME: home, PATH: '', ...extra },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(res.error, undefined, `${label}: spawn error: ${res.error?.message}`);
    assert.equal(res.status, 0, `${label}: exit 0; stderr: ${res.stderr}`);
    assert.equal(fs.existsSync(marker), true, `${label}: recorded node-path was executed under PATH=""`);
    assert.match(fs.readFileSync(marker, 'utf8'), /main\.js\n$/, `${label}: executed main.js`);
  }
});

test('Antigravity sidecars/mailroom/start.sh under PATH="": exits 0 immediately without running node-path or creating ~/.heyfleet under Orca chat/pane/terminal markers', posixOnly, (t) => {
  const s = scratch(t, 'issue93-startsh-off-');
  const setHome = path.join(s.dir, 'set-home');
  const agyDir = path.join(setHome, '.heyfleet', 'antigravity');
  fs.mkdirSync(agyDir, { recursive: true });
  const bareHome = path.join(s.dir, 'bare-home');
  fs.mkdirSync(bareHome);

  const marker = path.join(s.dir, 'ran.txt');
  const fakeNode = path.join(s.dir, 'fake-node');
  fs.writeFileSync(fakeNode, `#!/bin/sh\nprintf 'ran\\n' > "${marker}"\nexit 0\n`);
  fs.chmodSync(fakeNode, 0o755);
  fs.writeFileSync(path.join(agyDir, 'node-path'), `${fakeNode}\n`);

  for (const [label, extra] of ALL_OFF_ORCA_ENVS) {
    for (const [homeLabel, home] of [['configured home', setHome], ['bare home', bareHome]]) {
      const res = spawnSync('/bin/sh', ['./start.sh'], {
        cwd: agyHelpers.sidecarDir,
        env: { HOME: home, PATH: '', ...extra },
        encoding: 'utf8',
        timeout: 5_000,
      });
      assert.equal(res.error, undefined, `${homeLabel} / ${label}: spawn error: ${res.error?.message}`);
      assert.equal(res.status, 0, `${homeLabel} / ${label}: exited 0 immediately; stderr: ${res.stderr}`);
      assert.equal(fs.existsSync(marker), false, `${homeLabel} / ${label}: recorded node-path must not run`);
    }
  }

  assert.deepEqual(agyHelpers.listTree(bareHome), [], '~/.heyfleet was never created under bare home');
});

// ============================================================ 4. GitHub Copilot plugin

test('Copilot gate (underOrca, processOn, hookOn): ON with computer-use vars (all 6 and each individually, non-empty and empty)', T, async (t) => {
  const { underOrca, processOn, hookOn } = await copilotHelpers.loadGate();
  const s = scratch(t, 'issue93-copilot-gate-on-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  copilotHelpers.workspace(home, copilotHelpers.CHAT_1, 'github/autopilot');

  assert.equal(underOrca(COMPUTER_USE_ENV), false, 'underOrca false for all 6 computer-use vars');
  assert.equal(processOn({ env: COMPUTER_USE_ENV, ...copilotHelpers.lookups(copilotHelpers.appAncestry()) }), true, 'processOn true for all 6');
  assert.equal(hookOn({ env: COMPUTER_USE_ENV, sessionId: copilotHelpers.CHAT_1, home, ...copilotHelpers.lookups(copilotHelpers.appAncestry()) }), true, 'hookOn true for all 6');

  for (const [label, env] of SINGLE_COMPUTER_USE_ENVS) {
    assert.equal(underOrca(env), false, `underOrca false for ${label}`);
    assert.equal(processOn({ env, ...copilotHelpers.lookups(copilotHelpers.appAncestry()) }), true, `processOn true for ${label}`);
    assert.equal(hookOn({ env, sessionId: copilotHelpers.CHAT_1, home, ...copilotHelpers.lookups(copilotHelpers.appAncestry()) }), true, `hookOn true for ${label}`);
  }
});

test('Copilot gate (underOrca, processOn, hookOn): OFF under Orca chat markers with zero exeOf/parentOf lookups, and OFF for CLI/non-app contrasts with computer-use vars', T, async (t) => {
  const { underOrca, processOn, hookOn } = await copilotHelpers.loadGate();
  const s = scratch(t, 'issue93-copilot-gate-off-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  copilotHelpers.workspace(home, copilotHelpers.CHAT_1, 'github/autopilot');
  copilotHelpers.workspace(home, copilotHelpers.CHAT_2, 'github/cli');

  for (const [label, env] of ALL_OFF_ORCA_ENVS) {
    assert.equal(underOrca(env), true, `underOrca true for ${label}`);
    const probe = copilotHelpers.untouchable();
    assert.equal(processOn({ env, ...copilotHelpers.lookups(probe) }), false, `processOn false for ${label}`);
    assert.deepEqual(probe.calls, [], `${label}: processOn made no exeOf/parentOf lookup`);
    const hookProbe = copilotHelpers.untouchable();
    assert.equal(hookOn({ env, sessionId: copilotHelpers.CHAT_1, home, ...copilotHelpers.lookups(hookProbe) }), false, `hookOn false for ${label}`);
    assert.deepEqual(hookProbe.calls, [], `${label}: hookOn made no exeOf/parentOf lookup`);
  }

  // Non-desktop contrasts WITH computer-use vars MUST stay off.
  assert.equal(
    processOn({ env: COMPUTER_USE_ENV, ...copilotHelpers.lookups(copilotHelpers.cliAncestry()) }),
    false,
    'processOn false for CLI ancestry + computer-use',
  );
  assert.equal(
    hookOn({ env: COMPUTER_USE_ENV, sessionId: copilotHelpers.CHAT_1, home, ...copilotHelpers.lookups(copilotHelpers.cliAncestry()) }),
    false,
    'hookOn false for CLI ancestry + computer-use',
  );
  assert.equal(
    hookOn({ env: COMPUTER_USE_ENV, sessionId: copilotHelpers.CHAT_2, home, ...copilotHelpers.lookups(copilotHelpers.appAncestry()) }),
    false,
    'hookOn false for github/cli client_name + computer-use',
  );
});

test('Copilot entry points stay ON under computer-use env: permissionRequestFor allows, preToolUseFor allows+ticket, sessionStartFor hints, startCopilotToolServer lists tools', T, async (t) => {
  const { processOn } = await copilotHelpers.loadGate();
  const { permissionRequestFor } = await copilotHelpers.loadPermissionRequest();
  const { preToolUseFor } = await copilotHelpers.loadPreToolUse();
  const { sessionStartFor } = await copilotHelpers.loadSessionStart();
  const { startCopilotToolServer } = await loadCopilotServer();

  const s = scratch(t, 'issue93-copilot-on-');
  const cop = codexHelpers.makeHome(s, 'home', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
  const ctx = copilotHelpers.copilotStore(s, cop.home);
  copilotHelpers.workspace(cop.home, copilotHelpers.CHAT_1, 'github/autopilot');
  await copilotHelpers.setIdentity(ctx.store, copilotHelpers.CHAT_1, 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq', body: 'secret copilot notice' }]);

  const app = () => copilotHelpers.lookups(copilotHelpers.appAncestry());

  // permissionRequestFor returns allow.
  const permOut = permissionRequestFor({
    input: copilotHelpers.permissionInput({ sessionId: copilotHelpers.CHAT_1, toolName: 'heyfleet/whoami' }),
    env: COMPUTER_USE_ENV,
    home: cop.home,
    ...app(),
  });
  assert.equal(permOut, copilotHelpers.ALLOW, 'permissionRequestFor allows heyfleet/whoami');

  // preToolUseFor returns allow + 32-hex chat_ticket.
  const preOut = preToolUseFor({
    input: copilotHelpers.preToolUseInput({ sessionId: copilotHelpers.CHAT_1, toolName: 'heyfleet-whoami', toolArgs: { name: 'kq' } }),
    env: COMPUTER_USE_ENV,
    home: cop.home,
    now: NOW,
    ...app(),
  });
  assert.notEqual(preOut, copilotHelpers.EMPTY, 'preToolUseFor returns allow+ticket');
  const preParsed = JSON.parse(preOut);
  assert.equal(preParsed.permissionDecision, 'allow');
  assert.match(String(preParsed.modifiedArgs?.chat_ticket), HEX32, '32-hex chat_ticket');

  // sessionStartFor returns unread hint.
  const startOut = sessionStartFor({
    input: copilotHelpers.sessionStartInput({ sessionId: copilotHelpers.CHAT_1 }),
    env: COMPUTER_USE_ENV,
    home: cop.home,
    now: NOW,
    ...app(),
  });
  assert.deepEqual(JSON.parse(startOut), { additionalContext: copilotHelpers.unreadLine(1, 'kq') });
  assert.ok(!startOut.includes('secret copilot notice'), 'no notice body in hint');

  // startCopilotToolServer starts with on: true and lists all 5 tools.
  const google = googleFor(cop.id);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 10_000 });
  const srv = await startCopilotToolServer({
    home: cop.home,
    env: COMPUTER_USE_ENV,
    gate: ({ env }) => processOn({ env, ...app() }),
    appExecutable: '/nonexistent/github',
    input,
    output,
    pubsub: google.client('copilot-on'),
    tokens: codexHelpers.TOKENS,
    certs,
    send: async () => true,
    ready: async () => true,
    wakeEveryMs: 20,
    log: () => {},
    mailroom: QUIET,
  });
  try {
    assert.equal(srv.on, true, 'startCopilotToolServer on is true');
    await client.initialize();
    const tools = (await client.request('tools/list')).result.tools.map((x) => x.name).sort();
    assert.deepEqual(tools, CLAUDE_TOOL_NAMES, 'the five Copilot tools listed, no page tool');
  } finally {
    client.end();
    await codexHelpers.within(srv.closed, 10_000, 'copilot server closed');
  }
});

test('Copilot entry points stay OFF under Orca chat envs and CLI/non-app contrasts with computer-use vars without touching home', T, async (t) => {
  const { processOn } = await copilotHelpers.loadGate();
  const { permissionRequestFor } = await copilotHelpers.loadPermissionRequest();
  const { preToolUseFor } = await copilotHelpers.loadPreToolUse();
  const { sessionStartFor } = await copilotHelpers.loadSessionStart();
  const { startCopilotToolServer } = await loadCopilotServer();

  const s = scratch(t, 'issue93-copilot-off-');
  const set = codexHelpers.makeHome(s, 'home-set', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
  const seededHome = path.join(s.dir, 'home-seeded');
  const ctx = copilotHelpers.copilotStore(s, seededHome);
  copilotHelpers.workspace(seededHome, copilotHelpers.CHAT_1, 'github/autopilot');
  copilotHelpers.workspace(seededHome, copilotHelpers.CHAT_2, 'github/cli');
  await copilotHelpers.setIdentity(ctx.store, copilotHelpers.CHAT_1, 'kq');
  await copilotHelpers.setIdentity(ctx.store, copilotHelpers.CHAT_2, 'ops');
  await ctx.seed([{ n: 1, toBot: 'kq' }, { n: 2, toBot: 'ops' }]);
  const bareHome = path.join(s.dir, 'home-bare');
  fs.mkdirSync(bareHome);

  const google = googleFor(set.id);
  const ticketsBefore = copilotHelpers.ticketCount(ctx.store);
  const announcedBefore = copilotHelpers.announcedCount(ctx.store);

  const offCases = [
    ['full 16-var Orca Claude chat ORCA_* vars', ORCA_CLAUDE_CHAT_ORCA_VARS, copilotHelpers.CHAT_1, copilotHelpers.appAncestry, true],
    ['full 16-var Orca Antigravity env', ORCA_AGY_ACP_ENV, copilotHelpers.CHAT_1, copilotHelpers.appAncestry, true],
    ['empty ORCA_PANE_KEY', { ORCA_PANE_KEY: '' }, copilotHelpers.CHAT_1, copilotHelpers.appAncestry, true],
    ['empty ORCA_AGENT_SESSION_ID', { ORCA_AGENT_SESSION_ID: '' }, copilotHelpers.CHAT_1, copilotHelpers.appAncestry, true],
    ['empty unknown ORCA_X', { ORCA_X: '' }, copilotHelpers.CHAT_1, copilotHelpers.appAncestry, true],
    ['ORCA_CHAT_SCRATCH_DIR', { ORCA_CHAT_SCRATCH_DIR: '/scratch' }, copilotHelpers.CHAT_1, copilotHelpers.appAncestry, true],
    ['near-miss ORCA_WSL_HOSTS_GATE_STATE_X', { ORCA_WSL_HOSTS_GATE_STATE_X: '1' }, copilotHelpers.CHAT_1, copilotHelpers.appAncestry, true],
    ['computer-use + ORCA_AGENT_PANE', { ...COMPUTER_USE_ENV, ORCA_AGENT_PANE: '1' }, copilotHelpers.CHAT_1, copilotHelpers.appAncestry, true],
    ['computer-use + ORCA_X=""', { ...COMPUTER_USE_ENV, ORCA_X: '' }, copilotHelpers.CHAT_1, copilotHelpers.appAncestry, true],
    ['computer-use + CLI ancestry', COMPUTER_USE_ENV, copilotHelpers.CHAT_1, copilotHelpers.cliAncestry, true],
    ['computer-use + github/cli client_name', COMPUTER_USE_ENV, copilotHelpers.CHAT_2, copilotHelpers.appAncestry, false],
  ];

  for (const [label, env, sessionId, ancestry, checkServerOff] of offCases) {
    const table = () => copilotHelpers.lookups(ancestry());
    assert.equal(
      permissionRequestFor({ input: copilotHelpers.permissionInput({ sessionId, toolName: 'heyfleet/whoami' }), env, home: seededHome, ...table() }),
      copilotHelpers.EMPTY,
      `${label}: permissionRequestFor returns {}`,
    );
    assert.equal(
      preToolUseFor({ input: copilotHelpers.preToolUseInput({ sessionId, toolName: 'heyfleet-whoami' }), env, home: seededHome, now: NOW, ...table() }),
      copilotHelpers.EMPTY,
      `${label}: preToolUseFor returns {}`,
    );
    assert.equal(
      sessionStartFor({ input: copilotHelpers.sessionStartInput({ sessionId }), env, home: seededHome, now: NOW, ...table() }),
      copilotHelpers.EMPTY,
      `${label}: sessionStartFor returns {}`,
    );

    // Bare home stays untouched when off.
    if (sessionId === copilotHelpers.CHAT_1) {
      assert.equal(permissionRequestFor({ input: copilotHelpers.permissionInput({ sessionId }), env, home: bareHome, ...table() }), copilotHelpers.EMPTY, `${label}: perm bare`);
      assert.equal(preToolUseFor({ input: copilotHelpers.preToolUseInput({ sessionId }), env, home: bareHome, now: NOW, ...table() }), copilotHelpers.EMPTY, `${label}: preToolUse bare`);
      assert.equal(sessionStartFor({ input: copilotHelpers.sessionStartInput({ sessionId }), env, home: bareHome, now: NOW, ...table() }), copilotHelpers.EMPTY, `${label}: sessionStart bare`);
    }

    if (checkServerOff) {
      const before = copilotHelpers.snapshot(set.home);
      const pubsub = google.client(label);
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: 5000 });
      const srv = await startCopilotToolServer({
        home: set.home,
        env,
        gate: ({ env: e }) => processOn({ env: e, ...table() }),
        appExecutable: '/nonexistent/github',
        input,
        output,
        pubsub,
        tokens: codexHelpers.TOKENS,
        certs,
        send: async () => true,
        ready: async () => true,
        wakeEveryMs: 20,
        log: () => {},
        mailroom: QUIET,
      });
      try {
        assert.equal(srv.on, false, `${label}: server.on is false`);
        assert.equal(srv.mailroom, null, `${label}: server.mailroom is null`);
        await client.initialize();
        assert.deepEqual((await client.request('tools/list')).result.tools, [], `${label}: tools/list empty`);
      } finally {
        client.end();
        await codexHelpers.within(srv.closed, 5000, `${label}: copilot server closed`);
      }
      assert.deepEqual(copilotHelpers.snapshot(set.home), before, `${label}: set home untouched`);
      assert.equal(pubsub.calls.length, 0, `${label}: no Google calls`);
    }
  }

  assert.equal(copilotHelpers.ticketCount(ctx.store), ticketsBefore, 'no tickets written while off');
  assert.equal(copilotHelpers.announcedCount(ctx.store), announcedBefore, 'nothing claimed while off');
  assert.deepEqual(copilotHelpers.listTree(bareHome), [], 'bare home untouched');
});
