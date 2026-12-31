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
// The seam: real processes. Each waiter runs in its own node process with the
// real pidAlive and its own process.pid as selfPid; its parentPid (the chat's
// Claude Code process) is this test process, which stays alive. A waiter with a
// short lifetime is a small module run with `node -e` that calls the public
// waiter() of plugins/claude-code/lib/plugin.js, as scripts/waiter.js does (and ends
// on SIGTERM the same way); a new Stop is scripts/waiter.js itself, the hook's real
// entry point, with the hook's JSON on stdin. The writer is another node
// process that takes the store's write lock (BEGIN IMMEDIATE on store.db) and
// lets it go on command. Identities are set with whoami through the hook and an
// in-process tool server (helpers whoamiAs), which is then ended. The
// notices are stored through the real receive path (helpers holdStore).
//
// Waiter 1's pollMs is longer than its lifetime, so it makes one look when it
// arms and its last look at its lifetime end, and no poll in between: the
// writer's lock meets only the last look, as in the fault.
//
// In probe(), waiter 1 runs on a hand clock: Date and setTimeout in its process
// are Node's mock timers, which move only when the test says so on stdin: first
// to 1 ms before its lifetime end, where it must still sleep, and then over that
// end. The test sends the second only once it has seen the writer hold the
// lock, so the last look meets the lock however slow a process is
// (on a real clock the lock had to land in the last 400 ms of a
// lifetime that ran in another process). SQLite's busy timeout is native and
// stays real; so do the clocks of the writer, this process and the new Stop,
// except that in the "1 s before" test the new Stop's Date.now() is held until
// the test has seen its first try to arm (HELD_CLOCK). The test with no
// writer has waiter 1 on that clock too. ownLifetime() drives both waiters'
// clocks and uses a separate barrier described with those tests.
//
// Why waiter 1 is paused (SIGSTOP) for a moment: when the writer lets go,
// waiter 1's cleanup and the new Stop's waiter both wait on the lock, and
// SQLite's busy handler picks no order between them. When the fault was found, the new
// waiter went first (the second returned 0 at 6446 ms, and the first returned
// 0 at 6477 ms). The test makes that order certain: it pauses waiter 1 just
// before the writer lets go and lets it run again 1.5 s later (or as soon as
// the new waiter has ended). A paused process is still alive. Any order the
// scheduler could give must leave one waiter listening, so a waiter that is
// right gives the same result with or without the pause. Node has no SIGSTOP
// on Windows, so the tests that pause are skipped there (as lease.test.js
// does); a pause that fails anywhere else fails the test as a set-up error.
// The test with more than 5 s of lock left at the new Stop's open runs with
// no pause, on every platform.
//
// The other tests run in process (made-up pids and an
// injected isAlive, as reopen-hooks.test.js does): a waiting Stop whose own
// chat process is gone, and records that are far from their until.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setChat } from '../../core/chats.js';
import {
  plugin, makeHome, holdStore, startServer, childEnv, envOf, ON_ENV, storeFile, PLUGIN_LIB,
  stopInput, promptInput, hintText, whoamiAs, runBin, within, settlesWithin, sleep, repoRoot,
  holdClock, advance, follow, endsIn,
} from './helpers.js';

const T = { timeout: 30_000 };
const isWindows = process.platform === 'win32';
// The tests that pause waiter 1 with SIGSTOP.
const PAUSES = { ...T, skip: isWindows && 'SIGSTOP and SIGCONT do not exist on Windows (Node child_process), and these tests pause waiter 1 with them' };
const CHAT = 'chat-1';
const WAITER_KEY = `claude-code/waiter/${CHAT}`;
const HINT = `${hintText('kq', 1)}\n`;

// Waiter 1 of probe(): a short lifetime, and no poll between its first look
// and its last.
const LIFE = 1500;
const ONE_LOOK = { lifetimeMs: LIFE, pollMs: 5000 };
// The writer takes the lock this long before waiter 1's last look, and holds
// it HOLD ms (6.3 s across the last look when the fault was found), or longer when
// that look takes longer to give up (see probe()).
const LOCK_BEFORE_LAST = 400;
const HOLD = 6300;
// The store's busy timeout (docs/design.md). SQLite adds up the short sleeps it
// asked for, so on a slow machine it lasts longer than this in real time
// (14.8 s at macOS background priority).
const BUSY_TIMEOUT = 5000;
// How long probe() waits for waiter 1's last look to give up on the lock.
const GIVE_UP_LIMIT = 20_000;

// ------------------------------------------------------------ processes

// A waiter with a chosen lifetime and poll, in its own process. It calls the
// public waiter() as scripts/waiter.js does: env and home of the process, the
// Stop input, parentPid = its parent (this test process), selfPid and isAlive
// left to their defaults; SIGTERM aborts it and it exits 0.
// With handClock, its Date and setTimeout stand still (see the top). It says
// "asleep" once waiter() has given control back: its open, its arm and its
// first look run in one go, up to its first sleep. On "nearly" it moves its
// clock to 1 ms before the end of its lifetime, lets the event loop turn, and
// says "still asleep" when the waiter has begun no transaction since (a look is
// one). On "end" it says "last look" and moves its clock that last millisecond;
// when that look's BEGIN IMMEDIATE then fails with SQLITE_BUSY, it says "last
// look gave up on the lock".
// It says its start and its end as its own Date.now() reads them.
const WAITER_CHILD = `
import { waiter } from ${JSON.stringify(pathToFileURL(PLUGIN_LIB).href)};
const { chat, lifetimeMs, pollMs, handClock } = JSON.parse(process.env.ISSUE63_WAITER);
if (handClock) {
  const { mock } = await import('node:test');
  const { DatabaseSync } = await import('node:sqlite');
  const { createInterface } = await import('node:readline');
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let looking = false;
  let begun = 0;
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (line === 'nearly') {
      const before = begun;
      mock.timers.tick(lifetimeMs - 1);
      setImmediate(() => console.log(begun === before ? 'still asleep' : 'woke early'));
    }
    if (line === 'end') { looking = true; console.log('last look'); mock.timers.tick(1); }
  });
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'BEGIN IMMEDIATE') begun += 1;
    try {
      return exec.call(this, sql);
    } catch (error) {
      if (looking && sql === 'BEGIN IMMEDIATE' && (error.errcode & 0xff) === 5) {
        looking = false; // the waiter's cleanup may meet the lock too
        console.log('last look gave up on the lock');
      }
      throw error;
    }
  };
}
const stop = new AbortController();
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => stop.abort());
const input = { session_id: chat, hook_event_name: 'Stop', cwd: '/' };
console.log('start ' + Date.now());
const running = waiter({ env: process.env, home: process.env.HOME, input, parentPid: process.ppid, lifetimeMs, pollMs, signal: stop.signal });
if (handClock) console.log('asleep');
const { code, stderr } = await running;
console.log('end ' + Date.now());
if (stop.signal.aborted) process.exit(0);
if (stderr) process.stderr.write(stderr);
process.exit(code);
`;

// Preloaded into a new Stop (scripts/waiter.js, unchanged) by the test that needs its
// first try inside waiter 1's last poll: Date.now() stands still at
// ISSUE100_HELD until SIGUSR2, so that try reads that moment however late the
// process starts. On SIGUSR2 it says what Date.now() last gave, and the clock
// runs on; a process that ends before that says it too. Timers are real throughout.
const HELD_CLOCK = `
const real = Date.now;
let held = Number(process.env.ISSUE100_HELD);
let last = null;
Date.now = () => (last = held ?? real());
process.on('SIGUSR2', () => { console.log('read ' + last); held = null; });
process.on('exit', () => { if (held !== null) console.log('read ' + last); });
`;
const preload = (env, code) => `${env.NODE_OPTIONS ?? ''} --import=data:text/javascript,${encodeURIComponent(code)}`.trim();
// Preloaded into a new Stop (scripts/waiter.js, unchanged) that must meet the lock at
// its open: it says so each time SQLite gives up on the lock.
const SAY_BUSY = `
import { DatabaseSync } from 'node:sqlite';
const { exec } = DatabaseSync.prototype;
DatabaseSync.prototype.exec = function (sql) {
  try { return exec.call(this, sql); } catch (error) {
    if ((error.errcode & 0xff) === 5) console.log('gave up on the lock');
    throw error;
  }
};
`;
const NEW_STOP = 'issue100-new-stop'; // its CLAUDE_CODE_HOST_SESSION_ID

// Another writer on the store: "lock" takes the write lock (BEGIN IMMEDIATE),
// "release" commits it; each answers one line on stdout.
const WRITER_CHILD = `
import { DatabaseSync } from 'node:sqlite';
import readline from 'node:readline';
const db = new DatabaseSync(process.env.ISSUE63_STORE, { timeout: 3000 });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line === 'lock') { db.exec('BEGIN IMMEDIATE'); console.log('locked'); }
  if (line === 'release') { db.exec('COMMIT'); console.log('released'); }
});
console.log('ready');
`;

// Tracks a child: its stdout and stderr, when it exited and with what code.
// Killed when the test ends (SIGCONT first, in case it is paused).
function track(t, child) {
  const out = { proc: child, pid: child.pid, stdout: '', stderr: '', exit: null, startedAt: Date.now() };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { out.stdout += d; });
  child.stderr.on('data', (d) => { out.stderr += d; });
  child.stdin?.on('error', () => {});
  out.exited = new Promise((resolve) => child.once('exit', (code, signal) => {
    out.exit = { code, signal, at: Date.now() };
    resolve(out.exit);
  }));
  out.running = () => out.exit === null;
  out.signal = (name) => {
    if (!out.running()) return false;
    try {
      process.kill(child.pid, name);
      return true;
    } catch {
      return false;
    }
  };
  t.after(async () => {
    if (out.running()) {
      out.signal('SIGCONT');
      child.kill('SIGKILL');
    }
    await out.exited;
  });
  return out;
}

function nodeChild(t, code, env, { stdin = 'ignore' } = {}) {
  return track(t, spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: repoRoot, env, stdio: [stdin, 'pipe', 'pipe'] }));
}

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

async function until(cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(10);
  }
  return cond();
}
const sleepUntil = (at) => sleep(Math.max(0, at - Date.now()));

// Waits until a child has said a line on stdout; returns when it saw it.
async function said(w, who, word, ms = 5000) {
  const has = () => w.stdout.split('\n').includes(word);
  const ok = await until(() => has() || !w.running(), ms);
  assert.ok(ok && has(), `set-up: ${who} said "${word}" within ${ms} ms and before it ended (stdout ${JSON.stringify(w.stdout)}, stderr ${JSON.stringify(w.stderr)})`);
  return Date.now();
}

// A home set up with identity A and friend B; chat-1 holds kq/home (whoami
// through the hook and an in-process tool server, then ended). The test holds
// the mailroom lease and stores notices through it.
async function homeChat(t) {
  const ctx = makeHome(t, { prefix: 'issue63-cc-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  await whoamiAs(ctx, srv, CHAT, 'kq');
  await srv.end();
  const env = childEnv(ctx.home, ON_ENV);
  const P = await plugin();
  assert.equal(typeof P.RENEW_LINE, 'string', 'plugin.js exports RENEW_LINE, a string');

  // A waiter with a chosen lifetime and poll, in its own process.
  const waiterChild = (opts) => nodeChild(t, WAITER_CHILD, { ...env, ISSUE63_WAITER: JSON.stringify({ chat: CHAT, ...opts }) }, { stdin: opts.handClock ? 'pipe' : 'ignore' });
  // A new Stop for the chat: scripts/waiter.js with the hook's input.
  const stop = (extra = {}) => {
    const run = runBin(t, 'waiter', { env: { ...env, ...extra }, input: stopInput(CHAT) });
    run.pid = run.proc.pid;
    run.startedAt = Date.now();
    run.exit = null;
    run.exited.then((e) => { run.exit = { ...e, at: Date.now() }; });
    run.running = () => run.exit === null && run.proc.exitCode === null && run.proc.signalCode === null;
    return run;
  };
  // Waits until the record names the given waiter; returns when it saw it.
  const armed = async (w, what) => {
    const ok = await until(() => recordPid(db) === w.pid || !w.running(), 5000);
    assert.ok(ok && recordPid(db) === w.pid, `set-up: ${what} armed and recorded its pid (record: ${recordPid(db)}, pid ${w.pid}, exit ${JSON.stringify(w.exit)}, stderr ${JSON.stringify(w.stderr)})`);
    return Date.now();
  };
  return { ctx, db, env, P, waiterChild, stop, armed };
}

async function writer(t, ctx, env) {
  const w = nodeChild(t, WRITER_CHILD, { ...env, ISSUE63_STORE: storeFile(ctx.home) }, { stdin: 'pipe' });
  const line = (word) => said(w, 'the writer', word);
  await line('ready');
  return {
    proc: w,
    async lock() {
      w.proc.stdin.write('lock\n');
      return line('locked');
    },
    // sentAt: the time the test asked for the release. The writer commits
    // after that and before it says "released", which the test sees up to
    // one poll (10 ms) later, so no one can take the lock before sentAt.
    sentAt: null,
    async release() {
      this.sentAt = Date.now();
      w.proc.stdin.write('release\n');
      return line('released');
    },
  };
}

// Waiter 1 on the hand clock: armed, its first look over (so it cannot meet the
// lock), and still asleep 1 ms before its lifetime end (no look before the last).
const GAVE_UP = 'last look gave up on the lock';
async function waiterOne({ waiterChild, armed }) {
  const w1 = waiterChild({ ...ONE_LOOK, handClock: true });
  await armed(w1, 'waiter 1');
  await said(w1, 'waiter 1', 'asleep');
  w1.proc.stdin.write('nearly\n');
  await said(w1, 'waiter 1', 'still asleep');
  return w1;
}

// The writer holds the lock since lockedAt: only now does waiter 1's lifetime
// end. Returns when the test saw its last look begin.
async function endLifetime(w1, lockedAt) {
  await sleepUntil(lockedAt + LOCK_BEFORE_LAST);
  w1.proc.stdin.write('end\n');
  return said(w1, 'waiter 1', 'last look');
}

// ============================================================ a Stop during a busy last look

// Waiter 1 (lifetime LIFE, on the hand clock) arms and sleeps, and still sleeps
// 1 ms before its lifetime end; the writer takes the lock; LOCK_BEFORE_LAST ms
// later the test ends waiter 1's lifetime, so it makes its last look; the
// writer lets go HOLD - LOCK_BEFORE_LAST ms after the test saw that look start,
// so HOLD ms after the lock when nothing is slow, but never before the test saw
// that look give up on the lock, however long its busy timeout lasts; a new
// Stop starts at `secondAt` ms after the writer took the lock. Then: exactly
// one live waiter for the chat, the new one, and a notice wakes it.
// Options:
// `secondBeforeDeadline`: start the new Stop this many ms before waiter 1's
// deadline, before the writer takes the lock (in place of `secondAt`); the lock
// then comes LOCK_BEFORE_LAST ms before that deadline, counted from the Stop, or
// later: only after the test saw the Stop's first try to arm, which reads
// waiter 1's record with FIRST_TRY_LEFT ms left, less than one poll.
// `secondOnGiveUp`: start the new Stop when the test saw waiter 1's last look
// give up on the lock (in place of `secondAt`), so while waiter 1's cleanup waits.
// `lockLeftAtStart`: the writer holds the lock at least this many ms after the
// new Stop started (400 ms more are planned), however late that start was.
// `openGivesUp`: the writer lets go only after the new Stop's store open gave up on
// the lock once, however late that open was, so the Stop has to open again.
// `pauseMs`: how long waiter 1 stays paused after the writer lets go at most.
// `watchRecord`: read the record every 20 ms while waiter 1 is paused, and
// return what was read.
// `pause` (default true) can be false, for a run with no
// SIGSTOP; `hold` is how long the writer holds the lock (HOLD, counted as
// above, so longer when the last look starts or gives up late); `startWindow`
// [lo, hi] is where, in ms after the lock was taken, the new Stop must have
// started (checked as set-up, so a slow start cannot pass for the moment the
// test is about). Waiter 1 must end quietly: exit 0, no hint.
const WHY_63 = 'The new waiter saw waiter 1\'s record with a live pid and armed nothing, then waiter 1 ended quietly, so nothing listens for the home chat';

const STOP_POLL = 1000; // scripts/waiter.js: the default poll
const FIRST_TRY_LEFT = 500;

// Waits until a new Stop, started with NEW_STOP as its host session id, has made
// its first try to arm. An arm writes the chat's process record in the transaction
// that reads waiter 1's record, so NEW_STOP in it shows that the try took place.
async function firstTry(db, w2) {
  const tried = () => JSON.parse(db.store.getState(CHAT_PROC_KEY) ?? 'null')?.local === NEW_STOP;
  await until(() => tried() || !w2.running(), 5000);
  assert.ok(tried(), `set-up: the new Stop made its first try to arm within 5000 ms (exit ${JSON.stringify(w2.exit)}, stderr ${JSON.stringify(w2.stderr)})`);
}

// Starts a new Stop whose first try to arm reads waiter 1's record with
// FIRST_TRY_LEFT ms left; returns once the test saw that try and the Stop's
// clock runs on.
async function stopInLastPoll(db, env, stop) {
  const { until: end } = JSON.parse(db.store.getState(WAITER_KEY));
  const w2 = stop({
    ISSUE100_HELD: String(end - FIRST_TRY_LEFT),
    CLAUDE_CODE_HOST_SESSION_ID: NEW_STOP,
    NODE_OPTIONS: preload(env, HELD_CLOCK),
  });
  await firstTry(db, w2);
  w2.proc.kill('SIGUSR2');
  const read = () => /^read (\d+)$/m.exec(w2.stdout)?.[1];
  await until(() => read() !== undefined || !w2.running(), 5000);
  const left = end - Number(read());
  assert.ok(left > 0 && left < STOP_POLL, `set-up: the new Stop's first try read waiter 1's record with ${left} ms left, more than 0 and less than one poll (${STOP_POLL} ms) (stdout ${JSON.stringify(w2.stdout)}, exit ${JSON.stringify(w2.exit)}, stderr ${JSON.stringify(w2.stderr)})`);
  return w2;
}

async function probe(t, { secondAt, secondOnGiveUp = false, secondBeforeDeadline, moment, pauseMs = 1500, watchRecord = false, pause = true, hold = HOLD, startWindow, lockLeftAtStart = 0, openGivesUp = false, why = WHY_63 }) {
  const { ctx, db, env, waiterChild, stop, armed } = await homeChat(t);
  const lockOwner = await writer(t, ctx, env);

  const w1 = await waiterOne({ waiterChild, armed });
  let w2 = null;
  if (secondBeforeDeadline !== undefined) {
    w2 = await stopInLastPoll(db, env, stop);
    await sleepUntil(w2.startedAt + secondBeforeDeadline - LOCK_BEFORE_LAST);
    assert.ok(w2.running(), `the new Stop, whose first try read waiter 1's record with less than one poll left, waits for waiter 1 (it ended: ${JSON.stringify(w2.exit)}, stderr ${JSON.stringify(w2.stderr)})`);
  }
  const lockedAt = await lockOwner.lock();
  const lastLookAt = await endLifetime(w1, lockedAt);
  if (w2 === null && secondAt < 1000) {
    await sleepUntil(lockedAt + secondAt);
    w2 = stop(openGivesUp ? { NODE_OPTIONS: preload(env, SAY_BUSY) } : {});
    assert.ok(!w1.stdout.includes(GAVE_UP), 'set-up: the new Stop started while waiter 1\'s last look waited on the lock');
  }
  await sleepUntil(lockedAt + 1000);
  assert.ok(w1.running(), `set-up: the writer took the lock before waiter 1's last look, so waiter 1 is still waiting on it a second later (it ended: ${JSON.stringify(w1.exit)}, stderr ${JSON.stringify(w1.stderr)})`);

  if (w2 === null && secondOnGiveUp) {
    await said(w1, 'waiter 1', GAVE_UP, GIVE_UP_LIMIT);
    w2 = stop();
    assert.ok(w1.running() && recordPid(db) === w1.pid, `set-up: the new Stop started ${moment} (record: ${recordPid(db)}, waiter 1 ${w1.pid}, exit ${JSON.stringify(w1.exit)})`);
  }
  if (w2 === null) {
    await sleepUntil(lockedAt + secondAt);
    w2 = stop();
  }
  const startedAfterLock = w2.startedAt - lockedAt;
  if (startWindow) {
    const [lo, hi] = startWindow;
    assert.ok(startedAfterLock >= lo && startedAfterLock <= hi, `set-up: the new Stop started ${moment}: ${startedAfterLock} ms after the lock, window ${lo} to ${hi} ms`);
  }

  // Waiter 1's last look gave up, and its cleanup waits on the lock; pause it
  // just before the writer lets go, so the new waiter decides first, as in the
  // fault.
  const gaveUpAt = await said(w1, 'waiter 1', GAVE_UP, GIVE_UP_LIMIT);
  if (openGivesUp) await said(w2, 'the new Stop, at its store open,', 'gave up on the lock', GIVE_UP_LIMIT);
  const releaseAt = Math.max(lastLookAt + hold - LOCK_BEFORE_LAST, gaveUpAt + 200, w2.startedAt + lockLeftAtStart + 400);
  await sleepUntil(releaseAt - 200);
  let paused = false;
  if (pause) {
    assert.ok(w1.running(), `set-up: waiter 1 still waits on the lock just before the writer lets go (it ended: ${JSON.stringify(w1.exit)})`);
    paused = w1.signal('SIGSTOP');
    assert.ok(paused, `set-up: waiter 1 (pid ${w1.pid}) was paused with SIGSTOP`);
  }
  await sleepUntil(releaseAt);
  if (pause) {
    assert.ok(w2.running(), `set-up: the new Stop's waiter was still running when the writer let go, so it decides after the lock is gone (it ended: ${JSON.stringify(w2.exit)}, stderr ${JSON.stringify(w2.stderr)})`);
  }
  const releasedAt = await lockOwner.release();
  if (lockLeftAtStart > 0) {
    assert.ok(releasedAt - w2.startedAt >= lockLeftAtStart, `set-up: the writer let go ${releasedAt - w2.startedAt} ms after the new Stop started (at least ${lockLeftAtStart} ms wanted)`);
  }
  const seen = [];
  if (watchRecord) {
    // Waiter 1 is paused while it waits on the lock, so it has not cleared
    // its record and cannot until it runs again; the lock is free now.
    const end = Date.now() + pauseMs;
    while (Date.now() < end && w2.running()) {
      seen.push(recordPid(db));
      await sleep(20);
    }
    seen.push(recordPid(db));
  } else if (pause) {
    await settlesWithin(w2.exited, pauseMs);
  }
  const bothAlive = paused && w1.running() && w2.running();
  const resumedAt = Date.now();
  if (paused) assert.ok(w1.signal('SIGCONT'), `set-up: waiter 1 (pid ${w1.pid}) was let run again with SIGCONT`);

  await within(w1.exited, 8000, 'waiter 1 to end after the writer let go');
  assert.ok(w1.exit.at >= (paused ? resumedAt : lockOwner.sentAt), `set-up: waiter 1 ended after the writer let go${paused ? ' and after it ran again' : ''} (${w1.exit.at - lockOwner.sentAt} ms after the test asked for the release)`);
  // A second waiter that waits for waiter 1 to end may claim the record after it.
  await until(() => recordPid(db) === w2.pid || !w2.running(), 5000);

  const ended = w2.exit
    ? `ended with code ${w2.exit.code} ${w2.exit.at - w2.startedAt} ms after it started (the test saw the writer let go ${releasedAt - w2.startedAt} ms after it started; stderr ${JSON.stringify(w2.stderr)})`
    : 'running';
  assert.ok(
    w2.running(),
    `the new Stop's waiter (started ${moment}) must still be listening once both settled, but it ${ended}; ` +
      `waiter 1 ended with code ${w1.exit.code} (stderr ${JSON.stringify(w1.stderr)}). ` +
      why,
  );
  assert.equal(recordPid(db), w2.pid, `the waiter record names the new waiter's pid ${w2.pid} (waiter 1 was ${w1.pid})`);

  const id = await db.put({ bot: 'kq', wake: true });
  const woke = await within(w2.done, 6000, 'the new waiter to wake the chat for a notice');
  assert.equal(woke.code, 2, `a notice stored after the overlap makes the new waiter exit 2 (stderr ${JSON.stringify(woke.stderr)})`);
  assert.equal(woke.stderr, HINT, 'with the hint');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: CHAT }], 'the notice is announced once, in chat-1');
  assert.equal(w1.exit.code, 0, `waiter 1 ended quietly after its busy last look: exit 0 (stderr ${JSON.stringify(w1.stderr)})`);
  assert.ok(!w1.stderr.includes('heyfleet:'), `waiter 1 gave no hint and no renewal line (stderr ${JSON.stringify(w1.stderr)})`);
  return { seen, bothAlive, w1, w2, releasedAt, startedAfterLock };
}

test('a Stop during waiter 1\'s busy last look leaves one live waiter, the new one, which a later notice wakes', PAUSES, async (t) => {
  // During the busy last look: it began LOCK_BEFORE_LAST after the lock and
  // waits out the busy timeout.
  await probe(t, {
    secondAt: LOCK_BEFORE_LAST + 2500,
    moment: 'during waiter 1\'s busy last look',
    startWindow: [LOCK_BEFORE_LAST + 500, LOCK_BEFORE_LAST + BUSY_TIMEOUT - 500],
  });
});

test('a Stop while waiter 1 waits to clear its record after its busy last look leaves one live waiter, the new one, which a later notice wakes', PAUSES, async (t) => {
  // After the busy last look gave up, while waiter 1's cleanup waits on the
  // lock: on that event, not at a time, because the busy timeout
  // lasts longer on a slow machine. The lock goes at least 250 ms later.
  await probe(t, {
    secondOnGiveUp: true,
    moment: 'while waiter 1 waits to clear its record',
    lockLeftAtStart: 250,
  });
});

// docs/design.md, the Claude Code row of the wake table: a Stop that comes in a
// live waiter's last minute (its record's until within 60 s) waits for that
// waiter to end or clear its record, polling, and then arms.

// A: the new Stop comes before waiter 1's last look, inside its last minute
// (1 s before its deadline) and before the writer takes the lock, so its own
// later tries to arm meet the lock as well. Its first try comes before the lock
// and reads less than one poll (1 s) left: it must wait then too.
test('a Stop 1 s before waiter 1\'s deadline, before the writer locks the store across waiter 1\'s last look, leaves one live waiter, the new one, which a later notice wakes', PAUSES, async (t) => {
  // It starts LOCK_BEFORE_LAST - 1000 ms after the lock: before it, as the
  // upper bound proves. The lower bound is wide because waiter 1's end follows
  // the lock: when the lock comes late, the Stop still waits for waiter 1, and
  // its tries still meet the lock.
  await probe(t, { secondBeforeDeadline: 1000, moment: '1 s before waiter 1\'s deadline, before the lock', startWindow: [-5000, -150] });
});

// A Stop's store open takes the write lock
// too (the schema, BEGIN IMMEDIATE), with the store's 5 s busy timeout. A Stop
// that starts 600 ms into the writer's lock, 200 ms into waiter 1's busy last
// look, has more than 5 s of the lock still to run when it opens the store.
// The lock is held 7 s here (6.3 s when the fault was found), so that more than
// 5 s stays left even if the new process takes over a second to start: set-up
// checks that the writer let go at least 6 s after the Stop started. When the
// Stop starts late, the lock is held as much longer. No pause:
// this runs on every platform, and waiter 1's cleanup and the new waiter meet
// the free lock in whatever order SQLite gives.
test('a Stop that starts 600 ms into a 7 s write lock, with more than 5 s of the lock left when it opens the store, still ends as the one live listener once the lock is gone, and a later notice wakes it', T, async (t) => {
  const HOLD_LONG = 7000;
  await probe(t, {
    secondAt: LOCK_BEFORE_LAST + 200,
    moment: '200 ms into waiter 1\'s busy last look, with more than 5 s of the lock left',
    pause: false,
    hold: HOLD_LONG,
    lockLeftAtStart: BUSY_TIMEOUT + 1000, // the 5 s busy timeout plus 1 s for the process to start
    openGivesUp: true,
    why: 'The new waiter\'s store open waited out the 5 s busy timeout and failed (SQLite error 5), so nothing listens for the home chat',
  });
});

// B: one waiter per chat while waiter 1 lives. Waiter 1 is paused while it
// waits on the lock for its cleanup; the writer then lets go, and for 2.5 s
// the new Stop's waiter (polling once a second) could take the record. It
// must not: the record names waiter 1 until waiter 1 clears it or ends.
test('while waiter 1 is alive in its last minute and has not cleared its record, an overlapping Stop does not take the record', PAUSES, async (t) => {
  const { seen, bothAlive, w1, w2 } = await probe(t, {
    secondAt: LOCK_BEFORE_LAST + 2500,
    moment: 'during waiter 1\'s busy last look',
    startWindow: [LOCK_BEFORE_LAST + 500, LOCK_BEFORE_LAST + BUSY_TIMEOUT - 500],
    pauseMs: 2500,
    watchRecord: true,
  });
  assert.ok(bothAlive, 'set-up: both waiters were alive through the watch, waiter 1 paused before its cleanup');
  assert.ok(seen.length >= 50, `set-up: the record was read through the 2.5 s watch (${seen.length} reads)`);
  const others = [...new Set(seen)].filter((pid) => pid !== w1.pid);
  assert.deepEqual(others, [], `every read named waiter 1 (pid ${w1.pid}); the new waiter is pid ${w2.pid}`);
});

// Each waiter still has its own process and real pid. The worker thread runs
// the waiter with a hand clock and a zero SQLite busy timeout. After waiter 1's
// last look gets SQLITE_BUSY from the real database, it holds that error until
// the test lets the look finish. The child can relay messages while its thread
// is blocked, so this needs no process pause or platform-specific signal.
const LIFETIME_CHILD = `
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

if (isMainThread) {
  const options = JSON.parse(process.env.HEYFLEET_TEST_WAITER);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: [], workerData: { ...options, gate: options.holdLastLook ? gate : null },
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
  const { input, startAt, lifetimeMs, pollMs, gate } = workerData;
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: startAt });

  let transactions = 0;
  let busy = [];
  let busyTimeout;
  let result = null;
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (sql) {
    const open = sql.startsWith('BEGIN IMMEDIATE;');
    const transaction = sql === 'BEGIN IMMEDIATE';
    if (open) busyTimeout = this.prepare('PRAGMA busy_timeout').get().timeout;
    if (transaction) transactions += 1;
    try {
      return exec.call(this, sql);
    } catch (error) {
      if ((error.errcode & 0xff) === 5 && (open || transaction)) {
        busy.push(open ? 'open' : 'transaction');
        if (gate && transaction) {
          parentPort.postMessage({ type: 'busy last look', at: Date.now() });
          Atomics.wait(gate, 0, 0);
        }
      }
      throw error;
    }
  };

  // Let the waiter's promise continuations run before reporting what this
  // clock step did. A missing wake or an unexpected exit is visible here.
  function checkpoint() {
    setImmediate(() => {
      parentPort.postMessage({ type: 'checkpoint', busy, busyTimeout, transactions, result });
      busy = [];
      if (result) parentPort.close();
    });
  }
  parentPort.on('message', (ms) => {
    mock.timers.tick(ms);
    checkpoint();
  });
  waiter({
    env: process.env, home: process.env.HOME, input, parentPid: process.ppid,
    lifetimeMs, pollMs, busyTimeoutMs: 0,
  }).then(({ code, stderr }) => { result = { code, stderr, at: Date.now() }; });
  checkpoint();
}
`;
const lifetimeChildUrl = `data:text/javascript,${encodeURIComponent(LIFETIME_CHILD)}`;

function lifetimeChild(t, name, env, options) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])', lifetimeChildUrl], {
    cwd: repoRoot,
    env: { ...env, HEYFLEET_TEST_WAITER: JSON.stringify({ input: stopInput(CHAT), ...options }) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    signal: t.signal,
  });
  const events = on(child, 'message', { close: ['close'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal, stderr })));
  const receive = async (type = 'checkpoint') => {
    const { value: [event] = [] } = await events.next();
    assert.equal(event?.type, type, `${name}: expected ${type}, got ${JSON.stringify(event)} (stderr ${JSON.stringify(stderr)})`);
    if (type === 'checkpoint') {
      assert.equal(event.busyTimeout, 0, `${name}: SQLite busy timeout ${event.busyTimeout} ms (stderr ${JSON.stringify(event.result?.stderr ?? stderr)})`);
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
    resume() { child.send('resume'); },
    exited,
    async destroy() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      await events.return();
    },
  };
}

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
  const startAt = Date.UTC(2026, 11, 30);
  const oldDeadline = startAt + LIFE;
  const newStart = duringBusyLook ? oldDeadline : oldDeadline - FIRST_TRY_LEFT;
  const w1 = lifetimeChild(t, 'waiter 1', env, { ...ONE_LOOK, startAt, holdLastLook: true });
  let w2;
  const startSecond = () => lifetimeChild(t, 'waiter 2', { ...env, CLAUDE_CODE_HOST_SESSION_ID: NEW_STOP }, {
    startAt: newStart, lifetimeMs: OWN_LIFE, pollMs: STOP_POLL,
  });
  const checkWaiting = ({ result }, phase) => {
    assert.equal(result, null, `waiter 2 must still be waiting ${phase} (result ${JSON.stringify(result)})`);
    assert.equal(recordPid(db), w1.pid, `waiter 1 still owns the record ${phase}`);
  };
  const checkedOwner = () => JSON.parse(db.store.getState(CHAT_PROC_KEY) ?? 'null')?.local;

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
  const { db, waiterChild, stop, armed } = await homeChat(t);
  const w1 = waiterChild({ lifetimeMs: 600_000, pollMs: 200 });
  await armed(w1, 'waiter 1 (10 minutes of lifetime left)');

  const w2 = stop();
  const second = await within(w2.done, 5000, 'the second Stop\'s waiter to end');
  assert.equal(second.code, 0, `the second waiter arms nothing and exits 0 (stderr ${JSON.stringify(second.stderr)})`);
  assert.equal(second.stderr, '', 'and says nothing');
  const ms = w2.exit?.at ? w2.exit.at - w2.startedAt : Date.now() - w2.startedAt;
  assert.ok(ms < 3000, `at once: it does not wait for waiter 1 (${ms} ms, process start included)`);
  assert.ok(w1.running(), 'waiter 1 still runs');
  assert.equal(recordPid(db), w1.pid, 'the record still names waiter 1');

  const id = await db.put({ bot: 'kq', wake: true });
  await within(w1.exited, 5000, 'waiter 1 to wake the chat');
  assert.equal(w1.exit.code, 2, `waiter 1 exits 2 for the notice (stderr ${JSON.stringify(w1.stderr)})`);
  assert.equal(w1.stderr, HINT, 'with the hint');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: CHAT }], 'announced once, in chat-1');
});

// ============================================================ last look not blocked

test('no writer: waiter 1 renews at its lifetime end, and with an overlapping Stop and the renewal turn\'s Stop exactly one waiter listens and a later notice is announced once', T, async (t) => {
  const { db, P, waiterChild, stop, armed } = await homeChat(t);
  const w1 = await waiterOne({ waiterChild, armed });

  // A Stop that overlaps waiter 1's last look: it makes its first try to arm
  // while waiter 1 sleeps 1 ms before its lifetime end, and only then does that
  // lifetime end.
  const w2 = stop({ CLAUDE_CODE_HOST_SESSION_ID: NEW_STOP });
  await firstTry(db, w2);
  w1.proc.stdin.write('end\n');

  await within(w1.exited, 8000, 'waiter 1 to end at its lifetime');
  assert.equal(w1.exit.code, 2, `waiter 1, not blocked, renews: exit 2 (stderr ${JSON.stringify(w1.stderr)})`);
  assert.equal(w1.stderr, P.RENEW_LINE + '\n', 'with RENEW_LINE');

  // The renewal's tiny turn ends with a Stop of its own.
  const w3 = stop();
  await sleep(3000); // both new waiters decide (a waiter polls about once a second)

  const waiters = [['the overlapping Stop\'s waiter', w2], ['the renewal turn\'s waiter', w3]];
  const live = waiters.filter(([, w]) => w.running());
  const state = waiters.map(([name, w]) => `${name} (pid ${w.pid}): ${w.running() ? 'running' : `exit ${w.exit?.code}`}`).join('; ');
  assert.equal(live.length, 1, `exactly one waiter listens for the chat after things settle (${state})`);
  const [liveName, listener] = live[0];
  assert.equal(recordPid(db), listener.pid, `the record names the live waiter, ${liveName}`);

  const id = await db.put({ bot: 'kq', wake: true });
  const woke = await within(listener.done, 6000, `${liveName} to wake the chat`);
  assert.equal(woke.code, 2, `the live waiter exits 2 for the notice (stderr ${JSON.stringify(woke.stderr)})`);
  assert.equal(woke.stderr, HINT, 'with the hint');
  await sleep(1500); // room for a second waiter to claim it too, if one were left
  const hints = waiters.filter(([, w]) => w.stderr.includes(hintText('kq', 1))).map(([name]) => name);
  assert.deepEqual(hints, [liveName], 'only one waiter announced the notice');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: CHAT }], 'the notice is announced once, in chat-1');
  assert.equal(waiters.filter(([, w]) => w.running()).length, 0, 'no waiter for the chat is left running');
});

// ============================================================ in process

// Made-up pids; isAlive injected, as reopen-hooks.test.js does.
const P1 = 70201; // the chat's Claude Code process
const P2 = 70202; // the same chat's process after a resume
const W1 = 72201; // waiter pids
const W2 = 72202;
const W3 = 72203;
const CHAT_PROC_KEY = `claude-code/chat/${CHAT}`;

function liveness() {
  const dead = new Set();
  return { isAlive: (pid) => !dead.has(pid), kill: (pid) => dead.add(pid) };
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

// The ordering: waiter 1 is in its last
// minute; a Stop with parent P1 waits for it; P1 dies; waiter 1 ends (its
// chat's process is gone); the chat is resumed in P2: a SessionStart resume
// waiter with parent P2 arms, and a prompt hook records P2. Then the pending
// Stop tries again (its poll is 1.5 s, so it does after all that). It must
// leave the chat's process record naming P2, arm nothing and end quietly.
// The Orca reopener reads that record: it reopens only a home chat with no
// live waiter whose recorded process is not alive, so a record naming the
// dead P1 would let it reopen this live chat once its waiter has woken it.
test('a Stop waiting for an old waiter, whose own chat process P1 is gone and whose chat was resumed in P2, does not overwrite the chat\'s process record, arms nothing and ends quietly', T, async (t) => {
  const { db, P, env, ctx, live, run, json } = await inProcess(t);

  const w1 = run(stopInput(CHAT), { parentPid: P1, selfPid: W1, lifetimeMs: 30_000, pollMs: 50 });
  assert.equal((await settlesWithin(w1.promise, 200)).settled, false, 'set-up: waiter 1 armed, in its last minute (30 s lifetime)');
  assert.equal(json(WAITER_KEY)?.pid, W1, 'set-up: the record names waiter 1');

  const pending = run(stopInput(CHAT), { parentPid: P1, selfPid: W2, lifetimeMs: 30_000, pollMs: 1500 });
  assert.equal((await settlesWithin(pending.promise, 150)).settled, false, 'set-up: the Stop waits for waiter 1, which is in its last minute');
  const t0 = Date.now();

  live.kill(P1); // the app stops the chat's session
  assert.deepEqual(await within(w1.promise, 3000, 'waiter 1 to end once P1 is gone'), { code: 0, stderr: '' }, 'set-up: waiter 1 ends quietly');
  assert.equal(json(WAITER_KEY), null, 'set-up: waiter 1 cleared its record');

  const resumed = run(resumeInput(CHAT), { parentPid: P2, selfPid: W3, lifetimeMs: 600_000, pollMs: 50 });
  assert.equal((await settlesWithin(resumed.promise, 200)).settled, false, 'set-up: the resume waiter armed');
  assert.equal(json(WAITER_KEY)?.pid, W3, 'set-up: the record names the resume waiter');
  await P.promptHook({ env, home: ctx.home, input: promptInput(CHAT), parentPid: P2, isAlive: live.isAlive });
  assert.equal(json(CHAT_PROC_KEY)?.pid, P2, 'set-up: the prompt hook recorded P2');
  assert.ok(Date.now() - t0 < 1300, `set-up: all of that came before the pending Stop's next try (${Date.now() - t0} ms of its 1500 ms poll)`);

  const value = await within(pending.promise, 5000, 'the pending Stop to end');
  assert.deepEqual(json(CHAT_PROC_KEY), { pid: P2, local: null }, 'the chat\'s process record still names P2, the live process; the pending Stop of the dead P1 must not write P1 back');
  assert.deepEqual(value, { code: 0, stderr: '' }, 'the pending Stop ends quietly');
  assert.equal(json(WAITER_KEY)?.pid, W3, 'it armed nothing: the record names the resume waiter');
  assert.equal((await settlesWithin(resumed.promise, 100)).settled, false, 'the resume waiter still listens');

  const id = await db.put({ bot: 'kq', wake: true });
  assert.deepEqual(await within(resumed.promise, 5000, 'the resume waiter to wake the chat'), { code: 2, stderr: HINT });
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
  for (const [n, past] of [61_000, 5 * 60_000, 30 * 86_400_000].entries()) {
    db.store.setState(WAITER_KEY, JSON.stringify({ pid: W1, until: Date.now() - past }));
    const began = Date.now();
    const next = run(stopInput(CHAT), { parentPid: P1, selfPid: W2, lifetimeMs: 600_000, pollMs: 300 });
    assert.equal(json(WAITER_KEY)?.pid, W2, `${past} ms past: it armed with its first try`);
    const { until } = json(WAITER_KEY);
    assert.ok(until >= began + 600_000 && until <= Date.now() + 600_000, 'with its own end');
    await db.put({ bot: 'kq', wake: true });
    assert.deepEqual(await within(next.promise, 5000, 'the new waiter to wake the chat'), { code: 2, stderr: `${hintText('kq', n + 1)}\n` });
    assert.equal(state(WAITER_KEY), null);
  }
});

test('a waiter that is stuck alive past its until and ends after all leaves the record of the one that took over', T, async (t) => {
  const { db, run, json } = await inProcess(t);
  const old = run(stopInput(CHAT), { parentPid: P1, selfPid: W1, lifetimeMs: 600_000, pollMs: 300 });
  assert.equal(json(WAITER_KEY)?.pid, W1, 'set-up: the old one armed');
  db.store.setState(WAITER_KEY, JSON.stringify({ pid: W1, until: Date.now() - 61_000 }));
  const next = run(stopInput(CHAT), { parentPid: P1, selfPid: W2, lifetimeMs: 600_000, pollMs: 300 });
  old.abort();
  assert.deepEqual(await within(old.promise, 3000, 'the old waiter to end'), { code: 0, stderr: '' });
  assert.equal(json(WAITER_KEY)?.pid, W2);
  assert.equal((await settlesWithin(next.promise, 100)).settled, false, 'the new one listens');
});

test('a Stop facing a live holder up to a minute past its until waits; one that is minutes ahead of it, or has none, keeps its record and the Stop ends 0 at once', T, async (t) => {
  const { db, run, state } = await inProcess(t);

  const recent = JSON.stringify({ pid: W1, until: Date.now() - 30_000 });
  db.store.setState(WAITER_KEY, recent);
  const waiting = run(stopInput(CHAT), { parentPid: P1, selfPid: W3, lifetimeMs: 600_000, pollMs: 200 });
  assert.equal((await settlesWithin(waiting.promise, 1000)).settled, false, '30 s past its until, the Stop waits for the holder');
  assert.equal(state(WAITER_KEY), recent, 'and does not take the record while the holder lives');
  waiting.abort();
  assert.deepEqual(await within(waiting.promise, 3000, 'the waiting Stop to end on abort'), { code: 0, stderr: '' });

  // The last two: a record of an older version.
  for (const record of [{ pid: W1, until: Date.now() + 5 * 60_000 }, { pid: W1 }, { pid: W1, until: null }]) {
    const text = JSON.stringify(record);
    db.store.setState(WAITER_KEY, text);
    const late = run(stopInput(CHAT), { parentPid: P1, selfPid: W2, lifetimeMs: 600_000, pollMs: 5000 });
    assert.deepEqual(await within(late.promise, 3000, `the Stop to end, ${text}`), { code: 0, stderr: '' });
    assert.equal(state(WAITER_KEY), text, 'it leaves the record as it was');
  }
});

// ============================================================ the waiter's own deadline

// docs/design.md, the Claude Code row of the wake table: a waiter's lifetime counts
// from its start, and an open or an arm that finds the store busy, or a holder
// to wait for, tries again at the next poll only within that lifetime. When the
// lifetime is over before it has armed, it ends quietly: exit 0, no renewal,
// and no record of its own.

// D: the store is write-locked from before the Stop starts until well after
// its lifetime. The Stop (a child) cannot open the store. It must end while
// the lock is still held, by the bound below, with exit 0 and no hint or
// renewal line, and write no waiter record. Two lifetimes:
// - 1.5 s, poll 0.5 s, lock 8 s: its first open waits out the 5 s busy
//   timeout, past its deadline, and it ends then. Bound: its lifetime plus one
//   busy timeout plus 1 s of slack (7.5 s).
// - 6.5 s, poll 2 s, lock 13 s: its first open gives up at about 5 s, 1.5 s
//   before its deadline (an open that gives up later than that would not get to
//   the sleep, and the test would check nothing); it sleeps one poll, which ends
//   past its deadline, and it ends then (about 7 s), with no second open. Bound:
//   its lifetime plus one poll plus 0.7 s of slack (9.2 s); a second open would
//   wait out another busy timeout and end at about 12 s.
async function busyPastLifetime(t, { lifetimeMs, pollMs, lockFor, bound, why }) {
  const { ctx, db, env, waiterChild } = await homeChat(t);
  const lockOwner = await writer(t, ctx, env);

  const lockedAt = await lockOwner.lock();
  const w = waiterChild({ lifetimeMs, pollMs });
  const startedAt = w.startedAt;
  const ended = await settlesWithin(w.exited, lockFor - 200);
  const releasedAt = await lockOwner.release();
  const start = Number(/^start (\d+)$/m.exec(w.stdout)?.[1]);
  assert.ok(Number.isFinite(start), `set-up: the Stop printed its start (${JSON.stringify(w.stdout)})`);
  assert.ok(start >= lockedAt, 'set-up: the lock was taken before the Stop started');
  assert.ok(
    ended.settled,
    `the Stop must end while the lock is still held; it was still running when the writer let go ${releasedAt - start} ms after its start (its lifetime is ${lifetimeMs} ms)`,
  );
  const at = w.exit.at - start;
  assert.ok(at <= bound, `it ended ${at} ms after its start; at most ${bound} ms (${why})`);
  // The test asks for the release only after it saw the exit (or after the
  // wait above ran out), so an exit seen no later than that came with the lock held.
  assert.ok(w.exit.at <= lockOwner.sentAt, `it ended before the lock was gone (seen ${lockOwner.sentAt - w.exit.at} ms before the test asked for the release)`);
  assert.equal(w.exit.code, 0, `it ends quietly: exit 0 (stderr ${JSON.stringify(w.stderr)}; spawned ${start - startedAt} ms before its start line)`);
  assert.ok(!w.stderr.includes('heyfleet:'), `no hint and no renewal line (stderr ${JSON.stringify(w.stderr)})`);
  await sleep(300);
  assert.equal(recordPid(db), null, 'it wrote no waiter record');
}

test('a Stop that cannot open the store for longer than its whole lifetime ends quietly at about its deadline plus one busy timeout, before the lock is gone, with no record of its own', T, async (t) => {
  await busyPastLifetime(t, { lifetimeMs: 1500, pollMs: 500, lockFor: 8000, bound: 1500 + BUSY_TIMEOUT + 1000, why: 'its lifetime, one busy timeout, 1 s of slack' });
});

test('a Stop whose busy store open gives up just before its deadline does not open again after it: it ends quietly at its next poll, before the lock is gone, with no record of its own', T, async (t) => {
  await busyPastLifetime(t, { lifetimeMs: 6500, pollMs: 2000, lockFor: 13_000, bound: 6500 + 2000 + 700, why: 'its lifetime, one poll, 0.7 s of slack; a second open would end at about 12 s' });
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
