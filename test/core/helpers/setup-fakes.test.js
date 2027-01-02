// Tests for the fakes of world(t) in setup-fakes.js (2027-01-02): the fake
// gcloud and the fake node of a world answer in this process, with no child,
// so neither a child's own clock nor a child's deadline decides what setup,
// doctor or rotate see; every launch that is not exactly such a fake goes on,
// unchanged, to the real execFile; and execFile is put back when the test
// ends. The fake node answers `--version` only, on disk as in this process.
// Written from the requirement and the public interface (world(t), deps(),
// runCommand and createTokenHelper of core/gcloud-tokens.js, and
// child_process.execFile), before the helper changed.
//
// Expected values are literals of the fakes' contract: what the gcloud
// script prints for each control, and what the fake node prints. The on-disk
// fakes are also run for real, with no deadline, past world(t), to show that
// the answer in this process says what the script says.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import * as childProcessNs from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import util from 'node:util';
import { runCommand, createTokenHelper } from '../../../core/gcloud-tokens.js';
import { setup } from '../../../core/setup.js';
import { SKIP, OWNER, ROBOT, PROJECT, DAY, world } from './setup-fakes.js';

// A hang-safety bound for each test, never a verdict.
const T = { timeout: 60_000 };

const HOUR = 3_600_000;
const NOISE = 'FAKE-GCLOUD-STDERR WARNING ya29.LEAKED-in-stderr-0123456789\n';
const FAILED = 'STDOUT-OF-A-FAILING-RUN ya29.FAKE-access-token-failed\n';
const UNSET = '(unset)\n';
const UNEXPECTED = 'fake gcloud: unexpected command\n';
const ACCOUNT_ARGS = ['config', 'get-value', 'account'];
const PROJECT_ARGS = ['config', 'get-value', 'project'];
const HELPER_ARGS = ['config', 'config-helper', '--format=json', '--force-auth-refresh', `--account=${OWNER}`];
const ROBOT_ARGS = [...HELPER_ARGS, `--impersonate-service-account=${ROBOT}`];
const OTHER_ARGS = ['auth', 'print-identity-token'];
// The access token carries the pid of the process that answered: this one.
const TOKEN = `ya29.FAKE-access-token-${process.pid}-abcdefghijklmnop`;
const ID_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.e30.FAKE-id-sig';

// The execFile of this process, taken before any world(t) wraps it: runs a
// fake on disk for real, past world(t).
const REAL = childProcess.execFile;

// Calls execFile in its callback form and keeps the callback, so that a test
// can see whether the very same arguments reached the real execFile. Some
// failures to start (such as ENOTDIR) the real execFile throws at once
// instead of passing them to the callback: done then holds { thrown }.
function call(execFile, file, ...rest) {
  let callback;
  const done = new Promise((resolve) => {
    callback = (err, stdout, stderr) => resolve({ err, stdout, stderr });
  });
  try {
    const child = execFile(file, ...rest, callback);
    return { child, callback, done };
  } catch (thrown) {
    return { callback, done: Promise.resolve({ thrown }) };
  }
}

// A failure to start, thrown at once or passed to the callback.
const startFailure = (r) => r.thrown ?? r.err;

// Runs a file for real with no deadline (no timeout option), past world(t).
const runReal = (file, args, options) => call(REAL, file, args, options).done;

// What a run gave, in the parts execFile's callback shows.
const shown = ({ err, stdout, stderr }) => ({
  code: err ? err.code : 0,
  killed: err ? err.killed : false,
  signal: err ? err.signal : null,
  cmd: err ? err.cmd : undefined,
  message: err ? err.message : undefined,
  stdout,
  stderr,
});

// world(t) over a recorder: every launch that world(t) does not answer itself
// reaches the recorder with the arguments world(t) was given, and goes on to
// the execFile below.
function recordedWorld(t) {
  const below = childProcess.execFile;
  const belowCustom = below[util.promisify.custom];
  const launches = [];
  function recorder(...args) {
    launches.push(args);
    return Reflect.apply(below, this, args);
  }
  recorder[util.promisify.custom] = function (...args) {
    launches.push(args);
    return Reflect.apply(belowCustom, this, args);
  };
  childProcess.execFile = recorder;
  syncBuiltinESMExports();
  try {
    return { w: world(t), launches };
  } finally {
    // Registered after the hooks of world(t), so it runs after them:
    // node:test runs a test's after hooks in the order they were registered.
    t.after(() => {
      childProcess.execFile = below;
      syncBuiltinESMExports();
    });
  }
}

// The one launch that reached the real execFile carried the caller's own
// file, args, options and callback.
function assertPassedOn(launches, file, args, options, callback) {
  assert.equal(launches.length, 1, `one launch reached the real execFile, got ${launches.length}`);
  const [launch] = launches;
  assert.equal(launch.length, 4);
  assert.equal(launch[0], file);
  assert.equal(launch[1], args, 'the same args array');
  assert.equal(launch[2], options, 'the same options object');
  assert.equal(launch[3], callback, 'the same callback');
}

const readLines = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];

// ------------------------------------------------------------ the fake gcloud

describe('world(t): the fake gcloud answers in this process, as its script does', { skip: SKIP }, () => {
  const CASES = [
    ['config get-value account, signed in', {}, ACCOUNT_ARGS, 0, `${OWNER}\n`, NOISE],
    ['config get-value account, signed out', { account: '' }, ACCOUNT_ARGS, 0, '', NOISE + UNSET],
    ['config get-value project, set', {}, PROJECT_ARGS, 0, `${PROJECT}\n`, NOISE],
    ['config get-value project, unset', { project: '' }, PROJECT_ARGS, 0, '', NOISE + UNSET],
    ['config get-value project, projectExit', { projectExit: true }, PROJECT_ARGS, 1, FAILED, NOISE],
    ['config config-helper, helper: fail', { helper: 'fail' }, HELPER_ARGS, 1, FAILED, NOISE],
    ['config config-helper with a robot, helper: fail', { helper: 'fail' }, ROBOT_ARGS, 1, FAILED, NOISE],
    ['config config-helper with a robot, impersonate: fail', { impersonate: 'fail' }, ROBOT_ARGS, 1, FAILED, NOISE],
    ['an unexpected command', {}, OTHER_ARGS, 3, '', NOISE + UNEXPECTED],
  ];
  for (const [what, control, args, code, stdout, stderr] of CASES) {
    test(`${what}: exit ${code}, its stdout and stderr, one log line, the same as the script, and no launch`, T, async (t) => {
      const { w, launches } = recordedWorld(t);
      w.setGcloud(control);
      const file = path.join(w.bin, 'gcloud');
      const here = await call(childProcess.execFile, file, args, { env: w.env }).done;
      assert.equal(here.stdout, stdout);
      assert.equal(here.stderr, stderr);
      if (code === 0) {
        assert.equal(here.err, null);
      } else {
        assert.ok(here.err instanceof Error, `an Error, got ${here.err}`);
        assert.equal(here.err.code, code);
        assert.equal(here.err.killed, false);
        assert.equal(here.err.signal, null);
      }
      assert.deepEqual(w.gcloudRuns(), [args], 'one JSON argv line in FAKE_GCLOUD_LOG');

      // The script itself, run for real with its own log: the same answer.
      const realLog = path.join(w.s.dir, 'real-runs.log');
      const real = await runReal(file, args, { env: { ...w.env, FAKE_GCLOUD_LOG: realLog } });
      assert.deepEqual(shown(here), shown(real));
      assert.deepEqual(readLines(realLog), [args]);

      // The real run above went past the recorder too.
      assert.deepEqual(launches, [], 'answered in this process: nothing reached the real execFile');
    });
  }

  for (const [what, control, args] of [
    ['config config-helper', {}, HELPER_ARGS],
    ['config config-helper with a robot', {}, ROBOT_ARGS],
    ['config config-helper without a robot, impersonate: fail', { impersonate: 'fail' }, HELPER_ARGS],
  ]) {
    test(`${what}: exit 0 and a credential made in this process, expiring 1 h after this process's Date.now()`, T, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-02T03:04:05.678Z') });
      const { w, launches } = recordedWorld(t);
      w.setGcloud(control);
      const here = await call(childProcess.execFile, path.join(w.bin, 'gcloud'), args, { env: w.env }).done;
      assert.equal(here.err, null);
      assert.equal(here.stderr, NOISE);
      const credential = {
        configuration: { active_configuration: 'default' },
        credential: { access_token: TOKEN, id_token: ID_TOKEN, token_expiry: '2027-01-02T04:04:05.678Z' },
      };
      assert.equal(here.stdout, `${JSON.stringify(credential)}\n`);
      assert.deepEqual(w.gcloudRuns(), [args]);
      assert.deepEqual(launches, [], 'answered in this process');
    });
  }

  for (const [what, shift] of [
    ['+400 days', 400 * DAY],
    ['-400 days', -400 * DAY],
  ]) {
    test(`Date moved ${what}: runCommand and createTokenHelper get a token of this process that expires 1 h after the moved clock`, T, async (t) => {
      const at = Date.now() + shift;
      t.mock.timers.enable({ apis: ['Date'], now: at });
      const w = world(t);
      const file = path.join(w.bin, 'gcloud');
      const out = await runCommand(file, HELPER_ARGS, { env: w.env }).catch((err) => err);
      assert.equal(typeof out, 'string', `runCommand answered: ${out}`);
      assert.equal(JSON.parse(out).credential.token_expiry, new Date(at + HOUR).toISOString());
      const tokens = createTokenHelper({ command: file, env: w.env });
      assert.equal(await tokens.accessToken({ account: OWNER }).catch((err) => err), TOKEN);
    });
  }

  test('Date moved +400 days: setup with deps() is ok, as its token is not expired on the moved clock', T, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 400 * DAY });
    const w = world(t);
    const r = await setup({ harness: 'codex', ...w.deps() });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
  });

  test('a 1 ms deadline decides nothing: a run still answers, and a failing one still says exit', T, async (t) => {
    const w = world(t);
    const file = path.join(w.bin, 'gcloud');
    assert.equal(await runCommand(file, ACCOUNT_ARGS, { env: w.env, timeoutMs: 1 }).catch((err) => err), `${OWNER}\n`);
    w.setGcloud({ helper: 'fail' });
    const e = await runCommand(file, HELPER_ARGS, { env: w.env, timeoutMs: 1 }).then(() => null, (err) => err);
    assert.equal(e?.name, 'TokenError', `a TokenError, got ${e}`);
    assert.equal(e.reason, 'exit');
    assert.equal(e.message, 'exit 1');
  });

  test("a failing run reaches runCommand and createTokenHelper as reason exit with the script's exit code", T, async (t) => {
    const w = world(t);
    const file = path.join(w.bin, 'gcloud');
    for (const [control, args, message] of [
      [{ projectExit: true }, PROJECT_ARGS, 'exit 1'],
      [{ helper: 'fail' }, HELPER_ARGS, 'exit 1'],
      [{}, OTHER_ARGS, 'exit 3'],
    ]) {
      w.setGcloud(control);
      const e = await runCommand(file, args, { env: w.env }).then(() => null, (err) => err);
      assert.equal(e?.name, 'TokenError', `${args.join(' ')}: a TokenError, got ${e}`);
      assert.equal(e.reason, 'exit', args.join(' '));
      assert.equal(e.message, message, args.join(' '));
    }
    w.setGcloud({ impersonate: 'fail' });
    const tokens = createTokenHelper({ command: file, env: w.env });
    const e = await tokens.accessToken({ account: OWNER, impersonate: ROBOT }).then(() => null, (err) => err);
    assert.equal(e?.reason, 'exit', `reason exit, got ${e}`);
    assert.equal(e.message, 'gcloud config config-helper failed: exit 1');
  });

  test('util.promisify(execFile) gets the same answer in this process: stdout and stderr, or the error carrying them', T, async (t) => {
    const { w, launches } = recordedWorld(t);
    const file = path.join(w.bin, 'gcloud');
    const run = util.promisify(childProcess.execFile);
    const ok = run(file, ACCOUNT_ARGS, { env: w.env });
    assert.equal(typeof ok.child?.once, 'function', "the promise carries its child, as execFile's own does");
    assert.deepEqual(await ok, { stdout: `${OWNER}\n`, stderr: NOISE });
    w.setGcloud({ helper: 'fail' });
    const err = await run(file, HELPER_ARGS, { env: w.env }).then(() => null, (e) => e);
    assert.ok(err instanceof Error, `an Error, got ${err}`);
    assert.equal(err.code, 1);
    assert.equal(err.killed, false);
    assert.equal(err.signal, null);
    assert.equal(err.stdout, FAILED);
    assert.equal(err.stderr, NOISE);
    assert.deepEqual(w.gcloudRuns(), [ACCOUNT_ARGS, HELPER_ARGS]);
    assert.deepEqual(launches, [], 'answered in this process');
  });

  test('execFile gives back what a caller can watch as a child: exit, then the callback, then close, as a real run does', T, async (t) => {
    const { w, launches } = recordedWorld(t);
    w.setGcloud({ helper: 'fail' });
    const file = path.join(w.bin, 'gcloud');
    const watch = async (execFile, env) => {
      const events = [];
      const child = execFile(file, HELPER_ARGS, { env }, (err) => events.push(['callback', err?.code]));
      child.once('exit', (code, signal) => events.push(['exit', code, signal]));
      await new Promise((resolve) => {
        child.once('close', (code, signal) => {
          events.push(['close', code, signal]);
          resolve();
        });
      });
      return events;
    };
    const here = await watch(childProcess.execFile, w.env);
    assert.deepEqual(launches, [], 'answered in this process');
    const real = await watch(REAL, { ...w.env, FAKE_GCLOUD_LOG: path.join(w.s.dir, 'real-runs.log') });
    assert.deepEqual(here, [['exit', 1, null], ['callback', 1], ['close', 1, null]]);
    assert.deepEqual(here, real);
  });

  // Each change makes the launch something other than exactly the fake of
  // this world: world(t) passes it on, with the caller's own arguments, and
  // the real launch gives its real outcome.
  const PASSED_ON = [
    ['the script deleted', (w, file) => fs.rmSync(file), {}, (r) => assert.equal(r.err?.code, 'ENOENT')],
    ['the script not executable', (w, file) => fs.chmodSync(file, 0o644), {}, (r) => assert.equal(r.err?.code, 'EACCES')],
    [
      'the script a folder',
      (w, file) => {
        fs.rmSync(file);
        fs.mkdirSync(file);
      },
      {},
      (r) => assert.equal(r.err?.code, 'EACCES'),
    ],
    [
      'the script rewritten',
      (w, file) => fs.writeFileSync(file, '#!/bin/sh\necho "rewritten $$"\n'),
      {},
      (r, w) => {
        assert.equal(r.err, null);
        assert.match(r.stdout, /^rewritten \d+\n$/);
        assert.notEqual(r.stdout, `rewritten ${process.pid}\n`, 'a shell of its own ran it');
        assert.deepEqual(w.gcloudRuns(), []);
      },
    ],
    ['a trailing separator', () => {}, { suffix: path.sep }, (r) => assert.equal(startFailure(r)?.code, 'ENOTDIR')],
    [
      'a relative path',
      () => {},
      { relative: true },
      (r, w) => {
        assert.equal(r.err, null);
        assert.equal(r.stdout, `${OWNER}\n`);
        assert.deepEqual(w.gcloudRuns(), [ACCOUNT_ARGS]);
      },
    ],
    ['a bare name found on PATH', () => {}, { bare: true }, (r) => assert.equal(r.stdout, `${OWNER}\n`)],
    ['a cwd that does not exist', () => {}, { options: (w) => ({ env: w.env, cwd: path.join(w.s.dir, 'no-such-folder') }) }, (r) => assert.equal(r.err?.code, 'ENOENT')],
    [
      'a cwd that is a file',
      () => {},
      { options: (w) => ({ env: w.env, cwd: path.join(w.bin, 'gcloud') }) },
      (r) => assert.equal(startFailure(r)?.code, 'ENOTDIR'),
    ],
    ['shell: true', () => {}, { options: (w) => ({ env: w.env, shell: true }) }, (r) => assert.equal(r.stdout, `${OWNER}\n`)],
    [
      'env without FAKE_GCLOUD_LOG',
      () => {},
      { options: (w) => ({ env: { PATH: w.env.PATH, FAKE_GCLOUD_CONTROL: w.env.FAKE_GCLOUD_CONTROL } }) },
      (r, w) => {
        assert.equal(r.err?.code, 1, 'the script itself cannot write its log');
        assert.equal(r.stdout, '');
        assert.deepEqual(w.gcloudRuns(), []);
      },
    ],
    [
      'env without FAKE_GCLOUD_CONTROL',
      () => {},
      { options: (w) => ({ env: { PATH: w.env.PATH, FAKE_GCLOUD_LOG: w.env.FAKE_GCLOUD_LOG } }) },
      (r, w) => {
        assert.equal(r.err?.code, 1, 'the script itself cannot read its control');
        assert.deepEqual(w.gcloudRuns(), [ACCOUNT_ARGS], 'the script logged the run before it failed');
      },
    ],
    ['no env', () => {}, { options: () => ({}) }, (r) => assert.equal(r.err?.code, 1)],
    [
      'an option world(t) does not know (maxBuffer)',
      () => {},
      { options: (w) => ({ env: w.env, maxBuffer: 1 }) },
      (r) => assert.equal(r.err?.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'),
    ],
    [
      'encoding buffer',
      () => {},
      { options: (w) => ({ env: w.env, encoding: 'buffer' }) },
      (r) => {
        assert.ok(Buffer.isBuffer(r.stdout), 'stdout is a Buffer, as the real execFile gives');
        assert.equal(r.stdout.toString(), `${OWNER}\n`);
      },
    ],
  ];
  for (const [what, change, how, check] of PASSED_ON) {
    test(`${what}: passed on, unchanged, to the real launch`, T, async (t) => {
      const { w, launches } = recordedWorld(t);
      const fake = path.join(w.bin, 'gcloud');
      change(w, fake);
      let file = fake + (how.suffix ?? '');
      if (how.relative) file = path.relative(process.cwd(), fake);
      if (how.bare) file = 'gcloud';
      const args = [...ACCOUNT_ARGS];
      const options = how.options ? how.options(w) : { env: w.env };
      const c = call(childProcess.execFile, file, args, options);
      const r = await c.done;
      assertPassedOn(launches, file, args, options, c.callback);
      check(r, w);
    });
  }

  test('options that are not an object: passed on, and the real execFile refuses them', T, (t) => {
    const { w, launches } = recordedWorld(t);
    const file = path.join(w.bin, 'gcloud');
    const args = [...ACCOUNT_ARGS];
    const callback = () => assert.fail('no callback for a refused call');
    assert.throws(() => childProcess.execFile(file, args, 'not options', callback), { code: 'ERR_INVALID_ARG_TYPE' });
    assertPassedOn(launches, file, args, 'not options', callback);
    assert.deepEqual(w.gcloudRuns(), []);
  });

  test('args left out (options in their place): passed on, and the script runs with no arguments', T, async (t) => {
    const { w, launches } = recordedWorld(t);
    const file = path.join(w.bin, 'gcloud');
    const options = { env: w.env };
    const c = call(childProcess.execFile, file, options);
    const r = await c.done;
    assert.equal(launches.length, 1);
    assert.equal(launches[0].length, 3);
    assert.equal(launches[0][0], file);
    assert.equal(launches[0][1], options);
    assert.equal(launches[0][2], c.callback);
    assert.equal(r.err?.code, 3);
    assert.deepEqual(w.gcloudRuns(), [[]]);
  });
});

// ------------------------------------------------------------ the fake node

describe('world(t).fakeNode: a node that answers --version only', { skip: SKIP }, () => {
  test('on disk, run for real with no deadline: --version prints the version; any other arguments print nothing and fail', T, async (t) => {
    const w = world(t);
    const node = path.join(w.fakeNode('node26', 'v26.1.0'), 'node');
    const ok = await runReal(node, ['--version'], { env: { PATH: w.empty } });
    assert.equal(ok.err, null);
    assert.equal(ok.stdout, 'v26.1.0\n');
    for (const args of [['--versioN-typo'], [], ['--version', '--version'], ['-v'], ['--version=1']]) {
      const r = await runReal(node, args, { env: { PATH: w.empty } });
      assert.equal(r.stdout, '', `${JSON.stringify(args)}: nothing on stdout`);
      assert.equal(typeof r.err?.code, 'number', `${JSON.stringify(args)}: an exit code, got ${r.err}`);
      assert.notEqual(r.err.code, 0);
    }
  });

  test('in this process: --version answers with no launch, in each form and with a 1 ms deadline', T, async (t) => {
    const { w, launches } = recordedWorld(t);
    const folder = w.fakeNode('node26', 'v26.1.0');
    const node = path.join(folder, 'node');
    assert.deepEqual(await call(childProcess.execFile, node, ['--version']).done, { err: null, stdout: 'v26.1.0\n', stderr: '' });
    assert.deepEqual(
      await call(childProcess.execFile, node, ['--version'], { env: w.env, timeout: 10_000, killSignal: 'SIGKILL', windowsHide: true }).done,
      { err: null, stdout: 'v26.1.0\n', stderr: '' },
    );
    assert.deepEqual(await util.promisify(childProcess.execFile)(node, ['--version']), { stdout: 'v26.1.0\n', stderr: '' });
    assert.equal(await runCommand(node, ['--version'], { env: w.env, timeoutMs: 1 }).catch((err) => err), 'v26.1.0\n');
    // A relative path resolves against the cwd given, or this process's own.
    assert.equal((await call(childProcess.execFile, `.${path.sep}node`, ['--version'], { cwd: folder }).done).stdout, 'v26.1.0\n');
    assert.equal((await call(childProcess.execFile, path.relative(process.cwd(), node), ['--version'], {}).done).stdout, 'v26.1.0\n');
    assert.deepEqual(launches, [], 'answered in this process');
  });

  test('two fake nodes of one world each answer their own version', T, async (t) => {
    const { w, launches } = recordedWorld(t);
    const n24 = path.join(w.fakeNode('node24', 'v24.22.0'), 'node');
    const n26 = path.join(w.fakeNode('node26', 'v26.11.1'), 'node');
    assert.equal(await runCommand(n24, ['--version'], { env: w.env }), 'v24.22.0\n');
    assert.equal(await runCommand(n26, ['--version'], { env: w.env }), 'v26.11.1\n');
    assert.deepEqual(launches, [], 'answered in this process');
  });

  const PASSED_ON = [
    ['--versioN-typo', () => {}, { args: ['--versioN-typo'] }, (r) => {
      assert.equal(r.stdout, '');
      assert.equal(typeof r.err?.code, 'number', `the script refuses, got ${r.err}`);
    }],
    ['a trailing separator', () => {}, { suffix: path.sep }, (r) => assert.equal(startFailure(r)?.code, 'ENOTDIR')],
    ['a cwd that does not exist', () => {}, { options: (w) => ({ cwd: path.join(w.s.dir, 'no-such-folder') }) }, (r) => assert.equal(r.err?.code, 'ENOENT')],
    [
      'a bare node, never looked up in the cwd alone',
      () => {},
      { bare: true, options: (w, folder) => ({ cwd: folder, env: { PATH: w.empty } }) },
      (r) => assert.equal(r.err?.code, 'ENOENT'),
    ],
    ['the script not executable', (node) => fs.chmodSync(node, 0o644), {}, (r) => assert.equal(r.err?.code, 'EACCES')],
    ['the script deleted', (node) => fs.rmSync(node), {}, (r) => assert.equal(r.err?.code, 'ENOENT')],
    [
      'the script rewritten',
      (node) => fs.writeFileSync(node, '#!/bin/sh\necho rewritten\n'),
      {},
      (r) => assert.deepEqual([r.err, r.stdout], [null, 'rewritten\n']),
    ],
    ['shell: true', () => {}, { options: () => ({ shell: true }) }, (r) => assert.deepEqual([r.err, r.stdout], [null, 'v26.1.0\n'])],
  ];
  for (const [what, change, how, check] of PASSED_ON) {
    test(`${what}: passed on, unchanged, to the real launch`, T, async (t) => {
      const { w, launches } = recordedWorld(t);
      const folder = w.fakeNode('node26', 'v26.1.0');
      const node = path.join(folder, 'node');
      change(node);
      const file = how.bare ? 'node' : node + (how.suffix ?? '');
      const args = how.args ? [...how.args] : ['--version'];
      const options = how.options ? how.options(w, folder) : {};
      const c = call(childProcess.execFile, file, args, options);
      const r = await c.done;
      assertPassedOn(launches, file, args, options, c.callback);
      check(r);
    });
  }

  test('the version beside the script changed: passed on, and the script says the new one', T, async (t) => {
    const { w, launches } = recordedWorld(t);
    const folder = w.fakeNode('node26', 'v26.1.0');
    const node = path.join(folder, 'node');
    const beside = fs.readdirSync(folder).filter((name) => name !== 'node');
    assert.equal(beside.length, 1, `one file beside the script holds the version: ${beside}`);
    fs.writeFileSync(path.join(folder, beside[0]), 'v99.0.0\n');
    const args = ['--version'];
    const options = {};
    const c = call(childProcess.execFile, node, args, options);
    const r = await c.done;
    assertPassedOn(launches, node, args, options, c.callback);
    assert.deepEqual([r.err, r.stdout], [null, 'v99.0.0\n']);
  });

  test("options-only util.promisify(execFile)('/bin/pwd', { cwd }) goes on unchanged to the real execFile and resolves", T, async (t) => {
    const { w, launches } = recordedWorld(t);
    w.fakeNode('node26', 'v26.1.0');
    const options = { cwd: w.s.dir };
    const out = await util.promisify(childProcess.execFile)('/bin/pwd', options);
    assert.deepEqual(out, { stdout: `${fs.realpathSync(w.s.dir)}\n`, stderr: '' });
    assert.equal(launches.length, 1);
    assert.equal(launches[0].length, 2);
    assert.equal(launches[0][0], '/bin/pwd');
    assert.equal(launches[0][1], options, 'the same options object, no args put in');
  });
});

// ------------------------------------------------------------ execFile put back

describe('world(t) puts execFile back when its test ends', { skip: SKIP }, () => {
  test('during the test the named export that core imports is the wrapper; after it, execFile and its promisify.custom are the ones from before', T, async (t) => {
    const before = childProcess.execFile;
    const beforeCustom = before[util.promisify.custom];
    await t.test('a test with a world', (st) => {
      world(st);
      assert.notEqual(childProcessNs.execFile, before, 'core sees the wrapper');
      assert.equal(childProcessNs.execFile, childProcess.execFile);
      assert.equal(typeof childProcess.execFile[util.promisify.custom], 'function');
    });
    assert.equal(childProcess.execFile, before);
    assert.equal(childProcessNs.execFile, before);
    assert.equal(childProcess.execFile[util.promisify.custom], beforeCustom);
  });

  test('world(t) twice in one test: one wrapper answers both worlds, and execFile is put back once', T, async (t) => {
    const before = childProcess.execFile;
    await t.test('two worlds', async (st) => {
      const { w: first, launches } = recordedWorld(st);
      const top = childProcess.execFile;
      const second = world(st);
      assert.equal(childProcess.execFile, top, 'no second wrapper');
      for (const w of [first, second]) {
        const r = await call(childProcess.execFile, path.join(w.bin, 'gcloud'), ACCOUNT_ARGS, { env: w.env }).done;
        assert.equal(r.stdout, `${OWNER}\n`);
        assert.deepEqual(w.gcloudRuns(), [ACCOUNT_ARGS]);
      }
      assert.deepEqual(launches, [], 'both answered in this process');
    });
    assert.equal(childProcess.execFile, before);
  });

  test("a world in a subtest: after it, the test's own world still answers; after the test, execFile is put back", T, async (t) => {
    const before = childProcess.execFile;
    await t.test('outer', async (st) => {
      const { w, launches } = recordedWorld(st);
      const top = childProcess.execFile;
      await st.test('inner', (inner) => {
        world(inner);
        assert.notEqual(childProcess.execFile, top);
      });
      assert.equal(childProcess.execFile, top, "the inner test put back the outer test's wrapper");
      const r = await call(childProcess.execFile, path.join(w.bin, 'gcloud'), ACCOUNT_ARGS, { env: w.env }).done;
      assert.equal(r.stdout, `${OWNER}\n`);
      assert.deepEqual(launches, [], 'answered in this process');
    });
    assert.equal(childProcess.execFile, before);
  });

  test('the test body throws after world(t): its after hooks still put execFile back', T, async () => {
    // A failing test would fail this file, so a stand-in for t keeps the
    // hooks, and the test runs them as node:test does after a body that
    // threw: each in the order registered, one after the other.
    const before = childProcess.execFile;
    const beforeCustom = before[util.promisify.custom];
    const hooks = [];
    const t = { after: (fn) => hooks.push(fn) };
    const thrown = new Error('the body failed');
    try {
      assert.throws(() => {
        world(t);
        assert.notEqual(childProcessNs.execFile, before, 'core sees the wrapper');
        throw thrown;
      }, thrown);
    } finally {
      // Also when the check above fails, so that no scratch folder is left.
      for (const hook of hooks) await hook();
    }
    assert.equal(childProcess.execFile, before);
    assert.equal(childProcessNs.execFile, before);
    assert.equal(childProcess.execFile[util.promisify.custom], beforeCustom);
  });

  test('a test that wraps execFile after world(t) and puts its own capture back last: the next world(t) leaves the real execFile', T, async (t) => {
    const before = childProcess.execFile;
    const beforeCustom = before[util.promisify.custom];
    await t.test('wraps after world(t), restores in a later after hook', (st) => {
      world(st);
      const under = childProcess.execFile;
      const stub = st.mock.method(childProcess, 'execFile', (...args) => under(...args));
      syncBuiltinESMExports();
      st.after(() => {
        stub.mock.restore();
        syncBuiltinESMExports();
      });
    });
    await t.test('the next world', async (st) => {
      const w = world(st);
      const r = await call(childProcess.execFile, path.join(w.bin, 'gcloud'), ACCOUNT_ARGS, { env: w.env }).done;
      assert.equal(r.stdout, `${OWNER}\n`);
    });
    assert.equal(childProcess.execFile, before);
    assert.equal(childProcessNs.execFile, before);
    assert.equal(childProcess.execFile[util.promisify.custom], beforeCustom);
  });
});
