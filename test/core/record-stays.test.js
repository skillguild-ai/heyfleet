// What both sides keep, and that removing a friend deletes none of it (step 2
// of the change hand-over-jobs-with-trust-per-friend).
// Spec: message-delivery "Both sides keep a record" (the columns only; the tool
//   `log` comes with a later step), "The end of a job travels back"; design.md
//   decisions 8 and 23; secure-messages "A version from before the seventh
//   kind", as far as this version is concerned.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../core/store.js';
import { removeFriend } from '../../core/friends.js';
import { readInbox } from '../../core/notices.js';
import { runOutbox } from '../../core/outbox.js';
import { A, B, C, NOW, SECOND, MINUTE, DAY, notice } from './helpers/messages.js';
import { befriendOn, codeOf } from './helpers/peers.js';
import { scratch } from './helpers/procs.js';
import { SCHEMA_052 } from './helpers/schema-0.5.2.js';
import { KQ_HOME, world, readOf } from './helpers/read-report.js';
import {
  jobFrom, endFrom, queueJob, jobsCard, opened, messageRow, sentRowOf, outboxOf, columnsOf,
} from './helpers/ends.js';

const T = { timeout: 30_000 };
const RECORD_COLUMNS = {
  read_at: 'INTEGER', start: 'TEXT', start_at: 'INTEGER', ended: 'TEXT', ended_at: 'INTEGER', result: 'TEXT', removed: 'INTEGER',
};
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const NEW = Object.keys(RECORD_COLUMNS);

// ------------------------------------------------------------ the columns

test('messages and sent have the columns of the record', (t) => {
  const s = scratch(t, 'record-');
  const store = openStore(path.join(s.dir, 'store.db'));
  s.onCleanup(() => store.close());
  for (const table of ['messages', 'sent']) {
    assert.deepEqual(pick(columnsOf(store, table), NEW), RECORD_COLUMNS, table);
  }
});

test('a store made by 0.5.2 gets the columns when it is opened, and keeps its rows, with nothing known of them', (t) => {
  const s = scratch(t, 'record-');
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec(SCHEMA_052);
  old.prepare(`INSERT INTO messages (message_id, kind, from_id, from_bot, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state)
    VALUES ('aa', 'notice', 'idb', 'kq-b', 'kq', '', 'owner/mac-b/codex/kq-b', 'read before', 1, 2, 'b@example.com', 'none', 1, 'read'),
           ('bb', 'notice', 'idb', 'kq-b', 'kq', '', 'owner/mac-b/codex/kq-b', 'not read', 3, 4, 'b@example.com', 'none', 0, 'unread')`).run();
  old.prepare(`INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat, due, state)
    VALUES ('cc', 'r1', 'idb', 'kq', '', 5, 'read'), ('dd', 'r2', 'idb', 'kq', 'review', NULL, 'waiting')`).run();
  const before = {
    messages: old.prepare('SELECT * FROM messages ORDER BY message_id').all().map((r) => ({ ...r })),
    sent: old.prepare('SELECT * FROM sent ORDER BY message_id').all().map((r) => ({ ...r })),
  };
  old.close();
  const store = openStore(file);
  s.onCleanup(() => store.close());
  for (const table of ['messages', 'sent']) {
    assert.deepEqual(pick(columnsOf(store, table), NEW), RECORD_COLUMNS, table);
    const rows = store.db.prepare(`SELECT * FROM ${table} ORDER BY message_id`).all().map((r) => ({ ...r }));
    assert.equal(rows.length, before[table].length, `${table}: every row kept`);
    rows.forEach((row, i) => {
      assert.deepEqual(pick(row, NEW), Object.fromEntries(NEW.map((k) => [k, null])), `${table} ${row.message_id}: nothing known`);
      assert.deepEqual(pick(row, Object.keys(before[table][i])), before[table][i], `${table} ${row.message_id}: as it was`);
    });
  }
  store.close();
  const again = openStore(file);
  s.onCleanup(() => again.close());
  assert.equal(again.db.prepare('SELECT count(*) AS n FROM sent').get().n, 2, 'opened a second time');
});

// ------------------------------------------------------------ reading, on the receiving side

test('read_at is set when a message is first read by inbox, and not changed by a later reading', T, async (t) => {
  const w = await world(t);
  const [r] = await w.receive([notice({ n: 0x41, toBot: 'kq', wake: true, created: NOW - SECOND, expires: NOW + DAY })]);
  assert.equal(r.result, 'stored');
  const id = Buffer.alloc(16, 0x41).toString('hex');
  assert.equal(messageRow(w.store, id).read_at, null, 'unread');
  w.time.now = NOW + MINUTE;
  await w.inbox();
  assert.equal(messageRow(w.store, id).read_at, NOW + MINUTE);
  w.time.now = NOW + 5 * MINUTE;
  const again = await w.tools.inbox({ id }, { chat: KQ_HOME });
  assert.equal(again.notices[0]?.messageId, id, 'read again by its id');
  assert.equal(messageRow(w.store, id).read_at, NOW + MINUTE);
});

test('read_at of a job is set by readInbox as by inbox, and a job keeps the byte wake 2 in its row', T, async (t) => {
  const w = await world(t);
  const job = jobFrom();
  await w.receive([job]);
  assert.equal(messageRow(w.store, job.idHex).wake, 2);
  readInbox(w.store, { chat: KQ_HOME, now: NOW + 2 * MINUTE });
  assert.deepEqual(pick(messageRow(w.store, job.idHex), ['state', 'read_at', 'ended', 'start']), { state: 'read', read_at: NOW + 2 * MINUTE, ended: null, start: null });
});

test('read_at of a job that is ended unread is the time of its end', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  w.mailroom = false;
  const job = jobFrom();
  await w.receive([job]);
  w.time.now = NOW + 3 * MINUTE;
  assert.equal((await w.tools.send({ ends: job.idHex, outcome: 'done' }, { chat: KQ_HOME })).status, 'ended');
  assert.equal(messageRow(w.store, job.idHex).read_at, NOW + 3 * MINUTE);
});

// ------------------------------------------------------------ removing a friend

test('removing a friend deletes no row of sent: it marks that friend\'s rows, and leaves another friend\'s', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  const notice1 = await w.send();
  const job = queueJob(w.store);
  const toC = await w.send({ to: 'owner/mac-c/orca/ops' });
  removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
  assert.equal(sentRowOf(w.store, notice1.messageId).removed, NOW + MINUTE);
  assert.equal(sentRowOf(w.store, job.messageId).removed, NOW + MINUTE);
  assert.equal(sentRowOf(w.store, toC.messageId).removed, null);
  assert.equal(w.store.db.prepare('SELECT count(*) AS n FROM sent').get().n, 3);
});

test('a settled job keeps its end through the removal', T, async (t) => {
  const w = await world(t);
  w.mailroom = false;
  const job = queueJob(w.store);
  await w.drain();
  await w.receive([endFrom(job.messageId, { outcome: 'done', result: 'all green' })]);
  const before = sentRowOf(w.store, job.messageId);
  removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
  const after = sentRowOf(w.store, job.messageId);
  // due only schedules the report that nobody read it; it is no part of the record.
  const kept = ['message_id', 'request_id', 'to_id', 'state', ...NEW.filter((k) => k !== 'removed')];
  assert.deepEqual(pick(after, kept), pick(before, kept), 'the record as it was, with the mark');
  assert.equal(after.removed, NOW + MINUTE);
});

test('unread messages of the removed friend are marked as never read: state read, removed, no read_at; read ones keep everything', T, async (t) => {
  const w = await world(t);
  w.mailroom = false;
  await w.receive([notice({ n: 0x51, toBot: 'kq', wake: true, created: NOW - 2 * SECOND, expires: NOW + DAY })]);
  const read = Buffer.alloc(16, 0x51).toString('hex');
  readInbox(w.store, { chat: KQ_HOME, now: NOW });
  const readBefore = messageRow(w.store, read);
  const job = jobFrom();
  await w.receive([job, notice({ n: 0x52, toBot: 'kq', wake: false, created: NOW - SECOND, expires: NOW + DAY })]);
  const plain = Buffer.alloc(16, 0x52).toString('hex');
  const reads = outboxOf(w.store, 'read').length;
  removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
  for (const id of [job.idHex, plain]) {
    assert.deepEqual(pick(messageRow(w.store, id), ['state', 'removed', 'read_at']), { state: 'read', removed: NOW + MINUTE, read_at: null }, id);
  }
  assert.deepEqual(messageRow(w.store, read), readBefore, 'a read one keeps everything');
  assert.notEqual(messageRow(w.store, job.idHex).body, null, 'the text is kept');
  assert.equal(outboxOf(w.store, 'read').filter((r) => r.status === 'pending').length, reads - 1, 'the read still queued for it is cancelled; none is added');
});

test('an unread end of the removed friend is marked as never read too, and inbox shows nothing of it', T, async (t) => {
  const w = await world(t);
  w.mailroom = false;
  const job = queueJob(w.store);
  await w.drain();
  await w.receive([endFrom(job.messageId, { outcome: 'done', result: 'all green' })]);
  assert.equal(messageRow(w.store, `end-${job.messageId}`).state, 'unread', 'set-up');
  removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
  assert.deepEqual(pick(messageRow(w.store, `end-${job.messageId}`), ['state', 'removed', 'read_at']), { state: 'read', removed: NOW + MINUTE, read_at: null });
  assert.equal((await w.inbox()).notices.length, 0);
});

test('a pending end to the removed friend is cancelled, as a read is', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  jobsCard(w.store, B);
  jobsCard(w.store, C);
  w.mailroom = false;
  const fromB = jobFrom();
  const fromC = jobFrom({ from: C, fromBot: 'ops', replyTo: 'owner/mac-c/orca/ops/home' });
  await w.receive([fromB, fromC]);
  for (const job of [fromB, fromC]) {
    assert.equal((await w.tools.send({ ends: job.idHex, outcome: 'done' }, { chat: KQ_HOME })).status, 'ended');
  }
  removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
  const ends = Object.fromEntries(outboxOf(w.store, 'end').map((r) => [r.payload.notice, [r.status, r.result]]));
  assert.deepEqual(ends, { [fromB.idHex]: ['done', { status: 'cancelled' }], [fromC.idHex]: ['pending', null] });
  assert.equal(messageRow(w.store, fromB.idHex).ended, 'done', 'the own record keeps the end');
  await w.drain();
  assert.deepEqual(w.google.messages.filter((m) => m.attributes.k === 'end').map((m) => opened(m, C).message.payload.outcome), ['done'], 'only the end to C goes out');
});

test('the friends tool removes by marking, too', T, async (t) => {
  const w = await world(t);
  const sent = await w.send();
  const out = await w.tools.friends({ action: 'remove', code: codeOf(B) });
  assert.equal(out.status, 'removed', out.text);
  assert.equal(sentRowOf(w.store, sent.messageId).removed, NOW);
});

test('after a removal, and after the friend is added again, nothing that arrives counts for the old rows, and inbox shows nothing of them', T, async (t) => {
  const w = await world(t);
  w.mailroom = false;
  const job = queueJob(w.store);
  await w.drain();
  await w.receive([notice({ n: 0x61, toBot: 'kq', wake: true, created: NOW - SECOND, expires: NOW + DAY })]);
  removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
  const before = sentRowOf(w.store, job.messageId);
  w.time.now = NOW + 2 * MINUTE;
  const [late] = await w.receive([endFrom(job.messageId, { created: NOW + 2 * MINUTE })]);
  assert.equal(late.result, 'refused', 'no friend now');
  befriendOn(w.store, A, B, { now: NOW + 3 * MINUTE, card: false });
  w.time.now = NOW + 4 * MINUTE;
  await w.receive([readOf(job.messageId, { created: NOW + 4 * MINUTE })]);
  await w.receive([endFrom(job.messageId, { created: NOW + 4 * MINUTE, outcome: 'done', result: 'after the new add' })]);
  assert.deepEqual(sentRowOf(w.store, job.messageId), before, 'the old row as the removal left it');
  assert.equal(messageRow(w.store, `end-${job.messageId}`), undefined);
  assert.equal((await w.inbox()).notices.length, 0, 'inbox shows nothing of that friend from before');
});

// ------------------------------------------------------------ older versions beside this one

// The checks with which 0.5.2 begins on a pulled message, as they stand in that
// version: the kinds it knows, and its byte wake.
const KINDS_052 = new Set(['hello', 'accept', 'rotate', 'notice', 'read']);

test('A version from before the seventh kind: the end we publish says its kind outside the seal, which 0.5.2 does not know', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  w.mailroom = false;
  const job = jobFrom();
  await w.receive([job]);
  await w.tools.send({ ends: job.idHex, outcome: 'done' }, { chat: KQ_HOME });
  await w.drain();
  const end = w.google.messages.find((m) => m.attributes.k === 'end');
  assert.ok(end, 'published');
  assert.equal(end.attributes.v, '1', 'the version as before');
  assert.equal(KINDS_052.has(end.attributes.k), false, 'refused there as an unknown kind');
});

test('A version from before the seventh kind: a job we publish carries the byte wake 2, which 0.5.2 refuses ("wake must be 0 or 1")', T, async (t) => {
  const w = await world(t);
  w.mailroom = false;
  queueJob(w.store);
  await w.drain();
  const { signed, message } = opened(w.google.messages.at(-1), B);
  const wake = signed[signed.length - (4 + Buffer.byteLength(message.payload.body, 'utf8')) - 1];
  assert.ok(wake > 1);
});

test('an old mailroom of 0.5.2 closes a queued end as not sent: the own record keeps the end, and this version does not take it up again', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  w.mailroom = false;
  const job = jobFrom();
  await w.receive([job]);
  await w.tools.send({ ends: job.idHex, outcome: 'done', body: 'ok' }, { chat: KQ_HOME });
  // Its publisher's answer to a kind it does not know. It takes the read too.
  await runOutbox(w.lease, async ({ kind }) => (kind === 'end' ? { status: 'not-sent', reason: 'unknown request kind' } : { status: 'published' }));
  assert.deepEqual(outboxOf(w.store, 'end').map((r) => [r.status, r.result]), [['done', { status: 'not-sent', reason: 'unknown request kind' }]]);
  assert.equal(await w.drain(), 0, 'not taken up again');
  assert.deepEqual(pick(messageRow(w.store, job.idHex), ['ended', 'result']), { ended: 'done', result: 'ok' });
});
