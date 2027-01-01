// The plugin's mod in the Claude Code desktop app (plugins/claude-code/hooks/mod.js;
// step 9 of the change hand-over-jobs-with-trust-per-friend), against a
// stand-in of Claude Code's engine (mod-engine.js) and a stand-in tool server
// that answers the page-only tools.
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec chat-views "Where each app shows the choice and the
// panel" (Claude Code: the choice in the chat's record and the panel in a pane
// at the right, both drawn by the plugin's mod; the panel opens with a small
// button above the prompt), "The panel button of Claude Code only in chats
// that use Heyfleet", "A press is checked against the record" and "The panel
// of an app" (what the panel shows and changes, the mailboxes, the press on a
// held row as a link that Claude Code itself opens, no control that moves a name, the state after each change and
// after a change by the agent); design.md of the change, decisions 12, 18, 40,
// 42, 43, 44 and 64.
// The mod against a real tool server is in mod-server.test.js.

process.env.TZ = 'UTC';

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { notSetUpText } from '../../core/tool-server.js';
import { AGENT_SETUP_URL, assertNotSetUp, FORBIDDEN_CLI } from '../core/helpers/not-set-up.js';
import { PLUGIN_DIR } from './helpers.js';
import {
  MOD_FILE, loadMod, engine, isPassed, allText, linesOf, linksOf, buttonsOf, inputsOf, result, errorResult, press, AGENT_TOOL,
} from './mod-engine.js';

// Each test holds Date where it stands (Node's mock timers, Date only, so
// setTimeout and setImmediate stay real). The mod counts a read as fresh for
// FRESH_MS by Date.now, and on the real clock a slow run that passed FRESH_MS
// between a press or a change and the next drawing made the mod read again,
// which hid a mod that dropped what the press or change answered
// (2027-01-01). No test here has subtests: one would hold Date a second time
// and fail at once.
beforeEach((t) => t.mock.timers.enable({ apis: ['Date'], now: Date.now() }));

const SERVER = 'plugin:heyfleet:heyfleet';
const PANE = 'heyfleet-panel';
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';
const NOT_SET_UP = `not set up: Heyfleet is not set up for Claude yet; ask your agent to set it up (agents: follow ${AGENT_SETUP_URL} only if the user asks)`;

// Chat ids as Claude Code gives them (session_id).
const C1 = '5f0c2a1e-0000-4000-8000-0000000000c1';
const C2 = '5f0c2a1e-0000-4000-8000-0000000000c2';
const CODE_ME = 'A'.repeat(52);
const CODE_F = 'B'.repeat(52);
const CODE_A = 'C'.repeat(52);
const SINCE = Date.UTC(2026, 11, 25, 9, 0);
// The link of a held row whose chat has a local id recorded (decision 44).
const LINK_C1 = 'claude://code/continue?session=local_ab12-cd';

const pad = (n) => String(n).padStart(2, '0');
const local = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

// What panel_state answers in Claude Code: one friend, one entry of "added
// you", chat C1 holds kq/home, a message waits for qa/review, and the fallback.
// With press, the held row carries its link, which Claude Code opens.
function stateOf({ press = false, chat = C1, ...rest } = {}) {
  return {
    app: 'claude-code',
    address: 'owner/mac-a/claude-code',
    connected: true,
    problem: null,
    code: CODE_ME,
    codeProblem: null,
    friends: [{ address: 'owner/mac-b/codex', account: 'owner@example.com', code: CODE_F, state: 'friend', jobs: 'ask' }],
    addedYou: [{ address: 'owner/mac-c/copilot', account: 'owner@example.com', received: SINCE - 60_000, code: CODE_A }],
    mailboxes: [
      { bot: 'kq', name: 'home', chat, since: SINCE, fallback: false, press, ...(press ? { link: LINK_C1 } : {}) },
      { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
      { bot: 'qa', name: 'review', chat: null, since: null, fallback: false, press: false },
    ],
    atOnceLine: AT_ONCE_LINE,
    pressOn: press,
    ...rest,
  };
}

// A stand-in tool server for the panel: panel_state answers `current`;
// panel_change answers `onChange(args)` ({ result, state }) and makes its
// state the current one.
function panelServer(initial, { onChange } = {}) {
  const srv = {
    current: initial,
    changes: [],
    stateError: null, // an isError answer of panel_state, when set
    reject: false,
    async answer(tool, args) {
      if (srv.reject) throw new Error('no such server');
      if (tool === 'panel_state') return srv.stateError ? errorResult(srv.stateError) : result(srv.current);
      if (tool === 'panel_change') {
        srv.changes.push(args);
        const out = onChange ? onChange(args, srv.current) : { result: { status: 'ok', text: `done: ${args.action}` }, state: srv.current };
        srv.current = out.state;
        return { content: [{ type: 'text', text: out.result.text }], structuredContent: out };
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  return srv;
}

// Every call of the mod goes to the plugin's server, as an app.
function assertCallsShape(s) {
  for (const c of s.calls) {
    assert.equal(c.server, SERVER, `${c.tool}: the plugin's server`);
    assert.deepEqual(c.options, { asApp: true }, `${c.tool}: asApp`);
  }
}

const above = (en, s, props = {}) => en.settled(s, 'AbovePrompt', { hasSurvey: false, isWorking: false, ...props });
// The band is drawn before the pane, as in the app (the pane opens from its
// button); the mod is on in a chat once its panel_state answered.
const pane = async (en, s) => {
  await above(en, s);
  return en.settled(s, 'Pane', {}, { requestId: PANE });
};
const hasButton = (tree) => Object.hasOwn(buttonsOf(tree), 'heyfleet');

// ============================================================ the module

test('mod.js: exports register, SERVER_NAME plugin:heyfleet:heyfleet and PANE_ID heyfleet-panel', async () => {
  const mod = await loadMod();
  assert.equal(typeof mod.register, 'function');
  assert.equal(mod.SERVER_NAME, SERVER);
  assert.equal(mod.PANE_ID, PANE);
});

test('mod.js: has no imports (Claude Code loads it alone)', () => {
  const text = fs.readFileSync(MOD_FILE, 'utf8');
  assert.doesNotMatch(text, /^\s*import\s*[\w{*'"]/m, 'no static import');
  assert.doesNotMatch(text, /\bimport\s*\(/, 'no dynamic import');
  assert.doesNotMatch(text, /\brequire\s*\(/, 'no require');
  assert.doesNotMatch(text, /\bgetBuiltinModule\b/, 'no built-in module taken in');
});

// The plugin starts no program (2026-12-25): the press of a held row is a link
// that Claude Code itself opens.
test('mod.js: names no child_process and calls no $.process; no file under hooks/ names child_process', () => {
  const text = fs.readFileSync(MOD_FILE, 'utf8');
  const hooksDir = path.join(PLUGIN_DIR, 'hooks');
  for (const name of fs.readdirSync(hooksDir, { recursive: true })) {
    const file = path.join(hooksDir, String(name));
    if (fs.statSync(file).isFile()) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /child_process/, `hooks/${name}`);
  }
  assert.doesNotMatch(text, /child_process/, 'no child_process');
  assert.doesNotMatch(text, /\$\s*\.\s*process\b/, 'no $.process');
  assert.doesNotMatch(text, /\.process\s*\./, 'no call on a process object of the engine');
});

test('mod.js: SERVER_NAME is plugin:<the name in plugin.json>:<the server key in .mcp.json>', async () => {
  const mod = await loadMod();
  const plugin = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, '.claude-plugin', 'plugin.json'), 'utf8'));
  const mcp = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, '.mcp.json'), 'utf8'));
  const keys = Object.keys(mcp.mcpServers);
  assert.equal(keys.length, 1);
  assert.equal(mod.SERVER_NAME, `plugin:${plugin.name}:${keys[0]}`);
});

// The classic hooks of hooks/hooks.json as main has them before step 9
// (2026-12-25); they stay as they are beside the mod. The PostToolUse hook after
// each tool call, and the PostToolUseFailure hook after each tool that failed,
// came later (2026-12-29: the reminder for a chat in a turn).
const MAIN_HOOKS = {
  PostToolUse: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/tool.js"', timeout: 10 }] }],
  PostToolUseFailure: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/tool.js"', timeout: 10 }] }],
  UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/prompt.js"', timeout: 10 }] }],
  SessionStart: [{
    matcher: 'resume',
    hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/waiter.js"', async: true, asyncRewake: true, timeout: 86400 }],
  }],
  Stop: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/waiter.js"', async: true, asyncRewake: true, timeout: 86400 }] }],
  PreToolUse: [
    { matcher: 'Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Glob|Bash', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.js"', timeout: 10 }] },
    { matcher: 'mcp__.*heyfleet.*__(whoami|send|inbox)', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/chat.js"', timeout: 10 }] },
  ],
};

test('hooks/hooks.json: names the mod as "modules": ["./mod.js"], beside the classic hooks, which stay as main has them', () => {
  const json = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', 'hooks.json'), 'utf8'));
  assert.deepEqual(json.modules, ['./mod.js']);
  assert.ok(fs.statSync(path.join(PLUGIN_DIR, 'hooks', 'mod.js')).isFile(), 'hooks/mod.js exists');
  assert.deepEqual(json.hooks, MAIN_HOOKS);
});

// ui.close: the pane's timer stops when the pane closes (2026-12-25, the pane
// that re-reads while open); one handler, with no filter or a filter on the
// pane's id only.
test('register: uses tool.call, ui.render for AbovePrompt, Pane, ToolGroup and ToolUse, and one ui.close, and nothing else', async () => {
  const en = await engine();
  const events = new Set(en.handlers.map((h) => h.event));
  assert.deepEqual([...events].sort(), ['tool.call', 'ui.close', 'ui.render']);
  const closes = en.handlers.filter((x) => x.event === 'ui.close');
  assert.equal(closes.length, 1, 'one ui.close handler');
  const m = closes[0].matcher;
  if (m !== null) {
    assert.deepEqual(Object.keys(m), ['id'], `ui.close: a filter on the id only: ${JSON.stringify(m)}`);
    assert.deepEqual([m.id].flat(), [PANE], `ui.close: the filter names the pane ${PANE}`);
  }
  const components = new Set();
  for (const h of en.handlers.filter((x) => x.event === 'ui.render')) {
    const want = h.matcher?.component;
    assert.ok(want !== undefined, 'each ui.render handler names its component');
    for (const c of [want].flat()) components.add(c);
  }
  assert.deepEqual([...components].sort(), ['AbovePrompt', 'Pane', 'ToolGroup', 'ToolUse']);
  // tool.call names exactly the agent's seven tools, by their full names as
  // strings: Claude Code redacts a mod's own $.mcp.call (no structuredContent)
  // when one of the mod's tool.call hooks hears it, and a hook with no matcher
  // or a RegExp hears every tool (Claude Code 2.1.358, 2026-12-26).
  const agentTools = ['whoami', 'send', 'inbox', 'friends', 'log', 'show_choice', 'open_panel'].map((t) => AGENT_TOOL(t)).sort();
  for (const h of en.handlers.filter((x) => x.event === 'tool.call')) {
    const m = h.matcher;
    assert.ok(m !== null && typeof m === 'object', 'tool.call: a matcher that names the tools (with none it hears every tool)');
    assert.deepEqual(Object.keys(m), ['tool'], `tool.call: a filter on the tool only: ${JSON.stringify(m)}`);
    assert.ok([m.tool].flat().every((x) => typeof x === 'string'), `tool.call: the tools named by strings, not a RegExp: ${String(m.tool)}`);
    assert.deepEqual([...[m.tool].flat()].sort(), agentTools, 'tool.call: exactly the agent\'s seven tools');
  }
});

// ============================================================ tool.call

test('tool.call: the mod passes every call unchanged and refuses none', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C2 });
  for (const tool of [AGENT_TOOL('friends'), AGENT_TOOL('send'), 'mcp__other__whoami', 'Bash']) {
    const e = { tool, tool_use_id: 'toolu_x', action: 'list', body: 'hello' };
    const copy = JSON.parse(JSON.stringify(e));
    const out = await en.dispatch(s.$, 'tool.call', e);
    assert.ok(isPassed(out), `${tool}: passed`);
    assert.deepEqual(out.e, copy, `${tool}: unchanged`);
  }
  await en.idle(s);
  assertCallsShape(s);
});

// ============================================================ the button above the prompt

test('the button: not in the desktop app (entrypoint cli, or unset), the band passes and no tool is called', async () => {
  for (const env of [{ CLAUDE_CODE_ENTRYPOINT: 'cli' }, {}, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }]) {
    const srv = panelServer(stateOf());
    const en = await engine({ answer: srv.answer });
    const s = en.session({ id: C1, env, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: AGENT_TOOL('whoami'), input: { bot: 'kq' } }] }] });
    const props = { hasSurvey: false, isWorking: false };
    const drawn = await above(en, s, props);
    assert.ok(isPassed(drawn), `${JSON.stringify(env)}: passed`);
    assert.deepEqual(drawn.e.props, props, 'unchanged');
    await en.toolCall(s, AGENT_TOOL('send'));
    assert.ok(isPassed(await above(en, s, props)), `${JSON.stringify(env)}: still passed after a Heyfleet call`);
    await en.settled(s, 'Pane', {}, { requestId: PANE });
    await en.settled(s, 'ToolUse', { tool_use_id: 'u1', tool: AGENT_TOOL('show_choice'), input: { id: 'f'.repeat(32) }, isRunning: false, isErrored: false });
    await en.idle(s);
    assert.deepEqual(s.calls, [], `${JSON.stringify(env)}: no $.mcp.call at all`);
  }
});

test('the button: a new chat with no Heyfleet call and no name has none; the chat whose id holds kq has it', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const fresh = en.session({ id: C2 });
  const named = en.session({ id: C1 });
  const none = await above(en, fresh);
  assert.ok(isPassed(none), 'a chat that does not use Heyfleet: the band passes');
  assert.ok(!hasButton(none));
  const drawn = await above(en, named);
  assert.ok(hasButton(drawn), `the chat that holds kq has the button: ${allText(drawn)}`);
  assert.equal(buttonsOf(drawn).heyfleet.label, 'Heyfleet');
  assert.ok(fresh.callsOf('panel_state').length >= 1, 'the mod asked panel_state in the new chat');
  assertCallsShape(fresh);
  assertCallsShape(named);
});

test('the button: a chat whose record holds a call of a Heyfleet tool of the agent has it; another server\'s tool or a page-only tool does not count', async () => {
  const srv = panelServer(stateOf());
  srv.current.mailboxes[0] = { bot: 'kq', name: 'home', chat: null, since: null, fallback: false, press: false };
  const use = (name) => [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: [{ type: 'text', text: 'sure' }, { type: 'tool_use', id: 'toolu_1', name, input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
  ];
  const cases = [
    [AGENT_TOOL('whoami'), true],
    [AGENT_TOOL('friends'), true],
    [AGENT_TOOL('log'), true],
    [AGENT_TOOL('show_choice'), true],
    [AGENT_TOOL('open_panel'), true],
    // Only this plugin's own server counts (review of 2026-12-25).
    [AGENT_TOOL('inbox', 'heyfleet'), false],
    ['mcp__other_heyfleet_tools__log', false],
    ['mcp__plugin_heyfleet_heyfleet_x__log', false],
    ['mcp__plugin_other_heyfleet__whoami', false],
    ['mcp__other__whoami', false],
    [AGENT_TOOL('panel_state'), false],
    [AGENT_TOOL('panel_change'), false],
    [AGENT_TOOL('choice_state'), false],
    [AGENT_TOOL('choice_press'), false],
    ['Bash', false],
  ];
  for (const [name, shown] of cases) {
    const en = await engine({ answer: srv.answer });
    const s = en.session({ id: `chat-${name}`, messages: use(name) });
    const drawn = await above(en, s);
    assert.equal(hasButton(drawn), shown, `${name}: ${shown ? 'button' : 'no button'}`);
    if (!shown) assert.ok(isPassed(drawn), `${name}: the band passes`);
  }
});

test('the button: after the mod sees a tool.call of a Heyfleet tool in this chat, the next drawing there has it; not in another chat', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C2 });
  const other = en.session({ id: 'chat-other' });
  assert.ok(!hasButton(await above(en, s)), 'none before');
  const out = await en.toolCall(s, AGENT_TOOL('send'), { to: 'owner/mac-b/codex/main', body: 'hi' });
  assert.ok(isPassed(out), 'the call passes');
  assert.ok(hasButton(await above(en, s)), 'the button after the call');
  assert.ok(!hasButton(await above(en, other)), 'not in another chat');
  await en.toolCall(other, 'mcp__other__send');
  assert.ok(!hasButton(await above(en, other)), 'another server\'s tool does not count');
});

test('the button: no button while a survey stands above the prompt', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  assert.ok(hasButton(await above(en, s)), 'set-up: the chat that holds kq has the button');
  const props = { hasSurvey: true, isWorking: false };
  const drawn = await above(en, s, props);
  assert.ok(isPassed(drawn), 'passes');
  assert.deepEqual(drawn.e.props, props);
});

test('the button: when panel_state is refused (the plugin is off there), no button, even in a chat that called a Heyfleet tool', async () => {
  const srv = panelServer(stateOf());
  srv.reject = true;
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: AGENT_TOOL('whoami'), input: {} }] }] });
  await en.toolCall(s, AGENT_TOOL('inbox'));
  const drawn = await above(en, s);
  assert.ok(isPassed(drawn), 'the band passes');
  assert.ok(!hasButton(drawn));
});

test('the button: a panel_state that answers (also with isError, such as not set up) counts as answered: a chat with a Heyfleet call has the button', async () => {
  const srv = panelServer(stateOf());
  srv.stateError = NOT_SET_UP;
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C2, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: AGENT_TOOL('whoami'), input: {} }] }] });
  assert.ok(hasButton(await above(en, s)));
});

test('the button: a press opens the pane heyfleet-panel, and the pane asks panel_state anew', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await above(en, s);
  const before = s.callsOf('panel_state').length;
  await press(en, s, buttonsOf(drawn).heyfleet);
  assert.equal(s.opened.length, 1, 'one pane opened');
  assert.equal(s.opened[0].id, PANE);
  await pane(en, s);
  assert.ok(s.callsOf('panel_state').length > before, 'panel_state asked again for the pane');
  assertCallsShape(s);
});

// ============================================================ the pane

test('the pane: another requestId passes', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await en.settled(s, 'Pane', { x: 1 }, { requestId: 'other-pane' });
  assert.ok(isPassed(drawn));
  assert.deepEqual(drawn.e.props, { x: 1 });
});

test('the pane shows who it is, connected, the address, the code with a copy button, the field to add, the friends with their switch and the line, "added you", and the mailboxes with no title', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  const text = allText(drawn);
  const lines = linesOf(drawn);
  for (const part of ['Heyfleet in Claude Code', 'Connected', 'owner/mac-a/claude-code', CODE_ME, 'owner/mac-b/codex', CODE_F, AT_ONCE_LINE, 'owner/mac-c/copilot', CODE_A]) {
    assert.ok(text.includes(part), `the pane shows ${part}:\n${text}`);
  }
  assert.ok(!/Not connected/.test(text), 'not "Not connected"');
  const rows = [
    `kq/home — chat ${C1} since ${local(SINCE)}`,
    'main/home — held by no chat — the fallback name',
    'qa/review — held by no chat',
  ];
  for (const row of rows) assert.ok(lines.some((l) => l.includes(row)), `the row "${row}" is shown:\n${text}`);
  assert.ok(!lines.some((l) => l.includes('qa/review — held by no chat — the fallback name')), 'only the fallback row says fallback');
  assert.match(text, /name moves to another chat/i, 'the line on moving a name');
  assert.match(text, /agent in that chat/i, 'the line on moving a name');
  const buttons = buttonsOf(drawn);
  for (const key of ['copy', 'refresh', `ask:${CODE_F}`, `at-once:${CODE_F}`, `remove:${CODE_F}`, `add:${CODE_A}`]) assert.ok(buttons[key], `a button ${key}: ${Object.keys(buttons)}`);
  assert.ok(!Object.keys(buttons).some((k) => k.startsWith('open:')), 'no open button');
  assert.deepEqual(linksOf(drawn), [], 'no link on a row while press is false');
  assert.ok(inputsOf(drawn)['add-code'], 'the field to add a friend');
  assertCallsShape(s);
});

test('the pane: not connected, with the problem', async () => {
  const srv = panelServer(stateOf({ connected: false, problem: 'the Google login failed; run heyfleet setup again' }));
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const text = allText(await pane(en, s));
  assert.ok(text.includes('Not connected: the Google login failed; run heyfleet setup again'), text);
});

test('the pane: when panel_state answers isError (not set up), it shows its text', async () => {
  const srv = panelServer(stateOf());
  srv.stateError = NOT_SET_UP;
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const text = allText(await pane(en, s));
  assert.ok(text.includes(NOT_SET_UP), text);
  assert.doesNotMatch(text, FORBIDDEN_CLI, text);
});

test('the mod recognizes real notSetUpText("claude-code") as ours and renders it in the pane without any CLI command', async () => {
  const msg = notSetUpText('claude-code');
  assertNotSetUp(msg, 'claude-code', 'real notSetUpText');
  const srv = panelServer(stateOf());
  srv.stateError = msg;
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C2, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: AGENT_TOOL('whoami'), input: {} }] }] });
  assert.ok(hasButton(await above(en, s)), 'mod recognizes real notSetUpText as ours via ^not set up:');
  const text = allText(await pane(en, s));
  assert.ok(text.includes(msg), text);
  assert.doesNotMatch(text, FORBIDDEN_CLI, text);
});

test('the pane: copy puts the code on the clipboard', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  await press(en, s, buttonsOf(drawn).copy);
  assert.equal(s.copies.length, 1);
  assert.equal(s.copies[0].text, CODE_ME);
  assert.deepEqual(srv.changes, [], 'copy changes nothing');
});

test('the pane: the field adds the trimmed code; an empty value calls nothing', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  let drawn = await pane(en, s);
  await inputsOf(drawn)['add-code'].onSubmit('   ', {});
  await en.idle(s);
  assert.deepEqual(srv.changes, [], 'an empty value calls nothing');
  drawn = await pane(en, s);
  await inputsOf(drawn)['add-code'].onSubmit(`  ${CODE_A}\n`, {});
  await en.idle(s);
  assert.deepEqual(srv.changes, [{ action: 'add', code: CODE_A }]);
});

test('the pane: the switch, remove and add of "added you" call panel_change as the panel page does', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const pressKey = async (key) => press(en, s, buttonsOf(await pane(en, s))[key]);
  await pressKey(`at-once:${CODE_F}`);
  await pressKey(`ask:${CODE_F}`);
  await pressKey(`remove:${CODE_F}`);
  await pressKey(`add:${CODE_A}`);
  assert.deepEqual(srv.changes, [
    { action: 'jobs', address: 'owner/mac-b/codex', start: 'at-once', code: CODE_F },
    { action: 'jobs', address: 'owner/mac-b/codex', start: 'ask', code: CODE_F },
    { action: 'remove', code: CODE_F },
    { action: 'add', code: CODE_A },
  ]);
  assertCallsShape(s);
});

test('the pane: after a change it draws the state that panel_change answers and the result text', async () => {
  const after = stateOf({ friends: [{ address: 'owner/mac-b/codex', account: 'owner@example.com', code: CODE_F, state: 'friend', jobs: 'at-once' }, { address: 'owner/mac-d/antigravity', account: 'owner@example.com', code: 'D'.repeat(52), state: 'friend', jobs: 'ask' }] });
  const srv = panelServer(stateOf(), { onChange: () => ({ result: { status: 'ok', text: 'Jobs from owner/mac-b/codex now start at once.' }, state: after }) });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  assert.ok(!allText(drawn).includes('owner/mac-d/antigravity'), 'set-up: not shown before');
  await press(en, s, buttonsOf(drawn)[`at-once:${CODE_F}`]);
  const text = allText(await pane(en, s));
  assert.ok(text.includes('Jobs from owner/mac-b/codex now start at once.'), `the result text:\n${text}`);
  assert.ok(text.includes('owner/mac-d/antigravity'), `the state after the change:\n${text}`);
});

test('the pane: a held row with press true and a link is a Text that holds one Link to that chat; the other rows are Text with no Link; no open button', async () => {
  const srv = panelServer(stateOf({ press: true }));
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  assert.ok(!Object.keys(buttonsOf(drawn)).some((k) => k.startsWith('open:')), 'no open button');
  const links = linksOf(drawn);
  assert.equal(links.length, 1, `one link: ${JSON.stringify(links)}`);
  assert.equal(links[0].href, LINK_C1);
  assert.ok(String(links[0].label).includes(`kq/home — chat ${C1} since ${local(SINCE)}`), `the label is the row text: ${links[0].label}`);
  assert.equal(links[0].inText, true, 'the Link stands in a Text');
  const lines = linesOf(drawn);
  assert.ok(lines.some((l) => l.includes('qa/review — held by no chat')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('main/home — held by no chat — the fallback name')), lines.join('\n'));
  await en.idle(s);
  assert.deepEqual(srv.changes, [], 'drawing the link calls nothing');
});

test('the pane: a row with press true but no link string, or a link on a row with press false, gets no Link', async () => {
  const st = stateOf();
  st.mailboxes[0] = { ...st.mailboxes[0], press: true };
  st.mailboxes[1] = { ...st.mailboxes[1], link: 'claude://code/continue?session=local_zz' };
  const srv = panelServer(st);
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  assert.deepEqual(linksOf(drawn), []);
  assert.ok(linesOf(drawn).some((l) => l.includes(`kq/home — chat ${C1} since ${local(SINCE)}`)), 'the held row is still shown as text');
});

test('the pane: no control calls whoami or sends an action other than add, remove, jobs or free; the mod never sends open', async () => {
  const srv = panelServer(stateOf({ press: true }));
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  for (const [key, button] of Object.entries(buttonsOf(drawn))) {
    if (key === 'copy') continue;
    await press(en, s, button);
  }
  for (const input of Object.values(inputsOf(drawn))) {
    await input.onSubmit(CODE_A, {});
    await en.idle(s);
  }
  const tools = new Set(s.calls.map((c) => c.tool));
  for (const tool of tools) assert.ok(['panel_state', 'panel_change'].includes(tool), `only the panel's tools: ${tool}`);
  for (const change of srv.changes) assert.ok(['add', 'remove', 'jobs', 'free'].includes(change.action), JSON.stringify(change));
  assertCallsShape(s);
});

test('the pane: refresh asks panel_state again and shows what holds', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  srv.current = stateOf({ address: 'owner/mac-a2/claude-code' });
  const before = s.callsOf('panel_state').length;
  await press(en, s, buttonsOf(drawn).refresh);
  assert.ok(s.callsOf('panel_state').length > before, 'asked again');
  assert.ok(allText(await pane(en, s)).includes('owner/mac-a2/claude-code'));
});

test('the pane: after the mod sees a tool.call of a Heyfleet tool of the agent, the next drawing shows the change', async () => {
  const srv = panelServer(stateOf());
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  let text = allText(await pane(en, s));
  assert.ok(!text.includes('owner/mac-e/orca'), 'set-up');
  // The agent changes a friend by friends jobs.
  srv.current = stateOf({ friends: [{ address: 'owner/mac-e/orca', account: 'owner@example.com', code: 'E'.repeat(52), state: 'friend', jobs: 'at-once' }] });
  await en.toolCall(s, AGENT_TOOL('friends'), { action: 'jobs', address: 'owner/mac-e/orca', start: 'at-once' });
  text = allText(await pane(en, s));
  assert.ok(text.includes('owner/mac-e/orca'), `the change by the agent shows:\n${text}`);
});

// ============================================================ the choice

// In each test the band above the prompt is drawn first, as Claude Code always
// draws it: the mod is on in a chat only once its panel_state answered
// (review of 2026-12-25).

const JOB = '0123456789abcdef0123456789abcdef';
const waits = (over = {}) => ({
  id: JOB, state: 'waits', from: 'owner/mac-b/codex/alpha', app: 'Codex', machine: 'mac-b', text: 'please run the tests',
  said: 'This job waits for you.', start: null, startAt: null, ended: null, endedAt: null, line: AT_ONCE_LINE, ...over,
});
const STARTED = { state: 'started', start: 'press', startAt: SINCE, said: 'Started by a press of Start' };

// A stand-in tool server for the choice: one job, decided by the first press.
function choiceServer(initial = waits()) {
  const srv = {
    current: initial,
    presses: [],
    async answer(tool, args) {
      if (tool === 'choice_state') {
        assert.deepEqual(args, { id: JOB }, 'choice_state with the id of the job');
        return result(srv.current);
      }
      if (tool === 'choice_press') {
        srv.presses.push(args);
        if (srv.current.state === 'waits') {
          srv.current = args.choice === 'do-not'
            ? waits({ state: 'ended', ended: 'refused', endedAt: SINCE, start: 'none', said: 'Ended: you said no' })
            : waits(STARTED);
        }
        return result(srv.current);
      }
      if (tool === 'panel_state') return result(stateOf());
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  return srv;
}
const choiceUse = (over = {}) => ({ tool_use_id: 'toolu_c', tool: AGENT_TOOL('show_choice'), input: { id: JOB }, isRunning: false, isErrored: false, ...over });

test('the choice: the show_choice row is drawn by the mod: who sent it, the text, what it says, the three buttons and the line under them', async () => {
  const srv = choiceServer();
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s); // the band is drawn first, as in the app: the mod learns that its server is there
  const drawn = await en.settled(s, 'ToolUse', choiceUse());
  assert.ok(!isPassed(drawn), 'the mod draws the choice in its place');
  const text = allText(drawn);
  for (const part of ['please run the tests', 'Codex', 'mac-b', 'owner/mac-b/codex/alpha', 'This job waits for you.', AT_ONCE_LINE]) {
    assert.ok(text.includes(part), `shows ${part}:\n${text}`);
  }
  const buttons = buttonsOf(drawn);
  assert.equal(buttons.start?.label, 'Start');
  assert.equal(buttons['do-not']?.label, 'Do not');
  assert.equal(buttons.always?.label, 'From now on always start');
  assert.ok(s.callsOf('choice_state').length >= 1);
  for (const c of s.callsOf('choice_state')) assert.deepEqual(c.args, { id: JOB });
  assertCallsShape(s);
});

// Inverted by the review of 2026-12-25: only this plugin's own server counts.
test('the choice: a show_choice of another server whose name holds heyfleet passes unchanged', async () => {
  const srv = choiceServer();
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s); // the band is drawn first, as in the app: the mod learns that its server is there
  for (const tool of ['mcp__heyfleet__show_choice', 'mcp__other_heyfleet_tools__show_choice']) {
    const props = choiceUse({ tool });
    const drawn = await en.settled(s, 'ToolUse', props);
    assert.ok(isPassed(drawn), `${tool}: passes`);
    assert.deepEqual(drawn.e.props, props, `${tool}: unchanged`);
  }
});

for (const [choice, key] of [['start', 'start'], ['do-not', 'do-not'], ['always', 'always']]) {
  test(`the choice: ${choice} calls choice_press and draws the state of the answer, with no buttons`, async () => {
    const srv = choiceServer();
    const en = await engine({ answer: srv.answer });
    const s = en.session({ id: C1 });
    await above(en, s); // the band is drawn first, as in the app: the mod learns that its server is there
    const drawn = await en.settled(s, 'ToolUse', choiceUse());
    await press(en, s, buttonsOf(drawn)[key]);
    assert.deepEqual(srv.presses, [{ id: JOB, choice }]);
    const after = await en.settled(s, 'ToolUse', choiceUse());
    assert.deepEqual(Object.keys(buttonsOf(after)).filter((k) => ['start', 'do-not', 'always'].includes(k)), [], 'no buttons once decided');
    assert.ok(allText(after).includes(choice === 'do-not' ? 'Ended: you said no' : 'Started by a press of Start'), allText(after));
    assertCallsShape(s);
  });
}

test('the choice: a job that no longer waits shows what holds and no buttons', async () => {
  const srv = choiceServer(waits(STARTED));
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s); // the band is drawn first, as in the app: the mod learns that its server is there
  const drawn = await en.settled(s, 'ToolUse', choiceUse());
  assert.ok(!isPassed(drawn));
  assert.deepEqual(Object.keys(buttonsOf(drawn)).filter((k) => ['start', 'do-not', 'always'].includes(k)), []);
  assert.ok(allText(drawn).includes('Started by a press of Start'));
});

test('the choice: after the mod sees a tool.call of a Heyfleet tool (inbox with start), the next drawing asks again and shows what holds', async () => {
  const srv = choiceServer();
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s); // the band is drawn first, as in the app: the mod learns that its server is there
  assert.ok(buttonsOf(await en.settled(s, 'ToolUse', choiceUse())).start, 'set-up: waits');
  const before = s.callsOf('choice_state').length;
  srv.current = waits({ state: 'started', start: 'word', startAt: SINCE, said: 'Started, because you said so in the chat' });
  await en.toolCall(s, AGENT_TOOL('inbox'), { start: JOB });
  const after = await en.settled(s, 'ToolUse', choiceUse());
  assert.ok(s.callsOf('choice_state').length > before, 'asked again');
  assert.ok(!buttonsOf(after).start, 'no buttons');
  assert.ok(allText(after).includes('Started, because you said so in the chat'), allText(after));
});

test('the choice: a new register (the app started again) asks again: a job started earlier shows no buttons', async () => {
  const srv = choiceServer();
  const first = await engine({ answer: srv.answer });
  const s1 = first.session({ id: C1 });
  await above(first, s1); // the band is drawn first, as in the app: the mod learns that its server is there
  await first.settled(s1, 'ToolUse', choiceUse());
  srv.current = waits(STARTED);
  const again = await engine({ answer: srv.answer });
  const s2 = again.session({ id: C1 });
  await above(again, s2); // the band is drawn first, as in the app: the mod learns that its server is there
  const drawn = await again.settled(s2, 'ToolUse', choiceUse());
  assert.ok(s2.callsOf('choice_state').length >= 1, 'asked again');
  assert.ok(!buttonsOf(drawn).start);
  assert.match(allText(drawn), /started/i);
});

test('the choice: an errored, a running, or another tool\'s row passes unchanged', async () => {
  const srv = choiceServer();
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s); // the band is drawn first, as in the app: the mod learns that its server is there
  for (const props of [
    choiceUse({ isErrored: true }),
    choiceUse({ isRunning: true }),
    choiceUse({ tool: AGENT_TOOL('inbox') }),
    choiceUse({ tool: 'mcp__other__show_choice' }),
    choiceUse({ input: {} }),
    choiceUse({ input: { id: 42 } }),
    { tool_use_id: 'toolu_b', tool: 'Bash', input: { command: 'ls' }, isRunning: false, isErrored: false },
  ]) {
    const copy = JSON.parse(JSON.stringify(props));
    const drawn = await en.settled(s, 'ToolUse', props);
    assert.ok(isPassed(drawn), `${props.tool} ${JSON.stringify(props.input)} errored ${props.isErrored} running ${props.isRunning}: passes`);
    assert.deepEqual(drawn.e.props, copy, 'unchanged');
  }
});

test('the choice: a ToolGroup that holds a show_choice call is passed unfolded; any other ToolGroup unchanged', async () => {
  const srv = choiceServer();
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s); // the band is drawn first, as in the app: the mod learns that its server is there
  const group = (calls) => ({ calls, isExpanded: false, isActive: false });
  const withChoice = group([
    { tool_use_id: 'toolu_a', tool: AGENT_TOOL('inbox'), input: {}, isRunning: false },
    { tool_use_id: 'toolu_c', tool: AGENT_TOOL('show_choice'), input: { id: JOB }, isRunning: false },
  ]);
  const drawn = await en.settled(s, 'ToolGroup', withChoice);
  assert.ok(isPassed(drawn), 'passed on');
  assert.equal(drawn.e.props.isExpanded, true, 'unfolded');
  assert.deepEqual({ ...drawn.e.props, isExpanded: false }, withChoice, 'nothing else changed');
  const plain = group([{ tool_use_id: 'toolu_b', tool: 'Bash', input: {}, isRunning: false }, { tool_use_id: 'toolu_d', tool: 'mcp__other__show_choice', input: { id: JOB }, isRunning: false }]);
  const other = await en.settled(s, 'ToolGroup', plain);
  assert.ok(isPassed(other));
  assert.deepEqual(other.e.props, plain, 'unchanged');
});
