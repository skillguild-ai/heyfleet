// `log` summary and detail display of sender and receiver Heyfleet versions on
// both sides, read/end precedence in both arrival orders (with and without
// versions), zero leakage of rejected attributes, and retention after friend
// removal.
// Spec: message-delivery "Every message shows the Heyfleet version of the other side".
// Zero real timers: fixed timestamps and injected clock/wait only.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as directory from '../../core/directory.js';
import * as friends from '../../core/friends.js';
import { createPublisher } from '../../core/publisher.js';
import { receiveBatch } from '../../core/receive.js';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { runOutbox } from '../../core/outbox.js';
import { readInbox } from '../../core/notices.js';
import { readRecord, formatEntryLine, formatEntryDetail, formatRecord } from '../../core/log.js';
import {
  A, B, C, NOW, SECOND, MINUTE, HOUR, DAY,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ADDRESS, SUBSCRIPTION,
  certs, mid, req, codeRaw, selfOf,
  notice, setup, fakePubSub,
} from './helpers/messages.js';
import { befriendOn, clearOutbox } from './helpers/peers.js';
import { endFrom, jobFrom, queueJob } from './helpers/ends.js';
import { readOf } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const ADDRESS_A = ADDRESS.get(A);

function keepCard(store, who, { now = NOW - HOUR, takes = 'long,jobs', version = '0.7.0', account } = {}) {
  const acc = account ?? (who === C ? ACCOUNT_C : ACCOUNT_B);
  const made = directory.makeCard({ identity: who, address: ADDRESS.get(who), account: acc, now, takes, version });
  const out = directory.storeCard(store, directory.readCard({ data: made.data, attributes: made.attributes }));
  assert.ok(out.outcome === 'stored' || out.outcome === 'duplicate', `card kept (${out.outcome})`);
}

function makeLogHarness(t, { prefix = 'ver-log-', friendsList = [B] } = {}) {
  const ctx = setup(t, { prefix });
  for (const who of friendsList) befriendOn(ctx.store, A, who, { card: false, now: NOW - DAY });
  assert.equal(setChat(ctx.store, { chat: 'chat-kq', bot: 'kq', now: NOW - DAY }).status, 'set');
  clearOutbox(ctx.store);

  const time = { now: NOW };
  const pubsub = {
    async publish(_topic, messages, opts) {
      opts?.guard?.();
      return messages.map((_, i) => `p-${i}`);
    },
  };
  const handler = createPublisher({ lease: ctx.lease, identity: A, pubsub, account: ACCOUNT_A, clock: () => time.now, version: '0.7.0' });
  let drains = Promise.resolve();
  const kick = () => {
    drains = drains.then(() => runOutbox(ctx.lease, handler));
  };
  const wait = async (requestId) => {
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

  return { ...ctx, time, tools, deliver };
}

function summaryLineFor(logText, id) {
  const line = logText.split('\n').find((l) => l.includes(`  ${id}  `));
  assert.ok(line, `expected summary line for ${id} in:\n${logText}`);
  return line;
}

// ------------------------------------------------------------ received entries

test('log summary and detail on received entries (message, fyi, job, native-ended job) show known, absent/malformed (no leakage), and legacy unrecorded sender versions', T, async (t) => {
  const h = makeLogHarness(t, { prefix: 'ver-log-recv-', friendsList: [B, C] });
  keepCard(h.store, B, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });
  keepCard(h.store, C, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });

  const plainKnown = notice({
    n: 0x10, from: B, wake: true, body: 'received plain known', created: NOW - 10 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  plainKnown.pulled.attributes.heyfleet = '0.7.0';

  const fyiAbsent = notice({
    n: 0x11, from: B, wake: false, body: 'received fyi absent', created: NOW - 9 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });

  const plainMalformed = notice({
    n: 0x12, from: B, wake: true, body: 'received malformed', created: NOW - 8 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  plainMalformed.pulled.attributes.heyfleet = '1.2.3-verified';

  const jobEnded = jobFrom({
    from: B, to: A, id: mid(0x13), body: 'received job ended natively', created: NOW - 7 * SECOND, expires: NOW + DAY,
  });
  jobEnded.pulled.attributes.heyfleet = '0.7.4-beta.2';

  const legacyNotice = notice({
    n: 0x14, from: B, wake: true, body: 'received legacy null', created: NOW - 6 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });

  await h.deliver([plainKnown.pulled, fyiAbsent.pulled, plainMalformed.pulled, jobEnded.pulled, legacyNotice.pulled], NOW);
  h.store.db.prepare('UPDATE messages SET sender_version = NULL WHERE message_id = ?').run(legacyNotice.idHex);

  // Read and natively end jobEnded: updates received job record, preserves sender_version, creates no sent-notice entry.
  readInbox(h.store, { chat: 'chat-kq', id: jobEnded.idHex, now: NOW });
  clearOutbox(h.store);
  const ended = await h.tools.send({ ends: jobEnded.idHex, outcome: 'done', body: 'native end result' }, { chat: 'chat-kq' });
  assert.equal(ended.status, 'ended');

  const summary = await h.tools.log({});
  assert.equal(summary.status, 'ok');
  assert.equal(summary.entries.filter((e) => e.direction === 'sent').length, 0, 'native end creates no sent-notice log entry');

  const cases = [
    [plainKnown.idHex, 'sender Heyfleet 0.7.0 (unverified)', 'sender version: Heyfleet 0.7.0 (unverified)'],
    [fyiAbsent.idHex, 'sender: no valid version received', 'sender version: no valid version received'],
    [plainMalformed.idHex, 'sender: no valid version received', 'sender version: no valid version received'],
    [jobEnded.idHex, 'sender Heyfleet 0.7.4-beta.2 (unverified)', 'sender version: Heyfleet 0.7.4-beta.2 (unverified)'],
    [legacyNotice.idHex, 'sender version not recorded', 'sender version: not recorded'],
  ];

  for (const [id, wantSummary, wantDetail] of cases) {
    const line = summaryLineFor(summary.text, id);
    assert.ok(line.includes(wantSummary), `summary for ${id} expected "${wantSummary}" in:\n${line}`);
    const detail = await h.tools.log({ id });
    assert.equal(detail.status, 'ok');
    assert.ok(detail.text.split('\n').includes(wantDetail), `detail for ${id} expected line "${wantDetail}" in:\n${detail.text}`);
  }

  // Zero leakage of rejected malformed attribute in both summary and detail.
  assert.ok(!summary.text.includes('1.2.3-verified'), `malformed attr leaked in log summary:\n${summary.text}`);
  const malformedDetail = await h.tools.log({ id: plainMalformed.idHex });
  assert.ok(!malformedDetail.text.includes('1.2.3-verified'), `malformed attr leaked in log detail:\n${malformedDetail.text}`);

  // Also verify direct core/log.js functions agree with tools.log.
  const record = readRecord(h.store, { address: ADDRESS_A, now: NOW });
  const formatted = formatRecord(record);
  assert.equal(formatted, summary.text);
  const jobEntry = record.entries.find((e) => e.id === jobEnded.idHex);
  assert.ok(formatEntryLine(jobEntry).includes('sender Heyfleet 0.7.4-beta.2 (unverified)'));
  assert.ok(formatEntryDetail(jobEntry).split('\n').includes('sender version: Heyfleet 0.7.4-beta.2 (unverified)'));
});

// ------------------------------------------------------------ sent entries: precedence in both arrival orders + all states

for (const order of ['read-then-end', 'end-then-read']) {
  test(`log sent entries (${order}): end > read > at send > not recorded, with and without versions`, T, async (t) => {
    const h = makeLogHarness(t, { prefix: `ver-log-prec-${order}-` });
    keepCard(h.store, B, { now: NOW - HOUR, takes: 'long,jobs', version: '0.6.1' });

    const cases = [
      // [label, readAttr, endAttr, wantSummary, wantDetail]
      [
        'read 0.7.0 + end 0.7.1', '0.7.0', '0.7.1',
        'receiver Heyfleet 0.7.1 (unverified, from job end)',
        'receiver version: Heyfleet 0.7.1 (unverified, from job end)',
      ],
      [
        'read 0.7.0 + versionless end', '0.7.0', null,
        'receiver: no valid version received (from job end)',
        'receiver version: no valid version received (from job end)',
      ],
      [
        'versionless read + end 0.7.2', null, '0.7.2',
        'receiver Heyfleet 0.7.2 (unverified, from job end)',
        'receiver version: Heyfleet 0.7.2 (unverified, from job end)',
      ],
      [
        'versionless read + versionless end', null, null,
        'receiver: no valid version received (from job end)',
        'receiver version: no valid version received (from job end)',
      ],
    ];

    for (const [label, readAttr, endAttr, wantSummary, wantDetail] of cases) {
      const s = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: `job ${label}`, job: true }, { chat: 'chat-kq' });
      assert.equal(s.status, 'published', label);

      const rMsg = readOf(s.messageId, {
        from: B, created: NOW + SECOND,
        attrs: readAttr === null ? {} : { heyfleet: readAttr },
        sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
      });
      const eMsg = endFrom(s.messageId, {
        from: B, to: A, created: NOW + 2 * SECOND, outcome: 'done', result: 'ok',
        attrs: endAttr === null ? {} : { heyfleet: endAttr },
      });

      const batch = order === 'read-then-end' ? [rMsg.pulled, eMsg.pulled] : [eMsg.pulled, rMsg.pulled];
      for (const item of batch) {
        assert.equal((await h.deliver([item], NOW + 3 * SECOND)).results[0].result, 'applied');
      }

      const summary = await h.tools.log({});
      const line = summaryLineFor(summary.text, s.messageId);
      assert.ok(line.includes(wantSummary), `${label} (${order}) summary:\n${line}`);
      const detail = await h.tools.log({ id: s.messageId });
      assert.ok(detail.text.split('\n').includes(wantDetail), `${label} (${order}) detail:\n${detail.text}`);
    }
  });
}

test('log sent entries show exact labels for read-only (known and unknown), at-send (known, unknown, unseen), and legacy unrecorded', T, async (t) => {
  const h = makeLogHarness(t, { prefix: 'ver-log-sent-states-', friendsList: [B, C] });
  keepCard(h.store, B, { now: NOW - HOUR, takes: 'long,jobs', version: '0.6.1' });

  // 1. at send: known (0.6.1).
  const sendKnown = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'at send known' }, { chat: 'chat-kq' });

  // 2. read report: known (0.7.0) overrides at-send 0.6.1.
  const readKnown = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'read known' }, { chat: 'chat-kq' });
  const r1 = readOf(readKnown.messageId, {
    from: B, created: NOW + SECOND, attrs: { heyfleet: '0.7.0' }, sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
  });
  await h.deliver([r1.pulled], NOW + SECOND);

  // 3. read report: unknown ('') overrides at-send 0.6.1 (does not resurrect 0.6.1).
  const readUnknown = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'read unknown' }, { chat: 'chat-kq' });
  const r2 = readOf(readUnknown.messageId, {
    from: B, created: NOW + 2 * SECOND, attrs: {}, sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
  });
  await h.deliver([r2.pulled], NOW + 2 * SECOND);

  // 4. at send: unknown (newer versionless card for B).
  keepCard(h.store, B, { now: NOW + 3 * SECOND, takes: 'long,jobs', version: null });
  const sendUnknown = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'at send unknown' }, { chat: 'chat-kq' });

  // 5. at send: unseen (C has legacy card with cards.version NULL and no messages).
  const cardC = directory.readCard(directory.makeCard({ identity: C, address: ADDRESS.get(C), account: ACCOUNT_C, now: NOW - HOUR, takes: 'long,jobs', version: null }));
  h.store.db.prepare('INSERT INTO cards (id, created, expires, data, takes) VALUES (?, ?, ?, ?, ?)')
    .run(cardC.id, cardC.created, cardC.expires, cardC.data, `${cardC.messageId} long,jobs`);
  const sendUnseen = await h.tools.send({ to: `${ADDRESS.get(C)}/kq-c`, body: 'at send unseen' }, { chat: 'chat-kq' });

  // 6. legacy outbox row without toVersionState -> unrecorded.
  const legacy = queueJob(h.store, { self: A, to: B, created: NOW - MINUTE });

  const summary = await h.tools.log({});
  const cases = [
    [sendKnown.messageId, 'receiver Heyfleet 0.6.1 (unverified, at send)', 'receiver version: Heyfleet 0.6.1 (unverified, at send)'],
    [readKnown.messageId, 'receiver Heyfleet 0.7.0 (unverified, from read report)', 'receiver version: Heyfleet 0.7.0 (unverified, from read report)'],
    [readUnknown.messageId, 'receiver: no valid version received (from read report)', 'receiver version: no valid version received (from read report)'],
    [sendUnknown.messageId, 'receiver: no valid version received (at send)', 'receiver version: no valid version received (at send)'],
    [sendUnseen.messageId, 'receiver: no observation recorded (at send)', 'receiver version: no observation recorded (at send)'],
    [legacy.messageId, 'receiver version not recorded', 'receiver version: not recorded'],
  ];

  for (const [id, wantSummary, wantDetail] of cases) {
    const line = summaryLineFor(summary.text, id);
    assert.ok(line.includes(wantSummary), `summary for ${id} expected "${wantSummary}" in:\n${line}`);
    const detail = await h.tools.log({ id });
    assert.ok(detail.text.split('\n').includes(wantDetail), `detail for ${id} expected "${wantDetail}" in:\n${detail.text}`);
  }
});

// ------------------------------------------------------------ retention after friend removal

test('log retains recorded sender and receiver versions on both received and sent entries after removeFriend (and even after re-add with a new version)', T, async (t) => {
  const h = makeLogHarness(t, { prefix: 'ver-log-retain-' });
  keepCard(h.store, B, { now: NOW - HOUR, takes: 'long,jobs', version: '0.6.1' });

  // Received absent-version message ('') first, then received known-version message (0.7.0),
  // so B's live peerVersion at send time is 0.7.0.
  const recvAbsent = notice({
    n: 0x32, from: B, wake: true, body: 'recv absent before removal', created: NOW - 11 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  const recvKnown = notice({
    n: 0x31, from: B, wake: true, body: 'recv before removal', created: NOW - 10 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  recvKnown.pulled.attributes.heyfleet = '0.7.0';
  await h.deliver([recvAbsent.pulled, recvKnown.pulled], NOW);

  // Sent notices: at-send, read-report, and job-end.
  const sentAtSend = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'sent at-send' }, { chat: 'chat-kq' });
  const sentRead = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'sent read' }, { chat: 'chat-kq' });
  const sentEnd = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'sent end', job: true }, { chat: 'chat-kq' });

  const r = readOf(sentRead.messageId, {
    from: B, created: NOW + SECOND, attrs: { heyfleet: '0.7.1' }, sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
  });
  const e = endFrom(sentEnd.messageId, {
    from: B, to: A, created: NOW + 2 * SECOND, outcome: 'done', result: 'ok', attrs: { heyfleet: '0.7.2' },
  });
  await h.deliver([r.pulled, e.pulled], NOW + 2 * SECOND);

  // Remove B, then also re-add B with live version 0.9.0.
  friends.removeFriend(h.store, { peerId: B.id, now: NOW + MINUTE });

  const checks = [
    [recvKnown.idHex, 'sender Heyfleet 0.7.0 (unverified)', 'sender version: Heyfleet 0.7.0 (unverified)'],
    [recvAbsent.idHex, 'sender: no valid version received', 'sender version: no valid version received'],
    [sentAtSend.messageId, 'receiver Heyfleet 0.7.0 (unverified, at send)', 'receiver version: Heyfleet 0.7.0 (unverified, at send)'],
    [sentRead.messageId, 'receiver Heyfleet 0.7.1 (unverified, from read report)', 'receiver version: Heyfleet 0.7.1 (unverified, from read report)'],
    [sentEnd.messageId, 'receiver Heyfleet 0.7.2 (unverified, from job end)', 'receiver version: Heyfleet 0.7.2 (unverified, from job end)'],
  ];

  // Check immediately after removal.
  const afterRemove = await h.tools.log({});
  for (const [id, wantSummary, wantDetail] of checks) {
    assert.ok(summaryLineFor(afterRemove.text, id).includes(wantSummary), `after remove summary ${id}`);
    assert.ok((await h.tools.log({ id })).text.split('\n').includes(wantDetail), `after remove detail ${id}`);
  }

  // Re-add B with 0.9.0 and verify historical log entries still keep their original recorded versions.
  keepCard(h.store, B, { now: NOW + 2 * MINUTE, takes: 'long,jobs', version: '0.9.0' });
  friends.addFriend(h.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW + 2 * MINUTE });
  friends.receiveHello(h.store, {
    self: selfOf(A),
    message: {
      kind: 'hello', from: B.id, to: A.id, id: mid(0x39),
      created: NOW + 2 * MINUTE, expires: NOW + DAY,
      payload: { request: req(0x39), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
    },
    now: NOW + 2 * MINUTE,
    senderVersion: '0.9.0',
  });
  const afterReadd = await h.tools.log({});
  for (const [id, wantSummary, wantDetail] of checks) {
    assert.ok(summaryLineFor(afterReadd.text, id).includes(wantSummary), `after re-add summary ${id}`);
    assert.ok((await h.tools.log({ id })).text.split('\n').includes(wantDetail), `after re-add detail ${id}`);
  }
});
