// Tests of `heyfleet connect`: it makes every two identities set up on this
// Mac friends, on both sides, from their own files (core/connect.js, and
// connectFriend in core/friends.js).
// Written from the requirement (spec identity-and-friends "Connect every
// identity on one machine"); expected values come from there.
//
// Everything is real but Google: setup, stores, tools, publisher, receiver,
// mailroom and rotate run in a temporary home, with the fake gcloud and the
// fake Pub/Sub of helpers/setup-fakes.js and helpers/google.js.
// The races with rotate are in connect-rotate.test.js, the command and
// setup's question in connect-cli.test.js.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { connect, pairsToConnect } from '../../core/connect.js';
import { connectFriend, receiveRotate } from '../../core/friends.js';
import { setup } from '../../core/setup.js';
import { Lease } from '../../core/lease.js';
import { openStore } from '../../core/store.js';
import { identityReader } from '../../core/identity.js';
import { settleWaiting } from '../../core/receive.js';
import { startMailroom } from '../../core/mailroom.js';
import { makeCard, storeCard, cardKeys } from '../../core/directory.js';
import { PubSubError } from '../../core/pubsub.js';
import { friendCode, friendCodeRaw } from '../../core/friend-code.js';
import { SKIP, HARNESS_NAMES, OTHER, ROBOT, DAY, snapshot } from './helpers/setup-fakes.js';
import { identity, certs } from './helpers/messages.js';
import { idText } from './helpers/peers.js';
import { waitFor } from './helpers/procs.js';
import { connectHome, editConfig, pairOf, outcomes, assertNames } from './helpers/connect-home.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { afterFriendWrites, duringFriendWrites, failIdentitySwitch, harnessOf } from './helpers/stop-points.js';

const T = { timeout: 60_000, skip: SKIP };
const CC = 'claude-code';
const CX = 'codex';
const OR = 'orca';
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };

const run = (h) => connect({ home: h.home, now: h.now });
const toPairs = (h) => pairsToConnect({ home: h.home });

// An identity that is not on this Mac, in the shape of h.me().
function stranger(n, address) {
  const who = identity(n);
  const keys = cardKeys(who);
  return { identity: who, idBytes: who.id, id: idText(who.id), keys, code: friendCode({ id: who.id, ...keys }), codeRaw: friendCodeRaw({ id: who.id, ...keys }), address };
}

const peerOf = (p) => ({ id: p.idBytes, keys: p.keys, address: p.address });

async function two(t) {
  const h = connectHome(t);
  await h.installAll(CC, CX);
  return h;
}

// ============================================================ five identities

describe('five identities, one run', () => {
  test('all ten pairs are friends on both sides, no letter is queued, no card of a peer is stored; then notices go both ways', T, async (t) => {
    const h = connectHome(t);
    await h.install(CC, { robot: ROBOT });
    await h.install(CX, { account: OTHER });
    await h.installAll(OR, 'antigravity', 'copilot');
    const outboxes = HARNESS_NAMES.map((x) => h.outbox(x));
    const googleCalls = h.w.google.calls.length;
    const gcloudRuns = h.w.gcloudRuns().length;
    assert.equal(toPairs(h), 10, 'ten pairs could be connected');

    const r = run(h);

    assert.equal(r.ok, true);
    assert.deepEqual(r.left, []);
    const expected = [];
    HARNESS_NAMES.forEach((a, i) => HARNESS_NAMES.slice(i + 1).forEach((b) => expected.push([a, b])));
    assert.deepEqual(r.pairs.map((p) => p.harnesses), expected, 'the ten pairs, in the order of HARNESSES');
    for (const p of r.pairs) {
      assert.equal(p.outcome, 'connected', p.harnesses.join('+'));
      assertNames(p.text, ...p.harnesses);
    }
    for (const [a, b] of expected) h.assertFriends(a, b);
    assert.deepEqual(HARNESS_NAMES.map((x) => h.outbox(x)), outboxes, 'connect queues no letter');
    for (const x of HARNESS_NAMES) {
      assert.deepEqual(h.dump(x).cards.map((c) => c.id), [h.me(x).id], `${x} stores its own card only`);
    }
    assert.equal(h.w.google.calls.length, googleCalls, 'connect does not call Google');
    assert.equal(h.w.gcloudRuns().length, gcloudRuns, 'connect does not run gcloud');
    assert.equal(toPairs(h), 0);

    await h.mailBothWays(CC, CX);
    for (const x of [CC, CX]) {
      assert.deepEqual(h.dump(x).cards.map((c) => c.id), [h.me(x).id], `${x} still stores no card of a peer`);
    }
  });

  test('a harness with no folder is not mentioned, and one identity alone has no pair', T, async (t) => {
    const h = connectHome(t);
    await h.install(CX);
    assert.deepEqual(run(h), { ok: true, pairs: [], left: [] });
    assert.equal(toPairs(h), 0);
    await h.install('copilot');
    assert.equal(toPairs(h), 1);
    const r = run(h);
    assert.deepEqual(outcomes(r), { 'codex+copilot': 'connected' });
    assert.deepEqual(r.left, []);
  });
});

// ============================================================ each state of a pair

describe('each state that a pair can be in', () => {
  for (const [side, peer] of [[CC, CX], [CX, CC]]) {
    test(`${side} removed ${peer}: skipped, nothing written; adding its code there connects them again`, T, async (t) => {
      const h = await two(t);
      h.befriend(CC, CX);
      await h.removeFriendAt(side, h.me(peer).code);
      assert.equal(h.rowOf(side, peer).state, 'removed', 'set-up: a removed row');
      const removedAt = h.rowOf(side, peer).removed_at;
      const before = h.dumpAll(CC, CX);

      const r = run(h);
      const p = pairOf(r, CC, CX);
      assert.equal(p.outcome, 'skipped');
      assert.equal(p.reason, 'removed');
      assertNames(p.text, CC, CX);
      assert.equal(r.ok, true, 'a skip is not a failure');
      assert.deepEqual(h.dumpAll(CC, CX), before, 'nothing is written on either side');
      assert.equal(toPairs(h), 0);

      // It stays removed when the peer has new keys.
      await h.rotated(peer);
      assert.equal(pairOf(run(h), CC, CX).reason, 'removed');
      assert.equal(h.rowOf(side, peer).state, 'removed');

      h.tick();
      h.cardArrives(side, peer);
      const added = await h.tools(side).friends({ action: 'add', code: h.me(peer).code });
      assert.equal(added.status, 'added', added.text);
      const { outstanding_request: request, owner_added_at: addedAt } = h.rowOf(side, peer);
      const letters = h.outbox(side);
      assert.equal(toPairs(h), 1);
      h.tick();
      const again = pairOf(run(h), CC, CX);
      assert.equal(again.outcome, 'connected', 'one side was only added');
      h.assertFriends(CC, CX);
      const row = h.rowOf(side, peer);
      assert.equal(row.removed_at, removedAt, 'removed_at stays');
      assert.equal(row.outstanding_request, request, 'outstanding_request stays');
      assert.equal(row.owner_added_at, addedAt, 'owner_added_at is kept');
      assert.deepEqual(h.outbox(side), letters);
      await h.mailBothWays(CC, CX);
    });

    test(`${side} has no row for ${peer} and its newest add of that code was cancelled by a remove: skipped; added once more it connects`, T, async (t) => {
      const h = connectHome(t);
      await h.installAll(CC, CX, OR);
      const { code } = h.me(peer);
      const offline = h.tools(side, { mailroom: false });
      assert.equal((await offline.friends({ action: 'add', code })).status, 'waiting-for-card');
      await h.removeFriendAt(side, code);
      assert.equal(h.rowOf(side, peer), null, 'set-up: no row for the peer');
      assert.deepEqual(h.outbox(side).filter((o) => o.kind === 'add').map((o) => o.status), ['done'], 'set-up: a cancelled add');
      const before = h.dump(peer).friends;

      const r = run(h);
      assert.equal(pairOf(r, CC, CX).outcome, 'skipped');
      assert.equal(pairOf(r, CC, CX).reason, 'removed');
      assertNames(pairOf(r, CC, CX).text, CC, CX);
      assert.equal(r.ok, true);
      assert.equal(h.rowOf(side, peer), null);
      assert.equal(h.rowOf(peer, side), null, 'the other side gets no friend either');
      assert.deepEqual(before, []);
      assert.equal(pairOf(r, side, OR).outcome, 'connected', 'the cancelled add names one code only');
      h.assertFriends(side, OR);

      h.tick();
      assert.equal((await offline.friends({ action: 'add', code })).status, 'waiting-for-card');
      assert.equal(toPairs(h), 1);
      assert.equal(pairOf(run(h), CC, CX).outcome, 'connected', 'the newest add is not cancelled');
      h.assertFriends(CC, CX);
    });

    test(`${side} has another identity as friend under the address of ${peer}: skipped, names the code to remove; after that it connects`, T, async (t) => {
      const h = await two(t);
      h.befriend(CC, CX);
      const old = h.me(peer);
      // The owner deletes the peer's folder and sets it up again: a new identity at the same address.
      fs.rmSync(h.dir(peer), { recursive: true });
      await h.install(peer);
      assert.notEqual(h.me(peer).id, old.id);
      assert.equal(h.me(peer).address, old.address);
      const before = h.dumpAll(CC, CX);

      const r = run(h);
      const p = pairOf(r, CC, CX);
      assert.equal(p.outcome, 'skipped');
      assert.equal(p.reason, 'address-taken');
      // Since 2026-12-25 the advice names no command for the user: the agent connects the apps.
      assertNames(p.text, CC, CX, old.code, 'then connect the apps again');
      assert.ok(!p.text.includes('heyfleet connect'), p.text);
      assert.equal(r.ok, true);
      assert.deepEqual(h.dumpAll(CC, CX), before);
      assert.equal(toPairs(h), 0);

      await h.removeFriendAt(side, old.code);
      assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
      h.assertFriends(CC, CX);
      assert.equal(h.friendRow(side, old.id).state, 'removed');
      await h.mailBothWays(CC, CX);
    });
  }

  test('the first state that fits counts: removed goes before address-taken, address-taken before already friends', T, async (t) => {
    const h = await two(t);
    h.befriend(CC, CX);
    const old = h.me(CX);
    fs.rmSync(h.dir(CX), { recursive: true });
    await h.install(CX);
    h.befriend(CC, CX); // both hold the other's current identity, and claude-code still holds the old one
    const p = pairOf(run(h), CC, CX);
    assert.equal(p.outcome, 'skipped');
    assert.equal(p.reason, 'address-taken');
    assertNames(p.text, old.code);

    await h.removeFriendAt(CC, h.me(CX).code);
    assert.equal(h.friendRow(CC, old.id).state, 'friend', 'set-up: the address is still taken');
    assert.equal(pairOf(run(h), CC, CX).reason, 'removed');
    assert.equal(h.rowOf(CC, CX).state, 'removed');
  });

  for (const [remover, other] of [[CC, CX], [CX, CC]]) {
    test(`the first state that fits counts over both sides: ${remover} removed ${other}, and for ${other} the address is taken: removed`, T, async (t) => {
      const h = await two(t);
      h.befriend(CC, CX);
      const old = h.me(remover);
      // A new identity of the remover: the other side still holds the old one at its address.
      fs.rmSync(h.dir(remover), { recursive: true });
      await h.install(remover);
      assert.equal(pairOf(run(h), CC, CX).reason, 'address-taken');
      h.befriendSide(remover, h.me(other));
      await h.removeFriendAt(remover, h.me(other).code);
      assert.equal(h.friendRow(other, old.id).state, 'friend', 'set-up: the address is still taken');
      const before = h.dumpAll(CC, CX);
      assert.equal(pairOf(run(h), CC, CX).reason, 'removed');
      assert.deepEqual(h.dumpAll(CC, CX), before);
    });
  }

  test('both sides friend with the current code, keys and address: already friends, nothing written', T, async (t) => {
    const h = await two(t);
    h.befriend(CC, CX);
    h.assertFriends(CC, CX);
    h.tick();
    const before = h.dumpAll(CC, CX);
    const r = run(h);
    const p = pairOf(r, CC, CX);
    assert.equal(p.outcome, 'already-friends');
    assert.equal(p.text, null);
    assert.equal(r.ok, true);
    assert.deepEqual(h.dumpAll(CC, CX), before);
    assert.equal(toPairs(h), 0);
  });

  test('no row on either side: connected; owner_added_at is now, no previous keys', T, async (t) => {
    const h = await two(t);
    const at = h.tick();
    assert.equal(toPairs(h), 1);
    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    h.assertFriends(CC, CX);
    for (const [a, b] of [[CC, CX], [CX, CC]]) {
      const row = h.rowOf(a, b);
      assert.equal(row.owner_added_at, at);
      assert.equal(row.previous_keys, null);
      assert.equal(row.outstanding_request, null);
      assert.equal(row.removed_at, null);
    }
  });

  for (const [side, peer] of [[CC, CX], [CX, CC]]) {
    test(`${side} added ${peer} with the real friends tool: connected; the add's time and request are kept, no letter is queued`, T, async (t) => {
      const h = await two(t);
      h.cardArrives(side, peer);
      h.tick();
      const added = await h.tools(side).friends({ action: 'add', code: h.me(peer).code });
      assert.equal(added.status, 'added', added.text);
      const was = h.rowOf(side, peer);
      assert.equal(was.state, 'added');
      const outboxes = [h.outbox(CC), h.outbox(CX)];
      const at = h.tick();
      assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
      h.assertFriends(CC, CX);
      const row = h.rowOf(side, peer);
      assert.equal(row.owner_added_at, was.owner_added_at);
      assert.equal(row.outstanding_request, was.outstanding_request);
      assert.equal(h.rowOf(peer, side).owner_added_at, at);
      assert.deepEqual([h.outbox(CC), h.outbox(CX)], outboxes);
      await h.mailBothWays(CC, CX);
    });

    test(`friends, and ${peer} has new keys: ${side} is updated without confirm; the old keys become previous keys`, T, async (t) => {
      const h = await two(t);
      h.befriend(CC, CX);
      const old = h.me(peer);
      const was = h.rowOf(side, peer);
      await h.rotated(peer);
      const letters = await h.deliver(side);
      assert.ok(letters.some((l) => l.kind === 'rotate' && l.result === 'applied'), 'set-up: the rotate letter waits for confirm');
      assert.equal(h.dump(side).pending.filter((p) => p.kind === 'pending-rotate').length, 1);
      const outboxes = [h.outbox(CC), h.outbox(CX)];
      const otherSide = h.rowOf(peer, side);
      h.tick();
      assert.equal(toPairs(h), 1);

      assert.equal(pairOf(run(h), CC, CX).outcome, 'updated');
      h.assertFriends(CC, CX);
      const previous = h.previousKeys(side, old.id);
      assert.ok(previous, 'the old keys are the previous keys');
      for (const k of ['x25519', 'mlkem', 'ed25519', 'mldsa']) assert.ok(previous[k].equals(Buffer.from(old.keys[k])), `previous ${k}`);
      assert.equal(h.rowOf(side, peer).owner_added_at, was.owner_added_at);
      assert.deepEqual(h.rowOf(peer, side), otherSide, 'the side that was current keeps its row');
      assert.deepEqual(h.dump(side).pending, [], 'the waiting rotate letter is deleted');
      assert.deepEqual([h.outbox(CC), h.outbox(CX)], outboxes);
      await h.mailBothWays(CC, CX);
    });
  }

  for (const [what, moved] of [['person', { person: 'someone' }], ['machine', { machine: 'mac-studio' }]]) {
    test(`friends, and one side changed its ${what} by a real setup: updated; send to the current address works, previous keys stay as they were`, T, async (t) => {
      const h = await two(t);
      h.befriend(CC, CX);
      // codex has previous keys of claude-code from a rotation before.
      const first = h.me(CC);
      await h.rotated(CC);
      run(h);
      const oldAddress = h.me(CC).address;
      h.tick();
      await h.install(CC, moved);
      assert.notEqual(h.me(CC).address, oldAddress);
      const to = h.me(CC).address;
      const refused = await h.tools(CX).send({ from: 'alpha', reply_to: `${h.me(CX).address}/alpha`, to: `${to}/main`, body: 'too early' });
      assert.equal(refused.reason, 'not friends yet', 'set-up: codex does not know the new address');

      assert.equal(pairOf(run(h), CC, CX).outcome, 'updated');
      h.assertFriends(CC, CX);
      assert.equal(h.rowOf(CX, CC).address, to);
      const previous = h.previousKeys(CX, first.id);
      assert.ok(previous?.ed25519.equals(Buffer.from(first.keys.ed25519)), 'the keys before the rotation are still the previous keys');
      await h.mailBothWays(CC, CX);
      const toOld = await h.tools(CX).send({ from: 'alpha', reply_to: `${h.me(CX).address}/alpha`, to: `${oldAddress}/main`, body: 'old' });
      assert.equal(toOld.reason, 'not friends yet');
    });
  }

  test('an address-only change of a friend with no previous keys leaves previous keys empty', T, async (t) => {
    const h = await two(t);
    h.befriend(CC, CX);
    await h.install(CX, { machine: 'mac-studio' });
    assert.equal(pairOf(run(h), CC, CX).outcome, 'updated');
    h.assertFriends(CC, CX);
    assert.equal(h.rowOf(CC, CX).previous_keys, null);
  });

  test('the write deletes the kept hello and the waiting rotate of that peer, and not those of another peer', T, async (t) => {
    const h = await two(t);
    const other = stranger(0xc1, 'owner/mac-c/orca');
    const friend = stranger(0xb1, 'owner/mac-b/codex');
    h.keepHello(CC, h.me(CX));
    h.keepHello(CC, other);
    h.befriendSide(CC, friend);
    // A rotate letter of the other friend waits for confirm.
    const next = makeCard({ identity: { ...identity(0x51), id: friend.idBytes }, address: friend.address, account: 'b@example.com', now: h.now() }).card;
    const at = h.tick();
    h.withStore(CC, (store) => {
      const message = { kind: 'rotate', from: friend.idBytes, to: h.me(CC).idBytes, id: Buffer.alloc(16, 7), created: at, expires: at + DAY };
      assert.equal(receiveRotate(store, { self: { id: h.me(CC).idBytes }, message, card: next, now: at }).outcome, 'pending');
    });
    const kinds = () => h.dump(CC).pending.map((p) => `${p.kind} ${p.from_id}`).sort();
    const keep = [`kept-hello ${other.id}`, `pending-rotate ${friend.id}`];
    assert.deepEqual(kinds(), [...keep, `kept-hello ${h.me(CX).id}`].sort(), 'set-up');

    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    h.assertFriends(CC, CX);
    assert.deepEqual(kinds(), keep);
    assert.equal(h.friendRow(CC, friend.id).code, friend.code, 'the other friend keeps its keys until the owner confirms');
  });
});

// ============================================================ connectFriend

describe('connectFriend writes one side in one transaction', () => {
  const side = (h, store, peer, now = h.tick()) => connectFriend(store, { peer: () => peer, now });

  test('connected, already-friends, updated, removed, address-taken and rotation-pending; only connected and updated write', T, async (t) => {
    const h = await two(t);
    const store = h.openOf(CC);
    const peer = h.me(CX);
    const unchanged = (now, expected, what) => {
      const before = h.dump(CC);
      const out = now();
      assert.deepEqual({ ...out }, expected, what);
      assert.deepEqual(h.dump(CC), before, `${what}: nothing is written`);
    };

    store.setState('pending-rotation', '{"rows":[]}');
    unchanged(() => side(h, store, peerOf(peer)), { outcome: 'rotation-pending' }, 'a rotation is not finished');
    store.db.prepare(`DELETE FROM state WHERE key = 'pending-rotation'`).run();

    const at = h.tick();
    assert.deepEqual({ ...side(h, store, peerOf(peer), at) }, { outcome: 'connected' });
    h.assertHolds(CC, CX);
    assert.equal(h.rowOf(CC, CX).owner_added_at, at);
    unchanged(() => side(h, store, peerOf(peer)), { outcome: 'already-friends' }, 'already friends');

    // An older address, then older keys.
    assert.deepEqual({ ...side(h, store, { ...peerOf(peer), address: 'owner/mac-new/codex' }) }, { outcome: 'updated' });
    assert.equal(h.rowOf(CC, CX).address, 'owner/mac-new/codex');
    assert.equal(h.rowOf(CC, CX).previous_keys, null);
    const newer = cardKeys(identity(0x51));
    assert.deepEqual({ ...side(h, store, { ...peerOf(peer), keys: newer }) }, { outcome: 'updated' });
    assert.equal(h.rowOf(CC, CX).code, friendCode({ id: peer.idBytes, ...newer }));
    assert.equal(h.rowOf(CC, CX).owner_added_at, at);
    assert.ok(h.previousKeys(CC, peer.id).mldsa.equals(Buffer.from(peer.keys.mldsa)));

    // Another identity at the address of the friend.
    const second = stranger(0xc1, peer.address);
    unchanged(
      () => side(h, store, peerOf(second)),
      { outcome: 'address-taken', code: friendCode({ id: peer.idBytes, ...newer }) },
      'the address is taken',
    );

    await h.removeFriendAt(CC, h.rowOf(CC, CX).code);
    unchanged(() => side(h, store, peerOf(peer)), { outcome: 'removed' }, 'removed');
  });

  test('a cancelled newest add of the code counts as removed inside the transaction too', T, async (t) => {
    const h = await two(t);
    const { code } = h.me(CX);
    await h.tools(CC, { mailroom: false }).friends({ action: 'add', code });
    await h.removeFriendAt(CC, code);
    const before = h.dump(CC);
    const store = h.openOf(CC);
    assert.equal(side(h, store, peerOf(h.me(CX))).outcome, 'removed');
    assert.deepEqual(h.dump(CC), before);
    await h.tools(CC, { mailroom: false }).friends({ action: 'add', code });
    assert.equal(side(h, store, peerOf(h.me(CX))).outcome, 'connected');
  });

  test('peer is read inside the transaction, and what it gives at the call is what is pinned', T, async (t) => {
    const h = await two(t);
    const store = h.openOf(CC);
    const open = [];
    const old = h.me(CX);
    let current = peerOf(old);
    const peer = () => {
      open.push(store.db.isTransaction);
      return current;
    };
    assert.equal(connectFriend(store, { peer, now: h.tick() }).outcome, 'connected');
    await h.rotated(CX);
    current = peerOf(h.me(CX));
    assert.equal(connectFriend(store, { peer, now: h.tick() }).outcome, 'updated');
    h.assertHolds(CC, CX);
    assert.ok(open.length >= 2);
    assert.ok(open.every(Boolean), 'each call sees the store in a transaction');
    assert.equal(store.db.isTransaction, false, 'and the transaction is over afterwards');
  });

  test('connect holds a write transaction on one store at a time', T, async (t) => {
    const h = await two(t);
    const writes = [];
    const { stop } = duringFriendWrites(t, ({ file }) => {
      const here = harnessOf(file);
      const other = here === CC ? CX : CC;
      const store = openStore(h.file(other)); // takes the write lock of the other store, or throws
      store.close();
      writes.push(here);
    });
    const r = run(h);
    stop();
    assert.equal(pairOf(r, CC, CX).outcome, 'connected');
    assert.deepEqual([...new Set(writes)].sort(), [CC, CX]);
    h.assertFriends(CC, CX);
  });
});

// ============================================================ asks not sent yet

describe('an ask that is not sent yet is cancelled when connect makes the friendship', () => {
  // The mailroom runs, and Google is out of reach: what it cannot send stays pending.
  const OFFLINE = { publish: () => new PubSubError('UNAVAILABLE', 'publish: HTTP 503 UNAVAILABLE', 503) };
  const strangerCardArrives = (h, who) => {
    const { card } = makeCard({ identity: who.identity, address: who.address, account: 'c@example.com', now: h.now() });
    h.withStore(CC, (store) => storeCard(store, card));
  };
  async function asks(h, peer, expected) {
    h.tick();
    const r = await h.tools(CC, { hooks: OFFLINE }).friends({ action: 'add', code: peer.code });
    assert.equal(r.status, expected, `set-up: ${r.text}`);
  }
  // The outbox rows of one kind to one peer.
  const rowsTo = (h, kind, peer) =>
    h.outbox(CC).filter((o) => o.kind === kind && JSON.parse(o.payload).to === peer.idBytes.toString('hex'));
  const statuses = (h, kind, peer) => rowsTo(h, kind, peer).map((o) => o.status);

  test('connect cancels the unsent hello to each peer it connects or updates, so it is never sent; the owed accept, a notice, a hello to another peer and a sent hello stay', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    const away = stranger(0xc1, 'owner/mac-c/orca');
    const [codex, orca] = [h.me(CX), h.me(OR)];
    // orca asked claude-code, and that hello went out.
    h.cardArrives(OR, CC);
    h.tick();
    assert.equal((await h.tools(OR).friends({ action: 'add', code: h.me(CC).code })).status, 'added');
    const ofOrca = h.outbox(OR);
    assert.deepEqual(ofOrca.filter((o) => o.kind === 'hello').map((o) => [o.status, JSON.parse(o.result).status]), [['done', 'published']]);
    // claude-code asks codex (whose hello it kept: friends at once, and it owes an accept), orca and one on another Mac.
    h.keepHello(CC, codex);
    h.cardArrives(CC, CX);
    h.cardArrives(CC, OR);
    strangerCardArrives(h, away);
    await asks(h, codex, 'friend');
    await asks(h, orca, 'added');
    await asks(h, away, 'added');
    h.tick();
    await h.tools(CC, { mailroom: false }).send({ from: 'alpha', reply_to: `${h.me(CC).address}/alpha`, to: `${codex.address}/main`, body: 'soon' });
    // codex moves, so that claude-code's side is updated.
    await h.install(CX, { machine: 'mac-studio' });
    for (const [kind, peer] of [['hello', codex], ['accept', codex], ['notice', codex], ['hello', orca], ['hello', away]]) {
      assert.deepEqual(statuses(h, kind, peer), ['pending'], `set-up: one unsent ${kind}`);
    }
    const before = h.outbox(CC);

    h.tick();
    assert.deepEqual([...new Set(Object.values(outcomes(run(h))))], ['connected']);
    h.assertFriends(CC, CX);
    h.assertFriends(CC, OR);
    const cancelled = [...rowsTo(h, 'hello', codex), ...rowsTo(h, 'hello', orca)];
    assert.deepEqual(cancelled.map((o) => [o.status, o.result]), Array(2).fill(['done', '{"status":"cancelled"}']));
    const ids = new Set(cancelled.map((o) => o.request_id));
    const others = (rows) => rows.filter((o) => !ids.has(o.request_id));
    assert.deepEqual(others(h.outbox(CC)), others(before), 'every other row is as it was');
    assert.deepEqual(h.outbox(OR), ofOrca, 'a hello that was sent keeps its result');

    // Google is back: the next drain sends the rest, and no hello to the two.
    const sent = h.mail.published.length;
    await h.drain(CC);
    assert.deepEqual(
      h.mail.published.slice(sent).map(({ message: { attributes: a } }) => `${a.k} ${a.to}`).sort(),
      [`accept ${codex.id}`, `notice ${codex.id}`, `hello ${away.id}`].sort(),
    );
  });

  test('connectFriend cancels the unsent hello in its one transaction, and a result that writes nothing leaves it alone', T, async (t) => {
    const h = await two(t);
    const codex = h.me(CX);
    const friend = stranger(0xb1, 'owner/mac-b/codex');
    const inTheWay = stranger(0xc1, codex.address);
    h.befriendSide(CC, inTheWay);
    h.keepHello(CC, friend);
    strangerCardArrives(h, friend);
    h.cardArrives(CC, CX);
    await asks(h, friend, 'friend');
    await asks(h, codex, 'added');
    assert.deepEqual([...statuses(h, 'hello', friend), ...statuses(h, 'hello', codex)], ['pending', 'pending'], 'set-up');
    const store = h.openOf(CC);
    const side = (peer) => connectFriend(store, { peer: () => peerOf(peer), now: h.tick() }).outcome;
    const leavesAll = (what, act) => {
      const before = h.dump(CC);
      act();
      assert.deepEqual(h.dump(CC), before, `${what}: every row is as it was`);
    };

    leavesAll('already friends', () => assert.equal(side(friend), 'already-friends'));
    leavesAll('address taken', () => assert.equal(side(codex), 'address-taken'));
    await h.removeFriendAt(CC, inTheWay.code);
    store.setState('pending-rotation', '{"rows":[]}');
    leavesAll('rotation pending', () => assert.equal(side(codex), 'rotation-pending'));
    store.db.prepare(`DELETE FROM state WHERE key = 'pending-rotation'`).run();
    const mend = h.breakFriendWrites(CC);
    leavesAll('the write of the friend fails', () => assert.throws(() => side(codex), /disk trouble/));
    mend();

    let atCommit = null;
    const point = afterFriendWrites(t, () => {
      atCommit ??= statuses(h, 'hello', codex);
    });
    assert.equal(side(codex), 'connected');
    point.stop();
    assert.deepEqual(atCommit, ['done'], 'cancelled by the time the friendship is committed');
    assert.deepEqual(statuses(h, 'hello', friend), ['pending'], 'the hello to the other peer still waits');
  });
});

// ============================================================ left out

describe('identities that are left out', () => {
  // codex is broken, claude-code and orca are not.
  async function leftOut(t, spoil, { reason, check, home = connectHome(t) }) {
    const h = home;
    if (!fs.existsSync(h.dir(CC))) await h.installAll(CC, CX, OR);
    await spoil(h);
    const r = run(h);
    assert.deepEqual(r.left.map((l) => [l.harness, l.reason]), [[CX, reason]], JSON.stringify(r));
    check(r.left[0].text);
    assert.doesNotMatch(r.left[0].text, FORBIDDEN_CLI, `no CLI command to type: ${r.left[0].text}`);
    assert.deepEqual(outcomes(r), { 'claude-code+orca': 'connected' }, 'the other identities are still connected');
    h.assertFriends(CC, OR);
    assert.equal(h.dump(CC).friends.length, 1, 'claude-code got no friend but orca');
    return { h, r };
  }
  const SETUP = {
    reason: 'setup',
    check(text) {
      assertNames(text, CX, 'connect the apps again');
      assert.match(text, /\bsetup has not finished\b/i, text);
      assert.match(text, /\bask\s+(?:your|their)\s+agent\b.*\bfinish\b/i, text);
    },
  };
  const write = (name, text) => (h) => fs.writeFileSync(path.join(h.dir(CX), name), text);
  const remove = (name) => (h) => fs.rmSync(path.join(h.dir(CX), name));

  for (const [what, spoil] of [
    ['identity.json is damaged', write('identity.json', '{"v":1,')],
    ['identity.json is missing', remove('identity.json')],
    ['config.json is damaged', write('config.json', '{"v":1,')],
    ['config.json is missing', remove('config.json')],
    ['the card was published for another project', (h) => editConfig(h, CX, { project: 'other-project' })],
    ['the card was published with another address', (h) => editConfig(h, CX, { machine: 'mac-studio' })],
    ['the card was published for another account', (h) => editConfig(h, CX, { account: OTHER })],
    ['the card was published for another robot', (h) => editConfig(h, CX, { robot: ROBOT })],
    ['the card was published to another directory topic', (h) => editConfig(h, CX, { directoryTopic: 'other-directory' })],
    ['the card was published with another code', (h) => {
      const file = path.join(h.dir(CX), 'identity.json');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ed25519Seed: '5a'.repeat(32) }));
    }],
  ]) {
    test(`left out, setup not finished: ${what}`, T, async (t) => {
      const { r } = await leftOut(t, spoil, SETUP);
      assert.equal(r.ok, true, 'leaving one out is not a failure');
    });
  }

  test('left out, setup not finished: store.db is missing, and it is still missing afterwards', T, async (t) => {
    const { h, r } = await leftOut(t, (home) => {
      for (const name of fs.readdirSync(home.dir(CX))) if (name.startsWith('store.db')) fs.rmSync(path.join(home.dir(CX), name));
    }, SETUP);
    assert.equal(r.ok, true);
    assert.deepEqual(fs.readdirSync(h.dir(CX)).filter((n) => n.startsWith('store.db')), []);
  });

  test('left out, setup not finished: an empty folder, and a setup that stopped before its card was published', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, OR);
    fs.mkdirSync(h.dir(CX));
    await leftOut(t, () => {}, { ...SETUP, home: h });
    assert.deepEqual(fs.readdirSync(h.dir(CX)), [], 'nothing is made in it');

    h.w.google.fail('publish');
    const stopped = await setup({ harness: CX, fallback: 'main', ...h.deps() });
    assert.equal(stopped.incomplete, true, 'set-up: codex stopped at its card');
    assert.ok(fs.existsSync(h.file(CX)));
    const r = run(h);
    assert.deepEqual(r.left.map((l) => [l.harness, l.reason]), [[CX, 'setup']]);
    h.w.google.clearFailures();
    await h.install(CX);
    assert.deepEqual(outcomes(run(h)), { 'claude-code+codex': 'connected', 'claude-code+orca': 'already-friends', 'codex+orca': 'connected' });
  });

  test('NOT left out: a card with a matching record that has expired', T, async (t) => {
    const h = await two(t);
    h.tick(31 * DAY);
    assert.ok(h.dump(CX).cards.every((c) => c.expires < h.now()), 'set-up: the card has expired');
    const r = run(h);
    assert.deepEqual(r.left, []);
    assert.equal(pairOf(r, CC, CX).outcome, 'connected');
    h.assertFriends(CC, CX);
  });

  const ROTATE = {
    reason: 'rotation',
    check(text) {
      assertNames(text, CX, 'connect the apps again');
      assert.match(text, /\b(?:key\s+rotation|rotate)\s+has not finished\b/i, text);
      assert.match(text, /\bask\s+(?:your|their)\s+agent\b.*\bfinish\b.*\brotat/i, text);
    },
  };

  test('left out, rotate not finished: it stopped before the new keys were in place; after rotate is run again the next run connects', T, async (t) => {
    const { h, r } = await leftOut(t, async (home) => {
      const oldCode = home.me(CX).code;
      const heal = failIdentitySwitch();
      try {
        assert.equal((await home.rotateNow(CX)).ok, false);
      } finally {
        heal();
      }
      assert.ok(home.dump(CX).state.some((s) => s.key === 'pending-rotation'), 'set-up: the marker is there');
      assert.equal(home.me(CX).code, oldCode, 'set-up: the old keys are still in place');
    }, ROTATE);
    assert.equal(r.ok, true);
    await h.rotated(CX);
    assert.deepEqual(outcomes(run(h)), { 'claude-code+codex': 'connected', 'claude-code+orca': 'already-friends', 'codex+orca': 'connected' });
    h.assertFriends(CC, CX);
  });

  test('left out, rotate not finished: it stopped after the new keys were in place; the line still names rotate', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    const friend = stranger(0xb1, 'owner/mac-b/codex');
    h.befriendSide(CX, friend); // a letter to queue, which fails
    const db = h.openOf(CX).db;
    db.exec(`CREATE TRIGGER no_letters BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
    const oldCode = h.me(CX).code;
    const stopped = await h.rotateNow(CX);
    assert.equal(stopped.ok, false);
    assert.notEqual(h.me(CX).code, oldCode, 'set-up: the new keys are in place');
    assert.ok(h.dump(CX).state.some((s) => s.key === 'pending-rotation'));
    await leftOut(t, () => {}, { ...ROTATE, home: h });
    db.exec('DROP TRIGGER no_letters');
    assert.equal((await h.rotateNow(CX)).ok, true);
    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    h.assertFriends(CC, CX);
  });

  test('a store.db that is there but cannot be read: left out as unreadable, ok is false, the file is untouched', T, async (t) => {
    const garbage = 'this is not a database, but it is long enough to be read as one. '.repeat(40);
    const { h, r } = await leftOut(t, (home) => {
      for (const name of fs.readdirSync(home.dir(CX))) if (name.startsWith('store.db')) fs.rmSync(path.join(home.dir(CX), name));
      fs.writeFileSync(home.file(CX), garbage);
    }, {
      reason: 'unreadable',
      check(text) {
        assertNames(text, CX);
        assert.match(text, /\bstore could not be read\b/i, text);
        assert.match(text, /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, text);
      },
    });
    assert.equal(r.ok, false);
    assert.equal(fs.readFileSync(h.file(CX), 'utf8'), garbage);
  });
});

// ============================================================ projects and topics

describe('only the same project and the same two topics', () => {
  for (const [what, options] of [
    ['project', { project: 'other-project' }],
    ['messages topic', { messagesTopic: 'other-messages' }],
    ['directory topic', { directoryTopic: 'other-directory' }],
  ]) {
    test(`another ${what}: the pair is skipped and named, the rest is connected`, T, async (t) => {
      const h = connectHome(t);
      await h.installAll(CC, OR);
      await h.install(CX, options);
      const before = h.dump(CX);
      assert.equal(toPairs(h), 1);
      const r = run(h);
      assert.equal(r.ok, true);
      assert.deepEqual(r.left, []);
      assert.deepEqual(outcomes(r), {
        'claude-code+codex': 'skipped: different-project-or-topics',
        'claude-code+orca': 'connected',
        'codex+orca': 'skipped: different-project-or-topics',
      });
      assertNames(pairOf(r, CC, CX).text, CC, CX);
      assertNames(pairOf(r, CX, OR).text, CX, OR);
      assert.deepEqual(h.dump(CX), before);
      assert.equal(h.rowOf(CC, CX), null);
      h.assertFriends(CC, OR);
    });
  }

  test('custom topics that are the same on both sides are connected', T, async (t) => {
    const h = connectHome(t);
    for (const x of [CC, CX]) await h.install(x, { messagesTopic: 'our-messages', directoryTopic: 'our-directory' });
    assert.deepEqual(outcomes(run(h)), { 'claude-code+codex': 'connected' });
    h.assertFriends(CC, CX);
  });
});

// ============================================================ again, and after a stop

describe('a second run, and a run after a stop', () => {
  test('a second run in a row writes nothing', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    assert.deepEqual([...new Set(Object.values(outcomes(run(h))))], ['connected']);
    const before = h.dumpAll(CC, CX, OR);
    h.tick();
    const again = run(h);
    assert.equal(again.ok, true);
    assert.deepEqual([...new Set(Object.values(outcomes(again)))], ['already-friends']);
    assert.deepEqual(h.dumpAll(CC, CX, OR), before);
  });

  test('looking at what could be connected changes no file', T, async (t) => {
    const h = await two(t);
    const before = snapshot(h.home, { skipSqliteSidecars: true });
    assert.equal(toPairs(h), 1);
    assert.deepEqual(snapshot(h.home, { skipSqliteSidecars: true }), before);
  });

  for (const [side, peer] of [[CC, CX], [CX, CC]]) {
    test(`stopped between the two stores with only ${side} done: the next run finishes the pair, also when either side rotated in between`, T, async (t) => {
      for (const rotates of [null, CC, CX]) {
        await t.test(rotates ? `${rotates} rotated in between` : 'no rotation in between', async (st) => {
          const h = await two(st);
          const store = h.openOf(side);
          assert.equal(connectFriend(store, { peer: () => peerOf(h.me(peer)), now: h.tick() }).outcome, 'connected');
          assert.equal(h.rowOf(peer, side), null, 'set-up: one side only');
          if (rotates) await h.rotated(rotates);
          assert.equal(toPairs(h), 1);
          h.tick();
          const p = pairOf(run(h), CC, CX);
          assert.equal(p.outcome, 'connected', 'they were not friends on both sides');
          h.assertFriends(CC, CX);
          assert.equal(pairOf(run(h), CC, CX).outcome, 'already-friends');
          await h.mailBothWays(CC, CX);
        });
      }
    });

    test(`the store of ${side} cannot be written: that pair failed and is named, the others go on, and the next run finishes it`, T, async (t) => {
      const h = connectHome(t);
      await h.installAll(CC, CX, OR);
      const mend = h.breakFriendWrites(side);
      const r = run(h);
      assert.equal(r.ok, false);
      const p = pairOf(r, CC, CX);
      assert.equal(p.outcome, 'failed');
      assertNames(p.text, CC, CX);
      assert.equal(pairOf(r, side, OR).outcome, 'failed');
      assert.equal(pairOf(r, peer, OR).outcome, 'connected');
      h.assertFriends(peer, OR);
      mend();
      const next = run(h);
      assert.equal(next.ok, true);
      assert.equal(pairOf(next, CC, CX).outcome, 'connected');
      h.assertFriends(CC, CX);
      h.assertFriends(side, OR);
    });
  }
});

// ============================================================ a running mailroom

describe('while a mailroom holds the lease', () => {
  // claude-code has codex as a friend; codex only added claude-code. The
  // notice of claude-code waits in codex's store for the friendship.
  async function waitingNotice(t) {
    const h = await two(t);
    h.befriendSide(CC, h.me(CX));
    h.cardArrives(CX, CC);
    h.tick();
    assert.equal((await h.tools(CX).friends({ action: 'add', code: h.me(CC).code })).status, 'added');
    h.tick();
    const sent = await h.tools(CC).send({ from: 'alpha', reply_to: `${h.me(CC).address}/alpha`, to: `${h.me(CX).address}/main`, body: 'I waited' });
    assert.equal(sent.status, 'published', sent.text);
    const results = await h.deliver(CX);
    assert.ok(results.some((r) => r.kind === 'notice' && r.result === 'waiting'), JSON.stringify(results));
    return h;
  }
  const waiting = (h) => h.dump(CX).pending.filter((p) => p.kind === 'waiting-notice').length;
  const unread = (h) => h.dump(CX).messages.filter((m) => m.kind === 'notice').map((m) => m.body);

  test('the leases of both stores are held: it works, takes neither, and the waiting notice becomes mail at the holder\'s next settle, not before', T, async (t) => {
    const h = await waitingNotice(t);
    const leases = {};
    for (const x of [CC, CX]) {
      const store = h.openOf(x);
      leases[x] = new Lease(store, { holder: `mailroom-of-${x}`, renewMs: 60_000 });
      h.s.onCleanup(() => leases[x].release());
      assert.equal(leases[x].tryAcquire(), true);
    }
    const rows = () => [CC, CX].map((x) => h.dump(x).lease);
    const before = rows();

    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    h.assertFriends(CC, CX);
    assert.deepEqual(rows(), before, 'the lease rows are as they were');
    assert.ok(leases[CC].check() && leases[CX].check(), 'both holders still hold');
    assert.equal(waiting(h), 1, 'still waiting');
    assert.deepEqual(unread(h), [], 'no mail before the settle');

    await settleWaiting({ lease: leases[CX], identity: identityReader(h.dir(CX)), clock: h.now, certs, fallback: 'main' });
    assert.equal(waiting(h), 0);
    assert.deepEqual(unread(h), ['I waited']);
    await h.readsNotice(CX, 'I waited', `${h.me(CC).address}/alpha`);
  });

  test('two real mailrooms run: it works, and the running mailroom turns the waiting notice into mail', T, async (t) => {
    const h = await waitingNotice(t);
    const errors = [];
    const rooms = [CC, CX].map((x) => {
      const own = h.me(x);
      return startMailroom({
        store: h.openOf(x), identity: identityReader(h.dir(x)), project: own.config.project, address: own.address, account: own.account,
        pubsub: h.mail.client(`mailroom-${x}`), tokens: h.tokens, inboxSubscription: `inbox-${own.id}`, directorySubscription: `dir-${own.id}`,
        certs, clock: h.now, fallback: 'main', holder: `mailroom-of-${x}`, ...FAST, onError: (e) => errors.push(e),
      });
    });
    try {
      await waitFor(() => rooms.every((r) => r.state === 'active'), { what: 'both mailrooms to run' });
      assert.equal(waiting(h), 1);
      assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
      h.assertFriends(CC, CX);
      await waitFor(() => unread(h).length > 0, { what: 'the waiting notice to become mail' });
      assert.deepEqual(unread(h), ['I waited']);
      assert.ok(rooms.every((r) => r.state === 'active'), 'both mailrooms still run');
      assert.deepEqual(errors, []);
    } finally {
      await Promise.all(rooms.map((r) => r.stop()));
    }
  });
});

// ============================================================ friends as any other

describe('friends made by connect are friends like any other', () => {
  for (const [side, peer] of [[CC, CX], [CX, CC]]) {
    test(`${side} removes ${peer} after connect: no more mail, and the next connect does not bring it back`, T, async (t) => {
      const h = connectHome(t);
      await h.installAll(CC, CX, OR);
      assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
      h.assertFriends(CC, CX);
      await h.removeFriendAt(side, h.me(peer).code);
      const sent = await h.tools(side).send({ from: 'alpha', reply_to: `${h.me(side).address}/alpha`, to: `${h.me(peer).address}/main`, body: 'no' });
      assert.equal(sent.reason, 'not friends yet');
      for (let i = 0; i < 2; i += 1) {
        assert.deepEqual(outcomes(run(h)), { 'claude-code+codex': 'skipped: removed', 'claude-code+orca': 'already-friends', 'codex+orca': 'already-friends' });
        assert.equal(h.rowOf(side, peer).state, 'removed');
      }
    });
  }

  test('a real rotate sends its letter to a friend made by connect, and friends confirm takes the new keys', T, async (t) => {
    const h = await two(t);
    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    const r = await h.rotated(CC);
    assert.equal(r.friendsQueued, 1);
    assert.equal(r.friendsPublished, 1);
    const results = await h.deliver(CX);
    assert.ok(results.some((x) => x.kind === 'rotate' && x.result === 'applied'), JSON.stringify(results));
    h.tick();
    const confirmed = await h.tools(CX).friends({ action: 'confirm', code: h.me(CC).code });
    assert.equal(confirmed.status, 'confirmed', confirmed.text);
    h.assertFriends(CC, CX);
    await h.mailBothWays(CC, CX);
    assert.equal(pairOf(run(h), CC, CX).outcome, 'already-friends');
  });
});
