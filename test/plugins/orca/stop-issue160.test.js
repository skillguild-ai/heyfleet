// Independent acceptance tests for issue 160 in the Orca plugin:
// - plugins/orca/bin/mailroom.js (`startOrcaMailroom().stop()` and `main()` on
//   stdin EOF) ending held-open inbox and directory HTTP pulls within 1 s,
//   releasing the lease, with zero pull-abort errors logged;
// - plugins/orca/worker.mjs (`startWorker(...).stop()`) stopping the reopener
//   pass and the mailroom child at the same time, keeping the mailroom's stdin
//   open until it closes, keeping both independent 6 s SIGKILL fallbacks (with
//   mock timers, no real 6 s waits), and resolving only once both have closed.
//
// Written from issue.md, feedback-0.md, interface.md, and
// openspec/changes/end-the-pull-on-stop/specs/message-delivery/spec.md.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { performance } from 'node:perf_hooks';
// Import createPubSub from the built plugin core copy that plugins/orca/bin/mailroom.js uses.
import { createPubSub } from '../../../plugins/orca/core/pubsub.js';
import { startOrcaMailroom, main as mailroomMain } from '../../../plugins/orca/bin/mailroom.js';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import {
  A,
  KB_ID,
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
const STOP_BUDGET_MS = 1000;
const HOLD_PULL_MS = 18_000;
const INBOX_A = `inbox-${idText(A.id)}`;
const DIR_A = `dir-${idText(A.id)}`;

const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

function within(promise, ms, what) {
  let timer;
  const raced = Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = realSetTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
  Promise.resolve(promise).catch(() => {});
  return raced;
}

function follow(promise) {
  const seen = { settled: false };
  Promise.resolve(promise).then(
    (value) => Object.assign(seen, { settled: true, value }),
    (error) => Object.assign(seen, { settled: true, error }),
  );
  return seen;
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

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function opOf(url) {
  const m = /:(publish|pull|acknowledge|seek)$/.exec(url.split('?')[0]);
  return m ? m[1] : 'other';
}

function subOf(url) {
  const m = /\/subscriptions\/([^/:?]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

async function createHoldingHttpGoogle(t) {
  const requests = [];
  const openPulls = new Set();
  const sockets = new Set();
  const timers = new Set();
  let closed = false;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const op = opOf(req.url);
      const rec = {
        op,
        url: req.url,
        sub: subOf(req.url),
        abortedByClient: false,
        finished: false,
      };
      requests.push(rec);
      if (op === 'pull') openPulls.add(rec);
      res.once('finish', () => { rec.finished = true; });
      res.once('close', () => {
        if (!res.writableEnded) rec.abortedByClient = true;
        openPulls.delete(rec);
      });

      if (op === 'pull') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          sendJson(res, 200, {});
        }, HOLD_PULL_MS);
        timers.add(timer);
        res.once('close', () => {
          clearTimeout(timer);
          timers.delete(timer);
        });
        return;
      }
      if (op === 'publish') return sendJson(res, 200, { messageIds: ['srv-1'] });
      sendJson(res, 200, {});
    });
  });

  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  const close = async () => {
    if (closed) return;
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  t.after(close);

  return {
    endpoint,
    requests,
    openPulls,
    close,
    openPullFor: (sub) => [...openPulls].find((r) => r.sub === sub) ?? null,
  };
}

// ============================================================ 1. plugins/orca/bin/mailroom.js

describe('1. plugins/orca/bin/mailroom.js stops held HTTP pulls within 1 s', () => {
  test('startOrcaMailroom().stop() with both inbox and directory HTTP pulls held open finishes within 1 s, releases lease, logs zero errors', T, async (t) => {
    const s = scratch(t, 'issue160-orca-start-');
    const home = path.join(s.dir, 'home');
    const ctx = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
    ctx.lease.release();
    const kb = makeBotFolder(home, 'kb', KB_ID);
    const check = openStore(ctx.file);
    s.onCleanup(() => check.close());

    const g = await createHoldingHttpGoogle(t);
    const tokens = fakeTokens();
    const pubsub = createPubSub({
      project: PROJECT,
      account: 'a-msg@my-gcp-project.iam.gserviceaccount.com',
      endpoint: g.endpoint,
      tokens,
      pullTimeoutMs: 30_000,
    });
    const errors = [];
    const logs = [];
    const running = await startOrcaMailroom({
      home,
      orcaBin: '/usr/bin/true',
      orca: async () => psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]),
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
      await waitFor(
        () => leaseHolder(check) !== null && g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        { timeoutMs: 5000, what: 'Orca mailroom lease and both held HTTP pulls' },
      );
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      const started = performance.now();
      await within(running.stop(), STOP_BUDGET_MS, 'startOrcaMailroom().stop()');
      const elapsed = performance.now() - started;

      assert.ok(elapsed < STOP_BUDGET_MS, `stop() took ${elapsed.toFixed(1)} ms`);
      assert.equal(leaseHolder(check), null, 'lease released');
      await waitFor(() => inboxReq.abortedByClient && dirReq.abortedByClient, {
        timeoutMs: 1000,
        what: 'both Orca mailroom HTTP pulls aborted',
      });
      assert.deepEqual(errors, [], `zero onError calls: ${errors.map((e) => e.message)}`);
      assert.deepEqual(logs, [], `zero error lines logged: ${JSON.stringify(logs)}`);
    } finally {
      await g.close();
      await within(running.stop(), 3000, 'cleanup startOrcaMailroom().stop()').catch(() => {});
    }
  });

  test('plugins/orca/bin/mailroom.js main(): ending stdin with both inbox and directory HTTP pulls held open finishes within 1 s, releases lease, logs zero pull-abort errors', T, async (t) => {
    const s = scratch(t, 'issue160-orca-main-');
    const home = path.join(s.dir, 'home');
    const ctx = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
    ctx.lease.release();
    const kb = makeBotFolder(home, 'kb', KB_ID);
    const check = openStore(ctx.file);
    s.onCleanup(() => check.close());

    const g = await createHoldingHttpGoogle(t);
    const tokens = fakeTokens();
    const errCap = captureStderr(t);
    const input = new PassThrough();
    const output = new PassThrough();
    const ended = mailroomMain({
      home,
      input,
      output,
      orcaBin: '/usr/bin/true',
      tokens,
      certs,
      orca: async () => psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]),
      makePubSub: ({ project, account, robot }) =>
        createPubSub({
          project,
          account,
          impersonate: robot ?? undefined,
          endpoint: g.endpoint,
          tokens,
          pullTimeoutMs: 30_000,
        }),
    });

    try {
      await waitFor(
        () => leaseHolder(check) !== null && g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        { timeoutMs: 5000, what: 'Orca mailroom main() lease and both held HTTP pulls' },
      );
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      const started = performance.now();
      input.end();
      await within(ended, STOP_BUDGET_MS, 'plugins/orca/bin/mailroom.js main() on stdin EOF');
      const elapsed = performance.now() - started;

      assert.ok(elapsed < STOP_BUDGET_MS, `main() stop took ${elapsed.toFixed(1)} ms`);
      assert.equal(leaseHolder(check), null, 'lease released');
      await waitFor(() => inboxReq.abortedByClient && dirReq.abortedByClient, {
        timeoutMs: 1000,
        what: 'both Orca main() HTTP pulls aborted',
      });
      assert.deepEqual(errCap.lines, [], `zero pull-abort errors logged to stderr, got: ${errCap.text}`);
    } finally {
      await g.close();
      input.end();
      await within(ended, 3000, 'cleanup mailroomMain').catch(() => {});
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
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function setupWorker(t, { hostCall } = {}) {
  const s = scratch(t, 'issue160-worker-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(orcaDir(home), { recursive: true });
  fs.writeFileSync(path.join(orcaDir(home), 'node-path'), `${process.execPath}\n`);
  const mailroomScript = path.join(s.dir, 'plugin', 'bin', 'mailroom.js');
  const reopenScript = path.join(s.dir, 'plugin', 'bin', 'reopen.js');
  const spawned = [];
  const logs = [];

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });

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

  t.after(async () => {
    for (const { child } of spawned) child.end(null, 'SIGKILL');
    t.mock.timers.reset();
    await within(worker.stop(), 3000, 'cleanup worker.stop()').catch(() => {});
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
    assert.equal(w.passes().length, 1, 'reopener pass started');

    const mailroom = w.mailrooms()[0].child;
    const pass = w.passes()[0].child;

    // Start stop() while both are running and pass ignores SIGTERM.
    const seen = follow(w.worker.stop());
    await flushTurns();
    await realSleep(20);

    // BOTH children must receive SIGTERM immediately (not waiting 6 s for pass!).
    assert.deepEqual(pass.kills, ['SIGTERM'], 'reopener pass received SIGTERM at once');
    assert.deepEqual(mailroom.kills, ['SIGTERM'], 'mailroom received SIGTERM at the same time as pass');
    assert.equal(mailroom.stdin.writableEnded, false, 'mailroom stdin stays open until it closes');
    assert.equal(seen.settled, false, 'stop() waits for both children to close');

    // Mailroom can still receive answers over stdin while stopping.
    mailroom.stdout.write(JSON.stringify({ id: 7, op: 'close', terminalId: 'term-1' }) + '\n');
    await realSleep(20);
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
    await realSleep(20);
    assert.deepEqual(pass.kills, ['SIGTERM', 'SIGKILL'], 'SIGKILL at 6000 ms');
    assert.deepEqual(mailroom.kills, ['SIGTERM'], 'mailroom still only got SIGTERM');
    assert.equal(seen.settled, true, 'stop() resolves once both children have closed');
    assert.equal(seen.error, undefined);
  });

  test('when both children ignore SIGTERM, both get SIGTERM at once and both get independent 6 s SIGKILL fallbacks', T, async (t) => {
    const w = setupWorker(t);
    await flushTurns();
    t.mock.timers.tick(100);
    await flushTurns();
    assert.equal(w.mailrooms().length, 1);
    assert.equal(w.passes().length, 1);

    const mailroom = w.mailrooms()[0].child;
    const pass = w.passes()[0].child;

    const seen = follow(w.worker.stop());
    await flushTurns();
    await realSleep(20);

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
    await realSleep(20);
    assert.deepEqual(pass.kills, ['SIGTERM', 'SIGKILL'], 'pass killed at 6 s');
    assert.deepEqual(mailroom.kills, ['SIGTERM', 'SIGKILL'], 'mailroom killed at 6 s');
    assert.equal(seen.settled, true, 'stop() resolves once both closed');
    assert.equal(seen.error, undefined);
  });

  test('when reopener closes at once on SIGTERM and mailroom ignores SIGTERM, stop() keeps mailroom stdin open, kills mailroom at 6 s, and respawns nothing', T, async (t) => {
    const w = setupWorker(t);
    await flushTurns();
    t.mock.timers.tick(100);
    await flushTurns();

    const mailroom = w.mailrooms()[0].child;
    const pass = w.passes()[0].child;

    const seen = follow(w.worker.stop());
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
    await realSleep(20);
    assert.deepEqual(mailroom.kills, ['SIGTERM', 'SIGKILL']);
    assert.deepEqual(pass.kills, ['SIGTERM']);
    assert.equal(seen.settled, true);

    // Neither child is respawned afterwards.
    const total = w.spawned.length;
    t.mock.timers.tick(10_000);
    await flushTurns();
    assert.equal(w.spawned.length, total, 'nothing respawned after stop()');
  });

  test('when both children close cleanly on SIGTERM, stop() resolves only after both close and sends no SIGKILL', T, async (t) => {
    const w = setupWorker(t);
    await flushTurns();
    t.mock.timers.tick(100);
    await flushTurns();

    const mailroom = w.mailrooms()[0].child;
    const pass = w.passes()[0].child;

    const seen = follow(w.worker.stop());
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
    await realSleep(20);
    assert.equal(seen.settled, true, 'resolved once both closed');
    assert.equal(seen.error, undefined);

    // Advance well past 6 s: neither child gets SIGKILL and nothing respawns.
    const total = w.spawned.length;
    t.mock.timers.tick(10_000);
    await flushTurns();
    assert.deepEqual(pass.kills, ['SIGTERM']);
    assert.deepEqual(mailroom.kills, ['SIGTERM']);
    assert.equal(w.spawned.length, total);
  });
});
