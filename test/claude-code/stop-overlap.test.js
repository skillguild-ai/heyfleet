// Tests that an overlapping Stop does not leave a Claude Code home chat
// with no listener.
//
// The fault they guard against: the home chat's waiter reaches its last look
// while another process holds the store's write lock; the look waits out the
// 5 s busy timeout and its cleanup waits on the lock too. A new Stop for the
// same chat runs during that time; its waiter sees the old waiter's record with
// a live pid, arms nothing and returns 0. The old waiter then clears its record
// and exits 0 without renewing. Nothing listens until the chat's next turn.
//
// Spec: openspec/specs/harness-plugins/spec.md "The Claude Code home chat keeps
//   listening" (a notice after the waiter's lifetime end SHALL still
//   wake the chat). docs/design.md: the Claude Code row of the wake table (one
//   waiter per chat; the waiter's clock and lock rules) and "When a home chat
//   has stopped listening" (the record claude-code/waiter/<session_id> =
//   {"pid": <waiter pid>} in the store's state table).
//
// No real clock decides any result (2026-12-31). Every multi-process test runs
// each waiter in its own child process with a real pid and Node's mock timers
// (Date and setTimeout) moved only when the test asks over IPC.
// - A waiter with a short lifetime or a pause gate (lifetimeChild) calls the
//   public waiter() of plugins/claude-code/lib/plugin.js in a worker thread.
//   Unless a test passes busyTimeoutMs: 0 explicitly (ownLifetime), it leaves
//   the default 5000 ms timeout in place, records PRAGMA busy_timeout on open
//   and every BEGIN IMMEDIATE transaction, temporarily sets it to 0 only
//   around the real lock attempt (restoring it in finally), and gates a real
//   SQLITE_BUSY error on Atomics.wait only when the observed timeout was > 0.
//   That keeps waiter 1 alive across lock release without SIGSTOP/SIGCONT
//   (which works on every platform, including Windows).
// - A new Stop (stopChild) runs the real scripts/waiter.js entry point with a
//   preload that mocks Date/setTimeout, records PRAGMA busy_timeout on open
//   and every BEGIN IMMEDIATE transaction (asserted to be 5000 ms), then sets
//   it to 0 only around the lock attempt and restores it in finally so real
//   SQLITE_BUSY fires without a 5 s wait.
// - The writer is a real DatabaseSync connection in this process holding
//   BEGIN IMMEDIATE / COMMIT with timeout: 0.
// - In-process tests use holdClock, advance, follow, and endsIn with made-up
//   pids and an injected isAlive.
// - Parent fixtures and notices share BASE_TIME so notice expiry never depends
//   on the host date.
// - Only safety limits (test timeout and spawn signal) use real time.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setChat } from '../../core/chats.js';
import {
  plugin, makeHome, holdStore, startServer, childEnv, envOf, ON_ENV, storeFile, PLUGIN_LIB, BIN,
  stopInput, promptInput, hintText, whoamiAs, repoRoot, DAY, MINUTE,
  holdClock, advance, follow, endsIn, turn,
} from './helpers.js';

const T = { timeout: 30_000 };
const CHAT = 'chat-1';
const WAITER_KEY = `claude-code/waiter/${CHAT}`;
const CHAT_PROC_KEY = `claude-code/chat/${CHAT}`;
const HINT = `${hintText('kq', 1)}\n`;
const NEW_STOP = 'overlapping-new-stop'; // its CLAUDE_CODE_HOST_SESSION_ID

// Waiter 1 of probe() and ownLifetime(): a short lifetime, and no poll between
// its first look and its last.
const LIFE = 1500;
const ONE_LOOK = { lifetimeMs: LIFE, pollMs: 5000 };
const BUSY_TIMEOUT = 5000; // the store's default busy timeout (docs/design.md)
const STOP_POLL = 1000; // scripts/waiter.js: the default poll
const FIRST_TRY_LEFT = 500;
const BASE_TIME = Date.UTC(2026, 11, 30);

// ------------------------------------------------------------ store & setup helpers

// The record's pid, or null when there is no record.
function recordPid(db) {
  const value = db.store.db.prepare('SELECT value FROM state WHERE key = ?').get(WAITER_KEY)?.value;
  if (value === undefined) return null;
  try {
    return JSON.parse(value)?.pid ?? null;
  } catch {
    return null;
  }
}

const checkedOwnerOf = (db) => JSON.parse(db.store.getState(CHAT_PROC_KEY) ?? 'null')?.local;

// A home set up with identity A and friend B; chat-1 holds kq/home (whoami
// through the hook and an in-process tool server, then ended). The test holds
// the mailroom lease and stores notices through it.
async function homeChat(t) {
  const ctx = makeHome(t, { prefix: 'issue63-cc-', base: BASE_TIME });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  await whoamiAs(ctx, srv, CHAT, 'kq');
  await srv.end();
  const env = childEnv(ctx.home, ON_ENV);
  const P = await plugin();
  assert.equal(typeof P.RENEW_LINE, 'string', 'plugin.js exports RENEW_LINE, a string');
  return { ctx, db, env, P };
}

// Store a wake notice anchored to the given controlled clock timestamp rather
// than the host clock.
const putNotice = (db, at, extra = {}) =>
  db.put({ bot: 'kq', wake: true, created: at - MINUTE, expires: at + DAY, now: at, ...extra });

// ------------------------------------------------------------ controlled child processes

// Each waiter still has its own process and real pid. The worker thread runs
// the waiter with a hand clock. When busyTimeoutMs is omitted (the production
// default), it checks PRAGMA busy_timeout on open and every BEGIN IMMEDIATE
// transaction, suppresses only the native busy wait around the lock attempt
// (restoring the observed timeout in finally), and holds/retries only when the
// observed timeout was > 0. With simulateOpenBusyWait set, a SQLITE_BUSY on
// store open advances the hand clock by the actual observed busy_timeout to
// model waiting out SQLite's busy timeout without real sleep.
const LIFETIME_CHILD = `
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

if (isMainThread) {
  const options = JSON.parse(process.env.HEYFLEET_TEST_WAITER);
  const holdAt = options.holdAt ?? (options.holdLastLook ? 'lastLook' : null);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: [], workerData: { ...options, holdAt, gate: holdAt ? gate : null },
  });
  process.on('message', (command) => {
    if (command === 'resume') {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    } else {
      worker.postMessage(command);
    }
  });
  worker.on('message', (event) => {
    if (!event.result) {
      process.send(event);
      return;
    }
    process.exitCode = event.result.code;
    if (event.result.stderr) process.stderr.write(event.result.stderr);
    process.send(event, () => process.disconnect());
  });
} else {
  const { waiter } = await import(${JSON.stringify(pathToFileURL(PLUGIN_LIB).href)});
  const { input, startAt, lifetimeMs, pollMs, busyTimeoutMs, holdAt, gate, simulateOpenBusyWait } = workerData;
  const suppressBusyWait = busyTimeoutMs === undefined;
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: startAt });

  let transactions = 0;
  let openAttempts = 0;
  let busyTransactions = 0;
  let busy = [];
  let txTimeouts = [];
  let busyTimeout;
  let result = null;
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (sql) {
    const open = sql.startsWith('BEGIN IMMEDIATE;');
    const transaction = sql === 'BEGIN IMMEDIATE';
    let observed;
    let savedTimeout = false;
    if (open || transaction) {
      observed = this.prepare('PRAGMA busy_timeout').get().timeout;
      if (open) {
        busyTimeout = observed;
        openAttempts += 1;
      }
      if (transaction) {
        transactions += 1;
        txTimeouts.push(observed);
      }
      if (suppressBusyWait && observed > 0) {
        exec.call(this, 'PRAGMA busy_timeout = 0');
        savedTimeout = true;
      }
    }
    try {
      return exec.call(this, sql);
    } catch (error) {
      if ((error.errcode & 0xff) === 5 && (open || transaction)) {
        busy.push(open ? 'open' : 'transaction');
        if (open && simulateOpenBusyWait && observed > 0) mock.timers.tick(observed);
        if (transaction) {
          busyTransactions += 1;
          const canHold = !suppressBusyWait || observed > 0;
          if (busyTransactions === 1) {
            if (holdAt && canHold) {
              parentPort.postMessage({ type: 'busy last look', at: Date.now() });
              if (holdAt === 'lastLook') Atomics.wait(gate, 0, 0);
            }
          } else if (holdAt === 'cleanup' && canHold) {
            parentPort.postMessage({ type: 'busy cleanup', at: Date.now() });
            Atomics.wait(gate, 0, 0);
            return exec.call(this, sql);
          }
        }
      }
      throw error;
    } finally {
      if (savedTimeout) exec.call(this, 'PRAGMA busy_timeout = ' + observed);
    }
  };

  // Let the waiter's promise continuations run before reporting what this
  // clock step did. A missing wake or an unexpected exit is visible here.
  function checkpoint() {
    setImmediate(() => {
      parentPort.postMessage({ type: 'checkpoint', busy, txTimeouts, busyTimeout, transactions, openAttempts, result });
      busy = [];
      txTimeouts = [];
      if (result) parentPort.close();
    });
  }
  parentPort.on('message', (ms) => {
    mock.timers.tick(ms);
    checkpoint();
  });
  waiter({
    env: process.env, home: process.env.HOME, input, parentPid: process.ppid,
    lifetimeMs, pollMs, ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
  }).then(({ code, stderr }) => { result = { code, stderr, at: Date.now() }; });
  checkpoint();
}
`;
const lifetimeChildUrl = `data:text/javascript,${encodeURIComponent(LIFETIME_CHILD)}`;

// Preload for the real scripts/waiter.js entry point. Mocks Date/setTimeout,
// records PRAGMA busy_timeout on open and every BEGIN IMMEDIATE transaction,
// temporarily sets it to 0 around the lock attempt and restores it in finally
// so SQLITE_BUSY fires without real waiting.
const STOP_PRELOAD = `
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';

const { startAt } = JSON.parse(process.env.HEYFLEET_TEST_STOP);
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: startAt });

let busy = [];
let txTimeouts = [];
let busyTimeout;
let transactions = 0;
let openAttempts = 0;
let stderr = '';
let result = null;
let started = false;
let exiting = false;

function sendCheckpoint(done) {
  const payload = { type: 'checkpoint', busy, txTimeouts, busyTimeout, transactions, openAttempts, result };
  busy = [];
  txTimeouts = [];
  if (done) {
    process.send(payload, () => done());
  } else {
    process.send(payload);
  }
}

const origExec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  const open = sql.startsWith('BEGIN IMMEDIATE;');
  const transaction = sql === 'BEGIN IMMEDIATE';
  let observed;
  let savedTimeout = false;
  if (open || transaction) {
    observed = this.prepare('PRAGMA busy_timeout').get().timeout;
    if (open) {
      busyTimeout = observed;
      openAttempts += 1;
    }
    if (transaction) {
      transactions += 1;
      txTimeouts.push(observed);
    }
    if (observed > 0) {
      origExec.call(this, 'PRAGMA busy_timeout = 0');
      savedTimeout = true;
    }
  }
  try {
    return origExec.call(this, sql);
  } catch (error) {
    if ((error.errcode & 0xff) === 5 && (open || transaction)) {
      busy.push(open ? 'open' : 'transaction');
    }
    throw error;
  } finally {
    if (savedTimeout) origExec.call(this, 'PRAGMA busy_timeout = ' + observed);
  }
};

// Wrapped after mock.timers.enable so we emit the initial checkpoint once, as
// soon as the waiter enters its first sleep.
const origSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = function (...args) {
  const timer = origSetTimeout.apply(this, args);
  if (!started) {
    started = true;
    setImmediate(() => {
      if (!exiting) sendCheckpoint();
    });
  }
  return timer;
};

const origStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = function (chunk, encoding, cb) {
  stderr += typeof chunk === 'string' ? chunk : chunk.toString(typeof encoding === 'string' ? encoding : 'utf8');
  return origStderrWrite(chunk, encoding, cb);
};

const origExit = process.exit.bind(process);
process.exit = function (code = 0) {
  if (exiting) return;
  exiting = true;
  started = true;
  result = { code, stderr, at: Date.now() };
  sendCheckpoint(() => origExit(code));
};

process.on('message', (ms) => {
  mock.timers.tick(ms);
  setImmediate(() => {
    if (!exiting) sendCheckpoint();
  });
});
`;
const stopPreloadUrl = `data:text/javascript,${encodeURIComponent(STOP_PRELOAD)}`;

function wrapIpcChild(child, name, expectedBusyTimeout) {
  const events = on(child, 'message', { close: ['close'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal, stderr })));
  const receive = async (type = 'checkpoint') => {
    const { value: [event] = [] } = await events.next();
    assert.equal(event?.type, type, `${name}: expected ${type}, got ${JSON.stringify(event)} (stderr ${JSON.stringify(stderr)})`);
    if (type === 'checkpoint') {
      assert.equal(event.busyTimeout, expectedBusyTimeout, `${name}: SQLite busy timeout ${event.busyTimeout} ms (expected ${expectedBusyTimeout}; stderr ${JSON.stringify(event.result?.stderr ?? stderr)})`);
      assert.ok(Array.isArray(event.txTimeouts), `${name}: checkpoint missing txTimeouts`);
      for (const timeout of event.txTimeouts) {
        assert.equal(timeout, expectedBusyTimeout, `${name}: transaction SQLite busy timeout ${timeout} ms (expected ${expectedBusyTimeout}; stderr ${JSON.stringify(event.result?.stderr ?? stderr)})`);
      }
    }
    return event;
  };
  return {
    pid: child.pid,
    receive,
    advance(ms, type) {
      child.send(ms);
      return receive(type);
    },
    exited,
    async destroy() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      await events.return();
    },
  };
}

function lifetimeChild(t, name, env, options) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])', lifetimeChildUrl], {
    cwd: repoRoot,
    env: { ...env, HEYFLEET_TEST_WAITER: JSON.stringify({ input: stopInput(CHAT), ...options }) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    signal: t.signal,
  });
  const handle = wrapIpcChild(child, name, options.busyTimeoutMs ?? BUSY_TIMEOUT);
  handle.resume = () => { child.send('resume'); };
  return handle;
}

function stopChild(t, name, env, { startAt }) {
  const child = spawn(process.execPath, [`--import=${stopPreloadUrl}`, BIN.waiter], {
    cwd: repoRoot,
    env: { ...env, HEYFLEET_TEST_STOP: JSON.stringify({ startAt }) },
    stdio: ['pipe', 'ignore', 'pipe', 'ipc'],
    signal: t.signal,
  });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(stopInput(CHAT)));
  return wrapIpcChild(child, name, BUSY_TIMEOUT);
}

// ============================================================ a Stop during a busy last look

// Waiter 1 (lifetime LIFE, on the hand clock) arms and sleeps, and still sleeps
// 1 ms before its lifetime end. A real SQLite writer locks store.db before the
// last look, and waiter 1 is held either during that busy last look or while
// its cleanup waits on the lock. A real scripts/waiter.js Stop (waiter 2) starts
// either during the lock or 500 ms before the old deadline, waits across
// `lockedPolls` retries while locked and `unlockedPolls` retries after the lock
// is released while waiter 1 still lives, and must not take waiter 1's record
// early. Once waiter 1 resumes and exits 0 quietly, waiter 2 arms on its next
// poll and a later notice wakes it.
async function probe(t, { holdAt, beforeLock = false, lockedPolls = 1, unlockedPolls = 1 }) {
  const { ctx, db, env } = await homeChat(t);
  const writer = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  const oldDeadline = BASE_TIME + LIFE;
  const newStart = beforeLock ? oldDeadline - FIRST_TRY_LEFT : oldDeadline;
  const w1 = lifetimeChild(t, 'waiter 1', env, { ...ONE_LOOK, startAt: BASE_TIME, holdAt });
  let w2;
  const checkedOwner = () => checkedOwnerOf(db);
  const checkWaiting = ({ result }, phase) => {
    assert.equal(result, null, `waiter 2 must still be waiting ${phase} (result ${JSON.stringify(result)})`);
    assert.equal(recordPid(db), w1.pid, `waiter 1 still owns the record ${phase}`);
  };

  try {
    const armed = await w1.receive();
    assert.equal(armed.result, null, 'waiter 1 is still listening');
    assert.deepEqual(JSON.parse(db.store.getState(WAITER_KEY)), { pid: w1.pid, until: oldDeadline }, 'waiter 1 armed');

    const startSecond = () => stopChild(t, 'waiter 2', { ...env, CLAUDE_CODE_HOST_SESSION_ID: NEW_STOP }, { startAt: newStart });
    if (beforeLock) {
      const lastPoll = await w1.advance(LIFE - FIRST_TRY_LEFT);
      assert.equal(lastPoll.result, null, 'waiter 1 still sleeps at the start of its last 500 ms');
      assert.equal(lastPoll.transactions, armed.transactions, 'waiter 1 has yet to make its last look');
      w2 = startSecond();
      const firstTry = await w2.receive();
      checkWaiting(firstTry, 'at its first try, 500 ms before the old deadline');
      assert.deepEqual(firstTry.busy, [], 'the first try did not meet the write lock');
      assert.equal(checkedOwner(), NEW_STOP, 'waiter 2 opened the store and tried to arm before the lock');
      writer.exec('BEGIN IMMEDIATE');
      const nearly = await w1.advance(FIRST_TRY_LEFT - 1);
      assert.equal(nearly.result, null, 'waiter 1 still sleeps 1 ms before its deadline');
      assert.equal(nearly.transactions, armed.transactions, 'waiter 1 did not look just before its deadline');
    } else {
      const nearly = await w1.advance(LIFE - 1);
      assert.equal(nearly.result, null, 'waiter 1 still sleeps 1 ms before its deadline');
      assert.equal(nearly.transactions, armed.transactions, 'waiter 1 did not look just before its deadline');
      writer.exec('BEGIN IMMEDIATE');
    }

    const lastLook = await w1.advance(1, 'busy last look');
    assert.equal(lastLook.at, oldDeadline, 'waiter 1 reached its busy last look at the deadline');
    if (holdAt === 'cleanup') {
      const cleanup = await w1.receive('busy cleanup');
      assert.equal(cleanup.at, oldDeadline, 'waiter 1 reached its busy cleanup at the deadline');
    }

    let last = null;
    if (!beforeLock) {
      w2 = startSecond();
      last = await w2.receive();
      checkWaiting(last, 'while waiter 1 is held and the writer holds the lock');
      assert.deepEqual(last.busy, ['open'], 'waiter 2 got SQLITE_BUSY opening the store');
    }

    for (let i = 1; i <= lockedPolls; i += 1) {
      last = await w2.advance(STOP_POLL);
      checkWaiting(last, `at locked retry ${i}`);
      assert.ok(last.busy.includes(beforeLock ? 'transaction' : 'open'), `waiter 2 got SQLITE_BUSY at locked retry ${i} (busy ${JSON.stringify(last.busy)})`);
    }

    writer.exec('COMMIT');
    for (let i = 1; i <= unlockedPolls; i += 1) {
      const prevTransactions = last.transactions;
      last = await w2.advance(STOP_POLL);
      checkWaiting(last, `at unlocked retry ${i}, after the lock was released while waiter 1 still lives`);
      assert.deepEqual(last.busy, [], `unlocked retry ${i} did not meet the write lock`);
      assert.ok(last.transactions > prevTransactions, `waiter 2 ran an unlocked transaction on retry ${i}`);
      assert.equal(checkedOwner(), NEW_STOP, `waiter 2 tried to arm on unlocked retry ${i}`);
    }

    w1.resume();
    const w1Done = await w1.receive();
    assert.deepEqual(w1Done.result, { code: 0, stderr: '', at: oldDeadline }, 'waiter 1 ends quietly after its busy last look');
    assert.deepEqual(await w1.exited, { code: 0, signal: null, stderr: '' }, 'waiter 1 exits with no hint or renewal line');
    assert.ok(!w1Done.result.stderr.includes('heyfleet:'), 'waiter 1 gave no hint and no renewal line');
    assert.equal(recordPid(db), null, 'waiter 1 cleared its record');

    const armedSecond = await w2.advance(STOP_POLL);
    assert.equal(armedSecond.result, null, 'waiter 2 is still listening after arming');
    assert.equal(recordPid(db), w2.pid, `the waiter record names waiter 2 (${w2.pid}); waiter 1 was ${w1.pid}`);

    const id = await putNotice(db, oldDeadline);
    const woke = await w2.advance(STOP_POLL);
    assert.equal(woke.result?.code, 2, `a notice stored after the overlap makes waiter 2 exit 2 (result ${JSON.stringify(woke.result)})`);
    assert.equal(woke.result.stderr, HINT, 'with the hint');
    assert.deepEqual(await w2.exited, { code: 2, signal: null, stderr: HINT }, 'waiter 2 exits 2 with the hint');
    assert.deepEqual(db.announced(), [{ message_id: id, chat_id: CHAT }], 'the notice is announced once, in chat-1');
  } finally {
    await Promise.all([w1.destroy(), w2?.destroy()]);
    writer.close();
  }
}

test('a Stop during waiter 1\'s busy last look leaves one live waiter, the new one, which a later notice wakes', T, async (t) => {
  await probe(t, { holdAt: 'lastLook', beforeLock: false, lockedPolls: 1, unlockedPolls: 1 });
});

test('a Stop while waiter 1 waits to clear its record after its busy last look leaves one live waiter, the new one, which a later notice wakes', T, async (t) => {
  await probe(t, { holdAt: 'cleanup', beforeLock: false, lockedPolls: 1, unlockedPolls: 1 });
});

// docs/design.md, the Claude Code row of the wake table: a Stop that comes in a
// live waiter's last minute (its record's until within 60 s) waits for that
// waiter to end or clear its record, polling, and then arms.
test('a Stop 500 ms before waiter 1\'s deadline, before the writer locks the store across waiter 1\'s last look, leaves one live waiter, the new one, which a later notice wakes', T, async (t) => {
  await probe(t, { holdAt: 'lastLook', beforeLock: true, lockedPolls: 1, unlockedPolls: 1 });
});

// A Stop's store open takes the write lock too (the schema, BEGIN IMMEDIATE),
// with the store's 5 s busy timeout. Holding the lock across 6 retries (6 s,
// past the 5 s busy timeout) proves the Stop keeps retrying past 5 s and still
// ends as the one live listener once the lock is gone.
test('a Stop whose store open stays blocked across 6 locked polls, past the 5 s busy timeout, still ends as the one live listener once the lock is gone, and a later notice wakes it', T, async (t) => {
  await probe(t, { holdAt: 'lastLook', beforeLock: false, lockedPolls: 6, unlockedPolls: 1 });
});

// Waiter 1 is alive in its cleanup with the lock released; across 3 polls
// (3 s, exceeding the old 2.5 s watch) waiter 2 runs unlocked transactions and
// must never take the record while waiter 1 lives.
test('while waiter 1 is alive in its last minute and has not cleared its record, an overlapping Stop does not take the record', T, async (t) => {
  await probe(t, { holdAt: 'cleanup', beforeLock: false, lockedPolls: 0, unlockedPolls: 3 });
});

// C: the new Stop begins either during the busy last look or with 500 ms
// left before that look, inside the old waiter's final poll. Keep the write
// lock held through three seconds on the new waiter's clock. After releasing
// it, give the new waiter a chance to see the still-live holder. Then let the
// old waiter clear its record. The new one must arm and renew exactly 12 s
// from its own start, independent of all the time it spent waiting to arm.
async function ownLifetime(t, { duringBusyLook }) {
  const { ctx, db, env, P } = await homeChat(t);
  const writer = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  const OWN_LIFE = 12_000;
  const startAt = BASE_TIME;
  const oldDeadline = startAt + LIFE;
  const newStart = duringBusyLook ? oldDeadline : oldDeadline - FIRST_TRY_LEFT;
  const w1 = lifetimeChild(t, 'waiter 1', env, { ...ONE_LOOK, startAt, busyTimeoutMs: 0, holdLastLook: true });
  let w2;
  const startSecond = () => lifetimeChild(t, 'waiter 2', { ...env, CLAUDE_CODE_HOST_SESSION_ID: NEW_STOP }, {
    startAt: newStart, lifetimeMs: OWN_LIFE, pollMs: STOP_POLL, busyTimeoutMs: 0,
  });
  const checkWaiting = ({ result }, phase) => {
    assert.equal(result, null, `waiter 2 must still be waiting ${phase} (result ${JSON.stringify(result)})`);
    assert.equal(recordPid(db), w1.pid, `waiter 1 still owns the record ${phase}`);
  };
  const checkedOwner = () => checkedOwnerOf(db);

  try {
    const armed = await w1.receive();
    assert.equal(armed.result, null, 'waiter 1 is still listening');
    assert.deepEqual(JSON.parse(db.store.getState(WAITER_KEY)), { pid: w1.pid, until: oldDeadline }, 'waiter 1 armed');

    const lastPoll = await w1.advance(LIFE - FIRST_TRY_LEFT);
    assert.equal(lastPoll.result, null, 'waiter 1 still sleeps at the start of its last 500 ms');
    assert.equal(lastPoll.transactions, armed.transactions, 'waiter 1 has yet to make its last look');
    if (!duringBusyLook) {
      w2 = startSecond();
      const firstTry = await w2.receive();
      checkWaiting(firstTry, 'at its first try, 500 ms before the old deadline');
      assert.deepEqual(firstTry.busy, [], 'the first try did not meet the write lock');
      assert.equal(checkedOwner(), NEW_STOP, 'waiter 2 opened the store and tried to arm before the writer locked it');
    }

    writer.exec('BEGIN IMMEDIATE');
    const nearly = await w1.advance(FIRST_TRY_LEFT - 1);
    assert.equal(nearly.result, null, 'waiter 1 still sleeps 1 ms before its deadline');
    assert.equal(nearly.transactions, armed.transactions, 'waiter 1 did not look just before its deadline');
    const lastLook = await w1.advance(1, 'busy last look');
    assert.equal(lastLook.at, oldDeadline, 'waiter 1 reached its busy last look at the deadline');

    if (duringBusyLook) {
      w2 = startSecond();
      const firstTry = await w2.receive();
      checkWaiting(firstTry, 'while waiter 1 is still in its last look and the writer holds the lock');
      assert.deepEqual(firstTry.busy, ['open'], 'waiter 2 got SQLITE_BUSY opening the store during waiter 1\'s last look');
    }
    const firstRetry = await w2.advance(STOP_POLL);
    checkWaiting(firstRetry, 'at its first retry with the writer still holding the lock');
    assert.deepEqual(firstRetry.busy, [duringBusyLook ? 'open' : 'transaction'], 'waiter 2 got SQLITE_BUSY on its first retry');
    let blocked = firstRetry;
    for (let elapsed = 2000; elapsed <= 3000; elapsed += STOP_POLL) {
      blocked = await w2.advance(STOP_POLL);
      checkWaiting(blocked, `at ${elapsed} ms with the writer still holding the lock`);
      assert.ok(blocked.busy.length, `waiter 2 got SQLITE_BUSY at ${elapsed} ms`);
    }

    writer.exec('COMMIT');
    const unlocked = await w2.advance(STOP_POLL);
    checkWaiting(unlocked, 'at 4000 ms, after the lock is released but waiter 1 still lives');
    assert.deepEqual(unlocked.busy, [], 'the retry after release did not meet the write lock');
    assert.ok(unlocked.transactions > blocked.transactions, 'waiter 2 made an unlocked transaction before waiter 1 was allowed to finish');
    assert.equal(checkedOwner(), NEW_STOP, 'waiter 2 tried to arm after the lock was released');

    w1.resume();
    assert.deepEqual((await w1.receive()).result, { code: 0, stderr: '', at: oldDeadline }, 'waiter 1 ends quietly after its busy last look');
    assert.deepEqual(await w1.exited, { code: 0, signal: null, stderr: '' }, 'waiter 1 exits with no hint or renewal line');
    assert.equal(recordPid(db), null, 'waiter 1 cleared its record');

    assert.equal((await w2.advance(STOP_POLL)).result, null, 'waiter 2 is still listening at 5000 ms');
    assert.equal(recordPid(db), w2.pid, 'waiter 2 arms on its first poll after waiter 1 is gone');
    for (let elapsed = 6000; elapsed < OWN_LIFE; elapsed += STOP_POLL) {
      const { result } = await w2.advance(STOP_POLL);
      assert.equal(result, null, `waiter 2 has not renewed at ${elapsed} ms (result ${JSON.stringify(result)})`);
    }
    assert.equal((await w2.advance(STOP_POLL - 1)).result, null, 'waiter 2 is still pending 1 ms before its own deadline');
    const stderr = P.RENEW_LINE + '\n';
    assert.deepEqual((await w2.advance(1)).result, { code: 2, stderr, at: newStart + OWN_LIFE }, 'waiter 2 renews at 12000 ms from its start');
    assert.deepEqual(await w2.exited, { code: 2, signal: null, stderr }, 'the home waiter exits 2 with the renewal line');
  } finally {
    await Promise.all([w1.destroy(), w2?.destroy()]);
    writer.close();
  }
}

test('a waiter started during waiter 1\'s busy last look renews at its own start plus its lifetime, not its arm plus its lifetime', T, async (t) => {
  await ownLifetime(t, { duringBusyLook: true });
});

test('a waiter started in waiter 1\'s last poll before the lock renews at its own start plus its lifetime, not its arm plus its lifetime', T, async (t) => {
  await ownLifetime(t, { duringBusyLook: false });
});

// ============================================================ one waiter per chat

test('one waiter per chat with real processes: a Stop while waiter 1 is far from its lifetime end arms nothing and ends 0 at once; waiter 1 keeps its record and still wakes the chat', T, async (t) => {
  const { db, env } = await homeChat(t);
  const w1 = lifetimeChild(t, 'waiter 1', env, { lifetimeMs: 600_000, pollMs: 200, startAt: BASE_TIME });
  let w2;
  try {
    const armed = await w1.receive();
    assert.equal(armed.result, null, 'waiter 1 is listening');
    assert.equal(recordPid(db), w1.pid, 'waiter 1 recorded its pid');

    w2 = stopChild(t, 'waiter 2', env, { startAt: BASE_TIME });
    const second = await w2.receive();
    assert.deepEqual(second.result, { code: 0, stderr: '', at: BASE_TIME }, 'the second waiter exits 0 on its first try with no clock advance');
    assert.deepEqual(await w2.exited, { code: 0, signal: null, stderr: '' }, 'the second waiter exits 0 and says nothing');
    assert.equal(recordPid(db), w1.pid, 'the record still names waiter 1');

    const id = await putNotice(db, BASE_TIME);
    const woke = await w1.advance(200);
    assert.deepEqual(woke.result, { code: 2, stderr: HINT, at: BASE_TIME + 200 }, 'waiter 1 exits 2 for the notice with the hint');
    assert.deepEqual(await w1.exited, { code: 2, signal: null, stderr: HINT }, 'waiter 1 exits 2 with the hint');
    assert.deepEqual(db.announced(), [{ message_id: id, chat_id: CHAT }], 'announced once, in chat-1');
  } finally {
    await Promise.all([w1.destroy(), w2?.destroy()]);
  }
});

// ============================================================ last look not blocked

test('no writer: waiter 1 renews at its lifetime end, and with an overlapping Stop and the renewal turn\'s Stop exactly one waiter listens and a later notice is announced once', T, async (t) => {
  const { db, P, env } = await homeChat(t);
  const w1 = lifetimeChild(t, 'waiter 1', env, { ...ONE_LOOK, startAt: BASE_TIME });
  let w2;
  let w3;
  try {
    const armed = await w1.receive();
    assert.equal(armed.result, null, 'waiter 1 is listening');
    assert.equal(recordPid(db), w1.pid, 'waiter 1 armed');

    const nearly = await w1.advance(LIFE - 1);
    assert.equal(nearly.result, null, 'waiter 1 still sleeps 1 ms before its lifetime end');
    assert.equal(nearly.transactions, armed.transactions, 'waiter 1 made no extra look');

    w2 = stopChild(t, 'waiter 2', { ...env, CLAUDE_CODE_HOST_SESSION_ID: NEW_STOP }, { startAt: BASE_TIME + LIFE - 1 });
    const w2First = await w2.receive();
    assert.equal(w2First.result, null, 'waiter 2 waits for waiter 1');
    assert.deepEqual(w2First.busy, [], 'waiter 2 met no write lock');
    assert.equal(checkedOwnerOf(db), NEW_STOP, 'waiter 2 made its first try to arm');
    assert.equal(recordPid(db), w1.pid, 'waiter 1 still owns the record');

    const renewStderr = P.RENEW_LINE + '\n';
    const w1Done = await w1.advance(1);
    assert.deepEqual(w1Done.result, { code: 2, stderr: renewStderr, at: BASE_TIME + LIFE }, 'waiter 1 renews at its lifetime end');
    assert.deepEqual(await w1.exited, { code: 2, signal: null, stderr: renewStderr }, 'waiter 1 exits 2 with RENEW_LINE');
    assert.equal(recordPid(db), null, 'waiter 1 cleared its record');

    // The renewal's tiny turn ends with a Stop of its own.
    w3 = stopChild(t, 'waiter 3', env, { startAt: BASE_TIME + LIFE });
    const w3First = await w3.receive();
    assert.equal(w3First.result, null, 'the renewal turn\'s waiter listens');
    assert.deepEqual(w3First.busy, [], 'the renewal turn\'s waiter met no write lock');
    assert.equal(recordPid(db), w3.pid, 'the renewal turn\'s waiter armed');

    const w2Done = await w2.advance(STOP_POLL);
    assert.deepEqual(w2Done.result, { code: 0, stderr: '', at: BASE_TIME + LIFE - 1 + STOP_POLL }, 'waiter 2 sees waiter 3 live far from its end and exits 0');
    assert.deepEqual(await w2.exited, { code: 0, signal: null, stderr: '' }, 'waiter 2 exits cleanly with no hint');
    assert.equal(recordPid(db), w3.pid, 'exactly one waiter listens: the renewal turn\'s waiter');

    const id = await putNotice(db, BASE_TIME + LIFE);
    const w3Done = await w3.advance(STOP_POLL);
    assert.deepEqual(w3Done.result, { code: 2, stderr: HINT, at: BASE_TIME + LIFE + STOP_POLL }, 'the renewal turn\'s waiter exits 2 for the notice with the hint');
    assert.deepEqual(await w3.exited, { code: 2, signal: null, stderr: HINT }, 'the renewal turn\'s waiter exits 2 with the hint');
    assert.ok(!w2Done.result.stderr.includes(hintText('kq', 1)), 'only one waiter announced the notice');
    assert.deepEqual(db.announced(), [{ message_id: id, chat_id: CHAT }], 'the notice is announced once, in chat-1');
  } finally {
    await Promise.all([w1.destroy(), w2?.destroy(), w3?.destroy()]);
  }
});

// ============================================================ in process

// Made-up pids; isAlive injected, as reopen-hooks.test.js does.
const P1 = 70201; // the chat's Claude Code process
const P2 = 70202; // the same chat's process after a resume
const W1 = 72201; // waiter pids
const W2 = 72202;
const W3 = 72203;

function liveness() {
  const dead = new Set();
  return { isAlive: (pid) => !dead.has(pid), kill: (pid) => dead.add(pid) };
}

async function flush() {
  for (let i = 0; i < 20; i += 1) await turn();
}

// A set-up home where chat-1 holds kq/home (core setChat, what whoami
// stores), the test's store, and waiters in this process that end when the
// test ends.
async function inProcess(t) {
  const ctx = makeHome(t, { prefix: 'issue63-r2-' });
  const db = holdStore(ctx);
  setChat(db.store, { chat: CHAT, bot: 'kq', name: 'home' });
  const P = await plugin();
  const env = envOf(ctx.home, ON_ENV);
  const live = liveness();
  const stops = [];
  t.after(() => stops.forEach((c) => c.abort()));
  const run = (input, { parentPid, selfPid, ...extra }) => {
    const c = new AbortController();
    stops.push(c);
    const promise = P.waiter({ env, home: ctx.home, input, parentPid, selfPid, isAlive: live.isAlive, signal: c.signal, ...extra });
    return { promise, abort: () => c.abort() };
  };
  const state = (key) => db.store.getState(key);
  const json = (key) => {
    const value = state(key);
    return value === null ? null : JSON.parse(value);
  };
  return { ctx, db, P, env, live, run, state, json };
}

const resumeInput = (session) => ({ session_id: session, hook_event_name: 'SessionStart', source: 'resume', cwd: '/' });

// The ordering: waiter 1 is in its last minute; a Stop with parent P1 waits
// for it; P1 dies; waiter 1 ends (its chat's process is gone); the chat is
// resumed in P2: a SessionStart resume waiter with parent P2 arms, and a prompt
// hook records P2. Then the pending Stop tries again (its poll is 1.5 s). It
// must leave the chat's process record naming P2, arm nothing and end quietly.
test('a Stop waiting for an old waiter, whose own chat process P1 is gone and whose chat was resumed in P2, does not overwrite the chat\'s process record, arms nothing and ends quietly', T, async (t) => {
  const { db, P, env, ctx, live, run, json } = await inProcess(t);
  holdClock(t);

  const w1 = follow(run(stopInput(CHAT), { parentPid: P1, selfPid: W1, lifetimeMs: 30_000, pollMs: 50 }).promise);
  await flush();
  assert.equal(w1.settled, false, 'set-up: waiter 1 armed, in its last minute (30 s lifetime)');
  assert.equal(json(WAITER_KEY)?.pid, W1, 'set-up: the record names waiter 1');

  const pending = follow(run(stopInput(CHAT), { parentPid: P1, selfPid: W2, lifetimeMs: 30_000, pollMs: 1500 }).promise);
  await flush();
  assert.equal(pending.settled, false, 'set-up: the Stop waits for waiter 1, which is in its last minute');

  live.kill(P1); // the app stops the chat's session
  await advance(t, 50);
  assert.equal(w1.settled, true, 'set-up: waiter 1 ended once P1 is gone');
  assert.deepEqual(w1.value, { code: 0, stderr: '' }, 'set-up: waiter 1 ends quietly');
  assert.equal(json(WAITER_KEY), null, 'set-up: waiter 1 cleared its record');

  const resumed = follow(run(resumeInput(CHAT), { parentPid: P2, selfPid: W3, lifetimeMs: 600_000, pollMs: 50 }).promise);
  await flush();
  assert.equal(resumed.settled, false, 'set-up: the resume waiter armed');
  assert.equal(json(WAITER_KEY)?.pid, W3, 'set-up: the record names the resume waiter');
  await P.promptHook({ env, home: ctx.home, input: promptInput(CHAT), parentPid: P2, isAlive: live.isAlive });
  assert.equal(json(CHAT_PROC_KEY)?.pid, P2, 'set-up: the prompt hook recorded P2');
  assert.equal(pending.settled, false, 'set-up: the pending Stop has not retried yet');

  const value = await endsIn(t, pending, 1450);
  assert.deepEqual(json(CHAT_PROC_KEY), { pid: P2, local: null }, 'the chat\'s process record still names P2, the live process; the pending Stop of the dead P1 must not write P1 back');
  assert.deepEqual(value, { code: 0, stderr: '' }, 'the pending Stop ends quietly');
  assert.equal(json(WAITER_KEY)?.pid, W3, 'it armed nothing: the record names the resume waiter');
  assert.equal(resumed.settled, false, 'the resume waiter still listens');

  const id = await db.put({ bot: 'kq', wake: true });
  await advance(t, 50);
  assert.equal(resumed.settled, true, 'the resume waiter woke the chat');
  assert.deepEqual(resumed.value, { code: 2, stderr: HINT });
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: CHAT }], 'announced once, in chat-1');
  // What the Orca reopener reads now: no waiter recorded, and the recorded
  // process alive, so it leaves this chat alone.
  assert.equal(json(WAITER_KEY), null, 'no waiter is recorded during the woken turn');
  assert.ok(live.isAlive(json(CHAT_PROC_KEY).pid), 'the recorded process is alive, so the reopener does not reopen this chat');
});

// A new Stop waits only while the holder is within a minute either side of its
// until. A process that is alive more than a minute past it is none of our
// waiters (the hook's 86 400 s limit would have ended it): the number belongs to
// another program now, so the Stop takes the record over (2026-12-23: until then
// it armed nothing, for as long as that other program ran).
test('The process number of a dead waiter is in use again: a Stop more than a minute past the record\'s until takes it over at once, and a notice wakes the chat', T, async (t) => {
  const { db, run, state, json } = await inProcess(t);
  holdClock(t);
  for (const [n, past] of [61_000, 5 * 60_000, 30 * 86_400_000].entries()) {
    const now = Date.now();
    db.store.setState(WAITER_KEY, JSON.stringify({ pid: W1, until: now - past }));
    const next = follow(run(stopInput(CHAT), { parentPid: P1, selfPid: W2, lifetimeMs: 600_000, pollMs: 300 }).promise);
    await flush();
    assert.deepEqual(json(WAITER_KEY), { pid: W2, until: now + 600_000 }, `${past} ms past: it armed on its first try with its own end`);
    await db.put({ bot: 'kq', wake: true });
    await advance(t, 300);
    assert.equal(next.settled, true, `${past} ms past: the new waiter woke the chat`);
    assert.deepEqual(next.value, { code: 2, stderr: `${hintText('kq', n + 1)}\n` });
    assert.equal(state(WAITER_KEY), null);
  }
});

test('a waiter that is stuck alive past its until and ends after all leaves the record of the one that took over', T, async (t) => {
  const { db, run, json } = await inProcess(t);
  holdClock(t);
  const oldHandle = run(stopInput(CHAT), { parentPid: P1, selfPid: W1, lifetimeMs: 600_000, pollMs: 300 });
  const old = follow(oldHandle.promise);
  await flush();
  assert.equal(json(WAITER_KEY)?.pid, W1, 'set-up: the old one armed');
  db.store.setState(WAITER_KEY, JSON.stringify({ pid: W1, until: Date.now() - 61_000 }));
  const next = follow(run(stopInput(CHAT), { parentPid: P1, selfPid: W2, lifetimeMs: 600_000, pollMs: 300 }).promise);
  await flush();
  assert.equal(json(WAITER_KEY)?.pid, W2, 'the new waiter took over the record');
  oldHandle.abort();
  await flush();
  assert.equal(old.settled, true, 'the old waiter ended');
  assert.deepEqual(old.value, { code: 0, stderr: '' });
  assert.equal(json(WAITER_KEY)?.pid, W2, 'the old waiter left the new waiter\'s record');
  await advance(t, 300);
  assert.equal(next.settled, false, 'the new one listens');
});

test('a Stop facing a live holder up to a minute past its until waits; one that is minutes ahead of it, or has none, keeps its record and the Stop ends 0 at once', T, async (t) => {
  const { db, run, state } = await inProcess(t);
  holdClock(t);

  const recent = JSON.stringify({ pid: W1, until: Date.now() - 30_000 });
  db.store.setState(WAITER_KEY, recent);
  const waitHandle = run(stopInput(CHAT), { parentPid: P1, selfPid: W3, lifetimeMs: 600_000, pollMs: 200 });
  const waiting = follow(waitHandle.promise);
  await flush();
  await advance(t, 1000, 200);
  assert.equal(waiting.settled, false, '30 s past its until, the Stop waits for the holder');
  assert.equal(state(WAITER_KEY), recent, 'and does not take the record while the holder lives');
  waitHandle.abort();
  await flush();
  assert.equal(waiting.settled, true, 'the waiting Stop ended on abort');
  assert.deepEqual(waiting.value, { code: 0, stderr: '' });

  // The last two: a record of an older version.
  for (const record of [{ pid: W1, until: Date.now() + 5 * 60_000 }, { pid: W1 }, { pid: W1, until: null }]) {
    const text = JSON.stringify(record);
    db.store.setState(WAITER_KEY, text);
    const late = follow(run(stopInput(CHAT), { parentPid: P1, selfPid: W2, lifetimeMs: 600_000, pollMs: 5000 }).promise);
    await flush();
    assert.equal(late.settled, true, `the Stop ended at once for ${text}`);
    assert.deepEqual(late.value, { code: 0, stderr: '' });
    assert.equal(state(WAITER_KEY), text, 'it leaves the record as it was');
  }
});

// ============================================================ the waiter's own deadline

// docs/design.md, the Claude Code row of the wake table: a waiter's lifetime counts
// from its start, and an open or an arm that finds the store busy, or a holder
// to wait for, tries again at the next poll only within that lifetime. When the
// lifetime is over before it has armed, it ends quietly: exit 0, no renewal,
// and no record of its own.

// D: the store is write-locked from before the Stop starts. With
// simulateOpenBusyWait set and the production default busy timeout, the real
// SQLITE_BUSY error advances the waiter's mock clock by the actual observed
// PRAGMA busy_timeout to model waiting out SQLite's busy timeout without real
// sleep.
// - 1.5 s, poll 0.5 s: its first open gives up at 5 s (past its deadline), and
//   it ends then with no second open.
// - 6.5 s, poll 2 s: its first open gives up at 5 s (1.5 s before its
//   deadline), it sleeps one 2 s poll, and it ends at 7 s with no second open.
async function busyPastLifetime(t, { lifetimeMs, pollMs }) {
  const { ctx, db, env } = await homeChat(t);
  const writer = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  let w;
  try {
    writer.exec('BEGIN IMMEDIATE');
    w = lifetimeChild(t, 'waiter', env, { lifetimeMs, pollMs, startAt: BASE_TIME, simulateOpenBusyWait: true });
    const first = await w.receive();
    assert.equal(first.openAttempts, 1, 'it tried to open the store once');
    assert.deepEqual(first.busy, ['open'], 'its store open got SQLITE_BUSY');

    let final = first;
    let expectedAt = BASE_TIME + BUSY_TIMEOUT;
    if (lifetimeMs > BUSY_TIMEOUT) {
      assert.equal(first.result, null, 'its first open gave up before its deadline, so it sleeps one poll');
      const almost = await w.advance(pollMs - 1);
      assert.equal(almost.result, null, 'it still sleeps 1 ms before its next poll ends');
      assert.equal(almost.openAttempts, 1, 'it has not opened the store again');
      final = await w.advance(1);
      expectedAt = BASE_TIME + BUSY_TIMEOUT + pollMs;
    }

    assert.deepEqual(final.result, { code: 0, stderr: '', at: expectedAt }, 'it ends quietly past its deadline');
    assert.equal(final.openAttempts, 1, 'it did not open the store a second time');
    assert.deepEqual(await w.exited, { code: 0, signal: null, stderr: '' }, 'it exits 0 with no hint or renewal line');
    assert.ok(!final.result.stderr.includes('heyfleet:'), 'no hint and no renewal line');
    assert.equal(recordPid(db), null, 'it wrote no waiter record');
    writer.exec('COMMIT');
  } finally {
    await w?.destroy();
    writer.close();
  }
}

test('a Stop that cannot open the store for longer than its whole lifetime ends quietly at about its deadline plus one busy timeout, before the lock is gone, with no record of its own', T, async (t) => {
  await busyPastLifetime(t, { lifetimeMs: 1500, pollMs: 500 });
});

test('a Stop whose busy store open gives up just before its deadline does not open again after it: it ends quietly at its next poll, before the lock is gone, with no record of its own', T, async (t) => {
  await busyPastLifetime(t, { lifetimeMs: 6500, pollMs: 2000 });
});

// E: a holder that ends just after the waiting Stop's deadline. The holder W1
// is recorded alive with its until 0.5 s from now, so the Stop (1.5 s
// lifetime, 1 s poll) waits. W1 dies 1.7 s after the Stop started: after the
// Stop's deadline, before its next poll ends (at 2 s). All on a clock that the
// test moves (helpers holdClock), so nothing comes late. The Stop's
// lifetime is over before it armed, so it must end { code: 0, stderr: '' }:
// no renewal line, and the record is still W1's, not its own.
test('a Stop whose holder dies just after the Stop\'s own deadline, before its next poll, ends quietly with no renewal and does not arm', T, async (t) => {
  const { db, run, state, live } = await inProcess(t);
  holdClock(t);
  const OWN_LIFE = 1500;

  const held = JSON.stringify({ pid: W1, until: Date.now() + 500 });
  db.store.setState(WAITER_KEY, held);
  const startedAt = Date.now();
  const stop = follow(run(stopInput(CHAT), { parentPid: P1, selfPid: W2, lifetimeMs: OWN_LIFE, pollMs: 1000 }).promise);
  await advance(t, 300);
  assert.equal(stop.settled, false, 'set-up: the Stop waits for the live holder near its until');
  assert.equal(state(WAITER_KEY), held, 'set-up: the record is still the holder\'s');

  await advance(t, 700); // its first poll: the holder still lives
  await advance(t, 700);
  live.kill(W1);
  const killedAt = Date.now() - startedAt;
  assert.ok(killedAt >= OWN_LIFE && killedAt < 2000, `set-up: the holder died after the Stop's deadline and before its next poll ended (${killedAt} ms after its start)`);

  const value = await endsIn(t, stop, 300); // its next poll
  assert.deepEqual(value, { code: 0, stderr: '' }, 'its lifetime was over before it armed: it ends quietly, with no renewal line');
  assert.equal(state(WAITER_KEY), held, 'it did not arm: the record is still the holder\'s, not its own');
});
