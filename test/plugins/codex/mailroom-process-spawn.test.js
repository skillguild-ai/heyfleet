// Tests of the Codex mailroom's background process as a real process, on
// macOS only: `node plugins/codex/scripts/mailroom.js --app-server <pid>`
// (main()), launched as in the app by the real tool server
// (plugins/codex/scripts/server.js) under a stand-in app-server, or in a way
// that is not that launch: run by hand (no IPC channel), started straight by
// the test, or by a relay under the stand-in app-server that is not this
// plugin's tool server (chain.js).
// Requirement: openspec/specs/harness-plugins/spec.md "Codex plugin in the
//   Codex app", scenarios "Inside Orca", "The process run by hand" (started in
//   any other way than by a tool server of the plugin that asked for it, or
//   for another process than the app's own bundled codex app-server, it SHALL
//   end at once, open nothing of Heyfleet and start no mailroom), "The app
//   quits or its app-server ends"; the sentence on what is kept: only a token
//   and a time, deleted when the process ends, kept after a crash until the
//   next start. docs/design.md "The Codex mailroom process".
//
// The interface (2026-12-28, the second review of the change): before it reads
// anything of Heyfleet, the process checks that its parent is this plugin's
// own tool server (node running scripts/server.js beside mailroom.js) and that
// the parent of that is the app's bundled codex app-server. When a check
// fails it sends one message { refused: <reason> } on its channel instead of
// its ask { ask: 'token' }, closes the channel and exits 0: 'launcher' (not
// this plugin's tool server under that app-server), 'app-server' (the process
// at <pid> is not the bundled app-server), 'lookup-failed'. Under Orca it sends
// nothing. The tool server writes one line for a refusal to its log (standard
// error): `heyfleet: codex mailroom process not started: <text>`.
//
// Written from the requirement and the interface only, before the code. The
// stand-in app-server is this Node run through an absolute symlink at
// <scratch>/ChatGPT.app/Contents/Resources/codex-cli/codex, with the word
// app-server among its arguments, so that lookUpProcess sees the app's bundled
// app-server and the tool server's gate takes it as its parent. On Linux the
// gate reads /proc/<pid>/exe, which resolves the symlink: skipped there. HOME
// is a scratch home and PATH an empty scratch folder, so no gcloud is found and
// no token is ever got; a store with no chats, so nothing is queued or opened.
//
// The background process that the real tool server starts is detached, and
// its output goes nowhere. These tests see it run (it holds the lease: the
// lease's holder names its pid, and ps shows that pid running mailroom.js for
// this stand-in app-server) and end (that pid no longer runs it; its row
// deleted, the lease released). Its exit code, what it wrote to descriptor 1
// (stdout) and the SQLite files it opened are seen from inside it by an
// observer that the tool server's Node preloads (NODE_OPTIONS) and passes on
// to the process; a process that a signal ends with no handler of its own
// leaves no record of its exit. The tool server's exit is seen the same way.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  PROCESS_KEY, readMailroomProcess, claimMailroomProcess, lookUpProcess, isAppServer,
} from '../../../plugins/codex/scripts/mailroom.js';
import { scratch, waitFor, requireProcessList } from '../../core/helpers/procs.js';
import { makeHome, codexStore, envWithoutOrca, within, listTree, pluginDir, scriptsDir } from './helpers.js';
import { appServerChain } from './chain.js';
import { olderStore, storeUntouched, assertSameStore } from './older-store.js';

const skip = process.platform !== 'darwin' ? 'macOS only: on Linux the gate reads /proc/<pid>/exe' : false;
const SCRIPT = path.join(scriptsDir, 'mailroom.js');
const SERVER = path.join(scriptsDir, 'server.js');
const OPTIONS = { skip, timeout: 60_000 };
// Only stops a broken run, as at ebb3d19 (the second review asked for them back).
const BOUND_MS = 10_000;
// The variable that carried the token before 2026-12-28: never set for the script.
const OLD_TOKEN_VAR = 'HEYFLEET_CODEX_MAILROOM_TOKEN';
const UNCLAIMED = 'ab12cd34ab12cd34ab12cd34ab12cd34';
const REFUSED_LINE = 'heyfleet: codex mailroom process not started: ';
const APP_SERVER_TEXT = 'its app-server is not the app\'s own codex app-server';
const LAUNCHER_TEXT = 'it was not started by this plugin\'s tool server';
const LOOKUP_TEXT = 'the app\'s processes could not be looked up';
// The wait for the token in receiveToken, by default.
const HANDSHAKE_MS = 10_000;
const NO_SETUP_READS = Object.freeze({ 'config.json': 0, 'identity.json': 0 });
const readsBoth = (record) => record.setupReads?.['config.json'] >= 1 && record.setupReads?.['identity.json'] >= 1;

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const rawRow = (store) => store.getState(PROCESS_KEY);
// The pid in a lease holder (`<host>:<pid>:<random>`), or null.
const holderPid = (holder) => {
  const m = /:(\d+):[0-9a-f]+$/.exec(holder ?? '');
  return m ? Number(m[1]) : null;
};

// What ps shows as the arguments of pid, or null when it runs nothing.
function argsOf(pid) {
  const result = spawnSync('/bin/ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
  const text = result.status === 0 ? result.stdout.trim() : '';
  return text === '' ? null : text;
}

// Every child started here, killed (SIGKILL) when the test ends, pass or fail:
// at once in the scratch folder's clean-up, before the folder is removed, and
// waited for in t.after. Only the test's own children, and only while they run.
function children(t, s) {
  const all = [];
  s.onCleanup(() => {
    for (const c of all) if (c.proc.exitCode === null && c.proc.signalCode === null) c.proc.kill('SIGKILL');
  });
  t.after(async () => {
    await Promise.all(all.map(async (c) => {
      if (c.proc.exitCode === null && c.proc.signalCode === null) c.proc.kill('SIGKILL');
      await c.exited;
    }));
  });
  return (file, args, options) => {
    const proc = spawn(file, args, options);
    const c = { proc, stdout: '', stderr: '' };
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (d) => { c.stdout += d; });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (d) => { c.stderr += d; });
    proc.on('error', () => {});
    c.exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
    all.push(c);
    return c;
  };
}

// The test plays the launcher itself (straight from the test, with an IPC
// channel): it answers an ask with answer. c.asked is the script's first
// message, or null while none came.
function answerIfAsked(c, answer) {
  const { proc } = c;
  c.asked = null;
  const close = () => {
    try {
      if (proc.connected) proc.disconnect();
    } catch {
      // already closed
    }
  };
  proc.once('message', (message) => {
    c.asked = message;
    if (message?.ask !== 'token') return close();
    try {
      proc.send(answer, close);
    } catch {
      close();
    }
  });
}

// What the real processes do, seen from inside them with no change to them:
// a file that the tool server's Node loads first (NODE_OPTIONS --require),
// which the tool server passes on to the process it starts. Each record is
// written to a sibling file and renamed into place, so a reader never sees
// one half-written (the fifth review, 2026-12-28).
// - The tool server (its script ends with scripts/server.js) records its exit
//   code at its 'exit' into <dir>/server-<pid>.json: its own record, which
//   needs no stand-in app-server to pass it on.
// - The mailroom process (its script ends with scripts/mailroom.js) records,
//   at its 'exit', the exit code, what was written to its stdout, the file of
//   each SQLite database it opened, and whether its IPC channel was still
//   connected, into <dir>/<pid>.json. What reaches descriptor 1 counts as
//   stdout: through process.stdout, and through fs.writeSync or fs.write on
//   descriptor 1. A process that a signal ends with no handler of its own
//   leaves no record. The record also counts, as setupReads, the calls of
//   fs.existsSync and fs.readFileSync for the setup's config.json and
//   identity.json under $HOME/.heyfleet/codex (each call goes through
//   unchanged, and nothing of a file is kept; the sixth review, 2026-12-28).
// - With OBSERVE_HOLD_TOKEN=1, the first IPC message with a token, and every
//   'message' and 'disconnect' after it, are held from the process's own code
//   (<dir>/<pid>.held says so) until the test sends SIGUSR2; then they are
//   given to it in order, and the record says how many 'message' listeners
//   waited at that moment. The process's own setTimeout runs on a clock that
//   stands still until the release: a timer set before it (the wait for the
//   token in receiveToken) does not fire during the hold, and one still set
//   at the release starts then with its whole delay; timers set after the
//   release, and every setInterval (the watch), are the real ones. The record
//   says the delay of each setTimeout set before the release
//   (timersBeforeRelease), and of each one still pending right before the
//   replay (pendingBeforeReplay) and right after it (pendingAfterReplay). From the
//   token's receipt to the release a referenced MessageChannel keeps the
//   process up, also once the tool server has gone; both ports are closed at
//   the release.
// - With OBSERVE_WATCH_PINGS=1, each signal-0 check and each completed watch
//   callback (as well as watch cancellation, thrown errors, and cleared
//   intervals) is recorded in <dir>/<pid>.pings.json, so a test can verify a
//   watch finished cleanly after the tool server exited without sleeping.
// - With OBSERVE_FAIL_PS_AT_RELEASE=1 too, every child_process.spawnSync of
//   /bin/ps fails (status 1, no output) from that release on: the checks
//   before the ask still see the real ps.
const OBSERVER = `
const fs = require('node:fs');
const path = require('node:path');
const script = process.argv[1] || '';
const dir = process.env.OBSERVE_EXIT_DIR;
const record = (name, data) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file + '.tmp', JSON.stringify(data));
  fs.renameSync(file + '.tmp', file);
};
if (dir && script.endsWith(path.join('scripts', 'server.js'))) {
  process.on('exit', (code) => record('server-' + process.pid + '.json', { pid: process.pid, code }));
}
if (dir && script.endsWith(path.join('scripts', 'mailroom.js'))) {
  let out = '';
  const opened = [];
  const extra = {};
  const text = (data) => (typeof data === 'string' ? data : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString() : String(data));
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => { out += text(chunk); return write(chunk, ...rest); };
  const writeSync = fs.writeSync;
  fs.writeSync = function (fd, data, ...rest) { if (fd === 1) out += text(data); return writeSync.call(this, fd, data, ...rest); };
  const writeAsync = fs.write;
  fs.write = function (fd, data, ...rest) { if (fd === 1) out += text(data); return writeAsync.call(this, fd, data, ...rest); };
  const setupDir = path.join(process.env.HOME || '', '.heyfleet', 'codex');
  const setupFiles = new Map([[path.join(setupDir, 'config.json'), 'config.json'], [path.join(setupDir, 'identity.json'), 'identity.json']]);
  const setupReads = { 'config.json': 0, 'identity.json': 0 };
  for (const method of ['existsSync', 'readFileSync']) {
    const real = fs[method];
    fs[method] = function (target, ...rest) {
      const name = typeof target === 'string' ? setupFiles.get(path.resolve(target)) : undefined;
      if (name) setupReads[name] += 1;
      return real.call(this, target, ...rest);
    };
  }
  if (process.env.OBSERVE_WATCH_PINGS === '1') {
    let pings = 0;
    let completedWatches = 0;
    let watchCancelled = false;
    let threw = false;
    let clearedIntervals = 0;
    let currentTimer = null;
    let pingInCurrent = false;
    let lastTarget = null;
    const watchTimers = new Set();
    const cancelledTimers = new Set();
    const save = () => record(process.pid + '.pings.json', {
      pid: process.pid,
      target: lastTarget,
      pings,
      completedWatches,
      watchCancelled,
      threw,
      clearedIntervals,
    });
    const realKill = process.kill.bind(process);
    process.kill = function (target, signal) {
      const ok = realKill(target, signal);
      if (signal === 0) {
        pings += 1;
        lastTarget = target;
        if (currentTimer !== null) {
          pingInCurrent = true;
          watchTimers.add(currentTimer);
        }
        save();
      }
      return ok;
    };
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    globalThis.setInterval = function (fn, ms, ...args) {
      if (typeof fn !== 'function') return realSetInterval(fn, ms, ...args);
      let timer = null;
      timer = realSetInterval(function (...cbArgs) {
        const prevTimer = currentTimer;
        const prevPing = pingInCurrent;
        currentTimer = timer;
        pingInCurrent = false;
        try {
          return fn.apply(this, cbArgs);
        } catch (error) {
          if (pingInCurrent || watchTimers.has(timer)) {
            threw = true;
            save();
          }
          throw error;
        } finally {
          const ranWatch = pingInCurrent || watchTimers.has(timer);
          const cancelled = cancelledTimers.has(timer);
          currentTimer = prevTimer;
          pingInCurrent = prevPing;
          if (ranWatch && !cancelled && !threw) {
            completedWatches += 1;
            save();
          }
        }
      }, ms, ...args);
      return timer;
    };
    globalThis.clearInterval = function (timer) {
      if (timer != null) {
        clearedIntervals += 1;
        cancelledTimers.add(timer);
        if (watchTimers.has(timer)) watchCancelled = true;
        save();
      }
      return realClearInterval(timer);
    };
  }
  let failPs = false;
  if (process.env.OBSERVE_FAIL_PS_AT_RELEASE === '1') {
    const childProcess = require('node:child_process');
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = function (command, ...rest) {
      if (failPs && command === '/bin/ps') {
        extra.psFailed = (extra.psFailed ?? 0) + 1;
        return { pid: 0, output: [null, '', ''], stdout: '', stderr: '', status: 1, signal: null };
      }
      return spawnSync.call(this, command, ...rest);
    };
  }
  if (process.env.OBSERVE_HOLD_TOKEN === '1') {
    // The clock of setTimeout, standing still until the release.
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const frozen = new Set();
    let clockRuns = false;
    class Frozen {
      constructor(fn, ms, args) { this.fn = fn; this.ms = ms; this.args = args; this.real = null; this.refd = true; }
      ref() { this.refd = true; if (this.real) this.real.ref(); return this; }
      unref() { this.refd = false; if (this.real) this.real.unref(); return this; }
      hasRef() { return this.real ? this.real.hasRef() : this.refd; }
      refresh() { if (this.real) this.real.refresh(); return this; }
      [Symbol.toPrimitive]() { return this.real ? this.real[Symbol.toPrimitive]() : -1; }
    }
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (clockRuns) return realSetTimeout(fn, ms, ...args);
      const timer = new Frozen(fn, ms, args);
      frozen.add(timer);
      extra.frozenTimers = (extra.frozenTimers ?? 0) + 1;
      (extra.timersBeforeRelease ??= []).push(ms);
      return timer;
    };
    globalThis.clearTimeout = function (timer) {
      if (timer instanceof Frozen) {
        frozen.delete(timer);
        if (timer.real) realClearTimeout(timer.real);
        return;
      }
      return realClearTimeout(timer);
    };
    const runClock = () => {
      clockRuns = true;
      extra.frozenAtRelease = frozen.size;
      for (const timer of frozen) {
        timer.real = realSetTimeout(() => { frozen.delete(timer); timer.fn(...timer.args); }, timer.ms);
        if (!timer.refd) timer.real.unref();
      }
    };
    const held = [];
    let holding = false;
    let released = false;
    let keep = null;
    const emit = process.emit;
    process.emit = function (name, ...args) {
      if (!released && (name === 'message' || name === 'disconnect')) {
        const token = name === 'message' && typeof args[0]?.token === 'string';
        if (holding || token) {
          held.push([name, args]);
          if (!holding) {
            holding = true;
            const { MessageChannel } = require('node:worker_threads');
            keep = new MessageChannel();
            keep.port1.on('message', () => {});
            fs.writeFileSync(path.join(dir, process.pid + '.held'), JSON.stringify({ pid: process.pid }));
          }
          return true;
        }
      }
      return emit.call(this, name, ...args);
    };
    process.on('SIGUSR2', () => {
      if (released || !holding) return;
      released = true;
      extra.listenersAtRelease = process.listenerCount('message');
      extra.heldEvents = held.map(([name]) => name);
      failPs = process.env.OBSERVE_FAIL_PS_AT_RELEASE === '1';
      extra.pendingBeforeReplay = [...frozen].map((timer) => timer.ms);
      for (const [name, args] of held) emit.call(process, name, ...args);
      extra.pendingAfterReplay = [...frozen].map((timer) => timer.ms);
      runClock();
      keep.port1.close();
      keep.port2.close();
    });
  }
  const sqlite = require('node:sqlite');
  const Base = sqlite.DatabaseSync;
  class Watched extends Base {
    constructor(...args) {
      super(...args);
      opened.push(String(args[0]));
    }
  }
  sqlite.DatabaseSync = Watched;
  require('node:module').syncBuiltinESMExports();
  process.on('exit', (code) => {
    record(process.pid + '.json', { pid: process.pid, script, code, stdout: out, opened, connected: process.connected === true, setupReads, ...extra });
  });
}
`;

// A scratch world: an empty PATH folder and the stand-in app-server (chain.js).
// - run(home, { token }): the script through a relay that answers its ask
//   with { token } (a launcher that is not this plugin's tool server); with no
//   token, started by the test with no IPC channel (run by hand);
//   direct(home, { answer }): started by the test with an IPC channel.
// - serve(home, chain): the real tool server under chain's stand-in (the
//   default one unless given), which launches the real script as in the app;
//   wrapper(home, { cwd, args, path }): the same through the plugin's
//   run-node.sh, as mcp.json gives it.
// - running(store, server, { script }): waits until the script that server
//   launched holds the lease, and gives its pid; stopMailroom(pid, signal)
//   signals it only while that pid runs that script for this stand-in
//   app-server (the whole --app-server argument), and retires the pid once
//   it has ended; endedNormally(pid): its record says exit code 0 and nothing
//   on stdout; held(): the pids whose token the observer holds;
//   serverExit(server): the tool server's own exit record, or null.
async function world(t) {
  requireProcessList({ tool: 'ps', pids: [process.pid] });
  const s = scratch(t, 'issue121-proc-');
  const start = children(t, s);
  const emptyPath = path.join(s.dir, 'empty-path');
  fs.mkdirSync(emptyPath);
  const observer = path.join(s.dir, 'observer.cjs');
  fs.writeFileSync(observer, OBSERVER);
  const observeDir = path.join(s.dir, 'observed');
  fs.mkdirSync(observeDir);
  const chain = appServerChain(s, start, { emptyPath });
  const { app } = chain;
  await waitFor(() => isAppServer(lookUpProcess(app.proc.pid)), {
    timeoutMs: 5000, what: 'set-up: lookUpProcess to see the stand-in as the app-server',
  });
  const envFor = (home, extraEnv = {}) => {
    const env = envWithoutOrca({ HOME: home, PATH: emptyPath, ...extraEnv });
    delete env.NODE_TEST_CONTEXT; // the script is not a test file
    delete env[OLD_TOKEN_VAR];
    return env;
  };
  // The tool server's environment, which it passes on to the process: with the observer.
  const serverEnv = (home, extraEnv = {}) => envFor(home, { NODE_OPTIONS: `--require=${JSON.stringify(observer)}`, OBSERVE_EXIT_DIR: observeDir, ...extraEnv });
  const argsFor = (pid) => ['--app-server', String(pid)];
  const run = (home, { token, extraEnv, appServerPid = app.proc.pid } = {}) => {
    const env = envFor(home, extraEnv);
    if (token !== undefined) return chain.launch({ script: SCRIPT, args: argsFor(appServerPid), env, cwd: pluginDir, mode: 'answer', answer: { token } });
    const child = start(process.execPath, [SCRIPT, ...argsFor(appServerPid)], { cwd: pluginDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.ipc = false;
    child.asked = null;
    return child;
  };
  const direct = (home, { answer }) => {
    const child = start(process.execPath, [SCRIPT, ...argsFor(app.proc.pid)], { cwd: pluginDir, env: envFor(home), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.ipc = true;
    answerIfAsked(child, answer);
    return child;
  };
  const serve = (home, on = chain, extraEnv = {}) => on.toolServer({ script: SERVER, env: serverEnv(home, extraEnv), cwd: pluginDir });
  const wrapper = (home, { cwd = pluginDir, args = ['./scripts/server.js'], pathEnv = emptyPath, extraEnv = {} } = {}) => chain.toolServer({
    command: './scripts/run-node.sh', args, cwd, env: serverEnv(home, { PATH: pathEnv, ...extraEnv }),
  });
  // The script's pid runs script (mailroom.js) for this world's stand-in
  // app-server: the --app-server argument whole, not a longer pid that
  // starts the same.
  const appArg = new RegExp(`(^|\\s)--app-server ${app.proc.pid}(\\s|$)`);
  const ours = (pid, script = SCRIPT) => {
    const args = argsOf(pid);
    return args !== null && args.includes(script) && appArg.test(args);
  };
  const mailrooms = new Map(); // pid -> its script, until it is seen ended
  s.onCleanup(() => {
    for (const [pid, script] of mailrooms) {
      if (ours(pid, script)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // gone meanwhile
        }
      }
    }
  });
  const running = async (store, server, { script = SCRIPT } = {}) => {
    let seen = false;
    let pid = null;
    await waitFor(() => {
      if (server.exitCode !== null || server.signalCode !== null) throw new Error(`the tool server exited (code ${server.exitCode}); its log: ${server.stderr}`);
      const row = readMailroomProcess(store);
      if (row) seen = true;
      else if (seen) throw new Error(`the row was given back: the script the tool server launched ended instead of running; the tool server's log: ${server.stderr}`);
      const holder = holderPid(holderOf(store));
      if (holder === null) return false;
      if (holder === server.pid) throw new Error(`the tool server took the lease: the script it launched is not running; its log: ${server.stderr}`);
      pid = holder;
      return ours(holder, script);
    }, { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the script that the real tool server launched to take the lease' });
    mailrooms.set(pid, script);
    assert.deepEqual(Object.keys(JSON.parse(rawRow(store))).sort(), ['at', 'token'], 'the row holds only the token and the time');
    return pid;
  };
  const gone = async (pid, what) => {
    const script = mailrooms.get(pid) ?? SCRIPT;
    await waitFor(() => !ours(pid, script), { timeoutMs: BOUND_MS, intervalMs: 5, what });
    mailrooms.delete(pid); // retired: no later signal can reach this pid
  };
  const stopMailroom = async (pid, signal = 'SIGTERM') => {
    if (mailrooms.has(pid) && ours(pid, mailrooms.get(pid))) process.kill(pid, signal);
    await gone(pid, `the script to end on ${signal}`);
  };
  const observed = (pid) => {
    const file = path.join(observeDir, `${pid}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };
  const records = () => fs.readdirSync(observeDir).filter((name) => name.endsWith('.json') && !name.startsWith('server-')).map((name) => JSON.parse(fs.readFileSync(path.join(observeDir, name), 'utf8')));
  // The tool server's own exit record, written by itself: { pid, code }, or
  // null while it runs (or when a signal ended it). server.exited comes
  // through the stand-in app-server, so it never comes once that is gone.
  const serverExit = (server) => {
    const file = path.join(observeDir, `server-${server.pid}.json`);
    return server.pid !== null && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };
  const watchState = (pid) => {
    const file = path.join(observeDir, `${pid}.pings.json`);
    if (!fs.existsSync(file)) {
      return { pings: 0, completedWatches: 0, watchCancelled: false, threw: false, clearedIntervals: 0 };
    }
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  const held = () => fs.readdirSync(observeDir).filter((name) => name.endsWith('.held')).map((name) => {
    const pid = Number(name.slice(0, -'.held'.length));
    if (!mailrooms.has(pid)) mailrooms.set(pid, SCRIPT);
    return pid;
  });
  const endedNormally = (pid, what) => {
    const record = observed(pid);
    assert.ok(record, `${what}: the process ran its exit handler (no terminating signal ended it)`);
    assert.equal(record.code, 0, `${what}: exit code 0`);
    assert.equal(record.stdout, '', `${what}: nothing on stdout`);
    return record;
  };
  const endServer = async (server) => {
    server.end();
    return within(server.exited, BOUND_MS, 'the tool server to end with its input');
  };
  const setUp = (name = 'home') => makeHome(s, name, 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  // The store of a set-up home, its seed lease released, as a tool server finds it.
  const storeOf = (home) => {
    const ctx = codexStore(s, home);
    ctx.lease.release();
    return ctx;
  };
  return {
    s, start, chain, app, run, direct, serve, wrapper, running, gone, stopMailroom, endServer, ours, observed, records, held, serverExit, watchState, endedNormally, emptyPath, setUp, storeOf,
  };
}

// What the script said first on its channel, for a failure text.
const firstOf = (child) => (!child.ipc
  ? 'no IPC channel'
  : `its first message: ${child.asked === null || child.asked === undefined ? 'none' : JSON.stringify(child.asked)}`);

async function exitsAtOnce(child, what) {
  const { code, signal } = await within(child.exited, BOUND_MS, `${what} (${firstOf(child)}): the process to exit`);
  assert.equal(signal, null, `${what}: no signal; stderr: ${child.stderr}`);
  assert.equal(code, 0, `${what}: exit code 0; stderr: ${child.stderr}`);
  assert.equal(child.stdout, '', `${what}: nothing on stdout`);
}

// Waits for the script to exit by itself, and fails as soon as the older store
// gets a -wal or -shm or changes instead.
async function exitsLeavingStore(child, old, what) {
  await waitFor(() => storeUntouched(old, what, () => `; ${firstOf(child)}`) && (child.proc.exitCode !== null || child.proc.signalCode !== null), {
    timeoutMs: BOUND_MS, intervalMs: 1, what: `${what}: the process to exit by itself`,
  });
  await exitsAtOnce(child, what);
  assertSameStore(old, what);
}

function assertRefusedLauncher(child, what) {
  assert.deepEqual(child.proc.firstMessage ?? child.asked, { refused: 'launcher' }, `${what}: the script's one message is { refused: 'launcher' } (${firstOf(child)})`);
  if (child.messages) assert.deepEqual(child.messages, [{ refused: 'launcher' }], `${what}: no other message, never { ask: 'token' }`);
}

// The tool server's log lines of a refusal.
const refusalLines = (server) => server.stderr.split('\n').filter((line) => line.startsWith(REFUSED_LINE));

test('the real script under an Orca variable sends nothing on its channel, exits 0 at once and creates nothing', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const before = listTree(b.home);
  const orca = w.run(b.home, { token: UNCLAIMED, extraEnv: { ORCA_AGENT_SESSION_ID: 'x' } });
  await exitsAtOnce(orca, 'under Orca');
  assert.deepEqual(orca.messages, [], 'under Orca: nothing is sent on the channel, no ask and no refusal');
  assert.deepEqual(listTree(b.home), before, 'under Orca: nothing created under home');
});

test('launched by the real tool server under a process that is not the app\'s app-server, the real script is refused for its app-server, and the tool server says so once in its log; under the stand-in app-server, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();

  // The intended process is the real grandparent: it starts the real tool
  // server, whose gate takes any parent inside ChatGPT.app/Contents/, and the
  // tool server launches the script with --app-server <that process>.
  const ctx = w.storeOf(b.home);
  for (const [what, rel, words] of [
    ['a helper in the bundle, with the word app-server', 'ChatGPT.app/Contents/Helpers/x', ['app-server']],
    ['the bundled codex, not as app-server', 'ChatGPT.app/Contents/Resources/codex-cli/codex', ['exec-server']],
  ]) {
    const other = appServerChain(w.s, w.start, { emptyPath: w.emptyPath, rel, words, name: what.replace(/\W+/g, '-') });
    await waitFor(() => lookUpProcess(other.app.proc.pid) !== null, { timeoutMs: 5000, what: `set-up: ${what}: ps to see it` });
    assert.equal(isAppServer(lookUpProcess(other.app.proc.pid)), false, `set-up: ${what} is not the app-server`);
    const server = w.serve(b.home, other);
    try {
      // Settled once the tool server, its row given back, holds the lease itself.
      await waitFor(() => {
        if (server.exitCode !== null) throw new Error(`${what}: the tool server exited; its log: ${server.stderr}`);
        return server.pid !== null && holderPid(holderOf(ctx.store)) === server.pid;
      }, { timeoutMs: BOUND_MS, intervalMs: 5, what: `${what}: the refused script to end and the tool server to take the lease` });
    } finally {
      await w.endServer(server);
    }
    assert.deepEqual(refusalLines(server), [`${REFUSED_LINE}${APP_SERVER_TEXT}`], `${what}: the tool server writes one line that the script was refused for its app-server (the look-up of that process was reached); its log: ${JSON.stringify(server.stderr)}`);
    await other.stop();
  }

  const refused = w.records();
  assert.equal(refused.length, 2, `set-up: one record of each refused process (records: ${JSON.stringify(refused)})`);
  for (const record of refused) assert.deepEqual(record.setupReads, NO_SETUP_READS, `a process refused for its app-server reads nothing of the setup (record: ${JSON.stringify(record)})`);

  // The contrast: the stand-in app-server.
  const server = w.serve(b.home);
  let pid = null;
  try {
    pid = await w.running(ctx.store, server);
    await w.endServer(server);
    await w.stopMailroom(pid);
  } finally {
    if (server.exitCode === null) await w.endServer(server);
  }
  assert.deepEqual(refusalLines(server), [], 'no refusal line for the launch that runs');
  const ran = w.endedNormally(pid, 'the contrast');
  assert.ok(readsBoth(ran), `the process that runs reads config.json and identity.json (record: ${JSON.stringify(ran)})`);
});

// ------------------------------------------------------------ through the plugin's run-node.sh
//
// The app starts the tool server as mcp.json says: ./scripts/run-node.sh
// ./scripts/server.js from the plugin's folder, and run-node.sh execs the
// first Node 26 it finds. The third review (2026-12-28) found that a Node in a
// folder whose path has a space, or an absolute script path with a space, made
// the background process take its own tool server for a wrong launcher: the
// argument string from ps was split on white space. The interface: the
// launcher's argument string is matched whole against its exec path and one
// space; the rest is the script, spaces included.

// The process that the tool server under wrapper launched runs, holds the
// lease, ends on SIGTERM with exit code 0 and nothing on stdout, and opened
// the store (the observer's control).
async function runsThroughWrapper(w, b, server, { script = SCRIPT, what }) {
  const ctx = w.storeOf(b.home);
  let pid = null;
  try {
    pid = await w.running(ctx.store, server, { script });
    await w.endServer(server);
    await w.stopMailroom(pid);
  } finally {
    if (server.exitCode === null) await w.endServer(server);
  }
  const record = w.endedNormally(pid, what);
  assert.ok(record.opened.some((file) => file.endsWith('store.db')), `${what}: set-up of the observer: the running process's open of its store is seen (opened: ${JSON.stringify(record.opened)})`);
  assert.deepEqual(refusalLines(server), [], `${what}: no refusal line`);
  assert.ok(readsBoth(record), `${what}: the process that runs reads config.json and identity.json (record: ${JSON.stringify(record)})`);
  return ctx;
}

test('through the real run-node.sh under the stand-in app-server, with the Node it picks in a folder whose path has a space, the background process starts and holds the lease', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const nodeBin = path.join(w.s.dir, 'node bin');
  fs.mkdirSync(nodeBin);
  fs.symlinkSync(process.execPath, path.join(nodeBin, 'node'));
  const server = w.wrapper(b.home, { pathEnv: `${nodeBin}:${w.emptyPath}` });
  await server.spawned;
  await waitFor(() => (argsOf(server.pid) ?? '').startsWith(`${path.join(nodeBin, 'node')} `), {
    timeoutMs: 5000, intervalMs: 5, what: 'set-up: run-node.sh to exec the Node in the folder with a space',
  });
  await runsThroughWrapper(w, b, server, { what: 'a Node path with a space' });
});

test('through the real run-node.sh of a copy of the plugin in a folder whose path has a space, given the absolute script path, the background process starts and holds the lease', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const copy = path.join(w.s.dir, 'plugin dir');
  fs.cpSync(pluginDir, copy, { recursive: true });
  const copyServer = path.join(copy, 'scripts', 'server.js');
  const copyScript = path.join(copy, 'scripts', 'mailroom.js');
  const server = w.wrapper(b.home, { cwd: copy, args: [copyServer], pathEnv: `${path.dirname(process.execPath)}:${w.emptyPath}` });
  await server.spawned;
  await waitFor(() => (argsOf(server.pid) ?? '').endsWith(` ${copyServer}`), {
    timeoutMs: 5000, intervalMs: 5, what: 'set-up: the tool server to run with the absolute script path that has a space',
  });
  await runsThroughWrapper(w, b, server, { script: copyScript, what: 'an absolute script path with a space' });
});

test('through the real run-node.sh with one extra argument after ./scripts/server.js, the background process is refused as a wrong launcher: the tool server writes its line, and the process opens no store and ends with exit code 0', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const server = w.wrapper(b.home, { args: ['./scripts/server.js', '--x'], pathEnv: `${path.dirname(process.execPath)}:${w.emptyPath}` });
  try {
    // Settled once the tool server, its row given back, holds the lease itself.
    await waitFor(() => {
      if (server.exitCode !== null) throw new Error(`the tool server exited; its log: ${server.stderr}`);
      const holder = holderPid(holderOf(ctx.store));
      if (holder !== null && holder !== server.pid && w.ours(holder)) throw new Error('the background process took the lease: a launcher with an extra argument was taken for this plugin\'s tool server');
      return server.pid !== null && holder === server.pid;
    }, { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the refused process to end and the tool server to take the lease' });
  } finally {
    await w.endServer(server);
  }
  assert.deepEqual(refusalLines(server), [`${REFUSED_LINE}${LAUNCHER_TEXT}`], `the tool server writes one line that the process was not started by this plugin's tool server; its log: ${JSON.stringify(server.stderr)}`);
  const records = w.records();
  assert.equal(records.length, 1, `set-up: one background process ran (records: ${JSON.stringify(records)})`);
  assert.equal(records[0].code, 0, 'it exits with code 0');
  assert.equal(records[0].stdout, '', 'nothing on stdout');
  assert.deepEqual(records[0].opened, [], 'it opens no SQLite database');
  assert.deepEqual(records[0].setupReads, NO_SETUP_READS, `it reads nothing of the setup (record: ${JSON.stringify(records[0])})`);
});

test('through the real run-node.sh and tool server under the stand-in app-server, the app-server ends while the token is on its way: the background process opens no SQLite database and ends with exit code 0 and nothing on stdout', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const server = w.wrapper(b.home, { pathEnv: `${path.dirname(process.execPath)}:${w.emptyPath}`, extraEnv: { OBSERVE_HOLD_TOKEN: '1' } });
  let pid = null;
  await waitFor(() => {
    if (server.exitCode !== null) throw new Error(`the tool server exited before a token was held; its log: ${server.stderr}`);
    [pid = null] = w.held();
    return pid !== null;
  }, { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the token to the background process to be held by the observer' });
  assert.equal(w.ours(pid), true, 'set-up: the pid that holds the token runs mailroom.js for this stand-in app-server');

  // The app-server ends, and is gone, before the process gets its token;
  // its tool server ends with its input, while the process still holds the
  // reply (seen by the tool server's own exit record).
  w.app.proc.kill('SIGKILL');
  await w.app.exited;
  await waitFor(() => w.serverExit(server) !== null, { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the tool server to exit once the app-server is gone' });
  assert.equal(w.serverExit(server).code, 0, 'the tool server exits with code 0 once its app-server is gone');
  assert.equal(w.observed(pid), null, 'the process had not ended when its tool server exited');
  assert.equal(w.ours(pid), true, 'the process still held the reply when its tool server exited');
  if (w.ours(pid)) process.kill(pid, 'SIGUSR2');
  await waitFor(() => w.observed(pid) !== null && !w.ours(pid), { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the background process to end once its token came' });
  await w.gone(pid, 'set-up: the background process retired');

  const record = w.endedNormally(pid, 'the app-server gone during the handoff');
  assert.deepEqual(record.timersBeforeRelease, [HANDSHAKE_MS], `the one timer set before the release is the wait for the token, of ${HANDSHAKE_MS} ms (record: ${JSON.stringify(record)})`);
  assert.deepEqual(record.pendingBeforeReplay, [HANDSHAKE_MS], `right before the replay exactly that wait is pending (record: ${JSON.stringify(record)})`);
  assert.deepEqual(record.pendingAfterReplay, [], `the replayed token clears it (record: ${JSON.stringify(record)})`);
  assert.deepEqual(record.setupReads, NO_SETUP_READS, `a refusal at the handoff reads nothing of the setup (record: ${JSON.stringify(record)})`);
  assert.ok(record.listenersAtRelease >= 1, `set-up: the process still waited for its token when it came (record: ${JSON.stringify(record)})`);
  assert.deepEqual(record.opened, [], `it opens no SQLite database once its app-server is gone (opened: ${JSON.stringify(record.opened)})`);
  assert.notEqual(holderPid(holderOf(ctx.store)), pid, 'it holds no lease');
});

test('through the real run-node.sh and tool server under the stand-in app-server, both still running, the process\'s own ps fails after the ask and before the token arrives: it says lookup-failed on its channel, the tool server writes its line once, and the process opens no SQLite database and ends with exit code 0 and nothing on stdout', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  w.storeOf(b.home);
  const server = w.wrapper(b.home, {
    pathEnv: `${path.dirname(process.execPath)}:${w.emptyPath}`,
    extraEnv: { OBSERVE_HOLD_TOKEN: '1', OBSERVE_FAIL_PS_AT_RELEASE: '1' },
  });
  let pid = null;
  try {
    await waitFor(() => {
      if (server.exitCode !== null) throw new Error(`the tool server exited before a token was held; its log: ${server.stderr}`);
      [pid = null] = w.held();
      return pid !== null;
    }, { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the token to the background process to be held by the observer' });
    assert.equal(w.ours(pid), true, 'set-up: the pid that holds the token runs mailroom.js for this stand-in app-server');
    // The app-server and the tool server keep running; from the release on,
    // the process's own ps fails, so its fresh look at the app-server fails
    // while signal 0 still finds it.
    process.kill(pid, 'SIGUSR2');
    await waitFor(() => w.observed(pid) !== null && !w.ours(pid), { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the background process to end once its token came' });
    await w.gone(pid, 'set-up: the background process retired');
    assert.equal(server.exitCode, null, 'set-up: the tool server still ran when the process ended');
  } finally {
    await w.endServer(server);
  }
  const record = w.endedNormally(pid, 'its ps failing at the handoff');
  assert.deepEqual(record.timersBeforeRelease, [HANDSHAKE_MS], `the one timer set before the release is the wait for the token, of ${HANDSHAKE_MS} ms (record: ${JSON.stringify(record)})`);
  assert.deepEqual(record.pendingBeforeReplay, [HANDSHAKE_MS], `right before the replay exactly that wait is pending (record: ${JSON.stringify(record)})`);
  assert.deepEqual(record.pendingAfterReplay, [], `the replayed token clears it (record: ${JSON.stringify(record)})`);
  assert.deepEqual(record.setupReads, NO_SETUP_READS, `a refusal at the handoff reads nothing of the setup (record: ${JSON.stringify(record)})`);
  assert.ok(record.listenersAtRelease >= 1, `set-up: the process still waited for its token when it came (record: ${JSON.stringify(record)})`);
  assert.ok(record.psFailed >= 1, `set-up: the process ran ps after the token, and it failed (record: ${JSON.stringify(record)})`);
  assert.deepEqual(record.opened, [], `it opens no SQLite database (opened: ${JSON.stringify(record.opened)})`);
  assert.deepEqual(refusalLines(server), [`${REFUSED_LINE}${LOOKUP_TEXT}`], `the tool server writes one line that the processes could not be looked up; its log: ${JSON.stringify(server.stderr)}`);
});

test('the real script that runs closes its IPC channel: ended on SIGTERM while its tool server still runs, it is no longer connected at its exit, which is code 0 with nothing on stdout', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const server = w.serve(b.home);
  let pid = null;
  try {
    pid = await w.running(ctx.store, server);
    await w.stopMailroom(pid, 'SIGTERM');
    assert.equal(server.exitCode, null, 'set-up: the tool server still ran when the process ended');
  } finally {
    await w.endServer(server);
  }
  const record = w.endedNormally(pid, 'on SIGTERM with the tool server running');
  assert.ok(record.opened.some((file) => file.endsWith('store.db')), `set-up: it ran (its store open is seen: ${JSON.stringify(record.opened)})`);
  assert.equal(record.connected, false, 'the process closed its channel once it ran, so it was not connected at its exit');
  assert.ok(readsBoth(record), `the process that runs reads config.json and identity.json (record: ${JSON.stringify(record)})`);
});

test('scenario "The process run by hand", with a closed older store: run by hand, started straight by another process, or by a relay under the app-server that is not this plugin\'s tool server, with an unclaimed token or with a different claim, it never asks, sends { refused: launcher } where it has a channel, exits 0 at once, and the store stays byte for byte as it was with no -wal or -shm; launched by the real tool server, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const unclaimed = w.setUp('home-unclaimed');
  const otherClaim = w.setUp('home-other-claim');
  const oldUnclaimed = olderStore(w.s, unclaimed.home, { claim: false });
  const oldClaimed = olderStore(w.s, otherClaim.home); // the claim of another token
  for (const [what, home, old, launch] of [
    ['the reviewer\'s relay under the app-server, with an unclaimed token', unclaimed.home, oldUnclaimed, (h) => w.run(h, { token: UNCLAIMED })],
    ['the reviewer\'s relay under the app-server, with a different claim', otherClaim.home, oldClaimed, (h) => w.run(h, { token: UNCLAIMED })],
    ['a relay that answers an empty token', unclaimed.home, oldUnclaimed, (h) => w.run(h, { token: '' })],
    ['started straight by another process, which answers an unclaimed token if asked', unclaimed.home, oldUnclaimed, (h) => w.direct(h, { answer: { token: UNCLAIMED } })],
    ['run by hand: no IPC channel', unclaimed.home, oldUnclaimed, (h) => w.run(h)],
    ['run by hand, with a different claim', otherClaim.home, oldClaimed, (h) => w.run(h)],
  ]) {
    const files = listTree(home);
    const child = launch(home);
    await exitsLeavingStore(child, old, what);
    if (child.ipc) assertRefusedLauncher(child, what);
    assert.deepEqual(listTree(home), files, `${what}: nothing created or removed under home`);
  }

  const b = w.setUp('home-run');
  const ctx = w.storeOf(b.home);
  const server = w.serve(b.home);
  try {
    const pid = await w.running(ctx.store, server);
    await w.endServer(server);
    await w.stopMailroom(pid);
  } finally {
    if (server.exitCode === null) await w.endServer(server);
  }
});

test('the real script with no setup exits 0 at once and creates nothing; once set up, launched by the real tool server, it runs', OPTIONS, async (t) => {
  const w = await world(t);
  const home = path.join(w.s.dir, 'home');
  fs.mkdirSync(home);
  const child = w.run(home, { token: UNCLAIMED });
  await exitsAtOnce(child, 'not set up');
  assertRefusedLauncher(child, 'not set up, through a relay');
  assert.deepEqual(listTree(home), [], 'nothing created under home');

  w.setUp('home');
  const ctx = w.storeOf(home);
  const server = w.serve(home);
  try {
    const pid = await w.running(ctx.store, server);
    await w.endServer(server);
    await w.stopMailroom(pid);
  } finally {
    if (server.exitCode === null) await w.endServer(server);
  }
});

test('a second real script with another token, while the first one runs, exits 0 at once and leaves the row and the lease unchanged', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const server = w.serve(b.home);
  let pid = null;
  try {
    pid = await w.running(ctx.store, server);
    const raw = rawRow(ctx.store);
    const holder = holderOf(ctx.store);
    const second = w.run(b.home, { token: 'ef56ef56ef56ef56ef56ef56ef56ef56' });
    await exitsAtOnce(second, 'a second process');
    assertRefusedLauncher(second, 'a second process, through a relay');
    await exitsAtOnce(w.run(b.home), 'one run by hand');
    assert.equal(readMailroomProcess(ctx.store).token, JSON.parse(raw).token, 'the row still holds the first one\'s token');
    assert.equal(holderOf(ctx.store), holder, 'the lease holder unchanged');
    assert.equal(w.ours(pid), true, 'the first one still runs');
  } finally {
    await w.endServer(server);
    if (pid !== null) await w.stopMailroom(pid);
  }
});

test('scenario "The app quits or its app-server ends": the running script ends within about 10 s after the app-server is killed, with exit code 0, no signal and nothing on stdout; row deleted, lease released', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const server = w.serve(b.home, undefined, { OBSERVE_WATCH_PINGS: '1' });
  const pid = await w.running(ctx.store, server);
  await w.endServer(server);
  await waitFor(() => w.serverExit(server) !== null, { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the tool server to exit' });
  const afterServerExit = w.watchState(pid);
  await waitFor(() => {
    const state = w.watchState(pid);
    assert.equal(w.ours(pid), true, 'the script ended before completing a watch after the tool server exited');
    assert.equal(w.observed(pid), null, 'the script wrote an exit record before completing a watch after the tool server exited');
    assert.equal(state.watchCancelled, false, 'the watch timer was cancelled after the tool server exited');
    assert.equal(state.threw, false, 'the watch callback threw after the tool server exited');
    assert.equal(state.clearedIntervals, afterServerExit.clearedIntervals, 'an interval was cancelled after the tool server exited');
    return state.completedWatches > afterServerExit.completedWatches;
  }, { timeoutMs: BOUND_MS, intervalMs: 5, what: 'the watch loop to complete a check of the app-server after the tool server exited' });
  const settled = w.watchState(pid);
  assert.equal(settled.watchCancelled, false, 'the watch timer stayed active after the completed check');
  assert.equal(w.ours(pid), true, 'it keeps running while the app-server runs, also with no tool server');
  assert.equal(w.observed(pid), null, 'it did not exit while the app-server runs');

  w.app.proc.kill('SIGKILL');
  await w.app.exited;
  await waitFor(() => !w.ours(pid), { timeoutMs: 12_000, intervalMs: 5, what: 'the script to end after the app-server ended' });
  await w.gone(pid, 'set-up: the script retired');
  w.endedNormally(pid, 'on app quit');
  assert.equal(rawRow(ctx.store), null, 'its row deleted');
  assert.equal(holderOf(ctx.store), null, 'the lease released');
});

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`the running script ends on ${sig} with exit code 0, no signal and nothing on stdout; row deleted, lease released`, OPTIONS, async (t) => {
    const w = await world(t);
    const b = w.setUp();
    const ctx = w.storeOf(b.home);
    const server = w.serve(b.home);
    const pid = await w.running(ctx.store, server);
    // The tool server first, so that only the script can delete its row.
    await w.endServer(server);
    await w.stopMailroom(pid, sig);
    w.endedNormally(pid, `on ${sig}`);
    assert.equal(rawRow(ctx.store), null, 'its row deleted');
    assert.equal(holderOf(ctx.store), null, 'the lease released');
    assert.equal(w.app.proc.exitCode, null, 'set-up: the app-server still runs');
  });
}

test('after a crash (SIGKILL of the real script) the row holds only the token and the time, and the next claim replaces it once it is stale', OPTIONS, async (t) => {
  const w = await world(t);
  const b = w.setUp();
  const ctx = w.storeOf(b.home);
  const server = w.serve(b.home);
  const pid = await w.running(ctx.store, server);
  const claimed = readMailroomProcess(ctx.store).token;
  await w.endServer(server);
  await w.stopMailroom(pid, 'SIGKILL');
  assert.equal(w.observed(pid), null, 'set-up of the observer: a process that SIGKILL ends leaves no exit record');
  const row = JSON.parse(rawRow(ctx.store));
  assert.deepEqual(Object.keys(row).sort(), ['at', 'token'], `only the token and the time are kept: ${JSON.stringify(row)}`);
  assert.equal(row.token, claimed);
  assert.equal(claimMailroomProcess(ctx.store, { now: row.at + 1000 }), null, 'not claimed again while current');
  const next = claimMailroomProcess(ctx.store, { now: row.at + 45_000 });
  assert.ok(next, 'claimed again once stale');
  assert.deepEqual(Object.keys(JSON.parse(rawRow(ctx.store))).sort(), ['at', 'token'], 'the new row replaces it, again with only a token and a time');
  assert.notEqual(readMailroomProcess(ctx.store).token, claimed);
});
