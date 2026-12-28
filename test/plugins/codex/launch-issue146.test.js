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
// checked the claim.
//
// The interface these tests are written against: the token travels only on
// the process's Node IPC channel (spawn with stdio [..., 'ipc']). Once ready,
// the script listens and asks { ask: 'token' }; the tool server answers with
// one message { token }, then child.disconnect(). A token sent before the
// script listens is lost (seen 2026-12-28), so nothing is sent before the ask.
// With no IPC channel, or when the channel closes first, or when the answer is
// not { token: <nonempty string> }, the script exits 0 at once and reads and
// opens nothing under home, also when HEYFLEET_CODEX_MAILROOM_TOKEN is set in
// its environment, claimed or not. main(argv, deps) takes deps.receiveToken,
// an async function that gives the handshake's token or null.
//
// Written from the requirement and the interface only, before the code.
// macOS only, like mailroom-process-spawn.test.js: the stand-in app-server is
// this Node run as a sleeper through a symlink at
// <scratch>/ChatGPT.app/Contents/Resources/codex-cli/codex, with the word
// app-server among its arguments, so that lookUpProcess sees the app's bundled
// app-server. HOME is a scratch home and PATH an empty scratch folder, so no
// gcloud is found. Every child is killed at the end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  PROCESS_KEY, readMailroomProcess, claimMailroomProcess, lookUpProcess, isAppServer, main, startCodexMailroom,
} from '../../../plugins/codex/scripts/mailroom.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { certs } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import {
  APP_CODEX, FAST, makeHome, codexStore, codexStoreFile, envWithoutOrca, within, listTree, pluginDir, scriptsDir, TOKENS, queueRecorder,
} from './helpers.js';

const skip = process.platform !== 'darwin' ? 'macOS only: on Linux the gate reads /proc/<pid>/exe' : false;
const SCRIPT = path.join(scriptsDir, 'mailroom.js');
// Many node starts on a busy machine: the bound only stops a broken run.
const OPTIONS = { skip, timeout: 240_000 };
const EXIT_BOUND_MS = 45_000;
const SLEEP = 'setInterval(()=>{},1e6)';
// The variable that carried the token before 2026-12-28: it must count for nothing now.
const OLD_TOKEN_VAR = 'HEYFLEET_CODEX_MAILROOM_TOKEN';
const UNCLAIMED = 'ab12cd34ab12cd34ab12cd34ab12cd34';

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const rawRow = (store) => store.getState(PROCESS_KEY);

// Each way of starting the script that is not the handshake of a tool server:
// [what, handshake]. undefined = no IPC channel at all (run by hand);
// { close: 'before-ask' } = the channel closed at once; { close: 'after-ask' }
// = closed after the script's ask, with no answer; { answer } = that answer to
// the ask, then the channel closed.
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

// Plays the tool server's side of the launch for child c (see NOT_A_HANDSHAKE).
// c.asked is the script's first message on the channel, once it came.
function handOver(c, handshake) {
  const { proc } = c;
  c.asked = null;
  const close = () => {
    try {
      if (proc.connected) proc.disconnect();
    } catch {
      // already closed
    }
  };
  if (handshake.close === 'before-ask') {
    close();
    return;
  }
  proc.once('message', (message) => {
    c.asked = message;
    if (message?.ask !== 'token' || !('answer' in handshake)) {
      close();
      return;
    }
    try {
      proc.send(handshake.answer, close);
    } catch {
      close();
    }
  });
}

function assertAsked(child, handshake, what) {
  if (!asks(handshake)) return;
  assert.deepEqual(child.asked, { ask: 'token' }, `${what}: the script asks { ask: 'token' } on its channel once it listens (nothing may be sent to it before)`);
}

function sleeperAt(s, start, emptyPath, rel, words) {
  const link = path.join(s.dir, rel);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (!fs.existsSync(link)) fs.symlinkSync(process.execPath, link);
  return start(link, ['-e', SLEEP, ...words], { stdio: 'ignore', env: { PATH: emptyPath } });
}

// A scratch world: an empty PATH folder, the stand-in app-server, and run() to
// start the script for a home with a token in its environment (envToken) and
// a handshake (see NOT_A_HANDSHAKE; undefined = no IPC channel).
async function world(t) {
  const s = scratch(t, 'issue146-launch-');
  const start = children(t, s);
  const emptyPath = path.join(s.dir, 'empty-path');
  fs.mkdirSync(emptyPath);
  const app = sleeperAt(s, start, emptyPath, 'ChatGPT.app/Contents/Resources/codex-cli/codex', ['app-server']);
  await waitFor(() => isAppServer(lookUpProcess(app.proc.pid)), {
    timeoutMs: 20_000, what: 'set-up: lookUpProcess to see the stand-in as the app-server',
  });
  const run = (home, { envToken, handshake } = {}) => {
    const env = envWithoutOrca({ HOME: home, PATH: emptyPath });
    delete env.NODE_TEST_CONTEXT; // the script is not a test file
    delete env[OLD_TOKEN_VAR];
    if (envToken !== undefined) env[OLD_TOKEN_VAR] = envToken;
    const ipc = handshake !== undefined;
    const child = start(process.execPath, [SCRIPT, '--app-server', String(app.proc.pid)], {
      cwd: pluginDir, env, stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    });
    if (ipc) handOver(child, handshake);
    return child;
  };
  const setUp = (name = 'home') => makeHome(s, name, 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  return { s, start, app, run, emptyPath, setUp };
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

test('with a claimed token handed over IPC (the script asks { ask: token }, { token } is sent, then the channel closed) and the stand-in app-server, it runs: the row renewed with its token, the lease taken; SIGTERM ends it with exit 0', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = codexStore(w.s, b.home);
  ctx.lease.release();
  const claimedAt = Date.now();
  const token = claimMailroomProcess(ctx.store, { now: claimedAt });
  const handshake = { answer: { token } };
  const child = w.run(b.home, { handshake });
  try {
    await waitFor(() => {
      if (child.proc.exitCode !== null) {
        throw new Error(`the script exited (code ${child.proc.exitCode}) instead of running with the token handed over IPC (its first message: ${JSON.stringify(child.asked)}); stderr: ${child.stderr}`);
      }
      return holderOf(ctx.store) !== null;
    }, { timeoutMs: EXIT_BOUND_MS, what: 'the script to take the lease with the token handed over IPC' });
    assertAsked(child, handshake, 'a claimed token');
    const row = readMailroomProcess(ctx.store);
    assert.equal(row?.token, token, 'the row holds the token handed over IPC');
    assert.ok(row.at >= claimedAt, 'the row renewed at its start');
    assert.deepEqual(Object.keys(JSON.parse(rawRow(ctx.store))).sort(), ['at', 'token'], 'the row holds only the token and the time');
  } finally {
    child.proc.kill('SIGTERM');
  }
  const { code, signal } = await within(child.exited, EXIT_BOUND_MS, 'the script to exit on SIGTERM');
  assert.equal(signal, null, `exited by itself; stderr: ${child.stderr}`);
  assert.equal(code, 0, `stderr: ${child.stderr}`);
  assert.equal(rawRow(ctx.store), null, 'its row deleted');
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
const APP_LOOK = Object.freeze({ executable: APP_CODEX, args: [APP_CODEX, 'app-server'], startedAt: 'Sun Dec 27 09:00:00 2026' });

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
    home: b.home, env: {}, appServerPid: 4242, token: UNCLAIMED, lookUp: () => APP_LOOK, alive: () => true,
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
