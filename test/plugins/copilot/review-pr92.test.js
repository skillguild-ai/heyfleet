// Tests for the review round of PR 92 (issue 87, task 36.3): the Copilot
// plugin's off-switch, plugins/copilot/scripts/gate.js, and its effect in the
// permissionRequest and preToolUse hooks.
//
// Requirement: work/issue-87-copilot-hooks/interface-round2.md; the review,
//   pull request 92 of the old repository
//   (must-fix 1: a record that names the CLI in another YAML spelling;
//   must-fix 2: the executable path must not be trimmed; should-fix: /bin/ps
//   whatever PATH holds; permissionRequest with no sessionId stays as it is).
// Spec: design.md "Copilot plugin" -> "Off-switch (desktop app only)".
// The record forms are in helpers.js. The `ps` answers are injected, but for
// one real lookup in a child process.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE } from '../../core/helpers/messages.js';
import {
  APP, RUNTIME, SHELL, CHAT_1, EMPTY, ALLOW, HEX32, scriptsDir,
  READABLE_FORMS, UNREAD_FORMS, ABSENT_FORMS,
  loadGate, loadPermissionRequest, loadPreToolUse,
  appAncestry, cliAncestry, lookups, workspace,
  preToolUseInput, permissionInput, copilotStore, ticketCount, envWithoutOrca,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const T = { timeout: 20_000 };
const CLIENTS = ['github/cli', 'github/autopilot'];

function homeDir(t) {
  const home = path.join(scratch(t, 'issue87-review-').dir, 'home');
  fs.mkdirSync(home);
  return home;
}

const on = () => ({ env: {}, ...lookups(appAncestry()) });

// Writes each record and gives what clientNameOf and hookOn (under the app)
// answer for it.
async function readRecord(home, raw) {
  const { clientNameOf, hookOn } = await loadGate();
  workspace(home, CHAT_1, null, { raw });
  return { name: clientNameOf(CHAT_1, { home }), on: hookOn({ sessionId: CHAT_1, home, ...on() }) };
}

// ============================================================ 1. the record's client_name

for (const [label, form] of READABLE_FORMS) {
  test(`PR 92 client_name is read: ${label} (github/cli off, github/autopilot on)`, T, async (t) => {
    const home = homeDir(t);
    assert.deepEqual(await readRecord(home, form('github/cli')), { name: 'github/cli', on: false });
    assert.deepEqual(await readRecord(home, form('github/autopilot')), { name: 'github/autopilot', on: true });
  });
}

for (const [label, form] of UNREAD_FORMS) {
  test(`PR 92 client_name is named but not read, so '' and off: ${label}`, T, async (t) => {
    const home = homeDir(t);
    for (const client of CLIENTS) {
      assert.deepEqual(await readRecord(home, form(client)), { name: '', on: false }, client);
    }
  });
}

for (const [label, form] of ABSENT_FORMS) {
  test(`PR 92 no client_name in the record, so null and ancestry governs: ${label}`, T, async (t) => {
    const { hookOn } = await loadGate();
    const home = homeDir(t);
    for (const client of CLIENTS) {
      assert.deepEqual(await readRecord(home, form(client)), { name: null, on: true }, client);
      assert.equal(hookOn({ env: {}, sessionId: CHAT_1, home, ...lookups(cliAncestry()) }), false, 'the command line stays off');
    }
  });
}

test('PR 92 a # with no blank before it belongs to a plain value', T, async (t) => {
  const home = homeDir(t);
  assert.deepEqual(await readRecord(home, 'client_name: github/autopilot#x\n'), { name: 'github/autopilot#x', on: false });
});

for (const text of ['client_name : github/cli', '"client_name": github/cli']) {
  test(`PR 92 a record with ${text} keeps permissionRequest and preToolUse off, and adds no ticket`, T, async (t) => {
    const { permissionRequestFor } = await loadPermissionRequest();
    const { preToolUseFor } = await loadPreToolUse();
    const s = scratch(t, 'issue87-review-');
    const home = path.join(s.dir, 'home');
    const { store } = copilotStore(s, home);
    const ask = (toolName) => permissionRequestFor({ input: permissionInput({ toolName }), home, ...on() });
    const call = (toolName) => preToolUseFor({ input: preToolUseInput({ toolName, toolArgs: {} }), home, now: NOW, ...on() });

    workspace(home, CHAT_1, null, { raw: `id: ${CHAT_1}\n${text}\nsummary: x\n` });
    for (const tool of ['whoami', 'send', 'inbox']) {
      assert.equal(ask(`agent-msg/${tool}`), EMPTY, `permissionRequest ${tool}`);
      assert.equal(call(`agent-msg-${tool}`), EMPTY, `preToolUse ${tool}`);
    }
    assert.equal(ticketCount(store), 0, 'no ticket');

    // The other direction: the app's client in the same form, with a comment.
    workspace(home, CHAT_1, null, { raw: `id: ${CHAT_1}\n${text.replace('github/cli', 'github/autopilot')} # desktop\nsummary: x\n` });
    assert.equal(ask('agent-msg/inbox'), ALLOW);
    assert.match(JSON.parse(call('agent-msg-inbox')).modifiedArgs?.chat_ticket ?? '', HEX32);
    assert.equal(ticketCount(store), 1);
  });
}

// ============================================================ 2. the lookups

// A stand-in for spawnSync. `answer(field, pid)` gives the stdout text, or an
// object to merge into the result. stdout is a string when an encoding was
// asked for, else a Buffer, as spawnSync gives it.
function fakeRun(answer) {
  const calls = [];
  const run = (command, args, options) => {
    calls.push([command, args]);
    const got = answer(args[1], Number(args[3]));
    const { stdout = '', ...rest } = typeof got === 'string' ? { stdout: got } : got;
    const encoding = options?.encoding;
    const out = stdout === null || (encoding && encoding !== 'buffer') ? stdout : Buffer.from(stdout);
    return { pid: 4242, status: 0, signal: null, stdout: out, stderr: '', ...rest };
  };
  return { run, calls };
}

// A procDir that does not exist: the ps road on every system.
const noProc = (t) => path.join(scratch(t, 'issue87-review-').dir, 'no-proc');

test('PR 92 exeOf and parentOf run exactly /bin/ps with their own arguments', T, async (t) => {
  const { exeOf, parentOf } = await loadGate();
  const procDir = noProc(t);
  const f = fakeRun((field) => (field === 'comm=' ? `${SHELL}\n` : '  400\n'));
  assert.equal(exeOf(500, { procDir, run: f.run }), SHELL);
  assert.deepEqual(f.calls, [['/bin/ps', ['-o', 'comm=', '-p', '500']]]);
  f.calls.length = 0;
  assert.equal(parentOf(500, { procDir, run: f.run }), 400);
  assert.deepEqual(f.calls, [['/bin/ps', ['-o', 'ppid=', '-p', '500']]]);
});

test('PR 92 exeOf removes only the final line ending of the ps answer', T, async (t) => {
  const { exeOf } = await loadGate();
  const procDir = noProc(t);
  const cases = [
    [`${APP}\n`, APP],
    [APP, APP],
    [`${APP} \n`, `${APP} `],
    [`${APP}  \n`, `${APP}  `],
    [` ${APP}\n`, ` ${APP}`],
    [`${APP}\t\n`, `${APP}\t`],
    [`${APP}\n\n`, `${APP}\n`],
    ['', null],
    ['\n', null],
  ];
  for (const [stdout, expected] of cases) {
    assert.equal(exeOf(500, { procDir, run: fakeRun(() => stdout).run }), expected, JSON.stringify(stdout));
  }
});

test('PR 92 parentOf takes one whole number, blanks around it allowed, else null', T, async (t) => {
  const { parentOf } = await loadGate();
  const procDir = noProc(t);
  const cases = [
    ['500\n', 500], ['  500\n', 500], ['  500  \n', 500], ['500', 500], ['    1\n', 1],
    ['', null], ['\n', null], ['   \n', null], ['abc\n', null], ['500 600\n', null], ['500\n600\n', null],
    ['500x\n', null], ['5.5\n', null], ['0x1f4\n', null], ['1e3\n', null],
  ];
  for (const [stdout, expected] of cases) {
    assert.equal(parentOf(400, { procDir, run: fakeRun(() => stdout).run }), expected, JSON.stringify(stdout));
  }
});

// A process tree as ps reports it: shell 600 -> runtime 500 -> `app` 400.
const psTree = (app) => {
  const rows = { 600: [SHELL, 500], 500: [RUNTIME, 400], 400: [app, 1] };
  return (field, pid) => (field === 'comm=' ? `${rows[pid][0]}\n` : `  ${rows[pid][1]}\n`);
};

// processOn over the real lookups, each answered by `run`.
async function onWith(procDir, run) {
  const { processOn, exeOf, parentOf } = await loadGate();
  return processOn({
    env: {},
    pid: 600,
    exeOf: (pid) => exeOf(pid, { procDir, run }),
    parentOf: (pid) => parentOf(pid, { procDir, run }),
  });
}

test('PR 92 processOn over the ps lookups: on for the exact app path, off for that path plus a space', T, async (t) => {
  const procDir = noProc(t);
  assert.equal(await onWith(procDir, fakeRun(psTree(APP)).run), true, 'the exact path');
  for (const app of [`${APP} `, ` ${APP}`, `${APP}\t`, `${APP}\n`]) {
    assert.equal(await onWith(procDir, fakeRun(psTree(app)).run), false, JSON.stringify(app));
  }
});

test('PR 92 a failing ps gives null from both lookups, and processOn is off', T, async (t) => {
  const { exeOf, parentOf } = await loadGate();
  const procDir = noProc(t);
  const good = psTree(APP);
  const error = Object.assign(new Error('spawnSync /bin/ps ENOENT'), { code: 'ENOENT' });
  // Each failure keeps a good stdout where it can, so only the failure sign tells.
  const failures = {
    'status 1': (field, pid) => ({ stdout: good(field, pid), status: 1 }),
    'killed by a signal': (field, pid) => ({ stdout: good(field, pid), status: null, signal: 'SIGTERM' }),
    'a spawn error': () => ({ stdout: null, stderr: null, status: null, error }),
    'an error beside a good answer': (field, pid) => ({ stdout: good(field, pid), error }),
    'run throws': () => { throw error; },
  };
  for (const [name, answer] of Object.entries(failures)) {
    const { run, calls } = fakeRun(answer);
    assert.equal(exeOf(600, { procDir, run }), null, `exeOf, ${name}`);
    assert.equal(parentOf(600, { procDir, run }), null, `parentOf, ${name}`);
    assert.equal(calls.length, 2, `${name}: run was asked each time`);
    assert.equal(await onWith(procDir, run), false, `processOn, ${name}`);
  }
});

test('PR 92 the /proc road: the exe link unchanged, the ppid field of stat, and no ps', { ...T, skip: process.platform === 'win32' }, async (t) => {
  const { exeOf, parentOf } = await loadGate();
  const { dir } = scratch(t, 'issue87-review-');
  const proc = (name, app) => {
    const procDir = path.join(dir, name);
    const rows = [[600, '(sh)', SHELL, 500], [500, '(copilot) S 7 (x) y)', RUNTIME, 400], [400, '(github)', app, 1]];
    for (const [pid, comm, exe, ppid] of rows) {
      fs.mkdirSync(path.join(procDir, String(pid)), { recursive: true });
      fs.symlinkSync(exe, path.join(procDir, String(pid), 'exe'));
      fs.writeFileSync(path.join(procDir, String(pid), 'stat'), `${pid} ${comm} S ${ppid} 11 12 0 -1 4194560 100 0\n`);
    }
    return procDir;
  };
  const { run, calls } = fakeRun(() => { throw new Error('ps must not run'); });
  const exact = proc('exact', APP);
  assert.equal(exeOf(400, { procDir: exact, run }), APP);
  assert.equal(parentOf(500, { procDir: exact, run }), 400, 'a command name with spaces and )');
  assert.equal(await onWith(exact, run), true, 'the exact path');
  const spaced = proc('spaced', `${APP} `);
  assert.equal(exeOf(400, { procDir: spaced, run }), `${APP} `, 'the space stays');
  assert.equal(await onWith(spaced, run), false, 'the path plus a space');
  assert.deepEqual(calls, [], 'ps was not run');
});

test('PR 92 a procDir with no entry for the pid falls back to /bin/ps', T, async (t) => {
  const { exeOf, parentOf } = await loadGate();
  const procDir = path.join(scratch(t, 'issue87-review-').dir, 'proc');
  fs.mkdirSync(path.join(procDir, '1'), { recursive: true }); // another pid only
  const f = fakeRun(psTree(APP));
  assert.equal(exeOf(400, { procDir, run: f.run }), APP);
  assert.equal(parentOf(500, { procDir, run: f.run }), 400);
  assert.deepEqual(f.calls, [
    ['/bin/ps', ['-o', 'comm=', '-p', '400']],
    ['/bin/ps', ['-o', 'ppid=', '-p', '500']],
  ]);
  assert.equal(await onWith(procDir, f.run), true, 'processOn over the fallback');
});

test('PR 92 the real lookups work with an empty PATH', { ...T, skip: process.platform === 'win32' }, () => {
  const code = `
    const { exeOf, parentOf } = await import(${JSON.stringify(pathToFileURL(path.join(scriptsDir, 'gate.js')).href)});
    console.log(JSON.stringify({ exe: exeOf(process.pid), parent: parentOf(process.pid), ppid: process.ppid }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: envWithoutOrca({ PATH: '' }), encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL',
  });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.equal(got.ppid, process.pid, 'set-up: the child is ours');
  assert.equal(got.parent, process.pid, 'parentOf');
  assert.equal(path.basename(got.exe ?? ''), path.basename(process.execPath), `exeOf gave ${got.exe}`);
});

test('PR 92 processOn calls injected lookups with the pid alone', T, async () => {
  const { processOn } = await loadGate();
  const app = appAncestry();
  const counts = [];
  const spy = (fn) => (...args) => { counts.push(args.length); return fn(...args); };
  assert.equal(processOn({ env: {}, pid: app.pid, exeOf: spy(app.exeOf), parentOf: spy(app.parentOf) }), true);
  assert.deepEqual([...new Set(counts)], [1]);
});

// ============================================================ 3. permissionRequest with no sessionId

test('PR 92 permissionRequest with no sessionId, or one that is not a UUID, goes by ancestry', T, async (t) => {
  const { permissionRequestFor } = await loadPermissionRequest();
  const home = homeDir(t);
  // A record at the path the non-UUID id would name: it is not read.
  workspace(home, 'chat-1', 'github/cli');
  for (const sessionId of [undefined, null, '', 'chat-1']) {
    const ask = (toolName, gate) => permissionRequestFor({ input: permissionInput({ sessionId, toolName }), home, ...gate });
    const id = JSON.stringify(sessionId);
    for (const toolName of ['agent-msg/whoami', 'agent-msg/send', 'agent-msg/inbox']) {
      assert.equal(ask(toolName, on()), ALLOW, `${toolName}, sessionId ${id}, the app`);
      assert.equal(ask(toolName, { env: {}, ...lookups(cliAncestry()) }), EMPTY, `${toolName}, sessionId ${id}, the command line`);
      for (const value of ['', 'pane-1']) {
        assert.equal(ask(toolName, { ...on(), env: { ORCA_PANE_KEY: value } }), EMPTY, `${toolName}, sessionId ${id}, ORCA_PANE_KEY ${JSON.stringify(value)}`);
      }
    }
    for (const gate of [on(), { env: {}, ...lookups(cliAncestry()) }, { ...on(), env: { ORCA_PANE_KEY: '' } }]) {
      assert.equal(ask('agent-msg/friends', gate), EMPTY, `friends, sessionId ${id}`);
    }
  }
});
