// Tests for the Orca mailroom when no terminal id comes back:
// plugins/orca/bin/mailroom.js, in process (startOrcaMailroom) and
// as the child process the worker starts.
// Requirement:
//   in the mailroom child, the worker's answer { ok: true } with no
//      terminalId makes openTerminal resolve { terminalId: null } (and
//      { ok: false } makes it reject); deliverMail then still judges the
//      result files, and calls closeTerminal never. Through wakeDue, a send
//      whose terminal id was lost but whose result says delivered marks the
//      notice read.
//   (Child protocol: one JSON request per line on the child's
//   stdout, one JSON answer per line on its stdin with the same id.)
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom".
//
// The in-process test uses the fake Google of test/core/helpers/google.js on a
// held clock (fixtures/held-clock.js), holding the clock still while the real
// shell writes its exit file so no delivery deadline can fire during OS work.
// The child test runs `node plugins/orca/bin/mailroom.js` with HOME set to a
// scratch home, PATH holding static fake `orca` and `gcloud` stand-ins, and a
// static --import preload that puts the child's clock under IPC control so no
// real time or external timer collapse decides the outcome (2027-01-02).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import util from 'node:util';
import { startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { LAST_MAIL, split } from '../../core/helpers/answers.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE, NOW } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import { deferred, follow, turn } from '../../core/helpers/held-google.js';
import {
  A, HOUR, notice, KQ_ID, HOME_S, FAST, TOKENS, WRAP, pluginDir,
  makeBotFolder, psOf, botHome, ownChat, fakeOrca, fakeOrcaBin, terminals, orcaStore,
  orcaDir, announcedRows, messageState, ORCA_COMMAND,
} from './helpers.js';

const EMPTY_WAIT_MS = 20;
const AFTER_STOP_MS = 200;
const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };

// Observe a call immediately so synchronous throws (including falsy values)
// fail fast by assertion and rejected promises never surface as unhandled
// rejections (2027-01-02).
function startTracked(fn, what) {
  const seen = { settled: false, ok: false, value: undefined, error: undefined };
  let promise;
  try {
    promise = fn();
  } catch (error) {
    assert.fail(`${what}: threw synchronously: ${util.inspect(error)}`);
  }
  Promise.resolve(promise).then(
    (value) => Object.assign(seen, { settled: true, ok: true, value }),
    (error) => Object.assign(seen, { settled: true, ok: false, error }),
  );
  return seen;
}

function assertResolved(seen, what) {
  if (seen.ok) return seen.value;
  if (seen.error instanceof assert.AssertionError) throw seen.error;
  assert.fail(`${what}: rejected with ${util.inspect(seen.error)}`);
}

// Tracks SQLite handles opened during a test and closes any still open on a
// failed run before scratch removes the directory. Clean passing runs skip
// this so any store.close() omitted by the product remains visible (2027-01-01).
function trackDbsForFailure(t, s) {
  const dbs = new Set();
  const state = { clean: false };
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
  s.onCleanup(() => {
    if (state.clean) return;
    for (const db of dbs) {
      try { if (db.isOpen) db.close(); } catch {}
    }
  });
  t.after(() => {
    DatabaseSync.prototype.exec = origExec;
    DatabaseSync.prototype.prepare = origPrepare;
  });
  return state;
}

async function awaitEvent(t, promise, what = 'event') {
  const seen = follow(promise);
  while (!seen.settled) {
    await turn();
    t.signal.throwIfAborted();
  }
  if (!seen.ok) {
    if (seen.error instanceof assert.AssertionError) throw seen.error;
    assert.fail(`${what}: ${seen.error?.message ?? util.inspect(seen.error)}`);
  }
  return seen.value;
}

test('in process: openTerminal gives no terminal id, the send says delivered: the notice reads as read, and no terminal is closed', posixOnly, async (t) => {
  const s = scratch(t, 'orca-mailroom2-');
  const dbs = trackDbsForFailure(t, s);
  const clock = heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: NOW - MINUTE, identity: true });
  ctx.lease.release();
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const fake = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]) });
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'orca-mail-1' } }) + '\n' });
  const term = terminals(s, { noId: true });
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const pubsub = google.client('orca');
  const pullsStillOut = pullsOut(pubsub, EMPTY_WAIT_MS);
  const running = await startOrcaMailroom({
    home, orcaBin: orcaBin.bin, orca: fake.orca, openTerminal: term.openTerminal, closeTerminal: term.closeTerminal,
    pubsub, tokens: TOKENS, certs, mailroom: FAST, wakeEveryMs: 20, botsEveryMs: 50, log: () => {},
  });
  let stopped = false;
  const stop = async (what = 'running.stop()') => {
    const seen = startTracked(() => running.stop(), what);
    await clock.until(() => seen.settled, what, pullsStillOut());
    assertResolved(seen, what);
    stopped = true;
  };
  s.onCleanup(async () => {
    if (stopped) return;
    try {
      const seen = startTracked(() => running.stop(), 'cleanup stop()');
      await clock.until(() => seen.settled, 'cleanup stop()', Math.max(pullsStillOut(), 200));
    } catch {}
    try { running.mailroom?.lease?.release(); } catch {}
  });

  const m = notice({ n: 1, toBot: 'kq', wake: true, body: 'tests pass', created: NOW - 1000, expires: NOW + HOUR });
  await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
  await clock.until(() => term.opened.length >= 1, 'a terminal to be opened', 15_000);

  // Hold the test clock still while the real OS shell runs fakeOrcaBin and
  // writes mail.exit, so deliverMail's timeout cannot fire during real I/O (2027-01-01).
  const mailDir = path.join(orcaDir(home), 'mail');
  const hasExitFile = () => {
    if (!fs.existsSync(mailDir)) return false;
    for (const entry of fs.readdirSync(mailDir)) {
      if (fs.existsSync(path.join(mailDir, entry, 'mail.exit'))) return true;
    }
    return false;
  };
  while (messageState(check, m.idHex) !== 'read' && !(orcaBin.ran() && hasExitFile())) {
    await turn();
    t.signal.throwIfAborted();
  }

  await clock.until(() => messageState(check, m.idHex) === 'read', 'the notice to read as read', 10_000);
  assert.equal(split(orcaBin.body(), LAST_MAIL).text, 'tests pass');
  assert.equal(term.opened.length, 1);
  assert.deepEqual(term.closed, [], 'closeTerminal never called without an id');

  const callsBeforeStop = pubsub.calls.length;
  await stop('running.stop()');
  await watch(clock, AFTER_STOP_MS, () => {
    assert.equal(pubsub.calls.length, callsBeforeStop, 'no call to Google after stop()');
    assert.deepEqual(term.closed, [], 'closeTerminal never called after stop()');
  });
  dbs.clean = true;
});

// ------------------------------------------------------------ the child process

// Static stand-in scripts for the child process (no dynamic interpolation):
// `orca` serves ps.json and ok.json beside itself; `gcloud` always fails so
// the child never contacts Google (2027-01-01).
const FAKE_ORCA_SCRIPT = [
  '#!/bin/sh',
  'd="${0%/*}"',
  'case "$1" in',
  '  worktree) cat "$d/ps.json"; exit 0 ;;',
  '  orchestration)',
  '    prev=""',
  '    for a in "$@"; do if [ "$prev" = "--body-file" ]; then cat "$a" > "$d/body"; fi; prev="$a"; done',
  '    printf \'%s\\n\' "$@" > "$d/argv"',
  '    cat "$d/ok.json"; exit 0 ;;',
  '  *) echo \'{"ok":false,"error":{"code":"unknown"}}\'; exit 1 ;;',
  'esac',
  '',
].join('\n');

const FAKE_GCLOUD_SCRIPT = '#!/bin/sh\necho "gcloud: not in this test" >&2\nexit 1\n';

// Static --import preload for the mailroom child: installs an IPC-controlled
// simulated clock before mailroom.js loads (overriding timers/promises onto
// the mocked setTimeout so external timer probes cannot shorten waits), and
// clears positive execFile timeouts on the fake orca/gcloud tools (2027-01-02).
const CHILD_PRELOAD_SCRIPT = [
  'import cp from "node:child_process";',
  'import path from "node:path";',
  'import timersPromises from "node:timers/promises";',
  'import { mock } from "node:test";',
  'import { syncBuiltinESMExports } from "node:module";',
  'import { performance } from "node:perf_hooks";',
  'import { promisify } from "node:util";',
  '',
  'const realSetImmediate = globalThis.setImmediate;',
  'const turn = () => new Promise((resolve) => realSetImmediate(resolve));',
  'const startMs = Number(process.env.TEST_CLOCK_START);',
  'mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval", "AbortSignal.timeout"], now: startMs });',
  '',
  'function clearOwnTimersOnly() {',
  '  const mocked = {',
  '    setTimeout: globalThis.setTimeout,',
  '    setInterval: globalThis.setInterval,',
  '    clearTimeout: globalThis.clearTimeout,',
  '    clearInterval: globalThis.clearInterval,',
  '  };',
  '  const own = new WeakSet();',
  '  for (const [set, clear] of [["setTimeout", "clearTimeout"], ["setInterval", "clearInterval"]]) {',
  '    globalThis[set] = (...args) => {',
  '      const timer = mocked[set](...args);',
  '      own.add(timer);',
  '      return timer;',
  '    };',
  '    globalThis[clear] = (timer) => {',
  '      if (own.has(timer)) mocked[clear](timer);',
  '    };',
  '  }',
  '}',
  'clearOwnTimersOnly();',
  '',
  'timersPromises.setTimeout = function simulatedSetTimeout(delay = 1, value, options) {',
  '  const signal = options?.signal;',
  '  if (signal?.aborted) {',
  '    return Promise.reject(signal.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));',
  '  }',
  '  return new Promise((resolve, reject) => {',
  '    const ms = Math.max(0, Number(delay) || 0);',
  '    let done = false;',
  '    const onAbort = () => {',
  '      if (done) return;',
  '      done = true;',
  '      globalThis.clearTimeout(timer);',
  '      reject(signal.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));',
  '    };',
  '    const timer = globalThis.setTimeout(() => {',
  '      if (done) return;',
  '      done = true;',
  '      signal?.removeEventListener("abort", onAbort);',
  '      resolve(value);',
  '    }, ms);',
  '    if (options?.ref === false) timer?.unref?.();',
  '    signal?.addEventListener("abort", onAbort, { once: true });',
  '  });',
  '};',
  '',
  'performance.now = () => Date.now();',
  '',
  'const binDir = path.resolve(process.env.TEST_BIN_DIR);',
  'const isFakeTool = (file) => {',
  '  if (typeof file !== "string") return false;',
  '  if (file === "gcloud" || file === "orca" || file === "orca-ide") return true;',
  '  return path.dirname(path.resolve(file)) === binDir;',
  '};',
  'const normalize = (file, args, options, callback) => {',
  '  let a = args;',
  '  let o = options;',
  '  let cb = callback;',
  '  if (typeof a === "function") { cb = a; a = []; o = {}; }',
  '  else if (typeof o === "function") { cb = o; o = {}; }',
  '  if (a && !Array.isArray(a)) { o = a; a = []; }',
  '  return { file, args: a ?? [], options: { ...(o ?? {}), timeout: 0 }, callback: cb };',
  '};',
  'const origExecFile = cp.execFile;',
  'const origCustom = origExecFile[promisify.custom];',
  'const wrappedExecFile = function execFile(file, args, options, callback) {',
  '  if (!isFakeTool(file)) return Reflect.apply(origExecFile, this, arguments);',
  '  const norm = normalize(file, args, options, callback);',
  '  const callArgs = norm.callback !== undefined',
  '    ? [norm.file, norm.args, norm.options, norm.callback]',
  '    : [norm.file, norm.args, norm.options];',
  '  return Reflect.apply(origExecFile, this, callArgs);',
  '};',
  'if (typeof origCustom === "function") {',
  '  wrappedExecFile[promisify.custom] = function execFilePromisified(file, args, options) {',
  '    if (!isFakeTool(file)) return Reflect.apply(origCustom, this, arguments);',
  '    const norm = normalize(file, args, options, undefined);',
  '    return origCustom.call(this, norm.file, norm.args, norm.options);',
  '  };',
  '}',
  'cp.execFile = wrappedExecFile;',
  'syncBuiltinESMExports();',
  '',
  'let ipcQueue = Promise.resolve();',
  'process.on("message", (msg) => {',
  '  if (!msg || typeof msg.rid !== "number") return;',
  '  ipcQueue = ipcQueue.then(async () => {',
  '    try {',
  '      if (msg.cmd === "settle") {',
  '        mock.timers.tick(0);',
  '        for (let i = 0; i < 6; i += 1) await turn();',
  '      } else if (msg.cmd === "tick") {',
  '        const total = Math.max(0, Number(msg.ms) || 0);',
  '        const step = Math.max(1, Number(msg.step) || total || 1);',
  '        for (let left = total; left > 0; left -= step) {',
  '          mock.timers.tick(Math.min(step, left));',
  '          for (let i = 0; i < 4; i += 1) await turn();',
  '        }',
  '      }',
  '      if (process.connected) process.send?.({ rid: msg.rid, ok: true }, () => {});',
  '    } catch (error) {',
  '      if (process.connected) process.send?.({ rid: msg.rid, ok: false, error: String(error?.message ?? error) }, () => {});',
  '    }',
  '  });',
  '});',
  '',
].join('\n');

function fakeOrcaForChild(dir, ps) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ps.json'), JSON.stringify(ps));
  fs.writeFileSync(path.join(dir, 'ok.json'), JSON.stringify({ ok: true, result: { messageId: 'orca-child-1' } }) + '\n');
  const bin = path.join(dir, ORCA_COMMAND);
  fs.writeFileSync(bin, FAKE_ORCA_SCRIPT);
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(path.join(dir, 'gcloud'), FAKE_GCLOUD_SCRIPT);
  fs.chmodSync(path.join(dir, 'gcloud'), 0o755);
  return { bin, dir, body: () => (fs.existsSync(path.join(dir, 'body')) ? fs.readFileSync(path.join(dir, 'body'), 'utf8') : null) };
}

test('the mailroom child: the worker answers open with ok true and no terminalId; once the command has run, the notice reads as read and no close request comes', posixOnly, async (t) => {
  const s = scratch(t, 'orca-child2-');
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: NOW - MINUTE, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const [made] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'from the child test' }], { now: NOW });
  ctx.lease.release();
  const fake = fakeOrcaForChild(path.join(s.dir, 'bin'), psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]));
  const preloadFile = path.join(s.dir, 'child-preload.mjs');
  fs.writeFileSync(preloadFile, CHILD_PRELOAD_SCRIPT);
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const term = terminals(s, { noId: true });

  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(preloadFile).href, path.join(pluginDir, 'bin', 'mailroom.js')],
    {
      cwd: s.dir,
      env: {
        HOME: home,
        PATH: `${fake.dir}:/usr/bin:/bin`,
        TZ: 'UTC',
        TEST_CLOCK_START: String(NOW),
        TEST_BIN_DIR: fake.dir,
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    },
  );
  let stderr = '';
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  const open = deferred();
  open.promise.catch(() => {});
  let settled = false;
  let childClosed = false;
  let spawnError = null;
  let nextRid = 1;
  const pendingIpc = new Map();
  const rejectPendingIpc = (reason) => {
    for (const { reject } of pendingIpc.values()) reject(reason);
    pendingIpc.clear();
  };
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  const finish = (info) => {
    if (settled) return;
    settled = true;
    childClosed = true;
    if (info.error) spawnError = info.error;
    const reason = info.error
      ? new Error(`mailroom child failed to spawn: ${info.error.message}\nstderr: ${stderr.slice(0, 2000)}`)
      : new Error(`mailroom child closed (code=${info.code}, signal=${info.signal}) before sending an open request\nstderr: ${stderr.slice(0, 2000)}`);
    open.reject(reason);
    rejectPendingIpc(reason);
    resolveClosed(info);
  };
  child.once('error', (error) => finish({ code: null, signal: null, error }));
  child.once('close', (code, signal) => finish({ code, signal, error: null }));
  child.once('disconnect', () => {
    rejectPendingIpc(new Error(`mailroom child IPC disconnected\nstderr: ${stderr.slice(0, 2000)}`));
  });
  child.on('message', (msg) => {
    if (!msg || typeof msg.rid !== 'number') return;
    const entry = pendingIpc.get(msg.rid);
    if (!entry) return;
    pendingIpc.delete(msg.rid);
    if (msg.ok === false) entry.reject(new Error(msg.error ?? 'child IPC command failed'));
    else entry.resolve(msg);
  });
  const ipc = (cmd, payload = {}) => {
    if (settled || !child.connected) {
      return Promise.reject(new Error(`mailroom child IPC unavailable for ${cmd}\nstderr: ${stderr.slice(0, 2000)}`));
    }
    const rid = nextRid++;
    return new Promise((resolve, reject) => {
      pendingIpc.set(rid, { resolve, reject });
      child.send({ rid, cmd, ...payload }, (err) => {
        if (!err) return;
        if (pendingIpc.delete(rid)) reject(err);
      });
    });
  };
  s.onCleanup(async () => {
    if (!settled && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGKILL'); } catch {}
    }
    await closed;
  });
  const requests = [];
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const parsed = JSON.parse(line);
      requests.push(parsed);
      if (parsed?.op === 'open') open.resolve(parsed);
    } catch {
      requests.push({ unreadable: line });
    }
  });

  const openReq = await awaitEvent(t, open.promise, 'mailroom child open request');
  assert.equal(spawnError, null, `mailroom child spawn error: ${spawnError?.message}`);
  assert.equal(openReq.path, kq.path, 'the terminal is for kq\'s folder');
  const claimed = () => announcedRows(check).some((r) => r.message_id === made.id);
  assert.equal(claimed(), true, 'set-up: the mailroom claimed the notice before sending open');
  assert.equal(stderr.includes(made.id), false, `unexpected failure logged before answering open\nstderr: ${stderr.slice(0, 2000)}`);
  // The worker: the command was handed to a terminal, but no id came back.
  await term.openTerminal(openReq);
  child.stdin.write(JSON.stringify({ id: openReq.id, ok: true }) + '\n');

  // Hold the child's simulated clock still while the real OS shell runs
  // fake-orca and writes mail.exit, then advance simulated time so deliverMail's
  // pollMs reads mail.exit and marks the notice read (2027-01-02).
  const mailDir = path.join(orcaDir(home), 'mail');
  const hasExitFile = () => {
    if (!fs.existsSync(mailDir)) return false;
    for (const entry of fs.readdirSync(mailDir)) {
      if (fs.existsSync(path.join(mailDir, entry, 'mail.exit'))) return true;
    }
    return false;
  };
  const checkHealthy = () => {
    assert.equal(spawnError, null, `mailroom child spawn error: ${spawnError?.message}`);
    assert.equal(childClosed, false, `mailroom child closed before the notice read as read\nstderr: ${stderr.slice(0, 2000)}`);
    assert.equal(stderr.includes(made.id), false, `mailroom child logged a delivery failure for ${made.id}\nstderr: ${stderr.slice(0, 2000)}`);
    assert.equal(!claimed() && messageState(check, made.id) !== 'read', false, `mailroom child released claim on ${made.id} without marking it read\nstderr: ${stderr.slice(0, 2000)}`);
  };
  while (messageState(check, made.id) !== 'read' && !hasExitFile()) {
    checkHealthy();
    await turn();
    t.signal.throwIfAborted();
  }
  for (let stepped = 0; messageState(check, made.id) !== 'read' && stepped < 5_000; stepped += 250) {
    checkHealthy();
    await awaitEvent(t, ipc('tick', { ms: 250, step: 10 }), 'child simulated clock tick');
  }
  assert.equal(messageState(check, made.id), 'read', `the notice did not read as read within 5000 ms of child simulated time\nstderr: ${stderr.slice(0, 2000)}`);
  const text = fake.body();
  assert.ok(text?.includes(WRAP) && split(text, LAST_MAIL).text === 'from the child test', `the mail text: ${text}`);
  assert.deepEqual(requests.filter((r) => r.op === 'close'), [], 'no close request: there is no terminal id');

  child.stdin.end();
  const exit = await awaitEvent(t, closed, 'mailroom child clean shutdown');
  assert.equal(exit.error, null, `mailroom child spawn error: ${exit.error?.message}`);
  assert.deepEqual(requests.filter((r) => r.op === 'close'), [], 'still no close request after clean shutdown');
});
