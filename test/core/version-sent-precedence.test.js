// Sent-notice version snapshots, retry live vs snapshot behavior, rollback without
// resurrecting stale send-time versions, removal-mark priority even after re-add,
// read/end precedence in both arrival orders, and messages.sender_version retention.
// Spec: message-delivery "Every message shows the Heyfleet version of the other side".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as directory from '../../core/directory.js';
import * as friends from '../../core/friends.js';
import * as sent from '../../core/sent.js';
import { createPublisher } from '../../core/publisher.js';
import { receiveBatch } from '../../core/receive.js';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { runOutbox } from '../../core/outbox.js';
import { readInbox } from '../../core/notices.js';
import {
  A, B, C, NOW, SECOND, MINUTE, HOUR, DAY,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ADDRESS, SUBSCRIPTION,
  certs, hex, mid, req, codeRaw, selfOf,
  notice, setup, fakePubSub,
} from './helpers/messages.js';
import { befriendOn, cardKeys, clearOutbox, notices as outboxNotices } from './helpers/peers.js';
import { endFrom, jobFrom, opened, queueJob, messageRow, sentRowOf, outboxOf } from './helpers/ends.js';
import { freshId, readOf } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const ID_B = friends.idText(B.id);
const ID_C = friends.idText(C.id);
const ADDRESS_A = ADDRESS.get(A);

function keepCard(store, who, { now = NOW - HOUR, takes = 'long,jobs', version = '0.7.0', account } = {}) {
  const acc = account ?? (who === C ? ACCOUNT_C : ACCOUNT_B);
  const made = directory.makeCard({ identity: who, address: ADDRESS.get(who), account: acc, now, takes, version });
  const out = directory.storeCard(store, directory.readCard({ data: made.data, attributes: made.attributes }));
  assert.ok(out.outcome === 'stored' || out.outcome === 'duplicate', `card kept (${out.outcome})`);
}

function makeHarness(t, { prefix = 'version-sent-', friendsList = [B] } = {}) {
  const ctx = setup(t, { prefix });
  for (const who of friendsList) befriendOn(ctx.store, A, who, { card: false, now: NOW - DAY });
  assert.equal(setChat(ctx.store, { chat: 'chat-kq', bot: 'kq', now: NOW - DAY }).status, 'set');
  clearOutbox(ctx.store);

  const time = { now: NOW };
  const wire = [];
  const state = { failPublish: null, onPublish: null, waitCalls: 0 };
  const pubsub = {
    async publish(_topic, messages, opts) {
      opts?.guard?.();
      wire.push(...messages);
      await state.onPublish?.(messages);
      if (state.failPublish) throw state.failPublish;
      return messages.map((_, i) => `p-${wire.length}-${i}`);
    },
  };
  const handler = createPublisher({ lease: ctx.lease, identity: A, pubsub, account: ACCOUNT_A, clock: () => time.now, version: '0.7.0' });
  const drain = () => runOutbox(ctx.lease, handler);
  let drains = Promise.resolve();
  const kick = () => {
    drains = drains.then(() => drain());
  };
  const wait = async (requestId) => {
    state.waitCalls += 1;
    await drains;
    const row = ctx.store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(requestId);
    if (row?.status === 'done') return { status: 'done', result: JSON.parse(row.result ?? 'null') };
    return { status: 'timeout' };
  };
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    clock: () => time.now,
    kick,
    wait,
  });
  const deliver = (batch, now = time.now) =>
    receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now, certs });

  return { ...ctx, time, wire, state, handler, drain, tools, deliver };
}

// ------------------------------------------------------------ send snapshot, 501-char refusal, native end, fallback fyi

test('tools.send completes via injected wait driven by runOutbox drain completion without wall-clock deadlines', T, async (t) => {
  const h = makeHarness(t, { prefix: 'version-wait-no-clock-' });
  keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });

  // Jump wall-clock Date.now() forward past any default submitTimeoutMs during publish:
  // deterministic wait driven by drain completion must still succeed with published.
  const realDateNow = Date.now;
  let offset = 0;
  Date.now = () => realDateNow() + offset;
  t.after(() => { Date.now = realDateNow; });
  h.state.onPublish = async () => {
    offset += 60_000;
  };

  const out = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'deterministic wait' }, { chat: 'chat-kq' });
  assert.equal(h.state.waitCalls, 1, 'createTools used the injected deterministic wait');
  assert.equal(out.status, 'published', 'wall-clock jump did not cause a timeout');
});

test('tools.send records toVersion and toVersionState in outbox.payload for known, unknown, and unseen friends without putting them on the wire', T, async (t) => {
  const h = makeHarness(t, { prefix: 'version-send-snap-', friendsList: [B, C] });
  // B: known 0.7.0; C: unseen (no card or message yet).
  keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });

  const s1 = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'hello known' }, { chat: 'chat-kq' });
  assert.equal(s1.status, 'published');
  const row1 = outboxNotices(h.store).at(-1);
  assert.equal(row1.payload.toVersion, '0.7.0');
  assert.equal(row1.payload.toVersionState, 'known');
  assert.deepEqual(sent.sentVersion(h.store, { messageId: s1.messageId, payload: row1.payload }), {
    state: 'known', version: '0.7.0', source: 'send',
  });
  // Verify toVersion/toVersionState do not leak onto the wire.
  const onWire = opened(h.wire.at(-1), B);
  assert.equal(Object.hasOwn(onWire.message.payload, 'toVersion'), false);
  assert.equal(Object.hasOwn(onWire.message.payload, 'toVersionState'), false);

  // B gets a newer versionless card -> unknown.
  keepCard(h.store, B, { now: NOW - MINUTE, version: null });
  const s2 = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'hello unknown' }, { chat: 'chat-kq' });
  assert.equal(s2.status, 'published');
  const row2 = outboxNotices(h.store).at(-1);
  assert.equal(row2.payload.toVersion ?? null, null);
  assert.equal(row2.payload.toVersionState, 'unknown');
  assert.deepEqual(sent.sentVersion(h.store, { messageId: s2.messageId, payload: row2.payload }), {
    state: 'unknown', version: null, source: 'send',
  });

  // C has no versioned card or verified message (pinned keys came from a 0.6.0-style card with cards.version NULL).
  const cardC = directory.readCard(directory.makeCard({ identity: C, address: ADDRESS.get(C), account: ACCOUNT_C, now: NOW - HOUR, version: null }));
  h.store.db.prepare('INSERT INTO cards (id, created, expires, data, takes) VALUES (?, ?, ?, ?, ?)')
    .run(cardC.id, cardC.created, cardC.expires, cardC.data, `${cardC.messageId} long,jobs`);
  const s3 = await h.tools.send({ to: `${ADDRESS.get(C)}/kq-c`, body: 'hello unseen' }, { chat: 'chat-kq' });
  assert.equal(s3.status, 'published');
  const row3 = outboxNotices(h.store).at(-1);
  assert.equal(row3.payload.toVersion ?? null, null);
  assert.equal(row3.payload.toVersionState, 'unseen');
  assert.deepEqual(sent.sentVersion(h.store, { messageId: s3.messageId, payload: row3.payload }), {
    state: 'unseen', version: null, source: 'send',
  });
});

test('501-char refusal queues nothing; native end queues kind=end and keeps job sender_version; fallback fyi records reply_to receiver snapshot', T, async (t) => {
  const h = makeHarness(t, { prefix: 'version-send-paths-', friendsList: [B, C] });
  // B does not take long or jobs; C takes long and jobs and runs 0.7.5.
  keepCard(h.store, B, { now: NOW - HOUR, takes: null, version: '0.6.1' });
  keepCard(h.store, C, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.5' });

  // 1. 501-char refusal queues nothing in outbox or sent.
  const beforeOutbox = h.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n;
  const beforeSent = h.store.db.prepare('SELECT count(*) AS n FROM sent').get().n;
  const refused = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'a'.repeat(501) }, { chat: 'chat-kq' });
  assert.equal(refused.status, 'not-sent');
  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n, beforeOutbox, 'nothing queued');
  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM sent').get().n, beforeSent, 'nothing in sent');

  // 2. Native end for a job from C (takes jobs): queues kind='end', not a notice, and preserves messages.sender_version.
  const jobC = jobFrom({ from: C, to: A, created: NOW - MINUTE, replyTo: `${ADDRESS.get(C)}/kq-c/home` });
  jobC.pulled.attributes.heyfleet = '0.7.5';
  assert.equal((await h.deliver([jobC.pulled], NOW)).results[0].result, 'stored');
  readInbox(h.store, { chat: 'chat-kq', now: NOW });
  clearOutbox(h.store);

  const endedC = await h.tools.send({ ends: jobC.idHex, outcome: 'done', body: 'all good' }, { chat: 'chat-kq' });
  assert.equal(endedC.status, 'ended');
  assert.equal(outboxOf(h.store, 'end').length, 1, 'queued native end');
  assert.equal(outboxNotices(h.store).filter((r) => r.status === 'pending').length, 0, 'no notice queued');
  assert.equal(messageRow(h.store, jobC.idHex).sender_version, '0.7.5', 'received job sender_version preserved');

  // 3. Fallback fyi notice for a job from B (takes no jobs) whose reply_to is C: records C's version snapshot.
  const jobB = jobFrom({ from: B, to: A, created: NOW - SECOND, replyTo: `${ADDRESS.get(C)}/kq-c/home` });
  jobB.pulled.attributes.heyfleet = '0.6.1';
  assert.equal((await h.deliver([jobB.pulled], NOW)).results[0].result, 'stored');
  readInbox(h.store, { chat: 'chat-kq', now: NOW });
  clearOutbox(h.store);

  const endedB = await h.tools.send({ ends: jobB.idHex, outcome: 'done', body: 'done for B' }, { chat: 'chat-kq' });
  assert.equal(endedB.status, 'published');
  const fallbackRow = outboxNotices(h.store).at(-1);
  assert.equal(fallbackRow.payload.to, hex(C.id), 'sent to reply_to destination C');
  assert.equal(fallbackRow.payload.toVersion, '0.7.5', 'snapshot matches actual reply_to friend C');
  assert.equal(fallbackRow.payload.toVersionState, 'known');
});

// ------------------------------------------------------------ retry: uninterrupted update & rollback

test('uninterrupted friendship retry keeps original outbox at-send snapshot while effectiveSentReceiverVersion reports updated live version', T, async (t) => {
  const h = makeHarness(t, { prefix: 'version-retry-live-' });
  keepCard(h.store, B, { now: NOW - HOUR, version: '0.6.1' });

  // Simulate uncertain outcome on initial send so retry queues a second outbox row with the same messageId.
  h.state.failPublish = Object.assign(new Error('HTTP 503'), { status: 503 });
  const initial = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'check this' }, { chat: 'chat-kq' });
  assert.equal(initial.status, 'unknown');
  const firstPayload = outboxNotices(h.store)[0].payload;
  assert.equal(firstPayload.toVersion, '0.6.1');
  assert.equal(firstPayload.toVersionState, 'known');

  // Friend updates to 0.7.0 while friendship continues uninterrupted.
  keepCard(h.store, B, { now: NOW + MINUTE, version: '0.7.0' });
  h.time.now = NOW + 2 * MINUTE;
  h.state.failPublish = null;

  const retried = await h.tools.send({ retry: initial.messageId }, { chat: 'chat-kq' });
  assert.equal(retried.status, 'published');

  // Original snapshot stays 0.6.1; effective live version is 0.7.0.
  const latestPayload = outboxNotices(h.store).at(-1).payload;
  assert.equal(latestPayload.toVersion, '0.6.1', 'retry does not overwrite send-time snapshot');
  assert.deepEqual(sent.sentVersion(h.store, { messageId: initial.messageId, payload: latestPayload }), {
    state: 'known', version: '0.6.1', source: 'send',
  });
  assert.deepEqual(sent.effectiveSentReceiverVersion(h.store, { messageId: initial.messageId, payload: latestPayload }), {
    live: true, state: 'known', version: '0.7.0', source: 'live',
  });
});

test('rollback before retry: newer versionless card or verified message clears live peerVersion to unknown without resurrecting send-time version', T, async (t) => {
  const h = makeHarness(t, { prefix: 'version-retry-rollback-' });
  keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });

  h.state.failPublish = Object.assign(new Error('HTTP 503'), { status: 503 });
  const initial = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'first try' }, { chat: 'chat-kq' });
  assert.equal(initial.status, 'unknown');
  const payload = outboxNotices(h.store)[0].payload;
  assert.equal(payload.toVersion, '0.7.0');

  // Receiver rolls back to 0.6.0 and sends a newer verified message with no heyfleet attribute.
  const rollbackMsg = notice({ n: 61, from: B, created: NOW + MINUTE, expires: NOW + DAY });
  assert.equal(Object.hasOwn(rollbackMsg.pulled.attributes, 'heyfleet'), false);
  assert.equal((await h.deliver([rollbackMsg.pulled], NOW + MINUTE)).results[0].result, 'stored');
  assert.deepEqual(friends.peerVersion(h.store, ID_B), { state: 'unknown', version: null });

  h.time.now = NOW + 2 * MINUTE;
  h.state.failPublish = null;
  const retried = await h.tools.send({ retry: initial.messageId }, { chat: 'chat-kq' });
  assert.equal(retried.status, 'published');

  // Effective live version is unknown (never resurrects 0.7.0); historical send snapshot still keeps 0.7.0.
  assert.deepEqual(sent.effectiveSentReceiverVersion(h.store, { messageId: initial.messageId, payload }), {
    live: true, state: 'unknown', version: null, source: 'live',
  });
  assert.deepEqual(sent.sentVersion(h.store, { messageId: initial.messageId, payload }), {
    state: 'known', version: '0.7.0', source: 'send',
  });
});

// ------------------------------------------------------------ removal mark priority (even after re-add)

test('pre-removal waiting notice keeps historical at-send version (live: false) and stays refused even after same identity is re-added with live 0.7.1', T, async (t) => {
  const h = makeHarness(t, { prefix: 'version-removal-mark-' });
  keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });

  // Queue a notice while B is 0.7.0; fails with 403 (not-sent, still waiting, no publication or report).
  h.state.failPublish = Object.assign(new Error('HTTP 403'), { status: 403 });
  const pre = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'before removal' }, { chat: 'chat-kq' });
  assert.equal(pre.status, 'not-sent');
  assert.equal(sent.noticeReceiverRemoved(h.store, pre.messageId), false);

  // Remove B (marks pre-removal notice receiverRemoved = 1).
  h.time.now = NOW + MINUTE;
  friends.removeFriend(h.store, { peerId: B.id, now: h.time.now });
  assert.equal(sent.noticeReceiverRemoved(h.store, pre.messageId), true);
  const prePayloadWhileRemoved = outboxNotices(h.store).find((r) => r.payload.messageId === pre.messageId).payload;
  assert.deepEqual(sent.effectiveSentReceiverVersion(h.store, { messageId: pre.messageId, payload: prePayloadWhileRemoved }), {
    live: false, state: 'known', version: '0.7.0', source: 'send',
  }, 'removed friend uses historical at-send version');

  // Re-add and confirm B again with a newer live version 0.7.1.
  h.time.now = NOW + 2 * MINUTE;
  keepCard(h.store, B, { now: h.time.now, version: '0.7.1' });
  friends.addFriend(h.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: h.time.now });
  assert.equal(
    friends.receiveHello(h.store, {
      self: selfOf(A),
      message: {
        kind: 'hello', from: B.id, to: A.id, id: mid(71),
        created: h.time.now, expires: h.time.now + DAY,
        payload: { request: req(71), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
      },
      now: h.time.now,
      senderVersion: '0.7.1',
    }).outcome,
    'friend',
  );
  clearOutbox(h.store);
  assert.deepEqual(friends.peerVersion(h.store, ID_B), { state: 'known', version: '0.7.1' });

  // Retry of pre-removal notice stays refused as before, and effectiveSentReceiverVersion returns historical 0.7.0 (NOT live 0.7.1).
  h.state.failPublish = null;
  const retryPre = await h.tools.send({ retry: pre.messageId }, { chat: 'chat-kq' });
  assert.equal(retryPre.status, 'not-sent', 'pre-removal notice stays refused');
  const prePayload = outboxNotices(h.store).find((r) => r.payload.messageId === pre.messageId).payload;
  assert.deepEqual(sent.effectiveSentReceiverVersion(h.store, { messageId: pre.messageId, payload: prePayload }), {
    live: false, state: 'known', version: '0.7.0', source: 'send',
  });

  // New unmarked notice to the reconfirmed friend succeeds and uses live 0.7.1.
  const fresh = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'after re-add' }, { chat: 'chat-kq' });
  assert.equal(fresh.status, 'published');
  assert.equal(sent.noticeReceiverRemoved(h.store, fresh.messageId), false);
  const freshPayload = outboxNotices(h.store).find((r) => r.payload.messageId === fresh.messageId).payload;
  assert.deepEqual(sent.effectiveSentReceiverVersion(h.store, { messageId: fresh.messageId, payload: freshPayload }), {
    live: true, state: 'known', version: '0.7.1', source: 'live',
  });
});

test('pre-removal notices that already had a recorded read or end preserve their read/end precedence under live: false even after re-add', T, async (t) => {
  const h = makeHarness(t, { prefix: 'version-removal-read-end-' });
  keepCard(h.store, B, { now: NOW - HOUR, version: '0.6.1' });

  const jobWithRead = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'job 1', job: true }, { chat: 'chat-kq' });
  const jobWithEnd = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'job 2', job: true }, { chat: 'chat-kq' });
  assert.equal(jobWithRead.status, 'published');
  assert.equal(jobWithEnd.status, 'published');

  // Record a read on job 1, and both a read and an end on job 2 BEFORE removal.
  const r1 = readOf(jobWithRead.messageId, {
    from: B, created: NOW + SECOND, attrs: { heyfleet: '0.7.0' }, sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
  });
  const r2 = readOf(jobWithEnd.messageId, {
    from: B, created: NOW + SECOND, attrs: { heyfleet: '0.7.0' }, sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
  });
  const e2 = endFrom(jobWithEnd.messageId, {
    from: B, to: A, created: NOW + 2 * SECOND, outcome: 'done', result: 'ok', attrs: { heyfleet: '0.7.2' },
  });
  await h.deliver([r1.pulled, r2.pulled, e2.pulled], NOW + 2 * SECOND);

  // Remove B and re-add B with 0.8.0.
  friends.removeFriend(h.store, { peerId: B.id, now: NOW + MINUTE });
  keepCard(h.store, B, { now: NOW + 2 * MINUTE, version: '0.8.0' });
  befriendOn(h.store, A, B, { card: false, now: NOW + 2 * MINUTE });

  const p1 = outboxNotices(h.store).find((r) => r.payload.messageId === jobWithRead.messageId).payload;
  const p2 = outboxNotices(h.store).find((r) => r.payload.messageId === jobWithEnd.messageId).payload;

  assert.deepEqual(sent.effectiveSentReceiverVersion(h.store, { messageId: jobWithRead.messageId, payload: p1 }), {
    live: false, state: 'known', version: '0.7.0', source: 'read',
  });
  assert.deepEqual(sent.effectiveSentReceiverVersion(h.store, { messageId: jobWithEnd.messageId, payload: p2 }), {
    live: false, state: 'known', version: '0.7.2', source: 'end',
  });
  // Arriving end row's sender_version also stays intact after removal.
  assert.equal(messageRow(h.store, `end-${jobWithEnd.messageId}`).sender_version, '0.7.2');
});

// ------------------------------------------------------------ read / end precedence in both arrival orders

for (const order of ['read-then-end', 'end-then-read']) {
  test(`sentVersion precedence (${order}): end (valid or empty) > read (valid or empty) > at send > unrecorded`, T, async (t) => {
    const h = makeHarness(t, { prefix: `version-prec-${order}-` });
    keepCard(h.store, B, { now: NOW - HOUR, version: '0.6.1' });

    const cases = [
      // [label, readAttr, endAttr, expected]
      ['valid read + valid end', '0.7.0', '0.7.1', { state: 'known', version: '0.7.1', source: 'end' }],
      ['valid read + versionless end', '0.7.0', null, { state: 'unknown', version: null, source: 'end' }],
      ['versionless read + valid end', null, '0.7.2', { state: 'known', version: '0.7.2', source: 'end' }],
      ['versionless read + versionless end', null, null, { state: 'unknown', version: null, source: 'end' }],
    ];

    for (const [label, readAttr, endAttr, expected] of cases) {
      const s = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: `job ${label}`, job: true }, { chat: 'chat-kq' });
      assert.equal(s.status, 'published', label);
      const payload = outboxNotices(h.store).at(-1).payload;

      const rMsg = readOf(s.messageId, {
        from: B,
        created: NOW + SECOND,
        attrs: readAttr === null ? {} : { heyfleet: readAttr },
        sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
      });
      const eMsg = endFrom(s.messageId, {
        from: B,
        to: A,
        created: NOW + 2 * SECOND,
        outcome: 'done',
        result: 'ok',
        attrs: endAttr === null ? {} : { heyfleet: endAttr },
      });

      const batch = order === 'read-then-end' ? [rMsg.pulled, eMsg.pulled] : [eMsg.pulled, rMsg.pulled];
      for (const item of batch) {
        const res = await h.deliver([item], NOW + 3 * SECOND);
        assert.equal(res.results[0].result, 'applied', `${label} (${order})`);
      }

      assert.deepEqual(sent.sentVersion(h.store, { messageId: s.messageId, payload }), expected, `${label} (${order})`);
      const sRow = sentRowOf(h.store, s.messageId);
      assert.equal(sRow.read_version, readAttr ?? '', `${label}: read_version`);
      assert.equal(sRow.end_version, endAttr ?? '', `${label}: end_version`);
    }
  });
}

test('sentVersion: read (valid or empty) wins over at-send, and legacy outbox rows without toVersionState report unrecorded', (t) => {
  const ctx = setup(t, { prefix: 'version-prec-read-legacy-' });
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });

  // 1. Legacy outbox payload without toVersionState -> unrecorded.
  const legacyJob = queueJob(ctx.store, { self: A, to: B, created: NOW - MINUTE });
  assert.deepEqual(sent.sentVersion(ctx.store, { messageId: legacyJob.messageId, payload: legacyJob.payload }), {
    state: 'unrecorded', version: null, source: 'unrecorded',
  });

  // 2. Read without valid version wins over at-send known 0.6.1.
  const job2 = queueJob(ctx.store, { self: A, to: B, created: NOW });
  const snapPayload = { ...job2.payload, toVersion: '0.6.1', toVersionState: 'known' };
  assert.deepEqual(sent.sentVersion(ctx.store, { messageId: job2.messageId, payload: snapPayload }), {
    state: 'known', version: '0.6.1', source: 'send',
  });
  assert.equal(sent.noteRead(ctx.store, { from: ID_B, messageId: job2.messageId, at: NOW + SECOND, version: '' }), true);
  assert.deepEqual(sent.sentVersion(ctx.store, { messageId: job2.messageId, payload: snapPayload }), {
    state: 'unknown', version: null, source: 'read',
  });

  // 3. Read with valid version wins over at-send known 0.6.1, and later noteEnd with valid version wins over read.
  const job3 = queueJob(ctx.store, { self: A, to: B, created: NOW + SECOND });
  const snap3 = { ...job3.payload, toVersion: '0.6.1', toVersionState: 'known' };
  assert.equal(sent.noteRead(ctx.store, { from: ID_B, messageId: job3.messageId, at: NOW + 2 * SECOND, version: '0.7.0' }), true);
  assert.deepEqual(sent.sentVersion(ctx.store, { messageId: job3.messageId, payload: snap3 }), {
    state: 'known', version: '0.7.0', source: 'read',
  });
  const ended = sent.noteEnd(ctx.store, {
    from: ID_B, messageId: job3.messageId, at: NOW + 3 * SECOND,
    outcome: 'done', start: 'press', startAt: NOW + 2 * SECOND, result: 'ok', version: '0.7.3',
  });
  assert.ok(ended !== null);
  assert.deepEqual(sent.sentVersion(ctx.store, { messageId: job3.messageId, payload: snap3 }), {
    state: 'known', version: '0.7.3', source: 'end',
  });
});
