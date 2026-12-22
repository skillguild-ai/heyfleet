// Tests for issue 145, point 5: a JWT signature segment that is not valid
// base64url (empty, trailing rubbish, padding, whitespace, standard base64
// `+`/`/`, or length % 4 === 1) is rejected as malformed BEFORE calling certs().
// Requirement: issue.md point 5; interface.md section 5.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { OUTCOMES, checkAccountProof } from '../../core/account-proof.js';

const KID = 'point5-key-1';
const LABEL = 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com';
const BYTES = Buffer.from('signed bytes for issue 145 point 5');
const AUD = `msg:${createHash('sha256').update(BYTES).digest('hex')}`;
const IAT = 1_797_000_000;
const EXP = IAT + 3600;
const NOW_MS = (IAT + 600) * 1000;

function rsaKey(kid) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { jwk, privateKey };
}

const KEY_A = rsaKey(KID);
const KEY_WRONG = rsaKey(KID);

const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

function makeParts({ kid = KID, key = KEY_A.privateKey } = {}) {
  const h = b64u({ alg: 'RS256', kid, typ: 'JWT' });
  const p = b64u({
    iss: 'https://accounts.google.com',
    aud: AUD,
    azp: '100000000000000000001',
    sub: '100000000000000000001',
    email: LABEL,
    email_verified: true,
    iat: IAT,
    exp: EXP,
  });
  const s = cryptoSign('sha256', Buffer.from(`${h}.${p}`), key).toString('base64url');
  return { h, p, s };
}

describe('point 5: non-base64url JWT signature segment is malformed before certs()', () => {
  const { h, p, s } = makeParts();
  // A length-mod-4 === 1 prefix of the valid signature (RS256 2048-bit sig is 342 chars; 341 % 4 === 1).
  const lenMod1 = s.slice(0, s.length - ((s.length - 1) % 4));
  assert.equal(lenMod1.length % 4, 1, 'set-up: lenMod1 has length % 4 === 1');

  const badSigs = [
    ['empty signature segment', ''],
    ['trailing exclamation rubbish after valid sig', `${s}!`],
    ['trailing multiple rubbish chars after valid sig', `${s}!!!`],
    ['padding = after valid sig', `${s}=`],
    ['padding == after valid sig', `${s}==`],
    ['trailing space after valid sig', `${s} `],
    ['trailing newline after valid sig', `${s}\n`],
    ['leading space before valid sig', ` ${s}`],
    ['embedded space inside sig', `${s.slice(0, 10)} ${s.slice(10)}`],
    ['standard base64 + char', `${s.slice(0, 10)}+${s.slice(11)}`],
    ['standard base64 / char', `${s.slice(0, 10)}/${s.slice(11)}`],
    ['single char (length % 4 === 1)', 'A'],
    ['5 chars (length % 4 === 1)', 'AAAAA'],
    ['valid sig truncated to length % 4 === 1', lenMod1],
  ];

  for (const [name, badSig] of badSigs) {
    test(`known kid: ${name} -> token did not match (malformed) without calling certs()`, async () => {
      let certsCalls = 0;
      const out = await checkAccountProof({
        token: `${h}.${p}.${badSig}`,
        signedBytes: BYTES,
        label: LABEL,
        certs: async () => {
          certsCalls += 1;
          return { keys: [KEY_A.jwk] };
        },
        now: () => NOW_MS,
      });
      assert.deepEqual(out, { outcome: OUTCOMES.MISMATCH, reason: 'malformed' });
      assert.equal(certsCalls, 0, 'certs() must not be called for malformed signature segment');
    });

    test(`unknown kid: ${name} -> malformed (not late/key-not-published) without calling certs()`, async () => {
      const unknown = makeParts({ kid: 'retired-unknown-kid' });
      let certsCalls = 0;
      const out = await checkAccountProof({
        token: `${unknown.h}.${unknown.p}.${badSig}`,
        signedBytes: BYTES,
        label: LABEL,
        certs: async () => {
          certsCalls += 1;
          return { keys: [KEY_A.jwk] };
        },
        now: () => NOW_MS,
      });
      assert.deepEqual(out, { outcome: OUTCOMES.MISMATCH, reason: 'malformed' });
      assert.equal(certsCalls, 0, 'certs() must not be called');
    });
  }

  test('Buffer token with trailing rubbish after valid signature is also malformed before certs()', async () => {
    let certsCalls = 0;
    const out = await checkAccountProof({
      token: Buffer.from(`${h}.${p}.${s}!`, 'utf8'),
      signedBytes: BYTES,
      label: LABEL,
      certs: async () => {
        certsCalls += 1;
        return { keys: [KEY_A.jwk] };
      },
      now: () => NOW_MS,
    });
    assert.deepEqual(out, { outcome: OUTCOMES.MISMATCH, reason: 'malformed' });
    assert.equal(certsCalls, 0);
  });

  test('contrast: valid base64url RS256 token calls certs() once and returns verified by Google', async () => {
    let certsCalls = 0;
    const out = await checkAccountProof({
      token: `${h}.${p}.${s}`,
      signedBytes: BYTES,
      label: LABEL,
      certs: async () => {
        certsCalls += 1;
        return { keys: [KEY_A.jwk] };
      },
      now: () => NOW_MS,
    });
    assert.deepEqual(out, { outcome: OUTCOMES.VERIFIED, reason: 'ok' });
    assert.equal(certsCalls, 1);
  });

  test('contrast: valid base64url signature with unknown kid calls certs() and returns late, not checked', async () => {
    const unknown = makeParts({ kid: 'retired-unknown-kid' });
    let certsCalls = 0;
    const out = await checkAccountProof({
      token: `${unknown.h}.${unknown.p}.${unknown.s}`,
      signedBytes: BYTES,
      label: LABEL,
      certs: async () => {
        certsCalls += 1;
        return { keys: [KEY_A.jwk] };
      },
      now: () => NOW_MS,
    });
    assert.deepEqual(out, { outcome: OUTCOMES.LATE, reason: 'key not published' });
    assert.equal(certsCalls, 1);
  });

  test('contrast: valid base64url signature signed by another key calls certs() and returns signature mismatch', async () => {
    const wrong = makeParts({ key: KEY_WRONG.privateKey });
    let certsCalls = 0;
    const out = await checkAccountProof({
      token: `${wrong.h}.${wrong.p}.${wrong.s}`,
      signedBytes: BYTES,
      label: LABEL,
      certs: async () => {
        certsCalls += 1;
        return { keys: [KEY_A.jwk] };
      },
      now: () => NOW_MS,
    });
    assert.deepEqual(out, { outcome: OUTCOMES.MISMATCH, reason: 'signature' });
    assert.equal(certsCalls, 1);
  });
});
