// Tests that only the lease holder may wake a chat (carried over
// from the desktop notifier to the
// wake).
// Requirement:
//   wakeDue records inside lease.commit (generation checked in that write
//   transaction); a lost or never-held lease records nothing, queues nothing,
//   returns []; lease.check() again before each queue (false: not queued);
//   the server runs startWaker with its mailroom's lease ("the takeover tests
//   carry over with queue in place of notify").
// The fault these tests came from: a 900 ms fake pull, a
//   25 ms round, the lease transferred mid-pull, then a notice stored
//   under the new lease: the old process acted on it.
// Spec: docs/design.md normative rules under the wake table (delivery attempts
//   counted in the database), "Mailroom: one per identity".
// Chats hold an identity
//   (core setChat, as whoami leaves it) instead of a binding; attempts are
//   counted per (message, chat, channel).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { wakeDue } from '../../../plugins/codex/scripts/waker.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { attemptCount } from '../../../core/notices.js';
import { scratch, keepsLease } from '../../core/helpers/procs.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch, pullsOut } from '../../core/fixtures/held-watch.js';
import { APP_CODEX, FAST, FAST_LONG_LEASE, TOKENS, makeHome, codexStore, setIdentity, queueRecorder, unreadLine } from './helpers.js';

const NOW = T0 + 5 * MINUTE;

// Release and close a server's mailroom lease/store on failed shutdown before
// scratch removes the temp directory; clean closes are left untouched (2027-01-01).
function closeServerOnFailure(s, server, isClosedCleanly) {
  s.onCleanup(() => {
    if (isClosedCleanly()) return;
    try { server.mailroom?.lease?.release?.(); } catch {}
    try { server.mailroom?.lease?.store?.close?.(); } catch {}
  });
}

// Another connection to the store file, and a Lease on it that takes the lease
// from a live holder (takeoverMs 0) and keeps it fresh (renewMs 20).
function intruderOn(s, file) {
  const other = openStore(file);
  s.onCleanup(() => other.close());
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
  s.onCleanup(() => intruder.release());
  return { other, intruder };
}

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get().holder;

// A seeded store with chat-1 holding kq/home (core setChat, as
// whoami leaves it).
async function boundWorld(t) {
  const s = scratch(t, 'issue16-lease-');
  const clock = heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  await setIdentity(ctx.store, 'chat-1', 'kq');
  const [kq] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  return { s, clock, home, ctx, kq };
}

// ------------------------------------------------------------ wakeDue with a lease

test('wakeDue with a held lease queues the wake and counts the attempt', async (t) => {
  const w = await boundWorld(t);
  const q = queueRecorder(true);
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(q.calls.length, 1);
  assert.equal(attemptCount(w.ctx.store, { messageId: w.kq.id, chat: 'chat-1', channel: 'queue' }), 1);
});

test('wakeDue with a lease another process took over records nothing and queues nothing; the new holder can', async (t) => {
  const w = await boundWorld(t);
  const { other, intruder } = intruderOn(w.s, w.ctx.file);
  await w.clock.until(() => intruder.tryAcquire() === true, 'the intruder to take the lease', 500);
  assert.equal(holderOf(other), 'intruder', 'set-up: the lease moved');

  const old = queueRecorder(true);
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: old.queue, now: NOW }), []);
  assert.deepEqual(old.calls, [], 'the old holder queues nothing');
  assert.equal(attemptCount(w.ctx.store, { messageId: w.kq.id, chat: 'chat-1', channel: 'queue' }), 0, 'and counts no attempt');

  const next = queueRecorder(true);
  assert.deepEqual(await wakeDue(other, { lease: intruder, queue: next.queue, now: NOW }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(next.calls.length, 1);
});

test('wakeDue with a lease that was never taken records nothing and queues nothing', async (t) => {
  const w = await boundWorld(t);
  const idle = new Lease(w.ctx.store, { holder: 'idle' }); // not acquired: the seed lease holds it
  w.s.onCleanup(() => idle.release());
  const q = queueRecorder(true);
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: idle, queue: q.queue, now: NOW }), []);
  assert.deepEqual(q.calls, []);
  assert.equal(attemptCount(w.ctx.store, { messageId: w.kq.id, chat: 'chat-1', channel: 'queue' }), 0);
  // The contrast: the holder's lease wakes it.
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
});

test('wakeDue does not queue when the lease is lost between the commit and the queue call', async (t) => {
  const w = await boundWorld(t);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  // Move past the seed heartbeat so takeoverMs: 0 sees heartbeat < now.
  await w.clock.advance(1);
  // The real lease, except that right after its first commit returns,
  // another process takes the lease over; check() is the real one.
  let committed = false;
  const lease = new Proxy(w.ctx.lease, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          const result = target.commit(fn);
          if (!committed) {
            committed = true;
            assert.equal(intruder.tryAcquire(), true, 'set-up: taken over right after the commit');
          }
          return result;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const q = queueRecorder(true);
  await wakeDue(w.ctx.store, { lease, queue: q.queue, now: NOW });
  assert.equal(committed, true, 'the round went through lease.commit');
  assert.deepEqual(q.calls, [], 'check() is false before the queue call: not queued');
});

// ------------------------------------------------------------ the server, lease taken over mid-pull

// A Pub/Sub client whose pulls can be parked behind an explicit gate, so both
// mailroom loops stay mid-pull (and the mailroom stays 'active') until the
// test releases them (2027-01-01).
function gatedPulls(inner) {
  const held = [];
  const heldSubs = new Set();
  let hold = false;
  const client = Object.create(inner);
  client.pull = async (subscription, opts) => {
    if (hold) {
      const { promise, resolve } = Promise.withResolvers();
      held.push(resolve);
      heldSubs.add(subscription);
      await promise;
    }
    return inner.pull(subscription, opts);
  };
  return {
    client,
    arm() { hold = true; },
    isHolding: (sub) => heldSubs.has(sub),
    releaseAll() {
      hold = false;
      heldSubs.clear();
      while (held.length > 0) held.shift()();
    },
  };
}

test('a server whose lease was taken over while its pull is outstanding queues nothing and records nothing for a later notice', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'issue16-lease-');
  const clock = heldClock(t, NOW);
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  const inboxSub = `inbox-${b.id}`;
  const dirSub = `dir-${b.id}`;
  google.addSubscription(inboxSub);
  google.addSubscription(dirSub);
  const base = NOW - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  for (const [chat, bot] of [['chat-kq', 'kq'], ['chat-ops', 'ops']]) await setIdentity(ctx.store, chat, bot);
  await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + 1000 });
  ctx.lease.release(); // the server's mailroom can take the lease at once

  const inner = google.client('codex');
  const pulls = pullsOut(inner, 20);
  const slow = gatedPulls(inner);
  const q = queueRecorder(true);
  const logged = [];
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startCodexToolServer({
    home: b.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub: slow.client, tokens: TOKENS, certs,
    queue: q.queue, wakeEveryMs: 25, log: (...a) => logged.push(a), mailroom: FAST_LONG_LEASE,
  });
  let closedCleanly = false;
  closeServerOnFailure(s, server, () => closedCleanly);
  const { other, intruder } = intruderOn(s, ctx.file);
  let wakeBeforeStop = 0;
  let pullsBeforeStop = 0;
  try {
    assert.equal(server.on, true);
    await clock.finish(client.initialize(), 'initialize', 200);

    // The contrast: while it holds the lease, the server wakes kq's chat.
    await clock.until(() => server.mailroom.state === 'active', 'the mailroom to be active');
    await clock.until(() => q.calls.length >= 1, 'the wake of kq');
    assert.equal(q.calls[0][0], 'chat-kq');

    // Park both mailroom loops mid-pull, then take the lease over.
    slow.arm();
    await clock.until(() => slow.isHolding(inboxSub) && slow.isHolding(dirSub), 'both pulls to enter the gate', 500);
    await clock.advance(1);
    assert.equal(intruder.tryAcquire(), true, 'the intruder to take the lease');
    assert.equal(holderOf(other), 'intruder', 'the lease moved');
    assert.equal(server.mailroom.state, 'active', 'set-up: the old mailroom still reports active while its pull is outstanding');

    // A notice for ops, stored under the new lease while the old pulls are held.
    const [ops] = await ctx.seed([{ n: 2, toBot: 'ops', wake: true }], { now: Date.now(), seedLease: intruder });
    assert.equal(server.mailroom.state, 'active', 'set-up: stored inside the window');

    // Across 36 waker rounds (25 ms each) while pulls stay held, nothing is queued or attempted.
    await watch(clock, 900, (passed) => {
      assert.equal(server.mailroom.state, 'active', `still active while pull is held at ${passed} ms`);
      assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-kq'], `the old server never queued for ops at ${passed} ms`);
      assert.equal(attemptCount(other, { messageId: ops.id, chat: 'chat-ops', channel: 'queue' }), 0, `no queue attempt at ${passed} ms`);
    });

    // The window ends when the held pulls return and the mailroom goes to standby.
    slow.releaseAll();
    await clock.until(() => server.mailroom.state === 'standby', 'the old mailroom to go to standby');
    assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-kq'], 'the old server never queued for ops');
    assert.equal(attemptCount(other, { messageId: ops.id, chat: 'chat-ops', channel: 'queue' }), 0, 'and counted no queue attempt');

    // The new holder can still wake ops' chat.
    const next = queueRecorder(true);
    assert.deepEqual(await wakeDue(other, { lease: intruder, queue: next.queue }), [{ bot: 'ops', chat: 'chat-ops', ok: true }]);

    wakeBeforeStop = q.calls.length;
    pullsBeforeStop = inner.calls.length;
  } finally {
    slow.releaseAll();
    intruder.release();
    client.end();
    await clock.finish(server.closed, 'closed', Math.max(300, pulls() + 200));
    closedCleanly = true;
  }
  await clock.runDue();
  assert.equal(q.calls.length, wakeBeforeStop, 'no late wake immediately after close');
  assert.equal(inner.calls.length, pullsBeforeStop, 'no late pull immediately after close');
  await watch(clock, 50, (passed) => {
    assert.equal(q.calls.length, wakeBeforeStop, `no late wake ${passed} ms after close`);
    assert.equal(inner.calls.length, pullsBeforeStop, `no late pull ${passed} ms after close`);
  });
});

// No wake from a process that does not hold the lease. Once another
// process holds it, the server queues nothing; when the lease comes back, it
// wakes again. All timers run on heldClock (2027-01-01).
test('a Codex tool server wakes only while its mailroom holds the lease', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'issue16-lease-');
  const clock = heldClock(t, NOW);
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const pubsub = google.client('codex');
  const pulls = pullsOut(pubsub, 20);
  const base = NOW - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  for (const [chat, bot] of [['chat-kq', 'kq'], ['chat-ops', 'ops']]) await setIdentity(ctx.store, chat, bot);
  await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + 1000 });
  ctx.lease.release();

  const q = queueRecorder(true);
  const wakeEveryMs = 20;
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startCodexToolServer({
    home: b.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub, tokens: TOKENS, certs,
    queue: q.queue, wakeEveryMs, log: () => {}, mailroom: FAST,
  });
  let closedCleanly = false;
  closeServerOnFailure(s, server, () => closedCleanly);
  const { intruder } = intruderOn(s, ctx.file);
  let wakeBeforeStop = 0;
  let pullsBeforeStop = 0;
  try {
    await clock.finish(client.initialize(), 'initialize', 200);
    await clock.until(() => server.mailroom.state === 'active', 'the mailroom to be active');
    await clock.until(() => q.calls.length >= 1, 'the wake of kq');
    assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-kq']);

    // takeoverMs: 0 takes a heartbeat from before now, so until() advances by 1 ms when needed.
    await clock.until(() => intruder.tryAcquire() === true, 'the intruder to take the lease', 500);
    await clock.until(() => server.mailroom.state === 'standby', 'the mailroom to go to standby');
    await ctx.seed([{ n: 2, toBot: 'ops', wake: true }], { now: Date.now(), seedLease: intruder });
    // An absence: a round that queues nothing leaves no trace to wait on, so
    // let 30 rounds go by (twice takeoverMs). keepsLease moves the lease clock
    // in 10 ms steps with no real time; the waker's rounds run on the mock
    // setInterval during those ticks, and at each step the mailroom on standby
    // is kicked and tries for the lease once. A waker still running would
    // queue within one round (2027-01-01).
    await keepsLease(t, ctx.store, intruder, FAST.takeoverMs, { waiting: [server.mailroom] });
    assert.equal(server.mailroom.state, 'standby', 'still on standby during the wait');
    assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-kq'], 'no wake while another process holds the lease');

    // The lease comes back: ops is woken now, so it was due.
    intruder.release();
    await clock.until(() => server.mailroom.state === 'active', 'the mailroom to take the lease back');
    await clock.until(() => q.calls.length >= 2, 'the wake of ops after the lease came back');
    assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-kq', 'chat-ops']);
    assert.ok(q.calls[1][1].startsWith(unreadLine(1, 'ops')), q.calls[1][1]);

    wakeBeforeStop = q.calls.length;
    pullsBeforeStop = pubsub.calls.length;
  } finally {
    intruder.release();
    client.end();
    await clock.finish(server.closed, 'closed', Math.max(300, pulls() + 200));
    closedCleanly = true;
  }
  await clock.runDue();
  assert.equal(q.calls.length, wakeBeforeStop, 'no late wake immediately after close');
  assert.equal(pubsub.calls.length, pullsBeforeStop, 'no late pull immediately after close');
  await watch(clock, 50, (passed) => {
    assert.equal(q.calls.length, wakeBeforeStop, `no late wake ${passed} ms after close`);
    assert.equal(pubsub.calls.length, pullsBeforeStop, `no late pull ${passed} ms after close`);
  });
});
