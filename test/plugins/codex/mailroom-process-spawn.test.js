// Tests of the Codex mailroom's background process as a real process, on
// macOS only: `node plugins/codex/scripts/mailroom.js --app-server <pid>`
// (main()), as the tool server starts it.
// Requirement: openspec/changes/codex-mailroom-lives-with-the-app
//   (specs/harness-plugins/spec.md "Codex plugin in the Codex app", scenarios
//   "Inside Orca", "Two tool servers start at once", "The app quits or its
//   app-server ends"); design.md "How it works": the gate again, one process
//   per identity, the end when the app-server is gone or on a signal, exit 0,
//   nothing on stdout.
//
// Written from the requirement and the public interface only, before the code.
// The stand-in app-server is this Node run as a sleeper through an absolute
// symlink at <scratch>/ChatGPT.app/Contents/Resources/codex-cli/codex, so `ps`
// shows a path inside ChatGPT.app. On Linux the gate reads /proc/<pid>/exe,
// which resolves the symlink: skipped there. The script runs with HOME a
// scratch home and PATH an empty scratch folder, so no gcloud is found and no
// token is ever got; no ORCA_ variable unless the test sets one; a store with
// no chats, so nothing is queued or opened. Every child is killed at the end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PROCESS_KEY, readMailroomProcess } from '../../../plugins/codex/scripts/mailroom.js';
import { parentExecutable } from '../../../plugins/codex/scripts/gate.js';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { makeHome, codexStore, envWithoutOrca, within, listTree, pluginDir, scriptsDir } from './helpers.js';

const skip = process.platform !== 'darwin' ? 'macOS only: on Linux the gate reads /proc/<pid>/exe' : false;
const SCRIPT = path.join(scriptsDir, 'mailroom.js');
const OPTIONS = { skip, timeout: 60_000 };

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;

// Every child started here, killed (SIGKILL) when the test ends, pass or fail:
// at once in the scratch folder's clean-up, before the folder is removed, and
// waited for in t.after.
function children(t, s) {
  const all = [];
  s.onCleanup(() => {
    for (const c of all) if (c.proc.exitCode === null && c.proc.signalCode === null) c.proc.kill('SIGKILL');
  });
  const killAll = async () => {
    await Promise.all(all.map(async (c) => {
      if (c.proc.exitCode === null && c.proc.signalCode === null) c.proc.kill('SIGKILL');
      await c.exited;
    }));
  };
  t.after(killAll);
  const start = (file, args, options) => {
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
  return { start, killAll };
}

// A scratch world: an empty PATH folder, the symlinked stand-in app-server
// running as a sleeper, and run() to start the script for a home.
async function world(t) {
  const s = scratch(t, 'issue121-proc-');
  const kids = children(t, s);
  const emptyPath = path.join(s.dir, 'empty-path');
  fs.mkdirSync(emptyPath);
  const link = path.join(s.dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'codex');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(process.execPath, link);
  const app = kids.start(link, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore', env: { PATH: emptyPath } });
  await waitFor(() => /\/ChatGPT\.app\/Contents\//.test(parentExecutable(app.proc.pid) ?? ''), {
    timeoutMs: 5000, what: 'set-up: ps to show the stand-in app-server inside ChatGPT.app',
  });
  const run = (home, { extraEnv = {}, appServerPid = app.proc.pid } = {}) => {
    const env = envWithoutOrca({ HOME: home, PATH: emptyPath, ...extraEnv });
    delete env.NODE_TEST_CONTEXT; // the script is not a test file
    return kids.start(process.execPath, [SCRIPT, '--app-server', String(appServerPid)], {
      cwd: pluginDir, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
  };
  return { s, app, run, emptyPath, kids };
}

async function exitsAtOnce(child, what) {
  const { code, signal } = await within(child.exited, 10_000, `${what}: the process to exit`);
  assert.equal(signal, null, `${what}: no signal; stderr: ${child.stderr}`);
  assert.equal(code, 0, `${what}: exit code 0; stderr: ${child.stderr}`);
  assert.equal(child.stdout, '', `${what}: nothing on stdout`);
}

// Waits until the running script holds the row and the lease.
async function runningIn(store, child, appServerPid) {
  await waitFor(() => {
    if (child.proc.exitCode !== null) throw new Error(`the script exited early (code ${child.proc.exitCode}); stderr: ${child.stderr}`);
    const row = readMailroomProcess(store);
    return row?.pid === child.proc.pid;
  }, { timeoutMs: 10_000, what: 'the script to claim the row' });
  assert.equal(readMailroomProcess(store).appServer, appServerPid, 'the row names the app-server');
  await waitFor(() => holderOf(store) !== null, { timeoutMs: 10_000, what: 'the script to take the lease' });
}

test('the real script under an Orca variable exits 0 at once and creates nothing; without it, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const b = makeHome(w.s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const before = listTree(b.home);
  await exitsAtOnce(w.run(b.home, { extraEnv: { ORCA_AGENT_SESSION_ID: 'x' } }), 'under Orca');
  assert.deepEqual(listTree(b.home), before, 'nothing created under home');

  // A parent outside ChatGPT.app (this test runner's node) is off as well.
  await exitsAtOnce(w.run(b.home, { appServerPid: process.pid }), 'node as app-server');
  assert.deepEqual(listTree(b.home), before, 'nothing created under home');

  // The contrast: the same home, no Orca variable, the stand-in app-server.
  const ctx = codexStore(w.s, b.home);
  ctx.lease.release();
  const child = w.run(b.home);
  try {
    await runningIn(ctx.store, child, w.app.proc.pid);
  } finally {
    child.proc.kill('SIGTERM');
    await within(child.exited, 10_000, 'the contrast to exit on SIGTERM');
  }
});

test('the real script with no setup exits 0 at once and creates nothing; once set up, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const home = path.join(w.s.dir, 'home');
  fs.mkdirSync(home);
  await exitsAtOnce(w.run(home), 'not set up');
  assert.deepEqual(listTree(home), [], 'nothing created under home');

  // The contrast: the same home after setup.
  makeHome(w.s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const ctx = codexStore(w.s, home);
  ctx.lease.release();
  const child = w.run(home);
  try {
    await runningIn(ctx.store, child, w.app.proc.pid);
  } finally {
    child.proc.kill('SIGTERM');
    await within(child.exited, 10_000, 'the contrast to exit on SIGTERM');
  }
});

test('the real script finds a current row: it exits 0 at once and leaves the row and the lease unchanged', OPTIONS, async (t) => {
  const w = await world(t);
  const b = makeHome(w.s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const ctx = codexStore(w.s, b.home);
  ctx.lease.release();
  const first = w.run(b.home);
  try {
    await runningIn(ctx.store, first, w.app.proc.pid);
    const row = ctx.store.getState(PROCESS_KEY);
    const holder = holderOf(ctx.store);
    // A second one, as a second tool server would start it.
    await exitsAtOnce(w.run(b.home), 'a second process');
    assert.equal(readMailroomProcess(ctx.store).pid, first.proc.pid, 'the row is still the first one\'s');
    assert.equal(readMailroomProcess(ctx.store).token, JSON.parse(row).token, 'with its token');
    assert.equal(holderOf(ctx.store), holder, 'the lease holder unchanged');
    assert.equal(first.proc.exitCode, null, 'the first one still runs');
  } finally {
    first.proc.kill('SIGTERM');
    await within(first.exited, 10_000, 'the first to exit on SIGTERM');
  }
});

test('a row written by hand (another process) also makes it exit 0 at once with the row unchanged', OPTIONS, async (t) => {
  const w = await world(t);
  const b = makeHome(w.s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const ctx = codexStore(w.s, b.home);
  ctx.lease.release();
  ctx.store.setState(PROCESS_KEY, JSON.stringify({ pid: 777, token: 'older-process', version: '0.5.1', appServer: w.app.proc.pid, at: Date.now() }));
  const raw = ctx.store.getState(PROCESS_KEY);
  const child = w.run(b.home);
  await exitsAtOnce(child, 'already running');
  assert.equal(ctx.store.getState(PROCESS_KEY), raw, 'the row unchanged');
  assert.equal(holderOf(ctx.store), null, 'the lease not taken');
  // The contrast: with that row gone, it runs.
  ctx.store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY);
  const next = w.run(b.home);
  try {
    await runningIn(ctx.store, next, w.app.proc.pid);
  } finally {
    next.proc.kill('SIGTERM');
    await within(next.exited, 10_000, 'the contrast to exit on SIGTERM');
  }
});

test('scenario "The app quits or its app-server ends": the running script exits 0 within about 10 s after the app-server is killed, row deleted, lease released', OPTIONS, async (t) => {
  const w = await world(t);
  const b = makeHome(w.s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const ctx = codexStore(w.s, b.home);
  ctx.lease.release();
  const child = w.run(b.home);
  await runningIn(ctx.store, child, w.app.proc.pid);
  await sleep(300);
  assert.equal(child.proc.exitCode, null, 'it keeps running while the app-server runs');

  w.app.proc.kill('SIGKILL');
  await w.app.exited;
  const { code, signal } = await within(child.exited, 12_000, 'the script to exit after the app-server ended');
  assert.equal(signal, null, `stderr: ${child.stderr}`);
  assert.equal(code, 0, `stderr: ${child.stderr}`);
  assert.equal(child.stdout, '', 'nothing on stdout');
  assert.equal(ctx.store.getState(PROCESS_KEY), null, 'its row deleted');
  assert.equal(holderOf(ctx.store), null, 'the lease released');
});

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`the running script exits 0 on ${sig}, row deleted, lease released`, OPTIONS, async (t) => {
    const w = await world(t);
    const b = makeHome(w.s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const ctx = codexStore(w.s, b.home);
    ctx.lease.release();
    const child = w.run(b.home);
    await runningIn(ctx.store, child, w.app.proc.pid);
    child.proc.kill(sig);
    const { code, signal } = await within(child.exited, 10_000, `the script to exit on ${sig}`);
    assert.equal(signal, null, `exited by itself, not killed by ${sig}; stderr: ${child.stderr}`);
    assert.equal(code, 0, `stderr: ${child.stderr}`);
    assert.equal(child.stdout, '', 'nothing on stdout');
    assert.equal(ctx.store.getState(PROCESS_KEY), null, 'its row deleted');
    assert.equal(holderOf(ctx.store), null, 'the lease released');
    assert.equal(w.app.proc.exitCode, null, 'set-up: the app-server still runs');
  });
}
