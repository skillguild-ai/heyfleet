// Tests for issue #5.1, X-Wing (draft-connolly-cfrg-xwing-kem-11).
// Expected values come from the draft's Appendix C, read into
// test/core/fixtures/xwing-vectors.json by test/core/fixtures/build-xwing-vectors.js.
// The combiner's component values (ssM, ssX, ctX, pkX) in that file were
// derived with node:crypto, not with the code under test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  deriveKeyPair,
  generateKeyPair,
  encapsulate,
  decapsulate,
  combiner,
} from '../../core/xwing.js';

const { vectors } = JSON.parse(
  readFileSync(new URL('./fixtures/xwing-vectors.json', import.meta.url), 'utf8'),
);

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const filled = (n, b = 7) => new Uint8Array(n).fill(b);

// 5.1: key generation from the draft's 32-byte seed
for (const [i, v] of vectors.entries()) {
  test(`5.1 deriveKeyPair(seed) gives the draft's public key, vector ${i + 1}`, () => {
    const kp = deriveKeyPair(unhex(v.seed));
    assert.equal(kp.publicKey.length, 1216);
    assert.equal(hex(kp.publicKey), v.pk);
    assert.equal(hex(kp.seed), v.seed);
  });
}

// 5.1: the draft's decapsulation vectors match exactly
for (const [i, v] of vectors.entries()) {
  test(`5.1 decapsulate(ct, seed) gives the draft's shared secret, vector ${i + 1}`, () => {
    const ss = decapsulate(unhex(v.ct), unhex(v.seed));
    assert.equal(ss.length, 32);
    assert.equal(hex(ss), v.ss);
  });
}

// 5.1: the combiner matches with the draft's component values
for (const [i, v] of vectors.entries()) {
  test(`5.1 combiner(ssM, ssX, ctX, pkX) gives the draft's shared secret, vector ${i + 1}`, () => {
    const ss = combiner(unhex(v.ssM), unhex(v.ssX), unhex(v.ctX), unhex(v.pkX));
    assert.equal(ss.length, 32);
    assert.equal(hex(ss), v.ss);
  });
}

test('5.1 combiner depends on argument order (ssM and ssX swapped gives another secret)', () => {
  const v = vectors[0];
  const right = combiner(unhex(v.ssM), unhex(v.ssX), unhex(v.ctX), unhex(v.pkX));
  const swapped = combiner(unhex(v.ssX), unhex(v.ssM), unhex(v.ctX), unhex(v.pkX));
  assert.equal(hex(right), v.ss);
  assert.equal(swapped.length, 32);
  assert.notEqual(hex(swapped), v.ss);
});

// 5.1: GenerateKeyPair = GenerateKeyPairDerand(random(32))
test('5.1 generateKeyPair gives a 32-byte seed whose derived public key is the one returned', () => {
  const kp = generateKeyPair();
  assert.equal(kp.seed.length, 32);
  assert.equal(kp.publicKey.length, 1216);
  assert.equal(hex(deriveKeyPair(kp.seed).publicKey), hex(kp.publicKey));
});

test('5.1 generateKeyPair gives a different seed and public key each call', () => {
  const a = generateKeyPair();
  const b = generateKeyPair();
  assert.equal(a.seed.length, 32);
  assert.equal(b.seed.length, 32);
  assert.notEqual(hex(a.seed), hex(b.seed));
  assert.notEqual(hex(a.publicKey), hex(b.publicKey));
});

// 5.1: a fresh encapsulation opens
test('5.1 a fresh encapsulation to a draft public key opens with the matching seed', () => {
  const v = vectors[0];
  const { sharedSecret, ciphertext } = encapsulate(unhex(v.pk));
  assert.equal(sharedSecret.length, 32);
  assert.equal(ciphertext.length, 1120);
  assert.equal(hex(decapsulate(ciphertext, unhex(v.seed))), hex(sharedSecret));
});

test('5.1 a fresh encapsulation to a generated key opens with its seed', () => {
  const kp = generateKeyPair();
  const { sharedSecret, ciphertext } = encapsulate(kp.publicKey);
  assert.equal(sharedSecret.length, 32);
  assert.equal(ciphertext.length, 1120);
  assert.equal(hex(decapsulate(ciphertext, kp.seed)), hex(sharedSecret));
});

test('5.1 a fresh encapsulation decapsulated with another seed gives a different secret', () => {
  const { sharedSecret, ciphertext } = encapsulate(unhex(vectors[0].pk));
  assert.equal(sharedSecret.length, 32);
  const other = decapsulate(ciphertext, unhex(vectors[1].seed));
  assert.equal(other.length, 32);
  assert.notEqual(hex(other), hex(sharedSecret));
});

test('5.1 two encapsulations to one key give different ciphertexts and secrets', () => {
  const pk = unhex(vectors[0].pk);
  const a = encapsulate(pk);
  const b = encapsulate(pk);
  assert.equal(a.ciphertext.length, 1120);
  assert.equal(b.ciphertext.length, 1120);
  assert.notEqual(hex(a.ciphertext.subarray(0, 1088)), hex(b.ciphertext.subarray(0, 1088)));
  assert.notEqual(hex(a.ciphertext.subarray(1088)), hex(b.ciphertext.subarray(1088)));
  assert.notEqual(hex(a.sharedSecret), hex(b.sharedSecret));
});

// Wrong-length inputs throw
test('5.1 deriveKeyPair throws on a seed that is not 32 bytes', () => {
  assert.throws(() => deriveKeyPair(filled(0)));
  assert.throws(() => deriveKeyPair(filled(31)));
  assert.throws(() => deriveKeyPair(filled(33)));
  assert.throws(() => deriveKeyPair(filled(64)));
});

test('5.1 encapsulate throws on a public key that is not 1216 bytes', () => {
  const pk = unhex(vectors[0].pk);
  assert.throws(() => encapsulate(pk.subarray(0, 1215)));
  assert.throws(() => encapsulate(new Uint8Array([...pk, 0])));
  assert.throws(() => encapsulate(pk.subarray(0, 1184)));
  assert.throws(() => encapsulate(filled(0)));
});

test('5.1 decapsulate throws on a ciphertext that is not 1120 bytes', () => {
  const v = vectors[0];
  const ct = unhex(v.ct);
  const seed = unhex(v.seed);
  assert.throws(() => decapsulate(ct.subarray(0, 1119), seed));
  assert.throws(() => decapsulate(new Uint8Array([...ct, 0]), seed));
  assert.throws(() => decapsulate(ct.subarray(0, 1088), seed));
  assert.throws(() => decapsulate(filled(0), seed));
});

test('5.1 decapsulate throws on a seed that is not 32 bytes', () => {
  const v = vectors[0];
  const ct = unhex(v.ct);
  const seed = unhex(v.seed);
  assert.throws(() => decapsulate(ct, seed.subarray(0, 31)));
  assert.throws(() => decapsulate(ct, new Uint8Array([...seed, 0])));
  assert.throws(() => decapsulate(ct, filled(64)));
});

test('5.1 combiner throws when any one input is not 32 bytes', () => {
  const v = vectors[0];
  const good = [unhex(v.ssM), unhex(v.ssX), unhex(v.ctX), unhex(v.pkX)];
  for (let i = 0; i < 4; i++) {
    for (const n of [0, 31, 33]) {
      const args = good.slice();
      args[i] = filled(n);
      assert.throws(() => combiner(...args), `argument ${i} of length ${n}`);
    }
  }
});
