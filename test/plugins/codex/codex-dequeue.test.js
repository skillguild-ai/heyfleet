// Tests for Codex wake submission ID parsing (`codexQueue`) and safe stdio
// withdrawal (`codexDequeue`) in plugins/codex/scripts/waker.js.
//
// Spec: openspec/changes/codex-withdraws-read-wake/specs/harness-plugins/spec.md
//   - "Codex records the opaque submission ID of a queued wake line"
//   - "Codex wake withdrawal calls only bundled app-server safely"
//   - "Codex wake withdrawal falls back silently to the prompt hook"
//   - "Codex mailroom withdraws read wake lines in the background"
//     (scenario "Lease loss or mailroom stop halts withdrawal cleanly")
//
// Written by a separate test author against the specification and public
// interface only, before implementation. Zero real-time verdicts: child
// interactions use explicit file/IPC events, deterministic fake app-server
// scripts that trap SIGTERM (proving SIGKILL), and injected stubs.
//
// No real time decides a result here (2027-01-01). A real child whose test is
// not about the hard timeout gets a `later` that never fires. A fake that the
// code under test is to kill stays alive after its pipes are closed, until the
// SIGKILL; where it is let go of in any other way, the test ends it, so that a
// broken kill fails on an assertion instead of hanging.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn as realSpawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as waker from '../../../plugins/codex/scripts/waker.js';
import { scratch, sleep } from '../../core/helpers/procs.js';
import { pluginDir, scriptsDir } from './helpers.js';

const BUNDLED = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const WAKER_URL = pathToFileURL(path.join(scriptsDir, 'waker.js')).href;
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };
// A deadline that only a stalled child reaches: the test's own limit stops the
// test first, and such a run has no result.
const NO_DEADLINE_MS = 10 * posixOnly.timeout;
// A `later` for codexDequeue whose hard timeout never fires.
const noDeadline = () => () => {};
// The exit code of a 'flood' fake whose whole flood was read.
const FLOOD_READ_CODE = 3;

const shQuote = (str) => `'${str.replace(/'/g, `'\\''`)}'`;

function controlledLater() {
  const scheduled = [];
  const later = (ms, fn) => {
    const entry = { ms, fn, cancelled: false, fired: false };
    scheduled.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return {
    scheduled,
    later,
    fire(index = 0) {
      const entry = scheduled[index];
      assert.ok(entry, `expected timer #${index} to be scheduled (have ${scheduled.length})`);
      assert.equal(entry.cancelled, false, `timer #${index} was already cancelled`);
      entry.fired = true;
      entry.fn();
    },
  };
}

// Waits until the fake has reached a phase. It has no deadline of its own: it
// gives up when codexDequeue settles first, and a stall is stopped by the
// test's own limit, which gives no result (2027-01-01).
async function untilPhase(t, pending, reached, what) {
  let early;
  const note = (value) => { early = { value }; };
  pending.then(note, note);
  while (!reached()) {
    assert.equal(early, undefined, `${what}: codexDequeue settled first: ${String(early?.value)}`);
    t.signal.throwIfAborted();
    await sleep(10);
  }
}

// The code under test gives a child up by closing its pipes and sending
// SIGKILL. Returns expectSigkill(), which a test calls where the code under
// test gets its reason to give the child up; closing a pipe before its clean
// end, or sending another signal, calls it too. If no SIGKILL was sent by the
// next turn, it ends the child with SIGHUP, which no test takes for the SIGKILL
// it expects: a broken kill then fails on an assertion instead of hanging.
// Events decide this, no timer (2027-01-01).
// Self-contained: its source is also put into the isolated scripts.
function watchKill(child) {
  const kill = child.kill.bind(child);
  let sentSigkill = false;
  const expectSigkill = () => setImmediate(() => {
    if (!sentSigkill && child.exitCode === null && child.signalCode === null) kill('SIGHUP');
  });
  child.kill = (signal) => {
    if (signal === 'SIGKILL') sentSigkill = true;
    else expectSigkill();
    return kill(signal);
  };
  for (const [pipe, ended] of [[child.stdin, 'writableEnded'], [child.stdout, 'readableEnded']]) {
    if (!pipe) continue;
    const destroy = pipe.destroy.bind(pipe);
    pipe.destroy = (...args) => {
      if (!pipe[ended]) expectSigkill();
      return destroy(...args);
    };
  }
  return expectSigkill;
}

// Runs an isolated ESM Node subprocess so any late unhandled 'error' event or
// uncaught exception exits the subprocess non-zero and fails the test cleanly.
async function runIsolatedScript(s, name, source) {
  const scriptPath = path.join(s.dir, `${name}.mjs`);
  fs.writeFileSync(scriptPath, source);
  const child = realSpawn(process.execPath, [scriptPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  s.onCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await exited;
  });
  const { code, signal } = await exited;
  return { code, signal, stdout, stderr };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function readPid(pidFile) {
  if (!fs.existsSync(pidFile)) return null;
  const n = Number(fs.readFileSync(pidFile, 'utf8').trim());
  return Number.isInteger(n) && n > 1 ? n : null;
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// Creates a fake bundled `codex` executable at
// <scratch>/<name>/ChatGPT.app/Contents/Resources/codex-cli/codex that prints
// `stdout` and exits with `code`.
function fakeQueueCodex(s, name, { stdout = '', code = 0 } = {}) {
  const dir = path.join(s.dir, name);
  const binDir = path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'codex');
  const script = path.join(dir, 'queue.mjs');
  fs.writeFileSync(
    script,
    `process.stdout.write(${JSON.stringify(stdout)});\nprocess.exit(${Number(code)});\n`,
  );
  fs.writeFileSync(file, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`);
  fs.chmodSync(file, 0o755);
  return { file, dir };
}

// Creates a fake bundled `codex` executable implementing stdio `app-server`
// modes for deterministic protocol, SIGKILL, and failure testing.
// Always registers SIGKILL cleanup on scratch `s` so no child can leak.
function fakeAppServer(s, name, {
  mode = 'ok',
  deleted = true,
  bundled = true,
  emitNotifications = false,
} = {}) {
  const dir = path.join(s.dir, name);
  const binDir = bundled
    ? path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli')
    : path.join(dir, 'not-bundled');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'codex');
  const script = path.join(dir, 'app-server.mjs');
  const pidFile = path.join(dir, 'pid');
  const spawnedFile = path.join(dir, 'spawned');
  const readyFile = path.join(dir, 'ready');
  const sigtermFile = path.join(dir, 'sigterm');
  const receivedFile = path.join(dir, 'received.jsonl');
  const envFile = path.join(dir, 'env.json');

  s.onCleanup(() => {
    const pid = readPid(pidFile);
    if (pid && pidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already dead
      }
    }
  });

  const body = `
import fs from 'node:fs';
import readline from 'node:readline';

const MODE = ${JSON.stringify(mode)};
const DELETED = ${JSON.stringify(deleted)};
const EMIT_NOTIFICATIONS = ${JSON.stringify(emitNotifications)};
const PID_FILE = ${JSON.stringify(pidFile)};
const SPAWNED_FILE = ${JSON.stringify(spawnedFile)};
const READY_FILE = ${JSON.stringify(readyFile)};
const SIGTERM_FILE = ${JSON.stringify(sigtermFile)};
const RECEIVED_FILE = ${JSON.stringify(receivedFile)};
const ENV_FILE = ${JSON.stringify(envFile)};

function atomicWrite(target, text) {
  const part = target + '.part.' + process.pid;
  fs.writeFileSync(part, text);
  fs.renameSync(part, target);
}

atomicWrite(PID_FILE, String(process.pid));
atomicWrite(SPAWNED_FILE, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
atomicWrite(ENV_FILE, JSON.stringify({ CODEX_HOME: process.env.CODEX_HOME ?? null, HOME: process.env.HOME ?? null }));

// Trap SIGTERM and refuse to exit so only SIGKILL can terminate hanging modes.
process.on('SIGTERM', () => {
  fs.appendFileSync(SIGTERM_FILE, 'SIGTERM\\n');
});

if (MODE === 'exit-immediately') {
  process.exit(0);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

let keepAlive = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  fs.appendFileSync(RECEIVED_FILE, line + '\\n');
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === 'initialize') {
    atomicWrite(READY_FILE, 'initialize');
    if (MODE === 'hang-on-initialize') {
      keepAlive = setInterval(() => {}, 60_000);
      return;
    }
    if (MODE === 'malformed-exit') {
      process.stdout.write('not-valid-json-at-all\\n');
      process.exit(0);
    }
    if (MODE === 'malformed-hang') {
      process.stdout.write('{broken json line\\n');
      keepAlive = setInterval(() => {}, 60_000);
      return;
    }
    if (MODE === 'flood') {
      keepAlive = setInterval(() => {}, 60_000);
      // The parent closes the pipe in mid-flood: the write fails, and the fake
      // stays alive for the parent's SIGKILL.
      process.stdout.on('error', () => {});
      // Far more than the parent may take. The write succeeds only when the
      // parent reads nearly all of it, and the fake then ends by itself.
      process.stdout.write('x'.repeat(16 * 1024 * 1024), (error) => {
        if (!error) process.exit(${FLOOD_READ_CODE});
      });
      return;
    }
    if (EMIT_NOTIFICATIONS) {
      send({ jsonrpc: '2.0', method: 'configWarning', params: { summary: 'ignored notice' } });
      send({ jsonrpc: '2.0', method: 'thread/queue/changed', params: { threadId: 'other' } });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { experimentalApi: true } } });
    if (MODE === 'exit-after-init') {
      process.exit(0);
    }
    if (MODE === 'hang-after-init') {
      keepAlive = setInterval(() => {}, 60_000);
      return;
    }
    return;
  }

  if (msg.method === 'initialized') {
    return;
  }

  if (msg.method === 'thread/queue/delete') {
    atomicWrite(READY_FILE, 'delete');
    if (MODE === 'hang-on-delete') {
      keepAlive = setInterval(() => {}, 60_000);
      return;
    }
    if (MODE === 'unsupported-rpc') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32600, message: 'thread/queue/delete requires experimentalApi capability' },
      });
      return;
    }
    if (EMIT_NOTIFICATIONS) {
      send({ jsonrpc: '2.0', method: 'thread/queue/changed', params: { threadId: msg.params?.threadId } });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { deleted: DELETED } });
    // 'hang-after-init' stays alive for a SIGKILL. Sent a delete all the same,
    // it ends here, so that a parent that did not stop still settles.
    if (MODE === 'hang-after-init') process.exit(0);
  }
});

rl.on('close', () => {
  if (!keepAlive) process.exit(0);
});
`;
  fs.writeFileSync(script, body);
  fs.writeFileSync(file, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`);
  fs.chmodSync(file, 0o755);

  return { file, dir, pidFile, spawnedFile, readyFile, sigtermFile, receivedFile, envFile };
}

// Wraps realSpawn to record spawn arguments and child exit code/signal. A child
// still running when the test ends is killed and waited for.
function spyRealSpawn(s, onSpawn = () => {}) {
  const spawns = [];
  const spawn = (file, args, opts) => {
    const child = realSpawn(file, args, opts);
    const entry = { file, args, opts, child, exit: null };
    entry.exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        entry.exit = { code, signal };
        resolve(entry.exit);
      });
    });
    const kill = child.kill.bind(child);
    s.onCleanup(async () => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      kill('SIGKILL');
      await entry.exited;
    });
    entry.expectSigkill = watchKill(child);
    spawns.push(entry);
    onSpawn(entry);
    return child;
  };
  return { spawns, spawn };
}

// ============================================================ codexQueue stdout ID parsing

// Spec: "Codex records the opaque submission ID of a queued wake line"
//   - scenario "Queued wake records its opaque submission ID"
//   - scenario "Queued wake without a parseable matching ID still succeeds"
test('codexQueue parses matching stdout submission ID and falls back to true on empty, unmatched, empty-ID, or mismatched-thread stdout', async () => {
  const chat = '019b3a51-7d10-7c21-9a01-0a1b2c3d4e5f';

  // Matching lines (exact, CRLF, trailing spaces, multi-line with preamble)
  for (const [label, stdout, wantId] of [
    ['exact line', `Queued message sub-019b3a51-abcd for thread ${chat}.\n`, 'sub-019b3a51-abcd'],
    ['CRLF and trailing spaces', `Queued message id_42:xyz for thread ${chat}.  \r\n`, 'id_42:xyz'],
    ['with preamble lines', `note: connecting\nQueued message sub-999 for thread ${chat}.\n`, 'sub-999'],
  ]) {
    const queue = waker.codexQueue(BUNDLED, { run: async () => ({ stdout, stderr: '' }) });
    assert.deepEqual(await queue(chat, 'heyfleet: 1 unread for kq'), { ok: true, queueId: wantId }, label);
  }

  // Fallback to plain true (strict boolean) when stdout has no valid matching ID
  for (const [label, stdout] of [
    ['empty stdout', ''],
    ['unmatched text', 'ok queued\n'],
    ['empty ID', `Queued message  for thread ${chat}.\n`],
    ['whitespace-only ID', `Queued message    for thread ${chat}.\n`],
    ['mismatched thread ID', 'Queued message sub-123 for thread 019b3a51-other-thread.\n'],
    ['missing trailing period', `Queued message sub-123 for thread ${chat}\n`],
    ['extra trailing tokens', `Queued message sub-123 for thread ${chat}. extra\n`],
  ]) {
    const queue = waker.codexQueue(BUNDLED, { run: async () => ({ stdout, stderr: '' }) });
    assert.strictEqual(await queue(chat, 'heyfleet: 1 unread for kq'), true, label);
  }

  // Failure and uncertain classifications stay intact
  assert.strictEqual(
    await waker.codexQueue(BUNDLED, { run: async () => { throw Object.assign(new Error('fail'), { code: 2 }); } })(chat, 'm'),
    false,
    'non-zero exit -> false',
  );
  assert.strictEqual(
    await waker.codexQueue('/opt/homebrew/bin/codex', { run: async () => ({ stdout: `Queued message sub-1 for thread ${chat}.\n` }) })(chat, 'm'),
    false,
    'non-bundled -> false',
  );
  assert.strictEqual(
    await waker.codexQueue(BUNDLED, { run: async () => { throw Object.assign(new Error('maxbuf'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }); } })(chat, 'm'),
    'unknown',
    'maxBuffer -> unknown',
  );
  const aborted = new AbortController();
  aborted.abort();
  assert.strictEqual(
    await waker.codexQueue(BUNDLED, { run: async () => ({ stdout: `Queued message sub-1 for thread ${chat}.\n` }) })(chat, 'm', { signal: aborted.signal }),
    'unknown',
    'pre-aborted signal -> unknown',
  );
});

test('codexQueue with a real fake bundled codex binary parses matching ID and falls back to true when unmatched', posixOnly, async (t) => {
  const s = scratch(t, 'codex-queue-id-');
  const chat = '019b3a51-real-1';
  const matched = fakeQueueCodex(s, 'matched', { stdout: `Queued message sub-real-77 for thread ${chat}.\n` });
  const unmatched = fakeQueueCodex(s, 'unmatched', { stdout: 'queued ok\n' });
  const wrongThread = fakeQueueCodex(s, 'wrong-thread', { stdout: 'Queued message sub-real-88 for thread 019b3a51-other.\n' });

  assert.deepEqual(await waker.codexQueue(matched.file, { timeoutMs: NO_DEADLINE_MS })(chat, 'm'), { ok: true, queueId: 'sub-real-77' });
  assert.strictEqual(await waker.codexQueue(unmatched.file, { timeoutMs: NO_DEADLINE_MS })(chat, 'm'), true);
  assert.strictEqual(await waker.codexQueue(wrongThread.file, { timeoutMs: NO_DEADLINE_MS })(chat, 'm'), true);
});

// ============================================================ codexDequeue: bundled-binary guard

// Spec: "Codex wake withdrawal calls only bundled app-server safely"
//   - scenario "Non-bundled executable or direct queue database access is forbidden"
test('codexDequeue refuses non-bundled executables and spawns nothing', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');
  const s = scratch(t, 'codex-dequeue-bundled-');
  const codexHome = path.join(s.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const rogue = fakeAppServer(s, 'rogue', { bundled: false });

  for (const badPath of [
    null,
    undefined,
    '',
    '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    '/opt/homebrew/bin/codex',
    'ChatGPT.app/Contents/Resources/codex-cli/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/../codex-cli/codex',
    rogue.file,
  ]) {
    const calls = [];
    const dequeue = waker.codexDequeue(badPath, {
      spawn: (...args) => { calls.push(args); throw new Error('must not spawn'); },
      env: { CODEX_HOME: codexHome },
    });
    assert.strictEqual(await dequeue('chat-1', 'sub-1'), false, `refuses ${String(badPath)}`);
    assert.deepEqual(calls, [], `zero spawn calls for ${String(badPath)}`);
  }

  // Also test with default real spawn against the rogue executable on disk.
  const rogueDequeue = waker.codexDequeue(rogue.file, { env: { CODEX_HOME: codexHome } });
  assert.strictEqual(await rogueDequeue('chat-1', 'sub-1'), false, 'rogue file refused with real spawn');
  assert.equal(fs.existsSync(rogue.spawnedFile), false, 'rogue executable was never executed');
});

// ============================================================ codexDequeue: CODEX_HOME & daemon socket guard

// Spec: "Codex wake withdrawal calls only bundled app-server safely"
//   - scenario "Local app-server daemon socket skips stdio withdrawal"
test('codexDequeue local daemon socket guard resolves CODEX_HOME consistently (relative, empty/unset, dangling symlink, non-ENOENT errors)', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');
  const s = scratch(t, 'codex-dequeue-sock-');
  const srv = fakeAppServer(s, 'ok', { mode: 'ok', deleted: true });

  // 1. Relative CODEX_HOME resolved against cwd: socket present skips spawn.
  const workDir = path.join(s.dir, 'workdir');
  const relName = 'rel-codex-home';
  const resolvedRel = path.resolve(workDir, relName);
  const sockDir = path.join(resolvedRel, 'app-server-control');
  fs.mkdirSync(sockDir, { recursive: true });
  const sockPath = path.join(sockDir, 'app-server-control.sock');
  fs.writeFileSync(sockPath, '');
  {
    const spy = spyRealSpawn(s);
    const dequeue = waker.codexDequeue(srv.file, {
      spawn: spy.spawn,
      env: { CODEX_HOME: relName },
      cwd: workDir,
      home: path.join(s.dir, 'unused-home'),
    });
    assert.strictEqual(await dequeue('chat-1', 'sub-rel-1'), false, 'present socket skips spawn');
    assert.equal(spy.spawns.length, 0, 'zero spawns when socket exists');
  }

  // 2. Dangling symlink at socket path must also skip spawn (proves lstat, not stat).
  fs.unlinkSync(sockPath);
  fs.symlinkSync(path.join(s.dir, 'nonexistent-target'), sockPath);
  {
    const spy = spyRealSpawn(s);
    const dequeue = waker.codexDequeue(srv.file, {
      spawn: spy.spawn,
      env: { CODEX_HOME: relName },
      cwd: workDir,
    });
    assert.strictEqual(await dequeue('chat-1', 'sub-rel-sym'), false, 'dangling symlink skips spawn (lstat)');
    assert.equal(spy.spawns.length, 0, 'zero spawns on dangling symlink');
  }

  // 3. Once socket is removed, same relative CODEX_HOME spawns child with ABSOLUTE CODEX_HOME.
  fs.unlinkSync(sockPath);
  {
    const spy = spyRealSpawn(s);
    const dequeue = waker.codexDequeue(srv.file, {
      spawn: spy.spawn,
      env: { CODEX_HOME: relName },
      cwd: workDir,
      home: path.join(s.dir, 'unused-home'),
      later: noDeadline,
    });
    assert.strictEqual(await dequeue('chat-1', 'sub-rel-ok'), true, 'absent socket allows spawn');
    assert.equal(spy.spawns.length, 1, 'spawned once');
    assert.equal(spy.spawns[0].opts.env.CODEX_HOME, resolvedRel, 'child receives absolute resolved CODEX_HOME');
    const childEnv = JSON.parse(fs.readFileSync(srv.envFile, 'utf8'));
    assert.equal(childEnv.CODEX_HOME, resolvedRel, 'child observed exact resolved CODEX_HOME');
  }

  // 4. Empty or unset CODEX_HOME falls back to <home>/.codex for the guard.
  const fakeHome = path.join(s.dir, 'home-fallback');
  const homeSockDir = path.join(fakeHome, '.codex', 'app-server-control');
  fs.mkdirSync(homeSockDir, { recursive: true });
  const homeSock = path.join(homeSockDir, 'app-server-control.sock');
  fs.writeFileSync(homeSock, '');
  for (const [label, env] of [['empty CODEX_HOME', { CODEX_HOME: '' }], ['unset CODEX_HOME', {}]]) {
    const spy = spyRealSpawn(s);
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env, home: fakeHome, cwd: workDir });
    assert.strictEqual(await dequeue('chat-1', 'sub-home-1'), false, `${label}: socket under <home>/.codex skips`);
    assert.equal(spy.spawns.length, 0, `${label}: zero spawns`);
  }
  fs.unlinkSync(homeSock);
  {
    const spy = spyRealSpawn(s);
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: '' }, home: fakeHome, cwd: workDir, later: noDeadline });
    assert.strictEqual(await dequeue('chat-1', 'sub-home-ok'), true, 'empty CODEX_HOME with no socket spawns');
    assert.equal(spy.spawns.length, 1);
  }

  // 5. Non-ENOENT/ENOTDIR lstat error fails closed; ENOTDIR allows spawn.
  for (const code of ['EACCES', 'EIO', 'EPERM']) {
    const spy = spyRealSpawn(s);
    const lstat = () => { throw Object.assign(new Error(code), { code }); };
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: resolvedRel }, lstat });
    assert.strictEqual(await dequeue('chat-1', 'sub-err'), false, `lstat ${code} fails closed`);
    assert.equal(spy.spawns.length, 0, `lstat ${code}: zero spawns`);
  }
  {
    const spy = spyRealSpawn(s);
    const lstat = () => { throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' }); };
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: resolvedRel }, lstat, later: noDeadline });
    assert.strictEqual(await dequeue('chat-1', 'sub-enotdir'), true, 'lstat ENOTDIR treated as absent socket');
    assert.equal(spy.spawns.length, 1);
  }
});

// ============================================================ codexDequeue: pre-spawn signal & stillHeld

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Lease loss or mailroom stop halts withdrawal cleanly"
test('codexDequeue skips spawning when signal is already aborted or stillHeld() returns false before spawn', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');
  const s = scratch(t, 'codex-dequeue-precheck-');
  const codexHome = path.join(s.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const srv = fakeAppServer(s, 'ok', { mode: 'ok', deleted: true });

  // Pre-aborted signal
  {
    const ac = new AbortController();
    ac.abort();
    const spy = spyRealSpawn(s);
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome } });
    assert.strictEqual(await dequeue('chat-1', 'sub-1', { signal: ac.signal, stillHeld: () => true }), false);
    assert.equal(spy.spawns.length, 0, 'pre-aborted signal spawns nothing');
  }

  // stillHeld() === false before spawn
  {
    const spy = spyRealSpawn(s);
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome } });
    assert.strictEqual(await dequeue('chat-1', 'sub-1', { stillHeld: () => false }), false);
    assert.equal(spy.spawns.length, 0, 'stillHeld false before spawn spawns nothing');
  }

  // Contrast: held & not aborted spawns and succeeds
  {
    const spy = spyRealSpawn(s);
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome }, later: noDeadline });
    assert.strictEqual(await dequeue('chat-1', 'sub-1', { stillHeld: () => true }), true);
    assert.equal(spy.spawns.length, 1, 'held and active spawns once');
  }
});

// ============================================================ codexDequeue: happy path, spawn hygiene & queue_1.sqlite untouched

// Spec: "Codex wake withdrawal calls only bundled app-server safely"
//   - scenario "Non-bundled executable or direct queue database access is forbidden"
test('codexDequeue spawns bundled app-server safely (no shell, plugin cwd, experimentalApi, notification-tolerant, surgical params, never touches queue_1.sqlite)', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');
  const s = scratch(t, 'codex-dequeue-happy-');
  const codexHome = path.join(s.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });

  // Place a sentinel queue_1.sqlite in CODEX_HOME and verify it is never modified.
  const queueDb = path.join(codexHome, 'queue_1.sqlite');
  const sentinel = Buffer.from('NOT_A_REAL_SQLITE_FILE_DO_NOT_OPEN');
  fs.writeFileSync(queueDb, sentinel);
  const statBefore = fs.statSync(queueDb);

  const srv = fakeAppServer(s, 'ok', { mode: 'ok', deleted: true, emitNotifications: true });
  const spy = spyRealSpawn(s);
  const dequeue = waker.codexDequeue(srv.file, {
    spawn: spy.spawn,
    env: { CODEX_HOME: codexHome },
    later: noDeadline,
  });

  const chat = '019b3a51-happy-chat';
  const subId = 'sub-happy-123';
  assert.strictEqual(await dequeue(chat, subId, { stillHeld: () => true }), true, 'resolves true on { deleted: true }');

  // Verify spawn arguments and options.
  assert.equal(spy.spawns.length, 1, 'spawned once');
  const [{ file, args, opts, exit }] = spy.spawns;
  assert.equal(file, srv.file);
  assert.deepEqual(args, ['app-server']);
  assert.equal(opts.shell, false, 'shell: false');
  assert.equal(path.resolve(opts.cwd), path.resolve(pluginDir), 'cwd is plugins/codex');
  assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'ignore'], 'stdio pipes stdin/stdout and ignores stderr');
  assert.ok(exit !== null, 'child was reaped before codexDequeue resolved');
  const pid = readPid(srv.pidFile);
  assert.equal(pidAlive(pid), false, 'child process is gone');

  // Verify exact JSON-RPC sequence and surgical delete params.
  const received = readJsonLines(srv.receivedFile);
  assert.equal(received.length, 3, `expected 3 JSON-RPC messages: ${JSON.stringify(received)}`);
  assert.equal(received[0].method, 'initialize');
  assert.equal(received[0].id, 1);
  assert.equal(received[0].params?.capabilities?.experimentalApi, true, 'initialize requests experimentalApi: true');
  assert.equal(received[1].method, 'initialized');
  assert.equal(received[1].id, undefined, 'initialized is a notification');
  assert.equal(received[2].method, 'thread/queue/delete');
  assert.equal(received[2].id, 2);
  assert.deepEqual(received[2].params, { threadId: chat, queuedSubmissionId: subId }, 'only { threadId, queuedSubmissionId }');

  // Verify queue_1.sqlite was never touched.
  assert.deepEqual(fs.readFileSync(queueDb), sentinel, 'queue_1.sqlite contents unchanged');
  assert.equal(fs.statSync(queueDb).mtimeMs, statBefore.mtimeMs, 'queue_1.sqlite mtime unchanged');
});

// ============================================================ codexDequeue: post-initialize lease recheck & abort (SIGKILL + reap)

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Lease loss or mailroom stop halts withdrawal cleanly"
test('codexDequeue rechecks stillHeld() synchronously after initialize reply and kills with SIGKILL + reaps without sending initialized or thread/queue/delete', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');
  const s = scratch(t, 'codex-dequeue-recheck-');
  const codexHome = path.join(s.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  // The fake does not end when its stdin closes: only the SIGKILL ends it.
  const srv = fakeAppServer(s, 'recheck-after-init', { mode: 'hang-after-init', deleted: true });
  const spy = spyRealSpawn(s);

  // Call 1 (pre-spawn) -> true; Call 2 (after initialize reply, before delete) -> false.
  let checks = 0;
  const stillHeld = () => {
    checks += 1;
    if (checks > 1) spy.spawns[0].expectSigkill();
    return checks === 1;
  };

  const dequeue = waker.codexDequeue(srv.file, {
    spawn: spy.spawn,
    env: { CODEX_HOME: codexHome },
    later: noDeadline,
  });

  assert.strictEqual(await dequeue('chat-1', 'sub-recheck', { stillHeld }), false, 'resolves false on lease loss after initialize');
  assert.ok(checks >= 2, `stillHeld called before spawn and after initialize (got ${checks})`);
  assert.equal(spy.spawns.length, 1);
  assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', 'killed with SIGKILL (child trapped SIGTERM)');
  assert.equal(pidAlive(readPid(srv.pidFile)), false, 'child reaped');

  const received = readJsonLines(srv.receivedFile);
  assert.deepEqual(received.map((m) => m.method), ['initialize'], 'neither initialized nor thread/queue/delete was sent');
});

test('codexDequeue aborts an in-flight initialize on signal abort, kills with SIGKILL + reaps, cancels timer before advancing time, and sends zero thread/queue/delete', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');
  const s = scratch(t, 'codex-dequeue-abort-init-');
  const codexHome = path.join(s.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const srv = fakeAppServer(s, 'hang-init', { mode: 'hang-on-initialize' });
  const spy = spyRealSpawn(s);
  const timers = controlledLater();
  const ac = new AbortController();

  const dequeue = waker.codexDequeue(srv.file, {
    spawn: spy.spawn,
    env: { CODEX_HOME: codexHome },
    later: timers.later,
  });
  const pending = dequeue('chat-1', 'sub-abort-init', { signal: ac.signal, stillHeld: () => true });

  await untilPhase(t, pending, () => fs.existsSync(srv.readyFile), 'fake app-server to receive initialize');
  assert.equal(timers.scheduled.length, 1, 'codexDequeue schedules its deadline via later');
  assert.equal(timers.scheduled[0].ms, 5000, 'default timeoutMs is 5000');
  assert.equal(timers.scheduled[0].cancelled, false, 'timer active before abort');
  ac.abort();
  spy.spawns[0].expectSigkill();

  assert.strictEqual(await pending, false, 'resolves false on abort');
  assert.equal(timers.scheduled[0].fired, false, 'aborted before timer fired');
  assert.equal(timers.scheduled[0].cancelled, true, 'timer cancelled on abort');
  assert.equal(spy.spawns.length, 1);
  assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', 'killed with SIGKILL (child trapped SIGTERM)');
  assert.equal(pidAlive(readPid(srv.pidFile)), false, 'child reaped');
  const received = readJsonLines(srv.receivedFile);
  assert.deepEqual(received.map((m) => m.method), ['initialize'], 'no thread/queue/delete sent after abort');
});

// ============================================================ codexDequeue: silent fallback failure modes

// Spec: "Codex wake withdrawal falls back silently to the prompt hook"
//   - scenario "Delete racing with turn-end pop completes cleanly"
//   - scenario "Unsupported, failing, or timed-out delete falls back silently"
test('codexDequeue resolves false cleanly (never throws, SIGKILLs and reaps if running) on deleted:false, -32600 error, spawn error, malformed stdout, stdout cap overflow, stdin EPIPE, and hard timeout', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');
  const s = scratch(t, 'codex-dequeue-faults-');
  const codexHome = path.join(s.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });

  await t.test('{ deleted: false }', async () => {
    const srv = fakeAppServer(s, 'deleted-false', { mode: 'ok', deleted: false });
    const spy = spyRealSpawn(s);
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome }, later: noDeadline });
    assert.strictEqual(await dequeue('chat-1', 'sub-false'), false);
    assert.ok(spy.spawns[0].exit !== null, 'reaped');
    assert.equal(pidAlive(readPid(srv.pidFile)), false);
  });

  await t.test('JSON-RPC -32600 unsupported error', async () => {
    const srv = fakeAppServer(s, 'unsupported', { mode: 'unsupported-rpc' });
    const spy = spyRealSpawn(s, (entry) => entry.child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('"error"')) entry.expectSigkill();
    }));
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome }, later: noDeadline });
    assert.strictEqual(await dequeue('chat-1', 'sub-32600'), false);
    assert.ok(spy.spawns[0].exit !== null, 'reaped');
    assert.equal(pidAlive(readPid(srv.pidFile)), false);
  });

  await t.test('spawn error (missing bundled binary)', async () => {
    const missing = path.join(s.dir, 'missing', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'codex');
    const dequeue = waker.codexDequeue(missing, { env: { CODEX_HOME: codexHome }, later: noDeadline });
    assert.strictEqual(await dequeue('chat-1', 'sub-missing'), false);
  });

  await t.test('malformed stdout (exit and hanging)', async () => {
    for (const mode of ['malformed-exit', 'malformed-hang']) {
      const srv = fakeAppServer(s, mode, { mode });
      // The broken line is the first thing the fake writes.
      const spy = spyRealSpawn(s, (entry) => entry.child.stdout.once('data', entry.expectSigkill));
      const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome }, later: noDeadline });
      assert.strictEqual(await dequeue('chat-1', `sub-${mode}`), false, mode);
      assert.ok(spy.spawns[0].exit !== null, `${mode}: reaped`);
      if (mode === 'malformed-hang') assert.equal(spy.spawns[0].exit.signal, 'SIGKILL', 'hanging malformed child killed with SIGKILL');
      assert.equal(pidAlive(readPid(srv.pidFile)), false, `${mode}: process dead`);
    }
  });

  await t.test('stdout cap overflow kills with SIGKILL and reaps', async () => {
    const srv = fakeAppServer(s, 'flood', { mode: 'flood' });
    const spy = spyRealSpawn(s);
    // No hard timeout can end this child: only the stdout cap makes the parent
    // kill it.
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome }, later: noDeadline });
    assert.strictEqual(await dequeue('chat-1', 'sub-flood'), false);
    assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', `flooding child killed with SIGKILL (exit code ${FLOOD_READ_CODE}: the parent read the whole flood)`);
    assert.equal(pidAlive(readPid(srv.pidFile)), false, 'flooding child reaped');
  });

  await t.test('stdin EPIPE (deterministic stubbed EPIPE and real early-exit child)', async () => {
    // 1. Deterministic stubbed spawn that emits EPIPE on stdin.write and exits.
    const kills = [];
    const stubSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = (sig) => {
        kills.push(sig);
        child.signalCode = sig;
        queueMicrotask(() => {
          child.stdout.end();
          child.emit('exit', null, sig);
          child.emit('close', null, sig);
        });
        return true;
      };
      const origWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (...args) => {
        queueMicrotask(() => {
          child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
          if (child.exitCode === null && child.signalCode === null) {
            child.exitCode = 1;
            child.stdout.end();
            child.emit('exit', 1, null);
            child.emit('close', 1, null);
          }
        });
        return origWrite(...args);
      };
      return child;
    };
    const dequeueStub = waker.codexDequeue(BUNDLED, { spawn: stubSpawn, env: { CODEX_HOME: codexHome }, timeoutMs: 5000 });
    assert.strictEqual(await dequeueStub('chat-1', 'sub-epipe-stub'), false, 'stubbed EPIPE resolves false without throwing');

    // 2. Real children that exit immediately or right after initialize reply.
    for (const mode of ['exit-immediately', 'exit-after-init']) {
      const srv = fakeAppServer(s, mode, { mode });
      const spy = spyRealSpawn(s);
      const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome }, later: noDeadline });
      assert.strictEqual(await dequeue('chat-1', `sub-${mode}`), false, mode);
      assert.ok(spy.spawns[0].exit !== null, `${mode}: reaped`);
    }
  });

  await t.test('hard timeout via controlled later checks default 5000 ms and custom timeoutMs, waits for phase event, then kills SIGTERM-trapping child with SIGKILL and reaps', async (st) => {
    // 1. hang-on-initialize with timeoutMs omitted -> verifies production default 5000 ms.
    {
      const srv = fakeAppServer(s, 'timeout-hang-on-initialize', { mode: 'hang-on-initialize' });
      const spy = spyRealSpawn(s);
      const timers = controlledLater();
      const dequeue = waker.codexDequeue(srv.file, {
        spawn: spy.spawn,
        env: { CODEX_HOME: codexHome },
        later: timers.later,
      });
      let settled = false;
      const pending = dequeue('chat-1', 'sub-timeout-init').then((v) => { settled = true; return v; });

      await untilPhase(st, pending, () => fs.existsSync(srv.readyFile), 'fake app-server to receive initialize');
      assert.deepEqual(readJsonLines(srv.receivedFile).map((m) => m.method), ['initialize'], 'initialize was received before timeout');
      assert.equal(timers.scheduled.length, 1, 'codexDequeue scheduled one timeout via later');
      assert.equal(timers.scheduled[0].ms, 5000, 'default timeoutMs is 5000 ms');
      assert.equal(settled, false, 'not resolved before deadline fires');
      const pid = readPid(srv.pidFile);
      assert.equal(pidAlive(pid), true, 'child still alive before deadline fires');

      timers.fire(0);
      spy.spawns[0].expectSigkill();
      assert.strictEqual(await pending, false, 'hang-on-initialize: resolves false on timeout');
      assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', 'hang-on-initialize: killed with SIGKILL');
      assert.equal(pidAlive(pid), false, 'hang-on-initialize: reaped');
    }

    // 2. hang-on-delete with explicit timeoutMs: 1234 -> waits for thread/queue/delete before firing deadline.
    {
      const srv = fakeAppServer(s, 'timeout-hang-on-delete', { mode: 'hang-on-delete' });
      const spy = spyRealSpawn(s);
      const timers = controlledLater();
      const dequeue = waker.codexDequeue(srv.file, {
        spawn: spy.spawn,
        env: { CODEX_HOME: codexHome },
        timeoutMs: 1234,
        later: timers.later,
      });
      let settled = false;
      const pending = dequeue('chat-1', 'sub-timeout-delete').then((v) => { settled = true; return v; });

      await untilPhase(
        st,
        pending,
        () => fs.existsSync(srv.readyFile) && fs.readFileSync(srv.readyFile, 'utf8') === 'delete',
        'fake app-server to receive thread/queue/delete',
      );
      assert.deepEqual(
        readJsonLines(srv.receivedFile).map((m) => m.method),
        ['initialize', 'initialized', 'thread/queue/delete'],
        'thread/queue/delete was received before timeout',
      );
      assert.equal(timers.scheduled.length, 1, 'codexDequeue scheduled one timeout via later');
      assert.equal(timers.scheduled[0].ms, 1234, 'custom timeoutMs forwarded to later');
      assert.equal(settled, false, 'not resolved before deadline fires');
      const pid = readPid(srv.pidFile);
      assert.equal(pidAlive(pid), true, 'child still alive before deadline fires');

      timers.fire(0);
      spy.spawns[0].expectSigkill();
      assert.strictEqual(await pending, false, 'hang-on-delete: resolves false on timeout');
      assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', 'hang-on-delete: killed with SIGKILL');
      assert.equal(pidAlive(pid), false, 'hang-on-delete: reaped');
    }
  });
});

// ============================================================ codexDequeue: isolated-subprocess crash resistance

// Spec: "Codex wake withdrawal falls back silently to the prompt hook"
//   - scenario "Unsupported, failing, or timed-out delete falls back silently"
test('codexDequeue never crashes the host process on missing pipes + EMFILE error, stdout error, or throwing stillHeld() (verified in isolated subprocesses)', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');

  await t.test('missing pipes (stdin/stdout null) + next-tick EMFILE error and live missing-pipe child kill/reap', async (st) => {
    const s = scratch(st, 'codex-dequeue-sub-emfile-');
    const codexHome = path.join(s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const res = await runIsolatedScript(s, 'emfile-case', `
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as waker from ${JSON.stringify(WAKER_URL)};

const BUNDLED = ${JSON.stringify(BUNDLED)};
const CODEX_HOME = ${JSON.stringify(codexHome)};

// Case 1: spawn returns a child with missing pipes and emits EMFILE on nextTick.
let resolveEmitted;
const emitted = new Promise((r) => { resolveEmitted = r; });
const spawnEmfile = () => {
  const child = new EventEmitter();
  child.stdin = null;
  child.stdout = null;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => true;
  process.nextTick(() => {
    child.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' }));
    resolveEmitted();
  });
  return child;
};
const ok1 = await waker.codexDequeue(BUNDLED, { spawn: spawnEmfile, env: { CODEX_HOME } })('chat-1', 'sub-emfile');
await emitted;
assert.strictEqual(ok1, false, 'EMFILE with missing pipes resolves false');

// Case 2: live child with missing pipes is killed with SIGKILL and reaped before resolving false.
const kills = [];
let reapedBeforeResolve = false;
const spawnLiveMissingPipes = () => {
  const child = new EventEmitter();
  child.stdin = null;
  child.stdout = null;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = (sig) => {
    kills.push(sig);
    child.signalCode = sig;
    process.nextTick(() => {
      reapedBeforeResolve = true;
      child.emit('exit', null, sig);
      child.emit('close', null, sig);
    });
    return true;
  };
  return child;
};
const ok2 = await waker.codexDequeue(BUNDLED, { spawn: spawnLiveMissingPipes, env: { CODEX_HOME } })('chat-1', 'sub-missing-live');
assert.strictEqual(ok2, false, 'live missing-pipe child resolves false');
assert.deepEqual(kills, ['SIGKILL'], 'live missing-pipe child killed with SIGKILL');
assert.strictEqual(reapedBeforeResolve, true, 'live missing-pipe child reaped before resolving');
`);
    assert.equal(res.signal, null, `subprocess killed by signal ${res.signal}; stderr:\n${res.stderr}`);
    assert.equal(res.code, 0, `subprocess exited ${res.code} (late unhandled error?);\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  });

  await t.test('child.stdout error while live child runs kills with SIGKILL, reaps, resolves false, exits 0', async (st) => {
    const s = scratch(st, 'codex-dequeue-sub-stdout-');
    const codexHome = path.join(s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const srv = fakeAppServer(s, 'stdout-err', { mode: 'hang-on-initialize' });
    const res = await runIsolatedScript(s, 'stdout-error-case', `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn as realSpawn } from 'node:child_process';
import * as waker from ${JSON.stringify(WAKER_URL)};

const BIN = ${JSON.stringify(srv.file)};
const CODEX_HOME = ${JSON.stringify(codexHome)};
const READY_FILE = ${JSON.stringify(srv.readyFile)};
const PID_FILE = ${JSON.stringify(srv.pidFile)};

${watchKill}

let spawnedChild = null;
let exitInfo = null;
let expectSigkill = null;
const spawn = (file, args, opts) => {
  const child = realSpawn(file, args, opts);
  spawnedChild = child;
  child.once('exit', (code, signal) => { exitInfo = { code, signal }; });
  expectSigkill = watchKill(child);
  return child;
};

// No hard timeout and no deadline on the wait below: a stall is stopped by the
// test's own limit.
const dequeue = waker.codexDequeue(BIN, { spawn, env: { CODEX_HOME }, later: () => () => {} });
const pending = dequeue('chat-1', 'sub-stdout-err');

let early;
pending.then((value) => { early = { value }; });
while (!fs.existsSync(READY_FILE)) {
  assert.equal(early, undefined, 'codexDequeue settled before the child reached initialize');
  await new Promise((r) => setTimeout(r, 10));
}
spawnedChild.stdout.emit('error', Object.assign(new Error('stdout EIO'), { code: 'EIO' }));
expectSigkill();

const ok = await pending;
assert.strictEqual(ok, false, 'stdout error resolves false');
assert.equal(exitInfo?.signal, 'SIGKILL', 'live child killed with SIGKILL on stdout error');
const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
let alive = true;
try { process.kill(pid, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
assert.strictEqual(alive, false, 'live child reaped');
await new Promise((r) => setImmediate(r));
`);
    assert.equal(res.signal, null, `subprocess killed by signal ${res.signal}; stderr:\n${res.stderr}`);
    assert.equal(res.code, 0, `subprocess exited ${res.code} (unhandled stdout error?);\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  });

  await t.test('throwing stillHeld() pre-spawn fails closed without spawning and exits 0', async (st) => {
    const s = scratch(st, 'codex-dequeue-sub-stillheld-pre-');
    const codexHome = path.join(s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const res = await runIsolatedScript(s, 'stillheld-pre-case', `
import assert from 'node:assert/strict';
import * as waker from ${JSON.stringify(WAKER_URL)};

const BUNDLED = ${JSON.stringify(BUNDLED)};
const CODEX_HOME = ${JSON.stringify(codexHome)};

let preSpawns = 0;
const preOk = await waker.codexDequeue(BUNDLED, {
  spawn: () => { preSpawns += 1; throw new Error('must not spawn'); },
  env: { CODEX_HOME },
})('chat-1', 'sub-pre-throw', { stillHeld: () => { throw new Error('SQLITE_BUSY pre-spawn'); } });
assert.strictEqual(preOk, false, 'pre-spawn throwing stillHeld resolves false');
assert.strictEqual(preSpawns, 0, 'pre-spawn throwing stillHeld spawns nothing');
await new Promise((r) => setImmediate(r));
`);
    assert.equal(res.signal, null, `subprocess killed by signal ${res.signal}; stderr:\n${res.stderr}`);
    assert.equal(res.code, 0, `subprocess exited ${res.code} (uncaught pre-spawn stillHeld error?);\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  });

  await t.test('throwing stillHeld() synchronously after initialize reply kills with SIGKILL, reaps, sends zero delete, exits 0', async (st) => {
    const s = scratch(st, 'codex-dequeue-sub-stillheld-post-');
    const codexHome = path.join(s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    // The fake does not end when its stdin closes: only the SIGKILL ends it.
    const srv = fakeAppServer(s, 'stillheld-throw', { mode: 'hang-after-init', deleted: true });
    const res = await runIsolatedScript(s, 'stillheld-post-case', `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn as realSpawn } from 'node:child_process';
import * as waker from ${JSON.stringify(WAKER_URL)};

const BIN = ${JSON.stringify(srv.file)};
const CODEX_HOME = ${JSON.stringify(codexHome)};
const PID_FILE = ${JSON.stringify(srv.pidFile)};
const RECEIVED_FILE = ${JSON.stringify(srv.receivedFile)};

${watchKill}

let exitInfo = null;
let expectSigkill = null;
const spawn = (file, args, opts) => {
  const child = realSpawn(file, args, opts);
  child.once('exit', (code, signal) => { exitInfo = { code, signal }; });
  expectSigkill = watchKill(child);
  return child;
};
let checks = 0;
const stillHeld = () => {
  checks += 1;
  if (checks === 1) return true;
  expectSigkill();
  throw new Error('SQLITE_BUSY during lease recheck');
};
const ok = await waker.codexDequeue(BIN, { spawn, env: { CODEX_HOME }, later: () => () => {} })('chat-1', 'sub-post-init-throw', { stillHeld });
assert.strictEqual(ok, false, 'post-initialize throwing stillHeld resolves false');
assert.ok(checks >= 2, 'stillHeld called before spawn and after initialize');
assert.equal(exitInfo?.signal, 'SIGKILL', 'live child killed with SIGKILL');
const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
let alive = true;
try { process.kill(pid, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
assert.strictEqual(alive, false, 'live child reaped');
const received = fs.readFileSync(RECEIVED_FILE, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l));
assert.deepEqual(received.map((m) => m.method), ['initialize'], 'zero initialized or thread/queue/delete sent');
await new Promise((r) => setImmediate(r));
`);
    assert.equal(res.signal, null, `subprocess killed by signal ${res.signal}; stderr:\n${res.stderr}`);
    assert.equal(res.code, 0, `subprocess exited ${res.code} (uncaught post-init stillHeld error?);\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  });
});
