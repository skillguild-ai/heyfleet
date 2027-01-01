// Tests of guardPrograms in copilot-helpers.js on Windows (2027-01-01).
//
// On Windows the product makes its files owner-only with Windows' icacls,
// started by its full path through execFileSync(icaclsPath(), ...) in
// core/identity.js. So a guard for win32 answers exactly that call: it starts
// no program, does not throw, and lists the call in guard.icaclsRuns, not in
// guard.runs, so the "no program started" checks stay strict. Every other
// program, icaclsPath() through every other start function, and icacls on
// macOS and Linux are still refused.
//
// Written by another author than the code, from the requirement and the
// public interface: guardPrograms({ platform }) installs a guard for that
// platform and gives { runs, answer, icaclsRuns }: runs holds
// [function name, program, arguments, options] per refused start (arguments
// [] when not an array), icaclsRuns [program, arguments] per answered icacls
// run. `answer` stays null here. Each test installs its own guard with a
// given platform, so these tests mean the same on macOS, Linux and Windows.
// Every call here goes to the guard. The icacls target does not exist, so a
// guard that ran the real icacls would throw, and the answered call would fail
// its doesNotThrow, on Windows too.
// Not tested here: another letter case of the icacls path (left to the
// implementer), what the answered call returns, and fork.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { guardPrograms } from './copilot-helpers.js';
import { icaclsPath } from '../../../core/identity.js';

// The two runs of core/identity.js ownerOnly, on a file that is not there.
const TARGET = 'C:\\nowhere\\heyfleet-guard-test\\identity.json';
const RESET = [TARGET, '/reset'];
const GRANT = [TARGET, '/inheritance:r', '/grant:r', 'someone:F'];
const OPTIONS = { stdio: 'ignore', windowsHide: true };

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const refusalPattern = (name, program) => new RegExp(`^the tests start no program: ${escape(name)} ${escape(program)}`);
const refusal = (name, program) => ({ message: refusalPattern(name, program) });

// Both lists of the guard, emptied: what was refused and what was answered
// since the last take.
const take = (guard) => ({ refused: guard.runs.splice(0), icacls: guard.icaclsRuns.splice(0) });

// SystemRoot in this process's environment for one test, under one spelling;
// every spelling is put back as it was when the test ends (deleted when it was
// not set).
function holdSystemRoot(t, value) {
  const saved = Object.entries(process.env).filter(([name]) => /^systemroot$/i.test(name));
  for (const [name] of saved) delete process.env[name];
  process.env.SystemRoot = value;
  t.after(() => {
    for (const name of Object.keys(process.env)) if (/^systemroot$/i.test(name)) delete process.env[name];
    for (const [name, v] of saved) process.env[name] = v;
  });
}

// Calls start(callback), as exec and execFile are called; gives the callback
// too, since the guard lists it among the arguments. The guard may throw at
// once or give the callback an error; either is a refusal. The caller reads
// the lists right after this returns, before any wait, so a guard that let the
// call through fails on that assertion instead of leaving a callback pending.
function startWithCallback(start) {
  let settle;
  const called = new Promise((resolve) => { settle = resolve; });
  const callback = (error) => settle(error ?? null);
  try {
    start(callback);
    return { thrown: null, called, callback };
  } catch (error) {
    return { thrown: error, called: null, callback };
  }
}

// ---- win32: the one icacls call the product makes is answered ----

test('R1: on win32 execFileSync(icaclsPath()) is answered without a start and listed in icaclsRuns, not in runs', () => {
  const guard = guardPrograms({ platform: 'win32' });
  const icacls = icaclsPath();
  assert.match(icacls, /^[A-Za-z]:\\.+\\System32\\icacls\.exe$/, 'set-up: icaclsPath() is a full path');
  assert.doesNotThrow(() => childProcess.execFileSync(icacls, RESET, OPTIONS), 'the /reset run');
  assert.doesNotThrow(() => childProcess.execFileSync(icacls, GRANT, OPTIONS), 'the /grant:r run');
  assert.deepEqual(take(guard), { refused: [], icacls: [[icacls, RESET], [icacls, GRANT]] });
});

test('R2: on win32 execFileSync still refuses every program that is not icaclsPath()', () => {
  const guard = guardPrograms({ platform: 'win32' });
  const others = [
    ['the bare name', 'icacls', RESET],
    ['the bare name with .exe', 'icacls.exe', RESET],
    ['a planted copy in another folder', 'C:\\tmp\\icacls.exe', RESET],
    ['a planted copy under another System32 folder', 'C:\\tmp\\System32\\icacls.exe', RESET],
    ['gcloud', 'gcloud', ['--version']],
    ['node', process.execPath, ['--version']],
  ];
  for (const [what, program, args] of others) {
    assert.throws(() => childProcess.execFileSync(program, args, OPTIONS), refusal('execFileSync', program), what);
    assert.deepEqual(take(guard), { refused: [['execFileSync', program, args, OPTIONS]], icacls: [] }, what);
  }
});

test('R3: on win32 icaclsPath() is still refused by spawn, spawnSync and execSync', () => {
  const guard = guardPrograms({ platform: 'win32' });
  const icacls = icaclsPath();
  const starts = [
    ['spawn', () => childProcess.spawn(icacls, RESET, OPTIONS), [RESET, OPTIONS]],
    ['spawnSync', () => childProcess.spawnSync(icacls, RESET, OPTIONS), [RESET, OPTIONS]],
    ['execSync', () => childProcess.execSync(icacls), [[], undefined]],
  ];
  for (const [name, start, [args, options]] of starts) {
    assert.throws(start, refusal(name, icacls), name);
    assert.deepEqual(take(guard), { refused: [[name, icacls, args, options]], icacls: [] }, name);
  }
});

test('R3: on win32 icaclsPath() is still refused by exec and execFile in their callback form', async () => {
  const guard = guardPrograms({ platform: 'win32' });
  const icacls = icaclsPath();

  // exec(command, callback): the callback is not an array, so it is listed as [].
  const exec = startWithCallback((callback) => childProcess.exec(icacls, callback));
  assert.deepEqual(take(guard), { refused: [['exec', icacls, [], undefined]], icacls: [] }, 'exec: listed at the call');
  const execError = exec.thrown ?? (await exec.called);
  assert.match(String(execError?.message), refusalPattern('exec', icacls), 'exec: thrown, or given to the callback');

  // execFile(file, args, callback): the callback comes in the place of the options.
  const execFile = startWithCallback((callback) => childProcess.execFile(icacls, RESET, callback));
  assert.deepEqual(take(guard), { refused: [['execFile', icacls, RESET, execFile.callback]], icacls: [] }, 'execFile: listed at the call');
  const execFileError = execFile.thrown ?? (await execFile.called);
  assert.match(String(execFileError?.message), refusalPattern('execFile', icacls), 'execFile: thrown, or given to the callback');
});

test('R3: on win32 icaclsPath() is still refused by util.promisify(execFile): it rejects', async () => {
  const guard = guardPrograms({ platform: 'win32' });
  assert.equal(guard.answer, null, 'set-up: no answer for execFile');
  const icacls = icaclsPath();
  const execFileAsync = promisify(childProcess.execFile);
  await assert.rejects(async () => execFileAsync(icacls, RESET, OPTIONS), refusal('execFile', icacls));
  assert.deepEqual(take(guard), { refused: [['execFile', icacls, RESET, OPTIONS]], icacls: [] });
});

// ---- macOS and Linux: nothing is loosened ----

for (const platform of ['darwin', 'linux']) {
  test(`R4: on ${platform} execFileSync(icaclsPath()) is still refused and listed in runs, not in icaclsRuns`, () => {
    const guard = guardPrograms({ platform });
    const icacls = icaclsPath();
    assert.throws(() => childProcess.execFileSync(icacls, RESET, OPTIONS), refusal('execFileSync', icacls));
    assert.deepEqual(take(guard), { refused: [['execFileSync', icacls, RESET, OPTIONS]], icacls: [] });
  });
}

// ---- the accepted program is icaclsPath() at the time of the call ----

test('R5: on win32 the answered icacls follows SystemRoot at the time of the call', (t) => {
  // The guard is installed first, so it cannot have read SystemRoot's new value at its start.
  const guard = guardPrograms({ platform: 'win32' });
  holdSystemRoot(t, 'D:\\Win');
  assert.equal(icaclsPath(), 'D:\\Win\\System32\\icacls.exe', 'set-up: icaclsPath() follows SystemRoot');

  assert.doesNotThrow(() => childProcess.execFileSync(icaclsPath(), RESET, OPTIONS), 'D:\\Win\\System32\\icacls.exe');
  assert.deepEqual(take(guard), { refused: [], icacls: [['D:\\Win\\System32\\icacls.exe', RESET]] }, 'answered');

  const usual = 'C:\\Windows\\System32\\icacls.exe';
  assert.throws(() => childProcess.execFileSync(usual, RESET, OPTIONS), refusal('execFileSync', usual), usual);
  assert.deepEqual(take(guard), { refused: [['execFileSync', usual, RESET, OPTIONS]], icacls: [] }, 'refused');
});

// ---- a named import of execFileSync is guarded the same way ----

test('R6 (R1 by a named import): on win32 the named execFileSync answers icaclsPath()', () => {
  const guard = guardPrograms({ platform: 'win32' });
  const icacls = icaclsPath();
  assert.doesNotThrow(() => execFileSync(icacls, RESET, OPTIONS));
  assert.deepEqual(take(guard), { refused: [], icacls: [[icacls, RESET]] });
});

for (const platform of ['darwin', 'linux']) {
  test(`R6 (R4 by a named import): on ${platform} the named execFileSync still refuses icaclsPath()`, () => {
    const guard = guardPrograms({ platform });
    const icacls = icaclsPath();
    assert.throws(() => execFileSync(icacls, RESET, OPTIONS), refusal('execFileSync', icacls));
    assert.deepEqual(take(guard), { refused: [['execFileSync', icacls, RESET, OPTIONS]], icacls: [] });
  });
}
