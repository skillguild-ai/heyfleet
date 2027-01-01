// Tests of asking again while a friend add is unanswered.
// Written by a separate test author before the implementation, against
// the public interface of core/friends.js and core/receive.js.
//
// Tested through the top public seams: settleWaiting, receiveBatch,
// startMailroom, createPublisher, runOutbox, addFriend, removeFriend,
// receiveHello, receiveAccept, isFriend, getFriend, with real SQLite stores
// under <repo>/.tmp, real leases, the in-memory fakeGoogle Pub/Sub, and a
// test-controlled clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { enqueue, runOutbox } from '../../core/outbox.js';
import { createPublisher, messageIdFor } from '../../core/publisher.js';
import { receiveBatch, settleWaiting } from '../../core/receive.js';
import { startMailroom } from '../../core/mailroom.js';
import {
  addFriend,
  removeFriend,
  receiveHello,
  receiveAccept,
  receiveRotate,
  confirmRotation,
  isFriend,
  getFriend,
  idText,
} from '../../core/friends.js';
import { cardKeys, readCard } from '../../core/directory.js';
import { open } from '../../core/seal.js';
import { encodeSigned, decodeSigned } from '../../core/wire.js';
import { signBoth } from '../../core/signature.js';
import { PubSubError } from '../../core/pubsub.js';
import { scratch } from './helpers/procs.js';
import { fakeGoogle } from './helpers/google.js';
import {
  A,
  B,
  C,
  B2,
  T0,
  MINUTE,
  HOUR,
  DAY,
  WEEK,
  HEX32,
  ACCOUNT_A,
  ACCOUNT_B,
  ACCOUNT_C,
  ADDRESS,
  certs,
  hex,
  mid,
  req,
  seedsOf,
  frame,
  codeRaw,
  selfOf,
  identity,
  leaseLost,
} from './helpers/messages.js';
import { peer, codeOf, putCard, rowsOfKind } from './helpers/peers.js';

const SIX_HOURS = 6 * HOUR;
const T = { timeout: 30_000 };
const PROJECT = 'heyfleet-test';
// No test here is about a take-over, so the time for it is far longer than a busy
// machine stands still: a live holder keeps its lease, and only a release frees it.
const FAST = {
  takeoverMs: 600_000,
  renewMs: 100,
  acquireEveryMs: 30,
  pollMs: 20,
  retryMs: 100,
  minEmptyGapMs: 10,
};
const NO_TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('no access token in these tests');
  },
};

const D = peer(0xd1, 'owner/mac-d/antigravity', 'd-msg@my-gcp-project.iam.gserviceaccount.com');
const A2 = { ...identity(0x52), id: A.id }; // A's id with rotated keys
const B3 = { ...identity(0x53), id: B.id }; // B's id with rotated keys (distinct from B and B2)

const ACCOUNT_BY = new Map([
  [A, ACCOUNT_A],
  [B, ACCOUNT_B],
  [C, ACCOUNT_C],
  [D, 'd-msg@my-gcp-project.iam.gserviceaccount.com'],
]);

// Moves the test's clock, a small step and a turn of the event loop at a time,
// until done() says yes (2027-01-01). A mailroom waits on timers only, over a
// store and a fake Google in this process, so what is due has run by the next
// turn, however busy the machine is. One that never gets there fails here, by
// assertion, after a set number of steps.
async function onTheClock(t, done, what, { ms = 5000 } = {}) {
  for (let passed = 0; passed < ms; passed += 10) {
    if (done()) return;
    t.mock.timers.tick(10);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`${what} did not happen in ${ms} ms of the test's clock`);
}

// What `promise` gives, with the clock moved until it does.
async function gives(t, promise, what) {
  let outcome;
  promise.then((value) => { outcome = { value }; }, (error) => { outcome = { error }; });
  await onTheClock(t, () => outcome, what);
  if (outcome.error) throw outcome.error;
  return outcome.value;
}

// stop() of a mailroom, whose loops end their waits only as the clock moves.
const stopOnTheClock = (t, mailroom, what) => gives(t, mailroom.stop(), what);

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

function openSealed(receiver, { data, attributes }) {
  const parts = unframe(open(receiver.xwingSeed, attributes, data));
  return { parts, signed: parts[0], message: decodeSigned(parts[0]) };
}

// Multi-peer test world on one shared clock and one in-memory fakeGoogle.
function makeWorld(t, { start = T0 } = {}) {
  const s = scratch(t, 'issue131-');
  const google = fakeGoogle({ emptyWaitMs: 5 });
  let now = start;
  const clock = () => now;
  const nodes = new Map();

  function addNode(who, { label, acquire = true } = {}) {
    const name = label ?? idText(who.id).slice(0, 8);
    const file = path.join(s.dir, `${name}.db`);
    const store = openStore(file, { now: clock });
    s.onCleanup(() => store.close());
    const lease = new Lease(store, { holder: name, renewMs: 60_000 });
    s.onCleanup(() => lease.release());
    if (acquire) assert.equal(lease.tryAcquire(), true, `${name} takes its lease`);
    const inbox = `inbox-${idText(who.id)}`;
    const dir = `dir-${idText(who.id)}`;
    google.addSubscription(inbox);
    google.addSubscription(dir);
    const pubsub = google.client(name);
    const node = {
      name,
      file,
      store,
      lease,
      identity: who,
      account: ACCOUNT_BY.get(who),
      address: ADDRESS.get(who),
      inbox,
      dir,
      pubsub,
    };
    nodes.set(who, node);
    return node;
  }

  function exchangeCards(node1, node2, { cardNow = start - DAY } = {}) {
    putCard(node1.store, node2.identity, { now: cardNow });
    putCard(node2.store, node1.identity, { now: cardNow });
  }

  async function settle(node, { identity: idOverride = node.identity, now: at = now } = {}) {
    return settleWaiting({ lease: node.lease, identity: idOverride, now: at, certs });
  }

  async function drain(node, { identity: idOverride = node.identity, pubsub = node.pubsub, now: at = now } = {}) {
    const handler = createPublisher({
      lease: node.lease,
      identity: idOverride,
      pubsub,
      account: node.account,
      tokens: NO_TOKENS,
      clock: () => at,
    });
    return runOutbox(node.lease, handler);
  }

  async function pullAndReceive(node, { identity: idOverride = node.identity, pubsub = node.pubsub, now: at = now } = {}) {
    if (google.queued(node.inbox) === 0) return { results: [], counts: { received: 0, stored: 0, applied: 0, waiting: 0, duplicate: 0, refused: 0, temporary: 0 } };
    const batch = await pubsub.pull(node.inbox);
    if (batch.length === 0) return { results: [], counts: { received: 0, stored: 0, applied: 0, waiting: 0, duplicate: 0, refused: 0, temporary: 0 } };
    return receiveBatch({
      lease: node.lease,
      pubsub,
      subscription: node.inbox,
      identity: idOverride,
      batch,
      now: at,
      certs,
    });
  }

  // Pulls and acknowledges everything currently queued in `node.inbox` so it is
  // lost in transit (returns the dropped pulled messages for inspection).
  async function dropInbox(node) {
    if (google.queued(node.inbox) === 0) return [];
    const dropper = google.client(`drop-${node.name}`);
    const batch = await dropper.pull(node.inbox);
    if (batch.length > 0) await dropper.acknowledge(node.inbox, batch.map((m) => m.ackId));
    return batch;
  }

  return {
    s,
    google,
    get now() { return now; },
    set now(v) { now = v; },
    advance(ms) { now += ms; return now; },
    clock,
    addNode,
    exchangeCards,
    settle,
    drain,
    pullAndReceive,
    dropInbox,
  };
}

// Sets up the common starting point: A adds B (request R1), A publishes hello 1,
// B receives it, B adds A (becoming friend and queueing accept 1), B publishes
// accept 1, and accept 1 is lost in transit.
async function setupLostAccept(w, a, b) {
  w.exchangeCards(a, b);
  const { request: r1 } = addFriend(a.store, {
    self: selfOf(a.identity),
    peer: { id: b.identity.id, code: codeRaw(b.identity) },
    now: w.now,
  });
  await w.drain(a);
  const recvHello = await w.pullAndReceive(b);
  assert.equal(recvHello.results[0]?.reason, 'kept', 'setup: B keeps A hello #1');

  const bAdd = addFriend(b.store, {
    self: selfOf(b.identity),
    peer: { id: a.identity.id, code: codeRaw(a.identity) },
    now: w.now,
  });
  assert.equal(bAdd.outcome, 'friend', 'setup: B becomes friend with A');
  await w.drain(b);

  const dropped = await w.dropInbox(a);
  const droppedAccepts = dropped.filter((m) => m.attributes.k === 'accept');
  assert.equal(droppedAccepts.length, 1, 'setup: B first accept was published and then lost');
  assert.equal(isFriend(b.store, a.identity.id), true, 'setup: B says friend');
  assert.equal(isFriend(a.store, b.identity.id), false, 'setup: A still says added');
  assert.equal(rowsOfKind(b.store, 'accept').length, 1, 'setup: B has one accept row');
  assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'done', 'setup: B accept row is done');
  return r1;
}

const hellosTo = (store, peerIdentity) =>
  rowsOfKind(store, 'hello').filter((r) => r.payload.to === hex(peerIdentity.id));

// ============================================================ lost accept & 6h boundary

test('lost accept — no ask before 6h, asks at 6h with same request, B answers while already friend, A becomes friend, no more asks after', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  const r1 = await setupLostAccept(w, a, b);

  const firstHelloRow = hellosTo(a.store, B)[0];
  const firstHelloMsgId = hex(messageIdFor(firstHelloRow.request_id));
  const friendBefore = getFriend(a.store, B.id);

  // Just before the 6-hour boundary: no second ask.
  w.now = T0 + SIX_HOURS - 1;
  const beforeOut = await w.settle(a);
  assert.deepEqual(beforeOut, { applied: 0, refused: 0, expired: 0 });
  await w.drain(a);
  assert.equal(hellosTo(a.store, B).length, 1, 'no second ask at 6h - 1ms');
  assert.equal(w.google.queued(b.inbox), 0, 'nothing published to B at 6h - 1ms');

  // Exactly at the 6-hour boundary: one new hello row queued with fresh request_id, same request.
  w.now = T0 + SIX_HOURS;
  const atOut = await w.settle(a);
  assert.deepEqual(atOut, { applied: 0, refused: 0, expired: 0 }, 'settleWaiting return shape unchanged');
  const aHellos = hellosTo(a.store, B);
  assert.equal(aHellos.length, 2, 'a second hello is queued at exactly 6h');
  const second = aHellos[1];
  assert.equal(second.status, 'pending');
  assert.match(second.request_id, HEX32, 'fresh 32-char lowercase hex request_id');
  assert.notEqual(second.request_id, firstHelloRow.request_id, 'new request_id for the repeated ask');
  assert.deepEqual(second.payload, {
    to: hex(B.id),
    request: r1,
    senderCode: hex(codeRaw(A)),
    receiverCode: hex(codeRaw(B)),
  }, 'repeated ask names the same outstanding_request and current codes');
  assert.deepEqual(getFriend(a.store, B.id), friendBefore, 'friends row is unchanged by askAgain');

  // A publishes the repeated ask with a new message id.
  await w.drain(a);
  assert.equal(hellosTo(a.store, B)[1].status, 'done');
  const publishedHellos = a.pubsub.publishes.filter((p) => p.topic === 'messages' && p.messages[0].attributes.k === 'hello');
  assert.equal(publishedHellos.length, 2, 'A published two hellos');
  const secondHelloMsg = openSealed(B, publishedHellos[1].messages[0]).message;
  assert.notEqual(hex(secondHelloMsg.id), firstHelloMsgId, 'repeated ask has a new message id');
  assert.equal(hex(secondHelloMsg.payload.request), r1, 'wire hello names the same request');

  // B already says friend, receives the repeated ask, and answers again.
  const bRecv = await w.pullAndReceive(b);
  assert.equal(bRecv.results.length, 1);
  assert.equal(bRecv.results[0].result, 'applied');
  assert.equal(bRecv.results[0].reason, 'already-friends');
  const bAccepts = rowsOfKind(b.store, 'accept');
  assert.equal(bAccepts.length, 1, 'still one accept row on B');
  assert.equal(bAccepts[0].status, 'pending', 'done accept row reopened to pending');
  assert.equal(bAccepts[0].result, null, 'reopened accept row clears result');
  assert.equal(bAccepts[0].created, T0 + SIX_HOURS, 'reopened accept row updates created to now');

  await w.drain(b);
  assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'done', 'B published the second accept');

  // A receives B's answer and becomes a friend.
  const aRecv = await w.pullAndReceive(a);
  assert.equal(aRecv.results.length, 1);
  assert.equal(aRecv.results[0].result, 'applied');
  assert.equal(aRecv.results[0].reason, 'friend');
  assert.equal(isFriend(a.store, B.id), true, 'A is now a friend');

  // Advancing 6h and 12h after becoming a friend queues no more asks.
  w.advance(SIX_HOURS);
  await w.settle(a);
  w.advance(SIX_HOURS);
  await w.settle(a);
  await w.drain(a);
  assert.equal(hellosTo(a.store, B).length, 2, 'no more asks queued after A becomes a friend');
  assert.equal(w.google.queued(b.inbox), 0, 'nothing further sent to B');
});

// ============================================================ two apps never open at the same time

test('two apps never open at the same time — A asks a 2nd and 3rd time before reading the answer to the 1st ask, and becomes friend on that answer', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  w.exchangeCards(a, b);

  // T0: A opens, adds B, publishes ask 1, closes.
  const { request: r1 } = addFriend(a.store, {
    self: selfOf(A),
    peer: { id: B.id, code: codeRaw(B) },
    now: w.now,
  });
  await w.drain(a);

  // T0 + 1h: B opens (while A is closed), receives ask 1, adds A, publishes accept 1 to A's inbox, closes.
  // Keep only B's accept (drop B's own hello) so A becomes friend strictly on the answer to ask 1.
  w.now = T0 + HOUR;
  await w.pullAndReceive(b);
  assert.equal(
    addFriend(b.store, { self: selfOf(B), peer: { id: A.id, code: codeRaw(A) }, now: w.now }).outcome,
    'friend',
  );
  await w.drain(b);
  const bSent = await w.dropInbox(a);
  const accept1 = bSent.find((m) => m.attributes.k === 'accept');
  assert.ok(accept1, 'setup: B published accept #1 for ask #1');
  await w.google.client('wire-requeue').publish('messages', [{ data: accept1.data, attributes: accept1.attributes }]);
  assert.equal(w.google.queued(a.inbox), 1, 'only accept #1 waits in A inbox');

  // T0 + 6h: A asks a 2nd time before reading accept 1.
  w.now = T0 + SIX_HOURS;
  await w.settle(a);
  await w.drain(a);

  // T0 + 12h: A asks a 3rd time before reading accept 1.
  w.now = T0 + 2 * SIX_HOURS;
  await w.settle(a);
  await w.drain(a);

  const aHellos = hellosTo(a.store, B);
  assert.equal(aHellos.length, 3, 'A queued 3 asks total');
  assert.equal(new Set(aHellos.map((r) => r.request_id)).size, 3, '3 distinct request_ids / message ids');
  for (const row of aHellos) {
    assert.equal(row.payload.request, r1, 'every ask carries the same outstanding_request');
  }
  assert.equal(isFriend(a.store, B.id), false, 'A has not read accept #1 yet');

  // T0 + 13h: A finally reads accept 1 (the answer to the 1st ask) and becomes a friend.
  w.now = T0 + 13 * HOUR;
  const aRecv = await w.pullAndReceive(a);
  assert.equal(aRecv.results.length, 1);
  assert.equal(aRecv.results[0].result, 'applied');
  assert.equal(aRecv.results[0].reason, 'friend');
  assert.equal(isFriend(a.store, B.id), true, 'A becomes friend on the answer to its 1st ask');
});

// ============================================================ takeover & unchanged receiveAccept

test('takeover — first mailroom asks again and stops, second mailroom takes over the same store and becomes friend on the answer', T, async (t) => {
  // Every wait of the two mailrooms, of their leases and of the fake Google is
  // on a clock that only the test moves.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A-setup' });
  const b = w.addNode(B, { label: 'B' });
  const r1 = await gives(t, setupLostAccept(w, a, b), 'set-up: the accept gets lost');
  // Release setup lease so mailroom A1 can take it.
  a.lease.release();

  const storeA1 = openStore(a.file, { now: w.clock });
  w.s.onCleanup(() => storeA1.close());
  const storeA2 = openStore(a.file, { now: w.clock });
  w.s.onCleanup(() => storeA2.close());

  let m1 = null;
  let m2 = null;
  try {
    const pubsubA1 = w.google.client('A1');
    m1 = startMailroom({
      store: storeA1,
      identity: A,
      project: PROJECT,
      address: ADDRESS.get(A),
      account: ACCOUNT_A,
      pubsub: pubsubA1,
      tokens: NO_TOKENS,
      inboxSubscription: a.inbox,
      directorySubscription: a.dir,
      certs,
      clock: w.clock,
      holder: 'A1',
      ...FAST,
    });
    await onTheClock(t, () => m1.state === 'active', 'A1 to become active', { ms: 3000 });

    // Move clock to +6h: A1 asks again and publishes hello 2.
    w.now = T0 + SIX_HOURS;
    await onTheClock(t, () => w.google.queued(b.inbox) >= 1, 'A1 to publish repeated ask');
    assert.equal(hellosTo(a.store, B).length, 2, 'A1 queued the repeated ask');
    assert.equal(hellosTo(a.store, B)[1].payload.request, r1);

    // Stop A1 (handing over the store).
    await stopOnTheClock(t, m1, 'A1.stop()');
    assert.equal(m1.state, 'stopped');

    // B receives A1's repeated ask and publishes the answer to A's inbox.
    const bRecv = await gives(t, w.pullAndReceive(b), 'B to read the repeated ask');
    assert.equal(bRecv.results[0]?.reason, 'already-friends');
    await gives(t, w.drain(b), 'B to publish its answer');
    assert.equal(w.google.queued(a.inbox), 1, 'B published the answer for A2');

    // A2 takes over the same store file and reads B's answer.
    const pubsubA2 = w.google.client('A2');
    m2 = startMailroom({
      store: storeA2,
      identity: A,
      project: PROJECT,
      address: ADDRESS.get(A),
      account: ACCOUNT_A,
      pubsub: pubsubA2,
      tokens: NO_TOKENS,
      inboxSubscription: a.inbox,
      directorySubscription: a.dir,
      certs,
      clock: w.clock,
      holder: 'A2',
      ...FAST,
    });
    await onTheClock(t, () => m2.state === 'active', 'A2 to become active', { ms: 3000 });
    await onTheClock(t, () => isFriend(a.store, B.id) === true, 'A2 to become friend on B answer');
    assert.equal(isFriend(storeA2, B.id), true);
  } finally {
    if (m1) await stopOnTheClock(t, m1, 'A1.stop()').catch(() => {});
    if (m2) await stopOnTheClock(t, m2, 'A2.stop()').catch(() => {});
  }
});

test('today unchanged receiveAccept accepts the answer to a repeated ask directly', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  await setupLostAccept(w, a, b);

  // A asks again at +6h; B answers again.
  w.now = T0 + SIX_HOURS;
  await w.settle(a);
  await w.drain(a);
  await w.pullAndReceive(b);
  await w.drain(b);

  // Pull the wire accept B published, open it, and pass it straight to receiveAccept on A.
  const pulled = await w.google.client('tap').pull(a.inbox);
  assert.equal(pulled.length, 1, 'B published an answer to the repeated ask');
  const { message } = openSealed(A, pulled[0]);
  assert.equal(message.kind, 'accept');

  const out = receiveAccept(a.store, { self: selfOf(A), message, now: w.now });
  assert.equal(out.outcome, 'friend', 'unchanged receiveAccept accepts the repeated-ask answer');
  assert.equal(isFriend(a.store, B.id), true);
});

// ============================================================ 8 days without publishing on B

test('B cannot publish for 8 days while A asks every 6 hours — B owes one accept row and sends one valid accept when publish recovers', { timeout: 120_000 }, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  w.exchangeCards(a, b);

  // T0: A adds B and publishes hello 1. B adds A first (B's hello is lost),
  // then B cannot publish for 8 full days; B receives A's hello 1, becoming
  // friend and queueing one pending accept row.
  const { request: r1 } = addFriend(a.store, {
    self: selfOf(A),
    peer: { id: B.id, code: codeRaw(B) },
    now: w.now,
  });
  await w.drain(a);

  assert.equal(
    addFriend(b.store, { self: selfOf(B), peer: { id: A.id, code: codeRaw(A) }, now: w.now }).outcome,
    'added',
  );
  await w.drain(b);
  await w.dropInbox(a); // B's own hello is lost so A relies solely on B's accept

  // B's publish fails for 8 full days.
  const bOffline = w.google.client('B-offline', {
    publish: () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 503 UNAVAILABLE', 503),
  });
  const firstRecv = await w.pullAndReceive(b);
  assert.equal(firstRecv.results[0]?.reason, 'friend', 'setup: B becomes friend on A hello #1');
  await w.drain(b, { pubsub: bOffline });
  assert.equal(rowsOfKind(b.store, 'accept').length, 1);
  assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'pending');

  // 8 days = 32 intervals of 6 hours.
  for (let step = 1; step <= 32; step++) {
    w.now = T0 + step * SIX_HOURS;
    await w.settle(a);
    await w.drain(a);
    const bRecv = await w.pullAndReceive(b);
    assert.equal(bRecv.results.length, 1, `step ${step}: B received A repeated ask`);
    assert.equal(bRecv.results[0].reason, 'already-friends');
    await w.drain(b, { pubsub: bOffline });

    const bAccepts = rowsOfKind(b.store, 'accept');
    assert.equal(bAccepts.length, 1, `step ${step}: B owes only one accept row`);
    assert.equal(bAccepts[0].status, 'pending', `step ${step}: B accept row stays pending`);
  }

  assert.equal(hellosTo(a.store, B).length, 33, 'A sent 1 initial + 32 repeated asks across 8 days');
  assert.equal(rowsOfKind(b.store, 'accept')[0].payload.request, r1);
  assert.equal(rowsOfKind(b.store, 'accept')[0].created, T0 + 8 * DAY, 'pending accept row updated created to latest ask');
  assert.equal(w.google.queued(a.inbox), 0, 'nothing reached A while B was offline');

  // B can publish again: sends ONE valid accept, making A a friend.
  const publishesBefore = b.pubsub.publishes.length;
  await w.drain(b);
  assert.equal(b.pubsub.publishes.length - publishesBefore, 1, 'B published exactly one accept');
  assert.equal(rowsOfKind(b.store, 'accept').length, 1);
  assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'done');

  const aRecv = await w.pullAndReceive(a);
  assert.equal(aRecv.results.length, 1);
  assert.equal(aRecv.results[0].result, 'applied');
  assert.equal(aRecv.results[0].reason, 'friend');
  assert.equal(isFriend(a.store, B.id), true, 'A becomes friend on the one accept B sends after 8 days');
});

// ============================================================ guards & scheduling

test('no second ask while a hello is pending (no card yet or publish failing), contrasted with a peer whose hello is done', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  // B has a card and publishes fine (positive contrast).
  // C has NO card stored on A (hello stays pending).
  // D has a card stored on A, but publish to D fails (hello stays pending).
  putCard(a.store, B, { now: T0 - DAY });
  putCard(a.store, D, { now: T0 - DAY });

  addFriend(a.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: w.now });
  addFriend(a.store, { self: selfOf(A), peer: { id: C.id, code: codeRaw(C) }, now: w.now });
  addFriend(a.store, { self: selfOf(A), peer: { id: D.id, code: codeRaw(D) }, now: w.now });

  const failD = w.google.client('A-fail-D', {
    publish(_topic, messages) {
      if (messages.some((m) => m.attributes?.to === idText(D.id))) {
        return new PubSubError('UNAVAILABLE', 'publish messages: HTTP 503 UNAVAILABLE', 503);
      }
      return null;
    },
  });
  await w.drain(a, { pubsub: failD });

  assert.equal(hellosTo(a.store, B)[0].status, 'done', 'setup: B hello is done');
  assert.equal(hellosTo(a.store, C)[0].status, 'pending', 'setup: C hello is pending (no card)');
  assert.equal(hellosTo(a.store, D)[0].status, 'pending', 'setup: D hello is pending (publish failed)');

  w.now = T0 + SIX_HOURS;
  await w.settle(a);

  assert.equal(hellosTo(a.store, B).length, 2, 'positive contrast: B (done hello) gets a 2nd ask at 6h');
  assert.equal(hellosTo(a.store, C).length, 1, 'C (pending hello: no card) gets no 2nd ask');
  assert.equal(hellosTo(a.store, D).length, 1, 'D (pending hello: failed publish) gets no 2nd ask');
});

test('no ask for a friend or a removed peer, contrasted with an added peer', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  putCard(a.store, B, { now: T0 - DAY });
  putCard(a.store, C, { now: T0 - DAY });
  putCard(a.store, D, { now: T0 - DAY });
  putCard(b.store, A, { now: T0 - DAY });

  // B becomes a friend.
  addFriend(a.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: w.now });
  // C is added, hello published, then removed.
  addFriend(a.store, { self: selfOf(A), peer: { id: C.id, code: codeRaw(C) }, now: w.now });
  // D stays added (positive contrast).
  addFriend(a.store, { self: selfOf(A), peer: { id: D.id, code: codeRaw(D) }, now: w.now });
  await w.drain(a);

  // Finish friendship with B.
  await w.pullAndReceive(b);
  addFriend(b.store, { self: selfOf(B), peer: { id: A.id, code: codeRaw(A) }, now: w.now });
  await w.drain(b);
  await w.pullAndReceive(a);
  assert.equal(isFriend(a.store, B.id), true, 'setup: B is friend');

  // Remove C.
  assert.equal(removeFriend(a.store, { peerId: C.id, now: T0 + MINUTE }).outcome, 'removed');

  // Advance 6h and settle.
  w.now = T0 + SIX_HOURS;
  await w.settle(a);

  assert.equal(hellosTo(a.store, D).length, 2, 'positive contrast: added peer D gets a 2nd ask');
  assert.equal(hellosTo(a.store, B).length, 1, 'friend B gets no ask');
  assert.equal(hellosTo(a.store, C).length, 1, 'removed peer C gets no ask');
});

test('no ask without the lease — settleWaiting throws HEYFLEET_LEASE_LOST and queues nothing until the lease is held', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  putCard(a.store, B, { now: T0 - DAY });
  addFriend(a.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: w.now });
  await w.drain(a);
  assert.equal(hellosTo(a.store, B).length, 1);

  a.lease.release();
  w.now = T0 + SIX_HOURS;
  await assert.rejects(w.settle(a), leaseLost, 'settleWaiting without lease throws HEYFLEET_LEASE_LOST');
  assert.equal(hellosTo(a.store, B).length, 1, 'no ask queued without lease');

  // Positive contrast: once the lease is held again, settleWaiting queues the ask.
  assert.equal(a.lease.tryAcquire(), true);
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 2, 'with the lease, the ask is queued');
});

test('no ask without the lease — a standby mailroom queues nothing even when its clock is past 6h, and asks once active', T, async (t) => {
  // Every wait of the two mailrooms and of their leases, and the leases' age,
  // is on a clock that only the test moves.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A-setup' });
  putCard(a.store, B, { now: T0 - DAY });
  w.google.addSubscription(`inbox-${idText(B.id)}`);
  addFriend(a.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: T0 });
  await w.drain(a);
  a.lease.release();

  const storeA1 = openStore(a.file, { now: () => T0 });
  const storeA2 = openStore(a.file, { now: () => T0 + 12 * HOUR });
  w.s.onCleanup(() => storeA1.close());
  w.s.onCleanup(() => storeA2.close());

  let m1 = null;
  let m2 = null;
  let standbyRounds = 0; // m2 says onWorks each time it finds the lease held
  try {
    m1 = startMailroom({
      store: storeA1,
      identity: A,
      project: PROJECT,
      address: ADDRESS.get(A),
      account: ACCOUNT_A,
      pubsub: w.google.client('A1'),
      tokens: NO_TOKENS,
      inboxSubscription: a.inbox,
      directorySubscription: a.dir,
      certs,
      clock: () => T0, // active holder stays at T0 (< 6h)
      holder: 'A1',
      ...FAST,
    });
    await onTheClock(t, () => m1.state === 'active', 'A1 active', { ms: 3000 });

    m2 = startMailroom({
      store: storeA2,
      identity: A,
      project: PROJECT,
      address: ADDRESS.get(A),
      account: ACCOUNT_A,
      pubsub: w.google.client('A2'),
      tokens: NO_TOKENS,
      inboxSubscription: a.inbox,
      directorySubscription: a.dir,
      certs,
      clock: () => T0 + 12 * HOUR, // standby is 12h ahead
      holder: 'A2',
      ...FAST,
      onWorks: () => { standbyRounds += 1; },
    });
    // Ten rounds of the standby: the time for many polls of an active mailroom.
    await onTheClock(t, () => standbyRounds >= 10, 'ten standby rounds of A2');
    assert.equal(m1.state, 'active');
    assert.equal(m2.state, 'standby');
    assert.equal(hellosTo(a.store, B).length, 1, 'standby mailroom queues no ask even when its clock is past 6h');

    // Positive contrast: once A1 stops and A2 takes over, A2 queues the ask.
    await stopOnTheClock(t, m1, 'A1.stop()');
    await onTheClock(t, () => m2.state === 'active', 'A2 active after takeover', { ms: 3000 });
    await onTheClock(t, () => hellosTo(a.store, B).length === 2, 'A2 to queue repeated ask once active', { ms: 3000 });
  } finally {
    if (m1) await stopOnTheClock(t, m1, 'A1.stop()').catch(() => {});
    if (m2) await stopOnTheClock(t, m2, 'A2.stop()').catch(() => {});
  }
});

test('one ask after a long pause (48h), not one per missed 6h interval, and the next ask waits another 6h', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  putCard(a.store, B, { now: T0 - DAY });
  addFriend(a.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: T0 });
  await w.drain(a);

  // Jump 48 hours (8 missed 6-hour intervals).
  w.now = T0 + 48 * HOUR;
  await w.settle(a);
  await w.settle(a); // second settle while still pending
  assert.equal(hellosTo(a.store, B).length, 2, 'only one new ask queued after a 48h pause');
  assert.equal(hellosTo(a.store, B)[1].created, T0 + 48 * HOUR);

  // Publish that 2nd ask at T0 + 48h, then check the next 6h window starts from T0 + 48h.
  await w.drain(a);
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 2, 'no extra ask immediately after publishing');

  w.now = T0 + 48 * HOUR + SIX_HOURS - 1;
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 2, 'no 3rd ask at +48h + 6h - 1ms');

  w.now = T0 + 48 * HOUR + SIX_HOURS;
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 3, '3rd ask queued at +48h + 6h');
});

test('two added peers are each asked on their own 6h schedule', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  putCard(a.store, B, { now: T0 - DAY });
  putCard(a.store, C, { now: T0 - DAY });

  // T0: add B and publish B's hello 1.
  const { request: rB } = addFriend(a.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: T0 });
  await w.drain(a);

  // T0 + 3h: add C and publish C's hello 1.
  w.now = T0 + 3 * HOUR;
  const { request: rC } = addFriend(a.store, { self: selfOf(A), peer: { id: C.id, code: codeRaw(C) }, now: w.now });
  await w.drain(a);

  // T0 + 6h - 1ms: neither due yet.
  w.now = T0 + SIX_HOURS - 1;
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 1);
  assert.equal(hellosTo(a.store, C).length, 1);

  // T0 + 6h: B is due, C is not (only 3h since C was added).
  w.now = T0 + SIX_HOURS;
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 2, 'B asked at T0 + 6h');
  assert.equal(hellosTo(a.store, B)[1].payload.request, rB);
  assert.equal(hellosTo(a.store, C).length, 1, 'C not asked at T0 + 6h');
  await w.drain(a);

  // T0 + 9h - 1ms: C still 1ms shy of 6h.
  w.now = T0 + 9 * HOUR - 1;
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 2);
  assert.equal(hellosTo(a.store, C).length, 1);

  // T0 + 9h: C is due, B is not (only 3h since B's 2nd ask).
  w.now = T0 + 9 * HOUR;
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 2, 'B not asked again at T0 + 9h');
  assert.equal(hellosTo(a.store, C).length, 2, 'C asked at T0 + 9h');
  assert.equal(hellosTo(a.store, C)[1].payload.request, rC);
  await w.drain(a);

  // T0 + 12h: B is due for its 3rd ask, C is not.
  w.now = T0 + 12 * HOUR;
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 3, 'B asked a 3rd time at T0 + 12h');
  assert.equal(hellosTo(a.store, C).length, 2, 'C not asked again at T0 + 12h');
});

// ============================================================ removal + re-add, and second add without removal

test('after a removal and new add, an accept of the earlier request answering a repeated ask is refused unknown-request', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  const r1 = await setupLostAccept(w, a, b);

  // T0 + 6h: A asks again for R1 and publishes hello 2 (waits in B's inbox).
  w.now = T0 + SIX_HOURS;
  await w.settle(a);
  await w.drain(a);
  assert.equal(w.google.queued(b.inbox), 1, 'repeated ask for R1 is in B inbox');

  // T0 + 6h + 1m: A removes B.
  const removedAt = T0 + SIX_HOURS + MINUTE;
  w.now = removedAt;
  assert.equal(removeFriend(a.store, { peerId: B.id, now: w.now }).outcome, 'removed');

  // T0 + 6h + 2m: A adds B again (fresh request R2). Do not drain R2 yet so B answers R1 first.
  w.now = removedAt + MINUTE;
  const { request: r2 } = addFriend(a.store, {
    self: selfOf(A),
    peer: { id: B.id, code: codeRaw(B) },
    now: w.now,
  });
  assert.notEqual(r2, r1);

  // T0 + 6h + 3m (strictly AFTER removedAt so accept.created > removedAt): B answers the repeated ask for R1.
  w.now = removedAt + 2 * MINUTE;
  const bRecv = await w.pullAndReceive(b);
  assert.equal(bRecv.results[0]?.reason, 'already-friends');
  await w.drain(b);
  assert.equal(w.google.queued(a.inbox), 1, 'B published accept for earlier request R1');

  // A receives the accept for R1: refused unknown-request (not stale, not friend).
  w.now = removedAt + 3 * MINUTE;
  const aRecvOld = await w.pullAndReceive(a);
  assert.equal(aRecvOld.results.length, 1);
  assert.equal(aRecvOld.results[0].result, 'refused');
  assert.equal(aRecvOld.results[0].reason, 'unknown-request');
  assert.equal(isFriend(a.store, B.id), false);
  assert.equal(getFriend(a.store, B.id).outstandingRequest, r2);

  // Positive contrast: B answers A's new request R2 and A becomes a friend.
  w.now = removedAt + 4 * MINUTE;
  await w.drain(a);
  await w.pullAndReceive(b);
  await w.drain(b);
  const aRecvNew = await w.pullAndReceive(a);
  assert.equal(aRecvNew.results[0]?.result, 'applied');
  assert.equal(aRecvNew.results[0]?.reason, 'friend');
  assert.equal(isFriend(a.store, B.id), true);
});

test('after a second add without removal, an accept of the earlier request answering a repeated ask is refused unknown-request', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  const r1 = await setupLostAccept(w, a, b);

  // T0 + 6h: A asks again for R1 and publishes hello 2 (waits in B's inbox).
  w.now = T0 + SIX_HOURS;
  await w.settle(a);
  await w.drain(a);
  assert.equal(w.google.queued(b.inbox), 1, 'repeated ask for R1 is in B inbox');

  // T0 + 6h + 1m: A adds B a second time without removing B (fresh request R2).
  w.now = T0 + SIX_HOURS + MINUTE;
  const { request: r2 } = addFriend(a.store, {
    self: selfOf(A),
    peer: { id: B.id, code: codeRaw(B) },
    now: w.now,
  });
  assert.notEqual(r2, r1);

  // B answers the repeated ask for R1 before seeing R2.
  w.now = T0 + SIX_HOURS + 2 * MINUTE;
  await w.pullAndReceive(b);
  await w.drain(b);
  assert.equal(w.google.queued(a.inbox), 1);

  // A refuses the accept for R1 as unknown-request.
  w.now = T0 + SIX_HOURS + 3 * MINUTE;
  const aRecvOld = await w.pullAndReceive(a);
  assert.equal(aRecvOld.results.length, 1);
  assert.equal(aRecvOld.results[0].result, 'refused');
  assert.equal(aRecvOld.results[0].reason, 'unknown-request');
  assert.equal(isFriend(a.store, B.id), false);
  assert.equal(getFriend(a.store, B.id).outstandingRequest, r2);

  // Positive contrast: B answers R2 and A becomes a friend.
  w.now = T0 + SIX_HOURS + 4 * MINUTE;
  await w.drain(a);
  await w.pullAndReceive(b);
  await w.drain(b);
  const aRecvNew = await w.pullAndReceive(a);
  assert.equal(aRecvNew.results[0]?.result, 'applied');
  assert.equal(aRecvNew.results[0]?.reason, 'friend');
  assert.equal(isFriend(a.store, B.id), true);
});

// ============================================================ key rotation on A while still added

test('key rotation while added — A asks with its new code, B (already friend with old code) refuses code-mismatch with no loop of answers', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  const r1 = await setupLostAccept(w, a, b);

  // A rotates its keys to A2 (same id, new code); A2's new card reaches B.
  w.now = T0 + HOUR;
  putCard(b.store, A2, { now: w.now, address: ADDRESS.get(A), account: ACCOUNT_A });

  // At +6h and +12h, A2 asks again with its new code; B refuses code-mismatch and sends no answer.
  const bPublishesBefore = b.pubsub.publishes.length;
  for (const step of [1, 2]) {
    w.now = T0 + step * SIX_HOURS;
    await w.settle(a, { identity: A2 });
    const aHellos = hellosTo(a.store, B);
    assert.equal(aHellos.length, 1 + step, `step ${step}: A2 queued a repeated ask`);
    assert.equal(aHellos.at(-1).payload.request, r1);
    assert.equal(aHellos.at(-1).payload.senderCode, hex(codeRaw(A2)), 'ask carries A2 new code');
    assert.equal(aHellos.at(-1).payload.receiverCode, hex(codeRaw(B)));

    await w.drain(a, { identity: A2 });
    const bRecv = await w.pullAndReceive(b);
    assert.equal(bRecv.results.length, 1);
    assert.equal(bRecv.results[0].result, 'refused', `step ${step}: B refuses A2 ask`);
    assert.equal(bRecv.results[0].reason, 'code-mismatch', `step ${step}: refused as code-mismatch`);

    assert.equal(rowsOfKind(b.store, 'accept').length, 1);
    assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'done', 'B did not reopen its accept row');
    await w.drain(b);
    assert.equal(b.pubsub.publishes.length, bPublishesBefore, `step ${step}: B published no answer`);
    assert.equal(w.google.queued(a.inbox), 0, `step ${step}: nothing sent back to A`);
  }
});

// ============================================================ key rotation recovery & current codes in accept row

test('key rotation recovery — lost accept, A rotates keys, B removes and adds A new code, B answers next ask with A new code and A becomes friend', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  const r1 = await setupLostAccept(w, a, b);

  assert.equal(rowsOfKind(b.store, 'accept')[0].payload.receiverCode, hex(codeRaw(A)), 'setup: B done accept row holds A old code');

  // A rotates its keys to A2 and publishes its new card.
  w.now = T0 + HOUR;
  putCard(b.store, A2, { now: w.now, address: ADDRESS.get(A), account: ACCOUNT_A });

  // B removes A and adds A2's new code. Drop B's own hello so A2 relies strictly on B's accept.
  assert.equal(removeFriend(b.store, { peerId: A.id, now: w.now }).outcome, 'removed');
  w.now = T0 + HOUR + MINUTE;
  assert.equal(
    addFriend(b.store, { self: selfOf(B), peer: { id: A2.id, code: codeRaw(A2) }, now: w.now }).outcome,
    'added',
  );
  await w.drain(b);
  const droppedBHello = await w.dropInbox(a);
  assert.equal(droppedBHello.length, 1, 'setup: B hello to A2 dropped so A2 relies on B accept');
  assert.equal(droppedBHello[0].attributes.k, 'hello');

  // At +6h: A2 asks again (same request R1, new senderCode = code(A2)).
  w.now = T0 + SIX_HOURS;
  await w.settle(a, { identity: A2 });
  await w.drain(a, { identity: A2 });

  // B receives A2's repeated ask: becomes friend with A2, reopens its done accept row with A2's new code.
  const bRecv = await w.pullAndReceive(b);
  assert.equal(bRecv.results.length, 1, 'B received A2 repeated ask');
  assert.equal(bRecv.results[0].result, 'applied');
  assert.equal(bRecv.results[0].reason, 'friend');
  assert.equal(isFriend(b.store, A2.id), true);

  const bAccepts = rowsOfKind(b.store, 'accept');
  assert.equal(bAccepts.length, 1, 'still one accept row on B for (A, R1)');
  assert.equal(bAccepts[0].status, 'pending', 'done accept row reopened to pending');
  assert.equal(bAccepts[0].result, null);
  assert.equal(bAccepts[0].created, T0 + SIX_HOURS);
  assert.deepEqual(bAccepts[0].payload, {
    to: hex(A2.id),
    request: r1,
    senderCode: hex(codeRaw(B)),
    receiverCode: hex(codeRaw(A2)),
  }, 'reopened accept row updated receiverCode to A2 new code');

  // B publishes the accept sealed to A2's new key; A2 receives it and becomes a friend.
  await w.drain(b);
  assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'done');
  assert.equal(w.google.queued(a.inbox), 1, 'B published the accept with A2 new code');

  const aRecv = await w.pullAndReceive(a, { identity: A2 });
  assert.equal(aRecv.results.length, 1);
  assert.equal(aRecv.results[0].result, 'applied');
  assert.equal(aRecv.results[0].reason, 'friend');
  assert.equal(isFriend(a.store, B.id), true, 'A2 becomes a friend on B answer');
});

test('both codes updated: answering the same request updates both senderCode and receiverCode on pending and done accept rows', T, async (t) => {
  const w = makeWorld(t);
  const b = w.addNode(B, { label: 'B' });
  putCard(b.store, A, { now: T0 - DAY });

  const r1 = req(0x21);
  addFriend(b.store, { self: selfOf(B), peer: { id: A.id, code: codeRaw(A) }, now: T0 });
  const h1 = {
    kind: 'hello',
    from: A.id,
    to: B.id,
    id: mid(1),
    created: T0,
    expires: T0 + WEEK,
    payload: { request: r1, senderCode: codeRaw(A), receiverCode: codeRaw(B) },
  };
  assert.equal(receiveHello(b.store, { self: selfOf(B), message: h1, now: T0 }).outcome, 'friend');
  assert.equal(rowsOfKind(b.store, 'accept').length, 1);
  assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'pending');
  assert.equal(rowsOfKind(b.store, 'accept')[0].payload.senderCode, hex(codeRaw(B)));

  // Pending -> pending: B rotates to B2, same request arrives naming B2's code.
  w.now = T0 + HOUR;
  const h2 = {
    kind: 'hello',
    from: A.id,
    to: B.id,
    id: mid(2),
    created: w.now,
    expires: w.now + WEEK,
    payload: { request: r1, senderCode: codeRaw(A), receiverCode: codeRaw(B2) },
  };
  assert.equal(receiveHello(b.store, { self: selfOf(B2), message: h2, now: w.now }).outcome, 'already-friends');
  const pendingRow = rowsOfKind(b.store, 'accept');
  assert.equal(pendingRow.length, 1, 'still one accept row');
  assert.equal(pendingRow[0].status, 'pending');
  assert.equal(pendingRow[0].created, w.now, 'pending accept row updated created');
  assert.equal(pendingRow[0].payload.senderCode, hex(codeRaw(B2)), 'pending accept row updated senderCode to B2');
  assert.equal(pendingRow[0].payload.receiverCode, hex(codeRaw(A)));

  // Publish so the accept row becomes done.
  await w.drain(b, { identity: B2 });
  assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'done');

  // Done -> pending: B rotates to B3, same request arrives naming B3's code.
  w.now = T0 + 2 * HOUR;
  const h3 = {
    kind: 'hello',
    from: A.id,
    to: B.id,
    id: mid(3),
    created: w.now,
    expires: w.now + WEEK,
    payload: { request: r1, senderCode: codeRaw(A), receiverCode: codeRaw(B3) },
  };
  assert.equal(receiveHello(b.store, { self: selfOf(B3), message: h3, now: w.now }).outcome, 'already-friends');
  const reopened = rowsOfKind(b.store, 'accept');
  assert.equal(reopened.length, 1, 'still one accept row');
  assert.equal(reopened[0].status, 'pending', 'done accept row reopened to pending');
  assert.equal(reopened[0].result, null);
  assert.equal(reopened[0].created, w.now, 'reopened accept row updated created');
  assert.equal(reopened[0].payload.senderCode, hex(codeRaw(B3)), 'reopened accept row updated senderCode to B3');
  assert.equal(reopened[0].payload.receiverCode, hex(codeRaw(A)));
});

// ============================================================ a manual add beside an automatic retry, and retries that failed or got lost

test('failed automatic retry is cancelled when owner adds peer again — only R2 goes out, and after friendship no extra hellos or accepts', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  const r1 = await setupLostAccept(w, a, b);

  // T0 + 6h: A queues automatic retry 1 for R1, whose publish fails with HTTP 503 so it stays pending.
  w.now = T0 + SIX_HOURS;
  await w.settle(a);
  const aOffline = w.google.client('A-offline', {
    publish: () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 503 UNAVAILABLE', 503),
  });
  await w.drain(a, { pubsub: aOffline });
  const beforeReadd = hellosTo(a.store, B);
  assert.equal(beforeReadd.length, 2, 'setup: initial hello + 1 failed automatic retry');
  assert.equal(beforeReadd[1].status, 'pending', 'setup: automatic retry for R1 is pending');
  assert.equal(beforeReadd[1].payload.request, r1);
  const supersededReqId = beforeReadd[1].request_id;

  // T0 + 6h + 1m: A's owner adds B again manually (creating R2).
  // The pending automatic retry for R1 must be cancelled in the same transaction.
  w.now = T0 + SIX_HOURS + MINUTE;
  const { request: r2 } = addFriend(a.store, {
    self: selfOf(A),
    peer: { id: B.id, code: codeRaw(B) },
    now: w.now,
  });
  assert.notEqual(r2, r1);

  const afterReadd = hellosTo(a.store, B);
  assert.equal(afterReadd.length, 3, 'initial done hello + cancelled retry + new R2 hello');
  const cancelledRow = afterReadd.find((r) => r.request_id === supersededReqId);
  assert.equal(cancelledRow.status, 'done', 'superseded pending retry is marked done');
  assert.deepEqual(cancelledRow.result, { status: 'cancelled' }, 'superseded pending retry has cancelled result');
  const r2Row = afterReadd.find((r) => r.payload.request === r2);
  assert.equal(r2Row.status, 'pending', 'new R2 hello is pending');
  assert.equal(r2Row.result, null);
  assert.equal(afterReadd.filter((r) => r.status === 'pending').length, 1, 'at most one unsent hello to B');

  // Publish recovers on A: ONLY R2's hello goes out (never the cancelled R1 retry).
  const aPublishesBefore = a.pubsub.publishes.length;
  await w.drain(a);
  assert.equal(a.pubsub.publishes.length - aPublishesBefore, 1, 'only one hello published (R2, not cancelled R1 retry)');
  const sentHello = openSealed(B, a.pubsub.publishes.at(-1).messages[0]).message;
  assert.equal(hex(sentHello.payload.request), r2, 'the published hello names R2');

  // B receives R2's hello and answers R2; A receives the answer and both are friends.
  const bPublishesBefore = b.pubsub.publishes.length;
  const bRecv = await w.pullAndReceive(b);
  assert.equal(bRecv.results.length, 1, 'B received only R2 hello');
  assert.equal(bRecv.results[0].reason, 'already-friends');
  await w.drain(b);
  assert.equal(b.pubsub.publishes.length - bPublishesBefore, 1, 'B published one accept (for R2)');

  const aRecv = await w.pullAndReceive(a);
  assert.equal(aRecv.results.length, 1);
  assert.equal(aRecv.results[0].result, 'applied');
  assert.equal(aRecv.results[0].reason, 'friend');
  assert.equal(isFriend(a.store, B.id), true);

  // After both sides are friends, draining and advancing 6h sends zero extra hellos and zero extra accepts.
  const aPubsAfterFriend = a.pubsub.publishes.length;
  const bPubsAfterFriend = b.pubsub.publishes.length;
  await w.drain(a);
  w.advance(SIX_HOURS);
  await w.settle(a);
  await w.drain(a);
  await w.pullAndReceive(b);
  await w.drain(b);
  assert.equal(a.pubsub.publishes.length, aPubsAfterFriend, 'no extra hellos sent after friendship');
  assert.equal(b.pubsub.publishes.length, bPubsAfterFriend, 'no extra accepts sent after friendship');
  assert.equal(w.google.queued(b.inbox), 0);
  assert.equal(w.google.queued(a.inbox), 0);
});

test('addFriend cancels pending manual hello (including changed peer code) atomically without touching other peers or non-hello rows', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const reader = openStore(a.file, { now: w.clock });
  w.s.onCleanup(() => reader.close());

  // No card for B or C yet: both initial manual hellos stay pending.
  const { request: r1 } = addFriend(a.store, {
    self: selfOf(A),
    peer: { id: B.id, code: codeRaw(B) },
    now: T0,
  });
  addFriend(a.store, {
    self: selfOf(A),
    peer: { id: C.id, code: codeRaw(C) },
    now: T0,
  });
  const noticeReqId = enqueue(a.store, {
    kind: 'notice',
    payload: {
      messageId: hex(mid(0x99)),
      to: hex(B.id),
      fromBot: 'kq-a',
      toBot: 'kq',
      toChat: '',
      replyTo: 'owner/mac-a/claude-code/kq-a/home',
      wake: false,
      body: 'pending notice',
      created: T0,
      expires: T0 + 2 * HOUR,
    },
  });

  // Owner adds B again with a changed peer code (B2) inside a transaction:
  // cancellation of the old pending hello and insertion of the new hello happen together.
  w.now = T0 + HOUR;
  a.store.db.exec('BEGIN IMMEDIATE');
  let r2;
  try {
    r2 = addFriend(a.store, {
      self: selfOf(A),
      peer: { id: B.id, code: codeRaw(B2) },
      now: w.now,
    }).request;
    // Before COMMIT, another connection sees neither the cancellation nor the new hello.
    const readerHellos = hellosTo(reader, B);
    assert.equal(readerHellos.length, 1, 'uncommitted new hello not visible to another connection');
    assert.equal(readerHellos[0].status, 'pending', 'uncommitted cancellation not visible to another connection');
    a.store.db.exec('COMMIT');
  } catch (e) {
    a.store.db.exec('ROLLBACK');
    throw e;
  }

  assert.notEqual(r2, r1);
  const bHellos = hellosTo(a.store, B);
  assert.equal(bHellos.length, 2);
  assert.equal(bHellos[0].payload.request, r1);
  assert.equal(bHellos[0].payload.receiverCode, hex(codeRaw(B)));
  assert.equal(bHellos[0].status, 'done', 'old pending hello with old peer code is cancelled');
  assert.deepEqual(bHellos[0].result, { status: 'cancelled' });

  assert.equal(bHellos[1].payload.request, r2);
  assert.equal(bHellos[1].payload.receiverCode, hex(codeRaw(B2)));
  assert.equal(bHellos[1].status, 'pending', 'new hello with new peer code is pending');
  assert.equal(bHellos[1].result, null);

  // Other peer's pending hello and non-hello rows to B are untouched.
  const cHellos = hellosTo(a.store, C);
  assert.equal(cHellos.length, 1);
  assert.equal(cHellos[0].status, 'pending', 'other peer C pending hello untouched');
  assert.equal(cHellos[0].result, null);

  const bNotice = rowsOfKind(a.store, 'notice').find((r) => r.request_id === noticeReqId);
  assert.equal(bNotice.status, 'pending', 'non-hello row to B untouched');
  assert.equal(bNotice.result, null);

  // Once B2's card arrives (and old B's card is absent), draining publishes R2 and leaves zero pending hellos to B.
  putCard(a.store, B2, { now: T0, address: ADDRESS.get(B), account: ACCOUNT_B });
  await w.drain(a);
  const bHellosAfterDrain = hellosTo(a.store, B);
  assert.equal(bHellosAfterDrain.filter((r) => r.status === 'pending').length, 0, 'old hello does not stay pending forever');
  assert.equal(bHellosAfterDrain[1].status, 'done');
  const sentHellos = a.pubsub.publishes.filter((p) => p.topic === 'messages' && p.messages[0].attributes.k === 'hello');
  assert.equal(sentHellos.length, 1, 'only the new R2 hello was published');
  assert.equal(hex(openSealed(B2, sentHellos[0].messages[0]).message.payload.request), r2);
});

test('no second automatic retry queued behind a failed automatic retry even after another 6h and 12h', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  putCard(a.store, B, { now: T0 - DAY });
  putCard(a.store, C, { now: T0 - DAY });
  w.google.addSubscription(`inbox-${idText(B.id)}`);
  w.google.addSubscription(`inbox-${idText(C.id)}`);

  // T0: A adds B and C (C is the positive contrast peer), both initial hellos publish cleanly.
  addFriend(a.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: T0 });
  addFriend(a.store, { self: selfOf(A), peer: { id: C.id, code: codeRaw(C) }, now: T0 });
  await w.drain(a);
  assert.equal(hellosTo(a.store, B)[0].status, 'done');
  assert.equal(hellosTo(a.store, C)[0].status, 'done');

  // T0 + 6h: both get automatic retry 1 (hello 2). Publish to B fails (HTTP 503), C succeeds.
  w.now = T0 + SIX_HOURS;
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, 2, 'B got automatic retry #1 at +6h');
  assert.equal(hellosTo(a.store, C).length, 2, 'C got automatic retry #1 at +6h');

  const failB = w.google.client('A-fail-B', {
    publish(_topic, messages) {
      if (messages.some((m) => m.attributes?.to === idText(B.id))) {
        return new PubSubError('UNAVAILABLE', 'publish messages: HTTP 503 UNAVAILABLE', 503);
      }
      return null;
    },
  });
  await w.drain(a, { pubsub: failB });
  assert.equal(hellosTo(a.store, B)[1].status, 'pending', 'B automatic retry #1 stays pending');
  assert.equal(hellosTo(a.store, B)[1].created, T0 + SIX_HOURS);
  assert.equal(hellosTo(a.store, C)[1].status, 'done', 'C automatic retry #1 published');

  // T0 + 12h (6h after B's failed automatic retry was queued): NO hello 3 queued for B; C gets hello 3.
  w.now = T0 + 2 * SIX_HOURS;
  await w.settle(a);
  assert.equal(hellosTo(a.store, C).length, 3, 'positive contrast: C (done retry) gets hello #3 at +12h');
  assert.equal(hellosTo(a.store, B).length, 2, 'B (6h-old pending retry) gets no hello #3');
  assert.equal(hellosTo(a.store, B).filter((r) => r.status === 'pending').length, 1);
  await w.drain(a, { pubsub: failB });

  // T0 + 18h (12h after B's failed automatic retry): STILL no hello 3 queued for B; C gets hello 4.
  w.now = T0 + 3 * SIX_HOURS;
  await w.settle(a);
  assert.equal(hellosTo(a.store, C).length, 4, 'positive contrast: C gets hello #4 at +18h');
  assert.equal(hellosTo(a.store, B).length, 2, 'B (12h-old pending retry) still gets no hello #3');

  // Publish recovers: only the single pending retry for B goes out as done.
  const bSentBefore = a.pubsub.publishes.filter((p) => p.messages[0].attributes.to === idText(B.id)).length;
  await w.drain(a);
  const bSentAfter = a.pubsub.publishes.filter((p) => p.messages[0].attributes.to === idText(B.id)).length;
  assert.equal(bSentAfter - bSentBefore, 1, 'only the one pending retry for B goes out when publish recovers');
  assert.equal(hellosTo(a.store, B)[1].status, 'done');
});

test('after a second manual add (R2) without removal, a lost answer to R2 is asked for again at 6h (not before) naming R2, and makes friends', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  const r1 = await setupLostAccept(w, a, b);

  // Also run one retry for R1 whose accept is lost too.
  w.now = T0 + SIX_HOURS;
  await w.settle(a);
  await w.drain(a);
  await w.pullAndReceive(b);
  await w.drain(b);
  await w.dropInbox(a);

  // T0 + 7h: A manually adds B a second time (R2) without removing B.
  const tAdd2 = T0 + 7 * HOUR;
  w.now = tAdd2;
  const { request: r2 } = addFriend(a.store, {
    self: selfOf(A),
    peer: { id: B.id, code: codeRaw(B) },
    now: w.now,
  });
  assert.notEqual(r2, r1);
  await w.drain(a);

  // B answers R2, and R2's accept is lost in transit.
  const bRecvR2 = await w.pullAndReceive(b);
  assert.equal(bRecvR2.results[0]?.reason, 'already-friends');
  await w.drain(b);
  const droppedR2Accept = await w.dropInbox(a);
  assert.equal(droppedR2Accept.filter((m) => m.attributes.k === 'accept').length, 1, 'setup: R2 accept was published and lost');
  assert.equal(isFriend(a.store, B.id), false);

  const countAfterR2 = hellosTo(a.store, B).length;

  // 1ms before 6h after R2: no repeated ask yet.
  w.now = tAdd2 + SIX_HOURS - 1;
  await w.settle(a);
  assert.equal(hellosTo(a.store, B).length, countAfterR2, 'no retry for R2 at 6h - 1ms');

  // Exactly 6h after R2: A queues a repeated ask naming R2 (not R1).
  w.now = tAdd2 + SIX_HOURS;
  await w.settle(a);
  const aHellos = hellosTo(a.store, B);
  assert.equal(aHellos.length, countAfterR2 + 1, 'A queues a repeated ask for R2 at 6h');
  assert.equal(aHellos.at(-1).payload.request, r2, 'repeated ask names R2, not R1');

  // A publishes it, B reopens R2's accept and publishes it, A becomes friend.
  await w.drain(a);
  const bRecvRetry = await w.pullAndReceive(b);
  assert.equal(bRecvRetry.results[0]?.reason, 'already-friends');
  await w.drain(b);

  const aRecv = await w.pullAndReceive(a);
  assert.equal(aRecv.results.length, 1);
  assert.equal(aRecv.results[0].result, 'applied');
  assert.equal(aRecv.results[0].reason, 'friend');
  assert.equal(isFriend(a.store, B.id), true, 'A becomes friend on repeated answer to R2');
});

test('receiver code changes while the accept row is still pending — pending accept updates receiverCode and seals to the new key when publish recovers', T, async (t) => {
  const w = makeWorld(t);
  const a = w.addNode(A, { label: 'A' });
  const b = w.addNode(B, { label: 'B' });
  w.exchangeCards(a, b);

  // T0: A adds B (R1) and publishes hello 1. B adds A (B's own hello is dropped so A relies strictly on B's accept).
  const { request: r1 } = addFriend(a.store, {
    self: selfOf(A),
    peer: { id: B.id, code: codeRaw(B) },
    now: T0,
  });
  await w.drain(a);
  assert.equal(
    addFriend(b.store, { self: selfOf(B), peer: { id: A.id, code: codeRaw(A) }, now: T0 }).outcome,
    'added',
  );
  await w.drain(b);
  await w.dropInbox(a);

  // B cannot publish yet, so the accept row B queues when receiving A's hello 1 stays pending.
  const bOffline = w.google.client('B-offline', {
    publish: () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 503 UNAVAILABLE', 503),
  });
  const bRecv1 = await w.pullAndReceive(b);
  assert.equal(bRecv1.results[0]?.reason, 'friend');
  await w.drain(b, { pubsub: bOffline });

  const initialAccepts = rowsOfKind(b.store, 'accept');
  assert.equal(initialAccepts.length, 1);
  assert.equal(initialAccepts[0].status, 'pending', 'setup: accept row stays pending while B cannot publish');
  assert.equal(initialAccepts[0].payload.receiverCode, hex(codeRaw(A)), 'setup: pending accept holds A old code');

  // T0 + 1h: While that accept row is still pending, A rotates keys to A2 and B confirms the rotation
  // (and receives A2's new card, replacing A's old card).
  w.now = T0 + HOUR;
  const signedA2Card = encodeSigned({
    kind: 'card',
    from: A2.id,
    to: Buffer.alloc(16),
    id: mid(0x7a),
    created: w.now,
    expires: w.now + 10 * DAY,
    account: ACCOUNT_A,
    payload: { address: ADDRESS.get(A), ...cardKeys(A2) },
  });
  const a2Sig = signBoth(signedA2Card, seedsOf(A2));
  const parsedA2Card = readCard({
    data: frame(signedA2Card, a2Sig.ed25519, a2Sig.mldsa),
    attributes: { v: '1', k: 'card' },
  });
  const rotMsg = {
    kind: 'rotate',
    from: A.id,
    to: B.id,
    id: mid(0x7b),
    created: w.now,
    expires: w.now + DAY,
    account: ACCOUNT_A,
    payload: { card: signedA2Card, ed25519: a2Sig.ed25519, mldsa: a2Sig.mldsa },
  };
  assert.equal(receiveRotate(b.store, { self: selfOf(B), message: rotMsg, card: parsedA2Card, now: w.now }).outcome, 'pending');
  w.now = T0 + HOUR + MINUTE;
  assert.equal(confirmRotation(b.store, { code: codeOf(A2), now: w.now }).outcome, 'confirmed');
  putCard(b.store, A2, { now: w.now, address: ADDRESS.get(A), account: ACCOUNT_A });

  // The accept row is still pending (never published yet).
  assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'pending');

  // T0 + 6h: A (now A2) asks again for R1 carrying A2's new code; B receives it while still offline.
  w.now = T0 + SIX_HOURS;
  await w.settle(a, { identity: A2 });
  await w.drain(a, { identity: A2 });
  const bRecv2 = await w.pullAndReceive(b);
  assert.equal(bRecv2.results.length, 1);
  assert.equal(bRecv2.results[0].result, 'applied');
  assert.equal(bRecv2.results[0].reason, 'already-friends');

  // The single pending accept row now holds A2's new receiverCode and updated created timestamp.
  const updatedAccepts = rowsOfKind(b.store, 'accept');
  assert.equal(updatedAccepts.length, 1, 'still one accept row on B');
  assert.equal(updatedAccepts[0].status, 'pending');
  assert.equal(updatedAccepts[0].result, null);
  assert.equal(updatedAccepts[0].created, T0 + SIX_HOURS);
  assert.deepEqual(updatedAccepts[0].payload, {
    to: hex(A2.id),
    request: r1,
    senderCode: hex(codeRaw(B)),
    receiverCode: hex(codeRaw(A2)),
  }, 'pending accept row updated receiverCode to A2 new code');

  // B's publish recovers: seals and publishes the accept to A2's key (does not defer waiting for A's old card).
  await w.drain(b);
  assert.equal(rowsOfKind(b.store, 'accept')[0].status, 'done', 'accept published instead of deferring on stale code');
  assert.equal(w.google.queued(a.inbox), 1);

  // Verify A2 can open and apply the published accept and becomes a friend.
  const aRecv = await w.pullAndReceive(a, { identity: A2 });
  assert.equal(aRecv.results.length, 1);
  assert.equal(aRecv.results[0].result, 'applied');
  assert.equal(aRecv.results[0].reason, 'friend');
  assert.equal(isFriend(a.store, B.id), true, 'A2 opens the accept sealed to its new key and becomes friend');
});
