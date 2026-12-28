// Tests of the publisher the outbox drain calls,
// core/publisher.js, and the networkCode of core/pubsub.js.
// Spec: docs/design.md "Mailroom: one per identity" (only the holder talks to
//   Google; after a take-over the publisher reuses the request's one message
//   id), "Talking to Google without a library" (one publish attempt; robot ID
//   tokens with audience msg:<hex>), "Wire format v1" (Pub/Sub message);
//   openspec/specs/message-delivery/spec.md "The sender learns what happens to a notice";
//   openspec/specs/secure-messages/spec.md "The sending Google account is logged"
//   (both ends log every message, never a body or token);
//   openspec/specs/identity-and-friends/spec.md "Mutual friend add".
//
// The receiving side is the code on main (core/receive.js receiveBatch): what
// the publisher seals must be accepted there. Stores and leases are real, in
// scratch folders under <repo>/.tmp; Pub/Sub and the token helper are fakes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { messageIdFor, sealMessage, createPublisher } from '../../core/publisher.js';
import { DEFER, enqueue, runOutbox } from '../../core/outbox.js';
import { attemptCount } from '../../core/notices.js';
import { createTools } from '../../core/tools.js';
import { PubSubError, createPubSub } from '../../core/pubsub.js';
import { TokenError } from '../../core/gcloud-tokens.js';
import { encodeSigned, decodeSigned } from '../../core/wire.js';
import { open } from '../../core/seal.js';
import { verifyBoth } from '../../core/signature.js';
import { getFriend, isFriend, keptHellos, removeFriend } from '../../core/friends.js';
import * as receive from '../../core/receive.js';
import {
  A, B, C, B2, T0, NOW, SECOND, MINUTE, HOUR, DAY, WEEK, HEX32,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, certs, hex, mid, req, codeRaw,
  makeToken, setup, takeOver, loseAndRetake, fakePubSub, leaseLost,
} from './helpers/messages.js';
import {
  idText, codeOf, cardKeys, putCard, befriendOn, addOn, keptHelloOn, rowsOfKind,
} from './helpers/peers.js';

const ROBOT = 'mac-a-msg@my-gcp-project.iam.gserviceaccount.com';
const OWNER = 'owner@example.com';
const BODY = 'zebra 41 is green';
const REPLY_A = 'owner/mac-a/claude-code/kq-a/home'; // the sender's reply-to
const T = { timeout: 30_000 };

// ------------------------------------------------------------ helpers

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

// Opens a published message with the receiver's seed: { signed, message, parts }.
function opened(receiver, { data, attributes }) {
  const parts = unframe(open(receiver.xwingSeed, attributes, data));
  return { parts, signed: parts[0], message: decodeSigned(parts[0]) };
}

// A Pub/Sub stub. Like the real client (core/pubsub.js), publish runs the
// caller's guard right before the request: a guard that throws stops it, and
// the call is not counted.
function pubsubStub({ fail, during } = {}) {
  const calls = [];
  return {
    calls,
    async publish(topic, messages, opts) {
      opts?.guard?.();
      calls.push({ topic, messages });
      if (during) await during(calls.length);
      const error = typeof fail === 'function' ? fail(calls.length) : fail;
      if (error) throw error;
      return messages.map((_, i) => `pubsub-${calls.length}-${i}`);
    },
    async pull() {
      throw new Error('the publisher must not pull');
    },
    async acknowledge() {
      throw new Error('the publisher must not acknowledge');
    },
  };
}

function tokensStub({ fail, during } = {}) {
  const calls = [];
  return {
    calls,
    async idToken(opts) {
      calls.push({ ...opts });
      if (during) await during();
      if (fail) throw fail;
      return makeToken({ signed: Buffer.alloc(0), email: opts.impersonate, aud: opts.audience });
    },
    async accessToken() {
      throw new Error('the publisher needs no access token in these tests');
    },
  };
}

// The sender: A's store with a held lease, B a friend with B's card stored.
function sender(t, { friend = true } = {}) {
  const ctx = setup(t, { prefix: 'issue14-pub-' });
  if (friend) befriendOn(ctx.store, A, B);
  return ctx;
}

// The receiver: B's store with a held lease, A a friend with A's card stored.
function receiver(t, { friend = true, card = true } = {}) {
  const ctx = setup(t, { prefix: 'issue14-recv-' });
  if (friend) befriendOn(ctx.store, B, A);
  else if (card) putCard(ctx.store, A);
  return ctx;
}

async function deliverTo(rctx, who, message, { now = NOW } = {}) {
  return receive.receiveBatch({
    lease: rctx.lease,
    pubsub: fakePubSub(),
    subscription: `inbox-${idText(who.id)}`,
    identity: who,
    batch: [{ ackId: 'ack-1', messageId: 'p-1', data: message.data, attributes: message.attributes }],
    now,
    certs,
  });
}

function publisher(ctx, over = {}) {
  return createPublisher({
    lease: ctx.lease,
    identity: A,
    pubsub: over.pubsub ?? pubsubStub(),
    account: ACCOUNT_A,
    tokens: over.tokens ?? tokensStub({ fail: new Error('idToken must not be called') }),
    clock: () => NOW,
    ...over,
  });
}

const noticeRow = (over = {}) => ({
  requestId: hex(req(7)),
  kind: 'notice',
  created: NOW,
  payload: {
    messageId: hex(mid(7)),
    to: hex(B.id),
    fromBot: 'kq-a',
    toBot: 'kq',
    toChat: '',
    replyTo: REPLY_A, // every notice row carries its reply-to
    fyi: false,
    body: BODY,
    created: T0,
    expires: T0 + HOUR,
    ...over,
  },
});

const outLines = (store) => store.auditLog().filter((l) => l.direction === 'out');
const lineFor = (store, id) => {
  const lines = outLines(store).filter((l) => l.id === id);
  assert.equal(lines.length, 1, `one audit line for ${id}, got ${JSON.stringify(lines)}`);
  const { time, ...rest } = lines[0];
  return rest;
};

const messageRow = (store, id) => store.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);

// ------------------------------------------------------------ messageIdFor

test('messageIdFor is the first 16 bytes of SHA-256 over "heyfleet/1 message" and the request id', () => {
  for (const requestId of [hex(req(1)), '0123456789abcdef0123456789abcdef']) {
    const expected = createHash('sha256').update(Buffer.from('heyfleet/1 message', 'utf8')).update(Buffer.from(requestId, 'utf8')).digest().subarray(0, 16);
    const got = messageIdFor(requestId);
    assert.ok(Buffer.isBuffer(got), 'a Buffer');
    assert.equal(got.length, 16);
    assert.ok(got.equals(expected), `message id for ${requestId}`);
    assert.ok(messageIdFor(requestId).equals(got), 'the same id each time');
  }
  assert.ok(!messageIdFor(hex(req(1))).equals(messageIdFor(hex(req(2)))), 'another request, another id');
});

// ------------------------------------------------------------ sealMessage

const sealNotice = (over = {}) =>
  sealMessage({
    identity: A,
    kind: 'notice',
    to: { id: B.id, keys: { x25519: cardKeys(B).x25519, mlkem: cardKeys(B).mlkem } },
    messageId: mid(5),
    created: T0,
    expires: T0 + HOUR,
    account: ACCOUNT_A,
    payload: { fromBot: 'kq-a', toBot: 'kq', toChat: 'review', replyTo: REPLY_A, wake: true, body: BODY },
    ...over,
  });

import { readFileSync } from 'node:fs';
const PKG_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

test('sealMessage: attributes, signed bytes and plaintext layout of a notice', () => {
  const out = sealNotice();
  assert.deepEqual(out.attributes, { v: '1', k: 'notice', to: idText(B.id), heyfleet: PKG_VERSION });
  assert.ok(Buffer.isBuffer(out.data) || out.data instanceof Uint8Array, 'data is bytes');
  const expected = encodeSigned({
    kind: 'notice',
    from: A.id,
    to: B.id,
    id: mid(5),
    created: T0,
    expires: T0 + HOUR,
    account: ACCOUNT_A,
    payload: { fromBot: 'kq-a', toBot: 'kq', toChat: 'review', replyTo: REPLY_A, wake: true, body: BODY },
  });
  assert.ok(Buffer.from(out.signed).equals(expected), 'signed bytes as wire.js encodes them');
  const { parts } = opened(B, out);
  assert.equal(parts.length, 4, 'signed, Ed25519 sig, ML-DSA sig, token');
  assert.ok(parts[0].equals(expected), 'first part: the signed bytes');
  assert.equal(parts[1].length, 64, 'Ed25519 signature');
  assert.equal(parts[2].length, 3309, 'ML-DSA-65 signature');
  assert.equal(parts[3].length, 0, 'no token: length 0');
  const keys = cardKeys(A);
  assert.equal(verifyBoth(parts[0], { ed25519: parts[1], mldsa: parts[2] }, { ed25519: keys.ed25519, mldsa: keys.mldsa }), true, 'both signatures verify with A');
  assert.throws(() => open(C.xwingSeed, out.attributes, out.data), 'another identity cannot open it');
});

test('sealMessage: a notice is accepted by receiveBatch on the receiver', T, async (t) => {
  const rctx = receiver(t);
  const out = sealNotice();
  const got = await deliverTo(rctx, B, out);
  assert.equal(got.results[0].result, 'stored', JSON.stringify(got.results[0]));
  const row = messageRow(rctx.store, hex(mid(5)));
  assert.equal(row.body, BODY);
  assert.equal(row.from_bot, 'kq-a');
  assert.equal(row.to_bot, 'kq');
  assert.equal(row.wake, 1);
  assert.equal(row.account, ACCOUNT_A);
  assert.equal(row.outcome, 'label only');
});

test('sealMessage: an ID token goes in the last part and the receiver verifies it', T, async (t) => {
  const rctx = receiver(t);
  const probe = sealNotice({ account: ROBOT });
  const token = makeToken({ signed: probe.signed, email: ROBOT });
  const out = sealNotice({ account: ROBOT, idToken: token });
  // The signed bytes do not depend on the token, so the probe's audience fits.
  assert.ok(Buffer.from(out.signed).equals(Buffer.from(probe.signed)));
  const { parts } = opened(B, out);
  assert.equal(parts[3].toString('utf8'), token);
  const got = await deliverTo(rctx, B, out);
  assert.equal(got.results[0].result, 'stored');
  assert.equal(messageRow(rctx.store, hex(mid(5))).outcome, 'verified by Google');
});

test('sealMessage: a hello is kept by a receiver that has not added the sender', T, async (t) => {
  const rctx = receiver(t, { friend: false });
  const out = sealMessage({
    identity: A,
    kind: 'hello',
    to: { id: B.id, keys: cardKeys(B) },
    messageId: mid(6),
    created: NOW,
    expires: NOW + WEEK,
    account: ACCOUNT_A,
    payload: { request: req(4), senderCode: codeRaw(A), receiverCode: codeRaw(B) },
  });
  assert.deepEqual(out.attributes, { v: '1', k: 'hello', to: idText(B.id), heyfleet: PKG_VERSION });
  await deliverTo(rctx, B, out);
  const kept = keptHellos(rctx.store, A.id);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].messageId, hex(mid(6)));
  assert.equal(kept[0].request, hex(req(4)));
});

test('sealMessage: an accept of the receiver\'s request makes the pair friends there', T, async (t) => {
  const rctx = receiver(t, { friend: false });
  const request = addOn(rctx.store, B, A);
  const out = sealMessage({
    identity: A,
    kind: 'accept',
    to: { id: B.id, keys: cardKeys(B) },
    messageId: mid(8),
    created: NOW,
    expires: NOW + WEEK,
    account: ACCOUNT_A,
    payload: { request: Buffer.from(request, 'hex'), senderCode: codeRaw(A), receiverCode: codeRaw(B) },
  });
  await deliverTo(rctx, B, out);
  assert.equal(isFriend(rctx.store, A.id), true);
});

// ------------------------------------------------------------ notices

test('createPublisher: a notice row is sealed with the row\'s values, published once and accepted by the receiver', T, async (t) => {
  const ctx = sender(t);
  const rctx = receiver(t);
  const pubsub = pubsubStub();
  const handler = publisher(ctx, { pubsub });
  const result = await handler(noticeRow());
  assert.deepEqual(result, { status: 'published', messageId: hex(mid(7)) });
  assert.equal(pubsub.calls.length, 1, 'one publish');
  const [{ topic, messages }] = pubsub.calls;
  assert.equal(topic, 'messages');
  assert.equal(messages.length, 1, 'one Pub/Sub message');
  assert.deepEqual(messages[0].attributes, { v: '1', k: 'notice', to: idText(B.id), heyfleet: PKG_VERSION });
  const { message, parts } = opened(B, messages[0]);
  assert.ok(message.id.equals(mid(7)), 'the row\'s message id');
  assert.ok(message.from.equals(A.id));
  assert.ok(message.to.equals(B.id));
  assert.equal(message.created, T0, 'the row\'s created, not the clock');
  assert.equal(message.expires, T0 + HOUR, 'the row\'s expires');
  assert.equal(message.account, ACCOUNT_A, 'label = account when no robot');
  assert.deepEqual({ ...message.payload }, { fromBot: 'kq-a', toBot: 'kq', toChat: '', replyTo: REPLY_A, wake: true, body: BODY });
  assert.equal(parts[3].length, 0, 'no token without a robot');

  const got = await deliverTo(rctx, B, messages[0]);
  assert.equal(got.results[0].result, 'stored');
  const row = messageRow(rctx.store, hex(mid(7)));
  assert.equal(row.body, BODY);
  assert.equal(row.wake, 1);
});

// The byte that the format calls wake (2026-12-22): 1, the sender expects
// something; 0, for information. A row that an older version left pending has
// no fyi, so it expects something, whatever its wake says.
const older = (wake) => {
  const row = noticeRow();
  delete row.payload.fyi;
  if (wake !== undefined) row.payload.wake = wake;
  return row;
};
for (const [what, row, byte] of [
  ['fyi true', () => noticeRow({ fyi: true }), 0],
  ['fyi true beside an older wake true', () => noticeRow({ fyi: true, wake: true }), 0],
  ['fyi false', () => noticeRow({ fyi: false }), 1],
  ['fyi "true", a text', () => noticeRow({ fyi: 'true' }), 1],
  ['fyi 1, a number', () => noticeRow({ fyi: 1 }), 1],
  ['fyi null', () => noticeRow({ fyi: null }), 1],
  ['an older row with wake false', () => older(false), 1],
  ['an older row with wake true', () => older(true), 1],
  ['an older row with neither', () => older(), 1],
]) {
  test(`createPublisher: ${what}: the notice goes out with byte ${byte}, and the receiver stores ${byte}`, T, async (t) => {
    const ctx = sender(t);
    const rctx = receiver(t);
    const pubsub = pubsubStub();
    enqueue(ctx.store, { kind: 'notice', payload: row().payload });
    assert.equal(await runOutbox(ctx.lease, publisher(ctx, { pubsub })), 1, 'the pending row is done');
    assert.equal(pubsub.calls.length, 1, 'one publish');
    const [sealed] = pubsub.calls[0].messages;
    const { message, signed } = opened(B, sealed);
    assert.deepEqual(
      { ...message.payload },
      { fromBot: 'kq-a', toBot: 'kq', toChat: '', replyTo: REPLY_A, wake: byte === 1, body: BODY },
      'the payload of the format, and no fyi in it',
    );
    // The byte itself: right before the length and the text of the body, at the end.
    assert.equal(signed.at(-(1 + 4 + Buffer.byteLength(BODY))), byte, 'the byte in the signed message');
    const got = await deliverTo(rctx, B, sealed);
    assert.equal(got.results[0].result, 'stored');
    assert.equal(messageRow(rctx.store, hex(mid(7))).wake, byte, 'the column');
  });
}

test('createPublisher: a notice writes one audit line, with no body', T, async (t) => {
  const ctx = sender(t);
  const handler = publisher(ctx);
  await handler(noticeRow());
  assert.deepEqual(lineFor(ctx.store, hex(mid(7))), {
    direction: 'out',
    id: hex(mid(7)),
    kind: 'notice',
    from: idText(A.id),
    to: idText(B.id),
    account: ACCOUNT_A,
    outcome: 'label only',
    result: 'published',
  });
  assert.ok(!JSON.stringify(ctx.store.auditLog()).includes(BODY), 'no body in the log');
});

test('createPublisher: the topic option names the topic', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub();
  await publisher(ctx, { pubsub, topic: 'messages-test' })(noticeRow());
  assert.equal(pubsub.calls.length, 1);
  assert.equal(pubsub.calls[0].topic, 'messages-test');
});

for (const [what, arrange] of [
  ['no friends row', (ctx) => putCard(ctx.store, B)],
  ['added but not a friend yet', (ctx) => { putCard(ctx.store, B); addOn(ctx.store, A, B); }],
  ['a friend with no card stored', (ctx) => befriendOn(ctx.store, A, B, { card: false })],
  ['a friend whose stored card has another code', (ctx) => { putCard(ctx.store, B2); befriendOn(ctx.store, A, B, { card: false }); }],
  // 2026-12-22: such a notice is in no outbox, so the removal ended nothing. One
  // that was in the outbox has a reason of its own, in the next test.
  ['a removed friend, with no row in the outbox,', (ctx) => {
    befriendOn(ctx.store, A, B);
    removeFriend(ctx.store, { peerId: B.id, now: T0 });
  }],
]) {
  test(`createPublisher: a notice to ${what} is not sent: not friends yet`, T, async (t) => {
    const ctx = sender(t, { friend: false });
    await arrange(ctx);
    const pubsub = pubsubStub();
    const result = await publisher(ctx, { pubsub })(noticeRow());
    assert.deepEqual(result, { status: 'not-sent', reason: 'not friends yet', messageId: hex(mid(7)) });
    assert.equal(pubsub.calls.length, 0, 'nothing published');
    assert.deepEqual(lineFor(ctx.store, hex(mid(7))), {
      direction: 'out',
      id: hex(mid(7)),
      kind: 'notice',
      from: idText(A.id),
      to: idText(B.id),
      account: ACCOUNT_A,
      outcome: 'label only',
      result: 'not sent: not friends yet',
    });
  });
}

// A notice in the outbox, as send leaves it, for a test of the handler alone.
function rowInOutbox(ctx, over = {}) {
  const row = noticeRow(over);
  return { ...row, requestId: enqueue(ctx.store, { kind: 'notice', payload: row.payload, now: NOW }) };
}

// 2026-12-22: this said "not friends yet", as if a new add could still send it.
// Only the order in the store counts, not the time of the removal.
const REMOVED_SINCE = 'its receiver was removed as a friend after it was written, so it does not go out any more';
test('createPublisher: a notice that was in the outbox when its receiver was removed is not sent and never will be', T, async (t) => {
  for (const at of [T0 - HOUR, T0, T0 + SECOND]) {
    const ctx = sender(t);
    const row = rowInOutbox(ctx);
    removeFriend(ctx.store, { peerId: B.id, now: at });
    const pubsub = pubsubStub();
    const result = await publisher(ctx, { pubsub })(row);
    assert.deepEqual(result, { status: 'not-sent', reason: REMOVED_SINCE, messageId: hex(mid(7)) });
    assert.equal(pubsub.calls.length, 0, 'nothing published');
    assert.equal(lineFor(ctx.store, hex(mid(7))).result, `not sent: ${REMOVED_SINCE}`);
  }
});

function networkError(code) {
  const e = new PubSubError('NETWORK', `publish messages: request failed (${code ?? 'error'})`);
  e.networkCode = code;
  return e;
}

const NOT_SENT = [
  ['HTTP 403', () => new PubSubError('PERMISSION_DENIED', 'publish messages: HTTP 403 PERMISSION_DENIED', 403), null],
  ['HTTP 404', () => new PubSubError('NOT_FOUND', 'publish messages: HTTP 404 NOT_FOUND', 404), null],
  ['HTTP 429', () => new PubSubError('RATE_LIMITED', 'publish messages: HTTP 429 RATE_LIMITED', 429), null],
  // The definite refusals are 400, 401, 403, 404, 409, 413 and 429.
  ['HTTP 400', () => new PubSubError('BAD_REQUEST', 'publish messages: HTTP 400 BAD_REQUEST', 400), null],
  ['HTTP 401', () => new PubSubError('UNAUTHENTICATED', 'publish messages: HTTP 401 UNAUTHENTICATED', 401), null],
  ['HTTP 409', () => new PubSubError('ALREADY_EXISTS', 'publish messages: HTTP 409 ALREADY_EXISTS', 409), null],
  ['HTTP 413', () => new PubSubError('BAD_REQUEST', 'publish messages: HTTP 413 BAD_REQUEST', 413), null],
  ...['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].map((code) => [`network ${code}`, () => networkError(code), 'offline']),
  ['a failed token helper inside publish', () => new TokenError('gcloud config config-helper failed: exit 1'), 'could not get a Google token'],
];
const UNKNOWN = [
  ['TIMEOUT', () => new PubSubError('TIMEOUT', 'publish messages: no answer within 30000 ms')],
  ['network ECONNRESET', () => networkError('ECONNRESET')],
  ['network failure with no code', () => networkError(undefined)],
  ['BAD_RESPONSE with HTTP 200', () => new PubSubError('BAD_RESPONSE', 'publish messages: answer is not a JSON object', 200)],
  ['BAD_RESPONSE with no status', () => new PubSubError('BAD_RESPONSE', 'publish messages: answer has no messageIds')],
  // Unknown, not "not sent": Pub/Sub documents that the operation may have run
  // after HTTP 499 and 504, and HTTP 503 counts as unknown too.
  ['HTTP 499', () => new PubSubError('BAD_REQUEST', 'publish messages: HTTP 499 BAD_REQUEST', 499)],
  ['HTTP 500', () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 500 UNAVAILABLE', 500)],
  ['HTTP 502', () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 502 UNAVAILABLE', 502)],
  ['HTTP 503', () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 503 UNAVAILABLE', 503)],
  ['HTTP 504', () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 504 UNAVAILABLE', 504)],
];

for (const [what, error, reason] of NOT_SENT) {
  test(`createPublisher: a notice whose publish fails with ${what} is not sent${reason ? `: ${reason}` : ''}`, T, async (t) => {
    const ctx = sender(t);
    const pubsub = pubsubStub({ fail: error() });
    const result = await publisher(ctx, { pubsub })(noticeRow());
    assert.equal(pubsub.calls.length, 1, 'exactly one publish attempt');
    assert.equal(result.status, 'not-sent');
    assert.equal(result.messageId, hex(mid(7)));
    if (reason) assert.equal(result.reason, reason);
    else assert.ok(typeof result.reason === 'string' && result.reason.length > 0, 'a reason');
    assert.deepEqual(Object.keys(result).sort(), ['messageId', 'reason', 'status']);
    const line = lineFor(ctx.store, hex(mid(7)));
    assert.equal(line.result, `not sent: ${result.reason}`);
    assert.equal(line.outcome, 'label only');
  });
}

for (const [what, error] of UNKNOWN) {
  test(`createPublisher: a notice whose publish fails with ${what} has an unknown outcome`, T, async (t) => {
    const ctx = sender(t);
    const pubsub = pubsubStub({ fail: error() });
    const result = await publisher(ctx, { pubsub })(noticeRow());
    assert.equal(pubsub.calls.length, 1, 'exactly one publish attempt');
    assert.equal(result.status, 'unknown');
    assert.equal(result.messageId, hex(mid(7)));
    assert.ok(typeof result.reason === 'string' && result.reason.length > 0, 'a reason');
    assert.notEqual(result.reason, 'offline');
    assert.equal(lineFor(ctx.store, hex(mid(7))).result, `outcome unknown: ${result.reason}`);
  });
}

test('createPublisher: a notice row is never deferred', T, async (t) => {
  const ctx = sender(t, { friend: false });
  for (const fail of [undefined, networkError('ENOTFOUND'), new PubSubError('TIMEOUT', 'x')]) {
    const result = await publisher(ctx, { pubsub: pubsubStub({ fail }) })(noticeRow({ messageId: hex(mid(0x40)) }));
    assert.notEqual(result, DEFER);
    assert.equal(result.status, 'not-sent', 'not a friend: not sent, not deferred');
  }
});

test('createPublisher: the same notice row sent again carries the same message id', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub({ fail: (n) => (n === 1 ? new PubSubError('TIMEOUT', 'x') : null) });
  const handler = publisher(ctx, { pubsub });
  const first = await handler(noticeRow());
  const second = await handler(noticeRow());
  assert.equal(first.status, 'unknown');
  assert.deepEqual(second, { status: 'published', messageId: hex(mid(7)) });
  assert.equal(pubsub.calls.length, 2);
  const ids = pubsub.calls.map((c) => hex(opened(B, c.messages[0]).message.id));
  assert.deepEqual(ids, [hex(mid(7)), hex(mid(7))]);
});

// ------------------------------------------------------------ the account

test('createPublisher with a robot: one ID token per message, for msg:<sha256 of the signed bytes>, verified by the receiver', T, async (t) => {
  const ctx = sender(t);
  const rctx = receiver(t);
  const pubsub = pubsubStub();
  const tokens = tokensStub();
  const handler = publisher(ctx, { pubsub, tokens, account: OWNER, robot: ROBOT });
  const result = await handler(noticeRow());
  assert.deepEqual(result, { status: 'published', messageId: hex(mid(7)) });
  assert.equal(tokens.calls.length, 1, 'one ID token');
  const { message, signed, parts } = opened(B, pubsub.calls[0].messages[0]);
  assert.equal(message.account, ROBOT, 'the label is the robot');
  assert.deepEqual(tokens.calls[0], {
    account: OWNER,
    impersonate: ROBOT,
    audience: 'msg:' + createHash('sha256').update(signed).digest('hex'),
  });
  assert.ok(parts[3].length > 0, 'the token is attached');

  await deliverTo(rctx, B, pubsub.calls[0].messages[0]);
  const row = messageRow(rctx.store, hex(mid(7)));
  assert.equal(row.account, ROBOT);
  assert.equal(row.outcome, 'verified by Google');

  const line = lineFor(ctx.store, hex(mid(7)));
  assert.equal(line.account, ROBOT);
  assert.equal(line.outcome, 'id token');
  assert.equal(line.result, 'published');
  assert.ok(!JSON.stringify(ctx.store.auditLog()).includes(parts[3].toString('utf8')), 'no token in the log');
});

test('createPublisher without a robot never asks for an ID token', T, async (t) => {
  const ctx = sender(t);
  const tokens = tokensStub({ fail: new Error('must not be called') });
  const result = await publisher(ctx, { tokens, robot: null })(noticeRow());
  assert.equal(result.status, 'published');
  assert.equal(tokens.calls.length, 0);
});

test('createPublisher: a failed ID token means not sent: could not get a Google token, and nothing published', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub();
  const tokens = tokensStub({ fail: new TokenError('gcloud auth print-identity-token failed: exit 1') });
  const result = await publisher(ctx, { pubsub, tokens, account: OWNER, robot: ROBOT })(noticeRow());
  assert.deepEqual(result, { status: 'not-sent', reason: 'could not get a Google token', messageId: hex(mid(7)) });
  assert.equal(pubsub.calls.length, 0);
  assert.equal(lineFor(ctx.store, hex(mid(7))).result, 'not sent: could not get a Google token');
});

// ------------------------------------------------------------ the lease

test('createPublisher: a lost lease throws HEYFLEET_LEASE_LOST and publishes nothing', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub();
  const handler = publisher(ctx, { pubsub });
  await takeOver(ctx.s, ctx.file);
  await assert.rejects(handler(noticeRow()), leaseLost);
  assert.equal(pubsub.calls.length, 0);
});

test('createPublisher: a lease lost and taken again while the token is fetched publishes nothing', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub();
  const tokens = tokensStub({ during: () => loseAndRetake(ctx.s, ctx.file, ctx.lease) });
  const handler = publisher(ctx, { pubsub, tokens, account: OWNER, robot: ROBOT });
  await assert.rejects(handler(noticeRow()), leaseLost);
  assert.equal(tokens.calls.length, 1);
  assert.equal(pubsub.calls.length, 0, 'the generation changed since the call began');
});

// ------------------------------------------------------------ hello and accept

function helloRow(ctx, other = B) {
  addOn(ctx.store, A, other, { now: NOW - MINUTE, keepRows: true });
  const rows = rowsOfKind(ctx.store, 'hello').filter((r) => r.status === 'pending');
  assert.equal(rows.length, 1, 'set-up: one hello row');
  const [row] = rows;
  return { requestId: row.request_id, kind: 'hello', payload: row.payload, created: row.created };
}

test('createPublisher: a hello row is published with messageIdFor(request id), created now and a 7-day life', T, async (t) => {
  const ctx = sender(t, { friend: false });
  putCard(ctx.store, B);
  const rctx = receiver(t, { friend: false });
  const pubsub = pubsubStub();
  const row = helloRow(ctx);
  const result = await publisher(ctx, { pubsub })(row);
  const id = hex(messageIdFor(row.requestId));
  assert.deepEqual(result, { status: 'published', messageId: id });
  assert.equal(pubsub.calls.length, 1);
  const sent = pubsub.calls[0].messages[0];
  assert.deepEqual(sent.attributes, { v: '1', k: 'hello', to: idText(B.id), heyfleet: PKG_VERSION });
  const { message } = opened(B, sent);
  assert.equal(hex(message.id), id);
  assert.equal(message.created, NOW);
  assert.equal(message.expires, NOW + WEEK);
  assert.equal(hex(message.payload.request), row.payload.request);
  assert.equal(hex(message.payload.senderCode), row.payload.senderCode);
  assert.equal(hex(message.payload.receiverCode), row.payload.receiverCode);

  await deliverTo(rctx, B, sent);
  const kept = keptHellos(rctx.store, A.id);
  assert.equal(kept.length, 1, 'the receiver keeps the hello');
  assert.equal(kept[0].messageId, id);

  assert.deepEqual(lineFor(ctx.store, id), {
    direction: 'out', id, kind: 'hello', from: idText(A.id), to: idText(B.id), account: ACCOUNT_A, outcome: 'label only', result: 'published',
  });
});

for (const [what, arrange] of [
  ['no card of the peer', () => {}],
  ['only an expired card of the peer', (ctx) => putCard(ctx.store, B, { now: NOW - 31 * DAY })],
  ['a card of that id with another code', (ctx) => putCard(ctx.store, B2)],
]) {
  test(`createPublisher: a hello with ${what} is deferred and nothing is published`, T, async (t) => {
    const ctx = sender(t, { friend: false });
    arrange(ctx);
    const pubsub = pubsubStub();
    const result = await publisher(ctx, { pubsub })(helloRow(ctx));
    assert.equal(result, DEFER);
    assert.equal(pubsub.calls.length, 0);
  });
}

for (const [what, error] of [
  ['offline', () => networkError('ENOTFOUND')],
  ['HTTP 503', () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 503 UNAVAILABLE', 503)],
  ['TIMEOUT', () => new PubSubError('TIMEOUT', 'x')],
  ['BAD_RESPONSE', () => new PubSubError('BAD_RESPONSE', 'y', 200)],
]) {
  test(`createPublisher: a hello whose publish fails (${what}) is deferred, and the retry uses the same message id`, T, async (t) => {
    const ctx = sender(t, { friend: false });
    putCard(ctx.store, B);
    const row = helloRow(ctx);
    const failing = pubsubStub({ fail: error() });
    assert.equal(await publisher(ctx, { pubsub: failing })(row), DEFER);
    assert.equal(failing.calls.length, 1);
    const working = pubsubStub();
    const result = await publisher(ctx, { pubsub: working })(row);
    const id = hex(messageIdFor(row.requestId));
    assert.deepEqual(result, { status: 'published', messageId: id });
    assert.equal(hex(opened(B, failing.calls[0].messages[0]).message.id), id);
    assert.equal(hex(opened(B, working.calls[0].messages[0]).message.id), id);
    const lines = outLines(ctx.store).filter((l) => l.id === id).map((l) => l.result);
    assert.equal(lines.length, 2, 'one audit line per attempt');
    assert.match(lines[0], /^(not sent|outcome unknown): ./);
    assert.equal(lines[1], 'published');
  });
}

test('createPublisher: an accept row is published and the peer becomes a friend on it', T, async (t) => {
  const ctx = sender(t, { friend: false });
  putCard(ctx.store, B);
  const rctx = receiver(t, { friend: false });
  const request = addOn(rctx.store, B, A);
  const row = {
    requestId: hex(req(9)),
    kind: 'accept',
    created: NOW,
    payload: { to: hex(B.id), request, senderCode: hex(codeRaw(A)), receiverCode: hex(codeRaw(B)) },
  };
  const pubsub = pubsubStub();
  const result = await publisher(ctx, { pubsub })(row);
  assert.deepEqual(result, { status: 'published', messageId: hex(messageIdFor(hex(req(9)))) });
  assert.equal(pubsub.calls.length, 1);
  assert.deepEqual(pubsub.calls[0].messages[0].attributes, { v: '1', k: 'accept', to: idText(B.id), heyfleet: PKG_VERSION });
  await deliverTo(rctx, B, pubsub.calls[0].messages[0]);
  assert.equal(isFriend(rctx.store, A.id), true);
  assert.equal(lineFor(ctx.store, hex(messageIdFor(hex(req(9))))).kind, 'accept');
});

test('createPublisher: an accept with no current card of the peer is deferred', T, async (t) => {
  const ctx = sender(t, { friend: false });
  const pubsub = pubsubStub();
  const row = {
    requestId: hex(req(9)),
    kind: 'accept',
    created: NOW,
    payload: { to: hex(B.id), request: hex(req(3)), senderCode: hex(codeRaw(A)), receiverCode: hex(codeRaw(B)) },
  };
  assert.equal(await publisher(ctx, { pubsub })(row), DEFER);
  assert.equal(pubsub.calls.length, 0);
});

// ------------------------------------------------------------ add

const addRow = (code) => ({ requestId: hex(req(0x21)), kind: 'add', created: NOW, payload: { code } });

test('createPublisher: an add row with a stored card adds the friend and queues the hello', T, async (t) => {
  const ctx = sender(t, { friend: false });
  putCard(ctx.store, C);
  const pubsub = pubsubStub();
  const result = await publisher(ctx, { pubsub })(addRow(codeOf(C)));
  assert.deepEqual(result, { status: 'added', id: idText(C.id), address: 'owner/mac-c/orca', account: ACCOUNT_C });
  assert.equal(pubsub.calls.length, 0, 'the add itself publishes nothing');
  const friend = getFriend(ctx.store, C.id);
  assert.ok(friend && friend.ownerAddedAt !== null, 'C is added');
  assert.equal(friend.code, codeOf(C));
  const hellos = rowsOfKind(ctx.store, 'hello').filter((r) => r.status === 'pending' && r.payload.to === hex(C.id));
  assert.equal(hellos.length, 1, 'a hello to C is queued');
});

test('createPublisher: an add row of a peer whose hello was kept makes a friend', T, async (t) => {
  const ctx = sender(t, { friend: false });
  putCard(ctx.store, C);
  keptHelloOn(ctx.store, A, C, { now: NOW - MINUTE });
  const result = await publisher(ctx)(addRow(codeOf(C)));
  assert.deepEqual(result, { status: 'friend', id: idText(C.id), address: 'owner/mac-c/orca', account: ACCOUNT_C });
  assert.equal(isFriend(ctx.store, C.id), true);
});

test('createPublisher: an add row of a friend answers already-friends', T, async (t) => {
  const ctx = sender(t);
  const result = await publisher(ctx)(addRow(codeOf(B)));
  assert.deepEqual(result, { status: 'already-friends', id: idText(B.id), address: 'owner/mac-b/codex', account: 'b-msg@my-gcp-project.iam.gserviceaccount.com' });
});

test('createPublisher: an add row with no card of that code is deferred and changes nothing', T, async (t) => {
  const ctx = sender(t, { friend: false });
  const pubsub = pubsubStub();
  const result = await publisher(ctx, { pubsub })(addRow(codeOf(C)));
  assert.equal(result, DEFER);
  assert.equal(getFriend(ctx.store, C.id), null);
  assert.equal(pubsub.calls.length, 0);
});

test('createPublisher: an unknown row kind is not sent: unknown request kind', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub();
  const result = await publisher(ctx, { pubsub })({ requestId: hex(req(0x22)), kind: 'rotate-later', created: NOW, payload: {} });
  assert.deepEqual(result, { status: 'not-sent', reason: 'unknown request kind' });
  assert.equal(pubsub.calls.length, 0);
});

// ------------------------------------------------------------ pubsub networkCode

// A NETWORK PubSubError carries the
// underlying cause code. A closed local port gives ECONNREFUSED; no network.
test('pubsub: a refused connection is a NETWORK error with networkCode ECONNREFUSED', T, async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const pubsub = createPubSub({
    project: 'heyfleet-test',
    account: OWNER,
    endpoint: `http://127.0.0.1:${port}`,
    tokens: { accessToken: async () => 'test-access-token' },
    attempts: 1,
    sleep: async () => {},
  });
  await assert.rejects(pubsub.publish('messages', [{ data: Buffer.from('x'), attributes: { v: '1' } }]), (e) => {
    assert.ok(e instanceof PubSubError, 'a PubSubError');
    assert.equal(e.code, 'NETWORK');
    assert.equal(e.networkCode, 'ECONNREFUSED');
    return true;
  });
});

// ============================================================ lost leases, uncertain outcomes, removals

const http403 = () => new PubSubError('PERMISSION_DENIED', 'publish messages: HTTP 403 PERMISSION_DENIED', 403);
const http429 = () => new PubSubError('RATE_LIMITED', 'publish messages: HTTP 429 RATE_LIMITED', 429);
const timeout = () => new PubSubError('TIMEOUT', 'publish messages: no answer within 30000 ms');
const EARLIER = 'an earlier attempt may have reached Google';

// The attempts table: 'publish' counts attempts that reached the network
// step, 'publish-refused' those of them that were then definitely refused.
// The publisher counts its attempts with no chat, under chat_id '' (attemptCount's default).
const attempts = (store, messageId) => ({
  publish: attemptCount(store, { messageId, channel: 'publish' }),
  refused: attemptCount(store, { messageId, channel: 'publish-refused' }),
});

// The same notice payload in a new row, as the send tool's retry queues it.
const retryRow = (n, over = {}) => ({ ...noticeRow(over), requestId: hex(req(0x30 + n)) });

// ------------------------------------------------------------ the audit commit is pinned

test('an old handler whose Lease took the lease again during the publish writes no audit row', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub({ during: () => loseAndRetake(ctx.s, ctx.file, ctx.lease) });
  const handler = publisher(ctx, { pubsub });
  const outcome = await handler(noticeRow()).then((value) => ({ value }), (error) => ({ error }));
  assert.equal(pubsub.calls.length, 1, 'set-up: the publish went out under the old generation');
  assert.equal(ctx.lease.check(), true, 'set-up: the Lease holds the lease again, under a new generation');
  assert.deepEqual(outLines(ctx.store).filter((l) => l.id === hex(mid(7))), [], 'no audit row under the new generation');
  assert.ok(outcome.error, `the lost lease propagates (got ${JSON.stringify(outcome.value)})`);
  leaseLost(outcome.error);
});

// ------------------------------------------------------------ uncertain outcomes

test('accepted, lease lost before the result commit, the next holder gets 403 on replay: the original send says unknown', T, async (t) => {
  const ctx = sender(t);
  let kicked;
  const kick = new Promise((resolve) => { kicked = resolve; });
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: 'owner/mac-a/claude-code',
    account: ACCOUNT_A,
    submitTimeoutMs: 15_000,
    pollMs: 10,
    kick: () => kicked(),
    clock: () => NOW,
  });
  const sending = tools.send({ from: 'kq-a', to: 'owner/mac-b/codex/kq', body: BODY, reply_to: REPLY_A }); // no calling chat, so reply_to is given
  await kick;

  // Holder 1: Google accepts the publish; then another holder takes the lease
  // over before the drain commits the result.
  let holder2;
  const accepted = pubsubStub({ during: async () => { holder2 = await takeOver(ctx.s, ctx.file); } });
  await assert.rejects(runOutbox(ctx.lease, publisher(ctx, { pubsub: accepted })), leaseLost);
  assert.equal(accepted.calls.length, 1, 'set-up: holder 1 published once');

  // Holder 2 replays the same row and is refused.
  const refused = pubsubStub({ fail: http403() });
  const handler2 = createPublisher({
    lease: holder2,
    identity: A,
    pubsub: refused,
    account: ACCOUNT_A,
    tokens: tokensStub({ fail: new Error('idToken must not be called') }),
    clock: () => NOW,
  });
  await runOutbox(holder2, handler2);
  assert.equal(refused.calls.length, 1, 'set-up: holder 2 tried once');

  const out = await sending;
  assert.equal(out.status, 'unknown', `not "not sent": the first attempt reached Google (${out.text})`);
  assert.equal(out.reason, EARLIER);
  const first = hex(opened(B, accepted.calls[0].messages[0]).message.id);
  const second = hex(opened(B, refused.calls[0].messages[0]).message.id);
  assert.equal(first, out.messageId, 'the same message id');
  assert.equal(second, out.messageId, 'the same message id on the replay');
  assert.deepEqual(attempts(ctx.store, out.messageId), { publish: 2, refused: 1 });
});

test('a definite refusal after an earlier unknown attempt of the same message id is unknown, with the same id', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub({ fail: (n) => (n === 1 ? timeout() : http403()) });
  const handler = publisher(ctx, { pubsub });
  const first = await handler(noticeRow());
  assert.equal(first.status, 'unknown');
  const second = await handler(retryRow(1));
  assert.deepEqual(second, { status: 'unknown', reason: EARLIER, messageId: hex(mid(7)) });
  assert.deepEqual(pubsub.calls.map((c) => hex(opened(B, c.messages[0]).message.id)), [hex(mid(7)), hex(mid(7))]);
  assert.deepEqual(attempts(ctx.store, hex(mid(7))), { publish: 2, refused: 1 });
});

test('an offline attempt after an earlier accepted one is unknown, not "not sent"', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub({ fail: (n) => (n === 1 ? null : networkError('ENOTFOUND')) });
  const handler = publisher(ctx, { pubsub });
  assert.equal((await handler(noticeRow())).status, 'published');
  const second = await handler(retryRow(2));
  assert.deepEqual(second, { status: 'unknown', reason: EARLIER, messageId: hex(mid(7)) });
});

test('not sent only when every attempt was definitely refused', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub({ fail: (n) => (n === 1 ? http403() : http429()) });
  const handler = publisher(ctx, { pubsub });
  const first = await handler(noticeRow());
  assert.equal(first.status, 'not-sent');
  const second = await handler(retryRow(3));
  assert.equal(second.status, 'not-sent', 'both attempts were refused');
  assert.equal(second.messageId, hex(mid(7)));
  assert.notEqual(second.reason, EARLIER);
  assert.deepEqual(attempts(ctx.store, hex(mid(7))), { publish: 2, refused: 2 });
});

test('the attempts table counts each attempt that reached the network step, and each definite refusal', T, async (t) => {
  const ctx = sender(t);
  const cases = [
    [0x50, null, { publish: 1, refused: 0 }],
    [0x51, timeout(), { publish: 1, refused: 0 }],
    [0x52, http403(), { publish: 1, refused: 1 }],
    [0x53, networkError('ECONNREFUSED'), { publish: 1, refused: 1 }],
    [0x54, new PubSubError('UNAVAILABLE', 'publish messages: HTTP 504 UNAVAILABLE', 504), { publish: 1, refused: 0 }],
  ];
  for (const [n, fail, expected] of cases) {
    await publisher(ctx, { pubsub: pubsubStub({ fail }) })(noticeRow({ messageId: hex(mid(n)) }));
    assert.deepEqual(attempts(ctx.store, hex(mid(n))), expected, `message ${n}: ${fail?.message ?? 'published'}`);
  }
});

test('a notice to a peer that is not a friend reaches no network step and counts no attempt', T, async (t) => {
  const ctx = sender(t, { friend: false });
  await publisher(ctx)(noticeRow());
  assert.deepEqual(attempts(ctx.store, hex(mid(7))), { publish: 0, refused: 0 });
});

// ------------------------------------------------------------ a friend add is one transaction

test('the lease lost after the add, before the drain commits; the next holder replays it and one hello goes out', T, async (t) => {
  const ctx = sender(t, { friend: false });
  putCard(ctx.store, C);
  enqueue(ctx.store, { kind: 'add', payload: { code: codeOf(C) } });
  const handler1 = publisher(ctx);
  let holder2;
  await assert.rejects(
    runOutbox(ctx.lease, async (row) => {
      const out = await handler1(row);
      // The add is handled; the lease goes before the drain commits.
      if (row.kind === 'add') holder2 = await takeOver(ctx.s, ctx.file);
      return out;
    }),
    leaseLost,
  );
  assert.ok(holder2, 'set-up: the add row was handled before the take-over');

  const pubsub = pubsubStub();
  const handler2 = createPublisher({
    lease: holder2,
    identity: A,
    pubsub,
    account: ACCOUNT_A,
    tokens: tokensStub({ fail: new Error('idToken must not be called') }),
    clock: () => NOW,
  });
  await runOutbox(holder2, handler2);
  const [add] = rowsOfKind(ctx.store, 'add');
  assert.equal(add.status, 'done');
  assert.equal(add.result.status, 'added');
  const hellos = rowsOfKind(ctx.store, 'hello').filter((r) => r.payload.to === hex(C.id));
  assert.equal(hellos.length, 1, `one hello queued, got ${hellos.length}`);
  const published = pubsub.calls.filter((c) => c.messages[0].attributes.k === 'hello');
  assert.equal(published.length, 1, 'one hello published');
});

test('an add cancelled after the drain picked it, before its handler ran, adds nothing and sends no hello', T, async (t) => {
  const ctx = sender(t, { friend: false });
  putCard(ctx.store, C);
  enqueue(ctx.store, { kind: 'add', payload: { code: codeOf(C) } });
  const tools = createTools({ store: ctx.store, identity: A, address: 'owner/mac-a/claude-code', account: ACCOUNT_A, clock: () => NOW });
  const pubsub = pubsubStub();
  const handler = publisher(ctx, { pubsub });
  let removed;
  await runOutbox(ctx.lease, async (row) => {
    if (row.kind === 'add') removed = await tools.friends({ action: 'remove', code: codeOf(C) });
    return handler(row);
  });
  assert.equal(removed?.status, 'removed', 'set-up: the remove cancelled the add');
  const friend = getFriend(ctx.store, C.id);
  assert.ok(friend === null || friend.ownerAddedAt === null, `C is not added (${JSON.stringify(friend)})`);
  assert.equal(isFriend(ctx.store, C.id), false);
  assert.deepEqual(rowsOfKind(ctx.store, 'hello').filter((r) => r.payload.to === hex(C.id)), [], 'no hello queued');
  assert.equal(pubsub.calls.length, 0, 'nothing published');
  const [add] = rowsOfKind(ctx.store, 'add');
  assert.deepEqual(add.result, { status: 'cancelled' }, 'the row keeps its cancelled result');
});

// ------------------------------------------------------------ removal while the token is fetched

// 2026-12-22: the notice was written before the removal, so the reason is that it
// does not go out any more; it was "not friends yet".
test('a friend removed while the ID token is pending: nothing published, and the notice does not go out any more', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub();
  const row = rowInOutbox(ctx); // a removal ends what the outbox holds
  const tokens = tokensStub({ during: () => { removeFriend(ctx.store, { peerId: B.id, now: NOW }); } });
  const result = await publisher(ctx, { pubsub, tokens, account: OWNER, robot: ROBOT })(row);
  assert.equal(tokens.calls.length, 1, 'set-up: the token was asked for');
  assert.deepEqual(result, { status: 'not-sent', reason: REMOVED_SINCE, messageId: hex(mid(7)) });
  assert.equal(pubsub.calls.length, 0, 'nothing published');
});

// Friendships pin keys in friends.pinned_keys so an unconfirmed newer card in
// `cards` does not break sending to a pinned friend; this test covers the
// fallback row from before key pinning (pinned_keys = NULL) whose `cards` row changes
// while the ID token is pending.
test('a friend row from before key pinning (no pinned_keys) whose stored card changed to another code while the ID token is pending: nothing published, not friends yet', T, async (t) => {
  const ctx = sender(t);
  ctx.store.db.prepare('UPDATE friends SET pinned_keys = NULL WHERE id = ?').run(idText(B.id));
  const pubsub = pubsubStub();
  const tokens = tokensStub({ during: () => { putCard(ctx.store, B2, { now: T0 - HOUR }); } });
  const result = await publisher(ctx, { pubsub, tokens, account: OWNER, robot: ROBOT })(noticeRow());
  assert.deepEqual(result, { status: 'not-sent', reason: 'not friends yet', messageId: hex(mid(7)) });
  assert.equal(pubsub.calls.length, 0, 'nothing published');
});

test('a friend removed after an earlier unknown attempt: unknown, not "not sent"', T, async (t) => {
  const ctx = sender(t);
  const first = await publisher(ctx, { pubsub: pubsubStub({ fail: timeout() }) })(noticeRow());
  assert.equal(first.status, 'unknown');
  const pubsub = pubsubStub();
  const tokens = tokensStub({ during: () => { removeFriend(ctx.store, { peerId: B.id, now: NOW }); } });
  const result = await publisher(ctx, { pubsub, tokens, account: OWNER, robot: ROBOT })(retryRow(4));
  assert.deepEqual(result, { status: 'unknown', reason: EARLIER, messageId: hex(mid(7)) });
  assert.equal(pubsub.calls.length, 0);
});

test('a hello cancelled while the ID token is pending is not published; the handler says cancelled', T, async (t) => {
  const ctx = sender(t, { friend: false });
  putCard(ctx.store, B);
  const row = helloRow(ctx);
  const pubsub = pubsubStub();
  const tokens = tokensStub({ during: () => { removeFriend(ctx.store, { peerId: B.id, now: NOW }); } });
  const result = await publisher(ctx, { pubsub, tokens, account: OWNER, robot: ROBOT })(row);
  assert.equal(tokens.calls.length, 1, 'set-up: the token was asked for');
  assert.deepEqual(result, { status: 'cancelled' });
  assert.equal(pubsub.calls.length, 0, 'nothing published');
  const [hello] = rowsOfKind(ctx.store, 'hello').filter((r) => r.request_id === row.requestId);
  assert.deepEqual(hello.result, { status: 'cancelled' }, 'the row keeps the removal\'s result');
});

test('an accept cancelled while the ID token is pending is not published; the handler says cancelled', T, async (t) => {
  const ctx = sender(t, { friend: false });
  putCard(ctx.store, B);
  keptHelloOn(ctx.store, A, B, { now: NOW - MINUTE });
  addOn(ctx.store, A, B, { now: NOW - MINUTE, keepRows: true });
  const accepts = rowsOfKind(ctx.store, 'accept').filter((r) => r.status === 'pending');
  assert.equal(accepts.length, 1, 'set-up: one accept row');
  const [accept] = accepts;
  const row = { requestId: accept.request_id, kind: 'accept', payload: accept.payload, created: accept.created };
  const pubsub = pubsubStub();
  const tokens = tokensStub({ during: () => { removeFriend(ctx.store, { peerId: B.id, now: NOW }); } });
  const result = await publisher(ctx, { pubsub, tokens, account: OWNER, robot: ROBOT })(row);
  assert.deepEqual(result, { status: 'cancelled' });
  assert.equal(pubsub.calls.length, 0, 'nothing published');
});

// ------------------------------------------------------------ a permanent add refusal

test('an add refused for good completes with the refusal, and the drain goes on with the next row', T, async (t) => {
  const ctx = sender(t); // B is a friend with B's code
  putCard(ctx.store, B2, { now: T0 - HOUR }); // a newer card with B's id and another code
  putCard(ctx.store, C);
  const refusedId = enqueue(ctx.store, { kind: 'add', payload: { code: codeOf(B2) } });
  const nextId = enqueue(ctx.store, { kind: 'add', payload: { code: codeOf(C) } });
  const pubsub = pubsubStub();
  await runOutbox(ctx.lease, publisher(ctx, { pubsub }));
  const adds = Object.fromEntries(rowsOfKind(ctx.store, 'add').map((r) => [r.request_id, r]));
  assert.equal(adds[refusedId].status, 'done', 'the refused add is done');
  assert.deepEqual(adds[refusedId].result, {
    status: 'refused',
    reason: 'this friend has a different code; a key change is confirmed, not added',
    id: idText(B.id),
    address: 'owner/mac-b2/codex',
    account: ACCOUNT_B,
  });
  assert.equal(adds[nextId].status, 'done', 'the next row was handled');
  assert.equal(adds[nextId].result.status, 'added');
  assert.equal(getFriend(ctx.store, B.id).code, codeOf(B), 'the friend keeps its code');
  // A second drain finds nothing left to do.
  assert.equal(await runOutbox(ctx.lease, publisher(ctx, { pubsub })), 0);
});

// ============================================================ chat name and reply-to
// A pending outbox notice whose payload has no replyTo (written by an older build) is
// not published: it is finished as not sent, with one audit line. docs/design.md
// "Chat identity, routing and reply-to": "A pending outbox send from a chat with no identity and no
// reply-to is dropped with one log line; no reply-to is inferred for it."
// The outbox payload gains toChat and replyTo, and they travel in the signed
// notice (spec "A temporary chat sends with a reply-to").

test('a notice row with a chat name and a reply-to is sealed with both, and the receiver stores both', T, async (t) => {
  const ctx = sender(t);
  const rctx = receiver(t);
  const pubsub = pubsubStub();
  const handler = publisher(ctx, { pubsub });
  const result = await handler(noticeRow({ toChat: 'review', replyTo: 'owner/mac-q/codex/qa/home' }));
  assert.deepEqual(result, { status: 'published', messageId: hex(mid(7)) });
  const { message } = opened(B, pubsub.calls[0].messages[0]);
  assert.equal(message.payload.toChat, 'review');
  assert.equal(message.payload.replyTo, 'owner/mac-q/codex/qa/home');
  await deliverTo(rctx, B, pubsub.calls[0].messages[0]);
  const row = messageRow(rctx.store, hex(mid(7)));
  assert.equal(row.to_chat, 'review');
  assert.equal(row.reply_to, 'owner/mac-q/codex/qa/home');
});

test('a pending notice row with no replyTo (an older build) is not published: not sent, one audit line', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub();
  const tokens = tokensStub({ fail: new Error('idToken must not be called') });
  const handler = publisher(ctx, { pubsub, tokens });
  const row = noticeRow();
  delete row.payload.replyTo;
  delete row.payload.toChat;
  const result = await handler(row);
  assert.equal(result?.status, 'not-sent', JSON.stringify(result));
  assert.equal(pubsub.calls.length, 0, 'nothing published');
  assert.equal(tokens.calls.length, 0, 'no token asked for');
  const lines = outLines(ctx.store).filter((l) => l.id === hex(mid(7)));
  assert.equal(lines.length, 1, `one audit line: ${JSON.stringify(lines)}`);
  assert.ok(!JSON.stringify(ctx.store.auditLog()).includes(BODY), 'no body in the log');
});

test('through the outbox drain, an old notice row without replyTo is finished as not sent and the next row is published', T, async (t) => {
  const ctx = sender(t);
  const pubsub = pubsubStub();
  const handler = publisher(ctx, { pubsub });
  const old = noticeRow();
  delete old.payload.replyTo;
  delete old.payload.toChat;
  enqueue(ctx.store, { kind: 'notice', payload: old.payload });
  const next = noticeRow({ messageId: hex(mid(8)) });
  enqueue(ctx.store, { kind: 'notice', payload: next.payload });
  await runOutbox(ctx.lease, handler);
  const rows = rowsOfKind(ctx.store, 'notice');
  assert.deepEqual(rows.map((r) => r.status), ['done', 'done']);
  assert.equal(rows[0].result?.status, 'not-sent', JSON.stringify(rows[0].result));
  assert.equal(rows[1].result?.status, 'published', JSON.stringify(rows[1].result));
  assert.equal(pubsub.calls.length, 1, 'only the new row was published');
  assert.ok(opened(B, pubsub.calls[0].messages[0]).message.id.equals(mid(8)));
});

// The audit line of a v1 drop and the row's completion commit together, so a drain stopped
// between the handler's return and the completion leaves neither, and the
// next drain writes the one line.
test('an old notice row whose drain loses the lease after the handler returned is finished by the next holder with one audit line', T, async (t) => {
  const ctx = sender(t);
  const old = noticeRow();
  delete old.payload.replyTo;
  delete old.payload.toChat;
  enqueue(ctx.store, { kind: 'notice', payload: old.payload });
  const handler1 = publisher(ctx);
  let holder2;
  await assert.rejects(
    runOutbox(ctx.lease, async (row) => {
      const out = await handler1(row);
      // The handler has returned; the lease goes before the drain completes the row.
      holder2 = await takeOver(ctx.s, ctx.file);
      return out;
    }),
    leaseLost,
  );
  assert.ok(holder2, 'set-up: the old row was handled before the take-over');
  assert.equal(rowsOfKind(ctx.store, 'notice')[0].status, 'pending', 'set-up: the row was not completed');

  const pubsub = pubsubStub();
  const handler2 = createPublisher({
    lease: holder2,
    identity: A,
    pubsub,
    account: ACCOUNT_A,
    tokens: tokensStub({ fail: new Error('idToken must not be called') }),
    clock: () => NOW,
  });
  await runOutbox(holder2, handler2);
  const [row] = rowsOfKind(ctx.store, 'notice');
  assert.equal(row.status, 'done');
  assert.deepEqual(row.result, { status: 'not-sent', reason: 'no reply-to (written by an older build)', messageId: hex(mid(7)) });
  assert.equal(pubsub.calls.length, 0, 'nothing published');
  const lines = outLines(ctx.store).filter((l) => l.id === hex(mid(7)));
  assert.equal(lines.length, 1, `exactly one audit line for the message, got ${lines.length}: ${JSON.stringify(lines.map((l) => l.result))}`);
});
