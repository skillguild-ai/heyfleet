// Tests of the Antigravity sidecar waker
// (plugins/antigravity/sidecars/mailroom/waker.js):
//   - in-flight lease loss (every sendMessage outcome, including
//     re-acquisition under a new generation) and takeover between the
//     post-send check and the release commit.
//   - agentapiSender passes killSignal: 'SIGKILL' so a child process
//     that traps SIGTERM and exits 0 after the timeout resolves 'unknown'
//     and never counts as delivered.
//
// No real time decides a result here (rule of 2026-12-28: tests drive time
// themselves). The SIGTERM-trap cases keep a real child and execFile's real
// timeout, but fix the order: the timeout is 1 ms, and the test holds its own
// event loop synchronously, right after the spawn, until the child has
// installed its SIGTERM trap and written its ready file. A held loop cannot
// fire execFile's timer, so the kill always comes after the trap is in place,
// and a wrong killSignal shows as a child that exits 0 (answer true). The
// children stay alive on their open stdin pipe, with no timer of their own.
// The prompt-exit contrasts use a timeout no run reaches, so the child's own
// exit decides.
//
// The options are checked before any child starts, so a missing or wrong
// timeout or killSignal fails on an assertion, not by hanging. On the default
// run, the test gives the sender an execFile whose promisify.custom records the
// options and starts the real child through Node's promisified execFile; one
// case gives nothing at all, so Node's own execFile still runs, and the test
// sees its child on Node's 'child_process' diagnostics channel. In every
// real-child case, setTimeout and setInterval are held on a mocked clock (it
// does not reach execFile's own timeout timer), the sender must start its
// child within a few event-loop turns, and it must have settled one
// setImmediate turn after the child's 'close' event: a delay added before the
// child starts or after it finished never ends, and fails an assertion.
//
// Every other case holds setTimeout and setInterval too, before any lease
// exists, and what it gives the waker ends in promise steps alone (stand-ins
// and the synchronous store): each round and answer must settle within a few
// event-loop turns with no tick, and a send that the test holds must be
// reached within a few turns. One that does not is an assertion, not a hang
// (2027-01-01).
//
// The intruder Lease reads its clock from the stored heartbeat
// (heartbeat + 1), so it takes over on its first try with no wait for the
// real clock to pass the round lease's heartbeat.
//
// Spec: docs/design.md (mailroom lease and
//   wake table) and openspec/specs/harness-plugins/spec.md ("Antigravity plugin in the
//   desktop app only"). Pattern: test/core/copilot-waker.test.js.
//
// Node 26 built-ins only; all scratch files stay under <repo>/.tmp via
// scratch(t, ...); never runs the real `agentapi` binary or touches the
// Antigravity app, ~/.gemini, or ~/.heyfleet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import dc from 'node:diagnostics_channel';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { Lease } from '../../../core/lease.js';
import { openStore } from '../../../core/store.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE } from '../../core/helpers/messages.js';
import {
  loadWaker, loadPreInvocation,
  antigravityStore, setIdentity, preInvocationInput, hintEnvelope, unreadLine,
  sendRecorder, checkRecorder,
} from './helpers.js';

const realExecFile = promisify(execFile);
const NOW = T0 + 5 * MINUTE;
const FAKE_EXE = '/Applications/Antigravity.app/Contents/Resources/bin/antigravity';
const LEASE_LOST_RE = /\blease\b.*\blost\b|\blost\b.*\blease\b/i;
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };
// A timeout that no run of this file reaches (ten times the longest test limit).
const NEVER_MS = 10 * 30_000;

// Holds this process's event loop until `file` exists, polling synchronously.
// While it holds, no timer of this process can fire. The bound is only a safety
// limit: a child that never gets ready gives the run no result.
function holdLoopUntil(file, what) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 2000; i += 1) {
    if (fs.existsSync(file)) return;
    Atomics.wait(cell, 0, 0, 5);
  }
  throw new Error(`${what}: the child never wrote its ready file ${file}; this run has no result`);
}

// Child code (CommonJS, for node -e) of the SIGTERM-trap children. It is static
// text: the ready file's path comes in as the child's first argument, so no
// data ever becomes part of the source. After setting its trap, a child stays
// alive on its stdin pipe and writes the ready file whole: a temp file renamed
// to it, so its existence means it is complete.
const STAY_AND_WRITE_READY = [
  'process.stdin.resume();',
  "const fs = process.getBuiltinModule('node:fs');",
  'const ready = process.argv[1];',
  "fs.writeFileSync(ready + '.tmp', '');",
  "fs.renameSync(ready + '.tmp', ready);",
].join(' ');
const TRAP_EXIT_AT_ONCE = `process.on('SIGTERM', () => process.exit(0)); ${STAY_AND_WRITE_READY}`;
const TRAP_EXIT_TURNS_LATER = `process.on('SIGTERM', () => setImmediate(() => setImmediate(() => process.exit(0)))); ${STAY_AND_WRITE_READY}`;

// The record of the child that one run starts: its call, the child, an error
// thrown inside the run (agentapiSender turns a throw into false, so the test
// throws it again), and `closed`, which resolves on the child's 'close' event,
// or at once when the run threw.
function childRecord() {
  const rec = { seen: [], children: [], error: null };
  rec.closed = new Promise((resolve) => { rec.markClosed = resolve; });
  return rec;
}

function keepError(rec, fn) {
  try {
    return fn();
  } catch (error) {
    rec.error = error;
    rec.markClosed();
    throw error;
  }
}

// Checked before any child starts, so a missing or wrong timeout fails on an
// assertion, not by hanging.
function assertRunOptions(options, timeoutMs) {
  assert.equal(options?.timeout, timeoutMs, `the child gets timeout: ${timeoutMs}`);
  assert.equal(options?.killSignal, 'SIGKILL', 'the child gets killSignal: SIGKILL');
  assert.equal(options?.shell, false, 'the child gets shell: false');
}

// Starts the real child through Node's promisified execFile; with readyFile,
// holds the loop until the child is ready.
function startChild(rec, file, args, options, readyFile) {
  const pending = realExecFile(file, args, options);
  rec.children.push(pending.child);
  pending.child.once('close', () => rec.markClosed());
  if (readyFile) holdLoopUntil(readyFile, 'child');
  return pending;
}

// A run stand-in that runs `script` in a real Node child. A readyFile is also
// the child's first argument, so the child writes the very file the loop is
// held for.
function surrogateRun({ script, timeoutMs, readyFile }) {
  const rec = childRecord();
  const childArgs = readyFile ? ['-e', script, readyFile] : ['-e', script];
  rec.run = (file, args, options) => {
    rec.seen.push([file, args, options]);
    return keepError(rec, () => {
      assertRunOptions(options, timeoutMs);
      return startChild(rec, process.execPath, childArgs, options, readyFile);
    });
  };
  return rec;
}

// An execFile for agentapiSender's default run, promisify(execFile). Its
// promisify.custom records (file, args, options), checks the options and starts
// the real child through Node's promisified execFile, so the default run is the
// real one. With `fake`, it starts no child and answers as an exit 0.
function execRecorder({ timeoutMs, readyFile, fake = false }) {
  const rec = childRecord();
  rec.execFile = () => keepError(rec, () => {
    throw new Error('the default run must be the promisified execFile');
  });
  rec.execFile[promisify.custom] = (file, args, options) => {
    rec.seen.push([file, args, options]);
    return keepError(rec, () => {
      assertRunOptions(options, timeoutMs);
      if (fake) return Promise.resolve({ stdout: '', stderr: '' });
      return startChild(rec, file, args, options, readyFile);
    });
  };
  return rec;
}

function killLeft(children) {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

// The children that Node's own execFile makes from now on, seen on the
// 'child_process' diagnostics channel, on which Node publishes each new child
// process. A run with no injection at all then still gives the test its child
// and the child's 'close' (2027-01-01).
function childrenOfExecFile(t) {
  const rec = childRecord();
  const onChild = ({ process: child }) => {
    rec.children.push(child);
    child.once('close', () => rec.markClosed());
  };
  dc.subscribe('child_process', onChild);
  t.after(() => {
    dc.unsubscribe('child_process', onChild);
    killLeft(rec.children);
  });
  return rec;
}

// setTimeout and setInterval on a clock that never moves; setImmediate stays real.
// A delay that the sender or a round adds then never ends. A case holds them
// before anything takes a lease: a Lease starts its renewal timer when it is
// taken, and that timer must be made and cleared on the same clock, or a real
// one outlives the case (2027-01-01).
const holdTimers = (t) => t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

// The real setImmediate, kept before any test holds the timers.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const TURNS = 10;

// Waits for done() over at most `turns` event-loop turns, with no tick of the
// held clock. One that does not come is an assertion, not a hang (2027-01-01).
async function turnsUntil(done, what, turns = TURNS) {
  for (let i = 0; i < turns && !done(); i += 1) await turn();
  assert.ok(done(), `${what}: not within ${turns} event-loop turns, with the clock held`);
}

// The result of `promise` (a wakeDue round or an answer), which must settle
// within a few event-loop turns with no tick of the held clock (2027-01-01).
async function settles(promise, what, turns = TURNS) {
  let settled = false;
  const mark = () => { settled = true; };
  const result = Promise.resolve(promise);
  result.then(mark, mark);
  await turnsUntil(() => settled, `${what} settles`, turns);
  return result;
}

// Asserts that `promise` (the sender's answer, or a wakeDue round) has settled
// one setImmediate turn after the child's 'close' event. The child starts in
// the sender's first step, so a sender that puts it off on the held clock never
// starts it: an assertion after a few turns, not a hang. The sender's own steps
// after the 'close' are promise steps only (execFile's close handler resolves
// its promise, the sender maps the result), and all promise steps run before
// the next setImmediate turn. A delay on the held clock does not.
async function assertSettlesOnClose(rec, promise, what) {
  let settled = false;
  const mark = () => { settled = true; };
  promise.then(mark, mark);
  await turnsUntil(() => rec.children.length > 0 || rec.error !== null || settled, `${what} starts its child`);
  await Promise.race([rec.closed, promise.catch(() => {})]);
  if (rec.error) throw rec.error;
  await turn();
  assert.equal(settled, true, `${what} settles once the child has closed, with no further delay`);
}

function world(t, prefix = 'issue98-wake-') {
  holdTimers(t);
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const ctx = antigravityStore(s, home);
  const take = (chat, name, chatName = 'home') => setIdentity(ctx.store, chat, name, chatName);
  return { s, home, ctx, store: ctx.store, take };
}

function intruderOn(s, file) {
  const other = openStore(file);
  s.onCleanup(() => other.close());
  // Always just after the stored heartbeat, read at call time: with takeoverMs 0
  // the takeover (heartbeat < now) wins on the first try.
  const stored = other.db.prepare('SELECT heartbeat FROM lease WHERE one = 1');
  const clock = () => Number(stored.get().heartbeat) + 1;
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20, clock });
  s.onCleanup(() => intruder.release());
  return { other, intruder };
}

function watchLease(real, { afterCommit, check } = {}) {
  let commitDepth = 0;
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          commitDepth += 1;
          let result;
          try {
            result = target.commit(fn);
          } finally {
            commitDepth -= 1;
          }
          afterCommit?.(result);
          return result;
        };
      }
      if (prop === 'check' && check) {
        return () => check(() => target.check(), { inCommit: commitDepth > 0 });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function snapshot(store) {
  const all = (sql) => store.db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    announced: all('SELECT message_id, chat_id FROM announced ORDER BY chat_id, message_id'),
    attempts: all('SELECT message_id, chat_id, channel, count FROM attempts ORDER BY chat_id, message_id, channel'),
    state: all('SELECT key, value FROM state ORDER BY key'),
    messages: all('SELECT message_id, state FROM messages ORDER BY message_id'),
    chats: all('SELECT chat_id, bot, name FROM chats ORDER BY chat_id'),
    totalChanges: Number(store.db.prepare('SELECT total_changes() AS n').get().n),
  };
}

function claimedIds(store, chat) {
  return store.db
    .prepare('SELECT message_id FROM announced WHERE chat_id = ? ORDER BY message_id')
    .all(chat)
    .map((row) => row.message_id);
}

function logRecorder() {
  const lines = [];
  return { lines, log: (...args) => lines.push(args.join(' ')) };
}

function assertOneLine(lines, secrets = []) {
  assert.equal(lines.length, 1, `exactly one log line: ${JSON.stringify(lines)}`);
  const line = lines[0];
  assert.ok(!line.trim().includes('\n'), `single line without newline: ${JSON.stringify(line)}`);
  for (const secret of secrets) {
    assert.ok(!line.includes(secret), `no notice body text in log: ${line}`);
  }
}

// A sendMessage whose call number pauseOnCall waits until the test releases or
// fails it. reached() says that call has begun: a round that never reaches it
// is seen by turnsUntil, not awaited forever (2027-01-01).
function pausedSend({ pauseOnCall = 1, later = true } = {}) {
  const calls = [];
  let resolveGate;
  let rejectGate;
  const gate = new Promise((resolve, reject) => {
    resolveGate = resolve;
    rejectGate = reject;
  });
  const sendMessage = async (chat, message) => {
    calls.push([chat, message]);
    if (calls.length === pauseOnCall) return gate;
    return later;
  };
  return {
    calls,
    sendMessage,
    reached: () => calls.length >= pauseOnCall,
    release: (answer = true) => resolveGate(answer),
    fail: (error = new Error('send failed')) => rejectGate(error),
  };
}

// ============================================================ SIGKILL on timeout

test('agentapiSender passes killSignal: SIGKILL (with shell: false and timeout) to run and maps outcomes', async (t) => {
  const { agentapiSender } = await loadWaker();
  holdTimers(t);
  const answer = (promise) => settles(promise, 'the answer');
  const runs = [];
  const run = async (...args) => {
    runs.push(args);
    return { stdout: '{}', stderr: '' };
  };
  const msg = 'heyfleet: 1 unread for kq. Check inbox; "quoted" $HOME';
  const send = agentapiSender({ exe: FAKE_EXE, run, timeoutMs: 2345 });
  assert.equal(await answer(send('conv-99', msg)), true);
  assert.equal(runs.length, 1);
  const [file, argv, opts] = runs[0];
  assert.equal(file, FAKE_EXE);
  assert.deepEqual(argv, ['agentapi', 'send-message', 'conv-99', msg]);
  assert.equal(opts.shell, false);
  assert.equal(opts.timeout, 2345);
  assert.equal(opts.killSignal, 'SIGKILL', 'timeout must kill with SIGKILL');

  // Default timeout also passes killSignal: 'SIGKILL' and shell: false.
  const defaultRuns = [];
  assert.equal(
    await answer(agentapiSender({ exe: FAKE_EXE, run: async (...a) => { defaultRuns.push(a); return {}; } })('conv-1', 'm')),
    true,
  );
  assert.equal(defaultRuns[0][2].timeout, 15000);
  assert.equal(defaultRuns[0][2].shell, false);
  assert.equal(defaultRuns[0][2].killSignal, 'SIGKILL');

  // Outcome mapping contrasts.
  const err = (props) => Object.assign(new Error('Command failed'), props);
  assert.equal(
    await answer(agentapiSender({ exe: FAKE_EXE, run: async () => { throw err({ killed: true, signal: 'SIGKILL', code: null }); } })('conv-1', 'm')),
    'unknown',
    'killed with SIGKILL -> unknown',
  );
  assert.equal(
    await answer(agentapiSender({ exe: FAKE_EXE, run: async () => { throw err({ killed: false, signal: 'SIGKILL', code: null }); } })('conv-1', 'm')),
    'unknown',
    'signal termination without confirmed exit -> unknown',
  );
  assert.equal(
    await answer(agentapiSender({ exe: FAKE_EXE, run: async () => { throw err({ code: 1, killed: false, signal: null }); } })('conv-1', 'm')),
    false,
    'non-zero exit -> false',
  );
  assert.equal(
    await answer(agentapiSender({ exe: FAKE_EXE, run: async () => { throw err({ code: 'ENOENT' }); } })('conv-1', 'm')),
    false,
    'spawn error -> false',
  );
  assert.equal(
    await answer(agentapiSender({ exe: FAKE_EXE, run: () => { throw new Error('boom'); } })('conv-1', 'm')),
    false,
    'sync throw -> false',
  );

  // Missing / non-absolute exe rejected without calling run.
  let ran = false;
  for (const badExe of [null, undefined, '', 'antigravity', './agentapi']) {
    assert.equal(
      await answer(agentapiSender({ exe: badExe, run: async () => { ran = true; return {}; } })('conv-1', 'm')),
      false,
      `rejects exe ${String(badExe)}`,
    );
  }
  assert.equal(ran, false, 'run never called for bad exe');
});

test('agentapiSender resolves unknown when a real surrogate child traps SIGTERM and exits 0 after the timeout (never counts as delivered)', { timeout: 20_000 }, async (t) => {
  const { agentapiSender } = await loadWaker();
  const cases = [
    ['exits 0 at once on SIGTERM', TRAP_EXIT_AT_ONCE, 1, 'unknown'],
    ['exits 0 a few event-loop turns after SIGTERM', TRAP_EXIT_TURNS_LATER, 1, 'unknown'],
    ['contrast: exits 0 by itself, before a timeout no run reaches', null, NEVER_MS, true],
  ];
  for (const [what, trapScript, timeoutMs, expected] of cases) {
    await t.test(what, async (st) => {
      const s = scratch(st, 'issue98-surrogate-');
      const readyFile = trapScript ? path.join(s.dir, 'child.ready') : null;
      const script = trapScript ?? 'process.exit(0);';
      const rec = surrogateRun({ script, timeoutMs, readyFile });
      st.after(() => killLeft(rec.children));
      holdTimers(st);
      const pending = agentapiSender({ exe: FAKE_EXE, run: rec.run, timeoutMs })('conv-1', 'heyfleet: 1 unread for kq');
      await assertSettlesOnClose(rec, pending, 'the sender');
      const answer = await pending;
      assert.equal(rec.seen.length, 1, 'run once');
      assert.equal(rec.seen[0][0], FAKE_EXE);
      assert.deepEqual(rec.seen[0][1], ['agentapi', 'send-message', 'conv-1', 'heyfleet: 1 unread for kq']);
      assert.equal(answer, expected, `${what}: expected ${String(expected)}, got ${String(answer)}`);
      const [child] = rec.children;
      if (expected === true) {
        assert.equal(child.exitCode, 0, 'contrast: the child exited 0 by itself');
        assert.equal(child.signalCode, null, 'contrast: no signal ended the child');
      } else {
        assert.equal(child.signalCode, 'SIGKILL', 'the timeout ended the child with SIGKILL, not when the child chose to exit');
      }
    });
  }
});

test('agentapiSender with its default run (real executable script in scratch) passes timeout and SIGKILL to execFile, kills a SIGTERM-trapping child with SIGKILL and resolves unknown', posixOnly, async (t) => {
  const { agentapiSender } = await loadWaker();
  const s = scratch(t, 'issue98-agentapi-sigkill-');
  const childScript = path.join(s.dir, 'child.mjs');
  const exe = path.join(s.dir, 'fake-antigravity');
  const msg = 'heyfleet: 1 unread for kq';
  const argv = (chat) => ['agentapi', 'send-message', chat, msg];

  fs.writeFileSync(
    childScript,
    [
      "import fs from 'node:fs';",
      'fs.writeFileSync(process.env.PID_FILE, String(process.pid));',
      'fs.writeFileSync(process.env.ARGS_FILE, JSON.stringify(process.argv.slice(2)));',
      "if (process.env.MODE === 'ok') process.exit(0);",
      "process.on('SIGTERM', () => process.exit(0));",
      'process.stdin.resume();',
      "fs.writeFileSync(process.env.READY_FILE + '.tmp', '');",
      "fs.renameSync(process.env.READY_FILE + '.tmp', process.env.READY_FILE);",
      '',
    ].join('\n'),
  );
  // Static, like the child code: the two paths come in through the environment,
  // so no value becomes part of the script (2027-01-01).
  fs.writeFileSync(exe, '#!/bin/sh\nexec "$STAND_IN_NODE" "$STAND_IN_SCRIPT" "$@"\n');
  fs.chmodSync(exe, 0o755);

  const pidFiles = [];
  t.after(() => {
    for (const pidFile of pidFiles) {
      if (!fs.existsSync(pidFile)) continue;
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
      }
    }
  });
  // Files and env of one run of the executable.
  const runFiles = (name, mode) => {
    const files = {
      pidFile: path.join(s.dir, `${name}.pid`),
      argsFile: path.join(s.dir, `${name}.args.json`),
      readyFile: path.join(s.dir, `${name}.ready`),
    };
    pidFiles.push(files.pidFile);
    const env = {
      ...process.env,
      STAND_IN_NODE: process.execPath,
      STAND_IN_SCRIPT: childScript,
      PID_FILE: files.pidFile,
      ARGS_FILE: files.argsFile,
      READY_FILE: files.readyFile,
      MODE: mode,
    };
    return { ...files, env };
  };
  const readArgs = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

  await t.test('traps SIGTERM: the default run gets timeout 1 and SIGKILL, the child is killed, the answer is unknown', async (st) => {
    const f = runFiles('trap', 'trap');
    const rec = execRecorder({ timeoutMs: 1, readyFile: f.readyFile });
    st.after(() => killLeft(rec.children));
    holdTimers(st);
    const pending = agentapiSender({ exe, env: f.env, execFile: rec.execFile, timeoutMs: 1 })('conv-sigkill', msg);
    await assertSettlesOnClose(rec, pending, 'the sender');
    const answer = await pending;
    assert.equal(rec.seen.length, 1, 'the default run started the child through the given execFile, once');
    assert.equal(rec.seen[0][0], exe);
    assert.deepEqual(rec.seen[0][1], argv('conv-sigkill'));
    assert.equal(answer, 'unknown', 'SIGTERM-trapping child must resolve unknown, never true');
    assert.equal(rec.children[0].signalCode, 'SIGKILL', 'the timeout ended the child with SIGKILL');
    const pid = Number(fs.readFileSync(f.pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 0, `set-up: the child wrote its pid (${pid})`);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the child is gone once the answer resolves');
    assert.deepEqual(readArgs(f.argsFile), argv('conv-sigkill'));
  });

  await t.test('contrast: exits 0 by itself, before a timeout no run reaches: the answer is true', async (st) => {
    const f = runFiles('ok', 'ok');
    const rec = execRecorder({ timeoutMs: NEVER_MS });
    st.after(() => killLeft(rec.children));
    holdTimers(st);
    const pending = agentapiSender({ exe, env: f.env, execFile: rec.execFile, timeoutMs: NEVER_MS })('conv-ok', msg);
    await assertSettlesOnClose(rec, pending, 'the sender');
    assert.equal(await pending, true, 'contrast: prompt exit 0 resolves true');
    assert.equal(rec.seen.length, 1, 'the default run started the child through the given execFile, once');
    assert.equal(rec.children[0].exitCode, 0, 'contrast: the child exited 0 by itself');
    assert.deepEqual(readArgs(f.argsFile), argv('conv-ok'));
  });

  await t.test('no timeoutMs given: the default run gets timeout 15000 and SIGKILL', async (st) => {
    const f = runFiles('default-timeout', 'ok');
    // Starts no child: a real 15 s timeout must not decide anything here.
    const rec = execRecorder({ timeoutMs: 15000, fake: true });
    holdTimers(st);
    const answer = await settles(agentapiSender({ exe, env: f.env, execFile: rec.execFile })('conv-default', msg), 'the sender');
    if (rec.error) throw rec.error;
    assert.equal(rec.seen.length, 1, 'the default run called the given execFile, once');
    assert.equal(rec.seen[0][2].timeout, 15000);
    assert.equal(rec.seen[0][2].killSignal, 'SIGKILL');
    assert.equal(answer, true, 'exit 0 resolves true');
  });

  await t.test("no injection at all (Node's own execFile): exits 0 by itself, the answer is true", async (st) => {
    const f = runFiles('plain', 'ok');
    const rec = childrenOfExecFile(st);
    holdTimers(st);
    const pending = agentapiSender({ exe, env: f.env, timeoutMs: NEVER_MS })('conv-plain', msg);
    await assertSettlesOnClose(rec, pending, 'the sender');
    assert.equal(await pending, true);
    assert.equal(rec.children.length, 1, "Node's own execFile started one child");
    assert.equal(rec.children[0].exitCode, 0, 'contrast: the child exited 0 by itself');
    assert.deepEqual(readArgs(f.argsFile), argv('conv-plain'));
  });
});

test('wakeDue with agentapiSender and a SIGTERM-trapping child yields unknown, logs one timeout line (not lease-lost), keeps the claim, and leaves notice unread', { timeout: 20_000 }, async (t) => {
  const { wakeDue, agentapiSender, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = world(t, 'issue98-sigkill-wakedue-');
  w.take('conv-1', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'SECRET-SIGTERM-BODY' }]);

  const readyFile = path.join(w.s.dir, 'child.ready');
  const rec = surrogateRun({ script: TRAP_EXIT_AT_ONCE, timeoutMs: 1, readyFile });
  t.after(() => killLeft(rec.children));

  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const sendMessage = agentapiSender({ exe: FAKE_EXE, run: rec.run, timeoutMs: 1 });
  const logged = logRecorder();
  // world() has held the timers since before the seed lease was taken.
  const round = wakeDue(w.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage,
    now: NOW,
    log: logged.log,
  });
  await assertSettlesOnClose(rec, round, 'the wakeDue round');
  const res = await round;

  assert.equal(rec.children.length, 1, 'one child spawned');
  assert.equal(rec.children[0].signalCode, 'SIGKILL', 'the timeout ended the child with SIGKILL');
  assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: false, unknown: true }]);
  assertOneLine(logged.lines, ['SECRET-SIGTERM-BODY']);
  assert.ok(!LEASE_LOST_RE.test(logged.lines[0]), `timeout line must not be a lease-lost message: ${logged.lines[0]}`);
  assert.deepEqual(claimedIds(w.store, 'conv-1'), [made.id], 'announced claim is kept');
  assert.equal(attemptCount(w.store, { messageId: made.id, chat: 'conv-1', channel: CHANNEL }), 1);

  // PreInvocation at invocationNum 0 does not double-hint.
  assert.equal(
    preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
    '{}',
  );
  // Notice stays unread for inbox.
  assert.deepEqual(readAll(w.store, { chat: 'conv-1', now: NOW + 200 }).map((x) => x.messageId), [made.id]);

  // Does not retry on a subsequent wakeDue round.
  const send2 = sendRecorder(true);
  assert.deepEqual(
    await settles(wakeDue(w.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send2.sendMessage, now: NOW + 300, log: () => {} }), 'the next round'),
    [],
  );
  assert.deepEqual(send2.calls, []);
});

// ============================================================ in-flight lease loss

async function lossInFlight(t, settle, { reacquire = false } = {}) {
  const { wakeDue, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = world(t, 'issue98-inflight-');
  w.take('conv-a', 'alpha');
  w.take('conv-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const idOf = { 'conv-a': made[0].id, 'conv-z': made[1].id };
  const nameOf = { 'conv-a': 'alpha', 'conv-z': 'zeta' };
  const lease = w.ctx.lease;
  const { other, intruder } = intruderOn(w.s, w.ctx.file);
  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const q = pausedSend({ later: true });
  const logged = logRecorder();

  const round = wakeDue(w.store, {
    lease,
    checkChat: check.checkChat,
    sendMessage: q.sendMessage,
    now: NOW,
    log: logged.log,
  });
  await turnsUntil(q.reached, 'set-up: the round reaches its first send');
  const first = q.calls[0][0];
  const second = first === 'conv-a' ? 'conv-z' : 'conv-a';
  const generation = lease.generation;

  assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes the lease while sendMessage is in flight');
  if (reacquire) {
    intruder.release();
    assert.equal(lease.check(), false, 'set-up: round lease sees the takeover');
    assert.equal(lease.tryAcquire(), true, 'set-up: same Lease object re-acquires');
    assert.equal(lease.held, true, 'set-up: held again');
    assert.notEqual(lease.generation, generation, 'set-up: under a new generation');
  }

  const before = snapshot(w.store);
  assert.ok(claimedIds(w.store, first).includes(idOf[first]), 'set-up: first chat claimed before send');
  assert.deepEqual(logged.lines, [], 'set-up: nothing logged before send settles');

  if (settle.kind === 'reject') q.fail(settle.error);
  else q.release(settle.value);

  const result = await settles(round, 'the round after its send');
  assertOneLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
  assert.match(logged.lines[0], LEASE_LOST_RE, `single log line must mention lost lease: ${logged.lines[0]}`);
  assert.ok(Array.isArray(result), 'resolves with an array');
  assert.ok(!result.some((entry) => entry.chat === first), 'interrupted chat is not in result');
  assert.ok(!result.some((entry) => entry.chat === second), 'later chat is not in result');
  assert.deepEqual(check.calls, [first], 'checkChat not called for any further chat');
  assert.deepEqual(q.calls.map(([chat]) => chat), [first], 'sendMessage not called for any further chat');
  assert.deepEqual(snapshot(w.store), before, 'nothing written in store after takeover');
  assert.ok(claimedIds(w.store, first).includes(idOf[first]), 'first chat claim stays');
  assert.equal(attemptCount(w.store, { messageId: idOf[second], chat: second, channel: CHANNEL }), 0, 'second chat attempt count remains 0');

  // PreInvocation at invocationNum 0 for the interrupted chat does not double-hint.
  assert.equal(
    preInvocationFor({ input: preInvocationInput({ conversationId: first, invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
    '{}',
  );

  return { w, other, intruder, first, second, nameOf };
}

test('lease lost while sendMessage is in flight and send fails (false): logs one lease line, writes nothing after takeover, skips further chats, and new holder wakes the rest', async (t) => {
  const { wakeDue } = await loadWaker();
  const { other, intruder, second, nameOf } = await lossInFlight(t, { kind: 'value', value: false });

  // The new lease holder wakes the unprocessed second chat and does not re-wake the first.
  const check2 = checkRecorder({ status: 'open', runState: 'IDLE' });
  const send2 = sendRecorder(true);
  const taken = await settles(wakeDue(other, {
    lease: intruder,
    checkChat: check2.checkChat,
    sendMessage: send2.sendMessage,
    now: NOW + 1000,
    log: () => {},
  }), "the new holder's round");
  assert.deepEqual(taken, [{ name: nameOf[second], chat: second, ok: true }]);
  assert.deepEqual(check2.calls, [second]);
  assert.deepEqual(send2.calls.map(([chat]) => chat), [second]);
});

test('lease lost while sendMessage is in flight and send succeeds (true), times out (unknown), rejects, or throws synchronously: logs one lease line, writes nothing, skips further chats', async (t) => {
  await t.test('true', async (st) => {
    await lossInFlight(st, { kind: 'value', value: true });
  });
  await t.test('unknown', async (st) => {
    await lossInFlight(st, { kind: 'value', value: 'unknown' });
  });
  await t.test('rejects', async (st) => {
    await lossInFlight(st, { kind: 'reject', error: new Error('send failed') });
  });
  await t.test('throws synchronously after takeover', async (st) => {
    const { wakeDue, CHANNEL } = await loadWaker();
    const { preInvocationFor } = await loadPreInvocation();
    const w = world(st, 'issue98-inflight-sync-');
    w.take('conv-a', 'alpha');
    w.take('conv-z', 'zeta');
    const made = await w.ctx.seed([
      { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
      { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
    ]);
    const idOf = { 'conv-a': made[0].id, 'conv-z': made[1].id };
    const { intruder } = intruderOn(w.s, w.ctx.file);

    const check = checkRecorder({ status: 'open', runState: 'IDLE' });
    const sent = [];
    const logged = logRecorder();
    let before = null;
    const sendMessage = (chat, msg) => {
      sent.push([chat, msg]);
      assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes lease during sync send');
      before = snapshot(w.store);
      throw new Error('sync boom');
    };

    const result = await settles(wakeDue(w.store, {
      lease: w.ctx.lease,
      checkChat: check.checkChat,
      sendMessage,
      now: NOW,
      log: logged.log,
    }), 'the round');
    assert.ok(before, 'set-up: takeover occurred during sendMessage');
    const first = sent[0][0];
    const second = first === 'conv-a' ? 'conv-z' : 'conv-a';
    assert.ok(Array.isArray(result));
    assert.ok(!result.some((e) => e.chat === first || e.chat === second));
    assert.deepEqual(check.calls, [first]);
    assert.deepEqual(sent.map(([c]) => c), [first]);
    assert.deepEqual(snapshot(w.store), before, 'nothing written after takeover');
    assert.equal(attemptCount(w.store, { messageId: idOf[second], chat: second, channel: CHANNEL }), 0);
    assertOneLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
    assert.match(logged.lines[0], LEASE_LOST_RE, `single log line must mention lost lease: ${logged.lines[0]}`);
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: first, invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
      '{}',
    );
  });
});

test('lease lost mid-round after an earlier chat succeeded: returns only the completed chat, excludes interrupted and later chats, logs one lease line', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();
  const w = world(t, 'issue98-midround-');
  w.take('conv-a', 'alpha');
  w.take('conv-m', 'middle');
  w.take('conv-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'alpha body' },
    { n: 2, toBot: 'middle', wake: true, body: 'middle body' },
    { n: 3, toBot: 'zeta', wake: true, body: 'zeta body' },
  ]);
  const idOf = { 'conv-a': made[0].id, 'conv-m': made[1].id, 'conv-z': made[2].id };
  const nameOf = { 'conv-a': 'alpha', 'conv-m': 'middle', 'conv-z': 'zeta' };
  const allChats = ['conv-a', 'conv-m', 'conv-z'];
  const { intruder } = intruderOn(w.s, w.ctx.file);

  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const q = pausedSend({ pauseOnCall: 2, later: true });
  const logged = logRecorder();

  const round = wakeDue(w.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: q.sendMessage,
    now: NOW,
    log: logged.log,
  });
  await turnsUntil(q.reached, 'set-up: the round reaches its second send');
  const completed = q.calls[0][0];
  const interrupted = q.calls[1][0];
  const untouched = allChats.find((c) => c !== completed && c !== interrupted);

  assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes the lease during the second send');
  const before = snapshot(w.store);
  q.release(true);

  const result = await settles(round, 'the round after its second send');
  assert.deepEqual(result, [{ name: nameOf[completed], chat: completed, ok: true }]);
  assert.deepEqual(check.calls, [completed, interrupted], 'third chat was never checked');
  assert.deepEqual(q.calls.map(([c]) => c), [completed, interrupted], 'third chat was never sent');
  assert.deepEqual(snapshot(w.store), before, 'nothing written after takeover');
  assert.equal(attemptCount(w.store, { messageId: idOf[untouched], chat: untouched, channel: CHANNEL }), 0);
  assertOneLine(logged.lines, ['alpha body', 'middle body', 'zeta body']);
  assert.match(logged.lines[0], LEASE_LOST_RE, `single log line must mention lost lease: ${logged.lines[0]}`);
});

test('lease lost and re-acquired by the same Lease object (new generation) while sendMessage is in flight: old round logs one lease line, writes nothing, skips further chats for every outcome', async (t) => {
  const { wakeDue } = await loadWaker();
  for (const [label, settle] of [
    ['false', { kind: 'value', value: false }],
    ['true', { kind: 'value', value: true }],
    ['unknown', { kind: 'value', value: 'unknown' }],
    ['rejects', { kind: 'reject', error: new Error('send failed') }],
  ]) {
    await t.test(label, async (st) => {
      const { w, second, nameOf } = await lossInFlight(st, settle, { reacquire: true });
      if (label === 'false') {
        // Contrast: the same Lease object (now holding the new generation) can wake the remaining chat in a new round.
        const check2 = checkRecorder({ status: 'open', runState: 'IDLE' });
        const send2 = sendRecorder(true);
        const nextRound = await settles(wakeDue(w.store, {
          lease: w.ctx.lease,
          checkChat: check2.checkChat,
          sendMessage: send2.sendMessage,
          now: NOW + 1000,
          log: () => {},
        }), 'the next round');
        assert.deepEqual(nextRound, [{ name: nameOf[second], chat: second, ok: true }]);
        assert.deepEqual(check2.calls, [second]);
        assert.deepEqual(send2.calls.map(([c]) => c), [second]);
      }
    });
  }
});

// ============================================================ lease lost after claim commit, before sendMessage

test('lease lost after claim commit and before sendMessage (taken over or re-acquired under a new generation): logs one lease-lost line, does not send, writes nothing after takeover, skips further chats', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();

  for (const [label, reacquire] of [
    ['taken over by another Lease', false],
    ['lost and re-acquired by same Lease under new generation', true],
  ]) {
    await t.test(label, async (st) => {
      const w = world(st, 'issue98-pre-send-loss-');
      w.take('conv-a', 'alpha');
      w.take('conv-z', 'zeta');
      const made = await w.ctx.seed([
        { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
        { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
      ]);
      const idOf = { 'conv-a': made[0].id, 'conv-z': made[1].id };
      const nameOf = { 'conv-a': 'alpha', 'conv-z': 'zeta' };
      const pairs = [[made[0].id, 'conv-a'], [made[1].id, 'conv-z']];
      const tried = () => pairs.filter(([id, chat]) => attemptCount(w.store, { messageId: id, chat, channel: CHANNEL }) > 0);

      const real = w.ctx.lease;
      const { other, intruder } = intruderOn(w.s, w.ctx.file);

      let after = null;
      const lease = watchLease(real, {
        afterCommit: () => {
          if (after || tried().length === 0) return;
          const generation = real.generation;
          assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes lease right after claim commit');
          if (reacquire) {
            intruder.release();
            assert.equal(real.check(), false, 'set-up: round lease sees takeover');
            assert.equal(real.tryAcquire(), true, 'set-up: same Lease re-acquires');
            assert.equal(real.held, true, 'set-up: held again');
            assert.notEqual(real.generation, generation, 'set-up: under a new generation');
          }
          after = snapshot(w.store);
        },
      });

      const check = checkRecorder({ status: 'open', runState: 'IDLE' });
      const send = sendRecorder(true);
      const logged = logRecorder();
      const result = await settles(wakeDue(w.store, {
        lease,
        checkChat: check.checkChat,
        sendMessage: send.sendMessage,
        now: NOW,
        log: logged.log,
      }), 'the round');

      assert.ok(after, 'set-up: claim commit went through');
      assert.deepEqual(send.calls, [], 'sendMessage must not be called after lease loss');
      assert.deepEqual(result, [], 'resolves cleanly with empty array');
      assert.deepEqual(snapshot(w.store), after, 'nothing written after takeover');
      assert.equal(tried().length, 1, 'second chat was not processed');
      const [[, first]] = tried();
      const second = first === 'conv-a' ? 'conv-z' : 'conv-a';
      assert.deepEqual(check.calls, [first], 'checkChat not called for second chat');
      assert.ok(claimedIds(w.store, first).includes(idOf[first]), 'committed claim stays');
      assert.equal(attemptCount(w.store, { messageId: idOf[second], chat: second, channel: CHANNEL }), 0);
      assertOneLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
      assert.match(logged.lines[0], LEASE_LOST_RE, `single log line must mention lost lease: ${logged.lines[0]}`);
      assert.equal(
        logged.lines[0],
        `heyfleet: lease lost before the wake for ${nameOf[first]} was sent to chat ${first}; nothing sent, nothing changed, this round stops; its notices stay unread for inbox`,
      );

      // PreInvocation at invocationNum 0 does not double-hint the committed claim.
      assert.equal(
        preInvocationFor({ input: preInvocationInput({ conversationId: first, invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
        '{}',
      );

      // Contrast: the current lease holder wakes the remaining second chat and does not re-wake the first.
      const check2 = checkRecorder({ status: 'open', runState: 'IDLE' });
      const send2 = sendRecorder(true);
      const nextStore = reacquire ? w.store : other;
      const nextLease = reacquire ? real : intruder;
      const taken = await settles(wakeDue(nextStore, {
        lease: nextLease,
        checkChat: check2.checkChat,
        sendMessage: send2.sendMessage,
        now: NOW + 1000,
        log: () => {},
      }), "the current holder's round");
      assert.deepEqual(taken, [{ name: nameOf[second], chat: second, ok: true }]);
      assert.deepEqual(check2.calls, [second]);
      assert.deepEqual(send2.calls.map(([c]) => c), [second]);
    });
  }
});

// ============================================================ lease lost and won back during checkChat

test('lease lost and re-acquired by the same Lease object (new generation) while checkChat is in flight: writes nothing, sends nothing, logs nothing, skips further chats, and a fresh round wakes both', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();
  const byChat = (a, b) => a.chat.localeCompare(b.chat);

  for (const [label, outcome] of [
    ['open', () => ({ status: 'open', runState: 'IDLE' })],
    ['failed check (error answer)', () => ({ status: 'error', reason: 'HTTP 500' })],
    ['failed check (throws/rejects)', () => { throw new Error('check failed'); }],
  ]) {
    await t.test(label, async (st) => {
      const w = world(st, 'issue98-checkchat-reacquire-');
      w.take('conv-a', 'alpha');
      w.take('conv-z', 'zeta');
      const [mA, mZ] = await w.ctx.seed([
        { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
        { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
      ]);

      const lease = w.ctx.lease;
      const { intruder } = intruderOn(w.s, w.ctx.file);
      const checkCalls = [];
      let before = null;
      const checkChat = async (chat) => {
        checkCalls.push(chat);
        if (checkCalls.length === 1) {
          const generation = lease.generation;
          assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes the lease while checkChat is in flight');
          intruder.release();
          assert.equal(lease.check(), false, 'set-up: round lease sees takeover');
          assert.equal(lease.tryAcquire(), true, 'set-up: same Lease re-acquires');
          assert.equal(lease.held, true, 'set-up: held again');
          assert.notEqual(lease.generation, generation, 'set-up: under a new generation');
          before = snapshot(w.store);
        }
        return outcome();
      };

      const send = sendRecorder(true);
      const logged = logRecorder();
      const result = await settles(wakeDue(w.store, {
        lease,
        checkChat,
        sendMessage: send.sendMessage,
        now: NOW,
        log: logged.log,
      }), 'the round');

      assert.ok(before, 'set-up: takeover and re-acquisition happened during checkChat');
      assert.deepEqual(result, [], 'stops the round and resolves []');
      assert.equal(checkCalls.length, 1, 'checkChat not called for the second chat');
      assert.deepEqual(send.calls, [], 'sendMessage is never called');
      assert.deepEqual(logged.lines, [], 'no log line is emitted');
      assert.deepEqual(claimedIds(w.store, 'conv-a'), [], 'no claim written for conv-a');
      assert.deepEqual(claimedIds(w.store, 'conv-z'), [], 'no claim written for conv-z');
      assert.equal(attemptCount(w.store, { messageId: mA.id, chat: 'conv-a', channel: CHANNEL }), 0, 'no attempt written for conv-a');
      assert.equal(attemptCount(w.store, { messageId: mZ.id, chat: 'conv-z', channel: CHANNEL }), 0, 'no attempt written for conv-z');
      assert.deepEqual(snapshot(w.store), before, 'nothing written to the store after takeover');

      // Contrast: a fresh wakeDue round on that same Lease (now holding its new generation) wakes both chats.
      const check2 = checkRecorder({ status: 'open', runState: 'IDLE' });
      const send2 = sendRecorder(true);
      const nextRound = await settles(wakeDue(w.store, {
        lease,
        checkChat: check2.checkChat,
        sendMessage: send2.sendMessage,
        now: NOW + 1000,
        log: () => {},
      }), 'a fresh round');
      assert.deepEqual([...nextRound].sort(byChat), [
        { name: 'alpha', chat: 'conv-a', ok: true },
        { name: 'zeta', chat: 'conv-z', ok: true },
      ]);
      assert.deepEqual([...check2.calls].sort(), ['conv-a', 'conv-z']);
      assert.deepEqual(send2.calls.map(([c]) => c).sort(), ['conv-a', 'conv-z']);
    });
  }
});

// ============================================================ release-commit lease loss

test('lease taken over between post-send check and release commit: logs one lease line, leaves claims untouched, skips further chats; held-lease contrast releases only fresh claim and continues', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();

  for (const [label, sendResult] of [
    ['sendMessage returns false', false],
    ['sendMessage rejects', async () => { throw new Error('send failed'); }],
  ]) {
    await t.test(label, async (st) => {
      const w = world(st, 'issue98-release-race-');
      w.take('conv-a', 'alpha');
      w.take('conv-z', 'zeta');
      const [older] = await w.ctx.seed([
        { n: 1, toBot: 'alpha', wake: false, body: 'old alpha body' },
      ]);
      // Pre-existing claim on conv-a before wakeDue runs.
      assert.deepEqual(
        JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-a', invocationNum: 0 }), env: {}, home: w.home, now: NOW - 1000 })),
        hintEnvelope(unreadLine(1, 'alpha')),
        'set-up: older notice already claimed',
      );
      const [freshA, freshZ] = await w.ctx.seed([
        { n: 2, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
        { n: 3, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
      ], { now: NOW - 500 });
      const idOf = { 'conv-a': freshA.id, 'conv-z': freshZ.id };
      const nameOf = { 'conv-a': 'alpha', 'conv-z': 'zeta' };

      const { other, intruder } = intruderOn(w.s, w.ctx.file);

      const check = checkRecorder({ status: 'open', runState: 'IDLE' });
      const q = sendRecorder(sendResult);
      const logged = logRecorder();
      let before = null;
      let commitsAfterSend = 0;

      const lease = watchLease(w.ctx.lease, {
        afterCommit: () => {
          if (q.calls.length > 0) commitsAfterSend += 1;
        },
        check: (real, { inCommit }) => {
          const held = real();
          if (!inCommit && q.calls.length === 1 && commitsAfterSend === 0 && !before) {
            assert.equal(held, true, 'set-up: still held at the post-send check');
            assert.equal(intruder.tryAcquire(), true, 'set-up: taken over right after the post-send check');
            before = snapshot(w.store);
          }
          return held;
        },
      });

      const result = await settles(wakeDue(w.store, {
        lease,
        checkChat: check.checkChat,
        sendMessage: q.sendMessage,
        now: NOW,
        log: logged.log,
      }), 'the round');

      assert.ok(before, 'set-up: the lease was checked after sendMessage settled and before the release commit');
      assert.ok(Array.isArray(result), 'resolves with an array');
      const [[first]] = q.calls;
      const second = first === 'conv-a' ? 'conv-z' : 'conv-a';
      assert.ok(!result.some((entry) => entry.chat === first), 'interrupted chat not in result');
      assert.ok(!result.some((entry) => entry.chat === second), 'later chat not in result');
      assert.deepEqual(check.calls, [first], 'checkChat not called for second chat');
      assert.deepEqual(q.calls.map(([c]) => c), [first], 'sendMessage not called for second chat');
      assert.deepEqual(snapshot(w.store), before, 'nothing written after takeover');
      assert.ok(claimedIds(w.store, first).includes(idOf[first]), 'fresh claim stays untouched');
      if (first === 'conv-a') {
        assert.ok(claimedIds(w.store, 'conv-a').includes(older.id), 'pre-existing claim stays untouched');
      }
      assert.equal(attemptCount(w.store, { messageId: idOf[second], chat: second, channel: CHANNEL }), 0, 'second chat attempt count remains 0');
      assertOneLine(logged.lines, ['old alpha body', 'the alpha secret body', 'the zeta secret body']);
      assert.match(logged.lines[0], LEASE_LOST_RE, `single log line must mention lost lease: ${logged.lines[0]}`);

      // PreInvocation at invocationNum 0 does not double-hint the untouched claim.
      assert.equal(
        preInvocationFor({ input: preInvocationInput({ conversationId: first, invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
        '{}',
      );

      // The new holder wakes the unprocessed second chat and not the first.
      const check2 = checkRecorder({ status: 'open', runState: 'IDLE' });
      const send2 = sendRecorder(true);
      const taken = await settles(wakeDue(other, {
        lease: intruder,
        checkChat: check2.checkChat,
        sendMessage: send2.sendMessage,
        now: NOW + 1000,
        log: () => {},
      }), "the new holder's round");
      assert.deepEqual(taken, [{ name: nameOf[second], chat: second, ok: true }]);
      assert.deepEqual(check2.calls, [second]);
      assert.deepEqual(send2.calls.map(([c]) => c), [second]);
    });
  }

  await t.test('contrast: when lease stays held on definite failure, fresh claim is released, pre-existing claim stays, and second chat is woken', async (st) => {
    const w = world(st, 'issue98-release-contrast-');
    w.take('conv-a', 'alpha');
    w.take('conv-z', 'zeta');
    const [older] = await w.ctx.seed([
      { n: 1, toBot: 'alpha', wake: false, body: 'old alpha body' },
    ]);
    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-a', invocationNum: 0 }), env: {}, home: w.home, now: NOW - 1000 })),
      hintEnvelope(unreadLine(1, 'alpha')),
    );
    const [, freshZ] = await w.ctx.seed([
      { n: 2, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
      { n: 3, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
    ], { now: NOW - 500 });

    const check = checkRecorder({ status: 'open', runState: 'IDLE' });
    const q = sendRecorder((chat) => chat !== 'conv-a');
    const logged = logRecorder();
    const res = await settles(wakeDue(w.store, {
      lease: w.ctx.lease,
      checkChat: check.checkChat,
      sendMessage: q.sendMessage,
      now: NOW,
      log: logged.log,
    }), 'the round');
    const byChat = (a, b) => a.chat.localeCompare(b.chat);
    assert.deepEqual([...res].sort(byChat), [
      { name: 'alpha', chat: 'conv-a', ok: false },
      { name: 'zeta', chat: 'conv-z', ok: true },
    ]);
    assertOneLine(logged.lines, ['old alpha body', 'the alpha secret body', 'the zeta secret body']);
    assert.ok(!LEASE_LOST_RE.test(logged.lines[0]), `failure line with held lease must not say lease lost: ${logged.lines[0]}`);
    assert.deepEqual(claimedIds(w.store, 'conv-a'), [older.id], 'fresh claim released, pre-existing claim kept');
    assert.deepEqual(claimedIds(w.store, 'conv-z'), [freshZ.id], 'second chat claim kept');
    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-a', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 })),
      hintEnvelope(unreadLine(2, 'alpha')),
      'released fresh notice is hinted at next turn',
    );
  });
});
