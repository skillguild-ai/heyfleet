// Tests of the Codex mailroom's background process as a real process, on
// macOS only: `node plugins/codex/scripts/mailroom.js --app-server <pid>`
// (main()), with the token handed over on its Node IPC channel as a tool
// server gives it (spawn with stdio [..., 'ipc']; the script asks
// { ask: 'token' }, the test answers child.send({ token }) and then
// child.disconnect(); 2026-12-28, the token no longer travels in the
// environment, and a token sent before the script listens is lost), and with
// no IPC channel, as when it is run by hand.
// Requirement: openspec/changes/codex-mailroom-lives-with-the-app
//   (specs/harness-plugins/spec.md "Codex plugin in the Codex app", scenarios
//   "Inside Orca", "The process run by hand", "The app quits or its app-server
//   ends"; the sentence on what is kept: only a token and a time, deleted when
//   the process ends, kept after a crash until the next start); design.md "How
//   it works": the gate again, the claim by the tool server, the end when the
//   app-server is gone or on a signal, exit 0, nothing on stdout.
//
// Written from the requirement and the public interface only, before the code.
// The stand-in app-server is this Node run as a sleeper through an absolute
// symlink at <scratch>/ChatGPT.app/Contents/Resources/codex-cli/codex, with the
// word app-server among its arguments, so that lookUpProcess sees the app's
// bundled app-server. On Linux the gate reads /proc/<pid>/exe, which resolves
// the symlink: skipped there. The script runs with HOME a scratch home and PATH
// an empty scratch folder, so no gcloud is found and no token is ever got; no
// ORCA_ variable unless the test sets one; a store with no chats, so nothing
// is queued or opened. Every child is killed at the end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  PROCESS_KEY, readMailroomProcess, claimMailroomProcess, lookUpProcess, isAppServer,
} from '../../../plugins/codex/scripts/mailroom.js';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { makeHome, codexStore, envWithoutOrca, within, listTree, pluginDir, scriptsDir } from './helpers.js';

const skip = process.platform !== 'darwin' ? 'macOS only: on Linux the gate reads /proc/<pid>/exe' : false;
const SCRIPT = path.join(scriptsDir, 'mailroom.js');
const OPTIONS = { skip, timeout: 60_000 };
const SLEEP = 'setInterval(()=>{},1e6)';
// The variable that carried the token before 2026-12-28: never set for the script.
const OLD_TOKEN_VAR = 'HEYFLEET_CODEX_MAILROOM_TOKEN';

// The launch handshake of a tool server: the script asks { ask: 'token' } on
// its IPC channel once it is ready, the tool server answers with one message
// { token } and closes the channel once it is sent; any other first message
// gets no token, and the channel is closed. A send that finds the channel
// closed (the script already ended) is fine.
function handOver(proc, token) {
  const close = () => {
    try {
      if (proc.connected) proc.disconnect();
    } catch {
      // already closed
    }
  };
  proc.once('message', (message) => {
    proc.firstMessage = message; // for the failure texts
    if (message?.ask !== 'token') return close();
    try {
      proc.send({ token }, close);
    } catch {
      close();
    }
  });
}

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const rawRow = (store) => store.getState(PROCESS_KEY);

// Every child started here, killed (SIGKILL) when the test ends, pass or fail:
// at once in the scratch folder's clean-up, before the folder is removed, and
// waited for in t.after.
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
    proc.on('error', () => {});
    c.exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
    all.push(c);
    return c;
  };
}

// A sleeper started as `file`, through a symlink to node at <scratch>/<rel>, with words after its script.
function sleeperAt(s, start, emptyPath, rel, words) {
  const link = path.join(s.dir, rel);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (!fs.existsSync(link)) fs.symlinkSync(process.execPath, link);
  return start(link, ['-e', SLEEP, ...words], { stdio: 'ignore', env: { PATH: emptyPath } });
}

// A scratch world: an empty PATH folder, the stand-in app-server running as a
// sleeper, and run() to start the script for a home, with a token handed over
// IPC as a tool server does, or with no IPC channel (no token: run by hand).
async function world(t) {
  const s = scratch(t, 'issue121-proc-');
  const start = children(t, s);
  const emptyPath = path.join(s.dir, 'empty-path');
  fs.mkdirSync(emptyPath);
  const app = sleeperAt(s, start, emptyPath, 'ChatGPT.app/Contents/Resources/codex-cli/codex', ['app-server']);
  await waitFor(() => isAppServer(lookUpProcess(app.proc.pid)), {
    timeoutMs: 5000, what: 'set-up: lookUpProcess to see the stand-in as the app-server',
  });
  const run = (home, { token, extraEnv = {}, appServerPid = app.proc.pid } = {}) => {
    const env = envWithoutOrca({ HOME: home, PATH: emptyPath, ...extraEnv });
    delete env.NODE_TEST_CONTEXT; // the script is not a test file
    delete env[OLD_TOKEN_VAR];
    const ipc = token !== undefined;
    const child = start(process.execPath, [SCRIPT, '--app-server', String(appServerPid)], {
      cwd: pluginDir, env, stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    });
    child.ipc = ipc;
    if (ipc) handOver(child.proc, token);
    return child;
  };
  const setUp = (name = 'home') => {
    const b = makeHome(s, name, 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    return b;
  };
  // The store of a set-up home, its seed lease released, as a tool server finds it.
  const storeOf = (home) => {
    const ctx = codexStore(s, home);
    ctx.lease.release();
    return ctx;
  };
  return { s, start, app, run, emptyPath, setUp, storeOf };
}

// What the script said first on its channel, for a failure text.
const firstOf = (child) => (!child.ipc
  ? 'no IPC channel'
  : `its first message: ${child.proc.firstMessage === undefined ? 'none (it never asked { ask: token })' : JSON.stringify(child.proc.firstMessage)}`);

async function exitsAtOnce(child, what) {
  const { code, signal } = await within(child.exited, 10_000, `${what} (${firstOf(child)}): the process to exit`);
  assert.equal(signal, null, `${what}: no signal; stderr: ${child.stderr}`);
  assert.equal(code, 0, `${what}: exit code 0; stderr: ${child.stderr}`);
  assert.equal(child.stdout, '', `${what}: nothing on stdout`);
}

// Waits until the running script holds the lease and has renewed the row of its token.
async function runningIn(store, child, token) {
  await waitFor(() => {
    if (child.proc.exitCode !== null) throw new Error(`the script exited early (code ${child.proc.exitCode}; ${firstOf(child)}); stderr: ${child.stderr}`);
    return holderOf(store) !== null;
  }, { timeoutMs: 10_000, what: `the script to take the lease (so far ${firstOf(child)})` });
  assert.equal(readMailroomProcess(store)?.token, token, 'the row holds the token it was given');
  assert.deepEqual(Object.keys(JSON.parse(rawRow(store))).sort(), ['at', 'token'], 'the row holds only the token and the time');
}

async function stopWith(child, signal = 'SIGTERM') {
  child.proc.kill(signal);
  return within(child.exited, 10_000, `the script to exit on ${signal}`);
}

test('the real script under an Orca variable, or for a process that is not the app-server, exits 0 at once and creates nothing; with neither, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  const token = 'ab12cd34ab12cd34ab12cd34ab12cd34';
  await exitsAtOnce(w.run(b.home, { token, extraEnv: { ORCA_AGENT_SESSION_ID: 'x' } }), 'under Orca');
  assert.deepEqual(listTree(b.home), before, 'under Orca: nothing created under home');

  // This test runner's node as the app-server.
  await exitsAtOnce(w.run(b.home, { token, appServerPid: process.pid }), 'node as app-server');
  // A helper inside the bundle, with the word app-server.
  const helper = sleeperAt(w.s, w.start, w.emptyPath, 'ChatGPT.app/Contents/Helpers/x', ['app-server']);
  await exitsAtOnce(w.run(b.home, { token, appServerPid: helper.proc.pid }), 'a helper in the bundle');
  // The bundled codex, not as app-server.
  const exec = sleeperAt(w.s, w.start, w.emptyPath, 'ChatGPT.app/Contents/Resources/codex-cli/codex', ['exec-server']);
  await exitsAtOnce(w.run(b.home, { token, appServerPid: exec.proc.pid }), 'the bundled codex as exec-server');
  // A pid that runs nothing.
  const gone = sleeperAt(w.s, w.start, w.emptyPath, 'ChatGPT.app/Contents/Resources/codex-cli/codex', ['app-server']);
  const gonePid = gone.proc.pid;
  gone.proc.kill('SIGKILL');
  await gone.exited;
  await exitsAtOnce(w.run(b.home, { token, appServerPid: gonePid }), 'an app-server that is not running');
  assert.deepEqual(listTree(b.home), before, 'nothing created under home');

  // The contrast: a claimed token, no Orca variable, the stand-in app-server.
  const ctx = w.storeOf(b.home);
  const claimed = claimMailroomProcess(ctx.store);
  const child = w.run(b.home, { token: claimed });
  try {
    await runningIn(ctx.store, child, claimed);
  } finally {
    await stopWith(child);
  }
});

test('scenario "The process run by hand": with no token it exits 0 at once and creates nothing; with a token the store did not hand out it writes nothing; with a claimed one it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  await exitsAtOnce(w.run(b.home), 'no token, no store');
  assert.deepEqual(listTree(b.home), before, 'nothing created under home');
  await exitsAtOnce(w.run(b.home, { token: '' }), 'an empty token, no store');
  assert.deepEqual(listTree(b.home), before, 'nothing created under home');

  const ctx = w.storeOf(b.home);
  await exitsAtOnce(w.run(b.home), 'no token, a store');
  assert.equal(rawRow(ctx.store), null, 'no token: no row written');
  assert.equal(holderOf(ctx.store), null, 'no token: the lease not taken');
  await exitsAtOnce(w.run(b.home, { token: 'ab12cd34ab12cd34ab12cd34ab12cd34' }), 'a token that was not claimed');
  assert.equal(rawRow(ctx.store), null, 'not claimed: no row written');
  assert.equal(holderOf(ctx.store), null, 'not claimed: the lease not taken');

  const claimed = claimMailroomProcess(ctx.store);
  const child = w.run(b.home, { token: claimed });
  try {
    await runningIn(ctx.store, child, claimed);
  } finally {
    await stopWith(child);
  }
});

test('the real script with no setup exits 0 at once and creates nothing; once set up and claimed, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const home = path.join(w.s.dir, 'home');
  fs.mkdirSync(home);
  await exitsAtOnce(w.run(home, { token: 'ab12cd34ab12cd34ab12cd34ab12cd34' }), 'not set up');
  assert.deepEqual(listTree(home), [], 'nothing created under home');

  w.setUp('home');
  const ctx = w.storeOf(home);
  const claimed = claimMailroomProcess(ctx.store);
  const child = w.run(home, { token: claimed });
  try {
    await runningIn(ctx.store, child, claimed);
  } finally {
    await stopWith(child);
  }
});

test('a second real script with another token, while the first one runs, exits 0 at once and leaves the row and the lease unchanged', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const claimed = claimMailroomProcess(ctx.store);
  const first = w.run(b.home, { token: claimed });
  try {
    await runningIn(ctx.store, first, claimed);
    const holder = holderOf(ctx.store);
    await exitsAtOnce(w.run(b.home, { token: 'ef56ef56ef56ef56ef56ef56ef56ef56' }), 'a second process');
    await exitsAtOnce(w.run(b.home), 'one run by hand');
    assert.equal(readMailroomProcess(ctx.store).token, claimed, 'the row still holds the first one\'s token');
    assert.equal(holderOf(ctx.store), holder, 'the lease holder unchanged');
    assert.equal(first.proc.exitCode, null, 'the first one still runs');
  } finally {
    await stopWith(first);
  }
});

test('scenario "The app quits or its app-server ends": the running script exits 0 within about 10 s after the app-server is killed, row deleted, lease released', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const claimed = claimMailroomProcess(ctx.store);
  const child = w.run(b.home, { token: claimed });
  await runningIn(ctx.store, child, claimed);
  await sleep(300);
  assert.equal(child.proc.exitCode, null, 'it keeps running while the app-server runs');

  w.app.proc.kill('SIGKILL');
  await w.app.exited;
  const { code, signal } = await within(child.exited, 12_000, 'the script to exit after the app-server ended');
  assert.equal(signal, null, `stderr: ${child.stderr}`);
  assert.equal(code, 0, `stderr: ${child.stderr}`);
  assert.equal(child.stdout, '', 'nothing on stdout');
  assert.equal(rawRow(ctx.store), null, 'its row deleted');
  assert.equal(holderOf(ctx.store), null, 'the lease released');
});

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`the running script exits 0 on ${sig}, row deleted, lease released`, OPTIONS, async (t) => {
    const w = await world(t);
    const b = w.setUp();
    const ctx = w.storeOf(b.home);
    const claimed = claimMailroomProcess(ctx.store);
    const child = w.run(b.home, { token: claimed });
    await runningIn(ctx.store, child, claimed);
    const { code, signal } = await stopWith(child, sig);
    assert.equal(signal, null, `exited by itself, not killed by ${sig}; stderr: ${child.stderr}`);
    assert.equal(code, 0, `stderr: ${child.stderr}`);
    assert.equal(child.stdout, '', 'nothing on stdout');
    assert.equal(rawRow(ctx.store), null, 'its row deleted');
    assert.equal(holderOf(ctx.store), null, 'the lease released');
    assert.equal(w.app.proc.exitCode, null, 'set-up: the app-server still runs');
  });
}

test('after a crash (SIGKILL of the real script) the row holds only the token and the time, and the next claim replaces it once it is stale', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const claimed = claimMailroomProcess(ctx.store);
  const child = w.run(b.home, { token: claimed });
  await runningIn(ctx.store, child, claimed);
  const { signal } = await stopWith(child, 'SIGKILL');
  assert.equal(signal, 'SIGKILL', 'set-up: killed');
  const row = JSON.parse(rawRow(ctx.store));
  assert.deepEqual(Object.keys(row).sort(), ['at', 'token'], `only the token and the time are kept: ${JSON.stringify(row)}`);
  assert.equal(row.token, claimed);
  assert.equal(claimMailroomProcess(ctx.store), null, 'not claimed again while current');
  const next = claimMailroomProcess(ctx.store, { now: row.at + 45_000 });
  assert.ok(next, 'claimed again once stale');
  assert.deepEqual(Object.keys(JSON.parse(rawRow(ctx.store))).sort(), ['at', 'token'], 'the new row replaces it, again with only a token and a time');
  assert.notEqual(readMailroomProcess(ctx.store).token, claimed);
});
