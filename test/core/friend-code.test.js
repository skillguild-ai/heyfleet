// Tests for issue #6, task 6.4 (friend code): SHA-256 over identity id ‖
// X25519 ‖ ML-KEM-768 ‖ Ed25519 ‖ ML-DSA-65 public keys, in RFC 4648 base32,
// uppercase, no padding, unused bits zero: 52 characters (design.md "Friend
// code"; identity-and-friends spec "Friend code", scenario "Known answer").
// The known answers below were computed by build-encoding-fixtures.js and
// again by Python's hashlib and base64.b32encode in
// check-encoding-fixtures.py, never by core/.
// "6.4 (7)" is criterion 7 of the test-author brief.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeBase32, friendCodeRaw, friendCode } from '../../core/friend-code.js';

const doc = JSON.parse(
  readFileSync(new URL('./fixtures/encoding-fixtures.json', import.meta.url), 'utf8'),
);

const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const hex = (b) => Buffer.from(b).toString('hex');
const keys = (who) => ({
  id: unhex(who.id),
  x25519: unhex(who.public.x25519),
  mlkem: unhex(who.public.mlkem),
  ed25519: unhex(who.public.ed25519),
  mldsa: unhex(who.public.mldsa),
});

// Known answers, as literals.
const CODE = 'E5DDXOBNTTM3DYL3KZC7P3UASBFEVJF5HU6XBSIRG4FYYGHKKA2Q';
const CODE_NEW_KEYS = 'M23OKQE6QF4WXWDKEMICTKEIXT7KEF7MUELSROZRPFSUN2UA423A';

test('6.4 (7) friendCode(fixture identity) is the known 52-character answer', () => {
  const code = friendCode(keys(doc.identity));
  assert.equal(code, CODE);
  assert.equal(code.length, 52);
  assert.match(code, /^[A-Z2-7]{52}$/);
});

test('6.4 (7) friendCodeRaw(fixture identity) is the 32-byte SHA-256', () => {
  const raw = friendCodeRaw(keys(doc.identity));
  assert.equal(raw.length, 32);
  assert.equal(hex(raw), '27463bb82d9cd9b1e17b5645f7ee80904a4aa4bd3d3d70c911370b8c18ea5035');
});

test('6.4 (7) new keys under the same identity id give another known code', () => {
  assert.equal(friendCode(keys(doc.newKeys)), CODE_NEW_KEYS);
  assert.equal(hex(friendCodeRaw(keys(doc.newKeys))), doc.newKeys.friendCodeRaw);
});

test('6.4 (7) the hello fixture\'s sender code is the fixture identity\'s raw code', () => {
  assert.equal(hex(friendCodeRaw(keys(doc.identity))), doc.messages.hello.input.payload.senderCode);
});

test('6.4 (7) the code depends on the identity id and on the key order', () => {
  const k = keys(doc.identity);
  const otherId = { ...k, id: unhex(doc.peer.id) };
  assert.notEqual(friendCode(otherId), CODE);
  assert.equal(friendCode(otherId).length, 52);
  // X25519 and Ed25519 are both 32 bytes: swapping them must change the code
  const swapped = { ...k, x25519: k.ed25519, ed25519: k.x25519 };
  assert.notEqual(friendCode(swapped), CODE);
});

test('6.4 (7) encodeBase32 matches the RFC 4648 §10 vectors, without padding', () => {
  const vectors = [
    ['', ''],
    ['f', 'MY'],
    ['fo', 'MZXQ'],
    ['foo', 'MZXW6'],
    ['foob', 'MZXW6YQ'],
    ['fooba', 'MZXW6YTB'],
    ['foobar', 'MZXW6YTBOI'],
  ];
  for (const [input, want] of vectors) {
    assert.equal(encodeBase32(new Uint8Array(Buffer.from(input, 'latin1'))), want, JSON.stringify(input));
  }
});

test('6.4 (7) encodeBase32 leaves unused bits zero and uses the full alphabet', () => {
  // 0xFF = 11111 111(00): the last character is 11100 = 28 = '4', not '7'
  assert.equal(encodeBase32(Uint8Array.of(0xff)), '74');
  // 16 bits: 11111 11111 11111 1(0000) -> '777Q'
  assert.equal(encodeBase32(Uint8Array.of(0xff, 0xff)), '777Q');
  // 32 bytes of 0xFF: 51 full characters, then 1(0000) = 'Q'
  assert.equal(encodeBase32(new Uint8Array(32).fill(0xff)), '7'.repeat(51) + 'Q');
  assert.equal(encodeBase32(new Uint8Array(32)), 'A'.repeat(52));
  // 00000 00001 00010 ... : 0x00 0x44 0x32 0x14 0xc7 -> ABCDEFGH
  assert.equal(encodeBase32(Uint8Array.of(0x00, 0x44, 0x32, 0x14, 0xc7)), 'ABCDEFGH');
  // 11010 11011 11100 11101 11110 11111 11(000) : 0xd6 0xf9 0xdf 0x7f -> '234567Y'
  assert.equal(encodeBase32(Uint8Array.of(0xd6, 0xf9, 0xdf, 0x7f)), '234567Y');
  // the same with 0xFF after: 40 bits, no unused bits, ends 11111 11111 -> '77'
  assert.equal(encodeBase32(Uint8Array.of(0xd6, 0xf9, 0xdf, 0x7f, 0xff)), '23456777');
});
