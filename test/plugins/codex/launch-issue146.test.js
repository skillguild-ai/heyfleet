// A launch that the tool server did not ask for opens nothing (2026-12-28).
//
// Requirement: openspec/specs/harness-plugins/spec.md "Codex plugin in the
// Codex app": "The process SHALL run only when the tool server that started
// it asked for it ... which it SHALL check before it opens anything of
// Heyfleet; run in any other way, it SHALL do nothing", and the scenario "The
// process run by hand" (it SHALL end at once, open nothing of Heyfleet and
// start no mailroom). The second review round on the merged head found that a
// valid app-server lookup and an unclaimed token in the environment still made
// the process read the setup and create (or upgrade) the store before it
// checked the claim. The review of the change after it (2026-12-28) found that
// a process started by any parent could still ask for a token, and so read the
// setup and upgrade an older store, before anything showed that a tool server
// of that app-server had started it.
//
// The interface these tests are written against:
// - The token travels only on the process's Node IPC channel (spawn with stdio
//   [..., 'ipc']). Once ready, the script listens and asks { ask: 'token' };
//   the tool server answers with one message { token }, then
//   child.disconnect(). A token sent before the script listens is lost (seen
//   2026-12-28), so nothing is sent before the ask. With no IPC channel, or
//   when the channel closes first, or when the answer is not
//   { token: <nonempty string> }, the script exits 0 at once and reads and
//   opens nothing under home, also when HEYFLEET_CODEX_MAILROOM_TOKEN is set in
//   its environment, claimed or not.
// - Before it asks, the script checks its launcher: the parent of its own
//   parent must be the app-server of --app-server. mailroom.js exports
//   parentPidOf(pid), the parent pid from `ps -o ppid=`, or null. When the
//   check fails, it never asks, closes the channel and reads and opens nothing.
// - main(argv, deps) takes deps.ppid (left out: process.ppid), deps.parentOf
//   (left out: parentPidOf), deps.receiveToken (an async function that gives
//   the handshake's token or null), deps.home, deps.env, and passes lookUp,
//   alive, clock, every, renewMs, watchEveryMs, lookCloserMs, staleMs, pubsub,
//   makePubSub, tokens, certs, queue and log on to startCodexMailroom.
// - spawnMailroomProcess({ ..., confirm }) answers the child's ask with
//   { token } only when confirm() is true at the ask; otherwise it closes the
//   channel and sends nothing. Left out, confirm counts as true. The tool
//   server's confirm is true only while its row is current and holds that
//   token. The tool server hands it over as startMailroomProcess(token,
//   { confirm }) (settled 2026-12-28).
//
// Written from the requirement and the interface only, before the code.
// macOS only for the real processes, like mailroom-process-spawn.test.js: the
// stand-in app-server is this Node run through a symlink at
// <scratch>/ChatGPT.app/Contents/Resources/codex-cli/codex, with the word
// app-server among its arguments, so that lookUpProcess sees the app's bundled
// app-server. A launch by a tool server goes through it (chain.js): the test →
// stand-in app-server → relay (a stand-in tool server) → mailroom.js. HOME is a
// scratch home and PATH an empty scratch folder, so no gcloud is found. Every
// child is killed at the end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as mailroomModule from '../../../plugins/codex/scripts/mailroom.js';
import {
  PROCESS_KEY, readMailroomProcess, claimMailroomProcess, lookUpProcess, isAppServer, main, startCodexMailroom, spawnMailroomProcess,
} from '../../../plugins/codex/scripts/mailroom.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { openStore } from '../../../core/store.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  APP_CODEX, FAST, makeHome, codexStore, codexStoreFile, envWithoutOrca, within, listTree, pluginDir, scriptsDir, TOKENS, queueRecorder,
} from './helpers.js';
import { appServerChain } from './chain.js';

const skip = process.platform !== 'darwin' ? 'macOS only: on Linux the gate reads /proc/<pid>/exe' : false;
const SCRIPT = path.join(scriptsDir, 'mailroom.js');
// Many node starts on a busy machine: the bound only stops a broken run.
const OPTIONS = { skip, timeout: 240_000 };
const EXIT_BOUND_MS = 45_000;
// The variable that carried the token before 2026-12-28: it must count for nothing now.
const OLD_TOKEN_VAR = 'HEYFLEET_CODEX_MAILROOM_TOKEN';
const UNCLAIMED = 'ab12cd34ab12cd34ab12cd34ab12cd34';

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const rawRow = (store) => store.getState(PROCESS_KEY);
const writeRow = (store, row) => store.setState(PROCESS_KEY, JSON.stringify(row));

// Each way of starting the script that is not the handshake of a tool server:
// [what, handshake]. undefined = no IPC channel at all (run by hand);
// { close: 'before-ask' } = the channel closed at once; { close: 'after-ask' }
// = closed after the script's ask, with no answer; { answer } = that answer to
// the ask, then the channel closed. The ones with a channel go through the
// chain of a real launch (the launcher's check passes), so that the script
// reaches its ask.
const NOT_A_HANDSHAKE = [
  ['run by hand: no IPC channel', undefined],
  ['the IPC channel closes before the script asks', { close: 'before-ask' }],
  ['the IPC channel closes after the ask, with no answer', { close: 'after-ask' }],
  ['an answer with an empty token', { answer: { token: '' } }],
  ['an answer that is a bare string', { answer: UNCLAIMED }],
  ['an answer with no token', { answer: { hello: 'kq' } }],
  ['an answer whose token is not a string', { answer: { token: 1234 } }],
];
// The handshakes in which the script must have asked before it ended.
const asks = (handshake) => handshake !== undefined && handshake.close !== 'before-ask';
const modeOf = (handshake) => (handshake.close ? `close-${handshake.close}` : 'answer');

// The confirm that the tool server hands to startMailroomProcess(token, { confirm }).
const confirmOf = (second) => second?.confirm;

// Every child started here, killed (SIGKILL) when the test ends, pass or fail.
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

// The test's own side of a channel to a script that the test started itself
// (a launcher that is not a tool server of the app-server): answers the
// script's ask with answer, if the script asks. c.asked is the script's first
// message on the channel, or null while none came.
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

function assertAsked(child, handshake, what) {
  if (!asks(handshake)) return;
  assert.deepEqual(child.asked, { ask: 'token' }, `${what}: the script asks { ask: 'token' } on its channel once it listens (nothing may be sent to it before)`);
}

// A scratch world: an empty PATH folder, the stand-in app-server of a chain,
// and run() to start the script for a home with a token in its environment
// (envToken) and a handshake (see NOT_A_HANDSHAKE): with no handshake straight
// from the test, with one through the chain. direct() starts it straight from
// the test (the wrong launcher), with an IPC channel when answer is given.
async function world(t) {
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
  const launch = (home, { mode, answer, envToken } = {}) => chain.launch({ script: SCRIPT, args, env: envFor(home, envToken), cwd: pluginDir, mode, answer });
  const setUp = (name = 'home') => makeHome(s, name, 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  return { s, start, app, run, direct, launch, emptyPath, setUp };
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
    if (rawRow(store) !== raw) throw new Error(`${what}: the row was written (the token from the environment was used) instead of an exit at once: ${rawRow(store)}`);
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

// ------------------------------------------------------------ an older store

// A store as an older version left it, with a claimed row: made by the
// current code, closed, then one column of the current schema dropped
// (friends.jobs_since), so that any open by the current code adds it back and
// changes the file. No -wal or -shm is left. Gives the file, its bytes and the
// claimed token.
function olderStore(s, home) {
  const file = codexStoreFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const store = openStore(file);
  const token = claimMailroomProcess(store);
  store.close();
  assert.ok(token, 'set-up: a claimed token');
  const db = new DatabaseSync(file);
  db.exec('ALTER TABLE friends DROP COLUMN jobs_since');
  db.close();
  for (const f of [`${file}-wal`, `${file}-shm`]) assert.equal(fs.existsSync(f), false, `set-up: no ${path.basename(f)} is left`);
  const bytes = fs.readFileSync(file);
  // That it is older: the current code's open of a copy changes the copy.
  const probe = path.join(s.dir, 'probe', 'store.db');
  fs.mkdirSync(path.dirname(probe), { recursive: true });
  fs.copyFileSync(file, probe);
  openStore(probe, { create: false }).close();
  assert.equal(fs.readFileSync(probe).equals(bytes), false, 'set-up: the store is older (an open by the current code upgrades it)');
  return { file, bytes, token };
}

function assertSameStore(old, what) {
  for (const f of [`${old.file}-wal`, `${old.file}-shm`]) {
    assert.equal(fs.existsSync(f), false, `${what}: ${path.basename(f)} must not be created (the store is not opened)`);
  }
  assert.equal(fs.readFileSync(old.file).equals(old.bytes), true, `${what}: the older store stays byte for byte as it was (not opened, not upgraded)`);
}

// Waits for the script to exit by itself, and fails as soon as the older store
// changes or gets a -wal or -shm instead.
async function exitsLeavingStore(child, old, what) {
  await waitFor(() => {
    for (const f of [`${old.file}-wal`, `${old.file}-shm`]) {
      if (fs.existsSync(f)) throw new Error(`${what}: ${path.basename(f)} was created (the store was opened) instead of an exit at once; the script's first message: ${JSON.stringify(child.asked)}`);
    }
    if (!fs.readFileSync(old.file).equals(old.bytes)) throw new Error(`${what}: the older store was changed instead of an exit at once; the script's first message: ${JSON.stringify(child.asked)}`);
    return child.proc.exitCode !== null || child.proc.signalCode !== null;
  }, { timeoutMs: EXIT_BOUND_MS, intervalMs: 5, what: `${what}: the process to exit by itself` });
  await exitsAtOnce(child, what);
}

// ============================================================ not a handshake

test('the reviewer\'s case: a full setup, no store, the stand-in app-server and an unclaimed token in the environment, with no handshake of a tool server, exits 0 at once and creates no store, -wal or -shm', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  for (const [what, handshake] of NOT_A_HANDSHAKE) {
    const child = w.run(b.home, { envToken: UNCLAIMED, handshake });
    await exitsAtOnce(child, what);
    assertNoStore(b.home, what);
    assertAsked(child, handshake, what);
    assert.deepEqual(listTree(b.home), before, `${what}: nothing created or removed under home`);
  }
});

test('with a store and a claimed token in the environment, but no handshake of a tool server, it exits 0 at once: the row, the lease and the files stay as they were', OPTIONS, async (t) => {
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
    const child = w.run(b.home, { envToken: claimed, handshake });
    await exitsTouchingNothing(child, ctx.store, raw, `${what} (claimed token in the environment)`);
    assertAsked(child, handshake, what);
    assert.equal(rawRow(ctx.store), raw, `${what}: the row is not renewed: the environment's token counts for nothing`);
    assert.equal(holderOf(ctx.store), null, `${what}: the lease not taken`);
    assert.deepEqual(listTree(b.home), files, `${what}: no file created or removed under home`);
  }
});

// ============================================================ the launcher is checked first

test('parentPidOf(pid) gives the parent pid from ps, and null for a pid that does not exist', { timeout: 60_000 }, () => {
  assert.equal(typeof mailroomModule.parentPidOf, 'function', 'mailroom.js exports parentPidOf');
  assert.equal(mailroomModule.parentPidOf(process.pid), process.ppid, 'the parent of this test process');
  assert.equal(mailroomModule.parentPidOf(2 ** 22 + 12_345), null, 'null for a pid that does not exist');
});

test('the real script started by a parent that is not a tool server of the app-server (the test itself), with a full setup, the stand-in app-server and an older store: it exits 0 at once, never asks, and leaves the store byte for byte as it was', OPTIONS, async (t) => {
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
    assertSameStore(old, what);
    assert.equal(child.asked, null, `${what}: the script never asks for a token when its launcher is not a tool server of the app-server (it asked ${JSON.stringify(child.asked)})`);
    assert.deepEqual(listTree(b.home), before, `${what}: nothing created or removed under home`);
  }
});

// The app-server look of a stand-in, for the in-process tests that give lookUp.
const APP_PID = 4242;
const APP_LOOK = Object.freeze({ executable: APP_CODEX, args: [APP_CODEX, 'app-server'], startedAt: 'Sun Dec 27 09:00:00 2026' });
const PPID = 5151; // the tool server, as main's deps.ppid

test('main(argv, deps) with a parentOf that names another parent (or none) returns off: it never calls receiveToken, and an older store stays byte for byte as it was', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const old = olderStore(w.s, b.home);
  const before = listTree(b.home);
  const appServerPid = w.app.proc.pid; // a real app-server look, so that only the launcher check stops it
  for (const [what, parent] of [['another parent', appServerPid + 1], ['no parent known (ps failed)', null]]) {
    let asked = 0;
    const parents = [];
    const env = envWithoutOrca({ HOME: b.home, PATH: w.emptyPath });
    delete env[OLD_TOKEN_VAR];
    const result = await within(main(['--app-server', String(appServerPid)], {
      home: b.home,
      env,
      ppid: PPID,
      parentOf: (pid) => {
        parents.push(pid);
        return parent;
      },
      receiveToken: async () => {
        asked += 1;
        return old.token;
      },
      tokens: TOKENS,
      certs,
      makePubSub: () => {
        throw new Error('no Pub/Sub may be made for a launch by another parent');
      },
      every: () => () => {},
      queue: queueRecorder(true).queue,
      log: () => {},
    }), EXIT_BOUND_MS, `${what}: main to return`);
    assert.equal(asked, 0, `${what}: receiveToken is never called when the launcher is not a tool server of the app-server`);
    assert.equal(result, 'off', `${what}: main returns off (got ${JSON.stringify(result)})`);
    assert.ok(parents.length > 0 && parents.every((pid) => pid === PPID), `${what}: the launcher is checked as parentOf(deps.ppid) (calls: ${JSON.stringify(parents)})`);
    assertSameStore(old, what);
    assert.deepEqual(listTree(b.home), before, `${what}: nothing created or removed under home`);
  }
});

// Only a tool server of the plugin starts the process (scenario "The process
// run by hand"): its launcher is a child of the app-server, never the
// app-server itself (2026-12-28: a check that also took ppid === app-server
// was not caught by any test).
test('main(argv, deps) whose own parent is the app-server itself (deps.ppid is the app-server, whose parent is another pid) returns off: it never calls receiveToken, and an older store stays byte for byte as it was', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const old = olderStore(w.s, b.home);
  const before = listTree(b.home);
  const appServerPid = w.app.proc.pid; // a real app-server look, so that only the launcher check stops it
  let asked = 0;
  const parents = [];
  const env = envWithoutOrca({ HOME: b.home, PATH: w.emptyPath });
  delete env[OLD_TOKEN_VAR];
  const result = await within(main(['--app-server', String(appServerPid)], {
    home: b.home,
    env,
    ppid: appServerPid,
    parentOf: (pid) => {
      parents.push(pid);
      return pid === appServerPid ? 1 : null;
    },
    receiveToken: async () => {
      asked += 1;
      return old.token;
    },
    tokens: TOKENS,
    certs,
    makePubSub: () => {
      throw new Error('no Pub/Sub may be made for a launch by the app-server itself');
    },
    every: () => () => {},
    queue: queueRecorder(true).queue,
    log: () => {},
  }), EXIT_BOUND_MS, 'main to return');
  assert.equal(asked, 0, 'receiveToken is never called when the launcher is the app-server itself, not a tool server of it');
  assert.equal(result, 'off', `main returns off (got ${JSON.stringify(result)})`);
  assert.ok(parents.every((pid) => pid === appServerPid), `the launcher is checked as parentOf(deps.ppid) (calls: ${JSON.stringify(parents)})`);
  assertSameStore(old, 'a launch by the app-server itself');
  assert.deepEqual(listTree(b.home), before, 'nothing created or removed under home');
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
// parentOf names the app-server for deps.ppid, receiveToken gives a promise
// that the test resolves with reply(), the clock is the test's, every() is
// recorded and runs nothing by itself, lookUp and alive are stand-ins.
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
    s, b, ctx, now: T1, lookUps: 0, alive: true, asked: 0, schedules: [],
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
    parentOf: (pid) => (pid === PPID ? APP_PID : null),
    receiveToken: () => {
      d.asked += 1;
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

test('main with a launcher that is a tool server of the app-server and a claimed token handed over IPC runs: nothing is read before the reply, the row holds the token at the reply\'s time, the renewal writes its own time, and the app-server gone ends it', { timeout: 60_000 }, async (t) => {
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
  assert.deepEqual(first, { asked: true }, `main asks for the token (it settled first: ${JSON.stringify(first)})`);
  assert.equal(d.lookUps, 0, 'before the reply, the app-server is not looked up');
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

test('main with a launcher that is a tool server of the app-server, whose handshake gives null: off, and nothing is read or written', { timeout: 60_000 }, async (t) => {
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
  assert.equal(d.lookUps, 0, 'the app-server is not looked up');
  assert.equal(rawRow(d.ctx.store), claimedRaw, 'the row stays as the tool server wrote it');
  assert.equal(holderOf(d.ctx.store), null, 'the lease is not taken');
  assert.deepEqual(d.schedules, [], 'nothing is scheduled');
  assert.deepEqual(listTree(d.b.home), files, 'no file created or removed under home');
});

test('the transport through a real launch: the script, started by a tool server of the stand-in app-server, asks { ask: token } once and, once answered, closes its own channel', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  // No store: the script then ends at once after the reply (not-asked), so no
  // claim has to stay current in real time.
  const child = w.launch(b.home, { mode: 'answer-open', answer: { token: UNCLAIMED } });
  await exitsAtOnce(child, 'a launch through the chain');
  assert.deepEqual(child.messages, [{ ask: 'token' }], 'the script sends one message, its ask');
  assert.equal(child.disconnected, true, 'the script closes the channel itself once answered (the stand-in tool server never does)');
  assertNoStore(b.home, 'a token with no store');
  assert.deepEqual(listTree(b.home), before, 'nothing created or removed under home');
});

test('main(argv, { receiveToken }) with a handshake that gives null returns off and creates nothing under home, also with a token in deps.env and the stand-in app-server', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  let asked = 0;
  const env = envWithoutOrca({ HOME: b.home, PATH: w.emptyPath, [OLD_TOKEN_VAR]: UNCLAIMED });
  const result = await within(main(['--app-server', String(w.app.proc.pid)], {
    home: b.home,
    env,
    ppid: PPID,
    parentOf: (pid) => (pid === PPID ? w.app.proc.pid : null),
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
  assert.equal(result, 'off', `main returns off when the handshake gives no token (got ${JSON.stringify(result)})`);
  assertNoStore(b.home, 'main with no handshake token');
  assert.deepEqual(listTree(b.home), before, 'nothing created under home');
  assert.ok(asked <= 1, 'the handshake is asked at most once');
});

// ============================================================ a token but no store: nothing is created

// With no store there can be no claim of a tool server, so a nonempty token
// is one that nobody asked for: the process creates no store to check it.
// The app-server look is a stand-in here (no process is started).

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
  const env = envWithoutOrca({ HOME: b.home, PATH: w.emptyPath });
  delete env[OLD_TOKEN_VAR];
  const result = await within(main(['--app-server', String(w.app.proc.pid)], {
    home: b.home,
    env,
    ppid: PPID,
    parentOf: (pid) => (pid === PPID ? w.app.proc.pid : null),
    receiveToken: async () => UNCLAIMED,
    tokens: TOKENS,
    certs,
    makePubSub: () => {
      throw new Error('no Pub/Sub may be made for a token that nobody claimed');
    },
  }), EXIT_BOUND_MS, 'main to return');
  assert.equal(result, 'not-asked', `main returns not-asked (got ${JSON.stringify(result)})`);
  assertNoStore(b.home, 'main with a token and no store');
  assert.deepEqual(listTree(b.home), before, 'nothing created or removed under home');
});

// ============================================================ the tool server confirms its claim at the ask

// A fake child as spawn() gives one, with an IPC channel: records what is sent
// and each disconnect. The test plays the script's ask with ask().
function ipcChild(pid = 6200) {
  const child = new EventEmitter();
  child.pid = pid;
  child.sent = [];
  child.disconnects = 0;
  child.connected = true;
  child.channel = { unref: () => {} };
  child.unref = () => {};
  child.send = (message, cb) => {
    child.sent.push(message);
    if (cb) queueMicrotask(() => cb(null));
    return true;
  };
  child.disconnect = () => {
    child.disconnects += 1;
    child.connected = false;
  };
  child.ask = () => child.emit('message', { ask: 'token' });
  return child;
}

function fakeSpawn() {
  const children = [];
  const spawnStub = () => {
    const child = ipcChild(6200 + children.length);
    children.push(child);
    return child;
  };
  return { children, spawn: spawnStub };
}

test('spawnMailroomProcess with confirm: it asks confirm at the child\'s ask, not before; false sends no token and closes the channel; true sends one { token }', { timeout: 60_000 }, async () => {
  for (const [what, answer] of [['confirm false', false], ['confirm true', true]]) {
    const f = fakeSpawn();
    let confirms = 0;
    const child = spawnMailroomProcess({
      appServerPid: APP_PID, token: UNCLAIMED, env: {}, execPath: '/nowhere/node', spawn: f.spawn,
      confirm: () => {
        confirms += 1;
        return answer;
      },
    });
    assert.ok(child, `${what}: set-up: a child`);
    assert.equal(confirms, 0, `${what}: confirm is not called before the ask`);
    assert.deepEqual(child.sent, [], `${what}: nothing is sent before the ask`);
    child.ask();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(confirms, 1, `${what}: confirm is called once, at the ask`);
    if (answer) {
      assert.deepEqual(child.sent, [{ token: UNCLAIMED }], `${what}: one { token } is sent`);
    } else {
      assert.deepEqual(child.sent, [], `${what}: no token is sent when the claim is not confirmed at the ask`);
      assert.ok(child.disconnects >= 1, `${what}: the channel is closed`);
    }
  }
});

// A set-up Codex home with its store and no lease held, and a tool server on
// it whose startMailroomProcess is start(token, second).
async function toolServerWith(t, start) {
  const s = scratch(t, 'issue146-confirm-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const ctx = codexStore(s, b.home, { base: Date.now() - MINUTE });
  ctx.lease.release();
  const LONG = 10 * 60 * 60 * 1000;
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startCodexToolServer({
    home: b.home, env: {}, parentExecutable: APP_CODEX, input, output,
    pubsub: google.client('tool-server'), tokens: TOKENS, certs, queue: queueRecorder(true).queue,
    wakeEveryMs: 20, log: () => {}, mailroom: { ...FAST, takeoverMs: LONG, acquireEveryMs: LONG },
    mailroomProcessEveryMs: LONG, untoldEveryMs: LONG, startMailroomProcess: start,
  });
  await client.initialize();
  let ended = null;
  const end = () => {
    if (!ended) {
      client.end();
      ended = within(server.closed, 20_000, 'the tool server to close');
    }
    return ended;
  };
  return { ctx, server, end };
}

test('the tool server\'s confirm, handed to startMailroomProcess: true while its row is current and holds that token; false once the row is replaced, deleted or stale', { timeout: 60_000 }, async (t) => {
  const calls = [];
  const ts = await toolServerWith(t, (token, second) => {
    calls.push({ token, confirm: confirmOf(second) });
    const child = ipcChild();
    child.on('error', () => {});
    return child;
  });
  try {
    assert.equal(calls.length, 1, 'set-up: the process was started once');
    const [{ token, confirm }] = calls;
    assert.equal(typeof confirm, 'function', 'the tool server hands a confirm to startMailroomProcess as its second argument { confirm }');
    assert.equal(confirm(), true, 'true while the row is current and holds the token');
    writeRow(ts.ctx.store, { token: 'another-process', at: Date.now() });
    assert.equal(confirm(), false, 'false once another token holds the row');
    ts.ctx.store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY);
    assert.equal(confirm(), false, 'false once the row is deleted');
    writeRow(ts.ctx.store, { token, at: Date.now() - 10 * MINUTE });
    assert.equal(confirm(), false, 'false once the row is stale');
    writeRow(ts.ctx.store, { token, at: Date.now() });
    assert.equal(confirm(), true, 'true again for a current row with the token');
  } finally {
    await ts.end();
  }
});

test('through the real spawnMailroomProcess with an injected spawn: a row replaced or deleted before the child asks gets no token; a row that stands gets one', { timeout: 60_000 }, async (t) => {
  const cases = [
    ['the row stands', () => {}, true],
    ['the row is replaced before the ask', (store) => writeRow(store, { token: 'another-process', at: Date.now() }), false],
    ['the row is deleted before the ask', (store) => store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY), false],
  ];
  for (const [what, change, sends] of cases) {
    await t.test(what, async (st) => {
      const f = fakeSpawn();
      const tokens = [];
      const ts = await toolServerWith(st, (token, second) => {
        tokens.push(token);
        return spawnMailroomProcess({ appServerPid: APP_PID, token, env: {}, execPath: '/nowhere/node', spawn: f.spawn, confirm: confirmOf(second) });
      });
      try {
        assert.equal(f.children.length, 1, `${what}: set-up: one child`);
        const [child] = f.children;
        change(ts.ctx.store);
        child.ask();
        await new Promise((resolve) => setImmediate(resolve));
        if (sends) {
          assert.deepEqual(child.sent, [{ token: tokens[0] }], `${what}: the token is sent`);
        } else {
          assert.deepEqual(child.sent, [], `${what}: no token is sent`);
          assert.ok(child.disconnects >= 1, `${what}: the channel is closed`);
        }
      } finally {
        await ts.end();
      }
    });
  }
});
