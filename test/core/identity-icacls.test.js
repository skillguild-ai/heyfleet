// Tests of icaclsPath in core/identity.js: on Windows the identity folder and
// identity.json are made owner-only by Windows' own icacls, started by its full
// path %SystemRoot%\System32\icacls.exe. A bare name `icacls` is looked up in
// the current folder first, then along PATH: a file icacls.exe in the folder a
// plugin was started in would run instead of Windows' tool, and a PATH without
// System32 finds nothing, so the identity could not be loaded (2027-01-01).
// Written by another author than the code, from the requirement and the public
// interface: icaclsPath(env = process.env) reads SystemRoot in any letter case
// from env and returns path.win32.join(value, 'System32', 'icacls.exe') for a
// full drive path, else C:\Windows\System32\icacls.exe, on every platform.
// Not tested: which spelling wins when one plain object holds two spellings of
// SystemRoot (not promised; process.env on Windows has only one).
// The last test runs only on Windows, when the Windows job is started by hand;
// on macOS and Linux it is skipped.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { icaclsPath } from '../../core/identity.js';
import { repoRoot, scratch } from './helpers/procs.js';

const FALLBACK = 'C:\\Windows\\System32\\icacls.exe';
const SPELLINGS = ['SystemRoot', 'SYSTEMROOT', 'systemroot', 'SystemROOT'];

// A full drive path and the path it must give: path.win32.join(value,
// 'System32', 'icacls.exe'), written out. Most are not on C:\Windows, so that
// the fallback alone cannot pass.
const FULL = [
  ['C:\\Windows', 'C:\\Windows\\System32\\icacls.exe'],
  ['D:\\WINNT', 'D:\\WINNT\\System32\\icacls.exe'],
  ['C:/Windows', 'C:\\Windows\\System32\\icacls.exe'],
  ['D:/WINNT', 'D:\\WINNT\\System32\\icacls.exe'],
  ['C:\\Windows\\', 'C:\\Windows\\System32\\icacls.exe'],
  ['D:\\WINNT\\', 'D:\\WINNT\\System32\\icacls.exe'],
  ['E:\\My Windows', 'E:\\My Windows\\System32\\icacls.exe'],
  ['d:\\winnt', 'd:\\winnt\\System32\\icacls.exe'],
];

// Values that are not a full drive path: each gives the fallback.
const NOT_FULL = [
  ['empty', ''],
  ['blank', '   '],
  ['relative', 'Windows'],
  ['relative with a dot', '.\\Windows'],
  ['drive-relative', 'C:Windows'],
  ['drive-relative on another drive', 'D:WINNT'],
  ['a drive with no folder and no separator', 'D:'],
  ['root-relative', '\\Windows'],
  ['root-relative with a slash', '/Windows'],
  ['a network path', '\\\\server\\share\\Windows'],
  ['a network path with slashes', '//server/share/Windows'],
];

// Environments with no variable named SystemRoot in any letter case.
const NO_VARIABLE = [
  ['no variables at all', {}],
  ['other variables only', { PATH: 'D:\\WINNT\\System32', USERNAME: 'someone' }],
  ['windir but no SystemRoot', { windir: 'D:\\WINNT', WINDIR: 'D:\\WINNT' }],
  ['names that only contain SystemRoot', { SystemRootX: 'D:\\WINNT', MySystemRoot: 'D:\\WINNT' }],
];

function assertFullIcaclsPath(result, what) {
  assert.equal(typeof result, 'string', `${what}: a string`);
  assert.notEqual(result, 'icacls', `${what}: not the bare name`);
  assert.match(result, /^[A-Za-z]:\\/, `${what}: a full drive path (got ${JSON.stringify(result)})`);
  assert.ok(result.endsWith('\\System32\\icacls.exe'), `${what}: ends in \\System32\\icacls.exe (got ${JSON.stringify(result)})`);
}

// ---- icaclsPath: on every platform ----

test('icaclsPath reads SystemRoot in any letter case and gives <value>\\System32\\icacls.exe', () => {
  for (const name of SPELLINGS) {
    for (const [value, want] of FULL) {
      const env = { PATH: 'C:\\Windows\\System32', windir: 'C:\\Windows', [name]: value };
      assert.equal(icaclsPath(env), want, `${name}=${JSON.stringify(value)}`);
    }
  }
});

test('icaclsPath gives C:\\Windows\\System32\\icacls.exe when SystemRoot is not a full drive path', () => {
  for (const name of SPELLINGS) {
    for (const [kind, value] of NOT_FULL) {
      assert.equal(icaclsPath({ [name]: value }), FALLBACK, `${kind}: ${name}=${JSON.stringify(value)}`);
    }
  }
});

test('icaclsPath gives C:\\Windows\\System32\\icacls.exe when there is no SystemRoot', () => {
  for (const [kind, env] of NO_VARIABLE) {
    assert.equal(icaclsPath(env), FALLBACK, kind);
  }
});

test('icaclsPath never gives the bare name: always a full drive path ending in \\System32\\icacls.exe', () => {
  const envs = [
    ...SPELLINGS.flatMap((name) => FULL.map(([value]) => [`${name}=${JSON.stringify(value)}`, { [name]: value }])),
    ...SPELLINGS.flatMap((name) => NOT_FULL.map(([kind, value]) => [`${kind}: ${name}=${JSON.stringify(value)}`, { [name]: value }])),
    ...NO_VARIABLE,
  ];
  for (const [what, env] of envs) assertFullIcaclsPath(icaclsPath(env), what);
});

test('icaclsPath reads env and leaves it unchanged', () => {
  const env = { PATH: 'C:\\Windows\\System32', SYSTEMROOT: 'D:\\WINNT', USERNAME: 'someone' };
  const before = JSON.stringify(Object.entries(env));
  assert.equal(icaclsPath(env), 'D:\\WINNT\\System32\\icacls.exe');
  assert.equal(JSON.stringify(Object.entries(env)), before, 'env holds the same names and values, in the same order');
  const frozen = Object.freeze({ SystemRoot: 'D:\\WINNT' });
  assert.equal(icaclsPath(frozen), 'D:\\WINNT\\System32\\icacls.exe', 'a frozen env works: nothing is written to it');
});

// Sets SystemRoot in this process's environment for one test, under one
// spelling, and puts every spelling back as it was when the test ends. On
// Windows process.env has one spelling; a plain object could hold two, and
// which wins is not promised, so the others are removed meanwhile.
function holdSystemRoot(t, value) {
  const saved = Object.entries(process.env).filter(([name]) => /^systemroot$/i.test(name));
  for (const [name] of saved) delete process.env[name];
  if (value !== undefined) process.env.SystemRoot = value;
  t.after(() => {
    for (const name of Object.keys(process.env)) if (/^systemroot$/i.test(name)) delete process.env[name];
    for (const [name, v] of saved) process.env[name] = v;
  });
}

test('icaclsPath() reads process.env', (t) => {
  holdSystemRoot(t, 'D:\\WINNT');
  const before = JSON.stringify(Object.entries(process.env));
  assert.equal(icaclsPath(), 'D:\\WINNT\\System32\\icacls.exe', 'icaclsPath()');
  assert.equal(icaclsPath(process.env), 'D:\\WINNT\\System32\\icacls.exe', 'icaclsPath(process.env)');
  assert.equal(JSON.stringify(Object.entries(process.env)), before, 'process.env is left unchanged');
});

test('icaclsPath() with no SystemRoot in process.env gives C:\\Windows\\System32\\icacls.exe', (t) => {
  holdSystemRoot(t, undefined);
  assert.equal(icaclsPath(), FALLBACK);
});

test('icaclsPath(env) reads only env, not process.env', (t) => {
  holdSystemRoot(t, 'E:\\Other');
  assert.equal(icaclsPath({ SystemRoot: 'D:\\WINNT' }), 'D:\\WINNT\\System32\\icacls.exe', 'the value from env');
  assert.equal(icaclsPath({}), FALLBACK, 'an env without SystemRoot gives the fallback, not the value in process.env');
});

// ---- Windows: the identity loads with the real icacls ----
// Runs only on Windows, when the Windows job is started by hand. It reads
// `icacls <path>` as test/core/identity.test.js does: the path, then one
// entry per line, NAME:(flags), then a blank line and a summary line.

const WINDOWS_ONLY = process.platform !== 'win32' && 'Windows only: runs when the Windows job is started by hand';

function parseIcacls(out, p) {
  const entries = [];
  for (const raw of out.split(/\r?\n/)) {
    let line = raw.startsWith(p) ? raw.slice(p.length) : raw;
    line = line.trim();
    if (!line) {
      if (entries.length > 0) break; // a blank line ends the entries; the summary follows
      continue;
    }
    const m = /^(.*?):((?:\([^)]*\))+)$/.exec(line);
    assert.ok(m, `could not read icacls line: ${JSON.stringify(raw)}`);
    entries.push({ name: m[1], flags: m[2] });
  }
  return entries;
}

function assertOwnerOnly(p) {
  const out = execFileSync('icacls', [p], { encoding: 'utf8' });
  const entries = parseIcacls(out, p);
  assert.ok(entries.length > 0, `icacls listed no entries for ${p}:\n${out}`);
  const me = execFileSync('whoami', { encoding: 'utf8' }).trim().toLowerCase();
  for (const { name, flags } of entries) {
    assert.equal(name.toLowerCase(), me, `${p}: only the current user is listed (found ${name}:${flags})`);
    assert.ok(!flags.includes('(I)'), `${p}: no inherited entry (found ${name}:${flags})`);
  }
}

// A child Node process whose working folder holds a copy of Node named
// icacls.exe, and whose PATH is an empty folder, loads a new identity. With a
// bare `icacls` the copy runs (or, where the current folder is not searched,
// nothing is found) and the load fails. By the full path the real tool runs.
test('Windows: an icacls.exe in the current folder and a PATH without System32 change nothing', { skip: WINDOWS_ONLY }, (t) => {
  const s = scratch(t, 'icacls-');
  const cwd = path.join(s.dir, 'started-here');
  const emptyPath = path.join(s.dir, 'empty-path');
  const dir = path.join(s.dir, 'home', '.heyfleet', 'codex');
  fs.mkdirSync(cwd);
  fs.mkdirSync(emptyPath);
  fs.copyFileSync(process.execPath, path.join(cwd, 'icacls.exe'));

  // Every spelling of PATH is replaced by the empty folder. Without
  // NoDefaultCurrentDirectoryInExePath a bare name is looked up in the
  // current folder first, as on most machines.
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(?:path|nodefaultcurrentdirectoryinexepath)$/i.test(name)) env[name] = value;
  }
  env.PATH = emptyPath;

  const identityModule = pathToFileURL(path.join(repoRoot, 'core', 'identity.js')).href;
  const script = [
    `import { loadOrCreateIdentity } from ${JSON.stringify(identityModule)};`,
    'try {',
    `  const ident = loadOrCreateIdentity(${JSON.stringify(dir)});`,
    '  console.log(JSON.stringify({ ok: true, idBytes: ident.id.length }));',
    '} catch (e) {',
    '  console.log(JSON.stringify({ ok: false, code: e && e.code, message: String(e && e.message) }));',
    '  process.exitCode = 1;',
    '}',
  ].join('\n');
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  const details = `status=${res.status} signal=${res.signal} error=${res.error && res.error.message}\nstdout=${res.stdout}\nstderr=${res.stderr}`;
  assert.equal(res.error, undefined, `the child started: ${details}`);
  assert.equal(res.status, 0, `the identity loads in the child: ${details}`);
  const reply = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
  assert.deepEqual(reply, { ok: true, idBytes: 16 }, details);

  assertOwnerOnly(dir);
  assertOwnerOnly(path.join(dir, 'identity.json'));
});
