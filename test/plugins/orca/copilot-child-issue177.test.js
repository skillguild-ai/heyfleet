// Tests of the Copilot child of the Orca plugin, in process:
// plugins/orca/bin/copilot.js startCopilotMailroom.
//
// Requirement: every notice wakes its named chat with no chat loaded; the
// app closed and opened again; Copilot not set up, or removed later. The
// program itself has its tests in
// copilot-program-issue177.test.js, the change of hands with a loaded chat in
// copilot-handover-issue177.test.js, the worker that starts it in
// copilot-worker-issue177.test.js.
//
// Real stores, Google in memory, `send` and `ready` stand-ins. No program can
// start in this process (guardPrograms), so neither /bin/ps nor the app's
// github ever runs.
//
// Time (2027-01-01): each test holds the clock before anything under test
// starts (fixtures/held-clock.js), so timers, leases and the fake Google's
// empty pulls move only when the test moves them. The dead-chat test runs a
// real child process on its own held clock (fixtures/lease-child.js). Per-test
// timeouts are only safety limits.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attemptCount } from '../../../core/notices.js';
import * as waker from '../../../core/copilot-waker.js';
import { idText } from '../../../core/friends.js';
import { Lease } from '../../../core/lease.js';
import { openStore } from '../../../core/store.js';
import { scratch } from '../../core/helpers/procs.js';
import { A, MINUTE, NOW, certs } from '../../core/helpers/messages.js';
import { FORBIDDEN_CLI } from '../../core/helpers/not-set-up.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import { CHAT_1, CHAT_2, copilotDir, copilotStore, listTree, setIdentity, snapshot as treeOf, writeConfig } from '../copilot/helpers.js';
import { sendRecorder, claimedIds, logRecorder, assertOneLine } from '../copilot/waker-helpers.js';
import { TOKENS, FAST, messageState, leaseHolder, pluginDir } from './helpers.js';
import { APP, STEADY, wakeLine, writeCopilotIdentity, googleForA, guardPrograms, publish, storedCount } from './copilot-helpers.js';

const programs = guardPrograms();
const load = () => import(pathToFileURL(path.join(pluginDir, 'bin', 'copilot.js')).href);
const LEASE_CHILD = fileURLToPath(new URL('../../core/fixtures/lease-child.js', import.meta.url));
const T = { timeout: 60_000 };
const EMPTY_WAIT_MS = 20;

// The raw row of the chat's wake state, or null (since 2026-12-28 it holds the
// chat's wake records, not a hold).
const holdOf = (store, chat) => store.getState(`copilot-wake-chat:${chat}`);
const attempts = (store, id, chat = CHAT_1) => attemptCount(store, { messageId: id, chat, channel: 'send' });

// Scratch home set up for Copilot with its clock held before the store and
// lease are opened (2027-01-01). Failure-only DB cleanup is registered before
// copilotStore so it runs last in LIFO, right before scratch removes the dir.
async function setUp(t, prefix, { chats = {} } = {}) {
  const s = scratch(t, prefix);
  const clock = heldClock(t, NOW);
  let failed = false;
  const failDbs = new Set();
  s.onCleanup(() => {
    if (!failed) return;
    for (const db of failDbs) {
      try { if (db.isOpen) db.close(); } catch {}
    }
  });
  const home = path.join(s.dir, 'home');
  const dir = writeCopilotIdentity(home);
  const ctx = copilotStore(s, home, { base: NOW - MINUTE });
  for (const [chat, name] of Object.entries(chats)) await setIdentity(ctx.store, chat, name);
  ctx.lease.release();
  const google = googleForA();
  return {
    s, clock, home, dir, ctx, store: ctx.store, file: ctx.file, google,
    publish: (list, to) => publish(google, list, to),
    markFailed(dbs) {
      failed = true;
      for (const db of dbs) failDbs.add(db);
    },
  };
}

const formatReason = (value) => (value instanceof Error ? `${value.name}: ${value.message}` : String(value));

// Runs body(start) while tracking started children and DatabaseSync handles.
// Clean runs stop each child within its in-flight pull bound and never force
// close stores or leases behind the product's back; failed bodies or failed
// stops release leases and close open SQLite handles before scratch removal,
// preserving the first error (2027-01-01).
async function withChildren(w, body) {
  const { clock } = w;
  const opened = [];
  const dbs = new Set();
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

  async function start(home, google, options = {}) {
    const { startCopilotMailroom } = await load();
    const q = sendRecorder(true);
    const log = logRecorder();
    const given = { send: q.send, ready: async () => true, ...options };
    for (const key of ['send', 'ready', 'mailroom']) if (key in options && options[key] === undefined) delete given[key];
    let trackedPubsub = null;
    let outMs = () => 0;
    const trackClient = (client) => {
      trackedPubsub = client;
      outMs = pullsOut(client, EMPTY_WAIT_MS);
      return client;
    };
    let pubsub;
    if ('pubsub' in options && options.pubsub === undefined) {
      pubsub = undefined;
      if (typeof given.makePubSub === 'function') {
        const rawMake = given.makePubSub;
        given.makePubSub = (opts) => trackClient(rawMake(opts));
      }
    } else if ('pubsub' in options) {
      pubsub = trackClient(options.pubsub);
    } else {
      pubsub = trackClient(google.client('child'));
    }
    const raw = await startCopilotMailroom({
      home, pubsub, tokens: TOKENS, certs, wakeEveryMs: 20, log: log.log,
      ...('mailroom' in options ? {} : { mailroom: STEADY }), ...given,
    });
    const entry = { raw, outMs: () => outMs(), closed: false, closedFailed: false, attempted: false, settled: false, stop: null };
    Promise.resolve(raw.closed).then(
      () => { entry.closed = true; },
      () => { entry.closedFailed = true; },
    );
    const stop = async () => {
      entry.attempted = true;
      const bound = entry.outMs();
      let promise;
      try {
        promise = raw.stop();
      } catch (error) {
        throw new assert.AssertionError({ message: `child.stop() threw synchronously: ${formatReason(error)}` });
      }
      let rejected = false;
      let rejectionValue;
      // Attach rejection handler synchronously before any await so Node never
      // emits unhandledRejection / PromiseRejectionHandledWarning and races
      // test teardown against cleanup (2027-01-01).
      const settled = Promise.resolve(promise).then(
        () => {},
        (error) => {
          rejected = true;
          rejectionValue = error;
        },
      );
      await clock.runDue();
      await clock.finish(settled, 'child.stop()', bound);
      if (rejected) {
        throw new assert.AssertionError({ message: `child.stop() rejected: ${formatReason(rejectionValue)}` });
      }
      entry.settled = true;
    };
    entry.stop = stop;
    opened.push(entry);
    return {
      ...raw,
      stop,
      sent: q.calls,
      lines: log.lines,
      get pubsub() { return trackedPubsub ?? pubsub; },
      isClosed: () => entry.closed || entry.closedFailed,
    };
  }

  let done = false;
  try {
    await body(start);
    done = true;
  } finally {
    let hasProblem = false;
    let firstProblem;
    const recordProblem = (error) => {
      if (!hasProblem) {
        hasProblem = true;
        firstProblem = error;
      }
    };
    try {
      if (done) {
        for (const entry of opened) {
          if (entry.closed && entry.settled) continue;
          try {
            await entry.stop();
          } catch (error) {
            recordProblem(error);
          }
        }
      }
      if (!done || hasProblem) {
        w.markFailed?.(dbs);
        for (const entry of opened) {
          if (entry.settled) continue;
          if (!entry.attempted && !entry.closed && !entry.closedFailed) {
            try {
              let p;
              try {
                p = entry.raw.stop();
              } catch {
                p = null;
              }
              if (p) {
                const cleanupSettled = Promise.resolve(p).then(() => {}, () => {});
                await clock.runDue();
                await clock.finish(cleanupSettled, 'cleanup child.stop()', Math.max(entry.outMs(), 200));
              }
            } catch {}
          }
          try { entry.raw.mailroom?.lease?.release(); } catch {}
          try { entry.raw.mailroom?.lease?.store?.close(); } catch {}
        }
        for (const db of dbs) {
          if (db === w.store?.db) continue;
          try { if (db.isOpen) db.close(); } catch {}
        }
      }
    } finally {
      DatabaseSync.prototype.exec = origExec;
      DatabaseSync.prototype.prepare = origPrepare;
    }
    if (done && hasProblem) throw firstProblem;
  }
}

// A real child process holding a lease on its own held clock (fixtures/lease-child.js).
// No real-time IPC deadlines: a request answers or rejects on child exit or spawn
// error (2027-01-01).
async function holderProcess(s, file, holder, { takeoverMs, renewMs, now }) {
  const proc = fork(LEASE_CHILD, [JSON.stringify({ file, holder, takeoverMs, renewMs, now })], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  let gone = null;
  let finished = false;
  let rid = 0;
  const messages = [];
  const waiting = [];
  proc.stderr?.on('data', (d) => { stderr += d; });
  let resolveExited;
  const exited = new Promise((resolve) => { resolveExited = resolve; });
  const finish = (reason) => {
    if (finished) return;
    finished = true;
    gone = new Error(`${holder} ended (${reason}) without an answer. stderr: ${stderr}`);
    for (const w of waiting.splice(0)) w.reject(gone);
    resolveExited();
  };
  proc.once('error', (error) => finish(`error ${error?.code ?? error?.message ?? error}`));
  proc.once('exit', (code, signal) => finish(`code ${code}, signal ${signal}`));
  proc.once('close', (code, signal) => finish(`close ${code}, signal ${signal}`));
  s.onCleanup(async () => {
    if (!finished && proc.pid && proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill('SIGKILL'); } catch {}
    }
    await exited;
  });
  proc.on('message', (m) => {
    messages.push(m);
    const at = waiting.findIndex((w) => w.match(m));
    if (at >= 0) waiting.splice(at, 1)[0].resolve(m);
  });
  const next = (match, id = null) => new Promise((resolve, reject) => {
    const found = messages.find(match);
    if (found) resolve(found);
    else if (gone) reject(gone);
    else waiting.push({ id, match, resolve, reject });
  });
  const request = (cmd, args = {}) => {
    const id = (rid += 1);
    const reply = next((m) => m.rid === id, id);
    if (finished) return reply;
    try {
      proc.send({ rid: id, cmd, ...args }, (err) => {
        if (!err) return;
        const at = waiting.findIndex((w) => w.id === id);
        if (at >= 0) waiting.splice(at, 1)[0].reject(err);
      });
    } catch (err) {
      const at = waiting.findIndex((w) => w.id === id);
      if (at >= 0) waiting.splice(at, 1)[0].reject(err);
    }
    return reply;
  };
  const ready = await next((m) => m.type === 'ready');
  assert.equal(ready.startError, null, `${holder} could not start: ${JSON.stringify(ready.startError)}`);
  return {
    request,
    async move(ms) {
      const reply = await request('move', { ms });
      assert.equal(reply.ok, true, `${holder}: ${JSON.stringify(reply.error)}`);
    },
    kill: (signal) => proc.kill(signal),
    exited,
  };
}

const active = (clock, child) => clock.until(() => child.mailroom.state === 'active', 'the child to take the lease');

// ============================================================ the wake

test('with no chat loaded, each notice from Google, one for information too, is stored and wakes its named chat once', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq', [CHAT_2]: 'ops' } });
  const chats = w.store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all();
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google);
    await active(w.clock, child);
    const [info] = await w.publish([{ n: 1, toBot: 'ops', wake: false, body: 'a secret body' }]);
    await w.clock.until(() => child.sent.length > 0, 'the wake for the notice for information');
    const [other] = await w.publish([{ n: 2, toBot: 'kq', wake: true, body: 'a secret body' }]);
    await w.clock.until(() => child.sent.length > 1, 'the wake for the other one');
    await watch(w.clock, 200, () => {
      assert.equal(child.sent.length, 2, 'no extra wake');
    });
    assert.deepEqual(child.sent, [[CHAT_2, wakeLine('ops', 1)], [CHAT_1, wakeLine('kq', 1)]], 'one wake each, with no notice text');
    for (const [id, chat] of [[info, CHAT_2], [other, CHAT_1]]) {
      assert.equal(messageState(w.store, id), 'unread', 'its chat reads it');
      assert.equal(attempts(w.store, id, chat), 1);
      assert.deepEqual(claimedIds(w.store, chat), [id]);
    }
    assert.deepEqual(w.store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all(), chats, 'the child is no chat of its own');
    assert.deepEqual(child.lines, []);
    assert.deepEqual(programs.runs, []);
  });
});

test('the fallback name of config.json is read at each round, and changing it does not end the child', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'main', [CHAT_2]: 'ops' } });
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google);
    await active(w.clock, child);
    await w.publish([{ n: 1, toBot: 'nobody', wake: true }]);
    await w.clock.until(() => child.sent.length === 1, 'the wake of the default fallback');
    writeConfig(w.home, { fallback: 'ops' });
    // The unread notice is now one for the chat ops, which was not woken yet.
    await w.clock.until(() => child.sent.length === 2, 'the wake of the new fallback');
    assert.deepEqual(child.sent.map(([chat]) => chat), [CHAT_1, CHAT_2]);
    assert.equal(child.isClosed(), false);
  });
});

test('the child asks Google for the inbox of Copilot\'s own identity, through makePubSub with Copilot\'s project and account when no pubsub is given', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const asked = [];
  const pubsub = w.google.client('made');
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, {
      pubsub: undefined,
      makePubSub: (options) => {
        asked.push(options);
        return pubsub;
      },
    });
    await active(w.clock, child);
    await w.clock.until(() => pubsub.pulls >= 2, 'pulls');
    const config = JSON.parse(fs.readFileSync(path.join(w.dir, 'config.json'), 'utf8'));
    assert.equal(asked.length, 1);
    assert.equal(asked[0].project, config.project);
    assert.equal(asked[0].account, config.account);
    assert.equal(asked[0].tokens, TOKENS);
    const subs = new Set(pubsub.calls.filter((c) => c.op === 'pull').map((c) => c.sub));
    assert.deepEqual([...subs].sort(), [`dir-${idText(A.id)}`, `inbox-${idText(A.id)}`]);
  });
});

// ============================================================ the app closed

test('the app closed: notices are stored, nothing is sent, no attempt, no claim, no wake record; opened again: one wake that counts them all', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  let open = false;
  let asked = 0;
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, { ready: async () => { asked += 1; return open; } });
    await active(w.clock, child);
    const ids = await w.publish([{ n: 1, toBot: 'kq', wake: true }, { n: 2, toBot: 'kq', wake: false }]); // the second for information
    await w.clock.until(() => ids.every((id) => messageState(w.store, id) === 'unread'), 'both notices stored');
    const from = asked;
    await w.clock.until(() => asked >= from + 5, 'five more rounds that ask whether the app runs');
    assert.deepEqual(child.sent, []);
    assert.deepEqual(ids.map((id) => attempts(w.store, id)), [0, 0]);
    assert.deepEqual(claimedIds(w.store, CHAT_1), []);
    assert.equal(holdOf(w.store, CHAT_1), null);
    assert.ok(child.lines.length <= 1, `no line per round: ${JSON.stringify(child.lines)}`);

    open = true;
    await w.clock.until(() => child.sent.length > 0, 'the wake after the app is open');
    await watch(w.clock, 200, () => {
      assert.equal(child.sent.length, 1, 'no extra wake');
    });
    assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kq', 2)]]);
    assert.deepEqual(ids.map((id) => attempts(w.store, id)), [1, 1]);
  });
});

test('with its own ready and send: while ps shows no app, only ps runs, never the app\'s github, and no attempt is used', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  programs.runs.length = 0;
  programs.answer = async (file) => {
    if (file === '/bin/ps') return { stdout: `   10:00 /sbin/launchd\n   10:00 ${APP} session send x y\n`, stderr: '' };
    throw new Error(`must not run ${file}`);
  };
  w.s.onCleanup(() => { programs.answer = null; programs.runs.length = 0; });
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, { send: undefined, ready: undefined });
    await active(w.clock, child);
    const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
    await w.clock.until(() => programs.runs.length > 0, 'the question to ps');
    await watch(w.clock, 300, () => {
      assert.equal(programs.runs.length, 1, 'ps once (a no is kept for 10 s), nothing else');
    });
    assert.deepEqual(programs.runs.map(([, file]) => file), ['/bin/ps'], 'ps once (a no is kept for 10 s), nothing else');
    assert.equal(attempts(w.store, id), 0);
    assert.equal(messageState(w.store, id), 'unread');
  });
});

test('with its own ready and send: when ps shows the app, the wake is the app\'s own github session send, once', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  programs.runs.length = 0;
  programs.answer = async (file) => ({ stdout: file === '/bin/ps' ? `   10:00 ${APP}\n` : '', stderr: '' });
  w.s.onCleanup(() => { programs.answer = null; programs.runs.length = 0; });
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, { send: undefined, ready: undefined });
    await active(w.clock, child);
    const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
    await w.clock.until(() => programs.runs.filter(([, file]) => file === APP).length >= 2, 'the send and queue read');
    await watch(w.clock, 200, () => {
      assert.equal(programs.runs.filter(([, file]) => file !== '/bin/ps').length, 2, 'no extra send');
    });
    const sends = programs.runs.filter(([, file]) => file !== '/bin/ps');
    assert.deepEqual(sends.map(([, file, args]) => [file, args]), [
      [APP, ['session', 'send', CHAT_1, wakeLine('kq', 1)]],
      [APP, ['session', 'queue', CHAT_1, '--json']], // one read of the chat's queue
    ]);
    assert.equal(attempts(w.store, id), 1);
  });
});

// ============================================================ the log

test('log gets one string per line: a wake that fails, and an error of the mailroom', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const calls = [];
  const log = (...args) => calls.push(args);
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, { send: async () => false, log });
    await active(w.clock, child);
    await w.publish([{ n: 1, toBot: 'kq', wake: true, body: 'a secret body' }]);
    await w.clock.until(() => calls.length > 0, 'the line of the failed wake');
    await watch(w.clock, 200, () => {
      assert.equal(calls.length, 1, 'a failed wake is not tried again');
    });
    assert.ok(calls.every((args) => args.length === 1 && typeof args[0] === 'string'), JSON.stringify(calls));
    assertOneLine(calls.map(([line]) => line), ['a secret body']);
    await child.stop();

    calls.length = 0;
    let fail = true;
    const broken = w.google.client('broken', { pull: () => (fail ? new Error('the network is down') : null) });
    const second = await start(w.home, w.google, { pubsub: broken, log });
    await w.clock.until(() => calls.length > 0, 'the error in the log');
    // Its kind only: the text of an unknown error can hold a secret.
    await w.clock.until(() => broken.pulls > 3, 'more pulls that fail', 10_000);
    assert.equal(calls.length, 1, `one line, however often it fails: ${JSON.stringify(calls)}`);
    assert.equal(calls[0].length, 1);
    const [errLine] = calls[0];
    assert.ok(errLine.startsWith('heyfleet Copilot mailroom: the mailroom has a problem: Error.'), errLine);
    assert.ok(errLine.includes('GitHub Copilot'), errLine);
    assert.match(errLine, /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, errLine);
    assert.doesNotMatch(errLine, FORBIDDEN_CLI, errLine);
    assert.equal(second.isClosed(), false, 'an error of Google ends nothing');
    fail = false;
    const pulls = broken.pulls;
    await w.clock.until(() => broken.pulls > pulls + 2, 'the mailroom to go on', 10_000);
  });
});

// ============================================================ stop

test('stop() releases the lease, resolves and resolves closed; a second stop() is fine and nothing runs on', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google);
    await active(w.clock, child);
    await w.clock.until(() => child.pubsub.pulls >= 2, 'initial pulls');
    await w.clock.runDue();
    assert.notEqual(leaseHolder(w.store), null);
    assert.equal(child.isClosed(), false, 'closed is still open while it runs');
    const calls = child.pubsub.calls.length;
    await child.stop();
    await w.clock.finish(child.closed, 'closed', 0);
    assert.equal(leaseHolder(w.store), null, 'the lease is free');
    await child.stop();
    await w.clock.runDue();
    assert.equal(child.pubsub.calls.length, calls, 'no more calls to Google after stop');
    assert.deepEqual(child.sent, []);
    await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
    await w.clock.runDue();
    assert.equal(child.pubsub.calls.length, calls, 'no more calls to Google');
    assert.deepEqual(child.sent, []);
    await watch(w.clock, 200, () => {
      assert.equal(child.pubsub.calls.length, calls, 'no more calls to Google');
      assert.deepEqual(child.sent, []);
    });
  });
});

// Since 2026-12-28 Copilot keeps no hold: what keeps the notice from a second
// wake is its attempt, and the send under way, whose outcome is uncertain,
// leaves nothing that could give a retry: a record of it has no notices, or is
// still pending, which the next mailroom's sweep drops with no retry (the
// change's decisions 4 and 15). Until then the hold stayed.
test('stop() ends a send under way: it does not wait for the send\'s own end; the claim and the attempt stay, and nothing that could retry', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  let begun = 0;
  let aborted = 0;
  // As copilotSend: it ends early, 'unknown', only when its signal says so.
  const send = (chat, message, { signal } = {}) =>
    new Promise((resolve) => {
      begun += 1;
      signal?.addEventListener('abort', () => { aborted += 1; resolve('unknown'); }, { once: true });
    });
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, { send });
    await active(w.clock, child);
    const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
    await w.clock.until(() => begun === 1, 'the send to begin');
    await child.stop();
    assert.equal(aborted, 1);
    assert.equal(leaseHolder(w.store), null);
    assert.equal(attempts(w.store, id), 1);
    assert.deepEqual(claimedIds(w.store, CHAT_1), [id]);
    assert.equal(typeof waker.wakeRecords, 'function', 'copilot-waker.js exports wakeRecords');
    const left = waker.wakeRecords(w.store, CHAT_1);
    assert.ok(left.every((r) => r.ids.length === 0 || r.pending === true), `nothing that could retry: ${JSON.stringify(left)}`);
  });
});

test('stop() while it asks whether the app runs: nothing sent, no attempt', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  let answer;
  const gate = new Promise((resolve) => { answer = resolve; });
  let asked = 0;
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, { ready: () => { asked += 1; return gate; } });
    w.s.onCleanup(() => answer(false));
    await active(w.clock, child);
    const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
    await w.clock.until(() => asked > 0, 'the question');
    const stopped = child.stop();
    answer(true);
    await stopped;
    assert.deepEqual(child.sent, []);
    assert.equal(attempts(w.store, id), 0);
    assert.equal(leaseHolder(w.store), null);
  });
});

// ============================================================ not set up, or no longer

test('not set up (nothing there, or only one of the two files): mailroom null, nothing created, no call to Google; stop() and closed resolve', T, async (t) => {
  const s = scratch(t, 'issue177-bare-');
  const clock = heldClock(t, NOW);
  const homes = {};
  for (const name of ['bare', 'no config.json', 'no identity.json']) {
    homes[name] = path.join(s.dir, name.replaceAll(' ', '-'));
    fs.mkdirSync(homes[name]);
  }
  writeCopilotIdentity(homes['no config.json']);
  fs.rmSync(path.join(copilotDir(homes['no config.json']), 'config.json'));
  writeCopilotIdentity(homes['no identity.json']);
  fs.rmSync(path.join(copilotDir(homes['no identity.json']), 'identity.json'));
  await withChildren({ s, clock }, async (start) => {
    for (const [name, home] of Object.entries(homes)) {
      const before = treeOf(home);
      const child = await start(home, googleForA());
      assert.equal(child.mailroom, null, name);
      await watch(clock, 60, () => {
        assert.deepEqual(child.pubsub.calls, [], name);
        assert.deepEqual(child.sent, [], name);
      });
      await child.stop();
      await clock.finish(child.closed, `${name}: closed`, 0);
      await clock.runDue();
      assert.deepEqual(treeOf(home), before, `${name}: home unchanged`);
      assert.deepEqual(child.pubsub.calls, [], name);
      assert.deepEqual(child.sent, [], name);
    }
  });
});

test('when config.json changes its account, project or address, or a set-up file goes away, the child stops by itself: closed resolves, the lease is free, no file is made', T, async (t) => {
  const changes = [
    ['the account', (w) => writeConfig(w.home, { account: 'other@example.com' })],
    ['the project', (w) => writeConfig(w.home, { project: 'another-project' })],
    ['the machine name', (w) => writeConfig(w.home, { machine: 'mac-new' })],
    ['the person', (w) => writeConfig(w.home, { person: 'someone' })],
    ['config.json removed', (w) => fs.rmSync(path.join(w.dir, 'config.json'))],
    ['identity.json removed', (w) => fs.rmSync(path.join(w.dir, 'identity.json'))],
    ['the whole folder removed', (w) => fs.rmSync(w.dir, { recursive: true }),
      { skip: process.platform === 'win32' ? 'Windows forbids removing a folder while an open store.db is inside it' : false }],
  ];
  for (const [what, change, opts] of changes) {
    await t.test(what, opts ?? {}, async (st) => {
      const w = await setUp(st, 'issue177-gone-', { chats: { [CHAT_1]: 'kq' } });
      await withChildren(w, async (start) => {
        const child = await start(w.home, w.google);
        await active(w.clock, child);
        change(w);
        const files = listTree(w.home);
        await w.clock.finish(child.closed, `closed after: ${what}`, 5000);
        // The store of this test is open too, so its -wal and -shm stay as they are.
        const made = listTree(w.home).filter((file) => !files.includes(file) && !/store\.db-(wal|shm)$/.test(file));
        assert.deepEqual(made, [], 'no file made');
        if (fs.existsSync(w.file)) assert.equal(leaseHolder(w.store), null, 'the lease is free');
        const calls = child.pubsub.calls.length;
        await w.clock.runDue();
        assert.equal(child.pubsub.calls.length, calls, 'no more calls to Google');
        await watch(w.clock, 100, () => {
          assert.equal(child.pubsub.calls.length, calls, 'no more calls to Google');
          assert.deepEqual(listTree(w.home).filter((file) => !files.includes(file) && !/store\.db-(wal|shm)$/.test(file)), [], 'also not later');
        });
      });
    });
  }
});

test('a child on standby, whose lease a chat holds, stops by itself too when Copilot is removed or its account changes', T, async (t) => {
  for (const [what, change] of [
    ['config.json removed', (w) => fs.rmSync(path.join(w.dir, 'config.json'))],
    ['the account', (w) => writeConfig(w.home, { account: 'other@example.com' })],
  ]) {
    await t.test(what, async (st) => {
      const w = await setUp(st, 'issue177-gone-');
      const chat = new Lease(w.store, { holder: 'a chat', renewMs: 1000 });
      w.s.onCleanup(() => chat.release());
      assert.equal(chat.tryAcquire(), true, 'set-up: a chat holds the lease');
      await withChildren(w, async (start) => {
        const child = await start(w.home, w.google);
        assert.equal(child.mailroom.state, 'standby');
        change(w);
        await w.clock.finish(child.closed, `closed after: ${what}`, 5000);
        assert.equal(leaseHolder(w.store), 'a chat', 'the chat keeps the lease');
      });
    });
  }
});

test('started again after a change of address, the child works with the new settings', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  await withChildren(w, async (start) => {
    const first = await start(w.home, w.google);
    await active(w.clock, first);
    writeConfig(w.home, { machine: 'mac-new' });
    await w.clock.finish(first.closed, 'closed', 5000);
    const second = await start(w.home, w.google);
    await active(w.clock, second);
    const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
    await w.clock.until(() => second.sent.length > 0, 'the wake by the second child');
    assert.equal(storedCount(w.store, id), 1);
    assert.deepEqual(first.sent, []);
    assert.equal(second.isClosed(), false);
  });
});

// ============================================================ how soon it takes over

test('by default the child asks for a free lease every 5 s, so a wake comes within a minute also after a chat that died (45 s takeover)', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const chatStore = openStore(w.file);
  w.s.onCleanup(() => chatStore.close());
  const chat = new Lease(chatStore, { holder: 'a chat', renewMs: 600_000 });
  w.s.onCleanup(() => chat.release());
  assert.equal(chat.tryAcquire(), true, 'set-up: a chat holds the lease');
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, { mailroom: undefined });
    await w.clock.runDue();
    assert.equal(child.mailroom.state, 'standby');
    chat.release();
    await watch(w.clock, 4999, () => {
      assert.equal(child.mailroom.state, 'standby', 'not before 5 s');
    });
    await w.clock.advance(1);
    assert.equal(child.mailroom.state, 'active', 'taken at the try after 5 s');
    await child.stop();
  });
});

test('on standby the child wakes nobody, though a notice is due; once the lease is free it wakes for the notice that the last chat left', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  assert.equal(w.ctx.lease.tryAcquire(), true, 'set-up: another mailroom holds the lease, and wakes nobody itself');
  const [due] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: Date.now() });
  let asked = 0;
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, { ready: async () => { asked += 1; return true; } });
    await watch(w.clock, 300, () => {
      assert.equal(child.mailroom.state, 'standby');
      assert.deepEqual(child.sent, []);
      assert.equal(asked, 0, 'nor does it ask whether the app runs');
    });
    assert.equal(attempts(w.store, due.id), 0);
    w.ctx.lease.release();
    await w.clock.until(() => child.sent.length > 0, 'the wake once the lease is free');
    await watch(w.clock, 200, () => {
      assert.equal(child.sent.length, 1, 'no extra wake');
    });
    assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kq', 1)]]);
  });
});

test('a chat that died without giving the lease back: the child takes over and wakes for a notice that came meanwhile', T, async (t) => {
  const w = await setUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const dead = await holderProcess(w.s, w.file, 'a chat', { takeoverMs: 600_000, renewMs: 50, now: Date.now() });
  assert.equal((await dead.request('tryAcquire')).value, true, 'set-up: a process holds the lease');
  await withChildren(w, async (start) => {
    const child = await start(w.home, w.google, { mailroom: { ...FAST, takeoverMs: 2000, renewMs: 100 } });
    const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
    // Advance both the live child's clock and the parent's clock together across
    // the absence window so renewals keep the lease alive (2027-01-01).
    for (let step = 0; step < 4; step += 1) {
      await dead.move(50);
      await watch(w.clock, 50, () => {
        assert.equal(leaseHolder(w.store), 'a chat', 'a live holder keeps it');
        assert.deepEqual(child.sent, []);
      });
    }
    dead.kill('SIGKILL');
    await dead.exited;
    assert.equal(leaseHolder(w.store), 'a chat', 'set-up: it did not give the lease back');
    await watch(w.clock, 2000, () => {
      assert.equal(leaseHolder(w.store), 'a chat', 'no takeover at or before takeoverMs');
      assert.deepEqual(child.sent, []);
    });
    await w.clock.until(() => child.sent.length > 0, 'the wake after the takeover', 500);
    assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kq', 1)]]);
    assert.equal(storedCount(w.store, id), 1);
  });
});
