// Tests of the spawn guard in server-helpers.js on Windows (2027-01-01).
//
// On Windows the product makes its files owner-only with Windows' icacls,
// started by its full path through execFileSync(icaclsPath(), ...) in
// core/identity.js. So on win32 the guard answers exactly that call: it starts
// no program, does not throw, and lists the call in icaclsRuns, not in
// spawnAttempts, so the "no program started" checks stay strict. Every other
// program, icaclsPath() through every other start function, and icacls on
// macOS and Linux are still refused.
//
// Written by another author than the code, from the requirement and the
// public interface: spawnAttempts ([function name, program] per refused
// start), icaclsRuns ([program, arguments] per answered icacls run) and
// spawnGuard.platform, which the guard reads at each call. The platform is
// set through spawnGuard, so these tests mean the same on macOS, Linux and
// Windows. Every call here goes to the guard. The icacls target does not
// exist, so a guard that ran the real icacls would throw, and the answered
// call would fail its doesNotThrow, on Windows too.
// Not tested here: another letter case of the icacls path (left to the
// implementer), what the answered call returns, and fork.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { spawnAttempts, icaclsRuns, spawnGuard } from './server-helpers.js';
import { icaclsPath } from '../../../core/identity.js';

// The two runs of core/identity.js ownerOnly, on a file that is not there.
const TARGET = 'C:\\nowhere\\heyfleet-guard-test\\identity.json';
const RESET = [TARGET, '/reset'];
const GRANT = [TARGET, '/inheritance:r', '/grant:r', 'someone:F'];
const OPTIONS = { stdio: 'ignore', windowsHide: true };

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const refusalPattern = (name, program) => new RegExp(`^the tests start no program: ${escape(name)} ${escape(program)}`);
const refusal = (name, program) => ({ message: refusalPattern(name, program) });

// Both lists, emptied: what was refused and what was answered since the last take.
const take = () => ({ refused: spawnAttempts.splice(0), icacls: icaclsRuns.splice(0) });

// The guard sees `platform` for one test; both lists start and end empty.
function onPlatform(t, platform) {
  const before = spawnGuard.platform;
  spawnGuard.platform = platform;
  take();
  t.after(() => {
    spawnGuard.platform = before;
    take();
  });
}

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

// Calls start(callback), as exec and execFile are called. The guard may throw
// at once or give the callback an error; either is a refusal. The caller reads
// the lists right after this returns, before any wait, so a guard that let the
// call through fails on that assertion instead of leaving a callback pending.
function startWithCallback(start) {
  let settle;
  const called = new Promise((resolve) => { settle = resolve; });
  try {
    start((error) => settle(error ?? null));
    return { thrown: null, called };
  } catch (error) {
    return { thrown: error, called: null };
  }
}

// ---- win32: the one icacls call the product makes is answered ----

test('R1: on win32 execFileSync(icaclsPath()) is answered without a start and listed in icaclsRuns, not in spawnAttempts', (t) => {
  onPlatform(t, 'win32');
  const icacls = icaclsPath();
  assert.match(icacls, /^[A-Za-z]:\\.+\\System32\\icacls\.exe$/, 'set-up: icaclsPath() is a full path');
  assert.doesNotThrow(() => childProcess.execFileSync(icacls, RESET, OPTIONS), 'the /reset run');
  assert.doesNotThrow(() => childProcess.execFileSync(icacls, GRANT, OPTIONS), 'the /grant:r run');
  assert.deepEqual(take(), { refused: [], icacls: [[icacls, RESET], [icacls, GRANT]] });
});

test('R2: on win32 execFileSync still refuses every program that is not icaclsPath()', (t) => {
  onPlatform(t, 'win32');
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
    assert.deepEqual(take(), { refused: [['execFileSync', program]], icacls: [] }, what);
  }
});

test('R3: on win32 icaclsPath() is still refused by spawn, spawnSync and execSync', (t) => {
  onPlatform(t, 'win32');
  const icacls = icaclsPath();
  const starts = [
    ['spawn', () => childProcess.spawn(icacls, RESET, OPTIONS)],
    ['spawnSync', () => childProcess.spawnSync(icacls, RESET, OPTIONS)],
    ['execSync', () => childProcess.execSync(icacls)],
  ];
  for (const [name, start] of starts) {
    assert.throws(start, refusal(name, icacls), name);
    assert.deepEqual(take(), { refused: [[name, icacls]], icacls: [] }, name);
  }
});

test('R3: on win32 icaclsPath() is still refused by exec and execFile in their callback form', async (t) => {
  onPlatform(t, 'win32');
  const icacls = icaclsPath();
  const starts = [
    ['exec', (callback) => childProcess.exec(icacls, callback)],
    ['execFile', (callback) => childProcess.execFile(icacls, RESET, callback)],
  ];
  for (const [name, start] of starts) {
    const { thrown, called } = startWithCallback(start);
    assert.deepEqual(take(), { refused: [[name, icacls]], icacls: [] }, `${name}: listed at the call`);
    const error = thrown ?? (await called);
    assert.match(String(error?.message), refusalPattern(name, icacls), `${name}: thrown, or given to the callback`);
  }
});

test('R3: on win32 icaclsPath() is still refused by util.promisify(execFile): it rejects', async (t) => {
  onPlatform(t, 'win32');
  const icacls = icaclsPath();
  const execFileAsync = promisify(childProcess.execFile);
  await assert.rejects(async () => execFileAsync(icacls, RESET, OPTIONS), refusal('execFile', icacls));
  assert.deepEqual(take(), { refused: [['execFile', icacls]], icacls: [] });
});

// ---- macOS and Linux: nothing is loosened ----

for (const platform of ['darwin', 'linux']) {
  test(`R4: on ${platform} execFileSync(icaclsPath()) is still refused and listed in spawnAttempts, not in icaclsRuns`, (t) => {
    onPlatform(t, platform);
    const icacls = icaclsPath();
    assert.throws(() => childProcess.execFileSync(icacls, RESET, OPTIONS), refusal('execFileSync', icacls));
    assert.deepEqual(take(), { refused: [['execFileSync', icacls]], icacls: [] });
  });
}

// ---- the accepted program is icaclsPath() at the time of the call ----

test('R5: on win32 the answered icacls follows SystemRoot at the time of the call', (t) => {
  onPlatform(t, 'win32');
  holdSystemRoot(t, 'D:\\Win');
  assert.equal(icaclsPath(), 'D:\\Win\\System32\\icacls.exe', 'set-up: icaclsPath() follows SystemRoot');

  assert.doesNotThrow(() => childProcess.execFileSync(icaclsPath(), RESET, OPTIONS), 'D:\\Win\\System32\\icacls.exe');
  assert.deepEqual(take(), { refused: [], icacls: [['D:\\Win\\System32\\icacls.exe', RESET]] }, 'answered');

  const usual = 'C:\\Windows\\System32\\icacls.exe';
  assert.throws(() => childProcess.execFileSync(usual, RESET, OPTIONS), refusal('execFileSync', usual), usual);
  assert.deepEqual(take(), { refused: [['execFileSync', usual]], icacls: [] }, 'refused');
});

// ---- a named import of execFileSync is guarded the same way ----

test('R6 (R1 by a named import): on win32 the named execFileSync answers icaclsPath()', (t) => {
  onPlatform(t, 'win32');
  const icacls = icaclsPath();
  assert.doesNotThrow(() => execFileSync(icacls, RESET, OPTIONS));
  assert.deepEqual(take(), { refused: [], icacls: [[icacls, RESET]] });
});

for (const platform of ['darwin', 'linux']) {
  test(`R6 (R4 by a named import): on ${platform} the named execFileSync still refuses icaclsPath()`, (t) => {
    onPlatform(t, platform);
    const icacls = icaclsPath();
    assert.throws(() => execFileSync(icacls, RESET, OPTIONS), refusal('execFileSync', icacls));
    assert.deepEqual(take(), { refused: [['execFileSync', icacls]], icacls: [] });
  });
}
