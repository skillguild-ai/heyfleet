// Tests for issue #6, task 6.3: Ed25519 (pure) and ML-DSA-65 with context
// "agent-msg/1", both over the same signed bytes; each failure alone refuses.
// Requirement: design.md "Wire format v1" (Signatures) and secure-messages
// spec "Every message is signed twice". Keys come from the fixture identity
// in test/core/fixtures/encoding-fixtures.json; independent signatures and
// checks are made with node:crypto directly, never with core/.
// "6.3 (6)" is criterion 6 of the test-author brief.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { signBoth, verifyBoth } from '../../core/signature.js';

const doc = JSON.parse(
  readFileSync(new URL('./fixtures/encoding-fixtures.json', import.meta.url), 'utf8'),
);

const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const hex = (b) => Buffer.from(b).toString('hex');
const CONTEXT = Buffer.from('agent-msg/1');

const me = doc.identity;
const other = doc.newKeys;
const seeds = (who) => ({ ed25519: unhex(who.seeds.ed25519), mldsa: unhex(who.seeds.mldsa) });
const pubs = (who) => ({ ed25519: unhex(who.public.ed25519), mldsa: unhex(who.public.mldsa) });

const SIGNED = unhex(doc.messages.notice.hex);
const flip = (b, i = 0) => {
  const c = new Uint8Array(b);
  c[i] ^= 0x01;
  return c;
};

const edPub = (who) =>
  crypto.createPublicKey({ key: Buffer.from(who.public.ed25519, 'hex'), format: 'raw-public', asymmetricKeyType: 'ed25519' });
const mldsaPub = (who) =>
  crypto.createPublicKey({ key: Buffer.from(who.public.mldsa, 'hex'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' });
const edPriv = (who) =>
  crypto.createPrivateKey({ key: Buffer.from(who.seeds.ed25519, 'hex'), format: 'raw-private', asymmetricKeyType: 'ed25519' });
const mldsaPriv = (who) =>
  crypto.createPrivateKey({ key: Buffer.from(who.seeds.mldsa, 'hex'), format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65' });

test('6.3 (6) signBoth gives a 64-byte Ed25519 and a 3309-byte ML-DSA-65 signature', () => {
  const sig = signBoth(SIGNED, seeds(me));
  assert.equal(sig.ed25519.length, 64);
  assert.equal(sig.mldsa.length, 3309);
});

test('6.3 (6) the Ed25519 signature is pure Ed25519 over the signed bytes (node:crypto verify)', () => {
  const sig = signBoth(SIGNED, seeds(me));
  assert.equal(crypto.verify(null, SIGNED, edPub(me), sig.ed25519), true);
  // Ed25519 is deterministic: the same bytes node:crypto signs with the same seed
  assert.equal(hex(sig.ed25519), hex(crypto.sign(null, SIGNED, edPriv(me))));
});

test('6.3 (6) the ML-DSA-65 signature uses the context agent-msg/1 (node:crypto verify)', () => {
  const sig = signBoth(SIGNED, seeds(me));
  assert.equal(crypto.verify(null, SIGNED, { key: mldsaPub(me), context: CONTEXT }, sig.mldsa), true);
  assert.equal(crypto.verify(null, SIGNED, mldsaPub(me), sig.mldsa), false, 'no context');
  assert.equal(
    crypto.verify(null, SIGNED, { key: mldsaPub(me), context: Buffer.from('agent-msg/2') }, sig.mldsa),
    false,
    'another context',
  );
});

test('6.3 (6) both signatures cover the same bytes: neither verifies over other bytes', () => {
  const sig = signBoth(SIGNED, seeds(me));
  const other = unhex(doc.messages.hello.hex);
  assert.equal(crypto.verify(null, other, edPub(me), sig.ed25519), false);
  assert.equal(crypto.verify(null, other, { key: mldsaPub(me), context: CONTEXT }, sig.mldsa), false);
});

test('6.3 (6) verifyBoth is true when both signatures are good', () => {
  const sig = signBoth(SIGNED, seeds(me));
  assert.equal(verifyBoth(SIGNED, sig, pubs(me)), true);
});

test('6.3 (6) verifyBoth is true for signatures made independently with node:crypto', () => {
  const sig = {
    ed25519: crypto.sign(null, SIGNED, edPriv(me)),
    mldsa: crypto.sign(null, SIGNED, { key: mldsaPriv(me), context: CONTEXT }),
  };
  assert.equal(verifyBoth(SIGNED, sig, pubs(me)), true);
});

test('6.3 (6) verifyBoth is false when only the Ed25519 signature is bad', () => {
  const sig = signBoth(SIGNED, seeds(me));
  for (const i of [0, 31, 63]) {
    const bad = { ed25519: flip(sig.ed25519, i), mldsa: sig.mldsa };
    // the ML-DSA one alone still verifies, so the false comes from Ed25519
    assert.equal(crypto.verify(null, SIGNED, { key: mldsaPub(me), context: CONTEXT }, bad.mldsa), true);
    assert.equal(verifyBoth(SIGNED, bad, pubs(me)), false, `byte ${i}`);
  }
});

test('6.3 (6) verifyBoth is false when only the ML-DSA-65 signature is bad', () => {
  const sig = signBoth(SIGNED, seeds(me));
  for (const i of [0, 1654, 3308]) {
    const bad = { ed25519: sig.ed25519, mldsa: flip(sig.mldsa, i) };
    // the Ed25519 one alone still verifies, so the false comes from ML-DSA
    assert.equal(crypto.verify(null, SIGNED, edPub(me), bad.ed25519), true);
    assert.equal(verifyBoth(SIGNED, bad, pubs(me)), false, `byte ${i}`);
  }
});

test('6.3 (6) verifyBoth is false when the ML-DSA signature has no context or another one', () => {
  const ed25519 = crypto.sign(null, SIGNED, edPriv(me));
  const noCtx = { ed25519, mldsa: crypto.sign(null, SIGNED, mldsaPriv(me)) };
  const otherCtx = { ed25519, mldsa: crypto.sign(null, SIGNED, { key: mldsaPriv(me), context: Buffer.from('agent-msg/2') }) };
  assert.equal(verifyBoth(SIGNED, noCtx, pubs(me)), false);
  assert.equal(verifyBoth(SIGNED, otherCtx, pubs(me)), false);
});

test('6.3 (6) verifyBoth is false when an Ed25519 signature of other bytes is paired with a good ML-DSA one', () => {
  const sig = signBoth(SIGNED, seeds(me));
  const otherSig = signBoth(unhex(doc.messages.hello.hex), seeds(me));
  assert.equal(verifyBoth(SIGNED, { ed25519: otherSig.ed25519, mldsa: sig.mldsa }, pubs(me)), false);
  assert.equal(verifyBoth(SIGNED, { ed25519: sig.ed25519, mldsa: otherSig.mldsa }, pubs(me)), false);
});

test('6.3 (6) verifyBoth is false when the signed bytes differ by one byte', () => {
  const sig = signBoth(SIGNED, seeds(me));
  for (const i of [0, 15, 80, SIGNED.length - 1]) {
    assert.equal(verifyBoth(flip(SIGNED, i), sig, pubs(me)), false, `byte ${i}`);
  }
  assert.equal(verifyBoth(SIGNED.subarray(0, SIGNED.length - 1), sig, pubs(me)), false, 'one byte shorter');
});

test('6.3 (6) verifyBoth is false for another identity\'s public keys', () => {
  const sig = signBoth(SIGNED, seeds(me));
  assert.equal(verifyBoth(SIGNED, sig, pubs(other)), false, 'both keys another identity\'s');
  assert.equal(verifyBoth(SIGNED, sig, { ed25519: pubs(me).ed25519, mldsa: pubs(other).mldsa }), false, 'ML-DSA key another\'s');
  assert.equal(verifyBoth(SIGNED, sig, { ed25519: pubs(other).ed25519, mldsa: pubs(me).mldsa }), false, 'Ed25519 key another\'s');
});

test('6.3 (6) the other key set signs and verifies on its own (contrast)', () => {
  const sig = signBoth(SIGNED, seeds(other));
  assert.equal(verifyBoth(SIGNED, sig, pubs(other)), true);
  assert.equal(verifyBoth(SIGNED, sig, pubs(me)), false);
});

test('6.3 (6) verifyBoth returns false, never throws, for all-zero signatures of the right length', () => {
  const zero = { ed25519: new Uint8Array(64), mldsa: new Uint8Array(3309) };
  assert.equal(verifyBoth(SIGNED, zero, pubs(me)), false);
});
