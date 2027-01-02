// Tests for launch, runCommand and the failure reasons of createTokenHelper
// (core/gcloud-tokens.js). On Windows the lookup accepts gcloud.cmd, which
// execFile cannot launch directly, and a failure to run the helper must not be
// diagnosed as a login or role problem.
// Written from the public interface, not from the code. Windows is not run
// here: launch is checked as a plan, and a .cmd on 'win32' is
// run against a ComSpec that does not exist, which cannot start.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { launch, runCommand, createTokenHelper, TokenError } from '../../core/gcloud-tokens.js';
import { SKIP, OWNER, world, assertNoSecrets, captureOutput } from './helpers/setup-fakes.js';

const COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
const CMD = 'C:\\Program Files\\gcloud\\bin\\gcloud.cmd';
const ARGS = ['config', 'config-helper', '--format=json', `--account=${OWNER}`];

// The command line cmd.exe gets, by hand from the interface: each part in
// double quotes, the whole in one more pair.
const quoted = (command, args) => `"${[command, ...args].map((a) => `"${a}"`).join(' ')}"`;

async function expectReason(promiseFn, reason) {
  let error;
  try {
    await promiseFn();
  } catch (e) {
    error = e;
  }
  assert.ok(error instanceof TokenError, `a TokenError, got ${error}`);
  assert.equal(error.reason, reason);
  return error;
}

// ---------------------------------------------------------------- launch

describe('launch on win32 with a .cmd or .bat', () => {
  test('runs it through comSpec with /d /s /c, quoted, verbatim', () => {
    const plan = launch(CMD, ARGS, { platform: 'win32', comSpec: COMSPEC });
    assert.equal(plan.file, COMSPEC);
    assert.deepEqual(plan.args, ['/d', '/s', '/c', quoted(CMD, ARGS)]);
    assert.equal(plan.options?.windowsVerbatimArguments, true);
  });

  test('the exact command line for one argument', () => {
    const plan = launch('C:\\g\\gcloud.cmd', ['version'], { platform: 'win32', comSpec: COMSPEC });
    assert.deepEqual(plan.args, ['/d', '/s', '/c', '""C:\\g\\gcloud.cmd" "version""']);
  });

  test('.BAT and .Cmd in any case go the same way', () => {
    for (const command of ['C:\\g\\GCLOUD.BAT', 'C:\\g\\gcloud.Cmd', 'gcloud.bat']) {
      const plan = launch(command, ['version'], { platform: 'win32', comSpec: COMSPEC });
      assert.equal(plan.file, COMSPEC, command);
      assert.deepEqual(plan.args, ['/d', '/s', '/c', quoted(command, ['version'])], command);
      assert.equal(plan.options?.windowsVerbatimArguments, true, command);
    }
  });

  test('without comSpec: the ComSpec of the environment, else cmd.exe', () => {
    const plan = launch(CMD, ['version'], { platform: 'win32' });
    assert.equal(plan.file, process.env.ComSpec ?? 'cmd.exe');
  });

  for (const [what, ch] of [
    ['a double quote', '"'],
    ['a percent sign', '%'],
    ['an exclamation mark', '!'],
    ['a carriage return', '\r'],
    ['a line feed', '\n'],
  ]) {
    test(`an argument with ${what} is refused: TokenError, reason unsafe`, () => {
      assert.throws(
        () => launch(CMD, ['config', `--account=a${ch}b@example.com`], { platform: 'win32', comSpec: COMSPEC }),
        (e) => e instanceof TokenError && e.reason === 'unsafe',
      );
    });

    test(`a command with ${what} is refused: TokenError, reason unsafe`, () => {
      assert.throws(
        () => launch(`C:\\g${ch}x\\gcloud.cmd`, ['version'], { platform: 'win32', comSpec: COMSPEC }),
        (e) => e instanceof TokenError && e.reason === 'unsafe',
      );
    });
  }
});

describe('launch: every other case is unchanged', () => {
  for (const [what, command, platform] of [
    ['a .exe on win32', 'C:\\g\\gcloud.exe', 'win32'],
    ['an extensionless command on win32', 'gcloud', 'win32'],
    ['a .cmd on linux', '/opt/g/gcloud.cmd', 'linux'],
    ['gcloud on darwin', '/opt/homebrew/bin/gcloud', 'darwin'],
  ]) {
    test(what, () => {
      const plan = launch(command, ARGS, { platform, comSpec: COMSPEC });
      assert.equal(plan.file, command);
      assert.deepEqual(plan.args, ARGS);
      assert.notEqual(plan.options?.windowsVerbatimArguments, true);
    });
  }

  test('on darwin a % in an argument is passed as it is (no shell)', () => {
    const plan = launch('/usr/bin/gcloud', ['--account=a%b'], { platform: 'darwin' });
    assert.deepEqual(plan.args, ['--account=a%b']);
  });
});

// ---------------------------------------------------------------- runCommand

describe('runCommand: stdout, or a TokenError with only the reason', { skip: SKIP }, () => {
  test('resolves with stdout', async (t) => {
    const w = world(t);
    const out = await runCommand(path.join(w.bin, 'gcloud'), ['config', 'get-value', 'account'], { env: w.env });
    assert.equal(out.trim(), OWNER);
  });

  test('a non-zero exit: reason exit, and no stdout or stderr in the error', async (t) => {
    const w = world(t);
    w.setGcloud({ helper: 'fail' });
    const e = await expectReason(
      () => runCommand(path.join(w.bin, 'gcloud'), ['config', 'config-helper', '--format=json'], { env: w.env }),
      'exit',
    );
    assert.match(e.message, /exit 1/);
    assertNoSecrets([e.message, e.stack, util.inspect(e, { depth: 10, showHidden: true })].join('\n'), 'error');
  });

  test('a command that does not exist: reason start', async (t) => {
    const w = world(t);
    const e = await expectReason(
      () => runCommand(path.join(w.s.dir, 'no-such', 'gcloud'), ['version'], { env: w.env }),
      'start',
    );
    assert.match(e.message, /could not start/);
  });

  test('a file that is not executable: reason start', async (t) => {
    const w = world(t);
    const file = path.join(w.s.dir, 'gcloud-noexec');
    fs.writeFileSync(file, '#!/bin/sh\necho hi\n');
    fs.chmodSync(file, 0o644);
    await expectReason(() => runCommand(file, ['version'], { env: w.env }), 'start');
  });

  test('win32, a .cmd and an unsafe argument: reason unsafe, and nothing is run', async (t) => {
    const w = world(t);
    const env = { ...w.env, ComSpec: path.join(w.bin, 'gcloud') }; // would run the fake if it ran anything
    await expectReason(
      () => runCommand('C:\\g\\gcloud.cmd', ['--account=a%PATH%b'], { env, platform: 'win32' }),
      'unsafe',
    );
    assert.deepEqual(w.gcloudRuns(), []);
  });

  test('win32, a .cmd, and a ComSpec that does not exist: reason start', async (t) => {
    const w = world(t);
    const env = { ...w.env, ComSpec: path.join(w.s.dir, 'no-such-cmd.exe') };
    await expectReason(() => runCommand('C:\\g\\gcloud.cmd', ['version'], { env, platform: 'win32' }), 'start');
  });
});

// ---------------------------------------------------------------- createTokenHelper keeps the reason

describe('createTokenHelper keeps the reason of a failure', { skip: SKIP }, () => {
  test('gcloud ran and exited non-zero: reason exit', async (t) => {
    const w = world(t);
    w.setGcloud({ helper: 'fail' });
    // A bare name is looked up on PATH and run as a child: with no deadline
    // (timeoutMs 0), so only its exit decides (2027-01-02).
    await expectReason(() => createTokenHelper({ command: 'gcloud', env: w.env, timeoutMs: 0 }).accessToken({ account: OWNER }), 'exit');
  });

  test('gcloud not on PATH: reason start', async (t) => {
    const w = world(t);
    await expectReason(
      () => createTokenHelper({ command: 'gcloud', env: { ...w.env, PATH: w.empty } }).accessToken({ account: OWNER }),
      'start',
    );
  });

  test('win32 with a .cmd through a ComSpec that does not exist: reason start, nothing of gcloud printed', async (t) => {
    const w = world(t);
    const env = { ...w.env, ComSpec: path.join(w.s.dir, 'no-such-cmd.exe') };
    const x = await captureOutput(() =>
      createTokenHelper({ command: 'C:\\g\\gcloud.cmd', env, platform: 'win32' }).accessToken({ account: OWNER }),
    );
    assert.ok(x.error instanceof TokenError, `a TokenError, got ${x.error}`);
    assert.equal(x.error.reason, 'start');
    assertNoSecrets(x.written, 'output');
  });

  test('a non-executable gcloud path: reason start', async (t) => {
    const w = world(t);
    const file = path.join(w.s.dir, 'gcloud-noexec');
    fs.writeFileSync(file, '#!/bin/sh\necho hi\n');
    fs.chmodSync(file, 0o644);
    await expectReason(() => createTokenHelper({ command: file, env: w.env }).accessToken({ account: OWNER }), 'start');
  });
});
