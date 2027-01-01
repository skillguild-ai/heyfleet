// Tests of a friend add while the peer's stored card has expired:
// - `friends add` with an expired card returns `waiting-for-card` immediately
//   with wording "no current card with this code is here yet" (contrast: no
//   card at all keeps "no card with this code has arrived yet"; already-friend
//   returns `already-friends`).
// - `createPublisher` processes the `add` row even when the peer's stored card
//   is expired (recording `friends.state = 'added'` and queueing `hello`), while
//   the `hello` row stays deferred until a current card arrives.
// - `friends list` shows `waiting-for-card` before drain and `added (waiting for
//   their confirmed answer)` after drain while `hello` waits.
// - The whole way: a notice arriving from B after A's `add` drained and
//   before B's new current card arrives waits (not refused as `not-friends` and
//   not inserted into `refused`), and is promoted to unread mail once B's new
//   card, A's `hello`, and B's `accept` complete the friendship.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { DEFER, enqueue, runOutbox } from '../../core/outbox.js';
import { createPublisher } from '../../core/publisher.js';
import { createTools } from '../../core/tools.js';
import { getFriend, isFriend, removeFriend, idText } from '../../core/friends.js';
import { setChat } from '../../core/chats.js';
import * as receive from '../../core/receive.js';
import { listUnread } from '../../core/notices.js';
import { readAll } from './helpers/read-all.js';
import { repoRoot } from './helpers/procs.js';
import {
  A, B, C, T0, MINUTE, HOUR,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, SUBSCRIPTION, certs,
  hex, mid, req, makeMessage, notice, pendingRows, fakePubSub,
} from './helpers/messages.js';
import { codeOf, putCard, befriendOn, rowsOfKind } from './helpers/peers.js';

const ADDRESS_A = 'owner/mac-a/claude-code';
const NO_CARD_TEXT = 'kept: no card with this code has arrived yet; the hello goes out when it does';
const EXPIRED_CARD_TEXT = 'kept: no current card with this code is here yet; the hello goes out when one arrives';

function setupCtx(t) {
  const base = process.env.TMPDIR || path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'issue145-expired-card-'));
  const file = path.join(dir, 'store.db');
  const store = openStore(file, { now: () => T0 });
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  t.after(() => {
    try { lease.release(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(lease.tryAcquire(), true, 'test lease acquired');
  return { dir, file, store, lease };
}

function makePublisher(ctx, { now = () => T0, pubsub } = {}) {
  const clock = typeof now === 'function' ? now : () => now;
  const calls = [];
  const ps = pubsub ?? {
    calls,
    async publish(topic, messages, opts) {
      opts?.guard?.();
      calls.push({ topic, messages });
      return messages.map((_, i) => `srv-${i}`);
    },
  };
  const handler = createPublisher({
    lease: ctx.lease,
    identity: A,
    pubsub: ps,
    account: ACCOUNT_A,
    tokens: {
      async idToken() { throw new Error('idToken must not be called'); },
      async accessToken() { throw new Error('accessToken must not be called'); },
    },
    clock,
  });
  return { handler, pubsub: ps };
}

const addRow = (code, now = T0) => ({
  requestId: hex(req(0x41)),
  kind: 'add',
  created: now,
  payload: { code },
});

const friendState = (store, peerId) =>
  store.db.prepare('SELECT state FROM friends WHERE id = ?').get(idText(peerId))?.state ?? null;

// A wait for the mailroom that notes its call and never ends.
const noAnswer = (waited) => (requestId) => {
  waited.push(requestId);
  return new Promise(() => {});
};

// Only promise steps run here: no timer, no I/O and no other turn of the event
// loop can take part in them, however loaded the machine is.
async function promiseSteps() {
  for (let i = 0; i < 100; i += 1) await null;
}

// Returns the answer of `call`, which must be there after promise steps alone.
// A wait that blocks the thread would go through Atomics.wait, so that must not
// be called.
async function answeredAtOnce(t, call, label) {
  const blocking = t.mock.method(Atomics, 'wait');
  let out = null;
  let failure = null;
  call().then((value) => { out = value; }, (error) => { failure = error; });
  await promiseSteps();
  assert.ifError(failure);
  assert.ok(out, `${label}: must return immediately, without waiting`);
  assert.equal(blocking.mock.callCount(), 0, `${label}: must not block the thread`);
  blocking.mock.restore();
  return out;
}

test('createPublisher add records added and queues hello even when stored card is expired (hello stays deferred until a fresh card arrives); contrast with no card returning DEFER', async (t) => {
  const cardCreated = T0 - HOUR;
  const cardExpires = T0; // lifetimeMs = HOUR => expires === T0

  // Contrast: no card stored at all -> DEFER.
  {
    const ctx = setupCtx(t);
    const { handler, pubsub } = makePublisher(ctx, { now: cardExpires });
    const out = await handler(addRow(codeOf(C), cardExpires));
    assert.equal(out, DEFER, 'no card at all must still DEFER');
    assert.equal(getFriend(ctx.store, C.id), null, 'no friends row created');
    assert.deepEqual(rowsOfKind(ctx.store, 'hello'), [], 'no hello queued');
    assert.equal(pubsub.calls.length, 0);
  }

  // Exact expiry boundary (now === card.expires): add is recorded, hello queued and deferred.
  {
    const ctx = setupCtx(t);
    const card = putCard(ctx.store, C, { now: cardCreated, lifetimeMs: HOUR });
    assert.equal(card.expires, cardExpires, 'set-up: card expires at T0');
    const { handler, pubsub } = makePublisher(ctx, { now: cardExpires });
    const out = await handler(addRow(codeOf(C), cardExpires));
    assert.deepEqual(out, {
      status: 'added',
      id: idText(C.id),
      address: 'owner/mac-c/orca',
      account: ACCOUNT_C,
    }, 'expired card at now === expires must record added, not DEFER');
    assert.equal(friendState(ctx.store, C.id), 'added', 'friends.state recorded as added');
    assert.ok(getFriend(ctx.store, C.id)?.ownerAddedAt != null, 'owner_added_at recorded');
    const hellos = rowsOfKind(ctx.store, 'hello');
    assert.equal(hellos.length, 1, 'hello queued');
    assert.equal(hellos[0].status, 'pending', 'hello pending');
    assert.equal(pubsub.calls.length, 0, 'nothing published yet');
  }

  // Full outbox drain sequence: expired card -> add completes, hello stays deferred until current card arrives.
  {
    const ctx = setupCtx(t);
    let now = T0;
    putCard(ctx.store, C, { now: T0 - 2 * HOUR, lifetimeMs: HOUR }); // expired at T0 - HOUR
    enqueue(ctx.store, { kind: 'add', payload: { code: codeOf(C) } });
    const { handler, pubsub } = makePublisher(ctx, { now: () => now });

    // First drain with expired card: add finishes, hello stays pending (deferred).
    await runOutbox(ctx.lease, handler);
    let [add] = rowsOfKind(ctx.store, 'add');
    let [hello] = rowsOfKind(ctx.store, 'hello');
    assert.equal(add.status, 'done', 'add row completes even while card is expired');
    assert.deepEqual(add.result, {
      status: 'added',
      id: idText(C.id),
      address: 'owner/mac-c/orca',
      account: ACCOUNT_C,
    });
    assert.equal(friendState(ctx.store, C.id), 'added');
    assert.ok(hello, 'hello row queued');
    assert.equal(hello.status, 'pending', 'hello stays deferred while card is expired');
    assert.equal(pubsub.calls.length, 0, 'hello not published while card is expired');

    // Fresh current card arrives -> next drain publishes hello.
    putCard(ctx.store, C, { now: T0, lifetimeMs: HOUR });
    now = T0 + 1000;
    await runOutbox(ctx.lease, handler);
    [hello] = rowsOfKind(ctx.store, 'hello');
    assert.equal(hello.status, 'done', 'hello completes once fresh card arrives');
    assert.equal(pubsub.calls.length, 1, 'hello published once');
    assert.equal(pubsub.calls[0].topic, 'messages');
    assert.equal(pubsub.calls[0].messages[0].attributes.k, 'hello');
  }
});

test('friends add with an expired card returns waiting-for-card immediately with exact "no current card" text (past expiry and boundary now === expires); contrasts with no card, current card, and already-friend', async (t) => {
  // Expired card: past expiry and exact boundary now === expires.
  for (const [label, now] of [
    ['past expiry', T0 + 1000],
    ['exact expiry boundary now === expires', T0],
  ]) {
    const ctx = setupCtx(t);
    putCard(ctx.store, C, { now: T0 - HOUR, lifetimeMs: HOUR }); // expires === T0

    const waited = [];
    const tools = createTools({
      store: ctx.store,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 20_000,
      pollMs: 20,
      wait: noAnswer(waited),
      kick: () => {},
      clock: () => now,
    });

    const out = await answeredAtOnce(t, () => tools.friends({ action: 'add', code: codeOf(C) }), label);

    assert.equal(out.status, 'waiting-for-card', `${label}: status must be waiting-for-card`);
    assert.equal(out.text, EXPIRED_CARD_TEXT, `${label}: exact expired-card wording`);
    assert.deepEqual(waited, [], `${label}: does not wait for the mailroom`);
    const [row] = rowsOfKind(ctx.store, 'add');
    assert.equal(row.status, 'pending');
    assert.deepEqual(row.payload, { code: codeOf(C) });
  }

  // Contrast: no card stored at all keeps the "no card ... has arrived yet" wording.
  {
    const ctx = setupCtx(t);
    const waited = [];
    const tools = createTools({
      store: ctx.store,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 20_000,
      pollMs: 20,
      wait: noAnswer(waited),
      kick: () => {},
      clock: () => T0,
    });

    const out = await answeredAtOnce(t, () => tools.friends({ action: 'add', code: codeOf(C) }), 'no card');

    assert.equal(out.status, 'waiting-for-card');
    assert.equal(out.text, NO_CARD_TEXT, 'no card keeps original wording');
    assert.deepEqual(waited, [], 'no card: does not wait for the mailroom');
  }

  // Boundary: 1 ms before expiry (now === expires - 1) is a current card, so it waits for mailroom (returns queued here).
  {
    const ctx = setupCtx(t);
    putCard(ctx.store, C, { now: T0 - HOUR, lifetimeMs: HOUR }); // expires === T0
    const waited = [];
    let endWait;
    const waitEnd = new Promise((resolve) => { endWait = resolve; });
    const tools = createTools({
      store: ctx.store,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      // The wait for the mailroom stays open until the case ends it.
      wait: (requestId) => {
        waited.push(requestId);
        return waitEnd;
      },
      kick: () => {},
      clock: () => T0 - 1,
    });
    let out = null;
    let failure = null;
    tools.friends({ action: 'add', code: codeOf(C) }).then((value) => { out = value; }, (error) => { failure = error; });
    try {
      await promiseSteps();
      assert.ifError(failure);
      assert.deepEqual(waited, rowsOfKind(ctx.store, 'add').map((row) => row.request_id), 'waits for the mailroom on the queued add');
      assert.equal(waited.length, 1);
      assert.equal(out, null, 'add is not answered while the wait for the mailroom is open');
    } finally {
      endWait({ status: 'timeout' }); // as for a mailroom that does not run
    }
    await promiseSteps();
    assert.ifError(failure);
    assert.equal(out?.status, 'queued', 'current card 1 ms before expiry must not return waiting-for-card');
  }

  // Contrast: already-friend peer still returns already-friends even when its stored card is expired.
  {
    const ctx = setupCtx(t);
    befriendOn(ctx.store, A, B, {
      now: T0 - 2 * HOUR,
      cardOpts: { now: T0 - 2 * HOUR, lifetimeMs: HOUR }, // expires at T0 - HOUR
    });
    assert.equal(isFriend(ctx.store, B.id), true);

    const tools = createTools({
      store: ctx.store,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 5000,
      pollMs: 20,
      kick: () => {},
      clock: () => T0,
    });

    const out = await tools.friends({ action: 'add', code: codeOf(B) });
    assert.equal(out.status, 'already-friends');
    assert.equal(rowsOfKind(ctx.store, 'add').length, 0, 'no add row queued for existing friend');
  }
});

test('friends list shows waiting-for-card before outbox drain, and added (waiting for their confirmed answer) after drain while hello stays pending', async (t) => {
  const ctx = setupCtx(t);
  const now = T0;
  putCard(ctx.store, C, { now: T0 - 2 * HOUR, lifetimeMs: HOUR }); // expired at T0 - HOUR

  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    submitTimeoutMs: 5000,
    pollMs: 20,
    kick: () => {},
    clock: () => now,
  });

  const addOut = await tools.friends({ action: 'add', code: codeOf(C) });
  assert.equal(addOut.status, 'waiting-for-card');

  const beforeDrain = await tools.friends({ action: 'list' });
  assert.deepEqual(
    beforeDrain.friends,
    [{ address: 'owner/mac-c/orca', code: codeOf(C), state: 'waiting-for-card', account: ACCOUNT_C }],
    'before drain: waiting-for-card, with the address and account of the stored card',
  );
  assert.equal(beforeDrain.text, `owner/mac-c/orca — waiting-for-card — ${codeOf(C)} — account ${ACCOUNT_C}`, 'before drain: line');

  // Drain the outbox with the real publisher while card is still expired.
  const { handler, pubsub } = makePublisher(ctx, { now });
  await runOutbox(ctx.lease, handler);

  const [add] = rowsOfKind(ctx.store, 'add');
  const [hello] = rowsOfKind(ctx.store, 'hello');
  assert.equal(add.status, 'done', 'add row drained');
  assert.equal(hello?.status, 'pending', 'hello row stays pending (deferred) while card is expired');
  assert.equal(pubsub.calls.length, 0, 'hello not published while card is expired');

  const afterDrain = await tools.friends({ action: 'list' });
  assert.deepEqual(
    afterDrain.friends,
    [{ address: 'owner/mac-c/orca', code: codeOf(C), state: 'added', account: ACCOUNT_C }],
    'after drain: state is added',
  );
  assert.equal(
    afterDrain.text,
    `owner/mac-c/orca — added (waiting for their confirmed answer) — ${codeOf(C)} — account ${ACCOUNT_C}`,
    'after drain: line shows added (waiting for their confirmed answer)',
  );
});

test('after add with expired card and drain, notice arriving before B\'s new card waits (not refused) and becomes unread mail once new card, hello, and accept arrive', async (t) => {
  const ctx = setupCtx(t);
  const CHAT = 'chat-kq-home';
  assert.equal(setChat(ctx.store, { chat: CHAT, bot: 'kq', name: 'home', now: T0 - 4 * HOUR }).status, 'set');

  // A and B were friends earlier with a card that has since expired; A removed B.
  befriendOn(ctx.store, A, B, {
    now: T0 - 3 * HOUR,
    cardOpts: { now: T0 - 3 * HOUR, lifetimeMs: HOUR }, // expired at T0 - 2 * HOUR
  });
  const REMOVED_AT = T0 - MINUTE;
  removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
  assert.equal(friendState(ctx.store, B.id), 'removed');

  let now = T0;
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    submitTimeoutMs: 5000,
    pollMs: 20,
    kick: () => {},
    clock: () => now,
  });
  const { handler, pubsub } = makePublisher(ctx, { now: () => now });

  // 1. A adds B while only B's expired card is stored.
  const addOut = await tools.friends({ action: 'add', code: codeOf(B) });
  assert.equal(addOut.status, 'waiting-for-card');

  // 2. A's outbox drains: `add` completes (state === 'added'), `hello` stays deferred while card is expired.
  await runOutbox(ctx.lease, handler);
  const [add] = rowsOfKind(ctx.store, 'add');
  assert.equal(add.status, 'done', 'add row completes');
  assert.equal(add.result?.status, 'added');
  assert.equal(friendState(ctx.store, B.id), 'added', 'friends.state is added');
  assert.equal(getFriend(ctx.store, B.id)?.ownerAddedAt, T0, 'owner_added_at recorded');
  const outstandingHex = getFriend(ctx.store, B.id)?.outstandingRequest;
  assert.ok(outstandingHex, 'outstanding request recorded');
  const helloBefore = rowsOfKind(ctx.store, 'hello').find((r) => r.payload.request === outstandingHex);
  assert.ok(helloBefore, 'new hello row queued for outstanding request');
  assert.equal(helloBefore.status, 'pending', 'hello stays deferred while card is expired');
  assert.equal(pubsub.calls.length, 0, 'hello not published before fresh card');

  // 3. B sends a notice to A BEFORE B's new current card arrives.
  const fromB = notice({
    n: 1,
    from: B,
    toBot: 'kq',
    created: T0 + 1000,
    expires: T0 + HOUR,
    body: 'hello before my new card arrived',
  });
  const recvNotice = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [fromB.pulled],
    now: T0 + 2000,
    certs,
  });
  assert.equal(
    recvNotice.results[0].result,
    'waiting',
    `notice must wait while peer is added (got ${JSON.stringify(recvNotice.results[0])})`,
  );
  assert.deepEqual(
    pendingRows(ctx.store).filter((r) => r.kind === 'waiting-notice').map((r) => r.message_id),
    [fromB.idHex],
    'notice kept in pending as waiting-notice',
  );
  assert.deepEqual(
    ctx.store.db.prepare('SELECT * FROM refused').all(),
    [],
    'notice must NOT be inserted into refused',
  );
  assert.deepEqual(
    listUnread(ctx.store, { chat: CHAT, now: T0 + 2000 }),
    [],
    'still waiting, not unread mail yet',
  );

  // 4. B's new current card arrives -> A's outbox drains and publishes hello.
  putCard(ctx.store, B, { now: T0 + 3000, lifetimeMs: HOUR });
  now = T0 + 4000;
  await runOutbox(ctx.lease, handler);
  const helloAfter = rowsOfKind(ctx.store, 'hello').find((r) => r.payload.request === outstandingHex);
  assert.ok(helloAfter, 'new hello row present after drain');
  assert.equal(helloAfter.status, 'done', 'hello published once B\'s new current card arrives');
  assert.equal(pubsub.calls.length, 1, 'one publish call for hello');
  assert.equal(pubsub.calls[0].topic, 'messages');
  assert.equal(pubsub.calls[0].messages[0].attributes.k, 'hello');

  // 5. B's accept arrives on A -> B becomes friend and B's waiting notice is promoted to unread mail.
  const acceptFromB = makeMessage({
    kind: 'accept',
    from: B,
    to: A,
    id: mid(0x22),
    ackId: 'ack-accept',
    created: T0 + 5000,
    expires: T0 + HOUR,
    account: ACCOUNT_B,
    payload: { request: Buffer.from(outstandingHex, 'hex') },
  });
  const recvAccept = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [acceptFromB.pulled],
    now: T0 + 6000,
    certs,
  });
  assert.equal(recvAccept.results[0].result, 'applied');
  assert.equal(recvAccept.results[0].reason, 'friend');
  assert.equal(isFriend(ctx.store, B.id), true, 'A and B are friends again');
  assert.deepEqual(
    pendingRows(ctx.store).filter((r) => r.kind === 'waiting-notice'),
    [],
    'waiting notice consumed on promotion',
  );

  const unread = listUnread(ctx.store, { chat: CHAT, now: T0 + 6000 });
  assert.deepEqual(unread.map((n) => n.messageId), [fromB.idHex], 'promoted notice appears in listUnread');
  const inbox = readAll(ctx.store, { chat: CHAT, now: T0 + 6000 });
  assert.deepEqual(inbox.map((n) => n.messageId), [fromB.idHex], 'promoted notice returned by readInbox');
  assert.equal(inbox[0].body, 'hello before my new card arrived');
});
