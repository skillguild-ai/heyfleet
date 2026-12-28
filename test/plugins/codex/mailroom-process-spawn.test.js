// Tests of the Codex mailroom's background process as a real process, on
// macOS only: `node plugins/codex/scripts/mailroom.js --app-server <pid>`
// (main()), launched as in the app by the real tool server
// (plugins/codex/scripts/server.js) under a stand-in app-server, or in a way
// that is not that launch: run by hand (no IPC channel), started straight by
// the test, or by a relay under the stand-in app-server that is not this
// plugin's tool server (chain.js).
// Requirement: openspec/specs/harness-plugins/spec.md "Codex plugin in the
//   Codex app", scenarios "Inside Orca", "The process run by hand" (started in
//   any other way than by a tool server of the plugin that asked for it, or
//   for another process than the app's own bundled codex app-server, it SHALL
//   end at once, open nothing of Heyfleet and start no mailroom), "The app
//   quits or its app-server ends"; the sentence on what is kept: only a token
//   and a time, deleted when the process ends, kept after a crash until the
//   next start. docs/design.md "The Codex mailroom process".
//
// The interface (2026-12-28, the second review of the change): before it reads
// anything of Heyfleet, the process checks that its parent is this plugin's
// own tool server (node running scripts/server.js beside mailroom.js) and that
// the parent of that is the app's bundled codex app-server. When a check
// fails it sends one message { refused: <reason> } on its channel instead of
// its ask { ask: 'token' }, closes the channel and exits 0: 'launcher' (not
// this plugin's tool server under that app-server), 'app-server' (the process
// at <pid> is not the bundled app-server), 'lookup-failed'. Under Orca it sends
// nothing. The tool server writes one line for a refusal to its log (standard
// error): `heyfleet: codex mailroom process not started: <text>`.
//
// Written from the requirement and the interface only, before the code. The
// stand-in app-server is this Node run through an absolute symlink at
// <scratch>/ChatGPT.app/Contents/Resources/codex-cli/codex, with the word
// app-server among its arguments, so that lookUpProcess sees the app's bundled
// app-server and the tool server's gate takes it as its parent. On Linux the
// gate reads /proc/<pid>/exe, which resolves the symlink: skipped there. HOME
// is a scratch home and PATH an empty scratch folder, so no gcloud is found and
// no token is ever got; a store with no chats, so nothing is queued or opened.
//
// The background process that the real tool server starts is detached, and
// its output goes nowhere, so its exit code cannot be seen here: these tests
// see it run (it holds the lease: the lease's holder names its pid, and ps
// shows that pid running mailroom.js for this stand-in app-server) and end
// (that pid no longer runs it; its row deleted, the lease released).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  PROCESS_KEY, readMailroomProcess, claimMailroomProcess, lookUpProcess, isAppServer,
} from '../../../plugins/codex/scripts/mailroom.js';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { makeHome, codexStore, envWithoutOrca, within, listTree, pluginDir, scriptsDir } from './helpers.js';
import { appServerChain } from './chain.js';
import { olderStore, storeUntouched, assertSameStore } from './older-store.js';

const skip = process.platform !== 'darwin' ? 'macOS only: on Linux the gate reads /proc/<pid>/exe' : false;
const SCRIPT = path.join(scriptsDir, 'mailroom.js');
const SERVER = path.join(scriptsDir, 'server.js');
const OPTIONS = { skip, timeout: 60_000 };
// Only stops a broken run, as at ebb3d19 (the second review asked for them back).
const BOUND_MS = 10_000;
// The variable that carried the token before 2026-12-28: never set for the script.
const OLD_TOKEN_VAR = 'HEYFLEET_CODEX_MAILROOM_TOKEN';
const UNCLAIMED = 'ab12cd34ab12cd34ab12cd34ab12cd34';
const REFUSED_LINE = 'heyfleet: codex mailroom process not started: ';
const APP_SERVER_TEXT = 'its app-server is not the app\'s own codex app-server';

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const rawRow = (store) => store.getState(PROCESS_KEY);
// The pid in a lease holder (`<host>:<pid>:<random>`), or null.
const holderPid = (holder) => {
  const m = /:(\d+):[0-9a-f]+$/.exec(holder ?? '');
  return m ? Number(m[1]) : null;
};

// What ps shows as the arguments of pid, or null when it runs nothing.
function argsOf(pid) {
  const result = spawnSync('/bin/ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
  const text = result.status === 0 ? result.stdout.trim() : '';
  return text === '' ? null : text;
}

// Every child started here, killed (SIGKILL) when the test ends, pass or fail:
// at once in the scratch folder's clean-up, before the folder is removed, and
// waited for in t.after. Only the test's own children, and only while they run.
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

// The test plays the launcher itself (straight from the test, with an IPC
// channel): it answers an ask with answer. c.asked is the script's first
// message, or null while none came.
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
    if (message?.ask !== 'token') return close();
    try {
      proc.send(answer, close);
    } catch {
      close();
    }
  });
}

// A scratch world: an empty PATH folder and the stand-in app-server (chain.js).
// - run(home, { token }): the script through a relay that answers its ask
//   with { token } (a launcher that is not this plugin's tool server); with no
//   token, started by the test with no IPC channel (run by hand);
//   direct(home, { answer }): started by the test with an IPC channel.
// - serve(home, chain): the real tool server under chain's stand-in (the
//   default one unless given), which launches the real script as in the app.
// - running(store, server): waits until the script that server launched holds
//   the lease, and gives its pid; stopMailroom(pid, signal) signals it only
//   while that pid runs mailroom.js for this stand-in app-server.
async function world(t) {
  const s = scratch(t, 'issue121-proc-');
  const start = children(t, s);
  const emptyPath = path.join(s.dir, 'empty-path');
  fs.mkdirSync(emptyPath);
  const chain = appServerChain(s, start, { emptyPath });
  const { app } = chain;
  await waitFor(() => isAppServer(lookUpProcess(app.proc.pid)), {
    timeoutMs: 5000, what: 'set-up: lookUpProcess to see the stand-in as the app-server',
  });
  const envFor = (home, extraEnv = {}) => {
    const env = envWithoutOrca({ HOME: home, PATH: emptyPath, ...extraEnv });
    delete env.NODE_TEST_CONTEXT; // the script is not a test file
    delete env[OLD_TOKEN_VAR];
    return env;
  };
  const argsFor = (pid) => ['--app-server', String(pid)];
  const run = (home, { token, extraEnv, appServerPid = app.proc.pid } = {}) => {
    const env = envFor(home, extraEnv);
    if (token !== undefined) return chain.launch({ script: SCRIPT, args: argsFor(appServerPid), env, cwd: pluginDir, mode: 'answer', answer: { token } });
    const child = start(process.execPath, [SCRIPT, ...argsFor(appServerPid)], { cwd: pluginDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.ipc = false;
    child.asked = null;
    return child;
  };
  const direct = (home, { answer }) => {
    const child = start(process.execPath, [SCRIPT, ...argsFor(app.proc.pid)], { cwd: pluginDir, env: envFor(home), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.ipc = true;
    answerIfAsked(child, answer);
    return child;
  };
  const serve = (home, on = chain) => on.toolServer({ script: SERVER, env: envFor(home), cwd: pluginDir });
  // The script's pid runs mailroom.js for this world's stand-in app-server.
  const ours = (pid) => {
    const args = argsOf(pid);
    return args !== null && args.includes(SCRIPT) && args.includes(`--app-server ${app.proc.pid}`);
  };
  const mailrooms = new Set();
  s.onCleanup(() => {
    for (const pid of mailrooms) {
      if (ours(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // gone meanwhile
        }
      }
    }
  });
  const running = async (store, server) => {
    let seen = false;
    let pid = null;
    await waitFor(() => {
      if (server.exitCode !== null || server.signalCode !== null) throw new Error(`the tool server exited (code ${server.exitCode}); its log: ${server.stderr}`);
      const row = readMailroomProcess(store);
      if (row) seen = true;
      else if (seen) throw new Error(`the row was given back: the script the tool server launched ended instead of running; the tool server's log: ${server.stderr}`);
      const holder = holderPid(holderOf(store));
      if (holder === null) return false;
      if (holder === server.pid) throw new Error(`the tool server took the lease: the script it launched is not running; its log: ${server.stderr}`);
      pid = holder;
      return ours(holder);
    }, { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the script that the real tool server launched to take the lease' });
    mailrooms.add(pid);
    assert.deepEqual(Object.keys(JSON.parse(rawRow(store))).sort(), ['at', 'token'], 'the row holds only the token and the time');
    return pid;
  };
  const stopMailroom = async (pid, signal = 'SIGTERM') => {
    if (ours(pid)) process.kill(pid, signal);
    await waitFor(() => !ours(pid), { timeoutMs: BOUND_MS, intervalMs: 5, what: `the script to end on ${signal}` });
  };
  const endServer = async (server) => {
    server.end();
    return within(server.exited, BOUND_MS, 'the tool server to end with its input');
  };
  const setUp = (name = 'home') => makeHome(s, name, 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  // The store of a set-up home, its seed lease released, as a tool server finds it.
  const storeOf = (home) => {
    const ctx = codexStore(s, home);
    ctx.lease.release();
    return ctx;
  };
  return { s, start, chain, app, run, direct, serve, running, stopMailroom, endServer, ours, emptyPath, setUp, storeOf };
}

// What the script said first on its channel, for a failure text.
const firstOf = (child) => (!child.ipc
  ? 'no IPC channel'
  : `its first message: ${child.asked === null || child.asked === undefined ? 'none' : JSON.stringify(child.asked)}`);

async function exitsAtOnce(child, what) {
  const { code, signal } = await within(child.exited, BOUND_MS, `${what} (${firstOf(child)}): the process to exit`);
  assert.equal(signal, null, `${what}: no signal; stderr: ${child.stderr}`);
  assert.equal(code, 0, `${what}: exit code 0; stderr: ${child.stderr}`);
  assert.equal(child.stdout, '', `${what}: nothing on stdout`);
}

// Waits for the script to exit by itself, and fails as soon as the older store
// gets a -wal or -shm or changes instead.
async function exitsLeavingStore(child, old, what) {
  await waitFor(() => storeUntouched(old, what, () => `; ${firstOf(child)}`) && (child.proc.exitCode !== null || child.proc.signalCode !== null), {
    timeoutMs: BOUND_MS, intervalMs: 1, what: `${what}: the process to exit by itself`,
  });
  await exitsAtOnce(child, what);
  assertSameStore(old, what);
}

function assertRefusedLauncher(child, what) {
  assert.deepEqual(child.proc.firstMessage ?? child.asked, { refused: 'launcher' }, `${what}: the script's one message is { refused: 'launcher' } (${firstOf(child)})`);
  if (child.messages) assert.deepEqual(child.messages, [{ refused: 'launcher' }], `${what}: no other message, never { ask: 'token' }`);
}

// The tool server's log lines of a refusal.
const refusalLines = (server) => server.stderr.split('\n').filter((line) => line.startsWith(REFUSED_LINE));

test('the real script under an Orca variable sends nothing on its channel, exits 0 at once and creates nothing', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  const orca = w.run(b.home, { token: UNCLAIMED, extraEnv: { ORCA_AGENT_SESSION_ID: 'x' } });
  await exitsAtOnce(orca, 'under Orca');
  assert.deepEqual(orca.messages, [], 'under Orca: nothing is sent on the channel, no ask and no refusal');
  assert.deepEqual(listTree(b.home), before, 'under Orca: nothing created under home');
});

test('launched by the real tool server under a process that is not the app\'s app-server, the real script is refused for its app-server, and the tool server says so once in its log; under the stand-in app-server, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();

  // The intended process is the real grandparent: it starts the real tool
  // server, whose gate takes any parent inside ChatGPT.app/Contents/, and the
  // tool server launches the script with --app-server <that process>.
  const ctx = w.storeOf(b.home);
  for (const [what, rel, words] of [
    ['a helper in the bundle, with the word app-server', 'ChatGPT.app/Contents/Helpers/x', ['app-server']],
    ['the bundled codex, not as app-server', 'ChatGPT.app/Contents/Resources/codex-cli/codex', ['exec-server']],
  ]) {
    const other = appServerChain(w.s, w.start, { emptyPath: w.emptyPath, rel, words, name: what.replace(/\W+/g, '-') });
    await waitFor(() => lookUpProcess(other.app.proc.pid) !== null, { timeoutMs: 5000, what: `set-up: ${what}: ps to see it` });
    assert.equal(isAppServer(lookUpProcess(other.app.proc.pid)), false, `set-up: ${what} is not the app-server`);
    const server = w.serve(b.home, other);
    try {
      // Settled once the tool server, its row given back, holds the lease itself.
      await waitFor(() => {
        if (server.exitCode !== null) throw new Error(`${what}: the tool server exited; its log: ${server.stderr}`);
        return server.pid !== null && holderPid(holderOf(ctx.store)) === server.pid;
      }, { timeoutMs: BOUND_MS, intervalMs: 5, what: `${what}: the refused script to end and the tool server to take the lease` });
    } finally {
      await w.endServer(server);
    }
    assert.deepEqual(refusalLines(server), [`${REFUSED_LINE}${APP_SERVER_TEXT}`], `${what}: the tool server writes one line that the script was refused for its app-server (the look-up of that process was reached); its log: ${JSON.stringify(server.stderr)}`);
    await other.stop();
  }

  // The contrast: the stand-in app-server.
  const server = w.serve(b.home);
  try {
    const pid = await w.running(ctx.store, server);
    await w.endServer(server);
    await w.stopMailroom(pid);
  } finally {
    if (server.exitCode === null) await w.endServer(server);
  }
  assert.deepEqual(refusalLines(server), [], 'no refusal line for the launch that runs');
});

test('scenario "The process run by hand", with a closed older store: run by hand, started straight by another process, or by a relay under the app-server that is not this plugin\'s tool server, with an unclaimed token or with a different claim, it never asks, sends { refused: launcher } where it has a channel, exits 0 at once, and the store stays byte for byte as it was with no -wal or -shm; launched by the real tool server, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const unclaimed = w.setUp('home-unclaimed');
  const otherClaim = w.setUp('home-other-claim');
  const oldUnclaimed = olderStore(w.s, unclaimed.home, { claim: false });
  const oldClaimed = olderStore(w.s, otherClaim.home); // the claim of another token
  for (const [what, home, old, launch] of [
    ['the reviewer\'s relay under the app-server, with an unclaimed token', unclaimed.home, oldUnclaimed, (h) => w.run(h, { token: UNCLAIMED })],
    ['the reviewer\'s relay under the app-server, with a different claim', otherClaim.home, oldClaimed, (h) => w.run(h, { token: UNCLAIMED })],
    ['a relay that answers an empty token', unclaimed.home, oldUnclaimed, (h) => w.run(h, { token: '' })],
    ['started straight by another process, which answers an unclaimed token if asked', unclaimed.home, oldUnclaimed, (h) => w.direct(h, { answer: { token: UNCLAIMED } })],
    ['run by hand: no IPC channel', unclaimed.home, oldUnclaimed, (h) => w.run(h)],
    ['run by hand, with a different claim', otherClaim.home, oldClaimed, (h) => w.run(h)],
  ]) {
    const files = listTree(home);
    const child = launch(home);
    await exitsLeavingStore(child, old, what);
    if (child.ipc) assertRefusedLauncher(child, what);
    assert.deepEqual(listTree(home), files, `${what}: nothing created or removed under home`);
  }

  const b = w.setUp('home-run');
  const ctx = w.storeOf(b.home);
  const server = w.serve(b.home);
  try {
    const pid = await w.running(ctx.store, server);
    await w.endServer(server);
    await w.stopMailroom(pid);
  } finally {
    if (server.exitCode === null) await w.endServer(server);
  }
});

test('the real script with no setup exits 0 at once and creates nothing; once set up, launched by the real tool server, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const home = path.join(w.s.dir, 'home');
  fs.mkdirSync(home);
  const child = w.run(home, { token: UNCLAIMED });
  await exitsAtOnce(child, 'not set up');
  assertRefusedLauncher(child, 'not set up, through a relay');
  assert.deepEqual(listTree(home), [], 'nothing created under home');

  w.setUp('home');
  const ctx = w.storeOf(home);
  const server = w.serve(home);
  try {
    const pid = await w.running(ctx.store, server);
    await w.endServer(server);
    await w.stopMailroom(pid);
  } finally {
    if (server.exitCode === null) await w.endServer(server);
  }
});

test('a second real script with another token, while the first one runs, exits 0 at once and leaves the row and the lease unchanged', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const server = w.serve(b.home);
  let pid = null;
  try {
    pid = await w.running(ctx.store, server);
    const raw = rawRow(ctx.store);
    const holder = holderOf(ctx.store);
    const second = w.run(b.home, { token: 'ef56ef56ef56ef56ef56ef56ef56ef56' });
    await exitsAtOnce(second, 'a second process');
    assertRefusedLauncher(second, 'a second process, through a relay');
    await exitsAtOnce(w.run(b.home), 'one run by hand');
    assert.equal(readMailroomProcess(ctx.store).token, JSON.parse(raw).token, 'the row still holds the first one\'s token');
    assert.equal(holderOf(ctx.store), holder, 'the lease holder unchanged');
    assert.equal(w.ours(pid), true, 'the first one still runs');
  } finally {
    await w.endServer(server);
    if (pid !== null) await w.stopMailroom(pid);
  }
});

test('scenario "The app quits or its app-server ends": the running script ends within about 10 s after the app-server is killed, row deleted, lease released', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const server = w.serve(b.home);
  const pid = await w.running(ctx.store, server);
  await w.endServer(server);
  await sleep(300);
  assert.equal(w.ours(pid), true, 'it keeps running while the app-server runs, also with no tool server');

  w.app.proc.kill('SIGKILL');
  await w.app.exited;
  await waitFor(() => !w.ours(pid), { timeoutMs: 12_000, intervalMs: 5, what: 'the script to end after the app-server ended' });
  assert.equal(rawRow(ctx.store), null, 'its row deleted');
  assert.equal(holderOf(ctx.store), null, 'the lease released');
});

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`the running script ends on ${sig}, row deleted, lease released`, OPTIONS, async (t) => {
    const w = await world(t);
    const b = w.setUp();
    const ctx = w.storeOf(b.home);
    const server = w.serve(b.home);
    const pid = await w.running(ctx.store, server);
    // The tool server first, so that only the script can delete its row.
    await w.endServer(server);
    await w.stopMailroom(pid, sig);
    assert.equal(rawRow(ctx.store), null, 'its row deleted');
    assert.equal(holderOf(ctx.store), null, 'the lease released');
    assert.equal(w.app.proc.exitCode, null, 'set-up: the app-server still runs');
  });
}

test('after a crash (SIGKILL of the real script) the row holds only the token and the time, and the next claim replaces it once it is stale', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const server = w.serve(b.home);
  const pid = await w.running(ctx.store, server);
  const claimed = readMailroomProcess(ctx.store).token;
  await w.endServer(server);
  await w.stopMailroom(pid, 'SIGKILL');
  const row = JSON.parse(rawRow(ctx.store));
  assert.deepEqual(Object.keys(row).sort(), ['at', 'token'], `only the token and the time are kept: ${JSON.stringify(row)}`);
  assert.equal(row.token, claimed);
  assert.equal(claimMailroomProcess(ctx.store, { now: row.at + 1000 }), null, 'not claimed again while current');
  const next = claimMailroomProcess(ctx.store, { now: row.at + 45_000 });
  assert.ok(next, 'claimed again once stale');
  assert.deepEqual(Object.keys(JSON.parse(rawRow(ctx.store))).sort(), ['at', 'token'], 'the new row replaces it, again with only a token and a time');
  assert.notEqual(readMailroomProcess(ctx.store).token, claimed);
});
