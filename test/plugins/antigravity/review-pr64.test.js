// Tests of the Antigravity plugin's outbox drain, lease checks and wake outcomes.
//
// Requirements:
//   - docs/design.md "Mailroom: one per identity, where it runs"
//
// Covered:
//   - Tool server single-row drain (`core/outbox.js` runOutboxRequest,
//        `plugins/antigravity/scripts/server.js`) and call-deadline lease release.
//   - Waker pins lease generation across `await checkChat` and
//        `await sendMessage` (`plugins/antigravity/sidecars/mailroom/waker.js`).
//   - Waker treats signal termination without confirmed exit as `'unknown'`
//        while keeping definite failure releases (`waker.js`).
//   - `conversationChecker` rejects HTTP 200 without recognizable
//        conversation state (`waker.js`).
//
// Time (2027-01-01): no real time decides a result here. Date, setTimeout,
// setInterval and performance.now are on a clock that only the test moves
// (fixtures/held-clock.js), held before any lease, store or server exists, so
// the call deadline of the tool server passes on it. A child has no deadline
// (timeout 0). What must not happen is checked after each millisecond of a span
// of that clock. The only real time left is the safety limit of each test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { enqueue, DEFER, inCommit } from '../../../core/outbox.js';
import { attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { open } from '../../../core/seal.js';
import { decodeSigned } from '../../../core/wire.js';
import { scratch } from '../../core/helpers/procs.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch } from '../../core/fixtures/held-watch.js';
import {
  B, T0, MINUTE, HOUR, ADDRESS, certs, hex, mid, req, codeRaw,
} from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  APP_LS, TOKENS,
  loadServer, loadWaker, loadPreToolUse, loadPreInvocation,
  makeHome, antigravityStore, antigravityStoreFor, setIdentity,
  lazyToolInput, preInvocationInput, hintEnvelope, unreadLine,
  sendRecorder,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const T = { timeout: 30_000 };
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };
const FAKE_EXE = '/Applications/Antigravity.app/Contents/Resources/bin/antigravity';

const loadOutbox = () => import('../../../core/outbox.js');

function unframe(buffer) {
  const parts = [];
  let at = 0;
  while (at < buffer.length) {
    const length = buffer.readUInt32BE(at);
    at += 4;
    parts.push(buffer.subarray(at, at + length));
    at += length;
  }
  return parts;
}

function openPublished(receiver, { data, attributes }) {
  const parts = unframe(open(receiver.xwingSeed, attributes, data));
  return decodeSigned(parts[0]);
}

function outboxRow(store, requestId) {
  const row = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(requestId);
  if (!row) return null;
  return { status: row.status, result: row.result == null ? null : JSON.parse(row.result) };
}

function leaseRow(store) {
  return store.db.prepare('SELECT holder, generation, heartbeat FROM lease WHERE one = 1').get();
}

// A conversationChecker gives each request AbortSignal.timeout, a timer of
// Node's own that the held clock does not reach and that would stay after the
// test: here it gets a signal that never aborts. The stand-in for fetch answers
// at once and reads no signal.
function noRequestDeadline(t) {
  t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
}

// The close of a test's tool server. Gives the close that the test runs on its
// way through: it ends the server's input and waits for its close, which needs
// no time, as the server pulls nothing, and that is asserted. After a failed
// assertion the cleanup closes it instead (2027-01-01): a call may still wait on
// the clock then, so the cleanup moves the clock until the server has closed,
// and says nothing that would take the place of that assertion.
function closing(s, clock, client, server) {
  const end = () => {
    client.end();
    return server.closed;
  };
  s.onCleanup(() => clock.finish(end(), 'tool server closed at the end').catch(() => {}));
  return async () => {
    const closed = end();
    await clock.runDue();
    await clock.finish(closed, 'tool server closed', 0);
  };
}

function wakeWorld(t) {
  const s = scratch(t, 'pr64-wake-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const ctx = antigravityStore(s, home);
  const take = (chat, name, chatName = 'home') => setIdentity(ctx.store, chat, name, chatName);
  return { s, home, ctx, take };
}

function transferLease(otherStore, lease2) {
  const before = leaseRow(otherStore).generation;
  otherStore.db.prepare('UPDATE lease SET heartbeat = 0 WHERE one = 1').run();
  assert.equal(lease2.tryAcquire(), true, 'set-up: second lease takes over');
  assert.ok(lease2.generation > before, 'set-up: generation incremented on takeover');
}

function transferAndRetake(otherStore, lease2, lease1) {
  const genBefore = lease1.generation;
  transferLease(otherStore, lease2);
  assert.equal(lease1.check(), false, 'set-up: original lease observes loss');
  lease2.release();
  assert.equal(lease1.tryAcquire(), true, 'set-up: original lease retakes under newer generation');
  assert.ok(lease1.generation > genBefore + 1, `set-up: generation advanced (${lease1.generation} > ${genBefore + 1})`);
}

// ============================================================ core/outbox.js runOutboxRequest

test('runOutboxRequest drains only the matching requestId and leaves older and newer pending rows untouched', T, async (t) => {
  const outbox = await loadOutbox();
  assert.equal(typeof outbox.runOutboxRequest, 'function', 'core/outbox.js must export runOutboxRequest');
  const { runOutboxRequest } = outbox;

  const s = scratch(t, 'pr64-r1-req-');
  const clock = heldClock(t, NOW);
  const store = openStore(path.join(s.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'H', takeoverMs: 5000, renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true);

  const olderHello = enqueue(store, { kind: 'hello', payload: { n: 1 } });
  await clock.advance(5);
  const targetNotice = enqueue(store, { kind: 'notice', payload: { n: 2 } });
  await clock.advance(5);
  const newerNotice = enqueue(store, { kind: 'notice', payload: { n: 3 } });

  const seen = [];
  const count = await runOutboxRequest(lease, targetNotice, async (row) => {
    seen.push(row);
    return { status: 'published', n: row.payload.n };
  });
  assert.equal(count, 1, 'drains exactly the one matching row');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].requestId, targetNotice);
  assert.equal(seen[0].kind, 'notice');
  assert.deepEqual(seen[0].payload, { n: 2 });
  assert.equal(typeof seen[0].created, 'number');

  assert.deepEqual(outboxRow(store, targetNotice), { status: 'done', result: { status: 'published', n: 2 } });
  assert.deepEqual(outboxRow(store, olderHello), { status: 'pending', result: null }, 'older hello row stays pending');
  assert.deepEqual(outboxRow(store, newerNotice), { status: 'pending', result: null }, 'newer notice row stays pending');

  // Calling again on an already-done or unknown requestId does nothing.
  let extraCalls = 0;
  assert.equal(await runOutboxRequest(lease, targetNotice, async () => { extraCalls += 1; return 'x'; }), 0);
  assert.equal(await runOutboxRequest(lease, '0123456789abcdef0123456789abcdef', async () => { extraCalls += 1; return 'x'; }), 0);
  assert.equal(extraCalls, 0);
});

test('runOutboxRequest handles DEFER, inCommit (pending vs cancelled), and refuses commit after lease loss or retake', T, async (t) => {
  const outbox = await loadOutbox();
  assert.equal(typeof outbox.runOutboxRequest, 'function', 'core/outbox.js must export runOutboxRequest');
  const { runOutboxRequest } = outbox;

  const s = scratch(t, 'pr64-r1-req-edge-');
  heldClock(t, NOW);
  const file = path.join(s.dir, 'store.db');
  const storeA = openStore(file);
  const storeB = openStore(file);
  s.onCleanup(() => storeA.close());
  s.onCleanup(() => storeB.close());

  const leaseA = new Lease(storeA, { holder: 'A', takeoverMs: 60_000, renewMs: 60_000 });
  const leaseB = new Lease(storeB, { holder: 'B', takeoverMs: 60_000, renewMs: 60_000 });
  s.onCleanup(() => leaseA.release());
  s.onCleanup(() => leaseB.release());
  assert.equal(leaseA.tryAcquire(), true);

  const unrelated = enqueue(storeA, { kind: 'hello', payload: { keep: true } });
  const target = enqueue(storeA, { kind: 'add', payload: { n: 1 } });

  // 1) DEFER leaves the target row pending and returns 0.
  assert.equal(await runOutboxRequest(leaseA, target, async () => DEFER), 0);
  assert.deepEqual(outboxRow(storeA, target), { status: 'pending', result: null });
  assert.deepEqual(outboxRow(storeA, unrelated), { status: 'pending', result: null });

  // 2) inCommit runs fn inside the pinned transaction while the row is pending.
  const observed = [];
  const doneCount = await runOutboxRequest(leaseA, target, async () =>
    inCommit((st) => {
      observed.push({ inTx: st.db.isTransaction, status: outboxRow(st, target).status });
      st.setState('r1-incommit', 'written');
      return { status: 'added' };
    }),
  );
  assert.equal(doneCount, 1);
  assert.deepEqual(observed, [{ inTx: true, status: 'pending' }]);
  assert.deepEqual(outboxRow(storeA, target), { status: 'done', result: { status: 'added' } });
  assert.equal(storeA.getState('r1-incommit'), 'written');
  assert.deepEqual(outboxRow(storeA, unrelated), { status: 'pending', result: null });

  // 3) inCommit skips fn if row was cancelled before commit.
  const cancelledId = enqueue(storeA, { kind: 'add', payload: { n: 2 } });
  let cancelFnRan = 0;
  await runOutboxRequest(leaseA, cancelledId, async () => {
    storeA.db.prepare(`UPDATE outbox SET status = 'done', result = ? WHERE request_id = ?`).run(
      JSON.stringify({ status: 'cancelled' }),
      cancelledId,
    );
    return inCommit((st) => {
      cancelFnRan += 1;
      st.setState('r1-cancelled', 'bad');
      return { status: 'added' };
    });
  });
  assert.equal(cancelFnRan, 0);
  assert.equal(storeA.getState('r1-cancelled'), null);
  assert.deepEqual(outboxRow(storeA, cancelledId), { status: 'done', result: { status: 'cancelled' } });

  // 4) Lease lost and even retaken by the same Lease object under a new generation refuses commit.
  const retakeId = enqueue(storeA, { kind: 'notice', payload: { n: 3 } });
  let retakeFnRan = 0;
  await assert.rejects(
    runOutboxRequest(leaseA, retakeId, async () => {
      transferAndRetake(storeB, leaseB, leaseA);
      return inCommit((st) => {
        retakeFnRan += 1;
        st.setState('r1-retake', 'bad');
        return { status: 'stale' };
      });
    }),
    (e) => e.code === 'HEYFLEET_LEASE_LOST',
  );
  assert.equal(retakeFnRan, 0);
  assert.equal(storeA.getState('r1-retake'), null);
  assert.deepEqual(outboxRow(storeA, retakeId), { status: 'pending', result: null });
  assert.deepEqual(outboxRow(storeA, unrelated), { status: 'pending', result: null });
});

// ============================================================ tool server single-row drain & call-deadline lease release

test('Antigravity tool server send drains only its own notice, leaves unrelated pending rows pending, and releases lease immediately', T, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const { ticketFor } = await loadPreToolUse();

  const s = scratch(t, 'pr64-r1-single-');
  const clock = heldClock(t, NOW);
  const now = Date.now();
  const agy = makeHome(s, 'home-agy', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const ctx = antigravityStoreFor(s, agy, { base: now });
  // Sidecar is down: release seed lease and clear setup outbox rows so our seeded rows are exact.
  ctx.lease.release();
  ctx.store.db.prepare('DELETE FROM outbox').run();
  setIdentity(ctx.store, 'conv-kq', 'kq');

  // Seed unrelated older pending rows: one `hello` and one older `notice`.
  const olderHelloId = enqueue(ctx.store, {
    kind: 'hello',
    payload: {
      to: hex(B.id),
      request: hex(req(0x11)),
      senderCode: hex(codeRaw(agy.identity)),
      receiverCode: hex(codeRaw(B)),
    },
  });
  await clock.advance(5);
  const olderNoticeId = enqueue(ctx.store, {
    kind: 'notice',
    payload: {
      messageId: hex(mid(0x55)),
      to: hex(B.id),
      fromBot: 'kq',
      toBot: 'alpha',
      toChat: '',
      replyTo: `${agy.address}/kq/home`,
      wake: false,
      body: 'unrelated older pending notice',
      created: now - 5000,
      expires: now + HOUR,
    },
  });

  const google = fakeGoogle({ emptyWaitMs: 20 });
  const toolPubSub = google.client('agy-tool-server');
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startAntigravityToolServer({
    home: agy.home,
    env: {},
    parentExecutable: APP_LS,
    input,
    output,
    pubsub: toolPubSub,
    tokens: TOKENS,
    certs,
    submitTimeoutMs: 5000,
    pollMs: 20,
    takeoverMs: 45_000,
    renewMs: 15_000,
    leaseRetryMs: 20,
  });
  const close = closing(s, clock, client, server);
  await clock.finish(client.initialize(), 'initialize', 0);
  const args = { to: `${ADDRESS.get(B)}/alpha`, body: 'caller own notice' };
  const decision = JSON.parse(
    ticketFor({ input: lazyToolInput({ conversationId: 'conv-kq', toolName: 'send', args }), env: {}, home: agy.home }),
  );
  // Published at once, the send answers at its next look, one pollMs later.
  const res = await clock.finish(client.call('send', decision.overwrite.Arguments), 'send to answer', 20);
  const text = res.content.map((c) => c.text).join('');
  assert.equal(res.isError, false, text);
  assert.ok(text.startsWith('published; '), text);

  // Immediately after send returns: lease is released (holder null, heartbeat 0).
  const lease = leaseRow(ctx.store);
  assert.equal(lease.holder, null, 'lease.holder is null immediately after send returns');
  assert.equal(lease.heartbeat, 0, 'lease.heartbeat is 0 immediately after send returns');

  // Fake Google received exactly 1 publish, and it is ONLY the caller's own notice.
  assert.equal(toolPubSub.publishes.length, 1, `expected 1 publish, got ${toolPubSub.publishes.length}`);
  assert.equal(toolPubSub.publishes[0].messages.length, 1);
  const published = openPublished(B, toolPubSub.publishes[0].messages[0]);
  assert.equal(published.kind, 'notice');
  assert.equal(published.payload.body, 'caller own notice');

  // Both unrelated pending rows remain untouched in outbox.
  assert.deepEqual(outboxRow(ctx.store, olderHelloId), { status: 'pending', result: null }, 'unrelated hello row stays pending');
  assert.deepEqual(outboxRow(ctx.store, olderNoticeId), { status: 'pending', result: null }, 'unrelated older notice row stays pending');
  await close();
});

test('Antigravity tool server releases lease by submitTimeoutMs on slow publish, returns outcome unknown promptly, and late publish writes nothing', T, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const { ticketFor } = await loadPreToolUse();

  const s = scratch(t, 'pr64-r1-slow-');
  const clock = heldClock(t, NOW);
  const now = Date.now();
  const agy = makeHome(s, 'home-agy', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const ctx = antigravityStoreFor(s, agy, { base: now });
  ctx.lease.release();
  ctx.store.db.prepare('DELETE FROM outbox').run();
  setIdentity(ctx.store, 'conv-kq', 'kq');

  // Only the test lets the publish go on, after the call has answered: a send
  // that waits for it does not answer in time, and that is an assertion.
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });

  const publishCalls = [];
  let lateReturns = 0;
  const slowPubSub = {
    async publish(topic, messages, opts = {}) {
      opts?.guard?.();
      publishCalls.push({ topic, messages });
      await slowGate;
      lateReturns += 1;
      return messages.map((_, i) => `slow-pubsub-${i}`);
    },
    async pull() {
      throw new Error('tool server must not pull');
    },
    async acknowledge() {
      throw new Error('tool server must not acknowledge');
    },
  };

  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startAntigravityToolServer({
    home: agy.home,
    env: {},
    parentExecutable: APP_LS,
    input,
    output,
    pubsub: slowPubSub,
    tokens: TOKENS,
    certs,
    submitTimeoutMs: 250,
    pollMs: 20,
    takeoverMs: 45_000,
    renewMs: 15_000,
    leaseRetryMs: 20,
  });
  const close = closing(s, clock, client, server);
  // Registered after the close, so it runs before it: the close waits for a
  // publish that is still held.
  s.onCleanup(() => releaseSlow());

  const otherStore = openStore(ctx.file);
  s.onCleanup(() => otherStore.close());
  const sidecarLease = new Lease(otherStore, { holder: 'restarted-sidecar', takeoverMs: 45_000, renewMs: 60_000 });
  s.onCleanup(() => sidecarLease.release());

  await clock.finish(client.initialize(), 'initialize', 0);
  const args = { to: `${ADDRESS.get(B)}/alpha`, body: 'slow publish notice' };
  const decision = JSON.parse(
    ticketFor({ input: lazyToolInput({ conversationId: 'conv-kq', toolName: 'send', args }), env: {}, home: agy.home }),
  );

  const startedAt = Date.now();
  let answered = false;
  const sending = client.call('send', decision.overwrite.Arguments);
  sending.then(() => { answered = true; }, () => { answered = true; });
  await clock.until(() => publishCalls.length === 1, 'the publish attempt to start', 0);

  // 1) Returns "outcome unknown" at the 250 ms call deadline: it waits until
  //    then, and no longer.
  await watch(clock, startedAt + 250 - 1 - Date.now(), () => {
    assert.equal(answered, false, 'the send waits until submitTimeoutMs');
  });
  const res = await clock.finish(sending, 'send to answer by submitTimeoutMs (250 ms)', 1);
  const elapsed = Date.now() - startedAt;
  const text = res.content.map((c) => c.text).join('');
  assert.ok(elapsed <= 250, `send must return by submitTimeoutMs (250 ms), took ${elapsed} ms`);
  assert.match(text, /outcome unknown/i, `expected "outcome unknown", got: ${text}`);
  assert.equal(publishCalls.length, 1, 'publish attempt was started');
  assert.equal(lateReturns, 0, 'set-up: the publish is still unresolved');

  // 2) Immediately after send returns (while slow publish is still unresolved), lease is already released.
  const lease = leaseRow(ctx.store);
  assert.equal(lease.holder, null, 'lease.holder must be null at call deadline');
  assert.equal(lease.heartbeat, 0, 'lease.heartbeat must be 0 at call deadline');

  // A restarted sidecar can take the lease immediately without waiting for takeoverMs.
  assert.equal(sidecarLease.tryAcquire(), true, 'restarted sidecar can acquire lease immediately');

  // The outbox row is still pending.
  const rows = ctx.store.db.prepare('SELECT request_id, status, result FROM outbox').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'pending', 'outbox row stays pending at call deadline');
  assert.equal(rows[0].result, null);

  // 3) When the slow publish eventually resolves after lease release/takeover, the old drain writes nothing.
  const auditBeforeLateResolve = ctx.store.auditLog().length;
  releaseSlow();
  await clock.runDue();
  assert.equal(lateReturns, 1, 'set-up: the late publish has resolved');
  await watch(clock, 120, () => {
    assert.deepEqual(outboxRow(ctx.store, rows[0].request_id), { status: 'pending', result: null }, 'late publish writes nothing to outbox');
    assert.equal(ctx.store.auditLog().length, auditBeforeLateResolve, 'late publish writes no extra audit row');
    assert.equal(sidecarLease.check(), true, 'sidecar lease remains intact');
  });
  await close();
});

// ============================================================ Waker pins lease generation across lookup and send

test('takeover during await sendMessage prevents old holder from deleting claim or causing a double hint (contrast: no takeover releases)', T, async (t) => {
  const { wakeDue } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();

  // Case A: another Lease takes over while sendMessage is pending, then sendMessage returns false.
  await t.test('takeover held by another lease during sendMessage', async (st) => {
    const w = wakeWorld(st);
    w.take('conv-1', 'kq');
    const [m1] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);

    const otherStore = openStore(w.ctx.file);
    w.s.onCleanup(() => otherStore.close());
    const lease2 = new Lease(otherStore, { holder: 'sidecar-2', takeoverMs: 45_000, renewMs: 60_000 });
    w.s.onCleanup(() => lease2.release());

    let callbackDone = false;
    const sendMessage = async () => {
      assert.equal(
        w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced WHERE message_id = ? AND chat_id = ?').get(m1.id, 'conv-1').n,
        1,
        'set-up: claim exists before takeover',
      );
      transferLease(otherStore, lease2);
      callbackDone = true;
      return false;
    };

    await wakeDue(w.ctx.store, {
      lease: w.ctx.lease,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage,
      now: NOW,
      log: () => {},
    });

    assert.equal(callbackDone, true, 'set-up: sendMessage takeover completed without throwing');

    assert.equal(
      w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced WHERE message_id = ? AND chat_id = ?').get(m1.id, 'conv-1').n,
      1,
      'old holder must NOT delete claim after takeover',
    );
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
      '{}',
      'PreInvocation at invocationNum 0 must NOT double-hint',
    );
  });

  // Case B: lease is taken over, released, and retaken by the SAME Lease object under a newer generation during sendMessage.
  await t.test('takeover and retake under newer generation during sendMessage', async (st) => {
    const w = wakeWorld(st);
    w.take('conv-1', 'kq');
    const [m1] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);

    const otherStore = openStore(w.ctx.file);
    w.s.onCleanup(() => otherStore.close());
    const lease2 = new Lease(otherStore, { holder: 'sidecar-2', takeoverMs: 45_000, renewMs: 60_000 });
    w.s.onCleanup(() => lease2.release());

    let callbackDone = false;
    const sendMessage = async () => {
      transferAndRetake(otherStore, lease2, w.ctx.lease);
      callbackDone = true;
      return false;
    };

    await wakeDue(w.ctx.store, {
      lease: w.ctx.lease,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage,
      now: NOW,
      log: () => {},
    });

    assert.equal(callbackDone, true, 'set-up: sendMessage retake completed without throwing');

    assert.equal(
      w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced WHERE message_id = ? AND chat_id = ?').get(m1.id, 'conv-1').n,
      1,
      'pinned generation check must refuse claim deletion even if same Lease retook under newer generation',
    );
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
      '{}',
    );
  });

  // Contrast: with NO takeover, a definite false from sendMessage releases the claim and PreInvocation hints at next turn.
  await t.test('contrast: no takeover and sendMessage returns false releases claim', async (st) => {
    const w = wakeWorld(st);
    w.take('conv-1', 'kq');
    const [m1] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);

    await wakeDue(w.ctx.store, {
      lease: w.ctx.lease,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage: async () => false,
      now: NOW,
      log: () => {},
    });

    assert.equal(
      w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced WHERE message_id = ? AND chat_id = ?').get(m1.id, 'conv-1').n,
      0,
      'claim is released when no takeover happened',
    );
    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 })),
      hintEnvelope(unreadLine(1, 'kq')),
    );
  });
});

test('takeover during await checkChat (open, gone, error — held or retaken) commits no attempts, no claims, and no sendMessage', T, async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();

  const checkOutcomes = [
    ['open', { status: 'open', runState: 'IDLE' }],
    ['gone', { status: 'gone' }],
    ['error', { status: 'error', reason: 'HTTP 500' }],
  ];

  for (const [label, outcome] of checkOutcomes) {
    for (const retake of [false, true]) {
      await t.test(`checkChat=${label}, retake=${retake}`, async (st) => {
        const w = wakeWorld(st);
        w.take('conv-1', 'kq');
        const [m1] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);

        const otherStore = openStore(w.ctx.file);
        w.s.onCleanup(() => otherStore.close());
        const lease2 = new Lease(otherStore, { holder: 'sidecar-2', takeoverMs: 45_000, renewMs: 60_000 });
        w.s.onCleanup(() => lease2.release());

        const send = sendRecorder(true);
        let callbackDone = false;
        const checkChat = async () => {
          if (retake) transferAndRetake(otherStore, lease2, w.ctx.lease);
          else transferLease(otherStore, lease2);
          callbackDone = true;
          return outcome;
        };

        const res = await wakeDue(w.ctx.store, {
          lease: w.ctx.lease,
          checkChat,
          sendMessage: send.sendMessage,
          now: NOW,
          log: () => {},
        });

        assert.equal(callbackDone, true, 'set-up: checkChat takeover completed without throwing');

        assert.deepEqual(res, [], 'old holder returns no wake results after lease loss');
        assert.deepEqual(send.calls, [], 'sendMessage must NOT be called after takeover during checkChat');
        assert.equal(
          attemptCount(w.ctx.store, { messageId: m1.id, chat: 'conv-1', channel: CHANNEL }),
          0,
          'old holder must NOT record an attempt after takeover during checkChat',
        );
        assert.equal(
          w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n,
          0,
          'old holder must NOT insert into announced after takeover during checkChat',
        );
      });
    }
  }
});

// ============================================================ Signal termination without confirmed exit is 'unknown'

test('real child stopped by SIGTERM (code: null, signal: SIGTERM, killed: false) returns "unknown" and keeps claim; exit 1 and ENOENT still return false and release claim', posixOnly, async (t) => {
  const { agentapiSender, wakeDue } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();

  // No deadline on the real children (timeout 0): each one ends at once.
  const makeScript = (dir, name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(file, 0o755);
    return file;
  };

  // 1) Real child terminated by SIGTERM without timeout (killed: false) -> 'unknown', claim kept in wakeDue.
  await t.test('real child killed by SIGTERM (killed: false) -> unknown and claim stays', async (st) => {
    const w = wakeWorld(st);
    w.take('conv-1', 'kq');
    const [m1] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'SIGTERM-SECRET-BODY' }]);

    const sigtermExe = makeScript(w.s.dir, 'sigterm-exe', 'kill -TERM $$');
    const sender = agentapiSender({ exe: sigtermExe, timeoutMs: 0 });
    assert.equal(await sender('conv-1', 'direct check'), 'unknown', 'SIGTERM without timeout must return "unknown"');

    const res = await wakeDue(w.ctx.store, {
      lease: w.ctx.lease,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage: sender,
      now: NOW,
      log: () => {},
    });
    assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: false, unknown: true }]);
    assert.equal(
      w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced WHERE message_id = ? AND chat_id = ?').get(m1.id, 'conv-1').n,
      1,
      'claim must stay in announced on SIGTERM',
    );
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
      '{}',
      'PreInvocation at invocationNum 0 must NOT double-hint',
    );
    assert.deepEqual(
      readAll(w.ctx.store, { chat: 'conv-1', now: NOW + 200 }).map((x) => x.messageId),
      [m1.id],
      'notice stays unread for inbox',
    );
  });

  // 2) Contrast: definite non-zero exit (code 1) returns false and releases fresh claim.
  await t.test('contrast: real child exiting with code 1 returns false and releases claim', async (st) => {
    const w = wakeWorld(st);
    w.take('conv-1', 'kq');
    const [m1] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);

    const exit1Exe = makeScript(w.s.dir, 'exit1-exe', 'exit 1');
    const sender = agentapiSender({ exe: exit1Exe, timeoutMs: 0 });
    assert.equal(await sender('conv-1', 'direct check'), false, 'exit 1 must return false');

    const res = await wakeDue(w.ctx.store, {
      lease: w.ctx.lease,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage: sender,
      now: NOW,
      log: () => {},
    });
    assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: false }]);
    assert.equal(
      w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced WHERE message_id = ? AND chat_id = ?').get(m1.id, 'conv-1').n,
      0,
      'claim must be released on definite non-zero exit',
    );
    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 })),
      hintEnvelope(unreadLine(1, 'kq')),
    );
  });

  // 3) Contrast: missing binary (ENOENT spawn failure) returns false and releases fresh claim.
  await t.test('contrast: missing binary (ENOENT) returns false and releases claim', async (st) => {
    const w = wakeWorld(st);
    w.take('conv-1', 'kq');
    const [m1] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);

    const missingExe = path.join(w.s.dir, 'does-not-exist-agentapi');
    const sender = agentapiSender({ exe: missingExe, timeoutMs: 0 });
    assert.equal(await sender('conv-1', 'direct check'), false, 'ENOENT must return false');

    const res = await wakeDue(w.ctx.store, {
      lease: w.ctx.lease,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage: sender,
      now: NOW,
      log: () => {},
    });
    assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: false }]);
    assert.equal(
      w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced WHERE message_id = ? AND chat_id = ?').get(m1.id, 'conv-1').n,
      0,
      'claim must be released on ENOENT spawn failure',
    );
    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 })),
      hintEnvelope(unreadLine(1, 'kq')),
    );
  });
});

test('agentapiSender stand-in run returning/rejecting signal with null exit code returns "unknown"', T, async () => {
  const { agentapiSender } = await loadWaker();
  const err = (props) => Object.assign(new Error('signal termination'), props);

  const rejectSigkill = async () => { throw err({ code: null, signal: 'SIGKILL', killed: false }); };
  assert.equal(await agentapiSender({ exe: FAKE_EXE, run: rejectSigkill })('conv-1', 'm'), 'unknown', 'rejected with SIGKILL, killed: false');

  const resolveSigterm = async () => ({ stdout: '', stderr: '', code: null, signal: 'SIGTERM' });
  assert.equal(await agentapiSender({ exe: FAKE_EXE, run: resolveSigterm })('conv-1', 'm'), 'unknown', 'resolved with code: null, signal: SIGTERM');

  // Contrast: non-zero exit with null signal is still definite failure (false).
  const rejectExit3 = async () => { throw err({ code: 3, signal: null, killed: false }); };
  assert.equal(await agentapiSender({ exe: FAKE_EXE, run: rejectExit3 })('conv-1', 'm'), false);
});

// ============================================================ conversationChecker rejects HTTP 200 without recognizable state

test('conversationChecker rejects HTTP 200 without recognizable conversation state as error, while valid open states stay open', T, async (t) => {
  const { conversationChecker } = await loadWaker();
  noRequestDeadline(t);

  const unrecognizable = [
    {},
    null,
    [],
    { state: {} },
    { state: { runState: '' } },
    { conversation: {} },
    { conversation: { state: {} } },
    { ok: true },
  ];

  for (const payload of unrecognizable) {
    const check = conversationChecker({
      lsAddress: '127.0.0.1:4321',
      csrfToken: 'tok',
      fetch: async () => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    });
    const res = await check('conv-1');
    assert.equal(res.status, 'error', `expected error for HTTP 200 ${JSON.stringify(payload)}, got ${JSON.stringify(res)}`);
  }

  // Contrast: recognizable open conversation states still return 'open'.
  for (const [payload, expectedRunState] of [
    [{ state: { runState: 'IDLE' } }, 'IDLE'],
    [{ conversation: { state: { runState: 'RUNNING' } } }, 'RUNNING'],
  ]) {
    const check = conversationChecker({
      lsAddress: '127.0.0.1:4321',
      csrfToken: 'tok',
      fetch: async () => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    });
    const res = await check('conv-1');
    assert.equal(res.status, 'open', `expected open for ${JSON.stringify(payload)}, got ${JSON.stringify(res)}`);
    assert.equal(res.runState, expectedRunState);
  }
});

test('wakeDue with conversationChecker returning HTTP 200 {} skips sendMessage, records attempt, leaves announced unclaimed, and PreInvocation hints', T, async (t) => {
  const { conversationChecker, wakeDue, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = wakeWorld(t);
  noRequestDeadline(t);
  w.take('conv-1', 'kq');
  const [m1] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'EMPTY-200-BODY' }]);

  let fetchCalls = 0;
  const checkChat = conversationChecker({
    lsAddress: '127.0.0.1:4321',
    csrfToken: 'tok',
    fetch: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const send = sendRecorder(true);
  const logged = [];

  const res1 = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  });
  assert.deepEqual(res1, [{ name: 'kq', chat: 'conv-1', ok: false }]);
  assert.deepEqual(send.calls, [], 'sendMessage must NOT be called on HTTP 200 {}');
  assert.equal(attemptCount(w.ctx.store, { messageId: m1.id, chat: 'conv-1', channel: CHANNEL }), 1, 'attempt recorded');
  assert.equal(w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n, 0, 'announced must NOT be claimed');
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].join(' ').includes('EMPTY-200-BODY'));

  // Does not spin on next round.
  const res2 = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat,
    sendMessage: send.sendMessage,
    now: NOW + 1000,
    log: () => {},
  });
  assert.deepEqual(res2, []);
  assert.equal(fetchCalls, 1, 'did not spin calling GetConversation again');

  // PreInvocation at invocationNum 0 still delivers the next-turn hint.
  assert.deepEqual(
    JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 2000 })),
    hintEnvelope(unreadLine(1, 'kq')),
  );
});
