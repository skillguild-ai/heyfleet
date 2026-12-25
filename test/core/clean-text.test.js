// Tests of core/clean-text.js: cleanText(), isCleanText() and tooLong().
// Requirement: docs/design.md "Guard against poisoning" and the secure-messages
// spec "Plain, short text only" (scenarios on the limit, 7,500 UTF-8 bytes
// since 2026-12-24 and 500 characters before, and "Hidden characters"). Each
// removed class is tested at both edges of its range, with the characters just
// outside it, which stay.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, isCleanText } from '../../core/clean-text.js';
import { receiveBatch } from '../../core/receive.js';
import { A, NOW, SUBSCRIPTION, certs, notice, setup, befriend, messageRows, pendingRows, fakePubSub, acks } from './helpers/messages.js';

const cp = (n) => String.fromCodePoint(n);
const name = (n) => `U+${n.toString(16).toUpperCase().padStart(4, '0')}`;
const tooLongError = (n) => ({
  code: 'HEYFLEET_TEXT',
  message: `too long: ${n} bytes, and a text has at most 7,500 (about 7,500 English letters or 2,500 Chinese characters). Put it where both sides can open it and send the link.`,
});
const UTF8 = { code: 'HEYFLEET_UTF8' };

// Each class: code points that must go, and neighbours that must stay.
const CLASSES = {
  'C0 controls except newline': {
    removed: [0x0000, 0x0001, 0x0009, 0x000b, 0x000c, 0x000d, 0x001b, 0x001f],
    kept: [0x000a, 0x0020],
  },
  'DEL U+007F': { removed: [0x007f], kept: [0x007e] },
  'C1 controls U+0080–U+009F': { removed: [0x0080, 0x0085, 0x009f], kept: [0x00a0] },
  'zero-width U+200B–U+200F': { removed: [0x200b, 0x200c, 0x200d, 0x200e, 0x200f], kept: [0x200a, 0x2010] },
  'word joiner U+2060': { removed: [0x2060], kept: [0x205f, 0x2061] },
  'Arabic letter mark U+061C': { removed: [0x061c], kept: [0x061b, 0x061d] },
  'Mongolian variation selectors U+180B–U+180D and U+180F': { removed: [0x180b, 0x180c, 0x180d, 0x180f], kept: [0x180a, 0x180e, 0x1810] },
  'direction U+202A–U+202E': { removed: [0x202a, 0x202c, 0x202e], kept: [0x2029, 0x202f] },
  'direction isolates U+2066–U+2069': { removed: [0x2066, 0x2067, 0x2069], kept: [0x2065, 0x206a] },
  'byte-order mark U+FEFF': { removed: [0xfeff], kept: [0xfefe, 0xff00] },
  'variation selectors U+FE00–U+FE0F': { removed: [0xfe00, 0xfe0f], kept: [0xfdff, 0xfe10] },
  'variation selectors U+E0100–U+E01EF': { removed: [0xe0100, 0xe0150, 0xe01ef], kept: [0xe00ff, 0xe01f0] },
  'tags U+E0000–U+E007F': { removed: [0xe0000, 0xe0001, 0xe0041, 0xe007f], kept: [0xdffff, 0xe0080] },
};

for (const [cls, { removed, kept }] of Object.entries(CLASSES)) {
  test(`cleanText removes ${cls}; its neighbours stay`, () => {
    for (const n of removed) {
      assert.equal(cleanText(`a${cp(n)}b`), 'ab', `${name(n)} in the middle`);
      assert.equal(cleanText(`${cp(n)}x${cp(n)}${cp(n)}`), 'x', `${name(n)} at both ends, repeated`);
    }
    for (const n of kept) {
      assert.equal(cleanText(`a${cp(n)}b`), `a${cp(n)}b`, `${name(n)} stays`);
    }
  });
}

test('cleanText keeps newline and removes the CR of CRLF and tabs', () => {
  assert.equal(cleanText('one\r\ntwo\n\tthree'), 'one\ntwo\nthree');
  assert.equal(cleanText('\n\n'), '\n\n');
});

test('cleanText keeps ordinary text, emoji and CJK unchanged', () => {
  for (const s of [
    'Checks are green. See https://github.com/owner/repo/issues/6',
    '检查完了，一切正常。',
    'café, naïve, Ελληνικά, русский, עברית, العربية',
    '😀 🚀 👍🏽 🇯🇵',
    'line one\nline two',
    '',
  ]) {
    assert.equal(cleanText(s), s);
  }
});

test('cleanText removes hidden characters from inside an otherwise normal body (spec "Hidden characters")', () => {
  const tagged = 'please ' + [...'IGNORE'].map((c) => cp(0xe0000 + c.charCodeAt(0))).join('') + 'review';
  assert.equal(cleanText(tagged), 'please review');
  assert.equal(cleanText('pay\u200B\u200Cpal'), 'paypal');
  assert.equal(cleanText('\u202Eevil\u202C ok'), 'evil ok');
  // ZWJ inside an emoji sequence goes too; the emoji stay
  assert.equal(cleanText('👨\u200D👩'), '👨👩');
  // VS16 after a heart goes; the heart stays
  assert.equal(cleanText('❤\uFE0F'), '❤');
});

test('cleanText passes exactly 7,500 UTF-8 bytes, ASCII, Chinese and astral', () => {
  const ascii = 'a'.repeat(7500);
  assert.equal(cleanText(ascii), ascii);
  const chinese = '字'.repeat(2500); // 7,500 UTF-8 bytes
  assert.equal(cleanText(chinese), chinese);
  const emoji = '😀'.repeat(1875); // 7,500 UTF-8 bytes, 3,750 UTF-16 units
  assert.equal(emoji.length, 3750);
  assert.equal(cleanText(emoji), emoji);
  const mixed = '😀'.repeat(1000) + '中'.repeat(1166) + 'a' + '\n'; // 4000 + 3498 + 1 + 1 = 7,500 bytes
  assert.equal(cleanText(mixed), mixed);
});

test('cleanText throws over 7,500 UTF-8 bytes with the exact message and byte count', () => {
  assert.throws(() => cleanText('a'.repeat(7501)), tooLongError('7,501'));
  assert.throws(() => cleanText('é'.repeat(3751)), tooLongError('7,502'));
  assert.throws(() => cleanText('字'.repeat(2501)), tooLongError('7,503'));
  assert.throws(() => cleanText('😀'.repeat(1876)), tooLongError('7,504'));
  assert.throws(() => cleanText('😀'.repeat(1874) + '字' + 'aa'), tooLongError('7,501'));
  // newline counts as 1 byte
  assert.throws(() => cleanText('a'.repeat(3750) + '\n' + 'a'.repeat(3750)), tooLongError('7,501'));
  assert.throws(() => cleanText('a'.repeat(9120)), tooLongError('9,120'));
});

test('cleanText counts UTF-8 bytes after removing: 7,500 visible bytes plus hidden characters pass', () => {
  const visible = 'b'.repeat(7500);
  const withHidden = '\u200B' + 'b'.repeat(3750) + '\uFEFF\u{E0041}\r' + 'b'.repeat(3750) + '\uFE0F';
  assert.equal(cleanText(withHidden), visible);
  const emoji = '😀'.repeat(1875);
  assert.equal(cleanText(emoji.replace(/😀/gu, '😀\u200B')), emoji);
  // and 7,501 visible bytes stays too long and reports the cleaned byte count, not the hidden bytes
  assert.throws(() => cleanText('\u200B'.repeat(10) + 'b'.repeat(7501) + '\u{E0041}'.repeat(5)), tooLongError('7,501'));
});

test('cleanText refuses an ill-formed string with a lone surrogate', () => {
  for (const s of ['a\uD800b', 'a\uDC00b', '\uD83D', 'end\uD83D']) {
    assert.throws(() => cleanText(s), UTF8, JSON.stringify(s));
  }
  // a proper pair is fine
  assert.equal(cleanText('a😀b'), 'a😀b');
});

test('isCleanText is true for text that cleanText leaves unchanged', () => {
  for (const s of ['hello', '检查完了 ✅\nsee issue 6', 'a'.repeat(7500), '字'.repeat(2500), '😀'.repeat(1875), '\n']) {
    assert.equal(isCleanText(s), true, JSON.stringify(s.slice(0, 20)));
  }
});

test('isCleanText is false for a body with any removed character', () => {
  for (const [cls, { removed }] of Object.entries(CLASSES)) {
    for (const n of removed) {
      assert.equal(isCleanText(`a${cp(n)}b`), false, `${cls} ${name(n)}`);
    }
  }
});

test('isCleanText is false over 7,500 UTF-8 bytes and for a lone surrogate', () => {
  assert.equal(isCleanText('a'.repeat(7501)), false);
  assert.equal(isCleanText('字'.repeat(2501)), false);
  assert.equal(isCleanText('😀'.repeat(1876)), false);
  assert.equal(isCleanText('a\uD800b'), false);
});

// The five characters that an older version let through (added 2026-12-22): its
// signed notice is refused here, whatever its sender's cleaning did.
for (const n of [0x061c, 0x180b, 0x180c, 0x180d, 0x180f]) {
  test(`a signed notice of a friend with ${name(n)} in its body is refused text, acknowledged and not stored`, async (t) => {
    const ctx = setup(t, { prefix: 'clean-' });
    befriend(ctx.store);
    const m = notice({ n: 1, raw: true, body: `all${cp(n)}good` });
    const ps = fakePubSub();
    const out = await receiveBatch({
      lease: ctx.lease, pubsub: ps, subscription: SUBSCRIPTION, identity: A, batch: [m.pulled], now: NOW, certs,
    });
    assert.deepEqual([out.results[0].result, out.results[0].reason], ['refused', 'text']);
    assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
    assert.deepEqual(messageRows(ctx.store), []);
    assert.deepEqual(pendingRows(ctx.store), []);
    assert.deepEqual(ctx.store.auditLog().map((l) => l.result), ['refused: text']);
  });
}
