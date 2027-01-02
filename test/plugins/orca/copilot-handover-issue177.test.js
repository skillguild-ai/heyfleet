// Tests of the change of hands: only one mailroom works for Copilot at any
// moment: the lease that exists decides, as between two loaded chats.
// When a Copilot chat loads, or the last one unloads, no notice is lost and
// none is announced twice.
//
// Here the Orca plugin's Copilot child (startCopilotMailroom) and a chat's tool
// server (startCopilotToolServer) work on one home, with a real store, their
// own `send` recorders and Google in memory. The announcements of a notice are
// the wakes of both and the hint of the chat's sessionStart hook. No program
// can start in this process: the spawn guard of ../copilot/server-helpers.js.
//
// Time (2027-01-01): each test holds the clock before anything under test
// starts (fixtures/held-clock.js), so timers, leases and the fake Google's
// empty pulls move only when the test moves them. The dead-chat test runs a
// real child process on its own held clock (fixtures/lease-child.js). Per-test
// timeouts are only safety limits.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attemptCount } from '../../../core/notices.js';
import { clearWake } from '../../../core/copilot-waker.js';
import { scratch } from '../../core/helpers/procs.js';
import { MINUTE, NOW, certs } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import {
  CHAT_1, CHAT_2, appAncestry, copilotStore, loadSessionStart, lookups, sessionStartInput, setIdentity,
} from '../copilot/helpers.js';
import { sendRecorder } from '../copilot/waker-helpers.js';
import {
  NO_APP, STEADY, spawnAttempts, loadServer, gateWith, copilotHome, googleFor,
  holdOf, leaseHolder, noticeState, callArgs as rawCallArgs,
} from '../copilot/server-helpers.js';
import { FAST, TOKENS, pluginDir } from './helpers.js';
import { publish, storedCount, wakeLine } from './copilot-helpers.js';

const T = { timeout: 60_000 };
const EMPTY_WAIT_MS = 20;
const SOON_MS = 5000;
const B_ADDRESS = 'owner/mac-b/codex/kq-b'; // the friend B of a seeded store
const load = () => import(pathToFileURL(path.join(pluginDir, 'bin', 'copilot.js')).href);
const LEASE_CHILD = fileURLToPath(new URL('../../core/fixtures/lease-child.js', import.meta.url));

const tickets = new Set();

async function callArgs(home, chat, tool, args = {}) {
  const modified = await rawCallArgs(home, chat, tool, args);
  tickets.add(modified.chat_ticket);
  return modified;
}

const formatReason = (value) => (value instanceof Error ? `${value.name}: ${value.message}` : String(value));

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

// CHAT_1 is kq, CHAT_2 is ops; the lease is free. Runs body(w) on a held clock
// with clean-run bounded shutdowns and failure-only lease/SQLite cleanup
// before scratch removes the folder (2027-01-01).
async function withWorld(t, body) {
  const s = scratch(t, 'issue177-hand-');
  const clock = heldClock(t, NOW);
  let failed = false;
  const failDbs = new Set();
  s.onCleanup(() => {
    if (!failed) return;
    for (const db of failDbs) {
      try { if (db.isOpen) db.close(); } catch {}
    }
  });
  const b = copilotHome(s);
  const google = googleFor(b);
  const ctx = copilotStore(s, b.home, { base: NOW - MINUTE });
  await setIdentity(ctx.store, CHAT_1, 'kq');
  await setIdentity(ctx.store, CHAT_2, 'ops');
  ctx.lease.release();
  const { startCopilotMailroom } = await load();
  const { sessionStartFor } = await loadSessionStart();

  const openedChildren = [];
  const allServers = [];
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

  async function child(options = {}) {
    const recorder = sendRecorder(true);
    const pubsub = google.client('child');
    const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
    const raw = await startCopilotMailroom({
      home: b.home, pubsub, tokens: TOKENS, certs, send: recorder.send, ready: async () => true, wakeEveryMs: 20,
      log: () => {}, mailroom: STEADY, ...options,
    });
    const entry = { raw, outMs, closed: false, closedFailed: false, attempted: false, settled: false, stop: null };
    Promise.resolve(raw.closed).then(
      () => { entry.closed = true; },
      () => { entry.closedFailed = true; },
    );
    const stop = async () => {
      entry.attempted = true;
      const bound = outMs();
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
    openedChildren.push(entry);
    return { mailroom: raw.mailroom, stop, sent: recorder.calls, pubsub };
  }

  async function withServers(serverBody) {
    const scoped = [];

    async function open({ home, google: g, label = 'copilot', ...options }) {
      const { startCopilotToolServer } = await loadServer();
      const recorder = sendRecorder(true);
      const gate = await gateWith(appAncestry);
      const pubsub = g.client(label);
      const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: null });
      const server = await startCopilotToolServer({
        home, env: {}, gate, appExecutable: NO_APP, input, output, pubsub, tokens: TOKENS, certs,
        send: recorder.send, ready: async () => true, wakeEveryMs: 20, log: () => {}, mailroom: STEADY, ...options,
      });
      const entry = { server, client, label, outMs, closed: false, closedFailed: false, attempted: false, settled: false, close: null };
      Promise.resolve(server.closed).then(
        () => { entry.closed = true; },
        () => { entry.closedFailed = true; },
      );
      let closing = null;
      const close = () => {
        entry.attempted = true;
        closing ??= (async () => {
          const bound = outMs();
          try {
            client.end();
          } catch (error) {
            throw new assert.AssertionError({ message: `${label}: client.end() threw: ${formatReason(error)}` });
          }
          let rejected = false;
          let rejectionValue;
          const settled = Promise.resolve(server.closed).then(
            () => {},
            (error) => {
              rejected = true;
              rejectionValue = error;
            },
          );
          await clock.runDue();
          await clock.finish(settled, `${label}: closed`, bound);
          if (rejected) {
            throw new assert.AssertionError({ message: `${label}: closed rejected: ${formatReason(rejectionValue)}` });
          }
          assert.deepEqual(client.checkOnlyJsonLines(), [], `${label}: only MCP on the output`);
          for (const ticket of tickets) assert.ok(!client.raw.includes(ticket), `${label}: no ticket in the output`);
          assert.deepEqual(spawnAttempts.splice(0), [], `${label}: no program started`);
          entry.settled = true;
        })();
        return closing;
      };
      entry.close = close;
      scoped.push(entry);
      allServers.push(entry);
      const from = async (chat, tool, args) =>
        clock.finish(client.text(tool, await callArgs(home, chat, tool, args)), `${label}: ${tool}`, SOON_MS);
      return { server, client, close, pubsub, sent: recorder.calls, from };
    }

    let scopeDone = false;
    try {
      await serverBody(open);
      scopeDone = true;
    } finally {
      let hasProblem = false;
      let firstProblem;
      if (scopeDone) {
        for (const entry of scoped) {
          try {
            await entry.close();
          } catch (error) {
            if (!hasProblem) {
              hasProblem = true;
              firstProblem = error;
            }
          }
        }
      }
      if (scopeDone && hasProblem) throw firstProblem;
    }
  }

  const w = {
    s, clock, b, google, ctx, store: ctx.store, home: b.home,
    child,
    withServers,
    publish: (list) => publish(google, list, b.identity),
    // What the chat is told when it starts or resumes: '{}' is nothing.
    sessionStart: (chat) => sessionStartFor({ input: sessionStartInput({ sessionId: chat }), env: {}, home: b.home, ...lookups(appAncestry()) }),
    attempts: (id, chat) => attemptCount(ctx.store, { messageId: id, chat, channel: 'send' }),
    stored: (ids) => clock.until(() => ids.every((id) => noticeState(ctx.store, id) !== undefined), 'the notices in the store'),
  };

  let done = false;
  try {
    await body(w);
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
        for (const entry of openedChildren) {
          if (entry.closed && entry.settled) continue;
          try {
            await entry.stop();
          } catch (error) {
            recordProblem(error);
          }
        }
      }
      if (!done || hasProblem) {
        failed = true;
        for (const db of dbs) failDbs.add(db);
        for (const entry of allServers) {
          if (entry.settled) continue;
          try { entry.client.end(); } catch {}
          if (!entry.attempted && !entry.closed && !entry.closedFailed) {
            try {
              const cleanupSettled = Promise.resolve(entry.server.closed).then(() => {}, () => {});
              await clock.runDue();
              await clock.finish(cleanupSettled, `${entry.label}: cleanup close`, Math.max(entry.outMs(), 200));
            } catch {}
          }
          try { entry.server.mailroom?.lease?.release(); } catch {}
          try { entry.server.mailroom?.lease?.store?.close(); } catch {}
        }
        for (const entry of openedChildren) {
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
          if (db === ctx.store.db) continue;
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

const becomes = (clock, mailroom, state, what) => clock.until(() => mailroom.state === state, what);
const pulls = (pubsub) => pubsub.calls.filter((c) => c.op === 'pull').length;

test('the child holds the lease and a chat loads: one mailroom; a notice is stored once, woken once, not hinted again at the chat\'s start; the chat reads it, and its send is published by the child', T, async (t) => {
  await withWorld(t, async (w) => {
    const child = await w.child();
    await becomes(w.clock, child.mailroom, 'active', 'the child to take the lease');
    const holder = leaseHolder(w.store);
    await w.withServers(async (open) => {
      const chat = await open({ home: w.home, google: w.google, label: 'chat' });
      assert.equal(chat.server.mailroom.state, 'standby');
      const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true, body: 'the build is green' }]);
      await w.clock.until(() => child.sent.length > 0, 'the wake');
      assert.equal(await w.sessionStart(CHAT_1), '{}', 'the wake announced it: no hint beside it');
      await watch(w.clock, 200, () => {
        assert.equal(child.sent.length, 1, 'one wake');
        assert.deepEqual(chat.sent, [], 'the chat\'s own waker sends nothing');
        assert.equal(pulls(chat.pubsub), 0, 'the chat\'s server does not ask Google');
      });
      assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kq', 1)]]);
      assert.deepEqual(chat.sent, [], 'the chat\'s own waker sends nothing');
      assert.equal(storedCount(w.store, id), 1);
      assert.equal(pulls(chat.pubsub), 0, 'the chat\'s server does not ask Google');

      const inbox = await chat.from(CHAT_1, 'inbox', {});
      assert.ok(inbox.includes('the build is green'), inbox);
      assert.equal(noticeState(w.store, id), 'read');

      const answer = await chat.from(CHAT_1, 'send', { to: B_ADDRESS, body: 'thank you' });
      assert.match(answer, /published/, answer);
      // Beside the answers to the friends of the set-up, one notice.
      const notices = w.google.published.filter(({ message }) => message.attributes.k === 'notice' && message.attributes.to !== w.b.id);
      assert.deepEqual(notices.map((p) => p.client), ['child'], 'published by the child, once');
      assert.equal(chat.pubsub.publishes.length, 0);

      assert.equal(leaseHolder(w.store), holder, 'one holder all the time');
      assert.equal(child.mailroom.state, 'active');
      assert.equal(chat.server.mailroom.state, 'standby');

      // Reading ended the outstanding wake: the next notice wakes at once.
      await w.publish([{ n: 2, toBot: 'kq', wake: true }]);
      await w.clock.until(() => child.sent.length === 2, 'the wake after the read');
    });
    assert.equal(child.mailroom.state, 'active', 'the chat\'s close changes nothing for the child');
  });
});

test('the child stops while a chat is loaded: the chat\'s server takes the lease; what was woken is not woken again, what came in the gap is stored and woken once', T, async (t) => {
  await withWorld(t, async (w) => {
    const child = await w.child();
    await becomes(w.clock, child.mailroom, 'active', 'the child to take the lease');
    await w.withServers(async (open) => {
      // It tries for the lease only when told to, so that there is a gap.
      const chat = await open({ home: w.home, google: w.google, label: 'chat', mailroom: { ...STEADY, acquireEveryMs: 600_000 } });
      const [first] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
      await w.clock.until(() => child.sent.length > 0, 'the wake by the child');
      await w.clock.runDue();
      const childCalls = child.pubsub.calls.length;
      await child.stop();
      await w.clock.runDue();
      assert.equal(child.pubsub.calls.length, childCalls, 'stopped child makes no more calls to Google');
      assert.equal(leaseHolder(w.store), null, 'the gap: nobody holds the lease');
      const [second] = await w.publish([{ n: 2, toBot: 'ops', wake: true }]);
      chat.server.mailroom.kick();
      await w.clock.until(() => chat.sent.length > 0, 'the wake by the chat\'s server');
      clearWake(w.store, CHAT_1); // so that only the attempt keeps the first from a second wake
      await watch(w.clock, 200, () => {
        assert.equal(child.pubsub.calls.length, childCalls, 'stopped child stays silent');
        assert.equal(child.sent.length, 1);
        assert.equal(chat.sent.length, 1);
      });
      assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kq', 1)]]);
      assert.deepEqual(chat.sent, [[CHAT_2, wakeLine('ops', 1)]]);
      assert.deepEqual([first, second].map((id) => storedCount(w.store, id)), [1, 1]);
    });
  });
});

test('a chat holds the lease, the child stands by, the last chat closes: the child takes over; the notice of the gap is stored and woken once, one that was already woken is not woken again', T, async (t) => {
  await withWorld(t, async (w) => {
    let child;
    let first;
    let chatPubsub;
    let chatCalls;
    await w.withServers(async (open) => {
      const chat = await open({ home: w.home, google: w.google, label: 'chat' });
      chatPubsub = chat.pubsub;
      await becomes(w.clock, chat.server.mailroom, 'active', 'the chat\'s server to take the lease');
      child = await w.child({ mailroom: { ...STEADY, acquireEveryMs: 600_000 } });
      [first] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
      await w.clock.until(() => chat.sent.length > 0, 'the wake by the chat\'s server');
      child.mailroom.kick(); // a try for a lease that a live chat holds
      await watch(w.clock, 200, () => {
        assert.equal(child.mailroom.state, 'standby');
        assert.deepEqual(child.sent, []);
        assert.equal(pulls(child.pubsub), 0, 'on standby the child does not ask Google');
      });
      await w.clock.runDue();
      chatCalls = chat.pubsub.calls.length;
      await chat.close();
      await w.clock.runDue();
      assert.equal(chat.pubsub.calls.length, chatCalls, 'closed chat makes no more calls to Google');
      assert.deepEqual(chat.sent, [[CHAT_1, wakeLine('kq', 1)]]);
    });
    assert.equal(leaseHolder(w.store), null, 'the gap: nobody holds the lease');
    const [second] = await w.publish([{ n: 2, toBot: 'ops', wake: true }]);
    child.mailroom.kick();
    await becomes(w.clock, child.mailroom, 'active', 'the child to take over');
    await w.clock.until(() => child.sent.length > 0, 'the wake by the child');
    clearWake(w.store, CHAT_1); // so that only the attempt keeps the first from a second wake
    await watch(w.clock, 200, () => {
      assert.equal(child.sent.length, 1);
      assert.equal(chatPubsub.calls.length, chatCalls, 'closed chat stays silent');
    });
    assert.deepEqual(child.sent, [[CHAT_2, wakeLine('ops', 1)]]);
    assert.deepEqual([first, second].map((id) => storedCount(w.store, id)), [1, 1]);
    assert.equal(noticeState(w.store, first), 'unread', 'the first still waits for its chat');
    assert.equal(await w.sessionStart(CHAT_1), '{}');
    assert.equal(await w.sessionStart(CHAT_2), '{}');
  });
});

test('the chat\'s process died with the lease after its wake: the child takes over; the notice that came meanwhile is woken once, the one woken before is not', T, async (t) => {
  await withWorld(t, async (w) => {
    let first;
    await w.withServers(async (open) => {
      const chat = await open({ home: w.home, google: w.google, label: 'chat' });
      [first] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
      await w.clock.until(() => chat.sent.length > 0, 'the wake by the chat\'s server');
    });
    // A second chat's process: a real one on its own held clock that holds the lease and is killed.
    const dying = await holderProcess(w.s, w.ctx.file, 'a chat', { takeoverMs: 600_000, renewMs: 50, now: Date.now() });
    assert.equal((await dying.request('tryAcquire')).value, true, 'set-up: it holds the lease');
    const child = await w.child({ mailroom: { ...FAST, takeoverMs: 2000, renewMs: 100 } });
    const [second] = await w.publish([{ n: 2, toBot: 'ops', wake: true }]);
    for (let step = 0; step < 4; step += 1) {
      await dying.move(50);
      await watch(w.clock, 50, () => {
        assert.equal(leaseHolder(w.store), 'a chat', 'live holder keeps the lease');
        assert.deepEqual(child.sent, []);
      });
    }
    dying.kill('SIGKILL');
    await dying.exited;
    assert.equal(leaseHolder(w.store), 'a chat', 'set-up: the lease was not given back');
    await watch(w.clock, 2000, () => {
      assert.equal(leaseHolder(w.store), 'a chat', 'no takeover at or before takeoverMs');
      assert.deepEqual(child.sent, []);
    });
    await w.clock.until(() => child.sent.length > 0, 'the wake after the takeover', 500);
    clearWake(w.store, CHAT_1);
    await watch(w.clock, 200, () => {
      assert.equal(child.sent.length, 1);
    });
    assert.deepEqual(child.sent, [[CHAT_2, wakeLine('ops', 1)]]);
    assert.deepEqual([first, second].map((id) => storedCount(w.store, id)), [1, 1]);
  });
});

test('while the app is closed the child stores notices; the app opens and a chat\'s start tells of its notice first: no wake for that one, one for the other chat', T, async (t) => {
  await withWorld(t, async (w) => {
    let open = false;
    const child = await w.child({ ready: async () => open });
    await becomes(w.clock, child.mailroom, 'active', 'the child to take the lease');
    const ids = await w.publish([{ n: 1, toBot: 'kq', wake: true }, { n: 2, toBot: 'ops', wake: true }]);
    await w.stored(ids);
    assert.equal(JSON.parse(await w.sessionStart(CHAT_1)).additionalContext, 'heyfleet: 1 unread for kq', 'nothing was claimed while the app was closed');
    open = true;
    await w.clock.until(() => child.sent.length > 0, 'the wake of the other chat');
    await watch(w.clock, 200, () => {
      assert.equal(child.sent.length, 1);
    });
    assert.deepEqual(child.sent, [[CHAT_2, wakeLine('ops', 1)]]);
    assert.equal(await w.sessionStart(CHAT_2), '{}');
  });
});

test('a notice for information that the child stored wakes its chat, which is told once: no hint beside the wake when it starts', T, async (t) => {
  await withWorld(t, async (w) => {
    const child = await w.child();
    const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: false }]);
    await w.clock.until(() => child.sent.length > 0, 'the wake');
    assert.equal(await w.sessionStart(CHAT_1), '{}');
    assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kq', 1)]]);
    assert.equal(noticeState(w.store, id), 'unread');
  });
});

test('a wake for a notice for information that definitely failed: the chat is hinted once, when it starts', T, async (t) => {
  await withWorld(t, async (w) => {
    const refused = sendRecorder(false);
    await w.child({ send: refused.send });
    const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: false }]);
    await w.clock.until(() => refused.calls.length > 0 && holdOf(w.store, CHAT_1) === null, 'the failed wake to be given back');
    assert.equal(JSON.parse(await w.sessionStart(CHAT_1)).additionalContext, 'heyfleet: 1 unread for kq');
    assert.equal(await w.sessionStart(CHAT_1), '{}');
    assert.equal(refused.calls.length, 1, 'tried once');
    assert.equal(w.attempts(id, CHAT_1), 1);
  });
});
