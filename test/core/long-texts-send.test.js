// Long texts, 2026-12-24: a text has at most 20,000 characters (Unicode code
// points), 500 before. A side whose card does not say that it takes long texts
// still gets 500 at most, and `send` says so before anything is queued.
// Spec: secure-messages "Plain, short text only"; identity-and-friends "A card
// says what its side takes".
//
// The numbers and texts are spelled out here and not imported, so a wrong
// constant is caught.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, isCleanText, TOO_LONG } from '../../core/clean-text.js';
import { receiveBatch } from '../../core/receive.js';
import { makeCard, storeCard } from '../../core/directory.js';
import { A, B, C, NOW, DAY, MINUTE, ACCOUNT_B, ADDRESS, SUBSCRIPTION, certs, notice, fakePubSub, outboxRows, messageRows } from './helpers/messages.js';
import { world, sentRows } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const TOO_LONG_TEXT = 'too long: a text has at most 20,000 characters. Put it where both sides can open it and send the link.';
const tooLongFor = (address) =>
  `not sent: too long for ${address}: as far as Heyfleet knows, its version takes 500 characters. Update Heyfleet there and open the app, or put the text where both sides can open it and send the link.`;

// One character of each length in UTF-8: a limit in bytes or in UTF-16 units
// would show in one of them.
const KINDS = [['ASCII', 'a'], ['Chinese', '字'], ['4-byte', '😀']];

// B's newest card on A's store, from a version that says `takes` (null: a card of
// an older version, which says nothing).
function cardSaying(store, who, takes, { now = NOW } = {}) {
  const { card } = makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT_B, now, takes });
  assert.equal(storeCard(store, card).outcome, 'stored', 'set-up: the newer card is kept');
}
const queued = (store) => outboxRows(store).filter((r) => r.kind === 'notice');

// ------------------------------------------------------------ the numbers

test('core/limits.js holds the limits', async () => {
  const limits = await import('../../core/limits.js');
  assert.equal(limits.MAX_CODE_POINTS, 20_000);
  assert.equal(limits.OLD_MAX_CODE_POINTS, 500);
  assert.equal(limits.MAX_ANSWER_BYTES, 9500);
  assert.equal(limits.MAX_PART_BYTES, 7500);
  assert.equal(limits.countBytes(''), 0);
  assert.equal(limits.countBytes('a é 字 😀'), 1 + 1 + 2 + 1 + 3 + 1 + 4);
});

for (const [name, c] of KINDS) {
  test(`a text of 20,000 ${name} characters is clean, one more is not`, () => {
    const full = c.repeat(20_000);
    assert.equal(cleanText(full), full);
    assert.equal(isCleanText(full), true);
    assert.throws(() => cleanText(full + c), (e) => e.message.includes(TOO_LONG_TEXT));
    assert.equal(isCleanText(full + c), false);
  });
}

test('the words for a text that is too long name the new limit', () => {
  assert.equal(TOO_LONG, TOO_LONG_TEXT);
});

// ------------------------------------------------------------ send

for (const [name, c] of KINDS) {
  test(`send takes 20,000 ${name} characters for a side that takes long texts, whole; 20,001 are refused with nothing queued`, T, async (t) => {
    const w = await world(t);
    const body = c.repeat(20_000);
    await w.send({ body });
    assert.deepEqual(queued(w.store).map((r) => r.payload.body), [body], 'the whole text is queued');
    assert.equal(sentRows(w.store).length, 1);

    const out = await w.send({ body: body + c }, { status: 'not-sent' });
    assert.equal(out.text, `not sent: ${TOO_LONG_TEXT}`);
    assert.equal(queued(w.store).length, 1, 'nothing more in the outbox');
    assert.equal(sentRows(w.store).length, 1, 'nothing more in the sent list');
    assert.equal(w.google.messages.length, 1, 'nothing more at Google');
  });
}

test('send counts after cleaning: hidden characters do not make a text too long', T, async (t) => {
  const w = await world(t);
  const body = 'a'.repeat(20_000);
  await w.send({ body: `\u0007${body}\u200B\u0000` });
  assert.deepEqual(queued(w.store).map((r) => r.payload.body), [body]);
});

for (const [name, c] of KINDS) {
  test(`501 ${name} characters to a side of an older version: refused, nothing queued or listed; 500 go as before`, T, async (t) => {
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

test('over 20,000 to a side of an older version: the answer names the limit that no update lifts', T, async (t) => {
  const w = await world(t);
  cardSaying(w.store, B, null);
  assert.equal((await w.send({ body: 'x'.repeat(20_001) }, { status: 'not-sent' })).text, `not sent: ${TOO_LONG_TEXT}`);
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

test('a short text to a side of an older version gets the answer it always got', T, async (t) => {
  const w = await world(t);
  const before = await w.send();
  cardSaying(w.store, B, null);
  const after = await w.send();
  const plain = ({ text, messageId }) => text.replaceAll(messageId, '<id>');
  assert.equal(plain(after), plain(before));
});

// ------------------------------------------------------------ receiving

test('the receiving side stores 20,000 characters of each kind whole, and refuses 20,001 as unclean', T, async (t) => {
  const w = await world(t);
  const bodies = KINDS.map(([, c]) => c.repeat(20_000));
  const over = KINDS.map(([, c]) => c.repeat(20_001));
  const batch = [...bodies, ...over].map((body, i) =>
    notice({ n: 0x21 + i, body, raw: true, created: NOW, expires: NOW + DAY }).pulled);
  const { results } = await receiveBatch({ lease: w.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now: NOW + MINUTE, certs });
  assert.deepEqual(results.map((r) => r.result), [...bodies.map(() => 'stored'), ...over.map(() => 'refused')]);
  assert.deepEqual(messageRows(w.store).filter((r) => r.kind === 'notice').map((r) => r.body), bodies);
});
