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
// Time and cleanup (2027-01-01): no real time decides any result here. Every
// worker test runs on its own mock clock (Date, setTimeout, setInterval and
// performance.now synced into builtin ESM exports), passes `now` into
// startWorker, settles promise chains on real setImmediate turns, and bounds
// worker.stop() on the mock clock. Fake child async close/finish/kill callbacks
// use real setImmediate so they do not stall on mock timers. parseIdle runs in
// a child process with a static script and process.argv inputs, waited for by
// its 'close' or 'error' event with no bound but the test's own timeout
// (2027-01-02: a real-time limit there failed the test when timers run short).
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
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn as spawnReal } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scratch, repoRoot } from '../../core/helpers/procs.js';
import { pluginDir } from './helpers.js';

const WORKER = path.join(repoRoot, 'plugins', 'orca', 'worker.mjs');
const REOPEN_BIN = path.join(repoRoot, 'plugins', 'orca', 'bin', 'reopen.js');
const loadWorker = () => import(pathToFileURL(WORKER).href);
const T = { timeout: 30_000 };
const START = new Date(2026, 11, 31, 12, 0, 0, 0).getTime();
const STOP_LIMIT_MS = 5_000;
const STOP_CLEANUP_LIMIT_MS = 15_000;
const OS_LONG = 15_000; // real-time limit on the cleanup of fake children only

// Real timers captured before any test enables Node's mock timers.
const realSetImmediate = setImmediate;
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const TURNS = 6;

const realWithin = (promise, ms, what) => {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => realClearTimeout(timer)),
    new Promise((_, reject) => {
      timer = realSetTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
    }),
  ]);
};

const formatReason = (reason) => (reason instanceof Error ? reason.stack ?? reason.message : String(reason));
const failWithReason = (what, reason) => {
  assert.fail(`${what} rejected: ${formatReason(reason)}`);
};
const rethrowFailure = (what, reason) => {
  if (reason instanceof Error) throw reason;
  assert.fail(`${what} failed: ${formatReason(reason)}`);
};

function ownClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: START });
  const perfNow = t.mock.method(performance, 'now', () => Date.now() - START);
  syncBuiltinESMExports();
  t.after(() => {
    perfNow.mock.restore();
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  const clock = {
    async settle() {
      for (let i = 0; i < TURNS; i += 1) await turn();
    },
    async tick(ms) {
      t.mock.timers.tick(ms);
      await clock.settle();
    },
    async advance(totalMs, { stepMs = 20 } = {}) {
      await clock.settle();
      let moved = 0;
      while (moved < totalMs) {
        const step = Math.min(stepMs, totalMs - moved);
        moved += step;
        await clock.tick(step);
      }
    },
    async until(done, limitMs, { stepMs = 20 } = {}) {
      await clock.settle();
      let moved = 0;
      while (!done() && moved < limitMs) {
        const step = Math.min(stepMs, limitMs - moved);
        moved += step;
        await clock.tick(step);
      }
      return Boolean(done());
    },
    async runDue(action, what, limitMs = STOP_LIMIT_MS) {
      const outcome = { settled: false, rejected: false, reason: undefined };
      let promise;
      try {
        promise = typeof action === 'function' ? action() : action;
      } catch (reason) {
        outcome.settled = true;
        outcome.rejected = true;
        outcome.reason = reason;
      }
      if (!outcome.settled) {
        Promise.resolve(promise).then(
          () => { outcome.settled = true; },
          (reason) => {
            outcome.settled = true;
            outcome.rejected = true;
            outcome.reason = reason;
          },
        );
        const finished = await clock.until(() => outcome.settled, limitMs, { stepMs: 20 });
        assert.equal(finished, true, `${what} did not finish within ${limitMs} ms`);
      }
      if (outcome.rejected) failWithReason(what, outcome.reason);
    },
  };
  return clock;
}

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
  let resolveCloseEmitted;
  child.closeEmitted = new Promise((resolve) => {
    resolveCloseEmitted = resolve;
  });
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
    realSetImmediate(() => {
      try {
        child.emit('close', child.exitCode, child.signalCode);
      } finally {
        resolveCloseEmitted();
      }
    });
  };
  // Writes lines to its standard error, then exits and closes.
  child.finish = (lines = [], code = 0) => {
    if (lines.length > 0) child.stderr?.write(lines.map((l) => `${l}\n`).join(''));
    realSetImmediate(() => child.close(code, null));
  };
  child.kill = (signal = 'SIGTERM') => {
    child.kills.push(signal);
    realSetImmediate(() => child.close(null, signal));
    return true;
  };
  return child;
}

function world(t, { nodePath = true } = {}) {
  const s = scratch(t, 'issue65-worker-');
  const clock = ownClock(t);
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
    if (kind === 'pass' && w.onPass) realSetImmediate(() => w.onPass(entry));
    return child;
  };
  const host = {
    async call(method) {
      throw new Error(`no stand-in for ${method}`);
    },
  };
  const logs = [];
  const workers = [];
  const stopPromises = new WeakMap();
  const stop = (worker, limitMs = STOP_LIMIT_MS) => {
    if (!stopPromises.has(worker)) {
      stopPromises.set(worker, clock.runDue(() => worker.stop(), 'worker.stop()', limitMs));
    }
    return stopPromises.get(worker);
  };
  const start = async (opts = {}) => {
    const { startWorker } = await loadWorker();
    const worker = startWorker({
      host, home, mailroomScript, reopenScript, spawn, restartMs: 100, checkEveryMs: 20,
      now: () => Date.now() - START,
      log: (line) => logs.push(line),
      ...opts,
    });
    workers.push(worker);
    return worker;
  };
  s.onCleanup(async () => {
    let failed = false;
    let failure;
    try {
      for (const worker of workers) {
        try {
          await stop(worker, STOP_CLEANUP_LIMIT_MS);
        } catch (reason) {
          if (!failed) {
            failed = true;
            failure = reason;
          }
        }
      }
    } finally {
      if (failed) {
        // Drain fake close events and settle before mock timers reset so any
        // restart callbacks fired by close land on the mock clock (2027-01-02).
        for (const { child } of spawned) child.close(null, 'SIGKILL');
        await realWithin(Promise.all(spawned.map(({ child }) => child.closeEmitted)), OS_LONG, 'fake child close events').catch(() => {});
        await clock.settle();
      }
    }
    if (failed) rethrowFailure('worker.stop()', failure);
  });
  const passes = () => spawned.filter((x) => x.kind === 'pass');
  Object.assign(w, { s, clock, home, node, writeNodePath, mailroomScript, reopenScript, spawned, overlaps, logs, start, stop, passes });
  return w;
}

// ------------------------------------------------------------ the passes

test('a pass is spawned every reopenEveryMs with the node of node-path and the reopen script; the first one reopenEveryMs after start, not at once', T, async (t) => {
  const w = world(t);
  const { clock } = w;
  w.onPass = (p) => p.child.finish([]); // each pass ends at once
  await w.start({ reopenEveryMs: 300 });
  await clock.settle();
  assert.equal(w.passes().length, 0, 'no pass at start');
  await clock.tick(299);
  assert.equal(w.passes().length, 0, 'no pass before reopenEveryMs');
  await clock.tick(1);
  assert.equal(w.passes().length, 1, 'first pass at reopenEveryMs');
  await clock.tick(300);
  assert.equal(w.passes().length, 2, 'second pass at 2 * reopenEveryMs');
  await clock.tick(300);
  assert.equal(w.passes().length, 3, 'third pass at 3 * reopenEveryMs');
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
  assert.equal(gap1, 300);
  assert.equal(gap2, 300);
  assert.deepEqual(w.overlaps, []);
});

test('the mailroom is still spawned at once, once, with the mailroom script, beside the passes', T, async (t) => {
  const w = world(t);
  const { clock } = w;
  w.onPass = (p) => p.child.finish([]);
  await w.start({ reopenEveryMs: 150 });
  await clock.settle();
  assert.ok(w.spawned.some((x) => x.kind === 'mailroom'), 'the mailroom started at once');
  await clock.tick(150);
  await clock.tick(150);
  assert.equal(w.passes().length, 2, 'two passes');
  const mailrooms = w.spawned.filter((x) => x.kind === 'mailroom');
  assert.equal(mailrooms.length, 1, 'one mailroom child');
  assert.equal(mailrooms[0].command, w.node);
  assert.ok(!mailrooms[0].args.includes(w.reopenScript));
  assert.ok(w.spawned.indexOf(mailrooms[0]) < w.spawned.indexOf(w.passes()[0]), 'the mailroom started first');
});

test('the default reopenScript is <plugin>/bin/reopen.js', T, async (t) => {
  const w = world(t);
  const { clock } = w;
  const { startWorker } = await loadWorker();
  const spawned = [];
  const worker = startWorker({
    host: { call: async () => ({}) },
    home: w.home,
    mailroomScript: w.mailroomScript,
    spawn: (command, args = [], options = {}) => {
      const child = fakeChild(options.stdio);
      spawned.push({ command, args, child });
      if (args.includes(REOPEN_BIN)) realSetImmediate(() => child.finish([]));
      return child;
    },
    reopenEveryMs: 100,
    restartMs: 100,
    checkEveryMs: 20,
    now: () => Date.now() - START,
    log: () => {},
  });
  let stoppedOnce = null;
  const stop = (limitMs = STOP_LIMIT_MS) => {
    stoppedOnce ??= clock.runDue(() => worker.stop(), 'worker.stop()', limitMs);
    return stoppedOnce;
  };
  w.s.onCleanup(async () => {
    let failed = false;
    let failure;
    try {
      await stop(STOP_CLEANUP_LIMIT_MS);
    } catch (reason) {
      failed = true;
      failure = reason;
    } finally {
      if (failed) {
        for (const { child } of spawned) child.close(null, 'SIGKILL');
        await realWithin(Promise.all(spawned.map(({ child }) => child.closeEmitted)), OS_LONG, 'fake child close events').catch(() => {});
        await clock.settle();
      }
    }
    if (failed) rethrowFailure('worker.stop()', failure);
  });
  await clock.tick(100);
  assert.equal(REOPEN_BIN, path.join(pluginDir, 'bin', 'reopen.js'));
  const pass = spawned.find((x) => x.args.includes(REOPEN_BIN));
  assert.ok(pass, 'a pass with the default script');
  assert.equal(pass.command, w.node);
});

test('the default reopenEveryMs is 300 000 ms (mock clock): no pass at 299 999 ms, a pass at 300 000 ms', T, async (t) => {
  const w = world(t);
  const { clock } = w;
  const { startWorker } = await loadWorker();
  const worker = startWorker({
    host: { call: async () => ({}) },
    home: w.home,
    mailroomScript: w.mailroomScript,
    reopenScript: w.reopenScript,
    spawn: (command, args, options) => {
      const child = fakeChild(options?.stdio);
      w.spawned.push({ command, args, options, child, kind: args.includes(w.reopenScript) ? 'pass' : 'mailroom' });
      return child;
    },
    restartMs: 100,
    checkEveryMs: 20,
    now: () => Date.now() - START,
    log: () => {},
  });
  let stoppedOnce = null;
  const stop = (limitMs = STOP_LIMIT_MS) => {
    stoppedOnce ??= clock.runDue(() => worker.stop(), 'worker.stop()', limitMs);
    return stoppedOnce;
  };
  w.s.onCleanup(async () => {
    let failed = false;
    let failure;
    try {
      await stop(STOP_CLEANUP_LIMIT_MS);
    } catch (reason) {
      failed = true;
      failure = reason;
    } finally {
      if (failed) {
        for (const { child } of w.spawned) child.close(null, 'SIGKILL');
        await realWithin(Promise.all(w.spawned.map(({ child }) => child.closeEmitted)), OS_LONG, 'fake child close events').catch(() => {});
        await clock.settle();
      }
    }
    if (failed) rethrowFailure('worker.stop()', failure);
  });
  await clock.settle();
  await clock.tick(299_999);
  assert.equal(w.passes().length, 0, 'no pass at 299 999 ms');
  await clock.tick(1);
  assert.equal(w.passes().length, 1, 'one pass at 300 000 ms');
});

test('no two passes at once: a pass still running when the next is due delays it; the next starts when the running one closes, not before', T, async (t) => {
  const w = world(t);
  const { clock } = w;
  await w.start({ reopenEveryMs: 200 });
  await clock.tick(200);
  assert.equal(w.passes().length, 1, 'the first pass');
  await clock.advance(800, { stepMs: 20 }); // four due times pass while the first runs
  assert.equal(w.passes().length, 1, 'no second pass while the first runs');

  // 'exit' alone is not enough: the next waits for 'close'.
  const first = w.passes()[0].child;
  first.exitOnly(0, null);
  await clock.advance(300, { stepMs: 20 });
  assert.equal(w.passes().length, 1, 'no second pass between exit and close');

  const closedAt = Date.now();
  first.close(0, null);
  await clock.settle();
  assert.equal(w.passes().length, 2, 'the delayed pass');
  const delay = w.passes()[1].at - closedAt;
  assert.ok(delay < 150, `the delayed pass starts when the running one closes (${delay} ms after), not a full reopenEveryMs later`);
  assert.equal(delay, 0);
  await clock.advance(100, { stepMs: 20 });
  assert.equal(w.passes().length, 2, 'one delayed pass, not one per missed due time');
  assert.deepEqual(w.overlaps, []);
});

test('no node-path: no pass is spawned; once node-path is there, a pass starts at a later due time', T, async (t) => {
  const w = world(t, { nodePath: false });
  const { clock } = w;
  w.onPass = (p) => p.child.finish([]);
  await w.start({ reopenEveryMs: 100 });
  await clock.advance(500, { stepMs: 20 }); // five due times
  assert.deepEqual(w.spawned, [], 'nothing spawned');
  w.writeNodePath();
  await clock.tick(100);
  assert.equal(w.passes().length, 1, 'a pass after node-path appears');
  assert.equal(w.passes()[0].command, w.node);
});

test('each standard error line of a pass is logged; a line starting "heyfleet reopen: skip" only the first time that exact line is seen', T, async (t) => {
  const w = world(t);
  const { clock } = w;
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
  for (let i = 0; i < 4; i += 1) await clock.tick(100);
  await clock.settle();
  assert.equal(w.passes().length, 4, 'four passes');
  assert.ok(w.logs.includes(SKIP_B), 'the third pass\'s lines');
  const count = (line) => w.logs.filter((l) => l === line).length;
  assert.equal(count(SKIP_A), 1, `the same skip line once: ${JSON.stringify(w.logs)}`);
  assert.equal(count(SKIP_B), 1, 'another skip line, once');
  assert.equal(count(OPENED), 2, 'an opened line each time');
  assert.equal(count(OTHER), 1);
});

test('stop() ends a running pass with SIGTERM and starts no more', T, async (t) => {
  const w = world(t);
  const { clock } = w;
  const worker = await w.start({ reopenEveryMs: 100 });
  await clock.tick(100);
  assert.equal(w.passes().length, 1, 'a pass');
  const pass = w.passes()[0].child;
  const n = w.spawned.length;
  await w.stop(worker);
  assert.ok(pass.kills.includes('SIGTERM'), `the pass got SIGTERM (${JSON.stringify(pass.kills)})`);
  await clock.advance(500, { stepMs: 20 }); // five due times
  assert.equal(w.spawned.length, n, 'nothing spawned after stop()');
});

test('stop() between passes starts no more', T, async (t) => {
  const w = world(t);
  const { clock } = w;
  w.onPass = (p) => p.child.finish([]);
  const worker = await w.start({ reopenEveryMs: 100 });
  await clock.tick(100);
  assert.equal(w.passes().length, 1, 'a finished pass');
  assert.equal(w.passes()[0].child.closed, true, 'the pass closed');
  const n = w.passes().length;
  await w.stop(worker);
  await clock.advance(400, { stepMs: 20 });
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

const PARSE_IDLE_SCRIPT = [
  'const m = await import(process.argv[1]);',
  'const samples = JSON.parse(process.argv[2]);',
  "const out = typeof m.parseIdle === 'function' ? samples.map((x) => m.parseIdle(x)) : 'no parseIdle export';",
  "process.stdout.write('RESULT ' + JSON.stringify(out) + '\\n');",
].join('\n');

// Imports bin/reopen.js in a child with a scratch HOME and no PATH, calls
// parseIdle on each sample, and prints the results as JSON on one line.
// `node`: the program to start, by default this Node.
async function parseInChild(t, samples, { node = process.execPath } = {}) {
  const s = scratch(t, 'issue65-parse-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const child = spawnReal(
    node,
    ['--input-type=module', '-e', PARSE_IDLE_SCRIPT, pathToFileURL(REOPEN_BIN).href, JSON.stringify(samples)],
    {
      cwd: s.dir,
      env: { HOME: home, PATH: path.join(s.dir, 'no-bin') },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  // A child that cannot start gives 'error' and no 'close' (2027-01-02): that
  // ends the wait at once, and the assertion below names the error.
  const exited = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('close', (c, sig) => resolve({ code: c, signal: sig }));
  });
  // A child that never started (no pid) has nothing to end, and gives no
  // 'close' to wait for; one that runs is killed, and then ends.
  s.onCleanup(async () => {
    if (child.pid === undefined) return;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const done = await exited;
  assert.equal(done.error, undefined, `the child started (${done.error?.code}: ${done.error?.message})`);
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

// A child that cannot start (here: no such program, ENOENT) fails the test at
// once by an assertion that names the error, with no uncaught exception and
// no wait for a bound (2027-01-02). A spawn error that parseInChild left
// unhandled would be uncaught: that ends the wait here too, so the test then
// fails at once as well, and never waits for its timeout.
test('parseInChild: a child that cannot start fails at once by an assertion naming its spawn error', T, async (t) => {
  const missing = path.join(repoRoot, '.tmp', 'no-such-folder', 'node');
  assert.equal(fs.existsSync(missing), false, 'set-up: no such program');
  let onUncaught;
  const uncaught = new Promise((resolve) => {
    onUncaught = resolve;
    process.once('uncaughtException', onUncaught);
  });
  t.after(() => process.off('uncaughtException', onUncaught));
  const outcome = await Promise.race([
    parseInChild(t, [IOREG], { node: missing }).then((value) => ({ value }), (error) => ({ error })),
    uncaught.then((error) => ({ uncaught: error })),
  ]);
  assert.equal(outcome.uncaught, undefined, `no uncaught exception: ${outcome.uncaught?.stack}`);
  assert.equal(outcome.error?.code, 'ERR_ASSERTION', `an assertion, not ${outcome.error?.stack ?? JSON.stringify(outcome.value)}`);
  assert.match(outcome.error.message, /ENOENT/, 'it names the spawn error');
});
