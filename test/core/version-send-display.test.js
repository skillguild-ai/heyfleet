// `send` answers displaying `receiver version:` across every identified-receiver
// kind, omitting it on unidentified/unconfirmed answers, separating send answers
// from log entries, and handling retry/rollback/removal-mark priority even after
// re-add.
// Spec: message-delivery "Every message shows the Heyfleet version of the other side".
// Zero real timers: uses injected clock and deterministic injected wait.

process.env.TZ = 'UTC';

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
  notice, setup, fakePubSub, otherConnection,
} from './helpers/messages.js';
import { peer, befriendOn, addOn, clearOutbox, notices as outboxNotices } from './helpers/peers.js';
import { endFrom, jobFrom, queueJob, messageRow, outboxOf } from './helpers/ends.js';
import { readOf } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const ADDRESS_A = ADDRESS.get(A);

function keepCard(store, who, { now = NOW - HOUR, takes = 'long,jobs', version = '0.7.0', account } = {}) {
  const acc = account ?? (who === C ? ACCOUNT_C : ACCOUNT_B);
  const made = directory.makeCard({ identity: who, address: ADDRESS.get(who), account: acc, now, takes, version });
  const out = directory.storeCard(store, directory.readCard({ data: made.data, attributes: made.attributes }));
  assert.ok(out.outcome === 'stored' || out.outcome === 'duplicate', `card kept (${out.outcome})`);
}

function makeSendHarness(t, { prefix = 'ver-send-', friendsList = [B] } = {}) {
  const ctx = setup(t, { prefix });
  for (const who of friendsList) befriendOn(ctx.store, A, who, { card: false, now: NOW - DAY });
  assert.equal(setChat(ctx.store, { chat: 'chat-kq', bot: 'kq', now: NOW - DAY }).status, 'set');
  clearOutbox(ctx.store);

  const time = { now: NOW };
  const state = { failPublish: null, onPublish: null, customWait: null };
  const pubsub = {
    async publish(_topic, messages, opts) {
      opts?.guard?.();
      await state.onPublish?.(messages);
      if (state.failPublish) throw state.failPublish;
      return messages.map((_, i) => `p-${i}`);
    },
  };
  const handler = createPublisher({ lease: ctx.lease, identity: A, pubsub, account: ACCOUNT_A, clock: () => time.now, version: '0.7.0' });
  let drains = Promise.resolve();
  const kick = () => {
    drains = drains.then(() => runOutbox(ctx.lease, handler));
  };
  const wait = async (requestId) => {
    if (state.customWait) return state.customWait(requestId, drains);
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

  return { ...ctx, time, state, tools, deliver };
}

function assertReceiverVersionLine(text, expectedLine, { expectId = null } = {}) {
  const lines = text.split('\n');
  const idx = lines.indexOf(expectedLine);
  assert.ok(idx >= 0, `expected line "${expectedLine}" in:\n${text}`);
  if (expectId !== null) {
    const idIdx = lines.indexOf(`id: ${expectId}`);
    assert.ok(idIdx >= 0, `expected "id: ${expectId}" in:\n${text}`);
    assert.ok(idx < idIdx, `receiver version line (${idx}) must appear before id line (${idIdx}):\n${text}`);
  } else {
    assert.ok(!lines.some((l) => l.startsWith('id: ')), `expected no id: line in:\n${text}`);
  }
}

// ------------------------------------------------------------ all identified-receiver send kinds & 3 live states

test('send includes receiver version: before id: on published (plain, fyi, job, downgraded plainJob, retry), outcome unknown (retryable and neverAgain), and publisher not-sent', T, async (t) => {
  const h = makeSendHarness(t, { prefix: 'ver-send-kinds-', friendsList: [B, C] });
  keepCard(h.store, B, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });
  keepCard(h.store, C, { now: NOW - HOUR, takes: 'long', version: '0.6.1' });

  const liveB = 'receiver version: Heyfleet 0.7.0 (unverified, as far as Heyfleet knows)';
  const liveC = 'receiver version: Heyfleet 0.6.1 (unverified, as far as Heyfleet knows)';

  // 1. published: plain notice, fyi, job, downgraded plainJob.
  const plain = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'plain notice' }, { chat: 'chat-kq' });
  assert.equal(plain.status, 'published');
  assertReceiverVersionLine(plain.text, liveB, { expectId: plain.messageId });

  const fyi = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'fyi notice', fyi: true }, { chat: 'chat-kq' });
  assert.equal(fyi.status, 'published');
  assertReceiverVersionLine(fyi.text, liveB, { expectId: fyi.messageId });

  const job = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'real job', job: true }, { chat: 'chat-kq' });
  assert.equal(job.status, 'published');
  assertReceiverVersionLine(job.text, liveB, { expectId: job.messageId });

  const plainJob = await h.tools.send({ to: `${ADDRESS.get(C)}/kq-c`, body: 'downgraded job', job: true }, { chat: 'chat-kq' });
  assert.equal(plainJob.status, 'published');
  assertReceiverVersionLine(plainJob.text, liveC, { expectId: plainJob.messageId });

  // 2. outcome unknown (retryable: no id: line) -> then retry publishes (before id:).
  h.state.failPublish = Object.assign(new Error('HTTP 503'), { status: 503 });
  const unk = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'retryable unknown' }, { chat: 'chat-kq' });
  assert.equal(unk.status, 'unknown');
  assertReceiverVersionLine(unk.text, liveB, { expectId: null });

  h.state.failPublish = null;
  const retried = await h.tools.send({ retry: unk.messageId }, { chat: 'chat-kq' });
  assert.equal(retried.status, 'published');
  assertReceiverVersionLine(retried.text, liveB, { expectId: unk.messageId });

  // 3. outcome unknown (neverAgain due to expiry while waiting: before id:).
  h.state.failPublish = Object.assign(new Error('HTTP 503'), { status: 503 });
  h.state.onPublish = async () => {
    h.time.now += 10 * SECOND; // passes lifetime=5s before sendResult evaluates neverAgain
  };
  const unkExpired = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'expires while waiting', lifetime: 5 }, { chat: 'chat-kq' });
  assert.equal(unkExpired.status, 'unknown');
  assertReceiverVersionLine(unkExpired.text, liveB, { expectId: unkExpired.messageId });
  h.state.onPublish = null;

  // 4. confirmed-friend not-sent from publisher refusal (HTTP 403): before id:.
  h.state.failPublish = Object.assign(new Error('HTTP 403'), { status: 403 });
  const refused = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'google 403' }, { chat: 'chat-kq' });
  assert.equal(refused.status, 'not-sent');
  assertReceiverVersionLine(refused.text, liveB, { expectId: refused.messageId });
});

test('send shows all three live receiver version states: known, no valid version received, and no observation recorded (including >500-char refusal queuing nothing)', T, async (t) => {
  const h = makeSendHarness(t, { prefix: 'ver-send-states-', friendsList: [B, C] });
  // B: versionless card with no takes -> unknown, refuses >500 chars.
  keepCard(h.store, B, { now: NOW - HOUR, takes: null, version: null });
  // C: legacy card with cards.version NULL and no takes -> unseen (no observation recorded), refuses >500 chars.
  const cardC = directory.readCard(directory.makeCard({ identity: C, address: ADDRESS.get(C), account: ACCOUNT_C, now: NOW - HOUR, takes: null, version: null }));
  h.store.db.prepare('INSERT INTO cards (id, created, expires, data, takes) VALUES (?, ?, ?, ?, ?)')
    .run(cardC.id, cardC.created, cardC.expires, cardC.data, `${cardC.messageId} `);

  // Unknown live state on published notice.
  const pubUnknown = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'short to unknown' }, { chat: 'chat-kq' });
  assert.equal(pubUnknown.status, 'published');
  assertReceiverVersionLine(pubUnknown.text, 'receiver version: no valid version received', { expectId: pubUnknown.messageId });

  // Unseen live state on published notice.
  const pubUnseen = await h.tools.send({ to: `${ADDRESS.get(C)}/kq-c`, body: 'short to unseen' }, { chat: 'chat-kq' });
  assert.equal(pubUnseen.status, 'published');
  assertReceiverVersionLine(pubUnseen.text, 'receiver version: no observation recorded', { expectId: pubUnseen.messageId });

  // >500-char refusal for confirmed friends: includes receiver version:, NO id:, queues NOTHING, creates NO log entry.
  const outboxBefore = h.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n;
  const logBefore = (await h.tools.log({})).entries.length;

  const longUnknown = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'x'.repeat(501) }, { chat: 'chat-kq' });
  assert.equal(longUnknown.status, 'not-sent');
  assertReceiverVersionLine(longUnknown.text, 'receiver version: no valid version received', { expectId: null });

  const longUnseen = await h.tools.send({ to: `${ADDRESS.get(C)}/kq-c`, body: 'y'.repeat(501) }, { chat: 'chat-kq' });
  assert.equal(longUnseen.status, 'not-sent');
  assertReceiverVersionLine(longUnseen.text, 'receiver version: no observation recorded', { expectId: null });

  // Also test >500-char refusal when receiver HAS a known version (e.g. 0.6.1 without takes: long).
  keepCard(h.store, B, { now: NOW - MINUTE, takes: null, version: '0.6.1' });
  const longKnown = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'z'.repeat(501) }, { chat: 'chat-kq' });
  assert.equal(longKnown.status, 'not-sent');
  assertReceiverVersionLine(longKnown.text, 'receiver version: Heyfleet 0.6.1 (unverified, as far as Heyfleet knows)', { expectId: null });

  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n, outboxBefore, '>500-char refusals queue nothing');
  assert.equal((await h.tools.log({})).entries.length, logBefore, '>500-char refusals create no log entries');
});

test('send with ends: native end shows live receiver version and creates no sent-notice log entry; fallback fyi end uses actual reply_to friend C for both send and log', T, async (t) => {
  const h = makeSendHarness(t, { prefix: 'ver-send-ends-', friendsList: [B, C] });
  // B takes no jobs (0.6.1); C takes jobs (0.7.5).
  keepCard(h.store, B, { now: NOW - HOUR, takes: null, version: '0.6.1' });
  keepCard(h.store, C, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.5' });

  // 1. Native end to C (takes jobs): job arrived at 0.7.5, then C updates to 0.9.9 before ending.
  const jobC = jobFrom({ from: C, to: A, id: mid(0x41), created: NOW - MINUTE, replyTo: `${ADDRESS.get(C)}/kq-c/home` });
  jobC.pulled.attributes.heyfleet = '0.7.5';
  assert.equal((await h.deliver([jobC.pulled], NOW)).results[0].result, 'stored');
  readInbox(h.store, { chat: 'chat-kq', now: NOW });
  clearOutbox(h.store);
  keepCard(h.store, C, { now: NOW + SECOND, takes: 'long,jobs', version: '0.9.9' });
  h.time.now = NOW + 2 * SECOND;

  const endedC = await h.tools.send({ ends: jobC.idHex, outcome: 'done', body: 'finished cleanly' }, { chat: 'chat-kq' });
  assert.equal(endedC.status, 'ended');
  assertReceiverVersionLine(endedC.text, 'receiver version: Heyfleet 0.9.9 (unverified, as far as Heyfleet knows)', { expectId: null });
  assert.ok(!endedC.text.includes('0.7.5'), `native end must use live 0.9.9, not stored job 0.7.5:\n${endedC.text}`);
  assert.equal(outboxOf(h.store, 'end').length, 1);
  assert.equal(messageRow(h.store, jobC.idHex).sender_version, '0.7.5', 'received job sender_version preserved');
  const logSummaryAfterNative = await h.tools.log({});
  assert.equal(logSummaryAfterNative.entries.filter((e) => e.direction === 'sent').length, 0, 'native end creates no sent-notice log entry');
  assert.ok(logSummaryAfterNative.text.includes('sender Heyfleet 0.7.5 (unverified)'), `log summary keeps received job 0.7.5:\n${logSummaryAfterNative.text}`);
  const logDetailJobC = await h.tools.log({ id: jobC.idHex });
  assert.ok(logDetailJobC.text.split('\n').includes('sender version: Heyfleet 0.7.5 (unverified)'), `log detail keeps received job 0.7.5:\n${logDetailJobC.text}`);

  // 2. Fallback fyi notice for a job from B (takes no jobs) whose reply_to is a DIFFERENT confirmed friend C.
  const jobB = jobFrom({ from: B, to: A, id: mid(0x42), created: NOW - SECOND, replyTo: `${ADDRESS.get(C)}/kq-c/home` });
  jobB.pulled.attributes.heyfleet = '0.6.1';
  assert.equal((await h.deliver([jobB.pulled], NOW)).results[0].result, 'stored');
  readInbox(h.store, { chat: 'chat-kq', now: NOW });
  clearOutbox(h.store);

  const endedB = await h.tools.send({ ends: jobB.idHex, outcome: 'done', body: 'fallback result' }, { chat: 'chat-kq' });
  assert.equal(endedB.status, 'published');
  assertReceiverVersionLine(endedB.text, 'receiver version: Heyfleet 0.9.9 (unverified, as far as Heyfleet knows)', { expectId: endedB.messageId });
  assert.ok(!endedB.text.includes('0.6.1'), `fallback fyi send must show reply_to friend C (0.9.9), not job sender B (0.6.1):\n${endedB.text}`);

  const sentEntries = (await h.tools.log({})).entries.filter((e) => e.direction === 'sent');
  assert.equal(sentEntries.length, 1, 'fallback fyi creates one sent-notice log entry');
  assert.equal(sentEntries[0].id, endedB.messageId);
  assert.ok(sentEntries[0].to.startsWith(ADDRESS.get(C)), 'sent-notice log entry targets reply_to friend C');
  const detailC = await h.tools.log({ id: endedB.messageId });
  assert.ok(detailC.text.includes('receiver version: Heyfleet 0.9.9 (unverified, at send)'), `log detail for fallback fyi:\n${detailC.text}`);
});

// ------------------------------------------------------------ unidentified / unconfirmed answers omit receiver version:

test('unidentified and unconfirmed send answers omit receiver version:, contrasted with a confirmed send', T, async (t) => {
  const h = makeSendHarness(t, { prefix: 'ver-send-omit-', friendsList: [B] });
  keepCard(h.store, B, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });

  // Positive contrast: confirmed send DOES include receiver version:.
  const ok = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'confirmed' }, { chat: 'chat-kq' });
  assert.equal(ok.status, 'published');
  assertReceiverVersionLine(ok.text, 'receiver version: Heyfleet 0.7.0 (unverified, as far as Heyfleet knows)', { expectId: ok.messageId });

  // Set up an added-only peer C (not confirmed yet), and duplicate-address friends D1 & D2.
  keepCard(h.store, C, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.2' });
  addOn(h.store, A, C, { now: NOW - HOUR });
  const D1 = peer(0xd1, 'owner/dup/codex');
  const D2 = peer(0xd2, 'owner/dup/codex');
  befriendOn(h.store, A, D1, { card: false, now: NOW - DAY });
  befriendOn(h.store, A, D2, { card: false, now: NOW - DAY });
  keepCard(h.store, D1, { now: NOW - HOUR, version: '0.7.3', account: 'd1@example.com' });
  keepCard(h.store, D2, { now: NOW - HOUR, version: '0.7.4', account: 'd2@example.com' });

  // A job from a friend who is later removed so native end sends nothing.
  const jobRemoved = jobFrom({ from: B, to: A, id: mid(0x51), created: NOW - MINUTE });
  await h.deliver([jobRemoved.pulled], NOW);
  readInbox(h.store, { chat: 'chat-kq', now: NOW });

  // A job from a no-jobs friend whose reply_to is not a friend so fallback end sends nothing.
  const E = peer(0xe1, 'owner/mac-e/codex');
  befriendOn(h.store, A, E, { card: false, now: NOW - DAY });
  keepCard(h.store, E, { now: NOW - HOUR, takes: null, version: '0.6.0', account: 'e@example.com' });
  const jobBadReply = jobFrom({ from: E, to: A, id: mid(0x52), created: NOW - SECOND, replyTo: 'owner/stranger/codex/bot/home', account: 'e@example.com' });
  await h.deliver([jobBadReply.pulled], NOW);
  readInbox(h.store, { chat: 'chat-kq', now: NOW });

  const omittedCases = [
    ['malformed to', h.tools.send({ to: 'bad-address', body: 'hi' }, { chat: 'chat-kq' })],
    ['empty body', h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: '' }, { chat: 'chat-kq' })],
    ['job + fyi conflict', h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'hi', job: true, fyi: true }, { chat: 'chat-kq' })],
    ['temporary chat without reply_to', h.tools.send({ from: 'tmp', to: `${ADDRESS.get(B)}/kq-b`, body: 'hi' }, { chat: 'unnamed-chat' })],
    ['worker chat without reply_to', h.tools.send({ from: 'wrk', to: `${ADDRESS.get(B)}/kq-b`, body: 'hi' }, { chat: undefined, worker: true })],
    ['unknown peer not friends yet', h.tools.send({ to: 'owner/unknown/codex/bot', body: 'hi' }, { chat: 'chat-kq' })],
    ['added-only peer not friends yet', h.tools.send({ to: `${ADDRESS.get(C)}/kq-c`, body: 'hi' }, { chat: 'chat-kq' })],
    ['duplicate address', h.tools.send({ to: 'owner/dup/codex/bot', body: 'hi' }, { chat: 'chat-kq' })],
    ['unknown retry id', h.tools.send({ retry: '0'.repeat(32) }, { chat: 'chat-kq' })],
    ['refused ends (unknown job)', h.tools.send({ ends: '0'.repeat(32), outcome: 'done', body: 'x' }, { chat: 'chat-kq' })],
    ['refused ends (bad outcome)', h.tools.send({ ends: jobRemoved.idHex, outcome: 'bogus', body: 'x' }, { chat: 'chat-kq' })],
    ['ends fallback where reply_to is not a friend', h.tools.send({ ends: jobBadReply.idHex, outcome: 'done', body: 'x' }, { chat: 'chat-kq' })],
  ];

  for (const [label, promise] of omittedCases) {
    const out = await promise;
    assert.ok(!out.text.includes('receiver version:'), `${label} must omit receiver version:\n${out.text}`);
  }

  // Now remove B so ending jobRemoved sends nothing.
  friends.removeFriend(h.store, { peerId: B.id, now: NOW + MINUTE });
  const endNoFriend = await h.tools.send({ ends: jobRemoved.idHex, outcome: 'done', body: 'x' }, { chat: 'chat-kq' });
  assert.equal(endNoFriend.status, 'ended');
  assert.ok(!endNoFriend.text.includes('receiver version:'), `ends with removed sender must omit receiver version:\n${endNoFriend.text}`);
});

// ------------------------------------------------------------ retry: uninterrupted update & rollback

test('uninterrupted friendship retry shows updated live version while log retains original at-send snapshot', T, async (t) => {
  const h = makeSendHarness(t, { prefix: 'ver-send-retry-live-' });
  keepCard(h.store, B, { now: NOW - HOUR, version: '0.6.1' });

  h.state.failPublish = Object.assign(new Error('HTTP 503'), { status: 503 });
  const initial = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'check this' }, { chat: 'chat-kq' });
  assert.equal(initial.status, 'unknown');
  assertReceiverVersionLine(initial.text, 'receiver version: Heyfleet 0.6.1 (unverified, as far as Heyfleet knows)', { expectId: null });

  // B updates to 0.7.0 while friendship continues uninterrupted.
  keepCard(h.store, B, { now: NOW + MINUTE, version: '0.7.0' });
  h.time.now = NOW + 2 * MINUTE;
  h.state.failPublish = null;

  const retried = await h.tools.send({ retry: initial.messageId }, { chat: 'chat-kq' });
  assert.equal(retried.status, 'published');
  assertReceiverVersionLine(retried.text, 'receiver version: Heyfleet 0.7.0 (unverified, as far as Heyfleet knows)', { expectId: initial.messageId });

  const logSummary = await h.tools.log({});
  assert.ok(logSummary.text.includes('receiver Heyfleet 0.6.1 (unverified, at send)'), `log summary must keep at-send snapshot:\n${logSummary.text}`);
  const logDetail = await h.tools.log({ id: initial.messageId });
  assert.ok(logDetail.text.includes('receiver version: Heyfleet 0.6.1 (unverified, at send)'), `log detail must keep at-send snapshot:\n${logDetail.text}`);
});

test('rollback before retry: newer verified message or card without heyfleet causes retry to show no valid version received without resurrecting 0.7.0', T, async (t) => {
  for (const via of ['message', 'card']) {
    const h = makeSendHarness(t, { prefix: `ver-send-rollback-${via}-` });
    keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });

    h.state.failPublish = Object.assign(new Error('HTTP 503'), { status: 503 });
    const initial = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: `rollback via ${via}` }, { chat: 'chat-kq' });
    assert.equal(initial.status, 'unknown');

    if (via === 'message') {
      const m = notice({
        n: 0x61, from: B, created: NOW + MINUTE, expires: NOW + DAY,
        sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
      });
      assert.equal((await h.deliver([m.pulled], NOW + MINUTE)).results[0].result, 'stored');
    } else {
      keepCard(h.store, B, { now: NOW + MINUTE, version: null });
    }

    h.time.now = NOW + 2 * MINUTE;
    h.state.failPublish = null;
    const retried = await h.tools.send({ retry: initial.messageId }, { chat: 'chat-kq' });
    assert.equal(retried.status, 'published');
    assertReceiverVersionLine(retried.text, 'receiver version: no valid version received', { expectId: initial.messageId });
    assert.ok(!retried.text.includes('0.7.0'), `rollback via ${via} must not resurrect 0.7.0:\n${retried.text}`);
  }
});

// ------------------------------------------------------------ removal-mark priority (initial answer + retry, even after re-add)

test('pre-removal notice reports historical version (never reconfirmed live 0.7.1) on BOTH initial post-removal send answer AND retry, while a new send shows live 0.7.1', T, async (t) => {
  const h = makeSendHarness(t, { prefix: 'ver-send-removed-readd-' });
  keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });

  // Helper to remove B and re-add/re-confirm B with a newer live version.
  const removeAndReconfirm = (at, newVersion, helloByte) => {
    friends.removeFriend(h.store, { peerId: B.id, now: at });
    keepCard(h.store, B, { now: at + SECOND, version: newVersion });
    friends.addFriend(h.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: at + SECOND });
    const added = friends.receiveHello(h.store, {
      self: selfOf(A),
      message: {
        kind: 'hello', from: B.id, to: A.id, id: mid(helloByte),
        created: at + SECOND, expires: at + DAY,
        payload: { request: req(helloByte), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
      },
      now: at + SECOND,
      senderVersion: newVersion,
    });
    assert.equal(added.outcome, 'friend');
    clearOutbox(h.store);
  };

  // A. Initial post-removal send answer: B is removed AND reconfirmed with 0.7.1 while send is waiting for outbox.
  h.state.failPublish = Object.assign(new Error('HTTP 503'), { status: 503 });
  h.state.customWait = async (requestId, drains) => {
    await drains;
    removeAndReconfirm(NOW + MINUTE, '0.7.1', 0x71);
    const row = h.store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(requestId);
    return { status: 'done', result: JSON.parse(row.result ?? 'null') };
  };
  const initialPostRemoval = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'removed while waiting' }, { chat: 'chat-kq' });
  assert.equal(initialPostRemoval.status, 'unknown');
  assertReceiverVersionLine(initialPostRemoval.text, 'receiver version: Heyfleet 0.7.0 (unverified, at send)', { expectId: initialPostRemoval.messageId });
  assert.ok(!initialPostRemoval.text.includes('0.7.1'), `initial post-removal answer must not show live 0.7.1:\n${initialPostRemoval.text}`);
  h.state.customWait = null;

  // B. Retry via retrySend's `never` + `not-sent` path after remove + re-add with 0.7.2.
  h.time.now = NOW + 2 * MINUTE;
  h.state.failPublish = Object.assign(new Error('HTTP 403'), { status: 403 });
  const preNotSent = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: '403 before removal' }, { chat: 'chat-kq' });
  assert.equal(preNotSent.status, 'not-sent');
  assertReceiverVersionLine(preNotSent.text, 'receiver version: Heyfleet 0.7.1 (unverified, as far as Heyfleet knows)', { expectId: preNotSent.messageId });

  h.time.now = NOW + 3 * MINUTE;
  removeAndReconfirm(h.time.now, '0.7.2', 0x72);
  h.state.failPublish = null;

  const retryNotSent = await h.tools.send({ retry: preNotSent.messageId }, { chat: 'chat-kq' });
  assert.equal(retryNotSent.status, 'not-sent', 'pre-removal notice stays refused');
  assertReceiverVersionLine(retryNotSent.text, 'receiver version: Heyfleet 0.7.1 (unverified, at send)', { expectId: preNotSent.messageId });
  assert.ok(!retryNotSent.text.includes('0.7.2'), `retry of pre-removal not-sent must not show live 0.7.2:\n${retryNotSent.text}`);

  // C. New unmarked send to reconfirmed B shows live 0.7.2.
  const fresh = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'after re-add' }, { chat: 'chat-kq' });
  assert.equal(fresh.status, 'published');
  assertReceiverVersionLine(fresh.text, 'receiver version: Heyfleet 0.7.2 (unverified, as far as Heyfleet knows)', { expectId: fresh.messageId });
});

test('pre-removal notices with prior read report, prior job end, or legacy outbox row report their historical source on retry even after re-add', T, async (t) => {
  const h = makeSendHarness(t, { prefix: 'ver-send-removed-sources-' });
  keepCard(h.store, B, { now: NOW - HOUR, version: '0.6.1' });

  // 1. Job with prior read report (0.7.0).
  const jobRead = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'job with read', job: true }, { chat: 'chat-kq' });
  const rMsg = readOf(jobRead.messageId, {
    from: B, created: NOW + SECOND, attrs: { heyfleet: '0.7.0' }, sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
  });
  await h.deliver([rMsg.pulled], NOW + SECOND);

  // 2. Job with prior job end (0.7.3).
  const jobEnd = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'job with end', job: true }, { chat: 'chat-kq' });
  const eMsg = endFrom(jobEnd.messageId, {
    from: B, to: A, created: NOW + 2 * SECOND, outcome: 'done', result: 'ok', attrs: { heyfleet: '0.7.3' },
  });
  await h.deliver([eMsg.pulled], NOW + 2 * SECOND);

  // 3. Legacy pre-update outbox row without toVersionState (not-sent so retry hits never + not-sent).
  const legacy = queueJob(h.store, { self: A, to: B, created: NOW + 3 * SECOND });
  h.store.db.prepare(`UPDATE outbox SET status = 'done', result = ? WHERE request_id = ?`)
    .run(JSON.stringify({ status: 'not-sent', reason: 'HTTP 403' }), legacy.requestId);

  // Remove B, then re-add B with 0.8.0.
  friends.removeFriend(h.store, { peerId: B.id, now: NOW + MINUTE });
  keepCard(h.store, B, { now: NOW + 2 * MINUTE, version: '0.8.0' });
  befriendOn(h.store, A, B, { card: false, now: NOW + 2 * MINUTE });

  const retryRead = await h.tools.send({ retry: jobRead.messageId }, { chat: 'chat-kq' });
  assertReceiverVersionLine(retryRead.text, 'receiver version: Heyfleet 0.7.0 (unverified, from read report)', { expectId: jobRead.messageId });
  assert.ok(!retryRead.text.includes('0.8.0'));

  const retryEnd = await h.tools.send({ retry: jobEnd.messageId }, { chat: 'chat-kq' });
  assertReceiverVersionLine(retryEnd.text, 'receiver version: Heyfleet 0.7.3 (unverified, from job end)', { expectId: jobEnd.messageId });
  assert.ok(!retryEnd.text.includes('0.8.0'));

  const retryLegacy = await h.tools.send({ retry: legacy.messageId }, { chat: 'chat-kq' });
  assert.equal(retryLegacy.status, 'not-sent');
  assertReceiverVersionLine(retryLegacy.text, 'receiver version: not recorded', { expectId: legacy.messageId });
  assert.ok(!retryLegacy.text.includes('0.8.0'));
});

// ------------------------------------------------------------ two-connection snapshot consistency

// Hooks store.db.prepare so right after the first query checking receiverRemoved
// on outbox returns "no mark" (undefined), onNoMark() runs on a second connection,
// then returns the original query result unchanged.
function hookAfterNoRemovalMark(store, onNoMark) {
  const { db } = store;
  const origPrepare = db.prepare;
  let fired = 0;
  db.prepare = (sql) => {
    const stmt = origPrepare.call(db, sql);
    if (!/^\s*SELECT\b[^;]*\bFROM\s+outbox\b[^;]*receiverRemoved/i.test(sql)) return stmt;
    return {
      get: (...args) => {
        const row = stmt.get(...args);
        if (row === undefined && fired === 0) {
          fired += 1;
          onNoMark();
        }
        return row;
      },
      all: (...args) => stmt.all(...args),
    };
  };
  return {
    get fired() { return fired; },
    restore() { db.prepare = origPrepare; },
  };
}

test('two-connection snapshot consistency: send and retry read one consistent state and never report post-re-add 0.7.1 for a pre-removal notice', T, async (t) => {
  const removeAndReconfirmOn = (store, at, newVersion, helloByte) => {
    friends.removeFriend(store, { peerId: B.id, now: at });
    keepCard(store, B, { now: at + SECOND, version: newVersion });
    friends.addFriend(store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: at + SECOND });
    const added = friends.receiveHello(store, {
      self: selfOf(A),
      message: {
        kind: 'hello', from: B.id, to: A.id, id: mid(helloByte),
        created: at + SECOND, expires: at + DAY,
        payload: { request: req(helloByte), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
      },
      now: at + SECOND,
      senderVersion: newVersion,
    });
    assert.equal(added.outcome, 'friend');
    clearOutbox(store);
  };

  const LIVE_070 = 'receiver version: Heyfleet 0.7.0 (unverified, as far as Heyfleet knows)';
  const HIST_070 = 'receiver version: Heyfleet 0.7.0 (unverified, at send)';

  // 1. Interleaved during initial sendResult lookup (after publish completes).
  {
    const h = makeSendHarness(t, { prefix: 'ver-send-snap-initial-' });
    keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });
    const other = otherConnection(h.s, h.file);
    let hook = null;
    h.state.customWait = async (requestId, drains) => {
      await drains;
      // Arm right after publication finishes and right before sendResult runs its lookup.
      hook = hookAfterNoRemovalMark(h.store, () => removeAndReconfirmOn(other, NOW + MINUTE, '0.7.1', 0x81));
      const row = h.store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(requestId);
      return { status: 'done', result: JSON.parse(row.result ?? 'null') };
    };
    let out;
    try {
      out = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'interleaved initial' }, { chat: 'chat-kq' });
    } finally {
      hook?.restore();
    }
    assert.equal(out.status, 'published');
    assert.equal(hook?.fired, 1, 'second-connection remove + re-confirm ran right after "no mark" read');
    assert.ok(!out.text.includes('0.7.1'), `initial send must never print post-re-add 0.7.1 for a pre-removal notice:\n${out.text}`);
    const lines = out.text.split('\n');
    assert.ok(lines.includes(LIVE_070) || lines.includes(HIST_070), `expected consistent 0.7.0 line in:\n${out.text}`);
    // A subsequent retry sees the committed post-removal state and reports historical 0.7.0.
    const after = await h.tools.send({ retry: out.messageId }, { chat: 'chat-kq' });
    assertReceiverVersionLine(after.text, HIST_070, { expectId: out.messageId });
  }

  // 2. Interleaved during retry lookup of an ordinary published notice.
  {
    const h = makeSendHarness(t, { prefix: 'ver-send-snap-retry-' });
    keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });
    const orig = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'interleaved retry' }, { chat: 'chat-kq' });
    assert.equal(orig.status, 'published');
    const other = otherConnection(h.s, h.file);
    const hook = hookAfterNoRemovalMark(h.store, () => removeAndReconfirmOn(other, NOW + MINUTE, '0.7.1', 0x82));
    let retried;
    try {
      retried = await h.tools.send({ retry: orig.messageId }, { chat: 'chat-kq' });
    } finally {
      hook.restore();
    }
    assert.equal(retried.status, 'published');
    assert.equal(hook.fired, 1, 'second-connection remove + re-confirm ran right after "no mark" read');
    assert.ok(!retried.text.includes('0.7.1'), `retry must never print post-re-add 0.7.1 for a pre-removal notice:\n${retried.text}`);
    const lines = retried.text.split('\n');
    assert.ok(lines.includes(LIVE_070) || lines.includes(HIST_070), `expected consistent 0.7.0 line in:\n${retried.text}`);
    const after = await h.tools.send({ retry: orig.messageId }, { chat: 'chat-kq' });
    assertReceiverVersionLine(after.text, HIST_070, { expectId: orig.messageId });
  }

  // 3. Control BEFORE lookup: removing and re-confirming with 0.7.1 on the second connection BEFORE retry yields historical 0.7.0 (at send).
  {
    const h = makeSendHarness(t, { prefix: 'ver-send-snap-before-' });
    keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });
    const orig = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'control before' }, { chat: 'chat-kq' });
    assert.equal(orig.status, 'published');
    const other = otherConnection(h.s, h.file);
    removeAndReconfirmOn(other, NOW + MINUTE, '0.7.1', 0x83);
    const retried = await h.tools.send({ retry: orig.messageId }, { chat: 'chat-kq' });
    assert.equal(retried.status, 'published');
    assertReceiverVersionLine(retried.text, HIST_070, { expectId: orig.messageId });
    assert.ok(!retried.text.includes('0.7.1'));
  }

  // 4. Control AFTER lookup: retrying BEFORE removing and re-confirming with 0.7.1 on the second connection yields live 0.7.0.
  {
    const h = makeSendHarness(t, { prefix: 'ver-send-snap-after-' });
    keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });
    const orig = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'control after' }, { chat: 'chat-kq' });
    assert.equal(orig.status, 'published');
    const other = otherConnection(h.s, h.file);
    const retried = await h.tools.send({ retry: orig.messageId }, { chat: 'chat-kq' });
    assert.equal(retried.status, 'published');
    assertReceiverVersionLine(retried.text, LIVE_070, { expectId: orig.messageId });
    removeAndReconfirmOn(other, NOW + MINUTE, '0.7.1', 0x84);
    const later = await h.tools.send({ retry: orig.messageId }, { chat: 'chat-kq' });
    assertReceiverVersionLine(later.text, HIST_070, { expectId: orig.messageId });
  }
});

test('two-connection snapshot consistency on HTTP 503 outcome unknown (initial send and retry): answer citing removal always carries historical 0.7.0 at send, never live 0.7.4', T, async (t) => {
  const LIVE_074 = 'receiver version: Heyfleet 0.7.4 (unverified, as far as Heyfleet knows)';
  const HIST_070 = 'receiver version: Heyfleet 0.7.0 (unverified, at send)';
  const HTTP_503 = Object.assign(new Error('HTTP 503'), { status: 503 });

  const assertConsistentRemoved = (out, messageId, label) => {
    assert.equal(out.status, 'unknown', `${label}: status unknown`);
    assert.ok(out.text.includes('removed as a friend'), `${label}: cites removal:\n${out.text}`);
    assert.ok(!out.text.includes('send again with retry'), `${label}: omits retry advice:\n${out.text}`);
    assert.ok(!out.text.includes('0.7.4'), `${label}: must not mix live 0.7.4 with removal:\n${out.text}`);
    assert.ok(!out.text.includes('as far as Heyfleet knows'), `${label}: must not use live suffix with removal:\n${out.text}`);
    assertReceiverVersionLine(out.text, HIST_070, { expectId: messageId });
  };

  const assertConsistentRetryable = (out, label) => {
    assert.equal(out.status, 'unknown', `${label}: status unknown`);
    assert.ok(out.text.includes('send again with retry'), `${label}: offers retry:\n${out.text}`);
    assert.ok(!out.text.includes('removed as a friend'), `${label}: does not cite removal:\n${out.text}`);
    assertReceiverVersionLine(out.text, LIVE_074, { expectId: null });
  };

  for (const mode of ['initial', 'retry']) {
    const runWithTiming = async (timing) => {
      const h = makeSendHarness(t, { prefix: `ver-send-503-${mode}-${timing}-` });
      keepCard(h.store, B, { now: NOW - HOUR, version: '0.7.0' });
      h.state.failPublish = HTTP_503;

      let messageId = null;
      if (mode === 'retry') {
        // First attempt settles as retryable outcome unknown while B is still 0.7.0.
        const first = await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: `503 ${mode} ${timing}` }, { chat: 'chat-kq' });
        assert.equal(first.status, 'unknown');
        messageId = first.messageId;
      }

      const other = otherConnection(h.s, h.file);
      let hook = null;
      h.state.customWait = async (requestId, drains) => {
        await drains;
        // B updates to 0.7.4 after the outbox drain settles, right before sendResult runs.
        keepCard(h.store, B, { now: NOW + MINUTE, version: '0.7.4' });
        if (timing === 'before') {
          friends.removeFriend(other, { peerId: B.id, now: NOW + 2 * MINUTE });
        } else if (timing === 'interleaved') {
          hook = hookAfterNoRemovalMark(h.store, () => friends.removeFriend(other, { peerId: B.id, now: NOW + 2 * MINUTE }));
        }
        const row = h.store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(requestId);
        return { status: 'done', result: JSON.parse(row.result ?? 'null') };
      };

      let out;
      try {
        out = mode === 'initial'
          ? await h.tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: `503 ${mode} ${timing}` }, { chat: 'chat-kq' })
          : await h.tools.send({ retry: messageId }, { chat: 'chat-kq' });
      } finally {
        hook?.restore();
        h.state.customWait = null;
      }
      const id = messageId ?? out.messageId;
      return { h, other, hook, out, id };
    };

    // 1. Control BEFORE lookup: removal committed before sendResult -> cites removal + 0.7.0 at send.
    {
      const { out, id } = await runWithTiming('before');
      assertConsistentRemoved(out, id, `${mode} before-lookup control`);
    }

    // 2. Interleaved right after first no-mark query: must read ONE consistent snapshot
    // (either removed + 0.7.0 at send, OR retryable + 0.7.4 live — never removed + 0.7.4 live).
    {
      const { h, hook, out, id } = await runWithTiming('interleaved');
      assert.equal(hook?.fired, 1, `${mode} interleaved: second-connection removal ran right after "no mark" read`);
      if (out.text.includes('removed as a friend')) {
        assertConsistentRemoved(out, id, `${mode} interleaved (removed branch)`);
      } else {
        assertConsistentRetryable(out, `${mode} interleaved (pre-removal branch)`);
      }
      // Subsequent retry sees the committed removal and reports historical 0.7.0 at send.
      const after = await h.tools.send({ retry: id }, { chat: 'chat-kq' });
      assertConsistentRemoved(after, id, `${mode} subsequent retry after interleaved`);
    }

    // 3. Control AFTER lookup: no removal during lookup -> offers retry + live 0.7.4; removing afterwards makes next retry report removal + 0.7.0 at send.
    {
      const { h, other, out, id } = await runWithTiming('after');
      assertConsistentRetryable(out, `${mode} after-lookup control`);
      friends.removeFriend(other, { peerId: B.id, now: NOW + 2 * MINUTE });
      const later = await h.tools.send({ retry: id }, { chat: 'chat-kq' });
      assertConsistentRemoved(later, id, `${mode} retry after post-answer removal`);
    }
  }
});
