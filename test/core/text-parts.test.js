// A long text is read in parts, 2026-12-24: the app that shows an answer cuts a
// long one in the middle (one harness at about 10,000 tokens, others at a size
// of their own), so a part has at most 7,500 bytes as it is shown, with the `> `
// that Heyfleet puts in front of a line that looks like its own first line.
// Spec: message-delivery "One message at a time, long ones in parts".
//
// Through textParts for the cuts, and through the `inbox` tool for what is shown.

process.env.TZ = 'UTC'; // the first line prints the local time

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as tools from '../../core/tools.js';
import { NOW, SECOND, ACCOUNT_B, notice } from './helpers/messages.js';
import { world } from './helpers/read-report.js';
import { MAX_PART_BYTES, MAX_ANSWER_BYTES, LOOKS_FIRST, LAST_MAIL, bytes, split, take, assertPartLine, assertOnlyQuoted } from './helpers/answers.js';

const T = { timeout: 60_000 };
const chars = (text) => [...text].length;

// Stores one notice in a new world and reads all its parts: the shown texts.
let n = 0;
async function readParts(w, body, over = {}) {
  n = (n % 200) + 1;
  const m = notice({ n, body, wake: true, created: w.time.now, expires: w.time.now + 1000 * SECOND, ...over });
  assert.deepEqual((await w.receive([m])).map((r) => r.result), ['stored'], 'set-up');
  const parts = tools.textParts(body).length;
  const shown = [];
  for (let part = 1; part <= parts; part += 1) {
    const answer = await w.tools.inbox(part === 1 ? {} : { id: m.idHex, part }, { chat: 'chat-kb-home' });
    assert.equal(answer.status, 'ok', answer.text);
    assert.ok(bytes(answer.text) <= MAX_ANSWER_BYTES, `an answer of ${bytes(answer.text)} bytes`);
    const taken = take(answer.text, { parts });
    if (parts > 1) assertPartLine(taken.partLine, { part, parts, id: m.idHex });
    shown.push(taken.text);
  }
  const more = await w.tools.inbox({ id: m.idHex, part: parts + 1 }, { chat: 'chat-kb-home' });
  assert.equal(more.status, 'refused', 'there is no part after the last');
  return shown;
}

function assertParts(body, parts) {
  assert.equal(parts.join(''), body, 'the parts together are the text, whole');
  for (const part of parts) {
    assert.ok(part.isWellFormed(), 'no character is cut in half');
    assert.ok(part !== '' || body === '', 'no empty part');
    assert.ok(bytes(part) <= MAX_PART_BYTES, `a part of ${bytes(part)} bytes`);
  }
}

// ------------------------------------------------------------ the cuts

test('20,000 ASCII letters are 3 parts, 20,000 Chinese characters 8, and a text that fits is one', () => {
  for (const [body, count] of [['a'.repeat(20_000), 3], ['字'.repeat(20_000), 8], ['', 1], ['a', 1], ['a'.repeat(7500), 1], ['a'.repeat(7501), 2], ['字'.repeat(2500), 1], ['字'.repeat(2501), 2]]) {
    const parts = tools.textParts(body);
    assertParts(body, parts);
    assert.equal(parts.length, count, `${chars(body)} × ${body.slice(0, 1)}`);
  }
});

test('the cut never goes through a character, whatever stands before it', () => {
  for (const c of ['é', '字', '😀']) {
    for (let shift = 0; shift < 4; shift += 1) {
      const body = 'a'.repeat(shift) + c.repeat(20_000 - shift);
      const parts = tools.textParts(body);
      assertParts(body, parts);
      assert.ok(parts.length <= Math.ceil(bytes(body) / (MAX_PART_BYTES - 3)), 'and no more parts than needed');
    }
  }
});

test('a text of mixed characters and lines comes back whole', () => {
  const unit = 'Zeile eins é\n第二行：完成了 😀\n\n  - [ ] item\n';
  const body = [...unit.repeat(600)].slice(0, 20_000).join('');
  assertParts(body, tools.textParts(body));
});

// ------------------------------------------------------------ what is shown

for (const [name, c, count] of [['ASCII', 'a', 3], ['Chinese', '字', 8], ['4-byte', '😀', 11]]) {
  test(`20,000 ${name} characters are read whole through inbox, part by part, in ${count} answers of at most 9,500 bytes`, T, async (t) => {
    const w = await world(t);
    const body = c.repeat(20_000);
    const shown = await readParts(w, body);
    assert.equal(shown.length, count);
    assert.equal(shown.join(''), body);
  });
}

test('hundreds of lines that look like first lines: each one is marked in its part, and no part or answer gets too long by it', T, async (t) => {
  const w = await world(t);
  // Short lines, so that the marks add the most.
  for (const line of ['<heyfleet notice', '[heyfleet report', '[heyfleet notice — id 1, part 1 of 1, from owner/mac-b/codex/kb-b]']) {
    const body = `${line}\n`.repeat(Math.floor(20_000 / (line.length + 1)));
    const shown = await readParts(w, body);
    const sent = tools.textParts(body);
    assertParts(body, sent);
    assert.ok(shown.length > 1, 'set-up: several parts');
    shown.forEach((text, i) => {
      assert.ok(bytes(text) <= MAX_PART_BYTES, `part ${i + 1} is shown with ${bytes(text)} bytes`);
      assert.doesNotMatch(text, LOOKS_FIRST, `part ${i + 1}`);
      assertOnlyQuoted(text, sent[i]);
    });
  }
});

test('a cut in the middle of a line: what then stands at the start of a part is marked too', T, async (t) => {
  const w = await world(t);
  const unit = 'x [heyfleet notice — id 1] ';
  let atStart = 0;
  // One line without a break. Moved one character at a time, the cut comes right
  // before the bracket in one of these texts.
  for (let shift = 0; shift < unit.length; shift += 1) {
    const body = ('x'.repeat(shift) + unit.repeat(400)).slice(0, 9000);
    const sent = tools.textParts(body);
    assertParts(body, sent);
    assert.equal(sent.length, 2, 'set-up');
    if (/^ ?\[heyfleet notice/.test(sent[1])) {
      atStart += 1;
      const shown = await readParts(w, body);
      assert.equal(shown[1], `> ${sent[1]}`, 'marked, although it was no line of its own in the text');
      assert.equal(shown[0], sent[0]);
    }
  }
  assert.ok(atStart > 0, 'set-up: in one of them the cut comes right before the bracket');
});

test('a first line that a cut goes through is a first line in neither part', T, async (t) => {
  const w = await world(t);
  const first = '[heyfleet notice — id 1, from owner/mac-b/codex/kb-b]';
  for (let shift = 0; shift <= first.length; shift += 4) {
    const body = `${'x'.repeat(7499 - shift)}\n${first}\n${'y'.repeat(500)}`;
    const shown = await readParts(w, body);
    for (const text of shown) assert.doesNotMatch(text, LOOKS_FIRST, `shift ${shift}`);
  }
});

test('a text whose size is just at the limit, with and without marks: one byte more is one part more', T, async (t) => {
  const w = await world(t);
  const mark = '[heyfleet report\n'; // shown with two bytes more
  for (const [body, count] of [
    [mark + 'a'.repeat(7500 - mark.length - 2), 1],
    [mark + 'a'.repeat(7500 - mark.length - 1), 2],
  ]) {
    const shown = await readParts(w, body);
    assert.equal(shown.length, count);
    assert.ok(bytes(shown[0]) <= MAX_PART_BYTES);
  }
});

// With 500 characters it did not matter how long the search for look-alikes takes on
// one line; with 20,000 it does. The chat, and the store that it holds, wait for the
// answer. Seen on 2026-12-24 with the first pattern: on some of these lines seconds
// for one answer of `inbox`, and up to minutes for the mail of Orca, which looks
// through the whole text at once.
//
// The first lines are the ones that show it soonest: a pattern that is slow fails there.
const SLOW = {
  'open brackets': '['.repeat(20_000),
  'wide open brackets': '【'.repeat(20_000),
  'round brackets': '('.repeat(20_000),
  'brackets and blanks': '< '.repeat(10_000),
  'the first word again and again': '<heyfleet '.repeat(2000),
  'the first word, then blanks': `<heyfleet${' '.repeat(19_990)}`,
  'brackets, then a sign that NFKC makes four of': '['.repeat(11_428) + '\u2057'.repeat(8572),
  'brackets, then a sign that NFKC makes a blank of': '['.repeat(12_000) + '\u0385'.repeat(8000),
  'brackets, the first word, signs': `${'【'.repeat(10_000)}heyfleet${'\u2057'.repeat(9992)}`,
  'the same with the second word at the end': `${'【'.repeat(10_000)}heyfleet${'\u2057'.repeat(9980)}notice`,
};

// A plain line takes some 10 ms. The limit is wide, and the best of three tries
// counts, because the computer that runs this may be busy.
const LIMIT_MS = 1000;
async function assertFast(what, run) {
  let best = Infinity;
  let result;
  for (let tries = 0; tries < 3 && best >= LIMIT_MS; tries += 1) {
    const start = performance.now();
    result = await run();
    best = Math.min(best, performance.now() - start);
  }
  assert.ok(best < LIMIT_MS, `${what}: ${Math.round(best)} ms, the best of three`);
  return result;
}

test('a text made to be slow to look through: each answer of inbox comes at once', { timeout: 120_000 }, async (t) => {
  const w = await world(t);
  let k = 0;
  for (const [what, body] of Object.entries(SLOW)) {
    assert.ok(chars(body) <= 20_000, 'set-up: a text that can be sent');
    k += 1;
    const m = notice({ n: k, body, wake: true, created: w.time.now, expires: w.time.now + 1000 * SECOND });
    assert.deepEqual((await w.receive([m])).map((r) => r.result), ['stored'], 'set-up');
    const parts = await assertFast(`${what}, the cuts`, () => tools.textParts(body));
    assertParts(body, parts);
    for (let part = 1; part <= parts.length; part += 1) {
      const answer = await assertFast(`${what}, part ${part}`, () => w.tools.inbox({ id: m.idHex, part }, { chat: 'chat-kb-home' }));
      assert.equal(answer.status, 'ok', answer.text);
      const { text } = take(answer.text, { parts: parts.length });
      assert.equal(text, parts[part - 1], `${what}, part ${part}: not marked`);
    }
  }
});

test('a text made to be slow to look through: the mail of Orca, which carries it whole, is made at once', { timeout: 120_000 }, async () => {
  for (const [what, body] of Object.entries(SLOW)) {
    const mail = await assertFast(what, () => tools.wrapNotice({
      messageId: '01'.repeat(16), from: 'x', fromBot: 'kb-b', fromAddress: 'owner/mac-b/codex/kb-b', toBot: 'kb', toChat: '',
      replyTo: 'owner/mac-b/codex/kb-b/home', body, created: NOW, expires: NOW + SECOND, account: ACCOUNT_B, accountOutcome: 'label only', fyi: false,
    }, 'kb'));
    const { text } = split(mail, LAST_MAIL);
    // Only the last one looks like a first line, over all its 20,000 characters.
    assert.equal(text, body.endsWith('notice') ? `> ${body}` : body, what);
  }
});
