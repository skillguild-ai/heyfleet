// Tests for issue #5.2, sealing with X-Wing and AES-256-GCM.
// Wire layout and associated data come from design.md "Wire format v1":
//   data = X-Wing ciphertext (1120) ‖ nonce (12) ‖ AES-256-GCM ciphertext ‖ tag (16)
//   AD   = str "agent-msg/1" ‖ str v ‖ str k ‖ str to, in that fixed order
//   str  = 4-byte big-endian length, then the UTF-8 bytes
// Keys are the draft's Appendix C vectors (test/core/fixtures/xwing-vectors.json).
// The layout test opens sealed data with node:crypto alone, not with the code
// under test, so it pins the exact bytes, not just the round trip.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { seal, open } from '../../core/seal.js';

const { vectors } = JSON.parse(
  readFileSync(new URL('./fixtures/xwing-vectors.json', import.meta.url), 'utf8'),
);

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const utf8 = (s) => new Uint8Array(Buffer.from(s, 'utf8'));

// Receiver: vector 1. Another identity: vector 2.
const receiver = { seed: unhex(vectors[0].seed), publicKey: unhex(vectors[0].pk) };
const stranger = { seed: unhex(vectors[1].seed), publicKey: unhex(vectors[1].pk) };

const attrs = { v: '1', k: 'notice', to: 'abcdefghijklmnopqrstuvwxyz' };
const OVERHEAD = 1120 + 12 + 16;

// ---- Reference pieces, built from the draft and the table, not from the code ----

const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const XWING_LABEL = Buffer.from('5c2e2f2f5e5c', 'hex');

// draft §5.2 and §5.5, with node:crypto
function referenceDecapsulate(ct, seed) {
  const expanded = crypto.createHash('shake256', { outputLength: 96 }).update(seed).digest();
  const skM = crypto.createPrivateKey({
    key: expanded.subarray(0, 64),
    format: 'raw-seed',
    asymmetricKeyType: 'ml-kem-768',
  });
  const skX = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8, expanded.subarray(64, 96)]),
    format: 'der',
    type: 'pkcs8',
  });
  const pkX = crypto.createPublicKey(skX).export({ format: 'der', type: 'spki' }).subarray(12);
  const ctX = Buffer.from(ct.subarray(1088, 1120));
  const ssM = crypto.decapsulate(skM, Buffer.from(ct.subarray(0, 1088)));
  const ssX = crypto.diffieHellman({
    privateKey: skX,
    publicKey: crypto.createPublicKey({
      key: Buffer.concat([X25519_SPKI, ctX]),
      format: 'der',
      type: 'spki',
    }),
  });
  return crypto
    .createHash('sha3-256')
    .update(Buffer.concat([ssM, ssX, ctX, pkX, XWING_LABEL]))
    .digest();
}

function str(s) {
  const b = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

function referenceOpen(seed, a, data) {
  const key = referenceDecapsulate(data.subarray(0, 1120), seed);
  const nonce = data.subarray(1120, 1132);
  const body = data.subarray(1132, data.length - 16);
  const tag = data.subarray(data.length - 16);
  const ad = Buffer.concat([str('agent-msg/1'), str(a.v), str(a.k), str(a.to)]);
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  d.setAAD(ad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]);
}

function flipped(data, index) {
  const copy = new Uint8Array(data);
  copy[index] ^= 0x01;
  return copy;
}

// ---- Round trip and size ----

test('5.2 seal then open with the receiver seed gives the plaintext back', () => {
  const plaintext = utf8('I checked it, all done. ✓ — kb');
  const data = seal(receiver.publicKey, attrs, plaintext);
  assert.equal(data.length, OVERHEAD + plaintext.length);
  assert.equal(hex(open(receiver.seed, attrs, data)), hex(plaintext));
});

test('5.2 sealed size is 1120 + 12 + plaintext length + 16, for several lengths', () => {
  for (const n of [1, 15, 16, 17, 4600]) {
    const data = seal(receiver.publicKey, attrs, crypto.randomBytes(n));
    assert.equal(data.length, OVERHEAD + n, `plaintext of ${n} bytes`);
  }
});

test('5.2 an empty plaintext seals to 1148 bytes and opens to an empty plaintext', () => {
  const data = seal(receiver.publicKey, attrs, new Uint8Array(0));
  assert.equal(data.length, OVERHEAD);
  const out = open(receiver.seed, attrs, data);
  assert.ok(out instanceof Uint8Array);
  assert.equal(out.length, 0);
});

test('5.2 two seals of the same plaintext differ in X-Wing ciphertext, nonce and body', () => {
  const plaintext = utf8('same words twice');
  const a = seal(receiver.publicKey, attrs, plaintext);
  const b = seal(receiver.publicKey, attrs, plaintext);
  assert.equal(a.length, OVERHEAD + plaintext.length);
  assert.equal(b.length, OVERHEAD + plaintext.length);
  assert.notEqual(hex(a.subarray(0, 1120)), hex(b.subarray(0, 1120)));
  assert.notEqual(hex(a.subarray(1120, 1132)), hex(b.subarray(1120, 1132)));
  assert.notEqual(hex(a.subarray(1132)), hex(b.subarray(1132)));
});

// ---- Wire layout, checked by an independent opener ----

test('5.2 wire layout: X-Wing ct ‖ nonce ‖ AES-256-GCM body ‖ tag, with the fixed-order AD', () => {
  const plaintext = utf8('notice body for the layout check');
  const data = seal(receiver.publicKey, attrs, plaintext);
  assert.equal(data.length, OVERHEAD + plaintext.length);
  assert.equal(hex(referenceOpen(receiver.seed, attrs, Buffer.from(data))), hex(plaintext));
});

test('5.2 wire layout: AD lengths count UTF-8 bytes, not characters', () => {
  const a = { v: '1', k: 'nötice', to: 'zé✓' };
  const plaintext = utf8('non-ASCII attribute values');
  const data = seal(receiver.publicKey, a, plaintext);
  assert.equal(data.length, OVERHEAD + plaintext.length);
  assert.equal(hex(referenceOpen(receiver.seed, a, Buffer.from(data))), hex(plaintext));
});

test('5.2 wire layout: the AD for a known attribute set is exactly these bytes', () => {
  // Hand-written from the table: str "agent-msg/1", str "1", str "notice", str to.
  const ad =
    '0000000b' + '6167656e742d6d73672f31' +
    '00000001' + '31' +
    '00000006' + '6e6f74696365' +
    '0000001a' + Buffer.from('abcdefghijklmnopqrstuvwxyz').toString('hex');
  const plaintext = utf8('pinned AD');
  const data = Buffer.from(seal(receiver.publicKey, attrs, plaintext));
  assert.equal(data.length, OVERHEAD + plaintext.length);
  const key = referenceDecapsulate(data.subarray(0, 1120), receiver.seed);
  const d = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(1120, 1132));
  d.setAAD(Buffer.from(ad, 'hex'));
  d.setAuthTag(data.subarray(data.length - 16));
  const out = Buffer.concat([d.update(data.subarray(1132, data.length - 16)), d.final()]);
  assert.equal(hex(out), hex(plaintext));
});

// ---- Attribute order and extra keys (spec scenario "Attribute order") ----

test('5.2 open works with the attributes object in another key order', () => {
  const plaintext = utf8('order does not matter');
  const data = seal(receiver.publicKey, { v: '1', k: 'notice', to: attrs.to }, plaintext);
  const reordered = { to: attrs.to, k: 'notice', v: '1' };
  assert.equal(hex(open(receiver.seed, reordered, data)), hex(plaintext));
  const other = { k: 'notice', to: attrs.to, v: '1' };
  assert.equal(hex(open(receiver.seed, other, data)), hex(plaintext));
});

test('5.2 keys other than v, k and to are ignored', () => {
  const plaintext = utf8('extra attributes');
  const data = seal(receiver.publicKey, { ...attrs, extra: 'x', more: 'y' }, plaintext);
  assert.equal(hex(open(receiver.seed, attrs, data)), hex(plaintext));
  assert.equal(hex(open(receiver.seed, { ...attrs, other: 'z' }, data)), hex(plaintext));
});

// ---- Failures (spec scenarios "Another identity's keys" and "One changed byte") ----

function sealedSample() {
  const plaintext = utf8('a body long enough to have a middle byte');
  const data = seal(receiver.publicKey, attrs, plaintext);
  // Guard: the sample must be a real sealed message, so a throw below means
  // open refused it, not that seal gave nothing.
  assert.equal(data.length, OVERHEAD + plaintext.length);
  assert.equal(hex(open(receiver.seed, attrs, data)), hex(plaintext));
  return data;
}

test('5.2 open fails with another identity\'s seed', () => {
  const data = sealedSample();
  assert.throws(() => open(stranger.seed, attrs, data));
});

test('5.2 open fails when a byte of the ML-KEM part of the X-Wing ciphertext changes', () => {
  const data = sealedSample();
  assert.throws(() => open(receiver.seed, attrs, flipped(data, 0)));
  assert.throws(() => open(receiver.seed, attrs, flipped(data, 1087)));
});

test('5.2 open fails when a byte of the X25519 part of the X-Wing ciphertext changes', () => {
  const data = sealedSample();
  assert.throws(() => open(receiver.seed, attrs, flipped(data, 1088)));
  assert.throws(() => open(receiver.seed, attrs, flipped(data, 1119)));
});

test('5.2 open fails when the X25519 part of the X-Wing ciphertext is all zeros (low-order point)', () => {
  // Positive case: a real sealed message opens.
  const plaintext = utf8('a notice whose X25519 part gets zeroed');
  const data = seal(receiver.publicKey, attrs, plaintext);
  assert.equal(data.length, OVERHEAD + plaintext.length);
  assert.equal(hex(open(receiver.seed, attrs, data)), hex(plaintext));

  // Bytes 1088..1119 (ct_X) set to zero, everything else unchanged.
  const zeroed = new Uint8Array(data);
  zeroed.fill(0, 1088, 1120);
  assert.throws(() => open(receiver.seed, attrs, zeroed));

  // The same zero ct_X, but with the body re-encrypted under the key that
  // draft §5.5 would compute for it (X25519 of the zero point is zero), so
  // the AES-GCM tag is valid. Only a refusal of the zero ct_X can stop it.
  const expanded = crypto.createHash('shake256', { outputLength: 96 }).update(receiver.seed).digest();
  const skM = crypto.createPrivateKey({
    key: expanded.subarray(0, 64),
    format: 'raw-seed',
    asymmetricKeyType: 'ml-kem-768',
  });
  const skX = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8, expanded.subarray(64, 96)]),
    format: 'der',
    type: 'pkcs8',
  });
  const pkX = crypto.createPublicKey(skX).export({ format: 'der', type: 'spki' }).subarray(12);
  const ctM = Buffer.from(data.subarray(0, 1088));
  const ssM = crypto.decapsulate(skM, ctM);
  const zero32 = Buffer.alloc(32);
  const key = crypto
    .createHash('sha3-256')
    .update(Buffer.concat([ssM, zero32, zero32, pkX, XWING_LABEL]))
    .digest();
  const nonce = Buffer.from(data.subarray(1120, 1132));
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.concat([str('agent-msg/1'), str(attrs.v), str(attrs.k), str(attrs.to)]));
  const body = Buffer.concat([c.update(plaintext), c.final()]);
  const forged = Buffer.concat([ctM, zero32, nonce, body, c.getAuthTag()]);
  assert.equal(forged.length, data.length);
  assert.throws(() => open(receiver.seed, attrs, forged));
});

test('5.2 open fails when a byte of the nonce changes', () => {
  const data = sealedSample();
  assert.throws(() => open(receiver.seed, attrs, flipped(data, 1120)));
  assert.throws(() => open(receiver.seed, attrs, flipped(data, 1131)));
});

test('5.2 open fails when a byte of the GCM body changes', () => {
  const data = sealedSample();
  assert.throws(() => open(receiver.seed, attrs, flipped(data, 1132)));
  assert.throws(() => open(receiver.seed, attrs, flipped(data, 1132 + 20)));
});

test('5.2 open fails when a byte of the tag changes', () => {
  const data = sealedSample();
  assert.throws(() => open(receiver.seed, attrs, flipped(data, data.length - 16)));
  assert.throws(() => open(receiver.seed, attrs, flipped(data, data.length - 1)));
});

test('5.2 open fails on truncated or extended data', () => {
  const data = sealedSample();
  assert.throws(() => open(receiver.seed, attrs, data.subarray(0, data.length - 1)));
  assert.throws(() => open(receiver.seed, attrs, new Uint8Array([...data, 0])));
});

test('5.2 open fails on data shorter than 1148 bytes', () => {
  const data = sealedSample();
  assert.throws(() => open(receiver.seed, attrs, data.subarray(0, OVERHEAD - 1)));
  assert.throws(() => open(receiver.seed, attrs, data.subarray(0, 1120)));
  assert.throws(() => open(receiver.seed, attrs, new Uint8Array(0)));
});

test('5.2 open fails when v, k or to differs from the sealed attributes', () => {
  const data = sealedSample();
  assert.throws(() => open(receiver.seed, { ...attrs, v: '2' }, data));
  assert.throws(() => open(receiver.seed, { ...attrs, k: 'hello' }, data));
  assert.throws(() => open(receiver.seed, { ...attrs, to: 'abcdefghijklmnopqrstuvwxyy' }, data));
});

test('5.2 open fails when attribute values are moved between fields', () => {
  // AD must keep the field boundaries: v="1",k="notice" is not v="1n",k="otice".
  const data = sealedSample();
  assert.throws(() => open(receiver.seed, { ...attrs, v: '1n', k: 'otice' }, data));
  assert.throws(() => open(receiver.seed, { v: attrs.to, k: attrs.k, to: attrs.v }, data));
});

// ---- Attribute validation ----

const badAttributeSets = [
  ['v missing', { k: 'notice', to: attrs.to }],
  ['k missing', { v: '1', to: attrs.to }],
  ['to missing', { v: '1', k: 'notice' }],
  ['v a number', { ...attrs, v: 1 }],
  ['k null', { ...attrs, k: null }],
  ['to undefined', { ...attrs, to: undefined }],
  ['to an object', { ...attrs, to: { toString: () => attrs.to } }],
  ['v a lone high surrogate', { ...attrs, v: '\ud800' }],
  ['k a lone low surrogate', { ...attrs, k: 'not\udc00ice' }],
  ['to ending in a lone high surrogate', { ...attrs, to: 'abc\ud83d' }],
];

test('5.2 seal throws when v, k or to is missing, not a string, or not well-formed Unicode', () => {
  const plaintext = utf8('x');
  // Contrast: the valid set seals.
  assert.equal(seal(receiver.publicKey, attrs, plaintext).length, OVERHEAD + 1);
  for (const [name, a] of badAttributeSets) {
    assert.throws(() => seal(receiver.publicKey, a, plaintext), name);
  }
});

test('5.2 open throws when v, k or to is missing, not a string, or not well-formed Unicode', () => {
  const data = sealedSample();
  for (const [name, a] of badAttributeSets) {
    assert.throws(() => open(receiver.seed, a, data), name);
  }
});

test('5.2 open refuses a lone surrogate even where lossy UTF-8 (U+FFFD) would match the sealed AD', () => {
  // A lone surrogate encoded loosely becomes U+FFFD (ef bf bd). Strict UTF-8
  // must refuse it rather than open data sealed with a real U+FFFD.
  const sealedWith = { ...attrs, to: 'abc�' };
  const plaintext = utf8('replacement character');
  const data = seal(receiver.publicKey, sealedWith, plaintext);
  assert.equal(hex(open(receiver.seed, sealedWith, data)), hex(plaintext));
  assert.throws(() => open(receiver.seed, { ...attrs, to: 'abc\ud800' }, data));
});

test('5.2 a well-formed surrogate pair in an attribute is accepted', () => {
  const a = { ...attrs, to: 'ab😀' };
  const plaintext = utf8('emoji ok');
  const data = seal(receiver.publicKey, a, plaintext);
  assert.equal(data.length, OVERHEAD + plaintext.length);
  assert.equal(hex(referenceOpen(receiver.seed, a, Buffer.from(data))), hex(plaintext));
  assert.equal(hex(open(receiver.seed, a, data)), hex(plaintext));
});
