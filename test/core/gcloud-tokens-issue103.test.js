// Tests of core/gcloud-tokens.js: runCommand must kill timed-out children with
// SIGKILL so a child that traps or ignores SIGTERM cannot outlive timeoutMs,
// succeed with empty output, or wedge createTokenHelper's pending cache.
import { test, describe, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

// Any value: the deadline is delivered by hand, so no result depends on it.
const TIMEOUT_MS = 20;
// runCommand's own timeoutMs, when the caller gives none.
const DEFAULT_TIMEOUT_MS = 30_000;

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

// execFile's deadline is a real timer that mock timers do not reach. It is
// switched off for every case here, so that no clock decides a result: what
// execFile was asked for is kept, and a case about the deadline delivers it
// itself. A value Node refuses still goes to Node.
const started = []; // one entry for each program execFile was asked to start
const { execFile } = childProcess;
mock.method(childProcess, 'execFile', (file, args, options, callback) => {
  const { timeout, killSignal } = options;
  const run = { timeout, killSignal, signals: [] };
  started.push(run);
  const noDeadline = Number.isInteger(timeout) && timeout >= 0 ? 0 : timeout;
  const child = execFile(file, args, { ...options, timeout: noDeadline }, callback);
  const { kill } = child;
  child.kill = (signal) => {
    run.signals.push(signalName(signal));
    return kill.call(child, signal);
  };
  run.child = child;
  run.closed = new Promise((resolve) => child.once('close', resolve));
  return child;
});
syncBuiltinESMExports(); // the import by name in the code under test follows
after(() => {
  mock.restoreAll();
  syncBuiltinESMExports();
});

const deadlineOf = ({ timeout, killSignal }) => ({ timeout, killSignal });

// The programs execFile starts from now on. One that still runs when the test
// ends is killed.
function startedFrom(t) {
  const first = started.length;
  const mine = () => started.slice(first);
  t.after(async () => {
    for (const run of mine()) run.child?.kill('SIGKILL');
    await Promise.all(mine().map((run) => run.closed));
  });
  return mine;
}

// What the child wrote on `stream`, as soon as `mark` is in it or it has ended.
const writtenUpTo = (child, stream, mark) =>
  new Promise((resolve) => {
    let text = '';
    child[stream].on('data', (chunk) => {
      text += chunk;
      if (text.includes(mark)) resolve(text);
    });
    child.once('close', () => resolve(text));
  });

// Runs `call`, whose child does not end by itself. Checks the deadline execFile
// was given, and once the child has written what `marks` names by stream,
// delivers it as execFile does: both pipes are closed, then the kill signal is
// sent. `afterKill` runs right after that, before the child has closed.
async function runToDeadline(mine, marks, call, afterKill = () => {}) {
  const first = mine().length;
  let settled = false;
  const answer = call().finally(() => { settled = true; });
  answer.catch(() => {}); // awaited below
  await promiseSteps();
  assert.equal(mine().length, first + 1, 'one child started');
  const run = mine()[first];
  assert.deepEqual(deadlineOf(run), { timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
  await Promise.all(Object.entries(marks).map(async ([stream, mark]) => {
    const text = await writtenUpTo(run.child, stream, mark);
    assert.ok(text.includes(mark), `set-up: the ${stream} of the child reached runCommand`);
  }));
  assert.deepEqual(run.signals, [], 'the child gets no signal before its deadline');
  run.child.stdout.destroy();
  run.child.stderr.destroy();
  run.child.kill(run.killSignal);
  afterKill(run.child);
  await run.closed;
  await new Promise(setImmediate);
  assert.equal(settled, true, 'the call is answered once the child has closed');
  assert.deepEqual(run.signals, ['SIGKILL'], 'the child gets SIGKILL and nothing else');
  return answer;
}

const STDERR_MARK = { stderr: 'ISSUE103-STDERR-SECRET' };
const BOTH_MARKS = { stdout: 'ISSUE103-STDOUT-SECRET', stderr: 'ISSUE103-STDERR-SECRET' };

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
  // The child lives on its open stdin, with no timer.
  process.stdin.resume();
  fs.writeSync(1, 'ISSUE103-STDOUT-SECRET ya29.LEAKED-issue103-token\\n');
  fs.writeSync(2, 'ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');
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
  };

  const runs = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };

  const pids = () => readPids(pidFile);
  const now = () => EXPIRY_MS - HOUR;
  const helper = (opts = {}) => createTokenHelper({ command: fakeBin, env, now, ...opts });

  return { s, setControl, runs, pids, helper };
}

describe('runCommand: SIGTERM-trapping children are killed with SIGKILL', { skip: SKIP_POSIX }, () => {
  test('child that traps SIGTERM and exits 0 immediately with empty output still rejects as signal', async (t) => {
    const s = scratch(t, 'gcloud-tokens-103-');
    const pidFile = path.join(s.dir, 'pid.log');
    s.onCleanup(() => killPidsFrom(pidFile));

    const script = [
      `const fs = require('node:fs');`,
      `process.on('SIGTERM', () => { process.exit(0); });`,
      `fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');`,
      `process.stdin.resume();`,
      `fs.writeSync(2, 'ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');`,
    ].join('\n');

    const mine = startedFrom(t);
    const result = await runToDeadline(mine, STDERR_MARK, () =>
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
    s.onCleanup(() => killPidsFrom(pidFile));

    // The child's own later exit 0 comes when its stdin closes.
    const script = [
      `const fs = require('node:fs');`,
      `process.on('SIGTERM', () => {});`,
      `fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');`,
      `process.stdin.on('end', () => {`,
      `  fs.writeFileSync(${JSON.stringify(survivedFile)}, 'survived');`,
      `  process.exit(0);`,
      `});`,
      `process.stdin.resume();`,
      `fs.writeSync(2, 'ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');`,
    ].join('\n');

    const mine = startedFrom(t);
    const result = await runToDeadline(mine, STDERR_MARK, () =>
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
    s.onCleanup(() => killPidsFrom(pidFile));

    const script = [
      `const fs = require('node:fs');`,
      `process.on('SIGTERM', () => {});`,
      `fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');`,
      `process.stdin.resume();`,
      `fs.writeSync(1, 'ISSUE103-STDOUT-SECRET ya29.LEAKED-issue103-token\\n');`,
      `fs.writeSync(2, 'ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');`,
    ].join('\n');

    const mine = startedFrom(t);
    const result = await runToDeadline(mine, BOTH_MARKS, () =>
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
    const mine = startedFrom(t);
    const results = await runToDeadline(mine, BOTH_MARKS, () => Promise.allSettled([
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

    // Now the next request must start a fresh child, with the same deadline, and
    // succeed. No deadline is delivered to that one: it ends by itself.
    f.setControl({ mode: 'ok' });
    const next = asOutcome(h.accessToken({ account: OWNER, impersonate: ROBOT }));
    await promiseSteps();
    assert.equal(mine().length, 2, 'next accessToken call started a new child');
    assert.deepEqual(deadlineOf(mine()[1]), { timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
    const { value: token, reason } = await next;
    assert.ifError(reason);
    assert.deepEqual(mine()[1].signals, [], 'the next child is sent no signal');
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

    const mine = startedFrom(t);
    const result = await runToDeadline(mine, BOTH_MARKS, () => asOutcome(h.idToken(opts)));
    assert.equal(result.status, 'rejected', 'hanging idToken must reject');
    assertSignalTokenError(result.reason, /^gcloud auth print-identity-token failed: stopped by \S+/);

    const firstPids = f.pids();
    assert.equal(firstPids.length, 1, 'first child recorded its PID');
    assert.equal(isAlive(firstPids[0]), false, 'first child must be dead after timeout');

    f.setControl({ mode: 'ok' });
    const next = asOutcome(h.idToken(opts));
    await promiseSteps();
    assert.equal(mine().length, 2, 'next idToken call started a new child');
    assert.deepEqual(deadlineOf(mine()[1]), { timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
    const { value: token, reason } = await next;
    assert.ifError(reason);
    assert.deepEqual(mine()[1].signals, [], 'the next child is sent no signal');
    assert.equal(token, 'eyJhbGciOiJSUzI1NiJ9.run-2.FRESH-id-sig');
    assert.equal(f.runs().length, 2, 'next idToken call started a new child');
  });
});

describe('contrast: normal fast child still resolves', () => {
  test('runCommand resolves with stdout from a normal fast child', async (t) => {
    const mine = startedFrom(t);
    const outcome = await asOutcome(runCommand(
      process.execPath,
      ['-e', "process.stdout.write('normal-fast-output\\n')"],
    ));
    // No timeoutMs is given here: runCommand's default reaches execFile.
    assert.deepEqual(mine().map(deadlineOf), [{ timeout: DEFAULT_TIMEOUT_MS, killSignal: 'SIGKILL' }]);
    assert.ifError(outcome.reason);
    assert.equal(outcome.value, 'normal-fast-output\n');
  });

  test('createTokenHelper resolves accessToken and idToken from a normal fast child', { skip: SKIP_POSIX }, async (t) => {
    const f = setupFakeGcloud(t, { mode: 'ok' });
    const h = f.helper({ timeoutMs: 5000 });
    const access = await h.accessToken({ account: OWNER, impersonate: ROBOT });
    assert.equal(access, 'ya29.FRESH-access-token-run-1');
    const id = await h.idToken({ account: OWNER, impersonate: ROBOT, audience: AUDIENCE });
    assert.equal(id, 'eyJhbGciOiJSUzI1NiJ9.run-2.FRESH-id-sig');
    assert.equal(f.runs().length, 2);
  });
});
