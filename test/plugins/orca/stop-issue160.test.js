// Tests of a stop in the Orca plugin:
// - plugins/orca/bin/mailroom.js (`startOrcaMailroom().stop()` and `main()` on
//   stdin EOF) ending held-open inbox and directory HTTP pulls at once,
//   releasing the lease, with zero pull-abort errors logged;
// - plugins/orca/worker.mjs (`startWorker(...).stop()`) stopping the reopener
//   pass and the mailroom child at the same time, keeping the mailroom's stdin
//   open until it closes, keeping both independent 6 s SIGKILL fallbacks (with
//   mock timers, no real 6 s waits), and resolving only once both have closed.
//
// Spec: openspec/specs/message-delivery/spec.md.
//
// Time (2027-01-01): no real time decides a result here. Section 1 holds the
// clock via helpers/held-google.js so "at once" means zero milliseconds of clock
// movement and post-stop absence is verified across 1000 ms of held time.
// Section 2 runs entirely on fixtures/held-clock.js and setImmediate turns with
// zero real sleeps or timers.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import util from 'node:util';
// Import createPubSub from the built plugin core copy that plugins/orca/bin/mailroom.js uses.
import { createPubSub } from '../../../plugins/orca/core/pubsub.js';
import { startOrcaMailroom, main as mailroomMain } from '../../../plugins/orca/bin/mailroom.js';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE, NOW } from '../../core/helpers/messages.js';
import { holdTime, noDeadline, sendJson, turn } from '../../core/helpers/held-google.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import {
  A,
  KQ_ID,
  HOME_S,
  PROJECT,
  FAST,
  makeBotFolder,
  psOf,
  botHome,
  ownChat,
  orcaStore,
  orcaDir,
  leaseHolder,
} from './helpers.js';

const T = { timeout: 25_000 };
const HOLD_PULL_MS = 18_000;
const AFTER_MS = 1_000;
const INBOX_A = `inbox-${idText(A.id)}`;
const DIR_A = `dir-${idText(A.id)}`;

// Observe a call immediately so synchronous throws (including falsy values)
// fail fast by assertion and rejected promises never surface as unhandled
// rejections (2027-01-02).
function startTracked(fn, what) {
  const seen = { settled: false, ok: false, value: undefined, error: undefined, promise: null };
  let raw;
  try {
    raw = fn();
  } catch (error) {
    assert.fail(`${what}: threw synchronously: ${util.inspect(error)}`);
  }
  seen.promise = Promise.resolve(raw).then(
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

function fakeTokens() {
  let n = 0;
  return {
    async accessToken() {
      n += 1;
      return `ya29.ORCA-ISSUE160-TOKEN-${n}`;
    },
    async idToken() {
      throw new Error('no robot ID token in these tests');
    },
  };
}

function captureStderr(t) {
  const chunks = [];
  const orig = process.stderr.write;
  let restored = false;
  process.stderr.write = function (chunk, encoding, cb) {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };
  const restore = () => {
    if (!restored) {
      restored = true;
      process.stderr.write = orig;
    }
  };
  t.after(restore);
  return {
    restore,
    get text() { return chunks.join(''); },
    get lines() { return chunks.join('').split('\n').filter((l) => l.trim().length > 0); },
  };
}

const createHoldingGoogle = (h) =>
  h.google((rec, res, { hold }) => {
    if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
    if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['srv-1'] });
    sendJson(res, 200, {});
  });

// ============================================================ 1. plugins/orca/bin/mailroom.js

describe('1. plugins/orca/bin/mailroom.js stops held HTTP pulls at once', () => {
  test('startOrcaMailroom().stop() with both inbox and directory HTTP pulls held open finishes at once, releases lease, logs zero errors', T, async (t) => {
    const s = scratch(t, 'issue160-orca-start-');
    const dbs = trackDbsForFailure(t, s);
    const h = holdTime(t, NOW);
    const home = path.join(s.dir, 'home');
    const ctx = orcaStore(s, home, { base: NOW - MINUTE, identity: true });
    ctx.lease.release();
    const kq = makeBotFolder(home, 'kq', KQ_ID);
    const check = openStore(ctx.file);
    s.onCleanup(() => check.close());

    const g = await createHoldingGoogle(h);
    const tokens = fakeTokens();
    const pubsub = createPubSub({
      project: PROJECT,
      account: 'a-msg@my-gcp-project.iam.gserviceaccount.com',
      endpoint: g.endpoint,
      tokens,
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const errors = [];
    const logs = [];
    const running = await startOrcaMailroom({
      home,
      orcaBin: '/usr/bin/true',
      orca: async () => psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]),
      openTerminal: async () => ({ terminalId: 'term-unused' }),
      closeTerminal: async () => {},
      pubsub,
      tokens,
      certs,
      mailroom: { ...FAST, onError: (e) => errors.push(e) },
      wakeEveryMs: 20,
      botsEveryMs: 50,
      log: (line) => logs.push(line),
    });

    try {
      await h.until(
        () => leaseHolder(check) !== null && g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        'Orca mailroom lease and both held HTTP pulls',
      );
      await h.settle();
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);
      const requestsBeforeStop = g.requests.length;

      const stopSeen = startTracked(() => running.stop(), 'startOrcaMailroom().stop()');
      await h.until(() => stopSeen.settled, 'startOrcaMailroom().stop()');
      assertResolved(stopSeen, 'startOrcaMailroom().stop()');

      assert.equal(leaseHolder(check), null, 'lease released');
      await h.until(() => inboxReq.abortedByClient && dirReq.abortedByClient, 'both Orca mailroom HTTP pulls aborted');
      assert.deepEqual(errors, [], `zero onError calls: ${errors.map((e) => e.message)}`);
      assert.deepEqual(logs, [], `zero error lines logged: ${JSON.stringify(logs)}`);

      await h.advance(AFTER_MS);
      assert.equal(g.requests.length, requestsBeforeStop, 'no further HTTP requests after stop()');
      dbs.clean = true;
    } finally {
      if (!dbs.clean) {
        await g.close();
        try {
          const p = Promise.resolve(running.stop());
          p.catch(() => {});
          await h.drain(p);
        } catch {}
        try { running.mailroom?.lease?.release(); } catch {}
      }
    }
  });

  test('plugins/orca/bin/mailroom.js main(): ending stdin with both inbox and directory HTTP pulls held open finishes at once, releases lease, logs zero pull-abort errors', T, async (t) => {
    const s = scratch(t, 'issue160-orca-main-');
    const dbs = trackDbsForFailure(t, s);
    const h = holdTime(t, NOW);
    const home = path.join(s.dir, 'home');
    const ctx = orcaStore(s, home, { base: NOW - MINUTE, identity: true });
    ctx.lease.release();
    const kq = makeBotFolder(home, 'kq', KQ_ID);
    const check = openStore(ctx.file);
    s.onCleanup(() => check.close());

    const g = await createHoldingGoogle(h);
    const tokens = fakeTokens();
    const errCap = captureStderr(t);
    const input = new PassThrough();
    const output = new PassThrough();
    const ended = startTracked(() => mailroomMain({
      home,
      input,
      output,
      orcaBin: '/usr/bin/true',
      tokens,
      certs,
      orca: async () => psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]),
      makePubSub: ({ project, account, robot }) =>
        createPubSub({
          project,
          account,
          impersonate: robot ?? undefined,
          endpoint: g.endpoint,
          tokens,
          pullTimeoutMs: 30_000,
          timeoutSignal: noDeadline,
        }),
    }), 'plugins/orca/bin/mailroom.js main()');

    try {
      await h.until(
        () => (leaseHolder(check) !== null && g.openPullFor(INBOX_A) && g.openPullFor(DIR_A)) || ended.settled,
        'Orca mailroom main() lease and both held HTTP pulls',
      );
      if (ended.settled) assertResolved(ended, 'plugins/orca/bin/mailroom.js main() before stdin EOF');
      await h.settle();
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);
      const requestsBeforeStop = g.requests.length;

      input.end();
      await h.until(() => ended.settled, 'plugins/orca/bin/mailroom.js main() on stdin EOF');
      assertResolved(ended, 'plugins/orca/bin/mailroom.js main() on stdin EOF');

      assert.equal(leaseHolder(check), null, 'lease released');
      await h.until(() => inboxReq.abortedByClient && dirReq.abortedByClient, 'both Orca main() HTTP pulls aborted');
      assert.deepEqual(errCap.lines, [], `zero pull-abort errors logged to stderr, got: ${errCap.text}`);

      await h.advance(AFTER_MS);
      assert.equal(g.requests.length, requestsBeforeStop, 'no further HTTP requests after main() stopped');
      dbs.clean = true;
    } finally {
      if (!dbs.clean) {
        input.end();
        await g.close();
        await h.drain(ended.promise);
      }
    }
  });
});

// ============================================================ 2. plugins/orca/worker.mjs

// A fake child that does NOT close automatically on SIGTERM; it only closes
// when the test calls child.end() or when SIGKILL arrives (unless autoSigkill
// is false). Tracks stdin writes so tests can verify stdin stays open.
function stubbornChild(stdio, { autoSigkill = true } = {}) {
  const io = Array.isArray(stdio) ? stdio : [stdio ?? 'pipe', stdio ?? 'pipe', stdio ?? 'pipe'];
  const child = new EventEmitter();
  child.stdin = io[0] === 'ignore' ? null : new PassThrough();
  child.stdout = io[1] === 'ignore' ? null : new PassThrough();
  child.stderr = io[2] === 'ignore' ? null : new PassThrough();
  child.pid = 51000 + Math.floor(Math.random() * 1000);
  child.exitCode = null;
  child.signalCode = null;
  child.closed = false;
  child.kills = [];
  child.answers = [];

  if (child.stdin) {
    let buf = '';
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', (chunk) => {
      buf += chunk;
      let at;
      while ((at = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        if (line.trim()) child.answers.push(JSON.parse(line));
      }
    });
  }

  child.end = (code = 0, signal = null) => {
    if (child.closed) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.closed = true;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };

  child.kill = (signal = 'SIGTERM') => {
    child.kills.push(signal);
    if (autoSigkill && signal === 'SIGKILL') child.end(null, 'SIGKILL');
    return true;
  };

  return child;
}

const flushTurns = async (n = 25) => {
  for (let i = 0; i < n; i += 1) await turn();
};

function setupWorker(t, { hostCall } = {}) {
  const s = scratch(t, 'issue160-worker-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(orcaDir(home), { recursive: true });
  fs.writeFileSync(path.join(orcaDir(home), 'node-path'), `${process.execPath}\n`);
  const mailroomScript = path.join(s.dir, 'plugin', 'bin', 'mailroom.js');
  const reopenScript = path.join(s.dir, 'plugin', 'bin', 'reopen.js');
  const spawned = [];
  const logs = [];

  const worker = startWorker({
    host: {
      call: hostCall ?? (async () => ({})),
    },
    home,
    mailroomScript,
    reopenScript,
    reopenEveryMs: 100,
    restartMs: 100,
    checkEveryMs: 20,
    log: (line) => logs.push(line),
    spawn: (command, args = [], options = {}) => {
      const child = stubbornChild(options.stdio);
      const kind = args.includes(reopenScript) ? 'pass' : args.includes(mailroomScript) ? 'mailroom' : 'other';
      const entry = { command, args, options, child, kind };
      spawned.push(entry);
      return child;
    },
  });

  s.onCleanup(async () => {
    let seen = null;
    try {
      seen = startTracked(() => worker.stop(), 'cleanup worker.stop()');
    } catch {}
    for (const { child } of spawned) child.end(null, 'SIGKILL');
    if (seen) {
      for (let i = 0; i < 50 && !seen.settled; i += 1) await turn();
    }
  });

  const mailrooms = () => spawned.filter((x) => x.kind === 'mailroom');
  const passes = () => spawned.filter((x) => x.kind === 'pass');

  return { worker, spawned, mailrooms, passes, logs };
}

describe('2. plugins/orca/worker.mjs startWorker(...).stop() stops both children in parallel', () => {
  test('when both reopener pass and mailroom are running and reopener ignores SIGTERM, stop() signals BOTH at once, keeps mailroom stdin open, and kills reopener at 6 s', T, async (t) => {
    const hostCalls = [];
    const w = setupWorker(t, {
      hostCall: async (method, params) => {
        hostCalls.push([method, params]);
        return {};
      },
    });

    await flushTurns();
    assert.equal(w.mailrooms().length, 1, 'mailroom child started');
    t.mock.timers.tick(100); // trigger reopenEveryMs
    await flushTurns();
    assert.equal(w.mailrooms().length, 1, 'still one mailroom child');
    assert.equal(w.passes().length, 1, 'reopener pass started');
    assert.equal(w.spawned.length, 2, 'exactly one mailroom and one pass started');

    const mailroom = w.mailrooms()[0].child;
    const pass = w.passes()[0].child;

    // Start stop() while both are running and pass ignores SIGTERM.
    const seen = startTracked(() => w.worker.stop(), 'worker.stop()');
    await flushTurns();

    // BOTH children must receive SIGTERM immediately (not waiting 6 s for pass!).
    assert.deepEqual(pass.kills, ['SIGTERM'], 'reopener pass received SIGTERM at once');
    assert.deepEqual(mailroom.kills, ['SIGTERM'], 'mailroom received SIGTERM at the same time as pass');
    assert.equal(mailroom.stdin.writableEnded, false, 'mailroom stdin stays open until it closes');
    assert.equal(seen.settled, false, 'stop() waits for both children to close');

    // Mailroom can still receive answers over stdin while stopping.
    mailroom.stdout.write(JSON.stringify({ id: 7, op: 'close', terminalId: 'term-1' }) + '\n');
    await flushTurns();
    assert.deepEqual(mailroom.answers, [{ id: 7, ok: true }], 'worker still answers mailroom over open stdin');
    assert.equal(mailroom.stdin.writableEnded, false, 'mailroom stdin is still open');

    // Mailroom exits cleanly; stop() must still wait for the stubborn reopener pass.
    mailroom.end(0, null);
    await flushTurns();
    assert.equal(seen.settled, false, 'stop() does not resolve until reopener pass closes too');
    assert.deepEqual(mailroom.kills, ['SIGTERM'], 'mailroom needed no SIGKILL');

    // Reopener pass gets its 6 s SIGKILL fallback at 6000 ms, not before.
    t.mock.timers.tick(5999);
    await flushTurns();
    assert.deepEqual(pass.kills, ['SIGTERM'], 'no SIGKILL before 6000 ms');
    assert.equal(seen.settled, false);

    t.mock.timers.tick(1);
    await flushTurns();
    assert.deepEqual(pass.kills, ['SIGTERM', 'SIGKILL'], 'SIGKILL at 6000 ms');
    assert.deepEqual(mailroom.kills, ['SIGTERM'], 'mailroom still only got SIGTERM');
    assert.equal(seen.settled, true, 'stop() resolves once both children have closed');
    assertResolved(seen, 'worker.stop()');

    t.mock.timers.tick(10_000);
    await flushTurns();
    assert.equal(w.spawned.length, 2, 'nothing respawned during or after stop()');
  });

  test('when both children ignore SIGTERM, both get SIGTERM at once and both get independent 6 s SIGKILL fallbacks', T, async (t) => {
    const w = setupWorker(t);
    await flushTurns();
    t.mock.timers.tick(100);
    await flushTurns();
    assert.equal(w.mailrooms().length, 1);
    assert.equal(w.passes().length, 1);
    assert.equal(w.spawned.length, 2, 'exactly one mailroom and one pass started');

    const mailroom = w.mailrooms()[0].child;
    const pass = w.passes()[0].child;

    const seen = startTracked(() => w.worker.stop(), 'worker.stop()');
    await flushTurns();

    assert.deepEqual(pass.kills, ['SIGTERM']);
    assert.deepEqual(mailroom.kills, ['SIGTERM']);
    assert.equal(mailroom.stdin.writableEnded, false);
    assert.equal(seen.settled, false);

    t.mock.timers.tick(5999);
    await flushTurns();
    assert.deepEqual(pass.kills, ['SIGTERM'], 'pass not killed before 6 s');
    assert.deepEqual(mailroom.kills, ['SIGTERM'], 'mailroom not killed before 6 s');
    assert.equal(mailroom.stdin.writableEnded, false, 'mailroom stdin stays open up to 6 s');
    assert.equal(seen.settled, false);

    t.mock.timers.tick(1);
    await flushTurns();
    assert.deepEqual(pass.kills, ['SIGTERM', 'SIGKILL'], 'pass killed at 6 s');
    assert.deepEqual(mailroom.kills, ['SIGTERM', 'SIGKILL'], 'mailroom killed at 6 s');
    assert.equal(seen.settled, true, 'stop() resolves once both closed');
    assertResolved(seen, 'worker.stop()');

    t.mock.timers.tick(10_000);
    await flushTurns();
    assert.equal(w.spawned.length, 2, 'nothing respawned during or after stop()');
  });

  test('when reopener closes at once on SIGTERM and mailroom ignores SIGTERM, stop() keeps mailroom stdin open, kills mailroom at 6 s, and respawns nothing', T, async (t) => {
    const w = setupWorker(t);
    await flushTurns();
    t.mock.timers.tick(100);
    await flushTurns();
    assert.equal(w.mailrooms().length, 1);
    assert.equal(w.passes().length, 1);
    assert.equal(w.spawned.length, 2, 'exactly one mailroom and one pass started');

    const mailroom = w.mailrooms()[0].child;
    const pass = w.passes()[0].child;

    const seen = startTracked(() => w.worker.stop(), 'worker.stop()');
    await flushTurns();
    assert.deepEqual(pass.kills, ['SIGTERM']);
    assert.deepEqual(mailroom.kills, ['SIGTERM']);

    // Reopener exits immediately; mailroom stays open.
    pass.end(0, null);
    await flushTurns();
    assert.equal(seen.settled, false, 'stop() still waits for mailroom');
    assert.equal(mailroom.stdin.writableEnded, false);

    t.mock.timers.tick(5999);
    await flushTurns();
    assert.deepEqual(mailroom.kills, ['SIGTERM']);
    assert.equal(seen.settled, false);

    t.mock.timers.tick(1);
    await flushTurns();
    assert.deepEqual(mailroom.kills, ['SIGTERM', 'SIGKILL']);
    assert.deepEqual(pass.kills, ['SIGTERM']);
    assert.equal(seen.settled, true);
    assertResolved(seen, 'worker.stop()');

    // Neither child is respawned afterwards.
    t.mock.timers.tick(10_000);
    await flushTurns();
    assert.equal(w.spawned.length, 2, 'nothing respawned after stop()');
  });

  test('when both children close cleanly on SIGTERM, stop() resolves only after both close and sends no SIGKILL', T, async (t) => {
    const w = setupWorker(t);
    await flushTurns();
    t.mock.timers.tick(100);
    await flushTurns();
    assert.equal(w.mailrooms().length, 1);
    assert.equal(w.passes().length, 1);
    assert.equal(w.spawned.length, 2, 'exactly one mailroom and one pass started');

    const mailroom = w.mailrooms()[0].child;
    const pass = w.passes()[0].child;

    const seen = startTracked(() => w.worker.stop(), 'worker.stop()');
    await flushTurns();
    assert.deepEqual(pass.kills, ['SIGTERM']);
    assert.deepEqual(mailroom.kills, ['SIGTERM']);
    assert.equal(seen.settled, false);

    pass.end(0, null);
    await flushTurns();
    assert.equal(seen.settled, false, 'still waiting for mailroom');
    assert.equal(mailroom.stdin.writableEnded, false, 'mailroom stdin still open until it closes');

    mailroom.end(0, null);
    await flushTurns();
    assert.equal(seen.settled, true, 'resolved once both closed');
    assertResolved(seen, 'worker.stop()');

    // Advance well past 6 s: neither child gets SIGKILL and nothing respawns.
    t.mock.timers.tick(10_000);
    await flushTurns();
    assert.deepEqual(pass.kills, ['SIGTERM']);
    assert.deepEqual(mailroom.kills, ['SIGTERM']);
    assert.equal(w.spawned.length, 2);
  });
});
