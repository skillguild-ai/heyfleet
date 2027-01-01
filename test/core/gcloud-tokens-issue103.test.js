// Tests of core/gcloud-tokens.js: runCommand must kill timed-out children with
// SIGKILL so a child that traps or ignores SIGTERM cannot outlive timeoutMs,
// succeed with empty output, or wedge createTokenHelper's pending cache.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { runCommand, createTokenHelper, TokenError } from '../../core/gcloud-tokens.js';
import { scratch } from './helpers/procs.js';

const SKIP_POSIX = process.platform === 'win32' ? 'POSIX SIGTERM/SIGKILL signal trapping' : false;

const EXPIRY_ISO = '2026-12-21T12:00:00Z';
const EXPIRY_MS = Date.parse(EXPIRY_ISO);
const HOUR = 60 * 60 * 1000;
const OWNER = 'owner@example.com';
const ROBOT = 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com';
const AUDIENCE = 'msg:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

// execFile's timeout is a real timer that mock timers do not reach, so the order
// of events is fixed instead of the time (runToDeadline). The value is short, so
// the runs are quick; no result depends on how long it is.
const TIMEOUT_MS = 20;
// A deadline no run reaches, for the cases that are not about the deadline.
const NEVER_MS = 10 * 60_000;

const SECRETS = [
  'ISSUE103-STDOUT-SECRET',
  'ISSUE103-STDERR-SECRET',
  'ya29.LEAKED-issue103-token',
];

function assertNoSecrets(text, what) {
  for (const secret of SECRETS) {
    assert.ok(!String(text).includes(secret), `${what} must not contain stdout/stderr secrets`);
  }
}

function assertSignalTokenError(err, messagePattern) {
  assert.ok(err instanceof TokenError, `expected TokenError, got ${util.inspect(err)}`);
  assert.ok(err instanceof Error, 'TokenError must extend Error');
  assert.equal(err.reason, 'signal', 'timed-out child must report reason "signal"');
  assert.match(err.message, messagePattern);
  assertNoSecrets(err.message, 'error message');
  assertNoSecrets(err.stack, 'error stack');
  assertNoSecrets(util.inspect(err, { depth: 10, showHidden: true }), 'inspected error');
  for (let c = err.cause, depth = 0; c !== undefined && depth < 10; c = c?.cause, depth += 1) {
    assertNoSecrets(util.inspect(c, { depth: 10, showHidden: true }), 'error cause');
  }
}

function readPids(pidFile) {
  if (!fs.existsSync(pidFile)) return [];
  return fs
    .readFileSync(pidFile, 'utf8')
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
}

function killPidsFrom(pidFile) {
  for (const pid of readPids(pidFile)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
  }
}

const timer = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const asOutcome = (promise) => promise.then(
  (value) => ({ status: 'fulfilled', value }),
  (reason) => ({ status: 'rejected', reason }),
);

// Only promise steps run here: no timer and no I/O takes part.
async function promiseSteps() {
  for (let i = 0; i < 100; i += 1) await null;
}

const signalName = (signal = 'SIGTERM') =>
  typeof signal === 'number'
    ? Object.keys(os.constants.signals).find((name) => os.constants.signals[name] === signal)
    : signal;

// Holds this process's event loop until `file` exists: no timer fires
// meanwhile. The bound is only a safety limit.
function holdLoopUntil(file) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 12_000; i += 1) {
    if (fs.existsSync(file)) return;
    Atomics.wait(cell, 0, 0, 5);
  }
  throw new Error('the child never got ready; this run has no result');
}

// Every child this process starts from now on: the signals sent to it, what it
// wrote on stderr, and its end. execFile drops the output it has not read when
// it kills, so destroy is held back until a stream has ended: what a killed
// child printed then surely reaches runCommand. A child started while `spare`
// is set takes no signal, so it ends on its own whatever its deadline does. A
// child left over is killed when the test ends.
function watchChildren(t) {
  const watched = { children: [], spare: false };
  const { spawn, kill } = ChildProcess.prototype;
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    const result = spawn.call(this, options);
    const spared = watched.spare;
    const entry = { child: this, signals: [], stderr: '', closed: new Promise((resolve) => this.once('close', resolve)) };
    this.stderr.on('data', (chunk) => { entry.stderr += chunk; });
    t.mock.method(this, 'kill', (signal) => {
      entry.signals.push(signalName(signal));
      return spared || kill.call(this, signal);
    });
    for (const stream of [this.stdout, this.stderr]) {
      const { destroy } = stream;
      t.mock.method(stream, 'destroy', function (...args) {
        return this.readableEnded ? destroy.apply(this, args) : this;
      });
    }
    watched.children.push(entry);
    return result;
  });
  t.after(async () => {
    for (const { child } of watched.children) kill.call(child, 'SIGKILL');
    await Promise.all(watched.children.map((entry) => entry.closed));
  });
  return watched;
}

// Runs `call`, whose child does not end by itself, and shows when that child is
// killed and with what:
// - the loop is held until the child has set its trap, written its output and
//   made its ready file, so no timer can end it before that;
// - then a timer set before the call, 1 ms short of timeoutMs, fires before
//   execFile's own, and one of timeoutMs, set after the child started, fires
//   after it (timers of one length fire in the order they were set).
// `afterKill` runs once the signal has been seen, before the child has closed.
async function runToDeadline(watched, readyFile, call, afterKill = () => {}) {
  const first = watched.children.length;
  const early = timer(TIMEOUT_MS - 1);
  let settled = false;
  const answer = call().finally(() => { settled = true; });
  answer.catch(() => {}); // awaited below
  await promiseSteps();
  assert.equal(watched.children.length, first + 1, 'one child started');
  const entry = watched.children[first];
  const deadline = timer(TIMEOUT_MS);
  holdLoopUntil(readyFile);
  await early;
  assert.deepEqual(entry.signals, [], 'the child gets no signal before timeoutMs');
  await deadline;
  assert.deepEqual(entry.signals, ['SIGKILL'], 'the child gets SIGKILL at timeoutMs');
  afterKill(entry.child);
  await entry.closed;
  await new Promise(setImmediate);
  assert.equal(settled, true, 'the call is answered once the child has closed');
  assert.match(entry.stderr, /ISSUE103-STDERR-SECRET/, 'set-up: the stderr of the killed child reached runCommand');
  return answer;
}

// Fake gcloud executable for createTokenHelper tests. Mode is read from
// $FAKE_GCLOUD_CONTROL on every invocation so a test can hang the first run
// and succeed on the next run.
const FAKE_GCLOUD = `#!/usr/bin/env node
const fs = process.getBuiltinModule('node:fs');
const args = process.argv.slice(2);
const pidFile = process.env.FAKE_GCLOUD_PIDS;
const logFile = process.env.FAKE_GCLOUD_LOG;
const control = JSON.parse(fs.readFileSync(process.env.FAKE_GCLOUD_CONTROL, 'utf8'));

if (control.mode === 'hang') {
  process.on('SIGTERM', () => {});
}
fs.appendFileSync(pidFile, process.pid + '\\n');
let previous = 0;
try { previous = fs.readFileSync(logFile, 'utf8').split('\\n').filter(Boolean).length; } catch {}
fs.appendFileSync(logFile, JSON.stringify({ argv: args, pid: process.pid }) + '\\n');
const run = previous + 1;
const isConfigHelper = args[0] === 'config' && args[1] === 'config-helper';

if (control.mode === 'hang') {
  // The output is written before the ready file, so it is there once the file
  // is. Then the child lives on its open stdin, with no timer.
  fs.writeSync(1, 'ISSUE103-STDOUT-SECRET ya29.LEAKED-issue103-token\\n');
  fs.writeSync(2, 'ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');
  fs.writeFileSync(process.env.FAKE_GCLOUD_READY, '');
  process.stdin.resume();
} else if (control.mode === 'ok') {
  if (isConfigHelper) {
    process.stdout.write(JSON.stringify({
      credential: {
        access_token: 'ya29.FRESH-access-token-run-' + run,
        token_expiry: control.expiry,
      },
    }) + '\\n');
  } else {
    process.stdout.write('eyJhbGciOiJSUzI1NiJ9.run-' + run + '.FRESH-id-sig\\n');
  }
  process.exitCode = 0;
} else {
  process.stderr.write('unknown mode\\n');
  process.exitCode = 99;
}
`;

function setupFakeGcloud(t, initialControl = { mode: 'ok' }) {
  const s = scratch(t, 'gcloud-tokens-103-');
  const fakeBin = path.join(s.dir, 'gcloud');
  const pidFile = path.join(s.dir, 'pids.log');
  const logFile = path.join(s.dir, 'runs.log');
  const controlFile = path.join(s.dir, 'control.json');
  const ready = path.join(s.dir, 'ready'); // made by a hanging fake

  fs.writeFileSync(fakeBin, FAKE_GCLOUD);
  fs.chmodSync(fakeBin, 0o755);

  const setControl = (c) =>
    fs.writeFileSync(controlFile, JSON.stringify({ mode: 'ok', expiry: EXPIRY_ISO, ...c }));
  setControl(initialControl);

  s.onCleanup(() => killPidsFrom(pidFile));

  const env = {
    ...process.env,
    PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? ''),
    FAKE_GCLOUD_PIDS: pidFile,
    FAKE_GCLOUD_LOG: logFile,
    FAKE_GCLOUD_CONTROL: controlFile,
    FAKE_GCLOUD_READY: ready,
  };

  const runs = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };

  const pids = () => readPids(pidFile);
  const now = () => EXPIRY_MS - HOUR;
  const helper = (opts = {}) => createTokenHelper({ command: fakeBin, env, now, ...opts });

  return { s, ready, setControl, runs, pids, helper };
}

describe('runCommand: SIGTERM-trapping children are killed with SIGKILL', { skip: SKIP_POSIX }, () => {
  test('child that traps SIGTERM and exits 0 immediately with empty output still rejects as signal', async (t) => {
    const s = scratch(t, 'gcloud-tokens-103-');
    const pidFile = path.join(s.dir, 'pid.log');
    const ready = path.join(s.dir, 'ready');
    s.onCleanup(() => killPidsFrom(pidFile));

    const script = [
      `const fs = require('node:fs');`,
      `process.on('SIGTERM', () => { process.exit(0); });`,
      `fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');`,
      `fs.writeSync(2, 'ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');`,
      `fs.writeFileSync(${JSON.stringify(ready)}, '');`,
      `process.stdin.resume();`,
    ].join('\n');

    const watched = watchChildren(t);
    const result = await runToDeadline(watched, ready, () =>
      asOutcome(runCommand(process.execPath, ['-e', script], { timeoutMs: TIMEOUT_MS })));
    assert.equal(
      result.status,
      'rejected',
      `expected rejection with TokenError(signal), but resolved with ${JSON.stringify(result.value)}`,
    );
    assertSignalTokenError(result.reason, /^stopped by \S+/);

    const pids = readPids(pidFile);
    assert.equal(pids.length, 1, 'child started and recorded its PID');
    assert.equal(isAlive(pids[0]), false, 'timed-out child must be dead');
  });

  test('child that ignores SIGTERM and exits 0 after a delay is killed before exiting and rejects as signal', async (t) => {
    const s = scratch(t, 'gcloud-tokens-103-');
    const pidFile = path.join(s.dir, 'pid.log');
    const survivedFile = path.join(s.dir, 'survived');
    const ready = path.join(s.dir, 'ready');
    s.onCleanup(() => killPidsFrom(pidFile));

    // The child's own later exit 0 comes when its stdin closes.
    const script = [
      `const fs = require('node:fs');`,
      `process.on('SIGTERM', () => {});`,
      `fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');`,
      `fs.writeSync(2, 'ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');`,
      `process.stdin.on('end', () => {`,
      `  fs.writeFileSync(${JSON.stringify(survivedFile)}, 'survived');`,
      `  process.exit(0);`,
      `});`,
      `process.stdin.resume();`,
      `fs.writeFileSync(${JSON.stringify(ready)}, '');`,
    ].join('\n');

    const watched = watchChildren(t);
    const result = await runToDeadline(watched, ready, () =>
      asOutcome(runCommand(process.execPath, ['-e', script], { timeoutMs: TIMEOUT_MS })),
      (child) => child.stdin.destroy()); // a child still alive now would reach its own exit
    assert.equal(
      result.status,
      'rejected',
      `expected rejection with TokenError(signal), but resolved with ${JSON.stringify(result.value)}`,
    );
    assertSignalTokenError(result.reason, /^stopped by \S+/);
    assert.equal(fs.existsSync(survivedFile), false, 'child must be killed before reaching its delayed exit');

    const pids = readPids(pidFile);
    assert.equal(pids.length, 1, 'child started and recorded its PID');
    assert.equal(isAlive(pids[0]), false, 'timed-out child must be dead');
  });

  test('child that traps SIGTERM and never exits on its own is killed with SIGKILL and rejects as signal', async (t) => {
    const s = scratch(t, 'gcloud-tokens-103-');
    const pidFile = path.join(s.dir, 'pid.log');
    const ready = path.join(s.dir, 'ready');
    s.onCleanup(() => killPidsFrom(pidFile));

    const script = [
      `const fs = require('node:fs');`,
      `process.on('SIGTERM', () => {});`,
      `fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');`,
      `fs.writeSync(1, 'ISSUE103-STDOUT-SECRET ya29.LEAKED-issue103-token\\n');`,
      `fs.writeSync(2, 'ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');`,
      `fs.writeFileSync(${JSON.stringify(ready)}, '');`,
      `process.stdin.resume();`,
    ].join('\n');

    const watched = watchChildren(t);
    const result = await runToDeadline(watched, ready, () =>
      asOutcome(runCommand(process.execPath, ['-e', script], { timeoutMs: TIMEOUT_MS })));
    assert.equal(result.status, 'rejected', 'expected rejection with TokenError(signal)');
    assertSignalTokenError(result.reason, /^stopped by \S+/);

    const pids = readPids(pidFile);
    assert.equal(pids.length, 1, 'child started and recorded its PID');
    assert.equal(isAlive(pids[0]), false, 'timed-out child must be dead');
  });
});

describe('createTokenHelper: SIGTERM-trapping child does not wedge pending cache', { skip: SKIP_POSIX }, () => {
  test('accessToken: hanging SIGTERM-trapping child is killed, clears pending cache, and next request starts a new child and succeeds', async (t) => {
    const f = setupFakeGcloud(t, { mode: 'hang' });
    const h = f.helper({ timeoutMs: TIMEOUT_MS });

    // Two concurrent requests share the same in-flight pending entry.
    const watched = watchChildren(t);
    const results = await runToDeadline(watched, f.ready, () => Promise.allSettled([
      h.accessToken({ account: OWNER, impersonate: ROBOT }),
      h.accessToken({ account: OWNER, impersonate: ROBOT }),
    ]));
    assert.equal(f.runs().length, 1, 'concurrent callers shared one child');
    for (const r of results) {
      assert.equal(r.status, 'rejected', 'hanging accessToken must reject');
      assertSignalTokenError(r.reason, /^gcloud config config-helper failed: stopped by \S+/);
    }

    const firstPids = f.pids();
    assert.equal(firstPids.length, 1, 'first child recorded its PID');
    assert.equal(isAlive(firstPids[0]), false, 'first child must be dead after timeout');

    // Now the next request must start a fresh child and succeed. That child is
    // spared, so the short deadline cannot decide how it ends.
    f.setControl({ mode: 'ok' });
    watched.spare = true;
    const next = asOutcome(h.accessToken({ account: OWNER, impersonate: ROBOT }));
    await promiseSteps();
    assert.equal(watched.children.length, 2, 'next accessToken call started a new child');
    const { value: token, reason } = await next;
    assert.ifError(reason);
    assert.equal(token, 'ya29.FRESH-access-token-run-2');
    assert.equal(f.runs().length, 2, 'next accessToken call started a new child');
    assert.equal(f.pids().length, 2);
    assert.notEqual(f.pids()[1], firstPids[0], 'second request ran in a new child process');

    // And the fresh token is cached normally.
    const cached = await h.accessToken({ account: OWNER, impersonate: ROBOT });
    assert.equal(cached, token);
    assert.equal(f.runs().length, 2, 'fresh token is cached after recovery');
  });

  test('idToken: hanging SIGTERM-trapping child is killed as signal and next request starts a new child and succeeds', async (t) => {
    const f = setupFakeGcloud(t, { mode: 'hang' });
    const h = f.helper({ timeoutMs: TIMEOUT_MS });
    const opts = { account: OWNER, impersonate: ROBOT, audience: AUDIENCE };

    const watched = watchChildren(t);
    const result = await runToDeadline(watched, f.ready, () => asOutcome(h.idToken(opts)));
    assert.equal(result.status, 'rejected', 'hanging idToken must reject');
    assertSignalTokenError(result.reason, /^gcloud auth print-identity-token failed: stopped by \S+/);

    const firstPids = f.pids();
    assert.equal(firstPids.length, 1, 'first child recorded its PID');
    assert.equal(isAlive(firstPids[0]), false, 'first child must be dead after timeout');

    f.setControl({ mode: 'ok' });
    watched.spare = true; // the short deadline cannot decide how this one ends
    const next = asOutcome(h.idToken(opts));
    await promiseSteps();
    assert.equal(watched.children.length, 2, 'next idToken call started a new child');
    const { value: token, reason } = await next;
    assert.ifError(reason);
    assert.equal(token, 'eyJhbGciOiJSUzI1NiJ9.run-2.FRESH-id-sig');
    assert.equal(f.runs().length, 2, 'next idToken call started a new child');
  });
});

describe('contrast: normal fast child still resolves', () => {
  test('runCommand resolves with stdout from a normal fast child', async () => {
    const out = await runCommand(
      process.execPath,
      ['-e', "process.stdout.write('normal-fast-output\\n')"],
      { timeoutMs: NEVER_MS },
    );
    assert.equal(out, 'normal-fast-output\n');
  });

  test('createTokenHelper resolves accessToken and idToken from a normal fast child', { skip: SKIP_POSIX }, async (t) => {
    const f = setupFakeGcloud(t, { mode: 'ok' });
    const h = f.helper({ timeoutMs: NEVER_MS });
    const access = await h.accessToken({ account: OWNER, impersonate: ROBOT });
    assert.equal(access, 'ya29.FRESH-access-token-run-1');
    const id = await h.idToken({ account: OWNER, impersonate: ROBOT, audience: AUDIENCE });
    assert.equal(id, 'eyJhbGciOiJSUzI1NiJ9.run-2.FRESH-id-sig');
    assert.equal(f.runs().length, 2);
  });
});
