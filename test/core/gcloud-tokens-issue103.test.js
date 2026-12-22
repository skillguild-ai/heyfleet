// Tests of core/gcloud-tokens.js: runCommand must kill timed-out children with
// SIGKILL so a child that traps or ignores SIGTERM cannot outlive timeoutMs,
// succeed with empty output, or wedge createTokenHelper's pending cache.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

// The child must have recorded its PID before it is killed. execFile's timeout is
// Node's own and stays real, so this leaves a slow machine over 1 s to start the
// child; it is 1 s less than the child's own delayed exit (2500 ms).
const TIMEOUT_MS = 1500;
const WATCHDOG_MS = 4000;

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

// Races promise against a generous watchdog so a hanging child on a broken
// implementation fails promptly instead of stalling the test runner.
async function raceWatchdog(promise, ms, label) {
  const sentinel = Symbol('watchdog');
  let timer;
  const watchdog = new Promise((resolve) => {
    timer = setTimeout(() => resolve(sentinel), ms);
  });
  try {
    const outcome = await Promise.race([promise, watchdog]);
    if (outcome === sentinel) {
      assert.fail(`${label} did not finish within ${ms} ms (child likely ignored SIGTERM and stayed alive)`);
    }
    return outcome;
  } finally {
    clearTimeout(timer);
  }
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
  process.stdout.write('ISSUE103-STDOUT-SECRET ya29.LEAKED-issue103-token\\n');
  process.stderr.write('ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');
  setInterval(() => {}, 1000);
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

  return { s, pidFile, setControl, runs, pids, helper };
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
      `process.stderr.write('ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');`,
      `setInterval(() => {}, 1000);`,
    ].join('\n');

    const settled = runCommand(process.execPath, ['-e', script], { timeoutMs: TIMEOUT_MS }).then(
      (value) => ({ status: 'fulfilled', value }),
      (reason) => ({ status: 'rejected', reason }),
    );
    t.after(async () => {
      killPidsFrom(pidFile);
      await settled;
    });

    const result = await raceWatchdog(settled, WATCHDOG_MS, 'runCommand (SIGTERM -> exit 0)');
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

    const script = [
      `const fs = require('node:fs');`,
      `process.on('SIGTERM', () => {});`,
      `fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');`,
      `process.stderr.write('ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');`,
      `setTimeout(() => {`,
      `  fs.writeFileSync(${JSON.stringify(survivedFile)}, 'survived');`,
      `  process.exit(0);`,
      `}, 2500);`,
    ].join('\n');

    const settled = runCommand(process.execPath, ['-e', script], { timeoutMs: TIMEOUT_MS }).then(
      (value) => ({ status: 'fulfilled', value }),
      (reason) => ({ status: 'rejected', reason }),
    );
    t.after(async () => {
      killPidsFrom(pidFile);
      await settled;
    });

    const result = await raceWatchdog(settled, WATCHDOG_MS, 'runCommand (ignores SIGTERM, delayed exit 0)');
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
      `process.stdout.write('ISSUE103-STDOUT-SECRET ya29.LEAKED-issue103-token\\n');`,
      `process.stderr.write('ISSUE103-STDERR-SECRET ya29.LEAKED-issue103-token\\n');`,
      `setInterval(() => {}, 1000);`,
    ].join('\n');

    const settled = runCommand(process.execPath, ['-e', script], { timeoutMs: TIMEOUT_MS }).then(
      (value) => ({ status: 'fulfilled', value }),
      (reason) => ({ status: 'rejected', reason }),
    );
    t.after(async () => {
      killPidsFrom(pidFile);
      await settled;
    });

    const result = await raceWatchdog(settled, WATCHDOG_MS, 'runCommand (SIGTERM-trapping infinite child)');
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
    const firstBoth = Promise.allSettled([
      h.accessToken({ account: OWNER, impersonate: ROBOT }),
      h.accessToken({ account: OWNER, impersonate: ROBOT }),
    ]);
    t.after(async () => {
      killPidsFrom(f.pidFile);
      await firstBoth;
    });

    const results = await raceWatchdog(firstBoth, WATCHDOG_MS, 'accessToken (hanging SIGTERM-trapping child)');
    assert.equal(f.runs().length, 1, 'concurrent callers shared one child');
    for (const r of results) {
      assert.equal(r.status, 'rejected', 'hanging accessToken must reject');
      assertSignalTokenError(r.reason, /^gcloud config config-helper failed: stopped by \S+/);
    }

    const firstPids = f.pids();
    assert.equal(firstPids.length, 1, 'first child recorded its PID');
    assert.equal(isAlive(firstPids[0]), false, 'first child must be dead after timeout');

    // Now the next request must start a fresh child and succeed.
    f.setControl({ mode: 'ok' });
    const token = await h.accessToken({ account: OWNER, impersonate: ROBOT });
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

    const first = h.idToken(opts).then(
      (value) => ({ status: 'fulfilled', value }),
      (reason) => ({ status: 'rejected', reason }),
    );
    t.after(async () => {
      killPidsFrom(f.pidFile);
      await first;
    });

    const result = await raceWatchdog(first, WATCHDOG_MS, 'idToken (hanging SIGTERM-trapping child)');
    assert.equal(result.status, 'rejected', 'hanging idToken must reject');
    assertSignalTokenError(result.reason, /^gcloud auth print-identity-token failed: stopped by \S+/);

    const firstPids = f.pids();
    assert.equal(firstPids.length, 1, 'first child recorded its PID');
    assert.equal(isAlive(firstPids[0]), false, 'first child must be dead after timeout');

    f.setControl({ mode: 'ok' });
    const token = await h.idToken(opts);
    assert.equal(token, 'eyJhbGciOiJSUzI1NiJ9.run-2.FRESH-id-sig');
    assert.equal(f.runs().length, 2, 'next idToken call started a new child');
  });
});

describe('contrast: normal fast child still resolves', () => {
  test('runCommand resolves with stdout from a normal fast child', async () => {
    const out = await runCommand(
      process.execPath,
      ['-e', "process.stdout.write('normal-fast-output\\n')"],
      { timeoutMs: 5000 },
    );
    assert.equal(out, 'normal-fast-output\n');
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
