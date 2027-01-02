// Tests of the Antigravity plugin's launchers, lease release and stop:
//   - plugins/antigravity/scripts/run-node.sh (gcloud-dir, node-path under
//         empty PATH without head/tr, absolute-only paths, spaces, CRLF,
//         gcloud-dir node does not hijack selection, set -f / [ -f ]).
//   - plugins/antigravity/sidecars/mailroom/start.sh (empty PATH, spaces,
//         CRLF, no trailing colon, absolute-only node-path and gcloud-dir,
//         ORCA_* off under empty PATH, not-set-up clean wait + SIGTERM exit 0).
//   - plugins/antigravity/scripts/server.js (startAntigravityToolServer
//         releases transient lease at once on stdin EOF, keeps store open until
//         closed, late publish writes nothing, leaseRetryMs cancelled on EOF).
//   - plugins/antigravity/sidecars/mailroom/waker.js & main.js (AbortSignal
//         support in agentapiSender, conversationChecker, wakeDue; async
//         startAntigravityWaker.stop(); startAntigravityMailroom.stop() tells
//         the waker to stop, releases the lease at once, and waits up to 5 s
//         for the in-flight round to settle before closing the store).
//   - plugins/antigravity/scripts/gate.js (parentExecutable calls /bin/ps
//         so it resolves process.ppid even when PATH="").
//
// Requirement:
// openspec/specs/harness-plugins/spec.md ("Antigravity plugin in the desktop
// app only") and docs/design.md ("Each plugin", Antigravity).
//
// Time (2027-01-01): no real time decides a result here (the maintainer's rule
// of 2026-12-28: tests drive time themselves).
// - The tool server, waker and mailroom tests hold Date, setTimeout,
//   setInterval, performance.now and the promise setTimeout of
//   node:timers/promises on a clock that only the test moves
//   (fixtures/held-clock.js), from before any store or lease exists. What a
//   test waits for, it waits for on that clock, up to the time it may take;
//   one that does not come by then is an assertion. That something does not
//   happen is checked after each millisecond of a span (fixtures/held-watch.js).
// - The wake children are real processes, started through Node's own
//   promisified execFile with a deadline that no run reaches (NEVER_MS). They
//   trap SIGTERM and stay alive on their stdin pipe, with no timer of their
//   own, and say on stdout when they are ready. The test sees each signal that
//   the product sends them, so a child that is never killed, or is sent
//   SIGTERM, fails on an assertion right after the stop instead of hanging.
//   The child's exit and close after that kill are explicit events; what the
//   product does after them must follow on the held clock.
// - start.sh runs as a real shell with no deadline. One that logs its "not set
//   up" line where it should run node is killed and fails on an assertion.
//   Where start.sh must wait, the test reads the process list until start.sh
//   shows a live sleep child of its own (it waits), a second stderr line (it
//   spins) or its end, whichever comes first. After its SIGTERM, it ends, or it
//   goes on with its loop: two different live sleep children seen after the
//   signal, which a start.sh that stops on SIGTERM never shows, however late
//   the signal comes. A bound on real time only ends a run that shows none of
//   these, with no result.
// - spawnSync runs (run-node.sh, /usr/bin/env, the gate probe) have the
//   deadline NEVER_MS; one that reaches it gives no result, never a verdict.
//
// Node 26 built-ins only; all scratch files stay under <repo>/.tmp via scratch(t).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { attemptCount, listUnread } from '../../../core/notices.js';
import { scratch, requireProcessList } from '../../core/helpers/procs.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { FORBIDDEN_CLI } from '../../core/helpers/not-set-up.js';
import { befriendOn } from '../../core/helpers/peers.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import {
  scriptsDir, sidecarDir, APP_LS, FAST, TOKENS,
  loadServer, loadWaker, loadMailroom, loadPreToolUse, loadPreInvocation,
  antigravityStore, antigravityStoreFor, makeHome, setIdentity,
  lazyToolInput, preInvocationInput, unreadLine,
  envWithoutOrca, listTree,
} from './helpers.js';

const RUN_NODE = path.join(scriptsDir, 'run-node.sh');
const START_SH = path.join(sidecarDir, 'start.sh');
const GATE_URL = pathToFileURL(path.join(scriptsDir, 'gate.js')).href;
const REAL_NODE = process.execPath;
const REAL_MAJOR = Number(process.versions.node.split('.')[0]);
const NOW = T0 + 5 * MINUTE;
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };
const shQuote = (str) => `'${str.replace(/'/g, `'\\''`)}'`;
const realExecFile = promisify(execFile);
// A deadline that no run of this file reaches: ten times the longest test
// limit, and above the 60 s up to which a clock probe cuts child deadlines.
const NEVER_MS = 10 * 30_000;
// How long startAntigravityMailroom.stop() waits at most for the in-flight
// round before it closes the store (docs/design.md: up to 5 s).
const STOP_CAP_MS = 5000;
// How long the fake Google holds an empty pull, on the test's clock.
const EMPTY_WAIT_MS = 20;
// How often the wakers of these tests look (everyMs, wakeEveryMs).
const WAKE_EVERY_MS = 20;
// Watched after a stop, so that a late wake or pull shows: five wake periods.
const AFTER_STOP_MS = 5 * WAKE_EVERY_MS;

// The real setImmediate, kept before any test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
// This process's monotonic clock; no mock timer or clock probe moves it.
const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    throw err;
  }
}

const noResult = (what) => new Error(`no result: ${what}; this run has no result, neither passed nor failed`);

// spawnSync with a deadline that no run reaches: one that reaches it is a
// stalled run with no result, never a verdict (2027-01-01).
function spawnSafe(command, args, options, what) {
  const r = spawnSync(command, args, { ...options, timeout: NEVER_MS });
  if (r.error?.code === 'ETIMEDOUT') throw noResult(`${what} did not end within ${NEVER_MS} ms`);
  return r;
}

// Looks until look() gives a value, one event-loop turn between looks, and
// gives that value. Which of the things that look() tells apart comes first
// is the result; the bound on real time only ends a run in which none of them
// came, with no result (2027-01-01).
async function lookUntil(look, what, safetyMs = 20_000) {
  const started = monotonicMs();
  for (;;) {
    const value = look();
    if (value) return value;
    if (monotonicMs() - started > safetyMs) throw noResult(`${what} did not show within ${safetyMs} ms of real time`);
    await turn();
  }
}

// The pid of a live sleep child of `pid`, or null, from one read of the process
// list. A zombie (state Z: it ended and is not reaped yet) is not live; ps
// names it `<defunct>` on macOS and `sleep <defunct>` on Linux (2027-01-01).
function sleepChildOf(pid) {
  const r = spawnSafe('/bin/ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'stat=', '-o', 'comm='], { encoding: 'utf8' }, '/bin/ps');
  if (r.error || r.status !== 0) throw noResult(`/bin/ps could not list processes (${r.error?.message ?? `status ${r.status}`})`);
  for (const line of r.stdout.split('\n')) {
    const [own, parent, state = '', ...command] = line.trim().split(/\s+/);
    if (Number(parent) === pid && !state.startsWith('Z') && /(^|\/)sleep$/.test(command.join(' '))) return Number(own);
  }
  return null;
}

const killGroup = (pid) => {
  try { process.kill(-pid, 'SIGKILL'); } catch {}
};

function agyConfigDir(home) {
  const dir = path.join(home, '.heyfleet', 'antigravity');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Fake `node` executable using only POSIX builtins + absolute REAL_NODE so it
// works even when PATH="" and inside folders whose names contain spaces.
function fakeNode(s, folderRel, version, { mark = null, filename = 'node', rawVersionOutput = null } = {}) {
  const dir = path.join(s.dir, folderRel);
  fs.mkdirSync(dir, { recursive: true });
  const versionOut = rawVersionOutput ?? `v${version}`;
  const runBody = mark === null
    ? `echo "fake node ${versionOut} should not have been run" >&2\nexit 97`
    : `FAKE_MARK=${shQuote(mark)} exec ${shQuote(REAL_NODE)} "$@"`;
  const script = `#!/bin/sh
case "$1" in
  -v|--version) echo ${shQuote(versionOut)}; exit 0 ;;
esac
${runBody}
`;
  const file = path.join(dir, filename);
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return { dir, file };
}

// Static code of captureNode: it reads where to write and its exit code from
// capture-config.json beside itself, so no value ever becomes part of code.
const CAPTURE_HELPER = [
  "import fs from 'node:fs';",
  "const config = JSON.parse(fs.readFileSync(new URL('./capture-config.json', import.meta.url), 'utf8'));",
  'fs.writeFileSync(config.captureFile, JSON.stringify({',
  '  argv: process.argv.slice(2),',
  '  path: process.env.PATH ?? null,',
  '  pid: process.pid,',
  '}));',
  'process.exit(config.exitCode);',
  '',
].join('\n');
// A static launcher beside the helper: TEST_REAL_NODE (startEnv) names the
// node to run, ${0%/*} the launcher's own folder; both work under PATH="".
const CAPTURE_LAUNCHER = '#!/bin/sh\nexec "$TEST_REAL_NODE" "${0%/*}/capture-helper.mjs" "$@"\n';

// Fake `node` for start.sh tests: works under PATH="" with spaces in paths,
// records argv and process.env.PATH to a JSON file, and exits with exitCode.
function captureNode(s, folderRel, captureFile, { filename = 'node', exitCode = 0 } = {}) {
  const dir = path.join(s.dir, folderRel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'capture-helper.mjs'), CAPTURE_HELPER);
  fs.writeFileSync(path.join(dir, 'capture-config.json'), JSON.stringify({ captureFile, exitCode }));
  const file = path.join(dir, filename);
  fs.writeFileSync(file, CAPTURE_LAUNCHER);
  fs.chmodSync(file, 0o755);
  return { dir, file };
}

// The environment of a start.sh run: the test's own minus ORCA_*, with the
// node that the capture launchers run.
const startEnv = (extra) => envWithoutOrca({ TEST_REAL_NODE: REAL_NODE, ...extra });

// Runs start.sh to its end, with no deadline. A start.sh that logs its "not
// set up" line went into its wait instead of running node-path: it is then
// killed with its process group (its sleep too), and `waited` says so, so a
// start.sh that waits where it should run node fails on an assertion instead
// of hanging (2027-01-01).
function runStartSh(args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const out = { error: undefined, status: null, signal: null, stdout: '', stderr: '', waited: false };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out.stdout += d; });
    child.stderr.on('data', (d) => {
      out.stderr += d;
      if (!out.waited && /\bnot set up\b/.test(out.stderr)) {
        out.waited = true;
        killGroup(child.pid);
      }
    });
    child.once('error', (error) => {
      out.error = error;
      resolve(out);
    });
    child.once('close', (status, signal) => {
      out.status = status;
      out.signal = signal;
      resolve(out);
    });
  });
}

// Starts start.sh where it must wait and looks until it shows what it does
// first: it waits (exactly one complete stderr line, and a live sleep child of
// its own, so the sleep of its wait was found and runs), it spins (a second
// stderr line), or it ended. `first` holds what it showed. The test kills
// whatever is left when it ends (2027-01-01).
async function startShThatWaits(t, args, { cwd, env }) {
  const child = spawn('/bin/sh', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const run = { child, stderr: '', exit: null, close: null };
  child.stdout.resume();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { run.stderr += d; });
  run.exited = new Promise((resolve) => child.once('exit', (code, signal) => { run.exit = { code, signal }; resolve(run.exit); }));
  run.closed = new Promise((resolve) => child.once('close', (code, signal) => { run.close = { code, signal }; resolve(run.close); }));
  t.after(async () => {
    if (run.close === null) {
      killGroup(child.pid);
      await run.closed;
    }
  });
  const newlines = () => run.stderr.split('\n').length - 1;
  run.first = await lookUntil(() => {
    if (run.exit) return { ended: run.exit };
    if (newlines() > 1) return { spun: true };
    if (newlines() === 1) {
      const sleeper = sleepChildOf(child.pid);
      if (sleeper) return { sleeper };
    }
    return null;
  }, 'start.sh to wait on its sleep, log a second line, or end');
  return run;
}

// Sends SIGTERM to a start.sh seen waiting, and looks until it ended or went on
// with its loop; then waits for its output to close, so that its stderr is
// whole. Going on with its loop means that looks made after the SIGTERM saw two
// different live sleep children. A start.sh that stops on SIGTERM starts at most
// one sleep after the signal came (the one of a round already under way), and
// that holds however much real time passed before the signal was sent; one that
// ignores SIGTERM starts a new sleep each time the one before ends (2027-01-01).
async function sigtermStartSh(run) {
  run.child.kill('SIGTERM');
  let seenAfterSignal = null;
  const after = await lookUntil(() => {
    if (run.exit) return { ended: run.exit };
    const sleeper = sleepChildOf(run.child.pid);
    if (sleeper === null) return null;
    if (seenAfterSignal === null) seenAfterSignal = sleeper;
    else if (sleeper !== seenAfterSignal) return { looped: [seenAfterSignal, sleeper] };
    return null;
  }, 'start.sh to end on SIGTERM or to start a second sleep after it');
  if (after.ended) await run.closed;
  return after;
}

function echoScript(s, folder = 'scripts-elsewhere') {
  const file = path.join(s.dir, folder, 'echo.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `process.stdout.write(JSON.stringify({
  args: process.argv.slice(2),
  major: Number(process.versions.node.split('.')[0]),
  mark: process.env.FAKE_MARK ?? null,
  path: process.env.PATH ?? null,
  pid: process.pid,
}));
`,
  );
  return file;
}

function runAgyLauncher(s, { home, pathEnv, args, cwd, extraEnv = {} }) {
  const runCwd = cwd ?? path.join(s.dir, 'unrelated-cwd');
  fs.mkdirSync(runCwd, { recursive: true });
  const r = spawnSafe('/bin/sh', [RUN_NODE, ...args], {
    cwd: runCwd,
    env: envWithoutOrca({ HOME: home, PATH: pathEnv, ...extraEnv }),
    encoding: 'utf8',
  }, 'run-node.sh');
  assert.equal(r.error, undefined, `spawn /bin/sh run-node.sh: ${r.error?.message}`);
  return r;
}

// ------------------------------------------------------------ wake children

// Static code of the stand-in wake children (CommonJS). Each writes one JSON
// line on stdout, {"ready":true,...} with its pid and argv, once it is set up.
// No value ever becomes part of this code, and no child has a timer of its own.
const READY_LINE = "process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, argv: process.argv.slice(2) }) + '\\n');";
// Traps SIGTERM, then stays alive on its stdin pipe until a signal ends it.
const TRAP_AND_STAY = ["process.on('SIGTERM', () => {});", 'process.stdin.resume();', READY_LINE, ''].join('\n');
// Says it is ready and ends at once with exit 0.
const EXIT_AT_ONCE = [READY_LINE, ''].join('\n');
// Like TRAP_AND_STAY, and first starts a detached descendant (descendant.cjs
// beside it) that holds this child's stdout and stderr open.
const TRAP_AND_SPAWN = [
  "const path = require('node:path');",
  "const { spawn } = require('node:child_process');",
  "process.on('SIGTERM', () => {});",
  'process.stdin.resume();',
  "const grand = spawn(process.execPath, [path.join(__dirname, 'descendant.cjs')], { stdio: ['ignore', 1, 2], detached: true });",
  'grand.unref();',
  READY_LINE,
  '',
].join('\n');
// The descendant: says its pid, then stays alive on a keep-alive that does
// nothing (longer than the 60 s up to which a clock probe cuts timers) until
// the test kills it.
const DESCENDANT = [
  "process.stdout.write(JSON.stringify({ descendant: process.pid }) + '\\n');",
  'setInterval(() => {}, 1 << 30);',
  '',
].join('\n');
// The executable that agentapiSender runs: it execs node (TEST_REAL_NODE, in
// SURROGATE_ENV) on surrogate.cjs beside it, so the child's pid is the one
// that agentapiSender started.
const SURROGATE_EXE = '#!/bin/sh\nexec "$TEST_REAL_NODE" "${0%/*}/surrogate.cjs" "$@"\n';
const SURROGATE_ENV = { ...process.env, TEST_REAL_NODE: REAL_NODE };

function surrogateExe(s, name, code) {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'surrogate.cjs'), code);
  if (code === TRAP_AND_SPAWN) fs.writeFileSync(path.join(dir, 'descendant.cjs'), DESCENDANT);
  const exe = path.join(dir, 'fake-antigravity');
  fs.writeFileSync(exe, SURROGATE_EXE);
  fs.chmodSync(exe, 0o755);
  return exe;
}

const isReady = (lines) => lines.some((l) => l.ready === true);
const isReadyWithDescendant = (lines) => isReady(lines) && lines.some((l) => Number.isInteger(l.descendant));

// An execFile for agentapiSender's default run, promisify(execFile). Its
// promisify.custom starts the real child through Node's promisified execFile,
// so the default run is the real one, and keeps for each child: the call, the
// signals that kill() sent it, the JSON lines it wrote on stdout, `ready`
// (resolves { ok: true } once readyWhen holds for those lines, or { ok: false }
// if it ended first), and its exit and close. `started` resolves with the
// first child's record. Every child still running, and every pid added to
// `extraPids`, is killed with SIGKILL when the test ends.
function childRecorder(t, { readyWhen = isReady } = {}) {
  const runs = [];
  const extraPids = new Set();
  const first = deferred();
  const standIn = () => {
    throw new Error('the default run must be the promisified execFile');
  };
  standIn[promisify.custom] = (file, args, options) => {
    const pending = realExecFile(file, args, options);
    const { child } = pending;
    const run = { file, args, options, child, pid: child.pid, kills: [], lines: [], exit: null, close: null, error: null };
    const ready = deferred();
    run.ready = ready.promise;
    const kill = child.kill.bind(child);
    child.kill = (signal) => {
      run.kills.push(signal);
      return kill(signal);
    };
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        try {
          run.lines.push(JSON.parse(line));
        } catch {
          run.lines.push({ text: line });
        }
      }
      if (readyWhen(run.lines)) ready.resolve({ ok: true });
    });
    child.once('error', (error) => {
      run.error = error;
      ready.resolve({ ok: false, error });
    });
    run.exited = new Promise((resolve) => child.once('exit', (code, signal) => {
      run.exit = { code, signal };
      ready.resolve({ ok: false, exit: run.exit });
      resolve(run.exit);
    }));
    run.closed = new Promise((resolve) => child.once('close', (code, signal) => {
      run.close = { code, signal };
      resolve(run.close);
    }));
    runs.push(run);
    first.resolve(run);
    return pending;
  };
  t.after(async () => {
    for (const pid of extraPids) {
      if (isAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    for (const run of runs) {
      if (run.exit === null && run.error === null) {
        run.child.kill('SIGKILL');
        await run.exited;
      }
    }
  });
  return { runs, extraPids, started: first.promise, execFile: standIn };
}

// The JSON line in which a stand-in child said it was ready.
const readyLine = (run) => run.lines.find((l) => l.ready === true);

// Passes every call on to send and keeps what it answered, in order.
function keepAnswers(send) {
  const answers = [];
  const sendMessage = async (...args) => {
    const answer = await send(...args);
    answers.push(answer);
    return answer;
  };
  return { answers, sendMessage };
}

// Notes, in a then-callback of `promise`, that it settled, whether `pid` was
// still alive at that moment, and whether the child of `run` had closed.
function settleWatch(promise, pid, run) {
  const seen = { settled: false, aliveAtSettle: null, closedAtSettle: null };
  const mark = () => {
    seen.settled = true;
    if (pid !== undefined) seen.aliveAtSettle = isAlive(pid);
    if (run !== undefined) seen.closedAtSettle = run.close !== null;
  };
  Promise.resolve(promise).then(mark, mark);
  return seen;
}

// Lets only promise jobs run, no timer and no I/O: a child's exit or close
// cannot come in between, so what settles here settled without it.
async function drainJobs(rounds = 200) {
  for (let i = 0; i < rounds; i += 1) await null;
}

// Moves the held clock by ms and lets only promise jobs run after each
// millisecond (drainJobs): what the clock lets finish in that span finishes,
// and still no I/O comes in between.
async function advanceWithoutIo(t, ms) {
  for (let i = 0; i < ms; i += 1) {
    t.mock.timers.tick(1);
    await drainJobs();
  }
}

// ------------------------------------------------------------ store readers

const leaseRow = (store) => store.db.prepare('SELECT holder, generation, heartbeat FROM lease WHERE one = 1').get();
const leaseHolder = (store) => leaseRow(store)?.holder ?? null;
const noticeState = (store, id) => store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;
const claimedIds = (store, chat) =>
  store.db
    .prepare('SELECT message_id FROM announced WHERE chat_id = ? ORDER BY message_id')
    .all(chat)
    .map((r) => r.message_id);
const pendingNoticeOutbox = (store) =>
  store.db
    .prepare(`SELECT request_id, payload, status, result FROM outbox WHERE kind = 'notice' AND status = 'pending' ORDER BY seq`)
    .all();

function pausedNoticePublish(basePubsub) {
  const started = deferred();
  const gate = deferred();
  let entered = false;
  return {
    started: started.promise,
    release: () => gate.resolve(),
    pubsub: {
      ...basePubsub,
      async publish(topic, messages, opts) {
        if (topic === 'messages' && messages.some((m) => m?.attributes?.k === 'notice')) {
          if (!entered) {
            entered = true;
            started.resolve();
          }
          await gate.promise;
        }
        return basePubsub.publish(topic, messages, opts);
      },
    },
  };
}

function assertOneUncertainLogLine(lines, { bot, chat, secrets }) {
  assert.equal(lines.length, 1, `exactly one log line: ${JSON.stringify(lines)}`);
  const line = lines[0];
  assert.ok(!line.trim().includes('\n'), `single log line: ${JSON.stringify(line)}`);
  assert.ok(line.includes(bot), `log line names bot ${bot}: ${JSON.stringify(line)}`);
  assert.ok(line.includes(chat), `log line names chat ${chat}: ${JSON.stringify(line)}`);
  for (const secret of secrets) {
    assert.ok(!line.includes(secret), `log line must not leak notice body: ${JSON.stringify(line)}`);
  }
  assert.doesNotMatch(
    line,
    /\b(not sent|failed to send|definite failure)\b/i,
    `log line must not report a definite send failure: ${JSON.stringify(line)}`,
  );
}

// ============================================================ Antigravity run-node.sh

test('run-node.sh reads node-path and prepends gcloud-dir under empty and non-empty PATH, with spaces, CRLF, ignored 2nd line, and no trailing colon', posixOnly, (t) => {
  assert.ok(REAL_MAJOR >= 26, `set-up: Node >= 26 (got ${process.version})`);
  const s = scratch(t, 'issue148-runnode-gcloud-');
  const home = path.join(s.dir, 'home');
  const recorded = fakeNode(s, 'My Node SDK/bin', '26.4.0', { mark: 'recorded-space', filename: 'custom-node' });
  const gcloudDir = path.join(s.dir, 'Google Cloud SDK', 'bin dir');
  fs.mkdirSync(gcloudDir, { recursive: true });
  const script = echoScript(s, 'Folder With Spaces');

  const cfg = agyConfigDir(home);
  // CRLF + ignored second line; proves reading works without head/tr under PATH="".
  fs.writeFileSync(path.join(cfg, 'node-path'), `${recorded.file}\r\n/ignored/node\r\n`);
  fs.writeFileSync(path.join(cfg, 'gcloud-dir'), `${gcloudDir}\r\n/ignored/gcloud\r\n`);

  // 1) Empty PATH="" -> works with no head/tr, sets PATH=<gcloud-dir> with NO trailing colon.
  const rEmpty = runAgyLauncher(s, { home, pathEnv: '', args: [script, 'arg 1'] });
  assert.equal(rEmpty.status, 0, `empty PATH exit 0; stderr: ${rEmpty.stderr}`);
  const outEmpty = JSON.parse(rEmpty.stdout);
  assert.equal(outEmpty.mark, 'recorded-space', 'selected recorded node-path under PATH=""');
  assert.equal(outEmpty.path, gcloudDir, 'PATH equals gcloud-dir with no trailing colon when PATH=""');
  assert.deepEqual(outEmpty.args, ['arg 1']);

  // 2) Non-empty PATH -> prepends <gcloud-dir>:<PATH>.
  const basePath = `${path.dirname(REAL_NODE)}:/usr/bin:/bin`;
  const rNonEmpty = runAgyLauncher(s, { home, pathEnv: basePath, args: [script] });
  assert.equal(rNonEmpty.status, 0, `non-empty PATH exit 0; stderr: ${rNonEmpty.stderr}`);
  const outNonEmpty = JSON.parse(rNonEmpty.stdout);
  assert.equal(outNonEmpty.mark, 'recorded-space');
  assert.equal(outNonEmpty.path, `${gcloudDir}:${basePath}`, 'gcloud-dir prepended to non-empty PATH');

  // 3) Without trailing newline on node-path and gcloud-dir under PATH="".
  fs.writeFileSync(path.join(cfg, 'node-path'), recorded.file);
  fs.writeFileSync(path.join(cfg, 'gcloud-dir'), gcloudDir);
  const rNoNl = runAgyLauncher(s, { home, pathEnv: '', args: [script] });
  assert.equal(rNoNl.status, 0, `no trailing newline exit 0; stderr: ${rNoNl.stderr}`);
  const outNoNl = JSON.parse(rNoNl.stdout);
  assert.equal(outNoNl.mark, 'recorded-space');
  assert.equal(outNoNl.path, gcloudDir);
});

test('run-node.sh leaves PATH unchanged when gcloud-dir is missing, empty, CRLF-only, relative (even matching cwd), nonexistent, or a regular file', posixOnly, (t) => {
  const s = scratch(t, 'issue148-runnode-badgcloud-');
  const cwdWithSdk = path.join(s.dir, 'cwd-with-sdk');
  const cwdWithoutSdk = path.join(s.dir, 'cwd-without-sdk');
  fs.mkdirSync(path.join(cwdWithSdk, 'SDK bin'), { recursive: true });
  fs.mkdirSync(path.join(cwdWithSdk, 'sdk-dot'), { recursive: true });
  fs.mkdirSync(cwdWithoutSdk, { recursive: true });

  const regularFile = path.join(s.dir, 'plain-file');
  fs.writeFileSync(regularFile, 'not a dir\n');
  const script = echoScript(s);
  const basePath = `${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const badCases = [
    ['missing file', null],
    ['empty file', ''],
    ['CRLF only', '\r\n'],
    ['relative with space', 'SDK bin\n'],
    ['relative ./sdk-dot', './sdk-dot\n'],
    ['nonexistent absolute dir', `${path.join(s.dir, 'does-not-exist')}\n`],
    ['regular file', `${regularFile}\n`],
  ];

  for (const [label, content] of badCases) {
    const home = path.join(s.dir, `home-${label.replace(/\W+/g, '-')}`);
    const cfg = agyConfigDir(home);
    fs.writeFileSync(path.join(cfg, 'node-path'), `${REAL_NODE}\n`);
    if (content !== null) fs.writeFileSync(path.join(cfg, 'gcloud-dir'), content);

    for (const [cwdLabel, cwd] of [['matching cwd', cwdWithSdk], ['unrelated cwd', cwdWithoutSdk]]) {
      const r = runAgyLauncher(s, { home, cwd, pathEnv: basePath, args: [script] });
      assert.equal(r.status, 0, `${label} (${cwdLabel}): stderr=${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).path, basePath, `${label} (${cwdLabel}): PATH unchanged`);

      const rEmpty = runAgyLauncher(s, { home, cwd, pathEnv: '', args: [script] });
      assert.equal(rEmpty.status, 0, `${label} empty PATH (${cwdLabel}): stderr=${rEmpty.stderr}`);
      assert.equal(JSON.parse(rEmpty.stdout).path, '', `${label} empty PATH (${cwdLabel}): PATH stays ""`);
    }
  }

  // Positive contrast: absolute path to the exact same `SDK bin` folder IS prepended in both cwds.
  const homeAbs = path.join(s.dir, 'home-abs-sdk');
  const cfgAbs = agyConfigDir(homeAbs);
  const absSdk = path.join(cwdWithSdk, 'SDK bin');
  fs.writeFileSync(path.join(cfgAbs, 'node-path'), `${REAL_NODE}\n`);
  fs.writeFileSync(path.join(cfgAbs, 'gcloud-dir'), `${absSdk}\n`);
  for (const cwd of [cwdWithSdk, cwdWithoutSdk]) {
    const r = runAgyLauncher(s, { home: homeAbs, cwd, pathEnv: basePath, args: [script] });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).path, `${absSdk}:${basePath}`, 'absolute SDK bin prepended');
  }
});

test('run-node.sh ignores relative, missing, empty, CRLF-only, directory, non-executable, non-numeric, or <26 node-path entries and falls through to PATH', posixOnly, (t) => {
  const s = scratch(t, 'issue148-runnode-badnode-');
  const cwdWithNode = path.join(s.dir, 'cwd-with-node');
  fs.mkdirSync(cwdWithNode, { recursive: true });

  const relBin = fakeNode(s, path.join('cwd-with-node', 'bin'), '26.5.0', { mark: 'rel-bin' });
  const relSpace = fakeNode(s, path.join('cwd-with-node', 'SDK bin'), '26.5.0', { mark: 'rel-space' });
  const fallback = fakeNode(s, 'path-fallback', '26.2.0', { mark: 'path-fallback' });
  const old25 = fakeNode(s, 'old-25', '25.9.9');
  const nonNum = fakeNode(s, 'non-num', '0', { rawVersionOutput: 'garbage' });

  const existingDir = path.join(s.dir, 'some-dir');
  fs.mkdirSync(existingDir, { recursive: true });
  const nonExec = path.join(s.dir, 'non-exec-node');
  fs.writeFileSync(nonExec, '#!/bin/sh\necho v26.9.0\nexit 97\n');
  fs.chmodSync(nonExec, 0o644);

  const script = echoScript(s);
  const basePath = `${fallback.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const badCases = [
    ['empty', ''],
    ['CRLF only', '\r\n'],
    ['missing absolute', `${path.join(s.dir, 'nope', 'node')}\n`],
    ['relative ./bin/node', './bin/node\n'],
    ['relative bin/node', 'bin/node\n'],
    ['relative with space', 'SDK bin/node\n'],
    ['directory', `${existingDir}\n`],
    ['non-executable', `${nonExec}\n`],
    ['non-numeric version', `${nonNum.file}\n`],
    ['version 25', `${old25.file}\n`],
  ];

  for (const [label, content] of badCases) {
    const home = path.join(s.dir, `home-${label.replace(/\W+/g, '-')}`);
    fs.writeFileSync(path.join(agyConfigDir(home), 'node-path'), content);
    const r = runAgyLauncher(s, { home, cwd: cwdWithNode, pathEnv: basePath, args: [script] });
    assert.equal(r.status, 0, `${label}: stderr=${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).mark, 'path-fallback', `${label}: fell through to PATH`);
  }

  // Positive contrast: absolute paths to those same binaries win over PATH.
  for (const [absFile, expectedMark] of [[relBin.file, 'rel-bin'], [relSpace.file, 'rel-space']]) {
    const home = path.join(s.dir, `home-abs-${expectedMark}`);
    fs.writeFileSync(path.join(agyConfigDir(home), 'node-path'), `${absFile}\n`);
    const r = runAgyLauncher(s, { home, cwd: cwdWithNode, pathEnv: basePath, args: [script] });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).mark, expectedMark, `absolute ${expectedMark} wins over PATH`);
  }
});

test('a node binary inside gcloud-dir does not hijack Node selection in run-node.sh', posixOnly, (t) => {
  const s = scratch(t, 'issue148-runnode-hijack-');
  const decoy = fakeNode(s, 'gcloud-with-node', '28.0.0', { mark: null });
  const recorded = fakeNode(s, 'recorded-26', '26.1.0', { mark: 'recorded' });
  const pathNode = fakeNode(s, 'path-26', '26.0.0', { mark: 'from-path' });
  const script = echoScript(s);
  const basePath = `${pathNode.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  // With node-path set: decoy inside gcloud-dir must not override node-path.
  const home1 = path.join(s.dir, 'home-1');
  const cfg1 = agyConfigDir(home1);
  fs.writeFileSync(path.join(cfg1, 'node-path'), `${recorded.file}\n`);
  fs.writeFileSync(path.join(cfg1, 'gcloud-dir'), `${decoy.dir}\n`);
  const r1 = runAgyLauncher(s, { home: home1, pathEnv: basePath, args: [script] });
  assert.equal(r1.status, 0, `with node-path: stderr=${r1.stderr}`);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.mark, 'recorded', 'node-path wins over decoy in gcloud-dir');
  assert.equal(out1.path, `${decoy.dir}:${basePath}`, 'gcloud-dir still prepended to launched PATH');

  // Without node-path: PATH node wins over decoy inside gcloud-dir.
  const home2 = path.join(s.dir, 'home-2');
  const cfg2 = agyConfigDir(home2);
  fs.writeFileSync(path.join(cfg2, 'gcloud-dir'), `${decoy.dir}\n`);
  const r2 = runAgyLauncher(s, { home: home2, pathEnv: basePath, args: [script] });
  assert.equal(r2.status, 0, `without node-path: stderr=${r2.stderr}`);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.mark, 'from-path', 'PATH wins over decoy in gcloud-dir');
  assert.equal(out2.path, `${decoy.dir}:${basePath}`, 'gcloud-dir still prepended to launched PATH');
});

test('run-node.sh does not expand PATH globs (*) and skips a directory named node', posixOnly, (t) => {
  const s = scratch(t, 'issue148-runnode-glob-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });

  // Decoy Node 28 matched by `<glob-root>/*` and `<glob-root>/d?c`.
  fakeNode(s, path.join('glob-root', 'dec'), '28.0.0', { mark: null });
  const dirNode = path.join(s.dir, 'dir-named-node');
  fs.mkdirSync(path.join(dirNode, 'node'), { recursive: true });
  fs.chmodSync(path.join(dirNode, 'node'), 0o755);

  const good = fakeNode(s, 'good-26', '26.2.0', { mark: 'safe-node' });
  const script = echoScript(s);
  const globRoot = path.join(s.dir, 'glob-root');
  const pathEnv = `${globRoot}/*:${globRoot}/d?c:${dirNode}:${good.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const r = runAgyLauncher(s, { home, pathEnv, args: [script] });
  assert.equal(r.status, 0, `must not run glob decoy or fail on dir named node; stderr=${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).mark, 'safe-node');
});

// ============================================================ Antigravity sidecar start.sh

test('start.sh under empty PATH="" reads node-path and gcloud-dir (spaces, CRLF, no head/tr) and sets PATH=<gcloud-dir> with no trailing colon', posixOnly, async (t) => {
  const s = scratch(t, 'issue148-startsh-empty-');
  const home = path.join(s.dir, 'home');
  const cfg = agyConfigDir(home);
  const captureFile = path.join(s.dir, 'captured.json');

  const fake = captureNode(s, 'My Node Bin', captureFile, { filename: 'my-node' });
  const gcloudDir = path.join(s.dir, 'Google Cloud SDK', 'bin folder');
  fs.mkdirSync(gcloudDir, { recursive: true });

  fs.writeFileSync(path.join(cfg, 'node-path'), `${fake.file}\r\n/ignored/node\r\n`);
  fs.writeFileSync(path.join(cfg, 'gcloud-dir'), `${gcloudDir}\r\n/ignored/gcloud\r\n`);

  // 1) Empty PATH=""
  const rEmpty = await runStartSh(['./start.sh'], { cwd: sidecarDir, env: startEnv({ HOME: home, PATH: '' }) });
  assert.equal(rEmpty.error, undefined, rEmpty.error?.message);
  assert.equal(rEmpty.waited, false, `empty PATH: start.sh waited instead of running node-path; stderr: ${rEmpty.stderr}`);
  assert.equal(rEmpty.status, 0, `empty PATH exit 0; stderr: ${rEmpty.stderr}`);
  assert.ok(fs.existsSync(captureFile), 'recorded node-path executed under empty PATH=""');
  const capEmpty = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.match(capEmpty.argv[0] ?? '', /main\.js$/, `passes main.js: ${JSON.stringify(capEmpty.argv)}`);
  assert.equal(capEmpty.path, gcloudDir, 'PATH equals gcloud-dir with NO trailing colon');

  // 2) Non-empty PATH
  fs.rmSync(captureFile);
  const rNonEmpty = await runStartSh(['./start.sh'], { cwd: sidecarDir, env: startEnv({ HOME: home, PATH: '/usr/bin:/bin' }) });
  assert.equal(rNonEmpty.waited, false, `non-empty PATH: start.sh waited instead of running node-path; stderr: ${rNonEmpty.stderr}`);
  assert.equal(rNonEmpty.status, 0, `non-empty PATH exit 0; stderr: ${rNonEmpty.stderr}`);
  const capNonEmpty = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.equal(capNonEmpty.path, `${gcloudDir}:/usr/bin:/bin`, 'gcloud-dir prepended to non-empty PATH');

  // 3) No trailing newline in either file under PATH=""
  fs.rmSync(captureFile);
  fs.writeFileSync(path.join(cfg, 'node-path'), fake.file);
  fs.writeFileSync(path.join(cfg, 'gcloud-dir'), gcloudDir);
  const rNoNl = await runStartSh(['./start.sh'], { cwd: sidecarDir, env: startEnv({ HOME: home, PATH: '' }) });
  assert.equal(rNoNl.waited, false, `no trailing newline: start.sh waited instead of running node-path; stderr: ${rNoNl.stderr}`);
  assert.equal(rNoNl.status, 0, `no trailing newline exit 0; stderr: ${rNoNl.stderr}`);
  assert.equal(JSON.parse(fs.readFileSync(captureFile, 'utf8')).path, gcloudDir);
});

test('start.sh leaves PATH unchanged when gcloud-dir is missing, empty, CRLF-only, relative (even matching cwd), nonexistent, or a regular file', posixOnly, async (t) => {
  const s = scratch(t, 'issue148-startsh-badgcloud-');
  const cwdWithSdk = path.join(s.dir, 'cwd-with-sdk');
  fs.mkdirSync(path.join(cwdWithSdk, 'SDK bin'), { recursive: true });
  fs.mkdirSync(path.join(cwdWithSdk, 'sdk-dot'), { recursive: true });
  const regularFile = path.join(s.dir, 'plain-file');
  fs.writeFileSync(regularFile, 'plain\n');

  const cases = [
    ['missing', null],
    ['empty', ''],
    ['CRLF only', '\r\n'],
    ['relative with space', 'SDK bin\n'],
    ['relative ./sdk-dot', './sdk-dot\n'],
    ['nonexistent absolute dir', `${path.join(s.dir, 'no-such-dir')}\n`],
    ['regular file', `${regularFile}\n`],
  ];

  for (const [label, content] of cases) {
    const home = path.join(s.dir, `home-${label.replace(/\W+/g, '-')}`);
    const cfg = agyConfigDir(home);
    const capFile = path.join(s.dir, `cap-${label.replace(/\W+/g, '-')}.json`);
    const fake = captureNode(s, `node-${label.replace(/\W+/g, '-')}`, capFile);
    fs.writeFileSync(path.join(cfg, 'node-path'), `${fake.file}\n`);
    if (content !== null) fs.writeFileSync(path.join(cfg, 'gcloud-dir'), content);

    for (const basePath of ['', '/usr/bin:/bin']) {
      if (fs.existsSync(capFile)) fs.rmSync(capFile);
      const r = await runStartSh([START_SH], { cwd: cwdWithSdk, env: startEnv({ HOME: home, PATH: basePath }) });
      assert.equal(r.error, undefined, r.error?.message);
      assert.equal(r.waited, false, `${label} (PATH=${JSON.stringify(basePath)}): start.sh waited instead of running node-path; stderr=${r.stderr}`);
      assert.equal(r.status, 0, `${label} (PATH=${JSON.stringify(basePath)}): stderr=${r.stderr}`);
      assert.equal(
        JSON.parse(fs.readFileSync(capFile, 'utf8')).path,
        basePath,
        `${label} (PATH=${JSON.stringify(basePath)}): PATH unchanged`,
      );
    }
  }
});

// What shows that start.sh waits, independent of how long the test looked:
// start.sh has a live sleep child of its own (it reached its `/bin/sleep 5 &`
// and `wait`, so it did not exec node and its sleep was found), it wrote
// exactly one complete stderr line by then and no second one, and it had not
// ended. SIGTERM then ends it with exit 0 before it starts another sleep. The
// whole stderr of the run, read to its end, is that one line, and the relative
// node-path never ran in the whole life of the run (2027-01-01).
test('start.sh ignores relative node-path (even matching cwd) and waits cleanly until SIGTERM; absolute path contrast executes immediately', posixOnly, async (t) => {
  requireProcessList({ tool: 'ps', pids: [process.pid] });
  const s = scratch(t, 'issue148-startsh-relnode-');
  const cwdWithNode = path.join(s.dir, 'cwd-with-node');
  fs.mkdirSync(cwdWithNode, { recursive: true });
  const marker = path.join(s.dir, 'rel-node-ran.json');
  const relNode = captureNode(s, path.join('cwd-with-node', 'bin'), marker, { filename: 'node', exitCode: 97 });

  const homeRel = path.join(s.dir, 'home-rel');
  fs.writeFileSync(path.join(agyConfigDir(homeRel), 'node-path'), './bin/node\n');

  for (const pathEnv of ['/usr/bin:/bin', '']) {
    const what = `PATH=${JSON.stringify(pathEnv)}`;
    const run = await startShThatWaits(t, [START_SH], { cwd: cwdWithNode, env: startEnv({ HOME: homeRel, PATH: pathEnv }) });
    assert.equal(run.first.ended, undefined, `waits cleanly instead of running relative node-path (${what}): ended ${JSON.stringify(run.first.ended)}; stderr: ${run.stderr}`);
    assert.equal(run.first.spun, undefined, `one log line for ignored relative node-path, not more (${what}): ${JSON.stringify(run.stderr)}`);
    assert.ok(Number.isInteger(run.first.sleeper), `waits on a sleep of its own (${what})`);
    assert.equal(fs.existsSync(marker), false, `relative node-path must NOT be executed (${what})`);

    const after = await sigtermStartSh(run);
    assert.equal(after.looped, undefined, `start.sh ends on SIGTERM instead of going on with its wait (${what})`);
    assert.equal(after.ended.signal, null, `clean SIGTERM handling (got signal ${after.ended.signal})`);
    assert.equal(after.ended.code, 0, `exit 0 on SIGTERM; stderr: ${run.stderr}`);
    assert.equal(fs.existsSync(marker), false, `relative node-path never ran in the whole run (${what})`);
    assert.equal(run.stderr.split('\n').filter(Boolean).length, 1, `one log line in the whole run (${what}): ${JSON.stringify(run.stderr)}`);
  }

  // Positive contrast: the same executable written as an absolute path runs immediately under PATH="".
  const okCapture = path.join(s.dir, 'abs-node-ran.json');
  const absNode = captureNode(s, path.join('cwd-with-node', 'abs-bin'), okCapture, { filename: 'node', exitCode: 0 });
  const homeAbs = path.join(s.dir, 'home-abs');
  fs.writeFileSync(path.join(agyConfigDir(homeAbs), 'node-path'), `${absNode.file}\n`);
  const rAbs = await runStartSh([START_SH], { cwd: cwdWithNode, env: startEnv({ HOME: homeAbs, PATH: '' }) });
  assert.equal(rAbs.waited, false, `absolute node-path contrast: start.sh waited; stderr=${rAbs.stderr}`);
  assert.equal(rAbs.status, 0, `absolute node-path contrast: stderr=${rAbs.stderr}`);
  assert.ok(fs.existsSync(okCapture), 'absolute node-path ran immediately');
  assert.notEqual(relNode.file, absNode.file);
});

test('start.sh exits 0 immediately without running node-path or touching ~/.heyfleet when any ORCA_* var (including empty ORCA_X="" and non-shell names ORCA_A-B=1, ORCA_A.B=1) is set under empty PATH=""', posixOnly, async (t) => {
  const s = scratch(t, 'issue148-startsh-orca-empty-');
  const home = path.join(s.dir, 'home');
  const ranMarker = path.join(s.dir, 'node-ran.json');
  const fake = captureNode(s, 'node-bin', ranMarker, { exitCode: 0 });
  fs.writeFileSync(path.join(agyConfigDir(home), 'node-path'), `${fake.file}\n`);

  for (const [label, orcaEnv, nonShellName] of [
    ['ORCA_PANE_KEY', { ORCA_PANE_KEY: 'pane-1' }, false],
    ['empty ORCA_X=""', { ORCA_X: '' }, false],
    ['non-shell-identifier ORCA_A-B=1', { 'ORCA_A-B': '1' }, true],
    ['non-shell-identifier ORCA_A.B=1', { 'ORCA_A.B': '1' }, true],
  ]) {
    await t.test(label, async (st) => {
      if (nonShellName) {
        const [[name, value]] = Object.entries(orcaEnv);
        const probe = spawnSafe('/bin/sh', ['-c', '/usr/bin/env'], {
          env: envWithoutOrca({ PATH: '', [name]: value }),
          encoding: 'utf8',
        }, '/bin/sh -c /usr/bin/env');
        assert.equal(probe.error, undefined, probe.error?.message);
        assert.equal(probe.status, 0, `/bin/sh -c /usr/bin/env probe for ${name}=${value} exited ${probe.status}: ${probe.stderr}`);
        const passedThrough = probe.stdout.split('\n').includes(`${name}=${value}`);
        if (!passedThrough) {
          const reason = `/bin/sh dropped non-shell-identifier ${name}=${value} before starting /usr/bin/env`;
          st.diagnostic(reason);
          st.skip(reason);
          return;
        }
      }

      if (fs.existsSync(ranMarker)) fs.rmSync(ranMarker);
      const r = await runStartSh(['./start.sh'], { cwd: sidecarDir, env: startEnv({ HOME: home, PATH: '', ...orcaEnv }) });
      assert.equal(r.error, undefined, r.error?.message);
      assert.equal(r.waited, false, `${label} under PATH="": start.sh went on to wait; stderr: ${r.stderr}`);
      assert.equal(r.status, 0, `${label} under PATH="": exit 0; stderr: ${r.stderr}`);
      assert.equal(r.stderr, '', `${label} under PATH="": no stderr errors`);
      assert.equal(fs.existsSync(ranMarker), false, `${label}: node-path was not executed`);

      const emptyHome = path.join(s.dir, `empty-home-${label.replace(/\W+/g, '-')}`);
      fs.mkdirSync(emptyHome, { recursive: true });
      const rEmpty = await runStartSh(['./start.sh'], { cwd: sidecarDir, env: startEnv({ HOME: emptyHome, PATH: '', ...orcaEnv }) });
      assert.equal(rEmpty.error, undefined, rEmpty.error?.message);
      assert.equal(rEmpty.waited, false, `${label} empty home under PATH="": start.sh went on to wait; stderr: ${rEmpty.stderr}`);
      assert.equal(rEmpty.status, 0, `${label} empty home under PATH="": exit 0; stderr: ${rEmpty.stderr}`);
      assert.equal(rEmpty.stderr, '', `${label} empty home under PATH="": no stderr errors`);
      assert.deepEqual(listTree(emptyHome), [], `${label}: did not touch or create ~/.heyfleet`);
    });
  }

  // Positive contrast: without any ORCA_* var under PATH="", start.sh runs node-path.
  if (fs.existsSync(ranMarker)) fs.rmSync(ranMarker);
  const rContrast = await runStartSh(['./start.sh'], { cwd: sidecarDir, env: startEnv({ HOME: home, PATH: '' }) });
  assert.equal(rContrast.error, undefined, rContrast.error?.message);
  assert.equal(rContrast.waited, false, `no ORCA_* contrast under PATH="": start.sh waited; stderr: ${rContrast.stderr}`);
  assert.equal(rContrast.status, 0, `no ORCA_* contrast under PATH="": exit 0; stderr: ${rContrast.stderr}`);
  assert.equal(fs.existsSync(ranMarker), true, 'without any ORCA_* var under PATH="", node-path ran');
});

// What shows "stays alive without spinning": see the note above the
// relative node-path test. Under PATH="" the live sleep child also shows that
// start.sh found its sleep by an absolute path.
test('start.sh when not set up under empty PATH="" logs 1 line, stays alive without spinning, and exits 0 on SIGTERM', posixOnly, async (t) => {
  requireProcessList({ tool: 'ps', pids: [process.pid] });
  const s = scratch(t, 'issue148-startsh-nosetup-empty-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });

  const run = await startShThatWaits(t, ['./start.sh'], { cwd: sidecarDir, env: startEnv({ HOME: home, PATH: '' }) });
  assert.equal(run.first.ended, undefined, `still alive (not exiting in a restart loop): ended ${JSON.stringify(run.first.ended)}; stderr: ${run.stderr}`);
  assert.equal(run.first.spun, undefined, `exactly 1 stderr line (no spinning/not-found spam): ${JSON.stringify(run.stderr)}`);
  assert.ok(Number.isInteger(run.first.sleeper), 'waits on a sleep of its own, found under PATH=""');
  const lines = run.stderr.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `exactly 1 stderr line (no spinning/not-found spam): ${JSON.stringify(lines)}`);
  assert.ok(lines[0].startsWith('heyfleet antigravity sidecar: '), lines[0]);
  assert.match(lines[0], /\bnot set up\b/i, lines[0]);
  assert.doesNotMatch(lines[0], /not found/i, `stderr line is setup notice, not command-not-found: ${lines[0]}`);
  assert.doesNotMatch(lines[0], FORBIDDEN_CLI, `start.sh not-set-up log must not order a CLI command: ${lines[0]}`);
  assert.deepEqual(listTree(home), [], 'nothing created under home');

  const after = await sigtermStartSh(run);
  assert.equal(after.looped, undefined, 'start.sh ends on SIGTERM instead of going on with its wait');
  assert.equal(after.ended.signal, null, `clean SIGTERM exit (got signal ${after.ended.signal})`);
  assert.equal(after.ended.code, 0, `exit 0 on SIGTERM; stderr: ${run.stderr}`);
  assert.deepEqual(run.stderr.trim().split('\n').filter(Boolean), lines, 'that 1 stderr line is all start.sh wrote in its whole run');
  assert.deepEqual(listTree(home), [], 'nothing created under home in the whole run');
});

// ============================================================ Tool server lease release on stdin EOF

const SERVER_POLL_MS = 20;

test('startAntigravityToolServer releases transient lease AT ONCE on stdin EOF during slow send, keeps store open until closed, and late publish writes nothing', { timeout: 30_000 }, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const { ticketFor } = await loadPreToolUse();

  const s = scratch(t, 'issue148-srv-eof-');
  const clock = heldClock(t, NOW);
  const agy = makeHome(s, 'agy', 'antigravity', { machine: 'mac-a', account: 'a-msg@example.com' });
  const peer = makeHome(s, 'peer', 'claude-code', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  google.addSubscription(`inbox-${peer.id}`);
  google.addSubscription(`dir-${peer.id}`);

  const store = openStore(path.join(agy.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const now = Date.now() - MINUTE;
  befriendOn(store, agy.identity, peer.identity, {
    now,
    cardOpts: { now, address: peer.address, account: peer.account },
  });
  setIdentity(store, 'conv-kq', 'kq');

  const SUBMIT_MS = 2500;
  const paused = pausedNoticePublish(google.client('agy-tool'));
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await clock.finish(startAntigravityToolServer({
    home: agy.home,
    env: {},
    parentExecutable: APP_LS,
    input,
    output,
    pubsub: paused.pubsub,
    tokens: TOKENS,
    certs,
    submitTimeoutMs: SUBMIT_MS,
    pollMs: SERVER_POLL_MS,
    takeoverMs: 600_000, // huge so release can ONLY come from stdin EOF
    renewMs: 50,
    leaseRetryMs: 20,
  }), 'tool server to start', 0);

  const closed = settleWatch(server.closed);
  let sendPromise;

  try {
    assert.equal(server.on, true);
    await clock.finish(client.initialize(), 'initialize', 0);

    const decision = JSON.parse(
      ticketFor({
        input: lazyToolInput({
          conversationId: 'conv-kq',
          toolName: 'send',
          args: { to: `${peer.address}/alpha`, body: 'slow send during EOF' },
        }),
        env: {},
        home: agy.home,
      }),
    );
    const queuedAt = Date.now();
    sendPromise = client.call('send', decision.overwrite.Arguments);
    const sent = settleWatch(sendPromise);

    await clock.until(() => pendingNoticeOutbox(store).length === 1, 'pending outbox row', 0);
    await clock.finish(paused.started, 'slow notice publish to start', 0);

    const beforeEof = leaseRow(store);
    assert.ok(beforeEof.holder !== null && beforeEof.heartbeat > 0, `set-up: transient lease held (${JSON.stringify(beforeEof)})`);

    // Close stdin while the slow publish is still paused.
    client.end();
    await clock.runDue();

    // Transient lease must be released AT ONCE (at 0 ms of the test's clock) while
    // send is still pending and before server.closed resolves.
    const atEof = leaseRow(store);
    assert.equal(atEof.holder, null, `transient lease released immediately on stdin EOF (${JSON.stringify(atEof)})`);
    assert.equal(atEof.heartbeat, 0, `transient lease released immediately on stdin EOF (${JSON.stringify(atEof)})`);
    assert.equal(sent.settled, false, 'in-flight send is still pending when lease is released');
    assert.equal(closed.settled, false, 'server.closed has not resolved while send is still pending');

    // Another Lease with takeoverMs=600_000 can acquire immediately without waiting 45 s.
    const otherStore = openStore(path.join(agy.dir, 'store.db'));
    s.onCleanup(() => otherStore.close());
    const newcomer = new Lease(otherStore, { holder: 'restarted-sidecar', takeoverMs: 600_000, renewMs: 60_000 });
    s.onCleanup(() => newcomer.release());
    assert.equal(newcomer.tryAcquire(), true, 'another Lease acquires immediately after stdin EOF');

    // Unblock the late publish after EOF: it must write nothing to store.db and publish nothing.
    paused.release();
    const sendResult = await clock.finish(
      sendPromise,
      'in-flight send to finish cleanly with store still open, by submitTimeoutMs',
      queuedAt + SUBMIT_MS - Date.now(),
    );
    assert.ok(sendResult && Array.isArray(sendResult.content), 'send returned a clean MCP tool result (store stayed open)');
    const text = sendResult.content.map((c) => c.text).join('');
    assert.doesNotMatch(text, /database.*closed|not open/i, `no closed-store error: ${text}`);

    await clock.finish(server.closed, 'server.closed after send finishes', 0);
    assert.equal(closed.settled, true);
    assert.equal(google.published.filter((p) => p.topic === 'messages').length, 0, 'late publish wrote/published nothing');
    assert.equal(pendingNoticeOutbox(store).length, 1, 'outbox row remains pending');
    assert.deepEqual(client.checkOnlyJsonLines(), [], 'only JSON-RPC lines emitted');
  } finally {
    paused.release();
    sendPromise?.catch(() => {});
    client.end();
    await clock.finish(server.closed, 'server cleanup', SUBMIT_MS).catch(() => {});
  }
});

test('restarted sidecar takes the lease released on tool-server EOF and drains the pending send while store stays open', { timeout: 30_000 }, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const { startAntigravityMailroom } = await loadMailroom();
  const { ticketFor } = await loadPreToolUse();

  const s = scratch(t, 'issue148-srv-eof-handoff-');
  const clock = heldClock(t, NOW);
  const agy = makeHome(s, 'agy', 'antigravity', { machine: 'mac-a', account: 'a-msg@example.com' });
  const peer = makeHome(s, 'peer', 'claude-code', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  google.addSubscription(`inbox-${peer.id}`);
  google.addSubscription(`dir-${peer.id}`);

  const store = openStore(path.join(agy.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const now = Date.now() - MINUTE;
  befriendOn(store, agy.identity, peer.identity, {
    now,
    cardOpts: { now, address: peer.address, account: peer.account },
  });
  setIdentity(store, 'conv-kq', 'kq');

  const SUBMIT_MS = 10_000;
  const paused = pausedNoticePublish(google.client('agy-tool'));
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await clock.finish(startAntigravityToolServer({
    home: agy.home,
    env: {},
    parentExecutable: APP_LS,
    input,
    output,
    pubsub: paused.pubsub,
    tokens: TOKENS,
    certs,
    submitTimeoutMs: SUBMIT_MS,
    pollMs: SERVER_POLL_MS,
    takeoverMs: 600_000,
    renewMs: 50,
    leaseRetryMs: 20,
  }), 'tool server to start', 0);

  let sidecar = null;
  let sidecarStop = null;
  let sidecarOut = () => 0;
  let sendPromise;
  const errors = [];
  try {
    await clock.finish(client.initialize(), 'initialize', 0);
    const decision = JSON.parse(
      ticketFor({
        input: lazyToolInput({
          conversationId: 'conv-kq',
          toolName: 'send',
          args: { to: `${peer.address}/alpha`, body: 'handed off on EOF' },
        }),
        env: {},
        home: agy.home,
      }),
    );
    sendPromise = client.call('send', decision.overwrite.Arguments);
    await clock.finish(paused.started, 'tool server notice publish to start', 0);

    client.end();
    await clock.runDue();
    assert.equal(leaseHolder(store), null, 'lease released on EOF, at once');

    // Sidecar with takeoverMs=600_000 takes over immediately and publishes the pending row.
    const sidecarPubsub = google.client('sidecar-new');
    sidecarOut = pullsOut(sidecarPubsub, EMPTY_WAIT_MS);
    sidecar = await clock.finish(startAntigravityMailroom({
      home: agy.home,
      env: {},
      pubsub: sidecarPubsub,
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage: async () => true,
      wakeEveryMs: 50,
      log: () => {},
      mailroom: { ...FAST, takeoverMs: 600_000, renewMs: 1000, onError: (e) => errors.push(e) },
    }), 'mailroom to start', 0);
    await clock.until(() => sidecar.mailroom.state === 'active', 'sidecar active', 0);

    // The sidecar drains the row at once; the send sees it at its next poll.
    const res = await clock.finish(sendPromise, 'in-flight send observes sidecar publish', SERVER_POLL_MS);
    assert.equal(res.isError, false, res.content[0].text);
    assert.match(res.content[0].text, /^published;/, res.content[0].text);

    paused.release();
    await clock.finish(server.closed, 'tool server closed', 0);
    const published = google.published.filter((p) => p.topic === 'messages');
    assert.equal(published.length, 1, 'exactly one notice published');
    assert.equal(published[0].client, 'sidecar-new', 'published by the restarted sidecar');
    assert.deepEqual(errors, [], 'no mailroom errors');

    sidecarStop = sidecar.stop();
    await clock.finish(sidecarStop, 'sidecar stop', sidecarOut());
  } finally {
    paused.release();
    sendPromise?.catch(() => {});
    client.end();
    // A stop() that a failed check left running still gets to close store.db.
    if (sidecar) await clock.finish(sidecarStop ?? sidecar.stop(), 'sidecar cleanup', STOP_CAP_MS).catch(() => {});
    await clock.finish(server.closed, 'server cleanup', SUBMIT_MS).catch(() => {});
  }
});

test('startAntigravityToolServer cancels leaseRetryMs timer on stdin EOF and never acquires the lease after EOF', { timeout: 30_000 }, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const { ticketFor } = await loadPreToolUse();

  const s = scratch(t, 'issue148-srv-retry-eof-');
  const clock = heldClock(t, NOW);
  const agy = makeHome(s, 'agy', 'antigravity', { machine: 'mac-a', account: 'a-msg@example.com' });
  const peer = makeHome(s, 'peer', 'claude-code', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  google.addSubscription(`inbox-${peer.id}`);
  google.addSubscription(`dir-${peer.id}`);

  const store = openStore(path.join(agy.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const now = Date.now() - MINUTE;
  befriendOn(store, agy.identity, peer.identity, {
    now,
    cardOpts: { now, address: peer.address, account: peer.account },
  });
  setIdentity(store, 'conv-kq', 'kq');

  // External holder holds the lease so the tool server must wait on leaseRetryMs.
  const extLease = new Lease(store, { holder: 'external-holder', takeoverMs: 600_000, renewMs: 60_000 });
  s.onCleanup(() => extLease.release());
  assert.equal(extLease.tryAcquire(), true, 'set-up: external holder holds lease');

  const SUBMIT_MS = 700;
  const RETRY_MS = 25;
  const options = {
    home: agy.home,
    env: {},
    parentExecutable: APP_LS,
    tokens: TOKENS,
    certs,
    submitTimeoutMs: SUBMIT_MS,
    pollMs: SERVER_POLL_MS,
    takeoverMs: 600_000,
    renewMs: 50,
    leaseRetryMs: RETRY_MS,
  };
  const sendArgs = (body, id) => JSON.parse(
    ticketFor({
      input: lazyToolInput({ conversationId: 'conv-kq', toolName: 'send', id, args: { to: `${peer.address}/alpha`, body } }),
      env: {},
      home: agy.home,
    }),
  ).overwrite.Arguments;

  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await clock.finish(startAntigravityToolServer({ ...options, input, output, pubsub: google.client('agy-tool-retry') }), 'tool server to start', 0);

  let sendPromise;
  let client2 = null;
  let server2 = null;
  let send2 = null;
  let ext2 = null;
  try {
    await clock.finish(client.initialize(), 'initialize', 0);
    const queuedAt = Date.now();
    sendPromise = client.call('send', sendArgs('waiting on retry when EOF', 'tc-1'));
    await clock.until(() => pendingNoticeOutbox(store).length === 1, 'pending outbox row', 0);
    // The retry timer arms and ticks while the external holder holds the lease.
    await watch(clock, 80, () => {
      assert.equal(leaseHolder(store), 'external-holder', 'set-up: external holder still holds lease');
    });

    const genBeforeRelease = leaseRow(store).generation;
    assert.equal(leaseHolder(store), 'external-holder', 'set-up: external holder still holds lease');

    // Close stdin BEFORE external holder releases the lease.
    client.end();
    await clock.runDue();
    await watch(clock, 30, () => {
      assert.equal(leaseHolder(store), 'external-holder', 'the external holder keeps the lease until it lets go');
    });
    extLease.release();

    // Every millisecond across ten leaseRetryMs intervals: tool server must NEVER acquire the lease after EOF.
    await watch(clock, 10 * RETRY_MS, (ms) => {
      const row = leaseRow(store);
      assert.equal(row.holder, null, `tool server must not acquire lease after EOF (got ${row.holder} ${ms} ms after the release)`);
      assert.equal(row.generation, genBeforeRelease, 'lease generation must not advance after EOF');
    });

    await clock.finish(sendPromise, 'send settles by submitTimeoutMs', queuedAt + SUBMIT_MS - Date.now());
    await clock.finish(server.closed, 'server.closed resolves', 0);
    assert.equal(google.published.filter((p) => p.topic === 'messages').length, 0, 'nothing published after EOF');
    assert.equal(pendingNoticeOutbox(store).length, 1, 'outbox row remains pending');

    // Contrast: with stdin open, the same retry takes the lease within one
    // leaseRetryMs of the holder letting go, and drains its own row only.
    ext2 = new Lease(store, { holder: 'external-2', takeoverMs: 600_000, renewMs: 60_000 });
    s.onCleanup(() => ext2.release());
    assert.equal(ext2.tryAcquire(), true, 'set-up: a second external holder takes the lease');
    const streams2 = mcpStreams();
    client2 = mcpClient(streams2.input, streams2.output, { timeoutMs: null });
    server2 = await clock.finish(startAntigravityToolServer({ ...options, input: streams2.input, output: streams2.output, pubsub: google.client('agy-tool-open') }), 'tool server to start', 0);
    await clock.finish(client2.initialize(), 'contrast server initialize', 0);
    send2 = client2.call('send', sendArgs('waiting on retry with stdin open', 'tc-2'));
    await clock.until(() => pendingNoticeOutbox(store).length === 2, 'contrast pending outbox row', 0);
    await watch(clock, 2 * RETRY_MS, () => {
      assert.equal(leaseHolder(store), 'external-2', 'set-up: the second external holder keeps the lease');
    });
    // The drain takes the lease, publishes and lets it go within one step, so
    // the taking shows in the generation, which each acquisition advances.
    const genAtRelease = leaseRow(store).generation;
    ext2.release();
    await clock.until(() => leaseRow(store).generation > genAtRelease, 'contrast: the retry takes the freed lease', RETRY_MS);
    assert.equal(leaseRow(store).generation, genAtRelease + 1, 'contrast: the retry took the lease once');
    const res2 = await clock.finish(send2, 'contrast send to be published', SERVER_POLL_MS);
    assert.match(res2.content[0].text, /^published;/, res2.content[0].text);
    assert.equal(google.published.filter((p) => p.topic === 'messages').length, 1, 'contrast: its own row is published');
    assert.equal(leaseHolder(store), null, 'contrast: the transient lease is released once its row is done');
    assert.equal(pendingNoticeOutbox(store).length, 1, 'contrast: the row of the closed server stays pending');
    client2.end();
    await clock.runDue();
    await clock.finish(server2.closed, 'contrast server closed', 0);
  } finally {
    extLease.release();
    ext2?.release();
    sendPromise?.catch(() => {});
    send2?.catch(() => {});
    client.end();
    client2?.end();
    await clock.finish(server.closed, 'server cleanup', SUBMIT_MS).catch(() => {});
    if (server2) await clock.finish(server2.closed, 'contrast server cleanup', SUBMIT_MS).catch(() => {});
  }
});

// ============================================================ Waker & Sidecar stop

test('agentapiSender respects { signal }: pre-aborted returns unknown without running; aborting kills SIGTERM-trapping child with SIGKILL and reaps it', posixOnly, async (t) => {
  const { agentapiSender } = await loadWaker();
  const s = scratch(t, 'issue148-agentapi-sig-');
  // setTimeout and setInterval held: a kill that the sender put off on a timer never comes.
  const clock = heldClock(t, NOW);

  // 1) Pre-aborted signal returns 'unknown' without running `run`.
  let runCalls = 0;
  const fakeSend = agentapiSender({
    exe: '/Applications/Antigravity.app/Contents/Resources/bin/antigravity',
    run: async () => {
      runCalls += 1;
      return { stdout: '{}', stderr: '' };
    },
    timeoutMs: 15_000,
  });
  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(
    await clock.finish(fakeSend('conv-1', 'heyfleet: 1 unread for kq', { signal: preAborted.signal }), 'pre-aborted send', 0),
    'unknown',
    'pre-aborted signal resolves unknown',
  );
  assert.equal(runCalls, 0, 'pre-aborted signal never invokes child');

  // Positive contrast: non-aborted signal invokes child and returns true.
  const fresh = new AbortController();
  assert.equal(
    await clock.finish(fakeSend('conv-1', 'heyfleet: 1 unread for kq', { signal: fresh.signal }), 'send with a live signal', 0),
    true,
    'non-aborted signal runs and returns true',
  );
  assert.equal(runCalls, 1);

  // 2) Real SIGTERM-trapping child aborted via signal -> SIGKILL, reaped before resolving 'unknown' at once.
  const rec = childRecorder(t);
  const exe = surrogateExe(s, 'agentapi-abort', TRAP_AND_STAY);
  const realSend = agentapiSender({ exe, env: SURROGATE_ENV, execFile: rec.execFile, timeoutMs: NEVER_MS });
  const ac = new AbortController();
  const pending = realSend('conv-1', 'heyfleet: 1 unread for kq', { signal: ac.signal });

  const run = await clock.finish(rec.started, 'agentapi surrogate child to start', 0);
  const ready = await run.ready;
  assert.equal(ready.ok, true, `set-up: child trapped SIGTERM and is ready (${JSON.stringify(ready)})`);
  assert.equal(run.options.timeout, NEVER_MS, 'set-up: the child\'s own deadline is one no run reaches');
  const pid = run.pid;
  assert.equal(isAlive(pid), true, 'set-up: child is alive before abort');

  const answer = settleWatch(pending, pid, run);
  ac.abort();
  assert.deepEqual(run.kills, ['SIGKILL'], 'abort sends the SIGTERM-trapping child SIGKILL at once');
  await drainJobs();
  assert.equal(answer.settled, false, 'the sender waits for the killed child to close');
  const close = await run.closed;
  assert.equal(close.signal, 'SIGKILL', `the child died of SIGKILL and never ended by itself (${JSON.stringify(close)})`);
  const outcome = await clock.finish(pending, 'agentapiSender to resolve unknown once the killed child has closed', 0);
  assert.equal(outcome, 'unknown', 'aborted child resolves unknown');
  assert.equal(answer.closedAtSettle, true, 'resolved only after the child had closed');
  assert.equal(answer.aliveAtSettle, false, 'SIGTERM-trapping child killed with SIGKILL and reaped before resolving');
});

// AbortSignal.timeout on the held clock: a signal that aborts with the same
// TimeoutError after ms of the test's clock. The held clock does not hold that
// API, and a real one is a real timer that may still be live when the test
// process ends (2027-01-01).
function holdAbortSignalTimeout(t) {
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
    return ac.signal;
  });
}

test('conversationChecker respects { signal } and aborts an in-flight fetch promptly', { timeout: 15_000 }, async (t) => {
  const { conversationChecker } = await loadWaker();
  const clock = heldClock(t, NOW);
  holdAbortSignalTimeout(t);

  const fetchEntered = deferred();
  let seenSignal = null;
  const hangingFetch = (_url, init) =>
    new Promise((resolve, reject) => {
      seenSignal = init?.signal ?? null;
      fetchEntered.resolve();
      const onAbort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });

  // The checker's own time limit is one no run reaches, so only the signal can end the fetch.
  const check = conversationChecker({
    lsAddress: '127.0.0.1:4321',
    csrfToken: 'tok',
    fetch: hangingFetch,
    timeoutMs: NEVER_MS,
  });

  const ac = new AbortController();
  const pending = check('conv-1', { signal: ac.signal });
  await clock.finish(fetchEntered.promise, 'fetch to be called', 0);
  assert.ok(seenSignal, 'fetch received an AbortSignal');
  assert.equal(seenSignal.aborted, false, 'signal not yet aborted');

  ac.abort();
  // Finished at 0 ms of the test's clock: aborted promptly, without waiting for any timeout.
  const result = await clock.finish(pending, 'conversationChecker to finish on signal abort', 0);
  assert.equal(seenSignal.aborted, true, 'abort propagated to fetch signal');
  assert.equal(result.status, 'error', `aborted check returns error status: ${JSON.stringify(result)}`);

  // Positive contrast: non-aborted signal with 200 fetch returns open.
  const okCheck = conversationChecker({
    lsAddress: '127.0.0.1:4321',
    csrfToken: 'tok',
    fetch: async () => new Response(JSON.stringify({ state: { runState: 'IDLE' } }), { status: 200 }),
    timeoutMs: NEVER_MS,
  });
  const okRes = await clock.finish(okCheck('conv-1', { signal: new AbortController().signal }), 'contrast check', 0);
  assert.equal(okRes.status, 'open');
});

test('wakeDue passes { signal } only when provided, stops before second chat, and records nothing when aborted during checkChat', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();
  const s = scratch(t, 'issue148-wakedue-');
  const clock = heldClock(t, NOW);

  // 1) Signal argument forwarding vs omission
  {
    const ctx = antigravityStore(s, path.join(s.dir, 'home-opts'));
    setIdentity(ctx.store, 'conv-1', 'kq');
    setIdentity(ctx.store, 'conv-2', 'ops');
    await clock.finish(ctx.seed([
      { n: 1, toBot: 'kq', wake: true },
      { n: 2, toBot: 'ops', wake: true },
    ]), 'set-up: seed notices', 0);

    const checkArgsNoSig = [];
    const sendArgsNoSig = [];
    await clock.finish(wakeDue(ctx.store, {
      lease: ctx.lease,
      checkChat: async (...args) => { checkArgsNoSig.push(args); return { status: 'open', runState: 'IDLE' }; },
      sendMessage: async (...args) => { sendArgsNoSig.push(args); return true; },
      now: NOW,
      log: () => {},
    }), 'wakeDue without a signal', 0);
    assert.equal(checkArgsNoSig[0].length, 1, 'checkChat omits options arg when signal not given');
    assert.equal(sendArgsNoSig[0].length, 2, 'sendMessage omits options arg when signal not given');

    await clock.finish(ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: NOW + 1000 }), 'set-up: seed notices', 0);
    const ac = new AbortController();
    const checkArgsSig = [];
    const sendArgsSig = [];
    await clock.finish(wakeDue(ctx.store, {
      lease: ctx.lease,
      checkChat: async (...args) => { checkArgsSig.push(args); return { status: 'open', runState: 'IDLE' }; },
      sendMessage: async (...args) => { sendArgsSig.push(args); return true; },
      now: NOW + 2000,
      log: () => {},
      signal: ac.signal,
    }), 'wakeDue with a signal', 0);
    assert.equal(checkArgsSig[0].length, 2, 'checkChat receives { signal } when signal given');
    assert.equal(checkArgsSig[0][1]?.signal, ac.signal);
    assert.equal(sendArgsSig[0].length, 3, 'sendMessage receives { signal } when signal given');
    assert.equal(sendArgsSig[0][2]?.signal, ac.signal);
  }

  // 2) Aborted while checkChat is in flight -> records NO attempt, claims nothing, does NOT call sendMessage.
  {
    const ctx = antigravityStore(s, path.join(s.dir, 'home-abort-check'));
    setIdentity(ctx.store, 'conv-1', 'kq');
    const [n1] = await clock.finish(ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'ABORT-CHECK-SECRET' }]), 'set-up: seed notices', 0);

    const ac = new AbortController();
    const checkEntered = deferred();
    const sendCalls = [];
    const logs = [];

    const runPromise = wakeDue(ctx.store, {
      lease: ctx.lease,
      checkChat: async (_chat, opts) => {
        checkEntered.resolve();
        await new Promise((resolve) => opts?.signal?.addEventListener('abort', resolve, { once: true }));
        return { status: 'error', reason: 'aborted' };
      },
      sendMessage: async (...args) => { sendCalls.push(args); return true; },
      now: NOW,
      log: (...a) => logs.push(a.join(' ')),
      signal: ac.signal,
    });

    await clock.finish(checkEntered.promise, 'checkChat to start', 0);
    ac.abort();
    const res = await clock.finish(runPromise, 'wakeDue to stop after checkChat abort', 0);

    assert.deepEqual(res, [], 'returns empty tried list when aborted during checkChat');
    assert.deepEqual(sendCalls, [], 'sendMessage must not be called');
    assert.equal(attemptCount(ctx.store, { messageId: n1.id, chat: 'conv-1', channel: CHANNEL }), 0, 'no attempt recorded');
    assert.deepEqual(claimedIds(ctx.store, 'conv-1'), [], 'nothing claimed in announced');
    assert.deepEqual(logs, [], 'no false failure log when aborted during checkChat');
  }

  // 3) Aborted during sendMessage -> stops before starting second chat, logs 1 line, keeps claim & attempt.
  {
    const ctx = antigravityStore(s, path.join(s.dir, 'home-abort-send'));
    setIdentity(ctx.store, 'conv-a', 'kq');
    setIdentity(ctx.store, 'conv-b', 'ops');
    const [n1, n2] = await clock.finish(ctx.seed([
      { n: 1, toBot: 'kq', wake: true, body: 'SECRET-FIRST-CHAT' },
      { n: 2, toBot: 'ops', wake: true, body: 'SECRET-SECOND-CHAT' },
    ]), 'set-up: seed notices', 0);

    const ac = new AbortController();
    const checked = [];
    const sent = [];
    const logs = [];

    const res = await clock.finish(wakeDue(ctx.store, {
      lease: ctx.lease,
      checkChat: async (chat) => {
        checked.push(chat);
        return { status: 'open', runState: 'IDLE' };
      },
      sendMessage: async (chat, msg) => {
        sent.push([chat, msg]);
        ac.abort();
        return 'unknown';
      },
      now: NOW,
      log: (...a) => logs.push(a.join(' ')),
      signal: ac.signal,
    }), 'wakeDue aborted during sendMessage', 0);

    assert.equal(checked.length, 1, 'did not check second chat after abort');
    assert.equal(sent.length, 1, 'did not send to second chat after abort');
    assert.equal(res.length, 1, 'returns only the first tried chat');
    const firstChat = sent[0][0];
    const firstBot = firstChat === 'conv-a' ? 'kq' : 'ops';
    const firstNotice = firstChat === 'conv-a' ? n1 : n2;
    const secondChat = firstChat === 'conv-a' ? 'conv-b' : 'conv-a';
    const secondNotice = firstChat === 'conv-a' ? n2 : n1;

    assert.deepEqual(claimedIds(ctx.store, firstChat), [firstNotice.id], 'first chat claim kept');
    assert.equal(attemptCount(ctx.store, { messageId: firstNotice.id, chat: firstChat, channel: CHANNEL }), 1, 'first chat attempt kept');
    assert.deepEqual(claimedIds(ctx.store, secondChat), [], 'second chat has no claims');
    assert.equal(attemptCount(ctx.store, { messageId: secondNotice.id, chat: secondChat, channel: CHANNEL }), 0, 'second chat has 0 attempts');
    assertOneUncertainLogLine(logs, {
      bot: firstBot,
      chat: firstChat,
      secrets: ['SECRET-FIRST-CHAT', 'SECRET-SECOND-CHAT'],
    });
  }
});

test('startAntigravityWaker.stop() returns a Promise that aborts and waits for the in-flight SIGTERM-trapping child to be killed and reaped', posixOnly, async (t) => {
  const { startAntigravityWaker, agentapiSender, CHANNEL } = await loadWaker();
  const s = scratch(t, 'issue148-waker-stop-');
  const clock = heldClock(t, NOW);
  const rec = childRecorder(t);
  const exe = surrogateExe(s, 'waker-direct', TRAP_AND_STAY);
  const ctx = antigravityStore(s, path.join(s.dir, 'home'));
  setIdentity(ctx.store, 'conv-kq', 'kq');
  setIdentity(ctx.store, 'conv-ops', 'ops');

  const [nWake, nPassive, nOps] = await clock.finish(ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: 'WAKER-STOP-SECRET-KQ' },
    { n: 2, toBot: 'kq', wake: false, body: 'WAKER-STOP-PASSIVE-KQ' },
    { n: 3, toBot: 'ops', wake: true, body: 'WAKER-STOP-SECRET-OPS' },
  ]), 'set-up: seed notices', 0);

  // Idle stop() returns a Promise and resolves at once (at 0 ms of the test's clock).
  const idleWaker = startAntigravityWaker({
    store: ctx.store,
    lease: ctx.lease,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage: async () => true,
    everyMs: 60_000,
    clock: () => NOW,
    log: () => {},
  });
  const idleStop = idleWaker.stop();
  assert.equal(typeof idleStop?.then, 'function', 'idle stop() returns a Promise');
  await clock.finish(idleStop, 'idle waker.stop()', 0);

  // Active round with real SIGTERM-trapping child (lease remains held throughout).
  const logs = [];
  const errors = [];
  const waker = startAntigravityWaker({
    store: ctx.store,
    lease: ctx.lease,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage: agentapiSender({ exe, env: SURROGATE_ENV, execFile: rec.execFile, timeoutMs: NEVER_MS }),
    everyMs: WAKE_EVERY_MS,
    clock: () => NOW,
    log: (...a) => logs.push(a.join(' ')),
    onError: (e) => errors.push(e),
  });

  let stopPromise = null;
  try {
    const run = await clock.finish(rec.started, 'waker to spawn agentapi surrogate child', 0);
    const ready = await run.ready;
    assert.equal(ready.ok, true, `set-up: child trapped SIGTERM and is ready (${JSON.stringify(ready)})`);
    const childPid = run.pid;
    assert.equal(isAlive(childPid), true, 'set-up: child is alive before waker.stop()');

    stopPromise = waker.stop();
    assert.equal(typeof stopPromise?.then, 'function', 'waker.stop() returns a Promise');
    const stop = settleWatch(stopPromise, childPid, run);
    assert.deepEqual(run.kills, ['SIGKILL'], 'waker.stop() sends the SIGTERM-trapping child SIGKILL at once');
    await drainJobs();
    assert.equal(stop.settled, false, 'waker.stop() waits for the round while the child has not closed');
    const close = await run.closed;
    assert.equal(close.signal, 'SIGKILL', `child did not finish by itself: it died of SIGKILL (${JSON.stringify(close)})`);
    await clock.finish(stopPromise, 'waker.stop() once the killed child has closed', 0);

    assert.equal(stop.closedAtSettle, true, 'stop() resolved only after the child had closed');
    assert.equal(stop.aliveAtSettle, false, 'SIGTERM-trapping child killed and reaped before stop() resolves');
    assert.equal(rec.runs.length, 1, 'second chat was never woken');
    await watch(clock, AFTER_STOP_MS, (ms) => {
      assert.equal(rec.runs.length, 1, `${ms} ms after stop(): no chat is woken any more`);
    });

    const wokenChat = readyLine(run).argv[2];
    const wokenBot = wokenChat === 'conv-kq' ? 'kq' : 'ops';
    const wokenIds = wokenChat === 'conv-kq' ? [nWake.id, nPassive.id].sort() : [nOps.id];
    const wokenPrimary = wokenChat === 'conv-kq' ? nWake.id : nOps.id;
    const skippedChat = wokenChat === 'conv-kq' ? 'conv-ops' : 'conv-kq';
    const skippedNotice = wokenChat === 'conv-kq' ? nOps.id : nWake.id;

    assert.deepEqual(claimedIds(ctx.store, wokenChat), wokenIds, 'claims stay in announced');
    assert.equal(attemptCount(ctx.store, { messageId: wokenPrimary, chat: wokenChat, channel: CHANNEL }), 1, 'attempt count stays 1');
    assert.deepEqual(claimedIds(ctx.store, skippedChat), [], 'skipped chat has no claims');
    assert.equal(attemptCount(ctx.store, { messageId: skippedNotice, chat: skippedChat, channel: CHANNEL }), 0, 'skipped chat has 0 attempts');
    assertOneUncertainLogLine(logs, {
      bot: wokenBot,
      chat: wokenChat,
      secrets: ['WAKER-STOP-SECRET-KQ', 'WAKER-STOP-PASSIVE-KQ', 'WAKER-STOP-SECRET-OPS'],
    });
    assert.deepEqual(errors, [], 'no waker errors');
  } finally {
    // A stop() that a failed check left running still ends its round.
    for (const run of rec.runs) if (run.exit === null && run.error === null) run.child.kill('SIGKILL');
    await clock.finish(stopPromise ?? waker.stop(), 'waker cleanup', STOP_CAP_MS).catch(() => {});
  }
});

test('startAntigravityMailroom.stop() kills & reaps in-flight SIGTERM-trapping wake child, keeps unknown outcome, skips second chat, logs 1 line, and releases lease', posixOnly, async (t) => {
  const { startAntigravityMailroom } = await loadMailroom();
  const { agentapiSender, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();

  const s = scratch(t, 'issue148-sidecar-stop-');
  const clock = heldClock(t, NOW);
  const rec = childRecorder(t);
  const exe = surrogateExe(s, 'sidecar-surrogate', TRAP_AND_STAY);
  const homeMeta = makeHome(s, 'home', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${homeMeta.id}`);
  google.addSubscription(`dir-${homeMeta.id}`);

  const base = Date.now() - MINUTE;
  const ctx = antigravityStoreFor(s, homeMeta, { base });
  setIdentity(ctx.store, 'conv-kq', 'kq');
  setIdentity(ctx.store, 'conv-ops', 'ops');

  const secretWake = 'sidecar-stop-secret-wake-kq-148';
  const secretPassive = 'sidecar-stop-secret-passive-kq-148';
  const secretOps = 'sidecar-stop-secret-wake-ops-148';
  const [nWake, nPassive, nOps] = await clock.finish(ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  ), 'set-up: seed notices', 0);
  ctx.lease.release();

  const pubsub = google.client('agy-sidecar');
  const out = pullsOut(pubsub, EMPTY_WAIT_MS);
  const sends = keepAnswers(agentapiSender({ exe, env: SURROGATE_ENV, execFile: rec.execFile, timeoutMs: NEVER_MS }));
  const logs = [];
  const errors = [];
  const sc = await clock.finish(startAntigravityMailroom({
    home: homeMeta.home,
    env: {},
    pubsub,
    tokens: TOKENS,
    certs,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage: sends.sendMessage,
    wakeEveryMs: WAKE_EVERY_MS,
    log: (...a) => logs.push(a.join(' ')),
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  }), 'mailroom to start', 0);

  let stopPromise = null;
  try {
    assert.equal(sc.on, true);
    assert.equal(sc.ready, true);
    const run = await clock.finish(rec.started, 'sidecar waker to spawn agentapi surrogate child', 0);
    const ready = await run.ready;
    assert.equal(ready.ok, true, `set-up: surrogate child trapped SIGTERM and is ready (${JSON.stringify(ready)})`);
    const childPid = run.pid;
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before stop()');
    assert.ok(leaseHolder(ctx.store), 'set-up: sidecar holds the lease');

    // From stop() on, the sidecar calls Google no more: stop() makes no call
    // of its own, and it releases the lease at once, which each loop and the
    // card refresh check before their next call (2027-01-01).
    const callsAtStop = pubsub.calls.length;
    stopPromise = sc.stop();
    const stop = settleWatch(stopPromise, childPid, run);

    // 1 & 2: child sent SIGKILL at once, and reaped before stop() resolves.
    // The mailroom's own stop needs only its pulls that are out; over that
    // span no I/O is let in, so the killed child cannot have closed, and
    // stop() must still wait for it. After the close, stop() resolves at once,
    // far inside the 5 s cap.
    assert.deepEqual(run.kills, ['SIGKILL'], 'stop() sends the SIGTERM-trapping wake child SIGKILL at once');
    assert.equal(leaseHolder(ctx.store), null, 'lease released at once on stop()');
    await advanceWithoutIo(t, out());
    assert.equal(stop.settled, false, 'stop() waits for the round while the killed wake child has not closed');
    const close = await run.closed;
    assert.equal(close.signal, 'SIGKILL', `stopped wake child did not finish by itself: it died of SIGKILL (${JSON.stringify(close)})`);
    await clock.finish(stopPromise, 'startAntigravityMailroom.stop() once the wake child has closed', out());
    assert.equal(stop.closedAtSettle, true, 'stop() resolved only after the wake child had closed');
    assert.equal(stop.aliveAtSettle, false, 'wake child must be killed with SIGKILL and reaped before stop() resolves');

    // Identify which chat ran first (only 1 must have run).
    assert.equal(rec.runs.length, 1, 'second chat must NOT be woken when sidecar stops');
    assert.equal(pubsub.calls.length, callsAtStop, 'the sidecar called Google no more while it stopped');
    await watch(clock, AFTER_STOP_MS, (ms) => {
      assert.equal(rec.runs.length, 1, `${ms} ms after stop(): no chat is woken any more`);
      assert.equal(pubsub.calls.length, callsAtStop, `${ms} ms after stop(): the sidecar calls Google no more`);
    });
    const wokenChat = readyLine(run).argv[2];
    const wokenBot = wokenChat === 'conv-kq' ? 'kq' : 'ops';
    const wokenIds = wokenChat === 'conv-kq' ? [nWake.id, nPassive.id].sort() : [nOps.id];
    const wokenPrimary = wokenChat === 'conv-kq' ? nWake.id : nOps.id;
    const skippedChat = wokenChat === 'conv-kq' ? 'conv-ops' : 'conv-kq';
    const skippedNotice = wokenChat === 'conv-kq' ? nOps.id : nWake.id;

    // 3: outcome stays unknown — claims & attempt stay, notices stay unread, PreInvocation returns '{}', 1 log line.
    assert.deepEqual(sends.answers, ['unknown'], 'the stopped wake answers unknown');
    assert.deepEqual(claimedIds(ctx.store, wokenChat), wokenIds, 'announced claim stays for woken chat');
    assert.equal(attemptCount(ctx.store, { messageId: wokenPrimary, chat: wokenChat, channel: CHANNEL }), 1, 'attempts count stays 1');
    for (const id of wokenIds) {
      assert.equal(noticeState(ctx.store, id), 'unread', `notice ${id} stays unread`);
    }
    assert.deepEqual(
      listUnread(ctx.store, { chat: wokenChat }).map((n) => n.messageId).sort(),
      wokenIds,
      'notices remain unread for inbox',
    );
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: wokenChat, invocationNum: 0 }), env: {}, home: homeMeta.home }),
      '{}',
      'PreInvocation at invocationNum 0 returns {} (no separate hint)',
    );
    assertOneUncertainLogLine(logs, {
      bot: wokenBot,
      chat: wokenChat,
      secrets: [secretWake, secretPassive, secretOps],
    });

    // 4: second chat untouched.
    assert.deepEqual(claimedIds(ctx.store, skippedChat), [], 'second chat has no claims');
    assert.equal(attemptCount(ctx.store, { messageId: skippedNotice, chat: skippedChat, channel: CHANNEL }), 0, 'second chat has 0 attempts');
    assert.equal(noticeState(ctx.store, skippedNotice), 'unread', 'second chat notice stays unread');

    // 5: lease released after round ends.
    assert.equal(leaseHolder(ctx.store), null, 'lease is released after stop() resolves');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    // A stop() that a failed check left running still gets to close store.db.
    for (const run of rec.runs) if (run.exit === null && run.error === null) run.child.kill('SIGKILL');
    await clock.finish(stopPromise ?? sc.stop(), 'sidecar cleanup', STOP_CAP_MS).catch(() => {});
  }
});

test('startAntigravityMailroom.stop() releases the lease AT ONCE while wake round is in flight, and late-settling sendMessage (unknown or false) writes nothing (plus fast-exit contrast)', { timeout: 30_000 }, async (t) => {
  const { startAntigravityMailroom } = await loadMailroom();
  const { agentapiSender, CHANNEL } = await loadWaker();
  const s = scratch(t, 'issue148-sidecar-release-');
  const clock = heldClock(t, NOW);

  // Immediate lease release + late-settling sendMessage (both 'unknown' and false).
  for (const lateOutcome of ['unknown', false]) {
    const what = `lateOutcome=${String(lateOutcome)}`;
    const homeMeta = makeHome(s, `home-${String(lateOutcome)}`, 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
    google.addSubscription(`inbox-${homeMeta.id}`);
    google.addSubscription(`dir-${homeMeta.id}`);

    const base = Date.now() - MINUTE;
    const ctx = antigravityStoreFor(s, homeMeta, { base });
    setIdentity(ctx.store, 'conv-kq', 'kq');
    setIdentity(ctx.store, 'conv-ops', 'ops');
    const [nKq, nOps] = await clock.finish(ctx.seed(
      [
        { n: 1, toBot: 'kq', wake: true, body: 'LATE-SETTLE-SECRET-KQ' },
        { n: 2, toBot: 'ops', wake: true, body: 'LATE-SETTLE-SECRET-OPS' },
      ],
      { now: base + 1000 },
    ), 'set-up: seed notices', 0);
    ctx.lease.release();

    const entered = deferred();
    const releaseSend = deferred();
    let abortObserved = false;
    const checkedChats = [];
    const sentChats = [];
    const logs = [];
    const errors = [];

    const pubsub = google.client(`agy-release-${String(lateOutcome)}`);
    const sc = await clock.finish(startAntigravityMailroom({
      home: homeMeta.home,
      env: {},
      pubsub,
      tokens: TOKENS,
      certs,
      checkChat: async (chat) => {
        checkedChats.push(chat);
        return { status: 'open', runState: 'IDLE' };
      },
      sendMessage: async (chat, _msg, opts) => {
        sentChats.push(chat);
        entered.resolve();
        if (opts?.signal?.aborted) {
          abortObserved = true;
        } else {
          opts?.signal?.addEventListener('abort', () => { abortObserved = true; }, { once: true });
        }
        await releaseSend.promise;
        return lateOutcome;
      },
      wakeEveryMs: WAKE_EVERY_MS,
      log: (...a) => logs.push(a.join(' ')),
      mailroom: { ...FAST, takeoverMs: 600_000, onError: (e) => errors.push(e) },
    }), 'mailroom to start', 0);

    let stopPromise = null;
    try {
      await clock.finish(entered.promise, 'sendMessage to start', 0);
      const beforeStop = leaseRow(ctx.store);
      assert.ok(beforeStop.holder !== null && beforeStop.heartbeat > 0, `set-up: sidecar holds lease (${JSON.stringify(beforeStop)})`);

      // From stop() on, the sidecar calls Google no more (see the test above).
      const callsAtStop = pubsub.calls.length;
      const stopAt = Date.now();
      stopPromise = sc.stop();
      const stop = settleWatch(stopPromise);
      await clock.runDue();

      // Lease must be released AT ONCE (at 0 ms of the test's clock) while sendMessage is still paused.
      const atStop = leaseRow(ctx.store);
      assert.equal(atStop.holder, null, `lease released immediately on stop() (${what}): ${JSON.stringify(atStop)}`);
      assert.equal(atStop.heartbeat, 0, `lease released immediately on stop() (${what}): ${JSON.stringify(atStop)}`);
      assert.equal(abortObserved, true, `waker aborted in-flight sendMessage signal (${what})`);

      // stop() still waits for the paused round after releasing the lease: every ms up to its 5 s cap.
      await watch(clock, stopAt + STOP_CAP_MS - 1 - Date.now(), (ms) => {
        assert.equal(stop.settled, false, `stop() waits for paused round after releasing lease, ${ms} ms after stop() (${what})`);
        assert.equal(leaseHolder(ctx.store), null, `lease stays released (${what})`);
      });

      // Another Lease with huge takeoverMs can acquire immediately while sendMessage is still paused.
      const otherStore = openStore(path.join(homeMeta.dir, 'store.db'));
      s.onCleanup(() => otherStore.close());
      const newcomer = new Lease(otherStore, { holder: 'restarted-sidecar', takeoverMs: 600_000, renewMs: 60_000 });
      s.onCleanup(() => newcomer.release());
      assert.equal(newcomer.tryAcquire(), true, `another Lease acquires immediately while sendMessage is paused (${what})`);
      newcomer.release();

      // Now let the paused sendMessage settle AFTER lease release: writes nothing, 1 log line, no second chat.
      releaseSend.resolve();
      await clock.finish(stopPromise, `sidecar stop() once the paused send settles (${what})`, 0);

      assert.equal(checkedChats.length, 1, `no second chat checked (${what})`);
      assert.equal(sentChats.length, 1, `no second chat woken (${what})`);
      assert.equal(pubsub.calls.length, callsAtStop, `the sidecar called Google no more while it stopped (${what})`);
      await watch(clock, AFTER_STOP_MS, (ms) => {
        assert.equal(checkedChats.length + sentChats.length, 2, `${ms} ms after stop(): no chat is checked or woken any more (${what})`);
        assert.equal(pubsub.calls.length, callsAtStop, `${ms} ms after stop(): the sidecar calls Google no more (${what})`);
      });
      const wokenChat = sentChats[0];
      const wokenBot = wokenChat === 'conv-kq' ? 'kq' : 'ops';
      const wokenNotice = wokenChat === 'conv-kq' ? nKq : nOps;
      const skippedChat = wokenChat === 'conv-kq' ? 'conv-ops' : 'conv-kq';
      const skippedNotice = wokenChat === 'conv-kq' ? nOps : nKq;

      assert.deepEqual(claimedIds(ctx.store, wokenChat), [wokenNotice.id], `announced claim stays after lease release (${what})`);
      assert.equal(attemptCount(ctx.store, { messageId: wokenNotice.id, chat: wokenChat, channel: CHANNEL }), 1, `attempts count stays 1 (${what})`);
      assert.equal(noticeState(ctx.store, wokenNotice.id), 'unread', `notice stays unread (${what})`);
      assert.deepEqual(claimedIds(ctx.store, skippedChat), [], `second chat has no claims (${what})`);
      assert.equal(attemptCount(ctx.store, { messageId: skippedNotice.id, chat: skippedChat, channel: CHANNEL }), 0, `second chat has 0 attempts (${what})`);
      assertOneUncertainLogLine(logs, {
        bot: wokenBot,
        chat: wokenChat,
        secrets: ['LATE-SETTLE-SECRET-KQ', 'LATE-SETTLE-SECRET-OPS'],
      });
      assert.equal(leaseHolder(ctx.store), null, 'lease remains released');
      assert.deepEqual(errors, [], 'no mailroom errors');
    } finally {
      releaseSend.resolve();
      await clock.finish(stopPromise ?? sc.stop(), 'cleanup stop', STOP_CAP_MS).catch(() => {});
    }
  }

  // Positive contrast: fast-exit-0 surrogate completes cleanly with 0 error log lines.
  if (process.platform !== 'win32') {
    const rec = childRecorder(t);
    const exe = surrogateExe(s, 'fast-ok', EXIT_AT_ONCE);
    const homeMeta = makeHome(s, 'home-fast', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
    google.addSubscription(`inbox-${homeMeta.id}`);
    google.addSubscription(`dir-${homeMeta.id}`);

    const base = Date.now() - MINUTE;
    const ctx = antigravityStoreFor(s, homeMeta, { base });
    setIdentity(ctx.store, 'conv-kq', 'kq');
    const [n1] = await clock.finish(ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'CONTRAST-SECRET' }], { now: base + 1000 }), 'set-up: seed notices', 0);
    ctx.lease.release();

    const pubsub = google.client('agy-fast');
    const out = pullsOut(pubsub, EMPTY_WAIT_MS);
    const sends = keepAnswers(agentapiSender({ exe, env: SURROGATE_ENV, execFile: rec.execFile, timeoutMs: NEVER_MS }));
    const logs = [];
    const sc = await clock.finish(startAntigravityMailroom({
      home: homeMeta.home,
      env: {},
      pubsub,
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage: sends.sendMessage,
      wakeEveryMs: WAKE_EVERY_MS,
      log: (...a) => logs.push(a.join(' ')),
      mailroom: FAST,
    }), 'mailroom to start', 0);
    let stopping = null;
    try {
      const run = await clock.finish(rec.started, 'fast surrogate to run', 0);
      const close = await run.closed;
      assert.deepEqual(close, { code: 0, signal: null }, 'the fast surrogate ended by itself with exit 0');
      await clock.until(() => sends.answers.length === 1, 'the clean wake to be answered once the child has closed', 0);
      assert.deepEqual(sends.answers, [true], 'the clean wake counts as delivered');
      await watch(clock, AFTER_STOP_MS, (ms) => {
        assert.equal(rec.runs.length, 1, `${ms} ms after the wake: the chat is not woken again`);
        assert.deepEqual(logs, [], `${ms} ms after the wake: no error logs on clean wake`);
      });
      assert.equal(rec.runs.length, 1);
      const launched = readyLine(run);
      assert.ok(launched.argv[3].startsWith(unreadLine(1, 'kq')), launched.argv[3]);
      assert.deepEqual(claimedIds(ctx.store, 'conv-kq'), [n1.id]);
      assert.deepEqual(logs, [], 'no error logs on clean wake');
      stopping = sc.stop();
      await clock.finish(stopping, 'contrast sidecar stop', out());
    } finally {
      // A stop() that a failed check left running still gets to close store.db.
      await clock.finish(stopping ?? sc.stop(), 'contrast sidecar cleanup', STOP_CAP_MS).catch(() => {});
    }
    assert.equal(leaseHolder(ctx.store), null, 'lease released on clean stop');
    assert.deepEqual(logs, [], 'still 0 error logs after clean stop');
  }
});

test('startAntigravityMailroom.stop() releases lease within 1 s and resolves within ~5 s when wake child spawns a descendant holding stdout/stderr open', posixOnly, async (t) => {
  const { startAntigravityMailroom } = await loadMailroom();
  const { agentapiSender, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();

  const s = scratch(t, 'issue148-sidecar-descendant-');
  const clock = heldClock(t, NOW);
  const rec = childRecorder(t, { readyWhen: isReadyWithDescendant });
  const exe = surrogateExe(s, 'sidecar-descendant', TRAP_AND_SPAWN);
  const homeMeta = makeHome(s, 'home', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${homeMeta.id}`);
  google.addSubscription(`dir-${homeMeta.id}`);

  const base = Date.now() - MINUTE;
  const ctx = antigravityStoreFor(s, homeMeta, { base });
  setIdentity(ctx.store, 'conv-kq', 'kq');
  setIdentity(ctx.store, 'conv-ops', 'ops');

  const secretWake = 'descendant-stop-secret-wake-kq-148';
  const secretPassive = 'descendant-stop-secret-passive-kq-148';
  const secretOps = 'descendant-stop-secret-wake-ops-148';
  const [nWake, nPassive, nOps] = await clock.finish(ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  ), 'set-up: seed notices', 0);
  ctx.lease.release();

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const pubsub = google.client('agy-descendant');
  const sends = keepAnswers(agentapiSender({ exe, env: SURROGATE_ENV, execFile: rec.execFile, timeoutMs: NEVER_MS }));
  const logs = [];
  const errors = [];
  const sc = await clock.finish(startAntigravityMailroom({
    home: homeMeta.home,
    env: {},
    pubsub,
    tokens: TOKENS,
    certs,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage: sends.sendMessage,
    wakeEveryMs: WAKE_EVERY_MS,
    log: (...a) => logs.push(a.join(' ')),
    mailroom: { ...FAST, takeoverMs: 600_000, onError: (e) => errors.push(e) },
  }), 'mailroom to start', 0);

  let stopPromise = null;
  try {
    const run = await clock.finish(rec.started, 'wake child to start', 0);
    const ready = await run.ready;
    assert.equal(ready.ok, true, `set-up: wake child and its descendant sleeper are ready (${JSON.stringify(ready)})`);
    const childPid = run.pid;
    const grandchildPid = run.lines.find((l) => Number.isInteger(l.descendant)).descendant;
    rec.extraPids.add(grandchildPid);
    assert.equal(isAlive(childPid), true, 'set-up: direct wake child is alive');
    assert.equal(isAlive(grandchildPid), true, 'set-up: descendant sleeper is alive');
    const beforeStop = leaseRow(ctx.store);
    assert.ok(beforeStop.holder !== null && beforeStop.heartbeat > 0, `set-up: sidecar holds lease (${JSON.stringify(beforeStop)})`);

    const stopAt = Date.now();
    stopPromise = sc.stop();
    const stop = settleWatch(stopPromise);
    await clock.runDue();

    // (a) Mailroom lease is released at once (at 0 ms of the test's clock), long before the 5 s wait cap.
    const atStop = leaseRow(ctx.store);
    assert.equal(atStop.holder, null, `mailroom lease released at once on stop() (${JSON.stringify(atStop)})`);
    assert.equal(atStop.heartbeat, 0, `mailroom lease released at once on stop() (${JSON.stringify(atStop)})`);

    // Immediately acquirable by another Lease while descendant still holds stdout/stderr open.
    const otherStore = openStore(path.join(homeMeta.dir, 'store.db'));
    s.onCleanup(() => otherStore.close());
    const newcomer = new Lease(otherStore, { holder: 'restarted-sidecar', takeoverMs: 600_000, renewMs: 60_000 });
    s.onCleanup(() => newcomer.release());
    assert.equal(newcomer.tryAcquire(), true, 'another Lease acquires immediately while descendant is still running');
    newcomer.release();

    // Direct wake child is sent SIGKILL at once and dies of it, even though the descendant keeps the pipes open.
    assert.deepEqual(run.kills, ['SIGKILL'], 'stop() sends the direct wake child SIGKILL at once');
    const exit = await run.exited;
    assert.equal(exit.signal, 'SIGKILL', `direct wake child died of SIGKILL (${JSON.stringify(exit)})`);
    assert.equal(isAlive(childPid), false, 'direct wake child killed promptly');

    // (b) stop() settles at its 5 s cap on the test's clock, not a millisecond
    // before, and does NOT wait for the descendant, whose pipes keep the round open.
    await watch(clock, stopAt + STOP_CAP_MS - 1 - Date.now(), (ms) => {
      assert.equal(stop.settled, false, `stop() waits for the in-flight round up to its cap, ${ms} ms after stop()`);
    });
    assert.equal(stop.settled, false, 'stop() has not settled 1 ms before its 5 s cap');
    await clock.advance(1);
    assert.equal(Date.now() - stopAt, STOP_CAP_MS, 'set-up: the test\'s clock is at the cap');
    assert.equal(stop.settled, true, 'stop() settled at its 5 s cap');
    await stopPromise;
    assert.equal(run.close, null, 'the round was still in flight (the descendant holds the pipes) when stop() settled');
    assert.deepEqual(sends.answers, [], 'the wake had not answered when stop() settled');
    assert.equal(isAlive(grandchildPid), true, 'descendant was still running when stop() settled at the 5 s cap');

    // Kill the descendant right after stop() closed the store, and confirm the late-settling round
    // throws no unhandled rejection and writes nothing.
    try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
    await run.closed;
    await clock.until(() => sends.answers.length === 1, 'the late round to end once the descendant let go of the pipes', 0);
    assert.deepEqual(sends.answers, ['unknown'], 'the stopped wake answers unknown');
    await clock.runDue();
    assert.deepEqual(
      unhandled,
      [],
      `no unhandled rejection when descendant exits after stop() closed store: ${unhandled.map((e) => e?.stack || String(e)).join('\n')}`,
    );
    await lookUntil(() => !isAlive(grandchildPid), `descendant ${grandchildPid} to be reaped after SIGKILL`);

    // (c) Claim and attempt count stay in store.db, notice stays unread, PreInvocation returns '{}'.
    assert.equal(rec.runs.length, 1, 'second chat was never woken');
    const wokenChat = readyLine(run).argv[2];
    const wokenIds = wokenChat === 'conv-kq' ? [nWake.id, nPassive.id].sort() : [nOps.id];
    const wokenPrimary = wokenChat === 'conv-kq' ? nWake.id : nOps.id;
    const skippedChat = wokenChat === 'conv-kq' ? 'conv-ops' : 'conv-kq';
    const skippedNotice = wokenChat === 'conv-kq' ? nOps.id : nWake.id;

    assert.deepEqual(claimedIds(ctx.store, wokenChat), wokenIds, 'announced claim stays in store.db');
    assert.equal(attemptCount(ctx.store, { messageId: wokenPrimary, chat: wokenChat, channel: CHANNEL }), 1, 'attempts count stays 1');
    for (const id of wokenIds) {
      assert.equal(noticeState(ctx.store, id), 'unread', `notice ${id} stays unread`);
    }
    assert.deepEqual(
      listUnread(ctx.store, { chat: wokenChat }).map((n) => n.messageId).sort(),
      wokenIds,
      'notices remain unread for inbox',
    );
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: wokenChat, invocationNum: 0 }), env: {}, home: homeMeta.home }),
      '{}',
      'PreInvocation at invocationNum 0 returns {}',
    );
    for (const line of logs) {
      for (const secret of [secretWake, secretPassive, secretOps]) {
        assert.ok(!line.includes(secret), `log line must not leak notice body: ${JSON.stringify(line)}`);
      }
    }
    assert.deepEqual(claimedIds(ctx.store, skippedChat), [], 'second chat has no claims');
    assert.equal(attemptCount(ctx.store, { messageId: skippedNotice, chat: skippedChat, channel: CHANNEL }), 0, 'second chat has 0 attempts');
    assert.equal(leaseHolder(ctx.store), null, 'lease remains released');
    assert.deepEqual(errors, [], 'no mailroom errors');

    // (d) Zero test processes remain running.
    assert.equal(isAlive(childPid), false, 'direct wake child is gone');
    assert.equal(isAlive(grandchildPid), false, 'descendant process is gone');
  } finally {
    for (const pid of rec.extraPids) {
      if (isAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    for (const run of rec.runs) run.child.kill('SIGKILL');
    await clock.finish(stopPromise ?? sc.stop(), 'sidecar descendant test cleanup', STOP_CAP_MS).catch(() => {});
  }
});

// ============================================================ /bin/ps in Antigravity gate

// Static probe: the gate's URL and the exited pid come in as arguments, so no
// value ever becomes part of its code (2027-01-01).
const GATE_PROBE = [
  'const [gateUrl, exitedPid] = process.argv.slice(2);',
  'const { parentExecutable } = await import(gateUrl);',
  'process.stdout.write(JSON.stringify({',
  '  pid: process.pid,',
  '  ppid: process.ppid,',
  '  ppidExe: parentExecutable(process.ppid),',
  '  invalidZero: parentExecutable(0),',
  '  invalidNeg: parentExecutable(-1),',
  '  invalidHigh: parentExecutable(999999999),',
  '  exitedExe: parentExecutable(Number(exitedPid)),',
  '}));',
  '',
].join('\n');

test('Antigravity gate parentExecutable(process.ppid) resolves under empty PATH="" and still returns null for invalid/exited pids', posixOnly, (t) => {
  requireProcessList({ tool: 'ps', pids: [process.pid, process.ppid] });
  const s = scratch(t, 'issue148-agy-gate-');
  const probe = path.join(s.dir, 'probe.mjs');
  const exitedPid = spawnSafe(REAL_NODE, ['-e', ''], {}, 'an empty node child').pid;
  assert.ok(Number.isInteger(exitedPid) && exitedPid > 1, 'set-up: captured exited pid');

  fs.writeFileSync(probe, GATE_PROBE);
  const probeArgs = [probe, GATE_URL, String(exitedPid)];

  // Positive contrast: with /bin on PATH, parentExecutable(process.ppid) succeeds.
  const withBin = spawnSafe(REAL_NODE, probeArgs, {
    env: { PATH: '/bin:/usr/bin' },
    encoding: 'utf8',
  }, 'the gate probe with /bin on PATH');
  assert.equal(withBin.error, undefined, withBin.error?.message);
  assert.equal(withBin.status, 0, `with /bin: stderr=${withBin.stderr}`);
  const ref = JSON.parse(withBin.stdout);
  assert.notEqual(ref.ppid, ref.pid, 'set-up: tests process.ppid distinct from process.pid');
  assert.equal(typeof ref.ppidExe, 'string', `contrast with /bin returned string: ${JSON.stringify(ref)}`);
  assert.ok(ref.ppidExe.length > 0, 'contrast executable path non-empty');

  // Target: with completely empty PATH="", parentExecutable(process.ppid) still resolves via /bin/ps.
  const emptyPath = spawnSafe(REAL_NODE, probeArgs, {
    env: { PATH: '' },
    encoding: 'utf8',
  }, 'the gate probe under PATH=""');
  assert.equal(emptyPath.error, undefined, emptyPath.error?.message);
  assert.equal(emptyPath.status, 0, `empty PATH: stderr=${emptyPath.stderr}`);
  const got = JSON.parse(emptyPath.stdout);
  assert.notEqual(got.ppid, got.pid, 'tested pid distinct from process.pid');
  assert.equal(typeof got.ppidExe, 'string', `parentExecutable(ppid) under PATH="" returned ${JSON.stringify(got.ppidExe)}`);
  assert.ok(got.ppidExe.length > 0, 'non-empty executable path under PATH=""');
  assert.equal(got.ppidExe, ref.ppidExe, 'matches result obtained with /bin on PATH');
  assert.equal(got.invalidZero, null, 'pid 0 -> null');
  assert.equal(got.invalidNeg, null, 'pid -1 -> null');
  assert.equal(got.invalidHigh, null, 'nonexistent pid -> null');
  assert.equal(got.exitedExe, null, 'exited pid -> null');
});
