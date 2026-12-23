// Tests that a kept friend request (a hello of an identity that the owner did
// not add) goes from the store once it ran out, with no other hello, and stays
// as it is until then.
//
// Written by another author than the code, from the requirement (spec
// identity-and-friends "A friend request that ran out is deleted", 2026-12-23)
// and the interface of core/receive.js. The hellos come in through receiveBatch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addFriend } from '../../core/friends.js';
import { receiveBatch, runInbox, settleWaiting } from '../../core/receive.js';
import {
  A, B, C, NOW, MINUTE, HOUR, DAY, WEEK, SUBSCRIPTION,
  certs, codeRaw, fakePubSub, fakeTime, makeMessage, mid, pendingRows, selfOf, setup, storeCardOf,
} from './helpers/messages.js';

// A's store with one kept hello for each of `hellos`, received at NOW. Gives
// the rows as they were stored.
async function kept(t, ...hellos) {
  const ctx = setup(t, { prefix: 'kept-hello-' });
  const ids = [];
  for (const [i, { from, created, expires }] of hellos.entries()) {
    storeCardOf(ctx.store, from);
    const { pulled, idHex } = makeMessage({ kind: 'hello', from, id: mid(i + 1), created, expires });
    const out = await receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [pulled], now: NOW, certs });
    assert.equal(out.results[0].reason, 'kept', `set-up: ${JSON.stringify(out.results[0])}`);
    ids.push(idHex);
  }
  const rows = pendingRows(ctx.store);
  assert.deepEqual(rows.map((row) => [row.message_id, row.kind]), ids.map((id) => [id, 'kept-hello']), 'set-up: only the kept hellos');
  return { ...ctx, rows };
}
const round = ({ lease }, now) => settleWaiting({ lease, identity: A, now, certs });
const addB = ({ store }, now) => addFriend(store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now }).outcome;

test('a round deletes each kept hello at its own expiry, whoever sent it, and changes nothing before', async (t) => {
  const ctx = await kept(t,
    { from: B, created: NOW, expires: NOW + HOUR },
    { from: C, created: NOW, expires: NOW + 2 * HOUR });
  const [ofB, ofC] = ctx.rows;
  await round(ctx, NOW + HOUR - 1);
  assert.deepEqual(pendingRows(ctx.store), [ofB, ofC], 'one moment before');
  await round(ctx, NOW + HOUR);
  assert.deepEqual(pendingRows(ctx.store), [ofC], 'the first ran out');
  await round(ctx, NOW + 3 * HOUR);
  assert.deepEqual(pendingRows(ctx.store), [], 'both ran out');
});

test('one round deletes the kept hellos of several senders', async (t) => {
  const ctx = await kept(t, { from: B, created: NOW, expires: NOW + HOUR }, { from: C, created: NOW, expires: NOW + HOUR });
  await round(ctx, NOW + DAY);
  assert.deepEqual(pendingRows(ctx.store), []);
});

test('the running mailroom deletes it, though Google has no message for it', async (t) => {
  const ctx = await kept(t, { from: B, created: NOW, expires: NOW + HOUR });
  const time = fakeTime({ start: NOW + MINUTE });
  const controller = new AbortController();
  const seen = [];
  const look = (ms) => () => {
    seen.push(pendingRows(ctx.store));
    time.advance(ms);
    return [];
  };
  const pubsub = fakePubSub({ controller, pulls: [look(HOUR), look(0)] });
  await runInbox({ lease: ctx.lease, pubsub, subscription: SUBSCRIPTION, identity: A, certs, clock: time.clock, sleep: time.sleep, signal: controller.signal });
  assert.deepEqual(seen, [ctx.rows, []], 'there at the first pull, gone at the second');
});

test('after a round one moment before the expiry, adding the code still makes the two friends; after the expiry it does not', async (t) => {
  for (const [at, outcome] of [[NOW + HOUR - 1, 'friend'], [NOW + HOUR, 'added']]) {
    await t.test(outcome, async (t) => {
      const ctx = await kept(t, { from: B, created: NOW, expires: NOW + HOUR });
      await round(ctx, at);
      assert.equal(addB(ctx, at), outcome);
    });
  }
});

// The sender's times are not this computer's: only the stored expiry counts.
for (const [what, created, expires, storedExpiry] of [
  ['6 days behind', NOW - 6 * DAY, NOW + HOUR, NOW + HOUR],
  ['30 days ahead', NOW + 30 * DAY, NOW + 31 * DAY, NOW + WEEK],
]) {
  test(`a sender whose clock is ${what}: the hello stays as it is until its stored expiry`, async (t) => {
    const ctx = await kept(t, { from: B, created, expires });
    assert.deepEqual([ctx.rows[0].created, ctx.rows[0].expires], [created, storedExpiry], 'set-up: what is stored');
    for (const now of [NOW, storedExpiry - 1]) {
      await round(ctx, now);
      assert.deepEqual(pendingRows(ctx.store), ctx.rows, `${storedExpiry - now} ms before`);
    }
    await round(ctx, storedExpiry);
    assert.deepEqual(pendingRows(ctx.store), []);
  });
}
