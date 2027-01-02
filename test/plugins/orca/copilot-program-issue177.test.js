// Tests of plugins/orca/bin/copilot.js as a program, run by a real
// Node as the Orca plugin's worker runs it: standard input is a pipe that
// carries nothing; it ends, or SIGTERM comes, and the program gives the lease
// back and exits 0. Not set up: it exits 0 at once. And the worker with the
// real program.
//
// Requirement: there is one lease, and it is given back; Copilot not set up, or removed later.
//
// Each child has a scratch HOME, an empty PATH and a gcloud-dir with a fake
// gcloud, which records that it ran and then fails (or hangs). With no token no
// request can reach Google. There is no chat and no notice, so nothing is due
// and neither ps nor the app's github can be reached.
//
// Time (2027-01-01): a static --import preload clears execFile timeouts on the
// fake gcloud and holds the child's clock over IPC, so login retry backoffs,
// the 4 s shutdown timeout, removal polling and worker intervals run
// deterministically with zero real-time sleeps or wall-clock deadlines.
// Per-test timeouts are only safety limits.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { scratch } from '../../core/helpers/procs.js';
import { openStore } from '../../../core/store.js';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { C, NOW, hex } from '../../core/helpers/messages.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch } from '../../core/fixtures/held-watch.js';
import { copilotDir, snapshot as treeOf } from '../copilot/helpers.js';
import { leaseHolder, pluginDir } from './helpers.js';
import { writeCopilotIdentity } from './copilot-helpers.js';

const PROGRAM = path.join(pluginDir, 'bin', 'copilot.js');
const T = { skip: process.platform === 'win32' ? 'the fake gcloud is a shell script' : false, timeout: 60_000 };

// Real setImmediate kept before any test holds timers with heldClock (2027-01-01).
const realSetImmediate = setImmediate;
const yieldTurn = () => new Promise((resolve) => realSetImmediate(resolve));
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
};

// Static shell wrapper and Node script for the fake gcloud (zero dynamic
// interpolation; configured only via process.env, 2027-01-01).
const GCLOUD_SH = '#!/bin/sh\nexec "$TEST_NODE" "${0}.mjs" "$@"\n';
const GCLOUD_JS = `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.on('SIGTERM', () => process.exit(0));
const dir = path.dirname(fileURLToPath(import.meta.url));
const part = path.join(dir, \`ran-\${process.pid}.part\`);
const final = path.join(dir, \`ran-\${process.pid}\`);
fs.writeFileSync(part, \`\${process.pid}\\n\`);
fs.renameSync(part, final);
if (process.env.TEST_GCLOUD_HANG === '1') {
  setInterval(() => {}, 1 << 30);
} else {
  process.stderr.write('the fake gcloud gives no token\\n');
  process.exit(1);
}
`;

// Static --import preload for real copilot.js child processes (configured only
// via process.env so no dynamic values are interpolated into code, 2027-01-01).
// Clears positive execFile timeouts on gcloud, reports every launched gcloud
// PID from spawn, and holds Date/setTimeout/setInterval/performance.now under
// parent IPC control when TEST_CLOCK_IPC=1.
const PRELOAD_JS = `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { mock } from 'node:test';
import { promisify } from 'node:util';

const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const settle = async (n = 8) => {
  for (let i = 0; i < n; i += 1) await turn();
};
const notify = (msg) => {
  if (typeof process.send === 'function') process.send(msg, () => {});
};

let gcloudActive = 0;
let gcloudDone = 0;

const isGcloud = (file) => typeof file === 'string' && (file === 'gcloud' || path.basename(file) === 'gcloud');
const normalizeExecArgs = (file, args, options, callback) => {
  let a = args;
  let o = options;
  let cb = callback;
  if (typeof a === 'function') {
    cb = a;
    a = [];
    o = {};
  } else if (typeof o === 'function') {
    cb = o;
    o = {};
  }
  if (a && !Array.isArray(a)) {
    o = a;
    a = [];
  }
  const nextOpts = { ...(o ?? {}) };
  if (typeof nextOpts.timeout === 'number' && nextOpts.timeout > 0) nextOpts.timeout = 0;
  return { file, args: a ?? [], options: nextOpts, callback: cb };
};

const origExecFile = childProcess.execFile;
const origCustom = origExecFile[promisify.custom];
const wrappedExecFile = function execFile(file, args, options, callback) {
  if (!isGcloud(file)) return Reflect.apply(origExecFile, this, arguments);
  const norm = normalizeExecArgs(file, args, options, callback);
  gcloudActive += 1;
  const done = () => {
    settle(4).then(() => {
      gcloudActive -= 1;
      gcloudDone += 1;
      notify({ type: 'gcloud-done', count: gcloudDone, active: gcloudActive });
    });
  };
  if (norm.callback !== undefined) {
    const userCb = norm.callback;
    const child = origExecFile.call(this, norm.file, norm.args, norm.options, function onExecDone(...cbArgs) {
      try {
        return Reflect.apply(userCb, this, cbArgs);
      } finally {
        done();
      }
    });
    notify({ type: 'gcloud-start', pid: child.pid, active: gcloudActive });
    return child;
  }
  const child = origExecFile.call(this, norm.file, norm.args, norm.options);
  notify({ type: 'gcloud-start', pid: child.pid, active: gcloudActive });
  child.once('close', done);
  return child;
};
if (typeof origCustom === 'function') {
  wrappedExecFile[promisify.custom] = function execFilePromisified(file, args, options) {
    if (!isGcloud(file)) return Reflect.apply(origCustom, this, arguments);
    const norm = normalizeExecArgs(file, args, options, undefined);
    gcloudActive += 1;
    const { promise, resolve, reject } = Promise.withResolvers();
    const child = origExecFile.call(this, norm.file, norm.args, norm.options, (err, stdout, stderr) => {
      if (err !== null) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
      settle(4).then(() => {
        gcloudActive -= 1;
        gcloudDone += 1;
        notify({ type: 'gcloud-done', count: gcloudDone, active: gcloudActive });
      });
    });
    notify({ type: 'gcloud-start', pid: child.pid, active: gcloudActive });
    promise.child = child;
    return promise;
  };
}
childProcess.execFile = wrappedExecFile;
syncBuiltinESMExports();

if (process.env.TEST_WATCH_STDERR === '1') {
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = function watchedWrite(...args) {
    const out = origWrite(...args);
    notify({ type: 'stderr-write' });
    return out;
  };
}

if (process.env.TEST_CLOCK_IPC === '1') {
  const startNow = Number(process.env.TEST_NOW);
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: startNow });
  syncBuiltinESMExports();
  mock.method(performance, 'now', () => Date.now());
  const origResume = process.stdin.resume.bind(process.stdin);
  let mainNotified = false;
  process.stdin.resume = function watchedResume(...args) {
    const out = origResume(...args);
    if (!mainNotified) {
      mainNotified = true;
      notify({ type: 'main-started' });
    }
    return out;
  };
  process.on('message', async (m) => {
    if (!m || typeof m !== 'object' || typeof m.cmd !== 'string') return;
    try {
      if (m.cmd === 'tick') {
        const total = Number(m.ms) || 0;
        const step = Number(m.step) || 50;
        let left = total;
        while (left > 0) {
          const chunk = Math.min(step, left);
          mock.timers.tick(chunk);
          await settle(4);
          left -= chunk;
        }
        await settle(8);
        notify({ rid: m.rid, ok: true, now: Date.now(), gcloudDone, gcloudActive });
      } else if (m.cmd === 'runDue') {
        mock.timers.tick(0);
        await settle(8);
        notify({ rid: m.rid, ok: true, now: Date.now(), gcloudDone, gcloudActive });
      } else if (m.cmd === 'ping') {
        await settle(4);
        notify({ rid: m.rid, ok: true, now: Date.now(), gcloudDone, gcloudActive });
      } else {
        notify({ rid: m.rid, ok: false, error: \`unknown cmd \${m.cmd}\` });
      }
    } catch (error) {
      notify({ rid: m.rid, ok: false, error: String(error?.message ?? error) });
    }
  });
}
`;

// Tracks DatabaseSync handles opened during a test and closes any left open
// ONLY on failure, restoring prototypes in finally (2027-01-01).
async function withDbGuard(body) {
  const dbs = new Set();
  const origExec = DatabaseSync.prototype.exec;
  const origPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.exec = function exec(...args) {
    dbs.add(this);
    return origExec.apply(this, args);
  };
  DatabaseSync.prototype.prepare = function prepare(...args) {
    dbs.add(this);
    return origPrepare.apply(this, args);
  };
  let done = false;
  try {
    const out = await body();
    done = true;
    return out;
  } finally {
    try {
      if (!done) {
        for (const db of dbs) {
          try { if (db.isOpen) db.close(); } catch {}
        }
      }
    } finally {
      DatabaseSync.prototype.exec = origExec;
      DatabaseSync.prototype.prepare = origPrepare;
    }
  }
}

// Resolves on the first of 'error', 'exit', or 'close' so a failed spawn
// (ENOENT) never leaves callers hanging (2027-01-01).
function makeEnded(child) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (how) => {
      if (done) return;
      done = true;
      resolve(how);
    };
    child.once('error', (error) => finish({ error: String(error?.code ?? error?.message ?? error) }));
    child.once('exit', (code, signal) => finish({ code, signal }));
    child.once('close', (code, signal) => finish({ code, signal }));
  });
}

function makeSettled(child) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once('close', finish);
    child.once('error', () => { if (!child.pid) finish(); });
  });
}

// A home set up for Copilot with a fake gcloud and static preload.
function setUp(t, { hang = false, identity = true } = {}) {
  const s = scratch(t, 'issue177-prog-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const empty = path.join(s.dir, 'empty-path');
  fs.mkdirSync(empty);
  const gcloudDir = path.join(s.dir, 'fake-gcloud');
  fs.mkdirSync(gcloudDir);
  fs.writeFileSync(path.join(gcloudDir, 'gcloud'), GCLOUD_SH, { mode: 0o755 });
  fs.writeFileSync(path.join(gcloudDir, 'gcloud.mjs'), GCLOUD_JS);
  const preloadFile = path.join(s.dir, 'preload.mjs');
  fs.writeFileSync(preloadFile, PRELOAD_JS);
  const preloadUrl = pathToFileURL(preloadFile).href;
  if (identity) {
    writeCopilotIdentity(home);
    fs.writeFileSync(path.join(copilotDir(home), 'gcloud-dir'), `${gcloudDir}\n`);
    fs.writeFileSync(path.join(copilotDir(home), 'node-path'), `${process.execPath}\n`);
    openStore(path.join(copilotDir(home), 'store.db')).close(); // so that a test can look at the lease
  }

  const ranPids = () =>
    fs.readdirSync(gcloudDir)
      .filter((name) => /^ran-\d+$/.test(name))
      .map((name) => Number(name.slice(4)));

  const allMarkerPids = () =>
    fs.readdirSync(gcloudDir)
      .map((name) => /^ran-(\d+)(?:\.part)?$/.exec(name))
      .filter(Boolean)
      .map((match) => Number(match[1]));

  const trackedGcloudPids = new Set();
  const trackGcloudPid = (pid) => {
    if (Number.isInteger(pid) && pid > 0) trackedGcloudPids.add(pid);
  };

  let look = null;
  // Registered first so it closes last in LIFO, right before scratch removal.
  s.onCleanup(() => look?.close());

  // Kill and await every fake gcloud helper (tracked from launch via IPC plus
  // any marker files) across ALL tests before scratch removes the folder.
  // Registered before child spawns so LIFO runs this after copilot.js children
  // have already exited (2027-01-01).
  s.onCleanup(async () => {
    const pids = new Set(trackedGcloudPids);
    if (fs.existsSync(gcloudDir)) {
      for (const pid of allMarkerPids()) pids.add(pid);
    }
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0) continue;
      while (isAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
        await yieldTurn();
      }
    }
  });

  const holder = () => {
    if (!look) {
      look = openStore(path.join(copilotDir(home), 'store.db'));
    }
    return leaseHolder(look);
  };

  // Event-driven observation of fake gcloud marker files via fs.watch (zero
  // polling, atomic rename ran-<pid>.part -> ran-<pid>, 2027-01-01).
  function waitForGcloud(minCount = 1, early = null) {
    const initial = ranPids();
    if (initial.length >= minCount) return Promise.resolve(initial);
    let watcher = null;
    const closeWatcher = () => {
      try { watcher?.close(); } catch {}
      watcher = null;
    };
    const p = new Promise((resolve, reject) => {
      watcher = fs.watch(gcloudDir, () => {
        const pids = ranPids();
        if (pids.length >= minCount) {
          closeWatcher();
          resolve(pids);
        }
      });
      watcher.on('error', (err) => {
        closeWatcher();
        reject(err);
      });
      const afterArm = ranPids();
      if (afterArm.length >= minCount) {
        closeWatcher();
        resolve(afterArm);
      }
    });
    s.onCleanup(closeWatcher);
    if (!early) return p.finally(closeWatcher);
    return Promise.race([p, early]).finally(closeWatcher);
  }

  return {
    s,
    home,
    gcloudDir,
    preloadUrl,
    holder,
    trackGcloudPid,
    env: {
      HOME: home,
      PATH: empty,
      TEST_NODE: process.execPath,
      TEST_GCLOUD_HANG: hang ? '1' : '0',
    },
    ranPids,
    gcloudRan: () => ranPids().length > 0,
    waitForGcloud,
  };
}

// Attaches IPC clock/event helpers to a spawned copilot.js child process.
function attachIpc(child, ended, onGcloudStart = () => {}) {
  let rid = 0;
  let gone = null;
  let doneCount = 0;
  let activeCount = 0;
  let stderrWriteCount = 0;
  let mainStarted = false;
  const replies = new Map();
  const idleWaiters = [];
  const stderrWriteWaiters = [];
  const mainStartedWaiters = [];

  const checkIdle = () => {
    for (let i = idleWaiters.length - 1; i >= 0; i -= 1) {
      if (doneCount >= idleWaiters[i].minDone && activeCount === 0) {
        idleWaiters.splice(i, 1)[0].resolve(doneCount);
      }
    }
  };

  child.on('message', (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.rid !== undefined && replies.has(m.rid)) {
      const { resolve } = replies.get(m.rid);
      replies.delete(m.rid);
      resolve(m);
    } else if (m.type === 'gcloud-start') {
      activeCount = m.active;
      onGcloudStart(m.pid);
    } else if (m.type === 'gcloud-done') {
      doneCount = m.count;
      activeCount = m.active;
      checkIdle();
    } else if (m.type === 'stderr-write') {
      stderrWriteCount += 1;
      for (const resolve of stderrWriteWaiters.splice(0)) resolve(stderrWriteCount);
    } else if (m.type === 'main-started') {
      mainStarted = true;
      for (const { resolve } of mainStartedWaiters.splice(0)) resolve();
    }
  });

  ended.then((how) => {
    gone = new Error(`child ended (${JSON.stringify(how)}) before IPC reply`);
    for (const { reject } of replies.values()) reject(gone);
    replies.clear();
    for (const { reject } of idleWaiters.splice(0)) reject(gone);
    for (const { reject } of mainStartedWaiters.splice(0)) reject(gone);
    for (const resolve of stderrWriteWaiters.splice(0)) resolve(stderrWriteCount);
  });

  const request = (cmd, args = {}) => {
    if (gone) return Promise.reject(gone);
    const id = (rid += 1);
    return new Promise((resolve, reject) => {
      replies.set(id, { resolve, reject });
      try {
        child.send({ rid: id, cmd, ...args }, (err) => {
          if (err && replies.has(id)) {
            replies.delete(id);
            reject(err);
          }
        });
      } catch (err) {
        if (replies.has(id)) {
          replies.delete(id);
          reject(err);
        }
      }
    });
  };

  return {
    request,
    async tick(ms, step) {
      const r = await request('tick', { ms, ...(step ? { step } : {}) });
      assert.equal(r.ok, true, `tick failed: ${JSON.stringify(r)}`);
      return r;
    },
    async runDue() {
      const r = await request('runDue');
      assert.equal(r.ok, true, `runDue failed: ${JSON.stringify(r)}`);
      return r;
    },
    async ping() {
      const r = await request('ping');
      assert.equal(r.ok, true, `ping failed: ${JSON.stringify(r)}`);
      return r;
    },
    gcloudDone: () => doneCount,
    gcloudActive: () => activeCount,
    stderrWrites: () => stderrWriteCount,
    waitGcloudIdle(minDone = 1) {
      if (doneCount >= minDone && activeCount === 0) return Promise.resolve(doneCount);
      if (gone) return Promise.reject(gone);
      return new Promise((resolve, reject) => {
        idleWaiters.push({ minDone, resolve, reject });
      });
    },
    waitMainStarted() {
      if (mainStarted) return Promise.resolve();
      if (gone) return Promise.reject(gone);
      return new Promise((resolve, reject) => {
        mainStartedWaiters.push({ resolve, reject });
      });
    },
    waitStderrWrite() {
      if (stderrWriteCount > 0) return Promise.resolve(stderrWriteCount);
      if (gone) return Promise.reject(gone);
      return new Promise((resolve) => {
        stderrWriteWaiters.push(resolve);
      });
    },
  };
}

// Drives an IPC-clocked copilot.js child through shutdown up to boundMs of
// child clock. Races every IPC step against entry.ended; if the child still
// answers ping after boundMs, fails fast by ERR_ASSERTION (2027-01-01).
async function finishProgramShutdown(
  entry,
  { boundMs = 4000, what = 'program exit', waitMain = false, waitActiveGcloud = false } = {},
) {
  const ipc = entry.ipc ?? entry;
  let hasEnded = false;
  let endedHow = null;
  const endedTag = entry.ended.then((how) => {
    hasEnded = true;
    endedHow = how;
    return { kind: 'ended', how };
  });

  const ipcStep = async (fn) => {
    if (hasEnded) return { kind: 'ended', how: endedHow };
    const req = fn().then(
      (reply) => ({ kind: 'reply', reply }),
      () => endedTag,
    );
    return Promise.race([endedTag, req]);
  };

  if (waitMain) {
    const started = await ipcStep(() => ipc.waitMainStarted());
    if (started.kind === 'ended') return started.how;
  }

  let res = await ipcStep(() => ipc.request('runDue'));
  if (res.kind === 'ended') return res.how;
  res = await ipcStep(() => ipc.request('ping'));
  if (res.kind === 'ended') return res.how;

  if (waitActiveGcloud && ipc.gcloudActive() > 0) {
    const idle = await ipcStep(() => ipc.waitGcloudIdle(0));
    if (idle.kind === 'ended') return idle.how;
    res = await ipcStep(() => ipc.request('runDue'));
    if (res.kind === 'ended') return res.how;
    res = await ipcStep(() => ipc.request('ping'));
    if (res.kind === 'ended') return res.how;
  }

  let moved = 0;
  while (moved < boundMs) {
    const chunk = Math.min(100, boundMs - moved);
    res = await ipcStep(() => ipc.request('tick', { ms: chunk, step: Math.min(50, chunk) }));
    if (res.kind === 'ended') return res.how;
    moved += chunk;
  }

  res = await ipcStep(() => ipc.request('ping'));
  if (res.kind === 'ended') return res.how;
  assert.fail(`${what}: program still running after ${boundMs} ms of child clock${entry.stderr ? `; stderr: ${entry.stderr}` : ''}`);
}

// The program, as the worker starts it; killed when the test ends.
function run(w, { clockIpc = true, watchStderr = false } = {}) {
  const stdio = clockIpc || watchStderr ? ['pipe', 'ignore', 'pipe', 'ipc'] : ['pipe', 'ignore', 'pipe'];
  const env = {
    ...w.env,
    ...(clockIpc ? { TEST_CLOCK_IPC: '1', TEST_NOW: String(NOW) } : {}),
    ...(watchStderr ? { TEST_WATCH_STDERR: '1' } : {}),
  };
  const child = spawn(process.execPath, ['--import', w.preloadUrl, PROGRAM], {
    stdio,
    cwd: path.dirname(PROGRAM),
    env,
  });
  const p = { child, stderr: '' };
  const stderrLineWaiters = [];
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    p.stderr += d;
    if (p.stderr.includes('\n')) {
      for (const resolve of stderrLineWaiters.splice(0)) resolve(p.stderr);
    }
  });
  child.stderr.on('error', () => {});
  p.ended = makeEnded(child);
  p.settled = makeSettled(child);
  p.early = p.ended.then((how) => {
    throw new Error(`the program ended early: ${JSON.stringify(how)}; stderr: ${p.stderr}`);
  });
  p.early.catch(() => {});
  p.waitStderrLine = () => {
    if (p.stderr.includes('\n')) return Promise.resolve(p.stderr);
    return Promise.race([
      new Promise((resolve) => stderrLineWaiters.push(resolve)),
      p.early,
    ]);
  };
  if (clockIpc || watchStderr) Object.assign(p, attachIpc(child, p.ended, w.trackGcloudPid));
  w.s.onCleanup(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    child.stdin?.destroy();
    child.stderr?.destroy();
    await Promise.allSettled([p.ended, p.settled]);
  });
  return p;
}

test('the program takes the lease and asks the gcloud of gcloud-dir for a token; when standard input ends it gives the lease back and exits 0', T, async (t) => {
  await withDbGuard(async () => {
    const w = setUp(t);
    const p = run(w, { clockIpc: true });
    await w.waitForGcloud(1, p.early);
    await p.waitGcloudIdle(1);
    assert.notEqual(w.holder(), null, 'the program holds the lease');
    // Drive the 5 login-retry backoff steps (1 + 2 + 4 + 8 s) on the child's
    // held clock so the login-failure line is logged without real sleeps (2027-01-01).
    for (const backoff of [1000, 2000, 4000, 8000]) {
      if (p.stderr.includes('\n')) break;
      const prev = p.gcloudDone();
      await p.tick(backoff);
      await p.waitGcloudIdle(prev + 1);
    }
    await p.waitStderrLine();
    assert.equal(p.child.exitCode, null, 'a failing gcloud does not end it');
    p.child.stdin.end();
    assert.deepEqual(
      await finishProgramShutdown(p, { boundMs: 4000, what: 'the end of standard input' }),
      { code: 0, signal: null },
      `stderr: ${p.stderr}`,
    );
    assert.equal(w.holder(), null, 'the lease is free after the end of standard input');
  });
});

test('SIGTERM ends the program the same way', T, async (t) => {
  await withDbGuard(async () => {
    const w = setUp(t);
    const p = run(w, { clockIpc: true });
    await w.waitForGcloud(1, p.early);
    await p.waitGcloudIdle(1);
    assert.notEqual(w.holder(), null, 'the program holds the lease');
    p.child.kill('SIGTERM');
    assert.deepEqual(
      await finishProgramShutdown(p, { boundMs: 4000, what: 'SIGTERM' }),
      { code: 0, signal: null },
      `stderr: ${p.stderr}`,
    );
    assert.equal(w.holder(), null, 'the lease is free after SIGTERM');
  });
});

test('a gcloud that hangs does not hold the program back', T, async (t) => {
  await withDbGuard(async () => {
    const w = setUp(t, { hang: true });
    const p = run(w, { clockIpc: true });
    const pids = await w.waitForGcloud(1, p.early);
    assert.notEqual(w.holder(), null, 'the program holds the lease');
    p.child.stdin.end();
    await p.runDue();
    await p.ping();
    assert.equal(w.holder(), null, 'the lease is released immediately when standard input ends');
    await p.tick(3999);
    await p.ping();
    assert.equal(p.child.exitCode, null, 'still running at 3999 ms');
    // At +1 ms (4000 ms) delay(4000) fires and exits 0; racing with ping ensures
    // a broken or missing shutdown timeout fails fast by ERR_ASSERTION (2027-01-01).
    const alive = p.request('tick', { ms: 1, step: 1 })
      .then(() => p.ping())
      .then(() => ({ kind: 'alive' }), () => new Promise(() => {}));
    const outcome = await Promise.race([
      p.ended.then((how) => ({ kind: 'ended', how })),
      alive,
    ]);
    assert.equal(outcome.kind, 'ended', `program did not exit at 4000 ms; stderr: ${p.stderr}`);
    assert.deepEqual(outcome.how, { code: 0, signal: null }, `stderr: ${p.stderr}`);
    assert.doesNotThrow(() => process.kill(pids[0], 0), 'hanging gcloud is still alive');
    assert.equal(w.holder(), null, 'the lease is free after the end of standard input');
  });
});

test('standard input that has ended before the program is up ends it too', T, async (t) => {
  await withDbGuard(async () => {
    const w = setUp(t);
    const p = run(w, { clockIpc: true });
    p.child.stdin.end();
    assert.deepEqual(
      await finishProgramShutdown(p, { boundMs: 4000, what: 'the exit', waitMain: true, waitActiveGcloud: true }),
      { code: 0, signal: null },
      `stderr: ${p.stderr}`,
    );
    assert.equal(w.holder(), null, 'no lease is left');
  });
});

test('the worker is gone, both pipes closed: a log line that nobody reads does not end the program before the lease is given back', T, async (t) => {
  await withDbGuard(async () => {
    const w = setUp(t);
    const p = run(w, { clockIpc: true, watchStderr: true });
    p.child.stderr.destroy(); // the first failing gcloud is logged after this
    await w.waitForGcloud(1, p.early);
    await p.waitGcloudIdle(1);
    assert.notEqual(w.holder(), null, 'the program holds the lease');
    for (const backoff of [1000, 2000, 4000, 8000]) {
      if (p.stderrWrites() > 0) break;
      const prev = p.gcloudDone();
      await p.tick(backoff);
      await p.waitGcloudIdle(prev + 1);
    }
    await p.waitStderrWrite();
    await p.tick(500); // across rounds after writing to the destroyed stderr pipe
    await p.waitGcloudIdle(p.gcloudDone());
    await p.ping();
    assert.equal(p.child.exitCode, null, 'it still runs');
    p.child.stdin.end();
    assert.deepEqual(
      await finishProgramShutdown(p, { boundMs: 4000, what: 'the end of standard input' }),
      { code: 0, signal: null },
      `stderr: ${p.stderr}`,
    );
    assert.equal(w.holder(), null, 'the lease is free after the end of standard input');
  });
});

test('not set up (an empty home, or only one of the two files): it exits 0 at once, with standard input still open, and creates nothing', T, async (t) => {
  for (const missing of ['both', 'config.json', 'identity.json']) {
    await t.test(`${missing} missing`, async (st) => {
      await withDbGuard(async () => {
        const w = setUp(st, { identity: missing !== 'both' });
        if (missing !== 'both') fs.rmSync(path.join(copilotDir(w.home), missing));
        const before = treeOf(w.home);
        const p = run(w, { clockIpc: true });
        assert.deepEqual(
          await finishProgramShutdown(p, { boundMs: 4000, what: 'the exit', waitMain: true }),
          { code: 0, signal: null },
          `stderr: ${p.stderr}`,
        );
        assert.deepEqual(treeOf(w.home), before, 'home unchanged');
        assert.equal(w.gcloudRan(), false);
      });
    });
  }
});

test('Copilot removed while the program runs: it exits 0 by itself, with standard input still open, and does not make the files again', T, async (t) => {
  await withDbGuard(async () => {
    const w = setUp(t);
    const p = run(w, { clockIpc: true });
    await w.waitForGcloud(1, p.early);
    await p.waitGcloudIdle(1);
    assert.notEqual(w.holder(), null, 'the program holds the lease');
    fs.rmSync(path.join(copilotDir(w.home), 'config.json'));
    fs.rmSync(path.join(copilotDir(w.home), 'identity.json'));
    const ended = await finishProgramShutdown(p, { boundMs: 5000, what: 'exit after removal' });
    assert.deepEqual(ended, { code: 0, signal: null }, `stderr: ${p.stderr}`);
    assert.equal(w.holder(), null, 'the lease is free');
    for (const file of ['config.json', 'identity.json']) assert.equal(fs.existsSync(path.join(copilotDir(w.home), file)), false, file);
  });
});

// The worker on its real defaults, but every child gets the scratch home: the
// worker itself passes no HOME, because in Orca it is the owner's.
test('the worker runs the real program: it takes Copilot\'s lease, though Orca itself is not set up, and stop() gives it back', T, async (t) => {
  await withDbGuard(async () => {
    const w = setUp(t);
    const clock = heldClock(t, NOW);
    fs.mkdirSync(path.join(w.home, '.copilot'));
    fs.writeFileSync(path.join(w.home, '.copilot', 'settings.json'), JSON.stringify({ enabledPlugins: { 'heyfleet@heyfleet': true } }));
    const started = [];
    const logs = [];
    const logWaiters = [];
    const waitLog = (pred) => {
      const found = logs.find(pred);
      if (found !== undefined) return Promise.resolve(found);
      return new Promise((resolve) => logWaiters.push({ pred, resolve }));
    };
    const worker = startWorker({
      host: { call: async () => ({}) },
      home: w.home,
      spawn: (file, args, options) => {
        const child = spawn(file, ['--import', w.preloadUrl, ...args], {
          ...options,
          stdio: [...options.stdio, 'ipc'],
          env: { ...w.env, TEST_CLOCK_IPC: '1', TEST_NOW: String(NOW) },
        });
        const kills = [];
        const origKill = child.kill.bind(child);
        child.kill = (signal = 'SIGTERM') => {
          kills.push(signal);
          return origKill(signal);
        };
        const ended = makeEnded(child);
        const early = ended.then((how) => {
          throw new Error(`the program ended early: ${JSON.stringify(how)}; log: ${JSON.stringify(logs)}`);
        });
        early.catch(() => {});
        const settled = makeSettled(child);
        const ipc = attachIpc(child, ended, w.trackGcloudPid);
        started.push({ file, args, child, kills, origKill, ended, early, settled, ipc });
        return child;
      },
      log: (line) => {
        logs.push(line);
        for (let i = logWaiters.length - 1; i >= 0; i -= 1) {
          if (logWaiters[i].pred(line)) logWaiters.splice(i, 1)[0].resolve(line);
        }
      },
    });
    let workerStopped = false;
    w.s.onCleanup(async () => {
      for (const { child, origKill } of started) {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          try { origKill('SIGKILL'); } catch {}
        }
        child.stdin?.destroy();
        child.stderr?.destroy();
      }
      await Promise.allSettled(started.flatMap(({ ended, settled }) => [ended, settled]));
      if (!workerStopped) {
        try {
          await clock.finish(worker.stop(), 'cleanup worker.stop()', 0);
        } catch {}
      }
    });
    assert.equal(started.length, 1, 'set-up: the worker started one child');
    await w.waitForGcloud(1, started[0].early);
    await started[0].ipc.waitGcloudIdle(1);
    assert.notEqual(w.holder(), null, `the lease; log: ${JSON.stringify(logs)}`);
    assert.deepEqual(started.map(({ file, args }) => [file, args]), [[process.execPath, [PROGRAM]]], 'one child, on Copilot\'s own node-path');
    const isChildLine = (line) => line.startsWith('heyfleet Copilot mailroom:') && !line.includes('--harness orca');
    for (const backoff of [1000, 2000, 4000, 8000]) {
      if (logs.some(isChildLine)) break;
      const prev = started[0].ipc.gcloudDone();
      await started[0].ipc.tick(backoff);
      await started[0].ipc.waitGcloudIdle(prev + 1);
    }
    await waitLog(isChildLine);
    const beforeStop = started.length;
    const stopPromise = worker.stop();
    await clock.runDue();
    assert.deepEqual(started[0].kills, ['SIGTERM'], 'worker.stop() signals the child');
    const exit = await finishProgramShutdown(started[0], { boundMs: 4000, what: 'worker.stop() child exit' });
    await clock.finish(stopPromise, 'worker.stop()', 0);
    workerStopped = true;
    await clock.runDue();
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.equal(w.holder(), null, 'the lease is free');
    assert.equal(started.length, beforeStop);
    await watch(clock, 200, () => {
      assert.equal(started.length, beforeStop, 'no child starts after stop');
    });
  });
});

// The set-up under a running child is
// replaced between two looks of the worker. Its own checks see nothing: the
// settings are the same and the files are there.
test('another set-up under the running program: the old store\'s lease is given back and a new program holds the lease of the new store, or works for the new identity', T, async (t) => {
  const cases = [
    ['the folder moved aside, the same identity and settings, a fresh store', (w, dir) => {
      const aside = `${dir}.aside`;
      fs.renameSync(dir, aside);
      fs.mkdirSync(dir, { mode: 0o700 });
      for (const file of ['identity.json', 'config.json', 'gcloud-dir', 'node-path']) fs.copyFileSync(path.join(aside, file), path.join(dir, file));
      openStore(path.join(dir, 'store.db')).close();
      return path.join(aside, 'store.db');
    }],
    ['another identity, the same settings and store', (w, dir) => {
      const seeds = { v: 1, id: hex(C.id), xwingSeed: hex(C.xwingSeed), ed25519Seed: hex(C.ed25519Seed), mldsaSeed: hex(C.mldsaSeed) };
      fs.writeFileSync(path.join(dir, 'identity.json.new'), `${JSON.stringify(seeds)}\n`, { mode: 0o600 });
      fs.renameSync(path.join(dir, 'identity.json.new'), path.join(dir, 'identity.json'));
      return null;
    }],
  ];
  for (const [what, replaceSetUp] of cases) {
    await t.test(what, async (st) => {
      await withDbGuard(async () => {
        const w = setUp(st);
        const clock = heldClock(st, NOW);
        const dir = copilotDir(w.home);
        fs.mkdirSync(path.join(w.home, '.copilot'));
        fs.writeFileSync(path.join(w.home, '.copilot', 'settings.json'), JSON.stringify({ enabledPlugins: { 'heyfleet@heyfleet': true } }));
        const started = [];
        const worker = startWorker({
          host: { call: async () => ({}) },
          home: w.home,
          copilotEveryMs: 40,
          restartMs: 100,
          spawn: (file, args, options) => {
            const child = spawn(file, ['--import', w.preloadUrl, ...args], {
              ...options,
              stdio: [...options.stdio, 'ipc'],
              env: { ...w.env, TEST_CLOCK_IPC: '1', TEST_NOW: String(NOW) },
            });
            const kills = [];
            const origKill = child.kill.bind(child);
            child.kill = (signal = 'SIGTERM') => {
              kills.push(signal);
              return origKill(signal);
            };
            const ended = makeEnded(child);
            const early = ended.then((how) => {
              throw new Error(`the program ended early: ${JSON.stringify(how)}`);
            });
            early.catch(() => {});
            const settled = makeSettled(child);
            const ipc = attachIpc(child, ended, w.trackGcloudPid);
            started.push({ child, kills, origKill, ended, early, settled, ipc });
            return child;
          },
          log: () => {},
        });
        let workerStopped = false;
        w.s.onCleanup(async () => {
          for (const { child, origKill } of started) {
            if (child.pid && child.exitCode === null && child.signalCode === null) {
              try { origKill('SIGKILL'); } catch {}
            }
            child.stdin?.destroy();
            child.stderr?.destroy();
          }
          await Promise.allSettled(started.flatMap(({ ended, settled }) => [ended, settled]));
          if (!workerStopped) {
            try {
              await clock.finish(worker.stop(), 'cleanup worker.stop()', 0);
            } catch {}
          }
        });
        // A connection for each look: the file at this path may be another one.
        const holderOf = (file) => {
          const store = openStore(file);
          try {
            return leaseHolder(store);
          } finally {
            store.close();
          }
        };
        const file = path.join(dir, 'store.db');
        assert.equal(started.length, 1, 'set-up: the worker started the first child');
        await w.waitForGcloud(1, started[0].early);
        await started[0].ipc.waitGcloudIdle(1);
        const first = holderOf(file);
        assert.ok(first, 'the first program holds the lease');

        const oldStore = replaceSetUp(w, dir);
        await clock.advance(40);
        assert.deepEqual(started[0].kills, ['SIGTERM'], 'worker signals old program on set-up change');
        assert.deepEqual(
          await finishProgramShutdown(started[0], { boundMs: 4000, what: 'the end of the first program' }),
          { code: 0, signal: null },
        );
        if (oldStore) assert.equal(holderOf(oldStore), null, 'the old store\'s lease is given back');
        await clock.runDue();
        const beforeRestartGcloud = w.ranPids().length;
        await watch(clock, 99, () => {
          assert.equal(started.length, 1, 'no new program before restartMs');
        });
        await clock.advance(1);
        assert.equal(started.length, 2, 'new program starts at restartMs');
        await w.waitForGcloud(beforeRestartGcloud + 1, started[1].early);
        await started[1].ipc.waitGcloudIdle(1);
        const second = holderOf(file);
        assert.ok(second, 'the new program holds the lease');
        assert.notEqual(second, first, 'another holder');
        await watch(clock, 400, (passed) => {
          assert.equal(started.length, 2, 'one new program');
          assert.equal(started[1].child.exitCode, null, 'second program stays alive');
          if (passed % 40 === 0) assert.equal(holderOf(file), second, 'which keeps the lease');
        });
        assert.equal(holderOf(file), second, 'which keeps the lease');
        const beforeStop = started.length;
        const stopPromise = worker.stop();
        await clock.runDue();
        assert.deepEqual(started[1].kills, ['SIGTERM'], 'worker.stop() signals the second child');
        assert.deepEqual(
          await finishProgramShutdown(started[1], { boundMs: 4000, what: 'worker.stop() second child exit' }),
          { code: 0, signal: null },
        );
        await clock.finish(stopPromise, 'worker.stop()', 0);
        workerStopped = true;
        await clock.runDue();
        assert.equal(started.length, beforeStop, 'no child starts after stop');
        assert.equal(holderOf(file), null);
        await watch(clock, 200, () => {
          assert.equal(started.length, beforeStop, 'no child starts after stop');
        });
      });
    });
  }
});
