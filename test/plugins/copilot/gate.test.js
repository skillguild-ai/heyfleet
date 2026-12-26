// Tests of the Copilot plugin's off-switch,
// plugins/copilot/scripts/gate.js.
//
// Spec: docs/design.md "Copilot plugin" -> "Off-switch (desktop app only)":
//   1. off if any variable name starts with ORCA_, even with an empty value;
//   2. walk up at most 6 processes to the nearest copilot-runtime or copilot;
//      on ONLY when that is copilot-runtime and its parent's executable path
//      is exactly /Applications/GitHub Copilot.app/Contents/MacOS/github;
//   3. hooks: a client_name in ~/.copilot/session-state/<sessionId>/
//      workspace.yaml other than github/autopilot keeps it off; a missing file
//      or no client_name leaves the ancestry answer.
//   openspec/specs/harness-plugins/spec.md "Copilot plugin in the desktop app only"
//   (scenarios "Inside Orca", "Command line").
// All process ancestry is injected (helpers procTable): no real `ps` and no
// /Applications folder is needed, so these run on Linux CI. Each off case
// sits beside an on case that differs from it in one input.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scratch } from '../../core/helpers/procs.js';
import {
  APP, RUNTIME, CLI, SHELL, LAUNCHD, CHAT_1, CHAT_2,
  loadGate, procTable, appAncestry, cliAncestry, lookups, untouchable,
  workspace, sessionStateDir,
} from './helpers.js';

const T = { timeout: 10_000 };

function homeDir(t) {
  const s = scratch(t, 'issue87-gate-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  return { s, home };
}

// ------------------------------------------------------------ constants

test('gate.js exports APP_EXECUTABLE and APP_CLIENT', T, async () => {
  const gate = await loadGate();
  assert.equal(gate.APP_EXECUTABLE, '/Applications/GitHub Copilot.app/Contents/MacOS/github');
  assert.equal(gate.APP_CLIENT, 'github/autopilot');
});

// ------------------------------------------------------------ underOrca

test('underOrca: true for Orca chat/pane/terminal markers (empty included), false for computer-use or non-chat vars', T, async () => {
  const { underOrca } = await loadGate();
  const cases = [
    [{}, false],
    [{ PATH: '/usr/bin', HOME: '/Users/someone' }, false],
    [{ ORCA_PANE_KEY: '' }, true], // set and empty (seen 2026-12-20)
    [{ ORCA_PANE_KEY: 'pane-1' }, true],
    [{ PATH: '/usr/bin', ORCA_AGENT_SESSION_ID: 'abc' }, true],
    [{ ORCA_AGENT_SESSION_ID: '' }, true],
    [{ ORCA_AGENT_SESSION_SPAWN_TOKEN: 'tok-1' }, true],
    [{ ORCA_AGENT_PANE: '1' }, true],
    [{ ORCA_TERMINAL_HANDLE: 'term-1' }, true],
    [{ ORCA_STRUCTURED_SESSION: '1' }, true],
    [{ ORCA_APP_VERSION: '1.4.308' }, false], // computer-use var, not a chat marker
    [{ ORCA_COMPUTER_SIDECAR: '/Applications/Orca.app/Contents/Resources/orca-computer' }, false],
    [{ ORCA_: '' }, false], // non-chat ORCA_ name
    [{ ORCA: '1' }, false], // no underscore
    [{ MY_ORCA_X: '1' }, false], // does not start with it
    [{ orca_pane_key: '1' }, false], // another name
    [{ COPILOT_CLI: 'ORCA_X' }, false], // a value is not a name
    [null, false],
    [undefined, false],
  ];
  for (const [env, expected] of cases) assert.equal(underOrca(env), expected, JSON.stringify(env));
});

// ------------------------------------------------------------ processOn: ORCA_ first

test('processOn: an ORCA_ variable (empty included) turns it off and calls no lookup', T, async () => {
  const { processOn } = await loadGate();
  // The contrast: the same ancestry with no ORCA_ variable is on.
  assert.equal(processOn({ env: {}, ...lookups(appAncestry()) }), true, 'the app, no ORCA_');
  for (const env of [{ ORCA_PANE_KEY: '' }, { ORCA_PANE_KEY: 'p1' }, { ORCA_AGENT_SESSION_ID: 's', PATH: '/usr/bin' }]) {
    const app = appAncestry();
    assert.equal(processOn({ env, ...lookups(app) }), false, JSON.stringify(env));
    assert.deepEqual(app.calls, [], `no lookup under ${JSON.stringify(env)}`);
    const u = untouchable();
    assert.equal(processOn({ env, pid: u.pid, exeOf: u.exeOf, parentOf: u.parentOf }), false);
    assert.deepEqual(u.calls, [], 'throwing lookups were not called either');
  }
});

// ------------------------------------------------------------ processOn: the app

test('processOn: on for copilot-runtime whose parent is exactly the app executable', T, async () => {
  const { processOn } = await loadGate();
  assert.equal(processOn({ env: {}, ...lookups(appAncestry()) }), true, 'shell -> runtime -> app');
  // The tool server's case: the walk starts at the runtime itself.
  const direct = procTable({ 500: [RUNTIME, 400], 400: [APP, 1], 1: [LAUNCHD, 0] }, 500);
  assert.equal(processOn({ env: {}, ...lookups(direct) }), true, 'runtime -> app');
  // Another runtime version folder: only the basename names the runtime.
  const other = procTable({
    600: [SHELL, 500],
    500: ['/Users/someone/Library/Caches/copilot-sdk/cli/1.0.130-1/copilot-runtime', 400],
    400: [APP, 1],
  }, 600);
  assert.equal(processOn({ env: {}, ...lookups(other) }), true, 'another runtime version');
  // Other variables do not matter.
  assert.equal(processOn({ env: { PATH: '/usr/bin', COPILOT_PLUGIN_ROOT: '/p' }, ...lookups(appAncestry()) }), true);
});

test('processOn: a runtime under a spoofed or folder-only parent path is off', T, async () => {
  const { processOn } = await loadGate();
  assert.equal(processOn({ env: {}, ...lookups(appAncestry({ parentExe: APP })) }), true, 'the contrast: the exact path');
  const spoofs = [
    '/Applications/GitHub Copilot.app/Contents/MacOS/',
    '/Applications/GitHub Copilot.app/Contents/MacOS',
    '/Applications/GitHub Copilot.app/Contents/MacOS/github-helper',
    '/Applications/GitHub Copilot.app/Contents/MacOS/github ',
    ' /Applications/GitHub Copilot.app/Contents/MacOS/github',
    '/Applications/GitHub Copilot.app/Contents/MacOS/github/',
    '/Applications/GitHub Copilot.app/Contents/MacOS/GitHub',
    '/Applications/GitHub Copilot.app/Contents/MacOS/Github',
    '/Applications/GitHub Copilot.app/Contents/Resources/github',
    '/tmp/Applications/GitHub Copilot.app/Contents/MacOS/github',
    '/Users/someone/Applications/GitHub Copilot.app/Contents/MacOS/github',
    '/Applications/GitHub Copilot.app',
    '/Applications/GitHub Copilot.app/',
    'GitHub Copilot.app/Contents/MacOS/github',
    'github',
    '/Applications/Orca.app/Contents/MacOS/Orca',
    CLI,
    '/opt/homebrew/bin/node',
    '',
    null,
  ];
  for (const parentExe of spoofs) {
    assert.equal(processOn({ env: {}, ...lookups(appAncestry({ parentExe })) }), false, JSON.stringify(parentExe));
  }
});

test('processOn: a runtime with no known parent is off', T, async () => {
  const { processOn } = await loadGate();
  const orphan = procTable({ 600: [SHELL, 500], 500: [RUNTIME, null] }, 600);
  assert.equal(processOn({ env: {}, ...lookups(orphan) }), false, 'parent null');
  const unknown = procTable({ 600: [SHELL, 500], 500: [RUNTIME, 400] }, 600);
  assert.equal(processOn({ env: {}, ...lookups(unknown) }), false, 'parent with no executable');
});

// ------------------------------------------------------------ processOn: the command line

test('processOn: the copilot command line as the nearest runtime is off', T, async () => {
  const { processOn } = await loadGate();
  assert.equal(processOn({ env: {}, ...lookups(cliAncestry()) }), false, '~/.local/bin/copilot');
  const direct = procTable({ 500: [CLI, 400], 400: [SHELL, 1] }, 500);
  assert.equal(processOn({ env: {}, ...lookups(direct) }), false, 'the walk starts at copilot');
  // Even a copilot whose own parent is the app: copilot is never on.
  const underApp = procTable({ 600: [SHELL, 500], 500: ['/opt/homebrew/bin/copilot', 400], 400: [APP, 1] }, 600);
  assert.equal(processOn({ env: {}, ...lookups(underApp) }), false, 'copilot under the app');
});

test('processOn: the nearest runtime wins', T, async () => {
  const { processOn } = await loadGate();
  // copilot nearer than an app's copilot-runtime: off.
  const cliFirst = procTable({
    700: [SHELL, 600],
    600: [CLI, 500],
    500: [RUNTIME, 400],
    400: [APP, 1],
  }, 700);
  assert.equal(processOn({ env: {}, ...lookups(cliFirst) }), false, 'copilot nearer');
  // An app's copilot-runtime nearer than a copilot further up: on.
  const runtimeFirst = procTable({
    700: [SHELL, 600],
    600: [RUNTIME, 500],
    500: [APP, 400],
    400: [CLI, 1],
  }, 700);
  assert.equal(processOn({ env: {}, ...lookups(runtimeFirst) }), true, 'runtime nearer');
  // A runtime not under the app, nearer than one that is: off (the nearest decides).
  const twoRuntimes = procTable({
    700: [SHELL, 600],
    600: [RUNTIME, 550],
    550: ['/usr/local/bin/other-host', 500],
    500: [RUNTIME, 400],
    400: [APP, 1],
  }, 700);
  assert.equal(processOn({ env: {}, ...lookups(twoRuntimes) }), false, 'the nearest runtime is not under the app');
});

test('processOn: only an exact basename copilot-runtime or copilot counts as a runtime', T, async () => {
  const { processOn } = await loadGate();
  // Near names are not runtimes: the walk goes past them to the real runtime.
  for (const near of [
    '/x/copilot-runtime-helper', '/x/copilot-runtime.old', '/x/Copilot-runtime', '/x/copilot-runtimes',
    '/x/copilot-runtime/bin/node', '/x/my-copilot', '/x/copilot2', '/x/Copilot', '/x/copilot-cli',
  ]) {
    const t = procTable({ 700: [near, 600], 600: [RUNTIME, 500], 500: [APP, 1] }, 700);
    assert.equal(processOn({ env: {}, ...lookups(t) }), true, `${near} is not a runtime, the runtime above it is`);
  }
  // With no runtime above, a near name never turns it on.
  for (const near of ['/x/copilot-runtime-helper', '/x/Copilot-runtime']) {
    const t = procTable({ 700: [near, 500], 500: [APP, 1] }, 700);
    assert.equal(processOn({ env: {}, ...lookups(t) }), false, `${near} under the app`);
  }
});

// ------------------------------------------------------------ processOn: the walk's limits

// A chain of `before` shells, then the runtime, then the app.
function chain(before) {
  const rows = {};
  let pid = 1000;
  const start = pid;
  for (let i = 0; i < before; i += 1) {
    rows[pid] = [SHELL, pid + 1];
    pid += 1;
  }
  rows[pid] = [RUNTIME, pid + 1];
  rows[pid + 1] = [APP, 1];
  return procTable(rows, start);
}

test('processOn looks at no more than 6 processes: a runtime 6th is found, 7th is not', T, async () => {
  const { processOn } = await loadGate();
  for (let before = 0; before <= 5; before += 1) {
    assert.equal(processOn({ env: {}, ...lookups(chain(before)) }), true, `runtime is process ${before + 1}`);
  }
  assert.equal(processOn({ env: {}, ...lookups(chain(6)) }), false, 'runtime is process 7');
  assert.equal(processOn({ env: {}, ...lookups(chain(9)) }), false, 'runtime is process 10');
  // And a 7th process is never even looked at.
  const seven = chain(6);
  processOn({ env: {}, ...lookups(seven) });
  const seen = new Set(seven.calls.filter(([name]) => name === 'exeOf').map(([, pid]) => Number(pid)));
  assert.ok(!seen.has(1006), `the 7th process (1006) was looked at: ${[...seen].join(', ')}`);
});

test('processOn: the walk ends at pid 1, 0, null or a pid that is not an integer', T, async () => {
  const { processOn } = await loadGate();
  // Each table has a runtime under the app above the stop, so a walk that
  // went on would answer true.
  const at = (stop) => procTable({
    600: [SHELL, stop],
    1: [RUNTIME, 400],
    0: [RUNTIME, 400],
    400: [APP, 1],
    450: [RUNTIME, 400],
  }, 600);
  assert.equal(processOn({ env: {}, ...lookups(at(450)) }), true, 'the contrast: a runtime at 450');
  assert.equal(processOn({ env: {}, ...lookups(at(1)) }), false, 'pid 1');
  assert.equal(processOn({ env: {}, ...lookups(at(0)) }), false, 'pid 0');
  assert.equal(processOn({ env: {}, ...lookups(at(null)) }), false, 'null');
  assert.equal(processOn({ env: {}, ...lookups(at(undefined)) }), false, 'undefined');
  assert.equal(processOn({ env: {}, ...lookups(at(-450)) }), false, 'a negative pid');
  assert.equal(processOn({ env: {}, ...lookups(at('450')) }), false, 'the string "450"');
  assert.equal(processOn({ env: {}, ...lookups(at(450.5)) }), false, 'not an integer');
  // The first pid too.
  for (const pid of [1, 0, null, '500', 1.5]) {
    const t = procTable({ 1: [RUNTIME, 400], 0: [RUNTIME, 400], 500: [RUNTIME, 400], 400: [APP, 1] }, pid);
    assert.equal(processOn({ env: {}, ...lookups(t) }), false, `start pid ${JSON.stringify(pid)}`);
  }
});

test('processOn: a lookup that throws counts as null, ends the walk and is off; processOn never throws', T, async () => {
  const { processOn } = await loadGate();
  const boom = () => { throw new Error('ps failed'); };
  const base = appAncestry();
  const wrap = (bad) => ({
    env: {},
    pid: base.pid,
    exeOf: (pid) => (bad.exe?.(pid) ? boom() : base.exeOf(pid)),
    parentOf: (pid) => (bad.parent?.(pid) ? boom() : base.parentOf(pid)),
  });
  assert.equal(processOn(wrap({})), true, 'the contrast: nothing throws');
  const cases = {
    'exeOf throws on every pid': { exe: () => true },
    'parentOf throws on every pid': { parent: () => true },
    'exeOf throws on the shell': { exe: (pid) => pid === 600 },
    'parentOf throws on the shell': { parent: (pid) => pid === 600 },
    'exeOf throws on the runtime': { exe: (pid) => pid === 500 },
    'parentOf throws on the runtime': { parent: (pid) => pid === 500 },
    'exeOf throws on the app': { exe: (pid) => pid === 400 },
  };
  for (const [name, bad] of Object.entries(cases)) {
    let out;
    assert.doesNotThrow(() => { out = processOn(wrap(bad)); }, name);
    assert.equal(out, false, name);
  }
});

test('processOn starts the walk at process.ppid by default', T, async () => {
  const { processOn } = await loadGate();
  const t = procTable({}, undefined);
  assert.equal(processOn({ env: {}, exeOf: t.exeOf, parentOf: t.parentOf }), false);
  assert.ok(t.calls.length > 0, 'a lookup was made');
  assert.equal(t.calls[0][1], process.ppid, `first lookup was for ${t.calls[0][1]}, not process.ppid ${process.ppid}`);
});

test('processOn and hookOn with real lookups are off here: no Copilot app above a test', T, async () => {
  const { processOn, hookOn } = await loadGate();
  const env = {};
  assert.equal(processOn({ env }), false);
  assert.equal(processOn(), false);
  assert.equal(hookOn({ env }), false);
  assert.equal(hookOn(), false);
});

// ------------------------------------------------------------ clientNameOf

test('clientNameOf reads client_name from <home>/.copilot/session-state/<sessionId>/workspace.yaml', T, async (t) => {
  const { clientNameOf } = await loadGate();
  const { home } = homeDir(t);
  workspace(home, CHAT_1, 'github/autopilot');
  workspace(home, CHAT_2, 'github/cli');
  assert.equal(clientNameOf(CHAT_1, { home }), 'github/autopilot');
  assert.equal(clientNameOf(CHAT_2, { home }), 'github/cli');
  const upper = 'ABCDEF01-2345-4678-9ABC-DEF012345678';
  workspace(home, upper, 'github/cli');
  assert.equal(clientNameOf(upper, { home }), 'github/cli', 'a UUID in capitals');
});

test('clientNameOf returns a quoted value without its quotes', T, async (t) => {
  const { clientNameOf } = await loadGate();
  const { home } = homeDir(t);
  workspace(home, CHAT_1, '"github/cli"');
  workspace(home, CHAT_2, "'github/autopilot'");
  assert.equal(clientNameOf(CHAT_1, { home }), 'github/cli');
  assert.equal(clientNameOf(CHAT_2, { home }), 'github/autopilot');
});

test('clientNameOf is null for a missing file, no client_name line, an empty value or an indented line', T, async (t) => {
  const { clientNameOf } = await loadGate();
  const { home } = homeDir(t);
  assert.equal(clientNameOf(CHAT_1, { home }), null, 'no file');
  workspace(home, CHAT_1, null);
  assert.equal(clientNameOf(CHAT_1, { home }), null, 'no client_name line');
  workspace(home, CHAT_1, '');
  assert.equal(clientNameOf(CHAT_1, { home }), null, 'an empty value');
  workspace(home, CHAT_1, null, { raw: '' });
  assert.equal(clientNameOf(CHAT_1, { home }), null, 'an empty file');
  workspace(home, CHAT_1, null, { raw: `id: ${CHAT_1}\nnested:\n  client_name: github/cli\n` });
  assert.equal(clientNameOf(CHAT_1, { home }), null, 'only an indented client_name');
  workspace(home, CHAT_1, null, { raw: `id: ${CHAT_1}\nmy_client_name: github/cli\n` });
  assert.equal(clientNameOf(CHAT_1, { home }), null, 'another key ending in client_name');
  // workspace.yaml as a folder: unreadable.
  const dir = path.join(sessionStateDir(home, CHAT_2), 'workspace.yaml');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(clientNameOf(CHAT_2, { home }), null, 'unreadable');
  // The contrast: a top-level line is read.
  workspace(home, CHAT_1, null, { raw: `id: ${CHAT_1}\nnested:\n  x: 1\nclient_name: github/cli\n` });
  assert.equal(clientNameOf(CHAT_1, { home }), 'github/cli');
});

test('clientNameOf reads nothing for a sessionId that is not a UUID', T, async (t) => {
  const { clientNameOf } = await loadGate();
  const { home } = homeDir(t);
  // Records that would say github/cli, at the paths these ids would name.
  for (const id of ['chat-1', '1a2b3c4d1f2a4c3d9e8f0a1b2c3d4e5f', `${CHAT_1}x`, `x${CHAT_1}`, '1a2b3c4d-1f2a-4c3d-9e8f-0a1b2c3d4e5g']) {
    workspace(home, id, 'github/cli');
    assert.equal(clientNameOf(id, { home }), null, id);
  }
  // A path out of session-state.
  fs.mkdirSync(path.join(home, '.copilot', 'other'), { recursive: true });
  fs.writeFileSync(path.join(home, '.copilot', 'other', 'workspace.yaml'), 'client_name: github/cli\n');
  assert.equal(clientNameOf('../other', { home }), null, '../other');
  for (const id of ['', null, undefined, 42, {}]) assert.equal(clientNameOf(id, { home }), null, JSON.stringify(id));
});

// ------------------------------------------------------------ hookOn

test('hookOn: app ancestry and client_name github/autopilot, absent or with no line -> on', T, async (t) => {
  const { hookOn } = await loadGate();
  const { home } = homeDir(t);
  const on = (sessionId) => hookOn({ env: {}, sessionId, home, ...lookups(appAncestry()) });
  assert.equal(on(CHAT_1), true, 'no workspace.yaml: ancestry governs');
  workspace(home, CHAT_1, 'github/autopilot');
  assert.equal(on(CHAT_1), true, 'github/autopilot');
  workspace(home, CHAT_2, null);
  assert.equal(on(CHAT_2), true, 'no client_name line: ancestry governs');
  workspace(home, CHAT_2, '"github/autopilot"');
  assert.equal(on(CHAT_2), true, 'quoted github/autopilot');
});

test('hookOn: a client_name other than github/autopilot keeps it off, even under the app', T, async (t) => {
  const { hookOn } = await loadGate();
  const { home } = homeDir(t);
  for (const client of ['github/cli', '"github/cli"', "'github/cli'", 'github/vscode', 'github/autopilot2', 'github/Autopilot', 'autopilot']) {
    workspace(home, CHAT_1, client);
    assert.equal(hookOn({ env: {}, sessionId: CHAT_1, home, ...lookups(appAncestry()) }), false, client);
  }
});

test('hookOn: a non-UUID sessionId does not read the record, so ancestry governs', T, async (t) => {
  const { hookOn } = await loadGate();
  const { home } = homeDir(t);
  workspace(home, 'chat-1', 'github/cli');
  assert.equal(hookOn({ env: {}, sessionId: 'chat-1', home, ...lookups(appAncestry()) }), true);
  assert.equal(hookOn({ env: {}, sessionId: undefined, home, ...lookups(appAncestry()) }), true, 'no sessionId');
  assert.equal(hookOn({ env: {}, sessionId: 'chat-1', home, ...lookups(cliAncestry()) }), false, 'the contrast: CLI ancestry');
});

test('hookOn: github/autopilot does not turn on a CLI chat, a spoofed app or an Orca chat', T, async (t) => {
  const { hookOn } = await loadGate();
  const { home } = homeDir(t);
  workspace(home, CHAT_1, 'github/autopilot');
  assert.equal(hookOn({ env: {}, sessionId: CHAT_1, home, ...lookups(appAncestry()) }), true, 'the contrast');
  assert.equal(hookOn({ env: {}, sessionId: CHAT_1, home, ...lookups(cliAncestry()) }), false, 'CLI ancestry');
  assert.equal(
    hookOn({ env: {}, sessionId: CHAT_1, home, ...lookups(appAncestry({ parentExe: '/tmp/Applications/GitHub Copilot.app/Contents/MacOS/github' })) }),
    false,
    'spoofed app path',
  );
  const u = untouchable();
  assert.equal(hookOn({ env: { ORCA_PANE_KEY: '' }, sessionId: CHAT_1, home, pid: u.pid, exeOf: u.exeOf, parentOf: u.parentOf }), false, 'empty ORCA_PANE_KEY');
  assert.deepEqual(u.calls, [], 'no lookup under ORCA_');
});
