// A launch that the tool server did not ask for opens nothing (2026-12-28).
//
// Requirement: openspec/specs/harness-plugins/spec.md "Codex plugin in the
// Codex app": "The process SHALL run only when the tool server that started
// it asked for it ... which it SHALL check before it opens anything of
// Heyfleet; run in any other way, it SHALL do nothing", and the scenario "The
// process run by hand" (started in any other way than by a tool server of the
// plugin that asked for it, or for another process than the app's own bundled
// codex app-server, it SHALL end at once, open nothing of Heyfleet and start
// no mailroom). The reviews of the change (2026-12-28) found that a valid
// app-server and an unclaimed token still made the process read the setup and
// upgrade an older store: first with the token in the environment, then from
// any parent, then from any process under the app-server that is not this
// plugin's tool server.
//
// The interface these tests are written against (the second review):
// - The token travels only on the process's Node IPC channel (spawn with stdio
//   [..., 'ipc']). Once its checks hold, the script listens and asks
//   { ask: 'token' }; the tool server answers with one message { token } and
//   keeps listening for a later { refused } (the fourth review). receiveToken({ proc, waitMs }) gives the answer's token
//   (a nonempty string), or null: no channel, the channel closed, another
//   answer, or none within waitMs.
// - Before it asks, and before anything of Heyfleet is read, main(argv, deps)
//   checks its launcher with deps.launcherOf(deps.ppid) (left out: the export
//   launcherOf(pid), from ps and lsof; deps.ppid left out: process.ppid). It
//   gives { parentPid, executable, script } (the real paths of the launching
//   process's executable and of its script, resolved against its working
//   folder) or null. On macOS (the third review, 2026-12-28) the script is the
//   whole rest of ps's argument string after the exec path and one space,
//   spaces included; on Linux it is argv[1] of /proc/<pid>/cmdline. The launch goes on only when parentPid is the
//   pid of --app-server, executable is the real path of process.execPath, and
//   script is the real path of this plugin's scripts/server.js; then
//   deps.lookUp(appServerPid) must be the app's bundled codex app-server.
// - When a check fails, it sends one message { refused: <reason> } instead of
//   the ask (in-process to deps.report(message)), closes the channel and gives
//   'off': 'lookup-failed' (launcherOf or lookUp gave null or threw),
//   'launcher', 'app-server'. Under Orca, or with no valid --app-server, it
//   sends nothing and gives 'off'.
// - main passes lookUp, alive, clock, every, renewMs, watchEveryMs,
//   lookCloserMs, staleMs, pubsub, makePubSub, tokens, certs, queue and log on
//   to startCodexMailroom. A token in the environment counts for nothing.
// - main looks the app-server up before the ask and hands that look to
//   startCodexMailroom as the option seen, which stays the identity that the
//   later looks every lookCloserMs must match (executable and start time).
//   Given seen, startCodexMailroom still checks isAppServer(seen), and right
//   before it reads the setup it checks again: alive(appServerPid) true and
//   one fresh lookUp(appServerPid) the same process as seen. Else it gives
//   { running: false, reason }: 'app-server-gone' (not alive, or another
//   process at the pid), 'lookup-failed' (the fresh look null or a throw),
//   with nothing read or opened. main reports { refused: <that reason> }
//   then and gives 'off'; 'not-set-up', 'not-asked' and 'already-running'
//   stay unreported. Without seen it looks up once itself (the fourth review,
//   2026-12-28).
// - receiveToken({ proc, waitMs, keepOpen }): with keepOpen true a token
//   leaves the channel open; every null still closes it.
// - launcherOf(pid, { ps, cwdOf }): with ps given, the ps branch on every
//   system; ps(pid, field) for 'ppid=', 'comm=', 'args=' gives what /bin/ps
//   -ww -o <field> -p <pid> prints, or null. null when the parent pid, the
//   exec path or the working folder cannot be read or the exec path names no
//   file; else script null when args does not start with exactly the exec
//   path and one space, or its rest names no file.
//
// Written from the requirement and the interface only, before the code.
// macOS only for the real processes, like mailroom-process-spawn.test.js: the
// stand-in app-server is this Node run through a symlink at
// <scratch>/ChatGPT.app/Contents/Resources/codex-cli/codex, with the word
// app-server among its arguments, so that lookUpProcess sees the app's bundled
// app-server (chain.js). A relay under it is a process that is not this
// plugin's tool server. HOME is a scratch home and PATH an empty scratch
// folder, so no gcloud is found. Every child is stopped at the end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as mailroomModule from '../../../plugins/codex/scripts/mailroom.js';
import {
  PROCESS_KEY, readMailroomProcess, claimMailroomProcess, lookUpProcess, isAppServer, main, startCodexMailroom, receiveToken,
} from '../../../plugins/codex/scripts/mailroom.js';
import { scratch, waitFor, requireProcessList } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import {
  APP_CODEX, FAST, makeHome, codexStore, codexStoreFile, envWithoutOrca, within, listTree, pluginDir, scriptsDir, TOKENS, queueRecorder,
} from './helpers.js';
import { appServerChain } from './chain.js';
import { olderStore, storeUntouched, assertSameStore } from './older-store.js';

const skip = process.platform !== 'darwin' ? 'macOS only: on Linux the gate reads /proc/<pid>/exe' : false;
const SCRIPT = path.join(scriptsDir, 'mailroom.js');
const SERVER = path.join(scriptsDir, 'server.js');
const requireHere = createRequire(import.meta.url);
// Many node starts on a busy machine: the bound only stops a broken run.
const OPTIONS = { skip, timeout: 240_000 };
const EXIT_BOUND_MS = 45_000;
// The variable that carried the token before 2026-12-28: it must count for nothing now.
const OLD_TOKEN_VAR = 'HEYFLEET_CODEX_MAILROOM_TOKEN';
const UNCLAIMED = 'ab12cd34ab12cd34ab12cd34ab12cd34';

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const rawRow = (store) => store.getState(PROCESS_KEY);

// The launcher of a launch by this plugin's own tool server, under the app-server appServerPid.
const toolServerLauncher = (appServerPid) => ({
  parentPid: appServerPid,
  executable: fs.realpathSync(process.execPath),
  script: fs.realpathSync(SERVER),
});

// Each way of starting the script through a relay under the stand-in
// app-server, a process that is not this plugin's tool server: [what,
// handshake]. undefined = no IPC channel at all (run by hand, by the test);
// { close: 'before-ask' } = the channel closed at once; { close: 'after-ask' }
// = closed at the script's first message; { answer } = that answer to an ask,
// then the channel closed.
const NOT_A_HANDSHAKE = [
  ['run by hand: no IPC channel', undefined],
  ['a relay that closes the channel at once', { close: 'before-ask' }],
  ['a relay that closes the channel at the first message', { close: 'after-ask' }],
  ['a relay that would answer an empty token', { answer: { token: '' } }],
  ['a relay that would answer a bare string', { answer: UNCLAIMED }],
  ['a relay that would answer with no token', { answer: { hello: 'kq' } }],
  ['a relay that would answer a token that is not a string', { answer: { token: 1234 } }],
  ['a relay that would answer an unclaimed token', { answer: { token: UNCLAIMED } }],
];
// The relays whose channel is open when the script starts: the script says
// { refused: 'launcher' } on it.
const hears = (handshake) => handshake !== undefined && handshake.close !== 'before-ask';
const modeOf = (handshake) => (handshake.close ? `close-${handshake.close}` : 'answer');

// Every child started here, killed (SIGKILL) when the test ends, pass or fail;
// only the test's own children, and only while they run.
function children(t, s) {
  const all = [];
  s.onCleanup(() => {
    for (const c of all) if (c.proc.exitCode === null && c.proc.signalCode === null) c.proc.kill('SIGKILL');
  });
  t.after(async () => {
    await Promise.all(all.map(async (c) => {
      if (c.proc.exitCode === null && c.proc.signalCode === null) c.proc.kill('SIGKILL');
      await c.exited;
    }));
  });
  return (file, args, options) => {
    const proc = spawn(file, args, options);
    const c = { proc, stdout: '', stderr: '' };
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (d) => { c.stdout += d; });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (d) => { c.stderr += d; });
    proc.on('error', () => {}); // a send on a channel the script already closed
    c.exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
    all.push(c);
    return c;
  };
}

// The test's own side of a channel to a script that the test started itself:
// answers the script's ask with answer, if it asks. c.asked is the script's
// first message, or null while none came.
function answerIfAsked(c, answer) {
  const { proc } = c;
  c.asked = null;
  const close = () => {
    try {
      if (proc.connected) proc.disconnect();
    } catch {
      // already closed
    }
  };
  proc.once('message', (message) => {
    c.asked = message;
    if (message?.ask !== 'token') {
      close();
      return;
    }
    try {
      proc.send(answer, close);
    } catch {
      close();
    }
  });
}

function assertRefused(child, handshake, what) {
  if (!hears(handshake)) return;
  assert.deepEqual(child.messages ?? [child.asked], [{ refused: 'launcher' }], `${what}: the script's one message is { refused: 'launcher' }, never { ask: 'token' }`);
}

// A scratch world: an empty PATH folder, the stand-in app-server of a chain,
// and run() to start the script for a home with a token in its environment
// (envToken) and a handshake (see NOT_A_HANDSHAKE): with no handshake straight
// from the test, with one through a relay. direct() starts it straight from
// the test (the wrong launcher), with an IPC channel when answer is given.
async function world(t) {
  requireProcessList({ tool: 'ps', pids: [process.pid] });
  const s = scratch(t, 'issue146-launch-');
  const start = children(t, s);
  const emptyPath = path.join(s.dir, 'empty-path');
  fs.mkdirSync(emptyPath);
  const chain = appServerChain(s, start, { emptyPath });
  const { app } = chain;
  await waitFor(() => isAppServer(lookUpProcess(app.proc.pid)), {
    timeoutMs: 20_000, what: 'set-up: lookUpProcess to see the stand-in as the app-server',
  });
  const args = ['--app-server', String(app.proc.pid)];
  const envFor = (home, envToken) => {
    const env = envWithoutOrca({ HOME: home, PATH: emptyPath });
    delete env.NODE_TEST_CONTEXT; // the script is not a test file
    delete env[OLD_TOKEN_VAR];
    if (envToken !== undefined) env[OLD_TOKEN_VAR] = envToken;
    return env;
  };
  const direct = (home, { envToken, ipc = false, answer } = {}) => {
    const child = start(process.execPath, [SCRIPT, ...args], {
      cwd: pluginDir, env: envFor(home, envToken), stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    });
    child.asked = null;
    if (ipc) answerIfAsked(child, answer);
    return child;
  };
  const run = (home, { envToken, handshake } = {}) => {
    if (handshake === undefined) return direct(home, { envToken });
    return chain.launch({
      script: SCRIPT, args, env: envFor(home, envToken), cwd: pluginDir, mode: modeOf(handshake), answer: handshake.answer,
    });
  };
  const setUp = (name = 'home') => makeHome(s, name, 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  return { s, start, app, run, direct, emptyPath, setUp };
}

async function exitsAtOnce(child, what) {
  const { code, signal } = await within(child.exited, EXIT_BOUND_MS, `${what}: the process to exit by itself`);
  assert.equal(signal, null, `${what}: no signal; stderr: ${child.stderr}`);
  assert.equal(code, 0, `${what}: exit code 0; stderr: ${child.stderr}`);
  assert.equal(child.stdout, '', `${what}: nothing on stdout`);
}

// Waits for the script to exit by itself, and fails as soon as it writes the
// row or takes the lease instead (so a script that runs fails at once, for
// that reason, and not at the bound).
async function exitsTouchingNothing(child, store, raw, what) {
  await waitFor(() => {
    if (rawRow(store) !== raw) throw new Error(`${what}: the row was written instead of an exit at once: ${rawRow(store)}`);
    if (holderOf(store) !== null) throw new Error(`${what}: the lease was taken instead of an exit at once`);
    return child.proc.exitCode !== null || child.proc.signalCode !== null;
  }, { timeoutMs: EXIT_BOUND_MS, intervalMs: 5, what: `${what}: the process to exit by itself` });
  await exitsAtOnce(child, what);
}

function assertNoStore(home, what) {
  const file = codexStoreFile(home);
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    assert.equal(fs.existsSync(f), false, `${what}: ${path.basename(f)} must not be created (a launch the tool server did not ask for opens nothing)`);
  }
}

// Waits for the script to exit by itself, and fails as soon as the older store
// gets a -wal or -shm or changes instead (looked for every millisecond while
// the script runs).
async function exitsLeavingStore(child, old, what) {
  await waitFor(() => storeUntouched(old, what, () => `; the script's first message: ${JSON.stringify(child.messages?.[0] ?? child.asked)}`)
    && (child.proc.exitCode !== null || child.proc.signalCode !== null), {
    timeoutMs: EXIT_BOUND_MS, intervalMs: 1, what: `${what}: the process to exit by itself`,
  });
  await exitsAtOnce(child, what);
  assertSameStore(old, what);
}

// ============================================================ not this plugin's tool server

test('the reviewer\'s case: a full setup, no store, the stand-in app-server and an unclaimed token in the environment, launched by a process that is not this plugin\'s tool server, exits 0 at once, says { refused: launcher } where it has a channel, and creates no store, -wal or -shm', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  for (const [what, handshake] of NOT_A_HANDSHAKE) {
    const child = w.run(b.home, { envToken: UNCLAIMED, handshake });
    await exitsAtOnce(child, what);
    assertNoStore(b.home, what);
    assertRefused(child, handshake, what);
    assert.deepEqual(listTree(b.home), before, `${what}: nothing created or removed under home`);
  }
});

test('with a store and a claimed token in the environment, launched by a process that is not this plugin\'s tool server, it exits 0 at once: the row, the lease and the files stay as they were', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = codexStore(w.s, b.home);
  ctx.lease.release();
  for (const [what, handshake] of NOT_A_HANDSHAKE) {
    // A fresh claim for each case, so the row is current while the case runs.
    ctx.store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY);
    const claimed = claimMailroomProcess(ctx.store);
    assert.ok(claimed, `set-up: ${what}: a claimed token`);
    const raw = rawRow(ctx.store);
    const files = listTree(b.home);
    const child = w.run(b.home, { envToken: claimed, handshake: handshake?.answer?.token === UNCLAIMED ? { answer: { token: claimed } } : handshake });
    await exitsTouchingNothing(child, ctx.store, raw, `${what} (claimed token in the environment)`);
    assertRefused(child, handshake, what);
    assert.equal(rawRow(ctx.store), raw, `${what}: the row is not renewed`);
    assert.equal(holderOf(ctx.store), null, `${what}: the lease not taken`);
    assert.deepEqual(listTree(b.home), files, `${what}: no file created or removed under home`);
  }
});

test('the real script started by a parent that is not a tool server of the app-server (the test itself), with a full setup, the stand-in app-server and a closed older store: it exits 0 at once, says { refused: launcher } and never asks, and leaves the store byte for byte as it was', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const old = olderStore(w.s, b.home);
  const before = listTree(b.home);
  const cases = [
    ['no IPC channel, no token in the environment', {}],
    ['an IPC channel that answers the claimed token if asked', { ipc: true, answer: { token: old.token } }],
    ['the claimed token in the environment, no IPC channel', { envToken: old.token }],
    ['the claimed token in the environment and on an IPC channel if asked', { envToken: old.token, ipc: true, answer: { token: old.token } }],
  ];
  for (const [what, how] of cases) {
    const child = w.direct(b.home, how);
    await exitsLeavingStore(child, old, what);
    if (how.ipc) assert.deepEqual(child.asked, { refused: 'launcher' }, `${what}: the script says { refused: 'launcher' } and never asks for a token (its first message: ${JSON.stringify(child.asked)})`);
    assert.deepEqual(listTree(b.home), before, `${what}: nothing created or removed under home`);
  }
});

// ============================================================ launcherOf

// The argument string that ps shows for pid, once it shows the given text.
async function argsShowing(pid, text, what) {
  requireProcessList({ tool: 'ps', pids: [process.pid] });
  let args = '';
  await waitFor(() => {
    args = (spawnSync('/bin/ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? '').replace(/\n$/, '');
    return args.includes(text);
  }, { timeoutMs: 20_000, what: `set-up: ps to show ${what}` });
  return args;
}

// A scratch folder with a sleeper script, and a start of real children that
// are stopped at the end.
function launcherWorld(t, prefix) {
  requireProcessList({ tool: 'ps', pids: [process.pid] });
  const s = scratch(t, prefix);
  const start = children(t, s);
  const sleeper = path.join(s.dir, 'sleeper.cjs');
  fs.writeFileSync(sleeper, 'setInterval(() => {}, 1e6);\n');
  return { s, start, sleeper };
}

test('launcherOf(pid) gives the parent pid, the real path of the executable and the real path of the script (the rest of the command line after the executable, resolved against its working folder), and null for a pid that does not exist', OPTIONS, async (t) => {
  assert.equal(typeof mailroomModule.launcherOf, 'function', 'mailroom.js exports launcherOf');
  const w = launcherWorld(t, 'issue146-launcher-');
  // Started with a relative script path, from its own working folder.
  const child = w.start(process.execPath, ['sleeper.cjs'], { cwd: w.s.dir, stdio: 'ignore' });
  await argsShowing(child.proc.pid, 'sleeper.cjs', 'the sleeper');
  assert.deepEqual(mailroomModule.launcherOf(child.proc.pid), {
    parentPid: process.pid,
    executable: fs.realpathSync(process.execPath),
    script: fs.realpathSync(w.sleeper),
  }, 'the launcher of a node run of a script');
  assert.equal(mailroomModule.launcherOf(2 ** 22 + 12_345), null, 'null for a pid that does not exist');
});

test('launcherOf(pid) of a Node run from a folder whose path has a space gives the real path of that Node and the script', OPTIONS, async (t) => {
  const w = launcherWorld(t, 'issue146-launcher-node-space-');
  const nodeBin = path.join(w.s.dir, 'node bin');
  fs.mkdirSync(nodeBin);
  const node = path.join(nodeBin, 'node');
  fs.symlinkSync(process.execPath, node);
  const child = w.start(node, ['sleeper.cjs'], { cwd: w.s.dir, stdio: 'ignore' });
  const args = await argsShowing(child.proc.pid, 'sleeper.cjs', 'the sleeper');
  assert.ok(args.startsWith(`${node} `), `set-up: ps shows the Node path with its space first (got ${JSON.stringify(args)})`);
  assert.deepEqual(mailroomModule.launcherOf(child.proc.pid), {
    parentPid: process.pid,
    executable: fs.realpathSync(process.execPath),
    script: fs.realpathSync(w.sleeper),
  }, 'the real Node and the sleeper, for a Node path with a space');
});

test('launcherOf(pid) of a Node run of an absolute script path with a space gives the real path of that script', OPTIONS, async (t) => {
  const w = launcherWorld(t, 'issue146-launcher-script-space-');
  const dir = path.join(w.s.dir, 'script dir');
  fs.mkdirSync(dir);
  const script = path.join(dir, 'sleeper.cjs');
  fs.copyFileSync(w.sleeper, script);
  const child = w.start(process.execPath, [script], { cwd: w.s.dir, stdio: 'ignore' });
  const args = await argsShowing(child.proc.pid, 'sleeper.cjs', 'the sleeper');
  assert.ok(args.endsWith(` ${script}`), `set-up: ps shows the script path with its space (got ${JSON.stringify(args)})`);
  assert.deepEqual(mailroomModule.launcherOf(child.proc.pid), {
    parentPid: process.pid,
    executable: fs.realpathSync(process.execPath),
    script: fs.realpathSync(script),
  }, 'the script with a space in its path');
});

test('launcherOf(pid) of a command line that only looks like a run of the script gives null, or another script: extra arguments after it, and a script whose name only starts with the name', OPTIONS, async (t) => {
  const w = launcherWorld(t, 'issue146-launcher-alike-');
  fs.copyFileSync(w.sleeper, path.join(w.s.dir, 'sleeper.cjs.old'));
  for (const [what, args] of [
    ['one extra argument', ['sleeper.cjs', '--x']],
    ['two extra arguments', ['sleeper.cjs', 'one', 'two']],
    ['a script whose name only starts with the name', ['sleeper.cjs.old']],
  ]) {
    const child = w.start(process.execPath, args, { cwd: w.s.dir, stdio: 'ignore' });
    await argsShowing(child.proc.pid, args[0], `the sleeper (${what})`);
    const got = mailroomModule.launcherOf(child.proc.pid);
    assert.ok(got === null || got.script !== fs.realpathSync(w.sleeper), `${what}: null, or a script that is not the sleeper (got ${JSON.stringify(got)})`);
    child.proc.kill('SIGKILL');
    await child.exited;
  }
});

test('launcherOf(pid) of a process whose argv[0] differs from its executable gives null, or an executable that is not this Node', OPTIONS, async (t) => {
  const w = launcherWorld(t, 'issue146-launcher-argv0-');
  {
    // A name that is no file: as the review asks, null.
    const child = w.start(process.execPath, ['sleeper.cjs'], { cwd: w.s.dir, stdio: 'ignore', argv0: 'other-name' });
    await argsShowing(child.proc.pid, 'sleeper.cjs', 'the sleeper (argv[0] other-name)');
    assert.equal(mailroomModule.launcherOf(child.proc.pid), null, 'argv[0] other-name: null');
    child.proc.kill('SIGKILL');
    await child.exited;
  }
  {
    // An argv[0] that names another existing program: macOS ps shows it as
    // the exec path, so at least the executable must not be this Node.
    const child = w.start(process.execPath, ['sleeper.cjs'], { cwd: w.s.dir, stdio: 'ignore', argv0: '/bin/sh' });
    await argsShowing(child.proc.pid, 'sleeper.cjs', 'the sleeper (argv[0] /bin/sh)');
    const got = mailroomModule.launcherOf(child.proc.pid);
    assert.ok(got === null || got.executable !== fs.realpathSync(process.execPath), `argv[0] /bin/sh: null, or not this Node (got ${JSON.stringify(got)})`);
    child.proc.kill('SIGKILL');
    await child.exited;
  }
});

// ============================================================ launcherOf through its ps seam, on every system

// A ps stand-in that prints the given fields for the pid PS_PID, and nothing
// (null) for any other pid or field; the calls are recorded.
const PS_PID = 2 ** 22 + 23_456; // no such process: only the stand-in knows it
function fakePs(fields) {
  const calls = [];
  const ps = (pid, field) => {
    calls.push([pid, field]);
    if (pid !== PS_PID) return null;
    return Object.hasOwn(fields, field) ? fields[field] : null;
  };
  return { ps, calls };
}

// The same length as the text, and different in its last character.
const sameLengthOther = (text) => `${text.slice(0, -1)}${text.endsWith('x') ? 'y' : 'x'}`;

test('launcherOf(pid, { ps, cwdOf }) reads the launcher through the given ps on every system: the script is the rest of args only after exactly the exec path of comm and one space', { timeout: 60_000 }, async (t) => {
  const node = process.execPath;
  const server = fs.realpathSync(SERVER);
  const good = { parentPid: process.pid, executable: fs.realpathSync(node), script: server };
  const cwdOf = (pid) => (pid === PS_PID ? scriptsDir : null);
  const cases = [
    ['comm and args agree, with an absolute script', { 'ppid=': String(process.pid), 'comm=': node, 'args=': `${node} ${SERVER}` }, good],
    ['comm and args agree, with a script relative to the working folder', { 'ppid=': String(process.pid), 'comm=': node, 'args=': `${node} ./server.js` }, good],
    ['args starts with another string of the length of comm, then one space and the real server.js', { 'ppid=': String(process.pid), 'comm=': node, 'args=': `${sameLengthOther(node)} ${SERVER}` }, { ...good, script: null }],
    ['args starts with comm and no space before the script', { 'ppid=': String(process.pid), 'comm=': node, 'args=': `${node}${SERVER}` }, { ...good, script: null }],
    ['args is the exec path alone', { 'ppid=': String(process.pid), 'comm=': node, 'args=': node }, { ...good, script: null }],
    ['args holds an extra argument after the script', { 'ppid=': String(process.pid), 'comm=': node, 'args=': `${node} ${SERVER} --x` }, { ...good, script: null }],
    ['comm names no file', { 'ppid=': String(process.pid), 'comm=': 'other-name', 'args=': `other-name ${SERVER}` }, null],
    ['no parent pid', { 'comm=': node, 'args=': `${node} ${SERVER}` }, null],
    ['no exec path', { 'ppid=': String(process.pid), 'args=': `${node} ${SERVER}` }, null],
  ];
  for (const [what, fields, expected] of cases) {
    const { ps, calls } = fakePs(fields);
    let got;
    try {
      got = mailroomModule.launcherOf(PS_PID, { ps, cwdOf });
    } catch (error) {
      got = { threw: error.message };
    }
    assert.deepEqual(got, expected, `${what} (got ${JSON.stringify(got)})`);
    assert.ok(calls.length > 0, `${what}: the given ps is used`);
    assert.ok(calls.every(([pid, field]) => pid === PS_PID && ['ppid=', 'comm=', 'args='].includes(field)), `${what}: ps is asked only for ppid=, comm= or args= of the pid (calls: ${JSON.stringify(calls)})`);
  }
  {
    const { ps } = fakePs({ 'ppid=': String(process.pid), 'comm=': node, 'args=': `${node} ${SERVER}` });
    assert.equal(mailroomModule.launcherOf(PS_PID, { ps, cwdOf: () => null }), null, 'no working folder: null');
  }
});

// ============================================================ the checks in-process

// The app-server look of a stand-in, for the in-process tests that give lookUp.
const APP_PID = 4242;
const APP_LOOK = Object.freeze({ executable: APP_CODEX, args: [APP_CODEX, 'app-server'], startedAt: 'Sun Dec 27 09:00:00 2026' });
const PPID = 5151; // the tool server, as main's deps.ppid

// A set-up home with a closed older store, and main's deps for a launch by
// this plugin's tool server (PPID) under the app-server APP_PID, each part
// overridable; reports, the launcherOf and lookUp calls and the asks recorded.
function refusalWorld(t) {
  const s = scratch(t, 'issue146-refused-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  const old = olderStore(s, b.home);
  const emptyPath = path.join(s.dir, 'empty-path');
  fs.mkdirSync(emptyPath);
  const before = listTree(b.home);
  const depsFor = (over = {}, rec = { reports: [], launchers: [], looks: [], asked: 0 }) => {
    const env = envWithoutOrca({ HOME: b.home, PATH: emptyPath });
    delete env[OLD_TOKEN_VAR];
    const deps = {
      home: b.home,
      env,
      ppid: PPID,
      launcherOf: (pid) => (pid === PPID ? toolServerLauncher(APP_PID) : null),
      lookUp: (pid) => (pid === APP_PID ? APP_LOOK : null),
      receiveToken: async () => {
        rec.asked += 1;
        return null; // the handshake itself is not under test here
      },
      report: (message) => rec.reports.push(message),
      tokens: TOKENS,
      certs,
      makePubSub: () => {
        throw new Error('no Pub/Sub may be made for a refused launch');
      },
      every: () => () => {},
      queue: queueRecorder(true).queue,
      log: () => {},
      ...over,
    };
    for (const key of ['launcherOf', 'lookUp']) {
      const fn = deps[key];
      if (typeof fn === 'function') {
        deps[key] = (pid) => {
          rec[key === 'launcherOf' ? 'launchers' : 'looks'].push(pid);
          return fn(pid);
        };
      }
    }
    return { deps, rec };
  };
  return { s, b, old, before, depsFor };
}

const argvOf = (pid) => ['--app-server', String(pid)];
const thrower = () => {
  throw Object.assign(new Error('ps: operation not permitted'), { code: 'EPERM' });
};

test('main refuses a launch that is not this plugin\'s tool server under the app-server: one report { refused: <reason> }, off, never an ask, and an older store stays byte for byte as it was', { timeout: 60_000 }, async (t) => {
  const r = refusalWorld(t);
  const otherServer = path.join(r.s.dir, 'other-plugin', 'scripts', 'server.js');
  fs.mkdirSync(path.dirname(otherServer), { recursive: true });
  fs.writeFileSync(otherServer, '// another plugin\'s tool server\n');
  const good = toolServerLauncher(APP_PID);
  const cases = [
    ['the launcher\'s parent is another process', { launcherOf: () => ({ ...good, parentPid: APP_PID + 1 }) }, 'launcher'],
    ['the launcher is the app-server itself (its parent is another pid)', { ppid: APP_PID, launcherOf: () => ({ parentPid: 1, executable: APP_CODEX, script: null }) }, 'launcher'],
    ['the launcher runs another executable', { launcherOf: () => ({ ...good, executable: '/bin/sh' }) }, 'launcher'],
    ['the launcher runs mailroom.js, not server.js', { launcherOf: () => ({ ...good, script: fs.realpathSync(SCRIPT) }) }, 'launcher'],
    ['the launcher runs another plugin\'s server.js', { launcherOf: () => ({ ...good, script: fs.realpathSync(otherServer) }) }, 'launcher'],
    ['the launcher runs no script', { launcherOf: () => ({ ...good, script: null }) }, 'launcher'],
    ['launcherOf gives null', { launcherOf: () => null }, 'lookup-failed'],
    ['launcherOf throws (EPERM)', { launcherOf: thrower }, 'lookup-failed'],
    ['lookUp of the app-server gives null', { lookUp: () => null }, 'lookup-failed'],
    ['lookUp of the app-server throws (EPERM)', { lookUp: thrower }, 'lookup-failed'],
    ['the app-server is not the bundled codex', { lookUp: () => ({ executable: '/usr/local/bin/codex', args: ['codex', 'app-server'], startedAt: APP_LOOK.startedAt }) }, 'app-server'],
    ['the bundled codex, not as app-server', { lookUp: () => ({ ...APP_LOOK, args: [APP_CODEX, 'exec-server'] }) }, 'app-server'],
  ];
  for (const [what, over, reason] of cases) {
    const { deps, rec } = r.depsFor(over);
    const result = await within(main(argvOf(APP_PID), deps), 20_000, `${what}: main to return`);
    assert.deepEqual(rec.reports, [{ refused: reason }], `${what}: one report { refused: '${reason}' } (got ${JSON.stringify(rec.reports)})`);
    assert.equal(rec.asked, 0, `${what}: never asks for the token`);
    assert.equal(result, 'off', `${what}: off (got ${JSON.stringify(result)})`);
    assert.ok(rec.launchers.every((pid) => pid === deps.ppid), `${what}: the launcher is looked up as launcherOf(deps.ppid) (calls: ${JSON.stringify(rec.launchers)})`);
    assertSameStore(r.old, what);
    assert.deepEqual(listTree(r.b.home), r.before, `${what}: nothing created or removed under home`);
  }

  // The contrast: this plugin's tool server under the bundled app-server asks.
  const { deps, rec } = r.depsFor();
  const result = await within(main(argvOf(APP_PID), deps), 20_000, 'the contrast: main to return');
  assert.deepEqual(rec.reports, [], `the contrast: no refusal (got ${JSON.stringify(rec.reports)})`);
  assert.equal(rec.asked, 1, 'the contrast: it asks for the token once its checks hold');
  assert.ok(rec.launchers.length > 0 && rec.looks.includes(APP_PID), 'the contrast: the launcher and the app-server were looked up before the ask');
  assert.equal(result, 'off', 'the contrast: off, as the handshake gives null');
  assertSameStore(r.old, 'the contrast with no token');
});

test('main under Orca, or with no valid --app-server, reports nothing, never asks and gives off', { timeout: 60_000 }, async (t) => {
  const r = refusalWorld(t);
  for (const [what, argv, over] of [
    ['under Orca', argvOf(APP_PID), { env: envWithoutOrca({ HOME: r.b.home, ORCA_AGENT_SESSION_ID: 'x' }) }],
    ['no --app-server', [], {}],
    ['--app-server 0', ['--app-server', '0'], {}],
    ['--app-server not a number', ['--app-server', 'x'], {}],
  ]) {
    const { deps, rec } = r.depsFor(over);
    delete deps.env[OLD_TOKEN_VAR];
    const result = await within(main(argv, deps), 20_000, `${what}: main to return`);
    assert.deepEqual(rec.reports, [], `${what}: nothing is reported`);
    assert.equal(rec.asked, 0, `${what}: never asks`);
    assert.equal(result, 'off', `${what}: off`);
    assertSameStore(r.old, what);
  }
});

test('main with the real lookUp: this test\'s node as the app-server is refused for its app-server, and a pid that runs nothing for a failed look-up', OPTIONS, async (t) => {
  requireProcessList({ tool: 'ps', pids: [process.pid] });
  const r = refusalWorld(t);
  const s = scratch(t, 'issue146-gone-');
  const start = children(t, s);
  const gone = start(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' });
  const gonePid = gone.proc.pid;
  gone.proc.kill('SIGKILL');
  await gone.exited;
  for (const [what, appServerPid, reason] of [
    ['this test\'s node as the app-server', process.pid, 'app-server'],
    ['an app-server pid that runs nothing', gonePid, 'lookup-failed'],
  ]) {
    const { deps, rec } = r.depsFor({ launcherOf: (pid) => (pid === PPID ? toolServerLauncher(appServerPid) : null) });
    delete deps.lookUp; // the real look-up
    const result = await within(main(argvOf(appServerPid), deps), 20_000, `${what}: main to return`);
    assert.deepEqual(rec.reports, [{ refused: reason }], `${what}: one report { refused: '${reason}' } (got ${JSON.stringify(rec.reports)})`);
    assert.equal(rec.asked, 0, `${what}: never asks`);
    assert.equal(result, 'off', `${what}: off`);
    assertSameStore(r.old, what);
  }
});

// ============================================================ a launch by a tool server, in-process, with no real deadline

// The times of the row, on the injected clock: the tool server claims at T1,
// the reply comes and the process starts at T2, the renewal at T3.
const T1 = 1_800_000_000_000;
const T2 = T1 + 30_000;
const T3 = T2 + 15_000;
const WATCH_MS = 2222;
const RENEW_MS = 3333;

// A home with its store (no lease held) and the stand-ins of main's deps:
// launcherOf names this plugin's tool server under the app-server for
// deps.ppid, receiveToken gives a promise that the test resolves with reply(),
// the clock is the test's, every() is recorded and runs nothing by itself,
// lookUp and alive are stand-ins, report is recorded.
function inProcess(t, prefix) {
  const s = scratch(t, prefix);
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const ctx = codexStore(s, b.home, { base: T1 - MINUTE });
  ctx.lease.release();
  const emptyPath = path.join(s.dir, 'empty-path');
  fs.mkdirSync(emptyPath);
  const env = envWithoutOrca({ HOME: b.home, PATH: emptyPath });
  delete env[OLD_TOKEN_VAR];
  const d = {
    s, b, ctx, now: T1, lookUps: 0, lookUpsAtAsk: null, alive: true, asked: 0, schedules: [], reports: [],
  };
  let reply;
  const replied = new Promise((resolve) => { reply = resolve; });
  let gotAsked;
  d.askedNow = new Promise((resolve) => { gotAsked = resolve; });
  let gotRenewal;
  d.renewalScheduled = new Promise((resolve) => { gotRenewal = resolve; });
  d.reply = (token) => reply(token);
  d.deps = {
    home: b.home,
    env,
    ppid: PPID,
    launcherOf: (pid) => (pid === PPID ? toolServerLauncher(APP_PID) : null),
    report: (message) => d.reports.push(message),
    receiveToken: () => {
      d.asked += 1;
      d.lookUpsAtAsk = d.lookUps;
      gotAsked();
      return replied;
    },
    clock: () => d.now,
    every: (ms, fn) => {
      const entry = { ms, fn, cancelled: false };
      d.schedules.push(entry);
      if (ms === RENEW_MS) gotRenewal(entry);
      return () => { entry.cancelled = true; };
    },
    watchEveryMs: WATCH_MS,
    renewMs: RENEW_MS,
    lookCloserMs: 10 * 60 * 60 * 1000,
    lookUp: (pid) => {
      d.lookUps += 1;
      return pid === APP_PID ? APP_LOOK : null;
    },
    alive: (pid) => pid === APP_PID && d.alive,
    pubsub: google.client('background'),
    makePubSub: () => {
      throw new Error('the given pubsub is used');
    },
    tokens: TOKENS,
    certs,
    queue: queueRecorder(true).queue,
    log: () => {},
  };
  d.schedule = (ms) => d.schedules.find((e) => e.ms === ms);
  return d;
}

// Settles with { result } or { error } when the promise does, for a race.
const settled = (promise) => promise.then((result) => ({ settled: true, result }), (error) => ({ settled: true, error }));

test('main launched by this plugin\'s tool server under the app-server, with a claimed token handed over IPC, runs: both are looked up before the ask, nothing is read before the reply, the row holds the token at the reply\'s time, the renewal writes its own time, and the app-server gone ends it', { timeout: 60_000 }, async (t) => {
  const d = inProcess(t, 'issue146-launch-main-');
  const token = claimMailroomProcess(d.ctx.store, { now: T1 });
  assert.ok(token, 'set-up: the tool server\'s claim at T1');
  const claimedRaw = rawRow(d.ctx.store);
  const running = main(['--app-server', String(APP_PID)], d.deps);
  const done = settled(running);
  t.after(async () => {
    // A run that failed half way: no reply (if none came yet) or the
    // app-server gone ends it.
    d.reply(null);
    d.alive = false;
    for (const e of d.schedules) if (e.ms === WATCH_MS && !e.cancelled) e.fn();
    await within(done, 20_000, 'main to end at the clean-up');
  });

  const first = await Promise.race([d.askedNow.then(() => ({ asked: true })), done]);
  assert.deepEqual(first, { asked: true }, `main asks for the token (it settled first: ${JSON.stringify(first)}; reports: ${JSON.stringify(d.reports)})`);
  assert.deepEqual(d.reports, [], 'no refusal');
  assert.ok(d.lookUpsAtAsk >= 1, 'the app-server is looked up before the ask');
  assert.equal(rawRow(d.ctx.store), claimedRaw, 'before the reply, the row stays as the tool server wrote it');
  assert.equal(holderOf(d.ctx.store), null, 'before the reply, the lease is not taken');
  assert.deepEqual(d.schedules, [], 'before the reply, nothing is scheduled');

  d.now = T2;
  d.reply(token);
  const started = await Promise.race([d.renewalScheduled.then(() => ({ started: true })), done]);
  assert.deepEqual(started, { started: true }, `main starts the mailroom process with the token handed over (it settled first: ${JSON.stringify(started)})`);
  assert.equal(d.asked, 1, 'receiveToken is called once');
  assert.deepEqual(readMailroomProcess(d.ctx.store), { token, at: T2 }, 'the row holds the token, written at the reply\'s time T2 on the given clock');
  assert.deepEqual(Object.keys(JSON.parse(rawRow(d.ctx.store))).sort(), ['at', 'token'], 'the row holds only the token and the time');
  assert.ok(d.schedule(WATCH_MS), 'the watch of the app-server is scheduled with the given every');

  d.now = T3;
  d.schedule(RENEW_MS).fn();
  assert.deepEqual(readMailroomProcess(d.ctx.store), { token, at: T3 }, 'the renewal writes T3 on the given clock');

  d.alive = false;
  d.schedule(WATCH_MS).fn();
  const end = await within(done, 20_000, 'main to end once the app-server is gone');
  assert.equal(end.error, undefined, `main ends without an error: ${end.error?.stack}`);
  assert.equal(end.result, 'app-server-gone', `main gives app-server-gone (got ${JSON.stringify(end.result)})`);
  assert.equal(rawRow(d.ctx.store), null, 'its row deleted');
});

test('main launched by this plugin\'s tool server under the app-server, whose handshake gives null: off, and nothing is read or written', { timeout: 60_000 }, async (t) => {
  const d = inProcess(t, 'issue146-launch-main-null-');
  const token = claimMailroomProcess(d.ctx.store, { now: T1 });
  assert.ok(token, 'set-up: the tool server\'s claim at T1');
  const claimedRaw = rawRow(d.ctx.store);
  const files = listTree(d.b.home);
  d.now = T2;
  d.reply(null);
  const result = await within(main(['--app-server', String(APP_PID)], d.deps), 20_000, 'main to return');
  assert.equal(result, 'off', `main returns off (got ${JSON.stringify(result)})`);
  assert.equal(d.asked, 1, 'the handshake is asked once');
  assert.deepEqual(d.reports, [], 'no refusal');
  assert.equal(rawRow(d.ctx.store), claimedRaw, 'the row stays as the tool server wrote it');
  assert.equal(holderOf(d.ctx.store), null, 'the lease is not taken');
  assert.deepEqual(d.schedules, [], 'nothing is scheduled');
  assert.deepEqual(listTree(d.b.home), files, 'no file created or removed under home');
});

// ============================================================ the app-server at the handoff

// A lookUp stand-in that gives the app-server's look on its first call (main's
// look before the ask); every later call gives what d.later says: a look,
// 'null' or 'throw'. It starts as the same look.
function handoffLook(d) {
  const calls = [];
  d.later = APP_LOOK;
  d.deps.lookUp = (pid) => {
    calls.push(pid);
    d.lookUps = calls.length;
    if (calls.length === 1) return pid === APP_PID ? APP_LOOK : null;
    if (d.later === 'throw') return thrower();
    return d.later === 'null' ? null : d.later;
  };
  return calls;
}

// Every SQLite connection of this process that runs a statement from now on
// (openStore runs its pragmas and schema at the open), by its file, except
// the given ones (the test's own). The class that the modules imported is
// already bound, so its shared prototype's exec and prepare record the first
// use of each connection; put back after the test.
function sqliteOpens(t, own = []) {
  const proto = requireHere('node:sqlite').DatabaseSync.prototype;
  const ignored = new WeakSet(own);
  const seen = new WeakSet();
  const opened = [];
  const originals = {};
  for (const name of ['exec', 'prepare']) {
    const real = proto[name];
    originals[name] = real;
    proto[name] = function watched(...args) {
      if (!ignored.has(this) && !seen.has(this)) {
        seen.add(this);
        let where = 'unknown';
        try {
          where = String(this.location() ?? 'memory');
        } catch {
          // closed meanwhile
        }
        opened.push(where);
      }
      return real.apply(this, args);
    };
  }
  t.after(() => {
    for (const [name, real] of Object.entries(originals)) proto[name] = real;
  });
  return opened;
}

// The reads of the fixture's setup from now on: the calls of fs.existsSync
// and fs.readFileSync for its config.json and identity.json, counted by file
// name. Every call goes through unchanged; nothing of a file is kept. The
// modules use fs's default object, so its methods are wrapped, and put back
// after the test (the fifth review, 2026-12-28).
function setupReads(t, home) {
  const dir = path.dirname(codexStoreFile(home));
  const watched = new Map([
    [path.join(dir, 'config.json'), 'config.json'],
    [path.join(dir, 'identity.json'), 'identity.json'],
  ]);
  const counts = { 'config.json': 0, 'identity.json': 0 };
  for (const method of ['existsSync', 'readFileSync']) {
    const real = fs[method];
    fs[method] = function counted(target, ...rest) {
      const name = typeof target === 'string' ? watched.get(path.resolve(target)) : undefined;
      if (name) counts[name] += 1;
      return real.call(this, target, ...rest);
    };
    t.after(() => {
      fs[method] = real;
    });
  }
  return counts;
}

// What changes at the pid of the app-server after the ask and before the
// token comes, and the reason that the launch must report for it.
const ANOTHER_TIME = 'Mon Dec 28 10:00:00 2026';
const HANDOFF_CASES = [
  ['the app-server is gone (alive gives false)', (d) => { d.alive = false; }, 'app-server-gone'],
  ['the fresh look gives null', (d) => { d.later = 'null'; }, 'lookup-failed'],
  ['the fresh look throws (EPERM)', (d) => { d.later = 'throw'; }, 'lookup-failed'],
  ['another start time at that pid', (d) => { d.later = { ...APP_LOOK, startedAt: ANOTHER_TIME }; }, 'app-server-gone'],
  ['another executable at that pid', (d) => { d.later = { ...APP_LOOK, executable: '/usr/local/bin/codex', args: ['/usr/local/bin/codex', 'app-server'] }; }, 'app-server-gone'],
  ['the bundled codex at that pid, not as app-server', (d) => { d.later = { ...APP_LOOK, args: [APP_CODEX, 'exec-server'] }; }, 'app-server-gone'],
];

// The clean-up of an in-process main that may have started: no reply (if
// none came yet), then the app-server gone ends it.
function endsAtCleanUp(t, d, done) {
  t.after(async () => {
    d.reply(null);
    d.alive = false;
    for (const e of d.schedules) if (e.ms === WATCH_MS && !e.cancelled) e.fn();
    await within(done, 20_000, 'main to end at the clean-up');
  });
}

test('main checks the app-server again at the handoff: when the second look gives the same app-server it starts, the identity of the look before the ask stays, and a later watch that finds another start time at that pid stops it', { timeout: 60_000 }, async (t) => {
  const d = inProcess(t, 'issue146-handoff-same-');
  const calls = handoffLook(d);
  d.deps.lookCloserMs = 0; // each watch looks closer: no real time decides
  const token = claimMailroomProcess(d.ctx.store, { now: T1 });
  assert.ok(token, 'set-up: the tool server\'s claim at T1');
  const reads = setupReads(t, d.b.home);
  const done = settled(main(['--app-server', String(APP_PID)], d.deps));
  endsAtCleanUp(t, d, done);

  const first = await Promise.race([d.askedNow.then(() => ({ asked: true })), done]);
  assert.deepEqual(first, { asked: true }, `main asks for the token (it settled first: ${JSON.stringify(first)}; reports: ${JSON.stringify(d.reports)})`);
  assert.equal(d.lookUpsAtAsk, 1, 'the app-server is looked up once before the ask');
  assert.deepEqual(reads, { 'config.json': 0, 'identity.json': 0 }, `nothing of the setup is read before the reply (reads: ${JSON.stringify(reads)})`);

  d.now = T2;
  d.reply(token);
  const started = await Promise.race([d.renewalScheduled.then(() => ({ started: true })), done]);
  assert.deepEqual(started, { started: true }, `the mailroom process starts when the second look is the same app-server (it settled first: ${JSON.stringify(started)}; reports: ${JSON.stringify(d.reports)})`);
  assert.equal(calls.length, 2, `the app-server is looked up once more at the handoff, before the start (look-ups: ${calls.length})`);
  assert.deepEqual(d.reports, [], 'no refusal');
  assert.ok(reads['config.json'] >= 1 && reads['identity.json'] >= 1, `set-up of the count of setup reads: a handoff that starts reads config.json and identity.json (reads: ${JSON.stringify(reads)})`);
  assert.deepEqual(readMailroomProcess(d.ctx.store), { token, at: T2 }, 'the row holds the token at the reply\'s time T2');
  d.now = T3;
  d.schedule(RENEW_MS).fn();
  assert.deepEqual(readMailroomProcess(d.ctx.store), { token, at: T3 }, 'the renewal writes T3');

  // The same executable at that pid with another start time: another process.
  d.later = { ...APP_LOOK, startedAt: ANOTHER_TIME };
  d.schedule(WATCH_MS).fn();
  const end = await within(done, 20_000, 'main to end once the pid runs another process');
  assert.equal(end.error, undefined, `main ends without an error: ${end.error?.stack}`);
  assert.equal(end.result, 'app-server-gone', `a later look with another start time stops it (got ${JSON.stringify(end.result)})`);
  assert.deepEqual(d.reports, [], 'a stop by the watch is no refusal');
  assert.equal(rawRow(d.ctx.store), null, 'its row deleted');
});

for (const [what, change, reason] of HANDOFF_CASES) {
  test(`main whose app-server changes while the reply is pending (${what}): it reports { refused: ${reason} }, gives off, and opens no store, takes no lease, pulls nothing, schedules nothing and leaves the claim row as the tool server wrote it`, { timeout: 60_000 }, async (t) => {
    const d = inProcess(t, 'issue146-handoff-gone-');
    handoffLook(d);
    const token = claimMailroomProcess(d.ctx.store, { now: T1 });
    assert.ok(token, 'set-up: the tool server\'s claim at T1');
    const claimedRaw = rawRow(d.ctx.store);
    const pullsBefore = d.deps.pubsub.pulls;
    const opened = sqliteOpens(t, [d.ctx.store.db]);
    const reads = setupReads(t, d.b.home);
    const done = settled(main(['--app-server', String(APP_PID)], d.deps));
    endsAtCleanUp(t, d, done);

    const first = await Promise.race([d.askedNow.then(() => ({ asked: true })), done]);
    assert.deepEqual(first, { asked: true }, `main asks for the token (it settled first: ${JSON.stringify(first)}; reports: ${JSON.stringify(d.reports)})`);
    assert.equal(d.lookUpsAtAsk, 1, 'the app-server was the bundled one at its look before the ask');

    change(d); // after the ask, before the token
    d.now = T2;
    d.reply(token);
    const end = await Promise.race([d.renewalScheduled.then(() => ({ started: true })), done]);
    assert.deepEqual(end, { settled: true, result: 'off' }, `${what}: main gives off and starts nothing (got ${JSON.stringify(end)}; reports: ${JSON.stringify(d.reports)})`);
    assert.deepEqual(d.reports, [{ refused: reason }], `${what}: one report { refused: '${reason}' } (got ${JSON.stringify(d.reports)})`);
    assert.deepEqual(reads, { 'config.json': 0, 'identity.json': 0 }, `${what}: the setup is not read: no existsSync or readFileSync of config.json or identity.json (reads: ${JSON.stringify(reads)})`);
    assert.deepEqual(opened, [], `${what}: no SQLite connection opened (opened: ${JSON.stringify(opened)})`);
    assert.equal(holderOf(d.ctx.store), null, `${what}: no lease taken`);
    assert.equal(d.deps.pubsub.pulls, pullsBefore, `${what}: no pull`);
    assert.equal(rawRow(d.ctx.store), claimedRaw, `${what}: the claim row stays as the tool server wrote it`);
    assert.deepEqual(d.schedules, [], `${what}: nothing scheduled`);
  });
}

// The options of startCodexMailroom from an in-process world.
function startOptions(d, token, over = {}) {
  const { deps } = d;
  return {
    home: deps.home,
    env: deps.env,
    appServerPid: APP_PID,
    token,
    alive: deps.alive,
    clock: deps.clock,
    every: deps.every,
    watchEveryMs: WATCH_MS,
    renewMs: RENEW_MS,
    lookCloserMs: deps.lookCloserMs,
    pubsub: deps.pubsub,
    makePubSub: deps.makePubSub,
    tokens: deps.tokens,
    certs: deps.certs,
    queue: deps.queue,
    opener: null,
    log: () => {},
    ...over,
  };
}

// A lookUp stand-in for startCodexMailroom: gives what d.later says, counted.
function freshLook(d) {
  const calls = [];
  d.later = APP_LOOK;
  const lookUp = (pid) => {
    calls.push(pid);
    if (d.later === 'throw') return thrower();
    if (d.later === 'null') return null;
    return pid === APP_PID ? d.later : null;
  };
  return { calls, lookUp };
}

test('startCodexMailroom({ seen }) checks the app-server again before it reads anything: a gone app-server or another process at its pid gives app-server-gone, a failed fresh look gives lookup-failed, each with nothing opened, taken, pulled, scheduled or written; the same app-server runs', { timeout: 60_000 }, async (t) => {
  for (const [what, change, reason] of HANDOFF_CASES) {
    await t.test(what, async (st) => {
      const d = inProcess(st, 'issue146-seen-gone-');
      const { calls, lookUp } = freshLook(d);
      const token = claimMailroomProcess(d.ctx.store, { now: T1 });
      const claimedRaw = rawRow(d.ctx.store);
      const pullsBefore = d.deps.pubsub.pulls;
      const opened = sqliteOpens(st, [d.ctx.store.db]);
      change(d);
      d.now = T2;
      const handle = await within(startCodexMailroom(startOptions(d, token, { seen: APP_LOOK, lookUp })), 20_000, 'startCodexMailroom to return');
      st.after(() => handle.stop());
      assert.equal(handle.running, false, `${what}: it does not run (got ${JSON.stringify({ running: handle.running, reason: handle.reason })})`);
      assert.equal(handle.reason, reason, `${what}: reason ${reason} (got ${JSON.stringify(handle.reason)})`);
      if (!what.startsWith('the app-server is gone')) assert.equal(calls.length, 1, `${what}: one fresh look (got ${calls.length})`);
      assert.deepEqual(opened, [], `${what}: no SQLite connection opened (opened: ${JSON.stringify(opened)})`);
      assert.equal(holderOf(d.ctx.store), null, `${what}: no lease taken`);
      assert.equal(d.deps.pubsub.pulls, pullsBefore, `${what}: no pull`);
      assert.equal(rawRow(d.ctx.store), claimedRaw, `${what}: the claim row stays as the tool server wrote it`);
      assert.deepEqual(d.schedules, [], `${what}: nothing scheduled`);
    });
  }
  await t.test('the same app-server at the fresh look: it runs, on one fresh look', async (st) => {
    const d = inProcess(st, 'issue146-seen-same-');
    const { calls, lookUp } = freshLook(d);
    const token = claimMailroomProcess(d.ctx.store, { now: T1 });
    d.now = T2;
    const handle = await within(startCodexMailroom(startOptions(d, token, { seen: APP_LOOK, lookUp })), 20_000, 'startCodexMailroom to return');
    st.after(() => handle.stop());
    assert.equal(handle.running, true, `it runs (got ${JSON.stringify({ running: handle.running, reason: handle.reason })})`);
    assert.equal(calls.length, 1, `one fresh look at the start (got ${calls.length})`);
    assert.deepEqual(readMailroomProcess(d.ctx.store), { token, at: T2 }, 'the row holds the token at T2');
    await within(handle.stop(), 20_000, 'the stop');
  });
  await t.test('no seen: it looks the app-server up once itself and runs', async (st) => {
    const d = inProcess(st, 'issue146-seen-none-');
    const { calls, lookUp } = freshLook(d);
    const token = claimMailroomProcess(d.ctx.store, { now: T1 });
    const opened = sqliteOpens(st, [d.ctx.store.db]);
    d.now = T2;
    const handle = await within(startCodexMailroom(startOptions(d, token, { lookUp })), 20_000, 'startCodexMailroom to return');
    st.after(() => handle.stop());
    assert.equal(handle.running, true, `it runs (got ${JSON.stringify({ running: handle.running, reason: handle.reason })})`);
    assert.ok(opened.some((file) => file.startsWith(d.b.home) && file.endsWith('store.db')), `set-up of the count of SQLite opens: the open of the store by a run is seen (opened: ${JSON.stringify(opened)})`);
    assert.equal(calls.length, 1, `one look at the start (got ${calls.length})`);
    await within(handle.stop(), 20_000, 'the stop');
  });
  await t.test('a seen that is not the app-server: off, and nothing is scheduled or written', async (st) => {
    const d = inProcess(st, 'issue146-seen-not-');
    const token = claimMailroomProcess(d.ctx.store, { now: T1 });
    const claimedRaw = rawRow(d.ctx.store);
    const notServer = { ...APP_LOOK, args: [APP_CODEX, 'exec-server'] };
    const handle = await within(startCodexMailroom(startOptions(d, token, { seen: notServer, lookUp: () => APP_LOOK })), 20_000, 'startCodexMailroom to return');
    st.after(() => handle.stop());
    assert.equal(handle.running, false, 'a given look that is not the app-server: it does not run');
    assert.equal(handle.reason, 'off', `off (got ${JSON.stringify(handle.reason)})`);
    assert.equal(rawRow(d.ctx.store), claimedRaw, 'the row stays as the tool server wrote it');
    assert.deepEqual(d.schedules, [], 'nothing is scheduled');
  });
});

// ============================================================ the receiver of the token, with a fake channel

// A fake process side of an IPC channel: send() records (and calls back with
// error, null unless given), disconnect() records; the test plays the tool
// server with emit('message', ...) and emit('disconnect').
function fakeChannel({ sendError = null } = {}) {
  const proc = new EventEmitter();
  proc.channel = {};
  proc.sent = [];
  proc.disconnects = 0;
  proc.send = (message, cb) => {
    proc.sent.push(message);
    if (cb) queueMicrotask(() => cb(sendError));
    return true;
  };
  proc.disconnect = () => {
    proc.disconnects += 1;
  };
  return proc;
}

// The state of a promise after the queued microtasks and one turn.
async function stateOf(promise) {
  let state = { pending: true };
  promise.then((value) => { state = { value }; });
  await new Promise((resolve) => setImmediate(resolve));
  return state;
}

test('receiveToken asks { ask: token } and gives the token of a reply { token: <nonempty string> }; any other reply, a closed channel, a failed send, no channel, or no reply within waitMs gives null; the channel is closed after it', { timeout: 60_000 }, async (t) => {
  // Each case runs on mock timers from its start, and time moves only in the
  // case of no reply: every other answer must come from its event alone.
  await t.test('a reply { token: x } gives x at once, and a second reply changes nothing', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = fakeChannel();
    const got = receiveToken({ proc, waitMs: 1000 });
    assert.deepEqual(proc.sent, [{ ask: 'token' }], 'it asks once');
    assert.deepEqual(await stateOf(got), { pending: true }, 'no answer before the reply');
    proc.emit('message', { token: 'x' });
    assert.deepEqual(await stateOf(got), { value: 'x' }, 'the reply gives x before any time moves');
    assert.ok(proc.disconnects >= 1, 'the channel is closed after the reply');
    proc.emit('message', { token: 'y' });
    assert.deepEqual(await stateOf(got), { value: 'x' }, 'a second reply changes nothing');
  });
  for (const [what, reply] of [['an empty token', { token: '' }], ['a bare string', 'x'], ['no token', { hello: 'kq' }], ['a token that is not a string', { token: 1234 }], ['null', null]]) {
    await t.test(`a reply with ${what} gives null at once`, async (st) => {
      st.mock.timers.enable({ apis: ['setTimeout'] });
      const proc = fakeChannel();
      const got = receiveToken({ proc, waitMs: 1000 });
      proc.emit('message', reply);
      assert.deepEqual(await stateOf(got), { value: null }, `${what}: null before any time moves`);
      assert.ok(proc.disconnects >= 1, `${what}: the channel is closed`);
      proc.emit('message', { token: 'late' });
      assert.deepEqual(await stateOf(got), { value: null }, `${what}: a later reply changes nothing`);
    });
  }
  await t.test('a channel that closes before a reply gives null at once', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = fakeChannel();
    const got = receiveToken({ proc, waitMs: 1000 });
    assert.deepEqual(await stateOf(got), { pending: true }, 'no answer before the channel closes');
    proc.emit('disconnect');
    assert.deepEqual(await stateOf(got), { value: null }, 'the close gives null before any time moves');
    proc.emit('message', { token: 'late' });
    assert.deepEqual(await stateOf(got), { value: null }, 'a reply after the close changes nothing');
  });
  await t.test('a send that fails gives null at once', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = fakeChannel({ sendError: new Error('channel closed') });
    const got = receiveToken({ proc, waitMs: 1000 });
    assert.deepEqual(await stateOf(got), { value: null }, 'the failed send gives null before any time moves');
    assert.ok(proc.disconnects >= 1, 'the channel is closed after the failed send');
    proc.emit('message', { token: 'late' });
    assert.deepEqual(await stateOf(got), { value: null }, 'a reply after the failed send changes nothing');
  });
  await t.test('no channel gives null at once, with nothing sent', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = new EventEmitter();
    proc.send = () => {
      throw new Error('no channel: nothing may be sent');
    };
    assert.deepEqual(await stateOf(receiveToken({ proc, waitMs: 1000 })), { value: null }, 'no channel gives null before any time moves');
  });
  await t.test('no reply within waitMs gives null at waitMs, not before', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = fakeChannel();
    const got = receiveToken({ proc, waitMs: 777 });
    assert.deepEqual(await stateOf(got), { pending: true }, 'no answer before any time moves');
    st.mock.timers.tick(776);
    assert.deepEqual(await stateOf(got), { pending: true }, 'no answer yet before waitMs');
    st.mock.timers.tick(1);
    assert.deepEqual(await stateOf(got), { value: null }, 'no reply within waitMs gives null');
    assert.ok(proc.disconnects >= 1, 'the channel is closed at the timeout');
    proc.emit('message', { token: 'late' });
    assert.deepEqual(await stateOf(got), { value: null }, 'a reply after the timeout changes nothing');
  });
});

test('receiveToken with no waitMs waits 10,000 ms for the reply on the mock clock: still waiting at 9,999 ms, null and the channel closed at 10,000 ms', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const proc = fakeChannel();
  const got = receiveToken({ proc });
  assert.deepEqual(proc.sent, [{ ask: 'token' }], 'it asks once');
  assert.deepEqual(await stateOf(got), { pending: true }, 'no answer before any time moves');
  t.mock.timers.tick(9_999);
  assert.deepEqual(await stateOf(got), { pending: true }, 'still waiting at 9,999 ms');
  assert.equal(proc.disconnects, 0, 'the channel is still open at 9,999 ms');
  t.mock.timers.tick(1);
  assert.deepEqual(await stateOf(got), { value: null }, 'no reply within 10,000 ms gives null');
  assert.ok(proc.disconnects >= 1, 'the channel is closed at 10,000 ms');
});

test('receiveToken({ keepOpen: true }) gives the token of a reply and leaves the channel open; a close, a failed send, another answer or no reply still give null and close it', { timeout: 60_000 }, async (t) => {
  await t.test('a reply { token: x } gives x and the channel stays open', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = fakeChannel();
    const got = receiveToken({ proc, waitMs: 1000, keepOpen: true });
    assert.deepEqual(proc.sent, [{ ask: 'token' }], 'it asks once');
    proc.emit('message', { token: 'x' });
    assert.deepEqual(await stateOf(got), { value: 'x' }, 'the reply gives x before any time moves');
    assert.equal(proc.disconnects, 0, 'the channel is left open after the token');
    st.mock.timers.tick(1000);
    await stateOf(got);
    assert.equal(proc.disconnects, 0, 'and still open once waitMs has passed');
  });
  await t.test('another answer gives null and closes the channel', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = fakeChannel();
    const got = receiveToken({ proc, waitMs: 1000, keepOpen: true });
    proc.emit('message', { token: '' });
    assert.deepEqual(await stateOf(got), { value: null }, 'null before any time moves');
    assert.ok(proc.disconnects >= 1, 'the channel is closed');
  });
  await t.test('a channel that closes gives null', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = fakeChannel();
    const got = receiveToken({ proc, waitMs: 1000, keepOpen: true });
    proc.emit('disconnect');
    assert.deepEqual(await stateOf(got), { value: null }, 'null before any time moves');
  });
  await t.test('a send that fails gives null and closes the channel', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = fakeChannel({ sendError: new Error('channel closed') });
    const got = receiveToken({ proc, waitMs: 1000, keepOpen: true });
    assert.deepEqual(await stateOf(got), { value: null }, 'null before any time moves');
    assert.ok(proc.disconnects >= 1, 'the channel is closed');
  });
  await t.test('no reply within waitMs gives null and closes the channel', async (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = fakeChannel();
    const got = receiveToken({ proc, waitMs: 777, keepOpen: true });
    st.mock.timers.tick(776);
    assert.deepEqual(await stateOf(got), { pending: true }, 'no answer yet before waitMs');
    st.mock.timers.tick(1);
    assert.deepEqual(await stateOf(got), { value: null }, 'null at waitMs');
    assert.ok(proc.disconnects >= 1, 'the channel is closed at the timeout');
  });
});

// ============================================================ main with a token but no store, and with none

test('main(argv, { receiveToken }) with a handshake that gives null returns off and creates nothing under home, also with a token in deps.env and the stand-in app-server', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  let asked = 0;
  const reports = [];
  const env = envWithoutOrca({ HOME: b.home, PATH: w.emptyPath, [OLD_TOKEN_VAR]: UNCLAIMED });
  const result = await within(main(['--app-server', String(w.app.proc.pid)], {
    home: b.home,
    env,
    ppid: PPID,
    launcherOf: (pid) => (pid === PPID ? toolServerLauncher(w.app.proc.pid) : null),
    report: (message) => reports.push(message),
    receiveToken: async () => {
      asked += 1;
      return null;
    },
    tokens: TOKENS,
    certs,
    makePubSub: () => {
      throw new Error('no Pub/Sub may be made for a launch with no handshake');
    },
  }), EXIT_BOUND_MS, 'main to return');
  assert.equal(result, 'off', `main returns off when the handshake gives no token (got ${JSON.stringify(result)}; reports: ${JSON.stringify(reports)})`);
  assertNoStore(b.home, 'main with no handshake token');
  assert.deepEqual(listTree(b.home), before, 'nothing created under home');
  assert.ok(asked <= 1, 'the handshake is asked at most once');
});

// With no store there can be no claim of a tool server, so a nonempty token
// is one that nobody asked for: the process creates no store to check it.

test('startCodexMailroom with a full setup, the app-server, a nonempty token and no store gives not-asked and creates no store, -wal or -shm', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'issue146-nostore-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const pubsub = google.client('background');
  const q = queueRecorder(true);
  const before = listTree(b.home);
  const handle = await startCodexMailroom({
    home: b.home, env: {}, appServerPid: APP_PID, token: UNCLAIMED, lookUp: () => APP_LOOK, alive: () => true,
    pubsub, tokens: TOKENS, certs, queue: q.queue, opener: null, log: () => {}, mailroom: FAST,
    every: () => () => {}, // no periodic work can start by itself
  });
  try {
    assert.equal(handle.running, false, 'not running');
    assert.equal(handle.reason, 'not-asked', `reason not-asked (got ${JSON.stringify(handle.reason)})`);
    assert.ok(!handle.mailroom, 'no mailroom');
  } finally {
    await within(handle.stop(), 20_000, 'stop');
  }
  assertNoStore(b.home, 'a token with no store');
  assert.deepEqual(listTree(b.home), before, 'nothing created or removed under home');
  assert.equal(pubsub.calls.length, 0, 'no Google call');
  assert.deepEqual(q.calls, [], 'no wake');
});

test('main(argv, { receiveToken }) with a handshake token, a full setup, the stand-in app-server and no store returns not-asked and creates no store, -wal or -shm', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  const reports = [];
  const env = envWithoutOrca({ HOME: b.home, PATH: w.emptyPath });
  delete env[OLD_TOKEN_VAR];
  const result = await within(main(['--app-server', String(w.app.proc.pid)], {
    home: b.home,
    env,
    ppid: PPID,
    launcherOf: (pid) => (pid === PPID ? toolServerLauncher(w.app.proc.pid) : null),
    report: (message) => reports.push(message),
    receiveToken: async () => UNCLAIMED,
    tokens: TOKENS,
    certs,
    makePubSub: () => {
      throw new Error('no Pub/Sub may be made for a token that nobody claimed');
    },
  }), EXIT_BOUND_MS, 'main to return');
  assert.equal(result, 'not-asked', `main returns not-asked (got ${JSON.stringify(result)}; reports: ${JSON.stringify(reports)})`);
  assertNoStore(b.home, 'main with a token and no store');
  assert.deepEqual(listTree(b.home), before, 'nothing created or removed under home');
});
