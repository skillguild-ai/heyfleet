// Shared test helpers for the receive loop (receive.test.js, notices.test.js,
// receive.live.js): fixed identities, hand-built Pub/Sub messages of the kinds
// hello, accept, rotate, notice, read and end, friend set-up, Google ID tokens with a fake
// key set, and a fake Pub/Sub client. Not a test file (no .test.js suffix).
//
// Messages are built from the parts of a Pub/Sub message of a hello, accept,
// rotate, notice, read or end (docs/design.md "Wire format v1"):
//   attributes { v: '1', k, to }, to = receiver id as 26 lowercase base32
//   data = seal(receiver X-Wing public key, attributes, plaintext)
//   plaintext = bytes signed ‖ bytes Ed25519 sig ‖ bytes ML-DSA sig ‖ bytes token
// Signed bytes come from encodeSigned, or, for inputs encodeSigned refuses to
// build (a lifetime out of bounds, an unclean or too long body, a label that is
// not UTF-8), from rawSigned below, written from the docs/design.md field table.
// wire.test.js checks that rawSigned and encodeSigned agree on valid input
// (helperAgreement), so a slip in this helper shows as a failed test there.
// The notice payload carries toChat and replyTo (docs/design.md "Wire
// format v1"); notice() and rawSigned give both.

import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { encodeSigned } from '../../../core/wire.js';
import { signBoth } from '../../../core/signature.js';
import { seal } from '../../../core/seal.js';
import { deriveKeyPair } from '../../../core/xwing.js';
import { friendCodeRaw } from '../../../core/friend-code.js';
import { cardKeys, makeCard, storeCard } from '../../../core/directory.js';
import { idText, addFriend, receiveHello } from '../../../core/friends.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { scratch, waitFor } from './procs.js';

export const T0 = 1_800_000_000_000;
export const SECOND = 1000;
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const WEEK = 7 * DAY;
export const NOW = T0 + MINUTE; // the receiver's clock in most tests
export const HEX32 = /^[0-9a-f]{32}$/;

// ------------------------------------------------------------ identities

export function identity(n) {
  return {
    id: Buffer.alloc(16, n),
    xwingSeed: Buffer.alloc(32, n + 1),
    ed25519Seed: Buffer.alloc(32, n + 2),
    mldsaSeed: Buffer.alloc(32, n + 3),
  };
}
export const A = identity(0xa1); // the receiver
export const B = identity(0xb1); // a sender
export const C = identity(0xc1); // another identity
export const B2 = { ...identity(0x51), id: B.id }; // B's id with other keys

export const ACCOUNT_A = 'a-msg@my-gcp-project.iam.gserviceaccount.com';
export const ACCOUNT_B = 'b-msg@my-gcp-project.iam.gserviceaccount.com';
export const ACCOUNT_C = 'c-msg@my-gcp-project.iam.gserviceaccount.com';
export const ADDRESS = new Map([
  [A, 'owner/mac-a/claude-code'],
  [B, 'owner/mac-b/codex'],
  [C, 'owner/mac-c/orca'],
  [B2, 'owner/mac-b2/codex'],
]);
export const SUBSCRIPTION = `inbox-${idText(A.id)}`;
// The default reply-to of a notice B sends: B's own bot kb-b, its home chat.
export const REPLY_TO = 'owner/mac-b/codex/kb-b/home';

export const hex = (b) => Buffer.from(b).toString('hex');
export const mid = (n) => Buffer.alloc(16, n); // message ids
export const req = (n) => Buffer.alloc(16, 0x60 + n); // request ids
export const seedsOf = (who) => ({ ed25519: who.ed25519Seed, mldsa: who.mldsaSeed });
export const codeRaw = (who) => friendCodeRaw({ id: who.id, ...cardKeys(who) });
export const selfOf = (who) => ({ id: who.id, code: codeRaw(who) });
export const xwingPublic = (who) => deriveKeyPair(who.xwingSeed).publicKey;

// ------------------------------------------------------------ hand encoding

// bytes = 4-byte big-endian length, then the bytes.
export function frame(...parts) {
  return Buffer.concat(
    parts.flatMap((p) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(p.length);
      return [len, Buffer.from(p)];
    }),
  );
}
const strB = (s) => frame(Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));
function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}
const KIND_BYTE = { card: 1, hello: 2, accept: 3, rotate: 4, notice: 5, read: 6, end: 7 };
const OUTCOME_BYTE = { done: 1, refused: 2, failed: 3 };
const START_BYTE = { waits: 0, advance: 1, yes: 2 };

// The signed bytes, straight from the docs/design.md table, with no checks at all.
export function rawSigned({ kind, from, to, id, created, expires, account, payload }) {
  let p;
  if (kind === 'notice') {
    // str to chat ('' when none) and str reply-to sit
    // between to bot and wake.
    p = Buffer.concat([
      strB(payload.fromBot),
      strB(payload.toBot),
      strB(payload.toChat ?? ''),
      strB(payload.replyTo),
      Buffer.from([payload.wake ? 1 : 0]),
      strB(payload.body),
    ]);
  } else if (kind === 'hello' || kind === 'accept') {
    p = frame(payload.request, payload.senderCode, payload.receiverCode);
  } else if (kind === 'rotate') {
    p = frame(payload.card, payload.ed25519, payload.mldsa);
  } else if (kind === 'read') {
    p = frame(payload.notice); // the id of the notice that was read, nothing after it
  } else if (kind === 'end') {
    // The id of the job, u8 outcome, u8 start, u64 start time, str result. A number
    // for outcome or start is written as it is, for the bytes that no word has.
    p = Buffer.concat([
      frame(payload.notice),
      Buffer.from([OUTCOME_BYTE[payload.outcome] ?? payload.outcome, START_BYTE[payload.start] ?? payload.start]),
      u64(payload.startAt),
      strB(payload.result),
    ]);
  } else {
    throw new Error(`rawSigned: no payload layout for ${kind}`);
  }
  return Buffer.concat([
    strB('heyfleet/1'),
    Buffer.from([KIND_BYTE[kind]]),
    frame(from, to, id),
    u64(created),
    u64(expires),
    strB(account),
    frame(p),
  ]);
}

// ------------------------------------------------------------ Google ID tokens

const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const KID = 'issue13-test-key';
export const JWK = { ...RSA.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };
export const certs = async () => ({ keys: [JWK] });

const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
export const audienceOf = (signed) => `msg:${createHash('sha256').update(signed).digest('hex')}`;

// An RS256 token as Google gives a robot account (docs/design.md "Receiver ID-token
// check"): times in JWT seconds.
export function makeToken({ signed, email, iatMs = T0, expMs = T0 + HOUR, aud = audienceOf(signed) }) {
  const header = { alg: 'RS256', kid: KID, typ: 'JWT' };
  const claims = {
    iss: 'https://accounts.google.com',
    aud,
    azp: '100000000000000000013',
    sub: '100000000000000000013',
    email,
    email_verified: true,
    iat: Math.floor(iatMs / 1000),
    exp: Math.floor(expMs / 1000),
  };
  const input = `${b64u(header)}.${b64u(claims)}`;
  return `${input}.${cryptoSign('sha256', Buffer.from(input), RSA.privateKey).toString('base64url')}`;
}

// ------------------------------------------------------------ messages

export function defaultPayload(kind, from, to) {
  if (kind === 'notice') return { fromBot: 'kb-b', toBot: 'kb', toChat: '', replyTo: REPLY_TO, wake: false, body: 'checked, all good' };
  if (kind === 'hello' || kind === 'accept') {
    return { request: req(1), senderCode: codeRaw(from), receiverCode: codeRaw(to) };
  }
  if (kind === 'rotate') {
    const created = T0;
    const card = encodeSigned({
      kind: 'card',
      from: from.id,
      to: Buffer.alloc(16),
      id: mid(0x7e),
      created,
      expires: created + DAY,
      account: ACCOUNT_B,
      payload: { address: ADDRESS.get(B), ...cardKeys(B2) },
    });
    const sig = signBoth(card, seedsOf(B2));
    return { card, ed25519: sig.ed25519, mldsa: sig.mldsa };
  }
  if (kind === 'read') return { notice: mid(0x99) };
  if (kind === 'end') return { notice: mid(0x99), outcome: 'done', start: 'waits', startAt: 0, result: '' };
  throw new Error(`no default payload for ${kind}`);
}

// Builds one pulled message. Options:
//   kind, from, to (identity in signed field 4), id, created, expires, account,
//   payload (merged over the default one), raw (use rawSigned),
//   token: a string, or a function (signed) => string, or null,
//   signer / edSigner / mlSigner: whose seeds make each signature,
//   attrs: attributes over { v: '1', k: kind, to: idText(to.id) },
//   sealAttrs: attributes used to seal (default: the delivered ones),
//   sealFor: whose X-Wing key seals (default: to),
//   trailing: bytes put after the token part of the plaintext,
//   plaintext: replaces the whole plaintext,
//   ackId.
// Returns { pulled, signed, plaintext, token, idHex }.
export function makeMessage({
  kind = 'notice',
  from = B,
  to = A,
  id = mid(1),
  created = T0,
  expires = created + HOUR,
  account = ACCOUNT_B,
  payload = {},
  raw = false,
  token = null,
  signer = from,
  edSigner = signer,
  mlSigner = signer,
  attrs = {},
  sealAttrs,
  sealFor = to,
  trailing = null,
  plaintext: plaintextOverride,
  ackId = 'ack-1',
} = {}) {
  const message = {
    kind,
    from: from.id,
    to: to.id,
    id,
    created,
    expires,
    account,
    payload: { ...defaultPayload(kind, from, to), ...payload },
  };
  const signed = raw ? rawSigned(message) : encodeSigned(message);
  const ed25519 = signBoth(signed, seedsOf(edSigner)).ed25519;
  const mldsa = signBoth(signed, seedsOf(mlSigner)).mldsa;
  const tokenText = typeof token === 'function' ? token(signed) : token;
  const parts = [signed, ed25519, mldsa, tokenText ? Buffer.from(tokenText, 'utf8') : Buffer.alloc(0)];
  let plaintext = plaintextOverride ?? frame(...parts);
  if (trailing) plaintext = Buffer.concat([plaintext, trailing]);
  const attributes = { v: '1', k: kind, to: idText(to.id), ...attrs };
  const data = seal(xwingPublic(sealFor), sealAttrs ?? attributes, plaintext);
  return {
    pulled: { ackId, messageId: `pubsub-${ackId}`, data, attributes },
    signed,
    plaintext,
    token: tokenText,
    idHex: hex(id),
  };
}

// The same Pub/Sub message delivered again, under a new ack id.
export const redeliver = (pulled, ackId) => ({ ...pulled, ackId, messageId: pulled.messageId });

// A notice from `from` to A with the given fields (payload fields at the top level).
// toChat: the chat name it is for ('' = none); replyTo: a full 4- or 5-part
// address. The plugin tests rely on exactly this signature.
export function notice({
  n = 1,
  from = B,
  fromBot = 'kb-b',
  toBot = 'kb',
  toChat = '',
  replyTo = REPLY_TO,
  wake = false,
  body = `notice ${n}`,
  ...rest
} = {}) {
  return makeMessage({ kind: 'notice', from, id: mid(n), ackId: `ack-${n}`, payload: { fromBot, toBot, toChat, replyTo, wake, body }, ...rest });
}

// The helper itself must agree with encodeSigned on valid input. It is
// not checked at load (a build from before the new notice layout would
// break every file that imports this helper); wire.test.js runs it as a test.
export function helperAgreement() {
  const sample = {
    kind: 'notice',
    from: B.id,
    to: A.id,
    id: mid(9),
    created: T0,
    expires: T0 + HOUR,
    account: ACCOUNT_B,
    payload: { fromBot: 'kb-b', toBot: 'kb', toChat: 'review', replyTo: REPLY_TO, wake: true, body: 'é漢😀' },
  };
  const hello = { ...sample, kind: 'hello', payload: { request: req(1), senderCode: Buffer.alloc(32, 1), receiverCode: Buffer.alloc(32, 2) } };
  const read = { ...sample, kind: 'read', payload: { notice: mid(9) } };
  const end = { ...sample, kind: 'end', payload: { notice: mid(9), outcome: 'failed', start: 'advance', startAt: T0 - DAY, result: 'é漢😀' } };
  return { sample, hello, read, end };
}

// ------------------------------------------------------------ store, lease, friends

// A scratch store under <repo>/.tmp with a Lease held by 'A'. renewMs is long,
// so another Lease with a short takeover time can take it over (takeOver).
export function setup(t, { prefix = 'issue13-', acquire = true, storeNow = () => T0 } = {}) {
  const s = scratch(t, prefix);
  const file = path.join(s.dir, 'store.db');
  const store = openStore(file, { now: storeNow });
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  if (acquire) assert.equal(lease.tryAcquire(), true, 'the test lease is taken');
  return { s, file, store, lease };
}

// A second connection to the same file, to see only what was committed.
export function otherConnection(s, file) {
  const store = openStore(file);
  s.onCleanup(() => store.close());
  return store;
}

export async function takeOver(s, file) {
  const storeB = openStore(file);
  s.onCleanup(() => storeB.close());
  const b = new Lease(storeB, { holder: 'B', takeoverMs: 50, renewMs: 60_000 });
  s.onCleanup(() => b.release());
  await waitFor(() => b.tryAcquire() === true, { timeoutMs: 3000, what: 'B to take over the lease' });
  return b;
}

// Another holder takes the lease and lets it go; then the same Lease object
// takes it again, under a new generation.
export async function loseAndRetake(s, file, lease) {
  const before = lease.generation;
  const b = await takeOver(s, file);
  b.release();
  await waitFor(() => lease.tryAcquire() === true, { timeoutMs: 3000, what: 'A to take the lease again' });
  assert.ok(lease.generation > before, 'a new generation');
}

// Stores the card of `who` on A's store (made at T0 - DAY, valid 30 days).
export function storeCardOf(store, who, { now = T0 - DAY } = {}) {
  const { card } = makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT_B, now });
  const out = storeCard(store, card);
  assert.ok(out.outcome === 'stored' || out.outcome === 'duplicate', `card of ${idText(who.id)} kept`);
  return card;
}

// Makes `who` a friend on A's store through core/friends.js directly: the
// owner adds who's code, and who's hello arrives (not through receive.js, so
// a notice test does not hang on the hello path). Stores who's card first
// unless card is false.
export function befriend(store, who = B, { now = T0 - DAY, card = true, helloId = mid(0xf0) } = {}) {
  if (card) storeCardOf(store, who);
  addFriend(store, { self: selfOf(A), peer: { id: who.id, code: codeRaw(who) }, now });
  const out = receiveHello(store, {
    self: selfOf(A),
    message: {
      kind: 'hello',
      from: who.id,
      to: A.id,
      id: helloId,
      created: now,
      expires: now + DAY,
      payload: { request: req(0x0f), senderCode: codeRaw(who), receiverCode: codeRaw(A) },
    },
    now,
  });
  assert.equal(out.outcome, 'friend', 'set-up: the peer is a friend');
}

// The owner adds `who` on A's store; returns the outstanding request id (hex).
export function addOnly(store, who = B, { now = T0 - DAY } = {}) {
  return addFriend(store, { self: selfOf(A), peer: { id: who.id, code: codeRaw(who) }, now }).request;
}

// ------------------------------------------------------------ table reads

export const messageRows = (store) =>
  store.db.prepare('SELECT * FROM messages ORDER BY message_id').all().map((r) => ({ ...r }));
export const pendingRows = (store) =>
  store.db.prepare('SELECT * FROM pending ORDER BY message_id').all().map((r) => ({ ...r }));
export const outboxRows = (store) =>
  store.db
    .prepare('SELECT request_id, kind, payload, status FROM outbox ORDER BY seq')
    .all()
    .map((r) => ({ ...r, payload: JSON.parse(r.payload) }));

// ------------------------------------------------------------ fake Pub/Sub

// Pulls are served from a script: an array per pull, a function returning one
// (or throwing), or an Error to throw. When the script runs out, it aborts
// `controller` (if given) and returns an empty batch, so a loop that honours
// its signal always ends. Every call is recorded.
export function fakePubSub({ pulls = [], controller, ackError, onAck } = {}) {
  const script = [...pulls];
  const calls = [];
  const ackOpts = []; // the third argument of each acknowledge ({ guard })
  let pullCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    calls,
    ackOpts,
    get pullCount() {
      return pullCount;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    async pull(sub, opts) {
      pullCount += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      calls.push({ op: 'pull', sub, opts });
      try {
        if (script.length === 0) {
          controller?.abort();
          return [];
        }
        const next = script.shift();
        if (next instanceof Error) throw next;
        const batch = typeof next === 'function' ? await next(opts) : next;
        return batch ?? [];
      } finally {
        inFlight -= 1;
      }
    },
    async acknowledge(sub, ackIds, opts) {
      calls.push({ op: 'acknowledge', sub, ackIds: [...ackIds] });
      ackOpts.push(opts);
      if (onAck) await onAck(sub, ackIds);
      const err = typeof ackError === 'function' ? ackError() : ackError;
      if (err) throw err;
    },
  };
}
export const acks = (ps) => ps.calls.filter((c) => c.op === 'acknowledge');

// A fake clock and sleep: time moves only when a pull takes time or sleep runs.
export function fakeTime({ start = NOW, pullMs = 0 } = {}) {
  let now = start;
  const sleeps = [];
  return {
    clock: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (ms > 0) now += ms;
    },
    advance(ms) {
      now += ms;
    },
    sleeps,
    pullMs,
  };
}

// Wraps batches so each pull records its start and end on the fake clock and
// takes pullMs of fake time.
export function timedPulls(time, batches) {
  const starts = [];
  const ends = [];
  const pulls = batches.map((b) =>
    b instanceof Error
      ? async () => {
          starts.push(time.clock());
          time.advance(time.pullMs);
          ends.push(time.clock());
          throw b;
        }
      : async () => {
          starts.push(time.clock());
          time.advance(time.pullMs);
          ends.push(time.clock());
          return typeof b === 'function' ? b() : b;
        },
  );
  return { pulls, starts, ends };
}

export function leaseLost(e) {
  assert.ok(e instanceof Error, 'an Error');
  assert.equal(e.code, 'HEYFLEET_LEASE_LOST');
  return true;
}
