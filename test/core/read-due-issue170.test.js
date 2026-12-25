// The time to be read starts with the first attempt that may have reached
// Google, in the transaction that records the attempt (2026-12-22: a mailroom
// that stopped or lost its lease during the attempt left the notice with no
// time for ever; nobody was told, and `send` said that the receiver had never
// reported reading).
// Spec: openspec message-delivery, "The sender is told when nobody read a
//   notice", the first paragraph and "The mailroom stops during the attempt".
//
// `during` of the fake Google runs while a publish is in flight: the attempt is
// recorded, its outcome is not (helpers/read-report.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LEASE_LOST } from '../../core/lease.js';
import { NOW, MINUTE, HOUR, hex } from './helpers/messages.js';
import { HALF_HOUR, world, readOf, freshId, sentRow, sentRows, REFUSED_BY_GOOGLE, NO_CLEAR_ANSWER } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const DUE = NOW + HALF_HOUR; // of a notice first tried at NOW
const TOLD = /If nobody reads it within 30 minutes, Heyfleet tells kq\/home here\./;
// 2026-12-22: after a first read "has not reported reading so far" was not true
// any more; the line now gives the real reason why the sender is not told.
const NOT_TOLD = /This receiver first reported reading a notice after the first try of this one, so you are not told if nobody reads it; silence says nothing\./;
const countedAt = (at) => [{ at: at - 5 * MINUTE }, { at }];
const reportIds = (w) => w.reports().map((r) => r.message_id);

// Notes the time to be read while each publish is in flight.
function dueInFlight(w) {
  const seen = [];
  w.google.during = () => {
    seen.push(sentRows(w.store)[0].due);
  };
  return seen;
}

// A notice whose mailroom dies while Google has the message: that publish
// never ends for it. The answer of `send` came before, with no outcome.
async function crashDuringAttempt(w) {
  w.mailroom = false;
  const { messageId } = await w.send({}, { status: 'unknown', tools: w.toolsWith({ submitTimeoutMs: 20 }) });
  const inFlight = Promise.withResolvers();
  w.google.during = () => {
    inFlight.resolve();
    return new Promise(() => {});
  };
  w.drain().catch((error) => w.errors.push(error));
  await inFlight.promise;
  w.google.during = null;
  assert.equal(w.google.messages.length, 1, 'set-up: one attempt went out');
  return messageId;
}

test('The mailroom stops during the attempt: the next one publishes the notice again, its time counts from the first attempt, and one report comes', T, async (t) => {
  const w = await world(t);
  const messageId = await crashDuringAttempt(w);
  const next = await w.takeOver();
  w.time.now = NOW + 5 * MINUTE;
  await next.drain();
  assert.equal(w.google.messages.length, 2, 'set-up: it was published again');
  assert.equal(sentRow(w.store, messageId).due, DUE);

  const again = await w.send({ to: undefined, body: undefined, retry: messageId });
  assert.equal(again.messageId, messageId);
  assert.match(again.text, TOLD);

  const { seen } = await w.run([{ at: NOW + 20 * MINUTE }, { at: DUE - 1 }, { at: DUE }, { at: DUE + HOUR }], { lease: next.lease });
  assert.deepEqual(seen, [0, 0, 0, 1, 1]);
  assert.deepEqual(reportIds(w), [`report-${messageId}`]);
});

test('a mailroom that stops during the attempt before the first read of its receiver leaves the notice unjudged, also when it goes out again after that read', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const messageId = await crashDuringAttempt(w);
  const next = await w.takeOver();
  w.time.now = NOW + 5 * MINUTE;
  await w.run([{ at: NOW + 5 * MINUTE, give: [readOf(hex(freshId()), { created: NOW + 4 * MINUTE })] }], { lease: next.lease });
  await next.drain();
  assert.equal(w.google.messages.length, 2, 'set-up: it was published again');
  assert.equal(sentRow(w.store, messageId).due, null);
  await w.run([...countedAt(DUE + HOUR)], { lease: next.lease });
  assert.deepEqual(reportIds(w), []);
});

test('a takeover while the publish is in flight: the time counts from the first attempt, and send says that the sender is told', T, async (t) => {
  const w = await world(t);
  const inFlight = [];
  let next;
  w.google.during = async () => {
    inFlight.push(sentRows(w.store)[0].due);
    if (next) return;
    next = await w.takeOver();
    w.time.now = NOW + 5 * MINUTE;
    await next.drain();
  };
  // The first mailroom learns that it lost the lease when its publish ends.
  const lost = [];
  const tools = w.toolsWith({ kick: () => w.drain().catch((error) => lost.push(error.code)) });
  const out = await w.send({}, { tools });
  assert.equal(w.google.messages.length, 2, 'set-up: both mailrooms published it');
  assert.deepEqual(inFlight, [DUE, DUE]);
  assert.equal(sentRow(w.store, out.messageId).due, DUE);
  assert.match(out.text, TOLD);
  await w.run(countedAt(DUE + MINUTE), { lease: next.lease });
  assert.deepEqual(reportIds(w), [`report-${out.messageId}`]);
  assert.deepEqual(lost, [LEASE_LOST], 'set-up: the first mailroom had lost the lease');
});

test('the attempt and the start of the time are one transaction: when the time cannot be written, no attempt is recorded and nothing goes out', T, async (t) => {
  const w = await world(t);
  w.store.db.exec(`CREATE TRIGGER no_due BEFORE UPDATE OF due ON sent WHEN NEW.due IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'the test lets no time be written'); END`);
  w.mailroom = false;
  const { messageId } = await w.send({}, { status: 'unknown', tools: w.toolsWith({ submitTimeoutMs: 20 }) });
  await w.drain().catch(() => {});
  assert.equal(w.google.messages.length, 0, 'nothing went out');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE message_id = ?').get(messageId).n, 0);
});

test('a definite refusal takes the time back; a later retry that goes out starts it anew', T, async (t) => {
  const w = await world(t);
  const inFlight = dueInFlight(w);
  w.google.fail = REFUSED_BY_GOOGLE;
  const { messageId } = await w.send({}, { status: 'not-sent' });
  assert.deepEqual(inFlight, [DUE], 'while it was tried it may have been out');
  assert.equal(sentRow(w.store, messageId).due, null, 'Google refused it: it never went out');
  await w.run(countedAt(DUE + MINUTE));
  assert.deepEqual(reportIds(w), [], 'and is not reported');

  w.google.fail = null;
  w.time.now = NOW + HOUR;
  const again = await w.send({ to: undefined, body: undefined, retry: messageId });
  assert.match(again.text, TOLD);
  assert.deepEqual(inFlight, [DUE, NOW + HOUR + HALF_HOUR]);
  assert.equal(sentRow(w.store, messageId).due, NOW + HOUR + HALF_HOUR);
});

test('an unknown outcome keeps the time of the first attempt, also when a retry goes out', T, async (t) => {
  const w = await world(t);
  const inFlight = dueInFlight(w);
  w.google.fail = NO_CLEAR_ANSWER;
  const { messageId } = await w.send({}, { status: 'unknown' });
  assert.equal(sentRow(w.store, messageId).due, DUE);
  w.google.fail = null;
  w.time.now = NOW + 20 * MINUTE;
  await w.send({ to: undefined, body: undefined, retry: messageId });
  assert.deepEqual(inFlight, [DUE, DUE]);
  assert.equal(sentRow(w.store, messageId).due, DUE);
});

test('an unknown outcome before the first read of its receiver stays unjudged on every retry after that read, refused or published', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const inFlight = dueInFlight(w);
  w.google.fail = NO_CLEAR_ANSWER;
  const { messageId } = await w.send({}, { status: 'unknown' });
  const [first] = await w.receive([readOf(hex(freshId()), { created: NOW })]);
  assert.equal(first.result, 'applied', 'set-up: the first read');

  w.google.fail = REFUSED_BY_GOOGLE;
  await w.send({ to: undefined, body: undefined, retry: messageId }, { status: 'unknown' });
  w.google.fail = null;
  const out = await w.send({ to: undefined, body: undefined, retry: messageId });
  assert.match(out.text, NOT_TOLD);
  assert.deepEqual(inFlight, [null, null, null]);
  assert.equal(sentRow(w.store, messageId).due, null);
});

test('a refusal after an earlier unknown outcome keeps the first time: the first copy may be out', T, async (t) => {
  const w = await world(t);
  w.google.fail = NO_CLEAR_ANSWER;
  const { messageId } = await w.send({}, { status: 'unknown' });
  w.google.fail = REFUSED_BY_GOOGLE;
  w.time.now = NOW + 10 * MINUTE;
  await w.send({ to: undefined, body: undefined, retry: messageId }, { status: 'unknown' });
  assert.equal(sentRow(w.store, messageId).due, DUE);
  await w.run(countedAt(DUE + MINUTE));
  assert.deepEqual(reportIds(w), [`report-${messageId}`]);
});
