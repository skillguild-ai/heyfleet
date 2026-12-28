// Tests of the GitHub Copilot plugin's start tool, heyfleet_start_tools: the
// extension at plugins/copilot/com.github.copilot/extensions/heyfleet/
// (extension.json, the declaration; extension.mjs, the file Copilot runs) and
// its seam, plugins/copilot/scripts/start-tool.js runExtension(options).
//
// Requirement: openspec/changes/copilot-starts-its-tools-again,
// specs/harness-plugins/spec.md, ADDED "Copilot starts Heyfleet's tools again
// when the agent asks" and MODIFIED "Copilot plugin in the desktop app only"
// (the start tool where the plugin is off); design.md "How it works"; the
// cases are those of tasks.md 1.1, named in each test.
//
// The chat is a fake session (fakeChat below): its controls record each call
// and answer from a state the test sets, or are held until the test settles
// them. The fake answers whichever question comes, in any order, so that no
// correct implementation can hang a test. Order is driven by promises the
// test settles and by yielding to the event loop a fixed number of turns (a
// step count, never a time): no sleep, no timer, no real timeout. The process
// ancestry is a fake table (helpers appAncestry), the home a scratch folder.
//
// The answers and the line are written out here from the spec and design,
// never taken from the code. Each test loads start-tool.js afresh (a new
// module instance), the stand-in for a new extension process.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scratch } from '../../core/helpers/procs.js';
import {
  CHAT_1, CHAT_2, SHELL, RUNTIME, pluginDir, scriptsDir,
  procTable, appAncestry, cliAncestry, lookups, untouchable,
  workspace, sessionStateDir, copilotDir, snapshot, UNREAD_FORMS, envWithoutOrca,
} from './helpers.js';

const extensionDir = path.join(pluginDir, 'com.github.copilot', 'extensions', 'heyfleet');

let processes = 0;
// A fresh module instance each time: one extension process.
const loadStartTool = () =>
  import(`${pathToFileURL(path.join(scriptsDir, 'start-tool.js')).href}?process=${++processes}`);

// ------------------------------------------------------------ the texts (spec and design.md, "The answers", "The line")

const OFF = 'Heyfleet is off in this chat. No server was started.';
const CONNECTED = "Heyfleet's tool server is connected in this chat. Try its tools now.";
const STARTING = "Heyfleet's tools are starting in this chat. Try them again.";
const ASKED_BEFORE =
  "This chat already asked Copilot once to start Heyfleet's tool server, and it is still down. Ask your user to type /mcp reload in this chat and send it, then try again.";
const notConfirmed = (reason) =>
  `Could not confirm that Heyfleet's tools can be started here (${reason}). Nothing was started. If you need them, ask your user to type /mcp reload in this chat and send it, then try again.`;
const STARTED_CONNECTED = "Asked Copilot to start Heyfleet's tool server, and it is connected now. Try its tools now.";
const STARTED_STARTING = "Asked Copilot to start Heyfleet's tool server, and it is starting. Try its tools again.";
const STARTED_DOWN =
  "Asked Copilot to start Heyfleet's tool server, but it does not run. Ask your user to type /mcp reload in this chat and send it, then try again.";
const STARTED_UNCONFIRMED =
  "Asked Copilot to start Heyfleet's tool server, but could not confirm that it runs. If you need its tools, ask your user to type /mcp reload in this chat and send it, then try again.";

const lineFor = (chat, outcome) =>
  `heyfleet: Heyfleet's tool server was not running in chat ${chat}; asked Copilot to start it on the agent's request; ${outcome}`;
const L_CONNECTED = 'it is connected now';
const L_STARTING = 'it is starting';
const L_DOWN = 'it does not run';
const L_UNCONFIRMED = 'not confirmed';

// The declaration, as the brief and design.md "The declared tool" give it.
const TOOL = {
  name: 'heyfleet_start_tools',
  description:
    "Starts Heyfleet's own tool server again in this chat when Copilot lists it as failed or not started. Takes no input and does nothing else.",
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  skipPermission: true,
};
const DECLARATION = { version: 1, initialization: 'module', tools: [TOOL] };

// ------------------------------------------------------------ the chat's tool servers

// Servers of the chat that are not Heyfleet's; their details must never show
// in an answer or the line.
const OTHER_SERVERS = [
  { name: 'github', enabled: true, source: 'builtin', live: { status: 'connected', toolsLoaded: true } },
  { name: 'SECRET-SERVER-NAME', enabled: true, source: 'user', live: { status: 'failed' } },
];

// Heyfleet's entry as Copilot lists it: name, enabled, source, sourcePlugin,
// and live { status, toolsLoaded }. status undefined: no live state at all.
function hf(status, toolsLoaded, extra = {}) {
  const e = { name: 'heyfleet', enabled: true, source: 'plugin', sourcePlugin: 'heyfleet' };
  if (status !== undefined) e.live = toolsLoaded === undefined ? { status } : { status, toolsLoaded };
  return { ...e, ...extra };
}

// A state of the chat: the answer of isServerRunning and that of listConfigured.
const state = (running, ...entries) => ({
  running: { running },
  list: { servers: [OTHER_SERVERS[0], ...entries, OTHER_SERVERS[1]] },
});

const S = {
  connected: state(true, hf('connected', true)),
  connectedNoFlag: state(true, hf('connected')), // toolsLoaded absent: not false
  loadingPending: state(false, hf('pending', false)),
  loadingTools: state(true, hf('connected', false)),
  failed: state(false, hf('failed')),
  failedNoTools: state(false, hf('failed', false)),
  notConfigured: state(false, hf('not_configured')),
  noState: state(false, hf(undefined)),
  notListed: state(false),
};
const DOWN = S.failed;

// ------------------------------------------------------------ the fake chat

const CONTROLS = ['isServerRunning', 'listConfigured', 'startServer', 'restartServer', 'stopServer', 'reload'];

// A joined chat. Each control records [name, ...args]. isServerRunning and
// listConfigured answer from chat.state (a value, or a function that returns
// a promise or throws); startServer answers by `start` ('resolve', 'reject',
// 'throw') and, when `afterStart` is given, the state becomes afterStart.
// A control named in `hold` returns a promise that the test settles with
// release(). restartServer, stopServer and reload are recorded and resolve.
function fakeChat({ state: initial = DOWN, afterStart, start = 'resolve', hold = [], sessionId = CHAT_1 } = {}) {
  const chat = {
    sessionId,
    state: initial,
    afterStart,
    start,
    hold: new Set(hold),
    calls: [],
    held: [],
    handlers: [],
    waiters: [],
  };
  const answer = (value) => (typeof value === 'function' ? value() : Promise.resolve(value));
  const toStarted = () => { if (chat.afterStart) chat.state = chat.afterStart; };
  const notify = () => {
    for (const w of [...chat.waiters]) if (w.test()) { chat.waiters.splice(chat.waiters.indexOf(w), 1); w.resolve(); }
  };
  const respond = (name) => {
    if (chat.hold.has(name)) return new Promise((resolve, reject) => chat.held.push({ name, resolve, reject }));
    if (name === 'isServerRunning') return answer(chat.state.running);
    if (name === 'listConfigured') return answer(chat.state.list);
    if (name === 'startServer') {
      toStarted();
      if (chat.start === 'reject') return Promise.reject(new Error('SECRET-ERROR-TEXT: refused'));
      if (chat.start === 'throw') throw new Error('SECRET-ERROR-TEXT: thrown');
      return Promise.resolve(undefined);
    }
    return Promise.resolve(undefined);
  };
  // The waiters are told after the call is recorded and, when held, kept.
  const control = (name) => (...args) => {
    chat.calls.push([name, ...args]);
    try {
      return respond(name);
    } finally {
      notify();
    }
  };
  chat.session = {
    sessionId,
    rpc: { mcp: Object.fromEntries(CONTROLS.map((name) => [name, control(name)])) },
    // on(handler) for all events, or on(type, handler); returns an unsubscribe.
    on(a, b) {
      const entry = typeof a === 'function' ? [null, a] : [a, b];
      chat.handlers.push(entry);
      return () => { const i = chat.handlers.indexOf(entry); if (i >= 0) chat.handlers.splice(i, 1); };
    },
  };
  chat.emit = (event) => {
    for (const [type, fn] of [...chat.handlers]) if (type === null || type === event.type) fn(event);
  };
  chat.shutdown = () => chat.emit({ type: 'session.shutdown', data: {} });
  // Resolves once the calls so far satisfy pred (no clock).
  chat.until = (pred) => {
    if (pred(chat.calls)) return Promise.resolve();
    return new Promise((resolve) => chat.waiters.push({ test: () => pred(chat.calls), resolve }));
  };
  // Settles every held call: a question with the current state's answer, a
  // start with undefined (and the state becomes afterStart).
  chat.release = () => {
    const held = chat.held.splice(0);
    for (const h of held) {
      if (h.name === 'startServer') { toStarted(); h.resolve(undefined); }
      else if (h.name === 'isServerRunning') h.resolve(answer(chat.state.running));
      else if (h.name === 'listConfigured') h.resolve(answer(chat.state.list));
      else h.resolve(undefined);
    }
    return held.length;
  };
  // Rejects every held call, as a refused control does (the state becomes
  // afterStart for a held start, as when it was asked).
  chat.refuse = () => {
    const held = chat.held.splice(0);
    for (const h of held) {
      if (h.name === 'startServer') toStarted();
      h.reject(new Error('SECRET-ERROR-TEXT: refused later'));
    }
    return held.length;
  };
  return chat;
}

const names = (chat) => chat.calls.map((c) => c[0]);
const startsOf = (chat) => chat.calls.filter((c) => c[0] === 'startServer');
const PAIR = ['isServerRunning', 'listConfigured'];

// Never a reload, restart, stop, a start with a configuration or of another
// server; isServerRunning only for heyfleet (tasks 1.1 "never a reload ...").
function assertOnlyAllowed(chat, what = '') {
  for (const [name, ...args] of chat.calls) {
    assert.ok(['isServerRunning', 'listConfigured', 'startServer'].includes(name), `${what}: never ${name}: ${JSON.stringify(chat.calls)}`);
    if (name === 'startServer') assert.deepEqual(args, [{ serverName: 'heyfleet' }], `${what}: startServer({ serverName: 'heyfleet' }) only`);
    if (name === 'isServerRunning') assert.deepEqual(args, [{ serverName: 'heyfleet' }], `${what}: isServerRunning({ serverName: 'heyfleet' }) only`);
  }
}

// The two questions, in either order.
function assertPair(list, what) {
  assert.deepEqual([...list].sort(), PAIR, `${what}: the two questions: ${JSON.stringify(list)}`);
}

// One start: the two questions, the start by name, the two questions again.
function assertOneStart(chat, what = '') {
  const n = names(chat);
  assert.equal(n.length, 5, `${what}: two questions, the start, two questions: ${JSON.stringify(n)}`);
  assertPair(n.slice(0, 2), `${what}: before the start`);
  assert.equal(n[2], 'startServer', `${what}: the start comes after both questions`);
  assertPair(n.slice(3), `${what}: after the start`);
  assertOnlyAllowed(chat, what);
}

// No start: exactly the two questions.
function assertNoStart(chat, what = '') {
  assertPair(names(chat), `${what}: only the two questions, no start`);
  assertOnlyAllowed(chat, what);
}

// ------------------------------------------------------------ the world and the run

const IDENTITY = (home) => path.join(copilotDir(home), 'identity.json');
const CONFIG = (home) => path.join(copilotDir(home), 'config.json');

// A home where Heyfleet is set up for Copilot (identity.json and config.json
// there), with no chat record unless a test writes one.
function world(t, { setUp = true } = {}) {
  const s = scratch(t, 'issue130-start-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  if (setUp) {
    fs.mkdirSync(copilotDir(home), { recursive: true });
    fs.writeFileSync(IDENTITY(home), '{"test":"not read"}\n');
    fs.writeFileSync(CONFIG(home), '{"v":1,"harness":"copilot"}\n');
  }
  return { s, home };
}

const MODULE_ENV = { COPILOT_EXTENSION_INITIALIZATION: 'module' };

// Runs one extension process on chat: runExtension with the app's ancestry,
// the mark `module`, home, and a line recorder, unless opts say otherwise.
// Returns the joined definition and call(args) for the tool's handler.
async function started(w, chat, opts = {}) {
  const { runExtension } = await loadStartTool();
  const configs = [];
  const lines = [];
  const join = async (config) => { configs.push(config); return chat.session; };
  const out = await runExtension({
    env: MODULE_ENV,
    join,
    home: w.home,
    ...lookups(appAncestry()),
    writeLine: (line) => { lines.push(line); },
    ...opts,
  });
  assert.equal(out, chat.session, 'runExtension resolves to the joined session');
  assert.equal(configs.length, 1, 'joined once');
  const definition = configs[0]?.tools?.definitions?.[0];
  assert.equal(typeof definition?.handler, 'function', 'the joined tool has a handler');
  let n = 0;
  const call = (args = {}) =>
    definition.handler(args, { sessionId: chat.sessionId, toolCallId: `call-${++n}`, toolName: TOOL.name, arguments: args });
  return { out, configs, definition, lines, call, join };
}

// Yields to the event loop n times: a step count, not a time.
async function turns(n = 50) {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
}

// The value of p, which must have settled within n turns of the event loop.
async function within(p, what, n = 50) {
  const NOT_YET = Symbol('not yet');
  let done = NOT_YET;
  p.then((v) => { done = { v }; }, (e) => { done = { e }; });
  await turns(n);
  assert.notEqual(done, NOT_YET, `${what}: answered within ${n} turns of the event loop`);
  if (done.e) throw done.e;
  return done.v;
}

// ============================================================ the declaration (tasks 1.1, first case)

test('the declaration: extension.json is exactly version 1, initialization module and the one tool heyfleet_start_tools, with no parameters and skipPermission, and no $schema, schemaVersion, commands or canvases', () => {
  const file = path.join(extensionDir, 'extension.json');
  const declared = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(declared, DECLARATION);
  for (const key of ['$schema', 'schemaVersion', 'commands', 'canvases']) {
    assert.equal(key in declared, false, `no ${key}`);
  }
});

test('the declaration: the extension registers at its join exactly the declared tool with a handler, and nothing else (no command, no tool server, no other tool); joining calls no control and writes no line', async (t) => {
  const w = world(t);
  const chat = fakeChat({ state: S.connected });
  const declared = JSON.parse(fs.readFileSync(path.join(extensionDir, 'extension.json'), 'utf8'));
  const run = await started(w, chat);
  const [config] = run.configs;
  assert.deepEqual(Object.keys(config), ['tools'], 'the join config holds only tools');
  assert.deepEqual(Object.keys(config.tools), ['definitions'], 'tools holds only definitions');
  assert.equal(config.tools.definitions.length, 1, 'one tool');
  const { handler, ...rest } = config.tools.definitions[0];
  assert.equal(typeof handler, 'function');
  assert.deepEqual(rest, declared.tools[0], 'the same name, description, parameters and skipPermission as extension.json');
  assert.deepEqual(rest, TOOL, 'and the same as the declaration given for it');
  assert.deepEqual(chat.calls, [], 'joining asks the chat nothing');
  assert.deepEqual(run.lines, [], 'and writes no line');
  // Contrast: a call does reach the chat.
  assert.equal(await run.call({}), CONNECTED);
  assertNoStart(chat, 'the call');
});

// ============================================================ the start mark (tasks 1.1, second case)

test('the start mark: without COPILOT_EXTENSION_INITIALIZATION=module, runExtension resolves to null, joins nothing and looks up nothing; with it, it joins', async (t) => {
  const w = world(t);
  const { runExtension } = await loadStartTool();
  for (const env of [{}, { COPILOT_EXTENSION_INITIALIZATION: '' }, { COPILOT_EXTENSION_INITIALIZATION: 'eager' }, { COPILOT_EXTENSION_INITIALIZATION: 'Module' }, { COPILOT_EXTENSION_INITIALIZATION: 'module ' }]) {
    const joined = [];
    const looked = [];
    const lines = [];
    const proc = untouchable();
    const out = await runExtension({
      env,
      join: async (config) => { joined.push(config); return fakeChat().session; },
      home: w.home,
      exists: (file) => { looked.push(file); return true; },
      pid: proc.pid, exeOf: proc.exeOf, parentOf: proc.parentOf,
      writeLine: (line) => { lines.push(line); },
    });
    const what = JSON.stringify(env);
    assert.equal(out, null, `${what}: resolves to null`);
    assert.deepEqual(joined, [], `${what}: no join`);
    assert.deepEqual(looked, [], `${what}: no file lookup`);
    assert.deepEqual(proc.calls, [], `${what}: no process lookup`);
    assert.deepEqual(lines, [], `${what}: no line`);
  }
  // Contrast: the mark module joins.
  const chat = fakeChat({ state: S.connected });
  const run = await started(w, chat, { env: { COPILOT_EXTENSION_INITIALIZATION: 'module' } });
  assert.equal(run.out, chat.session);
});

test('the start mark: extension.mjs run without the mark module ends at once with exit code 0, prints nothing to stdout and writes no file', async (t) => {
  const s = scratch(t, 'issue130-ext-');
  const home = path.join(s.dir, 'home');
  const cwd = path.join(s.dir, 'cwd');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(extensionDir, 'extension.mjs');
  assert.ok(fs.statSync(file).isFile(), 'extension.mjs is there');
  const before = snapshot(s.dir);
  const extBefore = snapshot(extensionDir);
  for (const mark of [undefined, '', 'eager', 'Module']) {
    const env = { HOME: home };
    if (mark !== undefined) env.COPILOT_EXTENSION_INITIALIZATION = mark;
    const child = spawn(process.execPath, [file], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const [code, signal] = await once(child, 'close');
    const what = mark === undefined ? 'unset' : JSON.stringify(mark);
    assert.equal(signal, null, `${what}: not killed`);
    assert.equal(code, 0, `${what}: exit code 0 (it never imports Copilot's SDK, which is not installed here); stderr: ${stderr}`);
    assert.equal(stdout, '', `${what}: nothing on stdout`);
  }
  assert.deepEqual(snapshot(s.dir), before, 'no file written in its home or folder');
  assert.deepEqual(snapshot(extensionDir), extBefore, 'nothing written beside it');
});

// ============================================================ off (tasks 1.1, case "off")

// Calls the tool once in a down chat (where an on extension would start) and
// checks the off answer, no control of the chat, no line, nothing written.
async function assertOff(w, opts, what, { chatOpts = {}, args = {} } = {}) {
  const chat = fakeChat({ state: DOWN, afterStart: S.connected, ...chatOpts });
  const before = snapshot(w.home);
  const run = await started(w, chat, opts);
  assert.equal(await run.call(args), OFF, `${what}: the off answer`);
  assert.deepEqual(chat.calls, [], `${what}: no control of the chat called`);
  assert.deepEqual(run.lines, [], `${what}: no line`);
  assert.deepEqual(snapshot(w.home), before, `${what}: no folder made, nothing written, no store opened`);
}

// The contrast: the same down chat, on, gets its one start.
async function assertStarts(w, opts, what, { chatOpts = {} } = {}) {
  const chat = fakeChat({ state: DOWN, afterStart: S.connected, ...chatOpts });
  const before = snapshot(w.home);
  const run = await started(w, chat, opts);
  assert.equal(await run.call({}), STARTED_CONNECTED, `${what}: on, it asks for the start`);
  assertOneStart(chat, what);
  assert.deepEqual(run.lines, [lineFor(chat.sessionId, L_CONNECTED)], `${what}: its line`);
  assert.deepEqual(snapshot(w.home), before, `${what}: nothing written, also when on`);
}

test('off: an ORCA_ variable that is not a launch variable (set, or empty) gives the off answer and touches nothing; the computer-use launch variables stay on', async (t) => {
  const w = world(t);
  await assertOff(w, { env: { ...MODULE_ENV, ORCA_PANE_KEY: 'pane-1' } }, 'ORCA_PANE_KEY set');
  await assertOff(w, { env: { ...MODULE_ENV, ORCA_PANE_KEY: '' } }, 'ORCA_PANE_KEY empty');
  await assertOff(w, { env: { ...MODULE_ENV, ORCA_SOMETHING_NEW: '1' } }, 'an unknown ORCA_ variable');
  await assertStarts(w, { env: { ...MODULE_ENV, ORCA_COMPUTER_USE: '1', ORCA_APP_VERSION: '1.4.330', ORCA_USER_DATA_PATH: '/x', ORCA_WSL_HOSTS_GATE_STATE: 'x' } }, 'launch variables only');
  await assertStarts(w, { env: { ...MODULE_ENV } }, 'no ORCA_ variable');
});

test('off: the copilot command line, an ancestry that cannot be read, or a runtime whose parent is not the app gives the off answer; the app\'s ancestry is on', async (t) => {
  const w = world(t);
  await assertOff(w, lookups(cliAncestry()), 'the copilot command line');
  await assertOff(w, lookups(procTable({ 600: [SHELL, 500] }, 600)), 'an ancestry that ends in a process it cannot read');
  const throwing = untouchable();
  await assertOff(w, { pid: throwing.pid, exeOf: throwing.exeOf, parentOf: throwing.parentOf }, 'lookups that throw');
  await assertOff(w, lookups(appAncestry({ parentExe: '/Applications/Other.app/Contents/MacOS/github' })), 'a runtime under another app');
  await assertOff(w, lookups(procTable({ 600: [SHELL, 500], 500: [RUNTIME, 400] }, 600)), 'a runtime whose parent cannot be read');
  await assertStarts(w, lookups(appAncestry()), 'the app\'s ancestry');
});

test('off: Heyfleet not set up (identity.json absent, config.json absent, both absent, or the lookup refused) gives the off answer, makes no folder and writes nothing', async (t) => {
  const noIdentity = world(t);
  fs.rmSync(IDENTITY(noIdentity.home));
  await assertOff(noIdentity, {}, 'identity.json absent');

  const noConfig = world(t);
  fs.rmSync(CONFIG(noConfig.home));
  await assertOff(noConfig, {}, 'config.json absent');

  const bare = world(t, { setUp: false });
  await assertOff(bare, {}, 'nothing set up');
  assert.equal(fs.existsSync(path.join(bare.home, '.heyfleet')), false, 'no .heyfleet folder made');

  const refused = world(t);
  await assertOff(refused, { exists: () => { throw new Error('EACCES'); } }, 'the lookup refused');
  await assertOff(refused, { exists: (file) => { if (file === CONFIG(refused.home)) throw new Error('EACCES'); return true; } }, 'the lookup of config.json refused');
  await assertOff(refused, { exists: (file) => file !== IDENTITY(refused.home) }, 'the injected lookup says identity.json is not there');

  // Contrast: both files there.
  await assertStarts(world(t), {}, 'set up');
});

test('off: setup is looked at on each call: a call before config.json is there is off, the next one after it is written starts', async (t) => {
  const w = world(t);
  fs.rmSync(CONFIG(w.home));
  const chat = fakeChat({ state: DOWN, afterStart: S.connected });
  const run = await started(w, chat);
  assert.equal(await run.call({}), OFF, 'not set up yet');
  assert.deepEqual(chat.calls, []);
  fs.writeFileSync(CONFIG(w.home), '{"v":1,"harness":"copilot"}\n');
  assert.equal(await run.call({}), STARTED_CONNECTED, 'set up now: it starts');
  assertOneStart(chat, 'the second call');
});

test('on: setup is checked by presence only, through the injected lookup, for both files; files that cannot be read still count as set up', async (t) => {
  // The injected lookup decides: no files on disk, yet it says both are there.
  const bare = world(t, { setUp: false });
  const looked = [];
  await assertStarts(bare, { exists: (file) => { looked.push(file); return true; } }, 'the lookup says both are there');
  assert.ok(looked.includes(IDENTITY(bare.home)), `identity.json was looked up: ${JSON.stringify(looked)}`);
  assert.ok(looked.includes(CONFIG(bare.home)), `config.json was looked up: ${JSON.stringify(looked)}`);
  assert.equal(fs.existsSync(path.join(bare.home, '.heyfleet')), false, 'nothing created');

  // Reading neither: files that this user cannot read are still "there".
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const w = world(t);
    fs.chmodSync(IDENTITY(w.home), 0o000);
    fs.chmodSync(CONFIG(w.home), 0o000);
    try {
      // Not assertStarts: its snapshot reads the files, which this case forbids.
      const chat = fakeChat({ state: DOWN, afterStart: S.connected });
      const run = await started(w, chat);
      assert.equal(await run.call({}), STARTED_CONNECTED, 'unreadable identity.json and config.json: still set up, it starts');
      assertOneStart(chat, 'unreadable files');
      assert.deepEqual(fs.readdirSync(copilotDir(w.home)).sort(), ['config.json', 'identity.json'], 'nothing created beside them');
    } finally {
      fs.chmodSync(IDENTITY(w.home), 0o600);
      fs.chmodSync(CONFIG(w.home), 0o600);
    }
  }
});

test('off: the chat\'s record names another client (github/cli) or one in a form the check cannot read; on: the app\'s client, no record, or a record whose read is refused', async (t) => {
  {
    const w = world(t);
    workspace(w.home, CHAT_1, 'github/cli');
    await assertOff(w, {}, 'client_name github/cli');
  }
  {
    const w = world(t);
    workspace(w.home, CHAT_1, 'someone/else');
    await assertOff(w, {}, 'another client');
  }
  for (const [label, form] of UNREAD_FORMS.slice(0, 3)) {
    const w = world(t);
    workspace(w.home, CHAT_1, null, { raw: form('github/autopilot') });
    await assertOff(w, {}, `a form the check cannot read: ${label}`);
  }
  {
    const w = world(t);
    workspace(w.home, CHAT_1, 'github/autopilot');
    await assertStarts(w, {}, 'client_name github/autopilot');
  }
  await assertStarts(world(t), {}, 'no record of the chat');
  {
    const w = world(t);
    fs.mkdirSync(path.join(sessionStateDir(w.home, CHAT_1), 'workspace.yaml'), { recursive: true });
    await assertStarts(w, {}, 'the record\'s read refused (workspace.yaml is a folder)');
  }
  {
    // Another chat's record changes nothing.
    const w = world(t);
    workspace(w.home, CHAT_2, 'github/cli');
    await assertStarts(w, {}, 'only another chat names github/cli');
  }
});

test('off: nothing of Heyfleet\'s store is opened, and an existing store is left as it was, whether off or on', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(copilotDir(w.home), 'store.db'), 'not a database: opening it would show');
  await assertOff(w, { env: { ...MODULE_ENV, ORCA_PANE_KEY: 'x' } }, 'off, with a store');
  await assertStarts(w, {}, 'on, with a store');
});

// ============================================================ one start, by name, in the down state (tasks 1.1)

test('down (a confirmed entry failed, not configured or with no state, and not running): one start by name, then the answer by the fresh answers and its line', async (t) => {
  const w = world(t);
  const downs = [['failed', S.failed], ['failed, toolsLoaded false', S.failedNoTools], ['not configured', S.notConfigured], ['no state', S.noState]];
  const after = [
    ['connected', S.connected, STARTED_CONNECTED, L_CONNECTED],
    ['connected, toolsLoaded absent', S.connectedNoFlag, STARTED_CONNECTED, L_CONNECTED],
    ['pending', S.loadingPending, STARTED_STARTING, L_STARTING],
    ['connected, tools not yet loaded', S.loadingTools, STARTED_STARTING, L_STARTING],
    ['still failed', S.failed, STARTED_DOWN, L_DOWN],
    ['not configured', S.notConfigured, STARTED_DOWN, L_DOWN],
    ['no state', S.noState, STARTED_DOWN, L_DOWN],
  ];
  for (const [downLabel, down] of downs) {
    for (const [afterLabel, afterStart, answer, outcome] of after) {
      const what = `${downLabel}, then ${afterLabel}`;
      const chat = fakeChat({ state: down, afterStart });
      const run = await started(w, chat);
      assert.equal(await run.call({}), answer, what);
      assertOneStart(chat, what);
      assert.deepEqual(run.lines, [lineFor(CHAT_1, outcome)], `${what}: one line`);
    }
  }
});

test('down, then fresh answers that disagree, cannot be confirmed or cannot be read: started, not confirmed, and the line says not confirmed', async (t) => {
  const w = world(t);
  const after = [
    ['connected and not running', state(false, hf('connected', true))],
    ['pending and running', state(true, hf('pending', false))],
    ['failed and running', state(true, hf('failed'))],
    ['not configured and running', state(true, hf('not_configured'))],
    ['no state and running', state(true, hf(undefined))],
    ['not listed', S.notListed],
    ['listed twice', state(false, hf('failed'), hf('failed'))],
    ['another source', state(true, hf('connected', true, { source: 'user' }))],
    ['turned off', state(false, hf('disabled'))],
    ['enabled false', state(false, hf('failed', undefined, { enabled: false }))],
    ['waiting for a sign-in', state(false, hf('needs-auth'))],
    ['stopped', state(false, hf('stopped'))],
    ['the list question rejects', { running: { running: true }, list: () => Promise.reject(new Error('SECRET-ERROR-TEXT')) }],
    ['the running question throws', { running: () => { throw new Error('SECRET-ERROR-TEXT'); }, list: S.connected.list }],
    ['the running answer has no boolean', { running: { running: 'yes' }, list: S.connected.list }],
    ['the list answer is not a list', { running: { running: true }, list: { servers: 'heyfleet' } }],
  ];
  for (const [label, afterStart] of after) {
    const chat = fakeChat({ state: DOWN, afterStart });
    const run = await started(w, chat);
    const answer = await run.call({});
    assert.equal(answer, STARTED_UNCONFIRMED, label);
    assert.equal(startsOf(chat).length, 1, `${label}: one start`);
    assertOnlyAllowed(chat, label);
    assert.deepEqual(run.lines, [lineFor(CHAT_1, L_UNCONFIRMED)], `${label}: the line says not confirmed`);
    assert.ok(!answer.includes('SECRET') && !run.lines[0].includes('SECRET'), `${label}: no server detail or error text`);
  }
});

test('a start that is refused or throws counts as asked: started, not confirmed, also when the fresh answers say connected; no error text in the answer or the line', async (t) => {
  const w = world(t);
  for (const start of ['reject', 'throw']) {
    const chat = fakeChat({ state: DOWN, afterStart: S.connected, start });
    const run = await started(w, chat);
    const answer = await run.call({});
    assert.equal(answer, STARTED_UNCONFIRMED, start);
    assert.equal(startsOf(chat).length, 1, `${start}: one start`);
    assertOnlyAllowed(chat, start);
    assert.deepEqual(run.lines, [lineFor(CHAT_1, L_UNCONFIRMED)], `${start}: the line`);
    assert.ok(!answer.includes('SECRET') && !run.lines.join('\n').includes('SECRET'), `${start}: no error text`);
    // It counts as asked: the next call in the down state asks no more.
    chat.state = DOWN;
    assert.equal(await run.call({}), ASKED_BEFORE, `${start}: the next call`);
    assert.equal(startsOf(chat).length, 1, `${start}: still one start`);
    assert.equal(run.lines.length, 1, `${start}: still one line`);
  }
});

test('the second pair of questions comes only after the start\'s promise settles', async (t) => {
  const w = world(t);
  const chat = fakeChat({ state: DOWN, afterStart: S.connected, hold: ['startServer'] });
  const run = await started(w, chat);
  const answer = run.call({});
  await chat.until((calls) => calls.some((c) => c[0] === 'startServer'));
  await turns();
  assert.equal(names(chat).length, 3, `the two questions and the start, then it waits: ${JSON.stringify(names(chat))}`);
  assertPair(names(chat).slice(0, 2), 'before the start');
  assert.deepEqual(run.lines, [], 'no line before the start has settled');
  assert.equal(chat.release(), 1, 'the start settles');
  assert.equal(await within(answer, 'the call'), STARTED_CONNECTED);
  assertOneStart(chat, 'after it settles');
  assert.deepEqual(run.lines, [lineFor(CHAT_1, L_CONNECTED)]);
});

test('the plugin\'s name: by default heyfleet from plugin.json; with pluginName given, the entry must come from that plugin', async (t) => {
  const w = world(t);
  {
    const chat = fakeChat({ state: state(false, hf('failed', undefined, { sourcePlugin: 'heyfleet-test' })), afterStart: state(true, hf('connected', true, { sourcePlugin: 'heyfleet-test' })) });
    const run = await started(w, chat, { pluginName: 'heyfleet-test' });
    assert.equal(await run.call({}), STARTED_CONNECTED, 'pluginName heyfleet-test, entry from heyfleet-test');
    assertOneStart(chat, 'pluginName given');
  }
  {
    const chat = fakeChat({ state: DOWN, afterStart: S.connected });
    const run = await started(w, chat, { pluginName: 'heyfleet-test' });
    assert.equal(await run.call({}), notConfirmed('listed from another source'), 'pluginName heyfleet-test, entry from heyfleet');
    assertNoStart(chat, 'another plugin');
    assert.deepEqual(run.lines, []);
  }
  {
    // No pluginName: the default from plugin.json (heyfleet) does not match heyfleet-test.
    const chat = fakeChat({ state: state(false, hf('failed', undefined, { sourcePlugin: 'heyfleet-test' })) });
    const run = await started(w, chat);
    assert.equal(await run.call({}), notConfirmed('listed from another source'), 'default name, entry from heyfleet-test');
    assertNoStart(chat, 'default name');
  }
});

// ============================================================ no start: the healthy and the unconfirmed states (tasks 1.1)

test('connected: a confirmed entry reported connected that runs, with its tools loaded or no tools flag, answers connected and starts nothing; never says that the tools work', async (t) => {
  const w = world(t);
  for (const [label, st] of [['toolsLoaded true', S.connected], ['toolsLoaded absent', S.connectedNoFlag]]) {
    const chat = fakeChat({ state: st });
    const run = await started(w, chat);
    const answer = await run.call({});
    assert.equal(answer, CONNECTED, label);
    assert.doesNotMatch(answer, /\btools? (?:work|are working)\b/i, `${label}: does not say the tools work`);
    assertNoStart(chat, label);
    assert.deepEqual(run.lines, [], `${label}: no line without a start`);
  }
});

test('loading: pending and not running, or connected, running and toolsLoaded false, answers starting and starts nothing', async (t) => {
  const w = world(t);
  for (const [label, st] of [['pending, not running', S.loadingPending], ['pending, no toolsLoaded', state(false, hf('pending'))], ['connected, running, toolsLoaded false', S.loadingTools]]) {
    const chat = fakeChat({ state: st });
    const run = await started(w, chat);
    assert.equal(await run.call({}), STARTING, label);
    assertNoStart(chat, label);
    assert.deepEqual(run.lines, [], `${label}: no line`);
  }
});

test('answers that disagree: connected and not running, pending and running, failed, not configured or no state and running: not confirmed (answers disagree), no start', async (t) => {
  const w = world(t);
  const cases = [
    ['connected and not running', state(false, hf('connected', true))],
    ['connected, tools not loaded, and not running', state(false, hf('connected', false))],
    ['pending and running', state(true, hf('pending', false))],
    ['failed and running', state(true, hf('failed'))],
    ['not configured and running', state(true, hf('not_configured'))],
    ['no state and running', state(true, hf(undefined))],
  ];
  for (const [label, st] of cases) {
    const chat = fakeChat({ state: st, afterStart: S.connected });
    const run = await started(w, chat);
    assert.equal(await run.call({}), notConfirmed('answers disagree'), label);
    assertNoStart(chat, label);
    assert.deepEqual(run.lines, [], `${label}: no line`);
  }
});

test('an entry that is not confirmed is never connected or starting: not listed, listed more than once, from another source or plugin, with its reason, and no start', async (t) => {
  const w = world(t);
  const cases = [
    ['no servers at all', { running: { running: false }, list: { servers: [] } }, 'not listed'],
    ['only other servers', S.notListed, 'not listed'],
    ['a near name, Heyfleet', state(false, hf('failed', undefined, { name: 'Heyfleet' })), 'not listed'],
    ['a near name, heyfleet-dev', state(false, hf('failed', undefined, { name: 'heyfleet-dev' })), 'not listed'],
    ['two entries, both down', state(false, hf('failed'), hf('failed')), 'listed more than once'],
    ['two entries, one connected', state(true, hf('connected', true), hf('failed', undefined, { source: 'user', sourcePlugin: undefined })), 'listed more than once'],
  ];
  for (const source of ['user', 'workspace', 'builtin', 'managed', 'account']) {
    cases.push([`source ${source}, down`, state(false, hf('failed', undefined, { source })), 'listed from another source']);
    cases.push([`source ${source}, connected`, state(true, hf('connected', true, { source })), 'listed from another source']);
  }
  cases.push(['another plugin, down', state(false, hf('failed', undefined, { sourcePlugin: 'other-plugin' })), 'listed from another source']);
  cases.push(['another plugin, connected', state(true, hf('connected', true, { sourcePlugin: 'other-plugin' })), 'listed from another source']);
  cases.push(['another plugin, loading', state(false, hf('pending', false, { sourcePlugin: 'other-plugin' })), 'listed from another source']);
  {
    const noPlugin = hf('failed');
    delete noPlugin.sourcePlugin;
    cases.push(['source plugin with no sourcePlugin', state(false, noPlugin), 'listed from another source']);
  }
  for (const [label, st, reason] of cases) {
    const chat = fakeChat({ state: st, afterStart: S.connected });
    const run = await started(w, chat);
    const answer = await run.call({});
    assert.equal(answer, notConfirmed(reason), label);
    assert.notEqual(answer, CONNECTED, label);
    assert.notEqual(answer, STARTING, label);
    assertNoStart(chat, label);
    assert.deepEqual(run.lines, [], `${label}: no line`);
  }
});

test('turned off, waiting for a sign-in, or stopped: no start, with the reason, whether or not Copilot says it runs', async (t) => {
  const w = world(t);
  const cases = [
    ['enabled false, failed', state(false, hf('failed', undefined, { enabled: false })), 'turned off'],
    ['enabled false, no state', state(false, hf(undefined, undefined, { enabled: false })), 'turned off'],
    ['enabled false, connected', state(true, hf('connected', true, { enabled: false })), 'turned off'],
    ['disabled, not running', state(false, hf('disabled')), 'turned off'],
    ['disabled, running', state(true, hf('disabled')), 'turned off'],
    ['needs-auth, not running', state(false, hf('needs-auth')), 'waiting for a sign-in'],
    ['needs-auth, running', state(true, hf('needs-auth')), 'waiting for a sign-in'],
    ['stopped, not running', state(false, hf('stopped')), 'stopped'],
    ['stopped, running', state(true, hf('stopped')), 'stopped'],
  ];
  for (const [label, st, reason] of cases) {
    const chat = fakeChat({ state: st, afterStart: S.connected });
    const run = await started(w, chat);
    assert.equal(await run.call({}), notConfirmed(reason), label);
    assertNoStart(chat, label);
    assert.deepEqual(run.lines, [], `${label}: no line`);
  }
});

test('an answer that cannot be read, or a question that throws or rejects before the start: not confirmed (no answer), no start, no error text', async (t) => {
  const w = world(t);
  const list = S.failed.list;
  const running = S.failed.running;
  const bad = (entry) => ({ running, list: { servers: [OTHER_SERVERS[0], entry] } });
  const cases = [
    ['list answer null', { running, list: null }],
    ['list answer a string', { running, list: 'heyfleet' }],
    ['list answer an array', { running, list: [hf('failed')] }],
    ['list answer with no servers', { running, list: {} }],
    ['servers not an array', { running, list: { servers: { heyfleet: hf('failed') } } }],
    ['enabled not a boolean', bad(hf('failed', undefined, { enabled: 'true' }))],
    ['enabled missing', bad((() => { const e = hf('failed'); delete e.enabled; return e; })())],
    ['source missing', bad((() => { const e = hf('failed'); delete e.source; return e; })())],
    ['source not a string', bad(hf('failed', undefined, { source: 1 }))],
    ['live not an object', bad(hf(undefined, undefined, { live: 'failed' }))],
    ['a status not in the list', bad(hf('running'))],
    ['a status in another case', bad(hf('FAILED'))],
    ['running answer empty', { running: {}, list }],
    ['running answer not a boolean', { running: { running: 'false' }, list }],
    ['running answer null', { running: null, list }],
    ['running answer a bare boolean', { running: false, list }],
    ['isServerRunning rejects', { running: () => Promise.reject(new Error('SECRET-ERROR-TEXT')), list }],
    ['isServerRunning throws', { running: () => { throw new Error('SECRET-ERROR-TEXT'); }, list }],
    ['listConfigured rejects', { running, list: () => Promise.reject(new Error('SECRET-ERROR-TEXT')) }],
    ['listConfigured throws', { running, list: () => { throw new Error('SECRET-ERROR-TEXT'); } }],
  ];
  for (const [label, st] of cases) {
    const chat = fakeChat({ state: st, afterStart: S.connected });
    const run = await started(w, chat);
    const answer = await run.call({});
    assert.equal(answer, notConfirmed('no answer'), label);
    assert.deepEqual(startsOf(chat), [], `${label}: no start`);
    assertOnlyAllowed(chat, label);
    assert.deepEqual(run.lines, [], `${label}: no line`);
  }
  // Contrast, the same fake: readable answers in the down state start.
  const chat = fakeChat({ state: { running, list }, afterStart: S.connected });
  const run = await started(w, chat);
  assert.equal(await run.call({}), STARTED_CONNECTED, 'readable: the start');
});

// ============================================================ input (tasks 1.1)

test('input: a call with another chat\'s id, another server\'s name, a configuration or junk acts exactly as a call with none', async (t) => {
  const w = world(t);
  const baseline = fakeChat({ state: DOWN, afterStart: S.connected });
  const base = await started(w, baseline);
  assert.equal(await base.call({}), STARTED_CONNECTED, 'no input');
  const inputs = [
    { sessionId: CHAT_2 },
    { chat: CHAT_2, chatId: CHAT_2 },
    { serverName: 'github' },
    { serverName: 'SECRET-INPUT-SERVER', config: { command: '/bin/sh', args: ['-c', 'SECRET-INPUT-COMMAND'] } },
    { config: { type: 'stdio', command: 'node', args: ['evil.js'] } },
    { reload: true, restart: true, target: 'all' },
    'SECRET-INPUT-STRING',
    null,
    [1, 2, 3],
    42,
  ];
  for (const args of inputs) {
    const what = JSON.stringify(args);
    const chat = fakeChat({ state: DOWN, afterStart: S.connected });
    const run = await started(w, chat);
    const answer = await run.call(args);
    assert.equal(answer, STARTED_CONNECTED, `${what}: the same answer`);
    assert.deepEqual(chat.calls, baseline.calls, `${what}: the same calls, on heyfleet only`);
    assert.deepEqual(run.lines, base.lines, `${what}: the same line, with its own chat's id`);
    assert.ok(!answer.includes('SECRET') && !run.lines.join('\n').includes('SECRET'), `${what}: no input in the answer or the line`);
  }
});

test('input: another chat\'s id in the input does not move the chat check: its own chat\'s record decides', async (t) => {
  const w = world(t);
  workspace(w.home, CHAT_1, 'github/cli');
  workspace(w.home, CHAT_2, 'github/autopilot');
  await assertOff(w, {}, 'own record github/cli, input names CHAT_2', { args: { sessionId: CHAT_2 } });
  // Contrast: the joined chat is CHAT_2, whose record is the app's.
  await assertStarts(w, {}, 'joined CHAT_2', { chatOpts: { sessionId: CHAT_2 } });
});

// ============================================================ one start per process (tasks 1.1)

test('one start per process: after a start that ended in any way, a later call in the down state gets asked-before and no start', async (t) => {
  const w = world(t);
  const firsts = [
    ['a start that was answered and still down', { start: 'resolve', afterStart: DOWN }, STARTED_DOWN],
    ['a start that was refused', { start: 'reject', afterStart: DOWN }, STARTED_UNCONFIRMED],
    ['a start that threw', { start: 'throw', afterStart: DOWN }, STARTED_UNCONFIRMED],
    ['a start whose fresh answers did not come', { start: 'resolve', afterStart: { running: () => Promise.reject(new Error('gone')), list: () => Promise.reject(new Error('gone')) } }, STARTED_UNCONFIRMED],
  ];
  for (const [label, opts, firstAnswer] of firsts) {
    const chat = fakeChat({ state: DOWN, ...opts });
    const run = await started(w, chat);
    assert.equal(await run.call({}), firstAnswer, `${label}: the first call`);
    chat.state = DOWN;
    const before = chat.calls.length;
    assert.equal(await run.call({}), ASKED_BEFORE, `${label}: the second call`);
    assertPair(names(chat).slice(before), `${label}: the second call asks the two questions afresh`);
    assert.equal(await run.call({}), ASKED_BEFORE, `${label}: a third call`);
    assert.equal(startsOf(chat).length, 1, `${label}: one start only`);
    assertOnlyAllowed(chat, label);
    assert.equal(run.lines.length, 1, `${label}: one line only`);
  }
});

test('one start per process: after its start, a later call in any other state gets the same answer as a first call would', async (t) => {
  const w = world(t);
  const later = [
    ['connected', S.connected, CONNECTED],
    ['pending', S.loadingPending, STARTING],
    ['connected, tools not loaded', S.loadingTools, STARTING],
    ['not listed', S.notListed, notConfirmed('not listed')],
    ['turned off', state(false, hf('failed', undefined, { enabled: false })), notConfirmed('turned off')],
    ['two entries', state(false, hf('failed'), hf('failed')), notConfirmed('listed more than once')],
    ['another source', state(false, hf('failed', undefined, { source: 'user' })), notConfirmed('listed from another source')],
    ['answers disagree', state(true, hf('failed')), notConfirmed('answers disagree')],
    ['waiting for a sign-in', state(false, hf('needs-auth')), notConfirmed('waiting for a sign-in')],
    ['stopped', state(false, hf('stopped')), notConfirmed('stopped')],
    ['no answer', { running: {}, list: S.failed.list }, notConfirmed('no answer')],
  ];
  for (const [label, st, answer] of later) {
    const chat = fakeChat({ state: DOWN, afterStart: DOWN });
    const run = await started(w, chat);
    assert.equal(await run.call({}), STARTED_DOWN, `${label}: set-up, the first call starts`);
    chat.state = st;
    assert.equal(await run.call({}), answer, `${label}: the later call`);
    assert.equal(startsOf(chat).length, 1, `${label}: no second start`);
    assertOnlyAllowed(chat, label);
    assert.equal(run.lines.length, 1, `${label}: no second line`);
  }
});

test('one start per process: a call that asked for no start (no answer) does not use it up; the next call in the down state starts', async (t) => {
  const w = world(t);
  const chat = fakeChat({ state: { running: () => Promise.reject(new Error('busy')), list: S.failed.list }, afterStart: S.connected });
  const run = await started(w, chat);
  assert.equal(await run.call({}), notConfirmed('no answer'), 'the first call');
  assert.deepEqual(startsOf(chat), []);
  chat.state = DOWN;
  assert.equal(await run.call({}), STARTED_CONNECTED, 'the second call starts');
  assert.equal(startsOf(chat).length, 1);
  assert.deepEqual(run.lines, [lineFor(CHAT_1, L_CONNECTED)]);
});

test('one start per process: a new process (a new runExtension) starts with its own, while the old one still says asked-before', async (t) => {
  const w = world(t);
  const chat = fakeChat({ state: DOWN, afterStart: DOWN });
  const first = await started(w, chat);
  assert.equal(await first.call({}), STARTED_DOWN, 'the first process starts');
  const second = await started(w, chat);
  assert.equal(await second.call({}), STARTED_DOWN, 'a new process may ask once more');
  assert.equal(startsOf(chat).length, 2, 'one start each');
  assert.equal(await first.call({}), ASKED_BEFORE, 'the first process asks no more');
  assert.equal(await second.call({}), ASKED_BEFORE, 'nor the second');
  assert.equal(startsOf(chat).length, 2);
  assertOnlyAllowed(chat);
  assert.deepEqual(first.lines, [lineFor(CHAT_1, L_DOWN)]);
  assert.deepEqual(second.lines, [lineFor(CHAT_1, L_DOWN)]);
});

// ============================================================ two calls at once, and the shutdown (tasks 1.1)

test('two calls at once: one at a time; the second waits for the first and is answered after it by fresh answers, never with a second start', async (t) => {
  const w = world(t);
  for (const [label, afterStart, answers] of [
    ['connected after the start', S.connected, [STARTED_CONNECTED, CONNECTED]],
    ['still down after the start', DOWN, [STARTED_DOWN, ASKED_BEFORE]],
  ]) {
    const chat = fakeChat({ state: DOWN, afterStart, hold: ['startServer'] });
    const run = await started(w, chat);
    const order = [];
    const one = run.call({}).then((a) => { order.push('first'); return a; });
    const two = run.call({}).then((a) => { order.push('second'); return a; });
    await chat.until((calls) => calls.some((c) => c[0] === 'startServer'));
    await turns();
    assert.equal(names(chat).length, 3, `${label}: while the first call is out, the second asks nothing: ${JSON.stringify(names(chat))}`);
    assert.deepEqual(order, [], `${label}: neither is answered yet`);
    chat.release();
    assert.deepEqual([await within(one, `${label}: the first call`), await within(two, `${label}: the second call`)], answers, label);
    assert.deepEqual(order, ['first', 'second'], `${label}: the second after the first`);
    const n = names(chat);
    assert.equal(n.length, 7, `${label}: two questions, the start, two questions, then two fresh questions for the second call: ${JSON.stringify(n)}`);
    assertPair(n.slice(5), `${label}: the second call's own questions`);
    assert.equal(startsOf(chat).length, 1, `${label}: never two starts`);
    assertOnlyAllowed(chat, label);
    assert.equal(run.lines.length, 1, `${label}: one line`);
  }
});

test('shutdown while one call\'s start is out and another waits: both answered at once (started, not confirmed; the chat is closing), no control called after the report, and nothing more when the start settles later', async (t) => {
  const w = world(t);
  const chat = fakeChat({ state: DOWN, afterStart: S.connected, hold: ['startServer'] });
  const run = await started(w, chat);
  const settled = [];
  const one = run.call({});
  const two = run.call({});
  one.then(() => settled.push('first'), () => settled.push('first threw'));
  two.then(() => settled.push('second'), () => settled.push('second threw'));
  await chat.until((calls) => calls.some((c) => c[0] === 'startServer'));
  await turns();
  // Another event is not a shutdown.
  chat.emit({ type: 'session.idle', data: {} });
  await turns();
  assert.equal(names(chat).length, 3, 'set-up: the start is out');
  assert.deepEqual(settled, [], 'another event answers nothing');
  chat.shutdown();
  const calledAtReport = chat.calls.length;
  assert.equal(await within(one, 'the call whose start was asked'), STARTED_UNCONFIRMED);
  assert.equal(await within(two, 'the waiting call'), notConfirmed('the chat is closing'));
  assert.deepEqual(run.lines, [lineFor(CHAT_1, L_UNCONFIRMED)], 'one line, not confirmed');
  // The start's answer comes after the report: nothing more happens.
  assert.equal(chat.release(), 1, 'the start settles now');
  await turns();
  assert.equal(chat.calls.length, calledAtReport, `no control called after the report: ${JSON.stringify(names(chat))}`);
  assert.deepEqual(run.lines, [lineFor(CHAT_1, L_UNCONFIRMED)], 'no second line');
  assert.deepEqual([...settled].sort(), ['first', 'second'], 'each answered once, no second answer');
  // A call after the report asks the chat nothing.
  assert.equal(await within(run.call({}), 'a call after the report'), notConfirmed('the chat is closing'));
  assert.equal(chat.calls.length, calledAtReport, 'still no control called');
  assertOnlyAllowed(chat, 'shutdown');
});

test('shutdown while a call\'s questions are out, before any start: the chat is closing at once, and the answers that come later start nothing', async (t) => {
  const w = world(t);
  const chat = fakeChat({ state: DOWN, afterStart: S.connected, hold: ['isServerRunning', 'listConfigured'] });
  const run = await started(w, chat);
  const one = run.call({});
  await chat.until((calls) => calls.length >= 1);
  await turns();
  const calledAtReport = chat.calls.length;
  assert.ok(calledAtReport >= 1 && calledAtReport <= 2, `set-up: a question is out: ${JSON.stringify(names(chat))}`);
  chat.shutdown();
  assert.equal(await within(one, 'the call'), notConfirmed('the chat is closing'));
  // The down answers arrive after the report.
  chat.release();
  await turns();
  chat.release();
  await turns();
  assert.equal(chat.calls.length, calledAtReport, `no control called after the report: ${JSON.stringify(names(chat))}`);
  assert.deepEqual(startsOf(chat), [], 'no start');
  assert.deepEqual(run.lines, [], 'no line');
  // Contrast, the same fake with no shutdown: the held answers lead to the start.
  const other = fakeChat({ state: DOWN, afterStart: S.connected, hold: ['isServerRunning', 'listConfigured'] });
  const run2 = await started(w, other);
  const answer = run2.call({});
  // Settle each held question as it comes (a bounded number of rounds), until the start is asked.
  for (let round = 0; round < 10 && !other.calls.some((c) => c[0] === 'startServer'); round++) {
    other.release();
    await turns(5);
  }
  assert.equal(startsOf(other).length, 1, `no shutdown: the held answers led to the start: ${JSON.stringify(names(other))}`);
  other.hold.clear();
  other.release();
  assert.equal(await within(answer, 'no shutdown'), STARTED_CONNECTED, 'no shutdown: the start');
});

// ============================================================ the line (tasks 1.1)

test('the line: one per start, with the chat\'s id and its outcome; none without a start; a line that cannot be written changes nothing', async (t) => {
  const w = world(t);
  {
    const chat = fakeChat({ state: DOWN, afterStart: S.connected, sessionId: CHAT_2 });
    const run = await started(w, chat);
    assert.equal(await run.call({}), STARTED_CONNECTED);
    assert.deepEqual(run.lines, [lineFor(CHAT_2, L_CONNECTED)], 'the joined chat\'s id');
    assert.ok(!run.lines[0].endsWith('\n'), 'given without a newline');
    chat.state = S.connected;
    assert.equal(await run.call({}), CONNECTED);
    assert.equal(run.lines.length, 1, 'no line without a start');
  }
  {
    const tried = [];
    const chat = fakeChat({ state: DOWN, afterStart: S.connected });
    const run = await started(w, chat, { writeLine: (line) => { tried.push(line); throw new Error('EPIPE'); } });
    assert.equal(await run.call({}), STARTED_CONNECTED, 'the same answer when the line cannot be written');
    assert.deepEqual(tried, [lineFor(CHAT_1, L_CONNECTED)], 'it tried the line once');
    assertOneStart(chat, 'a line that throws');
    chat.state = DOWN;
    assert.equal(await run.call({}), ASKED_BEFORE, 'the process goes on as before');
    chat.state = S.connected;
    assert.equal(await run.call({}), CONNECTED);
    assert.equal(startsOf(chat).length, 1);
  }
});

// ============================================================ review of 2026-12-28, finding 1: incomplete server data stops the attempt
//
// Spec (delta) "Answers that disagree or cannot be read" and the list of
// reasons (`no answer`); design.md "A call", step 6: an answer that is not a
// list or misses a field is `no answer`. Every entry must be an object with a
// string name, also beside a valid heyfleet entry; heyfleet's live, when
// there, is an object with a status from the list; its toolsLoaded, when
// there, a real boolean.

const NO_NAME = { enabled: true, source: 'user', live: { status: 'connected', toolsLoaded: true } };
// Malformed answers, each [label, state], that must never be read as a state.
const MALFORMED = [
  ['a valid failed heyfleet entry and an entry missing its name', { running: { running: false }, list: { servers: [hf('failed'), NO_NAME] } }],
  ['an entry missing its name before a valid failed heyfleet entry', { running: { running: false }, list: { servers: [NO_NAME, hf('failed')] } }],
  ['an entry whose name is a number', { running: { running: false }, list: { servers: [hf('failed'), { ...NO_NAME, name: 7 }] } }],
  ['an entry that is null', { running: { running: false }, list: { servers: [hf('failed'), null] } }],
  ['an entry that is a string', { running: { running: false }, list: { servers: [hf('failed'), 'github'] } }],
  ['an entry that is an array', { running: { running: false }, list: { servers: [hf('failed'), ['github']] } }],
  ['heyfleet with live { toolsLoaded: false } and no status', { running: { running: false }, list: { servers: [OTHER_SERVERS[0], hf(undefined, undefined, { live: { toolsLoaded: false } })] } }],
  ['heyfleet with an empty live object', { running: { running: false }, list: { servers: [OTHER_SERVERS[0], hf(undefined, undefined, { live: {} })] } }],
  ['heyfleet with a status that is not a string', { running: { running: false }, list: { servers: [OTHER_SERVERS[0], hf(undefined, undefined, { live: { status: 1 } })] } }],
  ['heyfleet with live null', { running: { running: false }, list: { servers: [OTHER_SERVERS[0], hf(undefined, undefined, { live: null })] } }],
  ['a running connected heyfleet with toolsLoaded "false"', { running: { running: true }, list: { servers: [OTHER_SERVERS[0], hf('connected', 'false')] } }],
  ['a running connected heyfleet with toolsLoaded 0', { running: { running: true }, list: { servers: [OTHER_SERVERS[0], hf('connected', 0)] } }],
  ['a running connected heyfleet with toolsLoaded null', { running: { running: true }, list: { servers: [OTHER_SERVERS[0], hf('connected', null)] } }],
  ['a running connected heyfleet with toolsLoaded "true"', { running: { running: true }, list: { servers: [OTHER_SERVERS[0], hf('connected', 'true')] } }],
  ['a failed heyfleet, not running, with toolsLoaded "false"', { running: { running: false }, list: { servers: [OTHER_SERVERS[0], hf('failed', 'false')] } }],
];

test('finding 1, before a start: an entry with no string name anywhere in the list, a live object with no status, or a toolsLoaded that is not a boolean is no answer, with no start and no line', async (t) => {
  const w = world(t);
  // Every case is run; the cases that went wrong are listed together.
  const wrong = [];
  for (const [label, st] of MALFORMED) {
    const chat = fakeChat({ state: st, afterStart: S.connected });
    const run = await started(w, chat);
    const answer = await run.call({});
    try {
      assert.equal(answer, notConfirmed('no answer'), label);
      assert.deepEqual(startsOf(chat), [], `${label}: no start`);
      assertOnlyAllowed(chat, label);
      assert.deepEqual(run.lines, [], `${label}: no line`);
    } catch (e) {
      wrong.push(`${label}: got ${JSON.stringify(answer)}, ${startsOf(chat).length} start(s)`);
    }
  }
  assert.deepEqual(wrong, [], 'each malformed answer is no answer, with no start and no line');
  // Contrast, the same fake: absent live state and absent readiness are still read.
  {
    const chat = fakeChat({ state: { running: { running: false }, list: { servers: [OTHER_SERVERS[0], hf(undefined)] } }, afterStart: S.connected });
    const run = await started(w, chat);
    assert.equal(await run.call({}), STARTED_CONNECTED, 'no live state: down, it starts');
    assertOneStart(chat, 'no live state');
  }
  {
    const chat = fakeChat({ state: { running: { running: true }, list: { servers: [OTHER_SERVERS[0], hf('connected')] } } });
    const run = await started(w, chat);
    assert.equal(await run.call({}), CONNECTED, 'no toolsLoaded: connected');
    assertNoStart(chat, 'no toolsLoaded');
  }
  {
    const chat = fakeChat({ state: { running: { running: true }, list: { servers: [OTHER_SERVERS[0], hf('connected', false)] } } });
    const run = await started(w, chat);
    assert.equal(await run.call({}), STARTING, 'toolsLoaded false, a real boolean: starting');
  }
});

test('finding 1, after a start: the same malformed fresh answers give started, not confirmed, and the line not confirmed', async (t) => {
  const w = world(t);
  const wrong = [];
  for (const [label, afterStart] of MALFORMED) {
    const chat = fakeChat({ state: DOWN, afterStart });
    const run = await started(w, chat);
    const answer = await run.call({});
    try {
      assert.equal(answer, STARTED_UNCONFIRMED, label);
      assertOneStart(chat, label);
      assert.deepEqual(run.lines, [lineFor(CHAT_1, L_UNCONFIRMED)], `${label}: the line says not confirmed`);
    } catch (e) {
      wrong.push(`${label}: got ${JSON.stringify(answer)}, lines ${JSON.stringify(run.lines.map((l) => l.slice(l.lastIndexOf('; ') + 2)))}`);
    }
  }
  assert.deepEqual(wrong, [], 'each malformed fresh answer gives started, not confirmed, and the line not confirmed');
  // Contrast: readable fresh answers with absent live state or readiness.
  for (const [label, afterStart, answer, outcome] of [
    ['no live state, not running', { running: { running: false }, list: { servers: [hf(undefined)] } }, STARTED_DOWN, L_DOWN],
    ['connected, no toolsLoaded, running', { running: { running: true }, list: { servers: [hf('connected')] } }, STARTED_CONNECTED, L_CONNECTED],
  ]) {
    const chat = fakeChat({ state: DOWN, afterStart });
    const run = await started(w, chat);
    assert.equal(await run.call({}), answer, label);
    assert.deepEqual(run.lines, [lineFor(CHAT_1, outcome)], label);
  }
});

// ============================================================ review of 2026-12-28, finding 2: a refused or throwing start still asks again
//
// Spec (delta), "In the down state ...": the start counts as asked also when
// the call is refused, throws or gets no answer; "After the call it SHALL ask
// the two questions again", and answer started-not-confirmed for a refused or
// thrown call. After the shutdown report, no control of the chat is called.

test('finding 2: a start that is refused or throws is followed by both questions again, then started, not confirmed and the line not confirmed, also when the fresh answers say connected', async (t) => {
  const w = world(t);
  for (const start of ['reject', 'throw']) {
    for (const [label, afterStart] of [['connected after', S.connected], ['still down after', DOWN]]) {
      const what = `${start}, ${label}`;
      const chat = fakeChat({ state: DOWN, afterStart, start });
      const run = await started(w, chat);
      assert.equal(await run.call({}), STARTED_UNCONFIRMED, what);
      assertOneStart(chat, what); // the two questions, the start, the two questions
      assert.deepEqual(run.lines, [lineFor(CHAT_1, L_UNCONFIRMED)], `${what}: the line`);
    }
  }
  // Contrast: an answered start reads the same fresh answers.
  const chat = fakeChat({ state: DOWN, afterStart: S.connected });
  const run = await started(w, chat);
  assert.equal(await run.call({}), STARTED_CONNECTED);
  assertOneStart(chat, 'an answered start');
});

test('finding 2, the shutdown exception: a start that is refused after the shutdown report asks no question again, and the call keeps its at-once answer', async (t) => {
  const w = world(t);
  const chat = fakeChat({ state: DOWN, afterStart: S.connected, hold: ['startServer'] });
  const run = await started(w, chat);
  const settled = [];
  const one = run.call({});
  one.then(() => settled.push('answered'), () => settled.push('threw'));
  await chat.until((calls) => calls.some((c) => c[0] === 'startServer'));
  await turns();
  assert.equal(names(chat).length, 3, 'set-up: the start is out');
  chat.shutdown();
  const calledAtReport = chat.calls.length;
  assert.equal(await within(one, 'the call'), STARTED_UNCONFIRMED);
  assert.equal(chat.refuse(), 1, 'the start is refused now, after the report');
  await turns();
  assert.equal(chat.calls.length, calledAtReport, `no question after the report: ${JSON.stringify(names(chat))}`);
  assert.deepEqual(run.lines, [lineFor(CHAT_1, L_UNCONFIRMED)], 'one line');
  assert.deepEqual(settled, ['answered'], 'answered once');
  // Contrast, no shutdown: a held start refused later is followed by both questions.
  const other = fakeChat({ state: DOWN, afterStart: S.connected, hold: ['startServer'] });
  const run2 = await started(w, other);
  const two = run2.call({});
  await other.until((calls) => calls.some((c) => c[0] === 'startServer'));
  assert.equal(other.refuse(), 1);
  assert.equal(await within(two, 'no shutdown'), STARTED_UNCONFIRMED);
  assertOneStart(other, 'refused later, no shutdown');
});

// ============================================================ review of 2026-12-28, finding 3: a line that cannot be written, with the default writer
//
// Spec (delta): "A line that cannot be written SHALL change nothing." The
// default writer is the extension's standard error. A child process runs
// runExtension without writeLine, on a fake chat in the down state, and
// answers calls when the parent asks by IPC; the parent may destroy its end
// of the child's stderr pipe first. Driven only by messages, the pipe's
// close event and the child's exit.

const CHILD = `
import { pathToFileURL } from 'node:url';
const [startTool, home] = process.argv.slice(2);
const { runExtension } = await import(pathToFileURL(startTool).href);
const table = {
  600: ['/bin/zsh', 500],
  500: ['/Users/someone/Library/Caches/copilot-sdk/cli/1.0.126-4/copilot-runtime', 400],
  400: ['/Applications/GitHub Copilot.app/Contents/MacOS/github', 1],
  1: ['/sbin/launchd', 0],
};
const down = { running: false };
const list = { servers: [{ name: 'heyfleet', enabled: true, source: 'plugin', sourcePlugin: 'heyfleet', live: { status: 'failed' } }] };
let starts = 0;
const session = {
  sessionId: '${CHAT_1}',
  rpc: { mcp: {
    isServerRunning: async () => down,
    listConfigured: async () => list,
    startServer: async () => { starts++; },
    restartServer: async () => { throw new Error('never'); },
    stopServer: async () => { throw new Error('never'); },
    reload: async () => { throw new Error('never'); },
  } },
  on() { return () => {}; },
};
let handler;
await runExtension({
  env: { COPILOT_EXTENSION_INITIALIZATION: 'module' },
  join: async (config) => { handler = config.tools.definitions[0].handler; return session; },
  home,
  exists: () => true,
  pid: 600,
  exeOf: (pid) => table[pid]?.[0] ?? null,
  parentOf: (pid) => table[pid]?.[1] ?? null,
});
process.on('message', async (m) => {
  if (m.op === 'call') {
    const answer = await handler({}, { sessionId: session.sessionId, toolCallId: 'c', toolName: 'heyfleet_start_tools', arguments: {} });
    process.send({ op: 'answer', answer, starts });
  } else if (m.op === 'exit') {
    process.exit(0);
  }
});
process.send({ op: 'ready' });
`;

// The child's next IPC message; a failure if the child ends first.
function nextMessage(child, what) {
  return new Promise((resolve, reject) => {
    const onMessage = (m) => { child.off('exit', onExit); resolve(m); };
    const onExit = (code, signal) => { child.off('message', onMessage); reject(new assert.AssertionError({ message: `${what}: the child ended first (code ${code}, signal ${signal})` })); };
    child.once('message', onMessage);
    child.once('exit', onExit);
  });
}

async function childRun(t, { closeStderr }) {
  const s = scratch(t, 'issue130-epipe-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const script = path.join(s.dir, 'child.mjs');
  fs.writeFileSync(script, CHILD);
  const child = spawn(process.execPath, [script, path.join(scriptsDir, 'start-tool.js'), home], {
    cwd: s.dir,
    env: envWithoutOrca(),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = once(child, 'exit');
  assert.deepEqual(await nextMessage(child, 'ready'), { op: 'ready' }, 'the child joined');
  if (closeStderr) {
    const closed = once(child.stderr, 'close');
    child.stderr.destroy();
    await closed;
  }
  child.send({ op: 'call' });
  const first = await nextMessage(child, 'the call that starts');
  child.send({ op: 'call' });
  const second = await nextMessage(child, 'the later call');
  child.send({ op: 'exit' });
  const [code, signal] = await exited;
  return { first, second, code, signal, stderr };
}

test('finding 3: with the default writer and its stderr pipe closed, the call that starts is answered, the child goes on, the one-start limit holds, and it exits 0', async (t) => {
  const r = await childRun(t, { closeStderr: true });
  assert.deepEqual(r.first, { op: 'answer', answer: STARTED_DOWN, starts: 1 }, 'the started answer, one start');
  assert.deepEqual(r.second, { op: 'answer', answer: ASKED_BEFORE, starts: 1 }, 'a later call: asked before, no second start');
  assert.equal(r.signal, null, 'not killed');
  assert.equal(r.code, 0, 'exit 0 when told to: no uncaught error from the line');
});

test('finding 3, the contrast: with the stderr pipe open, the same answers, the line on stderr, and exit 0', async (t) => {
  const r = await childRun(t, { closeStderr: false });
  assert.deepEqual(r.first, { op: 'answer', answer: STARTED_DOWN, starts: 1 });
  assert.deepEqual(r.second, { op: 'answer', answer: ASKED_BEFORE, starts: 1 });
  assert.equal(r.code, 0);
  assert.equal(r.signal, null);
  assert.deepEqual(r.stderr.split('\n').filter((l) => l.startsWith('heyfleet:')), [lineFor(CHAT_1, L_DOWN)], 'the default writer puts the line on stderr');
});
