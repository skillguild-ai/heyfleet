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
import { Writable } from 'node:stream';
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
// Its last sentence carries the /mcp reload advice for a failed call of the
// tool itself: an extension that cannot load cannot answer, but Copilot still
// shows the declared description (proposal.md; live rerun of 2026-12-28).
const TOOL = {
  name: 'heyfleet_start_tools',
  description:
    "Starts Heyfleet's own tool server again in this chat when Copilot lists it as failed or not started. Takes no input and does nothing else. " +
    'If this call fails, ask your user to type /mcp reload in this chat and send it.',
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
  // Returns what each handler returned (a shutdown handler may return a promise).
  chat.emit = (event) => {
    const results = [];
    for (const [type, fn] of [...chat.handlers]) if (type === null || type === event.type) results.push(fn(event));
    return results;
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
// When opts hold `stderr`, no writeLine is passed at all: the line goes to
// that stream through the default writer.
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
    ...('stderr' in opts ? {} : { writeLine: (line) => { lines.push(line); } }),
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

// Every answer here is bounded by event-loop turns (within): a line that
// cannot be written and is let escape must fail by assertion, not by a hang.
test('the line: one per start, with the chat\'s id and its outcome; none without a start; a line that cannot be written changes nothing', async (t) => {
  const w = world(t);
  {
    const chat = fakeChat({ state: DOWN, afterStart: S.connected, sessionId: CHAT_2 });
    const run = await started(w, chat);
    assert.equal(await within(run.call({}), 'the call that starts'), STARTED_CONNECTED);
    assert.deepEqual(run.lines, [lineFor(CHAT_2, L_CONNECTED)], 'the joined chat\'s id');
    assert.ok(!run.lines[0].endsWith('\n'), 'given without a newline');
    chat.state = S.connected;
    assert.equal(await within(run.call({}), 'a later call'), CONNECTED);
    assert.equal(run.lines.length, 1, 'no line without a start');
  }
  {
    const tried = [];
    const chat = fakeChat({ state: DOWN, afterStart: S.connected });
    const run = await started(w, chat, { writeLine: (line) => { tried.push(line); throw new Error('EPIPE'); } });
    assert.equal(await within(run.call({}), 'the call that starts, its line throwing'), STARTED_CONNECTED, 'the same answer when the line cannot be written');
    assert.deepEqual(tried, [lineFor(CHAT_1, L_CONNECTED)], 'it tried the line once');
    assertOneStart(chat, 'a line that throws');
    chat.state = DOWN;
    assert.equal(await within(run.call({}), 'a later call in the down state, after the line threw'), ASKED_BEFORE, 'the process goes on as before');
    chat.state = S.connected;
    assert.equal(await within(run.call({}), 'a later call, connected, after the line threw'), CONNECTED);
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
// Calls the tool (synchronously, from the caller's step) and gives its answer
// if it came within n turns of the event loop: a step count, not a time.
async function answerWithin(n) {
  let done = null;
  const p = handler({}, { sessionId: session.sessionId, toolCallId: 'c', toolName: 'heyfleet_start_tools', arguments: {} });
  p.then((a) => { done = { a }; }, () => { done = { a: 'THE CALL THREW' }; });
  for (let i = 0; i < n && !done; i++) await new Promise((r) => setImmediate(r));
  return done ? done.a : 'NOT ANSWERED WITHIN ' + n + ' TURNS';
}
const FULL = 1 << 20;
process.on('message', async (m) => {
  if (m.op === 'call') {
    const answer = await answerWithin(50);
    process.send({ op: 'answer', answer, starts });
  } else if (m.op === 'fill-and-call') {
    // Fill the stderr pipe, which the parent does not read, until 1 MiB of
    // this script's own data waits unsent in process.stderr (far more than
    // the parent's read buffer can take), then, in the same step, the call.
    const chunk = 'x'.repeat(65535) + '\\n';
    for (let writes = 0; process.stderr.writableLength < FULL && writes < 1024; writes++) process.stderr.write(chunk);
    const full = process.stderr.writableLength >= FULL;
    const answer = await answerWithin(50);
    process.send({ op: 'answer', answer, starts, full });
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

// closeStderr: the parent destroys its end of the pipe before the first call.
// fillPipe: the parent does not read stderr until the child has exited; the
// child fills the pipe and makes the call that starts in the same step.
// The captured stderr is returned only after the child's `close`, when the
// pipe is drained (review of 2026-12-28, second look, point 1).
async function childRun(t, { closeStderr = false, fillPipe = false } = {}) {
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
  const read = () => child.stderr.on('data', (d) => { stderr += d; });
  if (!fillPipe) read();
  const exited = once(child, 'exit');
  const closedChild = once(child, 'close');
  assert.deepEqual(await nextMessage(child, 'ready'), { op: 'ready' }, 'the child joined');
  if (closeStderr) {
    const closed = once(child.stderr, 'close');
    child.stderr.destroy();
    await closed;
  }
  child.send({ op: fillPipe ? 'fill-and-call' : 'call' });
  const first = await nextMessage(child, 'the call that starts');
  child.send({ op: 'call' });
  const second = await nextMessage(child, 'the later call');
  child.send({ op: 'exit' });
  const [code, signal] = await exited;
  if (fillPipe) read();
  await closedChild;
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

// Spec (delta): "SHALL NOT hold up that end"; "A line that cannot be written
// SHALL change nothing." A pipe that the parent does not read, filled first,
// then the call that starts: its answer, a later call and a requested exit
// still come. The answer must come within 50 turns of the child's event loop
// while the pipe stays full (a step count, not a time). Only on macOS, the
// platform of the desktop app: there Node writes to a pipe on stderr without
// blocking, so filling it is a finite loop; elsewhere the loop could block
// on a full pipe, and this case is skipped.
test('second look, point 2, a full pipe: with the default stderr full and unread, the call that starts is answered, a later call gets asked-before, and the child exits 0 when told to', { skip: process.platform !== 'darwin' && 'filling a stderr pipe without blocking is known only on macOS' }, async (t) => {
  const r = await childRun(t, { fillPipe: true });
  assert.deepEqual(r.first, { op: 'answer', answer: STARTED_DOWN, starts: 1, full: true }, 'set-up: the pipe was full; the started answer while it stays full, one start');
  assert.deepEqual(r.second, { op: 'answer', answer: ASKED_BEFORE, starts: 1 }, 'a later call: asked before, no second start');
  assert.equal(r.signal, null, 'not killed');
  assert.equal(r.code, 0, 'the requested exit comes');
});

// ============================================================ review of 2026-12-28, third look: a full pipe with an empty queue
//
// Spec (delta) line 9: once started, the extension "SHALL NOT hold up that
// end"; line 38: "A line that cannot be written SHALL change nothing." The
// review found that with the stderr pipe full but the stream's own queue
// empty, a line given to stream.write stays as a pending write request and
// keeps the process alive after shutdown. A real child, plain Node, default
// stderr: it opens process.stderr (which makes the pipe non-blocking), the
// parent stops reading, and the child fills descriptor 2 directly until even
// a one-byte write gives EAGAIN, with process.stderr.writableLength 0. After
// each reply and after the shutdown report the child reports its queued bytes
// and its pending write requests (process.getActiveResourcesInfo()); then the
// IPC channel is closed and the child must end by itself, with code 0, while
// the parent still reads nothing. Driven by IPC messages and the child's exit
// and close; answers bounded by event-loop turns; no timer. On a failure the
// parent releases its reader and closes the channel, so that the child can end. Only
// on macOS, as the case above: the fill loop needs a non-blocking pipe.

const CHILD_FULL = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
const [startTool, home] = process.argv.slice(2);
// Counts the extension's direct writes to descriptor 2 (its line is written
// by fs.writeSync(stream.fd, ...)): fs.writeSync is wrapped before the module
// is imported, for the default export and the named one alike. The fill
// below writes through the real function and is not counted.
const realWriteSync = fs.writeSync;
let attempts = 0;
fs.writeSync = function (fd, ...rest) { if (fd === 2) attempts++; return realWriteSync.call(this, fd, ...rest); };
syncBuiltinESMExports();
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
let holdStart = false;
const handlers = [];
const session = {
  sessionId: '${CHAT_1}',
  rpc: { mcp: {
    isServerRunning: async () => down,
    listConfigured: async () => list,
    // A held start never settles: a pending promise keeps nothing alive.
    startServer: () => { starts++; return holdStart ? new Promise(() => {}) : Promise.resolve(undefined); },
    restartServer: async () => { throw new Error('never'); },
    stopServer: async () => { throw new Error('never'); },
    reload: async () => { throw new Error('never'); },
  } },
  on(a, b) {
    const entry = typeof a === 'function' ? [null, a] : [a, b];
    handlers.push(entry);
    return () => { const i = handlers.indexOf(entry); if (i >= 0) handlers.splice(i, 1); };
  },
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
// Open process.stderr, as the extension's default writer does when it takes
// it: this sets the pipe non-blocking.
void process.stderr.writableLength;
const turn = () => new Promise((r) => setImmediate(r));
// The value of p if it settled within n turns of the event loop.
async function within(p, n) {
  let done = null;
  p.then((a) => { done = { a }; }, () => { done = { a: 'THREW' }; });
  for (let i = 0; i < n && !done; i++) await turn();
  return done ? done.a : 'NOT SETTLED WITHIN ' + n + ' TURNS';
}
const call = () => handler({}, { sessionId: session.sessionId, toolCallId: 'c', toolName: 'heyfleet_start_tools', arguments: {} });
// Fills descriptor 2 directly: 64 KiB writes; at EAGAIN a one-byte write; if
// that one goes in, 64 KiB again. Full when the one-byte write gives EAGAIN.
// Bounded by a count of writes (while the parent still reads, it may not get
// full; once the parent reads no more, it always does). The filler is only
// the byte x; filled counts every byte of it that went in.
let filled = 0;
function fill() {
  const big = Buffer.alloc(65536, 120);
  const one = Buffer.from('x');
  let bytes = 0;
  const done = (full) => { filled += bytes; return { bytes, full }; };
  for (let i = 0; i < 65536; i++) {
    try { bytes += realWriteSync(2, big); continue; } catch (e) { if (e.code !== 'EAGAIN') throw e; }
    try { bytes += realWriteSync(2, one); } catch (e) { if (e.code === 'EAGAIN') return done(true); throw e; }
  }
  return done(false);
}
const writes = () => ({
  queued: process.stderr.writableLength,
  writeRequests: process.getActiveResourcesInfo().filter((r) => /WriteWrap/.test(r)),
  attempts,
  filled,
});
async function shutdown() {
  const out = [];
  for (const [type, fn] of [...handlers]) if (type === null || type === 'session.shutdown') out.push(fn({ type: 'session.shutdown', data: {} }));
  const settled = [];
  for (const r of out) if (r && typeof r.then === 'function') settled.push(await within(Promise.resolve(r), 50));
  return { handlers: out.length, pendingHandlers: settled.filter((v) => typeof v === 'string' && v.startsWith('NOT SETTLED')).length };
}
process.on('message', async (m) => {
  if (m.op === 'fill') {
    process.send({ op: 'filled', ...fill() });
  } else if (m.op === 'fill-and-call') {
    const f = fill();
    const queuedBefore = process.stderr.writableLength;
    const answer = await within(call(), 50);
    await turn();
    process.send({ op: 'answer', answer, starts, full: f.full, queuedBefore, ...writes() });
  } else if (m.op === 'call') {
    const answer = await within(call(), 50);
    await turn();
    process.send({ op: 'answer', answer, starts, ...writes() });
  } else if (m.op === 'shutdown') {
    const s = await shutdown();
    await turn();
    process.send({ op: 'shut', pendingHandlers: s.pendingHandlers, ...writes() });
  } else if (m.op === 'fill-call-shutdown') {
    holdStart = true;
    const f = fill();
    const queuedBefore = process.stderr.writableLength;
    const p = call();
    for (let i = 0; i < 50 && starts === 0; i++) await turn();
    const startOut = starts === 1;
    const s = await shutdown();
    const answer = await within(p, 50);
    await turn();
    process.send({ op: 'answer', answer, starts, startOut, full: f.full, queuedBefore, pendingHandlers: s.pendingHandlers, ...writes() });
  } else if (m.op === 'end') {
    // Close the IPC channel from this side and do nothing else: the process
    // then ends by itself once nothing keeps it alive. No process.exit.
    process.disconnect();
  }
});
process.send({ op: 'ready' });
`;

// Runs CHILD_FULL: primes the parent's reader until it reads no more, runs
// `steps` (which send ops and assert on the replies), then has the child
// close the IPC channel and waits for it to end by itself while still not
// reading. (The channel is closed from the child's side: closed from the
// parent's side, Node 26 emits the child's exit but never its close.)
async function fullPipeRun(t, steps) {
  const s = scratch(t, 'issue130-fullpipe-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const script = path.join(s.dir, 'child-full.mjs');
  fs.writeFileSync(script, CHILD_FULL);
  const child = spawn(process.execPath, [script, path.join(scriptsDir, 'start-tool.js'), home], {
    cwd: s.dir,
    env: envWithoutOrca(),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  // The reader is paused by a `readable` listener that takes nothing until
  // read(). (With no listener at all, Node resumes the stream itself right
  // after the child's exit, and what it had buffered is emitted to no one.)
  let stderr = '';
  let reading = false;
  const drain = () => { let chunk; while ((chunk = child.stderr.read()) !== null) stderr += chunk; };
  child.stderr.on('readable', () => { if (reading) drain(); });
  const read = () => { if (!reading) { reading = true; drain(); } };
  const exited = once(child, 'exit');
  const closed = once(child, 'close');
  // filled: the child's count of filler bytes, from its last report.
  let filled = null;
  const ask = async (op, what) => {
    child.send({ op });
    const m = await nextMessage(child, what);
    if (typeof m.filled === 'number') filled = m.filled;
    return m;
  };
  let ok = false;
  try {
    assert.deepEqual(await nextMessage(child, 'ready'), { op: 'ready' }, 'the child joined');
    // Set-up: the parent's socket reads into its buffer, without a consumer,
    // until its high-water mark, and then stops reading. Fill until it has.
    const hwm = child.stderr.readableHighWaterMark;
    for (let round = 0; round < 64 && child.stderr.readableLength < hwm; round++) await ask('fill', 'a fill');
    assert.ok(child.stderr.readableLength >= hwm, `set-up: the parent's reader is at its high-water mark (${child.stderr.readableLength} of ${hwm}) and reads no more`);
    await steps(ask);
    child.send({ op: 'end' });
    const [code, signal] = await exited;
    assert.equal(signal, null, 'not killed');
    assert.equal(code, 0, 'the child ends by itself, with code 0, while its stderr pipe stays full and unread');
    ok = true;
  } finally {
    // On a failure: release the reader and close the channel, so that the
    // child can end (t.after kills it if it still has not).
    if (!ok) { read(); if (child.connected) child.send({ op: 'end' }); }
  }
  read();
  await closed;
  return { stderr, filled };
}

const NO_WRITES = { queued: 0, writeRequests: [] };

// All that reached the pipe is the filler: only x, exactly as many bytes as
// the child filled. A line written after the filler, or any other output,
// fails this (review of 2026-12-28, fourth look, point 1).
function assertOnlyFiller(r, what) {
  assert.equal(typeof r.filled, 'number', `${what}: set-up: the child reported its filler`);
  assert.match(r.stderr, /^x*$/, `${what}: nothing but the filler reached stderr: ${JSON.stringify(r.stderr.replace(/x+/g, (s) => `<${s.length} x>`))}`);
  assert.equal(r.stderr.length, r.filled, `${what}: and exactly the filler's bytes`);
}

test('third look, a full pipe with an empty queue: the call that starts and a later call are answered, then the shutdown report; no queued bytes and no write request after each, and the child ends by itself with code 0', { skip: process.platform !== 'darwin' && 'filling a stderr pipe without blocking is known only on macOS' }, async (t) => {
  const r = await fullPipeRun(t, async (ask) => {
    const first = await ask('fill-and-call', 'the call that starts');
    assert.deepEqual(
      { full: first.full, queuedBefore: first.queuedBefore },
      { full: true, queuedBefore: 0 },
      'set-up: the pipe is full to the last byte and the stream\'s own queue is empty',
    );
    // attempts: the extension's direct writes to descriptor 2 so far. Exactly
    // one, for the one line: no retry on EAGAIN (fourth look, point 2).
    assert.deepEqual(
      { answer: first.answer, starts: first.starts, queued: first.queued, writeRequests: first.writeRequests, attempts: first.attempts },
      { answer: STARTED_DOWN, starts: 1, ...NO_WRITES, attempts: 1 },
      'the started answer, one start, one write attempt for the line, and nothing of it left queued or pending',
    );
    const second = await ask('call', 'the later call');
    assert.deepEqual(
      { op: second.op, answer: second.answer, starts: second.starts, queued: second.queued, writeRequests: second.writeRequests, attempts: second.attempts },
      { op: 'answer', answer: ASKED_BEFORE, starts: 1, ...NO_WRITES, attempts: 1 },
      'a later call: asked before, no second start, no further write attempt, nothing pending',
    );
    const shut = await ask('shutdown', 'the shutdown report');
    assert.deepEqual(
      { op: shut.op, pendingHandlers: shut.pendingHandlers, queued: shut.queued, writeRequests: shut.writeRequests, attempts: shut.attempts },
      { op: 'shut', pendingHandlers: 0, ...NO_WRITES, attempts: 1 },
      'after the shutdown report: no handler pending, no further write attempt, nothing queued, no write request',
    );
  });
  assertOnlyFiller(r, 'the line that could not be written was dropped, not written later');
});

test('third look, a full pipe with an empty queue: the shutdown report while the start is still out answers the call at once, not confirmed, with no queued bytes and no write request, and the child ends by itself with code 0', { skip: process.platform !== 'darwin' && 'filling a stderr pipe without blocking is known only on macOS' }, async (t) => {
  const r = await fullPipeRun(t, async (ask) => {
    const m = await ask('fill-call-shutdown', 'the call during shutdown');
    assert.deepEqual(
      { full: m.full, queuedBefore: m.queuedBefore, startOut: m.startOut },
      { full: true, queuedBefore: 0, startOut: true },
      'set-up: the pipe is full, the queue empty, and the start is out at the report',
    );
    assert.deepEqual(
      { answer: m.answer, starts: m.starts, pendingHandlers: m.pendingHandlers, queued: m.queued, writeRequests: m.writeRequests, attempts: m.attempts },
      { answer: STARTED_UNCONFIRMED, starts: 1, pendingHandlers: 0, ...NO_WRITES, attempts: 1 },
      'answered at once, not confirmed, one write attempt for the line, and nothing of it left queued or pending',
    );
  });
  assertOnlyFiller(r, 'the line was dropped');
});

// ============================================================ review of 2026-12-28, third look: the default writer
//
// Spec (delta) line 9: the extension "SHALL NOT hold up that end"; line 38:
// "A line that cannot be written SHALL change nothing." The default writer
// (no writeLine given) takes the stream `stderr` (default process.stderr)
// only when there is a line. It writes nothing when the stream is destroyed,
// is ended, holds queued bytes (writableLength > 0), or has no numeric fd:
// no stream.write or stream.end, no listener added, no new error event, no
// change of its errored state, no direct write. Otherwise it writes the line
// plus a newline once, by a direct synchronous write to stream.fd, never by
// stream.write, and drops it silently on any error. Driven by a Writable
// given the fd of a scratch file, so that a direct write shows in the file.

// A stand-in for the extension's stderr. Its _write records each chunk and,
// by mode, takes it ('take') or keeps its callback until release() ('hold').
// `stream` is what the extension gets: a view that records every property the
// extension reads or sets on it. fd: 'file' gives it the descriptor of a
// scratch file opened for appending, 'read-only' one opened for reading only,
// 'none' sets no fd at all, and any other value is set as it is.
// spy() records, from then on, each call of write or end, each error event,
// and the listener counts and errored state as they were.
let streams = 0;
function testStream(t, dir, { mode = 'take', fd = 'file', ...options } = {}) {
  const s = { mode, chunks: [], pending: [], touched: [], calls: [], errors: [] };
  s.target = new Writable({
    ...options,
    write(chunk, encoding, callback) {
      s.chunks.push(String(chunk));
      if (s.mode === 'hold') s.pending.push(callback);
      else callback();
    },
  });
  s.file = path.join(dir, `stderr-${++streams}.txt`);
  fs.writeFileSync(s.file, '');
  if (fd === 'file' || fd === 'read-only') {
    const own = fs.openSync(s.file, fd === 'file' ? 'a' : 'r');
    t.after(() => fs.closeSync(own));
    s.fd = own;
    s.target.fd = own;
  } else if (fd !== 'none') {
    s.target.fd = fd;
  }
  s.stream = new Proxy(s.target, {
    get(obj, prop) {
      s.touched.push(prop);
      const v = Reflect.get(obj, prop, obj);
      return typeof v === 'function' ? v.bind(obj) : v;
    },
    set(obj, prop, value) { s.touched.push(prop); return Reflect.set(obj, prop, value, obj); },
    has(obj, prop) { s.touched.push(prop); return Reflect.has(obj, prop); },
  });
  s.release = () => { s.mode = 'take'; for (const cb of s.pending.splice(0)) cb(); };
  s.written = () => fs.readFileSync(s.file, 'utf8');
  s.counts = () => Object.fromEntries(s.target.eventNames().map((n) => [String(n), s.target.listenerCount(n)]));
  s.spy = () => {
    for (const name of ['write', 'end']) {
      const original = s.target[name];
      s.target[name] = function (...args) { s.calls.push([name, ...args.map(String)]); return original.apply(s.target, args); };
    }
    s.target.on('error', (err) => { s.errors.push(err?.code ?? err?.message); });
    s.before = { counts: s.counts(), errored: s.target.errored };
    return s;
  };
  // The stream as it was at spy(): listener counts and errored state.
  s.unchanged = (what) => {
    assert.deepEqual(s.counts(), s.before.counts, `${what}: no listener added or removed`);
    assert.equal(s.target.errored, s.before.errored, `${what}: its errored state unchanged`);
    assert.deepEqual(s.errors, [], `${what}: no new error event`);
  };
  return s;
}

// Errors that reach no handler in this process during a test (an `error`
// event with no listener ends up here); the monitor changes nothing else.
function watchUncaught(t) {
  const seen = [];
  const onError = (err, origin) => { seen.push(`${origin}: ${err?.message}`); };
  process.on('uncaughtExceptionMonitor', onError);
  t.after(() => process.off('uncaughtExceptionMonitor', onError));
  return seen;
}

const nl = (line) => `${line}\n`;

test('third look, positive: a stream with a descriptor gets exactly one line, lineFor plus a newline, written straight to its descriptor and never by stream.write; off, not set up, healthy, starting and not-listed calls touch the stream not at all', async (t) => {
  const w = world(t);
  const seen = watchUncaught(t);
  // Off by an ORCA_ variable: the stream is not touched.
  {
    const s = testStream(t, w.s.dir).spy();
    const chat = fakeChat({ state: DOWN, afterStart: S.connected });
    const run = await started(w, chat, { stderr: s.stream, env: { ...MODULE_ENV, ORCA_PANE_KEY: 'pane-1' } });
    assert.equal(await within(run.call({}), 'off'), OFF);
    assert.deepEqual(s.touched, [], 'off: the stream is not touched');
    assert.equal(s.written(), '', 'off: no line');
    assert.deepEqual(s.calls, [], 'off: no write or end');
  }
  // One process: not set up, connected, starting, not listed, then down.
  let setUp = false;
  const s = testStream(t, w.s.dir).spy();
  const chat = fakeChat({ state: DOWN, afterStart: S.connected });
  const run = await started(w, chat, { stderr: s.stream, exists: () => setUp });
  // Each call's own part of the chat's log: the off call asks nothing, each
  // on call without a start the two questions.
  const callsOf = async (expected, what) => {
    const from = chat.calls.length;
    assert.equal(await within(run.call({}), what), expected, what);
    return names(chat).slice(from);
  };
  assert.deepEqual(await callsOf(OFF, 'not set up'), [], 'not set up: no control called');
  setUp = true;
  chat.state = S.connected;
  assertPair(await callsOf(CONNECTED, 'healthy'), 'healthy');
  chat.state = S.loadingTools;
  assertPair(await callsOf(STARTING, 'starting'), 'starting');
  chat.state = S.notListed;
  assertPair(await callsOf(notConfirmed('not listed'), 'not listed'), 'not listed');
  assert.deepEqual(s.touched, [], `joining and calls with no start touch the stream not at all: ${String(s.touched.map(String))}`);
  assert.equal(s.written(), '', 'no line without a start');
  chat.state = DOWN;
  const startCall = await callsOf(STARTED_CONNECTED, 'the call that starts');
  assert.equal(startCall.length, 5, `the call that starts: two questions, the start, two questions: ${JSON.stringify(startCall)}`);
  assertPair(startCall.slice(0, 2), 'the call that starts: before the start');
  assert.equal(startCall[2], 'startServer', 'the call that starts: the start comes after both questions');
  assertPair(startCall.slice(3), 'the call that starts: after the start');
  assert.equal(s.written(), nl(lineFor(CHAT_1, L_CONNECTED)), 'exactly one line, with a newline, in the stream\'s descriptor, at once');
  assert.deepEqual(s.calls, [], 'never stream.write or stream.end');
  assert.deepEqual(s.chunks, [], 'nothing through the stream itself');
  assert.equal(s.target.writableLength, 0, 'nothing queued in the stream');
  assert.ok(s.touched.length > 0, 'the started call does use the stream');
  s.unchanged('positive');
  assertPair(await callsOf(CONNECTED, 'a later call'), 'a later call');
  assert.equal(s.written(), nl(lineFor(CHAT_1, L_CONNECTED)), 'still one line');
  assert.equal(startsOf(chat).length, 1, 'one start in the whole process');
  assert.equal(chat.calls.length, 13, `the whole log: three pairs, the start's five, one pair: ${JSON.stringify(names(chat))}`);
  assertOnlyAllowed(chat, 'positive');
  assert.deepEqual(seen, [], 'no uncaught error');
});

test('third look: a stream whose own writes never complete holds up nothing: the line goes to its descriptor at once, the call is answered, nothing is queued or pending, and a later call gets asked-before with no second start or line', async (t) => {
  const w = world(t);
  const seen = watchUncaught(t);
  const s = testStream(t, w.s.dir, { mode: 'hold' }).spy();
  const chat = fakeChat({ state: DOWN, afterStart: DOWN });
  const run = await started(w, chat, { stderr: s.stream });
  assert.equal(await within(run.call({}), 'the call that starts'), STARTED_DOWN);
  assert.equal(s.written(), nl(lineFor(CHAT_1, L_DOWN)), 'the line, in the descriptor');
  assert.deepEqual(s.calls, [], 'never stream.write or stream.end');
  assert.equal(s.pending.length, 0, 'no write of the stream is pending');
  assert.equal(s.target.writableLength, 0, 'nothing queued');
  assert.equal(await within(run.call({}), 'a later call'), ASKED_BEFORE);
  assert.equal(startsOf(chat).length, 1, 'one start');
  assert.equal(s.written(), nl(lineFor(CHAT_1, L_DOWN)), 'no second line');
  assertOnlyAllowed(chat, 'held stream');
  s.unchanged('held stream');
  assert.deepEqual(seen, [], 'no uncaught error');
});

test('third look: a shutdown report with a started call open answers it at once; its line goes to the descriptor, never by stream.write, and the shutdown handler itself is not kept pending', async (t) => {
  const w = world(t);
  const seen = watchUncaught(t);
  const s = testStream(t, w.s.dir, { mode: 'hold' }).spy();
  const chat = fakeChat({ state: DOWN, afterStart: S.connected, hold: ['startServer'] });
  const run = await started(w, chat, { stderr: s.stream });
  const one = run.call({});
  await chat.until((calls) => calls.some((c) => c[0] === 'startServer'));
  await turns();
  assert.equal(names(chat).length, 3, 'set-up: the start is out');
  const results = chat.shutdown();
  const calledAtReport = chat.calls.length;
  assert.equal(await within(one, 'the started call, at the shutdown report'), STARTED_UNCONFIRMED);
  assert.equal(s.written(), nl(lineFor(CHAT_1, L_UNCONFIRMED)), 'its line, in the descriptor');
  assert.deepEqual(s.calls, [], 'never stream.write or stream.end');
  assert.equal(s.target.writableLength, 0, 'nothing queued');
  for (const r of results) {
    if (r && typeof r.then === 'function') await within(Promise.resolve(r), 'the shutdown handler\'s own promise');
  }
  assert.equal(await within(run.call({}), 'a call after the report'), notConfirmed('the chat is closing'));
  assert.equal(chat.release(), 1, 'the start settles after the report');
  await turns();
  assert.equal(chat.calls.length, calledAtReport, 'no control called after the report');
  assert.equal(s.written(), nl(lineFor(CHAT_1, L_UNCONFIRMED)), 'one line');
  s.unchanged('shutdown');
  assert.deepEqual(seen, [], 'no uncaught error');
});

test('third look: a stream that is destroyed, ended, holds queued bytes, or has no numeric fd gets nothing: no write or end, no direct write, no listener, no new error event, errored unchanged; the same answers and one start; a healthy stream beside them gets its line', async (t) => {
  const w = world(t);
  const seen = watchUncaught(t);
  const dir = w.s.dir;
  const cases = [
    ['destroyed before the call', () => { const s = testStream(t, dir); s.target.destroy(); return s; }],
    ['ended before the call (autoDestroy off, not destroyed)', () => { const s = testStream(t, dir, { autoDestroy: false }); s.target.end(); return s; }],
    ['queued bytes waiting', () => { const s = testStream(t, dir, { mode: 'hold' }); s.target.write('PRIOR LINE\n'); return s; }],
    ['no fd at all', () => testStream(t, dir, { fd: 'none' })],
    ['fd null', () => testStream(t, dir, { fd: null })],
    // The number of a real descriptor, as a string: not numeric. Were it
    // taken as a number, the line would show in the scratch file.
    ['fd a string', () => { const s = testStream(t, dir); s.target.fd = String(s.fd); return s; }],
  ];
  for (const [how, make] of cases) {
    const s = make();
    await turns(); // set-up: the stream's own destroy or finish has run
    if (how.startsWith('ended')) assert.equal(s.target.writableEnded && !s.target.destroyed, true, `${how}: set-up`);
    if (how.startsWith('destroyed')) assert.equal(s.target.destroyed, true, `${how}: set-up`);
    const queued = s.target.writableLength;
    if (how.startsWith('queued')) assert.equal(queued, 'PRIOR LINE\n'.length, `${how}: set-up: unsent data waits`);
    s.spy();
    const chat = fakeChat({ state: DOWN, afterStart: DOWN });
    const run = await started(w, chat, { stderr: s.stream });
    assert.equal(await within(run.call({}), `${how}: the call that starts`), STARTED_DOWN, how);
    await turns();
    assert.deepEqual(s.calls, [], `${how}: no write or end of the stream`);
    assert.equal(s.written(), '', `${how}: no direct write`);
    assert.equal(s.target.writableLength, queued, `${how}: nothing added to its queue`);
    s.unchanged(how);
    assert.deepEqual(seen, [], `${how}: no uncaught error`);
    assert.equal(await within(run.call({}), `${how}: a later call`), ASKED_BEFORE, how);
    assert.equal(startsOf(chat).length, 1, `${how}: one start`);
    assertOnlyAllowed(chat, how);
    if (how.startsWith('queued')) {
      s.release();
      await turns();
      assert.deepEqual(s.chunks, ['PRIOR LINE\n'], `${how}: once it drains, only the earlier data reached the stream`);
      assert.equal(s.written(), '', `${how}: and nothing in its descriptor`);
    }
  }
  // Contrast: a healthy stream gets the line.
  const s = testStream(t, dir).spy();
  const chat = fakeChat({ state: DOWN, afterStart: DOWN });
  const run = await started(w, chat, { stderr: s.stream });
  assert.equal(await within(run.call({}), 'the healthy stream beside them'), STARTED_DOWN);
  assert.equal(s.written(), nl(lineFor(CHAT_1, L_DOWN)), 'a healthy stream gets the line in its descriptor');
  assert.deepEqual(s.calls, [], 'and not by stream.write');
});

// A descriptor that the test closed could be given again to another file of
// this process before the line is written; so the bad descriptors here are
// one opened for reading only (a write gives EBADF) and a number past the
// descriptor table (EBADF), neither of which any other file can be.
test('third look: a stream whose descriptor cannot be written (opened for reading only, or a number past the descriptor table): no crash, the same answers, one start, and the stream itself is left alone; a writable descriptor beside them gets the line', async (t) => {
  const w = world(t);
  const seen = watchUncaught(t);
  const cases = [
    ['a descriptor opened for reading only', () => testStream(t, w.s.dir, { fd: 'read-only' })],
    ['a number past the descriptor table', () => testStream(t, w.s.dir, { fd: 1 << 30 })],
  ];
  for (const [how, make] of cases) {
    const s = make().spy();
    const chat = fakeChat({ state: DOWN, afterStart: DOWN });
    const run = await started(w, chat, { stderr: s.stream });
    assert.equal(await within(run.call({}), `${how}: the call that starts`), STARTED_DOWN, how);
    await turns();
    assert.equal(s.written(), '', `${how}: nothing written`);
    assert.deepEqual(s.calls, [], `${how}: no write or end of the stream`);
    s.unchanged(how);
    assert.deepEqual(seen, [], `${how}: no uncaught error`);
    assert.equal(await within(run.call({}), `${how}: a later call`), ASKED_BEFORE, how);
    chat.state = S.connected;
    assert.equal(await within(run.call({}), `${how}: connected now`), CONNECTED, how);
    assert.equal(startsOf(chat).length, 1, `${how}: one start`);
    assertOnlyAllowed(chat, how);
  }
  // Contrast: a descriptor that can be written gets the line.
  const s = testStream(t, w.s.dir).spy();
  const chat = fakeChat({ state: DOWN, afterStart: DOWN });
  const run = await started(w, chat, { stderr: s.stream });
  assert.equal(await within(run.call({}), 'the writable descriptor beside them'), STARTED_DOWN);
  assert.equal(s.written(), nl(lineFor(CHAT_1, L_DOWN)), 'a writable descriptor gets the line');
});
