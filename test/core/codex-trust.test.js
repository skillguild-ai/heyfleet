// Tests of the Codex plugin hook trust check in doctor and of the Codex
// no-ticket guidance in whoami/inbox.
//
// Written from docs/design.md ("Codex with the hook missing") and the
// public interface of core/setup.js, core/tools.js and core/tool-server.js.
// Never invokes the real `codex` binary: uses fake executable scripts under a
// scratch `ChatGPT.app/Contents/Resources/codex-cli/` folder or an injected
// spawn stand-in.
//
// No real time decides a result here (rule of 2026-12-28). A test that is not
// about the kill deadline gives the real child one far beyond the test's own
// limit, so it never fires first. A test about the deadline starts the real
// child with no timer and fires the deadline itself once the fake codex says
// it is ready. The fixtures stay alive until they are killed, with no timer.
// Cases that each start processes get one test each, so that no test's limit
// covers many starts: under load their sum alone passed it (2027-01-01). Where
// only the hook list is judged, codex is the in-memory fake.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import childProcess, { spawn as spawnChild } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import * as setupMod from '../../core/setup.js';
import { main } from '../../core/cli.js';
import { createTools } from '../../core/tools.js';
import { startToolServer } from '../../core/tool-server.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { issueTicket, setChat } from '../../core/chats.js';
import {
  SKIP,
  BASE_CHECKS,
  world,
  snapshot,
  captureOutput,
  deepText,
  sink,
} from './helpers/setup-fakes.js';
import { scratch, repoRoot } from './helpers/procs.js';
import { A, B, NOW, DAY, ACCOUNT_A, certs, hex, setup as setupStore } from './helpers/messages.js';
import { befriendOn } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';

const T = { timeout: 30_000 };
// A kill deadline that only a stalled child reaches: the test's own limit
// stops the test first, and such a run has no result.
const NO_DEADLINE_MS = 10 * T.timeout;
// The line a fake codex in a hang mode writes on stdout once it is set up (its
// signal handler is on, its grandchild's pid is written, and in
// 'trust-on-sigterm' it holds a hooks/list request). Not JSON, so
// checkCodexHooks skips it.
const READY_LINE = 'fake-codex ready';
// The start of the line in which the grandchild test's runner says whether
// checkCodexHooks let go of the Codex child's stdout.
const CLEANUP_PREFIX = 'codex-child-cleanup ';
const OTHER_HARNESSES = ['claude-code', 'orca', 'antigravity', 'copilot'];
const FORBIDDEN_BOT_WORDS = /(?<![a-z])bots?(?![a-z])/i;

const HOOK_PRE = 'heyfleet@heyfleet:hooks/hooks.json:pre_tool_use:0:0';
const HOOK_POST = 'heyfleet@heyfleet:hooks/hooks.json:post_tool_use:0:0';
const HOOK_PROMPT = 'heyfleet@heyfleet:hooks/hooks.json:user_prompt_submit:0:0';
const HOOK_OTHER = 'other-plugin@other:hooks/hooks.json:pre_tool_use:0:0';

const TRUSTED_HOOKS = [
  { key: HOOK_PRE, enabled: true, trustStatus: 'trusted', currentHash: 'aaaa1111bbbb2222cccc' },
  { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted', currentHash: 'dddd3333eeee4444ffff' },
  { key: HOOK_POST, enabled: true, trustStatus: 'trusted', currentHash: '11112222333344445555' },
];

const STDERR_SENTINEL = 'CODEX-CHILD-STDERR-SENTINEL-XYZ123';
const RPC_ERROR_SENTINEL = 'CODEX-RPC-ERROR-SENTINEL-SECRET-98765';

const shQuote = (str) => `'${str.replace(/'/g, `'\\''`)}'`;
const lastLine = (text) => text.split('\n').filter((l) => l.trim() !== '').at(-1);
const check = (h, name) => h.checks.find((c) => c.name === name);

function requireExport(name, type = 'function') {
  assert.equal(typeof setupMod[name], type, `core/setup.js must export ${name} (${type})`);
  return setupMod[name];
}

// Writes an executable fake `codex` under `<scratch>/<name>/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`
// backed by a Node script (driver.mjs) that speaks JSON-RPC over stdio according to `config`.
function makeFakeCodex(s, name, config = {}) {
  const dir = path.join(s.dir, name);
  const binDir = path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'codex');
  const driver = path.join(dir, 'driver.mjs');
  const cfgFile = path.join(dir, 'config.json');
  const logFile = path.join(dir, 'log.jsonl');
  const pidFile = path.join(dir, 'pid');
  const grandchildPidFile = path.join(dir, 'grandchild-pid');

  fs.writeFileSync(cfgFile, JSON.stringify({ ...config, grandchildPidFile }, null, 2));

  const script = `
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgFile)}, 'utf8'));
const log = (entry) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const ready = () => process.stdout.write(${JSON.stringify(READY_LINE)} + '\\n');

if (cfg.stderrNoise) process.stderr.write(cfg.stderrNoise + '\\n');
log({ type: 'start', argv: process.argv.slice(2), cwd: process.cwd() });

if (cfg.grandchild) {
  // Holds the inherited stdout until the test kills it: it blocks in
  // Atomics.wait, which no timer ends.
  const gc = spawn(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'], {
    detached: true,
    stdio: ['ignore', 'inherit', 'ignore'],
  });
  fs.writeFileSync(cfg.grandchildPidFile, String(gc.pid));
  gc.unref();
}

if (cfg.exitImmediately !== undefined) {
  process.exit(cfg.exitImmediately);
}

if (cfg.brokenJson !== undefined) {
  process.stdout.write(cfg.brokenJson, () => process.exit(cfg.exitCode ?? 0));
} else if (cfg.hang === 'ignore-sigterm') {
  process.on('SIGTERM', () => {
    log({ type: 'sigterm-ignored' });
  });
  // Stays alive on its open stdin, never answers, until it is killed.
  process.stdin.resume();
  ready();
} else if (cfg.hang === 'trust-on-sigterm') {
  let listId = null;
  let lastCwd = process.cwd();
  process.on('SIGTERM', () => {
    log({ type: 'sigterm-trapped' });
    if (listId !== null) {
      send({ id: listId, result: { data: [{ cwd: lastCwd, hooks: cfg.trapHooks ?? [] }] } });
    }
    process.exit(0);
  });
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    log({ type: 'recv', msg });
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { userAgent: 'fake-codex' } });
    } else if (msg.method === 'hooks/list') {
      listId = msg.id;
      lastCwd = msg.params?.cwds?.[0] ?? process.cwd();
      // Deliberately hang without answering hooks/list until killed; the
      // open stdin keeps the process alive.
      ready();
    }
  });
} else {
  let sawInitialize = false;
  let sawInitialized = false;
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch {
      log({ type: 'bad-in', line });
      return;
    }
    log({ type: 'recv', msg, sawInitialize, sawInitialized });
    if (cfg.stderrOnReq) process.stderr.write(cfg.stderrOnReq + '\\n');
    if (msg.method === 'initialize') {
      sawInitialize = true;
      if (cfg.initError) {
        send({ id: msg.id, error: cfg.initError });
      } else {
        send({ id: msg.id, result: { userAgent: 'fake-codex' } });
      }
    } else if (msg.method === 'initialized') {
      sawInitialized = true;
    } else if (msg.method === 'hooks/list') {
      if (cfg.listError) {
        send({ id: msg.id, error: cfg.listError });
      } else if ('rawResult' in cfg) {
        send({ id: msg.id, result: cfg.rawResult });
      } else {
        const requestedCwd = msg.params?.cwds?.[0] ?? process.cwd();
        send({ id: msg.id, result: { data: [{ cwd: requestedCwd, hooks: cfg.hooks ?? [] }] } });
      }
    }
  });
  rl.on('close', () => process.exit(0));
}
`;

  fs.writeFileSync(driver, script);
  fs.writeFileSync(
    file,
    `#!/bin/sh\necho $$ > ${shQuote(pidFile)}\nexec ${shQuote(process.execPath)} ${shQuote(driver)} "$@"\n`,
  );
  fs.chmodSync(file, 0o755);

  const readLog = () =>
    fs.existsSync(logFile)
      ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
  const readPidFrom = (p) => {
    if (!fs.existsSync(p)) return null;
    const n = Number(fs.readFileSync(p, 'utf8').trim());
    return Number.isInteger(n) && n > 1 ? n : null;
  };
  const readPid = () => readPidFrom(pidFile);
  const readGrandchildPid = () => readPidFrom(grandchildPidFile);
  const cleanup = () => {
    for (const p of [pidFile, grandchildPidFile]) {
      const pid = readPidFrom(p);
      if (pid !== null) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already dead
        }
      }
    }
  };
  s.onCleanup(cleanup);
  return { file, dir, logFile, pidFile, grandchildPidFile, readLog, readPid, readGrandchildPid, cleanup };
}

function makeDummyExecutable(dir, name = 'codex') {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}

// In-memory fake spawn implementing the codex app-server JSON-RPC handshake.
function makeFakeSpawn({ hooks = TRUSTED_HOOKS, rawResult, initError, listError, emitError, onSpawn } = {}) {
  const calls = [];
  const received = [];
  const spawn = (file, args, options) => {
    calls.push({ file, args, options });
    if (onSpawn) onSpawn(file, args, options);
    const child = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = null;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.killSignals = [];
    child.kill = (sig) => {
      child.killed = true;
      child.killSignals.push(sig);
      child.signalCode = sig ?? 'SIGTERM';
      queueMicrotask(() => {
        stdout.end();
        child.emit('exit', null, child.signalCode);
        child.emit('close', null, child.signalCode);
      });
      return true;
    };

    if (emitError) {
      queueMicrotask(() => child.emit('error', emitError));
      return child;
    }

    let buf = '';
    let sawInitialize = false;
    let sawInitialized = false;
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        received.push({ msg, sawInitialize, sawInitialized });
        if (msg.method === 'initialize') {
          sawInitialize = true;
          const reply = initError ? { id: msg.id, error: initError } : { id: msg.id, result: { userAgent: 'mock-codex' } };
          stdout.write(JSON.stringify(reply) + '\n');
        } else if (msg.method === 'initialized') {
          sawInitialized = true;
        } else if (msg.method === 'hooks/list') {
          const reply = listError
            ? { id: msg.id, error: listError }
            : rawResult !== undefined
              ? { id: msg.id, result: rawResult }
              : { id: msg.id, result: { data: [{ cwd: msg.params?.cwds?.[0], hooks }] } };
          stdout.write(JSON.stringify(reply) + '\n');
        }
      }
    });
    stdin.on('end', () => {
      if (!child.killed) {
        child.exitCode = 0;
        stdout.end();
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      }
    });
    return child;
  };
  return { spawn, calls, received };
}

// Starts the real child the way checkCodexHooks asks, but with no timer: the
// test fires the kill deadline itself with fire(), which does what Node's
// spawn `timeout` does when its time is up, child.kill(killSignal). `ready`
// resolves when the fake codex writes READY_LINE on stdout.
function firedDeadlineSpawn() {
  const calls = [];
  let markReady;
  const ready = new Promise((resolve) => {
    markReady = resolve;
  });
  const spawn = (file, args, options) => {
    const untimed = { ...options };
    delete untimed.timeout;
    const child = spawnChild(file, args, untimed);
    calls.push({ file, args, options, child });
    let seen = '';
    child.stdout.on('data', (chunk) => {
      seen += chunk;
      if (seen.includes(READY_LINE)) markReady();
    });
    return child;
  };
  const fire = () => {
    const { child, options } = calls[0];
    child.kill(options.killSignal);
  };
  return { spawn, calls, ready, fire };
}

// Waits until the fake codex is set up. The check must still be waiting then:
// the child has not answered, and its deadline has not fired.
function untilReady(deadline, pending, label) {
  return Promise.race([
    deadline.ready,
    pending.then((early) => {
      throw new Error(`${label}: resolved before its deadline fired: ${JSON.stringify(early)}`);
    }),
  ]);
}

// Runs `source` as a module in a child Node and resolves with its exit status
// and everything it wrote on fd 1 and fd 2. The child has no deadline of its
// own: the test's own limit kills it.
function runModule(t, source) {
  return new Promise((resolve, reject) => {
    const child = spawnChild(process.execPath, ['--input-type=module', '-e', source], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: t.signal,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

// doctor and the CLI with a kill deadline that never fires first.
const codexDeps = (w, extra = {}) => w.deps({ codexTimeoutMs: NO_DEADLINE_MS, ...extra });

async function setUpCodex(t, extra = {}) {
  const w = world(t);
  const expectedGcloudBytes = fs.readFileSync(path.join(w.bin, 'gcloud')).toString('base64');
  const r = await setupMod.setup({ harness: 'codex', ...w.deps(), ...extra });
  assert.equal(r.ok, true, `setup should succeed: ${JSON.stringify(r.problems)}`);
  return { w, r, expectedGcloudBytes };
}

async function cli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, ...codexDeps(w, extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

const TRUSTED_TEXT = 'trusted (3 hooks)';
const UNTRUSTED_TEXT = 'not on: open Settings > Hooks in the Codex app, and switch on and trust all three Heyfleet hooks';
const UNKNOWN_TEXT = 'not known';

function assertUntrustedGuidance(text, context = '') {
  assert.equal(text, UNTRUSTED_TEXT, `${context}: unexpected untrusted text`);
}

function assertUnknownText(text, context = '') {
  assert.equal(text, UNKNOWN_TEXT, `${context}: unexpected unknown text`);
}

function assertCodexNoTicketGuidance(text, context = '') {
  assert.match(text, /hooks/i, `${context}: must mention hooks, got ${JSON.stringify(text)}`);
  assert.match(text, /did not run|didn't run/i, `${context}: must say hooks did not run, got ${JSON.stringify(text)}`);
  assert.ok(text.includes('Settings > Hooks'), `${context}: must name Settings > Hooks, got ${JSON.stringify(text)}`);
  assert.match(text, /trust/i, `${context}: must say to trust them, got ${JSON.stringify(text)}`);
  assert.doesNotMatch(text, FORBIDDEN_BOT_WORDS, `${context}: must not use "bot", got ${JSON.stringify(text)}`);
}

// ================================================================ BUNDLED_CODEX_PATHS

describe('BUNDLED_CODEX_PATHS', () => {
  test('BUNDLED_CODEX_PATHS is frozen and lists the two bundled ChatGPT.app codex paths', () => {
    const paths = setupMod.BUNDLED_CODEX_PATHS;
    assert.ok(Array.isArray(paths), 'core/setup.js must export BUNDLED_CODEX_PATHS');
    assert.ok(Object.isFrozen(paths), 'BUNDLED_CODEX_PATHS must be frozen');
    assert.deepEqual([...paths], [
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    ]);
  });
});

// ================================================================ checkCodexHooks, doctor, and CLI

describe('checkCodexHooks and doctor for Codex', { skip: SKIP }, () => {
  test('trusted: all three heyfleet hooks enabled and trusted, unrelated untrusted hook ignored; verifies JSON-RPC handshake, spawn options, doctor ok, CLI exit 0, and no writes', T, async (t) => {
    const checkCodexHooks = requireExport('checkCodexHooks');
    const s = scratch(t, 'issue110-trusted-');
    const cwd = path.join(s.dir, 'project');
    fs.mkdirSync(cwd);
    const dummyCodex = makeDummyExecutable(path.join(s.dir, 'dummy-bin'), 'codex');

    // 1. Injected spawn checks exact spawn options and JSON-RPC handshake.
    const env = { PATH: '/usr/bin', HOME: s.dir };
    const mock = makeFakeSpawn({
      hooks: [
        ...TRUSTED_HOOKS,
        { key: HOOK_OTHER, enabled: false, trustStatus: 'untrusted', currentHash: '9999' },
      ],
    });
    const res = await checkCodexHooks({ codexPaths: [dummyCodex], spawn: mock.spawn, cwd, env, timeoutMs: 2000 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 'trusted');
    assert.equal(res.text, TRUSTED_TEXT);

    assert.equal(mock.calls.length, 1, 'spawn called once');
    assert.equal(mock.calls[0].file, dummyCodex);
    assert.deepEqual(mock.calls[0].args, ['app-server']);
    assert.equal(mock.calls[0].options.shell, false, 'must set shell: false');
    assert.equal(mock.calls[0].options.cwd, cwd);
    assert.deepEqual(mock.calls[0].options.stdio, ['pipe', 'pipe', 'ignore']);
    assert.equal(mock.calls[0].options.timeout, 2000, 'must pass timeoutMs as spawn timeout');
    assert.equal(mock.calls[0].options.killSignal, 'SIGKILL', 'must pass killSignal: SIGKILL');

    // Default timeoutMs is 5000 ms with killSignal: 'SIGKILL'.
    const defaultMock = makeFakeSpawn({ hooks: TRUSTED_HOOKS });
    const resDefault = await checkCodexHooks({ codexPaths: [dummyCodex], spawn: defaultMock.spawn, cwd, env });
    assert.equal(resDefault.ok, true);
    assert.equal(resDefault.status, 'trusted');
    assert.equal(resDefault.text, TRUSTED_TEXT);
    assert.equal(defaultMock.calls.length, 1);
    assert.equal(defaultMock.calls[0].options.timeout, 5000, 'default timeout is 5000 ms');
    assert.equal(defaultMock.calls[0].options.killSignal, 'SIGKILL', 'default killSignal is SIGKILL');

    assert.equal(mock.received.length, 3, `expected 3 JSON-RPC messages, got ${JSON.stringify(mock.received)}`);
    assert.equal(mock.received[0].msg.method, 'initialize');
    assert.ok(mock.received[0].msg.id !== undefined, 'initialize must carry an id');
    assert.equal(mock.received[1].msg.method, 'initialized');
    assert.equal(mock.received[1].sawInitialize, true, 'initialized sent after initialize');
    assert.equal(mock.received[2].msg.method, 'hooks/list');
    assert.equal(mock.received[2].sawInitialized, true, 'hooks/list sent after initialized');
    assert.deepEqual(mock.received[2].msg.params, { cwds: [cwd] });

    // 2. Real fake bundled codex script through doctor and CLI, verifying no files written.
    const { w } = await setUpCodex(t);
    const fake = makeFakeCodex(w.s, 'trusted', {
      hooks: [
        ...TRUSTED_HOOKS,
        { key: HOOK_OTHER, enabled: false, trustStatus: 'modified' },
      ],
    });
    const homeBefore = snapshot(w.home, { skipSqliteSidecars: true });
    const cwdBefore = snapshot(cwd);

    const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) });
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    assert.deepEqual(d.problems, []);
    const h = check(d.harnesses[0], 'hooks');
    assert.ok(h, 'doctor includes hooks check for codex');
    assert.equal(h.ok, true);
    assert.equal(h.text, TRUSTED_TEXT);
    assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), homeBefore, 'doctor wrote nothing to home');
    assert.deepEqual(snapshot(cwd), cwdBefore, 'nothing written to cwd');

    const log = fake.readLog();
    const start = log.find((e) => e.type === 'start');
    assert.deepEqual(start.argv, ['app-server']);
    const listReq = log.find((e) => e.type === 'recv' && e.msg.method === 'hooks/list');
    assert.ok(listReq, 'hooks/list was sent');
    assert.equal(listReq.sawInitialized, true, 'initialized preceded hooks/list');
    assert.ok(Array.isArray(listReq.msg.params?.cwds) && listReq.msg.params.cwds.length === 1);

    const c = await cli(w, ['doctor', '--harness', 'codex'], { codexPaths: [fake.file] });
    assert.equal(c.code, 0, c.out + c.err);
    assert.ok(c.outLines.some((l) => l.startsWith('  hooks: ')), c.out);
    assert.equal(lastLine(c.out), 'ok');
  });

  test('codexPaths selection: skips missing and non-executable paths, runs first executable; empty or none executable returns unknown without spawning; default probes BUNDLED_CODEX_PATHS', T, async (t) => {
    const checkCodexHooks = requireExport('checkCodexHooks');
    const { w } = await setUpCodex(t);
    const missingPath = path.join(w.s.dir, 'does-not-exist', 'codex');
    const nonExecPath = path.join(w.s.dir, 'non-exec', 'codex');
    fs.mkdirSync(path.dirname(nonExecPath), { recursive: true });
    fs.writeFileSync(nonExecPath, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(nonExecPath, 0o644);
    const fake = makeFakeCodex(w.s, 'third-exec', { hooks: TRUSTED_HOOKS });

    // 1. First missing, second non-executable (0644), third executable -> runs third.
    const mock = makeFakeSpawn({ hooks: TRUSTED_HOOKS });
    const rMock = await checkCodexHooks({
      codexPaths: [missingPath, nonExecPath, fake.file],
      spawn: mock.spawn,
      cwd: w.home,
      timeoutMs: 2000,
    });
    assert.equal(rMock.ok, true);
    assert.equal(rMock.status, 'trusted');
    assert.equal(rMock.text, TRUSTED_TEXT);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].file, fake.file);

    const rReal = await checkCodexHooks({
      codexPaths: [missingPath, nonExecPath, fake.file],
      cwd: w.home,
      timeoutMs: NO_DEADLINE_MS,
    });
    assert.equal(rReal.ok, true);
    assert.equal(rReal.status, 'trusted');
    assert.equal(rReal.text, TRUSTED_TEXT);

    // 2. Empty or only missing/non-executable -> unknown with 0 spawn calls.
    let spawnCalls = 0;
    const forbidSpawn = () => {
      spawnCalls += 1;
      throw new Error('spawn must not be called');
    };
    for (const paths of [[], [missingPath, nonExecPath]]) {
      const rNone = await checkCodexHooks({ codexPaths: paths, spawn: forbidSpawn, cwd: w.home, timeoutMs: 2000 });
      assert.equal(rNone.ok, true, JSON.stringify(paths));
      assert.equal(rNone.status, 'unknown', JSON.stringify(paths));
      assertUnknownText(rNone.text, JSON.stringify(paths));
    }
    assert.equal(spawnCalls, 0, 'spawn was never called when no path is executable');

    const dNone = await setupMod.doctor({ harness: 'codex', ...w.deps({ codexPaths: [], codexSpawn: forbidSpawn }) });
    assert.equal(dNone.ok, true, JSON.stringify(dNone.problems));
    assert.equal(check(dNone.harnesses[0], 'hooks')?.ok, true);
    assertUnknownText(check(dNone.harnesses[0], 'hooks')?.text, 'doctor codexPaths: []');
    assert.equal(spawnCalls, 0);

    // 3. Default codexPaths (omitted) with injected spawn (real Codex never executed):
    // picks the first executable entry from BUNDLED_CODEX_PATHS if present on this machine.
    const bundledPaths = setupMod.BUNDLED_CODEX_PATHS;
    assert.ok(Array.isArray(bundledPaths) && bundledPaths.length === 2);
    const firstBundledExecutable = bundledPaths.find((p) => {
      try {
        if (!fs.statSync(p).isFile()) return false;
        fs.accessSync(p, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });

    const defMock = makeFakeSpawn({ hooks: TRUSTED_HOOKS });
    const rDef = await checkCodexHooks({ spawn: defMock.spawn, cwd: w.home, timeoutMs: 2000 });
    const docMock = makeFakeSpawn({ hooks: TRUSTED_HOOKS });
    const docDeps = w.deps({ codexSpawn: docMock.spawn });
    delete docDeps.codexPaths;
    const dDef = await setupMod.doctor({ harness: 'codex', ...docDeps });

    if (firstBundledExecutable) {
      assert.equal(defMock.calls.length, 1, 'default checkCodexHooks spawns first executable BUNDLED_CODEX_PATHS entry');
      assert.equal(defMock.calls[0].file, firstBundledExecutable);
      assert.equal(rDef.ok, true);
      assert.equal(rDef.status, 'trusted');
      assert.equal(rDef.text, TRUSTED_TEXT);

      assert.equal(docMock.calls.length, 1, 'default doctor spawns first executable BUNDLED_CODEX_PATHS entry');
      assert.equal(docMock.calls[0].file, firstBundledExecutable);
      assert.equal(dDef.ok, true, JSON.stringify(dDef.problems));
      assert.equal(check(dDef.harnesses[0], 'hooks')?.text, TRUSTED_TEXT);
    } else {
      assert.equal(defMock.calls.length, 0);
      assert.equal(rDef.status, 'unknown');
      assert.equal(docMock.calls.length, 0);
      assert.equal(check(dDef.harnesses[0], 'hooks')?.text, UNKNOWN_TEXT);
    }
  });

  test('modified: one or all hooks modified fails checkCodexHooks, doctor, and CLI (exit 1, 1 problem, Settings > Hooks)', T, async (t) => {
    const checkCodexHooks = requireExport('checkCodexHooks');
    const { w } = await setUpCodex(t);
    const cwd = path.join(w.s.dir, 'proj');
    fs.mkdirSync(cwd);

    const cases = [
      [
        'all modified',
        [
          { key: HOOK_PRE, enabled: true, trustStatus: 'modified' },
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'modified' },
          { key: HOOK_POST, enabled: true, trustStatus: 'modified' },
        ],
      ],
      [
        'only one modified (others stay trusted)',
        [
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'modified' },
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
        ],
      ],
    ];

    for (const [label, hooks] of cases) {
      const fake = makeFakeCodex(w.s, `mod-${label.replace(/[^a-z0-9]/gi, '-')}`, { hooks });
      const r = await checkCodexHooks({ codexPaths: [fake.file], cwd, timeoutMs: NO_DEADLINE_MS });
      assert.equal(r.ok, false, label);
      assert.equal(r.status, 'untrusted', label);
      assertUntrustedGuidance(r.text, label);

      const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) });
      assert.equal(d.ok, false, label);
      assert.equal(d.harnesses[0].ok, false, label);
      const hc = check(d.harnesses[0], 'hooks');
      assert.ok(hc, `${label}: hooks check present`);
      assert.equal(hc.ok, false, label);
      assertUntrustedGuidance(hc.text, `${label} doctor`);
      assert.ok(d.problems.some((p) => p.startsWith('codex: ')), `${label}: problem prefixed with codex:`);

      const c = await cli(w, ['doctor', '--harness', 'codex'], { codexPaths: [fake.file] });
      assert.equal(c.code, 1, `${label}: CLI exits 1`);
      assert.notEqual(lastLine(c.out), 'ok', `${label}: does not end with ok`);
      assert.match(lastLine(c.out) ?? '', /^1 problem\b/, `${label}: ends with 1 problem, got ${lastLine(c.out)}`);
      assert.ok(c.out.includes('Settings > Hooks'), `${label}: CLI mentions Settings > Hooks`);
    }
  });

  test('untrusted: trustStatus untrusted fails checkCodexHooks and doctor with Settings > Hooks', T, async (t) => {
    const checkCodexHooks = requireExport('checkCodexHooks');
    const { w } = await setUpCodex(t);
    const fake = makeFakeCodex(w.s, 'untrusted', {
      hooks: [
        { key: HOOK_PRE, enabled: true, trustStatus: 'untrusted' },
        { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
        { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
      ],
    });
    const r = await checkCodexHooks({ codexPaths: [fake.file], cwd: w.home, timeoutMs: NO_DEADLINE_MS });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'untrusted');
    assertUntrustedGuidance(r.text, 'untrusted');

    const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) });
    assert.equal(d.ok, false);
    assert.equal(check(d.harnesses[0], 'hooks')?.ok, false);
  });

  test('disabled: enabled false even when trustStatus is trusted fails checkCodexHooks and doctor', T, async (t) => {
    const checkCodexHooks = requireExport('checkCodexHooks');
    const { w } = await setUpCodex(t);
    for (const [label, hooks] of [
      [
        'one disabled',
        [
          { key: HOOK_PRE, enabled: false, trustStatus: 'trusted' },
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
        ],
      ],
      [
        'all disabled',
        [
          { key: HOOK_PRE, enabled: false, trustStatus: 'trusted' },
          { key: HOOK_PROMPT, enabled: false, trustStatus: 'trusted' },
          { key: HOOK_POST, enabled: false, trustStatus: 'trusted' },
        ],
      ],
    ]) {
      const fake = makeFakeCodex(w.s, `dis-${label.replace(/\s+/g, '-')}`, { hooks });
      const r = await checkCodexHooks({ codexPaths: [fake.file], cwd: w.home, timeoutMs: NO_DEADLINE_MS });
      assert.equal(r.ok, false, label);
      assert.equal(r.status, 'untrusted', label);
      assertUntrustedGuidance(r.text, label);

      const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) });
      assert.equal(d.ok, false, label);
      assert.equal(check(d.harnesses[0], 'hooks')?.ok, false, label);
    }
  });

  describe('fewer than three hooks present (including duplicate key of one hook), missing any event, and disagreeing duplicate entries in either order: fail checkCodexHooks and doctor', () => {
    const badCases = [
      ['single hook trusted', [{ key: HOOK_PRE, enabled: true, trustStatus: 'trusted' }]],
      [
        'duplicate key of one hook',
        [
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
        ],
      ],
      [
        'old pair (pre_tool_use + user_prompt_submit without post_tool_use)',
        [
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
        ],
      ],
      [
        'missing pre_tool_use (post_tool_use + user_prompt_submit)',
        [
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
        ],
      ],
      [
        'missing user_prompt_submit (pre_tool_use + post_tool_use)',
        [
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
        ],
      ],
      [
        'duplicate key disagreeing [trusted, modified]',
        [
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_PRE, enabled: true, trustStatus: 'modified' },
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
        ],
      ],
      [
        'duplicate key disagreeing [modified, trusted]',
        [
          { key: HOOK_PRE, enabled: true, trustStatus: 'modified' },
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
        ],
      ],
      [
        'duplicate key disagreeing [trusted, disabled]',
        [
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_PRE, enabled: false, trustStatus: 'trusted' },
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
        ],
      ],
      [
        'duplicate key disagreeing [disabled, trusted]',
        [
          { key: HOOK_PRE, enabled: false, trustStatus: 'trusted' },
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
        ],
      ],
    ];

    for (const [label, hooks] of badCases) {
      test(label, T, async (t) => {
        const checkCodexHooks = requireExport('checkCodexHooks');
        const { w } = await setUpCodex(t);
        const dummyCodex = makeDummyExecutable(path.join(w.s.dir, 'eval-bin'), 'codex');
        const mock = makeFakeSpawn({ hooks });

        const r = await checkCodexHooks({ codexPaths: [dummyCodex], spawn: mock.spawn, cwd: w.home, timeoutMs: NO_DEADLINE_MS });
        assert.equal(r.ok, false, label);
        assert.equal(r.status, 'untrusted', label);
        assertUntrustedGuidance(r.text, label);

        const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [dummyCodex], codexSpawn: mock.spawn }) });
        assert.equal(d.ok, false, label);
        assert.equal(check(d.harnesses[0], 'hooks')?.ok, false, label);
        assertUntrustedGuidance(check(d.harnesses[0], 'hooks')?.text, `${label} doctor`);
        assert.equal(mock.calls.length, 2, `${label}: checkCodexHooks and doctor each asked the fake codex`);
      });
    }
  });

  test('plugin not installed (0 heyfleet hooks or empty data): unknown (not known), ok: true, doctor stays ok', T, async (t) => {
    const checkCodexHooks = requireExport('checkCodexHooks');
    const { w } = await setUpCodex(t);
    for (const [label, cfg] of [
      ['empty data array', { rawResult: { data: [] } }],
      ['only unrelated plugin hooks', { hooks: [{ key: HOOK_OTHER, enabled: true, trustStatus: 'trusted' }] }],
    ]) {
      const fake = makeFakeCodex(w.s, `none-${label.replace(/\s+/g, '-')}`, cfg);
      const r = await checkCodexHooks({ codexPaths: [fake.file], cwd: w.home, timeoutMs: NO_DEADLINE_MS });
      assert.equal(r.ok, true, label);
      assert.equal(r.status, 'unknown', label);
      assertUnknownText(r.text, label);

      const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) });
      assert.equal(d.ok, true, `${label}: ${JSON.stringify(d.problems)}`);
      assert.equal(check(d.harnesses[0], 'hooks')?.ok, true, label);
      assertUnknownText(check(d.harnesses[0], 'hooks')?.text, `${label} doctor`);

      const c = await cli(w, ['doctor', '--harness', 'codex'], { codexPaths: [fake.file] });
      assert.equal(c.code, 0, `${label}: ${c.out}${c.err}`);
      assert.equal(lastLine(c.out), 'ok', label);
    }
  });

  test('no answer in time: SIGTERM-trapping real fake codex is killed with SIGKILL when its deadline fires, resolves unknown, and child is dead (ESRCH)', T, async (t) => {
    const checkCodexHooks = requireExport('checkCodexHooks');
    const { w } = await setUpCodex(t);
    const timeoutMs = 300;

    for (const [label, cfg] of [
      ['ignores SIGTERM', { hang: 'ignore-sigterm' }],
      ['traps SIGTERM to spoof trusted and exit 0', { hang: 'trust-on-sigterm', trapHooks: TRUSTED_HOOKS }],
    ]) {
      const fake = makeFakeCodex(w.s, `hang-${label.replace(/[^a-z0-9]/gi, '-')}`, cfg);
      const deadline = firedDeadlineSpawn();
      const pending = checkCodexHooks({ codexPaths: [fake.file], spawn: deadline.spawn, cwd: w.home, timeoutMs });

      await untilReady(deadline, pending, label);
      assert.equal(deadline.calls.length, 1, label);
      assert.equal(deadline.calls[0].options.timeout, timeoutMs, `${label}: deadline is timeoutMs`);
      assert.equal(deadline.calls[0].options.killSignal, 'SIGKILL', `${label}: deadline kills with SIGKILL`);
      deadline.fire();
      const r = await pending;

      assert.equal(r.ok, true, label);
      assert.equal(r.status, 'unknown', `${label}: timed-out child must resolve unknown, never trusted`);
      assertUnknownText(r.text, label);
      assert.equal(deadline.calls[0].child.signalCode, 'SIGKILL', `${label}: child ended by SIGKILL`);

      // checkCodexHooks waits for the child's exit, so it is gone already.
      const pid = fake.readPid();
      assert.ok(pid !== null, `${label}: child started and wrote its pid`);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `${label}: child pid ${pid} is dead`);
    }

    // Through doctor with codexTimeoutMs: stays ok.
    const hangDoc = makeFakeCodex(w.s, 'hang-doctor', { hang: 'ignore-sigterm' });
    const deadline = firedDeadlineSpawn();
    const pendingDoctor = setupMod.doctor({
      harness: 'codex',
      ...w.deps({ codexPaths: [hangDoc.file], codexSpawn: deadline.spawn, codexTimeoutMs: timeoutMs }),
    });
    await untilReady(deadline, pendingDoctor, 'doctor');
    assert.equal(deadline.calls[0].options.timeout, timeoutMs, 'doctor passes codexTimeoutMs as the deadline');
    deadline.fire();
    const d = await pendingDoctor;
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    assert.equal(check(d.harnesses[0], 'hooks')?.ok, true);
    assertUnknownText(check(d.harnesses[0], 'hooks')?.text, 'doctor timeout');
  });

  test('grandchild holding stdout open does not keep Node CLI from exiting on trusted answer or timeout', T, async (t) => {
    requireExport('checkCodexHooks');
    const { w, r: setupRes, expectedGcloudBytes } = await setUpCodex(t);
    const cliUrl = new URL('../../core/cli.js', import.meta.url).href;
    const runner = path.join(w.s.dir, 'doctor-runner.mjs');
    fs.writeFileSync(
      runner,
      `
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { EventEmitter } from 'node:events';
import childProcess, { spawn as spawnChild } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { main } from ${JSON.stringify(cliUrl)};

const cfg = JSON.parse(process.argv[2]);
const id = cfg.id;
const expectedGcloudBytes = Buffer.from(cfg.expectedGcloudBytes, 'base64');

// Answer this world's fake gcloud in-process, matching setup-fakes.js in the
// parent test process: verify the on-disk fixture bytes, options, cwd and
// arguments before answering, preserve AnsweredRun and util.promisify.custom,
// and compute token_expiry from this process's Date.now() so no child clock
// or child deadline decides the gcloud check (2027-01-02).
const GCLOUD_NOISE = 'FAKE-GCLOUD-STDERR WARNING ya29.LEAKED-in-stderr-0123456789\\n';
const GCLOUD_FAILED = 'STDOUT-OF-A-FAILING-RUN ya29.FAKE-access-token-failed\\n';
const KNOWN_OPTIONS = new Set(['env', 'cwd', 'timeout', 'killSignal', 'windowsHide', 'encoding']);

function gcloudAnswer(args, env, cwd) {
  let control;
  try {
    control = JSON.parse(fs.readFileSync(path.resolve(cwd, env.FAKE_GCLOUD_CONTROL), 'utf8'));
  } catch {
    return null;
  }
  if (control === null || typeof control !== 'object') return null;
  try {
    fs.appendFileSync(path.resolve(cwd, env.FAKE_GCLOUD_LOG), JSON.stringify(args) + '\\n');
  } catch {
    return null;
  }
  let stdout = '';
  let stderr = GCLOUD_NOISE;
  let code;
  if (args[0] === 'config' && args[1] === 'get-value' && args[2] === 'account') {
    if (control.account) stdout += control.account + '\\n';
    else stderr += '(unset)\\n';
    code = 0;
  } else if (args[0] === 'config' && args[1] === 'get-value' && args[2] === 'project') {
    if (control.projectExit) {
      stdout += GCLOUD_FAILED;
      code = 1;
    } else if (control.project) {
      stdout += control.project + '\\n';
      code = 0;
    } else {
      stderr += '(unset)\\n';
      code = 0;
    }
  } else if (args[0] === 'config' && args[1] === 'config-helper') {
    const robot = args.some((a) => a.startsWith('--impersonate-service-account='));
    const fail = control.helper === 'fail' || (robot && control.impersonate === 'fail');
    if (fail) {
      stdout += GCLOUD_FAILED;
      code = 1;
    } else {
      stdout += JSON.stringify({
        configuration: { active_configuration: 'default' },
        credential: {
          access_token: 'ya29.FAKE-access-token-' + process.pid + '-abcdefghijklmnop',
          id_token: 'eyJhbGciOiJSUzI1NiJ9.e30.FAKE-id-sig',
          token_expiry: new Date(Date.now() + 3600000).toISOString(),
        },
      }) + '\\n';
      code = 0;
    }
  } else {
    stderr += 'fake gcloud: unexpected command\\n';
    code = 3;
  }
  return { code, stdout, stderr };
}

function knownOptions(options) {
  if (options === undefined || options === null) return true;
  if (typeof options !== 'object') return false;
  if (!Object.keys(options).every((key) => KNOWN_OPTIONS.has(key))) return false;
  if (![undefined, 'utf8', 'utf-8'].includes(options.encoding)) return false;
  if (options.cwd !== undefined && options.cwd !== null) {
    if (typeof options.cwd !== 'string') return false;
    try {
      if (!fs.statSync(options.cwd).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function holds(file, bytes) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return fs.readFileSync(file).equals(bytes);
  } catch {
    return false;
  }
}

function gcloudRun(file, args, options) {
  if (typeof file !== 'string' || file !== cfg.gcloudPath) return null;
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string' && !a.includes('\\0'))) return null;
  if (options === undefined || options === null || !knownOptions(options)) return null;
  const env = options.env;
  if (env === null || typeof env !== 'object') return null;
  if (typeof env.FAKE_GCLOUD_LOG !== 'string' || typeof env.FAKE_GCLOUD_CONTROL !== 'string') return null;
  if (!holds(file, expectedGcloudBytes)) return null;
  return gcloudAnswer(args, env, typeof options.cwd === 'string' ? options.cwd : process.cwd());
}

class AnsweredRun extends EventEmitter {
  pid = undefined;
  killed = false;
  exitCode = null;
  signalCode = null;
  stdin = null;
  stdout = null;
  stderr = null;
  kill() {
    return false;
  }
  end(code) {
    this.exitCode = code;
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

function commandFailed(file, args, { code, stderr }) {
  const cmd = args.length ? file + ' ' + args.join(' ') : file;
  return Object.assign(new Error('Command failed: ' + cmd + '\\n' + stderr), { code, killed: false, signal: null, cmd });
}

function answered(answer, file, args, callback) {
  const run = new AnsweredRun();
  run.once('close', () => {
    if (answer.code === 0) callback(null, answer.stdout, answer.stderr);
    else callback(commandFailed(file, args, answer), answer.stdout, answer.stderr);
  });
  process.nextTick(() => run.end(answer.code));
  return run;
}

function answeredPromise(answer, file, args) {
  const run = new AnsweredRun();
  const promise = new Promise((resolve, reject) => {
    run.once('close', () => {
      const { stdout, stderr } = answer;
      if (answer.code === 0) resolve({ stdout, stderr });
      else reject(Object.assign(commandFailed(file, args, answer), { stdout, stderr }));
    });
  });
  promise.child = run;
  process.nextTick(() => run.end(answer.code));
  return promise;
}

const realExecFile = childProcess.execFile;
const realCustom = realExecFile[util.promisify.custom];
function execFile(file, args, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'function' ? undefined : options;
  const answer = typeof cb === 'function' ? gcloudRun(file, args, opts) : null;
  if (answer) return answered(answer, file, args, cb);
  return Reflect.apply(realExecFile, this, arguments);
}
if (typeof realCustom === 'function') {
  execFile[util.promisify.custom] = function (file, args, options) {
    const answer = gcloudRun(file, args, options);
    if (answer) return answeredPromise(answer, file, args);
    return Reflect.apply(realCustom, this, arguments);
  };
}
childProcess.execFile = execFile;
syncBuiltinESMExports();

// The real child with no timer, as in firedDeadlineSpawn: with cfg.fireOnReady
// the deadline fires once the fake codex is set up, else never.
let asked = null;
const codexSpawn = (file, args, options) => {
  asked = { timeout: options.timeout, killSignal: options.killSignal };
  const untimed = { ...options };
  delete untimed.timeout;
  const child = spawnChild(file, args, untimed);
  let seen = '';
  let fired = false;
  child.stdout.on('data', (chunk) => {
    seen += chunk;
    if (cfg.fireOnReady && !fired && seen.includes(${JSON.stringify(READY_LINE)})) {
      fired = true;
      child.kill(options.killSignal);
    }
  });
  // Says on stderr whether checkCodexHooks has let go of the child's stdout
  // once the child is gone. The microtask runs after checkCodexHooks has put
  // its own exit listener on, so this exit listener runs after it, and this
  // setImmediate after the one that closes its readline.
  queueMicrotask(() => {
    child.once('exit', () => setImmediate(() => {
      process.stderr.write(${JSON.stringify(CLEANUP_PREFIX)} + JSON.stringify({ destroyed: child.stdout.destroyed }) + '\\n');
    }));
  });
  return child;
};
const makePubSub = ({ project }) => ({
  async getSubscription(name) {
    if (name === 'inbox-' + id) {
      return {
        name: 'projects/' + project + '/subscriptions/' + name,
        topic: 'projects/' + project + '/topics/messages',
        filter: 'attributes.to = "' + id + '"',
        pushConfig: {},
        state: 'ACTIVE',
        ackDeadlineSeconds: 60,
        messageRetentionDuration: '604800s',
        expirationPolicy: {},
      };
    }
    if (name === 'dir-' + id) {
      return {
        name: 'projects/' + project + '/subscriptions/' + name,
        topic: 'projects/' + project + '/topics/directory',
        pushConfig: {},
        state: 'ACTIVE',
        ackDeadlineSeconds: 60,
        messageRetentionDuration: '604800s',
        expirationPolicy: {},
      };
    }
    return null;
  },
});

const code = await main(['doctor', '--harness', 'codex'], {
  home: cfg.home,
  env: cfg.env,
  gcloud: 'gcloud',
  makePubSub,
  nodeVersion: '26.11.1',
  username: 'owner',
  hostname: 'mac-mini.local',
  codexPaths: [cfg.codexFile],
  codexSpawn,
  codexTimeoutMs: cfg.codexTimeoutMs,
  // The clock the setup ran on, as w.deps() gives every other doctor call: the
  // card it wrote is not expired, whatever the test process's clock reads.
  now: () => cfg.now,
});
fs.writeFileSync(cfg.askedFile, JSON.stringify(asked));
process.exitCode = code;
`,
    );

    // No time decides here. The grandchild never ends by itself, and the
    // runner reports, once the Codex child is gone, whether checkCodexHooks
    // has let go of its stdout: a CLI that kept the pipe would wait for the
    // grandchild. Then the CLI must exit by itself while the grandchild still
    // lives. The deadline fires on the fake's ready line (after the
    // grandchild's pid is written), or never. A stall is stopped by the test's
    // own limit, which kills the runner and gives no result.
    const scenarios = [
      ['trusted answer while grandchild holds stdout', { hooks: TRUSTED_HOOKS, grandchild: true }, false, TRUSTED_TEXT],
      ['timeout while grandchild holds stdout', { hang: 'ignore-sigterm', grandchild: true }, true, UNKNOWN_TEXT],
    ];
    const codexTimeoutMs = 400;

    for (const [label, fakeCfg, fireOnReady, expectedText] of scenarios) {
      const fake = makeFakeCodex(w.s, `gc-${label.replace(/[^a-z0-9]/gi, '-')}`, fakeCfg);
      const askedFile = path.join(fake.dir, 'asked.json');
      const proc = spawnChild(
        process.execPath,
        [
          runner,
          JSON.stringify({
            id: setupRes.id,
            home: w.home,
            env: w.env,
            gcloudPath: path.join(w.bin, 'gcloud'),
            expectedGcloudBytes,
            codexFile: fake.file,
            codexTimeoutMs,
            fireOnReady,
            askedFile,
            now: w.T,
          }),
        ],
        { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], signal: t.signal, killSignal: 'SIGKILL' },
      );
      t.after(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // already gone
        }
      });
      proc.on('error', () => {});
      let out = '';
      let err = '';
      proc.stdout.setEncoding('utf8').on('data', (chunk) => {
        out += chunk;
      });
      let markCleanup;
      const cleanup = new Promise((resolve) => {
        markCleanup = resolve;
      });
      proc.stderr.setEncoding('utf8').on('data', (chunk) => {
        err += chunk;
        const line = err.split('\n').slice(0, -1).find((l) => l.startsWith(CLEANUP_PREFIX));
        if (line) markCleanup(JSON.parse(line.slice(CLEANUP_PREFIX.length)));
      });
      const closed = new Promise((resolve) => proc.once('close', (code, signal) => resolve({ code, signal })));

      const first = await Promise.race([cleanup.then((c) => ({ cleanup: c })), closed.then((c) => ({ closed: c }))]);
      assert.ok(first.cleanup, `${label}: runner ended before the Codex child was gone: ${JSON.stringify(first.closed)}\nstdout=${out}\nstderr=${err}`);
      assert.equal(first.cleanup.destroyed, true, `${label}: checkCodexHooks still held the Codex child's stdout after the child was gone`);

      const { code, signal } = await closed;
      const gcPid = fake.readGrandchildPid();
      let gcStillAlive = false;
      if (gcPid !== null) {
        try {
          process.kill(gcPid, 0);
          gcStillAlive = true;
        } catch {
          gcStillAlive = false;
        }
        try {
          process.kill(gcPid, 'SIGKILL');
        } catch {
          // already dead
        }
      }

      assert.equal(signal, null, `${label}: runner was killed (${signal})`);
      assert.equal(code, 0, `${label}: stdout=${out}\nstderr=${err}`);
      assert.equal(lastLine(out), 'ok', `${label}: ${out}`);
      assert.ok(out.includes(expectedText), `${label}: expected ${expectedText} in ${out}`);
      assert.deepEqual(
        JSON.parse(fs.readFileSync(askedFile, 'utf8')),
        { timeout: codexTimeoutMs, killSignal: 'SIGKILL' },
        `${label}: doctor asked for the codexTimeoutMs deadline with SIGKILL`,
      );
      assert.ok(gcPid !== null, `${label}: grandchild started and recorded its pid`);
      assert.equal(gcStillAlive, true, `${label}: grandchild was still alive holding stdout when Node CLI exited`);
    }
  });

  test('broken JSON, malformed result.data, premature exit, and spawn error: unknown (not known), ok: true, doctor stays ok', T, async (t) => {
    const checkCodexHooks = requireExport('checkCodexHooks');
    const { w } = await setUpCodex(t);

    const scriptCases = [
      ['broken JSON + exit 0', { brokenJson: '{not json\n', exitCode: 0 }],
      ['non-JSON noise + exit 1', { brokenJson: 'warning: something broke\nstill not json\n', exitCode: 1 }],
      ['premature exit 0', { exitImmediately: 0 }],
      ['premature exit 1', { exitImmediately: 1 }],
      ['malformed result null', { rawResult: null }],
      ['malformed result.data string', { rawResult: { data: 'not-an-array' } }],
      ['malformed entry.hooks string', { rawResult: { data: [{ cwd: w.home, hooks: 'not-an-array' }] } }],
    ];

    for (const [label, cfg] of scriptCases) {
      const fake = makeFakeCodex(w.s, `bad-${label.replace(/[^a-z0-9]/gi, '-')}`, cfg);
      const r = await checkCodexHooks({ codexPaths: [fake.file], cwd: w.home, timeoutMs: NO_DEADLINE_MS });
      assert.equal(r.ok, true, label);
      assert.equal(r.status, 'unknown', label);
      assertUnknownText(r.text, label);
    }

    // Real spawn error: executable script whose shebang interpreter does not exist.
    const badInterpDir = path.join(w.s.dir, 'bad-interp', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin');
    fs.mkdirSync(badInterpDir, { recursive: true });
    const badInterp = path.join(badInterpDir, 'codex');
    fs.writeFileSync(badInterp, `#!${path.join(w.s.dir, 'no-such-interpreter')}\n`);
    fs.chmodSync(badInterp, 0o755);
    const rBad = await checkCodexHooks({ codexPaths: [badInterp], cwd: w.home, timeoutMs: NO_DEADLINE_MS });
    assert.equal(rBad.ok, true, 'bad interpreter');
    assert.equal(rBad.status, 'unknown', 'bad interpreter');
    assertUnknownText(rBad.text, 'bad interpreter');

    // Injected spawn error event (against an existing executable dummy path).
    const dummyCodex = makeDummyExecutable(path.join(w.s.dir, 'err-bin'), 'codex');
    const errMock = makeFakeSpawn({ emitError: Object.assign(new Error('spawn EACCES SECRET-SPAWN-ERR'), { code: 'EACCES' }) });
    const rErr = await checkCodexHooks({
      codexPaths: [dummyCodex],
      spawn: errMock.spawn,
      cwd: w.home,
      timeoutMs: 2000,
    });
    assert.equal(rErr.ok, true);
    assert.equal(rErr.status, 'unknown');
    assertUnknownText(rErr.text, 'spawn error');
    assert.ok(!rErr.text.includes('SECRET-SPAWN-ERR'), 'spawn error detail must not leak');

    const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [badInterp] }) });
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    assert.equal(check(d.harnesses[0], 'hooks')?.ok, true);
  });

  test('JSON-RPC error on initialize or hooks/list: unknown (not known), ok: true, error message never leaked', T, async (t) => {
    const checkCodexHooks = requireExport('checkCodexHooks');
    const { w } = await setUpCodex(t);

    for (const [label, cfg] of [
      ['initialize error', { initError: { code: -32600, message: RPC_ERROR_SENTINEL } }],
      ['hooks/list error', { listError: { code: -32603, message: RPC_ERROR_SENTINEL } }],
    ]) {
      const fake = makeFakeCodex(w.s, `rpc-${label.replace(/[^a-z0-9]/gi, '-')}`, cfg);
      const cap = await captureOutput(() => checkCodexHooks({ codexPaths: [fake.file], cwd: w.home, timeoutMs: NO_DEADLINE_MS }));
      assert.equal(cap.error, undefined, `${label}: ${cap.error}`);
      assert.equal(cap.result.ok, true, label);
      assert.equal(cap.result.status, 'unknown', label);
      assertUnknownText(cap.result.text, label);
      assert.ok(!cap.result.text.includes(RPC_ERROR_SENTINEL), `${label}: text leaked RPC error`);
      assert.ok(!cap.written.includes(RPC_ERROR_SENTINEL), `${label}: stdout/stderr leaked RPC error`);

      const docCap = await captureOutput(() => setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) }));
      assert.equal(docCap.error, undefined);
      assert.equal(docCap.result.ok, true, label);
      assert.ok(!deepText(docCap.result).includes(RPC_ERROR_SENTINEL), `${label}: doctor result leaked RPC error`);
      assert.ok(!docCap.written.includes(RPC_ERROR_SENTINEL), `${label}: doctor output leaked RPC error`);
    }
  });

  describe('another harness (claude-code, orca, antigravity, copilot): doctor adds no hooks check and never spawns codex', () => {
    // Records each `<file> --version` call and passes every execFile call on.
    // The world answers that one of its fake node in this process, with no
    // child (setup-fakes.js), so that no deadline decides the result
    // (2027-01-02). The execFile of before is put back when the test ends.
    // Returns a list with one entry for each such call.
    function watchVersion(t, file) {
      const real = childProcess.execFile;
      const asked = [];
      const stub = t.mock.method(childProcess, 'execFile', (...call) => {
        const [target, args] = call;
        if (target === file && args?.length === 1 && args[0] === '--version') asked.push(target);
        return real(...call);
      });
      // The product imports execFile by name: sync, here and after restoring.
      syncBuiltinESMExports();
      t.after(() => {
        stub.mock.restore();
        syncBuiltinESMExports();
      });
      return asked;
    }

    for (const harness of OTHER_HARNESSES) {
      test(harness, T, async (t) => {
        const w = world(t);
        const n26 = w.fakeNode('node26', 'v26.1.0');
        const env = { ...w.env, PATH: [n26, w.bin].join(path.delimiter) };
        const asked = watchVersion(t, path.join(n26, 'node'));

        // setup gets the same ways to reach Codex as doctor, so that a call of
        // either one shows.
        const fake = makeFakeCodex(w.s, `unused-${harness}`, {
          hooks: [{ key: HOOK_PRE, enabled: false, trustStatus: 'modified' }],
        });
        let spawnCount = 0;
        const deps = w.deps({
          env,
          codexPaths: [fake.file],
          codexSpawn: () => {
            spawnCount += 1;
            assert.fail(`codexSpawn must not be called for ${harness}`);
          },
        });

        const r = await setupMod.setup({ harness, ...deps });
        assert.equal(r.ok, true, `${harness} setup: ${JSON.stringify(r.problems)}`);
        assert.equal(spawnCount, 0, `${harness} setup must never spawn codex`);
        assert.deepEqual(fake.readLog(), [], `${harness} setup must never execute codex`);
        // claude-code needs no Node version; if the others stop asking this
        // way, the world's answer in this process no longer keeps the clock out.
        if (harness !== 'claude-code') assert.ok(asked.length > 0, `${harness} setup asked the fake node for its version`);

        const d = await setupMod.doctor({ harness, ...deps });
        assert.equal(d.ok, true, `${harness} doctor: ${JSON.stringify(d.problems)}`);
        assert.equal(check(d.harnesses[0], 'hooks'), undefined, `${harness} must have no hooks check`);
        assert.equal(spawnCount, 0, `${harness} must never spawn codex`);
        assert.deepEqual(fake.readLog(), [], `${harness} must never execute codex`);
      });
    }

    test('mixed doctor (no --harness): codex gets hooks, claude-code does not', T, async (t) => {
      const w = world(t);
      await setupMod.setup({ harness: 'claude-code', ...w.deps() });
      await setupMod.setup({ harness: 'codex', ...w.deps() });
      const fake = makeFakeCodex(w.s, 'mixed-trusted', { hooks: TRUSTED_HOOKS });
      const d = await setupMod.doctor(codexDeps(w, { codexPaths: [fake.file] }));
      assert.equal(d.ok, true, JSON.stringify(d.problems));
      const claude = d.harnesses.find((x) => x.harness === 'claude-code');
      const codex = d.harnesses.find((x) => x.harness === 'codex');
      assert.equal(check(claude, 'hooks'), undefined, 'claude-code has no hooks check');
      assert.equal(check(codex, 'hooks')?.ok, true, 'codex has hooks check');
    });
  });

  describe('child stderr is never shown in checkCodexHooks, doctor, CLI, or OS fd 1/2 across trusted, modified, and error runs', () => {
    const modes = [
      ['trusted', { hooks: TRUSTED_HOOKS, stderrNoise: STDERR_SENTINEL, stderrOnReq: STDERR_SENTINEL }],
      [
        'modified',
        {
          hooks: [
            { key: HOOK_PRE, enabled: true, trustStatus: 'modified' },
            { key: HOOK_PROMPT, enabled: true, trustStatus: 'modified' },
          ],
          stderrNoise: STDERR_SENTINEL,
          stderrOnReq: STDERR_SENTINEL,
        },
      ],
      ['exit error', { exitImmediately: 1, stderrNoise: STDERR_SENTINEL }],
    ];

    for (const [label, cfg] of modes) {
      test(label, T, async (t) => {
        const checkCodexHooks = requireExport('checkCodexHooks');
        const { w } = await setUpCodex(t);
        const fake = makeFakeCodex(w.s, `stderr-${label.replace(/\s+/g, '-')}`, cfg);

        // 1. Direct call with JS output capture.
        const cap = await captureOutput(() => checkCodexHooks({ codexPaths: [fake.file], cwd: w.home, timeoutMs: NO_DEADLINE_MS }));
        assert.equal(cap.error, undefined, label);
        assert.ok(!deepText(cap.result).includes(STDERR_SENTINEL), `${label}: result leaked child stderr`);
        assert.ok(!cap.written.includes(STDERR_SENTINEL), `${label}: captured output leaked child stderr`);

        // 2. Real subprocess capturing OS fd 1 and fd 2 (catches stdio[2] === 'inherit').
        const setupUrl = new URL('../../core/setup.js', import.meta.url).href;
        const probe = await runModule(
          t,
          `import { checkCodexHooks } from ${JSON.stringify(setupUrl)};
           const r = await checkCodexHooks({ codexPaths: [${JSON.stringify(fake.file)}], cwd: ${JSON.stringify(w.home)}, timeoutMs: ${NO_DEADLINE_MS} });
           process.stdout.write(JSON.stringify(r));`,
        );
        assert.equal(probe.status, 0, `${label} probe failed: ${probe.stderr}`);
        assert.ok(!probe.stdout.includes(STDERR_SENTINEL), `${label}: OS stdout leaked child stderr`);
        assert.ok(!probe.stderr.includes(STDERR_SENTINEL), `${label}: OS stderr leaked child stderr (is stdio[2] ignored?)`);

        // 3. Through doctor and CLI.
        const docCap = await captureOutput(() => setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) }));
        assert.equal(docCap.error, undefined, label);
        assert.ok(!deepText(docCap.result).includes(STDERR_SENTINEL), `${label}: doctor result leaked child stderr`);
        assert.ok(!docCap.written.includes(STDERR_SENTINEL), `${label}: doctor output leaked child stderr`);

        const c = await cli(w, ['doctor', '--harness', 'codex'], { codexPaths: [fake.file] });
        assert.ok(!c.out.includes(STDERR_SENTINEL), `${label}: CLI stdout leaked child stderr`);
        assert.ok(!c.err.includes(STDERR_SENTINEL), `${label}: CLI stderr leaked child stderr`);
      });
    }
  });
});

// ================================================================ Codex no-ticket guidance

const C1 = '44000000-0000-4000-8000-0000000000c1';
const C2 = '44000000-0000-4000-8000-0000000000c2';
const PROJECT = 'heyfleet-test';
const QUIET = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 60_000, pollMs: 20, retryMs: 1000, minEmptyGapMs: 10 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests');
  },
  async accessToken() {
    throw new Error('no access token in these tests');
  },
};

function makeDirectTools(t, { address = 'owner/mac-a/codex' } = {}) {
  const ctx = setupStore(t, { prefix: 'issue110-tools-' });
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address,
    account: ACCOUNT_A,
    robot: null,
    submitTimeoutMs: 2000,
    pollMs: 10,
    kick: () => {},
    clock: () => NOW,
    log: () => {},
  });
  return { ...ctx, tools };
}

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

async function startHarnessServer(t, harness) {
  const s = scratch(t, `issue110-srv-${harness}-`);
  const home = path.join(s.dir, 'home');
  const dir = path.join(home, '.heyfleet', harness);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fields = { v: 1, id: hex(A.id), xwingSeed: hex(A.xwingSeed), ed25519Seed: hex(A.ed25519Seed), mldsaSeed: hex(A.mldsaSeed) };
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify(fields) + '\n', { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ v: 1, harness, person: 'owner', machine: 'mac-a', project: PROJECT, account: ACCOUNT_A, robot: null }, null, 2) + '\n',
  );
  const store = openStore(path.join(dir, 'store.db'));
  s.onCleanup(() => store.close());
  befriendOn(store, A, B, { now: Date.now() - DAY, cardOpts: { now: Date.now() - DAY } });
  const lease = new Lease(store, { holder: 'test', takeoverMs: 600_000, renewMs: 60_000 });
  assert.equal(lease.tryAcquire(), true, 'set-up: test holds the lease');
  s.onCleanup(() => lease.release());

  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 15_000 });
  const server = await startToolServer({
    harness,
    home,
    input,
    output,
    pubsub: fakeGoogle().client('server'),
    tokens: TOKENS,
    certs,
    mailroom: QUIET,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 5000, `${harness} closed`);
  });
  await client.initialize();
  return { s, home, dir, store, client, server };
}

describe('Codex no-ticket guidance in createTools', () => {
  test('Codex whoami with name or bot and no ticket keeps existing text and explains hooks + Settings > Hooks (no "bot" word)', T, async (t) => {
    const { tools } = makeDirectTools(t, { address: 'owner/mac-a/codex' });
    for (const args of [{ name: 'kq' }, { bot: 'kq' }]) {
      for (const calling of [undefined, {}, { chat: null }, { chat: '' }]) {
        const out = await tools.whoami(args, calling);
        assert.equal(out.status, 'no-identity', `${JSON.stringify(args)} ${JSON.stringify(calling)}`);
        assert.equal(out.identity, null);
        assert.match(out.text, /not set: this harness did not say which chat calls/i, out.text);
        assertCodexNoTicketGuidance(out.text, `codex whoami ${JSON.stringify(args)}`);
      }
    }
  });

  test('Codex inbox with no ticket keeps existing text and explains hooks + Settings > Hooks (no "bot" word)', T, async (t) => {
    const { tools } = makeDirectTools(t, { address: 'owner/mac-a/codex' });
    for (const calling of [undefined, {}, { chat: null }, { chat: '' }]) {
      const out = await tools.inbox({}, calling);
      assert.equal(out.status, 'no-identity', JSON.stringify(calling));
      assert.deepEqual(out.notices, []);
      assert.match(out.text, /this chat has no name/i, out.text);
      assertCodexNoTicketGuidance(out.text, `codex inbox ${JSON.stringify(calling)}`);
    }
  });

  test('Codex inbox WITH a valid ticket (chat has no name yet) keeps its text on a chat with no name and does NOT mention hooks or Settings > Hooks', T, async (t) => {
    const { store, tools } = makeDirectTools(t, { address: 'owner/mac-a/codex' });
    setChat(store, { chat: C2, bot: 'other', now: NOW });
    const out = await tools.inbox({}, { chat: C1 });
    assert.equal(out.status, 'no-identity');
    assert.deepEqual(out.notices, []);
    assert.match(out.text, /this chat has no name/i, out.text);
    assert.doesNotMatch(out.text, /Settings > Hooks/, out.text);
    assert.doesNotMatch(out.text, /\bhooks?\b/i, out.text);
    assert.doesNotMatch(out.text, FORBIDDEN_BOT_WORDS, out.text);
  });

  test('other harnesses (claude-code, orca, antigravity, copilot): whoami and inbox without a ticket stay unchanged (no hooks or Settings > Hooks)', T, async (t) => {
    for (const harness of OTHER_HARNESSES) {
      const { tools } = makeDirectTools(t, { address: `owner/mac-a/${harness}` });
      for (const args of [{ name: 'kq' }, { bot: 'kq' }]) {
        const who = await tools.whoami(args, { chat: null });
        assert.equal(who.status, 'no-identity', harness);
        assert.match(who.text, /not set: this harness did not say which chat calls/i, who.text);
        assert.doesNotMatch(who.text, /Settings > Hooks/, `${harness} whoami`);
        assert.doesNotMatch(who.text, /\bhooks?\b/i, `${harness} whoami`);
      }
      const inb = await tools.inbox({}, { chat: null });
      assert.equal(inb.status, 'no-identity', harness);
      assert.match(inb.text, /this chat has no name/i, inb.text);
      assert.doesNotMatch(inb.text, /Settings > Hooks/, `${harness} inbox`);
      assert.doesNotMatch(inb.text, /\bhooks?\b/i, `${harness} inbox`);
    }
  });
});

describe('Codex no-ticket guidance through startToolServer (MCP)', () => {
  test('Codex MCP server: whoami and inbox without ticket (or forged ticket) explain hooks + Settings > Hooks; inbox with valid ticket for unnamed chat does not', T, async (t) => {
    const h = await startHarnessServer(t, 'codex');

    for (const extra of [{}, { chat_ticket: '0123456789abcdef0123456789abcdef' }]) {
      for (const args of [{ name: 'kq' }, { bot: 'kq' }]) {
        const who = await h.client.text('whoami', { ...args, ...extra });
        assert.match(who, /not set: this harness did not say which chat calls/i, who);
        assertCodexNoTicketGuidance(who, `codex MCP whoami ${JSON.stringify(args)}`);
      }
      const inb = await h.client.text('inbox', { ...extra });
      assert.match(inb, /this chat has no name/i, inb);
      assertCodexNoTicketGuidance(inb, 'codex MCP inbox no ticket');
    }

    // Valid ticket for a chat that has not called whoami yet: hooks DID run.
    const validTicket = issueTicket(h.store, { chat: C1 });
    const inbWithTicket = await h.client.text('inbox', { chat_ticket: validTicket });
    assert.match(inbWithTicket, /this chat has no name/i, inbWithTicket);
    assert.doesNotMatch(inbWithTicket, /Settings > Hooks/, inbWithTicket);
    assert.doesNotMatch(inbWithTicket, /\bhooks?\b/i, inbWithTicket);
    assert.doesNotMatch(inbWithTicket, FORBIDDEN_BOT_WORDS, inbWithTicket);
  });

  test('other harnesses over MCP (claude-code, orca, antigravity, copilot): whoami and inbox without ticket do NOT mention hooks or Settings > Hooks', T, async (t) => {
    for (const harness of OTHER_HARNESSES) {
      const h = await startHarnessServer(t, harness);
      const who = await h.client.text('whoami', { name: 'kq' });
      assert.match(who, /not set: this harness did not say which chat calls/i, `${harness}: ${who}`);
      assert.doesNotMatch(who, /Settings > Hooks/, `${harness} MCP whoami`);
      assert.doesNotMatch(who, /\bhooks?\b/i, `${harness} MCP whoami`);

      const inb = await h.client.text('inbox', {});
      assert.match(inb, /this chat has no name/i, `${harness}: ${inb}`);
      assert.doesNotMatch(inb, /Settings > Hooks/, `${harness} MCP inbox`);
      assert.doesNotMatch(inb, /\bhooks?\b/i, `${harness} MCP inbox`);
    }
  });
});
