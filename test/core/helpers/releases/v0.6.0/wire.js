// Wire format v1: the signed bytes of the seven kinds (docs/design.md, and the
// table "Wire format v1 additions" of the change
// hand-over-jobs-with-trust-per-friend until docs/design.md takes it over).
//
// Primitives: u8; u64 = 8-byte big-endian unsigned; bytes = 4-byte big-endian
// length, then the bytes; str = bytes holding strict UTF-8.
//
// Signed bytes, in this order: str magic "heyfleet/1"; u8 kind; bytes(16)
// from; bytes(16) to (16 zero bytes for a card); bytes(16) message id; u64
// created; u64 expires; str account label; bytes payload.
//
// Payloads:
//   card:   str address (person/machine/harness); bytes X25519 public (32);
//           bytes ML-KEM-768 public (1184); bytes Ed25519 public (32);
//           bytes ML-DSA-65 public (1952)
//   hello, accept: bytes request id (16); bytes sender code (32);
//           bytes receiver code (32)
//   rotate: bytes new card (its full signed bytes, same identity id);
//           bytes Ed25519 signature (64); bytes ML-DSA-65 signature (3309)
//   notice: str from bot; str to bot; str to chat (empty when none);
//           str reply-to (a full address, 4 or 5 parts); u8 wake (0, 1 or 2);
//           str body (clean, at most 7,500 UTF-8 bytes; 500 code points in a
//           version before 2026-12-25, which refuses a longer one).
//           wake: 1 the sender expects something, 0 the notice is for
//           information (`fyi` in send and inbox). Every notice wakes its
//           receiver. The byte keeps its old name: until 2026-12-22 it said
//           whether to wake, and an older receiver still stays quiet at 0.
//           2 is a job (`job` in the payload, 2026-12-25); a version from
//           before refuses it.
//   read:   bytes id of the notice that was read (16). Added on 2026-12-22; a
//           version from before refuses the kind and acknowledges it.
//   end:    bytes id of the job's notice (16); u8 outcome (1 done, 2 refused,
//           3 failed); u8 start (0 none recorded, 1 at once by the friend's
//           setting, 2 a press of the user, 3 the user's word as the chat
//           reported it); u64 start time (0 exactly when start is 0); str
//           result (clean, at most 7,500 UTF-8 bytes, can be empty). Added on
//           2026-12-25, as `read` was.
//
// Lifetime, expires - created in ms: at least 1 s; at most 30 days for a
// card and 7 days for every other kind.

import { cleanText } from './clean-text.js';
import { refusal } from './errors.js';

export const MAGIC = 'heyfleet/1';
const MAGIC_BYTES = Buffer.from(MAGIC);
export const KINDS = { card: 1, hello: 2, accept: 3, rotate: 4, notice: 5, read: 6, end: 7 };
const namesOf = (values) => Object.fromEntries(Object.entries(values).map(([k, v]) => [v, k]));
const KIND_NAMES = namesOf(KINDS);
// How a job ended, and how its start was allowed. The names stand in the store.
export const OUTCOMES = { done: 1, refused: 2, failed: 3 };
export const STARTS = { none: 0, 'at-once': 1, press: 2, word: 3 };
const OUTCOME_NAMES = namesOf(OUTCOMES);
const START_NAMES = namesOf(STARTS);

export const MIN_LIFETIME_MS = 1000;
export const MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CARD_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

const ID = 16;
const CODE = 32;
const CARD_KEYS = [
  ['x25519', 32],
  ['mlkem', 1184],
  ['ed25519', 32],
  ['mldsa', 1952],
];
const ROTATE_SIGNATURES = [
  ['ed25519', 64],
  ['mldsa', 3309],
];
const NAME = /^[a-z0-9-]{1,32}$/;
// What an email address or a principal:// name needs, and no more: the label is
// printed in front of a notice, so it must not hold a space, a line break or a
// bracket. 320 is the longest email address.
const ACCOUNT = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~.@:]{1,320}$/;

const format = (message) => refusal('HEYFLEET_FORMAT', message);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// ------------------------------------------------------------ shared checks

function checkLength(value, length, name) {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw format(`${name} must be ${length} bytes`);
  }
  return value;
}

function checkAddress(value, parts, name) {
  const pieces = value.split('/');
  if (pieces.length !== parts || !pieces.every((piece) => NAME.test(piece))) {
    throw format(`${name} must be ${parts} part(s) of [a-z0-9-]{1,32}`);
  }
}

// Whether value can be the account label of a letter or card.
export const isAccountLabel = (value) => typeof value === 'string' && ACCOUNT.test(value);

function checkAccount(value) {
  if (!isAccountLabel(value)) throw format('account must be an email address or a principal:// name of 1 to 320 characters');
}

// A chat name, or '' for none.
function checkChat(value, name) {
  if (value !== '' && !NAME.test(value)) throw format(`${name} must be empty or [a-z0-9-]{1,32}`);
}

// A full address: person/machine/harness/bot, optionally /chat.
function checkReplyTo(value, name) {
  const pieces = value.split('/');
  if ((pieces.length !== 4 && pieces.length !== 5) || !pieces.every((piece) => NAME.test(piece))) {
    throw format(`${name} must be 4 or 5 parts of [a-z0-9-]{1,32}`);
  }
}

function checkLifetime(kind, created, expires) {
  const lifetime = expires - created;
  const max = kind === 'card' ? MAX_CARD_LIFETIME_MS : MAX_LIFETIME_MS;
  if (lifetime < MIN_LIFETIME_MS || lifetime > max) {
    throw refusal('HEYFLEET_LIFETIME', `${kind} lifetime must be ${MIN_LIFETIME_MS} to ${max} ms`);
  }
}

// The start time is 0 exactly when no start is recorded.
function checkStart(start, startAt) {
  if ((start === 'none') !== (startAt === 0)) throw format('startAt must be 0 exactly when start is none');
}

// Field 4 is 16 zero bytes exactly when the kind is card.
function checkRecipient(kind, to) {
  const zero = to.every((byte) => byte === 0);
  if (kind === 'card' && !zero) throw format('a card is sent to 16 zero bytes');
  if (kind !== 'card' && zero) throw format(`a ${kind} needs a receiver`);
}

// The new card inside a rotate must be a card of the same identity.
function checkRotatedCard(cardBytes, from) {
  let card;
  try {
    card = decode(cardBytes, 'card');
  } catch {
    throw format('rotate must carry a valid card');
  }
  if (!Buffer.from(card.from).equals(Buffer.from(from))) {
    throw format('rotate must carry a card of the same identity');
  }
}

// ----------------------------------------------------------------- encoding

function u8(n) {
  return Buffer.from([n]);
}

function u64(n, name) {
  if (!Number.isSafeInteger(n) || n < 0) throw format(`${name} must be a non-negative safe integer`);
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(n));
  return out;
}

function bytes(value) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

function fixed(value, length, name) {
  return bytes(checkLength(value, length, name));
}

function oneOf(values, value, name) {
  if (typeof value !== 'string' || !Object.hasOwn(values, value)) throw format(`unknown ${name}`);
  return u8(values[value]);
}

function str(value, name) {
  if (typeof value !== 'string') throw format(`${name} must be a string`);
  if (!value.isWellFormed()) throw refusal('HEYFLEET_UTF8', `${name} has a lone surrogate`);
  return bytes(Buffer.from(value, 'utf8'));
}

// A text of a sender: clean, and at most 7,500 UTF-8 bytes (cleanText says so).
function cleanStr(value, name) {
  const out = str(value, name);
  let cleaned;
  try {
    cleaned = cleanText(value);
  } catch (error) {
    throw refusal('HEYFLEET_TEXT', `${name}: ${error.message}`);
  }
  if (cleaned !== value) throw refusal('HEYFLEET_TEXT', `${name} is not clean text`);
  return out;
}

function encodePayload(message) {
  const p = message.payload;
  if (p === null || typeof p !== 'object') throw format('payload must be an object');
  switch (message.kind) {
    case 'card': {
      const address = str(p.address, 'address');
      checkAddress(p.address, 3, 'address');
      return [address, ...CARD_KEYS.map(([k, n]) => fixed(p[k], n, k))];
    }
    case 'hello':
    case 'accept':
      return [
        fixed(p.request, ID, 'request'),
        fixed(p.senderCode, CODE, 'senderCode'),
        fixed(p.receiverCode, CODE, 'receiverCode'),
      ];
    case 'rotate':
      if (!(p.card instanceof Uint8Array)) throw format('card must be bytes');
      checkRotatedCard(p.card, message.from);
      return [bytes(p.card), ...ROTATE_SIGNATURES.map(([k, n]) => fixed(p[k], n, k))];
    case 'notice': {
      const fromBot = str(p.fromBot, 'fromBot');
      const toBot = str(p.toBot, 'toBot');
      const toChat = str(p.toChat, 'toChat');
      const replyTo = str(p.replyTo, 'replyTo');
      checkAddress(p.fromBot, 1, 'fromBot');
      checkAddress(p.toBot, 1, 'toBot');
      checkChat(p.toChat, 'toChat');
      checkReplyTo(p.replyTo, 'replyTo');
      if (typeof p.wake !== 'boolean') throw format('wake must be true or false');
      if (p.job !== undefined && typeof p.job !== 'boolean') throw format('job must be true or false');
      if (p.job === true && p.wake !== true) throw format('a job expects something, so wake must be true');
      const body = str(p.body, 'body');
      if (cleanText(p.body) !== p.body) throw refusal('HEYFLEET_TEXT', 'body is not clean text');
      return [fromBot, toBot, toChat, replyTo, u8(p.job === true ? 2 : p.wake ? 1 : 0), body];
    }
    case 'read':
      return [fixed(p.notice, ID, 'notice')];
    case 'end': {
      const fields = [
        fixed(p.notice, ID, 'notice'),
        oneOf(OUTCOMES, p.outcome, 'outcome'),
        oneOf(STARTS, p.start, 'start'),
        u64(p.startAt, 'startAt'),
      ];
      checkStart(p.start, p.startAt);
      return [...fields, cleanStr(p.result, 'result')];
    }
  }
}

export function encodeSigned(message) {
  if (message === null || typeof message !== 'object') throw format('message must be an object');
  if (!Object.hasOwn(KINDS, message.kind)) throw format('unknown kind');
  const kind = KINDS[message.kind];
  const from = fixed(message.from, ID, 'from');
  const to = fixed(message.to, ID, 'to');
  checkRecipient(message.kind, message.to);
  const id = fixed(message.id, ID, 'id');
  const created = u64(message.created, 'created');
  const expires = u64(message.expires, 'expires');
  checkLifetime(message.kind, message.created, message.expires);
  const account = str(message.account, 'account');
  checkAccount(message.account);
  const payload = Buffer.concat(encodePayload(message));
  return Buffer.concat([str(MAGIC, 'magic'), u8(kind), from, to, id, created, expires, account, bytes(payload)]);
}

// ----------------------------------------------------------------- decoding

class Reader {
  constructor(data) {
    this.data = data;
    this.at = 0;
  }

  take(n) {
    if (this.at + n > this.data.length) throw format('message ends early');
    const out = this.data.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }

  u8() {
    return this.take(1)[0];
  }

  oneOf(names, name) {
    const value = names[this.u8()];
    if (value === undefined) throw format(`unknown ${name}`);
    return value;
  }

  u64(name) {
    const value = Buffer.from(this.take(8)).readBigUInt64BE();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw format(`${name} is out of range`);
    return Number(value);
  }

  length() {
    return Buffer.from(this.take(4)).readUInt32BE();
  }

  bytes() {
    return Buffer.from(this.take(this.length()));
  }

  // The length prefix is compared with the width before anything is copied.
  fixed(length, name) {
    if (this.length() !== length) throw format(`${name} must be ${length} bytes`);
    return Buffer.from(this.take(length));
  }

  // The bytes are read whole first, so a short message is a format refusal,
  // not a UTF-8 one.
  str(name) {
    const raw = this.bytes();
    try {
      return utf8.decode(raw);
    } catch {
      throw refusal('HEYFLEET_UTF8', `${name} is not valid UTF-8`);
    }
  }

  end() {
    if (this.at !== this.data.length) throw format('extra bytes after the last field');
  }
}

function decodePayload(kind, from, raw) {
  const r = new Reader(raw);
  let payload;
  switch (kind) {
    case 'card': {
      const address = r.str('address');
      checkAddress(address, 3, 'address');
      payload = { address };
      for (const [k, n] of CARD_KEYS) payload[k] = r.fixed(n, k);
      break;
    }
    case 'hello':
    case 'accept':
      payload = {
        request: r.fixed(ID, 'request'),
        senderCode: r.fixed(CODE, 'senderCode'),
        receiverCode: r.fixed(CODE, 'receiverCode'),
      };
      break;
    case 'rotate': {
      payload = { card: r.bytes() };
      for (const [k, n] of ROTATE_SIGNATURES) payload[k] = r.fixed(n, k);
      r.end();
      checkRotatedCard(payload.card, from);
      return payload;
    }
    case 'notice': {
      const fromBot = r.str('fromBot');
      const toBot = r.str('toBot');
      const toChat = r.str('toChat');
      const replyTo = r.str('replyTo');
      const wake = r.u8();
      if (wake > 2) throw format('wake must be 0, 1 or 2');
      const body = r.str('body');
      checkAddress(fromBot, 1, 'fromBot');
      checkAddress(toBot, 1, 'toBot');
      checkChat(toChat, 'toChat');
      checkReplyTo(replyTo, 'replyTo');
      payload = { fromBot, toBot, toChat, replyTo, wake: wake !== 0, ...(wake === 2 ? { job: true } : {}), body };
      break;
    }
    case 'read':
      payload = { notice: r.fixed(ID, 'notice') };
      break;
    case 'end':
      payload = {
        notice: r.fixed(ID, 'notice'),
        outcome: r.oneOf(OUTCOME_NAMES, 'outcome'),
        start: r.oneOf(START_NAMES, 'start'),
        startAt: r.u64('startAt'),
        result: r.str('result'),
      };
      checkStart(payload.start, payload.startAt);
      break;
  }
  r.end();
  return payload;
}

// Decodes the structure only. The text rule of a notice and of an end
// (isCleanText) is checked by the receiver after the signatures, as the spec
// orders it.
export function decodeSigned(data) {
  return decode(data);
}

// expectedKind, when given, refuses any other kind right after the kind byte,
// so a rotate nested in a rotate is not decoded any further.
function decode(data, expectedKind) {
  if (!(data instanceof Uint8Array)) throw new TypeError('data must be bytes');
  const r = new Reader(data);
  if (!MAGIC_BYTES.equals(r.fixed(MAGIC_BYTES.length, 'magic'))) throw format('not heyfleet/1');
  const kind = KIND_NAMES[r.u8()];
  if (kind === undefined) throw format('unknown kind');
  if (expectedKind !== undefined && kind !== expectedKind) throw format(`expected a ${expectedKind}`);
  const from = r.fixed(ID, 'from');
  const to = r.fixed(ID, 'to');
  checkRecipient(kind, to);
  const id = r.fixed(ID, 'id');
  const created = r.u64('created');
  const expires = r.u64('expires');
  const account = r.str('account');
  checkAccount(account);
  const raw = r.bytes();
  r.end();
  const payload = decodePayload(kind, from, raw);
  checkLifetime(kind, created, expires);
  return { kind, from, to, id, created, expires, account, payload };
}
