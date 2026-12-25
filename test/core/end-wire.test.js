// The seventh kind, `end`, and the value 2 of a notice's byte `wake` (a job),
// on the wire.
// Spec (change hand-over-jobs-with-trust-per-friend): secure-messages "One exact
//   wire format" (the `end`, "Fixtures", "A job on the wire", "An `end` with an
//   unknown outcome"), "Plain, short text only" (the result has the limit of a
//   body); design.md "Wire format v1 additions".
// Expected bytes come from test/core/fixtures/encoding-fixtures.json, built by
// build-encoding-fixtures.js from those tables (not from core/) and
// re-assembled in Python by check-encoding-fixtures.py.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as wire from '../../core/wire.js';
import {
  u8, u64, bytes, str, assemble, withField, withPayloadField, toMessage, toPlain,
} from './fixtures/wire-assemble.js';

const { encodeSigned, decodeSigned } = wire;
const doc = JSON.parse(readFileSync(new URL('./fixtures/encoding-fixtures.json', import.meta.url), 'utf8'));
const fx = doc.messages;

const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const msg = (name) => toMessage(structuredClone(fx[name].input));
const filled = (n, b = 7) => new Uint8Array(n).fill(b);

const FORMAT = { code: 'HEYFLEET_FORMAT' };
const UTF8 = { code: 'HEYFLEET_UTF8' };
const TEXT = { code: 'HEYFLEET_TEXT' };
const LIFETIME = { code: 'HEYFLEET_LIFETIME' };
// The words of a long text (tooLong in core/clean-text.js); a field name may stand in front.
const tooLong = (n) => ({
  code: 'HEYFLEET_TEXT',
  message: new RegExp(`too long: ${n} bytes, and a text has at most 7,500 \\(about 7,500 English letters or 2,500 Chinese characters\\)\\. Put it where both sides can open it and send the link\\.$`),
});
const WEEK = 604_800_000;

// Inner payload fields of an end: 0 notice id, 1 outcome, 2 start, 3 start time, 4 result.
const OUTCOME_FIELD = 1;
const START_FIELD = 2;
const START_AT_FIELD = 3;
const RESULT_FIELD = 4;
// The byte wake of a notice is inner field 4.
const WAKE_FIELD = 4;

// ------------------------------------------------------------ the tables

test('KINDS gives end the byte 7 and leaves the others as they were', () => {
  assert.equal(wire.KINDS.end, 7);
  assert.deepEqual({ ...wire.KINDS }, { card: 1, hello: 2, accept: 3, rotate: 4, notice: 5, read: 6, end: 7 });
});

test('OUTCOMES and STARTS give the bytes of the table', () => {
  assert.deepEqual({ ...wire.OUTCOMES }, { done: 1, refused: 2, failed: 3 });
  assert.deepEqual({ ...wire.STARTS }, { none: 0, 'at-once': 1, press: 2, word: 3 });
});

// ------------------------------------------------------------ fixtures

for (const name of ['end', 'endRefused']) {
  test(`encodeSigned(${name} fixture) equals the fixture bytes`, () => {
    const out = encodeSigned(msg(name));
    assert.ok(out instanceof Uint8Array);
    assert.equal(hex(out), fx[name].hex);
  });

  test(`decodeSigned(${name} fixture bytes) gives back the fixture input`, () => {
    const m = decodeSigned(unhex(fx[name].hex));
    assert.ok(Buffer.isBuffer(m.payload.notice), 'the notice id comes back as a Buffer');
    assert.deepEqual(toPlain(m), fx[name].input);
  });
}

test('the end fixture ends the job of the notice fixture', () => {
  assert.equal(fx.end.input.payload.notice, fx.notice.input.id);
  assert.equal(fx.endRefused.input.payload.notice, fx.notice.input.id);
});

test('the end payload is laid out notice id, outcome, start, start time, result (written out by hand)', () => {
  const out = Buffer.from(encodeSigned(msg('endRefused')));
  // 2 kind: u8 7, after the 14 bytes of the magic
  assert.equal(out.subarray(14, 15).toString('hex'), '07');
  // 9 payload: u32 length 34 = 4 + 16 + 1 + 1 + 8 + 4; the id c0..; outcome 2
  // (refused); start 0; start time 0; an empty result; nothing after it
  assert.equal(
    out.subarray(-38).toString('hex'),
    '00000022' + '00000010' + '808182838485868788898a8b8c8d8e8f' + '02' + '00' + '0000000000000000' + '00000000',
  );
});

test('the start time of the end fixture is a big-endian u64 above 2^32', () => {
  const m = msg('end');
  const out = Buffer.from(encodeSigned(m));
  const resultBytes = Buffer.byteLength(m.payload.result, 'utf8');
  const at = out.length - (4 + resultBytes) - 8;
  assert.equal(out.readBigUInt64BE(at), BigInt(m.payload.startAt));
  assert.ok(m.payload.startAt > 2 ** 32);
  assert.equal(out[at - 2], 1, 'outcome done');
  assert.equal(out[at - 1], 2, 'start press');
});

// ------------------------------------------------------------ every value round-trips

test('each outcome and each start, with a matching start time, encodes as the table says and decodes back', () => {
  for (const outcome of ['done', 'refused', 'failed']) {
    for (const start of ['none', 'at-once', 'press', 'word']) {
      const m = msg('end');
      m.payload.outcome = outcome;
      m.payload.start = start;
      m.payload.startAt = start === 'none' ? 0 : 1_797_590_000_000;
      const what = `${outcome} ${start}`;
      assert.equal(hex(encodeSigned(m)), hex(assemble(m)), what);
      const back = decodeSigned(encodeSigned(m));
      assert.deepEqual(
        [back.payload.outcome, back.payload.start, back.payload.startAt],
        [outcome, start, m.payload.startAt],
        what,
      );
    }
  }
});

test('a start time of 1 ms and of 2^53 - 1 encode and decode', () => {
  for (const startAt of [1, Number.MAX_SAFE_INTEGER]) {
    const m = msg('end');
    m.payload.startAt = startAt;
    assert.equal(hex(encodeSigned(m)), hex(assemble(m)), String(startAt));
    assert.equal(decodeSigned(assemble(m)).payload.startAt, startAt);
  }
});

test('an empty result and one of exactly 7,500 bytes encode', () => {
  for (const result of ['', 'a'.repeat(7500), '字'.repeat(2500), '😀'.repeat(1875)]) {
    const m = msg('end');
    m.payload.result = result;
    assert.equal(hex(encodeSigned(m)), hex(assemble(m)), `${Buffer.byteLength(result)} bytes`);
    assert.equal(decodeSigned(assemble(m)).payload.result, result);
  }
});

// ------------------------------------------------------------ encode refusals

test('encodeSigned refuses an unknown outcome', () => {
  for (const outcome of ['cancelled', 'Done', '', undefined, null, 1, 'ok']) {
    const m = msg('end');
    m.payload.outcome = outcome;
    assert.throws(() => encodeSigned(m), FORMAT, JSON.stringify(outcome));
  }
});

test('encodeSigned refuses an unknown start', () => {
  for (const start of ['later', 'None', '', undefined, null, 0, 'at once']) {
    const m = msg('end');
    m.payload.start = start;
    assert.throws(() => encodeSigned(m), FORMAT, JSON.stringify(start));
  }
});

test('encodeSigned refuses start none with a start time, and any other start without one', () => {
  const none = msg('endRefused');
  none.payload.startAt = 1;
  assert.throws(() => encodeSigned(none), FORMAT, 'none with 1');
  for (const start of ['at-once', 'press', 'word']) {
    const m = msg('end');
    m.payload.start = start;
    m.payload.startAt = 0;
    assert.throws(() => encodeSigned(m), FORMAT, `${start} with 0`);
  }
});

test('encodeSigned refuses a start time that is no non-negative safe integer', () => {
  for (const startAt of [-1, 1.5, 2 ** 53, NaN, Infinity, '1797590000000', undefined, null]) {
    const m = msg('end');
    m.payload.startAt = startAt;
    assert.throws(() => encodeSigned(m), FORMAT, String(startAt));
  }
});

test('encodeSigned refuses a notice id that is not 16 bytes', () => {
  for (const n of [0, 15, 17, 32]) {
    const m = msg('end');
    m.payload.notice = filled(n);
    assert.throws(() => encodeSigned(m), FORMAT, `${n} bytes`);
  }
  for (const notice of [undefined, null, fx.end.input.payload.notice]) {
    const m = msg('end');
    m.payload.notice = notice;
    assert.throws(() => encodeSigned(m), FORMAT, `notice ${notice}`);
  }
});

test('encodeSigned refuses a result that is not clean text', () => {
  for (const result of ['zero\u200Bwidth', 'tab\there', 'crlf\r\nline', 'bell\u0007', 'tag\u{E0041}', 'bidi\u202Eevil', '\uFEFFbom']) {
    const m = msg('end');
    m.payload.result = result;
    assert.throws(() => encodeSigned(m), TEXT, JSON.stringify(result));
  }
});

test('encodeSigned refuses a result over 7,500 bytes with the words of a long text', () => {
  for (const [result, n] of [['a'.repeat(7501), '7,501'], ['字'.repeat(2501), '7,503'], ['😀'.repeat(1876), '7,504']]) {
    const m = msg('end');
    m.payload.result = result;
    assert.throws(() => encodeSigned(m), tooLong(n), n);
  }
});

test('encodeSigned refuses a lone surrogate in the result', () => {
  const m = msg('end');
  m.payload.result = 'ok \uD800 ok';
  assert.throws(() => encodeSigned(m), UTF8);
});

test('encodeSigned refuses a result that is no string', () => {
  for (const result of [undefined, null, 5, Buffer.from('ok')]) {
    const m = msg('end');
    m.payload.result = result;
    assert.throws(() => encodeSigned(m), FORMAT, String(result));
  }
});

test('encodeSigned refuses an end whose to is 16 zero bytes, and one that lives longer than 7 days', () => {
  const zero = msg('end');
  zero.to = new Uint8Array(16);
  assert.throws(() => encodeSigned(zero), FORMAT);
  const long = msg('end');
  long.expires = long.created + WEEK + 1;
  assert.throws(() => encodeSigned(long), LIFETIME);
  const week = msg('end');
  week.expires = week.created + WEEK;
  assert.equal(hex(encodeSigned(week)), hex(assemble(week)), 'exactly 7 days');
});

// ------------------------------------------------------------ decode refusals

test('decodeSigned refuses an outcome byte other than 1, 2 or 3', () => {
  const m = msg('end');
  for (const o of [0, 4, 0x10, 255]) {
    assert.throws(() => decodeSigned(withPayloadField(m, OUTCOME_FIELD, u8(o))), FORMAT, `outcome ${o}`);
  }
  for (const [o, name] of [[1, 'done'], [2, 'refused'], [3, 'failed']]) {
    assert.equal(decodeSigned(withPayloadField(m, OUTCOME_FIELD, u8(o))).payload.outcome, name);
  }
});

test('decodeSigned refuses a start byte other than 0 to 3', () => {
  const m = msg('end'); // start time not 0
  for (const s of [4, 0x10, 255]) {
    assert.throws(() => decodeSigned(withPayloadField(m, START_FIELD, u8(s))), FORMAT, `start ${s}`);
  }
  for (const [s, name] of [[1, 'at-once'], [2, 'press'], [3, 'word']]) {
    assert.equal(decodeSigned(withPayloadField(m, START_FIELD, u8(s))).payload.start, name);
  }
});

test('decodeSigned refuses start 0 with a start time, and start 1, 2 or 3 with time 0', () => {
  const none = msg('endRefused');
  for (const t of [1, 1_797_590_000_000]) {
    assert.throws(() => decodeSigned(withPayloadField(none, START_AT_FIELD, u64(t))), FORMAT, `none with ${t}`);
  }
  const started = msg('end');
  for (const s of [1, 2, 3]) {
    const p = toMessage(structuredClone(fx.end.input));
    p.payload.start = s;
    p.payload.startAt = 0;
    assert.throws(() => decodeSigned(assemble(p)), FORMAT, `start ${s} with 0`);
  }
  assert.equal(decodeSigned(assemble(started)).payload.start, 'press', 'contrast');
});

test('decodeSigned refuses a start time of 2^53', () => {
  const m = msg('end');
  assert.throws(() => decodeSigned(withPayloadField(m, START_AT_FIELD, u64(2n ** 53n))), FORMAT);
});

test('decodeSigned refuses a notice id that is not 16 bytes', () => {
  for (const n of [0, 15, 17, 32]) {
    assert.throws(() => decodeSigned(withPayloadField(msg('end'), 0, bytes(filled(n)))), FORMAT, `${n} bytes`);
  }
});

test('decodeSigned refuses every truncation of the end fixture, and bytes after it', () => {
  const full = unhex(fx.end.hex);
  for (let n = 0; n < full.length; n += 1) {
    assert.throws(() => decodeSigned(full.subarray(0, n)), FORMAT, `cut at ${n}`);
  }
  assert.throws(() => decodeSigned(Buffer.concat([full, Buffer.from([0])])), FORMAT, 'a trailing byte');
});

test('decodeSigned refuses extra bytes inside the end payload, after the result', () => {
  const m = msg('end');
  const inner = Buffer.concat([
    bytes(m.payload.notice), u8(1), u8(2), u64(m.payload.startAt), str(m.payload.result), Buffer.from([0]),
  ]);
  assert.throws(() => decodeSigned(withField(m, 'payload', bytes(inner))), FORMAT);
  const exact = Buffer.concat([bytes(m.payload.notice), u8(1), u8(2), u64(m.payload.startAt), str(m.payload.result)]);
  assert.equal(hex(withField(m, 'payload', bytes(exact))), fx.end.hex, 'contrast: the same without the byte');
});

test('decodeSigned refuses invalid UTF-8 in the result', () => {
  for (const seq of [[0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xe6, 0xa3]]) {
    const raw = Buffer.concat([Buffer.from('ok-'), Buffer.from(seq), Buffer.from('-ok')]);
    assert.throws(() => decodeSigned(withPayloadField(msg('end'), RESULT_FIELD, str(raw))), UTF8, hex(seq));
  }
});

test('decodeSigned does not judge the result as text: an unclean one or one over 7,500 bytes decodes (the receiver checks it after the signatures)', () => {
  for (const result of ['tab\there', 'zero\u200Bwidth', 'a'.repeat(7501), '字'.repeat(2501)]) {
    const m = decodeSigned(withPayloadField(msg('end'), RESULT_FIELD, str(result)));
    assert.equal(m.payload.result, result, `${Buffer.byteLength(result)} bytes`);
  }
});

test('decodeSigned refuses an end whose to is 16 zero bytes, and one that lives longer than 7 days', () => {
  assert.throws(() => decodeSigned(withField(msg('end'), 'to', bytes(new Uint8Array(16)))), FORMAT);
  const m = msg('end');
  assert.throws(() => decodeSigned(withField(m, 'expires', u64(m.created + WEEK + 1))), LIFETIME);
});

test('the kind byte 7 over the payload of another kind, and the byte 8, are refused', () => {
  assert.throws(() => decodeSigned(withField(msg('read'), 'kind', u8(7))), FORMAT, 'a read payload is too short');
  assert.throws(() => decodeSigned(withField(msg('notice'), 'kind', u8(7))), FORMAT, 'a notice payload');
  assert.throws(() => decodeSigned(withField(msg('end'), 'kind', u8(6))), FORMAT, 'an end payload under the byte of a read');
  assert.throws(() => decodeSigned(withField(msg('end'), 'kind', u8(8))), FORMAT, 'no eighth kind');
});

// ------------------------------------------------------------ a job on the wire

// The byte wake sits right before the body: str body is the last field.
function wakeIndex(m) {
  const out = assemble(m);
  return out.length - (4 + Buffer.byteLength(m.payload.body, 'utf8')) - 1;
}

test('A job on the wire: the notice fixture with job: true gives its bytes with only the byte wake changed, to 2', () => {
  const m = msg('notice');
  m.payload.job = true;
  const job = Buffer.from(encodeSigned(m));
  const plain = Buffer.from(unhex(fx.notice.hex));
  assert.equal(job.length, plain.length);
  const at = wakeIndex(msg('notice'));
  assert.equal(plain[at], 1, 'set-up: the fixture expects something');
  assert.equal(job[at], 2);
  const differing = [...job.keys()].filter((i) => job[i] !== plain[i]);
  assert.deepEqual(differing, [at], 'no other byte differs');
  assert.equal(hex(job), hex(assemble(m)), 'as the test-side table writes it');
});

test('decodeSigned reads the byte wake 2 as a job that expects something', () => {
  const m = msg('notice');
  const back = decodeSigned(withPayloadField(m, WAKE_FIELD, u8(2)));
  assert.equal(back.payload.wake, true);
  assert.equal(back.payload.job, true);
  const input = structuredClone(fx.notice.input);
  input.payload.job = true;
  assert.deepEqual(toPlain(back), input, 'the rest of the notice as it was');
});

test('the byte wake 0 and 1 decode exactly as before, with no key job', () => {
  for (const name of ['notice', 'noticeQuiet']) {
    const back = decodeSigned(unhex(fx[name].hex));
    assert.equal(Object.hasOwn(back.payload, 'job'), false, name);
    assert.deepEqual(toPlain(back), fx[name].input, name);
  }
  const m = msg('notice');
  assert.equal(Object.hasOwn(decodeSigned(withPayloadField(m, WAKE_FIELD, u8(0))).payload, 'job'), false);
  assert.equal(Object.hasOwn(decodeSigned(withPayloadField(m, WAKE_FIELD, u8(1))).payload, 'job'), false);
});

test('decodeSigned refuses any other value of the byte wake', () => {
  const m = msg('notice');
  for (const w of [3, 4, 0x10, 0x80, 255]) {
    assert.throws(() => decodeSigned(withPayloadField(m, WAKE_FIELD, u8(w))), FORMAT, `wake ${w}`);
  }
});

test('a job round-trips through encodeSigned and decodeSigned', () => {
  const m = msg('notice');
  m.payload.job = true;
  const back = decodeSigned(encodeSigned(m));
  assert.deepEqual([back.payload.wake, back.payload.job, back.payload.body], [true, true, m.payload.body]);
});

test('a notice without job, or with job false, keeps the bytes of the fixtures', () => {
  for (const name of ['notice', 'noticeQuiet']) {
    const m = msg(name);
    m.payload.job = false;
    assert.equal(hex(encodeSigned(m)), fx[name].hex, name);
  }
});
