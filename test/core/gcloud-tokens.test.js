// Offline tests of core/gcloud-tokens.js, against a fake gcloud.
// Written from the public interface, not from the code.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { createTokenHelper, TokenError } from '../../core/gcloud-tokens.js';

const SKIP = process.platform === 'win32' ? 'the fake gcloud is a shebang script' : false;

const REPO = path.resolve(import.meta.dirname, '..', '..');
const EXPIRY_ISO = '2026-12-19T05:36:37Z';
const EXPIRY_MS = Date.parse(EXPIRY_ISO);
const HOUR = 60 * 60 * 1000;
const FIVE_MIN = 5 * 60 * 1000;
const ROBOT = 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com';
const OWNER = 'owner@example.com';
const OTHER = 'other@example.com';
const AUDIENCE = 'msg:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const EXIT_CODE = 42;
// A deadline no run reaches, for the cases that are not about the deadline.
const NEVER_MS = 10 * 60_000;
const LOG_HTTP = 'CLOUDSDK_CORE_LOG_HTTP';
const FILE_LOGGING = 'CLOUDSDK_CORE_DISABLE_FILE_LOGGING';

const iso = (ms) => new Date(ms).toISOString();

// What the fake prints, by run number (1-based).
const accessTokenFor = (run) => `ya29.FAKE-access-token-run-${run}-abcdefghijklmnop`;
const idTokenFor = (run) => `eyJhbGciOiJSUzI1NiJ9.eyJydW4iOj${run}fQ.FAKE-id-sig-${run}`;

// Pieces of every secret the fake can print, and of its whole stderr. None may
// ever show up in an error, a stack or anything the helper writes.
const SECRETS = [
  'FAKE-access-token', // access tokens on stdout
  'FAKE-id-sig', // ID tokens on stdout
  'eyJydW4iOj', // ID token payloads on stdout
  'STDOUT-ONLY-SECRET', // stdout of a failing run
  'NOTJSON-SECRET', // stdout that is not JSON
  'MISSING-EXPIRY-SECRET', // access token without expiry
  // stderr of a failing run: none of it may be carried, not even redacted
  'FAKE-STDERR-MARKER',
  'LEAKED-in-stderr',
  'eyJsZWFrZWQiOnRydWV9',
  'bGVha2VkLXNpZw',
  'second stderr line',
];

function assertNoSecrets(text, what) {
  for (const secret of SECRETS) {
    assert.ok(!String(text).includes(secret), `${what} contains a token, stdout or stderr`);
  }
}

// The fake gcloud. Extensionless, so it uses process.getBuiltinModule and no
// import or require. Each run appends one JSON line to $FAKE_GCLOUD_LOG with
// its argv and the two logging variables it saw, and behaves per the JSON in
// $FAKE_GCLOUD_CONTROL, read at each run. It sets exitCode rather than calling
// process.exit, so piped output is not cut off on macOS.
const FAKE_GCLOUD = `#!/usr/bin/env node
const fs = process.getBuiltinModule('node:fs');
const args = process.argv.slice(2);
const logFile = process.env.FAKE_GCLOUD_LOG;
const control = JSON.parse(fs.readFileSync(process.env.FAKE_GCLOUD_CONTROL, 'utf8'));
let previous = 0;
try { previous = fs.readFileSync(logFile, 'utf8').split('\\n').filter(Boolean).length; } catch {}
const seen = (name) => (name in process.env ? process.env[name] : null);
fs.appendFileSync(logFile, JSON.stringify({
  argv: args,
  env: { ${LOG_HTTP}: seen('${LOG_HTTP}'), ${FILE_LOGGING}: seen('${FILE_LOGGING}') },
}) + '\\n');
const run = previous + 1;
const accessToken = 'ya29.FAKE-access-token-run-' + run + '-abcdefghijklmnop';
const idToken = 'eyJhbGciOiJSUzI1NiJ9.eyJydW4iOj' + run + 'fQ.FAKE-id-sig-' + run;
const isConfigHelper = args[0] === 'config' && args[1] === 'config-helper';
function finish() {
  switch (control.mode) {
    case 'ok':
      if (isConfigHelper) {
        process.stdout.write(JSON.stringify({
          configuration: { active_configuration: 'default', properties: { core: { project: 'my-gcp-project' } } },
          credential: { access_token: accessToken, id_token: 'eyJhbGciOiJSUzI1NiJ9.eyJydW4iOjB9.FAKE-id-sig-0', token_expiry: control.expiry },
          sentinels: { config_sentinel: '/dev/null' },
        }, null, 2) + '\\n');
      } else {
        process.stdout.write(idToken + '\\n');
      }
      process.exitCode = 0; return;
    case 'fail':
      process.stdout.write('STDOUT-ONLY-SECRET-7f3a\\n');
      process.stderr.write('ERROR: FAKE-STDERR-MARKER permission denied for ya29.LEAKED-in-stderr-0123456789 and eyJhbGciOiJSUzI1NiJ9.eyJsZWFrZWQiOnRydWV9.bGVha2VkLXNpZw\\nsecond stderr line\\n');
      process.exitCode = control.exitCode; return;
    case 'notjson':
      process.stdout.write('ya29.NOTJSON-SECRET this is not json\\n');
      process.exitCode = 0; return;
    case 'missing-token':
      process.stdout.write(JSON.stringify({ credential: { token_expiry: control.expiry } }) + '\\n');
      process.exitCode = 0; return;
    case 'missing-expiry':
      process.stdout.write(JSON.stringify({ credential: { access_token: 'ya29.MISSING-EXPIRY-SECRET-abc' } }) + '\\n');
      process.exitCode = 0; return;
    case 'empty':
      process.exitCode = 0; return;
    case 'blank':
      process.stdout.write('\\n   \\n');
      process.exitCode = 0; return;
    case 'hang':
      // Lives on its open stdin, with no timer. The stderr is written before
      // the ready file, so it is there once the file is.
      fs.writeSync(2, 'FAKE-STDERR-MARKER hanging ya29.LEAKED-in-stderr-0123456789\\n');
      fs.writeFileSync(process.env.FAKE_GCLOUD_READY, '');
      process.stdin.resume();
      return;
    default:
      process.stderr.write('fake gcloud: unknown mode\\n');
      process.exitCode = 99; return;
  }
}
finish();
`;

let root; // temp folder for this file, under <repo>/.tmp
let fakeDir; // holds the executable named gcloud
let emptyDir; // a PATH folder with no gcloud in it
let caseNo = 0;

before(() => {
  if (SKIP) return;
  fs.mkdirSync(path.join(REPO, '.tmp'), { recursive: true });
  root = fs.mkdtempSync(path.join(REPO, '.tmp', 'gcloud-tokens-'));
  fakeDir = path.join(root, 'bin');
  emptyDir = path.join(root, 'empty-bin');
  fs.mkdirSync(fakeDir);
  fs.mkdirSync(emptyDir);
  fs.writeFileSync(path.join(fakeDir, 'gcloud'), FAKE_GCLOUD);
  fs.chmodSync(path.join(fakeDir, 'gcloud'), 0o755);
});

after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

// One fake setup per test: its own log and control file.
function fake(control = {}) {
  caseNo += 1;
  const dir = path.join(root, `case-${caseNo}`);
  fs.mkdirSync(dir);
  const logFile = path.join(dir, 'runs.log');
  const controlFile = path.join(dir, 'control.json');
  const setControl = (c) =>
    fs.writeFileSync(
      controlFile,
      JSON.stringify({ mode: 'ok', expiry: EXPIRY_ISO, exitCode: EXIT_CODE, ...c }),
    );
  setControl(control);
  const ready = path.join(dir, 'ready'); // made by a hanging fake
  const env = {
    ...process.env,
    PATH: fakeDir + path.delimiter + process.env.PATH,
    FAKE_GCLOUD_LOG: logFile,
    FAKE_GCLOUD_CONTROL: controlFile,
    FAKE_GCLOUD_READY: ready,
  };
  delete env[LOG_HTTP];
  delete env[FILE_LOGGING];
  const records = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const runs = () => records().map((r) => r.argv);
  const envs = () => records().map((r) => r.env);
  let t = EXPIRY_MS - HOUR; // an hour before expiry
  const clock = {
    now: () => t,
    set: (ms) => {
      t = ms;
    },
  };
  const helper = (opts = {}) => createTokenHelper({ env, now: clock.now, timeoutMs: NEVER_MS, ...opts });
  return { env, runs, envs, setControl, clock, helper, ready };
}

// ---------- a gcloud that hangs ----------

// Short, so the run is quick; no result depends on how long it is.
const TIMEOUT_MS = 20;

const timer = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  throw new Error('the fake gcloud never got ready; this run has no result');
}

// The next child this process starts: the signals sent to it, what it wrote on
// stderr, and its end. execFile drops the output it has not read when it kills,
// so destroy is held back until a stream has ended: what the child printed then
// surely reaches the helper. A child left over is killed when the test ends.
function watchChild(t) {
  const seen = { child: null, signals: [], stderr: '', closed: null };
  const { spawn, kill } = ChildProcess.prototype;
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    const result = spawn.call(this, options);
    seen.child = this;
    seen.closed = new Promise((resolve) => this.once('close', resolve));
    t.mock.method(this, 'kill', (signal) => {
      seen.signals.push(signalName(signal));
      return kill.call(this, signal);
    });
    for (const stream of [this.stdout, this.stderr]) {
      const { destroy } = stream;
      t.mock.method(stream, 'destroy', function (...args) {
        return this.readableEnded ? destroy.apply(this, args) : this;
      });
    }
    this.stderr.on('data', (chunk) => { seen.stderr += chunk; });
    return result;
  });
  t.after(async () => {
    if (!seen.child) return;
    kill.call(seen.child, 'SIGKILL');
    await seen.closed;
  });
  return seen;
}

// Runs `call`, whose gcloud hangs, and shows when it is killed and with what.
// execFile's timeout is a real timer that mock timers do not reach, so the
// order is fixed instead of the time. The loop is held until the fake has
// written its stderr and made its ready file, so no timer can end it before
// that. Then a timer set before the call, 1 ms short of timeoutMs, fires before
// execFile's own, and one of timeoutMs, set after the child started, fires
// after it (timers of one length fire in the order they were set).
async function runToDeadline(t, f, call) {
  const seen = watchChild(t);
  const early = timer(TIMEOUT_MS - 1);
  let settled = false;
  const answer = call().then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => ({ status: 'rejected', reason }),
  ).finally(() => { settled = true; });
  for (let i = 0; i < 100 && !seen.child; i += 1) await null;
  assert.ok(seen.child, 'gcloud was started');
  const deadline = timer(TIMEOUT_MS);
  holdLoopUntil(f.ready);
  await early;
  assert.deepEqual(seen.signals, [], 'gcloud gets no signal before timeoutMs');
  await deadline;
  assert.deepEqual(seen.signals, ['SIGKILL'], 'gcloud gets SIGKILL at timeoutMs');
  await seen.closed;
  await new Promise(setImmediate);
  assert.equal(settled, true, 'the call is answered once gcloud has closed');
  assert.match(seen.stderr, /FAKE-STDERR-MARKER/, 'set-up: the stderr of the killed gcloud reached the helper');
  return answer;
}

// Runs fn, expects a TokenError, and checks that nothing secret is in it.
async function expectTokenError(fn, { names = [] } = {}) {
  let err;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected a rejection');
  assert.ok(err instanceof TokenError, 'expected a TokenError');
  assert.ok(err instanceof Error, 'TokenError is an Error');
  assertNoSecrets(err.message, 'error message');
  assertNoSecrets(err.stack, 'error stack');
  assertNoSecrets(util.inspect(err, { depth: 10, showHidden: true }), 'inspected error');
  for (let c = err.cause, depth = 0; c !== undefined && depth < 10; c = c?.cause, depth += 1) {
    assertNoSecrets(util.inspect(c, { depth: 10, showHidden: true }), 'error cause');
  }
  for (const word of names) {
    assert.ok(err.message.includes(word), `error message should name ${word}`);
  }
  return err;
}

// Records everything written to stdout, stderr and console while fn runs.
// Writes still pass through, so the test runner is not disturbed.
async function captureOutput(fn) {
  const chunks = [];
  const record = (c) => chunks.push(typeof c === 'string' ? c : Buffer.from(c).toString());
  const outWrite = process.stdout.write;
  const errWrite = process.stderr.write;
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir'];
  const saved = Object.fromEntries(methods.map((m) => [m, console[m]]));
  process.stdout.write = function (c, ...rest) {
    record(c);
    return outWrite.call(process.stdout, c, ...rest);
  };
  process.stderr.write = function (c, ...rest) {
    record(c);
    return errWrite.call(process.stderr, c, ...rest);
  };
  for (const m of methods) console[m] = (...a) => chunks.push(util.format(...a));
  try {
    await fn();
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
    for (const m of methods) console[m] = saved[m];
  }
  return chunks.join('');
}

const CONFIG_HELPER = ['config', 'config-helper', '--format=json', '--force-auth-refresh'];
const ID_ARGS = [
  'auth',
  'print-identity-token',
  `--impersonate-service-account=${ROBOT}`,
  `--audiences=${AUDIENCE}`,
  '--include-email',
];
const ID_OPTS = { account: OWNER, impersonate: ROBOT, audience: AUDIENCE };

// ---------- accessToken: command line ----------

describe('accessToken: command line', { skip: SKIP }, () => {
  test('account only: the fixed args, then --account', async () => {
    const f = fake();
    await f.helper().accessToken({ account: OWNER });
    assert.deepEqual(f.runs(), [[...CONFIG_HELPER, `--account=${OWNER}`]]);
  });

  test('account and impersonate: --account, then --impersonate-service-account', async () => {
    const f = fake();
    await f.helper().accessToken({ account: OWNER, impersonate: ROBOT });
    assert.deepEqual(f.runs(), [
      [...CONFIG_HELPER, `--account=${OWNER}`, `--impersonate-service-account=${ROBOT}`],
    ]);
  });

  test('returns credential.access_token from the JSON', async () => {
    const f = fake();
    const token = await f.helper().accessToken({ account: OWNER });
    assert.ok(token === accessTokenFor(1), 'returns the access token gcloud printed');
  });

  test('a full path in command works with a PATH that has no gcloud', async () => {
    const f = fake();
    const env = { ...f.env, PATH: emptyDir + path.delimiter + path.dirname(process.execPath) };
    const helper = createTokenHelper({
      command: path.join(fakeDir, 'gcloud'),
      env,
      now: f.clock.now,
      timeoutMs: NEVER_MS,
    });
    const token = await helper.accessToken({ account: OWNER });
    assert.ok(token === accessTokenFor(1), 'returns the access token gcloud printed');
    assert.equal(f.runs().length, 1);
  });
});

// ---------- account is required ----------

describe('account is required', { skip: SKIP }, () => {
  for (const [name, account] of [
    ['missing', undefined],
    ['empty', ''],
    ['a number', 42],
    ['null', null],
  ]) {
    test(`accessToken with account ${name} → TypeError, gcloud not run`, async () => {
      const f = fake();
      const h = f.helper();
      await assert.rejects(async () => h.accessToken({ account, impersonate: ROBOT }), TypeError);
      assert.equal(f.runs().length, 0);
    });

    test(`idToken with account ${name} → TypeError, gcloud not run`, async () => {
      const f = fake();
      const h = f.helper();
      await assert.rejects(
        async () => h.idToken({ account, impersonate: ROBOT, audience: AUDIENCE }),
        TypeError,
      );
      assert.equal(f.runs().length, 0);
    });
  }

  test('accessToken with no options at all → TypeError, gcloud not run', async () => {
    const f = fake();
    const h = f.helper();
    await assert.rejects(async () => h.accessToken(), TypeError);
    await assert.rejects(async () => h.accessToken({}), TypeError);
    assert.equal(f.runs().length, 0);
  });
});

// ---------- gcloud's own logging is off for the child ----------

describe('gcloud logging is turned off for the child', { skip: SKIP }, () => {
  const OFF = { [LOG_HTTP]: 'false', [FILE_LOGGING]: 'true' };

  test('accessToken: the child gets LOG_HTTP=false and DISABLE_FILE_LOGGING=true', async () => {
    const f = fake();
    await f.helper().accessToken({ account: OWNER });
    assert.deepEqual(f.envs(), [OFF]);
  });

  test('idToken: the child gets LOG_HTTP=false and DISABLE_FILE_LOGGING=true', async () => {
    const f = fake();
    await f.helper().idToken(ID_OPTS);
    assert.deepEqual(f.envs(), [OFF]);
  });

  test('the overrides win over other values in the caller env', async () => {
    const f = fake();
    const env = { ...f.env, [LOG_HTTP]: 'true', [FILE_LOGGING]: 'false' };
    const h = createTokenHelper({ env, now: f.clock.now, timeoutMs: NEVER_MS });
    await h.accessToken({ account: OWNER });
    await h.idToken(ID_OPTS);
    assert.deepEqual(f.envs(), [OFF, OFF]);
  });

  test('the caller env object is not changed', async () => {
    const f = fake();
    const env = { ...f.env, [LOG_HTTP]: 'true', [FILE_LOGGING]: 'false' };
    const before = { ...env };
    const h = createTokenHelper({ env, now: f.clock.now, timeoutMs: NEVER_MS });
    await h.accessToken({ account: OWNER });
    await h.idToken(ID_OPTS);
    assert.deepEqual(env, before);
  });

  test('the caller env object without the variables does not gain them', async () => {
    const f = fake();
    const before = { ...f.env };
    await f.helper().accessToken({ account: OWNER });
    assert.deepEqual(f.env, before);
    assert.ok(!(LOG_HTTP in f.env), 'LOG_HTTP not added to the caller env');
    assert.ok(!(FILE_LOGGING in f.env), 'DISABLE_FILE_LOGGING not added to the caller env');
  });

  test('process.env is not changed', async () => {
    const f = fake();
    const had = { http: process.env[LOG_HTTP], file: process.env[FILE_LOGGING] };
    const hadKeys = { http: LOG_HTTP in process.env, file: FILE_LOGGING in process.env };
    await f.helper().accessToken({ account: OWNER });
    await f.helper().idToken(ID_OPTS);
    assert.equal(LOG_HTTP in process.env, hadKeys.http);
    assert.equal(FILE_LOGGING in process.env, hadKeys.file);
    assert.equal(process.env[LOG_HTTP], had.http);
    assert.equal(process.env[FILE_LOGGING], had.file);
  });
});

// ---------- accessToken: cache ----------

describe('accessToken: cache', { skip: SKIP }, () => {
  test('a second call for the same pair reuses the token', async () => {
    const f = fake();
    const h = f.helper();
    const a = await h.accessToken({ account: OWNER, impersonate: ROBOT });
    const b = await h.accessToken({ account: OWNER, impersonate: ROBOT });
    assert.ok(a === b, 'same token both times');
    assert.equal(f.runs().length, 1);
  });

  test('different pairs do not share a token', async () => {
    const f = fake();
    const h = f.helper();
    const tokens = [
      await h.accessToken({ account: OWNER }),
      await h.accessToken({ account: OWNER, impersonate: ROBOT }),
      await h.accessToken({ account: OTHER }),
      await h.accessToken({ account: OTHER, impersonate: ROBOT }),
    ];
    assert.equal(f.runs().length, 4);
    assert.equal(new Set(tokens).size, 4, 'four different tokens');
  });

  test('each pair keeps its own cached token', async () => {
    const f = fake();
    const h = f.helper();
    const robot1 = await h.accessToken({ account: OWNER, impersonate: ROBOT });
    const owner1 = await h.accessToken({ account: OWNER });
    const robot2 = await h.accessToken({ account: OWNER, impersonate: ROBOT });
    const owner2 = await h.accessToken({ account: OWNER });
    assert.ok(robot1 === robot2, 'robot token reused');
    assert.ok(owner1 === owner2, 'owner token reused');
    assert.ok(robot1 !== owner1, 'pairs differ');
    assert.equal(f.runs().length, 2);
  });

  test('two helpers do not share a cache', async () => {
    const f = fake();
    await f.helper().accessToken({ account: OWNER });
    await f.helper().accessToken({ account: OWNER });
    assert.equal(f.runs().length, 2);
  });

  test('reused just before expiry - 5 minutes', async () => {
    const f = fake();
    const h = f.helper();
    const first = await h.accessToken({ account: OWNER });
    f.clock.set(EXPIRY_MS - FIVE_MIN - 1);
    const second = await h.accessToken({ account: OWNER });
    assert.ok(first === second, 'token reused');
    assert.equal(f.runs().length, 1);
  });

  test('refreshed at exactly expiry - 5 minutes', async () => {
    const f = fake();
    const h = f.helper();
    await h.accessToken({ account: OWNER });
    f.clock.set(EXPIRY_MS - FIVE_MIN);
    f.setControl({ expiry: iso(EXPIRY_MS + HOUR) }); // gcloud's next token lasts longer
    const second = await h.accessToken({ account: OWNER });
    assert.equal(f.runs().length, 2);
    assert.ok(second === accessTokenFor(2), 'returns the new token');
  });

  test('refreshed after expiry, and the new token is then reused', async () => {
    const f = fake();
    const h = f.helper();
    await h.accessToken({ account: OWNER });
    f.clock.set(EXPIRY_MS + 1000);
    f.setControl({ expiry: iso(EXPIRY_MS + HOUR) }); // the replacement expires later
    const second = await h.accessToken({ account: OWNER });
    assert.ok(second === accessTokenFor(2), 'returns the new token');
    const third = await h.accessToken({ account: OWNER });
    assert.ok(third === second, 'the new token is cached');
    assert.equal(f.runs().length, 2);
  });

  test('concurrent calls for one pair share one run', async () => {
    const f = fake();
    const h = f.helper();
    // All three calls are made before any step of the event loop, so none of
    // them can come after the first run has ended.
    const tokens = await Promise.all([
      h.accessToken({ account: OWNER, impersonate: ROBOT }),
      h.accessToken({ account: OWNER, impersonate: ROBOT }),
      h.accessToken({ account: OWNER, impersonate: ROBOT }),
    ]);
    assert.equal(f.runs().length, 1);
    assert.ok(tokens.every((t) => t === accessTokenFor(1)), 'all three get the one token');
  });

  test('a failed run is not cached', async () => {
    const f = fake({ mode: 'fail' });
    const h = f.helper();
    await expectTokenError(() => h.accessToken({ account: OWNER }));
    f.setControl({ mode: 'ok' });
    const token = await h.accessToken({ account: OWNER });
    assert.ok(token === accessTokenFor(2), 'second call ran gcloud again');
    assert.equal(f.runs().length, 2);
  });

  test('clear() forgets cached tokens', async () => {
    const f = fake();
    const h = f.helper();
    await h.accessToken({ account: OWNER });
    await h.accessToken({ account: OWNER, impersonate: ROBOT });
    h.clear();
    await h.accessToken({ account: OWNER });
    await h.accessToken({ account: OWNER, impersonate: ROBOT });
    assert.equal(f.runs().length, 4);
  });
});

// ---------- accessToken: a fresh token that is already expired ----------

describe('accessToken: an already expired fresh token', { skip: SKIP }, () => {
  test('expiry before now → TokenError, not cached', async () => {
    const f = fake(); // gcloud keeps printing EXPIRY_ISO
    const h = f.helper();
    f.clock.set(EXPIRY_MS + 1000);
    await expectTokenError(() => h.accessToken({ account: OWNER }));
    await expectTokenError(() => h.accessToken({ account: OWNER }));
    assert.equal(f.runs().length, 2, 'the second call ran gcloud again');
  });

  test('expiry exactly now → TokenError', async () => {
    const f = fake();
    const h = f.helper();
    f.clock.set(EXPIRY_MS);
    await expectTokenError(() => h.accessToken({ account: OWNER }));
  });

  test('after an expired fresh token, a good one is returned and cached', async () => {
    const f = fake();
    const h = f.helper();
    f.clock.set(EXPIRY_MS + 1000);
    await expectTokenError(() => h.accessToken({ account: OWNER }));
    f.setControl({ expiry: iso(EXPIRY_MS + HOUR) });
    const token = await h.accessToken({ account: OWNER });
    assert.ok(token === accessTokenFor(2), 'returns the good token');
    await h.accessToken({ account: OWNER });
    assert.equal(f.runs().length, 2);
  });
});

// ---------- idToken ----------

describe('idToken', { skip: SKIP }, () => {
  test('command line: the fixed args, then --account', async () => {
    const f = fake();
    await f.helper().idToken(ID_OPTS);
    assert.deepEqual(f.runs(), [[...ID_ARGS, `--account=${OWNER}`]]);
  });

  test('returns stdout trimmed', async () => {
    const f = fake();
    const token = await f.helper().idToken(ID_OPTS);
    assert.ok(token === idTokenFor(1), 'returns the ID token without the newline');
  });

  test('runs gcloud on every call, never cached', async () => {
    const f = fake();
    const h = f.helper();
    const a = await h.idToken(ID_OPTS);
    const b = await h.idToken(ID_OPTS);
    assert.equal(f.runs().length, 2);
    assert.ok(a !== b, 'two different tokens');
  });

  for (const [name, args] of [
    ['no impersonate', { account: OWNER, audience: AUDIENCE }],
    ['no audience', { account: OWNER, impersonate: ROBOT }],
    ['empty impersonate', { account: OWNER, impersonate: '', audience: AUDIENCE }],
    ['empty audience', { account: OWNER, impersonate: ROBOT, audience: '' }],
    ['no options at all', {}],
    ['impersonate not a string', { account: OWNER, impersonate: 42, audience: AUDIENCE }],
  ]) {
    test(`${name} → TypeError, gcloud not run`, async () => {
      const f = fake();
      const h = f.helper();
      await assert.rejects(async () => h.idToken(args), TypeError);
      assert.equal(f.runs().length, 0);
    });
  }
});

// ---------- errors ----------

describe('errors', { skip: SKIP }, () => {
  test('accessToken: non-zero exit → TokenError naming config-helper and the exit code', async () => {
    const f = fake({ mode: 'fail' });
    await expectTokenError(() => f.helper().accessToken({ account: OWNER }), {
      names: ['config-helper', String(EXIT_CODE)],
    });
  });

  test('idToken: non-zero exit → TokenError naming print-identity-token and the exit code', async () => {
    const f = fake({ mode: 'fail' });
    await expectTokenError(() => f.helper().idToken(ID_OPTS), {
      names: ['print-identity-token', String(EXIT_CODE)],
    });
  });

  test('a failing run carries none of its stderr: not in message, stack, cause or output', async () => {
    const f = fake({ mode: 'fail' });
    const h = f.helper();
    const errors = [];
    const written = await captureOutput(async () => {
      errors.push(await expectTokenError(() => h.accessToken({ account: OWNER })));
      errors.push(await expectTokenError(() => h.idToken(ID_OPTS)));
    });
    for (const err of errors) {
      assert.equal(err.cause, undefined, 'no cause attached');
      assert.ok(!err.message.includes('[redacted]'), 'no quoted stderr, not even redacted');
    }
    assertNoSecrets(written, 'output');
  });

  test('exit message reads "gcloud <subcommand> failed: exit <code>"', async () => {
    const f = fake({ mode: 'fail' });
    const a = await expectTokenError(() => f.helper().accessToken({ account: OWNER }));
    assert.equal(a.message, `gcloud config config-helper failed: exit ${EXIT_CODE}`);
    const b = await expectTokenError(() => f.helper().idToken(ID_OPTS));
    assert.equal(b.message, `gcloud auth print-identity-token failed: exit ${EXIT_CODE}`);
  });

  test('accessToken: stdout not JSON → TokenError', async () => {
    const f = fake({ mode: 'notjson' });
    await expectTokenError(() => f.helper().accessToken({ account: OWNER }));
  });

  test('accessToken: JSON without access_token → TokenError', async () => {
    const f = fake({ mode: 'missing-token' });
    await expectTokenError(() => f.helper().accessToken({ account: OWNER }));
  });

  test('accessToken: JSON without token_expiry → TokenError', async () => {
    const f = fake({ mode: 'missing-expiry' });
    await expectTokenError(() => f.helper().accessToken({ account: OWNER }));
  });

  test('accessToken: empty stdout → TokenError', async () => {
    const f = fake({ mode: 'empty' });
    await expectTokenError(() => f.helper().accessToken({ account: OWNER }));
  });

  test('idToken: empty stdout → TokenError', async () => {
    const f = fake({ mode: 'empty' });
    await expectTokenError(() => f.helper().idToken(ID_OPTS));
  });

  test('idToken: blank stdout → TokenError', async () => {
    const f = fake({ mode: 'blank' });
    await expectTokenError(() => f.helper().idToken(ID_OPTS));
  });

  test('accessToken: timeout → TokenError "stopped by <signal>", no stderr', async (t) => {
    const f = fake({ mode: 'hang' });
    const result = await runToDeadline(t, f, () => f.helper({ timeoutMs: TIMEOUT_MS }).accessToken({ account: OWNER }));
    assert.equal(result.status, 'rejected');
    const err = await expectTokenError(() => Promise.reject(result.reason));
    assert.match(err.message, /^gcloud config config-helper failed: stopped by \S+/);
  });

  test('idToken: timeout → TokenError', async (t) => {
    const f = fake({ mode: 'hang' });
    const result = await runToDeadline(t, f, () => f.helper({ timeoutMs: TIMEOUT_MS }).idToken(ID_OPTS));
    assert.equal(result.status, 'rejected');
    await expectTokenError(() => Promise.reject(result.reason));
  });

  test('gcloud not on PATH → TokenError "could not start (ENOENT)"', async () => {
    const f = fake();
    const env = { ...f.env, PATH: emptyDir };
    const err = await expectTokenError(() =>
      createTokenHelper({ env, now: f.clock.now, timeoutMs: NEVER_MS }).accessToken({ account: OWNER }),
    );
    assert.equal(err.message, 'gcloud config config-helper failed: could not start (ENOENT)');
  });

  test('command that does not exist → TokenError', async () => {
    const f = fake();
    const helper = createTokenHelper({
      command: path.join(root, 'no-such-dir', 'gcloud'),
      env: f.env,
      now: f.clock.now,
      timeoutMs: NEVER_MS,
    });
    await expectTokenError(() => helper.accessToken({ account: OWNER }));
    await expectTokenError(() => helper.idToken(ID_OPTS));
  });
});

// ---------- nothing is written ----------

describe('the helper writes nothing', { skip: SKIP }, () => {
  test('no token in stdout, stderr or console on success', async () => {
    const f = fake();
    const h = f.helper();
    const written = await captureOutput(async () => {
      await h.accessToken({ account: OWNER });
      await h.accessToken({ account: OWNER, impersonate: ROBOT });
      await h.idToken(ID_OPTS);
    });
    assertNoSecrets(written, 'output');
  });

  test('no token or stderr in stdout, stderr or console on failure', async () => {
    const f = fake({ mode: 'fail' });
    const h = f.helper();
    const written = await captureOutput(async () => {
      await h.accessToken({ account: OWNER }).catch(() => {});
      await h.idToken(ID_OPTS).catch(() => {});
    });
    assertNoSecrets(written, 'output');
  });

  test('no token in output for output without a token', async () => {
    const f = fake({ mode: 'notjson' });
    const h = f.helper();
    const written = await captureOutput(async () => {
      await h.accessToken({ account: OWNER }).catch(() => {});
      f.setControl({ mode: 'missing-expiry' });
      await h.accessToken({ account: OWNER }).catch(() => {});
    });
    assertNoSecrets(written, 'output');
  });
});
