// Tests that the Orca plugin's worker starts the reopener
// (bin/reopen.js) every reopenEveryMs, one pass at a time; and parseIdle of
// bin/reopen.js.
//
// Covered: bin/reopen.js, parseIdle;
//   startWorker: reopenScript, reopenEveryMs; the node of node-path;
//   stdio; no two passes at once, the next after `close`; no pass without
//   node-path; skip lines logged once; stop() ends a running pass.
// Spec: openspec/specs/harness-plugins/spec.md "A stopped Claude Code home chat is
//   reopened when the Mac is idle" (every 5 minutes, no two passes at once);
//   docs/design.md "What is built" (Who; A pass).
//
// Orca's host and spawn are stand-ins, as in worker.test.js: spawn hands back
// a fake child, with a stream for each stdio entry given as 'pipe' and null
// for 'ignore', as Node's spawn does. A pass is a spawn whose args hold the
// reopen script; the mailroom is a spawn whose args hold the mailroom script.
// parseIdle is loaded in a child process with a scratch HOME and an empty
// PATH, so that even an import that ran a pass could reach nothing real.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn as spawnReal } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scratch, waitFor, sleep, repoRoot } from '../../core/helpers/procs.js';
import { within, pluginDir } from './helpers.js';

const WORKER = path.join(repoRoot, 'plugins', 'orca', 'worker.mjs');
const REOPEN_BIN = path.join(repoRoot, 'plugins', 'orca', 'bin', 'reopen.js');
const loadWorker = () => import(pathToFileURL(WORKER).href);
const T = { timeout: 30_000 };

// A child process stand-in. 'pipe' entries get a stream, 'ignore' entries null.
function fakeChild(stdio) {
  const io = Array.isArray(stdio) ? stdio : [stdio ?? 'pipe', stdio ?? 'pipe', stdio ?? 'pipe'];
  const child = new EventEmitter();
  child.stdin = io[0] === 'ignore' ? null : new PassThrough();
  child.stdout = io[1] === 'ignore' ? null : new PassThrough();
  child.stderr = io[2] === 'ignore' ? null : new PassThrough();
  child.pid = 50000 + Math.floor(Math.random() * 1000);
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.closed = false;
  child.exited = false;
  // 'exit' only (the streams may still be open).
  child.exitOnly = (code = 0, signal = null) => {
    if (child.exited) return;
    child.exited = true;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  // 'close' after 'exit', with the streams ended.
  child.close = (code = 0, signal = null) => {
    if (child.closed) return;
    child.exitOnly(code, signal);
    for (const s of [child.stdin, child.stdout, child.stderr]) if (s && !s.writableEnded) s.end();
    child.closed = true;
    setImmediate(() => child.emit('close', child.exitCode, child.signalCode));
  };
  // Writes lines to its standard error, then exits and closes.
  child.finish = (lines = [], code = 0) => {
    if (lines.length > 0) child.stderr?.write(lines.map((l) => `${l}\n`).join(''));
    setImmediate(() => child.close(code, null));
  };
  child.kill = (signal = 'SIGTERM') => {
    child.kills.push(signal);
    setImmediate(() => child.close(null, signal));
    return true;
  };
  return child;
}

function world(t, { nodePath = true } = {}) {
  const s = scratch(t, 'issue65-worker-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const node = path.join(s.dir, 'node26', 'node');
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.writeFileSync(node, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(node, 0o755);
  const nodePathFile = path.join(home, '.heyfleet', 'orca', 'node-path');
  const writeNodePath = () => {
    fs.mkdirSync(path.dirname(nodePathFile), { recursive: true });
    fs.writeFileSync(nodePathFile, `${node}\n`);
  };
  if (nodePath) writeNodePath();
  const mailroomScript = path.join(s.dir, 'plugin', 'bin', 'mailroom.js');
  const reopenScript = path.join(s.dir, 'plugin', 'bin', 'reopen.js');
  const spawned = []; // { command, args, options, child, at, kind }
  const overlaps = [];
  // What a new pass does when spawned (default: nothing until the test acts).
  const w = { onPass: null };
  const spawn = (command, args = [], options = {}) => {
    const child = fakeChild(options.stdio);
    const kind = args.includes(reopenScript) || args.includes(REOPEN_BIN) ? 'pass' : args.includes(mailroomScript) ? 'mailroom' : 'other';
    if (kind === 'pass') {
      const running = spawned.filter((x) => x.kind === 'pass' && !x.child.closed);
      if (running.length > 0) overlaps.push(`a pass was spawned while ${running.length} pass(es) had not closed`);
    }
    const entry = { command, args, options, child, at: Date.now(), kind };
    spawned.push(entry);
    if (kind === 'pass' && w.onPass) setImmediate(() => w.onPass(entry));
    return child;
  };
  const host = {
    async call(method) {
      throw new Error(`no stand-in for ${method}`);
    },
  };
  const logs = [];
  const workers = [];
  const start = async (opts = {}) => {
    const { startWorker } = await loadWorker();
    const worker = startWorker({ host, home, mailroomScript, reopenScript, spawn, restartMs: 100, checkEveryMs: 20, log: (line) => logs.push(line), ...opts });
    workers.push(worker);
    return worker;
  };
  s.onCleanup(async () => {
    t.mock.timers.reset();
    const stops = workers.map((x) => x.stop());
    for (const { child } of spawned) child.close(null, 'SIGKILL');
    await Promise.all(stops);
  });
  const passes = () => spawned.filter((x) => x.kind === 'pass');
  Object.assign(w, { s, home, node, writeNodePath, mailroomScript, reopenScript, spawned, overlaps, logs, start, passes });
  return w;
}

// ------------------------------------------------------------ the passes

test('a pass is spawned every reopenEveryMs with the node of node-path and the reopen script; the first one reopenEveryMs after start, not at once', T, async (t) => {
  const w = world(t);
  w.onPass = (p) => p.child.finish([]); // each pass ends at once
  await w.start({ reopenEveryMs: 300 });
  await sleep(150);
  assert.equal(w.passes().length, 0, 'no pass before reopenEveryMs');
  await waitFor(() => w.passes().length >= 3, { timeoutMs: 5000, what: 'three passes' });
  const [p1, p2, p3] = w.passes();
  for (const p of [p1, p2, p3]) {
    assert.equal(p.command, w.node, 'the node of node-path');
    assert.deepEqual(p.args, [w.reopenScript], 'node <reopenScript>');
    const stdio = p.options.stdio;
    assert.ok(Array.isArray(stdio), `stdio is an array: ${JSON.stringify(stdio)}`);
    assert.equal(stdio[2], 'pipe', 'standard error is read');
    assert.ok(['ignore', 'pipe'].includes(stdio[0]) && ['ignore', 'pipe'].includes(stdio[1]), JSON.stringify(stdio));
  }
  const gap1 = p2.at - p1.at;
  const gap2 = p3.at - p2.at;
  assert.ok(gap1 >= 250 && gap2 >= 250, `about reopenEveryMs apart (${gap1} ms, ${gap2} ms)`);
  assert.deepEqual(w.overlaps, []);
});

test('the mailroom is still spawned at once, once, with the mailroom script, beside the passes', T, async (t) => {
  const w = world(t);
  w.onPass = (p) => p.child.finish([]);
  await w.start({ reopenEveryMs: 150 });
  await waitFor(() => w.spawned.some((x) => x.kind === 'mailroom'), { timeoutMs: 3000, what: 'the mailroom' });
  await waitFor(() => w.passes().length >= 2, { timeoutMs: 5000, what: 'two passes' });
  const mailrooms = w.spawned.filter((x) => x.kind === 'mailroom');
  assert.equal(mailrooms.length, 1, 'one mailroom child');
  assert.equal(mailrooms[0].command, w.node);
  assert.ok(!mailrooms[0].args.includes(w.reopenScript));
  assert.ok(w.spawned.indexOf(mailrooms[0]) < w.spawned.indexOf(w.passes()[0]), 'the mailroom started first');
});

test('the default reopenScript is <plugin>/bin/reopen.js', T, async (t) => {
  const w = world(t);
  const { startWorker } = await loadWorker();
  const spawned = [];
  const worker = startWorker({
    host: { call: async () => ({}) },
    home: w.home,
    mailroomScript: w.mailroomScript,
    spawn: (command, args = [], options = {}) => {
      const child = fakeChild(options.stdio);
      spawned.push({ command, args, child });
      if (args.includes(REOPEN_BIN)) setImmediate(() => child.finish([]));
      return child;
    },
    reopenEveryMs: 100,
    restartMs: 100,
    checkEveryMs: 20,
    log: () => {},
  });
  w.s.onCleanup(async () => {
    const stopped = worker.stop();
    for (const { child } of spawned) child.close(null, 'SIGKILL');
    await stopped;
  });
  await waitFor(() => spawned.some((x) => x.args.includes(REOPEN_BIN)), { timeoutMs: 5000, what: 'a pass with the default script' });
  assert.equal(REOPEN_BIN, path.join(pluginDir, 'bin', 'reopen.js'));
  const pass = spawned.find((x) => x.args.includes(REOPEN_BIN));
  assert.equal(pass.command, w.node);
});

test('the default reopenEveryMs is 300 000 ms (mock clock): no pass at 299 999 ms, a pass at 300 000 ms', T, async (t) => {
  const w = world(t);
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const turns = async (n) => {
    for (let i = 0; i < n; i += 1) await turn();
  };
  const { startWorker } = await loadWorker();
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const worker = startWorker({ host: { call: async () => ({}) }, home: w.home, mailroomScript: w.mailroomScript, reopenScript: w.reopenScript, spawn: (command, args, options) => {
    const child = fakeChild(options?.stdio);
    w.spawned.push({ command, args, options, child, kind: args.includes(w.reopenScript) ? 'pass' : 'mailroom' });
    return child;
  }, restartMs: 100, checkEveryMs: 20, log: () => {} });
  w.s.onCleanup(async () => {
    t.mock.timers.reset();
    const stopped = worker.stop();
    for (const { child } of w.spawned) child.close(null, 'SIGKILL');
    await stopped;
  });
  await turns(50);
  t.mock.timers.tick(299_999);
  await turns(200);
  assert.equal(w.passes().length, 0, 'no pass at 299 999 ms');
  t.mock.timers.tick(1);
  await turns(200);
  assert.equal(w.passes().length, 1, 'one pass at 300 000 ms');
});

test('no two passes at once: a pass still running when the next is due delays it; the next starts when the running one closes, not before', T, async (t) => {
  const w = world(t);
  await w.start({ reopenEveryMs: 200 });
  await waitFor(() => w.passes().length >= 1, { timeoutMs: 3000, what: 'the first pass' });
  await sleep(800); // four due times pass while the first runs
  assert.equal(w.passes().length, 1, 'no second pass while the first runs');

  // 'exit' alone is not enough: the next waits for 'close'.
  const first = w.passes()[0].child;
  first.exitOnly(0, null);
  await sleep(300);
  assert.equal(w.passes().length, 1, 'no second pass between exit and close');

  const closedAt = Date.now();
  first.close(0, null);
  await waitFor(() => w.passes().length >= 2, { timeoutMs: 3000, what: 'the delayed pass' });
  const delay = w.passes()[1].at - closedAt;
  assert.ok(delay < 150, `the delayed pass starts when the running one closes (${delay} ms after), not a full reopenEveryMs later`);
  await sleep(100);
  assert.equal(w.passes().length, 2, 'one delayed pass, not one per missed due time');
  assert.deepEqual(w.overlaps, []);
});

test('no node-path: no pass is spawned; once node-path is there, a pass starts at a later due time', T, async (t) => {
  const w = world(t, { nodePath: false });
  w.onPass = (p) => p.child.finish([]);
  await w.start({ reopenEveryMs: 100 });
  await sleep(500); // five due times
  assert.deepEqual(w.spawned, [], 'nothing spawned');
  w.writeNodePath();
  await waitFor(() => w.passes().length >= 1, { timeoutMs: 3000, what: 'a pass after node-path appears' });
  assert.equal(w.passes()[0].command, w.node);
});

test('each standard error line of a pass is logged; a line starting "heyfleet reopen: skip" only the first time that exact line is seen', T, async (t) => {
  const w = world(t);
  const SKIP_A = 'heyfleet reopen: skip sess-kq: archived';
  const SKIP_B = 'heyfleet reopen: skip sess-qa: process alive';
  const OPENED = 'heyfleet reopen: opened sess-zz local_zz';
  const OTHER = 'heyfleet reopen: could not read the screen';
  const script = [
    [SKIP_A, OPENED],
    [SKIP_A, OTHER, OPENED],
    [SKIP_A, SKIP_B],
  ];
  w.onPass = (p) => {
    const n = w.passes().indexOf(p);
    p.child.finish(script[n] ?? []);
  };
  await w.start({ reopenEveryMs: 100 });
  await waitFor(() => w.passes().length >= 4, { timeoutMs: 5000, what: 'four passes' });
  await waitFor(() => w.logs.filter((l) => l === SKIP_B).length >= 1, { timeoutMs: 3000, what: 'the third pass\'s lines' });
  const count = (line) => w.logs.filter((l) => l === line).length;
  assert.equal(count(SKIP_A), 1, `the same skip line once: ${JSON.stringify(w.logs)}`);
  assert.equal(count(SKIP_B), 1, 'another skip line, once');
  assert.equal(count(OPENED), 2, 'an opened line each time');
  assert.equal(count(OTHER), 1);
});

test('stop() ends a running pass with SIGTERM and starts no more', T, async (t) => {
  const w = world(t);
  const worker = await w.start({ reopenEveryMs: 100 });
  await waitFor(() => w.passes().length >= 1, { timeoutMs: 3000, what: 'a pass' });
  const pass = w.passes()[0].child;
  await within(worker.stop(), 5000, 'stop()');
  assert.ok(pass.kills.includes('SIGTERM'), `the pass got SIGTERM (${JSON.stringify(pass.kills)})`);
  const n = w.spawned.length;
  await sleep(500); // five due times
  assert.equal(w.spawned.length, n, 'nothing spawned after stop()');
});

test('stop() between passes starts no more', T, async (t) => {
  const w = world(t);
  w.onPass = (p) => p.child.finish([]);
  const worker = await w.start({ reopenEveryMs: 100 });
  await waitFor(() => w.passes().length >= 1 && w.passes()[0].child.closed, { timeoutMs: 3000, what: 'a finished pass' });
  await within(worker.stop(), 5000, 'stop()');
  const n = w.passes().length;
  await sleep(400);
  assert.equal(w.passes().length, n, 'no pass after stop()');
});

// ------------------------------------------------------------ parseIdle (bin/reopen.js)

const IOREG = `+-o IOHIDSystem  <class IOHIDSystem, id 0x100000abc, registered, matched, active, busy 0 (0 ms), retain 30>
    {
      "IOClass" = "IOHIDSystem"
      "HIDParameters" = {"HIDClickTime"=500000000}
      "IOProviderClass" = "IOResources"
    |   "HIDIdleTime" = 712345678901
      "IOMatchCategory" = "IOHID"
    }
`;
const IOREG_NONE = `+-o IOHIDSystem  <class IOHIDSystem, id 0x100000abc>
    {
      "IOClass" = "IOHIDSystem"
    }
`;

// Imports bin/reopen.js in a child with a scratch HOME and no PATH, calls
// parseIdle on each sample, and prints the results as JSON on one line.
async function parseInChild(t, samples) {
  const s = scratch(t, 'issue65-parse-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const code = `
    const m = await import(${JSON.stringify(pathToFileURL(REOPEN_BIN).href)});
    const samples = JSON.parse(process.argv[1]);
    const out = typeof m.parseIdle === 'function' ? samples.map((x) => m.parseIdle(x)) : 'no parseIdle export';
    process.stdout.write('RESULT ' + JSON.stringify(out) + '\\n');
  `;
  const child = spawnReal(process.execPath, ['--input-type=module', '-e', code, JSON.stringify(samples)], {
    cwd: s.dir,
    env: { HOME: home, PATH: path.join(s.dir, 'no-bin') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.once('close', (c, sig) => resolve({ code: c, signal: sig })));
  s.onCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const done = await within(exited, 15_000, 'the child to exit');
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, `the import ran nothing that ended the child first (code ${done.code}, stdout ${JSON.stringify(stdout)}, stderr ${JSON.stringify(stderr)})`);
  assert.ok(!stderr.includes('heyfleet reopen'), `importing bin/reopen.js runs no pass (stderr ${JSON.stringify(stderr)})`);
  return JSON.parse(line.slice('RESULT '.length));
}

test('parseIdle: HIDIdleTime in ns from ioreg output, as whole milliseconds rounded down; null when there is none', T, async (t) => {
  const out = await parseInChild(t, [
    IOREG,
    IOREG_NONE,
    '',
    '    |   "HIDIdleTime" = 0\n',
    '    |   "HIDIdleTime" = 999999\n',
    '    |   "HIDIdleTime" = 600000000000\n',
  ]);
  assert.deepEqual(out, [712345, null, null, 0, 0, 600000]);
});
