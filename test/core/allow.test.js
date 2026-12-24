// Tests of the permission in advance in one store (core/allow.js).
// Written from the requirement (spec identity-and-friends "Permission in
// advance is the user's"), not from the code. The stores are temporary.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  APP_NAMES, allow, allowedSince, decidedKey, friendsAt, inAgentSession, listAllowed, takeBack,
} from '../../core/allow.js';
import { confirmRotation, connectFriend, isFriend, receiveRotate, removeFriend } from '../../core/friends.js';
import { openStore } from '../../core/store.js';
import { A, T0, HOUR, DAY, mid, identity, selfOf, setup } from './helpers/messages.js';
import { addOn, befriendOn, cardKeys, cardOf, codeOf, idText, peer, putCard } from './helpers/peers.js';
import { removeAsOlderVersion } from './helpers/older-remove.js';

const T = { timeout: 30_000 };

const LAPTOP = 'sam/macbook/codex';
const P1 = peer(0x10, LAPTOP);
const P2 = peer(0x14, LAPTOP); // another identity with the same address
const STUDIO = peer(0x18, 'sam/studio/claude-code');
const ORCA = peer(0x1c, 'sam/macbook/orca');
const P1_NEW = { ...identity(0x30), id: P1.id }; // the same identity with new keys
const one = idText(P1.id);
const two = idText(P2.id);

// A store of the receiving app whose clock the test moves, with friends.
function receiver(t, ...friends) {
  const clock = { now: T0 };
  const { s, file, store } = setup(t, { prefix: 'allow-', acquire: false, storeNow: () => clock.now });
  for (const who of friends) befriendOn(store, A, who);
  return { s, file, store, clock };
}

// Its card is in the store already, so none is stored again.
const addAgain = (store, who, now) => befriendOn(store, A, who, { now, card: false });

const records = (store) =>
  store.auditLog()
    .filter((r) => r.kind === 'allow')
    .map(({ time, direction, from, outcome, result }) => ({ time, direction, from, outcome, result }));

test('nothing is allowed by default; a permission for one name counts for that name only, one for the app for every name and for a chat without a name', T, (t) => {
  const { store } = receiver(t, P1, STUDIO);
  const from = one;
  assert.equal(allowedSince(store, { from, name: 'web' }), null);
  assert.deepEqual(listAllowed(store), []);

  assert.deepEqual(allow(store, { from, name: 'web', now: T0 }), { since: T0 });
  assert.equal(allowedSince(store, { from, name: 'web' }), T0);
  assert.equal(allowedSince(store, { from, name: 'kb' }), null);
  for (const nameless of [{ from }, { from, name: null }, { from, name: '' }]) {
    assert.equal(allowedSince(store, nameless), null, 'a chat without a name is not the chat named web');
  }

  assert.deepEqual(allow(store, { from, now: T0 + HOUR }), { since: T0 + HOUR });
  for (const any of [{ from, name: 'kb' }, { from }, { from, name: null }, { from, name: '' }]) {
    assert.equal(allowedSince(store, any), T0 + HOUR);
  }
  assert.equal(allowedSince(store, { from: idText(STUDIO.id), name: 'web' }), null, 'another friend has no part in it');
});

test('giving again keeps the first time; taking back ends exactly one entry; each change has one record with its time, a call that changed nothing has none', T, (t) => {
  const { store, clock } = receiver(t, P1);
  const from = one;
  const at = (hours) => (clock.now = T0 + hours * HOUR);

  allow(store, { from, name: 'web', now: at(1) });
  assert.deepEqual(allow(store, { from, name: 'web', now: at(2) }), { since: T0 + HOUR });
  allow(store, { from, now: at(3) });
  assert.equal(takeBack(store, { from, name: 'kb' }), false, 'the app is allowed, but there is no entry for kb');

  at(4);
  assert.equal(takeBack(store, { from }), true);
  assert.equal(allowedSince(store, { from, name: 'kb' }), null);
  assert.equal(allowedSince(store, { from, name: 'web' }), T0 + HOUR, 'the entry for web is another one');
  at(5);
  assert.equal(takeBack(store, { from, name: 'web' }), true);
  assert.equal(allowedSince(store, { from, name: 'web' }), null);
  assert.equal(takeBack(store, { from, name: 'web' }), false);

  assert.deepEqual(records(store), [
    { time: T0 + HOUR, direction: 'in', from, outcome: 'allowed', result: 'web' },
    { time: T0 + 3 * HOUR, direction: 'in', from, outcome: 'allowed', result: 'every name' },
    { time: T0 + 4 * HOUR, direction: 'in', from, outcome: 'taken back', result: 'every name' },
    { time: T0 + 5 * HOUR, direction: 'in', from, outcome: 'taken back', result: 'web' },
  ]);
  assert.equal(isFriend(store, P1.id), true, 'the friendship stays');
});

test('a sender that is added but not a friend yet has no permission, whatever the table holds', T, (t) => {
  const { store } = receiver(t, STUDIO);
  addOn(store, A, P1);
  const put = store.db.prepare('INSERT INTO allowed (from_id, to_name, since) VALUES (?, ?, ?)');
  for (const from of [one, idText(STUDIO.id)]) put.run(from, '', T0);
  assert.equal(allowedSince(store, { from: idText(STUDIO.id), name: 'web' }), T0, 'the row of a friend counts');
  assert.equal(allowedSince(store, { from: one, name: 'web' }), null);
  assert.deepEqual(listAllowed(store).map((e) => e.from), [idText(STUDIO.id)]);
  assert.equal(takeBack(store, { from: one }), false);
});

for (const [when, removedAt] of [['later', T0 + HOUR], ['with a clock that was set back', T0 - HOUR]]) {
  test(`a friend removed ${when} and added again has no permission`, T, (t) => {
    const { store } = receiver(t, P1);
    allow(store, { from: one, now: T0 });
    allow(store, { from: one, name: 'web', now: T0 });
    assert.equal(allowedSince(store, { from: one, name: 'web' }), T0);

    assert.equal(removeFriend(store, { peerId: P1.id, now: removedAt }).outcome, 'removed');
    assert.deepEqual(listAllowed(store), []);
    addAgain(store, P1, removedAt + 1000);
    assert.equal(allowedSince(store, { from: one, name: 'web' }), null);
    assert.equal(allowedSince(store, { from: one }), null);
    assert.deepEqual(listAllowed(store), []);
  });
}

for (const [when, removedAt] of [['later', T0 + HOUR], ['in the same millisecond', T0]]) {
  test(`a removal by an older version ${when} ends each permission, also after a new add, and only what is given anew counts`, T, (t) => {
    const { store, clock } = receiver(t, P1);
    const from = one;
    allow(store, { from, now: T0 });
    allow(store, { from, name: 'web', now: T0 });
    const before = records(store);
    assert.equal(before.length, 2, 'set-up: both are given');

    const nothingCounts = (what) => {
      assert.equal(allowedSince(store, { from }), null, what);
      assert.equal(allowedSince(store, { from, name: 'web' }), null, what);
      assert.deepEqual(listAllowed(store), [], what);
      assert.equal(takeBack(store, { from, name: 'web' }), false, what);
    };
    removeAsOlderVersion(store, from, removedAt);
    nothingCounts('removed');
    addAgain(store, P1, removedAt + 1000);
    nothingCounts('added again');
    assert.deepEqual(records(store), before, 'nothing was there to take back');

    clock.now = removedAt + HOUR;
    assert.deepEqual(allow(store, { from, name: 'web' }), { since: removedAt + HOUR }, 'a new permission, not the old one');
    assert.equal(allowedSince(store, { from, name: 'web' }), removedAt + HOUR);
    assert.equal(allowedSince(store, { from, name: 'kb' }), null, 'the old one for every name stays ended');
    assert.equal(records(store).length, 3);
  });
}

test('a permission given after a removal counts, also when the clock was set back behind that removal', T, (t) => {
  for (const remove of [
    (store, now) => removeFriend(store, { peerId: P1.id, now }),
    (store, now) => removeAsOlderVersion(store, one, now),
  ]) {
    const { store, clock } = receiver(t, P1);
    const removedAt = T0 + DAY;
    allow(store, { from: one, name: 'web', now: T0 });
    remove(store, removedAt);
    addAgain(store, P1, removedAt + 1000);

    clock.now = T0 + HOUR;
    const { since } = allow(store, { from: one, name: 'web' });
    assert.ok(since > removedAt, `${since} is later than the removal at ${removedAt}`);
    assert.equal(allowedSince(store, { from: one, name: 'web' }), since);
    assert.deepEqual(allow(store, { from: one, name: 'web' }), { since }, 'it counts already');
    assert.equal(allowedSince(store, { from: one, name: 'kb' }), null);
  }
});

test('a permission belongs to the identity: another one with the same address has none, neither beside the first nor after it', T, (t) => {
  const { store } = receiver(t, P1, P2);
  assert.deepEqual([...friendsAt(store, LAPTOP)].sort(), [one, two].sort());
  allow(store, { from: one, now: T0 });
  assert.equal(allowedSince(store, { from: one, name: 'web' }), T0);
  assert.equal(allowedSince(store, { from: two, name: 'web' }), null);
  assert.deepEqual(listAllowed(store), [{ from: one, address: LAPTOP, name: '', since: T0 }]);

  removeFriend(store, { peerId: P1.id, now: T0 + HOUR });
  assert.deepEqual(friendsAt(store, LAPTOP), [two]);
  assert.equal(allowedSince(store, { from: two, name: 'web' }), null);
  assert.deepEqual(listAllowed(store), []);
});

test('a permission stays when new keys of the friend are confirmed, and is listed under the address that came with them', T, (t) => {
  const moved = 'sam/macbook-2/codex';
  const now = T0 + HOUR;
  const byRotation = (store) => {
    const { card } = cardOf(P1_NEW, { now: T0, address: moved, account: 'p1-msg@my-gcp-project.iam.gserviceaccount.com' });
    const message = { kind: 'rotate', from: P1.id, to: A.id, id: mid(7), created: T0, expires: T0 + DAY };
    assert.equal(receiveRotate(store, { self: selfOf(A), message, card, now }).outcome, 'pending');
    assert.equal(allowedSince(store, { from: one, name: 'web' }), T0, 'also while the new keys wait');
    assert.equal(confirmRotation(store, { code: codeOf(P1_NEW), now }).outcome, 'confirmed');
  };
  const byConnect = (store) => {
    const them = { id: P1.id, keys: cardKeys(P1_NEW), address: moved };
    assert.equal(connectFriend(store, { peer: () => them, now }).outcome, 'updated');
  };
  for (const change of [byRotation, byConnect]) {
    const { store } = receiver(t, P1);
    allow(store, { from: one, name: 'web', now: T0 });
    change(store);
    assert.equal(allowedSince(store, { from: one, name: 'web' }), T0);
    assert.deepEqual(listAllowed(store), [{ from: one, address: moved, name: 'web', since: T0 }]);
    assert.deepEqual(friendsAt(store, moved), [one]);
    assert.deepEqual(friendsAt(store, LAPTOP), []);
  }
});

test('the list is sorted by address, then name; only confirmed friends hold an address', T, (t) => {
  const { store } = receiver(t, P1, STUDIO, ORCA);
  putCard(store, P2);
  addOn(store, A, P2); // its card names the address, but it is not a friend yet
  assert.deepEqual(friendsAt(store, LAPTOP), [one]);
  assert.deepEqual(friendsAt(store, 'sam/macbook/copilot'), []);
  const given = [[STUDIO, 'kb'], [P1, 'web'], [ORCA, ''], [P1, ''], [STUDIO, ''], [P1, 'kb']];
  given.forEach(([who, name], i) => allow(store, { from: idText(who.id), name, now: T0 + i }));
  assert.deepEqual(listAllowed(store).map((e) => `${e.address} ${e.name} ${e.since - T0}`), [
    'sam/macbook/codex  3',
    'sam/macbook/codex kb 5',
    'sam/macbook/codex web 1',
    'sam/macbook/orca  2',
    'sam/studio/claude-code  4',
    'sam/studio/claude-code kb 0',
  ]);
});

test('a store that an older version made gets the table when it is opened, and keeps its friends', T, (t) => {
  const { s, file, store: made } = receiver(t, P1);
  // The rest of the file is as such a version leaves it.
  made.db.exec('DROP TABLE IF EXISTS allowed');
  made.close();
  const open = () => {
    const store = openStore(file, { now: () => T0 });
    s.onCleanup(() => store.close());
    return store;
  };
  const upgraded = open();
  assert.deepEqual(listAllowed(upgraded), []);
  allow(upgraded, { from: one, name: 'web' });
  upgraded.close();
  assert.equal(allowedSince(open(), { from: one, name: 'web' }), T0, 'opening it again keeps what was given');
});

test('giving and taking back each note that the user decided on this friend; a call that took nothing back does not', T, (t) => {
  const { store } = receiver(t, P1, STUDIO);
  const key = decidedKey(one);
  assert.equal(takeBack(store, { from: one }), false);
  assert.equal(store.getState(key), null);
  allow(store, { from: one, name: 'web' });
  assert.equal(typeof store.getState(key), 'string');
  assert.equal(store.getState(decidedKey(idText(STUDIO.id))), null, 'the other friend is not decided on');

  // Without the note from the giving, taking back has to make it.
  store.db.prepare('DELETE FROM state WHERE key = ?').run(key);
  assert.equal(takeBack(store, { from: one, name: 'web' }), true);
  assert.equal(typeof store.getState(key), 'string');
});

test('each mark of an agent counts by itself, whatever its value; other variables do not', T, () => {
  for (const mark of ['CLAUDECODE', 'AI_AGENT', 'CODEX_CI', 'CODEX_THREAD_ID', 'ORCA_AGENT_SESSION_ID', 'COPILOT_AGENT_SESSION_ID']) {
    for (const value of ['1', '0', '']) {
      assert.equal(inAgentSession({ PATH: '/usr/bin', [mark]: value }), true, `${mark}="${value}"`);
    }
  }
  assert.equal(inAgentSession({ PATH: '/usr/bin', TERM: 'xterm', CI: 'true' }), false);
});

test('the five apps have the names that their users know', T, () => {
  assert.deepEqual({ ...APP_NAMES }, {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    orca: 'Orca',
    antigravity: 'Antigravity',
    copilot: 'GitHub Copilot',
  });
});
