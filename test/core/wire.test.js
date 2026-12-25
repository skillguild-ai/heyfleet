// Tests of the signed bytes of docs/design.md,
// "Wire format v1", for the seven kinds, with strict UTF-8 and lifetime bounds.
// Expected bytes come from test/core/fixtures/encoding-fixtures.json, built by
// build-encoding-fixtures.js from the docs/design.md table (not from core/) and
// re-assembled in Python by check-encoding-fixtures.py. Malformed variants are
// built field by field with the test-side assembler in wire-assemble.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeSigned, decodeSigned } from '../../core/wire.js';
import {
  u8, u32, u64, bytes, str, assemble, withField, withPayloadField, toMessage, toPlain,
  fields, payloadFields, F, OUTCOME, START,
} from './fixtures/wire-assemble.js';
import { isCleanText } from '../../core/clean-text.js';

const doc = JSON.parse(
  readFileSync(new URL('./fixtures/encoding-fixtures.json', import.meta.url), 'utf8'),
);
const fx = doc.messages;
const KINDS = ['card', 'hello', 'accept', 'rotate', 'notice', 'read', 'end'];
const FIXTURES = ['card', 'cardNewKeys', 'hello', 'accept', 'rotate', 'notice', 'noticeQuiet', 'read', 'end', 'endQuiet'];

const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const msg = (name) => toMessage(structuredClone(fx[name].input));
const filled = (n, b = 7) => new Uint8Array(n).fill(b);

const FORMAT = { code: 'HEYFLEET_FORMAT' };
const UTF8 = { code: 'HEYFLEET_UTF8' };
const LIFETIME = { code: 'HEYFLEET_LIFETIME' };
const TEXT = { code: 'HEYFLEET_TEXT' };
const tooLong = (n) => ({
  code: 'HEYFLEET_TEXT',
  message: `too long: ${n} bytes, and a text has at most 7,500 (about 7,500 English letters or 2,500 Chinese characters). Put it where both sides can open it and send the link.`,
});

const DAY = 86_400_000;
const CARD_MAX = 2_592_000_000; // 30 days
const OTHER_MAX = 604_800_000; // 7 days

// ---------------------------------------------------------------- fixtures

for (const name of FIXTURES) {
  test(`encodeSigned(${name} fixture) equals the fixture bytes`, () => {
    const out = encodeSigned(msg(name));
    assert.ok(out instanceof Uint8Array);
    assert.equal(hex(out), fx[name].hex);
  });

  test(`decodeSigned(${name} fixture bytes) gives back the fixture input`, () => {
    const m = decodeSigned(unhex(fx[name].hex));
    assert.deepEqual(toPlain(m), fx[name].input);
  });
}

test('the two notice fixtures decode wake as true and false', () => {
  assert.equal(decodeSigned(unhex(fx.notice.hex)).payload.wake, true);
  assert.equal(decodeSigned(unhex(fx.noticeQuiet.hex)).payload.wake, false);
});

test('decodeSigned accepts a plain Uint8Array and a Buffer alike', () => {
  const a = decodeSigned(new Uint8Array(Buffer.from(fx.hello.hex, 'hex')));
  const b = decodeSigned(Buffer.from(fx.hello.hex, 'hex'));
  assert.deepEqual(toPlain(a), fx.hello.input);
  assert.deepEqual(toPlain(b), fx.hello.input);
});

test('the rotate payload carries the new card\'s full signed bytes', () => {
  const m = decodeSigned(unhex(fx.rotate.hex));
  assert.equal(hex(m.payload.card), fx.cardNewKeys.hex);
  assert.deepEqual(toPlain(decodeSigned(m.payload.card)), fx.cardNewKeys.input);
});

// ------------------------------------------------------------- big-endian

test('u64 times and u32 lengths are big-endian (notice fixture, written out by hand)', () => {
  const m = msg('notice');
  assert.equal(m.created, 1797591600042); // 2026-12-18T11:00:00.042Z, above 2^32
  assert.ok(m.created > 2 ** 32);
  const out = Buffer.from(encodeSigned(m));
  // 1 magic: u32 length 10, then "heyfleet/1"
  assert.equal(out.subarray(0, 14).toString('hex'), '0000000a' + '686579666c6565742f31');
  // 2 kind: u8 5 (notice)
  assert.equal(out.subarray(14, 15).toString('hex'), '05');
  // 3 from: u32 length 16, then 00..0f
  assert.equal(out.subarray(15, 35).toString('hex'), '00000010' + '000102030405060708090a0b0c0d0e0f');
  // 6 created and 7 expires: u64 big-endian
  assert.equal(out.subarray(75, 83).toString('hex'), '000001a288cf0baa');
  assert.equal(out.subarray(83, 91).toString('hex'), '000001a2acdb8faa');
  // 8 account: u32 length 51
  assert.equal(out.subarray(91, 95).toString('hex'), '00000033');
});

test('decodeSigned reads u64 times big-endian', () => {
  const m = decodeSigned(unhex(fx.notice.hex));
  assert.equal(m.created, 1797591600042);
  assert.equal(m.expires, 1797591600042 + 7 * DAY);
});

// ---------------------------------------------------- decoder refusals

test('decodeSigned refuses a wrong magic', () => {
  const m = msg('notice');
  for (const magic of ['heyfleet/2', 'HEYFLEET/1', 'heyfleet/1 ', 'heyfleet/', '']) {
    assert.throws(() => decodeSigned(withField(m, 'magic', str(magic))), FORMAT, magic);
  }
});

test('decodeSigned refuses an unknown kind byte (0, 8, 255)', () => {
  const m = msg('notice');
  for (const k of [0, 8, 255]) {
    assert.throws(() => decodeSigned(withField(m, 'kind', u8(k))), FORMAT, `kind ${k}`);
  }
});

test('decodeSigned refuses a kind byte that does not match the payload', () => {
  // hello's kind byte over a notice payload
  assert.throws(() => decodeSigned(withField(msg('notice'), 'kind', u8(2))), FORMAT);
  // accept's kind byte over a card payload (its first field is 26 bytes, not 16)
  assert.throws(() => decodeSigned(withField(msg('card'), 'kind', u8(3))), FORMAT);
  // rotate's kind byte over a hello payload (16 bytes are not a card)
  assert.throws(() => decodeSigned(withField(msg('hello'), 'kind', u8(4))), FORMAT);
});

for (const name of FIXTURES) {
  test(`decodeSigned refuses every truncation of the ${name} fixture`, () => {
    const full = Buffer.from(fx[name].hex, 'hex');
    for (let n = 0; n < full.length; n++) {
      assert.throws(() => decodeSigned(full.subarray(0, n)), FORMAT, `cut at ${n} of ${full.length}`);
    }
  });

  test(`decodeSigned refuses trailing bytes after the ${name} payload`, () => {
    const full = Buffer.from(fx[name].hex, 'hex');
    assert.throws(() => decodeSigned(Buffer.concat([full, Buffer.from([0])])), FORMAT);
    assert.throws(() => decodeSigned(Buffer.concat([full, full])), FORMAT);
  });
}

test('decodeSigned refuses extra bytes inside the payload, after its last field', () => {
  for (const name of KINDS) {
    // the fixture's payload body plus one 0x00, under an honest length prefix
    const body = decodePayloadBody(Buffer.from(fx[name].hex, 'hex'));
    const longer = Buffer.concat([body, Buffer.from([0])]);
    assert.throws(() => decodeSigned(withField(msg(name), 'payload', bytes(longer))), FORMAT, name);
  }
});

// The payload body of a fixture: its last top-level field, without its prefix.
function decodePayloadBody(buf) {
  let off = 0;
  const skipBytes = () => { const n = buf.readUInt32BE(off); off += 4 + n; };
  skipBytes(); // magic
  off += 1; // kind
  skipBytes(); skipBytes(); skipBytes(); // from, to, id
  off += 16; // created, expires
  skipBytes(); // account
  const n = buf.readUInt32BE(off);
  return buf.subarray(off + 4, off + 4 + n);
}

test('decodeSigned refuses a length prefix that runs past the end', () => {
  const m = msg('notice');
  const acc = Buffer.from(m.account, 'utf8');
  assert.throws(() => decodeSigned(withField(m, 'account', Buffer.concat([u32(0xffffffff), acc]))), FORMAT);
  const body = decodePayloadBody(Buffer.from(fx.notice.hex, 'hex'));
  assert.throws(() => decodeSigned(withField(m, 'payload', bytes(body, body.length + 1))), FORMAT);
  assert.throws(() => decodeSigned(withField(m, 'from', bytes(m.from, 0x7fffffff))), FORMAT);
});

test('decodeSigned refuses an inner field that runs past the end of the payload', () => {
  const m = msg('notice');
  // body's length says 5 more bytes than it holds; the payload prefix is honest
  // (the body is inner field 5, after to chat and reply-to)
  const body = Buffer.from(m.payload.body, 'utf8');
  const raw = withPayloadField(m, 5, Buffer.concat([u32(body.length + 5), body]));
  assert.throws(() => decodeSigned(raw), FORMAT);
});

test('decodeSigned refuses from, to or id of the wrong length (15, 17)', () => {
  for (const name of ['hello', 'notice']) {
    const m = msg(name);
    for (const field of ['from', 'to', 'id']) {
      for (const n of [0, 15, 17]) {
        assert.throws(() => decodeSigned(withField(m, field, bytes(filled(n)))), FORMAT, `${name} ${field} ${n}`);
      }
    }
  }
});

test('decodeSigned refuses card keys of the wrong length (32, 1184, 32, 1952)', () => {
  const m = msg('card');
  const sizes = [[1, 32], [2, 1184], [3, 32], [4, 1952]];
  for (const [i, n] of sizes) {
    for (const len of [n - 1, n + 1]) {
      assert.throws(() => decodeSigned(withPayloadField(m, i, bytes(filled(len)))), FORMAT, `field ${i} ${len}`);
    }
  }
});

test('decodeSigned refuses hello and accept request (16) and codes (32) of the wrong length', () => {
  for (const name of ['hello', 'accept']) {
    const m = msg(name);
    for (const [i, n] of [[0, 16], [1, 32], [2, 32]]) {
      for (const len of [n - 1, n + 1]) {
        assert.throws(() => decodeSigned(withPayloadField(m, i, bytes(filled(len)))), FORMAT, `${name} ${i} ${len}`);
      }
    }
  }
});

test('decodeSigned refuses rotate signatures of the wrong length (64, 3309)', () => {
  const m = msg('rotate');
  for (const [i, n] of [[1, 64], [2, 3309]]) {
    for (const len of [n - 1, n + 1]) {
      assert.throws(() => decodeSigned(withPayloadField(m, i, bytes(filled(len)))), FORMAT, `${i} ${len}`);
    }
  }
});

test('decodeSigned refuses a wake byte other than 0 or 1', () => {
  const m = msg('notice');
  // wake is inner field 4, after to chat and reply-to
  for (const w of [2, 0x10, 255]) {
    assert.throws(() => decodeSigned(withPayloadField(m, 4, u8(w))), FORMAT, `wake ${w}`);
  }
  // 0 and 1 both decode
  assert.equal(decodeSigned(withPayloadField(m, 4, u8(0))).payload.wake, false);
  assert.equal(decodeSigned(withPayloadField(m, 4, u8(1))).payload.wake, true);
});

const BAD_UTF8 = {
  'lone 0xFF': [0xff],
  'overlong C0 AF': [0xc0, 0xaf],
  'overlong E0 80 AF': [0xe0, 0x80, 0xaf],
  'encoded surrogate ED A0 80': [0xed, 0xa0, 0x80],
  'truncated E6 A3': [0xe6, 0xa3],
  'lone continuation 0x80': [0x80],
  'above U+10FFFF F4 90 80 80': [0xf4, 0x90, 0x80, 0x80],
};
const wrapBad = (seq) => Buffer.concat([Buffer.from('ok-'), Buffer.from(seq), Buffer.from('-ok')]);

test('decodeSigned refuses invalid UTF-8 in the account label', () => {
  const m = msg('hello');
  for (const [what, seq] of Object.entries(BAD_UTF8)) {
    assert.throws(() => decodeSigned(withField(m, 'account', str(wrapBad(seq)))), UTF8, what);
  }
});

test('decodeSigned refuses invalid UTF-8 in the notice body, from bot and to bot', () => {
  const m = msg('notice');
  for (const [what, seq] of Object.entries(BAD_UTF8)) {
    for (const i of [0, 1, 5]) { // from bot, to bot, body
      assert.throws(() => decodeSigned(withPayloadField(m, i, str(wrapBad(seq)))), UTF8, `${what} in field ${i}`);
    }
  }
});

test('decodeSigned refuses invalid UTF-8 in the card address', () => {
  const m = msg('card');
  for (const [what, seq] of Object.entries(BAD_UTF8)) {
    assert.throws(() => decodeSigned(withPayloadField(m, 0, str(wrapBad(seq)))), UTF8, what);
  }
});

test('decodeSigned accepts valid multi-byte UTF-8 in the body (contrast)', () => {
  const m = msg('notice');
  m.payload.body = 'é 测试 😀';
  const out = decodeSigned(assemble(m));
  assert.equal(out.payload.body, 'é 测试 😀');
});

test('decodeSigned keeps a leading byte-order mark (EF BB BF) in a str field; it does not strip it', () => {
  // Strict UTF-8: the field decodes to exactly the code points its bytes hold.
  // A stripped mark would hide an unclean body from the receiver's re-clean.
  const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
  const m = msg('notice');
  const body = Buffer.concat([BOM, Buffer.from(m.payload.body, 'utf8')]);
  const inner = payloadFields('notice', m.payload);
  inner[5] = str(body); // the body
  const fs = fields(m);
  fs[F.payload] = bytes(Buffer.concat(inner));
  const raw = Buffer.concat(fs);
  assert.ok(raw.includes(Buffer.concat([BOM, Buffer.from(m.payload.body, 'utf8')])));
  const out = decodeSigned(raw);
  assert.equal(out.payload.body, '\uFEFF' + m.payload.body);
  assert.equal(isCleanText(out.payload.body), false);
  // a marked account label is not a label
  const marked = str(Buffer.concat([BOM, Buffer.from(m.account, 'utf8')]));
  assert.throws(() => decodeSigned(withField(m, 'account', marked)), FORMAT);
  // and a marked magic is not the magic
  assert.throws(
    () => decodeSigned(withField(m, 'magic', str(Buffer.concat([BOM, Buffer.from('heyfleet/1')])))),
    FORMAT,
  );
});

test('decodeSigned refuses a card whose to is not 16 zero bytes', () => {
  const m = msg('card');
  const one = new Uint8Array(16);
  one[15] = 1;
  assert.throws(() => decodeSigned(withField(m, 'to', bytes(one))), FORMAT);
  assert.throws(() => decodeSigned(withField(m, 'to', bytes(unhex(doc.peer.id)))), FORMAT);
});

test('decodeSigned refuses a rotate whose inner card does not decode as a card', () => {
  const m = msg('rotate');
  for (const [what, inner] of [
    ['a notice', unhex(fx.notice.hex)],
    ['a hello', unhex(fx.hello.hex)],
    ['four bytes', unhex('deadbeef')],
    ['nothing', new Uint8Array(0)],
    ['a card with a trailing byte', Buffer.concat([Buffer.from(fx.cardNewKeys.hex, 'hex'), Buffer.from([0])])],
    ['a truncated card', Buffer.from(fx.cardNewKeys.hex, 'hex').subarray(0, 100)],
  ]) {
    assert.throws(() => decodeSigned(withPayloadField(m, 0, bytes(inner))), FORMAT, what);
  }
});

test('decodeSigned refuses a rotate whose inner card names another identity id', () => {
  const m = msg('rotate');
  const other = msg('cardNewKeys');
  other.from = unhex(doc.peer.id);
  assert.throws(() => decodeSigned(withPayloadField(m, 0, bytes(assemble(other)))), FORMAT);
});

const BAD_ADDRESSES = [
  'Owner/mac-mini/claude-code',
  'owner/mac-mini',
  'owner/mac-mini/claude-code/kb',
  'owner//claude-code',
  '/mac-mini/claude-code',
  'owner/mac-mini/',
  `${'a'.repeat(33)}/mac-mini/claude-code`,
  'owner/mac mini/claude-code',
  'owner/mac_mini/claude-code',
  'owner/mäc/claude-code',
  'owner/mac.mini/claude-code',
  'owner/mac-mini/claude-code\n',
  '',
];
const BAD_BOTS = ['', 'KB', 'kb/x', 'k b', 'k_b', 'kb\n', 'kö', 'a'.repeat(33)];

test('decodeSigned refuses a bad card address prefix', () => {
  const m = msg('card');
  for (const a of BAD_ADDRESSES) {
    assert.throws(() => decodeSigned(withPayloadField(m, 0, str(a))), FORMAT, JSON.stringify(a));
  }
});

test('decodeSigned refuses a bad from bot or to bot name', () => {
  const m = msg('notice');
  for (const b of BAD_BOTS) {
    assert.throws(() => decodeSigned(withPayloadField(m, 0, str(b))), FORMAT, `from ${JSON.stringify(b)}`);
    assert.throws(() => decodeSigned(withPayloadField(m, 1, str(b))), FORMAT, `to ${JSON.stringify(b)}`);
  }
});

test('decodeSigned accepts names at the edge of [a-z0-9-]{1,32}', () => {
  const card = msg('card');
  const addr = `${'a'.repeat(32)}/${'0'.repeat(32)}/${'-'.repeat(32)}`;
  assert.equal(decodeSigned(withPayloadField(card, 0, str(addr))).payload.address, addr);
  assert.equal(decodeSigned(withPayloadField(card, 0, str('a/b/c'))).payload.address, 'a/b/c');
  const notice = msg('notice');
  const bot = 'z9-'.repeat(10) + 'ab'; // 32 characters
  assert.equal(decodeSigned(withPayloadField(notice, 0, str(bot))).payload.fromBot, bot);
  assert.equal(decodeSigned(withPayloadField(notice, 1, str('x'))).payload.toBot, 'x');
});

// --------------------------------------------------------------- lifetime

function lifetimeCases(kind) {
  const max = kind === 'card' ? CARD_MAX : OTHER_MAX;
  return {
    ok: [1000, 1001, max - 1, max],
    refused: [-1, 0, 1, 999, max + 1],
  };
}

const KIND_FIXTURE = { card: 'card', hello: 'hello', accept: 'accept', rotate: 'rotate', notice: 'notice', read: 'read', end: 'end' };

for (const kind of KINDS) {
  test(`encodeSigned ${kind}: lifetime at the bounds passes, one past refuses`, () => {
    const { ok, refused } = lifetimeCases(kind);
    for (const L of ok) {
      const m = msg(KIND_FIXTURE[kind]);
      m.expires = m.created + L;
      assert.equal(hex(encodeSigned(m)), hex(assemble(m)), `lifetime ${L}`);
    }
    for (const L of refused) {
      const m = msg(KIND_FIXTURE[kind]);
      m.expires = m.created + L;
      assert.throws(() => encodeSigned(m), LIFETIME, `lifetime ${L}`);
    }
  });

  test(`decodeSigned ${kind}: lifetime at the bounds passes, one past refuses`, () => {
    const { ok, refused } = lifetimeCases(kind);
    const m = msg(KIND_FIXTURE[kind]);
    for (const L of ok) {
      const out = decodeSigned(withField(m, 'expires', u64(m.created + L)));
      assert.equal(out.created, m.created);
      assert.equal(out.expires, m.created + L, `lifetime ${L}`);
    }
    for (const L of refused) {
      assert.throws(() => decodeSigned(withField(m, 'expires', u64(m.created + L))), LIFETIME, `lifetime ${L}`);
    }
  });
}

test('a card may live past 7 days; a notice may not', () => {
  const card = msg('card');
  card.expires = card.created + OTHER_MAX + 1;
  assert.equal(hex(encodeSigned(card)), hex(assemble(card)));
  const notice = msg('notice');
  notice.expires = notice.created + OTHER_MAX + 1;
  assert.throws(() => encodeSigned(notice), LIFETIME);
});

test('expires long before created is refused, both ways', () => {
  const m = msg('notice');
  m.expires = m.created - DAY;
  assert.throws(() => encodeSigned(m), LIFETIME);
  const raw = withField(msg('notice'), 'expires', u64(msg('notice').created - DAY));
  assert.throws(() => decodeSigned(raw), LIFETIME);
  // expires = 0 with a 2026 created
  assert.throws(() => decodeSigned(withField(msg('hello'), 'expires', u64(0))), LIFETIME);
});

// ------------------------------------------------------ encoder refusals

test('encodeSigned refuses from, to or id of the wrong length', () => {
  for (const name of ['hello', 'notice']) {
    for (const field of ['from', 'to', 'id']) {
      for (const n of [0, 15, 17]) {
        const m = msg(name);
        m[field] = filled(n);
        assert.throws(() => encodeSigned(m), FORMAT, `${name} ${field} ${n}`);
      }
    }
  }
});

test('encodeSigned refuses card keys of the wrong length', () => {
  for (const [k, n] of [['x25519', 32], ['mlkem', 1184], ['ed25519', 32], ['mldsa', 1952]]) {
    for (const len of [n - 1, n + 1]) {
      const m = msg('card');
      m.payload[k] = filled(len);
      assert.throws(() => encodeSigned(m), FORMAT, `${k} ${len}`);
    }
  }
});

test('encodeSigned refuses hello and accept request and codes of the wrong length', () => {
  for (const name of ['hello', 'accept']) {
    for (const [k, n] of [['request', 16], ['senderCode', 32], ['receiverCode', 32]]) {
      for (const len of [n - 1, n + 1]) {
        const m = msg(name);
        m.payload[k] = filled(len);
        assert.throws(() => encodeSigned(m), FORMAT, `${name} ${k} ${len}`);
      }
    }
  }
});

test('encodeSigned refuses rotate signatures of the wrong length', () => {
  for (const [k, n] of [['ed25519', 64], ['mldsa', 3309]]) {
    for (const len of [n - 1, n + 1]) {
      const m = msg('rotate');
      m.payload[k] = filled(len);
      assert.throws(() => encodeSigned(m), FORMAT, `${k} ${len}`);
    }
  }
});

test('encodeSigned refuses an unknown kind', () => {
  const m = msg('notice');
  m.kind = 'ping';
  assert.throws(() => encodeSigned(m), FORMAT);
});

test('encodeSigned refuses a bad card address prefix', () => {
  for (const a of BAD_ADDRESSES) {
    const m = msg('card');
    m.payload.address = a;
    assert.throws(() => encodeSigned(m), FORMAT, JSON.stringify(a));
  }
});

test('encodeSigned refuses a bad from bot or to bot name', () => {
  for (const b of BAD_BOTS) {
    const from = msg('notice');
    from.payload.fromBot = b;
    assert.throws(() => encodeSigned(from), FORMAT, `from ${JSON.stringify(b)}`);
    const to = msg('notice');
    to.payload.toBot = b;
    assert.throws(() => encodeSigned(to), FORMAT, `to ${JSON.stringify(b)}`);
  }
});

test('encodeSigned accepts names at the edge of [a-z0-9-]{1,32}', () => {
  const card = msg('card');
  card.payload.address = `${'a'.repeat(32)}/${'0'.repeat(32)}/${'-'.repeat(32)}`;
  assert.equal(hex(encodeSigned(card)), hex(assemble(card)));
  const notice = msg('notice');
  notice.payload.fromBot = 'z9-'.repeat(10) + 'ab';
  notice.payload.toBot = 'x';
  assert.equal(hex(encodeSigned(notice)), hex(assemble(notice)));
});

test('encodeSigned refuses a lone surrogate in the account label', () => {
  for (const s of ['owner\uD800@example.com', 'owner\uDC00@example.com', '\uD83D']) {
    const m = msg('hello');
    m.account = s;
    assert.throws(() => encodeSigned(m), UTF8, JSON.stringify(s));
  }
});

test('encodeSigned refuses a lone surrogate in a notice body (UTF-8 or text refusal)', () => {
  // A lone surrogate is both ill-formed (HEYFLEET_UTF8) and not clean text
  // (HEYFLEET_TEXT); either check may run first.
  const m = msg('notice');
  m.payload.body = 'half an emoji \uD83D here';
  assert.throws(() => encodeSigned(m), (e) => ['HEYFLEET_UTF8', 'HEYFLEET_TEXT'].includes(e.code));
});

test('encodeSigned refuses a card whose to is not 16 zero bytes', () => {
  const m = msg('card');
  m.to = unhex(doc.peer.id);
  assert.throws(() => encodeSigned(m), FORMAT);
  const n = msg('card');
  n.to = new Uint8Array(16);
  n.to[0] = 1;
  assert.throws(() => encodeSigned(n), FORMAT);
});

test('encodeSigned refuses a rotate whose inner card is not a card', () => {
  for (const inner of [unhex(fx.notice.hex), unhex('deadbeef'), new Uint8Array(0)]) {
    const m = msg('rotate');
    m.payload.card = inner;
    assert.throws(() => encodeSigned(m), FORMAT);
  }
});

test('encodeSigned refuses a rotate whose inner card names another identity id', () => {
  const other = msg('cardNewKeys');
  other.from = unhex(doc.peer.id);
  const m = msg('rotate');
  m.payload.card = new Uint8Array(assemble(other));
  assert.throws(() => encodeSigned(m), FORMAT);
  // and the same rotate sent from the peer, with the fixture's card, also mismatches
  const n = msg('rotate');
  n.from = unhex(doc.peer.id);
  n.to = unhex(doc.identity.id);
  assert.throws(() => encodeSigned(n), FORMAT);
});

test('encodeSigned refuses a notice body that is not already clean', () => {
  for (const body of ['zero\u200Bwidth', 'tab\there', 'crlf\r\nline', 'bell\u0007', 'tag\u{E0041}', 'bidi\u202Eevil', '\uFEFFbom']) {
    const m = msg('notice');
    m.payload.body = body;
    assert.throws(() => encodeSigned(m), TEXT, JSON.stringify(body));
  }
});

test('encodeSigned takes a 7,500-byte body and refuses over 7,500 bytes with the exact message', () => {
  const ok = msg('notice');
  ok.payload.body = '😀'.repeat(1000) + 'a'.repeat(3500); // 7,500 UTF-8 bytes
  assert.equal(hex(encodeSigned(ok)), hex(assemble(ok)));
  const allEmoji = msg('notice');
  allEmoji.payload.body = '😀'.repeat(1875); // 7,500 UTF-8 bytes
  assert.equal(hex(encodeSigned(allEmoji)), hex(assemble(allEmoji)));
  const allCjk = msg('notice');
  allCjk.payload.body = '字'.repeat(2500); // 7,500 UTF-8 bytes
  assert.equal(hex(encodeSigned(allCjk)), hex(assemble(allCjk)));
  const long = msg('notice');
  long.payload.body = '😀'.repeat(1876);
  assert.throws(() => encodeSigned(long), tooLong('7,504'));
  const longCjk = msg('notice');
  longCjk.payload.body = '字'.repeat(2501);
  assert.throws(() => encodeSigned(longCjk), tooLong('7,503'));
  const longAscii = msg('notice');
  longAscii.payload.body = 'a'.repeat(7501);
  assert.throws(() => encodeSigned(longAscii), tooLong('7,501'));
});

// ------- zero receivers, nested rotates, far too large fields, 2^53 times

const ZERO_TO = new Uint8Array(16);

for (const kind of ['hello', 'accept', 'rotate', 'notice', 'read', 'end']) {
  test(`encodeSigned refuses ${/^[ae]/.test(kind) ? 'an' : 'a'} ${kind} whose to is 16 zero bytes; its real to encodes`, () => {
    const real = msg(kind);
    assert.equal(hex(encodeSigned(real)), fx[kind].hex);
    const zero = msg(kind);
    zero.to = new Uint8Array(16);
    assert.throws(() => encodeSigned(zero), FORMAT);
  });

  test(`decodeSigned refuses ${/^[ae]/.test(kind) ? 'an' : 'a'} ${kind} whose to is 16 zero bytes; its real to decodes`, () => {
    const m = msg(kind);
    assert.deepEqual(toPlain(decodeSigned(withField(m, 'to', bytes(m.to)))), fx[kind].input);
    assert.throws(() => decodeSigned(withField(m, 'to', bytes(ZERO_TO))), FORMAT);
  });
}

test('encodeSigned refuses a rotate whose inner card is another rotate (same identity, well formed)', () => {
  // The inner one is the rotate fixture itself: same from, its own inner card valid.
  const m = msg('rotate');
  m.payload.card = unhex(fx.rotate.hex);
  assert.throws(() => encodeSigned(m), FORMAT);
});

test('decodeSigned refuses a rotate whose inner card is another rotate (same identity, well formed)', () => {
  const m = msg('rotate');
  // contrast: the inner rotate decodes on its own
  assert.equal(decodeSigned(unhex(fx.rotate.hex)).kind, 'rotate');
  assert.throws(() => decodeSigned(withPayloadField(m, 0, bytes(unhex(fx.rotate.hex)))), FORMAT);
});

test('decodeSigned refuses fixed-width fields that are fully present but far too large', () => {
  const m = msg('notice');
  for (const field of ['from', 'to', 'id']) {
    assert.throws(() => decodeSigned(withField(m, field, bytes(filled(256)))), FORMAT, `${field} of 256`);
  }
  const h = msg('hello');
  assert.throws(() => decodeSigned(withPayloadField(h, 0, bytes(filled(256)))), FORMAT, 'request of 256');
  const c = msg('card');
  assert.throws(() => decodeSigned(withPayloadField(c, 2, bytes(filled(4096)))), FORMAT, 'ML-KEM key of 4096');
});

test('decodeSigned refuses a magic longer than heyfleet/1, all its bytes present', () => {
  const m = msg('notice');
  const long = Buffer.concat([Buffer.from('heyfleet/1'), Buffer.alloc(246, 0x78)]); // 256 bytes, valid UTF-8
  assert.throws(() => decodeSigned(withField(m, 'magic', str(long))), FORMAT);
});

const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 2^53 - 1
const TWO_53 = 2n ** 53n;

test('a notice expiring at 2^53 - 1 encodes and decodes, with u64 bytes 001fffffffffffff', () => {
  const m = msg('notice');
  m.expires = MAX_SAFE;
  m.created = MAX_SAFE - 1000;
  const out = Buffer.from(encodeSigned(m));
  assert.equal(hex(out), hex(assemble(m)));
  assert.equal(out.subarray(83, 91).toString('hex'), '001fffffffffffff');
  assert.equal(out.subarray(75, 83).toString('hex'), '001ffffffffffc17');
  const back = decodeSigned(out);
  assert.equal(back.expires, MAX_SAFE);
  assert.equal(back.created, MAX_SAFE - 1000);
});

test('encodeSigned refuses expires or created of 2^53', () => {
  const e = msg('notice');
  e.expires = 2 ** 53;
  e.created = 2 ** 53 - 1000;
  assert.throws(() => encodeSigned(e), FORMAT, 'expires 2^53');
  const c = msg('notice');
  c.created = 2 ** 53;
  c.expires = 2 ** 53 + 1000;
  assert.throws(() => encodeSigned(c), FORMAT, 'created 2^53');
});

test('decodeSigned refuses u64 times of 0020000000000000 (2^53)', () => {
  assert.equal(u64(TWO_53).toString('hex'), '0020000000000000');
  const m = msg('notice');
  const fs = fields(m);
  fs[F.created] = u64(TWO_53 - 1000n);
  fs[F.expires] = u64(TWO_53);
  assert.throws(() => decodeSigned(Buffer.concat(fs)), FORMAT, 'expires 2^53');
  const gs = fields(m);
  gs[F.created] = u64(TWO_53);
  gs[F.expires] = u64(TWO_53 + 1000n);
  assert.throws(() => decodeSigned(Buffer.concat(gs)), FORMAT, 'created 2^53');
});

// ------------------------------------- to chat and reply-to
// docs/design.md "Wire format v1", notice payload: str from bot; str to bot; str to
// chat (empty when none); str reply-to (a full address); u8 wake; str body.
// The chat name and each reply-to part follow [a-z0-9-]{1,32}; a bad to chat
// or reply-to is a format error (HEYFLEET_FORMAT) on encode and decode.
// Inner field numbers: 2 = to chat, 3 = reply-to.

// Equal bytes, with a short message (a failed hex compare of a 2 KB notice
// would print it whole).
const sameBytes = (got, want, what) => assert.ok(Buffer.from(got).equals(Buffer.from(want)), `${what}: bytes differ`);

test('the notice fixture carries to chat "review" and a 5-part reply-to; the quiet one no chat and a 4-part reply-to', () => {
  const loud = decodeSigned(unhex(fx.notice.hex)).payload;
  assert.equal(loud.toChat, 'review');
  assert.equal(loud.replyTo, 'owner/mac-mini/claude-code/kb/home');
  const quiet = decodeSigned(unhex(fx.noticeQuiet.hex)).payload;
  assert.equal(quiet.toChat, '');
  assert.equal(quiet.replyTo, 'owner/mac-x/codex/bot-2');
});

test('the notice payload is laid out from bot, to bot, to chat, reply-to, wake, body (written out by hand)', () => {
  const m = msg('noticeQuiet'); // fromBot bot-2, toBot kb, toChat '', replyTo owner/mac-x/codex/bot-2, wake 0, body ok
  const body = decodePayloadBody(Buffer.from(encodeSigned(m)));
  const want =
    '00000005' + Buffer.from('bot-2').toString('hex') +
    '00000002' + Buffer.from('kb').toString('hex') +
    '00000000' +
    '00000017' + Buffer.from('owner/mac-x/codex/bot-2').toString('hex') +
    '00' +
    '00000002' + Buffer.from('ok').toString('hex');
  assert.equal(body.toString('hex'), want);
});

test('a notice payload in the layout from before (no to chat, no reply-to) is refused on decode', () => {
  const m = msg('noticeQuiet');
  const old = Buffer.concat([str('bot-2'), str('kb'), u8(0), str('ok')]);
  assert.throws(() => decodeSigned(withField(m, 'payload', bytes(old))), FORMAT);
});

test('encodeSigned refuses a notice with no reply-to (the old payload shape)', () => {
  const m = msg('noticeQuiet');
  delete m.payload.replyTo;
  assert.throws(() => encodeSigned(m), FORMAT);
  const n = msg('noticeQuiet');
  delete n.payload.toChat;
  delete n.payload.replyTo;
  assert.throws(() => encodeSigned(n), FORMAT);
});

const BAD_CHATS = ['KB', 'kb/x', 'k b', 'k_b', 'kb\n', 'kö', 'a'.repeat(33), 'home ', ' home'];

test('encodeSigned and decodeSigned refuse a bad to chat name; an empty one means none', () => {
  for (const c of BAD_CHATS) {
    const m = msg('notice');
    m.payload.toChat = c;
    assert.throws(() => encodeSigned(m), FORMAT, `encode to chat ${JSON.stringify(c)}`);
    assert.throws(() => decodeSigned(withPayloadField(msg('notice'), 2, str(c))), FORMAT, `decode to chat ${JSON.stringify(c)}`);
  }
  const none = msg('notice');
  none.payload.toChat = '';
  sameBytes(encodeSigned(none), assemble(none), 'none');
  assert.equal(decodeSigned(assemble(none)).payload.toChat, '');
});

test('a to chat name at the edges of [a-z0-9-]{1,32} encodes and decodes', () => {
  for (const c of ['x', '-', 'z9-'.repeat(10) + 'ab', 'home', 'review']) {
    const m = msg('notice');
    m.payload.toChat = c;
    sameBytes(encodeSigned(m), assemble(m), c);
    assert.equal(decodeSigned(assemble(m)).payload.toChat, c);
  }
});

const BAD_REPLY_TO = [
  '',
  'owner',
  'owner/mac-mini/claude-code',
  'owner/mac-mini/claude-code/kb/home/x', // six parts
  'owner/mac-mini/claude-code/kb/',
  'owner/mac-mini/claude-code//home',
  'owner//claude-code/kb',
  '/mac-mini/claude-code/kb',
  'Owner/mac-mini/claude-code/kb',
  'owner/mac-mini/claude-code/KB',
  'owner/mac-mini/claude-code/kb/Home',
  'owner/mac-mini/claude-code/kb/ho me',
  'owner/mac-mini/claude-code/kb_x',
  `owner/mac-mini/claude-code/${'a'.repeat(33)}`,
  `owner/mac-mini/claude-code/kb/${'a'.repeat(33)}`,
  'owner/mac-mini/claude-code/kb\n',
  'owner/mäc/claude-code/kb',
];

test('encodeSigned and decodeSigned refuse a reply-to that is not 4 or 5 valid parts', () => {
  for (const r of BAD_REPLY_TO) {
    const m = msg('notice');
    m.payload.replyTo = r;
    assert.throws(() => encodeSigned(m), FORMAT, `encode reply-to ${JSON.stringify(r)}`);
    assert.throws(() => decodeSigned(withPayloadField(msg('notice'), 3, str(r))), FORMAT, `decode reply-to ${JSON.stringify(r)}`);
  }
});

test('a reply-to of 4 or 5 parts, each at the edges of [a-z0-9-]{1,32}, encodes and decodes', () => {
  const long = 'z9-'.repeat(10) + 'ab'; // 32 characters
  for (const r of ['a/b/c/d', 'a/b/c/d/e', `${long}/${long}/${long}/${long}`, `${long}/${long}/${long}/${long}/${long}`, 'owner/mac-mini/codex/qa/home']) {
    const m = msg('notice');
    m.payload.replyTo = r;
    sameBytes(encodeSigned(m), assemble(m), r);
    assert.equal(decodeSigned(assemble(m)).payload.replyTo, r);
  }
});

test('a notice body of 7,500 bytes still fits beside the longest to chat and reply-to', () => {
  const long = 'z9-'.repeat(10) + 'ab';
  const m = msg('notice');
  m.payload.toChat = long;
  m.payload.replyTo = `${long}/${long}/${long}/${long}/${long}`;
  m.payload.body = '😀'.repeat(1875);
  sameBytes(encodeSigned(m), assemble(m), 'm');
  m.payload.body = '😀'.repeat(1876);
  assert.throws(() => encodeSigned(m), tooLong('7,504'));
});

// helpers/messages.js builds notices by hand (rawSigned) for inputs the
// encoder refuses; it must agree with encodeSigned on valid ones.
test('helpers/messages.js rawSigned agrees with encodeSigned for a notice and a hello', async () => {
  const { rawSigned, helperAgreement } = await import('./helpers/messages.js');
  const { sample, hello } = helperAgreement();
  sameBytes(rawSigned(sample), encodeSigned(sample), 'notice');
  sameBytes(rawSigned(hello), encodeSigned(hello), 'hello');
});

// ------------------------------------------------------------ the kind read

// The sixth kind (2026-12-22): the receiving side says which notice was read.
test('the read payload is one field, the 16-byte id of the notice (written out by hand)', () => {
  const out = Buffer.from(encodeSigned(msg('read')));
  // 2 kind: u8 6 (read), after the 14 bytes of the magic
  assert.equal(out.subarray(14, 15).toString('hex'), '06');
  // 9 payload: u32 length 20, then u32 length 16 and the id 80..8f; nothing after it
  assert.equal(out.subarray(-24).toString('hex'), '00000014' + '00000010' + '808182838485868788898a8b8c8d8e8f');
  assert.equal(fx.read.input.payload.notice, fx.notice.input.id, 'the fixture reads the notice of the fixture notice');
});

test('KINDS gives read the byte 6 and end the byte 7, and leaves the others as they were; a report of heyfleet itself has none', async () => {
  const { KINDS: table } = await import('../../core/wire.js');
  assert.deepEqual({ ...table }, { card: 1, hello: 2, accept: 3, rotate: 4, notice: 5, read: 6, end: 7 });
  assert.throws(() => encodeSigned({ ...msg('read'), kind: 'report' }), FORMAT);
});

test('encodeSigned and decodeSigned refuse a read whose notice id is not 16 bytes', () => {
  assert.equal(hex(encodeSigned(msg('read'))), fx.read.hex, 'contrast: 16 bytes');
  for (const n of [0, 15, 17, 32]) {
    const m = msg('read');
    m.payload.notice = filled(n);
    assert.throws(() => encodeSigned(m), FORMAT, `encode ${n} bytes`);
    assert.throws(() => decodeSigned(withPayloadField(msg('read'), 0, bytes(filled(n)))), FORMAT, `decode ${n} bytes`);
  }
  for (const notice of [undefined, null, fx.read.input.payload.notice]) {
    const m = msg('read');
    m.payload.notice = notice;
    assert.throws(() => encodeSigned(m), FORMAT, `encode ${notice}`);
  }
});

test('helpers/messages.js rawSigned agrees with encodeSigned for a read', async () => {
  const { rawSigned, helperAgreement } = await import('./helpers/messages.js');
  const { read } = helperAgreement();
  sameBytes(rawSigned(read), encodeSigned(read), 'read');
});

// ------------------------------------------------------------ the kind end

// The seventh kind (2026-12-24): the side that did a job says how it ended.
// Inner field numbers: 0 notice id, 1 outcome, 2 start, 3 start time, 4 result.
test('the end payload is the id of the job, outcome, start, start time and result (written out by hand)', () => {
  const m = msg('endQuiet');
  Object.assign(m.payload, { outcome: 'failed', start: 'advance', startAt: 1797588000001, result: 'ok' });
  const out = Buffer.from(encodeSigned(m));
  assert.equal(out.subarray(14, 15).toString('hex'), '07', 'kind');
  assert.equal(out.subarray(-40).toString('hex'), [
    '00000024', // the payload: 36 bytes
    '00000010', '909192939495969798999a9b9c9d9e9f',
    '03', // failed
    '01', // allowed in advance
    '000001a288981d01', // u64, big-endian
    '00000002', '6f6b',
  ].join(''));
  assert.deepEqual(toPlain(decodeSigned(out).payload), { notice: '909192939495969798999a9b9c9d9e9f', outcome: 'failed', start: 'advance', startAt: 1797588000001, result: 'ok' });
});

test('an end with no yes recorded and no result has 0, eight 0 bytes and an empty result', () => {
  assert.equal(Buffer.from(encodeSigned(msg('endQuiet'))).subarray(-14).toString('hex'), '02' + '00' + '0000000000000000' + '00000000');
});

test('each outcome and each start has its own byte, both ways', () => {
  for (const [outcome, o] of Object.entries({ done: 1, refused: 2, failed: 3 })) {
    for (const [start, s, startAt] of [['waits', 0, 0], ['advance', 1, 1], ['yes', 2, Number.MAX_SAFE_INTEGER]]) {
      const m = msg('end');
      Object.assign(m.payload, { outcome, start, startAt });
      const out = Buffer.from(encodeSigned(m));
      sameBytes(out, assemble(m), `${outcome} ${start}`);
      assert.deepEqual([...decodePayloadBody(out).subarray(20, 22)], [o, s], `${outcome} ${start}`);
      const back = decodeSigned(out).payload;
      assert.deepEqual([back.outcome, back.start, back.startAt], [outcome, start, startAt]);
    }
  }
});

test('an outcome or a start that is not in the table is refused, encoded or decoded', () => {
  assert.equal(hex(encodeSigned(msg('end'))), fx.end.hex, 'contrast');
  for (const b of [0, 4, 255]) assert.throws(() => decodeSigned(withPayloadField(msg('end'), 1, u8(b))), FORMAT, `outcome byte ${b}`);
  for (const b of [3, 255]) assert.throws(() => decodeSigned(withPayloadField(msg('end'), 2, u8(b))), FORMAT, `start byte ${b}`);
  for (const word of [undefined, null, '', 'Done', 'ended', 1, 'toString']) {
    const outcome = msg('end');
    outcome.payload.outcome = word;
    assert.throws(() => encodeSigned(outcome), FORMAT, `outcome ${word}`);
    const start = msg('end');
    start.payload.start = word;
    assert.throws(() => encodeSigned(start), FORMAT, `start ${word}`);
  }
});

test('the start time is 0 exactly when no yes is recorded, encoded and decoded', () => {
  assert.equal(hex(encodeSigned(msg('end'))), fx.end.hex, 'contrast');
  for (const [start, startAt] of [['waits', 1], ['waits', 1797588000000], ['advance', 0], ['yes', 0]]) {
    const m = msg('end');
    Object.assign(m.payload, { start, startAt });
    assert.throws(() => encodeSigned(m), FORMAT, `encode ${start} ${startAt}`);
    assert.throws(() => decodeSigned(assemble(m)), FORMAT, `decode ${start} ${startAt}`);
  }
});

test('a start time that is no whole number below 2^53 is refused', () => {
  assert.equal(hex(encodeSigned(msg('end'))), fx.end.hex, 'contrast');
  for (const startAt of [undefined, null, -1, 1.5, Number.NaN, '1797588000000', 2 ** 53]) {
    const m = msg('end');
    m.payload.startAt = startAt;
    assert.throws(() => encodeSigned(m), FORMAT, `encode ${startAt}`);
  }
  assert.throws(() => decodeSigned(withPayloadField(msg('end'), 3, u64(TWO_53))), FORMAT, 'decode 2^53');
});

test('encodeSigned and decodeSigned refuse an end whose job id is not 16 bytes', () => {
  assert.equal(hex(encodeSigned(msg('end'))), fx.end.hex, 'contrast');
  for (const n of [0, 15, 17, 32]) {
    const m = msg('end');
    m.payload.notice = filled(n);
    assert.throws(() => encodeSigned(m), FORMAT, `encode ${n} bytes`);
    assert.throws(() => decodeSigned(assemble(m)), FORMAT, `decode ${n} bytes`);
  }
});

test('an end lives 7 days at most, not the 30 of a card', () => {
  const m = msg('end');
  m.expires = m.created + OTHER_MAX;
  sameBytes(encodeSigned(m), assemble(m), '7 days');
  m.expires += 1;
  assert.throws(() => encodeSigned(m), LIFETIME);
  assert.throws(() => decodeSigned(assemble(m)), LIFETIME);
});

test('encodeSigned refuses a result that is not clean or too long; an empty one and a long one that fits are taken', () => {
  for (const result of ['zero\u200Bwidth', 'tab\there', 'crlf\r\nline', 'bell\u0007', 'bidi\u202Eevil', '\uFEFFbom']) {
    const m = msg('end');
    m.payload.result = result;
    assert.throws(() => encodeSigned(m), TEXT, JSON.stringify(result));
  }
  const long = msg('end');
  long.payload.result = 'a'.repeat(20_001);
  assert.throws(() => encodeSigned(long), (e) => e.code === 'HEYFLEET_TEXT' && /too long/.test(e.message));
  for (const result of ['', '字'.repeat(2300)]) {
    const m = msg('end');
    m.payload.result = result;
    sameBytes(encodeSigned(m), assemble(m), `${result.length} characters`);
  }
});

// As with a notice, the receiver refuses such a text itself, after the signatures.
test('decodeSigned takes a result that is not clean, and refuses one that is not UTF-8', () => {
  const m = msg('end');
  m.payload.result = 'bell\u0007 zero\u200Bwidth';
  assert.equal(decodeSigned(assemble(m)).payload.result, m.payload.result);
  for (const raw of [[0xff], [0xc3], [0xed, 0xa0, 0x80], [0xc0, 0x80]]) {
    assert.throws(() => decodeSigned(withPayloadField(msg('end'), 4, str(Buffer.from(raw)))), UTF8, raw.join());
  }
});

test('the end fixtures use the words of the table, and the first one ends the job of the fixture notice', () => {
  assert.equal(fx.end.input.payload.notice, fx.notice.input.id);
  assert.deepEqual([OUTCOME, START], [{ done: 1, refused: 2, failed: 3 }, { waits: 0, advance: 1, yes: 2 }]);
});

test('helpers/messages.js rawSigned agrees with encodeSigned for an end', async () => {
  const { rawSigned, helperAgreement } = await import('./helpers/messages.js');
  const { end } = helperAgreement();
  sameBytes(rawSigned(end), encodeSigned(end), 'end');
});
