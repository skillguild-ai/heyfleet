// Tests of the mailroom receive loop, core/receive.js.
// Spec: docs/design.md "Mailroom: one per identity" (lease, pull loop, pull
//   interval, normative rules under the wake table), "Wire format v1"
//   (receiver checks, waiting hellos and accepts), "On each machine" (receive
//   order: verify, one transaction, then acknowledge), "Friend states".
// openspec/specs/message-delivery/spec.md: "Stored before acknowledged" (crash before
//   commit, crash after commit), "One mailroom per identity" (paused mailroom
//   wakes up late), "Messages wait while no mailroom runs" (idle).
// openspec/specs/secure-messages/spec.md: "Only the receiver can read a message",
//   "Every message is signed twice", "No duplicates, nothing stale", "Plain,
//   short text only", "The sending Google account is logged".
// openspec/specs/identity-and-friends/spec.md: "Mutual friend add" (hello from an added
//   code, kept hello, notice before friendship), "Remove a friend".
// A waiting hello becomes a kept hello by deleting the
//   waiting row first, in the same transaction, then calling receiveHello.
//
// Messages are built by hand from their parts (helpers/messages.js). The store
// and the lease are real, in a scratch folder under <repo>/.tmp; Pub/Sub, the
// clock, sleep and Google's key set are fakes. Expected values come from the
// interface and the spec, never from the code under test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { idText, isFriend, keptHellos, removeFriend, addFriend } from '../../core/friends.js';
import { Lease } from '../../core/lease.js';
import { openStore } from '../../core/store.js';
import { createPubSub } from '../../core/pubsub.js';
import { MAIN_SCHEMA } from './helpers/main-schema.js';
import * as receive from '../../core/receive.js';
import * as notices from '../../core/notices.js';
import { scratch, waitFor } from './helpers/procs.js';
import {
  A, B, C, B2, T0, NOW, SECOND, MINUTE, HOUR, DAY, WEEK,
  ACCOUNT_B, SUBSCRIPTION, JWK, certs,
  hex, mid, req, codeRaw, selfOf, frame,
  makeMessage, notice, redeliver, makeToken, audienceOf,
  setup, otherConnection, takeOver, loseAndRetake,
  storeCardOf, befriend, addOnly,
  messageRows, pendingRows, outboxRows,
  fakePubSub, acks, fakeTime, timedPulls, leaseLost,
} from './helpers/messages.js';

const A_ID = idText(A.id);
const B_ID = idText(B.id);
const C_ID = idText(C.id);
const ZERO = Object.freeze({ received: 0, stored: 0, applied: 0, waiting: 0, duplicate: 0, refused: 0, temporary: 0 });

const args = (ctx, ps, batch, extra = {}) => ({
  lease: ctx.lease,
  pubsub: ps,
  subscription: SUBSCRIPTION,
  identity: A,
  batch,
  now: NOW,
  certs,
  ...extra,
});
const receiveBatch = (ctx, ps, batch, extra) => receive.receiveBatch(args(ctx, ps, batch, extra));
const settleWaiting = (ctx, extra = {}) => receive.settleWaiting({ lease: ctx.lease, identity: A, now: NOW, certs, ...extra });

// Checks only the fields given.
function assertFields(actual, expected, what) {
  assert.ok(actual && typeof actual === 'object', `${what} is an object`);
  for (const [k, v] of Object.entries(expected)) assert.deepEqual(actual[k], v, `${what}.${k}`);
}
const lastAudit = (store) => store.auditLog().at(-1);
const auditFor = (store, idHex) => store.auditLog().filter((l) => l.id === idHex);
const accepts = (store) => outboxRows(store).filter((r) => r.kind === 'accept');

// A chat takes (bot, name) through core/chats.js (imported per call,
// so a missing module fails only the tests that use it). Tests whose audit
// line must read 'stored' hold kb/home first: a notice no chat is routed to
// gets "no chat" in its audit line.
async function holdChat(store, chat, bot, name = 'home') {
  const { setChat } = await import('../../core/chats.js');
  assert.equal(setChat(store, { chat, bot, name, now: T0 }).status, 'set', `set-up: ${chat} holds ${bot}/${name}`);
}

// ============================================================ storing a notice

// docs/design.md "On each machine" receive order; the notice row.
test('a notice from a friend is stored unread with every field of its row', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1, body: 'build 41 is green' });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assert.equal(out.results.length, 1);
  assertFields(out.results[0], {
    ackId: 'ack-1',
    result: 'stored',
    messageId: m.idHex,
    kind: 'notice',
    from: B_ID,
    accountOutcome: 'label only',
  }, 'result');
  assert.deepEqual(out.counts, { ...ZERO, received: 1, stored: 1 });
  const rows = messageRows(ctx.store);
  assert.equal(rows.length, 1);
  assertFields(rows[0], {
    message_id: m.idHex,
    kind: 'notice',
    from_id: B_ID,
    from_bot: 'kb-b',
    to_bot: 'kb',
    body: 'build 41 is green',
    created: T0,
    expires: T0 + HOUR,
    account: ACCOUNT_B,
    outcome: 'label only',
    wake: 0,
    state: 'unread',
  }, 'messages row');
});

// The column wake: 1, the sender expects something; 0, for information (the row above).
test('a notice whose sender expects something is stored with wake 1', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 2, wake: true });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assert.equal(messageRows(ctx.store)[0]?.wake, 1);
});

// spec "Stored before acknowledged": commit, then acknowledge.
test('a stored notice is acknowledged once, after its row is committed', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const seen = otherConnection(ctx.s, ctx.file);
  const m = notice({ n: 1 });
  let committedAtAck = null;
  const ps = fakePubSub({
    onAck: () => {
      committedAtAck = seen.db.prepare('SELECT count(*) AS n FROM messages WHERE message_id = ?').get(m.idHex).n;
    },
  });
  await receiveBatch(ctx, ps, [m.pulled]);
  assert.deepEqual(acks(ps), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: ['ack-1'] }]);
  assert.equal(committedAtAck, 1, 'another connection already sees the row when acknowledge is called');
});

// One acknowledge with every ack id except temporary ones, in batch order.
test('a batch is acknowledged in one call, in batch order, leaving out the temporary one', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  storeCardOf(ctx.store, C);
  const n1 = notice({ n: 1 });
  const n2 = notice({ n: 2, from: C }); // C is not a friend: refused
  const n3 = notice({ n: 3, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) }); // certs throw: temporary
  const n4 = redeliver(n1.pulled, 'ack-4'); // duplicate
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [n1.pulled, n2.pulled, n3.pulled, n4], {
    certs: async () => {
      throw new Error("could not fetch Google's certs");
    },
  });
  assert.deepEqual(out.results.map((r) => [r.ackId, r.result]), [
    ['ack-1', 'stored'],
    ['ack-2', 'refused'],
    ['ack-3', 'temporary'],
    ['ack-4', 'duplicate'],
  ]);
  assert.deepEqual(out.counts, { received: 4, stored: 1, applied: 0, waiting: 0, duplicate: 1, refused: 1, temporary: 1 });
  assert.deepEqual(acks(ps), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: ['ack-1', 'ack-2', 'ack-4'] }]);
});

// spec secure-messages "Plain, short text only": at most 7,500 UTF-8 bytes (since 2026-12-24); boundary at 7,500.
test('a body of exactly 7,500 UTF-8 bytes (astral characters) is stored', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const body = '😀'.repeat(1875); // 1,875 code points, 7,500 UTF-8 bytes
  const m = notice({ n: 1, body });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assert.equal(out.results[0].result, 'stored');
  assert.equal(messageRows(ctx.store)[0]?.body, body);
});

// spec "No duplicates, nothing stale": expired at or after expires; one ms before is fine.
test('a notice one ms before its expiry is stored', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1, created: NOW - HOUR, expires: NOW + 1 });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assert.equal(out.results[0].result, 'stored');
  assert.equal(messageRows(ctx.store).length, 1);
});

// docs/design.md Wire format: the associated data uses a fixed order, whatever order Pub/Sub gives.
test('attributes in another order still open and store', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1 });
  const { v, k, to } = m.pulled.attributes;
  const out = await receiveBatch(ctx, fakePubSub(), [{ ...m.pulled, attributes: { to, k, v } }]);
  assert.equal(out.results[0].result, 'stored');
});

// ============================================================ duplicates

// spec "Crash after commit, before acknowledgement" / "No duplicates": a redelivery is acked, not stored twice.
test('a redelivered notice is a duplicate: acknowledged and not stored twice', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1 });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [redeliver(m.pulled, 'ack-9')]);
  assertFields(out.results[0], { ackId: 'ack-9', result: 'duplicate', messageId: m.idHex }, 'result');
  assert.deepEqual(out.counts, { ...ZERO, received: 1, duplicate: 1 });
  assert.deepEqual(acks(ps), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: ['ack-9'] }]);
  assert.equal(messageRows(ctx.store).length, 1);
  assert.equal(lastAudit(ctx.store)?.result, 'duplicate');
});

test('the same message twice in one batch: stored once, the second a duplicate, both acknowledged', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1 });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled, redeliver(m.pulled, 'ack-2')]);
  assert.deepEqual(out.results.map((r) => r.result), ['stored', 'duplicate']);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2']]);
  assert.equal(messageRows(ctx.store).length, 1);
});

// ============================================================ permanent refusals

// Each case: a message refused in step 1 (or by friendship in step 2) is
// audited "refused: <reason>", acknowledged, and leaves no message or pending row.
const REFUSALS = [
  {
    name: 'attribute v other than 1',
    reason: 'version',
    build: () => notice({ n: 1, attrs: { v: '2' } }),
    known: { messageId: null, from: null },
  },
  {
    name: 'a card on the inbox',
    reason: 'kind',
    build: () => notice({ n: 1, attrs: { k: 'card' } }),
    known: { messageId: null, from: null, kind: 'card' },
  },
  {
    name: 'an unknown k attribute',
    reason: 'kind',
    build: () => notice({ n: 1, attrs: { k: 'letter' } }),
    known: { messageId: null, from: null },
  },
  {
    name: 'a signed kind that is not the k attribute',
    reason: 'kind',
    build: () => makeMessage({ kind: 'hello', id: mid(1), attrs: { k: 'notice' } }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'attribute to naming another identity',
    reason: 'not-for-us',
    build: () => notice({ n: 1, attrs: { to: C_ID } }),
    known: { messageId: null, from: null },
  },
  {
    name: 'signed field 4 naming another identity (outer to is ours)',
    reason: 'not-for-us',
    build: () => notice({ n: 1, to: C, sealFor: A, attrs: { to: idText(A.id) } }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'sealed to another identity\'s key',
    reason: 'cannot-open',
    build: () => notice({ n: 1, sealFor: C }),
    known: { messageId: null, from: null },
  },
  {
    name: 'one changed byte in the X-Wing ciphertext',
    reason: 'cannot-open',
    build: () => {
      const m = notice({ n: 1 });
      m.pulled.data[10] ^= 0x01;
      return m;
    },
    known: { messageId: null, from: null },
  },
  {
    name: 'one changed byte in the AES-GCM ciphertext',
    reason: 'cannot-open',
    build: () => {
      const m = notice({ n: 1 });
      m.pulled.data[1120 + 12 + 5] ^= 0x80;
      return m;
    },
    known: { messageId: null, from: null },
  },
  {
    name: 'one changed byte in the tag',
    reason: 'cannot-open',
    build: () => {
      const m = notice({ n: 1 });
      m.pulled.data[m.pulled.data.length - 1] ^= 0x01;
      return m;
    },
    known: { messageId: null, from: null },
  },
  {
    name: 'a changed attribute (sealed as accept, delivered as notice)',
    reason: 'cannot-open',
    build: () => notice({ n: 1, sealAttrs: { v: '1', k: 'accept', to: idText(A.id) } }),
    known: { messageId: null, from: null },
  },
  {
    name: 'sealed data too short',
    reason: 'cannot-open',
    build: () => {
      const m = notice({ n: 1 });
      m.pulled.data = m.pulled.data.subarray(0, 100);
      return m;
    },
    known: { messageId: null, from: null },
  },
  {
    name: 'bytes after the token part',
    reason: 'format',
    build: () => notice({ n: 1, trailing: Buffer.from([0, 0, 0, 0]) }),
  },
  {
    name: 'a plaintext of three parts (no token part)',
    reason: 'format',
    build: () => {
      const base = notice({ n: 1 });
      const signed = base.signed;
      // Re-sign is not needed: framing fails before signatures are checked.
      const three = frame(signed, Buffer.alloc(64), Buffer.alloc(3309));
      return notice({ n: 1, plaintext: three });
    },
  },
  {
    name: 'signed bytes with a wrong magic',
    reason: 'format',
    build: () => {
      const base = notice({ n: 1 });
      const bad = Buffer.from(base.signed);
      bad[4] = 'b'.charCodeAt(0); // "heyfleet/1" -> "beyfleet/1"
      return notice({ n: 1, plaintext: frame(bad, Buffer.alloc(64), Buffer.alloc(3309), Buffer.alloc(0)) });
    },
  },
  {
    name: 'an account label that is not UTF-8 (HEYFLEET_UTF8)',
    reason: 'format',
    build: () => notice({ n: 1, raw: true, account: Buffer.from([0xff, 0xfe, 0x41]) }),
  },
  {
    name: 'a lifetime over 7 days',
    reason: 'lifetime',
    build: () => notice({ n: 1, raw: true, created: T0, expires: T0 + WEEK + 1 }),
  },
  {
    name: 'a lifetime under 1 s',
    reason: 'lifetime',
    build: () => notice({ n: 1, raw: true, created: NOW + MINUTE, expires: NOW + MINUTE + 999 }),
  },
  {
    name: 'a notice exactly at its expiry',
    reason: 'expired',
    build: () => notice({ n: 1, created: NOW - HOUR, expires: NOW }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'a hello past its expiry',
    reason: 'expired',
    build: () => makeMessage({ kind: 'hello', id: mid(1), created: NOW - 2 * HOUR, expires: NOW - HOUR }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'a notice from an identity that is not a friend (card kept)',
    reason: 'not-friends',
    prepare: (store) => storeCardOf(store, C),
    build: () => notice({ n: 1, from: C }),
    known: { messageId: hex(mid(1)), from: C_ID },
  },
  {
    name: 'a notice from a friend with no card kept',
    reason: 'no-matching-card',
    noFriend: true,
    prepare: (store) => befriend(store, B, { card: false }),
    build: () => notice({ n: 1 }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    // Friendships pin keys in friends.pinned_keys so an unconfirmed
    // newer card in `cards` does not break a pinned friend; this case covers a
    // row from before that, whose pinned_keys is NULL and whose `cards` fallback holds other keys.
    name: 'a notice from a friend with no pinned keys whose newest card has other keys than the pinned code',
    reason: 'no-matching-card',
    noFriend: true,
    prepare: (store) => {
      befriend(store, B, { card: false });
      storeCardOf(store, B2, { now: T0 - HOUR });
    },
    build: () => notice({ n: 1 }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'a hello whose sender card has another code than the signed sender code',
    reason: 'no-matching-card',
    noFriend: true,
    prepare: (store) => storeCardOf(store, B2),
    build: () => makeMessage({ kind: 'hello', id: mid(1) }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'a notice whose Ed25519 signature alone is bad',
    reason: 'signature',
    build: () => notice({ n: 1, edSigner: C }),
    known: { messageId: hex(mid(1)), from: B_ID, accountOutcome: null },
  },
  {
    name: 'a notice whose ML-DSA-65 signature alone is bad',
    reason: 'signature',
    build: () => notice({ n: 1, mlSigner: C }),
    known: { messageId: hex(mid(1)), from: B_ID, accountOutcome: null },
  },
  {
    name: 'a notice signed with keys other than the friend\'s (both signatures)',
    reason: 'signature',
    build: () => notice({ n: 1, signer: B2 }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'a hello whose ML-DSA-65 signature alone is bad',
    reason: 'signature',
    noFriend: true,
    prepare: (store) => storeCardOf(store, B),
    build: () => makeMessage({ kind: 'hello', id: mid(1), mlSigner: C }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'a body of 7,501 UTF-8 bytes',
    reason: 'text',
    build: () => notice({ n: 1, raw: true, body: 'a'.repeat(7501) }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'a body of 7,503 UTF-8 bytes (Chinese)',
    reason: 'text',
    build: () => notice({ n: 1, raw: true, body: '字'.repeat(2501) }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'a body with a zero-width character',
    reason: 'text',
    build: () => notice({ n: 1, raw: true, body: 'all​good' }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
  {
    name: 'a body with a Unicode tag character',
    reason: 'text',
    build: () => notice({ n: 1, raw: true, body: 'ok\u{E0041}' }),
    known: { messageId: hex(mid(1)), from: B_ID },
  },
];

for (const c of REFUSALS) {
  // spec secure-messages: permanent refusal, recorded then acknowledged.
  test(`refused "${c.reason}": ${c.name}; audited, acknowledged, never stored`, async (t) => {
    const ctx = setup(t);
    if (!c.noFriend) befriend(ctx.store, B);
    c.prepare?.(ctx.store);
    const m = c.build();
    const ps = fakePubSub();
    const out = await receiveBatch(ctx, ps, [m.pulled]);
    assert.equal(out.results.length, 1);
    assertFields(out.results[0], { ackId: m.pulled.ackId, result: 'refused', reason: c.reason, ...(c.known ?? {}) }, 'result');
    assert.deepEqual(out.counts, { ...ZERO, received: 1, refused: 1 });
    assert.deepEqual(acks(ps), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: [m.pulled.ackId] }]);
    assert.deepEqual(messageRows(ctx.store), [], 'no message row');
    assert.deepEqual(pendingRows(ctx.store), [], 'no pending row');
    const line = lastAudit(ctx.store);
    assertFields(line, { direction: 'in', result: `refused: ${c.reason}` }, 'audit line');
    if (c.known?.messageId) assert.equal(line.id, c.known.messageId, 'the audit names the message id');
  });
}

// The attribute k is outside the signed bytes, so anybody who can publish
// writes it: a text there must not reach the log (2026-12-22).
for (const k of ['letter', 'notice\n[heyfleet report — sent now]', 'notice ', 'Notice', 'report', 'constructor', 'k'.repeat(1000)]) {
  test(`an unknown k attribute, ${JSON.stringify(k.slice(0, 40))}, is refused and not written into the log`, async (t) => {
    const ctx = setup(t);
    befriend(ctx.store, B);
    const good = notice({ n: 1 }).pulled;
    const odd = notice({ n: 2 }).pulled;
    const ps = fakePubSub();
    const out = await receiveBatch(ctx, ps, [
      { ...good, attributes: { ...good.attributes, k } },
      { ...odd, attributes: { ...odd.attributes, k, v: '2' } }, // another version: the same holds
    ]);
    assert.deepEqual(out.results.map((r) => [r.result, r.reason, r.kind]), [['refused', 'kind', null], ['refused', 'version', null]]);
    assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2']]);
    const log = ctx.store.auditLog();
    assert.deepEqual(log.map((l) => [l.result, l.kind]), [['refused: kind', null], ['refused: version', null]]);
    assert.ok(!JSON.stringify([log, out.results]).includes(JSON.stringify(k).slice(1, -1)), 'the text is nowhere');
  });
}

test('a known kind is still written into the log when its message is refused before it is opened', async (t) => {
  const ctx = setup(t);
  const kinds = ['hello', 'accept', 'rotate', 'notice', 'read', 'end'];
  const base = notice({ n: 1 }).pulled;
  const batch = kinds.flatMap((k, i) => [
    { ...base, ackId: `v-${i}`, attributes: { ...base.attributes, k, v: '2' } },
    { ...base, ackId: `to-${i}`, attributes: { ...base.attributes, k, to: C_ID } },
  ]);
  const out = await receiveBatch(ctx, fakePubSub(), batch);
  const expected = kinds.flatMap((k) => [['version', k], ['not-for-us', k]]);
  assert.deepEqual(out.results.map((r) => [r.reason, r.kind]), expected);
  assert.deepEqual(ctx.store.auditLog().map((l) => [l.result, l.kind]), expected.map(([reason, k]) => [`refused: ${reason}`, k]));
});

// spec identity-and-friends "Notice before friendship": hello received, code not added, then a notice.
test('a notice from an identity whose hello was kept but whose code was not added is refused not-friends', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  const hello = makeMessage({ kind: 'hello', id: mid(1), ackId: 'ack-1' });
  const first = await receiveBatch(ctx, fakePubSub(), [hello.pulled]);
  assertFields(first.results[0], { result: 'applied', reason: 'kept' }, 'the hello');
  const n = notice({ n: 2 });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [n.pulled]);
  assertFields(out.results[0], { result: 'refused', reason: 'not-friends' }, 'the notice');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-2']]);
  assert.equal(messageRows(ctx.store).filter((r) => r.kind === 'notice').length, 0);
});

// ============================================================ temporary failures

// A temporary failure: the account-proof check throwing; the rest of the batch goes on.
test('certs throwing makes that message temporary: not acknowledged, no row, no audit; the next one is stored', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const n1 = notice({ n: 1, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  const n2 = notice({ n: 2 });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [n1.pulled, n2.pulled], {
    certs: async () => {
      throw new Error("could not fetch Google's certs: timed out");
    },
  });
  assertFields(out.results[0], { ackId: 'ack-1', result: 'temporary' }, 'first');
  assertFields(out.results[1], { ackId: 'ack-2', result: 'stored' }, 'second');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-2']]);
  assert.deepEqual(messageRows(ctx.store).map((r) => r.message_id), [n2.idHex]);
  assert.deepEqual(auditFor(ctx.store, n1.idHex), [], 'no audit line for the temporary one');
});

// No acknowledge call when there is nothing to acknowledge; a broken database is temporary.
test('a closed database makes every message temporary, with no acknowledge call', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const seen = otherConnection(ctx.s, ctx.file);
  ctx.store.close();
  const m = notice({ n: 1 });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled]);
  assertFields(out.results[0], { result: 'temporary' }, 'result');
  assert.deepEqual(out.counts, { ...ZERO, received: 1, temporary: 1 });
  assert.deepEqual(acks(ps), [], 'no acknowledge call');
  assert.deepEqual(messageRows(seen), []);
  assert.deepEqual(seen.auditLog(), []);
});

// spec "Stored before acknowledged": database busy is temporary; Google delivers it again.
test('a busy database is temporary and not acknowledged; the redelivery after the lock goes is stored', { timeout: 30_000 }, async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const locker = otherConnection(ctx.s, ctx.file);
  const m = notice({ n: 1 });
  locker.db.exec('BEGIN IMMEDIATE');
  let out;
  try {
    out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  } finally {
    locker.db.exec('ROLLBACK');
  }
  assertFields(out.results[0], { result: 'temporary' }, 'while locked');
  assert.deepEqual(messageRows(ctx.store), []);
  const ps = fakePubSub();
  const again = await receiveBatch(ctx, ps, [redeliver(m.pulled, 'ack-2')]);
  assertFields(again.results[0], { result: 'stored' }, 'after the lock');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-2']]);
  assert.equal(messageRows(ctx.store).length, 1);
});

// ============================================================ account proof

// spec "The sending Google account is logged": label only without a token.
test('without a token the account outcome is "label only", in the result, the row and the audit', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1 });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assert.equal(out.results[0].accountOutcome, 'label only');
  assert.equal(messageRows(ctx.store)[0]?.outcome, 'label only');
  assertFields(lastAudit(ctx.store), { outcome: 'label only', account: ACCOUNT_B }, 'audit');
});

// spec scenario "Robot account within the hour".
test('a valid token for this message and label is "verified by Google" (certs passed through)', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1, token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: T0, expMs: T0 + HOUR }) });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assertFields(out.results[0], { result: 'stored', accountOutcome: 'verified by Google' }, 'result');
  assert.equal(messageRows(ctx.store)[0]?.outcome, 'verified by Google');
  assert.equal(lastAudit(ctx.store)?.outcome, 'verified by Google');
});

// spec scenario "Token from another message": logged, still delivered.
test('a token made for another message is "token did not match" and the notice is still stored', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({
    n: 1,
    token: () => makeToken({ signed: Buffer.from('x'), email: ACCOUNT_B, aud: audienceOf(Buffer.from('another message')) }),
  });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assertFields(out.results[0], { result: 'stored', accountOutcome: 'token did not match' }, 'result');
  assert.equal(messageRows(ctx.store)[0]?.outcome, 'token did not match');
  assert.equal(messageRows(ctx.store)[0]?.state, 'unread');
});

// spec scenario "Next-day delivery": late, not checked, still delivered.
test('a token whose hour has passed is "late, not checked" and the notice is still stored', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({
    n: 1,
    token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: T0 - 2 * HOUR, expMs: T0 - HOUR }),
  });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assertFields(out.results[0], { result: 'stored', accountOutcome: 'late, not checked' }, 'result');
});

// spec scenario "Account changes": delivered, and the log shows "account changed from X to Y".
test('a friend that used account X and sends with Y: stored, audited "account changed from X to Y"', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  await holdChat(ctx.store, 'chat-1', 'kb'); // routed to a chat, so no "no chat" in the line
  const Y = 'laptop-msg@my-gcp-project.iam.gserviceaccount.com';
  await receiveBatch(ctx, fakePubSub(), [notice({ n: 1 }).pulled]);
  assert.equal(lastAudit(ctx.store)?.result, 'stored', 'the first label is only recorded');
  const out = await receiveBatch(ctx, fakePubSub(), [notice({ n: 2, account: Y }).pulled]);
  assert.equal(out.results[0].result, 'stored');
  assertFields(lastAudit(ctx.store), { account: Y, result: `stored; account changed from ${ACCOUNT_B} to ${Y}` }, 'audit');
  await receiveBatch(ctx, fakePubSub(), [notice({ n: 3, account: Y }).pulled]);
  assert.equal(lastAudit(ctx.store)?.result, 'stored', 'Y is now the last seen account');
  assert.equal(messageRows(ctx.store).length, 3);
});

// The audit line of a stored notice.
test('the audit line of a stored notice names id, kind, from, to bot, account, outcome and result', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  await holdChat(ctx.store, 'chat-1', 'kb'); // routed to a chat, so no "no chat" in the line
  const before = ctx.store.auditLog().length;
  const m = notice({ n: 1, toBot: 'kb' });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  const lines = ctx.store.auditLog().slice(before);
  assert.equal(lines.length, 1, 'one audit line');
  assertFields(lines[0], {
    direction: 'in',
    id: m.idHex,
    kind: 'notice',
    from: B_ID,
    to: 'kb',
    account: ACCOUNT_B,
    outcome: 'label only',
    result: 'stored',
  }, 'audit line');
});

// spec "Both ends SHALL log every message ... never a body and never a token".
test('no audit line and no result ever holds a body or a token', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  storeCardOf(ctx.store, C);
  const body = 'BODY-MARKER-7f3a the deploy key rotated';
  const tokenOf = (signed) => makeToken({ signed, email: ACCOUNT_B });
  const batch = [
    notice({ n: 1, body, token: tokenOf }),
    notice({ n: 2, body, token: tokenOf, from: C }), // refused not-friends
    notice({ n: 3, body, token: tokenOf, edSigner: C }), // refused signature
    notice({ n: 4, raw: true, body: `${body}​`, token: tokenOf }), // refused text
  ];
  const out = await receiveBatch(ctx, fakePubSub(), batch.map((m) => m.pulled));
  const secrets = [body, 'BODY-MARKER-7f3a'];
  for (const m of batch) {
    secrets.push(m.token, m.token.split('.')[2], m.token.split('.')[1]);
  }
  const texts = [JSON.stringify(out)];
  for (const line of ctx.store.auditLog()) texts.push(...Object.values(line).filter((v) => typeof v === 'string'));
  assert.ok(ctx.store.auditLog().length >= 4, 'every message was audited');
  for (const text of texts) {
    for (const secret of secrets) assert.ok(!text.includes(secret), 'no body or token in the audit or the results');
  }
});

// ============================================================ hellos and accepts with a card

// docs/design.md "Friend states": a hello from an added code makes friends and queues the accept, together.
test('a hello from an added code: applied "friend", the accept queued, a read hello row, acknowledged', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const m = makeMessage({ kind: 'hello', id: mid(1), payload: { request: req(1) } });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled]);
  assertFields(out.results[0], { result: 'applied', reason: 'friend', kind: 'hello', from: B_ID, messageId: m.idHex }, 'result');
  assert.deepEqual(out.counts, { ...ZERO, received: 1, applied: 1 });
  assert.equal(isFriend(ctx.store, B.id), true);
  assert.deepEqual(accepts(ctx.store).map((r) => [r.payload, r.status]), [[
    { to: hex(B.id), request: hex(req(1)), senderCode: hex(codeRaw(A)), receiverCode: hex(codeRaw(B)) },
    'pending',
  ]]);
  const rows = messageRows(ctx.store);
  assert.equal(rows.length, 1);
  assertFields(rows[0], { message_id: m.idHex, kind: 'hello', state: 'read', body: null }, 'hello row');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
  assertFields(lastAudit(ctx.store), { direction: 'in', id: m.idHex, kind: 'hello', from: B_ID, to: A_ID, result: 'friend' }, 'audit');
});

// A redelivered applied hello is a duplicate and queues nothing more.
test('a redelivered hello is a duplicate and queues no second accept', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const m = makeMessage({ kind: 'hello', id: mid(1) });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [redeliver(m.pulled, 'ack-2')]);
  assertFields(out.results[0], { result: 'duplicate' }, 'redelivery');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-2']]);
  assert.equal(accepts(ctx.store).length, 1);
});

// spec "Mutual friend add": a hello from a code not yet added is kept, reaches no chat.
test('a hello from a code not added becomes a kept hello (applied "kept"), not a friend, no accept', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  const m = makeMessage({ kind: 'hello', id: mid(1), payload: { request: req(1) } });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled]);
  assertFields(out.results[0], { result: 'applied', reason: 'kept' }, 'result');
  assert.deepEqual(keptHellos(ctx.store, B.id), [
    { messageId: m.idHex, request: hex(req(1)), created: T0, expires: T0 + HOUR },
  ]);
  assert.equal(isFriend(ctx.store, B.id), false);
  assert.deepEqual(accepts(ctx.store), []);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
});

// docs/design.md "Friend states": an accept naming our current outstanding request makes friends.
test('an accept naming the outstanding request makes friends (applied "friend")', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  const request = addOnly(ctx.store, B);
  const m = makeMessage({ kind: 'accept', id: mid(1), payload: { request: Buffer.from(request, 'hex') } });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assertFields(out.results[0], { result: 'applied', reason: 'friend', kind: 'accept' }, 'result');
  assert.equal(isFriend(ctx.store, B.id), true);
  assertFields(messageRows(ctx.store)[0], { message_id: m.idHex, kind: 'accept', state: 'read' }, 'accept row');
});

// The friends outcome unknown-request makes the result refused with that reason.
test('an accept naming another request is refused "unknown-request" and acknowledged', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const m = makeMessage({ kind: 'accept', id: mid(1), payload: { request: req(9) } });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled]);
  assertFields(out.results[0], { result: 'refused', reason: 'unknown-request' }, 'result');
  assert.equal(isFriend(ctx.store, B.id), false);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
  assert.equal(lastAudit(ctx.store)?.result, 'refused: unknown-request');
});

// spec "Remove a friend", scenario "Late acceptance after removal".
test('an accept created before the removal arrives after it: refused "stale", B stays removed', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  const request = addOnly(ctx.store, B);
  removeFriend(ctx.store, { peerId: B.id, now: T0 + 30 * SECOND });
  const m = makeMessage({ kind: 'accept', id: mid(1), created: T0, payload: { request: Buffer.from(request, 'hex') } });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assertFields(out.results[0], { result: 'refused', reason: 'stale' }, 'result');
  assert.equal(isFriend(ctx.store, B.id), false);
});

// ============================================================ waiting for a card

// docs/design.md Wire format: a hello whose card has not arrived is kept, unverified, in pending.
test('a hello with no card yet waits: acknowledged, a waiting-hello row with the plaintext, no friend, no accept', async (t) => {
  const ctx = setup(t);
  addOnly(ctx.store, B); // added: even so, a waiting hello makes no friend by itself
  const m = makeMessage({ kind: 'hello', id: mid(1) });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled]);
  assertFields(out.results[0], { result: 'waiting', messageId: m.idHex, kind: 'hello', from: B_ID }, 'result');
  assert.deepEqual(out.counts, { ...ZERO, received: 1, waiting: 1 });
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
  const rows = pendingRows(ctx.store);
  assert.equal(rows.length, 1);
  assertFields(rows[0], { message_id: m.idHex, kind: 'waiting-hello', from_id: B_ID, created: T0, expires: T0 + HOUR }, 'pending row');
  assert.ok(Buffer.from(rows[0].data).equals(m.plaintext), 'data is the opened plaintext');
  assert.equal(isFriend(ctx.store, B.id), false);
  assert.deepEqual(accepts(ctx.store), []);
  assert.deepEqual(messageRows(ctx.store), [], 'never shown');
  assert.equal(lastAudit(ctx.store)?.result, 'waiting for card');
});

test('an accept with no card yet waits as a waiting-accept row and makes no friend', async (t) => {
  const ctx = setup(t);
  const request = addOnly(ctx.store, B);
  const m = makeMessage({ kind: 'accept', id: mid(1), payload: { request: Buffer.from(request, 'hex') } });
  const out = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assert.equal(out.results[0].result, 'waiting');
  assertFields(pendingRows(ctx.store)[0], { message_id: m.idHex, kind: 'waiting-accept', from_id: B_ID }, 'pending row');
  assert.equal(isFriend(ctx.store, B.id), false);
});

// expires = the earlier of the signed expiry and now + 7 days.
test('a waiting row expires at now + 7 days when the signed expiry is later (sender clock ahead)', async (t) => {
  const ctx = setup(t);
  const created = NOW + DAY;
  const m = makeMessage({ kind: 'hello', id: mid(1), created, expires: created + WEEK });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assert.equal(pendingRows(ctx.store)[0]?.expires, NOW + WEEK);
});

test('a waiting hello delivered again is a duplicate: acknowledged, still one pending row', async (t) => {
  const ctx = setup(t);
  const m = makeMessage({ kind: 'hello', id: mid(1) });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [redeliver(m.pulled, 'ack-2')]);
  assert.equal(out.results[0].result, 'duplicate');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-2']]);
  assert.equal(pendingRows(ctx.store).length, 1);
});

// settleWaiting: a card arrived, the code was added: verified, applied, friends and accept.
test('settleWaiting after the card arrives: a waiting hello from an added code makes friends and queues the accept', async (t) => {
  const ctx = setup(t);
  addOnly(ctx.store, B);
  const m = makeMessage({ kind: 'hello', id: mid(1), payload: { request: req(1) } });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  storeCardOf(ctx.store, B);
  const out = await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.deepEqual(out, { applied: 1, refused: 0, expired: 0 });
  assert.equal(isFriend(ctx.store, B.id), true);
  assert.deepEqual(accepts(ctx.store).map((r) => r.payload.request), [hex(req(1))]);
  assert.deepEqual(pendingRows(ctx.store).filter((r) => r.kind === 'waiting-hello'), []);
  assertFields(messageRows(ctx.store)[0], { message_id: m.idHex, kind: 'hello', state: 'read' }, 'hello row');
  assert.equal(lastAudit(ctx.store)?.result, 'friend');
});

// Delete the waiting row first, then receiveHello; else the kept hello is lost.
test('settleWaiting: a waiting hello from a code not added becomes a kept hello with the same message id', async (t) => {
  const ctx = setup(t);
  const m = makeMessage({ kind: 'hello', id: mid(1), payload: { request: req(1) } });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  storeCardOf(ctx.store, B);
  const out = await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.deepEqual(out, { applied: 1, refused: 0, expired: 0 });
  assert.deepEqual(keptHellos(ctx.store, B.id), [
    { messageId: m.idHex, request: hex(req(1)), created: T0, expires: T0 + HOUR },
  ]);
  assert.deepEqual(pendingRows(ctx.store).map((r) => [r.message_id, r.kind]), [[m.idHex, 'kept-hello']]);
  assert.equal(isFriend(ctx.store, B.id), false);
});

test('settleWaiting: a waiting accept naming the outstanding request makes friends once the card arrives', async (t) => {
  const ctx = setup(t);
  const request = addOnly(ctx.store, B);
  const m = makeMessage({ kind: 'accept', id: mid(1), payload: { request: Buffer.from(request, 'hex') } });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  storeCardOf(ctx.store, B);
  const out = await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.deepEqual(out, { applied: 1, refused: 0, expired: 0 });
  assert.equal(isFriend(ctx.store, B.id), true);
  assert.deepEqual(pendingRows(ctx.store), []);
});

test('settleWaiting: a card whose code is not the signed sender code: deleted, refused no-matching-card', async (t) => {
  const ctx = setup(t);
  addOnly(ctx.store, B);
  const m = makeMessage({ kind: 'hello', id: mid(1) });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  storeCardOf(ctx.store, B2); // a card for B's id with other keys
  const out = await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.deepEqual(out, { applied: 0, refused: 1, expired: 0 });
  assert.deepEqual(pendingRows(ctx.store), []);
  assert.equal(isFriend(ctx.store, B.id), false);
  assertFields(lastAudit(ctx.store), { id: m.idHex, result: 'refused: no-matching-card' }, 'audit');
});

test('settleWaiting: a waiting hello whose Ed25519 signature is bad: deleted, refused signature', async (t) => {
  const ctx = setup(t);
  addOnly(ctx.store, B);
  const m = makeMessage({ kind: 'hello', id: mid(1), edSigner: C });
  const first = await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  assert.equal(first.results[0].result, 'waiting', 'unverified while the card is missing');
  storeCardOf(ctx.store, B);
  const out = await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.deepEqual(out, { applied: 0, refused: 1, expired: 0 });
  assert.deepEqual(pendingRows(ctx.store), []);
  assert.equal(isFriend(ctx.store, B.id), false);
  assert.deepEqual(accepts(ctx.store), []);
  assert.equal(lastAudit(ctx.store)?.result, 'refused: signature');
});

test('settleWaiting: a row with no card yet is left alone', async (t) => {
  const ctx = setup(t);
  const m = makeMessage({ kind: 'hello', id: mid(1) });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  const out = await settleWaiting(ctx, { now: T0 + HOUR - 1 });
  assert.deepEqual(out, { applied: 0, refused: 0, expired: 0 });
  assert.deepEqual(pendingRows(ctx.store).map((r) => [r.message_id, r.kind]), [[m.idHex, 'waiting-hello']]);
});

test('settleWaiting: a waiting row at its expiry is deleted and audited "refused: expired"', async (t) => {
  const ctx = setup(t);
  const m = makeMessage({ kind: 'hello', id: mid(1) }); // expires T0 + HOUR
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  const out = await settleWaiting(ctx, { now: T0 + HOUR });
  assert.deepEqual(out, { applied: 0, refused: 0, expired: 1 });
  assert.deepEqual(pendingRows(ctx.store), []);
  assertFields(lastAudit(ctx.store), { id: m.idHex, result: 'refused: expired' }, 'audit');
});

test('settleWaiting without the lease throws HEYFLEET_LEASE_LOST and leaves the row', async (t) => {
  const ctx = setup(t);
  const m = makeMessage({ kind: 'hello', id: mid(1) });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  storeCardOf(ctx.store, B);
  ctx.lease.release();
  await assert.rejects(settleWaiting(ctx, { now: NOW + MINUTE }), leaseLost);
  assert.deepEqual(pendingRows(ctx.store).map((r) => r.kind), ['waiting-hello']);
});

// ============================================================ lease loss

// A call whose lease is not held throws at once.
test('receiveBatch without the lease throws HEYFLEET_LEASE_LOST: nothing stored or acknowledged', async (t) => {
  const ctx = setup(t, { acquire: false });
  befriend(ctx.store, B);
  const ps = fakePubSub();
  await assert.rejects(receiveBatch(ctx, ps, [notice({ n: 1 }).pulled]), leaseLost);
  assert.deepEqual(acks(ps), []);
  assert.deepEqual(messageRows(ctx.store), []);
});

// spec "Paused mailroom wakes up late": a takeover before the commit.
test('a takeover before the commit: throws HEYFLEET_LEASE_LOST, nothing committed or acknowledged', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const before = ctx.store.auditLog().length;
  const m = notice({ n: 1, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  const ps = fakePubSub();
  await assert.rejects(
    receiveBatch(ctx, ps, [m.pulled], {
      certs: async () => {
        await takeOver(ctx.s, ctx.file);
        return { keys: [JWK] };
      },
    }),
    leaseLost,
  );
  assert.deepEqual(acks(ps), []);
  assert.deepEqual(messageRows(ctx.store), []);
  assert.equal(ctx.store.auditLog().length, before, 'no audit line');
});

// A generation change, even one taken again by the same Lease object.
test('the lease lost and taken again before the commit: throws, nothing committed or acknowledged', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  const ps = fakePubSub();
  await assert.rejects(
    receiveBatch(ctx, ps, [m.pulled], {
      certs: async () => {
        await loseAndRetake(ctx.s, ctx.file, ctx.lease);
        return { keys: [JWK] };
      },
    }),
    leaseLost,
  );
  assert.deepEqual(acks(ps), []);
  assert.deepEqual(messageRows(ctx.store), []);
  assert.equal(ctx.lease.check(), true, 'the lease itself is held again; only the old batch stopped');
});

// A lost lease acknowledges nothing at all for that batch.
test('a takeover in the middle of a batch: nothing of the batch is acknowledged', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const n1 = notice({ n: 1 });
  const n2 = notice({ n: 2, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  const ps = fakePubSub();
  await assert.rejects(
    receiveBatch(ctx, ps, [n1.pulled, n2.pulled], {
      certs: async () => {
        await takeOver(ctx.s, ctx.file);
        return { keys: [JWK] };
      },
    }),
    leaseLost,
  );
  assert.deepEqual(acks(ps), []);
  assert.ok(!messageRows(ctx.store).some((r) => r.message_id === n2.idHex), 'the second is not stored');
});

// The generation is checked before the ack too.
test('a new generation after the commit stops the acknowledgement', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const lease = ctx.lease;
  let committed = false;
  const bumped = {
    get store() { return lease.store; },
    get held() { return lease.held; },
    get generation() { return committed ? lease.generation + 1 : lease.generation; },
    tryAcquire: () => lease.tryAcquire(),
    release: () => lease.release(),
    check: () => lease.check(),
    commit: (fn) => {
      const out = lease.commit(fn);
      committed = true;
      return out;
    },
    ack: (fn) => lease.ack(fn),
  };
  const ps = fakePubSub();
  await assert.rejects(receive.receiveBatch(args({ lease: bumped }, ps, [notice({ n: 1 }).pulled])), leaseLost);
  assert.deepEqual(acks(ps), [], 'not acknowledged under another generation');
});

// ============================================================ crash tests (real child processes)

const identityHex = (who) => Object.fromEntries(Object.entries(who).map(([k, v]) => [k, Buffer.from(v).toString('hex')]));
const toWire = (pulled) => ({ ...pulled, data: Buffer.from(pulled.data).toString('base64') });

async function childHolder(ctx) {
  const child = await ctx.s.receiveChild({ file: ctx.file, holder: 'child', takeoverMs: 45_000, renewMs: 100 });
  assert.equal(child.startError, null, `the child could not start: ${JSON.stringify(child.startError)}`);
  const got = await child.request('acquire');
  assert.equal(got.value, true, 'the child takes the lease');
  return child;
}

async function waitChild(child, type) {
  const m = await waitFor(
    () => child.messages.find((x) => x && (x.type === type || x.type === 'receiveError' || x.type === 'received')),
    { timeoutMs: 10_000, what: `the child to report ${type}` },
  );
  if (m.type !== type) assert.fail(`the child ended before ${type}: ${JSON.stringify(m)}`);
  return m;
}

// After the child is killed, this process takes the lease over.
async function takeOverFromDeadChild(ctx) {
  const lease = new Lease(ctx.store, { holder: 'P', takeoverMs: 300, renewMs: 60_000 });
  ctx.s.onCleanup(() => lease.release());
  await waitFor(() => lease.tryAcquire() === true, { timeoutMs: 5000, what: 'this process to take over' });
  return lease;
}

// spec "Crash before commit": Google delivers it again and it is stored once.
test('crash before commit (child killed while verifying): nothing stored or acknowledged; the redelivery is stored once', { timeout: 30_000 }, async (t) => {
  const ctx = setup(t, { acquire: false });
  befriend(ctx.store, B);
  const m = notice({ n: 1, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  const child = await childHolder(ctx);
  await child.request('receive', {
    batch: [toWire(m.pulled)],
    identity: identityHex(A),
    subscription: SUBSCRIPTION,
    now: NOW,
    keys: { keys: [JWK] },
    hang: 'certs',
  });
  await waitChild(child, 'in-certs');
  child.kill('SIGKILL');
  await child.exited;
  assert.ok(!child.messages.some((x) => x.type === 'acking'), 'the child acknowledged nothing');
  assert.deepEqual(messageRows(ctx.store), [], 'nothing committed');

  const lease = await takeOverFromDeadChild(ctx);
  const ps = fakePubSub();
  const out = await receive.receiveBatch(args({ lease }, ps, [redeliver(m.pulled, 'ack-2')]));
  assert.equal(out.results[0].result, 'stored');
  assert.equal(messageRows(ctx.store).length, 1);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-2']]);
});

// spec "Crash after commit, before acknowledgement": acknowledged, not shown twice.
test('crash after commit, before the ack: the redelivery is a duplicate, acknowledged; one unread row, announced once', { timeout: 30_000 }, async (t) => {
  const ctx = setup(t, { acquire: false });
  befriend(ctx.store, B);
  const m = notice({ n: 1 });
  const child = await childHolder(ctx);
  await child.request('receive', {
    batch: [toWire(m.pulled)],
    identity: identityHex(A),
    subscription: SUBSCRIPTION,
    now: NOW,
    keys: { keys: [JWK] },
    hang: 'ack',
  });
  const acking = await waitChild(child, 'acking');
  assert.deepEqual(acking.ackIds, ['ack-1']);
  assert.equal(messageRows(ctx.store).length, 1, 'committed before the ack');
  child.kill('SIGKILL');
  await child.exited;

  await holdChat(ctx.store, 'chat-1', 'kb'); // claims are per receiving chat
  const first = notices.claimAnnouncements(ctx.store, { chat: 'chat-1', now: NOW });
  assert.equal(first.claimed, 1, 'announced once after the crash');

  const lease = await takeOverFromDeadChild(ctx);
  const ps = fakePubSub();
  const out = await receive.receiveBatch(args({ lease }, ps, [redeliver(m.pulled, 'ack-2')]));
  assert.equal(out.results[0].result, 'duplicate');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-2']]);
  const rows = messageRows(ctx.store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'unread');
  const second = notices.claimAnnouncements(ctx.store, { chat: 'chat-1', now: NOW });
  assert.deepEqual(second, { claimed: 0, unread: 1, hint: null }, 'not announced again');
});

// ============================================================ runInbox

const inboxArgs = (ctx, ps, time, controller, extra = {}) => ({
  lease: ctx.lease,
  pubsub: ps,
  subscription: SUBSCRIPTION,
  identity: A,
  clock: time.clock,
  sleep: time.sleep,
  certs,
  signal: controller.signal,
  ...extra,
});
const RUN = { timeout: 15_000 };

// docs/design.md Pull loop: one pull in flight; each batch handled before the next pull.
test('runInbox: one pull in flight; a batch is stored and acknowledged before the next pull', RUN, async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const time = fakeTime();
  const controller = new AbortController();
  const m = notice({ n: 1 });
  let atSecondPull = null;
  const ps = fakePubSub({
    controller,
    pulls: [
      [m.pulled],
      () => {
        atSecondPull = { rows: messageRows(ctx.store).length, acks: acks(ps).length };
        return [];
      },
    ],
  });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller));
  assert.equal(ps.maxInFlight, 1, 'never two pulls at once');
  assert.deepEqual(atSecondPull, { rows: 1, acks: 1 });
  assert.ok(ps.calls.filter((c) => c.op === 'pull').every((c) => c.sub === SUBSCRIPTION), 'pulls the inbox');
});

// runInbox returns its counts when the signal aborts.
test('runInbox returns its counts when the signal aborts', RUN, async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  storeCardOf(ctx.store, C);
  const time = fakeTime();
  const controller = new AbortController();
  const n1 = notice({ n: 1 });
  const n2 = notice({ n: 2, from: C });
  const ps = fakePubSub({ controller, pulls: [[n1.pulled, n2.pulled], [redeliver(n1.pulled, 'ack-3')]] });
  const out = await receive.runInbox(inboxArgs(ctx, ps, time, controller));
  assert.deepEqual(out, { pulls: 3, received: 3, stored: 1, applied: 0, waiting: 0, duplicate: 1, refused: 1, temporary: 0 });
});

test('runInbox with an aborted signal pulls nothing and returns zero counts', RUN, async (t) => {
  const ctx = setup(t);
  const time = fakeTime();
  const controller = new AbortController();
  controller.abort();
  const ps = fakePubSub({ pulls: [[notice({ n: 1 }).pulled]] });
  const out = await receive.runInbox(inboxArgs(ctx, ps, time, controller));
  assert.deepEqual(out, { pulls: 0, ...ZERO });
  assert.equal(ps.pullCount, 0);
});

// Each turn first calls settleWaiting, then pulls.
test('runInbox settles waiting rows before each pull, on the first turn and on later ones', RUN, async (t) => {
  const ctx = setup(t);
  addOnly(ctx.store, B);
  addOnly(ctx.store, C);
  // B's hello waits before the loop starts; its card arrives before the loop.
  const helloB = makeMessage({ kind: 'hello', from: B, id: mid(1), ackId: 'ack-1' });
  await receiveBatch(ctx, fakePubSub(), [helloB.pulled]);
  storeCardOf(ctx.store, B);
  // C's hello comes with the first pull and waits; its card arrives during the second pull.
  const helloC = makeMessage({ kind: 'hello', from: C, id: mid(2), ackId: 'ack-2' });
  const time = fakeTime();
  const controller = new AbortController();
  const seen = {};
  const ps = fakePubSub({
    controller,
    pulls: [
      () => {
        seen.firstPull = { b: isFriend(ctx.store, B.id) };
        return [helloC.pulled];
      },
      () => {
        seen.secondPull = { c: isFriend(ctx.store, C.id) };
        storeCardOf(ctx.store, C);
        return [];
      },
      () => {
        seen.thirdPull = { c: isFriend(ctx.store, C.id) };
        return [];
      },
    ],
  });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller));
  assert.deepEqual(seen, { firstPull: { b: true }, secondPull: { c: false }, thirdPull: { c: true } });
});

// docs/design.md: two empty pulls start at least 5 s apart.
test('runInbox: after an empty pull the next starts minEmptyGapMs after that pull started', RUN, async (t) => {
  const ctx = setup(t);
  const time = fakeTime({ pullMs: 1000 });
  const controller = new AbortController();
  const { pulls, starts } = timedPulls(time, [[], []]);
  const ps = fakePubSub({ controller, pulls });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller));
  assert.equal(starts.length, 2);
  assert.equal(starts[1] - starts[0], 5000, 'exactly the default 5000 ms after the start of the empty pull');
  assert.ok(time.sleeps.includes(4000), `slept the rest, 4000 ms: ${JSON.stringify(time.sleeps)}`);
});

test('runInbox honours minEmptyGapMs', RUN, async (t) => {
  const ctx = setup(t);
  const time = fakeTime({ pullMs: 100 });
  const controller = new AbortController();
  const { pulls, starts } = timedPulls(time, [[], []]);
  const ps = fakePubSub({ controller, pulls });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller, { minEmptyGapMs: 30_000 }));
  assert.equal(starts[1] - starts[0], 30_000);
});

test('runInbox does not wait when an empty pull already took longer than the gap', RUN, async (t) => {
  const ctx = setup(t);
  const time = fakeTime({ pullMs: 18_500 }); // measured: Google holds an empty pull 18.5 s
  const controller = new AbortController();
  const { pulls, starts, ends } = timedPulls(time, [[], []]);
  const ps = fakePubSub({ controller, pulls });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller));
  assert.equal(starts[1], ends[0], 'the second pull starts at once');
  assert.ok(time.sleeps.slice(0, 1).every((ms) => ms <= 0), `no wait before the second pull: ${JSON.stringify(time.sleeps)}`);
});

test('runInbox: after a pull that returned messages the next pull starts at once', RUN, async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const time = fakeTime({ pullMs: 1000 });
  const controller = new AbortController();
  let sleepsAtSecond = null;
  const { pulls, starts, ends } = timedPulls(time, [
    [notice({ n: 1 }).pulled],
    () => {
      sleepsAtSecond = [...time.sleeps];
      return [];
    },
  ]);
  const ps = fakePubSub({ controller, pulls });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller));
  assert.equal(starts[1], ends[0]);
  assert.ok(sleepsAtSecond.every((ms) => ms <= 0), `no wait: ${JSON.stringify(sleepsAtSecond)}`);
});

// docs/design.md Pull loop: back off from 1 s up to 60 s; back to 1 s after a good pull.
test('runInbox backs off 1000, 2000, 4000, 8000 ms on pull errors, through onError, and resets after a good pull', RUN, async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const time = fakeTime();
  const controller = new AbortController();
  const errors = [1, 2, 3, 4, 5].map((n) => new Error(`pull failed ${n}`));
  const seen = [];
  const ps = fakePubSub({
    controller,
    pulls: [errors[0], errors[1], errors[2], errors[3], [notice({ n: 1 }).pulled], errors[4]],
  });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller, { onError: (e) => seen.push(e) }));
  assert.deepEqual(time.sleeps.slice(0, 5), [1000, 2000, 4000, 8000, 1000]);
  assert.deepEqual(seen, errors);
  assert.equal(messageRows(ctx.store).length, 1, 'the good pull was handled');
});

test('runInbox backoff is capped at 60000 ms', RUN, async (t) => {
  const ctx = setup(t);
  const time = fakeTime();
  const controller = new AbortController();
  const ps = fakePubSub({ controller, pulls: Array.from({ length: 8 }, (_, i) => new Error(`down ${i}`)) });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller, { onError: () => {} }));
  assert.deepEqual(time.sleeps.slice(0, 8), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
});

test('runInbox: an acknowledge error goes to onError and backs off 1000 ms; the loop goes on', RUN, async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const time = fakeTime();
  const controller = new AbortController();
  const ackFailure = new Error('acknowledge failed');
  let failed = false;
  const seen = [];
  const ps = fakePubSub({
    controller,
    pulls: [[notice({ n: 1 }).pulled], []],
    ackError: () => {
      if (failed) return null;
      failed = true;
      return ackFailure;
    },
  });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller, { onError: (e) => seen.push(e) }));
  assert.deepEqual(seen, [ackFailure]);
  assert.equal(time.sleeps[0], 1000);
  assert.ok(ps.pullCount >= 2, 'it pulled again');
  assert.equal(messageRows(ctx.store).length, 1, 'stored before the failed acknowledge');
});

// spec "Paused mailroom wakes up late": no pull, commit or ack after a takeover.
test('runInbox rejects with HEYFLEET_LEASE_LOST after a takeover during a pull, and pulls nothing more', RUN, async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const time = fakeTime();
  const controller = new AbortController();
  const errors = [];
  const ps = fakePubSub({
    controller,
    pulls: [
      async () => {
        await takeOver(ctx.s, ctx.file);
        return [notice({ n: 1 }).pulled];
      },
      [notice({ n: 2 }).pulled],
    ],
  });
  await assert.rejects(receive.runInbox(inboxArgs(ctx, ps, time, controller, { onError: (e) => errors.push(e) })), leaseLost);
  assert.equal(ps.pullCount, 1);
  assert.deepEqual(acks(ps), []);
  assert.deepEqual(messageRows(ctx.store), []);
  assert.deepEqual(errors, [], 'a lease loss is not handed to onError');
});

test('runInbox rejects when the lease is lost and taken again during a wait, and pulls nothing after it', RUN, async (t) => {
  const ctx = setup(t);
  const time = fakeTime({ pullMs: 1000 });
  const controller = new AbortController();
  let retaken = false;
  const ps = fakePubSub({ controller, pulls: [[], [], []] });
  const sleep = async (ms) => {
    if (!retaken) {
      retaken = true;
      await loseAndRetake(ctx.s, ctx.file, ctx.lease);
    }
    await time.sleep(ms);
  };
  await assert.rejects(receive.runInbox({ ...inboxArgs(ctx, ps, time, controller), sleep }), leaseLost);
  assert.ok(retaken, 'the wait after the empty pull ran');
  assert.equal(ps.pullCount, 1, 'no pull under the new generation');
});

test('runInbox without the lease rejects with HEYFLEET_LEASE_LOST and pulls nothing', RUN, async (t) => {
  const ctx = setup(t, { acquire: false });
  const time = fakeTime();
  const controller = new AbortController();
  const ps = fakePubSub({ controller, pulls: [[]] });
  await assert.rejects(receive.runInbox(inboxArgs(ctx, ps, time, controller)), leaseLost);
  assert.equal(ps.pullCount, 0);
});

// A second runInbox on the same Lease while one runs resolves null at once.
test('a second runInbox on the same Lease while one runs resolves null and pulls nothing', RUN, async (t) => {
  const ctx = setup(t);
  const time = fakeTime();
  const controller = new AbortController();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let firstPullStarted = false;
  const ps1 = fakePubSub({
    controller,
    pulls: [
      async () => {
        firstPullStarted = true;
        await gate;
        return [];
      },
    ],
  });
  const first = Promise.resolve().then(() => receive.runInbox(inboxArgs(ctx, ps1, time, controller)));
  let firstEnded = false;
  first.then(
    () => { firstEnded = true; },
    () => { firstEnded = true; },
  );
  await waitFor(() => firstPullStarted || firstEnded, { timeoutMs: 5000, what: 'the first loop to pull' });
  if (!firstPullStarted) await first; // the first loop ended early: show why
  assert.ok(firstPullStarted, 'the first loop is pulling');
  const ps2 = fakePubSub({ pulls: [[]] });
  const second = await receive.runInbox(inboxArgs(ctx, ps2, fakeTime(), new AbortController()));
  assert.equal(second, null);
  assert.equal(ps2.pullCount, 0);
  controller.abort();
  release();
  const out = await first;
  assert.equal(out.pulls, 1);
});

// ============================================================ checks again at commit, and a check that fails for a time

// Friendship is checked again at commit (removed meanwhile: refused not-friends).
// The sender is removed (by another connection, as another process would)
// after the verify step has passed, before the commit.
test('a friend removed between verify and commit: the notice is refused not-friends, acked, not stored', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const other = otherConnection(ctx.s, ctx.file);
  const m = notice({ n: 1, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  let removed = false;
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled], {
    certs: async () => {
      removeFriend(other, { peerId: B.id, now: NOW });
      removed = true;
      return { keys: [JWK] };
    },
  });
  assert.ok(removed, 'the removal ran during verify');
  assertFields(out.results[0], { ackId: 'ack-1', result: 'refused', reason: 'not-friends', messageId: m.idHex }, 'result');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
  assert.deepEqual(messageRows(ctx.store), [], 'no message row');
  assertFields(lastAudit(ctx.store), { direction: 'in', id: m.idHex, result: 'refused: not-friends' }, 'audit');
});

// runInbox: a waiting row whose check fails for a temporary
// reason stays in pending; onError is called, no backoff, the pull of that turn
// still happens; other waiting rows of that turn are still settled.
// Set-up: B's hello carries a token and waits; C's hello has none and waits;
// both cards are then stored. certs throws until the first pull.
async function waitingWithBrokenCerts(t) {
  const ctx = setup(t);
  addOnly(ctx.store, B);
  addOnly(ctx.store, C);
  const helloB = makeMessage({
    kind: 'hello', from: B, id: mid(1), ackId: 'ack-1',
    token: (signed) => makeToken({ signed, email: ACCOUNT_B }),
  });
  const helloC = makeMessage({ kind: 'hello', from: C, id: mid(2), ackId: 'ack-2' });
  const first = await receiveBatch(ctx, fakePubSub(), [helloB.pulled, helloC.pulled]);
  assert.deepEqual(first.results.map((r) => r.result), ['waiting', 'waiting'], 'set-up: both wait for their card');
  storeCardOf(ctx.store, B);
  storeCardOf(ctx.store, C);
  const certsError = new Error("could not fetch Google's certs: timed out");
  const state = { broken: true };
  const flakyCerts = async () => {
    if (state.broken) throw certsError;
    return { keys: [JWK] };
  };
  return { ctx, helloB, certsError, state, flakyCerts };
}

test('runInbox: a waiting hello whose certs check throws goes to onError, with no backoff; the pull still happens and the row stays', RUN, async (t) => {
  const { ctx, helloB, certsError, state, flakyCerts } = await waitingWithBrokenCerts(t);
  const time = fakeTime();
  const controller = new AbortController();
  const errors = [];
  let atFirstPull = null;
  const ps = fakePubSub({
    controller,
    pulls: [
      () => {
        atFirstPull = {
          errors: [...errors],
          sleeps: [...time.sleeps],
          waitingB: pendingRows(ctx.store).filter((r) => r.message_id === helloB.idHex).map((r) => r.kind),
          friendB: isFriend(ctx.store, B.id),
          friendC: isFriend(ctx.store, C.id),
        };
        state.broken = false;
        return [];
      },
    ],
  });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller, { certs: flakyCerts, onError: (e) => errors.push(e) }));
  assert.ok(atFirstPull, 'the pull of that same turn happened');
  assert.deepEqual(atFirstPull.errors, [certsError], 'onError got the certs error before the pull');
  assert.deepEqual(atFirstPull.sleeps, [], 'no backoff sleep for it');
  assert.deepEqual(atFirstPull.waitingB, ['waiting-hello'], 'the waiting row is still in pending');
  assert.equal(atFirstPull.friendB, false);
  assert.equal(atFirstPull.friendC, true, 'the other waiting row of that turn was settled');
});

test('runInbox: once certs work again, a later turn applies the waiting hello that failed for a temporary reason', RUN, async (t) => {
  const { ctx, helloB, state, flakyCerts } = await waitingWithBrokenCerts(t);
  const time = fakeTime();
  const controller = new AbortController();
  let atSecondPull = null;
  const ps = fakePubSub({
    controller,
    pulls: [
      () => {
        state.broken = false;
        return [];
      },
      () => {
        atSecondPull = {
          friendB: isFriend(ctx.store, B.id),
          waitingB: pendingRows(ctx.store).filter((r) => r.message_id === helloB.idHex).map((r) => r.kind),
        };
        return [];
      },
    ],
  });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller, { certs: flakyCerts, onError: () => {} }));
  assert.deepEqual(atSecondPull, { friendB: true, waitingB: [] });
  assert.equal(accepts(ctx.store).filter((r) => r.payload.to === hex(B.id)).length, 1, 'one accept to B is queued');
});

// settleWaiting on its own leaves such a row and does not throw.
test('settleWaiting with a certs function that throws resolves, and leaves the waiting row as it is', async (t) => {
  const { ctx, helloB, flakyCerts } = await waitingWithBrokenCerts(t);
  await assert.doesNotReject(settleWaiting(ctx, { certs: flakyCerts, now: NOW + MINUTE }));
  assert.deepEqual(
    pendingRows(ctx.store).filter((r) => r.message_id === helloB.idHex).map((r) => r.kind),
    ['waiting-hello'],
  );
  assert.equal(isFriend(ctx.store, B.id), false);
  assert.equal(isFriend(ctx.store, C.id), true, 'the other waiting row was settled');
});

// ============================================================ takeovers, waiting notices, expiry and the batch budget

const refusedRows = (store) => store.db.prepare('SELECT * FROM refused ORDER BY message_id').all().map((r) => ({ ...r }));
const noticeRows = (store) => messageRows(store).filter((r) => r.kind === 'notice');
const resultsFor = (store, idHex) => auditFor(store, idHex).map((l) => l.result);

// ---------------------------------------------------------------- a guard on each request to Google

// Reproduction: takeover during the last waiting hello's certs lookup, which then throws.
test('a takeover during a waiting hello\'s certs lookup that then throws: runInbox pulls nothing and rejects LEASE_LOST', RUN, async (t) => {
  const ctx = setup(t);
  addOnly(ctx.store, B);
  const hello = makeMessage({ kind: 'hello', id: mid(1), token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  const first = await receiveBatch(ctx, fakePubSub(), [hello.pulled]);
  assert.equal(first.results[0].result, 'waiting', 'set-up: the hello waits for its card');
  storeCardOf(ctx.store, B);
  const time = fakeTime();
  const controller = new AbortController();
  const ps = fakePubSub({ controller, pulls: [[], []] });
  const certsThatLoseTheLease = async () => {
    await takeOver(ctx.s, ctx.file);
    throw new Error("could not fetch Google's certs");
  };
  await assert.rejects(
    receive.runInbox(inboxArgs(ctx, ps, time, controller, { certs: certsThatLoseTheLease, onError: () => {} })),
    leaseLost,
  );
  assert.equal(ps.pullCount, 0, 'the former holder did not pull');
  assert.deepEqual(acks(ps), []);
});

test('runInbox passes a guard to each pull and acknowledge; it passes while held and throws LEASE_LOST after a takeover', RUN, async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const time = fakeTime();
  const controller = new AbortController();
  const ps = fakePubSub({ controller, pulls: [[notice({ n: 1 }).pulled], []] });
  await receive.runInbox(inboxArgs(ctx, ps, time, controller));
  const pullGuards = ps.calls.filter((c) => c.op === 'pull').map((c) => c.opts?.guard);
  const ackGuards = ps.ackOpts.map((o) => o?.guard);
  assert.ok(pullGuards.length >= 2 && pullGuards.every((g) => typeof g === 'function'), 'every pull got a guard');
  assert.ok(ackGuards.length === 1 && typeof ackGuards[0] === 'function', 'the acknowledge got a guard');
  for (const g of [...pullGuards, ...ackGuards]) assert.doesNotThrow(() => g(), 'the guard passes while the lease is held');
  await takeOver(ctx.s, ctx.file);
  for (const g of [...pullGuards, ...ackGuards]) assert.throws(() => g(), leaseLost);
});

test('receiveBatch passes a guard to acknowledge that throws LEASE_LOST after a takeover', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const ps = fakePubSub();
  await receiveBatch(ctx, ps, [notice({ n: 1 }).pulled]);
  const guard = ps.ackOpts[0]?.guard;
  assert.equal(typeof guard, 'function', 'acknowledge got a guard');
  assert.doesNotThrow(() => guard());
  await takeOver(ctx.s, ctx.file);
  assert.throws(() => guard(), leaseLost);
});

// Reproduction: the real client, HTTP 503, lease taken over and taken
// again during the retry backoff: requests went out under generations 1 and 3.
test('with the real Pub/Sub client, an acknowledgement retried after a takeover during backoff sends no request after the takeover', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const watcher = otherConnection(ctx.s, ctx.file);
  const storedGeneration = () => watcher.db.prepare('SELECT generation FROM lease WHERE one = 1').get().generation;
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push({ url: String(url), generation: storedGeneration() });
    return new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  let retaken = false;
  const client = createPubSub({
    project: 'my-gcp-project',
    account: 'owner@example.com',
    tokens: { accessToken: async () => 'not-a-real-token' },
    attempts: 3,
    random: () => 1,
    sleep: async () => {
      if (!retaken) {
        retaken = true;
        await loseAndRetake(ctx.s, ctx.file, ctx.lease);
      }
    },
  });
  const firstGeneration = ctx.lease.generation;
  await assert.rejects(receiveBatch(ctx, client, [notice({ n: 1 }).pulled]), leaseLost);
  assert.ok(retaken, 'the lease was taken over and taken again during the backoff');
  assert.deepEqual(requests.map((r) => r.generation), [firstGeneration], 'one request, under the first generation only');
  assert.ok(requests[0]?.url.endsWith(`/subscriptions/${SUBSCRIPTION}:acknowledge`), 'it was the acknowledge');
});

// ---------------------------------------------------------------- notices from a sender that is not a friend yet

// Reproduction: B added, awaiting its hello; notice then hello in one batch; the ack fails.
test('B added, awaiting its hello: notice and hello in one batch with the ack failing; the notice is unread mail, and the redelivery is two duplicates with nothing refused', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const n = notice({ n: 1 });
  const hello = makeMessage({ kind: 'hello', id: mid(2), ackId: 'ack-2' });
  let first = null;
  try {
    first = await receiveBatch(ctx, fakePubSub({ ackError: new Error('acknowledge failed') }), [n.pulled, hello.pulled]);
  } catch {
    // the failed acknowledge may reach the caller
  }
  if (first) {
    assert.deepEqual(first.results.map((r) => [r.result, r.reason]), [['waiting', 'not-friends-yet'], ['applied', 'friend']]);
  }
  assert.equal(isFriend(ctx.store, B.id), true);
  assert.deepEqual(noticeRows(ctx.store).map((r) => [r.message_id, r.state]), [[n.idHex, 'unread']], 'the notice is unread mail');
  const ps = fakePubSub();
  const again = await receiveBatch(ctx, ps, [redeliver(n.pulled, 'ack-3'), redeliver(hello.pulled, 'ack-4')]);
  assert.deepEqual(again.results.map((r) => r.result), ['duplicate', 'duplicate']);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-3', 'ack-4']]);
  assert.equal(noticeRows(ctx.store).length, 1, 'one unread row');
  assert.deepEqual(ctx.store.auditLog().filter((l) => String(l.result).startsWith('refused')), [], 'nothing refused');
});

test('a notice before the hello that completes the friendship waits, then becomes unread mail in the hello\'s transaction', async (t) => {
  const ctx = setup(t);
  await holdChat(ctx.store, 'chat-1', 'kb'); // routed to a chat, so no "no chat" in the line
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const n = notice({ n: 1 });
  const hello = makeMessage({ kind: 'hello', id: mid(2), ackId: 'ack-2' });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [n.pulled, hello.pulled]);
  assertFields(out.results[0], { result: 'waiting', reason: 'not-friends-yet', messageId: n.idHex, kind: 'notice', from: B_ID }, 'notice');
  assertFields(out.results[1], { result: 'applied', reason: 'friend' }, 'hello');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2']]);
  assertFields(noticeRows(ctx.store)[0], { message_id: n.idHex, state: 'unread', from_address: 'owner/mac-b/codex/kb-b' }, 'notice row');
  assert.deepEqual(resultsFor(ctx.store, n.idHex), ['waiting for friendship', 'stored']);
  assert.deepEqual(pendingRows(ctx.store).filter((r) => r.kind === 'waiting-notice'), []);
});

test('a notice from an added sender that is not a friend yet waits as a waiting-notice row, acknowledged, never shown', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const n = notice({ n: 1 });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [n.pulled]);
  assertFields(out.results[0], { result: 'waiting', reason: 'not-friends-yet' }, 'result');
  assert.deepEqual(out.counts, { ...ZERO, received: 1, waiting: 1 });
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
  const rows = pendingRows(ctx.store);
  assert.equal(rows.length, 1);
  assertFields(rows[0], { message_id: n.idHex, kind: 'waiting-notice', from_id: B_ID, created: T0, expires: T0 + HOUR }, 'pending row');
  assert.ok(rows[0].data != null, 'the row holds the data');
  assert.deepEqual(messageRows(ctx.store), []);
  assert.equal(lastAudit(ctx.store)?.result, 'waiting for friendship');
});

test('a waiting notice expires at receipt + 7 days when its signed expiry is later', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const created = NOW + DAY;
  await receiveBatch(ctx, fakePubSub(), [notice({ n: 1, created, expires: created + WEEK }).pulled]);
  assert.equal(pendingRows(ctx.store)[0]?.expires, NOW + WEEK);
});

test('an added sender\'s notice whose signature fails against its stored card is refused signature at receipt', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const out = await receiveBatch(ctx, fakePubSub(), [notice({ n: 1, edSigner: C }).pulled]);
  assertFields(out.results[0], { result: 'refused', reason: 'signature' }, 'result');
  assert.deepEqual(pendingRows(ctx.store), []);
});

test('an added sender\'s notice when the stored card has another code than the added one is refused no-matching-card', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B2); // B's id, other keys
  addOnly(ctx.store, B);
  const out = await receiveBatch(ctx, fakePubSub(), [notice({ n: 1 }).pulled]);
  assertFields(out.results[0], { result: 'refused', reason: 'no-matching-card' }, 'result');
  assert.deepEqual(pendingRows(ctx.store), []);
});

// Reproduction: B not added; refused; then added and friends; the redelivery is refused again.
test('B not added: refused not-friends; after the add and the hello, the same notice delivered again is still refused', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  const n = notice({ n: 1 });
  const first = await receiveBatch(ctx, fakePubSub(), [n.pulled]);
  assertFields(first.results[0], { result: 'refused', reason: 'not-friends' }, 'first delivery');
  addOnly(ctx.store, B);
  const hello = makeMessage({ kind: 'hello', id: mid(2), ackId: 'ack-2' });
  await receiveBatch(ctx, fakePubSub(), [hello.pulled]);
  assert.equal(isFriend(ctx.store, B.id), true, 'set-up: friends now');
  const ps = fakePubSub();
  const again = await receiveBatch(ctx, ps, [redeliver(n.pulled, 'ack-3')]);
  assertFields(again.results[0], { result: 'refused', reason: 'not-friends' }, 'redelivery');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-3']]);
  assert.deepEqual(noticeRows(ctx.store), [], 'no messages row');
});

test('a verified not-friends refusal is recorded in refused (message id, sender, expiry)', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  const n = notice({ n: 1 });
  await receiveBatch(ctx, fakePubSub(), [n.pulled]);
  assert.deepEqual(refusedRows(ctx.store).map((r) => [r.message_id, r.from_id, r.expires]), [[n.idHex, B_ID, T0 + HOUR]]);
});

test('an unverified not-friends refusal (no card) records nothing in refused', async (t) => {
  const ctx = setup(t);
  const out = await receiveBatch(ctx, fakePubSub(), [notice({ n: 1 }).pulled]);
  assertFields(out.results[0], { result: 'refused', reason: 'not-friends' }, 'result');
  assert.deepEqual(refusedRows(ctx.store), []);
});

test('a refused message id from one sender does not block the same id from another sender', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  befriend(ctx.store, C);
  const fromB = notice({ n: 7, from: B });
  const fromC = notice({ n: 7, from: C, ackId: 'ack-c' });
  const first = await receiveBatch(ctx, fakePubSub(), [fromB.pulled]);
  assert.equal(first.results[0].reason, 'not-friends', 'set-up: B is refused and recorded');
  const out = await receiveBatch(ctx, fakePubSub(), [fromC.pulled]);
  assertFields(out.results[0], { result: 'stored', from: C_ID }, 'C\'s notice');
  assert.deepEqual(noticeRows(ctx.store).map((r) => r.from_id), [C_ID]);
});

test('settleWaiting deletes refused records at their expiry', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  await receiveBatch(ctx, fakePubSub(), [notice({ n: 1 }).pulled]); // expires T0 + HOUR
  assert.equal(refusedRows(ctx.store).length, 1, 'set-up: recorded');
  await settleWaiting(ctx, { now: T0 + HOUR - 1 });
  assert.equal(refusedRows(ctx.store).length, 1, 'kept 1 ms before');
  await settleWaiting(ctx, { now: T0 + HOUR });
  assert.deepEqual(refusedRows(ctx.store), []);
});

async function waitingNotices(ctx, count, { from = B, created = T0, expires = T0 + HOUR, now = NOW } = {}) {
  const list = Array.from({ length: count }, (_, i) => notice({ n: i + 1, from, created, expires }));
  const out = await receiveBatch(ctx, fakePubSub(), list.map((m) => m.pulled), { now });
  assert.ok(out.results.every((r) => r.result === 'waiting'), 'set-up: all wait');
  return list;
}

test('at most 50 waiting notices per sender; the 51st is refused full and acknowledged', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  await waitingNotices(ctx, 50);
  const extra = notice({ n: 51 });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [extra.pulled]);
  assertFields(out.results[0], { result: 'refused', reason: 'full' }, '51st');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-51']]);
  assert.equal(pendingRows(ctx.store).filter((r) => r.kind === 'waiting-notice').length, 50);
});

test('expired waiting notices are deleted before the count, so a new one fits', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  await waitingNotices(ctx, 50); // all expire at T0 + HOUR
  const later = notice({ n: 51, created: T0 + HOUR, expires: T0 + 2 * HOUR });
  const out = await receiveBatch(ctx, fakePubSub(), [later.pulled], { now: T0 + HOUR + 1 });
  assertFields(out.results[0], { result: 'waiting' }, 'the new one');
});

test('another sender\'s waiting notices do not count toward B\'s limit of 50', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  storeCardOf(ctx.store, C);
  addOnly(ctx.store, B);
  addOnly(ctx.store, C);
  await waitingNotices(ctx, 50, { from: C });
  const out = await receiveBatch(ctx, fakePubSub(), [notice({ n: 60, from: B }).pulled]);
  assertFields(out.results[0], { result: 'waiting' }, 'B\'s first');
});

test('removing the sender deletes its waiting notices', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  await receiveBatch(ctx, fakePubSub(), [notice({ n: 1 }).pulled]);
  assert.equal(pendingRows(ctx.store).length, 1, 'set-up: waiting');
  removeFriend(ctx.store, { peerId: B.id, now: NOW + 1 });
  assert.deepEqual(pendingRows(ctx.store).filter((r) => r.kind === 'waiting-notice'), []);
});

test('settleWaiting deletes a waiting notice at its expiry, audited refused: expired', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const n = notice({ n: 1 }); // expires T0 + HOUR
  await receiveBatch(ctx, fakePubSub(), [n.pulled]);
  await settleWaiting(ctx, { now: T0 + HOUR - 1 });
  assert.equal(pendingRows(ctx.store).length, 1, 'kept 1 ms before');
  await settleWaiting(ctx, { now: T0 + HOUR });
  assert.deepEqual(pendingRows(ctx.store), []);
  assert.equal(resultsFor(ctx.store, n.idHex).at(-1), 'refused: expired');
});

test('promotion through settleWaiting: notice and hello wait for the card; once it is stored, friends and the notice is unread mail', async (t) => {
  const ctx = setup(t);
  await holdChat(ctx.store, 'chat-1', 'kb'); // routed to a chat, so no "no chat" in the line
  addOnly(ctx.store, B);
  const n = notice({ n: 1 });
  const hello = makeMessage({ kind: 'hello', id: mid(2), ackId: 'ack-2' });
  const out = await receiveBatch(ctx, fakePubSub(), [n.pulled, hello.pulled]);
  assert.deepEqual(out.results.map((r) => r.result), ['waiting', 'waiting'], 'both wait, unverified');
  storeCardOf(ctx.store, B);
  await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.equal(isFriend(ctx.store, B.id), true);
  assertFields(noticeRows(ctx.store)[0], {
    message_id: n.idHex, state: 'unread', from_bot: 'kb-b', body: 'notice 1', from_address: 'owner/mac-b/codex/kb-b',
  }, 'promoted row');
  assert.equal(resultsFor(ctx.store, n.idHex).at(-1), 'stored');
  assert.deepEqual(pendingRows(ctx.store), []);
});

test('a waiting notice that fails verification at promotion is deleted and audited refused: signature', async (t) => {
  const ctx = setup(t);
  addOnly(ctx.store, B);
  const n = notice({ n: 1, edSigner: C });
  const hello = makeMessage({ kind: 'hello', id: mid(2), ackId: 'ack-2' });
  await receiveBatch(ctx, fakePubSub(), [n.pulled, hello.pulled]);
  assert.equal(pendingRows(ctx.store).length, 2, 'set-up: both wait unverified');
  storeCardOf(ctx.store, B);
  await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.equal(isFriend(ctx.store, B.id), true, 'the hello still made friends');
  assert.deepEqual(noticeRows(ctx.store), []);
  assert.deepEqual(pendingRows(ctx.store), []);
  assert.equal(resultsFor(ctx.store, n.idHex).at(-1), 'refused: signature');
});

test('an accept naming the outstanding request promotes the waiting notice in its transaction', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  const request = addOnly(ctx.store, B);
  const n = notice({ n: 1 });
  const accept = makeMessage({ kind: 'accept', id: mid(2), ackId: 'ack-2', payload: { request: Buffer.from(request, 'hex') } });
  await receiveBatch(ctx, fakePubSub(), [n.pulled, accept.pulled]);
  assert.equal(isFriend(ctx.store, B.id), true);
  assert.deepEqual(noticeRows(ctx.store).map((r) => [r.message_id, r.state]), [[n.idHex, 'unread']]);
});

test('settleWaiting promotes the waiting notices of a sender who became a friend outside receive', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const n = notice({ n: 1 });
  await receiveBatch(ctx, fakePubSub(), [n.pulled]);
  befriend(ctx.store, B, { card: false, now: T0 }); // the friendship made through core/friends.js directly
  await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.deepEqual(noticeRows(ctx.store).map((r) => [r.message_id, r.state]), [[n.idHex, 'unread']]);
});

// ---------------------------------------------------------------- the expiry of a kept hello

// Reproduction: sender clock a day ahead; settled a day after receipt as a kept hello.
async function keptAfterLateSettle(t) {
  const ctx = setup(t);
  const receipt = NOW;
  const created = receipt + DAY;
  const hello = makeMessage({ kind: 'hello', id: mid(1), created, expires: created + WEEK });
  const out = await receiveBatch(ctx, fakePubSub(), [hello.pulled], { now: receipt });
  assert.equal(out.results[0].result, 'waiting', 'set-up: waits for its card');
  storeCardOf(ctx.store, B);
  await settleWaiting(ctx, { now: receipt + DAY });
  assert.equal(keptHellos(ctx.store, B.id).length, 1, 'set-up: settled as a kept hello');
  return { ctx, receipt, hello };
}

test('a kept hello made at settlement keeps the waiting row\'s expiry (receipt + 7 days)', async (t) => {
  const { ctx, receipt } = await keptAfterLateSettle(t);
  assert.equal(keptHellos(ctx.store, B.id)[0].expires, receipt + WEEK);
});

test('adding the code at receipt + 7 days + 1 ms makes no friend', async (t) => {
  const { ctx, receipt } = await keptAfterLateSettle(t);
  const out = addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: receipt + WEEK + 1 });
  assert.notEqual(out.outcome, 'friend');
  assert.equal(isFriend(ctx.store, B.id), false);
});

test('adding the code at receipt + 7 days - 1 ms makes a friend', async (t) => {
  const { ctx, receipt } = await keptAfterLateSettle(t);
  const out = addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: receipt + WEEK - 1 });
  assert.equal(out.outcome, 'friend');
  assert.equal(isFriend(ctx.store, B.id), true);
});

// ---------------------------------------------------------------- only a current card counts

// Reproduction: B's only card is 31 days old and expired.
test('a fresh hello whose sender has only an expired card waits and makes no friend', async (t) => {
  const ctx = setup(t);
  addOnly(ctx.store, B);
  storeCardOf(ctx.store, B, { now: NOW - 31 * DAY }); // expired at NOW - DAY
  const hello = makeMessage({ kind: 'hello', id: mid(1) });
  const out = await receiveBatch(ctx, fakePubSub(), [hello.pulled]);
  assertFields(out.results[0], { result: 'waiting' }, 'result');
  assert.equal(isFriend(ctx.store, B.id), false);
  assert.deepEqual(pendingRows(ctx.store).map((r) => r.kind), ['waiting-hello']);
});

test('a fresh accept whose sender has only an expired card waits and makes no friend', async (t) => {
  const ctx = setup(t);
  const request = addOnly(ctx.store, B);
  storeCardOf(ctx.store, B, { now: NOW - 31 * DAY });
  const accept = makeMessage({ kind: 'accept', id: mid(1), payload: { request: Buffer.from(request, 'hex') } });
  const out = await receiveBatch(ctx, fakePubSub(), [accept.pulled]);
  assertFields(out.results[0], { result: 'waiting' }, 'result');
  assert.equal(isFriend(ctx.store, B.id), false);
});

test('a waiting hello is not settled with an expired card, and is settled once a current card arrives', async (t) => {
  const ctx = setup(t);
  addOnly(ctx.store, B);
  const hello = makeMessage({ kind: 'hello', id: mid(1) });
  await receiveBatch(ctx, fakePubSub(), [hello.pulled]);
  storeCardOf(ctx.store, B, { now: NOW - 31 * DAY });
  const stale = await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.deepEqual(stale, { applied: 0, refused: 0, expired: 0 });
  assert.equal(isFriend(ctx.store, B.id), false);
  assert.deepEqual(pendingRows(ctx.store).map((r) => r.kind), ['waiting-hello']);
  storeCardOf(ctx.store, B); // made at T0 - DAY: current
  const fresh = await settleWaiting(ctx, { now: NOW + MINUTE });
  assert.deepEqual(fresh, { applied: 1, refused: 0, expired: 0 });
  assert.equal(isFriend(ctx.store, B.id), true);
});

// ---------------------------------------------------------------- the time is read per message

// Reproduction: the clock moves 2 s during the first message's checks.
test('time is read per message: a hello that expired while the batch was being checked is refused expired', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, C);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const time = fakeTime(); // starts at NOW
  const slow = notice({ n: 1, from: C, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  const hello = makeMessage({ kind: 'hello', id: mid(2), ackId: 'ack-2', created: NOW - HOUR, expires: NOW + 1000 });
  const out = await receiveBatch(ctx, fakePubSub(), [slow.pulled, hello.pulled], {
    now: undefined,
    clock: time.clock,
    certs: async () => {
      time.advance(2000);
      return { keys: [JWK] };
    },
  });
  assertFields(out.results[0], { result: 'stored' }, 'the slow notice');
  assertFields(out.results[1], { result: 'refused', reason: 'expired' }, 'the hello');
  assert.equal(isFriend(ctx.store, B.id), false);
});

// ---------------------------------------------------------------- the batch budget

// Reproduction: one stored notice, then 13 messages whose certs take 5 s each.
// With the default batchBudgetMs of 45000: message k (k >= 2) starts at
// P + 5000 (k - 2), so messages 1 to 10 are handled and 11 to 14 are not.
test('runInbox acknowledges within the batch budget: the stored notice is acked no later than 50 s after the pull, the rest left unacked', RUN, async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  befriend(ctx.store, C, { helloId: mid(0xf1) });
  const time = fakeTime();
  const controller = new AbortController();
  const tokenOf = (signed) => makeToken({ signed, email: ACCOUNT_B });
  const batch = [
    notice({ n: 1, from: B }).pulled,
    ...Array.from({ length: 13 }, (_, i) => notice({ n: i + 2, from: C, token: tokenOf }).pulled),
  ];
  let pulledAt = null;
  const ackSeen = [];
  const ps = fakePubSub({
    controller,
    pulls: [
      () => {
        pulledAt = time.clock();
        return batch;
      },
    ],
    onAck: (sub, ackIds) => {
      ackSeen.push({ at: time.clock(), ackIds: [...ackIds] });
    },
  });
  const slowCerts = async () => {
    time.advance(5000);
    return { keys: [JWK] };
  };
  await receive.runInbox(inboxArgs(ctx, ps, time, controller, { certs: slowCerts, onError: () => {} }));
  assert.ok(ackSeen.length >= 1, 'an acknowledgement was sent');
  assert.ok(ackSeen[0].at - pulledAt <= 50_000, `acknowledged ${ackSeen[0].at - pulledAt} ms after the pull`);
  assert.deepEqual(ackSeen[0].ackIds, Array.from({ length: 10 }, (_, i) => `ack-${i + 1}`));
  const acked = ackSeen.flatMap((a) => a.ackIds);
  for (const id of ['ack-11', 'ack-12', 'ack-13', 'ack-14']) assert.ok(!acked.includes(id), `${id} is not acknowledged`);
});

test('receiveBatch with a deadline: messages not started by then are temporary "deadline" and not acknowledged', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  befriend(ctx.store, C, { helloId: mid(0xf1) });
  const time = fakeTime(); // NOW
  const tokenOf = (signed) => makeToken({ signed, email: ACCOUNT_B });
  const batch = [
    notice({ n: 1, from: B }).pulled,
    ...[2, 3, 4, 5].map((n) => notice({ n, from: C, token: tokenOf }).pulled),
  ];
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, batch, {
    now: undefined,
    clock: time.clock,
    deadline: NOW + 10_000,
    certs: async () => {
      time.advance(5000);
      return { keys: [JWK] };
    },
  });
  // 1 and 2 start at NOW, 3 at NOW + 5000, 4 at NOW + 10000 (= the deadline).
  assert.deepEqual(out.results.map((r) => [r.ackId, r.result, r.result === 'temporary' ? r.reason : null]), [
    ['ack-1', 'stored', null],
    ['ack-2', 'stored', null],
    ['ack-3', 'stored', null],
    ['ack-4', 'temporary', 'deadline'],
    ['ack-5', 'temporary', 'deadline'],
  ]);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2', 'ack-3']]);
  assert.equal(noticeRows(ctx.store).length, 3);
});

// ---------------------------------------------------------------- a store made by main

// Reproduction: a store.db made by main lacks the new columns.
test('a store made by main opens, stores a notice and serves a claim; it opens again', async (t) => {
  const s = scratch(t, 'issue13-main-');
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec('PRAGMA journal_mode = WAL');
  old.exec(MAIN_SCHEMA);
  old.close();
  const store = openStore(file, { now: () => T0 });
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true);
  befriend(store, B);
  await holdChat(store, 'chat-1', 'kb'); // claims are per receiving chat
  const out = await receiveBatch({ s, file, store, lease }, fakePubSub(), [notice({ n: 1, wake: true }).pulled]);
  assertFields(out.results[0], { result: 'stored' }, 'the notice');
  assert.deepEqual(
    notices.claimAnnouncements(store, { chat: 'chat-1', now: NOW }),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kb' },
  );
  const again = openStore(file);
  again.close();
});

// ---------------------------------------------------------------- expiry during the checks

// The time is read again inside the transaction, after the
// write lock, and the expiry checked again. The account proof is the last
// check; its certs moves the fake clock to the message's expiry.
test('a notice that reaches its expiry during its own checks is refused expired at commit', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const time = fakeTime(); // NOW
  const expires = NOW + 5000;
  const n = notice({ n: 1, created: NOW - HOUR, expires, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [n.pulled], {
    now: undefined,
    clock: time.clock,
    certs: async () => {
      time.advance(expires - time.clock());
      return { keys: [JWK] };
    },
  });
  assertFields(out.results[0], { result: 'refused', reason: 'expired' }, 'result');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
  assert.deepEqual(messageRows(ctx.store), []);
  assertFields(lastAudit(ctx.store), { id: n.idHex, result: 'refused: expired' }, 'audit');
});

test('a hello from an added code that reaches its expiry during its own checks makes no friend and queues no accept', async (t) => {
  const ctx = setup(t);
  storeCardOf(ctx.store, B);
  addOnly(ctx.store, B);
  const time = fakeTime(); // NOW
  const expires = NOW + 5000;
  const hello = makeMessage({
    kind: 'hello', id: mid(1), created: NOW - HOUR, expires,
    token: (signed) => makeToken({ signed, email: ACCOUNT_B }),
  });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [hello.pulled], {
    now: undefined,
    clock: time.clock,
    certs: async () => {
      time.advance(expires - time.clock());
      return { keys: [JWK] };
    },
  });
  assertFields(out.results[0], { result: 'refused', reason: 'expired' }, 'result');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
  assert.equal(isFriend(ctx.store, B.id), false);
  assert.deepEqual(accepts(ctx.store), []);
  assert.equal(lastAudit(ctx.store)?.result, 'refused: expired');
});

// The time is read per message when its checks start, and only a current card
// counts: B's only card is current at the batch
// start and expires during the first message's checks.
test('time is read per message: a card that expired during an earlier message\'s checks does not count for the next hello', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, C);
  addOnly(ctx.store, B);
  const cardExpires = NOW + 1000;
  storeCardOf(ctx.store, B, { now: cardExpires - 30 * DAY }); // 30-day card, current until NOW + 1000
  const time = fakeTime(); // NOW
  const slow = notice({ n: 1, from: C, token: (signed) => makeToken({ signed, email: ACCOUNT_B }) });
  const hello = makeMessage({ kind: 'hello', id: mid(2), ackId: 'ack-2', created: NOW - HOUR, expires: NOW + HOUR });
  const out = await receiveBatch(ctx, fakePubSub(), [slow.pulled, hello.pulled], {
    now: undefined,
    clock: time.clock,
    certs: async () => {
      time.advance(2000); // past the card's expiry
      return { keys: [JWK] };
    },
  });
  assertFields(out.results[0], { result: 'stored' }, 'the slow notice');
  assertFields(out.results[1], { result: 'waiting' }, 'the hello');
  assert.equal(isFriend(ctx.store, B.id), false);
});

// ============================================================ to chat, reply-to and the fallback
// A stored
// notice keeps to_chat and reply_to from its payload; when routeChat gives no
// chat (nobody holds the bot's home or the fallback's home), the notice's audit
// row says so (its result contains "no chat"), one line only; receiveBatch
// takes fallback (default 'main').
// spec message-delivery "Routing on the receiving side", scenario "No
// fallback chat either"; "A temporary chat sends with a reply-to" (the reply-to
// travels inside the signed notice and the receiver sees it).

test('a stored notice keeps its to chat and reply-to from the signed payload', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const named = notice({ n: 1, toChat: 'review', replyTo: 'owner/mac-b/codex/qa/home' });
  const bare = notice({ n: 2, replyTo: 'owner/mac-b/codex/kb-b' });
  const out = await receiveBatch(ctx, fakePubSub(), [named.pulled, bare.pulled]);
  assert.deepEqual(out.results.map((r) => r.result), ['stored', 'stored']);
  const [one, two] = messageRows(ctx.store);
  assertFields(one, { message_id: named.idHex, to_bot: 'kb', to_chat: 'review', reply_to: 'owner/mac-b/codex/qa/home' }, 'named row');
  assertFields(two, { message_id: bare.idHex, to_bot: 'kb', reply_to: 'owner/mac-b/codex/kb-b' }, 'bare row');
  assert.ok(two.to_chat === null || two.to_chat === '', `no chat name is stored as NULL or '' (got ${JSON.stringify(two.to_chat)})`);
});

test('No fallback chat either: the notice is stored unread and its one audit line says "no chat"', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  await holdChat(ctx.store, 'chat-kb', 'kb');
  const m = notice({ n: 1, toBot: 'kx' });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled]);
  assertFields(out.results[0], { result: 'stored', messageId: m.idHex }, 'result');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']], 'acknowledged');
  assertFields(messageRows(ctx.store)[0], { message_id: m.idHex, to_bot: 'kx', state: 'unread' }, 'row');
  const lines = auditFor(ctx.store, m.idHex);
  assert.equal(lines.length, 1, `one audit line: ${JSON.stringify(lines)}`);
  assert.match(String(lines[0].result), /no chat/);
});

test('a notice routed to a chat gets no "no chat" line: its home, a named chat, or the fallback\'s home', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  await holdChat(ctx.store, 'chat-kb', 'kb');
  await holdChat(ctx.store, 'chat-qa-review', 'qa', 'review');
  await holdChat(ctx.store, 'chat-main', 'main');
  const batch = [
    notice({ n: 1, toBot: 'kb' }),
    notice({ n: 2, toBot: 'qa', toChat: 'review' }),
    notice({ n: 3, toBot: 'kx' }),
    notice({ n: 4, toBot: 'kb', toChat: 'nobody' }),
  ];
  const out = await receiveBatch(ctx, fakePubSub(), batch.map((m) => m.pulled));
  assert.deepEqual(out.results.map((r) => r.result), ['stored', 'stored', 'stored', 'stored']);
  for (const m of batch) {
    const lines = auditFor(ctx.store, m.idHex);
    assert.equal(lines.length, 1, `one audit line for ${m.idHex}`);
    assert.equal(lines[0].result, 'stored', `routed, so just stored (${m.idHex})`);
  }
});

test('only a named chat set up and no fallback chat: a bare notice for that bot is "no chat", a named one is not', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  await holdChat(ctx.store, 'chat-review', 'kb', 'review');
  const named = notice({ n: 1, toChat: 'review' });
  const bare = notice({ n: 2 });
  await receiveBatch(ctx, fakePubSub(), [named.pulled, bare.pulled]);
  assert.equal(auditFor(ctx.store, named.idHex).length, 1);
  assert.doesNotMatch(String(auditFor(ctx.store, named.idHex)[0].result), /no chat/);
  assert.equal(auditFor(ctx.store, bare.idHex).length, 1);
  assert.match(String(auditFor(ctx.store, bare.idHex)[0].result), /no chat/);
});

test("receiveBatch takes the fallback's name from fallback: with 'boss' held, a notice for kx is routed; with the default it is not", async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  await holdChat(ctx.store, 'chat-boss', 'boss');
  const viaBoss = notice({ n: 1, toBot: 'kx' });
  const viaDefault = notice({ n: 2, toBot: 'kx' });
  await receiveBatch(ctx, fakePubSub(), [viaBoss.pulled], { fallback: 'boss' });
  await receiveBatch(ctx, fakePubSub(), [viaDefault.pulled]);
  assert.equal(auditFor(ctx.store, viaBoss.idHex)[0]?.result, 'stored');
  assert.match(String(auditFor(ctx.store, viaDefault.idHex)[0]?.result), /no chat/);
});

test('a redelivered "no chat" notice is a duplicate and logs no second "no chat" line', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1, toBot: 'kx' });
  await receiveBatch(ctx, fakePubSub(), [m.pulled]);
  const out = await receiveBatch(ctx, fakePubSub(), [redeliver(m.pulled, 'ack-again')]);
  assert.equal(out.results[0].result, 'duplicate');
  const noChat = auditFor(ctx.store, m.idHex).filter((l) => /no chat/.test(String(l.result)));
  assert.equal(noChat.length, 1, 'one "no chat" line in all');
});

test('a notice whose payload has a malformed reply-to is refused, not stored', async (t) => {
  const ctx = setup(t);
  befriend(ctx.store, B);
  const m = notice({ n: 1, raw: true, replyTo: 'owner/mac-b/codex/kb-b/home/extra' });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled]);
  assert.equal(out.results[0].result, 'refused', JSON.stringify(out.results[0]));
  assert.deepEqual(messageRows(ctx.store), []);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']], 'a permanent refusal is acknowledged');
});
