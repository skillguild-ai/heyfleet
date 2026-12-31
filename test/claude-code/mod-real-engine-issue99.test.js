// The plugin's mod (plugins/claude-code/hooks/mod.js) in Claude Code's real
// engine, as the Claude desktop app drives it: the choice of a job under the
// agent's call of show_choice, asked from the tool server with choice_state,
// and the tool group that holds that call unfolded.
//
// Seen 2026-12-26 in the Claude desktop app (Claude Code 2.1.358): the mod is
// loaded and calls panel_state, which answers with a full state, but the mod
// gets back only `content` and `isError` (the engine redacts the result of a
// mod's own call that one of the mod's own tool.call hooks hears), so it never
// counts itself as on: a show_choice call shows only the engine's own row, no
// choice_state call is made, and the group stays folded.
//
// Written from the requirement and the app's control protocol, not from the
// mod's code. The test starts the `claude` program on PATH as the desktop app
// does (stream-json over stdio, CLAUDE_CODE_ENTRYPOINT=claude-desktop), with a
// scratch config folder and a scratch HOME and no ORCA_ variables, a copy of
// the plugin from this repository with the mod as it is here, and a real tool
// server of Claude Code over a set-up home with a waiting job (fake gcloud and
// Pub/Sub, no network). It asks the engine to draw, as the app does, with
// `ui_render` control requests, and reads the drawings in the answers.
// CI has no `claude`, so it is skipped there; an installed claude that does not
// run is a failure, not a skip.
//
// The same must hold with a user's settings with hooks for every tool (seen
// 2026-12-26 in the desktop app, where the mod with the first fix still drew
// nothing): the scratch settings.json then holds hooks of type command with
// matcher '*', on PostToolUse alone and on all six events such settings were
// seen with; each runs a small script that only notes, in the test's scratch
// folder, that it ran, and the test checks that note. And a hook that replaces
// the answer of the mod's calls with a text that is no answer of the server
// must not switch the mod on. A stand-in of the tool.call rule (without
// hooks of the settings) runs everywhere in mod-redaction-issue99.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLUGIN_DIR, repoRoot, scratch } from './helpers.js';
import { claudeEnv, spawnClaude } from './claude-env.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { jobHome, waitingJobs } from '../plugins/choice-home.js';

const HARNESS = 'claude-code';
const SERVER_NAME = 'plugin:heyfleet:heyfleet';
const PREFIX = 'mcp__plugin_heyfleet_heyfleet__';
const SERVER_LINE = `MCP server "${SERVER_NAME}": Successfully connected`;
const SERVER_FAILED = new RegExp(`MCP server "${SERVER_NAME}":? Connection failed`);
const MOD_LOADED = /hooks module heyfleet@\S* loaded/;
const TOOL_REGISTERED = (tool) => `MCP server "${SERVER_NAME}": tool "${tool}"`;
const MCP_STARTED = new RegExp(`\\$\\.mcp\\.call \\(heyfleet\\): ${PREFIX}\\w+ \\(`);
const MCP_FINISHED = new RegExp(`\\$\\.mcp\\.call \\(heyfleet\\): ${PREFIX}\\w+ (?!\\()`);

// Claude Code as the desktop app starts it.
const DESKTOP = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' };

// What `claude --version` gives: 'missing' only when the program is not on
// PATH (ENOENT); 'ok' when it runs and exits 0; otherwise 'broken'. Run
// asynchronously with no clock deadline (2026-12-31) so a slow startup under
// heavy load neither fails by the clock nor blocks the test's safety limit.
function claudeVersion(dir, signal) {
  return new Promise((resolve) => {
    const child = spawnClaude(dir, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] }, DESKTOP);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // gone already
      }
      finish({ state: 'broken', gave: 'cancelled while checking claude --version' });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      if (err.code === 'ENOENT') finish({ state: 'missing' });
      else finish({ state: 'broken', gave: `error ${err.code || err.message}, stderr: ${stderr.trim().slice(0, 2000)}` });
    });
    child.on('close', (code, sig) => {
      if (code === 0 && !sig) finish({ state: 'ok', version: stdout.trim() });
      else finish({ state: 'broken', gave: `exit status ${code}${sig ? `, signal ${sig}` : ''}, stderr: ${stderr.trim().slice(0, 2000)}` });
    });
  });
}

// The environment that both starts of claude below, the version check and the
// engine, get from spawnClaude of claude-env.js: its clean environment (no
// ORCA_ variable, nothing of the Claude Code session that runs the tests, no
// key; a scratch config folder and HOME; always no nonessential traffic), as
// the desktop app starts it. The set-up checks read it here.
function childEnv(dir, parent = process.env) {
  return { ...claudeEnv(dir, parent), ...DESKTOP };
}

// The tool server that the copy of the plugin starts: a real tool server of
// Claude Code over the set-up home, with the test fakes for Google.
function serverScript() {
  const url = (rel) => pathToFileURL(path.join(repoRoot, rel)).href;
  return `
import fs from 'node:fs';
import path from 'node:path';
import { startToolServer } from ${JSON.stringify(url('core/tool-server.js'))};
import { idText } from ${JSON.stringify(url('core/friends.js'))};
import { certs } from ${JSON.stringify(url('test/core/helpers/messages.js'))};
import { fakeGoogle } from ${JSON.stringify(url('test/core/helpers/google.js'))};
import { TOKENS, QUIET_MAILROOM } from ${JSON.stringify(url('test/claude-code/helpers.js'))};
const home = process.env.HEYFLEET_TEST_HOME;
const identity = JSON.parse(fs.readFileSync(path.join(home, '.heyfleet', 'claude-code', 'identity.json'), 'utf8'));
const id = idText(Buffer.from(identity.id, 'hex'));
const google = fakeGoogle({ emptyWaitMs: 1 });
google.addSubscription('inbox-' + id);
google.addSubscription('dir-' + id);
const server = await startToolServer({
  harness: 'claude-code', home, input: process.stdin, output: process.stdout, pubsub: google.client('server'),
  tokens: TOKENS, certs, mailroom: { ...QUIET_MAILROOM, onError: () => {} }, submitTimeoutMs: 300,
  choice: true,
});
await server.closed;
process.exit(0);
`;
}

// A copy of the plugin with the mod of this repository, whose .mcp.json starts
// the server above.
function pluginCopy(dir, home) {
  const plugin = path.join(dir, 'plugin');
  fs.cpSync(PLUGIN_DIR, plugin, { recursive: true });
  const script = path.join(dir, 'server.mjs');
  fs.writeFileSync(script, serverScript());
  fs.writeFileSync(
    path.join(plugin, '.mcp.json'),
    JSON.stringify({ mcpServers: { heyfleet: { command: process.execPath, args: [script], env: { HEYFLEET_TEST_HOME: home } } } }, null, 2),
  );
  return plugin;
}

// Claude Code in stream-json, as the desktop app starts it; its own process
// group, so that the tool server it starts goes with it. Driven purely by
// explicit events (stdout stream-json lines, fs.watch on the debug file, child
// exit/error, and test abort), with no polling or clock deadlines (2026-12-31).
function startClaude(dir, plugin, signal) {
  const cwd = path.join(dir, 'cwd');
  fs.mkdirSync(cwd, { recursive: true });
  const debug = path.join(dir, 'debug.log');
  fs.writeFileSync(debug, '');
  const responses = new Map(); // request_id -> response
  const waiters = new Set();
  let invalidations = 0;
  let stderr = '';
  let buf = '';
  let exited = null;
  let stopped = false;
  const wake = () => {
    for (const w of [...waiters]) w();
  };

  let watcher = null;
  const closeWatcher = () => {
    if (!watcher) return;
    try {
      watcher.close();
    } catch {
      // closed already
    }
    watcher = null;
  };
  const watchDebug = () => {
    closeWatcher();
    if (stopped || !fs.existsSync(debug)) return;
    watcher = fs.watch(debug, (eventType) => {
      if (eventType === 'rename' && !stopped && fs.existsSync(debug)) watchDebug();
      wake();
    });
    watcher.on('error', () => {});
  };
  watchDebug();

  const args = ['--plugin-dir', plugin, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--debug-file', debug];
  const child = spawnClaude(dir, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true }, DESKTOP);
  child.stdin.on('error', () => {});
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'control_response') responses.set(msg.response?.request_id, msg.response);
      if (msg.type === 'system' && msg.subtype === 'ui_invalidate') invalidations += 1;
      wake();
    }
  });
  child.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-4000);
  });

  let resolveGone;
  const gone = new Promise((resolve) => {
    resolveGone = resolve;
  });
  const markExited = (info) => {
    if (exited) return;
    exited = info;
    wake();
    resolveGone();
  };
  child.on('exit', (code, sig) => markExited({ code, signal: sig }));
  child.on('error', (err) => markExited({ code: null, signal: null, error: err.code || err.message }));

  const killGroup = (sig) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      // gone already
    }
  };
  const onAbort = () => {
    stopped = true;
    closeWatcher();
    killGroup('SIGKILL');
    wake();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  const send = (m) => {
    if (exited || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(`${JSON.stringify(m)}\n`);
  };

  // Waits for `cond` to hold, checked on every stdout line, debug-file change,
  // child exit, or test abort (no timer or polling).
  const until = (cond) => new Promise((resolve) => {
    const check = () => {
      if (cond() || exited || signal?.aborted) {
        waiters.delete(check);
        resolve(cond());
      }
    };
    waiters.add(check);
    check();
  });

  let n = 0;
  const request = async (req) => {
    if (exited || signal?.aborted) return null;
    n += 1;
    const id = `req-${n}`;
    send({ type: 'control_request', request_id: id, request: req });
    await until(() => responses.has(id));
    return responses.get(id) ?? null;
  };
  const render = (component, instance, props) =>
    request({ subtype: 'ui_render', surface: 'desktop', component, instance_id: instance, props });
  const debugText = () => (fs.existsSync(debug) ? fs.readFileSync(debug, 'utf8') : '');
  const stop = async () => {
    stopped = true;
    closeWatcher();
    signal?.removeEventListener('abort', onAbort);
    try {
      child.stdin.end();
    } catch {
      // closed already
    }
    if (!exited) {
      // If the test's safety limit already cancelled this run, force-kill
      // immediately; otherwise ask the process group to exit cleanly, and
      // escalate to SIGKILL if cancellation arrives while waiting.
      const onCancel = () => killGroup('SIGKILL');
      if (signal?.aborted) killGroup('SIGKILL');
      else {
        signal?.addEventListener('abort', onCancel, { once: true });
        killGroup('SIGTERM');
      }
      await gone;
      signal?.removeEventListener('abort', onCancel);
    }
    killGroup('SIGKILL'); // whatever of the group is left, such as the tool server
    child.stdout.destroy();
    child.stderr.destroy();
  };
  return { child, request, render, until, debugText, stop, invalidations: () => invalidations, exited: () => exited, stderr: () => stderr };
}

// The lines of the engine's debug log about the mod's own calls of the server.
const modCalls = (log, tool) => log.split('\n').filter((l) => l.includes(`$.mcp.call (heyfleet): ${PREFIX}${tool}`) && !l.includes(' answered '));
const answers = (log) => log.split('\n').filter((l) => l.includes('$.mcp.call (heyfleet):') && l.includes(' answered ')).map((l) => l.replace(/^\S+ \[DEBUG\] /, ''));
const hookLines = (log) => log.split('\n').filter((l) => /PostToolUse|PreToolUse|redact|model's copy/i.test(l) && /heyfleet/.test(l)).map((l) => l.replace(/^\S+ \[DEBUG\] /, '').slice(0, 300));
const why = (cc) => {
  const log = cc.debugText();
  return `\nthe mod called panel_state ${modCalls(log, 'panel_state').length} time(s) and choice_state ${modCalls(log, 'choice_state').length} time(s)` +
    `\nanswers:\n  ${answers(log).slice(-6).join('\n  ') || '(none)'}` +
    `\nthe engine on hooks of the settings around the mod's calls:\n  ${hookLines(log).slice(0, 8).join('\n  ') || '(none)'}` +
    (cc.exited() ? `\nclaude exited: ${JSON.stringify(cc.exited())}, stderr: ${cc.stderr()}` : '');
};

test('the environment of the claude child: no nonessential traffic, whether the parent has the setting unset, 0 or 1; no ORCA_ variable; a scratch config folder and HOME', (t) => {
  const s = scratch(t, 'issue99-env-');
  const base = { PATH: process.env.PATH ?? '', ORCA_SESSION: 'x', CLAUDECODE: '1', ANTHROPIC_API_KEY: 'not-a-key', HOME: '/not/the/scratch' };
  for (const parent of [base, { ...base, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' }, { ...base, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }]) {
    const env = childEnv(s.dir, parent);
    const what = `parent CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=${parent.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? '(unset)'}`;
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1', what);
    assert.deepEqual(Object.keys(env).filter((k) => k.startsWith('ORCA_') || k.startsWith('ANTHROPIC_') || k === 'CLAUDECODE'), [], what);
    assert.equal(env.CLAUDE_CONFIG_DIR, path.join(s.dir, 'claude-config'), what);
    assert.equal(env.HOME, path.join(s.dir, 'claude-home'), what);
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, 'claude-desktop', what);
  }
});

// The hook script of a user's settings, in the test's scratch folder: it
// appends "<event> <tool>" to the marker file given, so that the test sees that
// the engine ran it; with `redact`, it also answers the hook output that
// replaces the tool's output with the text {"redacted":true} (Claude Code's
// hooks docs: PostToolUse `hookSpecificOutput.updatedMCPToolOutput` "Replaces
// the output for MCP tools only"). Nothing else is written, nothing is reached.
const HOOK_SCRIPT = `
import fs from 'node:fs';
const [marker, event, mode] = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let tool = '';
  try { tool = JSON.parse(input).tool_name ?? ''; } catch {}
  fs.appendFileSync(marker, event + ' ' + tool + '\\n');
  if (mode === 'redact') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, updatedMCPToolOutput: '{"redacted":true}' } }));
});
`;
const REDACTED = '{"redacted":true}';
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// A user's settings with hooks: for each { event, matcher, mode } one hook of
// type command that runs the hook script above, in settings.json of the
// scratch config folder. The settings hold hooks only: no apiKeyHelper, no env,
// nothing that could give the child a key.
function writeHooks(dir, configDir, specs) {
  const script = path.join(dir, 'hook.mjs');
  const marker = path.join(dir, 'hook-ran.txt');
  fs.writeFileSync(script, HOOK_SCRIPT);
  const hooks = {};
  for (const { event, matcher = '*', mode = '' } of specs) {
    const command = [process.execPath, script, marker, event, mode].filter(Boolean).map(shellQuote).join(' ');
    (hooks[event] ??= []).push({ matcher, hooks: [{ type: 'command', command }] });
  }
  const settings = { hooks };
  assert.deepEqual(Object.keys(settings), ['hooks'], 'set-up: the scratch settings hold hooks only');
  fs.writeFileSync(path.join(configDir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  return marker;
}
const hookRuns = (marker) => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean) : []);

// The engine with the plugin's copy, a waiting job and the given hooks of a
// user's settings, connected with its tools registered and the mod loaded;
// `fn({ cc, id, marker })` runs, and the engine is stopped after it. Skipped
// where claude is missing.
async function withEngine(t, hookSpecs, fn) {
  const h = await jobHome(t, HARNESS, 'codex');
  const dir = h.s.dir;
  const env = childEnv(dir);
  assert.deepEqual(Object.keys(env).filter((k) => k.startsWith('ANTHROPIC_') || (k.startsWith('CLAUDE') && !CHILD_CLAUDE_KEYS.includes(k))), [], 'set-up: the child gets no key and nothing of the parent Claude Code');
  assert.ok(!fs.existsSync(path.join(env.HOME, '.claude.json')) && fs.readdirSync(env.CLAUDE_CONFIG_DIR).length === 0, 'set-up: the scratch HOME and config folder start empty');
  const marker = hookSpecs.length > 0 ? writeHooks(dir, env.CLAUDE_CONFIG_DIR, hookSpecs) : null;
  const version = await claudeVersion(dir, t.signal);
  if (version.state === 'missing') {
    t.skip('the claude program is not on PATH (CI has none), so the real engine cannot run here');
    return;
  }
  assert.equal(version.state, 'ok', `claude is on PATH but claude --version failed: ${version.gave}`);
  const { ids: [id] } = await waitingJobs(h, HARNESS, 'codex', ['please run the tests']);
  const plugin = pluginCopy(dir, h.home);

  const cc = startClaude(dir, plugin, t.signal);
  t.after(() => cc.stop());
  try {
    const init = await cc.request({ subtype: 'initialize' });
    assert.equal(init?.subtype, 'success', `claude answers initialize: ${JSON.stringify(init)?.slice(0, 500)}${why(cc)}`);
    // Wait until the tool server either finishes connecting and registering
    // its UI tools (panel_state, choice_state) or fails to connect (2026-12-31;
    // before tools/list finishes, mcp_status is still pending and a render can
    // race ahead of tool registration).
    await cc.until(() => {
      const log = cc.debugText();
      if (SERVER_FAILED.test(log)) return true;
      return log.includes(SERVER_LINE)
        && log.includes(TOOL_REGISTERED('panel_state'))
        && log.includes(TOOL_REGISTERED('choice_state'));
    });
    const log0 = cc.debugText();
    assert.ok(log0.includes(SERVER_LINE), `set-up: the engine connects to the tool server of the plugin's copy${why(cc)}`);
    assert.ok(MOD_LOADED.test(log0), `set-up: the engine loads the mod${why(cc)}\n${log0.split('\n').filter((l) => /heyfleet|hooks module|plugin-dir/i.test(l)).slice(0, 30).join('\n')}`);
    const status = await cc.request({ subtype: 'mcp_status' });
    const server = status?.response?.mcpServers?.find((s) => s.name === SERVER_NAME);
    assert.equal(server?.status, 'connected', `set-up: mcp_status reports the tool server connected: ${JSON.stringify(server)?.slice(0, 500)}${why(cc)}`);
    const tools = (server?.tools ?? []).map((tool) => tool.name);
    assert.ok(tools.includes('panel_state') && tools.includes('choice_state'), `set-up: the engine registered panel_state and choice_state; tools: ${JSON.stringify(tools)}${why(cc)}`);
    await fn({ cc, id, marker });
  } finally {
    await cc.stop();
  }
}
const CHILD_CLAUDE_KEYS = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'];

// Counts the mod's MCP calls started and finished in the engine's debug log.
function mcpCallCounts(log) {
  let started = 0;
  let finished = 0;
  for (const line of log.split('\n')) {
    if (MCP_STARTED.test(line)) started += 1;
    else if (MCP_FINISHED.test(line)) finished += 1;
  }
  return { started, finished };
}

// Renders a component until it settles by explicit events (2026-12-31; no
// wall-clock wait or polling). Claude Code logs an MCP call's completion to
// debug.log before the mod in the hooks worker finishes consuming the result
// and requesting a redraw, and caches ui_render for the same props until that
// ui_invalidate arrives. Track each new MCP lookup started during the render
// loop so that when a lookup outlasts a render — or finishes in debug.log
// before its redraw arrives — we wait for both the engine's call completion
// and the corresponding ui_invalidate before rendering again or treating an
// unchanged drawing as final.
async function renderSettled(cc, component, instance, props, extract, done, maxRounds = 6) {
  let value = extract(null);
  let seenStarted = mcpCallCounts(cc.debugText()).started;
  let expectedInvalidations = cc.invalidations();
  for (let round = 0; round < maxRounds && !cc.exited(); round += 1) {
    const invalBefore = cc.invalidations();
    const out = await cc.render(component, instance, props);
    value = extract(out);
    if (done(value) || cc.exited()) break;
    const after = mcpCallCounts(cc.debugText());
    const newCalls = after.started - seenStarted;
    if (newCalls > 0) {
      seenStarted = after.started;
      expectedInvalidations = Math.max(expectedInvalidations, invalBefore) + newCalls;
    }
    if (after.started > after.finished || cc.invalidations() < expectedInvalidations) {
      const targetCalls = after.started;
      const targetInvals = expectedInvalidations;
      await cc.until(() =>
        mcpCallCounts(cc.debugText()).finished >= targetCalls
        && cc.invalidations() >= targetInvals,
      );
      continue;
    }
    if (cc.invalidations() > invalBefore) continue;
    break;
  }
  return value;
}

// Draws the row of the agent's show_choice call until `done(tree)` or settled;
// answers the last drawing as text.
function drawUse(cc, id, done) {
  const use = { tool: `${PREFIX}show_choice`, input: { id }, isRunning: false, isErrored: false };
  return renderSettled(cc, 'ToolUse', 'tu-1', use, (out) => JSON.stringify(out?.response?.tree ?? out ?? null), done);
}
// The same for the group that holds the call; answers its last props.
function drawGroup(cc, id, done) {
  return renderSettled(cc, 'ToolGroup', 'tg-1', { calls: [{ tool: `${PREFIX}show_choice`, input: { id } }] }, (out) => out?.response?.props ?? null, done);
}

const hasChoice = (tree) => ['please run the tests', '"Start"', '"Do not"', '"From now on always start"'].every((part) => tree.includes(part));

async function drawsTheChoice(t, { hookEvents = [] } = {}) {
  await withEngine(t, hookEvents.map((event) => ({ event })), async ({ cc, id, marker }) => {
    const tree = await drawUse(cc, id, hasChoice);
    const log = cc.debugText();
    if (hookEvents.includes('PostToolUse')) {
      assert.ok(hookRuns(marker).includes(`PostToolUse ${PREFIX}panel_state`), `set-up: the engine ran the settings' PostToolUse hook on the mod's panel_state call; the hook ran for: ${JSON.stringify(hookRuns(marker))}`);
    }
    assert.ok(modCalls(log, 'choice_state').length > 0, `the mod never asks choice_state for the show_choice call${why(cc)}\nlast drawing: ${tree.slice(0, 1500)}`);
    assert.ok(hasChoice(tree), `no choice (the job's text and Start, Do not, From now on always start) under the show_choice call${why(cc)}\nlast drawing: ${tree.slice(0, 1500)}`);
    const props = await drawGroup(cc, id, (p) => p?.isExpanded === true);
    assert.equal(props?.isExpanded, true, `the group that holds the show_choice call stays folded: props ${JSON.stringify(props)}${why(cc)}`);
  });
}

// The events on which a user's settings were seen with a hook for every tool
// (2026-12-26). Tried one at a time with the mod that names the agent's tools
// in its tool.call hook, only PostToolUse kept the mod off: Claude Code then
// runs that hook on the mod's own calls as well (its debug log says
// "PostToolUse:mcp__plugin_heyfleet_heyfleet__panel_state [...] finished"),
// and its type file counts a PostToolUse hook among those that may redact a
// result, so the mod gets the model's copy. PreToolUse, PostToolUseFailure,
// PermissionRequest, Elicitation and ElicitationResult alone did not.
const EVERY_TOOL_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Elicitation', 'ElicitationResult'];
const REAL = { timeout: 120_000, skip: SKIP };

test('the real engine: the mod draws the choice under a show_choice call, asking choice_state, and unfolds the group that holds it', REAL, (t) => drawsTheChoice(t));

test('the real engine, with a user\'s settings that hold a hook for every tool on PostToolUse: the mod still draws the choice and unfolds the group', REAL, (t) => drawsTheChoice(t, { hookEvents: ['PostToolUse'] }));

test('the real engine, with a user\'s settings that hold hooks for every tool on all six events: the mod still draws the choice and unfolds the group', REAL, (t) => drawsTheChoice(t, { hookEvents: EVERY_TOOL_EVENTS }));

// A hook that replaces the answer of panel_state and choice_state with the
// text {"redacted":true} (seen in a review, 2026-12-26: the mod took it for the
// state, counted the server as ours and showed "Not connected" and "No friends
// yet" for a connected app with a friend). That text is no answer of the
// server: the mod must not switch on from it, so it draws no choice and leaves
// the group folded. Both drawings settle by explicit events after panel_state
// has answered (2026-12-31), with no wall-clock wait.
const REDACT_FORBIDDEN = ['Heyfleet', '"Start"', 'Not connected', 'No friends yet'];
test('the real engine, with a user\'s hook that replaces the answer of panel_state and choice_state with {"redacted":true}: the mod does not switch on from it', REAL, async (t) => {
  await withEngine(t, [{ event: 'PostToolUse', matcher: `${PREFIX}(panel_state|choice_state)`, mode: 'redact' }], async ({ cc, id, marker }) => {
    const drawnByMod = (tree) => REDACT_FORBIDDEN.some((part) => tree.includes(part));
    const tree = await drawUse(cc, id, drawnByMod);
    const props = await drawGroup(cc, id, (p) => p?.isExpanded === true);
    const runs = hookRuns(marker);
    assert.ok(runs.includes(`PostToolUse ${PREFIX}panel_state`), `set-up: the engine ran the replacing hook on the mod's panel_state call; the hook ran for: ${JSON.stringify(runs)}${why(cc)}`);
    for (const part of REDACT_FORBIDDEN) {
      assert.ok(!tree.includes(part), `the mod drew "${part}" under the show_choice call from ${REDACTED}, a text the server never gave${why(cc)}\nlast drawing: ${tree.slice(0, 1500)}`);
    }
    assert.notEqual(props?.isExpanded, true, `the mod unfolded the group: it switched on from ${REDACTED}${why(cc)}`);
  });
});
