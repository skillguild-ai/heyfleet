// The plugin's mod (plugins/claude-code/hooks/mod.js) must switch on in the
// Claude desktop app, where Claude Code redacts the result of a mod's own
// `$.mcp.call` when one of the mod's own `tool.call` hooks hears that call.
//
// Seen 2026-12-26 in the Claude desktop app (Claude Code 2.1.358): the mod is
// loaded and calls panel_state on its tool server, which answers with a full
// state in `structuredContent`, but the mod gets back only `content` and
// `isError`, never counts itself as on, draws no button above the prompt, no
// choice under a show_choice call, never calls choice_state, and leaves the
// tool group folded.
//
// Written from the requirement, Claude Code's own type file for mods and what
// the real engine did with a probe mod, not from the mod's code. The type file
// says of `McpToolResult`, the result of `$.mcp.call`: "Where a hook may
// redact it, it is the model's copy: no optional field [...] That is a hook on
// `mcp.call`, on a result's `session.append` or PostToolUse, or one that hears
// the tool's call." A mod's own `$.mcp.call` raises `tool.call`, so the mod's
// own `tool.call` hooks are in its chain. With a probe mod and a probe server
// that answers with `structuredContent`, the real engine gave back:
//
//   tool.call registration of the probe mod          keys of the result
//   none                                             content, isError, structuredContent, serverContent
//   on('tool.call', handler) (no matcher)            content, isError
//   { tool: /^...__(agent_tool)$/ } (not matching)   content, isError
//   { tool: '...__agent_tool' }                      content, isError, structuredContent, serverContent
//   { tool: ['...__agent_tool', '...__other'] }      content, isError, structuredContent, serverContent
//
// So this stand-in of the engine's rule (`hears` below) counts a `tool.call`
// registration as hearing a tool unless its matcher names tools exactly, by a
// string or an array of strings, and leaves that tool out: no matcher, a
// matcher with no `tool`, a RegExp (whether it matches or not) and anything
// else hear every tool. Where a registration hears a mod's own call, the mod
// gets the model's copy: `content` and `isError` only.
//
// Why a stand-in, and two kinds of test: CI has no `claude`, so the real
// engine runs only in mod-real-engine-issue99.test.js. Test 1 judges the
// registrations alone by that rule: the mod's own page-only calls must not be
// heard, and the agent's seven tools must still reach the mod (a call of one
// of them marks the chat as one that uses Heyfleet). Tests 2 and 3 drive the
// mod against a real tool server of Claude Code, with a real waiting job, in
// the stand-in engine of mod-engine.js taught the redaction, and expect what
// the user sees: the choice under show_choice (with a choice_state call), the
// group unfolded, and the button above the prompt in a chat whose agent called
// a Heyfleet tool.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startToolServer } from '../../core/tool-server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs } from '../core/helpers/messages.js';
import { jobHome, waitingJobs, readerChat, within } from '../plugins/choice-home.js';
import { engine, loadMod, isPassed, allText, buttonsOf } from './mod-engine.js';

const T = { timeout: 120_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const HARNESS = 'claude-code';
const SERVER = 'plugin:heyfleet:heyfleet';
const PREFIX = 'mcp__plugin_heyfleet_heyfleet__';
const PAGE_ONLY = ['panel_state', 'panel_change', 'choice_state', 'choice_press'];
const AGENT = ['whoami', 'send', 'inbox', 'friends', 'log', 'show_choice', 'open_panel'];
const CHOICE_KEYS = ['start', 'do-not', 'always'];

// ------------------------------------------------------------ the engine's rule

// Whether a `tool.call` registration with this matcher hears a call of `name`,
// for the redaction (see the table at the top).
function hears(matcher, name) {
  if (matcher === null || matcher === undefined || typeof matcher !== 'object' || !('tool' in matcher)) return true;
  const want = matcher.tool;
  if (typeof want === 'string') return want === name;
  if (Array.isArray(want) && want.every((w) => typeof w === 'string')) return want.includes(name);
  return true; // a RegExp, a function or anything else: the engine cannot tell, so it hears
}

// Whether a `tool.call` registration with this matcher runs for a call of
// `name`, for the chain.
function runs(matcher, name) {
  if (matcher === null || matcher === undefined || typeof matcher !== 'object' || !('tool' in matcher)) return true;
  const want = matcher.tool;
  if (typeof want === 'string') return want === name;
  if (Array.isArray(want)) return want.includes(name);
  if (want instanceof RegExp) return new RegExp(want.source, want.flags.replace('g', '')).test(name);
  if (typeof want === 'function') return Boolean(want(name));
  return false;
}

// The model's copy of a tool result: no optional field.
const redacted = (result) => ({ content: Array.isArray(result?.content) ? result.content : [], isError: result?.isError === true });

const describe = (matcher) => {
  if (matcher === null || matcher === undefined) return 'no matcher';
  const want = matcher?.tool;
  if (want instanceof RegExp) return `{ tool: ${want} }`;
  return JSON.stringify(matcher);
};

// The tool.call registrations of a freshly loaded mod: [{ matcher, handler }].
async function toolCallRegistrations() {
  const mod = await loadMod();
  const regs = [];
  await mod.register((event, a, b) => {
    if (event !== 'tool.call') return;
    if (typeof a === 'function') regs.push({ matcher: null, handler: a });
    else regs.push({ matcher: a ?? null, handler: b });
  });
  return regs;
}

// ------------------------------------------------------------ test 1

test('the mod\'s tool.call hooks do not hear its own page-only calls, and still hear the agent\'s seven tools', async () => {
  const regs = await toolCallRegistrations();
  assert.ok(regs.length > 0, 'the mod registers no tool.call hook, so a call of the agent never marks a chat as using Heyfleet');
  const heard = [];
  for (const tool of PAGE_ONLY) {
    for (const r of regs) if (hears(r.matcher, PREFIX + tool)) heard.push(`${tool} is heard by the tool.call hook with ${describe(r.matcher)}`);
  }
  assert.deepEqual(
    heard,
    [],
    'Claude Code gives a mod the model\'s copy of its own $.mcp.call (no structuredContent) when one of the mod\'s own tool.call ' +
      'hooks hears that call; a hook with no matcher, or with a RegExp, hears every tool, so the mod never sees the state of ' +
      `panel_state and never switches on:\n- ${heard.join('\n- ')}`,
  );
  const missed = AGENT.filter((tool) => !regs.some((r) => runs(r.matcher, PREFIX + tool)));
  assert.deepEqual(missed, [], `the agent's call of these tools no longer reaches the mod: ${missed.join(', ')}`);
});

// ------------------------------------------------------------ the server and the engine

async function serve(t, h) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 30_000 });
  const server = await startToolServer({
    harness: HARNESS, home: h.home, input, output, pubsub: h.mail.client('cc-mod'), tokens: h.tokens, certs,
    mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300,
    choice: true, panelPress: true,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'the claude-code tool server to close');
  });
  await client.initialize();
  return client;
}

// The stand-in engine of mod-engine.js, taught two things of the real one: a
// mod's own $.mcp.call goes through the mod's own tool.call chain, and its
// result is the model's copy when a registration of the mod hears the call.
// `seen` records, for each of the mod's own calls, the keys the mod got back.
async function redactingEngine(client) {
  const seen = [];
  let en = null;
  let n = 0;
  const answer = async (tool, args, { session, server }) => {
    if (server !== SERVER) throw new Error(`no server ${server}`);
    const name = PREFIX + tool;
    const toolCalls = en.handlers.filter((h) => h.event === 'tool.call');
    const chain = toolCalls.filter((h) => runs(h.matcher, name));
    n += 1;
    const e = { tool: name, input: args ?? {}, tool_use_id: `mod_call_${n}` };
    const run = async (i, current) =>
      i >= chain.length ? client.call(tool, current?.input ?? args ?? {}) : chain[i].handler(session.$, current, (e2) => run(i + 1, e2 === undefined ? current : e2));
    const result = await run(0, e);
    const out = toolCalls.some((h) => hears(h.matcher, name)) ? redacted(result) : result;
    seen.push({ tool, keys: Object.keys(out ?? {}).join(', ') });
    return out;
  };
  en = await engine({ answer });
  // A call of the agent, as the real engine gives it to the mod's tool.call
  // hooks (the call itself is the app's; its answer here is a plain text).
  const agentCall = async (s, tool) => {
    const name = PREFIX + tool;
    const chain = en.handlers.filter((h) => h.event === 'tool.call' && runs(h.matcher, name));
    const e = { tool: name, input: {}, tool_use_id: `toolu_agent_${tool}` };
    const run = async (i, current) =>
      i >= chain.length ? { content: [{ type: 'text', text: 'done' }] } : chain[i].handler(s.$, current, (e2) => run(i + 1, e2 === undefined ? current : e2));
    return run(0, e);
  };
  return { en, seen, agentCall };
}

const summary = (s, seen) => {
  const panel = seen.filter((x) => x.tool === 'panel_state');
  return `the mod called panel_state ${s.callsOf('panel_state').length} time(s) and choice_state ${s.callsOf('choice_state').length} time(s); ` +
    `the keys it got back: ${[...new Set(panel.map((x) => x.keys))].map((k) => `{ ${k} }`).join(' ') || '(none)'}`;
};

// ------------------------------------------------------------ test 2

test('with the redaction of the real engine, the mod draws the choice under show_choice (asking choice_state) and unfolds the group that holds it', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const { ids: [id] } = await waitingJobs(h, HARNESS, 'codex', ['please run the tests']);
  const client = await serve(t, h);
  // The server itself answers with the state: what the mod misses is the
  // engine's doing, not the server's.
  const direct = await client.call('panel_state', {});
  assert.ok(direct.structuredContent && typeof direct.structuredContent === 'object', 'set-up: the tool server answers panel_state with structuredContent');

  const { en, seen } = await redactingEngine(client);
  const s = en.session({ id: readerChat(HARNESS) });
  const use = { tool_use_id: 'toolu_choice', tool: PREFIX + 'show_choice', input: { id }, isRunning: false, isErrored: false };
  const drawn = await en.settled(s, 'ToolUse', use, {}, 4000);
  assert.ok(!isPassed(drawn), `the mod draws nothing under the show_choice call: ${summary(s, seen)}`);
  assert.ok(s.callsOf('choice_state').length > 0, `the mod never asks choice_state: ${summary(s, seen)}`);
  assert.deepEqual(Object.keys(buttonsOf(drawn)).filter((k) => CHOICE_KEYS.includes(k)), CHOICE_KEYS, `the choice's buttons:\n${allText(drawn)}`);
  assert.ok(allText(drawn).includes('please run the tests'), `the job's text in the choice:\n${allText(drawn)}`);

  en.nexts.length = 0;
  await en.settled(s, 'ToolGroup', { calls: [{ tool: PREFIX + 'show_choice', input: { id } }] });
  const last = en.nexts.filter((x) => x.event === 'ui.render' && x.e?.component === 'ToolGroup').at(-1);
  assert.ok(last, 'the ToolGroup drawing reaches the app');
  assert.equal(last.e.props?.isExpanded, true, `the group that holds the show_choice call stays folded: ${summary(s, seen)}`);
});

// ------------------------------------------------------------ test 3

test('with the redaction of the real engine, a chat whose agent called a Heyfleet tool gets the button above the prompt, for each of the seven tools', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const client = await serve(t, h);
  const { en, seen, agentCall } = await redactingEngine(client);
  const props = { hasSurvey: false, isWorking: false };
  const missing = [];
  let last = null;
  for (const tool of AGENT) {
    const s = en.session({ id: `chat-called-${tool}` });
    last = s;
    await agentCall(s, tool);
    await en.idle(s);
    const drawn = await en.settled(s, 'AbovePrompt', props, {}, 3000);
    if (!buttonsOf(drawn).heyfleet) missing.push(tool);
  }
  assert.deepEqual(missing, [], `no Heyfleet button above the prompt after the agent called: ${missing.join(', ')}; ${summary(last, seen)}`);
});
