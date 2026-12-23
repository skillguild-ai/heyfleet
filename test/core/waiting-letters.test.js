// Tests of the limits on hellos and accepts that wait for their sender's card
// (2026-12-22). Nothing about such a letter is verified yet, so anybody who can
// publish could fill the table: at most 1,000 unexpired ones wait, hellos and
// accepts together, and none whose opened plaintext is over 8,192 bytes.
// Spec: openspec/specs/identity-and-friends/spec.md "Mutual friend add";
//   docs/design.md "Friend states" (cards for hellos and accepts).
// The waiting rows of others are written straight into `pending`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idText, isFriend } from '../../core/friends.js';
import * as receive from '../../core/receive.js';
import {
  A, B, C, T0, NOW, MINUTE, HOUR, DAY, WEEK, ACCOUNT_B, ADDRESS, SUBSCRIPTION, certs,
  mid, frame, makeMessage, makeToken, redeliver, setup, storeCardOf, addOnly,
  messageRows, pendingRows, fakePubSub, acks,
} from './helpers/messages.js';
import { putCard } from './helpers/peers.js';

// Written out here, so the file loads and each test tells its own failure
// where the exports are missing.
const MAX = 1000;
const MAX_BYTES = 8192;
const T = { timeout: 60_000 };

const receiveBatch = (ctx, ps, batch, now = NOW) =>
  receive.receiveBatch({ lease: ctx.lease, pubsub: ps, subscription: SUBSCRIPTION, identity: A, batch, now, certs });
const settle = (ctx, now = NOW + MINUTE) => receive.settleWaiting({ lease: ctx.lease, identity: A, now, certs });

// `count` rows of `kinds` in turn, each from another sender, in one transaction.
let seeded = 0;
function seed(store, count, { kinds = ['waiting-hello', 'waiting-accept'], expires = T0 + WEEK } = {}) {
  const insert = store.db.prepare(
    'INSERT INTO pending (message_id, kind, from_id, created, expires, data) VALUES (?, ?, ?, ?, ?, ?)',
  );
  store.db.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < count; i++) {
    seeded += 1;
    const from = Buffer.alloc(16, 0x77);
    from.writeUInt32BE(seeded, 0);
    const id = Buffer.alloc(16, 0x88);
    id.writeUInt32BE(seeded, 0);
    insert.run(id.toString('hex'), kinds[i % kinds.length], idText(from), T0, expires, Buffer.from('{}'));
  }
  store.db.exec('COMMIT');
}

const letter = (kind, n, over = {}) =>
  makeMessage({ kind, id: mid(n), ackId: `ack-${n}`, created: T0, expires: T0 + 2 * DAY, ...over });
const rowOf = (store, m) => pendingRows(store).filter((r) => r.message_id === m.idHex);
const auditOf = (store, m) => store.auditLog().filter((l) => l.id === m.idHex).map((l) => l.result);

async function assertRefused(ctx, m, reason, now = NOW) {
  const before = pendingRows(ctx.store).length;
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled], now);
  assert.equal(out.results[0].result, 'refused', JSON.stringify(out.results[0]));
  assert.equal(out.results[0].reason, reason);
  assert.equal(out.counts.refused, 1);
  assert.equal(out.counts.waiting, 0);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [[m.pulled.ackId]], 'acknowledged');
  assert.equal(auditOf(ctx.store, m).at(-1), `refused: ${reason}`);
  assert.deepEqual(rowOf(ctx.store, m), [], 'no pending row');
  assert.equal(pendingRows(ctx.store).length, before);
  assert.deepEqual(messageRows(ctx.store).filter((r) => r.message_id === m.idHex), [], 'no message row');
}

async function assertWaits(ctx, m, now = NOW) {
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [m.pulled], now);
  assert.equal(out.results[0].result, 'waiting', JSON.stringify(out.results[0]));
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [[m.pulled.ackId]], 'acknowledged');
  assert.equal(auditOf(ctx.store, m).at(-1), 'waiting for card');
  assert.deepEqual(rowOf(ctx.store, m).map((r) => r.kind), [`waiting-${m.pulled.attributes.k}`]);
}

test('core/receive.js exports the two limits: 1,000 letters and 8,192 bytes', () => {
  assert.equal(receive.MAX_WAITING_LETTERS, MAX);
  assert.equal(receive.MAX_WAITING_LETTER_BYTES, MAX_BYTES);
});

// ------------------------------------------------------------ how many

for (const [what, kinds] of [
  ['hellos and accepts', undefined],
  ['hellos', ['waiting-hello']],
  ['accepts', ['waiting-accept']],
]) {
  test(`with 1,000 ${what} waiting, a hello and an accept with no card are refused full`, T, async (t) => {
    const ctx = setup(t, { prefix: 'waiting-' });
    seed(ctx.store, MAX, { kinds });
    await assertRefused(ctx, letter('hello', 1), 'full');
    await assertRefused(ctx, letter('accept', 2), 'full');
  });
}

test('with 999 waiting the next one waits, and the one after it in the same batch is refused full', T, async (t) => {
  const ctx = setup(t, { prefix: 'waiting-' });
  seed(ctx.store, MAX - 1);
  const first = letter('accept', 1);
  const second = letter('hello', 2, { from: C });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [first.pulled, second.pulled]);
  assert.deepEqual(out.results.map((r) => [r.result, r.reason]), [['waiting', null], ['refused', 'full']]);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2']]);
  assert.equal(rowOf(ctx.store, first).length, 1);
  assert.equal(rowOf(ctx.store, second).length, 0);
});

test('a hello whose sender has only an expired card is refused full like one with no card', T, async (t) => {
  const ctx = setup(t, { prefix: 'waiting-' });
  putCard(ctx.store, B, { now: T0 - 2 * DAY, lifetimeMs: DAY });
  seed(ctx.store, MAX);
  await assertRefused(ctx, letter('hello', 1), 'full');
});

test('a waiting row stops to count at its expiry; then the same hello, delivered again, waits and is applied with the card', T, async (t) => {
  const ctx = setup(t, { prefix: 'waiting-' });
  seed(ctx.store, 1, { expires: T0 + HOUR });
  seed(ctx.store, MAX - 1);
  addOnly(ctx.store, B);
  const m = letter('hello', 1);
  await assertRefused(ctx, m, 'full', T0 + HOUR - 1);
  await assertWaits(ctx, { ...m, pulled: redeliver(m.pulled, 'ack-again') }, T0 + HOUR);
  // All places are taken again.
  await assertRefused(ctx, letter('hello', 2, { from: C }), 'full', T0 + HOUR);

  // With the card the waiting one is applied, which gives a place free.
  storeCardOf(ctx.store, B);
  const settled = await settle(ctx, T0 + HOUR + MINUTE);
  assert.equal(settled.applied, 1);
  assert.equal(isFriend(ctx.store, B.id), true);
  await assertWaits(ctx, letter('hello', 2, { from: C, ackId: 'ack-2b' }), T0 + HOUR + MINUTE);
});

test('expired waiting rows, kept hellos, waiting notices and pending rotates take no place', T, async (t) => {
  const ctx = setup(t, { prefix: 'waiting-' });
  seed(ctx.store, MAX - 1);
  seed(ctx.store, 20, { expires: NOW });
  seed(ctx.store, 20, { expires: NOW - 1 });
  seed(ctx.store, 30, { kinds: ['kept-hello', 'waiting-notice', 'pending-rotate'] });
  await assertWaits(ctx, letter('hello', 1));
  await assertRefused(ctx, letter('hello', 2, { from: C }), 'full');
});

test('with 1,000 waiting, a hello and an accept whose senders have a current card are applied', T, async (t) => {
  const ctx = setup(t, { prefix: 'waiting-' });
  seed(ctx.store, MAX);
  storeCardOf(ctx.store, B);
  storeCardOf(ctx.store, C);
  const request = Buffer.from(addOnly(ctx.store, C), 'hex');
  const out = await receiveBatch(ctx, fakePubSub(), [
    letter('hello', 1).pulled,
    letter('accept', 2, { from: C, payload: { request } }).pulled,
  ]);
  assert.deepEqual(out.results.map((r) => [r.result, r.reason]), [['applied', 'kept'], ['applied', 'friend']]);
  assert.equal(isFriend(ctx.store, C.id), true);
});

test('with 1,000 waiting, one of them delivered again is a duplicate, not refused', T, async (t) => {
  const ctx = setup(t, { prefix: 'waiting-' });
  seed(ctx.store, MAX - 1);
  const m = letter('hello', 1);
  await assertWaits(ctx, m);
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [redeliver(m.pulled, 'ack-again')]);
  assert.deepEqual([out.results[0].result, out.results[0].reason], ['duplicate', null]);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-again']]);
  assert.equal(rowOf(ctx.store, m).length, 1);
});

// ------------------------------------------------------------ how large

// A letter whose plaintext has exactly `size` bytes: the token part is padded.
// The plaintext holds the signed bytes, both signatures (64 and 3,309 bytes)
// and the token, each after a length of 4 bytes.
function letterOf(size, kind, n, over = {}) {
  const token = (signed) => 'x'.repeat(size - frame(signed, Buffer.alloc(64), Buffer.alloc(3309), Buffer.alloc(0)).length);
  const m = letter(kind, n, { token, ...over });
  assert.equal(m.plaintext.length, size, 'set-up: the size of the plaintext');
  return m;
}

for (const kind of ['hello', 'accept']) {
  test(`${kind} with no card: 8,192 bytes wait, 8,193 are refused too-large, also when delivered again`, T, async (t) => {
    const ctx = setup(t, { prefix: 'waiting-' });
    const fits = letterOf(MAX_BYTES, kind, 1);
    await assertWaits(ctx, fits);
    assert.ok(Buffer.from(rowOf(ctx.store, fits)[0].data).equals(fits.plaintext), 'the whole plaintext is kept');
    const over = letterOf(MAX_BYTES + 1, kind, 2);
    await assertRefused(ctx, over, 'too-large');
    await assertRefused(ctx, { ...over, pulled: redeliver(over.pulled, 'ack-again') }, 'too-large');
    await assertRefused(ctx, letterOf(200_000, kind, 3), 'too-large');
  });
}

test('the size counts only for a letter that would wait: with the card there, a larger hello is applied', T, async (t) => {
  const ctx = setup(t, { prefix: 'waiting-' });
  const m = letterOf(MAX_BYTES + 1, 'hello', 1);
  await assertRefused(ctx, m, 'too-large');
  storeCardOf(ctx.store, B);
  const out = await receiveBatch(ctx, fakePubSub(), [redeliver(m.pulled, 'ack-again')]);
  assert.deepEqual([out.results[0].result, out.results[0].reason], ['applied', 'kept']);
});

for (const [what, account] of [
  ['the label of a robot account', ACCOUNT_B],
  ['a label of 320 characters', `${'a'.repeat(308)}@example.com`],
]) {
  test(`a real hello with ${what} and a Google ID token waits, and is applied once the card is here`, T, async (t) => {
    const ctx = setup(t, { prefix: 'waiting-' });
    addOnly(ctx.store, B);
    const m = letter('hello', 1, { account, token: (signed) => makeToken({ signed, email: account }) });
    await assertWaits(ctx, m);
    putCard(ctx.store, B, { address: ADDRESS.get(B), account });
    assert.deepEqual(await settle(ctx), { applied: 1, refused: 0, expired: 0 });
    assert.equal(isFriend(ctx.store, B.id), true);
    const line = ctx.store.auditLog().at(-1);
    assert.deepEqual([line.id, line.account, line.outcome, line.result], [m.idHex, account, 'verified by Google', 'friend']);
  });
}
