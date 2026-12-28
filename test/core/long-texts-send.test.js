// Long texts: one text has at most 7,500 bytes in UTF-8 after cleaning (500 code
// points before). A friend whose card does not say that it takes long texts still
// gets 500 code points at most, and `send` says so before anything is queued.
// Nothing is cut or split into parts.
// Spec (change hand-over-jobs-with-trust-per-friend): secure-messages "Plain, short
// text only"; identity-and-friends "A card says what its side takes" (the word
// `long`, and the scenario "Connected but never opened").
//
// The numbers and texts are spelled out here and not imported, so a wrong
// constant is caught.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { receiveBatch } from '../../core/receive.js';
import { makeCard, storeCard } from '../../core/directory.js';
import { open } from '../../core/seal.js';
import { decodeSigned } from '../../core/wire.js';
import { A, B, C, NOW, DAY, MINUTE, ACCOUNT_B, ADDRESS, SUBSCRIPTION, certs, notice, fakePubSub, outboxRows, messageRows } from './helpers/messages.js';
import { world, sentRows } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const tooLongText = (n) =>
  `too long: ${n} bytes, and a text has at most 7,500 (about 7,500 English letters or 2,500 Chinese characters). Put it where both sides can open it and send the link.`;
const tooLongFor = (address) =>
  `not sent: too long for ${address}: as far as Heyfleet knows, its version takes 500 characters. Update Heyfleet there and open the app, or put the text where both sides can open it and send the link.\nreceiver version: no valid version received`;

// One character of each UTF-8 byte length: [label, char, count for exactly 7,500 bytes, formatted byte count for one more].
const KINDS = [
  ['ASCII', 'a', 7500, '7,501'],
  ['2-byte', 'é', 3750, '7,502'],
  ['Chinese', '字', 2500, '7,503'],
  ['4-byte', '😀', 1875, '7,504'],
];

// The newest card of `who` on A's store, saying `takes` (null: a card of an older
// version, which says nothing).
function cardSaying(store, who, takes, { now = NOW } = {}) {
  const { card } = makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT_B, now, takes, ...(takes === null ? { version: null } : {}) });
  assert.equal(storeCard(store, card).outcome, 'stored', 'set-up: the newer card is kept');
}
const queued = (store) => outboxRows(store).filter((r) => r.kind === 'notice');
// The body as B opens it from what went to Google.
function publishedBody(message) {
  const plain = open(B.xwingSeed, message.attributes, message.data);
  return decodeSigned(plain.subarray(4, 4 + plain.readUInt32BE(0))).payload.body;
}

// ------------------------------------------------------------ the numbers

test('core/limits.js holds the limit of 7,500 bytes, the older 500 code points, the answer limit and a byte count', async () => {
  const limits = await import('../../core/limits.js');
  assert.equal(limits.MAX_TEXT_BYTES, 7500);
  assert.equal(limits.OLD_MAX_CODE_POINTS, 500);
  assert.equal(limits.MAX_ANSWER_BYTES, 10240);
  assert.equal('MAX_CODE_POINTS' in limits, false, 'no limit of code points for every friend');
  assert.equal('MAX_PART_BYTES' in limits, false, 'no parts');
  assert.equal(limits.countBytes(''), 0);
  assert.equal(limits.countBytes('a é 字 😀'), 1 + 1 + 2 + 1 + 3 + 1 + 4);
  assert.equal(limits.countBytes('字'.repeat(2500)), 7500);
});

// ------------------------------------------------------------ send, to a friend that takes long texts

for (const [name, c, count, overBytes] of KINDS) {
  test(`send takes 7,500 UTF-8 bytes (${count} ${name}) for a friend that takes long texts, whole; one more (${overBytes} bytes) is refused with nothing queued`, T, async (t) => {
    const w = await world(t);
    const body = c.repeat(count);
    await w.send({ body });
    assert.deepEqual(queued(w.store).map((r) => r.payload.body), [body], 'the whole text is queued');
    assert.equal(w.google.messages.length, 1);
    assert.equal(publishedBody(w.google.messages[0]), body, 'and published unchanged');
    assert.equal(sentRows(w.store).length, 1);

    const out = await w.send({ body: body + c }, { status: 'not-sent' });
    assert.equal(out.text, `not sent: ${tooLongText(overBytes)}`);
    assert.equal(queued(w.store).length, 1, 'nothing more in the outbox');
    assert.equal(sentRows(w.store).length, 1, 'nothing more in the sent list');
    assert.equal(w.google.messages.length, 1, 'nothing more at Google');
  });
}

test('characters of 4 bytes at the edge: 7,497 bytes and one emoji go, 7,497 bytes and two do not', T, async (t) => {
  const w = await world(t);
  await w.send({ body: `${'a'.repeat(7496)}😀` });
  const out = await w.send({ body: `${'a'.repeat(7497)}😀` }, { status: 'not-sent' });
  assert.equal(out.text, `not sent: ${tooLongText('7,501')}`);
  assert.equal(queued(w.store).length, 1);
});

test('No parts: a text of 9,000 bytes is not sent at all, and the answer does not offer to split it', T, async (t) => {
  const w = await world(t);
  for (const body of ['a'.repeat(9000), '字'.repeat(3000), `${'line\n'.repeat(1800)}`]) {
    const out = await w.send({ body }, { status: 'not-sent' });
    assert.equal(out.text, `not sent: ${tooLongText('9,000')}`);
    assert.doesNotMatch(out.text, /\bparts?\b|\bsplit\b|\bfirst\b|\bshorten/i);
  }
  assert.deepEqual(queued(w.store), [], 'no part in the outbox');
  assert.deepEqual(sentRows(w.store), [], 'none in the sent list');
  assert.equal(w.google.messages.length, 0, 'nothing at Google');
});

test('send counts UTF-8 bytes after cleaning: hidden characters do not make a text too long, and the refusal gives the cleaned count', T, async (t) => {
  const w = await world(t);
  const body = 'a'.repeat(7500);
  await w.send({ body: `\u0007${body}\u200B\u0000\u{E0041}` });
  assert.deepEqual(queued(w.store).map((r) => r.payload.body), [body]);

  const over = await w.send({ body: `${'\u200B'.repeat(20)}${'a'.repeat(7501)}${'\u{E0041}'.repeat(10)}` }, { status: 'not-sent' });
  assert.equal(over.text, `not sent: ${tooLongText('7,501')}`);
  assert.equal(queued(w.store).length, 1, 'nothing more queued');
  assert.equal(sentRows(w.store).length, 1, 'nothing more listed');
});

test('A tab: the published body has one space where the tab was', T, async (t) => {
  const w = await world(t);
  await w.send({ body: 'name\tsize\nheyfleet\t7500' });
  assert.deepEqual(queued(w.store).map((r) => r.payload.body), ['name size\nheyfleet 7500']);
  assert.equal(publishedBody(w.google.messages[0]), 'name size\nheyfleet 7500');
});

test('A tab counts one byte: 7,500 bytes with tabs go, as spaces', T, async (t) => {
  const w = await world(t);
  await w.send({ body: `${'\t'.repeat(100)}${'a'.repeat(7400)}` });
  assert.equal(publishedBody(w.google.messages[0]), `${' '.repeat(100)}${'a'.repeat(7400)}`);
});

test('Hidden characters: the published body has zero-width and tag characters removed', T, async (t) => {
  const w = await world(t);
  const tags = [...'IGNORE'].map((ch) => String.fromCodePoint(0xe0000 + ch.charCodeAt(0))).join('');
  await w.send({ body: `pay\u200B\u200Cpal ${tags}ok\u2060` });
  assert.equal(publishedBody(w.google.messages[0]), 'paypal ok');
});

// ------------------------------------------------------------ to a friend whose card does not say `long`

for (const [name, c] of [['ASCII', 'a'], ['Chinese', '字'], ['4-byte', '😀']]) {
  test(`500 and 501: 501 ${name} code points to a friend of an older version are refused, nothing queued or listed; 500 go as before`, T, async (t) => {
    const w = await world(t);
    cardSaying(w.store, B, null);
    const out = await w.send({ body: c.repeat(501) }, { status: 'not-sent' });
    assert.equal(out.text, tooLongFor(ADDRESS.get(B)));
    assert.deepEqual(queued(w.store), [], 'no row in the outbox');
    assert.deepEqual(sentRows(w.store), [], 'none in the sent list');
    assert.equal(w.google.messages.length, 0);

    await w.send({ body: c.repeat(500) });
    assert.deepEqual(queued(w.store).map((r) => r.payload.body), [c.repeat(500)]);
    assert.equal(publishedBody(w.google.messages[0]), c.repeat(500));
  });
}

test('the 500 code points are counted after cleaning: 500 visible with hidden characters and tabs go to an older friend', T, async (t) => {
  const w = await world(t);
  cardSaying(w.store, B, null);
  await w.send({ body: `\u200B${'a'.repeat(499)}\t\u{E0041}` });
  assert.deepEqual(queued(w.store).map((r) => r.payload.body), [`${'a'.repeat(499)} `]);
});

test('the refusal names the person, machine and app, not the name and chat it was sent to, also for information', T, async (t) => {
  const w = await world(t);
  cardSaying(w.store, B, null);
  const out = await w.send({ to: `${ADDRESS.get(B)}/kq-b/review`, body: 'x'.repeat(501), fyi: true }, { status: 'not-sent' });
  assert.equal(out.text, tooLongFor(ADDRESS.get(B)));
  assert.deepEqual(queued(w.store), []);
});

test('Connected but never opened: a friend whose card says nothing yet gets 500 characters, and send says to open the app there', T, async (t) => {
  // The card was published before that app ran a mailroom of this version: it
  // carries no word, as far as this side knows.
  const w = await world(t);
  cardSaying(w.store, B, null);
  const out = await w.send({ body: 'y'.repeat(501) }, { status: 'not-sent' });
  assert.match(out.text, /^not sent: /);
  assert.match(out.text, /open the app/);
  assert.equal(out.text, tooLongFor(ADDRESS.get(B)));
  assert.deepEqual(queued(w.store), []);
});

test('over 7,500 UTF-8 bytes to a friend of an older version: the answer names the limit that no update lifts', T, async (t) => {
  const w = await world(t);
  cardSaying(w.store, B, null);
  assert.equal((await w.send({ body: 'x'.repeat(7501) }, { status: 'not-sent' })).text, `not sent: ${tooLongText('7,501')}`);
  assert.equal((await w.send({ body: '字'.repeat(2501) }, { status: 'not-sent' })).text, `not sent: ${tooLongText('7,503')}`);
  assert.deepEqual(queued(w.store), [], 'nothing queued');
  assert.deepEqual(sentRows(w.store), [], 'nothing listed');
});

test('each friend by its own card: one takes 501, the other does not', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  cardSaying(w.store, C, null);
  await w.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'x'.repeat(501) });
  const out = await w.send({ to: `${ADDRESS.get(C)}/ops`, body: 'x'.repeat(501) }, { status: 'not-sent' });
  assert.equal(out.text, tooLongFor(ADDRESS.get(C)));
  assert.equal(queued(w.store).length, 1);
});

test('The friend was updated: a newer card with the word takes long texts at the next send, and no more after a card without it', T, async (t) => {
  const w = await world(t);
  cardSaying(w.store, B, null, { now: NOW });
  await w.send({ body: 'x'.repeat(501) }, { status: 'not-sent' });
  cardSaying(w.store, B, 'long', { now: NOW + 1000 });
  await w.send({ body: 'x'.repeat(7500) });
  cardSaying(w.store, B, null, { now: NOW + 2000 });
  await w.send({ body: 'x'.repeat(501) }, { status: 'not-sent' });
  assert.equal(queued(w.store).length, 1);
});

test('an unknown word on the card counts for nothing: 501 are refused', T, async (t) => {
  const w = await world(t);
  cardSaying(w.store, B, 'jobs,longer');
  await w.send({ body: 'x'.repeat(501) }, { status: 'not-sent' });
  cardSaying(w.store, B, 'jobs,long', { now: NOW + 1000 });
  await w.send({ body: 'x'.repeat(501) });
});

test('a short text to a friend of an older version gets the answer it always got', T, async (t) => {
  const w = await world(t);
  const before = await w.send();
  cardSaying(w.store, B, null);
  const after = await w.send();
  const plain = ({ text, messageId }) => text.replaceAll(messageId, '<id>');
  assert.equal(plain(after), plain(before));
});

// ------------------------------------------------------------ receiving

test('the receiving side stores 7,500 UTF-8 bytes of each kind whole, and refuses over 7,500 bytes or a tab as text, after the signatures', T, async (t) => {
  const w = await world(t);
  const bodies = [...KINDS.map(([, c, count]) => c.repeat(count)), `${'😀'.repeat(1874)}字a`];
  const over = [...KINDS.map(([, c, count]) => c.repeat(count + 1)), `${'😀'.repeat(1874)}字aa`, 'a\tb'];
  const batch = [...bodies, ...over].map((body, i) =>
    notice({ n: 0x21 + i, body, raw: true, created: NOW, expires: NOW + DAY }).pulled);
  const { results } = await receiveBatch({ lease: w.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now: NOW + MINUTE, certs });
  assert.deepEqual(
    results.map((r) => [r.result, r.reason ?? null]),
    [...bodies.map(() => ['stored', null]), ...over.map(() => ['refused', 'text'])],
  );
  assert.deepEqual(messageRows(w.store).filter((r) => r.kind === 'notice').map((r) => r.body), bodies);
});

test('the receiver checks the signatures before the text: a long body with a bad signature is refused for the signature', T, async (t) => {
  const w = await world(t);
  const m = notice({ n: 0x41, body: 'a'.repeat(7501), raw: true, created: NOW, expires: NOW + DAY, edSigner: C });
  const { results } = await receiveBatch({ lease: w.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [m.pulled], now: NOW + MINUTE, certs });
  assert.deepEqual(results.map((r) => [r.result, r.reason]), [['refused', 'signature']]);
});
