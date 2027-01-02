// Tests of when Orca's status bar item says that Heyfleet has a problem, with
// the real mailroom: plugins/orca/bin/mailroom.js (startOrcaMailroom with
// stuckMs, and the program itself with a damaged config.json).
//
// Written by another author than the code, from the requirement (spec
// harness-plugins "The Orca status bar item says what is going on", scenarios
// "Damaged settings" and "Settings changed under a running mailroom"; 2026-12-23:
// the item said that all is well while Heyfleet did not run) and the interface.
// The words of the item, and a mailroom that ends again and again, are in
// status-worker.test.js; the order of the states is in status.test.js.
//
// Time and cleanup (2027-01-01): no real time decides any result here. Every
// test runs sequentially on its own mock clock (Date, setTimeout, setInterval
// and performance.now synced into builtin ESM exports) and settles promises on
// real setImmediate turns. The pauses of the pull loop after a failure are the
// real ones (1, 2, 4 s) on that mock clock, so stuckMs is chosen around them.
// The last test keeps real child runs while config.json is damaged, waiting on
// each child's explicit 'close' event bounded only by a real-time OS safety
// limit. Google is in memory and fails when the test says so.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { spawn as spawnProgram } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { TokenError } from '../../../plugins/orca/core/gcloud-tokens.js';
import { scratch } from '../../core/helpers/procs.js';
import { FORBIDDEN_CLI } from '../../core/helpers/not-set-up.js';

const T = { timeout: 120_000 };
const LONG = 60_000; // mock-clock upper limit
const OS_LONG = 20_000; // real-time safety limit on OS child-process exit
// Mock-clock upper limit for stop(); above worker's 6 s SIGKILL fallback plus
// main()'s 5 s stop limit so a broken signal path fails on an assertion.
const STOP_LIMIT_MS = 15_000;
const NEVER = 600_000;
// Local midday, well away from midnight in every time zone.
const START = new Date(2026, 11, 31, 12, 0, 0, 0).getTime();
const WELL = { state: 'well', today: 0 };
const STUCK = { state: 'problem' };

const refusal = (sub) => new PubSubError('PERMISSION_DENIED', `pull ${sub}: HTTP 403 PERMISSION_DENIED`, 403);

// Real timers captured before any test enables Node's mock timers, used only
// for event-loop turns and real-time safety limits on OS child events.
const realSetImmediate = setImmediate;
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const TURNS = 6;

const realWithin = (promise, ms, what) => {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => realClearTimeout(timer)),
    new Promise((_, reject) => {
      timer = realSetTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
    }),
  ]);
};

const formatReason = (reason) => (reason instanceof Error ? reason.stack ?? reason.message : String(reason));
const failWithReason = (what, reason) => {
  assert.fail(`${what} rejected: ${formatReason(reason)}`);
};
const rethrowFailure = (what, reason) => {
  if (reason instanceof Error) throw reason;
  assert.fail(`${what} failed: ${formatReason(reason)}`);
};

// Puts Date, setTimeout, setInterval and performance.now on a clock that only
// the test moves, restored after the test and any cleanups registered after it.
function ownClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: START });
  const perfNow = t.mock.method(performance, 'now', () => Date.now() - START);
  syncBuiltinESMExports();
  t.after(() => {
    perfNow.mock.restore();
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  const clock = {
    async settle() {
      for (let i = 0; i < TURNS; i += 1) await turn();
    },
    async tick(ms) {
      t.mock.timers.tick(ms);
      await clock.settle();
    },
    async advance(totalMs, { stepMs = 20 } = {}) {
      await clock.settle();
      let moved = 0;
      while (moved < totalMs) {
        const step = Math.min(stepMs, totalMs - moved);
        moved += step;
        await clock.tick(step);
      }
    },
    async until(done, limitMs, { stepMs = 20, afterSettle = null } = {}) {
      await clock.settle();
      if (afterSettle) await afterSettle();
      await clock.settle();
      let moved = 0;
      while (!done() && moved < limitMs) {
        const step = Math.min(stepMs, limitMs - moved);
        moved += step;
        await clock.tick(step);
        if (afterSettle) {
          await afterSettle();
          await clock.settle();
        }
      }
      return Boolean(done());
    },
    async runDue(action, what, limitMs = STOP_LIMIT_MS) {
      const outcome = { settled: false, rejected: false, reason: undefined };
      let promise;
      try {
        promise = typeof action === 'function' ? action() : action;
      } catch (reason) {
        outcome.settled = true;
        outcome.rejected = true;
        outcome.reason = reason;
      }
      if (!outcome.settled) {
        Promise.resolve(promise).then(
          () => { outcome.settled = true; },
          (reason) => {
            outcome.settled = true;
            outcome.rejected = true;
            outcome.reason = reason;
          },
        );
        const finished = await clock.until(() => outcome.settled, limitMs, { stepMs: 20 });
        assert.equal(finished, true, `${what} did not finish within ${limitMs} ms`);
      }
      if (outcome.rejected) failWithReason(what, outcome.reason);
    },
  };
  return clock;
}

const sqlite = createRequire(import.meta.url)('node:sqlite');
const sqliteTrackers = new Set(); // { root, prefix, open }
const BaseDatabaseSync = sqlite.DatabaseSync;
class TrackedDatabaseSync extends BaseDatabaseSync {
  constructor(file, options) {
    super(file, options);
    const target = typeof file === 'string' && file !== ':memory:' ? path.resolve(file) : null;
    if (target) {
      for (const tracker of sqliteTrackers) {
        if (target === tracker.root || target.startsWith(tracker.prefix)) tracker.open.add(this);
      }
    }
  }
  close() {
    const result = super.close();
    for (const tracker of sqliteTrackers) tracker.open.delete(this);
    return result;
  }
}
sqlite.DatabaseSync = TrackedDatabaseSync;
syncBuiltinESMExports();

// Dynamically imported after wrapping node:sqlite (before any module in the
// graph imports node:sqlite) so plugins/orca/core/store.js and
// plugins/orca/core/lease.js bind the wrapped DatabaseSync (2027-01-01).
const { main, startOrcaMailroom } = await import('../../../plugins/orca/bin/mailroom.js');
const { PubSubError } = await import('../../../plugins/orca/core/pubsub.js');
const { idText } = await import('../../../core/friends.js');
const { MINUTE, certs } = await import('../../core/helpers/messages.js');
const { NO_TOKENS, PROBLEM, STEADY, gated } = await import('../../core/helpers/login-issue173.js');
const { A, fakeOrca, orcaDir, orcaStore, writeOrcaIdentity } = await import('./helpers.js');
const { googleForA } = await import('./copilot-helpers.js');

const INBOX = `inbox-${idText(A.id)}`;
const DIRECTORY = `dir-${idText(A.id)}`;
const LOGIN = { state: 'login', problem: PROBLEM };

// Tracks node:sqlite DatabaseSync handles opened under `home` after this call
// (chaining over any previously installed wrapper, e.g. an external probe) so
// failure/hang cleanups can close leaked handles before scratch() removes the
// directory. Clean passing runs never call closeOpen(), so an omitted product
// store.close() stays visible to external probes (2027-01-01).
function trackSqlite(home) {
  const root = path.resolve(home);
  const tracker = { root, prefix: root.endsWith(path.sep) ? root : `${root}${path.sep}`, open: new Set() };
  sqliteTrackers.add(tracker);
  return {
    closeOpen() {
      for (const db of [...tracker.open]) {
        tracker.open.delete(db);
        try {
          db.close();
        } catch {
          // already closed
        }
      }
    },
    restore() {
      sqliteTrackers.delete(tracker);
    },
  };
}

// leaseHeld: another process holds the lease of the store, for the whole test.
function setUpHome(t, { leaseHeld = false } = {}) {
  const s = scratch(t, 'orca-problem-');
  const clock = ownClock(t);
  const home = path.join(s.dir, 'home');
  const { lease } = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
  if (!leaseHeld) lease.release();
  // Installed after orcaStore so only product DB handles (startOrcaMailroom /
  // main) are tracked here; orcaStore's own fixture handles close via scratch.
  const dbTracker = trackSqlite(home);
  s.onCleanup(() => dbTracker.restore());
  return { s, clock, home, dbTracker, google: googleForA() };
}

// A running mailroom. pull(sub, n): the error of the n-th pull of that
// subscription, or nothing. noToken(sub, n): whether gcloud gives no token for
// it, so that nothing goes to Google. Of each inbox pull `pulls` keeps the time and
// whether Google answered it. statusEveryMs: how often the status looks.
// onError: called with each problem the mailroom meets, right after it is
// counted for the status (the mailroom then writes no problem line).
async function start(t, { pull = () => {}, noToken = () => false, stuckMs, leaseHeld, statusEveryMs = 20, onError }) {
  const w = setUpHome(t, { leaseHeld });
  const { clock } = w;
  const counts = new Map();
  Object.assign(w, { shown: [], times: [], pulls: [] });
  const client = w.google.client('orca', {
    pull(sub) {
      const n = (counts.get(sub) ?? 0) + 1;
      counts.set(sub, n);
      const error = pull(sub, n);
      if (sub === INBOX) w.pulls.push({ at: performance.now(), answered: !error });
      return error;
    },
  });
  let running;
  try {
    running = await startOrcaMailroom({
      home: w.home, orcaBin: '/nonexistent/orca', orca: fakeOrca().orca,
      openTerminal: async () => { throw new Error('no terminal in this test'); }, closeTerminal: async () => {},
      pubsub: gated(client, (op, sub, n) => op === 'pull' && noToken(sub, n), { TokenError }), tokens: NO_TOKENS, certs, mailroom: { ...STEADY, loginTries: 2, ...(onError && { onError }) }, wakeEveryMs: 50, statusEveryMs, stuckMs, log: () => {},
      showStatus(status) {
        w.shown.push(status);
        w.times.push(performance.now());
      },
    });
  } catch (error) {
    w.dbTracker.closeOpen();
    throw error;
  }
  let stoppedOnce = null;
  w.stop = () => {
    stoppedOnce ??= clock.runDue(() => running.stop(), 'running.stop()');
    return stoppedOnce;
  };
  w.s.onCleanup(async () => {
    let failed = false;
    let failure;
    try {
      await w.stop();
    } catch (reason) {
      failed = true;
      failure = reason;
    } finally {
      if (failed) {
        // Fallback cleanup runs even when stop throws synchronously or rejects
        // without a reason so open SQLite handles are closed before removal (2027-01-02).
        try {
          await clock.runDue(() => running.mailroom.stop(), 'running.mailroom.stop()');
        } catch {
          // closeOpen below closes anything still open
        } finally {
          w.dbTracker.closeOpen();
        }
      }
    }
    if (failed) rethrowFailure('running.stop()', failure);
  });
  w.shows = async (n, what) => {
    assert.equal(await clock.until(() => w.shown.length >= n, LONG, { stepMs: 20 }), true, `${what} did not happen within ${LONG} ms`);
  };
  return w;
}

describe('a mailroom that runs and cannot work', () => {
  test('Google refuses every pull of the inbox: a problem after stuckMs, not before, for as long as that lasts; the first answered pull ends it', T, async (t) => {
    let refuses = true;
    const w = await start(t, { stuckMs: 2000, pull: (sub) => (refuses && sub === INBOX ? refusal(sub) : undefined) });
    await w.shows(2, 'the problem');
    assert.ok(w.times[1] - w.pulls[0].at >= 1990, `after ${w.times[1] - w.pulls[0].at} ms`);
    assert.ok(w.times[1] - w.pulls[0].at >= 2000, `not before stuckMs: after ${w.times[1] - w.pulls[0].at} ms`);
    const before = w.pulls.length;
    assert.equal(await w.clock.until(() => w.pulls.length > before, LONG, { stepMs: 20 }), true, 'another refused pull');
    await w.clock.advance(100, { stepMs: 20 }); // an absence: five looks
    assert.deepEqual(w.shown, [WELL, STUCK]);
    refuses = false;
    await w.shows(3, 'the end of the problem');
    assert.deepEqual(w.shown, [WELL, STUCK, WELL]);
    assert.ok(w.pulls.some((p) => p.answered), 'not before an answer');
  });

  // The edge of stuckMs on the test's clock (2027-01-02): docs/design.md says a
  // problem once Google has answered no inbox pull "for 60 s since then"
  // (watchPulls: stuck at looked - since >= stuckMs), the spec "for ~1
  // minute". The status looks every millisecond here, so a look falls on
  // each side of the edge; the first problem is the time that onError sees.
  test('Google refuses every pull of the inbox: no problem 1 ms before stuckMs, a problem at exactly stuckMs', T, async (t) => {
    const problems = [];
    const w = await start(t, {
      stuckMs: 2000,
      statusEveryMs: 1,
      onError: () => problems.push(performance.now()),
      pull: (sub) => (sub === INBOX ? refusal(sub) : undefined),
    });
    assert.equal(await w.clock.until(() => problems.length > 0, LONG, { stepMs: 1 }), true, 'a refused pull');
    const since = problems[0];
    assert.ok(performance.now() < since + 1999, `set-up: the clock is still short of stuckMs - 1 (${performance.now() - since} ms)`);
    await w.clock.advance(since + 1999 - performance.now(), { stepMs: 1 });
    assert.equal(performance.now() - since, 1999, 'set-up: stuckMs - 1 since the first problem');
    assert.deepEqual(w.shown, [WELL], 'no problem at stuckMs - 1');
    await w.clock.tick(1);
    assert.deepEqual(w.shown, [WELL, STUCK], 'a problem at exactly stuckMs');
    assert.equal(w.times[1] - since, 2000, 'shown by the look at stuckMs');
  });

  test('a problem and then pulls that Google answers: all is well, also when another part goes on failing', T, async (t) => {
    // The first pull of the inbox fails; the directory never works.
    const w = await start(t, { stuckMs: 2500, pull: (sub, n) => (sub === DIRECTORY || n === 1 ? refusal(sub) : undefined) });
    assert.equal(await w.clock.until(() => w.pulls.some((p) => p.answered), LONG, { stepMs: 20 }), true, 'an answered pull');
    await w.clock.advance(3500, { stepMs: 20 }); // longer than stuckMs since the last problem of the inbox
    assert.deepEqual(w.shown, [WELL]);
  });

  test('Settings changed under a running mailroom: a problem after stuckMs, until they are as before', T, async (t) => {
    const w = await start(t, { stuckMs: 300 });
    assert.equal(await w.clock.until(() => w.pulls.filter((p) => p.answered).length > 2, LONG, { stepMs: 20 }), true, 'the mailroom to pull');
    assert.deepEqual(w.shown, [WELL]);
    const file = path.join(orcaDir(w.home), 'config.json');
    const good = fs.readFileSync(file, 'utf8');
    writeOrcaIdentity(w.home, { config: { machine: 'mac-z' } });
    await w.shows(2, 'the problem');
    await w.clock.advance(200, { stepMs: 20 }); // an absence: ten looks
    assert.deepEqual(w.shown, [WELL, STUCK]);
    fs.writeFileSync(file, good);
    await w.shows(3, 'the end of the problem');
    assert.deepEqual(w.shown.slice(2), [WELL]);
  });

  // It never pulls, so no answered pull can end the problem.
  test('a mailroom that waits because another process holds the lease: damaged settings are a problem for as long as they last, and then all is well', T, async (t) => {
    const w = await start(t, { stuckMs: 300, leaseHeld: true });
    await w.clock.advance(600, { stepMs: 20 }); // an absence: to wait for the lease is no problem
    assert.deepEqual(w.shown, [WELL]);
    const file = path.join(orcaDir(w.home), 'config.json');
    const good = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, good.slice(0, -5));
    await w.shows(2, 'the problem');
    await w.clock.advance(600, { stepMs: 20 }); // an absence: 30 looks
    assert.deepEqual(w.shown, [WELL, STUCK]);
    fs.writeFileSync(file, good);
    await w.shows(3, 'the end of the problem');
    await w.clock.advance(600, { stepMs: 20 });
    assert.deepEqual(w.shown, [WELL, STUCK, WELL]);
    assert.equal(w.pulls.length, 0, 'set-up: it never had the lease');
  });

  test('a login that failed is no problem of this kind, also when Google refused a pull before', T, async (t) => {
    for (const refusedFirst of [false, true]) {
      await t.test(`refused first: ${refusedFirst}`, async (sub) => {
        const w = await start(sub, { stuckMs: 5000, pull: refusal, noToken: (_sub, n) => !refusedFirst || n > 1 });
        const began = performance.now();
        await w.shows(2, 'the failed login');
        await w.clock.advance(Math.max(200, began + 6000 - performance.now()), { stepMs: 20 }); // past stuckMs since the first pull
        assert.deepEqual(w.shown, [WELL, LOGIN], `refused first: ${refusedFirst}`);
      });
    }
  });
});

// The worker over the real program while config.json is damaged: it ends before
// it asks Google or gcloud for anything. After the repair the mailroom runs in
// this process, with the Google of this test.
test('Damaged settings: the item says so within a few starts, the log has one line, and after the repair all is well by itself', T, async (t) => {
  const w = setUpHome(t);
  const { clock } = w;
  const config = path.join(orcaDir(w.home), 'config.json');
  const good = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(config, good.replace('"account": "', '"account": '));
  fs.writeFileSync(path.join(orcaDir(w.home), 'node-path'), `${process.execPath}\n`);
  const restartMs = 50;
  let damaged = true;
  let starts = 0;
  const updates = [];
  const logs = [];
  const realChildren = [];
  const inProcessRuns = [];
  const worker = startWorker({
    home: w.home,
    restartMs, checkEveryMs: NEVER, reopenEveryMs: NEVER, copilotEveryMs: NEVER,
    now: () => Date.now() - START,
    log: (line) => logs.push(line),
    host: {
      async call(method, params) {
        assert.equal(method, 'statusBar.update');
        updates.push(params);
        return {};
      },
    },
    spawn(command, args, options) {
      starts += 1;
      if (damaged) {
        const child = spawnProgram(command, args, { ...options, env: { HOME: w.home, USERPROFILE: w.home, PATH: '' } });
        const closed = new Promise((resolve) => child.once('close', resolve));
        realChildren.push({ child, closed });
        return child;
      }
      // Use the injected abort signal for simulated SIGTERM and keep stdin open
      // through normal shutdown so channel.whenClosed does not invoke and
      // discard a second running.stop() call (2027-01-02).
      const stopSignal = new AbortController();
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 40175, exitCode: null, signalCode: null,
        kill(sig = 'SIGTERM') {
          if (sig === 'SIGTERM') {
            stopSignal.abort();
          } else {
            child.stdin.end();
          }
          return true;
        },
      });
      const end = (code) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.exitCode = code;
        child.emit('exit', code, null);
        child.emit('close', code, null);
      };
      const run = { child, stopSignal, done: null, settled: false, rejected: false, reason: undefined, endedAt: null };
      let mainPromise;
      try {
        mainPromise = main({
          home: w.home, input: child.stdin, output: child.stdout, orca: fakeOrca().orca, orcaBin: '/nonexistent/orca', tokens: NO_TOKENS, certs,
          makePubSub: () => w.google.client('orca'),
          signal: stopSignal.signal,
        });
      } catch (reason) {
        mainPromise = Promise.reject(reason);
      }
      run.done = mainPromise.then(
        () => {
          run.settled = true;
          run.endedAt = Date.now();
          end(0);
        },
        (reason) => {
          run.settled = true;
          run.rejected = true;
          run.reason = reason;
          run.endedAt = Date.now();
          end(1);
        },
      );
      inProcessRuns.push(run);
      return child;
    },
  });
  let stoppedOnce = null;
  const stopWorker = () => {
    stoppedOnce ??= clock.runDue(() => worker.stop(), 'worker.stop()');
    return stoppedOnce;
  };
  let bodyOk = false;
  let cleanedUp = false;
  const cleanupOnFailure = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      await stopWorker();
    } catch {
      // fallback cleanup below handles live children and open SQLite handles
    } finally {
      for (const { child, closed } of realChildren) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await realWithin(closed, OS_LONG, 'damaged mailroom child cleanup').catch(() => {});
      }
      for (const { child, done, stopSignal } of inProcessRuns) {
        if (child.exitCode === null && child.signalCode === null) stopSignal.abort();
        await clock.runDue(() => done, 'in-process mailroom cleanup').catch(() => {});
      }
      w.dbTracker.closeOpen();
    }
  };
  // Register LIFO cleanup before dbTracker.restore() and scratch removal so an
  // unhandledRejection abort still runs closeOpen() before rmSync (2027-01-02).
  w.s.onCleanup(async () => {
    if (!bodyOk) await cleanupOnFailure();
  });
  try {
    // Wait on each damaged child's explicit 'close' event (bounded only by a
    // real-time OS safety limit), then advance the mock clock by restartMs and
    // require exactly one new start per tick (2027-01-02).
    let expectedStarts = 1;
    while (starts < 5) {
      assert.equal(starts, expectedStarts, `set-up: damaged mailroom child ${expectedStarts} started`);
      const current = realChildren.at(-1);
      assert.ok(current, 'set-up: damaged mailroom child started');
      await realWithin(current.closed, OS_LONG, `damaged mailroom child ${realChildren.length} to close`);
      await clock.tick(restartMs);
      expectedStarts += 1;
      assert.equal(starts, expectedStarts, `damaged mailroom child ${expectedStarts} started after restartMs`);
    }
    assert.deepEqual(updates.map((p) => p.text), ['Heyfleet problem']);
    assert.equal(logs.length, 1, JSON.stringify(logs));
    assert.match(logs[0], /config\.json/);
    assert.match(logs[0], /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, logs[0]);
    assert.ok(logs[0].includes('Orca'), logs[0]);
    assert.doesNotMatch(logs[0], FORBIDDEN_CLI, logs[0]);
    // Wait for the final damaged OS child to close before repairing config.json
    // and ticking restartMs so no damaged child is still running and the next
    // start is deterministically the repaired in-process main() (2027-01-01).
    const lastDamaged = realChildren.at(-1);
    assert.ok(lastDamaged, 'set-up: final damaged mailroom child started');
    await realWithin(lastDamaged.closed, OS_LONG, `damaged mailroom child ${realChildren.length} to close`);
    fs.writeFileSync(config, good);
    damaged = false;
    await clock.tick(restartMs);
    assert.equal(inProcessRuns.length, 1, 'set-up: repaired in-process mailroom started');
    assert.equal(await clock.until(() => updates.length > 1, LONG, { stepMs: 20 }), true, 'the item after the repair');
    assert.equal(updates.at(-1).text, 'Heyfleet');
    const startsBeforeStop = starts;
    const stopStartedAt = Date.now();
    await stopWorker();
    // Verify the repaired mailroom shut down cleanly before main()'s 5000 ms
    // fallback, without asserting openCount() === 0 so omitted product closes
    // remain visible on clean runs (2027-01-02).
    for (const [i, run] of inProcessRuns.entries()) {
      assert.equal(run.settled, true, `repaired mailroom ${i + 1} finished`);
      if (run.rejected) failWithReason(`repaired mailroom ${i + 1}`, run.reason);
      assert.equal(run.child.exitCode, 0, `repaired mailroom ${i + 1} exitCode`);
      assert.equal(run.child.signalCode, null, `repaired mailroom ${i + 1} signalCode`);
      assert.ok(
        run.endedAt - stopStartedAt < 5000,
        `repaired mailroom ${i + 1} finished stop before the 5000 ms fallback (took ${run.endedAt - stopStartedAt} ms)`,
      );
    }
    assert.equal(starts, startsBeforeStop, 'no extra start during stop()');
    await clock.advance(restartMs * 2, { stepMs: 10 });
    assert.equal(starts, startsBeforeStop, 'no late start after stop()');
    bodyOk = true;
  } finally {
    if (!bodyOk) await cleanupOnFailure();
  }
});
