// Tests of a stop of the Orca mailroom: when it stops, it ends the
// delivery that is under way and waits for it, as the wakers of Codex and
// Copilot do.
//
// Requirement: a delivery that is
//   under way does not go on without the mailroom:
//   - plugins/orca/lib/deliver.js deliverMail({ signal }), STOP_MS;
//   - plugins/orca/lib/orca-cli.js: orcaRunner's (args, { signal });
//   - plugins/orca/lib/waker.js wakeDue({ signal }), startWaker().stop();
//   - plugins/orca/bin/mailroom.js stop(), and as a child process SIGTERM and
//     the end of standard input;
//   - plugins/orca/worker.mjs stop();
//   - the child's pipes all close
//     at once (its worker or Orca died); no write transaction of the
//     round once it is aborted.
//   A send that was ended is uncertain: its claim and its attempt stay, the
//   notice stays unread, one line is logged, and the next notice is not tried.
// Spec: docs/design.md, the normative rules under the wake table (at most once
//   per chat); openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom"
//   (scenario "Orca send result unreadable").
//
// Nothing here runs the real orca, gcloud or Google. Terminals are shells in a
// process group of their own (helpers terminals), ended when the test ends.
// Every in-process timer and clock reading runs on heldClock, every spawned
// mailroom child runs on an IPC-controlled simulated clock, and every stand-in
// waits without sleeping or polling timers, so no test result depends on real
// time or machine load (2027-01-02).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import util from 'node:util';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
// As a namespace, so the missing STOP_MS fails its own test and not the file.
import * as deliverLib from '../../../plugins/orca/lib/deliver.js';
import { orcaRunner } from '../../../plugins/orca/lib/orca-cli.js';
import { wakeDue, startWaker } from '../../../plugins/orca/lib/waker.js';
import { startOrcaMailroom, main as mailroomMain } from '../../../plugins/orca/bin/mailroom.js';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { setChat } from '../../../core/chats.js';
import { attemptCount } from '../../../core/notices.js';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch, pullsOut } from '../../core/fixtures/held-watch.js';
import {
  A, KQ_ID, OPS_ID, OWN_S, HOME_S, FAST, TOKENS, pluginDir,
  makeBotFolder, psOf, botHome, ownChat, terminals, orcaStore, orcaDir, holdHome,
  announcedRows, messageState, leaseHolder, listTree, ORCA_COMMAND, sendLineArgs,
} from './helpers.js';
import { snapshot, watchLease, logRecorder, assertOneLine } from '../copilot/waker-helpers.js';

const { deliverMail } = deliverLib;
const POSIX = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };
const NOW = T0 + 5 * MINUTE;
const EMPTY_WAIT_MS = 20;
const STOP = 2000; // STOP_MS
const LIMIT = 25_000; // the time limit given to a send that the test ends itself
const TEXT = 'done, see PR #147';
const OK = JSON.stringify({ ok: true, result: { messageId: 'msg-147' } }) + '\n';
const REFUSED = JSON.stringify({ ok: false, error: { code: 'runtime_error', message: 'no chat' } }) + '\n';
const DELIVERED = { outcome: 'delivered', messageId: 'msg-147' };

// The real setImmediate, kept before any test puts timers on heldClock (2027-01-01).
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));

const pick = (r) =>
  Object.fromEntries(['outcome', 'messageId', 'errorCode'].filter((k) => r?.[k] !== undefined).map((k) => [k, r[k]]));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function trackUnhandled(t) {
  const errors = [];
  const on = (reason) => errors.push(reason);
  process.on('unhandledRejection', on);
  t.after(() => process.off('unhandledRejection', on));
  return errors;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// What a promise gave so far, without waiting for it. Tracks ok separately so
// falsy rejection reasons (e.g. undefined, false) are never confused with
// fulfillment (2027-01-02).
function follow(promise) {
  const seen = { settled: false, ok: false, value: undefined, error: undefined };
  Promise.resolve(promise).then(
    (value) => Object.assign(seen, { settled: true, ok: true, value }),
    (error) => Object.assign(seen, { settled: true, ok: false, error }),
  );
  return seen;
}

// Calls fn() and attaches settlement tracking immediately so synchronous throws
// (including falsy values) and immediate or falsy rejections fail fast by direct
// ERR_ASSERTION without ever triggering unhandledRejection (2027-01-02).
function startTracked(fn, what) {
  let result;
  try {
    result = fn();
  } catch (error) {
    assert.fail(`${what}: threw synchronously: ${util.inspect(error)}`);
  }
  assert.equal(typeof result?.then, 'function', `${what}: must return a promise`);
  return follow(result);
}

function assertResolved(seen, what) {
  assert.equal(seen.settled, true, `${what}: did not settle`);
  if (!seen.ok) assert.fail(`${what}: rejected with ${util.inspect(seen.error)}`);
  return seen.value;
}

async function finishTracked(clock, seen, what, limitMs = 0) {
  await clock.until(() => seen.settled, what, limitMs);
  return assertResolved(seen, what);
}

// Waits for a real OS child or file change one event-loop turn at a time,
// with no timer of its own; stops if the test's own signal aborts (2027-01-01).
async function lookUntil(t, look, what) {
  for (;;) {
    if (t.signal?.aborted) throw new Error(`aborted while waiting for ${what}`);
    const value = look();
    if (value) return value;
    await turn();
  }
}

// Tracks SQLite handles opened on scratch s so that if the test fails, throws,
// or is cancelled before marking itself clean, every open DatabaseSync handle
// is closed before scratch removes the folder. Clean passing runs skip closing
// so an omitted product store.close() stays visible (2027-01-02).
function trackDbsForFailure(s) {
  const dbs = new Set();
  const state = {
    clean: false,
    markClean() {
      state.clean = true;
    },
  };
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
    try {
      if (state.clean) return;
      for (const db of dbs) {
        try {
          if (db.isOpen) db.close();
        } catch {}
      }
    } finally {
      DatabaseSync.prototype.exec = origExec;
      DatabaseSync.prototype.prepare = origPrepare;
    }
  });
  return state;
}

// Static stand-in scripts: no test value is ever interpolated into shell or JS
// source; paths and config come from files beside the executable or from env
// variables (2027-01-01).
const NODE_WRAPPER_SH = [
  '#!/bin/sh',
  'IFS= read -r node < "${0%/*}/node-path"',
  'exec "$node" "${0%/*}/script.cjs" "$@"',
  '',
].join('\n');

// Records argv atomically and copies --body-file, then either stays alive on
// an idle ref timer until killed (hold: true, avoiding file watchers in low-fd
// sandboxes) or writes configured output and exits (2027-01-02).
const STANDIN_ORCA_CJS = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const dir = __dirname;',
  "const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));",
  "const rec = path.join(dir, 'rec');",
  'fs.mkdirSync(rec, { recursive: true });',
  'const argv = process.argv.slice(2);',
  'for (let i = 0; i < argv.length - 1; i += 1) {',
  "  if (argv[i] === '--body-file') {",
  '    try {',
  "      fs.copyFileSync(argv[i + 1], path.join(rec, 'body'));",
  '    } catch {}',
  '  }',
  '}',
  "const part = path.join(rec, `argv.${process.pid}.part`);",
  "fs.writeFileSync(part, argv.length ? `${argv.join('\\n')}\\n` : '');",
  "fs.renameSync(part, path.join(rec, 'argv'));",
  'if (cfg.hold) {',
  '  setInterval(() => {}, 1 << 30);',
  '} else {',
  '  if (cfg.stdout) fs.writeSync(1, cfg.stdout);',
  '  if (cfg.stderr) fs.writeSync(2, cfg.stderr);',
  '  process.exit(cfg.code ?? 0);',
  '}',
  '',
].join('\n');

// Traps SIGTERM (recording it so a SIGTERM mutation fails fast), stays alive on
// its open stdin pipe without file watchers or sleeping, and atomically writes
// its pid beside itself so the test can confirm SIGKILL ended it (2027-01-02).
const STUBBORN_ORCA_CJS = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const dir = __dirname;',
  "process.on('SIGTERM', () => {",
  "  const part = path.join(dir, `got-sigterm.${process.pid}.part`);",
  "  fs.writeFileSync(part, '1\\n');",
  "  fs.renameSync(part, path.join(dir, 'got-sigterm'));",
  '});',
  'process.stdin.resume();',
  "const part = path.join(dir, `pid.${process.pid}.part`);",
  "fs.writeFileSync(part, `${process.pid}\\n`);",
  "fs.renameSync(part, path.join(dir, 'pid'));",
  '',
].join('\n');

// Stand-in for `orca` on PATH of the real mailroom child: answers `worktree`,
// and on `orchestration` records a send and waits for `finish` via fs.watch
// (falling back cleanly if a low-fd sandbox rejects fs.watch) (2027-01-02).
const CHILD_ORCA_CJS = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const dir = __dirname;',
  'const cmd = process.argv[2];',
  "if (cmd === 'worktree') {",
  "  fs.writeSync(1, fs.readFileSync(path.join(dir, 'ps.json'), 'utf8'));",
  '  process.exit(0);',
  "} else if (cmd === 'orchestration') {",
  "  fs.appendFileSync(path.join(dir, 'sends'), 'run\\n');",
  "  const finishFile = path.join(dir, 'finish');",
  '  const done = () => {',
  "    fs.writeSync(1, fs.readFileSync(path.join(dir, 'ok.json'), 'utf8'));",
  '    process.exit(0);',
  '  };',
  '  if (fs.existsSync(finishFile)) {',
  '    done();',
  '  } else {',
  '    try {',
  '      const watcher = fs.watch(dir, () => {',
  '        if (fs.existsSync(finishFile)) {',
  '          watcher.close();',
  '          done();',
  '        }',
  '      });',
  '      if (fs.existsSync(finishFile)) {',
  '        watcher.close();',
  '        done();',
  '      }',
  '    } catch {',
  '      const interval = setInterval(() => {',
  '        if (fs.existsSync(finishFile)) {',
  '          clearInterval(interval);',
  '          done();',
  '        }',
  '      }, 20);',
  '    }',
  '  }',
  '} else {',
  '  fs.writeSync(1, \'{"ok":false,"error":{"code":"unknown"}}\\n\');',
  '  process.exit(1);',
  '}',
  '',
].join('\n');

const FAKE_GCLOUD_SH = [
  '#!/bin/sh',
  'echo "gcloud: not in this test" >&2',
  'exit 1',
  '',
].join('\n');

// Loaded via --import into the real mailroom child: installs an IPC-controlled
// simulated clock (Date, setTimeout, setInterval, AbortSignal.timeout,
// timers/promises.setTimeout, performance.now) before mailroom.js loads so
// child deadlines advance only when the test ticks them, clears positive
// execFile timeouts on the stand-in orca and gcloud executables, and writes
// marker files after SIGTERM, an open reply, or stdin closure (2027-01-02).
const CHILD_PRELOAD_MJS = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import cp from 'node:child_process';",
  "import { mock } from 'node:test';",
  "import { syncBuiltinESMExports } from 'node:module';",
  "import { performance } from 'node:perf_hooks';",
  "import timersPromises from 'node:timers/promises';",
  "import { promisify } from 'node:util';",
  '',
  'const realSetImmediate = globalThis.setImmediate;',
  'const turn = () => new Promise((resolve) => realSetImmediate(resolve));',
  '',
  'const startClock = Number(process.env.TEST_CLOCK_START);',
  'if (Number.isFinite(startClock)) {',
  "  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval', 'AbortSignal.timeout'], now: startClock });",
  '  const mockedTimers = {',
  '    setTimeout: globalThis.setTimeout,',
  '    setInterval: globalThis.setInterval,',
  '    clearTimeout: globalThis.clearTimeout,',
  '    clearInterval: globalThis.clearInterval,',
  '  };',
  '  const ownTimers = new WeakSet();',
  "  for (const [set, clear] of [['setTimeout', 'clearTimeout'], ['setInterval', 'clearInterval']]) {",
  '    globalThis[set] = (...args) => {',
  '      const timer = mockedTimers[set](...args);',
  "      if (timer && typeof timer === 'object') ownTimers.add(timer);",
  '      return timer;',
  '    };',
  '    globalThis[clear] = (timer) => {',
  '      if (timer && ownTimers.has(timer)) mockedTimers[clear](timer);',
  '    };',
  '  }',
  '  const abortError = (signal) => {',
  '    if (signal?.reason !== undefined) return signal.reason;',
  "    const err = new Error('The operation was aborted');",
  "    err.name = 'AbortError';",
  "    err.code = 'ABORT_ERR';",
  '    return err;',
  '  };',
  '  timersPromises.setTimeout = function mockedTimersPromisesSetTimeout(delay = 1, value = undefined, options = {}) {',
  '    const signal = options?.signal;',
  '    if (signal?.aborted) return Promise.reject(abortError(signal));',
  '    return new Promise((resolve, reject) => {',
  '      let onAbort = null;',
  '      const timer = globalThis.setTimeout(() => {',
  "        if (onAbort) signal.removeEventListener('abort', onAbort);",
  '        resolve(value);',
  '      }, delay);',
  "      if (options?.ref === false && typeof timer?.unref === 'function') timer.unref();",
  '      if (signal) {',
  '        onAbort = () => {',
  '          globalThis.clearTimeout(timer);',
  '          reject(abortError(signal));',
  '        };',
  "        signal.addEventListener('abort', onAbort, { once: true });",
  '      }',
  '    });',
  '  };',
  '  performance.now = () => Date.now();',
  '  const reply = (msg) => {',
  '    if (!process.connected) return;',
  '    try {',
  '      process.send(msg);',
  '    } catch {}',
  '  };',
  '  let ipcQueue = Promise.resolve();',
  "  process.on('message', (msg) => {",
  "    if (!msg || typeof msg !== 'object') return;",
  '    ipcQueue = ipcQueue.then(async () => {',
  "      if (msg.cmd === 'settle') {",
  '        mock.timers.tick(0);',
  '        for (let i = 0; i < 6; i += 1) await turn();',
  '        reply({ rid: msg.rid, ok: true });',
  "      } else if (msg.cmd === 'tick') {",
  '        const total = Math.max(0, Number(msg.ms) || 0);',
  '        const stride = Math.max(1, Number(msg.step) || total || 1);',
  '        let left = total;',
  '        while (left > 0) {',
  '          const chunk = Math.min(stride, left);',
  '          left -= chunk;',
  '          mock.timers.tick(chunk);',
  '          for (let i = 0; i < 4; i += 1) await turn();',
  '        }',
  '        if (total === 0) {',
  '          mock.timers.tick(0);',
  '          for (let i = 0; i < 4; i += 1) await turn();',
  '        }',
  '        reply({ rid: msg.rid, ok: true });',
  '      }',
  '    }).catch((error) => {',
  '      reply({ rid: msg.rid, ok: false, error: error?.message ?? String(error) });',
  '    });',
  '  });',
  '}',
  '',
  'const targetBins = new Set(',
  '  [process.env.TEST_ORCA_BIN, process.env.TEST_GCLOUD_BIN].filter(Boolean).map((p) => path.resolve(p)),',
  ');',
  'const targetNames = new Set(',
  "  [process.env.TEST_ORCA_NAME, 'gcloud'].filter(Boolean),",
  ');',
  'const isTarget = (file) => {',
  "  if (typeof file !== 'string') return false;",
  '  return targetBins.has(path.resolve(file)) || targetNames.has(path.basename(file));',
  '};',
  'const normalize = (file, args, options, callback) => {',
  '  let a = args;',
  '  let o = options;',
  '  let cb = callback;',
  "  if (typeof a === 'function') {",
  '    cb = a;',
  '    a = [];',
  '    o = {};',
  "  } else if (typeof o === 'function') {",
  '    cb = o;',
  '    o = {};',
  '  }',
  '  if (a && !Array.isArray(a)) {',
  '    o = a;',
  '    a = [];',
  '  }',
  '  return { file, args: a ?? [], options: { ...(o ?? {}), timeout: 0 }, callback: cb };',
  '};',
  'const origExecFile = cp.execFile;',
  'const origCustom = origExecFile[promisify.custom];',
  'const wrappedExecFile = function execFile(file, args, options, callback) {',
  '  if (!isTarget(file)) return Reflect.apply(origExecFile, this, arguments);',
  '  const norm = normalize(file, args, options, callback);',
  '  const callArgs = norm.callback !== undefined',
  '    ? [norm.file, norm.args, norm.options, norm.callback]',
  '    : [norm.file, norm.args, norm.options];',
  '  return Reflect.apply(origExecFile, this, callArgs);',
  '};',
  "if (typeof origCustom === 'function') {",
  '  wrappedExecFile[promisify.custom] = function execFilePromisified(file, args, options) {',
  '    if (!isTarget(file)) return Reflect.apply(origCustom, this, arguments);',
  '    const norm = normalize(file, args, options, undefined);',
  '    const { promise, resolve, reject } = Promise.withResolvers();',
  '    const child = origExecFile.call(this, norm.file, norm.args, norm.options, (err, stdout, stderr) => {',
  '      if (err !== null) {',
  '        err.stdout = stdout;',
  '        err.stderr = stderr;',
  '        reject(err);',
  '      } else {',
  '        resolve({ stdout, stderr });',
  '      }',
  '    });',
  '    promise.child = child;',
  '    return promise;',
  '  };',
  '}',
  'cp.execFile = wrappedExecFile;',
  'syncBuiltinESMExports();',
  '',
  'const markFile = (file) => {',
  '  if (!file) return;',
  '  try {',
  '    const part = `${file}.${process.pid}.part`;',
  "    fs.writeFileSync(part, '1\\n');",
  '    fs.renameSync(part, file);',
  '  } catch {}',
  '};',
  '',
  'const sigtermFile = process.env.TEST_SIGTERM_SEEN_FILE;',
  'if (sigtermFile) {',
  "  process.on('SIGTERM', () => {",
  '    realSetImmediate(() => markFile(sigtermFile));',
  '  });',
  '}',
  '',
  'const openAckedFile = process.env.TEST_OPEN_ACKED_FILE;',
  'if (openAckedFile) {',
  "  let buf = '';",
  '  const onData = (chunk) => {',
  "    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');",
  "    const lines = buf.split('\\n');",
  '    buf = lines.pop();',
  '    for (const line of lines) {',
  '      try {',
  '        const msg = JSON.parse(line);',
  "        if (typeof msg?.terminalId === 'string' && msg.terminalId !== '') {",
  '          realSetImmediate(() => markFile(openAckedFile));',
  '        }',
  '      } catch {}',
  '    }',
  '  };',
  '  const onNew = (event) => {',
  "    if (event !== 'data') return;",
  "    process.stdin.off('newListener', onNew);",
  "    process.nextTick(() => process.stdin.on('data', onData));",
  '  };',
  "  process.stdin.on('newListener', onNew);",
  '}',
  '',
  'const stdinClosedFile = process.env.TEST_STDIN_CLOSED_FILE;',
  'if (stdinClosedFile) {',
  '  let marked = false;',
  '  const onStdinClosed = () => {',
  '    if (marked) return;',
  '    marked = true;',
  '    realSetImmediate(() => markFile(stdinClosedFile));',
  '  };',
  '  const onNew = (event) => {',
  "    if (event !== 'end' && event !== 'close') return;",
  "    process.stdin.off('newListener', onNew);",
  '    process.nextTick(() => {',
  '      if (process.stdin.readableEnded || process.stdin.destroyed) {',
  '        onStdinClosed();',
  '      } else {',
  "        process.stdin.once('end', onStdinClosed);",
  "        process.stdin.once('close', onStdinClosed);",
  '      }',
  '    });',
  '  };',
  "  process.stdin.on('newListener', onNew);",
  '}',
  '',
].join('\n');

function standInOrca(dir, { stdout = '', stderr = '', code = 0, hold = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const rec = path.join(dir, 'rec');
  fs.writeFileSync(path.join(dir, 'node-path'), `${process.execPath}\n`);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ stdout, stderr, code, hold }));
  fs.writeFileSync(path.join(dir, 'script.cjs'), STANDIN_ORCA_CJS);
  const bin = path.join(dir, 'orca');
  fs.writeFileSync(bin, NODE_WRAPPER_SH);
  fs.chmodSync(bin, 0o755);
  return {
    bin,
    ran: () => fs.existsSync(path.join(rec, 'argv')),
    argv: () => fs.readFileSync(path.join(rec, 'argv'), 'utf8').split('\n').slice(0, -1),
    body: () => (fs.existsSync(path.join(rec, 'body')) ? fs.readFileSync(path.join(rec, 'body'), 'utf8') : null),
  };
}

// ------------------------------------------------------------ deliverMail

// A bot folder, a mail folder and a fake orca. mail(options) starts one delivery.
function deliverWorld(t, orcaOptions = { stdout: OK }) {
  const term = terminals(t); // before scratch: the shells end before their folder goes
  const s = scratch(t, 'issue147-deliver-');
  const clock = heldClock(t, NOW);
  const botFolder = path.join(s.dir, 'home', '.orca', 'bots', 'kq');
  fs.mkdirSync(botFolder, { recursive: true });
  const dir = path.join(s.dir, 'mail');
  const fake = standInOrca(path.join(s.dir, 'fake-orca'), orcaOptions);
  const mail = (options) =>
    deliverMail({
      orcaBin: fake.bin, botId: KQ_ID, chatId: null, text: TEXT, path: botFolder, dir,
      openTerminal: term.openTerminal, closeTerminal: term.closeTerminal, timeoutMs: LIMIT, pollMs: 10, ...options,
    });
  return { s, clock, dir, fake, term, mail };
}

// Runs the send line to its end, now; any other line fails an assertion
// (helpers sendLineArgs).
const runCommand = (command) => spawnSync('/bin/sh', sendLineArgs(command), { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore' });

test('deliver.js exports STOP_MS = 2000', () => {
  assert.equal(deliverLib.STOP_MS, 2000);
});

test('deliverMail with a signal aborted before it starts: failed, no terminal opened, no file left', POSIX, async (t) => {
  const w = deliverWorld(t);
  const result = await w.clock.finish(w.mail({ signal: AbortSignal.abort() }), 'the delivery', 0);
  assert.deepEqual(pick(result), { outcome: 'failed' });
  assert.deepEqual(w.term.opened, [], 'no terminal');
  assert.deepEqual(w.term.closed, []);
  assert.equal(w.fake.ran(), false, 'nothing sent');
  assert.deepEqual(listTree(w.dir), [], 'no file left');
});

test('deliverMail aborted while the send runs: uncertain soon, its terminal closed once, its files removed', POSIX, async (t) => {
  const w = deliverWorld(t, { stdout: OK, hold: true });
  const controller = new AbortController();
  const sending = w.mail({ signal: controller.signal });
  const seen = follow(sending);
  await lookUntil(t, () => w.fake.ran(), 'the send to run');
  controller.abort();
  await lookUntil(t, () => seen.settled, 'the delivery to end after the abort');
  assert.deepEqual(pick(assertResolved(seen, 'the delivery')), { outcome: 'uncertain' });
  assert.deepEqual(w.term.closed, [w.term.opened[0].terminalId], 'its terminal is closed, once');
  assert.equal(w.term.opened.length, 1);
  assert.deepEqual(listTree(w.dir), [], 'no file left');
});

for (const [name, orcaOptions, expected] of [
  ['delivered', { stdout: OK, code: 0 }, DELIVERED],
  ['refused', { stdout: REFUSED, code: 1 }, { outcome: 'refused', errorCode: 'runtime_error' }],
]) {
  test(`deliverMail aborted when the result is there already but was not looked at yet: ${name}, as usual`, POSIX, async (t) => {
    const w = deliverWorld(t, orcaOptions);
    const controller = new AbortController();
    const opened = [];
    const closed = [];
    const sending = w.mail({
      signal: controller.signal,
      openTerminal: async ({ command }) => {
        opened.push(command);
        return { terminalId: 'term-1' };
      },
      closeTerminal: async (id) => { closed.push(id); },
      pollMs: 20_000, // it looks once, then not again before the test has ended
    });
    await w.clock.until(() => opened.length === 1, 'the terminal to open', 0);
    await w.clock.advance(1); // past its first look
    runCommand(opened[0]);
    assert.equal(w.fake.ran(), true, 'set-up: the send ran to its end');
    controller.abort();
    assert.deepEqual(pick(await w.clock.finish(sending, 'the delivery to end after the abort', 0)), expected);
    assert.deepEqual(closed, ['term-1'], 'its terminal is closed, once');
    assert.deepEqual(listTree(w.dir), [], 'no file left');
  });
}

test('deliverMail aborted while openTerminal has not answered; the terminal id comes soon after: that terminal is closed, uncertain, no file left', POSIX, async (t) => {
  const w = deliverWorld(t);
  const controller = new AbortController();
  const open = deferred();
  const asked = [];
  const closed = [];
  const sending = w.mail({
    signal: controller.signal,
    openTerminal: (options) => {
      asked.push(options);
      return open.promise;
    },
    closeTerminal: async (id) => { closed.push(id); },
  });
  const seen = follow(sending);
  await w.clock.until(() => asked.length === 1, 'openTerminal to be asked', 0);
  controller.abort();
  await w.clock.runDue();
  await w.clock.advance(50);
  assert.equal(seen.settled, false, 'still waits for openTerminal at 50 ms');
  open.resolve({ terminalId: 'term-late' });
  assert.deepEqual(pick(await w.clock.finish(sending, 'the delivery to end after the abort', 0)), { outcome: 'uncertain' });
  assert.deepEqual(closed, ['term-late'], 'the terminal that opened is closed, once');
  assert.deepEqual(listTree(w.dir), [], 'no file left');
});

test('deliverMail with a signal that is not aborted delivers as today, and an abort after its end does nothing', POSIX, async (t) => {
  const w = deliverWorld(t);
  const unhandled = trackUnhandled(t);
  const controller = new AbortController();
  const sending = w.mail({ signal: controller.signal });
  const seen = follow(sending);
  await lookUntil(
    t,
    () => seen.settled || listTree(w.dir).some((entry) => entry.endsWith('/mail.exit')),
    'the send to finish',
  );
  if (!seen.settled) await w.clock.advance(10); // pollMs = 10
  await lookUntil(t, () => seen.settled, 'the delivery');
  assert.deepEqual(pick(await sending), DELIVERED);
  assert.deepEqual(w.term.closed, ['term-1']);
  controller.abort();
  await watch(w.clock, 100, () => {
    assert.deepEqual(w.term.closed, ['term-1'], 'not closed again');
  });
  assert.deepEqual(unhandled, []);
});

const never = () => new Promise(() => {});

function assertEnded(w, seen, expected, what) {
  assert.ok(seen.settled, `${what}: it ends at STOP_MS (${STOP} ms)`);
  assert.deepEqual(pick(assertResolved(seen, what)), expected);
  assert.deepEqual(listTree(w.dir), [], 'no file left');
}

test('deliverMail aborted while openTerminal never answers: uncertain within STOP_MS, nothing closed', POSIX, async (t) => {
  const w = deliverWorld(t);
  const controller = new AbortController();
  let asked = 0;
  const closed = [];
  const seen = follow(w.mail({
    signal: controller.signal,
    openTerminal: () => {
      asked += 1;
      return never();
    },
    closeTerminal: async (id) => { closed.push(id); },
    timeoutMs: 60_000,
  }));
  await w.clock.until(() => asked === 1, 'openTerminal was asked', 0);
  controller.abort();
  await w.clock.runDue();
  await w.clock.advance(STOP - 1);
  assert.equal(seen.settled, false, `still waiting at ${STOP - 1} ms`);
  await w.clock.advance(1);
  assertEnded(w, seen, { outcome: 'uncertain' }, 'an open with no answer');
  assert.deepEqual(closed, []);
});

test('deliverMail aborted while the send runs, and closeTerminal never answers: uncertain within STOP_MS', POSIX, async (t) => {
  const w = deliverWorld(t);
  const controller = new AbortController();
  let opened = 0;
  const closed = [];
  const seen = follow(w.mail({
    signal: controller.signal,
    openTerminal: async () => {
      opened += 1;
      return { terminalId: 'term-1' }; // the send never gives a result
    },
    closeTerminal: (id) => {
      closed.push(id);
      return never();
    },
    timeoutMs: 60_000,
  }));
  await w.clock.until(() => opened === 1, 'the terminal opened', 0);
  await w.clock.advance(1);
  controller.abort();
  await w.clock.runDue();
  await w.clock.advance(STOP - 1);
  assert.equal(seen.settled, false, `still waiting at ${STOP - 1} ms`);
  await w.clock.advance(1);
  assertEnded(w, seen, { outcome: 'uncertain' }, 'a close with no answer');
  assert.deepEqual(closed, ['term-1'], 'the close was asked for, once');
});

test('deliverMail aborted while openTerminal has not answered; the id comes 1 s later and closeTerminal never answers: both together end within STOP_MS', POSIX, async (t) => {
  const w = deliverWorld(t);
  const controller = new AbortController();
  const open = deferred();
  let asked = 0;
  const closed = [];
  const seen = follow(w.mail({
    signal: controller.signal,
    openTerminal: () => {
      asked += 1;
      return open.promise;
    },
    closeTerminal: (id) => {
      closed.push(id);
      return never();
    },
    timeoutMs: 60_000,
  }));
  await w.clock.until(() => asked === 1, 'openTerminal was asked', 0);
  controller.abort();
  await w.clock.runDue();
  await w.clock.advance(1000);
  assert.equal(seen.settled, false, 'after 1 s it still waits for the terminal id');
  open.resolve({ terminalId: 'term-late' });
  await w.clock.runDue();
  await w.clock.advance(STOP - 1000 - 1);
  assert.equal(seen.settled, false, `still waiting at ${STOP - 1} ms`);
  await w.clock.advance(1);
  assertEnded(w, seen, { outcome: 'uncertain' }, 'an open and a close, one after the other');
  assert.deepEqual(closed, ['term-late']);
});

test('deliverMail aborted while the terminal of a finished send is being closed, and the close never answers: ends within STOP_MS, and the outcome stands', POSIX, async (t) => {
  const w = deliverWorld(t);
  const controller = new AbortController();
  const closed = [];
  const seen = follow(w.mail({
    signal: controller.signal,
    openTerminal: async ({ command }) => {
      runCommand(command);
      return { terminalId: 'term-1' };
    },
    closeTerminal: (id) => {
      closed.push(id);
      return never();
    },
    timeoutMs: 60_000,
  }));
  await w.clock.until(() => closed.length === 1, 'the send ended and its terminal is being closed', 0);
  assert.equal(seen.settled, false, 'set-up: it waits for the close');
  controller.abort();
  await w.clock.runDue();
  await w.clock.advance(STOP - 1);
  assert.equal(seen.settled, false, `still waiting at ${STOP - 1} ms`);
  await w.clock.advance(1);
  assertEnded(w, seen, DELIVERED, 'a close with no answer');
  assert.deepEqual(closed, ['term-1'], 'closed once');
});

// ------------------------------------------------------------ orcaRunner

// A fake orca that ignores SIGTERM, writes its pid, and stays alive without
// sleeping until SIGKILL ends it (2027-01-01).
function stubbornOrca(s) {
  const pidFile = path.join(s.dir, 'pid');
  const sigtermFile = path.join(s.dir, 'got-sigterm');
  fs.writeFileSync(path.join(s.dir, 'node-path'), `${process.execPath}\n`);
  fs.writeFileSync(path.join(s.dir, 'script.cjs'), STUBBORN_ORCA_CJS);
  const bin = path.join(s.dir, 'orca');
  fs.writeFileSync(bin, NODE_WRAPPER_SH);
  fs.chmodSync(bin, 0o755);
  const pid = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : null);
  const gotSigterm = () => fs.existsSync(sigtermFile);
  s.onCleanup(async () => {
    const p = pid();
    if (p && alive(p)) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {}
      while (alive(p)) await turn();
    }
  });
  return { bin, pid, gotSigterm };
}
const ENV = { PATH: '/usr/bin:/bin' };

test('a lookup aborted while its child runs: the child, which ignores SIGTERM, is killed, and the lookup rejects soon', POSIX, async (t) => {
  const s = scratch(t, 'issue147-cli-');
  const orca = stubbornOrca(s);
  const controller = new AbortController();
  const lookup = follow(orcaRunner({ bin: orca.bin, env: ENV, timeoutMs: 0 })(['worktree', 'ps'], { signal: controller.signal }));
  const pid = await lookUntil(t, orca.pid, 'the child to run');
  assert.equal(lookup.settled, false, 'set-up: the lookup waits for its child');
  controller.abort();
  await lookUntil(t, () => lookup.settled || orca.gotSigterm(), 'the lookup to end after the abort');
  assert.equal(orca.gotSigterm(), false, 'abort must kill with SIGKILL, not SIGTERM');
  assert.equal(lookup.settled, true, 'the lookup settled');
  assert.equal(lookup.ok, false, 'it rejects');
  assert.ok(lookup.error instanceof Error, 'it rejects');
  await lookUntil(t, () => !alive(pid), 'the child to be gone');
});

test('a lookup whose signal is aborted before the call rejects and starts no child', POSIX, async (t) => {
  const s = scratch(t, 'issue147-cli-');
  const clock = heldClock(t, NOW);
  const fake = standInOrca(s.dir, { stdout: '{"ok":true}\n' });
  const run = orcaRunner({ bin: fake.bin, env: ENV, timeoutMs: 0 });
  const lookup = follow(run(['worktree', 'ps'], { signal: AbortSignal.abort() }));
  await clock.until(() => lookup.settled, 'the pre-aborted lookup to settle', 0);
  assert.equal(lookup.ok, false, 'pre-aborted lookup must reject, not resolve');
  assert.ok(lookup.error instanceof Error, 'rejects with an Error');
  await watch(clock, 300, () => {
    assert.equal(fake.ran(), false, 'no child ran');
  });
});

test('a lookup with a signal that is not aborted, or with none, resolves with the JSON as today', POSIX, async (t) => {
  const s = scratch(t, 'issue147-cli-');
  const fake = standInOrca(s.dir, { stdout: '{"ok":true,"result":7}\n' });
  const run = orcaRunner({ bin: fake.bin, env: ENV, timeoutMs: 0 });
  const controller = new AbortController();
  for (const options of [[], [{}], [{ signal: controller.signal }]]) {
    assert.deepEqual(await run(['worktree', 'ps'], ...options), { ok: true, result: 7 });
  }
  assert.deepEqual(fake.argv(), ['worktree', 'ps', '--json']);
});

// ------------------------------------------------------------ wakeDue

const NOTICES = [
  { n: 1, toBot: 'kq', wake: true, body: 'kq first secret' },
  { n: 2, toBot: 'kq', wake: true, body: 'kq second secret' },
  { n: 3, toBot: 'ops', wake: true, body: 'ops first secret' },
];
const BODIES = NOTICES.map((x) => x.body);
const bot = (name, id) => ({ name, id, path: `/Users/someone/.orca/bots/${name}` });
const BOTS = new Map([['kq', bot('kq', KQ_ID)], ['ops', bot('ops', OPS_ID)]]);

// Two notices for kq's Home Chat, which comes first, and one for ops's.
async function wakeWorld(t, { base = T0, now = base + 5 * MINUTE, s: existingScratch, clock: existingClock, homeName = 'home' } = {}) {
  const s = existingScratch ?? scratch(t, 'issue147-wake-');
  const clock = existingClock ?? heldClock(t, now);
  const ctx = orcaStore(s, path.join(s.dir, homeName), { base });
  holdHome(ctx.store, 'kq');
  holdHome(ctx.store, 'ops');
  const made = await ctx.seed(NOTICES, { now: base + 1000 });
  return { ...ctx, s, clock, made };
}
const attempts = (store, id, chat = 'orca-home:kq') => attemptCount(store, { messageId: id, chat, channel: 'orca-mail' });

// The first notice's send was ended: its claim and attempt stay, and nothing
// else in the store was touched.
function assertOnlyFirstClaimed(store, made) {
  const [first, ...rest] = made;
  assert.deepEqual(announcedRows(store), [{ message_id: first.id, chat_id: 'orca-home:kq' }], 'its claim stays, and no other was made');
  assert.equal(attempts(store, first.id), 1, 'its one attempt stays');
  for (const m of made) assert.equal(messageState(store, m.id), 'unread', `${m.body} stays unread`);
  for (const m of rest) for (const chat of ['orca-home:kq', 'orca-home:ops']) assert.equal(attempts(store, m.id, chat), 0, `${m.body} was not tried`);
}

// The real lease, with a count of its commits (write transactions).
function countCommits(lease) {
  const counted = { commits: 0 };
  counted.lease = watchLease(lease, { afterCommit: () => { counted.commits += 1; } });
  return counted;
}

test('wakeDue with a signal aborted before it starts claims and sends nothing, and makes no commit', async (t) => {
  const w = await wakeWorld(t);
  const before = snapshot(w.store);
  const logged = logRecorder();
  let calls = 0;
  const deliver = async () => {
    calls += 1;
    return DELIVERED;
  };
  const counted = countCommits(w.lease);
  const result = await wakeDue(w.store, { lease: counted.lease, bots: BOTS, deliver, now: T0 + 5 * MINUTE, log: logged.log, signal: AbortSignal.abort() });
  assert.equal(counted.commits, 0, 'no write transaction');
  assert.deepEqual(result, []);
  assert.equal(calls, 0, 'nothing sent');
  assert.deepEqual(snapshot(w.store), before, 'nothing claimed or written');
  assert.deepEqual(logged.lines, []);
});

for (const [name, answer, check] of [
  ['uncertain', { outcome: 'uncertain' }, (w, logged) => {
    assertOnlyFirstClaimed(w.store, w.made);
    assertOneLine(logged.lines, BODIES);
  }],
  ['delivered', DELIVERED, (w, logged) => {
    assert.equal(messageState(w.store, w.made[0].id), 'read', 'the outcome stands: read');
    assert.deepEqual(logged.lines, []);
  }],
  ['refused', { outcome: 'refused', errorCode: 'runtime_error' }, (w, logged) => {
    assert.equal(messageState(w.store, w.made[0].id), 'unread');
    assert.deepEqual(announcedRows(w.store), [], 'the outcome stands: its claim is released');
    assertOneLine(logged.lines, BODIES);
  }],
]) {
  test(`wakeDue aborted during a delivery that ends ${name}: that one is recorded, and nothing more is claimed or sent, for this chat or the next`, async (t) => {
    const w = await wakeWorld(t);
    const logged = logRecorder();
    const controller = new AbortController();
    const calls = [];
    const deliver = async (args) => {
      calls.push(args);
      controller.abort();
      return answer;
    };
    const result = await wakeDue(w.store, { lease: w.lease, bots: BOTS, deliver, now: T0 + 5 * MINUTE, log: logged.log, signal: controller.signal });
    assert.equal(calls.length, 1, 'one send');
    assert.deepEqual(result, [{ bot: 'kq', chat: 'orca-home:kq', messageId: w.made[0].id, outcome: name }]);
    check(w, logged);
    for (const m of w.made.slice(1)) {
      assert.equal(messageState(w.store, m.id), 'unread', `${m.body} stays unread`);
      assert.equal(attempts(w.store, m.id) + attempts(w.store, m.id, 'orca-home:ops'), 0, `${m.body} was not tried`);
      assert.equal(announcedRows(w.store).some((r) => r.message_id === m.id), false, `${m.body} is not claimed`);
    }
  });
}

test('wakeDue gives deliver the signal when it has one, and only then', async (t) => {
  const s = scratch(t, 'issue147-wake-');
  const clock = heldClock(t, NOW);
  let i = 0;
  for (const signal of [new AbortController().signal, undefined]) {
    i += 1;
    const w = await wakeWorld(t, { s, clock, homeName: `home-${i}` });
    const calls = [];
    const deliver = async (args) => {
      calls.push(args);
      return DELIVERED;
    };
    await wakeDue(w.store, { lease: w.lease, bots: BOTS, deliver, now: T0 + 5 * MINUTE, log: () => {}, ...(signal ? { signal } : {}) });
    assert.equal(calls.length, 3, 'all three are sent');
    for (const args of calls) {
      if (signal) assert.equal(args.signal, signal, 'the same signal');
      else assert.equal('signal' in args, false, 'no signal field');
    }
  }
});

// ------------------------------------------------------------ startWaker

const chatIds = (store) => store.db.prepare('SELECT chat_id FROM chats ORDER BY chat_id').all().map((r) => r.chat_id);

// A waker over the three notices, on a held clock, with a round every 10 ms.
async function runWaker(t, options) {
  const w = await wakeWorld(t, { base: NOW - MINUTE, now: NOW });
  const logged = logRecorder();
  const waker = startWaker({ store: w.store, lease: w.lease, everyMs: 10, getBots: async () => BOTS, log: logged.log, onError: () => {}, ...options });
  w.s.onCleanup(async () => {
    try {
      const p = waker.stop();
      if (typeof p?.then === 'function') {
        const seen = follow(p);
        await w.clock.until(() => seen.settled, 'waker cleanup stop', 0);
      }
    } catch {}
  });
  return { ...w, waker, logged };
}

// stop() called; tracks settlement immediately so synchronous throws and falsy
// rejections fail fast by direct ERR_ASSERTION (2027-01-02).
function stopping(waker, what = 'stop()') {
  return startTracked(() => waker.stop(), what);
}

test('startWaker.stop() during a delivery aborts its signal and waits for the round; the claim and the attempt stay, one line is logged, nothing more is sent', { timeout: 30_000 }, async (t) => {
  const gate = deferred();
  const calls = [];
  let asked = 0;
  const w = await runWaker(t, {
    getBots: async () => {
      asked += 1;
      return BOTS;
    },
    deliver: (args) => {
      calls.push(args);
      return gate.promise;
    },
  });
  w.s.onCleanup(() => gate.resolve({ outcome: 'uncertain' }));
  await w.clock.until(() => calls.length === 1, 'the first send', 0);
  assert.ok(calls[0].signal instanceof AbortSignal, 'deliver has a signal');
  assert.equal(calls[0].signal.aborted, false, 'which is not aborted yet');
  const askedBefore = asked;

  const seen = stopping(w.waker);
  assert.equal(calls[0].signal.aborted, true, 'stop() aborts it');
  await watch(w.clock, 200, () => {
    assert.equal(seen.settled, false, 'stop() waits while the round has not ended');
  });
  gate.resolve({ outcome: 'uncertain' });
  await finishTracked(w.clock, seen, 'stop() to end with the round', 0);

  // What the round wrote and logged is there when stop() has ended.
  assertOnlyFirstClaimed(w.store, w.made);
  assertOneLine(w.logged.lines, BODIES);
  const after = snapshot(w.store);
  await watch(w.clock, 200, () => {
    assert.equal(calls.length, 1, 'one send in all');
    assert.equal(asked, askedBefore, 'no new round');
    assert.deepEqual(snapshot(w.store), after, 'nothing written after stop()');
  });
});

test('startWaker.stop() while the bots are being read: getBots has a signal, which stop() aborts; the round claims and sends nothing', { timeout: 30_000 }, async (t) => {
  const gate = deferred();
  const asked = [];
  let sent = 0;
  const w = await runWaker(t, {
    getBots: (options) => {
      asked.push(options);
      return gate.promise;
    },
    deliver: async () => {
      sent += 1;
      return DELIVERED;
    },
  });
  w.s.onCleanup(() => gate.resolve(BOTS));
  await w.clock.until(() => asked.length === 1, 'getBots to be called', 0);
  assert.ok(asked[0]?.signal instanceof AbortSignal, 'getBots({ signal })');
  assert.equal(asked[0].signal.aborted, false);
  const seen = stopping(w.waker);
  assert.equal(asked[0].signal.aborted, true, 'stop() aborts it');
  await watch(w.clock, 100, () => {
    assert.equal(seen.settled, false, 'stop() waits while getBots has not answered');
  });
  gate.resolve(BOTS); // the list came all the same
  await finishTracked(w.clock, seen, 'stop() to end with the round', 0);
  assert.equal(sent, 0, 'nothing sent');
  assert.deepEqual(announcedRows(w.store), [], 'nothing claimed');
  assert.equal(asked.length, 1, 'no new round');
});

for (const stop of [true, false]) {
  const what = stop
    ? 'startWaker: a list that getBots still gives after stop() changes no row, and the round makes no commit'
    : 'the contrast: without stop() the same list changes the rows';
  test(what, { timeout: 30_000 }, async (t) => {
    const gate = deferred();
    const w = await wakeWorld(t, { base: NOW - MINUTE, now: NOW });
    setChat(w.store, { chat: OWN_S, bot: 'old', name: 'review' });
    const counted = countCommits(w.lease);
    const asked = [];
    const errors = [];
    const waker = startWaker({
      store: w.store, lease: counted.lease, everyMs: 10, log: () => {}, onError: (e) => errors.push(e.message),
      getBots: () => {
        asked.push(1);
        return gate.promise;
      },
      gone: (name) => name === 'old',
      deliver: async () => ({ outcome: 'uncertain' }),
    });
    w.s.onCleanup(async () => {
      try {
        const p = waker.stop();
        if (typeof p?.then === 'function') {
          const s = follow(p);
          await w.clock.until(() => s.settled, 'waker cleanup stop', 0);
        }
      } catch {}
    });
    w.s.onCleanup(() => gate.resolve(null));
    await w.clock.until(() => asked.length === 1, 'getBots to be called', 0);
    const before = snapshot(w.store);
    // A home to add (new), a home to take (ops) and a named chat to take (old).
    const list = new Map([['kq', bot('kq', KQ_ID)], ['new', bot('new', OPS_ID)]]);
    if (!stop) {
      gate.resolve(list);
      await w.clock.until(() => chatIds(w.store).join() === 'orca-home:kq,orca-home:new', 'the rows to follow the list', 0);
      return;
    }
    const seen = stopping(waker);
    gate.resolve(list);
    await finishTracked(w.clock, seen, 'stop() to end with the round', 0);
    assert.deepEqual(snapshot(w.store), before, 'no home row added or taken, no named row taken, nothing claimed');
    assert.equal(counted.commits, 0, 'no write transaction');
    assert.deepEqual(errors, []);
  });
}

test('startWaker.stop() with no round running ends at once, also a second time, and no round comes after it', { timeout: 30_000 }, async (t) => {
  let asked = 0;
  const w = await runWaker(t, {
    everyMs: 100,
    getBots: async () => {
      asked += 1;
      return BOTS;
    },
    deliver: async () => DELIVERED,
  });
  await w.clock.until(() => w.made.every((m) => messageState(w.store, m.id) === 'read'), 'all three to be delivered', 0);
  await w.clock.runDue();
  const askedBefore = asked;
  await finishTracked(w.clock, stopping(w.waker), 'stop()', 0);
  await finishTracked(w.clock, stopping(w.waker, 'a second stop()'), 'a second stop()', 0);
  await watch(w.clock, 400, () => {
    assert.equal(asked, askedBefore, 'no new round');
  });
});

test('startWaker.stop() never rejects: also when the round fails and onError throws', { timeout: 30_000 }, async (t) => {
  const gate = deferred();
  const unhandled = trackUnhandled(t);
  let asked = 0;
  const w = await runWaker(t, {
    getBots: () => {
      asked += 1;
      return gate.promise;
    },
    deliver: async () => DELIVERED,
    onError: () => {
      throw new Error('the callback broke');
    },
  });
  w.s.onCleanup(() => gate.resolve(BOTS));
  await w.clock.until(() => asked === 1, 'getBots to be called', 0);
  const seen = stopping(w.waker);
  gate.reject(new Error('aborted'));
  await finishTracked(w.clock, seen, 'stop()', 0);
  await watch(w.clock, 50, () => {
    assert.deepEqual(unhandled, []);
  });
});

// ------------------------------------------------------------ the mailroom, in this process

// startOrcaMailroom over a store in which two notices for kq wait.
async function mailroom(t, { hold = false, orca, openTerminal, closeTerminal } = {}) {
  const term = terminals(t);
  const s = scratch(t, 'issue147-stop-');
  const dbTrack = trackDbsForFailure(s);
  const clock = heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const base = NOW - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const made = await ctx.seed(NOTICES.slice(0, 2), { now: base + 1000 });
  ctx.lease.release();
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const fake = standInOrca(path.join(s.dir, 'fake-orca'), { stdout: OK, hold });
  const ps = psOf([botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S)])]);
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const pubsub = google.client('orca');
  const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
  const logged = logRecorder();
  const errors = [];
  const unhandled = trackUnhandled(t);
  const running = await startOrcaMailroom({
    home,
    orcaBin: fake.bin,
    orca: orca ?? (async () => structuredClone(ps)),
    openTerminal: openTerminal ?? term.openTerminal,
    closeTerminal: closeTerminal ? (id) => closeTerminal(id, { term, check }) : term.closeTerminal,
    pubsub, tokens: TOKENS, certs, mailroom: { ...FAST, onError: (e) => errors.push(e.message) },
    wakeEveryMs: 20, botsEveryMs: 50, deliverTimeoutMs: LIMIT, log: logged.log,
  });
  let stopSeen = null;
  const startStop = (what = 'stop()') => {
    if (!stopSeen) stopSeen = startTracked(() => running.stop(), what);
    return stopSeen;
  };
  s.onCleanup(async () => {
    if (dbTrack.clean) return;
    if (!stopSeen) {
      try {
        const p = running.stop();
        if (typeof p?.then === 'function') stopSeen = follow(p);
      } catch {}
    }
    if (stopSeen && !stopSeen.settled) {
      try {
        await clock.until(() => stopSeen.settled, 'mailroom cleanup stop', Math.min(200, Math.max(outMs(), 200)));
      } catch {}
    }
    try { running.mailroom?.lease?.release(); } catch {}
  });
  return {
    s, clock, outMs, check, fake, term, made, logged, errors, unhandled,
    startStop, markClean: dbTrack.markClean,
    mailDir: path.join(orcaDir(home), 'mail'),
    holdsLease: () => clock.until(() => leaseHolder(check) !== null, 'the mailroom to take the lease', 500),
  };
}

// After stop() has ended: nothing changes, throws or is logged any more.
async function assertQuiet(w, extra = () => {}) {
  const rows = snapshot(w.check);
  const lines = [...w.logged.lines];
  await watch(w.clock, 500, () => {
    assert.deepEqual(snapshot(w.check), rows, 'no row changes after stop()');
    assert.deepEqual(w.logged.lines, lines, 'nothing is logged after stop()');
    assert.deepEqual(w.errors, [], 'no mailroom error');
    assert.deepEqual(w.unhandled, [], 'nothing thrown');
    extra();
  });
}

test('stop() of the mailroom during a send ends the send and waits for it with the lease still held; then the lease is free, the claim kept, one line logged, and nothing more happens', POSIX, async (t) => {
  const holders = [];
  let closeEntered = false;
  const closing = deferred();
  const releaseClose = deferred();
  const w = await mailroom(t, {
    hold: true,
    closeTerminal: async (id, { term, check }) => {
      closeEntered = true;
      holders.push(leaseHolder(check));
      await term.closeTerminal(id);
      closing.resolve();
      await releaseClose.promise;
      holders.push(leaseHolder(check));
    },
  });
  w.s.onCleanup(() => releaseClose.resolve());
  await w.clock.until(() => w.term.opened.length === 1, 'the send terminal to open', 500);
  await lookUntil(t, () => w.fake.ran(), 'the send to run');
  const holder = leaseHolder(w.check);
  assert.notEqual(holder, null, 'set-up: the mailroom holds the lease');
  const openedBefore = w.term.opened.length;

  const stopSeen = w.startStop('stop()');
  await w.clock.until(() => closeEntered || stopSeen.settled, 'stop() to enter closeTerminal', 0);
  if (stopSeen.settled) assertResolved(stopSeen, 'stop()');
  assert.equal(closeEntered, true, 'stop() must enter closeTerminal');
  assert.equal(stopSeen.settled, false, 'stop() must wait for closeTerminal');
  await closing.promise;
  assert.equal(leaseHolder(w.check), holder, 'while the round is ending, the lease is still held');
  await watch(w.clock, 100, () => {
    assert.equal(stopSeen.settled, false, 'stop() waits while closeTerminal is running');
    assert.equal(leaseHolder(w.check), holder, 'lease stays held while closeTerminal is running');
  });
  releaseClose.resolve();
  await finishTracked(w.clock, stopSeen, 'stop()', w.outMs());
  assert.deepEqual(w.term.closed, ['term-1'], 'the terminal of the send is closed when stop() has ended');
  assert.deepEqual(holders, [holder, holder], 'while the round was ending, the lease was still held');
  assert.equal(leaseHolder(w.check), null, 'then it is free');
  assertOnlyFirstClaimed(w.check, w.made);
  assertOneLine(w.logged.lines, BODIES);
  assert.deepEqual(listTree(w.mailDir), [], 'no file left in the mail folder');
  assert.equal(w.term.opened.length, openedBefore, 'one terminal in all');
  await assertQuiet(w, () => {
    assert.equal(w.term.opened.length, openedBefore, 'no terminal opened after stop()');
  });
  w.markClean();
});

test('stop() of the mailroom while a terminal never opens: it ends all the same, the claim is kept, and a terminal that opens after it changes nothing', POSIX, async (t) => {
  const open = deferred();
  const asked = [];
  const w = await mailroom(t, {
    openTerminal: (options) => {
      asked.push(options);
      return open.promise;
    },
    closeTerminal: async () => {},
  });
  await w.clock.until(() => asked.length === 1, 'a terminal to be asked for', 500);
  const askedBefore = asked.length;
  const stopSeen = w.startStop('stop()');
  await w.clock.runDue();
  if (stopSeen.settled) assertResolved(stopSeen, 'stop()');
  await w.clock.advance(STOP);
  await finishTracked(w.clock, stopSeen, 'stop()', w.outMs());
  assert.equal(leaseHolder(w.check), null, 'the lease is free');
  assertOnlyFirstClaimed(w.check, w.made);
  assertOneLine(w.logged.lines, BODIES);
  assert.deepEqual(listTree(w.mailDir), [], 'no file left in the mail folder');
  open.resolve({ terminalId: 'term-late' });
  await assertQuiet(w, () => {
    assert.equal(asked.length, askedBefore, 'no terminal asked after stop()');
  });
  assert.equal(asked.length, 1);
  w.markClean();
});

test('stop() of the mailroom while Orca\'s list is being read ends that lookup by its signal; nothing is claimed or sent', POSIX, async (t) => {
  const signals = [];
  const release = deferred();
  release.promise.catch(() => {});
  const w = await mailroom(t, {
    // As orcaRunner: it answers only when its signal is aborted, by rejecting.
    orca: (args, { signal } = {}) => {
      signals.push(signal);
      return new Promise((resolve, reject) => {
        release.promise.catch(reject);
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  });
  w.s.onCleanup(() => release.reject(new Error('the test ended')));
  await w.holdsLease();
  await w.clock.until(() => signals.length === 1, 'Orca to be asked', 500);
  assert.ok(signals[0] instanceof AbortSignal, 'the lookup has a signal');
  const openedBefore = w.term.opened.length;
  const stopSeen = w.startStop('stop()');
  await finishTracked(w.clock, stopSeen, 'stop()', w.outMs());
  assert.equal(signals[0].aborted, true, 'which is aborted');
  assert.equal(leaseHolder(w.check), null, 'the lease is free');
  assert.deepEqual(announcedRows(w.check), [], 'nothing claimed');
  assert.deepEqual(w.term.opened, [], 'nothing sent');
  await assertQuiet(w, () => {
    assert.equal(w.term.opened.length, openedBefore, 'no terminal opened after stop()');
  });
  w.markClean();
});

// ------------------------------------------------------------ the mailroom as a child process

// A home with kq, two waiting notices, and on PATH a fake orca (its send says
// that it runs and then waits for finishSend(), after which it says delivered,
// with no sleep) and a gcloud that fails (2027-01-02).
async function childWorld(t) {
  const term = terminals(t);
  const s = scratch(t, 'issue147-child-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const base = NOW - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const made = await ctx.seed(NOTICES.slice(0, 2), { now: NOW });
  ctx.lease.release();
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const bin = path.join(s.dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ps.json'), JSON.stringify(psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])])));
  fs.writeFileSync(path.join(bin, 'ok.json'), OK);
  fs.writeFileSync(path.join(bin, 'node-path'), `${process.execPath}\n`);
  fs.writeFileSync(path.join(bin, 'script.cjs'), CHILD_ORCA_CJS);
  const orcaBin = path.join(bin, ORCA_COMMAND);
  fs.writeFileSync(orcaBin, NODE_WRAPPER_SH);
  fs.chmodSync(orcaBin, 0o755);
  const gcloudBin = path.join(bin, 'gcloud');
  fs.writeFileSync(gcloudBin, FAKE_GCLOUD_SH);
  fs.chmodSync(gcloudBin, 0o755);
  const preloadFile = path.join(s.dir, 'preload.mjs');
  fs.writeFileSync(preloadFile, CHILD_PRELOAD_MJS);
  const sigtermSeenFile = path.join(s.dir, 'sigterm-seen');
  const openAckedFile = path.join(s.dir, 'open-acked');
  const stdinClosedFile = path.join(s.dir, 'stdin-closed');
  const sends = () => (fs.existsSync(path.join(bin, 'sends')) ? fs.readFileSync(path.join(bin, 'sends'), 'utf8').split('\n').filter(Boolean).length : 0);
  return {
    s, home, kq, made, check, term, sends,
    preloadUrl: pathToFileURL(preloadFile).href,
    sigtermSeen: () => fs.existsSync(sigtermSeenFile),
    openAcked: () => fs.existsSync(openAckedFile),
    stdinClosed: () => fs.existsSync(stdinClosedFile),
    finishSend: () => {
      const part = path.join(bin, 'finish.part');
      fs.writeFileSync(part, '');
      fs.renameSync(part, path.join(bin, 'finish'));
    },
    env: {
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      TZ: 'UTC',
      TEST_CLOCK_START: String(NOW),
      TEST_ORCA_BIN: orcaBin,
      TEST_ORCA_NAME: ORCA_COMMAND,
      TEST_GCLOUD_BIN: gcloudBin,
      TEST_SIGTERM_SEEN_FILE: sigtermSeenFile,
      TEST_OPEN_ACKED_FILE: openAckedFile,
      TEST_STDIN_CLOSED_FILE: stdinClosedFile,
    },
    mailDir: path.join(orcaDir(home), 'mail'),
  };
}

// The real bin/mailroom.js as a child on an IPC-controlled simulated clock.
// onRequest(request, answer) plays the worker: it sees each request and may
// answer it. What the child says for the status bar item (op `status`, since
// 2026-12-23) is no part of a send, and it waits for no answer: it is left out
// here. Both spawn error and close settle all pending waits and teardown cleanly
// (2027-01-02).
function startChild(t, w, onRequest) {
  const child = spawn(
    process.execPath,
    ['--import', w.preloadUrl, path.join(pluginDir, 'bin', 'mailroom.js')],
    { cwd: w.s.dir, env: w.env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] },
  );
  const out = { child, requests: [], stderr: '', closed: false, spawnError: null };
  const waiters = [];
  const ipcPending = new Map();
  let nextRid = 1;
  let closedResult = null;
  let settled = false;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { out.stderr += d; });
  child.stderr.on('error', () => {});
  child.stdout.on('error', () => {});
  child.stdin.on('error', () => {}); // an answer to a child that has gone
  const closed = new Promise((resolve) => {
    const finish = (info) => {
      if (settled) return;
      settled = true;
      out.closed = true;
      closedResult = info;
      const detail = info.error
        ? `child failed to spawn (${info.error.code ?? info.error.message})`
        : `child exited (${info.code}, ${info.signal})`;
      while (waiters.length > 0) {
        const waiter = waiters.pop();
        waiter.reject(new assert.AssertionError({
          message: `${detail} before asking ${waiter.op}\nstderr: ${out.stderr.slice(0, 2000)}`,
        }));
      }
      for (const [rid, entry] of ipcPending) {
        ipcPending.delete(rid);
        if (entry.allowExit && !info.error) entry.resolve({ exited: true, ...info });
        else {
          entry.reject(new assert.AssertionError({
            message: `${detail} before replying to ${entry.cmd}\nstderr: ${out.stderr.slice(0, 2000)}`,
          }));
        }
      }
      resolve(closedResult);
    };
    child.once('error', (error) => {
      out.spawnError = error;
      finish({ code: null, signal: null, error });
    });
    child.once('close', (code, signal) => {
      finish({ code, signal, error: null });
    });
  });
  child.on('message', (msg) => {
    if (!msg || typeof msg.rid !== 'number') return;
    const entry = ipcPending.get(msg.rid);
    if (!entry) return;
    ipcPending.delete(msg.rid);
    if (msg.ok === false) {
      entry.reject(new assert.AssertionError({
        message: `child ${entry.cmd} failed: ${msg.error ?? 'unknown error'}`,
      }));
      return;
    }
    entry.resolve(msg);
  });
  w.s.onCleanup(async () => {
    if (!settled && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
    await closed;
  });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const request = JSON.parse(line);
    if (request.op === 'status') return;
    out.requests.push(request);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].op === request.op) {
        const [waiter] = waiters.splice(i, 1);
        waiter.resolve(request);
      }
    }
    onRequest(request, (reply) => {
      if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.write(JSON.stringify({ id: request.id, ...reply }) + '\n');
    });
  }).on('error', () => {});
  const sendIpc = (payload, { allowExit = false } = {}) => {
    if (closedResult) {
      if (allowExit && !closedResult.error) return Promise.resolve({ exited: true, ...closedResult });
      return Promise.reject(new assert.AssertionError({
        message: `child already ended before ${payload.cmd}\nstderr: ${out.stderr.slice(0, 2000)}`,
      }));
    }
    if (!child.connected) {
      if (allowExit && !out.spawnError) return Promise.resolve({ exited: true });
      return Promise.reject(new assert.AssertionError({
        message: `child IPC channel not connected for ${payload.cmd}\nstderr: ${out.stderr.slice(0, 2000)}`,
      }));
    }
    const rid = nextRid++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        ipcPending.delete(rid);
        reject(new Error(`aborted while waiting for child ${payload.cmd}\nstderr: ${out.stderr.slice(0, 2000)}`));
      };
      t.signal?.addEventListener('abort', onAbort, { once: true });
      const clean = (fn) => (value) => {
        t.signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      ipcPending.set(rid, { cmd: payload.cmd, allowExit, resolve: clean(resolve), reject: clean(reject) });
      try {
        child.send({ rid, ...payload }, (err) => {
          if (!err) return;
          const entry = ipcPending.get(rid);
          if (!entry) return;
          ipcPending.delete(rid);
          if (allowExit && !out.spawnError) entry.resolve({ exited: true });
          else {
            entry.reject(new assert.AssertionError({
              message: `IPC send failed for ${payload.cmd}: ${err.message}`,
            }));
          }
        });
      } catch (err) {
        const entry = ipcPending.get(rid);
        if (entry) {
          ipcPending.delete(rid);
          if (allowExit && !out.spawnError) entry.resolve({ exited: true });
          else {
            entry.reject(new assert.AssertionError({
              message: `IPC send threw for ${payload.cmd}: ${err.message}`,
            }));
          }
        }
      }
    });
  };
  out.settle = (options) => sendIpc({ cmd: 'settle' }, options);
  out.tick = (ms, { step, allowExit = false } = {}) =>
    sendIpc({ cmd: 'tick', ms, ...(step !== undefined ? { step } : {}) }, { allowExit });
  out.asked = (op) => {
    const found = out.requests.find((r) => r.op === op);
    if (found) return Promise.resolve(found);
    if (closedResult) {
      const detail = closedResult.error
        ? `child failed to spawn (${closedResult.error.code ?? closedResult.error.message})`
        : `child already exited (${closedResult.code}, ${closedResult.signal})`;
      return Promise.reject(new assert.AssertionError({
        message: `${detail} before asking ${op}\nstderr: ${out.stderr.slice(0, 2000)}`,
      }));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error(`aborted while waiting for an ${op} request\nstderr: ${out.stderr.slice(0, 2000)}`));
      t.signal?.addEventListener('abort', onAbort, { once: true });
      const clean = (fn) => (value) => {
        t.signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      waiters.push({ op, resolve: clean(resolve), reject: clean(reject) });
    });
  };
  out.exit = () => {
    const unwrap = (info) => {
      if (info.error) {
        assert.fail(`child failed to spawn (${info.error.code ?? info.error.message})\nstderr: ${out.stderr.slice(0, 2000)}`);
      }
      return { code: info.code, signal: info.signal };
    };
    if (closedResult) return Promise.resolve().then(() => unwrap(closedResult));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error(`aborted while waiting for child exit\nstderr: ${out.stderr.slice(0, 2000)}`));
      t.signal?.addEventListener('abort', onAbort, { once: true });
      closed.then((info) => {
        t.signal?.removeEventListener('abort', onAbort);
        try {
          resolve(unwrap(info));
        } catch (err) {
          reject(err);
        }
      });
    });
  };
  return out;
}

// What the child leaves behind when it ended a send and exited by itself.
function assertChildLeft(w, exit, stderr = '(not read)') {
  assert.deepEqual(exit, { code: 0, signal: null }, `it exits by itself, well: ${stderr.slice(0, 2000)}`);
  assert.equal(leaseHolder(w.check), null, 'the lease is released');
  assertOnlyFirstClaimed(w.check, w.made);
  assert.deepEqual(listTree(w.mailDir), [], 'nothing left in the mail folder');
}

function assertChildEnded(w, stderr, exit) {
  assertChildLeft(w, exit, stderr);
  const lines = stderr.split('\n').filter((line) => line.trim() !== '');
  assert.equal(lines.filter((line) => line.includes(w.made[0].id)).length, 1, `one line about the notice whose send was ended: ${stderr}`);
  assert.equal(lines.filter((line) => line.includes(w.made[1].id)).length, 0, 'none about the next notice');
  for (const body of BODIES) assert.ok(!stderr.includes(body), 'no notice text in the log');
  assert.doesNotMatch(stderr, /database is (not open|closed)|not open/i, 'nothing about a closed database');
}

// The worker's part while it runs: terminals open and close, each is answered.
const playWorker = (w) => async (request, answer) => {
  if (request.op === 'open') answer({ ok: true, ...(await w.term.openTerminal(request)) });
  if (request.op === 'close') {
    await w.term.closeTerminal(request.terminalId);
    answer({ ok: true });
  }
};

test('the mailroom child on SIGTERM during a send: it has the terminal closed, releases the lease, keeps the claim and exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, playWorker(w));
  await run.asked('open');
  await lookUntil(t, () => w.sends() === 1, 'the send to run');
  await lookUntil(t, () => w.openAcked(), 'the child to read the answer to open');
  run.child.kill('SIGTERM');
  const exit = await run.exit();
  assertChildEnded(w, run.stderr, exit);
  assert.deepEqual(run.requests.map((r) => [r.op, r.terminalId]), [['open', undefined], ['close', 'term-1']], 'one terminal, opened and closed');
  assert.equal(w.sends(), 1, 'sent once');
});

test('the mailroom child on SIGTERM before its open is answered: the terminal that opens then is closed, and it exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, (request, answer) => {
    if (request.op === 'close') answer({ ok: true });
  });
  const open = await run.asked('open');
  run.child.kill('SIGTERM');
  await lookUntil(t, () => w.sigtermSeen(), 'the child to receive SIGTERM');
  await run.settle();
  await run.tick(100, { step: 10 });
  assert.equal(run.closed, false, 'child still waits for open 100 ms after SIGTERM');
  run.child.stdin.write(JSON.stringify({ id: open.id, ok: true, terminalId: 'term-late' }) + '\n');
  const exit = await run.exit();
  assertChildEnded(w, run.stderr, exit);
  assert.deepEqual(run.requests.map((r) => [r.op, r.terminalId]), [['open', undefined], ['close', 'term-late']]);
});

test('the mailroom child when its standard input ends during a send, so no answer can come any more: it releases the lease, keeps the claim and exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, playWorker(w));
  await run.asked('open');
  await lookUntil(t, () => w.sends() === 1, 'the send to run');
  await lookUntil(t, () => w.openAcked(), 'the child to read the answer to open');
  run.child.stdin.end();
  const exit = await run.exit();
  assertChildEnded(w, run.stderr, exit);
  assert.equal(w.sends(), 1, 'sent once');
});

test('the mailroom child when its standard input ends before its open is answered: it releases the lease, keeps the claim and exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, () => {});
  await run.asked('open');
  run.child.stdin.end();
  await lookUntil(t, () => w.stdinClosed(), 'the child to see stdin close');
  await run.settle();
  await run.tick(STOP - 1, { step: 50 });
  assert.equal(run.closed, false, `child still waits before STOP_MS (${STOP - 1} ms)`);
  await run.tick(1, { allowExit: true });
  const exit = await run.exit();
  assertChildEnded(w, run.stderr, exit);
  assert.equal(run.requests.filter((r) => r.op === 'open').length, 1, 'no second terminal');
});

// Closes the parent's ends of the child's pipes in one turn, as the end of the
// worker's process does: the child's input ends, and what it writes then has
// no reader.
function closePipes(child, names) {
  for (const name of names) child[name].destroy();
}

test('the mailroom child when all its pipes close at once during a send: it releases the lease, keeps the claim, leaves no file and exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, playWorker(w));
  await run.asked('open');
  await lookUntil(t, () => w.sends() === 1, 'the send to run');
  await lookUntil(t, () => w.openAcked(), 'the child to read the answer to open');
  closePipes(run.child, ['stdin', 'stdout', 'stderr']);
  assertChildLeft(w, await run.exit());
  assert.equal(w.sends(), 1, 'sent once');
});

test('the mailroom child when all its pipes close at once before its open is answered: the claim is kept (never "failed"), the lease is released, no file is left, and it exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, () => {});
  await run.asked('open');
  closePipes(run.child, ['stdin', 'stdout', 'stderr']);
  await lookUntil(t, () => w.stdinClosed(), 'the child to see stdin close');
  await run.settle();
  await run.tick(STOP - 1, { step: 50 });
  assert.equal(run.closed, false, `child still waits before STOP_MS (${STOP - 1} ms)`);
  await run.tick(1, { allowExit: true });
  assertChildLeft(w, await run.exit());
  assert.equal(run.requests.length, 1, 'the open was its only request');
});

for (const during of ['a send', 'an open that is not answered']) {
  test(`the mailroom child when only its standard input and output close, during ${during}: the same, and its one log line comes on standard error`, POSIX, async (t) => {
    const w = await childWorld(t);
    const run = startChild(t, w, during === 'a send' ? playWorker(w) : () => {});
    await run.asked('open');
    if (during === 'a send') {
      await lookUntil(t, () => w.sends() === 1, 'the send to run');
      await lookUntil(t, () => w.openAcked(), 'the child to read the answer to open');
      closePipes(run.child, ['stdin', 'stdout']);
    } else {
      closePipes(run.child, ['stdin', 'stdout']);
      await lookUntil(t, () => w.stdinClosed(), 'the child to see stdin close');
      await run.settle();
      await run.tick(STOP - 1, { step: 50 });
      assert.equal(run.closed, false, `child still waits before STOP_MS (${STOP - 1} ms)`);
      await run.tick(1, { allowExit: true });
    }
    const exit = await run.exit();
    assertChildEnded(w, run.stderr, exit);
    assert.doesNotMatch(run.stderr, /EPIPE/, 'a pipe with no reader is no error to tell');
  });
}

// The two closes need not arrive together: here the child's input stays open,
// so only a write that fails tells it that its worker is gone.
test('the mailroom child whose standard output has lost its reader while its input is still open: once a write fails it stops and exits 0 by itself, the notice of the ended send reads as read, and the next one is not tried', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, playWorker(w));
  await run.asked('open');
  await lookUntil(t, () => w.sends() === 1, 'the send to run');
  await lookUntil(t, () => w.openAcked(), 'the child to read the answer to open');
  closePipes(run.child, ['stdout']);
  w.finishSend(); // the child then asks for the close of its terminal
  await lookUntil(
    t,
    () => listTree(w.mailDir).some((entry) => entry.endsWith('/mail.exit')),
    'the send to write mail.exit',
  );
  await run.tick(250, { step: 50, allowExit: true });
  const exit = await run.exit();
  assert.deepEqual(exit, { code: 0, signal: null }, `it exits by itself, well: ${run.stderr.slice(0, 2000)}`);
  assert.equal(run.child.stdin.writableEnded, false, 'set-up: the test never ended its input');
  assert.equal(leaseHolder(w.check), null, 'the lease is released');
  assert.deepEqual(listTree(w.mailDir), [], 'nothing left in the mail folder');

  const [first, second] = w.made;
  assert.equal(messageState(w.check, first.id), 'read', 'Orca had accepted the first mail');
  assert.equal(w.sends(), 1, 'the second was not sent');
  assert.equal(messageState(w.check, second.id), 'unread');
  assert.equal(attempts(w.check, second.id), 0, 'it has no attempt, so the next mailroom sends it');
  assert.equal(announcedRows(w.check).some((r) => r.message_id === second.id), false, 'and no claim');
});

// ------------------------------------------------------------ the worker's channel, in this process

// main() of bin/mailroom.js over an input and an output of the test, which
// plays the worker. writes holds every chunk that main wrote to its output.
async function mainWorld(t, { hold }) {
  const term = terminals(t);
  const s = scratch(t, 'issue147-main-');
  const dbTrack = trackDbsForFailure(s);
  const clock = heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const base = NOW - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const made = await ctx.seed(NOTICES.slice(0, 2), { now: NOW });
  ctx.lease.release();
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const fake = standInOrca(path.join(s.dir, 'fake-orca'), { stdout: OK, hold });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const pubsub = google.client('orca');
  const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
  const input = new PassThrough();
  const output = new PassThrough();
  const writes = [];
  const write = output.write.bind(output);
  output.write = (chunk, ...rest) => {
    writes.push(String(chunk));
    return write(chunk, ...rest);
  };
  const requests = () => writes.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const ended = startTracked(() => mailroomMain({
    home, input, output, orcaBin: fake.bin, tokens: TOKENS, certs,
    orca: async () => psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]),
    makePubSub: () => pubsub,
  }), 'mailroomMain()');
  s.onCleanup(async () => {
    if (dbTrack.clean) return;
    if (!ended.settled) {
      input.end();
      output.destroy();
      try {
        await clock.until(() => ended.settled, 'main cleanup end', Math.min(200, Math.max(outMs(), 200)));
      } catch {}
    }
  });
  // The worker opens the terminal that is asked for.
  await clock.until(() => requests().some((r) => r.op === 'open') || ended.settled, 'an open request', 2000);
  if (ended.settled) assertResolved(ended, 'mailroomMain()');
  const open = requests().find((r) => r.op === 'open');
  assert.ok(open, 'an open request');
  input.write(JSON.stringify({ id: open.id, ok: true, ...(await term.openTerminal(open)) }) + '\n');
  await clock.runDue();
  await turn();
  return {
    clock, outMs, check, made, fake, writes, requests, ended,
    markClean: dbTrack.markClean,
    mailDir: path.join(orcaDir(home), 'mail'),
    closeChannel() {
      input.end();
      output.destroy();
    },
  };
}

test('the worker\'s channel, once closed, fails a close at once and writes nothing: the mailroom ends without waiting STOP_MS for it', POSIX, async (t) => {
  const w = await mainWorld(t, { hold: true });
  await lookUntil(t, () => w.fake.ran(), 'the send to run');
  await w.clock.runDue();
  await turn();
  const written = w.writes.length;
  w.closeChannel();
  await finishTracked(w.clock, w.ended, 'the mailroom to end soon', w.outMs());
  assert.equal(w.writes.length, written, 'nothing is written to a closed channel');
  assert.equal(leaseHolder(w.check), null, 'the lease is released');
  assertOnlyFirstClaimed(w.check, w.made);
  assert.deepEqual(listTree(w.mailDir), [], 'nothing left in the mail folder');
  w.markClean();
});

test('a close request that waits for its answer when the worker\'s channel closes fails at once: the mailroom ends without waiting STOP_MS, and the outcome of the send stands', POSIX, async (t) => {
  const w = await mainWorld(t, { hold: false });
  await lookUntil(
    t,
    () => w.requests().some((r) => r.op === 'close') || listTree(w.mailDir).some((entry) => entry.endsWith('/mail.exit')),
    'the send to finish',
  );
  await w.clock.until(() => w.requests().some((r) => r.op === 'close'), 'the close request after the send', 500);
  w.closeChannel();
  await finishTracked(w.clock, w.ended, 'the mailroom to end soon', w.outMs());
  assert.equal(leaseHolder(w.check), null, 'the lease is released');
  assert.equal(messageState(w.check, w.made[0].id), 'read', 'the send had been accepted: read');
  assert.equal(messageState(w.check, w.made[1].id), 'unread', 'the next notice is not tried');
  assert.equal(attempts(w.check, w.made[1].id), 0);
  assert.deepEqual(listTree(w.mailDir), [], 'nothing left in the mail folder');
  w.markClean();
});

// ------------------------------------------------------------ the worker

// startWorker over a child stand-in that does not end by itself on SIGTERM.
function workerWorld(t, host) {
  const s = scratch(t, 'issue147-worker-');
  const clock = heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(orcaDir(home), { recursive: true });
  fs.writeFileSync(path.join(orcaDir(home), 'node-path'), `${process.execPath}\n`);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 4242, exitCode: null, signalCode: null, kills: [],
  });
  let written = '';
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', (d) => { written += d; });
  child.kill = (signal = 'SIGTERM') => {
    child.kills.push(signal);
    if (signal === 'SIGKILL') child.end(null, signal);
    return true;
  };
  child.end = (code, signal) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  child.answer = (id) => written.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((a) => a.id === id);
  let spawned = 0;
  const worker = startWorker({
    host, home, restartMs: 50,
    spawn: () => {
      spawned += 1;
      return child;
    },
  });
  s.onCleanup(async () => {
    child.end(null, 'SIGKILL');
    try {
      const p = worker.stop();
      if (typeof p?.then === 'function') {
        const seen = follow(p);
        await clock.until(() => seen.settled, 'worker cleanup stop', 0);
      }
    } catch {}
  });
  return { child, worker, clock, spawned: () => spawned };
}

test('the worker\'s stop() leaves the child\'s standard input open until the child has closed, so its open and close are still answered', { timeout: 30_000 }, async (t) => {
  const BOT = '/Users/someone/.orca/bots/kq';
  const calls = [];
  const opening = deferred();
  const w = workerWorld(t, {
    async call(method, params) {
      calls.push([method, params.terminalId]);
      if (method === 'workspace.list') return { workspaces: [{ id: 'ws-kq', kind: 'folder', path: BOT }] };
      if (method === 'terminal.create') return opening.promise;
      return {};
    },
  });
  w.child.stdout.write(JSON.stringify({ id: 1, op: 'open', path: BOT, title: 'Heyfleet', command: 'true' }) + '\n');
  await w.clock.until(() => calls.some(([m]) => m === 'terminal.create'), 'the worker to open the terminal', 0);

  assert.equal(w.spawned(), 1, 'one child started before stop()');
  const seen = stopping(w.worker, 'worker.stop()');
  await w.clock.until(() => w.child.kills.length > 0 || seen.settled, 'the child to be told to stop', 0);
  if (seen.settled) assertResolved(seen, 'worker.stop()');
  assert.deepEqual(w.child.kills, ['SIGTERM']);
  assert.equal(w.child.stdin.writableEnded, false, 'its standard input stays open');
  opening.resolve({ terminalId: 'term-9' });
  await w.clock.until(() => w.child.answer(1), 'the answer to open', 0);
  assert.deepEqual(w.child.answer(1), { id: 1, ok: true, terminalId: 'term-9' });
  w.child.stdout.write(JSON.stringify({ id: 2, op: 'close', terminalId: 'term-9' }) + '\n');
  await w.clock.until(() => w.child.answer(2), 'the answer to close', 0);
  assert.deepEqual(w.child.answer(2), { id: 2, ok: true });
  assert.deepEqual(calls.at(-1), ['terminal.close', 'term-9']);
  assert.equal(w.child.stdin.writableEnded, false, 'still open');
  assert.equal(seen.settled, false, 'stop() waits for the child');
  w.child.end(0, null);
  await finishTracked(w.clock, seen, 'worker.stop()', 0);
  assert.deepEqual(w.child.kills, ['SIGTERM'], 'no kill was needed');
  await watch(w.clock, 200, () => {
    assert.equal(w.spawned(), 1, 'no other child');
  });
});

test('the worker\'s stop() still kills a child that does not end, after 6 s and not before', { timeout: 30_000 }, async (t) => {
  const w = workerWorld(t, { call: async () => ({}) });
  const seen = stopping(w.worker, 'worker.stop()');
  await w.clock.runDue();
  if (seen.settled) assertResolved(seen, 'worker.stop()');
  assert.deepEqual(w.child.kills, ['SIGTERM']);
  await w.clock.advance(5999);
  assert.deepEqual(w.child.kills, ['SIGTERM'], 'not before 6 s');
  assert.equal(seen.settled, false);
  await w.clock.advance(1);
  assert.deepEqual(w.child.kills, ['SIGTERM', 'SIGKILL']);
  assertResolved(seen, 'worker.stop()');
});

test('the worker and the real mailroom child: stop() during a send has Orca close its terminal, and the child exits by itself', POSIX, async (t) => {
  const w = await childWorld(t);
  fs.writeFileSync(path.join(orcaDir(w.home), 'node-path'), `${process.execPath}\n`);
  const children = [];
  const logs = [];
  let spawnError = null;
  const worker = startWorker({
    home: w.home,
    host: {
      async call(method, params) {
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws-kq', kind: 'folder', path: w.kq.path }] };
        if (method === 'terminal.create') return w.term.openTerminal({ path: w.kq.path, title: params.title, command: params.command });
        if (method === 'terminal.close') return w.term.closeTerminal(params.terminalId);
        throw new Error(`no stand-in for ${method}`);
      },
    },
    // The real child, on the scratch home and with the fake orca, gcloud, and
    // IPC-controlled simulated clock (2027-01-02).
    spawn: (node, args, options) => {
      const isMailroom = args[0]?.endsWith('mailroom.js');
      const spawnArgs = isMailroom ? ['--import', w.preloadUrl, ...args] : args;
      const spawnStdio = isMailroom ? ['pipe', 'pipe', 'pipe', 'ipc'] : options?.stdio;
      const child = spawn(node, spawnArgs, { ...options, stdio: spawnStdio, env: w.env });
      let settled = false;
      child.spawnError = null;
      child.gone = new Promise((resolve) => {
        const finish = (info) => {
          if (settled) return;
          settled = true;
          resolve(info);
        };
        child.once('error', (error) => {
          child.spawnError = error;
          spawnError ??= error;
          finish({ code: null, signal: null, error });
        });
        child.once('close', (code, signal) => finish({ code, signal, error: null }));
      });
      children.push(child);
      return child;
    },
    log: (line) => logs.push(line),
  });
  let stopped = false;
  w.s.onCleanup(async () => {
    const killChildren = async () => {
      for (const child of children) {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      }
      await Promise.all(children.map((child) => child.gone));
    };
    if (!stopped) await killChildren();
    if (children.some((c) => c.spawnError)) {
      try {
        const p = worker.stop();
        if (typeof p?.then === 'function') p.catch(() => {});
      } catch {}
    } else {
      try {
        const p = worker.stop();
        if (typeof p?.then === 'function') await p;
      } catch {}
    }
    await killChildren();
  });
  await lookUntil(t, () => w.sends() === 1 || spawnError, 'the send to run');
  if (spawnError) assert.fail(`mailroom child failed to spawn: ${spawnError.message}`);
  await lookUntil(t, () => w.openAcked() || spawnError, 'the child to read the answer to open');
  if (spawnError) assert.fail(`mailroom child failed to spawn: ${spawnError.message}`);
  const stopSeen = stopping(worker, 'worker.stop()');
  await lookUntil(t, () => stopSeen.settled, 'worker.stop() to finish');
  assertResolved(stopSeen, 'worker.stop()');
  stopped = true;
  assert.deepEqual(w.term.closed, ['term-1'], 'Orca closed the terminal of the send');
  assert.equal(children.length, 1, 'one child in all');
  assertChildEnded(w, logs.join('\n'), { code: children[0].exitCode, signal: children[0].signalCode });
});
