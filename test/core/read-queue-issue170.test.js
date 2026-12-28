// The receiving side says that a notice was read (2026-12-22): the row it
// queues when it marks the notice read, the message the publisher makes of that
// row, and what the other side does with it when it arrives.
// Spec: openspec message-delivery "Reading a notice", "The sender is told when
//   nobody read a notice" (what counts as a `read`), "A chat is told by a fixed
//   hint" (a read reaches no chat); secure-messages "Only the receiver can read
//   a message".
// Signed bytes that arrive are built by hand (helpers/messages.js rawSigned).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { claimAnnouncements, listUnread, markRead, readInbox } from '../../core/notices.js';
import { readAll } from './helpers/read-all.js';
import { removeFriend } from '../../core/friends.js';
import { DEFER, enqueue } from '../../core/outbox.js';
import { messageIdFor } from '../../core/publisher.js';
import { open } from '../../core/seal.js';
import { verifyBoth } from '../../core/signature.js';
import { decodeSigned } from '../../core/wire.js';
import { cardKeys } from '../../core/directory.js';
import {
  A, B, C, NOW, SECOND, MINUTE, HOUR, DAY, WEEK, ACCOUNT_A, ACCOUNT_B, hex, mid, frame, notice, redeliver,
} from './helpers/messages.js';
import { addOn, befriendOn, idText, putCard } from './helpers/peers.js';
import {
  KQ_HOME, KQ_REVIEW, world, readOf, freshId, readRequests, sentRow, stateOf, failOnQueuedRead,
  REFUSED_BY_GOOGLE, NO_CLEAR_ANSWER,
} from './helpers/read-report.js';

const T = { timeout: 30_000 };
const LATER = NOW + 10 * MINUTE; // when the chat reads
const from = (n, over = {}) => notice({ n, toBot: 'kq', wake: true, created: NOW - SECOND, expires: NOW + DAY, ...over });
const rowFor = (m, who = B, created = LATER) => ({ to: hex(who.id), notice: m.idHex, created });
const queued = (store) => readRequests(store).map((r) => ({ ...r.payload, created: r.created }));

// A's store as the receiving side: nothing about reads has happened on it yet.
const receiver = (t, over = {}) => world(t, { reporting: [], ...over });
async function stored(w, ...messages) {
  const results = await w.receive(messages);
  assert.deepEqual(results.map((r) => r.result), messages.map(() => 'stored'), 'set-up: stored');
}

// ------------------------------------------------------------ the row

test('The sender hears that it was read: inbox queues one read for its sender, created when it was read, and no second one', T, async (t) => {
  const w = await receiver(t);
  const m = from(1);
  await stored(w, m);
  assert.deepEqual(queued(w.store), [], 'nothing before it is read');
  w.time.now = LATER;
  const { notices } = await w.inbox();
  assert.deepEqual(notices.map((n) => n.messageId), [m.idHex]);
  assert.ok(!('report' in notices[0]), 'only a report has that key');
  assert.deepEqual(queued(w.store), [rowFor(m)]);
  assert.equal(readRequests(w.store)[0].status, 'pending', 'a tool server only queues it');
  await w.inbox();
  assert.equal(readRequests(w.store).length, 1);
});

test('three notices of two friends are three reads, each to its own sender', T, async (t) => {
  const w = await receiver(t, { friends: [B, C] });
  const list = [from(1), from(2, { from: C }), from(3)];
  await stored(w, ...list);
  assert.equal(readAll(w.store, { chat: KQ_HOME, now: LATER }).length, 3);
  const byNotice = (a, b) => a.notice.localeCompare(b.notice);
  assert.deepEqual(queued(w.store).sort(byNotice), [rowFor(list[0]), rowFor(list[1], C), rowFor(list[2])].sort(byNotice));
});

test('For information, no `read`: only the notice beside it that expects something causes one', T, async (t) => {
  const w = await receiver(t);
  const quiet = from(1, { wake: false });
  const asks = from(2);
  await stored(w, quiet, asks);
  assert.equal(readAll(w.store, { chat: KQ_HOME, now: LATER }).length, 2);
  assert.equal(stateOf(w.store, quiet.idHex), 'read');
  assert.deepEqual(queued(w.store), [rowFor(asks)]);
});

test('markRead queues one read for each notice it changes, and none for one already read, unknown or for information', T, async (t) => {
  const w = await receiver(t);
  const [a, b, quiet] = [from(1), from(2), from(3, { wake: false })];
  await stored(w, a, b, quiet);
  assert.equal(markRead(w.store, [a.idHex], { now: LATER }), 1);
  assert.equal(markRead(w.store, [a.idHex, b.idHex, quiet.idHex, hex(mid(0x99))], { now: LATER + SECOND }), 2);
  assert.deepEqual(queued(w.store), [rowFor(a), rowFor(b, B, LATER + SECOND)]);
});

test('markRead with no time given takes the time of the call', T, async (t) => {
  const w = await receiver(t);
  const m = from(1);
  await stored(w, m);
  const before = Date.now();
  assert.equal(markRead(w.store, [m.idHex]), 1);
  assert.equal(queued(w.store).length, 1);
  const [{ created }] = queued(w.store);
  assert.ok(created >= before && created <= Date.now(), `${created}`);
});

test('readInbox takes the time of the read from its clock', T, async (t) => {
  const w = await receiver(t);
  await stored(w, from(1));
  readInbox(w.store, { chat: KQ_HOME, clock: () => LATER + 7 });
  assert.deepEqual(queued(w.store).map((r) => r.created), [LATER + 7]);
});

test('when the read cannot be queued, the notice stays unread and nothing is queued, for inbox and for markRead', T, async (t) => {
  const w = await receiver(t);
  // The one that asks for a read is the older one: inbox gives that one first (2026-12-24).
  const [m, quiet] = [from(1), from(2, { wake: false })];
  await stored(w, m, quiet);
  failOnQueuedRead(w.store);
  assert.throws(() => readInbox(w.store, { chat: KQ_HOME, now: LATER }), /lets no read be queued/);
  assert.throws(() => markRead(w.store, [quiet.idHex, m.idHex], { now: LATER }), /lets no read be queued/);
  assert.equal(stateOf(w.store, m.idHex), 'unread');
  assert.equal(stateOf(w.store, quiet.idHex), 'unread', 'one transaction for the whole read');
  assert.deepEqual(queued(w.store), []);
});

test('when an inbox call fails after the read, both the mark and the queued read are taken back', T, async (t) => {
  const w = await receiver(t);
  const m = from(1);
  await stored(w, m);
  w.time.now = LATER;
  let inside = null; // what is queued inside the transaction, right before it fails
  const tools = w.toolsWith({ onInboxRead: () => { inside = queued(w.store); throw new Error('the harness failed'); } });
  await assert.rejects(tools.inbox({}, { chat: KQ_HOME }), /the harness failed/);
  assert.deepEqual(inside, [rowFor(m)], 'it was queued in that transaction');
  assert.equal(stateOf(w.store, m.idHex), 'unread');
  assert.deepEqual(queued(w.store), []);
});

test('a hint, a look at the list, an expired notice and a repeat of a notice already read queue no read', T, async (t) => {
  const w = await receiver(t);
  const short = from(1, { expires: LATER });
  const m = from(2);
  await stored(w, short, m);
  claimAnnouncements(w.store, { chat: KQ_HOME, now: LATER });
  listUnread(w.store, { chat: KQ_HOME, now: LATER });
  assert.deepEqual(queued(w.store), [], 'told of, not read');
  readInbox(w.store, { chat: KQ_HOME, now: LATER });
  assert.deepEqual(queued(w.store), [rowFor(m)], 'the expired one was not read');
  const [again] = await w.receive([{ pulled: redeliver(m.pulled, 'ack-again') }], { now: LATER });
  assert.equal(again.result, 'duplicate');
  readInbox(w.store, { chat: KQ_HOME, now: LATER + SECOND });
  assert.equal(queued(w.store).length, 1);
});

test('removing a friend marks its notices read without anybody having read them: no read is queued', T, async (t) => {
  const w = await receiver(t);
  const m = from(1);
  await stored(w, m);
  removeFriend(w.store, { peerId: B.id, now: LATER });
  assert.equal(stateOf(w.store, m.idHex), 'read', 'set-up: hidden for good');
  assert.deepEqual(queued(w.store), []);
});

test('two chats of one name: the read is queued when the chat that the notice is for reads it, not the other', T, async (t) => {
  const w = await receiver(t, { holds: [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review']] });
  const m = from(1, { toChat: 'review' });
  await stored(w, m);
  readInbox(w.store, { chat: KQ_HOME, now: LATER });
  assert.deepEqual(queued(w.store), []);
  readInbox(w.store, { chat: KQ_REVIEW, now: LATER });
  assert.deepEqual(queued(w.store), [rowFor(m)]);
});

// ------------------------------------------------------------ the message

const NOTICE_ID = 'c5'.repeat(16);
const queueRead = (w, { who = B, now = NOW } = {}) => enqueue(w.store, { kind: 'read', payload: { to: hex(who.id), notice: NOTICE_ID }, now });
const request = (w, requestId) => {
  const row = readRequests(w.store).find((r) => r.request_id === requestId);
  return { requestId, kind: 'read', payload: row.payload, created: row.created };
};
const auditOf = (store, kind) => store.auditLog().filter((e) => e.kind === kind);

function unframe(buffer) {
  const parts = [];
  for (let at = 0; at < buffer.length;) {
    const length = buffer.readUInt32BE(at);
    parts.push(buffer.subarray(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return parts;
}

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

test('the publisher signs and seals a read for the friend, with the id of the notice and nothing else, valid 7 days from the read', T, async (t) => {
  const w = await receiver(t);
  const requestId = queueRead(w);
  w.time.now = NOW + HOUR; // the mailroom comes later
  const id = messageIdFor(requestId);
  assert.deepEqual(await w.handler(request(w, requestId)), { status: 'published', messageId: hex(id) });

  assert.equal(w.google.messages.length, 1);
  const [{ data, attributes }] = w.google.messages;
  assert.deepEqual(attributes, { v: '1', k: 'read', to: idText(B.id), heyfleet: PKG_VERSION });
  assert.throws(() => open(C.xwingSeed, attributes, data), 'only the friend can open it');
  const [signed, ed25519, mldsa, token] = unframe(Buffer.from(open(B.xwingSeed, attributes, data)));
  assert.equal(verifyBoth(signed, { ed25519, mldsa }, cardKeys(A)), true, 'both signatures of this identity');
  assert.equal(token.length, 0);
  const m = decodeSigned(signed);
  assert.deepEqual(
    { ...m, from: hex(m.from), to: hex(m.to), id: hex(m.id), payload: Object.fromEntries(Object.entries(m.payload).map(([k, v]) => [k, hex(v)])) },
    { kind: 'read', from: hex(A.id), to: hex(B.id), id: hex(id), created: NOW, expires: NOW + WEEK, account: ACCOUNT_A, payload: { notice: NOTICE_ID } },
  );
  assert.equal(hex(signed.subarray(-20)), hex(frame(Buffer.from(NOTICE_ID, 'hex'))), 'the id ends the signed bytes');

  const audit = auditOf(w.store, 'read');
  assert.equal(audit.length, 1, 'one line');
  const { time, ...line } = audit[0];
  assert.deepEqual(line, { direction: 'out', id: hex(id), kind: 'read', from: idText(A.id), to: idText(B.id), account: ACCOUNT_A, outcome: 'label only', result: 'published' });
});

test('a read that Google did not take, or perhaps not, stays queued, and the next try is the same message', T, async (t) => {
  const w = await receiver(t);
  const requestId = queueRead(w);
  for (const fail of [REFUSED_BY_GOOGLE, NO_CLEAR_ANSWER]) {
    w.google.fail = fail;
    assert.equal(await w.handler(request(w, requestId)), DEFER);
  }
  assert.equal(await w.drain(), 0, 'the drain leaves the row');
  assert.equal(readRequests(w.store)[0].status, 'pending');
  w.google.fail = null;
  w.time.now = NOW + 2 * DAY;
  assert.equal(await w.drain(), 1);
  assert.deepEqual(readRequests(w.store)[0].result, { status: 'published', messageId: hex(messageIdFor(requestId)) });
  const signed = w.google.messages.map(({ data, attributes }) => hex(unframe(Buffer.from(open(B.xwingSeed, attributes, data)))[0]));
  assert.equal(signed.length, 4, 'four attempts');
  assert.equal(new Set(signed).size, 1, 'one message, so the other side drops a repeat');
  const results = auditOf(w.store, 'read').map((e) => e.result);
  assert.equal(results.length, 4, 'one line for each attempt');
  assert.deepEqual(results.map((r) => r.split(':')[0]), ['not sent', 'outcome unknown', 'outcome unknown', 'published']);
});

test('a read to somebody who is no friend any more is cancelled, and one older than 7 days has expired: nothing goes out', T, async (t) => {
  const w = await receiver(t);
  const toStranger = queueRead(w, { who: C });
  assert.deepEqual(await w.handler(request(w, toStranger)), { status: 'cancelled' });
  const old = queueRead(w);
  w.time.now = NOW + WEEK + 1;
  assert.deepEqual(await w.handler(request(w, old)), { status: 'expired' });
  assert.deepEqual(w.google.messages, []);
  w.time.now = NOW + WEEK - MINUTE;
  assert.equal((await w.handler(request(w, old))).status, 'published', 'contrast: a minute before');
});

test('a read that goes out does not start the 30 minutes of a notice this side sent', T, async (t) => {
  const w = await world(t);
  w.google.fail = REFUSED_BY_GOOGLE;
  const { messageId } = await w.send({}, { status: 'not-sent' });
  w.google.fail = null;
  enqueue(w.store, { kind: 'read', payload: { to: hex(B.id), notice: messageId }, now: NOW });
  assert.equal(await w.drain(), 1);
  assert.equal(sentRow(w.store, messageId).due, null);
});

// ------------------------------------------------------------ the arrival

const reportsReading = (store, who) => store.db.prepare('SELECT reports_reading FROM friends WHERE id = ?').get(idText(who.id))?.reports_reading;
const messageRow = (store, m) => store.db.prepare('SELECT kind, from_id, state FROM messages WHERE message_id = ?').get(m.idHex);

test('a read of a friend is applied once: one log line, one row nobody is shown, the friend counts as one that reports, the notice is settled', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const { messageId } = await w.send();
  assert.equal(reportsReading(w.store, B), 0, 'set-up: nothing came yet');
  const m = readOf(messageId, { created: NOW });
  const [first] = await w.receive([m]);
  assert.deepEqual([first.result, first.kind, first.from, first.messageId], ['applied', 'read', idText(B.id), m.idHex]);
  assert.equal(reportsReading(w.store, B), 1);
  assert.equal(sentRow(w.store, messageId).state, 'read');
  assert.deepEqual({ ...messageRow(w.store, m) }, { kind: 'read', from_id: idText(B.id), state: 'read' });

  const lines = auditOf(w.store, 'read');
  assert.equal(lines.length, 1, 'one line');
  const { direction, id, from: sender, to, account, outcome } = lines[0];
  assert.deepEqual({ direction, id, from: sender, to, account, outcome },
    { direction: 'in', id: m.idHex, from: idText(B.id), to: idText(A.id), account: ACCOUNT_B, outcome: 'label only' });

  const [second] = await w.receive([{ pulled: redeliver(m.pulled, 'ack-again') }]);
  assert.equal(second.result, 'duplicate');
});

test('a read reaches no chat: no hint, nothing in the list, nothing in inbox, and it causes no read', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const { messageId } = await w.send();
  const [result] = await w.receive([readOf(messageId)]);
  assert.equal(result.result, 'applied');
  assert.deepEqual(claimAnnouncements(w.store, { chat: KQ_HOME, now: NOW }), { claimed: 0, unread: 0, hint: null });
  assert.deepEqual(listUnread(w.store, { chat: KQ_HOME, now: NOW }), []);
  assert.equal((await w.inbox()).notices.length, 0);
  assert.deepEqual(readRequests(w.store), []);
});

test('a read for an id this side does not know is applied and settles no other notice', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const { messageId } = await w.send();
  const [result] = await w.receive([readOf(hex(freshId()))]);
  assert.equal(result.result, 'applied');
  assert.equal(reportsReading(w.store, B), 1);
  assert.equal(sentRow(w.store, messageId).state, 'waiting');
});

// Each is refused like a notice would be, and must leave no trace.
const REFUSED = [
  ['signed by other keys', 'signature', (id) => readOf(id, { signer: C })],
  ['with only the Ed25519 signature right', 'signature', (id) => readOf(id, { mlSigner: C })],
  ['at its expiry', 'expired', (id) => readOf(id, { created: NOW - HOUR, expires: NOW })],
  ['valid longer than 7 days', 'lifetime', (id) => readOf(id, { created: NOW, expires: NOW + WEEK + 1 })],
  ['with an id of 15 bytes', 'format', (id) => readOf(id, { payload: { notice: Buffer.alloc(15) } })],
  ['sealed as a notice', 'kind', (id) => readOf(id, { attrs: { k: 'notice' } })],
  ['of somebody who is no friend', 'not-friends', (id) => readOf(id, { from: C })],
];
for (const [what, reason, build] of REFUSED) {
  test(`a read ${what} is refused (${reason}): it settles nothing and does not make the friend one that reports`, T, async (t) => {
    const w = await world(t, { reporting: [] });
    putCard(w.store, C);
    const { messageId } = await w.send();
    const m = build(messageId);
    const [result] = await w.receive([m]);
    assert.deepEqual([result.result, result.reason], ['refused', reason]);
    assert.equal(messageRow(w.store, m), undefined);
    assert.equal(reportsReading(w.store, B), 0);
    assert.equal(sentRow(w.store, messageId).state, 'waiting');
    assert.equal(w.store.auditLog().filter((e) => e.direction === 'in').length, 1, 'one line');
  });
}

test('a read of somebody only added, not a friend yet, is refused and does not wait', T, async (t) => {
  const w = await world(t, { reporting: [] });
  putCard(w.store, C);
  addOn(w.store, A, C);
  const [result] = await w.receive([readOf(hex(freshId()), { from: C })]);
  assert.deepEqual([result.result, result.reason], ['refused', 'not-friends']);
  assert.equal(w.store.db.prepare('SELECT count(*) AS n FROM pending').get().n, 0);
});

test('after the friend was removed and added again, a read from before the removal is stale; a later one counts', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const removed = NOW + MINUTE;
  removeFriend(w.store, { peerId: B.id, now: removed });
  befriendOn(w.store, A, B, { now: NOW + 2 * MINUTE, card: false });
  w.time.now = NOW + 3 * MINUTE;
  for (const created of [NOW, removed]) {
    const [old] = await w.receive([readOf(hex(freshId()), { created })]);
    assert.deepEqual([old.result, old.reason], ['refused', 'stale'], `created ${created - removed} ms from the removal`);
  }
  assert.equal(reportsReading(w.store, B), 0);
  const [result] = await w.receive([readOf(hex(freshId()), { created: removed + 1 })]);
  assert.equal(result.result, 'applied');
});
