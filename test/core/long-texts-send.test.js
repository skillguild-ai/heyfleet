// Long texts, 2026-12-24: one text has at most 7,500 bytes in UTF-8 after
// cleaning (500 characters before). A side whose card does not say that it
// takes long texts still gets 500 code points at most, and `send` says so
// before anything is queued.
// Spec: secure-messages "Plain, short text only"; identity-and-friends "A card
// says what its side takes".
//
// The numbers and texts are spelled out here and not imported, so a wrong
// constant is caught.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cleanTextMod from '../../core/clean-text.js';
import { receiveBatch } from '../../core/receive.js';
import { makeCard, storeCard } from '../../core/directory.js';
import { A, B, C, NOW, DAY, MINUTE, ACCOUNT_B, ADDRESS, SUBSCRIPTION, certs, notice, fakePubSub, outboxRows, messageRows } from './helpers/messages.js';
import { world, sentRows } from './helpers/read-report.js';

const { cleanText, isCleanText, tooLong } = cleanTextMod;
const T = { timeout: 30_000 };
const tooLongText = (n) =>
  `too long: ${n} bytes, and a text has at most 7,500 (about 7,500 English letters or 2,500 Chinese characters). Put it where both sides can open it and send the link.`;
const tooLongFor = (address) =>
  `not sent: too long for ${address}: as far as Heyfleet knows, its version takes 500 characters. Update Heyfleet there and open the app, or put the text where both sides can open it and send the link.`;

// One character of each UTF-8 byte length: [label, char, exact count for 7,500 bytes, formatted byte count for +1 char].
const KINDS = [
  ['ASCII', 'a', 7500, '7,501'],
  ['2-byte', 'é', 3750, '7,502'],
  ['Chinese', '字', 2500, '7,503'],
  ['4-byte', '😀', 1875, '7,504'],
];

// B's newest card on A's store, from a version that says `takes` (null: a card of
// an older version, which says nothing).
function cardSaying(store, who, takes, { now = NOW } = {}) {
  const { card } = makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT_B, now, takes });
  assert.equal(storeCard(store, card).outcome, 'stored', 'set-up: the newer card is kept');
}
const queued = (store) => outboxRows(store).filter((r) => r.kind === 'notice');

// ------------------------------------------------------------ the numbers

test('core/limits.js holds one text limit of 7,500 bytes and the older 500-code-point limit, with no parts constant', async () => {
  const limits = await import('../../core/limits.js');
  assert.equal(limits.MAX_TEXT_BYTES, 7500);
  assert.equal(limits.OLD_MAX_CODE_POINTS, 500);
  assert.equal('MAX_CODE_POINTS' in limits, false, 'MAX_CODE_POINTS was removed');
  assert.equal('MAX_PART_BYTES' in limits, false, 'MAX_PART_BYTES was removed');
  assert.equal(limits.countBytes(''), 0);
  assert.equal(limits.countBytes('a é 字 😀'), 1 + 1 + 2 + 1 + 3 + 1 + 4);
});

for (const [name, c, count, overBytes] of KINDS) {
  test(`a text of 7,500 UTF-8 bytes (${count} ${name} characters) is clean, one character more (${overBytes} bytes) is not`, () => {
    const full = c.repeat(count);
    assert.equal(cleanText(full), full);
    assert.equal(isCleanText(full), true);
    assert.throws(() => cleanText(full + c), { code: 'HEYFLEET_TEXT', message: tooLongText(overBytes) });
    assert.equal(isCleanText(full + c), false);
  });
}

test('tooLong formats the UTF-8 byte count with thousands commas, and TOO_LONG is removed', () => {
  assert.equal(typeof tooLong, 'function', 'tooLong is exported');
  assert.equal('TOO_LONG' in cleanTextMod, false, 'TOO_LONG was removed');
  assert.equal(tooLong(7501), tooLongText('7,501'));
  assert.equal(tooLong(9120), tooLongText('9,120'));
  assert.equal(tooLong(12345), tooLongText('12,345'));
});

// ------------------------------------------------------------ send

for (const [name, c, count, overBytes] of KINDS) {
  test(`send takes 7,500 UTF-8 bytes (${count} ${name}) for a side that takes long texts, whole; one more (${overBytes} bytes) is refused with nothing queued`, T, async (t) => {
    const w = await world(t);
    const body = c.repeat(count);
    await w.send({ body });
    assert.deepEqual(queued(w.store).map((r) => r.payload.body), [body], 'the whole text is queued');
    assert.equal(sentRows(w.store).length, 1);

    const out = await w.send({ body: body + c }, { status: 'not-sent' });
    assert.equal(out.text, `not sent: ${tooLongText(overBytes)}`);
    assert.equal(queued(w.store).length, 1, 'nothing more in the outbox');
    assert.equal(sentRows(w.store).length, 1, 'nothing more in the sent list');
    assert.equal(w.google.messages.length, 1, 'nothing more at Google');
  });
}

test('send counts UTF-8 bytes after cleaning: hidden characters do not make a text too long, and refusal reports the cleaned count', T, async (t) => {
  const w = await world(t);
  const body = 'a'.repeat(7500);
  await w.send({ body: `\u0007${body}\u200B\u0000\u{E0041}` });
  assert.deepEqual(queued(w.store).map((r) => r.payload.body), [body]);

  const over = await w.send({ body: `${'\u200B'.repeat(20)}${'a'.repeat(7501)}${'\u{E0041}'.repeat(10)}` }, { status: 'not-sent' });
  assert.equal(over.text, `not sent: ${tooLongText('7,501')}`);
  assert.equal(queued(w.store).length, 1, 'nothing more queued');
  assert.equal(sentRows(w.store).length, 1, 'nothing more listed');
});

for (const [name, c] of [['ASCII', 'a'], ['Chinese', '字'], ['4-byte', '😀']]) {
  test(`501 ${name} code points to a side of an older version: refused, nothing queued or listed; 500 go as before`, T, async (t) => {
    const w = await world(t);
    cardSaying(w.store, B, null);
    const out = await w.send({ body: c.repeat(501) }, { status: 'not-sent' });
    assert.equal(out.text, tooLongFor(ADDRESS.get(B)));
    assert.deepEqual(queued(w.store), [], 'no row in the outbox');
    assert.deepEqual(sentRows(w.store), [], 'none in the sent list');
    assert.equal(w.google.messages.length, 0);

    await w.send({ body: c.repeat(500) });
    assert.deepEqual(queued(w.store).map((r) => r.payload.body), [c.repeat(500)]);
  });
}

test('the refusal names the person, machine and app, not the name and chat it was sent to', T, async (t) => {
  const w = await world(t);
  cardSaying(w.store, B, null);
  const out = await w.send({ to: `${ADDRESS.get(B)}/kb-b/review`, body: 'x'.repeat(501), fyi: true }, { status: 'not-sent' });
  assert.equal(out.text, tooLongFor(ADDRESS.get(B)));
});

test('over 7,500 UTF-8 bytes to a side of an older version: the answer names the limit that no update lifts', T, async (t) => {
  const w = await world(t);
  cardSaying(w.store, B, null);
  assert.equal((await w.send({ body: 'x'.repeat(7501) }, { status: 'not-sent' })).text, `not sent: ${tooLongText('7,501')}`);
  assert.equal((await w.send({ body: '字'.repeat(2501) }, { status: 'not-sent' })).text, `not sent: ${tooLongText('7,503')}`);
  assert.deepEqual(queued(w.store), [], 'nothing queued');
  assert.deepEqual(sentRows(w.store), [], 'nothing listed');
});

test('each side by its own card: one takes 501, the other does not', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  cardSaying(w.store, C, null);
  await w.send({ to: `${ADDRESS.get(B)}/kb-b`, body: 'x'.repeat(501) });
  const out = await w.send({ to: `${ADDRESS.get(C)}/ops`, body: 'x'.repeat(501) }, { status: 'not-sent' });
  assert.equal(out.text, tooLongFor(ADDRESS.get(C)));
  assert.equal(queued(w.store).length, 1);
});

test('a side that updates (a newer card with the word) takes long texts at the next send, and no more after a card without it', T, async (t) => {
  const w = await world(t);
  cardSaying(w.store, B, null, { now: NOW });
  await w.send({ body: 'x'.repeat(501) }, { status: 'not-sent' });
  cardSaying(w.store, B, 'long', { now: NOW + 1000 });
  await w.send({ body: 'x'.repeat(501) });
  cardSaying(w.store, B, null, { now: NOW + 2000 });
  await w.send({ body: 'x'.repeat(501) }, { status: 'not-sent' });
  assert.equal(queued(w.store).length, 1);
});

test('a short fyi notice to a side of an older version gets the answer it always got; a job adds the no-jobs line', T, async (t) => {
  const w = await world(t);
  const beforeFyi = await w.send({ fyi: true });
  cardSaying(w.store, B, null);
  const afterFyi = await w.send({ fyi: true });
  const plain = ({ text, messageId }) => text.replaceAll(messageId, '<id>');
  assert.equal(plain(afterFyi), plain(beforeFyi));

  const afterJob = await w.send({ body: 'please check' });
  assert.ok(
    afterJob.text.includes('As far as Heyfleet knows, the version there starts work only through an issue or pull request that the message links, and it reports no end.'),
    afterJob.text,
  );
});

// ------------------------------------------------------------ receiving

test('the receiving side stores 7,500 UTF-8 bytes of each kind whole, and refuses over 7,500 bytes as unclean (reason text)', T, async (t) => {
  const w = await world(t);
  const bodies = [...KINDS.map(([, c, count]) => c.repeat(count)), '😀'.repeat(1874) + '字' + 'a'];
  const over = [...KINDS.map(([, c, count]) => c.repeat(count + 1)), '😀'.repeat(1874) + '字' + 'aa'];
  const batch = [...bodies, ...over].map((body, i) =>
    notice({ n: 0x21 + i, body, raw: true, created: NOW, expires: NOW + DAY }).pulled);
  const { results } = await receiveBatch({ lease: w.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now: NOW + MINUTE, certs });
  assert.deepEqual(
    results.map((r) => [r.result, r.reason ?? null]),
    [...bodies.map(() => ['stored', null]), ...over.map(() => ['refused', 'text'])],
  );
  assert.deepEqual(messageRows(w.store).filter((r) => r.kind === 'notice').map((r) => r.body), bodies);
});
