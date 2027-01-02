// Tests of stopping an in-flight wake child when its
// tool server exits or its waker stops (Codex `codex queue`, Copilot
// `github session send`).
//
// Requirement:
//   A wake in flight when its server exits (Codex `codex queue`, Copilot
//   `github session send`) loses its 15 s time limit, because that timer lives
//   in the exiting server: a harmless child ended at 16.2 s with nobody to stop
//   it. Stop that child before the exit. Its outcome is uncertain, so the
//   claims, the attempt and the hold stay.
//
// Spec: docs/design.md (wake table normative
//   rules): "An attempt whose delivery is uncertain (a timeout, or a crash
//   between the send and its record) keeps its claim, so the notice is
//   announced at most once per chat; it stays unread and shows at the next
//   inbox call. When a mailroom loses the lease after it has claimed notices
//   for a chat, before the wake is sent or while it is in flight, the old round
//   writes nothing more: its claims, attempt and hold stay; those notices get no wake and no hint of their own,
//   stay unread for that chat's inbox, and a later hint for that chat counts
//   them; one line is logged."
//
// Never runs real codex, github, gcloud, agentapi, or orca. Never touches
// /tmp or ~/.heyfleet; all scratch files and stores live under <repo>/.tmp.
//
// Time (2027-01-01): each test holds Date, setTimeout, setInterval and
// performance.now on one clock (fixtures/held-clock.js) before any store, lease,
// server or waker starts. execFile timeouts are virtualized onto the held clock
// so zero real 15 s timers run; surrogate child scripts are static text with no
// timers of their own; real child exit is awaited via ChildProcess 'close'
// events directly, and shutdown/post-exit commits are bounded strictly on mock
// time. The per-test timeout is only a safety limit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { attemptCount, claimAnnouncements, listUnread } from '../../core/notices.js';
import { scratch, waitFor } from '../core/helpers/procs.js';
import { heldClock } from '../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../core/fixtures/held-watch.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { certs, MINUTE, NOW } from '../core/helpers/messages.js';
import {
  APP_CODEX,
  FAST,
  TOKENS,
  makeHome,
  codexStore,
  setIdentity as setCodexIdentity,
  unreadLine,
} from './codex/helpers.js';
import {
  copilotStore,
  setIdentity as setCopilotIdentity,
  CHAT_1,
  CHAT_2,
} from './copilot/helpers.js';
import { claimedIds, logRecorder, assertOneLine } from './copilot/waker-helpers.js';

const { ChildProcess } = childProcess;
const origExecFile = childProcess.execFile;
const origSpawn = childProcess.spawn;

// Active per-test child observer installed by installChildObserver(s).
let activeObserver = null;

function parseExecFileArgs(file, argsOrOpts, optsOrCb, maybeCb) {
  let args = [];
  let options = {};
  let callback;
  if (Array.isArray(argsOrOpts)) {
    args = argsOrOpts;
    if (typeof optsOrCb === 'function') {
      callback = optsOrCb;
    } else {
      if (optsOrCb && typeof optsOrCb === 'object') options = optsOrCb;
      if (typeof maybeCb === 'function') callback = maybeCb;
    }
  } else if (typeof argsOrOpts === 'function') {
    callback = argsOrOpts;
  } else {
    if (argsOrOpts && typeof argsOrOpts === 'object') options = argsOrOpts;
    if (typeof optsOrCb === 'function') callback = optsOrCb;
  }
  return { file, args, options, callback };
}

// Wraps child_process.execFile (preserving util.promisify.custom) and
// child_process.spawn BEFORE importing the server/waker modules so every child
// spawn is observed synchronously and positive execFile timeouts live on the
// held mock clock (zero real 15 s execFile timers).
function wrappedExecFile(file, argsOrOpts, optsOrCb, maybeCb) {
  const parsed = parseExecFileArgs(file, argsOrOpts, optsOrCb, maybeCb);
  const observer = activeObserver;
  const origTimeout = parsed.options?.timeout;
  const virtualize = observer !== null && typeof origTimeout === 'number' && origTimeout > 0;
  const passOptions = virtualize ? { ...parsed.options, timeout: 0 } : parsed.options;
  const child = parsed.callback
    ? origExecFile(parsed.file, parsed.args, passOptions, parsed.callback)
    : origExecFile(parsed.file, parsed.args, passOptions);
  if (observer !== null) {
    observer.record({
      kind: 'execFile',
      file: parsed.file,
      args: parsed.args,
      options: parsed.options,
      child,
      virtualTimeoutMs: virtualize ? origTimeout : 0,
    });
  }
  return child;
}

wrappedExecFile[promisify.custom] = function execFilePromisified(...args) {
  const { promise, resolve, reject } = Promise.withResolvers();
  promise.child = wrappedExecFile(...args, (err, stdout, stderr) => {
    if (err !== null) {
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    } else {
      resolve({ stdout, stderr });
    }
  });
  return promise;
};

function wrappedSpawn(command, argsOrOpts, maybeOpts) {
  let args = [];
  let options = {};
  if (Array.isArray(argsOrOpts)) {
    args = argsOrOpts;
    if (maybeOpts && typeof maybeOpts === 'object') options = maybeOpts;
  } else if (argsOrOpts && typeof argsOrOpts === 'object') {
    options = argsOrOpts;
  }
  const child = origSpawn(command, args, options);
  if (activeObserver !== null) {
    activeObserver.record({
      kind: 'spawn',
      file: command,
      args,
      options,
      child,
      virtualTimeoutMs: 0,
    });
  }
  return child;
}

childProcess.execFile = wrappedExecFile;
childProcess.spawn = wrappedSpawn;
syncBuiltinESMExports();

const { startCodexToolServer } = await import('../../plugins/codex/scripts/server.js');
const codexWakerNs = await import('../../plugins/codex/scripts/waker.js');
const { codexQueue, startWaker: startCodexWaker } = codexWakerNs;
const { startCopilotToolServer } = await import('../../plugins/copilot/scripts/server.js');
const copilotWakerNs = await import('../../core/copilot-waker.js');
const { APP_EXECUTABLE, copilotSend, startWaker: startCopilotWaker } = copilotWakerNs;

// Since 2026-12-28 each wake keeps its own record (wakeRecords) instead of
// one hold per chat; both wakers' wakeRecords are looked up when called, so
// that a waker without it fails the test that needs it, by name. A stop while
// the line or send is in flight leaves no record that can retry; in Codex the
// line's record stays, for its start and its opening.
const recordsOf = (ns, store, chat) => {
  assert.equal(typeof ns.wakeRecords, 'function', 'the waker exports wakeRecords');
  return ns.wakeRecords(store, chat);
};
const codexRecords = (store, chat) => recordsOf(codexWakerNs, store, chat);
const copilotRecords = (store, chat) => recordsOf(copilotWakerNs, store, chat);
// A record that can still give a retry: promoted, and keeping a notice.
const canRetry = (records) => records.filter((r) => r.pending !== true && (r.ids ?? []).length > 0);

const execFileAsync = promisify(childProcess.execFile);
const posixOnly = { skip: process.platform === 'win32', timeout: 60_000 };
const EMPTY_WAIT_MS = 20;
const CLOSE_LIMIT_MS = 200;
const WATCH_MS = 250;

// Real timer captured before any test mocks timers, used solely to wait for
// real OS child startup (surrogate writing its pidFile) without advancing the
// held clock.
const realSetTimeout = setTimeout;
const realPause = () => new Promise((resolve) => realSetTimeout(resolve, 1));
const realWork = (done, what) =>
  waitFor(done, { timeoutMs: 15_000, what, pause: realPause }).catch((error) => assert.fail(error.message));

// Normalizes a signal passed to ChildProcess.prototype.kill to its name
// (numeric signal numbers via os.constants.signals; undefined defaults to
// 'SIGTERM', matching test/core/copilot-waker.test.js).
const signalName = (signal) =>
  typeof signal === 'number'
    ? Object.keys(os.constants.signals).find((name) => os.constants.signals[name] === signal)
    : signal ?? 'SIGTERM';

// Tracks open DatabaseSync connections under `dir` so a failed teardown can
// close leaked scratch handles before folder removal (2027-01-01). Never
// called on a clean teardown, keeping omitted product closes visible.
function trackScratchDbs(s, dir) {
  const root = path.resolve(dir) + path.sep;
  const D = DatabaseSync.prototype;
  const origExec = D.exec;
  const origPrepare = D.prepare;
  const dbs = new Set();
  const note = (db) => {
    if (!db || !db.isOpen) return;
    let loc;
    try {
      loc = db.location();
    } catch {
      return;
    }
    if (typeof loc === 'string' && loc !== '' && path.resolve(loc).startsWith(root)) dbs.add(db);
  };
  D.exec = function exec(...args) {
    note(this);
    return origExec.apply(this, args);
  };
  D.prepare = function prepare(...args) {
    note(this);
    return origPrepare.apply(this, args);
  };
  s.onCleanup(() => {
    D.exec = origExec;
    D.prepare = origPrepare;
  });
  return () => {
    for (const db of dbs) {
      if (!db.isOpen) continue;
      try {
        if (db.isTransaction) origExec.call(db, 'ROLLBACK');
      } catch {
        // best-effort rollback before closing
      }
      try {
        db.close();
      } catch {
        // best-effort close
      }
    }
  };
}

// Records every ChildProcess spawned via execFile/spawn during one test,
// schedules any positive execFile timeout on the held mock clock (clearing it
// on child close/error), and records signals sent via ChildProcess.prototype.kill.
function installChildObserver(s) {
  const spawns = [];
  const killsByPid = new Map();
  const origKill = ChildProcess.prototype.kill;
  ChildProcess.prototype.kill = function kill(signal, ...rest) {
    if (Number.isInteger(this.pid)) {
      const list = killsByPid.get(this.pid) ?? [];
      list.push(signalName(signal));
      killsByPid.set(this.pid, list);
    }
    return origKill.call(this, signal, ...rest);
  };
  const observer = {
    record({ kind, file, args, options, child, virtualTimeoutMs }) {
      let closedFlag = false;
      let timer = null;
      if (virtualTimeoutMs > 0) {
        const killSignal = options?.killSignal ?? 'SIGTERM';
        timer = globalThis.setTimeout(() => {
          timer = null;
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill(killSignal);
            } catch {
              // already exited
            }
          }
        }, virtualTimeoutMs);
        timer?.unref?.();
      }
      const clearTimer = () => {
        if (timer !== null) {
          globalThis.clearTimeout(timer);
          timer = null;
        }
      };
      const closed = new Promise((resolve) => {
        const done = (info) => {
          if (closedFlag) return;
          closedFlag = true;
          clearTimer();
          resolve(info);
        };
        child.once('close', (code, signal) => done({ code, signal, error: null }));
        child.once('error', (error) => done({ code: null, signal: null, error }));
      });
      spawns.push({
        kind,
        file,
        args,
        options,
        child,
        closed,
        isClosed: () => closedFlag,
      });
    },
  };
  activeObserver = observer;
  const killAllOpen = () => {
    for (const entry of spawns) {
      if (!entry.isClosed()) {
        try {
          origKill.call(entry.child, 'SIGKILL');
        } catch {
          // already exited
        }
      }
    }
  };
  s.onCleanup(async () => {
    try {
      killAllOpen();
      for (const entry of spawns) {
        if (!entry.isClosed()) await entry.closed;
      }
    } finally {
      activeObserver = null;
      ChildProcess.prototype.kill = origKill;
    }
  });
  return {
    spawns,
    killsFor: (pid) => [...(killsByPid.get(pid) ?? [])],
    killAllOpen,
  };
}

// Verifies the wake execFile call carried its real 15 s SIGKILL no-shell options.
function assertWakeExecOptions(spawned, label) {
  assert.equal(spawned.kind, 'execFile', `${label}: spawned via execFile`);
  assert.equal(spawned.options?.timeout, 15_000, `${label}: wake execFile timeout must be 15000 ms`);
  assert.equal(spawned.options?.killSignal, 'SIGKILL', `${label}: wake execFile killSignal must be SIGKILL`);
  assert.equal(spawned.options?.shell, false, `${label}: wake execFile shell must be false`);
}

// Waits for the hanging surrogate to install its SIGTERM trap and write pidFile;
// bails immediately with ERR_ASSERTION if the child exits before writing it.
async function waitForPidFile(spawned, pidFile, what) {
  await realWork(() => fs.existsSync(pidFile) || spawned.isClosed(), what);
  if (spawned.isClosed() && !fs.existsSync(pidFile)) {
    const exit = await spawned.closed;
    assert.fail(
      `${what}: child exited before writing pidFile (code=${exit.code}, signal=${exit.signal}, error=${exit.error?.message ?? 'none'})`,
    );
  }
}

function formatRejection(reason) {
  if (reason instanceof Error) return reason.stack || reason.message;
  try {
    return typeof reason === 'string' ? JSON.stringify(reason) : String(reason);
  } catch {
    return Object.prototype.toString.call(reason);
  }
}

// Captures child/store state at the exact microtask when closePromise settles,
// before any extra event-loop turns or clock advances. Tracks fulfillment vs.
// rejection with an explicit boolean so falsy rejection reasons never pass
// (2027-01-01).
function trackCloseSettlement(closePromise, snapshot) {
  let settledAtClose = null;
  const tracked = Promise.resolve(closePromise).then(
    (value) => {
      settledAtClose = { ...snapshot(), rejected: false, value };
    },
    (reason) => {
      settledAtClose = { ...snapshot(), rejected: true, reason };
    },
  );
  return { tracked, get: () => settledAtClose };
}

function assertCloseFulfilled(atClose, what) {
  assert.ok(atClose !== null, `${what}: settlement snapshot missing`);
  if (atClose.rejected) {
    assert.fail(`${what}: rejected unexpectedly (${formatRejection(atClose.reason)})`);
  }
}

// Awaits shutdown settlement on the held clock and fails by assertion on any
// rejection (including falsy reasons) while preserving the rejection details
// (2027-01-01).
async function assertShutdownFulfilled(clock, promise, what, limitMs) {
  let settled = false;
  let rejected = false;
  let reason;
  let value;
  Promise.resolve(promise).then(
    (v) => {
      value = v;
      settled = true;
    },
    (r) => {
      rejected = true;
      reason = r;
      settled = true;
    },
  );
  await clock.runDue();
  await clock.until(() => settled, what, limitMs);
  if (rejected) {
    assert.fail(`${what}: rejected unexpectedly (${formatRejection(reason)})`);
  }
  return value;
}

const leaseHolder = (store) =>
  store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;

const noticeState = (store, id) =>
  store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    throw error;
  }
}

function readPid(file) {
  const pid = Number(fs.readFileSync(file, 'utf8').trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `valid child PID in ${file}, got ${pid}`);
  return pid;
}

function readLaunches(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

// One log line for an in-flight wake stopped on server exit (either lease-loss
// in flight or stopped/uncertain wake), naming the bot and chat and leaking no
// notice body. Rejects definite-failure ("not queued" / "not sent") messages.
function assertOneInFlightLogLine(lines, { bot, chat, secrets }) {
  assertOneLine(lines, secrets);
  const line = lines[0];
  assert.ok(line.includes(bot), `log line names bot ${bot}: ${JSON.stringify(line)}`);
  assert.ok(line.includes(chat), `log line names chat ${chat}: ${JSON.stringify(line)}`);
  assert.match(
    line,
    /\b(lease\b.*\b(lost|loss|released)|in[- ]flight|stopped|timed out|cancelled|canceled|aborted|may have been|may not have been)\b/i,
    `log line describes lost-lease or in-flight uncertain wake: ${JSON.stringify(line)}`,
  );
}

// Static child scripts (no dynamic path interpolation into code strings).
// The hanging surrogate traps SIGTERM, atomically publishes its PID to
// child.pid, records every launch to launches.jsonl, and stays alive via open
// stdin (no child timer), writing finished.marker only if stdin ends cleanly.
const HANGING_SURROGATE_SOURCE = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  'const dir = path.dirname(fileURLToPath(import.meta.url));',
  "const pidFile = path.join(dir, 'child.pid');",
  "const pidsFile = path.join(dir, 'all.pids');",
  "const launchesFile = path.join(dir, 'launches.jsonl');",
  "const markerFile = path.join(dir, 'finished.marker');",
  "process.on('SIGTERM', () => {});",
  'fs.appendFileSync(pidsFile, `${process.pid}\\n`);',
  'fs.appendFileSync(launchesFile, `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\\n`);',
  'const tmp = `${pidFile}.${process.pid}.tmp`;',
  'fs.writeFileSync(tmp, `${process.pid}\\n`);',
  'fs.renameSync(tmp, pidFile);',
  'process.stdin.resume();',
  "process.stdin.on('end', () => {",
  "  fs.writeFileSync(markerFile, 'completed\\n');",
  '  process.exit(0);',
  '});',
  '',
].join('\n');

const FAST_SURROGATE_SOURCE = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  'const dir = path.dirname(fileURLToPath(import.meta.url));',
  "const launchesFile = path.join(dir, 'launches.jsonl');",
  "const doneFile = path.join(dir, 'done.pid');",
  'fs.appendFileSync(launchesFile, `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\\n`);',
  'const tmp = `${doneFile}.${process.pid}.tmp`;',
  'fs.writeFileSync(tmp, `${process.pid}\\n`);',
  'fs.renameSync(tmp, doneFile);',
  'process.exit(0);',
  '',
].join('\n');

// Static shell wrapper that exec's Node in-place (preserving PID) by reading
// sibling data files node-path and script-path next to itself.
const CODEX_WRAPPER_SCRIPT = [
  '#!/bin/sh',
  'dir=$(dirname "$0")',
  'node_bin=$(cat "$dir/node-path")',
  'script=$(cat "$dir/script-path")',
  'exec "$node_bin" "$script" "$@"',
  '',
].join('\n');

function writeCodexWrapper(dir, scriptPath) {
  const codexDir = path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'node-path'), process.execPath);
  fs.writeFileSync(path.join(codexDir, 'script-path'), scriptPath);
  const codexPath = path.join(codexDir, 'codex');
  fs.writeFileSync(codexPath, CODEX_WRAPPER_SCRIPT);
  fs.chmodSync(codexPath, 0o755);
  return codexPath;
}

// Writes a harmless Node surrogate that traps SIGTERM, atomically publishes its
// PID to pidFile, records every launch to launchesFile, and stays alive on
// stdin without any timer (never reaching markerFile when killed). Also creates
// an executable wrapper at <dir>/ChatGPT.app/Contents/Resources/codex-cli/codex
// that exec's Node in-place (preserving PID) so Codex's default codexQueue runs
// it directly.
function makeHangingSurrogate(s, name) {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'hanging-surrogate.mjs');
  const pidFile = path.join(dir, 'child.pid');
  const pidsFile = path.join(dir, 'all.pids');
  const launchesFile = path.join(dir, 'launches.jsonl');
  const markerFile = path.join(dir, 'finished.marker');

  fs.writeFileSync(scriptPath, HANGING_SURROGATE_SOURCE);
  const codexPath = writeCodexWrapper(dir, scriptPath);

  const trackedPids = new Set();
  const trackPid = (pid) => {
    if (Number.isInteger(pid) && pid > 1) trackedPids.add(pid);
  };
  const collectPids = () => {
    for (const file of [pidFile, pidsFile]) {
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 1) trackedPids.add(pid);
      }
    }
    return [...trackedPids];
  };
  const killAll = () => {
    for (const pid of collectPids()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
  };
  s.onCleanup(async () => {
    killAll();
    for (const pid of collectPids()) {
      await realWork(() => !isAlive(pid), `surrogate child ${pid} to exit`).catch(() => {});
    }
  });

  return { scriptPath, codexPath, pidFile, launchesFile, markerFile, trackPid, killAll };
}

// Writes a harmless Node surrogate that records its invocation and exits 0.
function makeFastExitSurrogate(s, name) {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'fast-surrogate.mjs');
  const launchesFile = path.join(dir, 'launches.jsonl');
  const doneFile = path.join(dir, 'done.pid');

  fs.writeFileSync(scriptPath, FAST_SURROGATE_SOURCE);
  const codexPath = writeCodexWrapper(dir, scriptPath);

  return { scriptPath, codexPath, launchesFile, doneFile };
}

// ============================================================ 1. Codex server exit

test('Codex startCodexToolServer (default queue): stdin EOF stops and reaps in-flight SIGTERM-trapping child before server.closed resolves, keeps claims/attempt/hold, releases lease, skips second chat, and logs one line', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-codex-srv-');
  const clock = heldClock(t, NOW);
  const forceCloseScratchDbs = trackScratchDbs(s, s.dir);
  const children = installChildObserver(s);
  const surrogate = makeHangingSurrogate(s, 'codex-surrogate');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);

  const base = NOW - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  await setCodexIdentity(ctx.store, 'chat-kq', 'kq');
  await setCodexIdentity(ctx.store, 'chat-ops', 'ops');

  const secretWake = 'codex-exit-secret-wake-kq-103';
  const secretPassive = 'codex-exit-secret-passive-kq-103';
  const secretOps = 'codex-exit-secret-wake-ops-103';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  ctx.lease.release();

  const logs = logRecorder();
  const errors = [];
  const pubsub = google.client('codex');
  const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  // No `queue` option passed: exercises the server's real default codexQueue(parentExecutable).
  const server = await startCodexToolServer({
    home: b.home,
    env: {},
    parentExecutable: surrogate.codexPath,
    input,
    output,
    pubsub,
    tokens: TOKENS,
    certs,
    wakeEveryMs: 20,
    log: logs.log,
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  });

  let ended = false;
  let closeAttempted = false;
  let closeDone = false;
  let testFailed = false;
  try {
    assert.equal(server.on, true, 'set-up: bundled codex path turns the Codex server on');
    await clock.finish(client.initialize(), 'Codex initialize', CLOSE_LIMIT_MS);
    await clock.until(
      () => leaseHolder(ctx.store) !== null && claimedIds(ctx.store, 'chat-kq').length === 2 && children.spawns.length >= 1,
      'default codexQueue to claim chat-kq and start child',
      500,
    );
    const spawned = children.spawns[0];
    assertWakeExecOptions(spawned, 'Codex wake');
    await waitForPidFile(spawned, surrogate.pidFile, 'default codexQueue to launch the surrogate child');
    const childPid = readPid(surrogate.pidFile);
    assert.equal(spawned.child.pid, childPid, 'set-up: observed child matches surrogate PID');
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before stdin EOF');
    assert.ok(leaseHolder(ctx.store), 'set-up: server holds the lease while wake is in flight');

    await clock.runDue();
    const spawnsBeforeStop = children.spawns.length;
    const launchesBeforeStop = readLaunches(surrogate.launchesFile).length;
    const pubsubCallsBeforeStop = pubsub.calls.length;
    const closeWatch = trackCloseSettlement(server.closed, () => ({
      childClosed: spawned.isClosed(),
      alive: isAlive(childPid),
      marker: fs.existsSync(surrogate.markerFile),
      lease: leaseHolder(ctx.store),
    }));
    ended = true;
    client.end();
    await clock.runDue();
    assert.deepEqual(
      children.killsFor(childPid),
      ['SIGKILL'],
      'stdin EOF must send SIGKILL to the in-flight wake child immediately',
    );
    await spawned.closed;
    closeAttempted = true;
    await clock.finish(
      closeWatch.tracked,
      'Codex server.closed after stdin EOF',
      Math.min(Math.max(outMs(), 0), CLOSE_LIMIT_MS),
    );
    const atClose = closeWatch.get();
    assertCloseFulfilled(atClose, 'Codex server.closed after stdin EOF');
    closeDone = true;

    assert.equal(
      atClose.childClosed,
      true,
      'in-flight Codex wake child must have closed before server.closed resolves',
    );
    assert.equal(
      atClose.alive,
      false,
      'in-flight Codex wake child must not be alive when server.closed resolves',
    );
    assert.equal(
      isAlive(childPid),
      false,
      'in-flight Codex wake child must be stopped and reaped before server.closed resolves',
    );
    assert.equal(
      atClose.marker,
      false,
      'stopped Codex child must not write its completion marker',
    );
    assert.equal(
      fs.existsSync(surrogate.markerFile),
      false,
      'stopped Codex child must not write its completion marker',
    );
    assert.deepEqual(
      claimedIds(ctx.store, 'chat-kq'),
      [nWake.id, nPassive.id].sort(),
      'claims in announced must stay for both notices on uncertain exit',
    );
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: 'chat-kq', channel: 'queue' }),
      1,
      'attempt count must stay 1',
    );
    const kept = codexRecords(ctx.store, 'chat-kq');
    assert.equal(kept.length, 1, `the line's record for chat-kq must stay: ${JSON.stringify(kept)}`);
    assert.deepEqual(canRetry(kept), [], 'and it gives no retry');
    assert.equal(noticeState(ctx.store, nWake.id), 'unread', 'the notice must stay unread');
    assert.equal(noticeState(ctx.store, nPassive.id), 'unread', 'the notice for information must stay unread');
    assert.equal(
      claimAnnouncements(ctx.store, { chat: 'chat-kq' }).claimed,
      0,
      'claimed notices get no duplicate hint of their own',
    );
    assert.equal(atClose.lease, null, 'lease must be released before server.closed resolves');
    assert.equal(leaseHolder(ctx.store), null, 'lease must be released on exit');

    const launches = readLaunches(surrogate.launchesFile);
    assert.equal(children.spawns.length, 1, 'only one Codex child spawned; second chat was not woken');
    assert.equal(launches.length, 1, 'second chat must not be woken on server exit');
    assert.deepEqual(claimedIds(ctx.store, 'chat-ops'), [], 'second chat has no claims');
    assert.equal(
      attemptCount(ctx.store, { messageId: nOps.id, chat: 'chat-ops', channel: 'queue' }),
      0,
      'second chat has 0 attempts',
    );
    assert.deepEqual(codexRecords(ctx.store, 'chat-ops'), [], 'second chat has no record');
    assert.equal(noticeState(ctx.store, nOps.id), 'unread', 'second chat notice stays unread');

    assertOneInFlightLogLine(logs.lines, {
      bot: 'kq',
      chat: 'chat-kq',
      secrets: [secretWake, secretPassive, secretOps],
    });
    assert.deepEqual(errors, [], 'no mailroom errors');
    await clock.runDue();
    assert.equal(pubsub.calls.length, pubsubCallsBeforeStop, 'no immediate Google call after server.closed');
    assert.equal(children.spawns.length, spawnsBeforeStop, 'no immediate Codex child after server.closed');
    assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no immediate Codex launch after server.closed');
    await watch(clock, WATCH_MS, () => {
      assert.equal(pubsub.calls.length, pubsubCallsBeforeStop, 'no late Google call after server.closed');
      assert.equal(children.spawns.length, spawnsBeforeStop, 'no late Codex child after server.closed');
      assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no late Codex launch after server.closed');
    });
  } catch (err) {
    testFailed = true;
    throw err;
  } finally {
    children.killAllOpen();
    surrogate.killAll();
    for (const entry of children.spawns) {
      if (!entry.isClosed()) await entry.closed;
    }
    if (!closeAttempted) {
      if (!ended) client.end();
      try {
        await assertShutdownFulfilled(
          clock,
          server.closed,
          'Codex server cleanup close',
          Math.min(Math.max(outMs(), 0), CLOSE_LIMIT_MS),
        );
        closeDone = true;
      } catch {
        // closeDone remains false; forceCloseScratchDbs runs below.
      }
    }
    if (testFailed || !closeDone) forceCloseScratchDbs();
  }
});

// ============================================================ 2. Copilot server exit

test('Copilot startCopilotToolServer (copilotSend surrogate): stdin EOF stops and reaps in-flight SIGTERM-trapping child before server.closed resolves, keeps claims/attempt/hold, releases lease, skips second chat, and logs one line', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-copilot-srv-');
  const clock = heldClock(t, NOW);
  const forceCloseScratchDbs = trackScratchDbs(s, s.dir);
  const children = installChildObserver(s);
  const surrogate = makeHangingSurrogate(s, 'copilot-surrogate');
  const b = makeHome(s, 'home', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);

  const base = NOW - MINUTE;
  const ctx = copilotStore(s, b.home, { base });
  await setCopilotIdentity(ctx.store, CHAT_1, 'kq');
  await setCopilotIdentity(ctx.store, CHAT_2, 'ops');

  const secretWake = 'copilot-exit-secret-wake-kq-103';
  const secretPassive = 'copilot-exit-secret-passive-kq-103';
  const secretOps = 'copilot-exit-secret-wake-ops-103';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  ctx.lease.release();

  const runCalls = [];
  // Pass copilotSend's real execFile options through unchanged and preserve `.child`.
  const run = (file, args, options) => {
    runCalls.push([file, args, options]);
    return execFileAsync(process.execPath, [surrogate.scriptPath, ...args], options);
  };

  const logs = logRecorder();
  const errors = [];
  const pubsub = google.client('copilot');
  const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startCopilotToolServer({
    home: b.home,
    env: {},
    gate: () => true,
    input,
    output,
    pubsub,
    tokens: TOKENS,
    certs,
    send: copilotSend(APP_EXECUTABLE, { run }),
    ready: async () => true,
    wakeEveryMs: 20,
    log: logs.log,
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  });

  let ended = false;
  let closeAttempted = false;
  let closeDone = false;
  let testFailed = false;
  try {
    assert.equal(server.on, true, 'set-up: Copilot server is on');
    await clock.finish(client.initialize(), 'Copilot initialize', CLOSE_LIMIT_MS);
    await clock.until(
      () => runCalls.length >= 1 && children.spawns.length >= 1,
      'copilotSend to invoke run and spawn child',
      500,
    );
    const spawned = children.spawns[0];
    assertWakeExecOptions(spawned, 'Copilot wake');
    await waitForPidFile(spawned, surrogate.pidFile, 'copilotSend to launch the surrogate child');
    const childPid = readPid(surrogate.pidFile);
    assert.equal(spawned.child.pid, childPid, 'set-up: observed child matches surrogate PID');
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before stdin EOF');
    assert.ok(leaseHolder(ctx.store), 'set-up: server holds the lease while wake is in flight');

    await clock.runDue();
    const spawnsBeforeStop = children.spawns.length;
    const runCallsBeforeStop = runCalls.length;
    const launchesBeforeStop = readLaunches(surrogate.launchesFile).length;
    const pubsubCallsBeforeStop = pubsub.calls.length;
    const closeWatch = trackCloseSettlement(server.closed, () => ({
      childClosed: spawned.isClosed(),
      alive: isAlive(childPid),
      marker: fs.existsSync(surrogate.markerFile),
      lease: leaseHolder(ctx.store),
    }));
    ended = true;
    client.end();
    await clock.runDue();
    assert.deepEqual(
      children.killsFor(childPid),
      ['SIGKILL'],
      'stdin EOF must send SIGKILL to the in-flight wake child immediately',
    );
    await spawned.closed;
    closeAttempted = true;
    await clock.finish(
      closeWatch.tracked,
      'Copilot server.closed after stdin EOF',
      Math.min(Math.max(outMs(), 0), CLOSE_LIMIT_MS),
    );
    const atClose = closeWatch.get();
    assertCloseFulfilled(atClose, 'Copilot server.closed after stdin EOF');
    closeDone = true;

    assert.equal(
      atClose.childClosed,
      true,
      'in-flight Copilot wake child must have closed before server.closed resolves',
    );
    assert.equal(
      atClose.alive,
      false,
      'in-flight Copilot wake child must not be alive when server.closed resolves',
    );
    assert.equal(
      isAlive(childPid),
      false,
      'in-flight Copilot wake child must be stopped and reaped before server.closed resolves',
    );
    assert.equal(
      atClose.marker,
      false,
      'stopped Copilot child must not write its completion marker',
    );
    assert.equal(
      fs.existsSync(surrogate.markerFile),
      false,
      'stopped Copilot child must not write its completion marker',
    );
    assert.deepEqual(
      claimedIds(ctx.store, CHAT_1),
      [nWake.id, nPassive.id].sort(),
      'claims in announced must stay for both notices on uncertain exit',
    );
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: CHAT_1, channel: 'send' }),
      1,
      'attempt count must stay 1',
    );
    assert.deepEqual(canRetry(copilotRecords(ctx.store, CHAT_1)), [], 'no record for CHAT_1 that can retry');
    assert.equal(noticeState(ctx.store, nWake.id), 'unread', 'the notice must stay unread');
    assert.equal(noticeState(ctx.store, nPassive.id), 'unread', 'the notice for information must stay unread');
    assert.equal(
      claimAnnouncements(ctx.store, { chat: CHAT_1 }).claimed,
      0,
      'claimed notices get no duplicate hint of their own',
    );
    assert.equal(atClose.lease, null, 'lease must be released before server.closed resolves');
    assert.equal(leaseHolder(ctx.store), null, 'lease must be released on exit');

    assert.equal(runCalls.length, 1, 'copilotSend ran once; second chat was not woken');
    assert.equal(runCalls[0][0], APP_EXECUTABLE, 'copilotSend targeted the real app executable');
    assert.equal(children.spawns.length, 1, 'only one Copilot child spawned');
    assert.equal(readLaunches(surrogate.launchesFile).length, 1, 'only one surrogate child launched');
    assert.deepEqual(claimedIds(ctx.store, CHAT_2), [], 'second chat has no claims');
    assert.equal(
      attemptCount(ctx.store, { messageId: nOps.id, chat: CHAT_2, channel: 'send' }),
      0,
      'second chat has 0 attempts',
    );
    assert.deepEqual(copilotRecords(ctx.store, CHAT_2), [], 'second chat has no record');
    assert.equal(noticeState(ctx.store, nOps.id), 'unread', 'second chat notice stays unread');

    assertOneInFlightLogLine(logs.lines, {
      bot: 'kq',
      chat: CHAT_1,
      secrets: [secretWake, secretPassive, secretOps],
    });
    assert.deepEqual(errors, [], 'no mailroom errors');
    await clock.runDue();
    assert.equal(pubsub.calls.length, pubsubCallsBeforeStop, 'no immediate Google call after server.closed');
    assert.equal(children.spawns.length, spawnsBeforeStop, 'no immediate Copilot child after server.closed');
    assert.equal(runCalls.length, runCallsBeforeStop, 'no immediate copilotSend run after server.closed');
    assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no immediate Copilot launch after server.closed');
    await watch(clock, WATCH_MS, () => {
      assert.equal(pubsub.calls.length, pubsubCallsBeforeStop, 'no late Google call after server.closed');
      assert.equal(children.spawns.length, spawnsBeforeStop, 'no late Copilot child after server.closed');
      assert.equal(runCalls.length, runCallsBeforeStop, 'no late copilotSend run after server.closed');
      assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no late Copilot launch after server.closed');
    });
  } catch (err) {
    testFailed = true;
    throw err;
  } finally {
    children.killAllOpen();
    surrogate.killAll();
    for (const entry of children.spawns) {
      if (!entry.isClosed()) await entry.closed;
    }
    if (!closeAttempted) {
      if (!ended) client.end();
      try {
        await assertShutdownFulfilled(
          clock,
          server.closed,
          'Copilot server cleanup close',
          Math.min(Math.max(outMs(), 0), CLOSE_LIMIT_MS),
        );
        closeDone = true;
      } catch {
        // closeDone remains false; forceCloseScratchDbs runs below.
      }
    }
    if (testFailed || !closeDone) forceCloseScratchDbs();
  }
});

// ============================================================ 3. Direct startWaker.stop()

test('Codex startWaker.stop() with codexQueue: kills and reaps in-flight SIGTERM-trapping child before resolving (even with lease still held), keeps claims/attempt/hold, and does not wake a second chat', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-codex-waker-');
  const clock = heldClock(t, NOW);
  const children = installChildObserver(s);
  const surrogate = makeHangingSurrogate(s, 'codex-direct');
  const home = path.join(s.dir, 'home');
  const base = NOW - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setCodexIdentity(ctx.store, 'chat-kq', 'kq');
  await setCodexIdentity(ctx.store, 'chat-ops', 'ops');

  const secretWake = 'codex-waker-stop-secret-kq-103';
  const secretPassive = 'codex-waker-stop-passive-kq-103';
  const secretOps = 'codex-waker-stop-secret-ops-103';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  // Keep ctx.lease held to prove waker.stop() itself kills the child and treats
  // the outcome as uncertain without relying on lease release.

  const logs = logRecorder();
  const errors = [];
  const waker = startCodexWaker({
    store: ctx.store,
    lease: ctx.lease,
    queue: codexQueue(surrogate.codexPath),
    everyMs: 20,
    log: logs.log,
    onError: (e) => errors.push(e),
  });

  let stopPromise = null;
  let stopAttempted = false;
  try {
    await clock.until(
      () => claimedIds(ctx.store, 'chat-kq').length === 2 && children.spawns.length >= 1,
      'direct Codex waker to claim chat-kq and spawn child',
      500,
    );
    const spawned = children.spawns[0];
    assertWakeExecOptions(spawned, 'direct Codex wake');
    await waitForPidFile(spawned, surrogate.pidFile, 'direct Codex waker to launch surrogate child');
    const childPid = readPid(surrogate.pidFile);
    assert.equal(spawned.child.pid, childPid, 'set-up: observed child matches surrogate PID');
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before waker.stop()');

    const spawnsBeforeStop = children.spawns.length;
    const launchesBeforeStop = readLaunches(surrogate.launchesFile).length;
    stopPromise = waker.stop();
    const closeWatch = trackCloseSettlement(stopPromise, () => ({
      childClosed: spawned.isClosed(),
      alive: isAlive(childPid),
      marker: fs.existsSync(surrogate.markerFile),
    }));
    await clock.runDue();
    assert.deepEqual(
      children.killsFor(childPid),
      ['SIGKILL'],
      'waker.stop() must send SIGKILL to the in-flight wake child immediately',
    );
    await spawned.closed;
    stopAttempted = true;
    await clock.finish(closeWatch.tracked, 'Codex waker.stop()', 0);
    const atClose = closeWatch.get();
    assertCloseFulfilled(atClose, 'Codex waker.stop()');

    assert.equal(
      atClose.childClosed,
      true,
      'in-flight Codex child must have closed before waker.stop() resolves',
    );
    assert.equal(
      atClose.alive,
      false,
      'in-flight Codex child must not be alive when waker.stop() resolves',
    );
    assert.equal(
      isAlive(childPid),
      false,
      'in-flight Codex child must be killed and reaped before waker.stop() resolves',
    );
    assert.equal(
      atClose.marker,
      false,
      'stopped Codex child must not write its marker',
    );
    assert.equal(
      fs.existsSync(surrogate.markerFile),
      false,
      'stopped Codex child must not write its marker',
    );
    assert.deepEqual(
      claimedIds(ctx.store, 'chat-kq'),
      [nWake.id, nPassive.id].sort(),
      'claims stay when waker.stop() interrupts an in-flight wake',
    );
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: 'chat-kq', channel: 'queue' }),
      1,
      'attempt count stays 1',
    );
    const kept = codexRecords(ctx.store, 'chat-kq');
    assert.equal(kept.length, 1, `the line's record stays: ${JSON.stringify(kept)}`);
    assert.deepEqual(canRetry(kept), [], 'and it gives no retry');
    assert.equal(noticeState(ctx.store, nWake.id), 'unread', 'the notice stays unread');
    assert.equal(noticeState(ctx.store, nPassive.id), 'unread', 'the notice for information stays unread');

    assert.equal(children.spawns.length, 1, 'only one Codex child spawned');
    assert.equal(readLaunches(surrogate.launchesFile).length, 1, 'second chat must not be woken');
    assert.deepEqual(claimedIds(ctx.store, 'chat-ops'), [], 'second chat has no claims');
    assert.equal(
      attemptCount(ctx.store, { messageId: nOps.id, chat: 'chat-ops', channel: 'queue' }),
      0,
      'second chat has 0 attempts',
    );
    assert.deepEqual(codexRecords(ctx.store, 'chat-ops'), [], 'second chat has no record');
    for (const line of logs.lines) {
      for (const secret of [secretWake, secretPassive, secretOps]) {
        assert.ok(!line.includes(secret), `no notice text in log: ${line}`);
      }
    }
    assert.deepEqual(errors, [], 'no waker errors');
    await clock.runDue();
    assert.equal(children.spawns.length, spawnsBeforeStop, 'no immediate Codex child after waker.stop()');
    assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no immediate Codex launch after waker.stop()');
    await watch(clock, WATCH_MS, () => {
      assert.equal(children.spawns.length, spawnsBeforeStop, 'no late Codex child after waker.stop()');
      assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no late Codex launch after waker.stop()');
    });
  } finally {
    children.killAllOpen();
    surrogate.killAll();
    for (const entry of children.spawns) {
      if (!entry.isClosed()) await entry.closed;
    }
    if (!stopAttempted) {
      await assertShutdownFulfilled(clock, stopPromise ?? waker.stop(), 'Codex waker cleanup', 0).catch(() => {});
    }
  }
});

test('Copilot startWaker.stop() with copilotSend: kills and reaps in-flight SIGTERM-trapping child before resolving (even with lease still held), keeps claims/attempt/hold, and does not wake a second chat', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-copilot-waker-');
  const clock = heldClock(t, NOW);
  const children = installChildObserver(s);
  const surrogate = makeHangingSurrogate(s, 'copilot-direct');
  const home = path.join(s.dir, 'home');
  const base = NOW - MINUTE;
  const ctx = copilotStore(s, home, { base });
  await setCopilotIdentity(ctx.store, CHAT_1, 'kq');
  await setCopilotIdentity(ctx.store, CHAT_2, 'ops');

  const secretWake = 'copilot-waker-stop-secret-kq-103';
  const secretPassive = 'copilot-waker-stop-passive-kq-103';
  const secretOps = 'copilot-waker-stop-secret-ops-103';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  // Keep ctx.lease held to prove waker.stop() itself kills the child and treats
  // the outcome as uncertain without relying on lease release.

  const runCalls = [];
  const run = (file, args, options) => {
    runCalls.push([file, args, options]);
    return execFileAsync(process.execPath, [surrogate.scriptPath, ...args], options);
  };

  const logs = logRecorder();
  const errors = [];
  const waker = startCopilotWaker({
    store: ctx.store,
    lease: ctx.lease,
    send: copilotSend(APP_EXECUTABLE, { run }),
    everyMs: 20,
    log: logs.log,
    onError: (e) => errors.push(e),
  });

  let stopPromise = null;
  let stopAttempted = false;
  try {
    await clock.until(
      () => runCalls.length >= 1 && children.spawns.length >= 1,
      'direct Copilot waker to invoke run and spawn child',
      500,
    );
    const spawned = children.spawns[0];
    assertWakeExecOptions(spawned, 'direct Copilot wake');
    await waitForPidFile(spawned, surrogate.pidFile, 'direct Copilot waker to launch surrogate child');
    const childPid = readPid(surrogate.pidFile);
    assert.equal(spawned.child.pid, childPid, 'set-up: observed child matches surrogate PID');
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before waker.stop()');

    const spawnsBeforeStop = children.spawns.length;
    const runCallsBeforeStop = runCalls.length;
    const launchesBeforeStop = readLaunches(surrogate.launchesFile).length;
    stopPromise = waker.stop();
    const closeWatch = trackCloseSettlement(stopPromise, () => ({
      childClosed: spawned.isClosed(),
      alive: isAlive(childPid),
      marker: fs.existsSync(surrogate.markerFile),
    }));
    await clock.runDue();
    assert.deepEqual(
      children.killsFor(childPid),
      ['SIGKILL'],
      'waker.stop() must send SIGKILL to the in-flight wake child immediately',
    );
    await spawned.closed;
    stopAttempted = true;
    await clock.finish(closeWatch.tracked, 'Copilot waker.stop()', 0);
    const atClose = closeWatch.get();
    assertCloseFulfilled(atClose, 'Copilot waker.stop()');

    assert.equal(
      atClose.childClosed,
      true,
      'in-flight Copilot child must have closed before waker.stop() resolves',
    );
    assert.equal(
      atClose.alive,
      false,
      'in-flight Copilot child must not be alive when waker.stop() resolves',
    );
    assert.equal(
      isAlive(childPid),
      false,
      'in-flight Copilot child must be killed and reaped before waker.stop() resolves',
    );
    assert.equal(
      atClose.marker,
      false,
      'stopped Copilot child must not write its marker',
    );
    assert.equal(
      fs.existsSync(surrogate.markerFile),
      false,
      'stopped Copilot child must not write its marker',
    );
    assert.deepEqual(
      claimedIds(ctx.store, CHAT_1),
      [nWake.id, nPassive.id].sort(),
      'claims stay when waker.stop() interrupts an in-flight wake',
    );
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: CHAT_1, channel: 'send' }),
      1,
      'attempt count stays 1',
    );
    assert.deepEqual(canRetry(copilotRecords(ctx.store, CHAT_1)), [], 'no record for CHAT_1 that can retry');
    assert.equal(noticeState(ctx.store, nWake.id), 'unread', 'the notice stays unread');
    assert.equal(noticeState(ctx.store, nPassive.id), 'unread', 'the notice for information stays unread');

    assert.equal(runCalls.length, 1, 'second chat must not be woken');
    assert.equal(children.spawns.length, 1, 'only one Copilot child spawned');
    assert.equal(readLaunches(surrogate.launchesFile).length, 1, 'only one surrogate child launched');
    assert.deepEqual(claimedIds(ctx.store, CHAT_2), [], 'second chat has no claims');
    assert.equal(
      attemptCount(ctx.store, { messageId: nOps.id, chat: CHAT_2, channel: 'send' }),
      0,
      'second chat has 0 attempts',
    );
    assert.deepEqual(copilotRecords(ctx.store, CHAT_2), [], 'second chat has no record');
    for (const line of logs.lines) {
      for (const secret of [secretWake, secretPassive, secretOps]) {
        assert.ok(!line.includes(secret), `no notice text in log: ${line}`);
      }
    }
    assert.deepEqual(errors, [], 'no waker errors');
    await clock.runDue();
    assert.equal(children.spawns.length, spawnsBeforeStop, 'no immediate Copilot child after waker.stop()');
    assert.equal(runCalls.length, runCallsBeforeStop, 'no immediate copilotSend run after waker.stop()');
    assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no immediate Copilot launch after waker.stop()');
    await watch(clock, WATCH_MS, () => {
      assert.equal(children.spawns.length, spawnsBeforeStop, 'no late Copilot child after waker.stop()');
      assert.equal(runCalls.length, runCallsBeforeStop, 'no late copilotSend run after waker.stop()');
      assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no late Copilot launch after waker.stop()');
    });
  } finally {
    children.killAllOpen();
    surrogate.killAll();
    for (const entry of children.spawns) {
      if (!entry.isClosed()) await entry.closed;
    }
    if (!stopAttempted) {
      await assertShutdownFulfilled(clock, stopPromise ?? waker.stop(), 'Copilot waker cleanup', 0).catch(() => {});
    }
  }
});

// ============================================================ 4. Contrast: stdin open, normal exit 0

test('Contrast (Codex): with stdin kept open, a default-queue surrogate exiting 0 completes cleanly, keeps claims/attempt/hold, and logs nothing', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-codex-ok-');
  const clock = heldClock(t, NOW);
  const forceCloseScratchDbs = trackScratchDbs(s, s.dir);
  const children = installChildObserver(s);
  const surrogate = makeFastExitSurrogate(s, 'codex-fast');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);

  const base = NOW - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  await setCodexIdentity(ctx.store, 'chat-kq', 'kq');

  const secretBody = 'codex-contrast-secret-body-103';
  const [nWake] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: secretBody }], { now: base + 1000 });
  ctx.lease.release();

  const logs = logRecorder();
  const errors = [];
  const pubsub = google.client('codex');
  const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startCodexToolServer({
    home: b.home,
    env: {},
    parentExecutable: surrogate.codexPath,
    input,
    output,
    pubsub,
    tokens: TOKENS,
    certs,
    wakeEveryMs: 20,
    log: logs.log,
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  });

  let ended = false;
  let closeDone = false;
  let testFailed = false;
  try {
    assert.equal(server.on, true);
    await clock.finish(client.initialize(), 'Codex contrast initialize', CLOSE_LIMIT_MS);
    await clock.until(
      () => claimedIds(ctx.store, 'chat-kq').length === 1 && children.spawns.length >= 1,
      'Codex contrast waker to claim chat-kq and spawn child',
      500,
    );
    const spawned = children.spawns[0];
    assertWakeExecOptions(spawned, 'Codex contrast wake');
    const exit = await spawned.closed;
    assert.equal(exit.error, null, `Codex contrast surrogate spawn error: ${exit.error?.message}`);
    assert.equal(exit.code, 0, 'Codex contrast surrogate must exit 0');
    assert.equal(exit.signal, null, 'Codex contrast surrogate must not be signalled');
    await clock.runDue();
    assert.equal(
      canRetry(codexRecords(ctx.store, 'chat-kq')).length,
      1,
      'Codex waker post-exit commit must complete immediately after child exit 0',
    );

    await watch(clock, WATCH_MS, () => {
      assert.equal(children.spawns.length, 1, 'no second Codex child spawned across later wake rounds');
      assert.equal(readLaunches(surrogate.launchesFile).length, 1, 'no second launch across later wake rounds');
      assert.deepEqual(logs.lines, [], '0 error log lines across later wake rounds');
    });

    const launches = readLaunches(surrogate.launchesFile);
    assert.equal(launches.length, 1, 'surrogate ran once');
    assert.deepEqual(launches[0].argv.slice(0, 4), ['queue', '--thread', 'chat-kq', '--message']);
    assert.ok(launches[0].argv[4].startsWith(unreadLine(1, 'kq')), launches[0].argv[4]);
    assert.ok(!launches[0].argv[4].includes(secretBody), 'no notice text in wake message');
    assert.deepEqual(claimedIds(ctx.store, 'chat-kq'), [nWake.id], 'claim kept after clean exit 0');
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: 'chat-kq', channel: 'queue' }),
      1,
      'attempt count is 1',
    );
    assert.equal(canRetry(codexRecords(ctx.store, 'chat-kq')).length, 1, 'the line\'s record, with its retry, kept after clean exit 0');
    assert.deepEqual(
      listUnread(ctx.store, { chat: 'chat-kq' }).map((n) => n.messageId),
      [nWake.id],
      'notice stays unread for inbox',
    );
    assert.deepEqual(logs.lines, [], '0 error log lines on clean wake');
    assert.deepEqual(errors, [], 'no mailroom errors');

    const spawnsBeforeStop = children.spawns.length;
    const launchesBeforeStop = launches.length;
    const pubsubCallsBeforeStop = pubsub.calls.length;
    ended = true;
    client.end();
    await assertShutdownFulfilled(
      clock,
      server.closed,
      'Codex contrast server.closed',
      Math.min(Math.max(outMs(), 0), CLOSE_LIMIT_MS),
    );
    closeDone = true;
    assert.deepEqual(logs.lines, [], 'still 0 log lines after clean shutdown with no wake in flight');
    await clock.runDue();
    assert.equal(pubsub.calls.length, pubsubCallsBeforeStop, 'no immediate Google call after clean shutdown');
    assert.equal(children.spawns.length, spawnsBeforeStop, 'no immediate Codex child after clean shutdown');
    assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no immediate Codex launch after clean shutdown');
    await watch(clock, WATCH_MS, () => {
      assert.equal(pubsub.calls.length, pubsubCallsBeforeStop, 'no late Google call after clean shutdown');
      assert.equal(children.spawns.length, spawnsBeforeStop, 'no late Codex child after clean shutdown');
      assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no late Codex launch after clean shutdown');
    });
  } catch (err) {
    testFailed = true;
    throw err;
  } finally {
    children.killAllOpen();
    for (const entry of children.spawns) {
      if (!entry.isClosed()) await entry.closed;
    }
    if (!closeDone && !ended) {
      client.end();
      try {
        await assertShutdownFulfilled(
          clock,
          server.closed,
          'Codex contrast cleanup close',
          Math.min(Math.max(outMs(), 0), CLOSE_LIMIT_MS),
        );
        closeDone = true;
      } catch {
        // closeDone remains false; forceCloseScratchDbs runs below.
      }
    }
    if (testFailed || !closeDone) forceCloseScratchDbs();
  }
});

test('Contrast (Copilot): with stdin kept open, a copilotSend surrogate exiting 0 completes cleanly, keeps claims/attempt/hold, and logs nothing', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'issue103-copilot-ok-');
  const clock = heldClock(t, NOW);
  const forceCloseScratchDbs = trackScratchDbs(s, s.dir);
  const children = installChildObserver(s);
  const surrogate = makeFastExitSurrogate(s, 'copilot-fast');
  const b = makeHome(s, 'home', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);

  const base = NOW - MINUTE;
  const ctx = copilotStore(s, b.home, { base });
  await setCopilotIdentity(ctx.store, CHAT_1, 'kq');

  const secretBody = 'copilot-contrast-secret-body-103';
  const [nWake] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: secretBody }], { now: base + 1000 });
  ctx.lease.release();

  const run = (_file, args, options) => execFileAsync(process.execPath, [surrogate.scriptPath, ...args], options);

  const logs = logRecorder();
  const errors = [];
  const pubsub = google.client('copilot');
  const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startCopilotToolServer({
    home: b.home,
    env: {},
    gate: () => true,
    input,
    output,
    pubsub,
    tokens: TOKENS,
    certs,
    send: copilotSend(APP_EXECUTABLE, { run }),
    ready: async () => true,
    wakeEveryMs: 20,
    log: logs.log,
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  });

  let ended = false;
  let closeDone = false;
  let testFailed = false;
  try {
    assert.equal(server.on, true);
    await clock.finish(client.initialize(), 'Copilot contrast initialize', CLOSE_LIMIT_MS);
    await clock.until(
      () => claimedIds(ctx.store, CHAT_1).length === 1 && children.spawns.length >= 1,
      'Copilot contrast waker to claim CHAT_1 and spawn send child',
      500,
    );
    const sendSpawn = children.spawns[0];
    assertWakeExecOptions(sendSpawn, 'Copilot contrast send');
    const sendExit = await sendSpawn.closed;
    assert.equal(sendExit.error, null, `Copilot contrast send spawn error: ${sendExit.error?.message}`);
    assert.equal(sendExit.code, 0, 'Copilot contrast send surrogate must exit 0');
    assert.equal(sendExit.signal, null, 'Copilot contrast send surrogate must not be signalled');

    await clock.runDue();
    assert.equal(children.spawns.length, 2, 'Copilot contrast must spawn session queue child immediately after send exit 0');
    const queueSpawn = children.spawns[1];
    assertWakeExecOptions(queueSpawn, 'Copilot contrast queue');
    const queueExit = await queueSpawn.closed;
    assert.equal(queueExit.error, null, `Copilot contrast queue spawn error: ${queueExit.error?.message}`);
    assert.equal(queueExit.code, 0, 'Copilot contrast queue surrogate must exit 0');
    assert.equal(queueExit.signal, null, 'Copilot contrast queue surrogate must not be signalled');

    await clock.runDue();
    assert.equal(
      canRetry(copilotRecords(ctx.store, CHAT_1)).length,
      1,
      'Copilot waker post-exit commit must complete immediately after queue child exit 0',
    );

    await watch(clock, WATCH_MS, () => {
      assert.equal(children.spawns.length, 2, 'no extra Copilot child spawned across later wake rounds');
      assert.equal(readLaunches(surrogate.launchesFile).length, 2, 'no extra launch across later wake rounds');
      assert.deepEqual(logs.lines, [], '0 error log lines across later wake rounds');
    });

    const launches = readLaunches(surrogate.launchesFile);
    assert.equal(launches.length, 2, 'surrogate ran for one send, then for one read of the queue');
    assert.deepEqual(launches[1].argv, ['session', 'queue', CHAT_1, '--json']);
    assert.deepEqual(launches[0].argv.slice(0, 3), ['session', 'send', CHAT_1]);
    assert.ok(launches[0].argv[3].startsWith(unreadLine(1, 'kq')), launches[0].argv[3]);
    assert.ok(!launches[0].argv[3].includes(secretBody), 'no notice text in wake message');
    assert.deepEqual(claimedIds(ctx.store, CHAT_1), [nWake.id], 'claim kept after clean exit 0');
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: CHAT_1, channel: 'send' }),
      1,
      'attempt count is 1',
    );
    assert.equal(canRetry(copilotRecords(ctx.store, CHAT_1)).length, 1, 'the wake\'s record, with its retry, kept after clean exit 0');
    assert.deepEqual(
      listUnread(ctx.store, { chat: CHAT_1 }).map((n) => n.messageId),
      [nWake.id],
      'notice stays unread for inbox',
    );
    assert.deepEqual(logs.lines, [], '0 error log lines on clean wake');
    assert.deepEqual(errors, [], 'no mailroom errors');

    const spawnsBeforeStop = children.spawns.length;
    const launchesBeforeStop = launches.length;
    const pubsubCallsBeforeStop = pubsub.calls.length;
    ended = true;
    client.end();
    await assertShutdownFulfilled(
      clock,
      server.closed,
      'Copilot contrast server.closed',
      Math.min(Math.max(outMs(), 0), CLOSE_LIMIT_MS),
    );
    closeDone = true;
    assert.deepEqual(logs.lines, [], 'still 0 log lines after clean shutdown with no wake in flight');
    await clock.runDue();
    assert.equal(pubsub.calls.length, pubsubCallsBeforeStop, 'no immediate Google call after clean shutdown');
    assert.equal(children.spawns.length, spawnsBeforeStop, 'no immediate Copilot child after clean shutdown');
    assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no immediate Copilot launch after clean shutdown');
    await watch(clock, WATCH_MS, () => {
      assert.equal(pubsub.calls.length, pubsubCallsBeforeStop, 'no late Google call after clean shutdown');
      assert.equal(children.spawns.length, spawnsBeforeStop, 'no late Copilot child after clean shutdown');
      assert.equal(readLaunches(surrogate.launchesFile).length, launchesBeforeStop, 'no late Copilot launch after clean shutdown');
    });
  } catch (err) {
    testFailed = true;
    throw err;
  } finally {
    children.killAllOpen();
    for (const entry of children.spawns) {
      if (!entry.isClosed()) await entry.closed;
    }
    if (!closeDone && !ended) {
      client.end();
      try {
        await assertShutdownFulfilled(
          clock,
          server.closed,
          'Copilot contrast cleanup close',
          Math.min(Math.max(outMs(), 0), CLOSE_LIMIT_MS),
        );
        closeDone = true;
      } catch {
        // closeDone remains false; forceCloseScratchDbs runs below.
      }
    }
    if (testFailed || !closeDone) forceCloseScratchDbs();
  }
});

// ============================================================ 5. Pre-aborted signal

test("pre-aborted signal: codexQueue and copilotSend start no child (run not called) and resolve 'unknown', while an unaborted signal runs once and returns true", async (t) => {
  await t.test('codexQueue', async () => {
    const runs = [];
    const run = async (...args) => {
      runs.push(args);
      return { stdout: '', stderr: '' };
    };
    const sender = codexQueue(APP_CODEX, { run });

    const aborted = new AbortController();
    aborted.abort();
    const outcome = await sender('chat-1', 'heyfleet: 1 unread for kq', { signal: aborted.signal });
    assert.equal(outcome, 'unknown', "already-aborted signal must resolve 'unknown'");
    assert.equal(runs.length, 0, 'already-aborted signal must not invoke run');

    const live = new AbortController();
    const ok = await sender('chat-1', 'heyfleet: 1 unread for kq', { signal: live.signal });
    assert.equal(ok, true, 'unaborted signal must return true');
    assert.equal(runs.length, 1, 'unaborted signal must invoke run once');
  });

  await t.test('copilotSend', async () => {
    const runs = [];
    const run = async (...args) => {
      runs.push(args);
      return { stdout: '', stderr: '' };
    };
    const sender = copilotSend(APP_EXECUTABLE, { run });

    const aborted = new AbortController();
    aborted.abort();
    const outcome = await sender('chat-1', 'heyfleet: 1 unread for kq', { signal: aborted.signal });
    assert.equal(outcome, 'unknown', "already-aborted signal must resolve 'unknown'");
    assert.equal(runs.length, 0, 'already-aborted signal must not invoke run');

    const live = new AbortController();
    const ok = await sender('chat-1', 'heyfleet: 1 unread for kq', { signal: live.signal });
    assert.equal(ok, true, 'unaborted signal must return true');
    assert.deepEqual(
      runs.map(([file, args]) => [file, args]),
      [
        [APP_EXECUTABLE, ['session', 'send', 'chat-1', 'heyfleet: 1 unread for kq']],
        [APP_EXECUTABLE, ['session', 'queue', 'chat-1', '--json']],
      ],
      'unaborted signal must invoke run once for the send, then once to read the queue',
    );
  });
});
