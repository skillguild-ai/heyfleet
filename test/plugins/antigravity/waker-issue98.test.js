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
// exit decides. The intruder Lease reads its clock from the stored heartbeat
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

// Child code (CommonJS, for node -e) that writes `file` whole: a temp file
// renamed to it, so its existence means it is complete.
const writeReady = (file) => [
  "const fs = process.getBuiltinModule('node:fs');",
  `fs.writeFileSync(${JSON.stringify(file + '.tmp')}, '');`,
  `fs.renameSync(${JSON.stringify(file + '.tmp')}, ${JSON.stringify(file)});`,
].join(' ');

// A run stand-in that checks the options before it spawns (a missing timeout
// fails here, not by hanging), spawns the real child through promisified
// execFile and, when readyFile is given, holds the loop until the child is ready.
// An error inside it lands in `error`, since agentapiSender turns a throw into false.
function surrogateRun({ script, timeoutMs, readyFile }) {
  const rec = { seen: [], children: [], error: null };
  rec.run = (file, args, options) => {
    rec.seen.push([file, args, options]);
    try {
      assert.equal(options.timeout, timeoutMs, 'run gets timeout: timeoutMs');
      assert.equal(options.killSignal, 'SIGKILL', 'run gets killSignal: SIGKILL');
      const pending = realExecFile(process.execPath, ['-e', script], options);
      rec.children.push(pending.child);
      if (readyFile) holdLoopUntil(readyFile, 'surrogate child');
      return pending;
    } catch (error) {
      rec.error = error;
      throw error;
    }
  };
  return rec;
}

function killLeft(children) {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

function world(t, prefix = 'issue98-wake-') {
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

function pausedSend({ pauseOnCall = 1, later = true } = {}) {
  const calls = [];
  let resolveGate;
  let rejectGate;
  const gate = new Promise((resolve, reject) => {
    resolveGate = resolve;
    rejectGate = reject;
  });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const sendMessage = async (chat, message) => {
    calls.push([chat, message]);
    if (calls.length === pauseOnCall) {
      entered();
      return gate;
    }
    return later;
  };
  return {
    calls,
    sendMessage,
    started,
    release: (answer = true) => resolveGate(answer),
    fail: (error = new Error('send failed')) => rejectGate(error),
  };
}

// ============================================================ SIGKILL on timeout

test('agentapiSender passes killSignal: SIGKILL (with shell: false and timeout) to run and maps outcomes', async () => {
  const { agentapiSender } = await loadWaker();
  const runs = [];
  const run = async (...args) => {
    runs.push(args);
    return { stdout: '{}', stderr: '' };
  };
  const msg = 'heyfleet: 1 unread for kq. Check inbox; "quoted" $HOME';
  const send = agentapiSender({ exe: FAKE_EXE, run, timeoutMs: 2345 });
  assert.equal(await send('conv-99', msg), true);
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
    await agentapiSender({ exe: FAKE_EXE, run: async (...a) => { defaultRuns.push(a); return {}; } })('conv-1', 'm'),
    true,
  );
  assert.equal(defaultRuns[0][2].timeout, 15000);
  assert.equal(defaultRuns[0][2].shell, false);
  assert.equal(defaultRuns[0][2].killSignal, 'SIGKILL');

  // Outcome mapping contrasts.
  const err = (props) => Object.assign(new Error('Command failed'), props);
  assert.equal(
    await agentapiSender({ exe: FAKE_EXE, run: async () => { throw err({ killed: true, signal: 'SIGKILL', code: null }); } })('conv-1', 'm'),
    'unknown',
    'killed with SIGKILL -> unknown',
  );
  assert.equal(
    await agentapiSender({ exe: FAKE_EXE, run: async () => { throw err({ killed: false, signal: 'SIGKILL', code: null }); } })('conv-1', 'm'),
    'unknown',
    'signal termination without confirmed exit -> unknown',
  );
  assert.equal(
    await agentapiSender({ exe: FAKE_EXE, run: async () => { throw err({ code: 1, killed: false, signal: null }); } })('conv-1', 'm'),
    false,
    'non-zero exit -> false',
  );
  assert.equal(
    await agentapiSender({ exe: FAKE_EXE, run: async () => { throw err({ code: 'ENOENT' }); } })('conv-1', 'm'),
    false,
    'spawn error -> false',
  );
  assert.equal(
    await agentapiSender({ exe: FAKE_EXE, run: () => { throw new Error('boom'); } })('conv-1', 'm'),
    false,
    'sync throw -> false',
  );

  // Missing / non-absolute exe rejected without calling run.
  let ran = false;
  for (const badExe of [null, undefined, '', 'antigravity', './agentapi']) {
    assert.equal(
      await agentapiSender({ exe: badExe, run: async () => { ran = true; return {}; } })('conv-1', 'm'),
      false,
      `rejects exe ${String(badExe)}`,
    );
  }
  assert.equal(ran, false, 'run never called for bad exe');
});

test('agentapiSender resolves unknown when a real surrogate child traps SIGTERM and exits 0 after the timeout (never counts as delivered)', { timeout: 20_000 }, async (t) => {
  const { agentapiSender } = await loadWaker();
  const trapped = (onTerm) => (ready) =>
    `process.on('SIGTERM', ${onTerm}); process.stdin.resume(); ${writeReady(ready)}`;
  const cases = [
    ['exits 0 at once on SIGTERM', trapped('() => process.exit(0)'), 1, 'unknown'],
    ['exits 0 a few event-loop turns after SIGTERM', trapped('() => setImmediate(() => setImmediate(() => process.exit(0)))'), 1, 'unknown'],
    ['contrast: exits 0 by itself, before a timeout no run reaches', null, NEVER_MS, true],
  ];
  for (const [what, makeScript, timeoutMs, expected] of cases) {
    await t.test(what, async (st) => {
      const s = scratch(st, 'issue98-surrogate-');
      const readyFile = makeScript ? path.join(s.dir, 'child.ready') : null;
      const script = makeScript ? makeScript(readyFile) : 'process.exit(0);';
      const rec = surrogateRun({ script, timeoutMs, readyFile });
      st.after(() => killLeft(rec.children));
      const answer = await agentapiSender({ exe: FAKE_EXE, run: rec.run, timeoutMs })('conv-1', 'heyfleet: 1 unread for kq');
      if (rec.error) throw rec.error;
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

test('agentapiSender with default run (real executable script in scratch) kills a SIGTERM-trapping child with SIGKILL and resolves unknown', posixOnly, async (t) => {
  const { agentapiSender } = await loadWaker();
  const s = scratch(t, 'issue98-agentapi-sigkill-');
  const childScript = path.join(s.dir, 'child.mjs');
  const exe = path.join(s.dir, 'fake-antigravity');
  const pidFile = path.join(s.dir, 'child.pid');
  const argsFile = path.join(s.dir, 'child.args.json');
  const readyFile = path.join(s.dir, 'child.ready');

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
  const shQuote = (str) => `'${str.replace(/'/g, "'\\''")}'`;
  fs.writeFileSync(exe, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(childScript)} "$@"\n`);
  fs.chmodSync(exe, 0o755);

  t.after(() => {
    if (!fs.existsSync(pidFile)) return;
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
    }
  });

  const msg = 'heyfleet: 1 unread for kq';
  const env = { ...process.env, PID_FILE: pidFile, ARGS_FILE: argsFile, READY_FILE: readyFile };
  // The default run spawns before the sender's first await; hold the loop
  // right after the call so the 1 ms timeout fires only once the trap is in place.
  const pending = agentapiSender({ exe, env: { ...env, MODE: 'trap' }, timeoutMs: 1 })('conv-sigkill', msg);
  holdLoopUntil(readyFile, 'fake antigravity child');
  const answer = await pending;

  assert.equal(answer, 'unknown', 'SIGTERM-trapping child must resolve unknown, never true');
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(pid) && pid > 0, `set-up: the child wrote its pid (${pid})`);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the child is gone once the answer resolves');
  assert.deepEqual(
    JSON.parse(fs.readFileSync(argsFile, 'utf8')),
    ['agentapi', 'send-message', 'conv-sigkill', msg],
  );

  // Contrast: same executable exiting 0 by itself, before a timeout no run reaches, resolves true.
  const okAnswer = await agentapiSender({ exe, env: { ...env, MODE: 'ok' }, timeoutMs: NEVER_MS })('conv-ok', msg);
  assert.equal(okAnswer, true, 'contrast: prompt exit 0 resolves true');
});

test('wakeDue with agentapiSender and a SIGTERM-trapping child yields unknown, logs one timeout line (not lease-lost), keeps the claim, and leaves notice unread', { timeout: 20_000 }, async (t) => {
  const { wakeDue, agentapiSender, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = world(t, 'issue98-sigkill-wakedue-');
  w.take('conv-1', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'SECRET-SIGTERM-BODY' }]);

  const readyFile = path.join(w.s.dir, 'child.ready');
  const script = `process.on('SIGTERM', () => process.exit(0)); process.stdin.resume(); ${writeReady(readyFile)}`;
  const rec = surrogateRun({ script, timeoutMs: 1, readyFile });
  t.after(() => killLeft(rec.children));

  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const sendMessage = agentapiSender({ exe: FAKE_EXE, run: rec.run, timeoutMs: 1 });
  const logged = logRecorder();
  const res = await wakeDue(w.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage,
    now: NOW,
    log: logged.log,
  });
  if (rec.error) throw rec.error;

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
    await wakeDue(w.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send2.sendMessage, now: NOW + 300, log: () => {} }),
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
  await q.started;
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

  const result = await round;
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
  const taken = await wakeDue(other, {
    lease: intruder,
    checkChat: check2.checkChat,
    sendMessage: send2.sendMessage,
    now: NOW + 1000,
    log: () => {},
  });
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

    const result = await wakeDue(w.store, {
      lease: w.ctx.lease,
      checkChat: check.checkChat,
      sendMessage,
      now: NOW,
      log: logged.log,
    });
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
  await q.started;
  const completed = q.calls[0][0];
  const interrupted = q.calls[1][0];
  const untouched = allChats.find((c) => c !== completed && c !== interrupted);

  assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes the lease during the second send');
  const before = snapshot(w.store);
  q.release(true);

  const result = await round;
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
        const nextRound = await wakeDue(w.store, {
          lease: w.ctx.lease,
          checkChat: check2.checkChat,
          sendMessage: send2.sendMessage,
          now: NOW + 1000,
          log: () => {},
        });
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
      const result = await wakeDue(w.store, {
        lease,
        checkChat: check.checkChat,
        sendMessage: send.sendMessage,
        now: NOW,
        log: logged.log,
      });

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
      const taken = await wakeDue(nextStore, {
        lease: nextLease,
        checkChat: check2.checkChat,
        sendMessage: send2.sendMessage,
        now: NOW + 1000,
        log: () => {},
      });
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
      const result = await wakeDue(w.store, {
        lease,
        checkChat,
        sendMessage: send.sendMessage,
        now: NOW,
        log: logged.log,
      });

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
      const nextRound = await wakeDue(w.store, {
        lease,
        checkChat: check2.checkChat,
        sendMessage: send2.sendMessage,
        now: NOW + 1000,
        log: () => {},
      });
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

      const result = await wakeDue(w.store, {
        lease,
        checkChat: check.checkChat,
        sendMessage: q.sendMessage,
        now: NOW,
        log: logged.log,
      });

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
      const taken = await wakeDue(other, {
        lease: intruder,
        checkChat: check2.checkChat,
        sendMessage: send2.sendMessage,
        now: NOW + 1000,
        log: () => {},
      });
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
    const res = await wakeDue(w.store, {
      lease: w.ctx.lease,
      checkChat: check.checkChat,
      sendMessage: q.sendMessage,
      now: NOW,
      log: logged.log,
    });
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
