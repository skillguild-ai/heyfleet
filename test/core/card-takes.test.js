// A card says what its side takes, 2026-12-24: the attribute `takes` of the
// Pub/Sub message of a card, with the word `long` for a version that takes texts
// of up to 20,000 characters. It is not signed: it opens nothing, and what a
// wrong word costs is one refused text.
// Spec: identity-and-friends "A card says what its side takes".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as directory from '../../core/directory.js';
import { openStore } from '../../core/store.js';
import { idText, removeFriend } from '../../core/friends.js';
import { friendCode } from '../../core/friend-code.js';
import { scratch } from './helpers/procs.js';
import { MAIN_SCHEMA } from './helpers/main-schema.js';
import { A, B, B2, C, NOW, DAY, MINUTE, ACCOUNT_A, ACCOUNT_B, ADDRESS, setup } from './helpers/messages.js';
import { befriendOn, addOn, cardKeys } from './helpers/peers.js';

const T = { timeout: 30_000 };
const ID_B = idText(B.id);
const ADDRESS_A = ADDRESS.get(A);
const CODE_A = friendCode({ id: A.id, ...cardKeys(A) });
const PROJECT = 'heyfleet-test';
const KEY = 'card-published';

const make = (who, opts = {}) => directory.makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT_B, now: NOW, ...opts });
// The card as another machine sees it: from the Pub/Sub message, not from makeCard.
const pulled = (made) => directory.readCard({ data: made.data, attributes: made.attributes });
const keep = (store, who, opts) => {
  const out = directory.storeCard(store, pulled(make(who, opts)));
  assert.equal(out.outcome, 'stored', 'set-up: the card is kept');
};

// ------------------------------------------------------------ on the wire

test('makeCard says `long` for this version, nothing for an older one, and another text as it is', () => {
  assert.deepEqual(make(B).attributes, { v: '1', k: 'card', takes: 'long' });
  assert.deepEqual(make(B, { takes: null }).attributes, { v: '1', k: 'card' });
  assert.deepEqual(make(B, { takes: 'long,jobs' }).attributes, { v: '1', k: 'card', takes: 'long,jobs' });
});

test('readCard gives what the attribute says, or null', () => {
  assert.equal(pulled(make(B)).takes, 'long');
  assert.equal(pulled(make(B, { takes: null })).takes, null);
  assert.equal(pulled(make(B, { takes: 'long,jobs' })).takes, 'long,jobs');
});

test('the attribute is not signed: a changed, strange or missing one never refuses the card, and changes nothing else in it', () => {
  const made = make(B);
  const { takes: _, ...rest } = pulled(made);
  for (const takes of [undefined, '', ',,,', 'LONG', 'x'.repeat(2000), 'long\nlong', '😀']) {
    const attributes = { v: '1', k: 'card', ...(takes === undefined ? {} : { takes }) };
    const card = directory.readCard({ data: made.data, attributes });
    const { takes: read, ...same } = card;
    const what = `takes: ${JSON.stringify(takes)?.slice(0, 40)}`;
    assert.equal(read, takes ?? null, what);
    assert.deepEqual(same, rest, what);
  }
});

// ------------------------------------------------------------ takesLong

test('takesLong: true for a friend whose newest card has the word, false without the word', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, { card: false });
  assert.equal(directory.takesLong(store, ID_B), false, 'no card yet');
  keep(store, B, { now: NOW, takes: null });
  assert.equal(directory.takesLong(store, ID_B), false, 'an older version');
  keep(store, B, { now: NOW + 1 });
  assert.equal(directory.takesLong(store, ID_B), true, 'updated');
  keep(store, B, { now: NOW + 2, takes: null });
  assert.equal(directory.takesLong(store, ID_B), false, 'back on the older version');
});

test('takesLong: the word stands among others, with commas between; words like it and unknown ones count for nothing', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, { card: false });
  const cases = [
    ['long', true], ['long,jobs', true], ['jobs,long', true], ['a,long,b', true], ['x:y,long', true],
    ['', false], ['jobs', false], ['longer', false], ['no-long', false], ['LONG', false], ['long:no', false], ['long;jobs', false],
  ];
  cases.forEach(([takes, expected], i) => {
    keep(store, B, { now: NOW + i, takes });
    assert.equal(directory.takesLong(store, ID_B), expected, JSON.stringify(takes));
  });
});

test('takesLong: an older card that comes late does not take the word away', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, { card: false });
  keep(store, B, { now: NOW });
  directory.storeCard(store, pulled(make(B, { now: NOW - DAY, takes: null })));
  assert.equal(directory.takesLong(store, ID_B), true);
});

test('takesLong: false for a side that is no friend, or no friend any more, whatever its card says', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  keep(store, C, { now: NOW });
  assert.equal(directory.takesLong(store, idText(C.id)), false, 'a stranger');
  befriendOn(store, A, B, {});
  assert.equal(directory.takesLong(store, ID_B), true, 'set-up');
  removeFriend(store, { peerId: B.id, now: NOW });
  assert.equal(directory.takesLong(store, ID_B), false, 'removed');
  assert.equal(directory.takesLong(store, 'no-such-id'), false);
});

test('takesLong: false when the card has another code than the friend', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, {});
  keep(store, B2, { now: NOW }); // the same id with other keys, not confirmed here
  assert.equal(directory.takesLong(store, ID_B), false);
});

test('each friend by its own card', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, {});
  befriendOn(store, A, C, { card: false });
  keep(store, C, { now: NOW, takes: null });
  assert.deepEqual([ID_B, idText(C.id)].map((id) => directory.takesLong(store, id)), [true, false]);
});

// ------------------------------------------------------------ an older program beside this one

// The statement of the versions up to 0.5.2, which know no column `takes`.
function storeAsOlder(store, card) {
  store.db.prepare(
    `INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET created = excluded.created, expires = excluded.expires, data = excluded.data`,
  ).run(card.id, card.created, card.expires, card.data);
}

test('an older program stores a newer card into the same store: the word of the card before counts for nothing', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, { card: false });
  keep(store, B, { now: NOW });
  assert.equal(directory.takesLong(store, ID_B), true, 'set-up');
  storeAsOlder(store, pulled(make(B, { now: NOW + MINUTE, takes: null })));
  assert.equal(directory.takesLong(store, ID_B), false, 'the word belongs to the older card');
  keep(store, B, { now: NOW + 2 * MINUTE });
  assert.equal(directory.takesLong(store, ID_B), true, 'and the next card is read as ever');
});

test('two cards made in the same millisecond are still two cards', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, { card: false });
  keep(store, B, { now: NOW, messageId: Buffer.alloc(16, 1) });
  storeAsOlder(store, pulled(make(B, { now: NOW, takes: null, messageId: Buffer.alloc(16, 2) })));
  assert.equal(directory.takesLong(store, ID_B), false);
});

test('a store of an older version gets the column when it is opened; its cards stay, and say nothing until the next one', (t) => {
  const s = scratch(t, 'card-takes-');
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec(MAIN_SCHEMA);
  storeAsOlder({ db: old }, pulled(make(B, { now: NOW - DAY })));
  old.close();
  const store = openStore(file);
  s.onCleanup(() => store.close());
  assert.ok(directory.getCard(store, { id: ID_B }, { now: NOW }) ?? directory.getCard(store, { id: B.id }, { now: NOW }), 'the card is still there');
  befriendOn(store, A, B, { card: false });
  assert.equal(directory.takesLong(store, ID_B), false);
  keep(store, B, { now: NOW });
  assert.equal(directory.takesLong(store, ID_B), true);
  openStore(file).close(); // opening it again changes nothing
  assert.equal(directory.takesLong(store, ID_B), true);
});

// ------------------------------------------------------------ the own card

function publishes() {
  const calls = [];
  return {
    calls,
    async publish(topic, messages) {
      calls.push(...messages);
      return messages.map((_, i) => `m${calls.length}-${i}`);
    },
  };
}

test('after an update from 0.5.2 the card goes out again, once, with the word', T, async (t) => {
  const { store, lease } = setup(t, { prefix: 'card-takes-' });
  const pubsub = publishes();
  const refresh = (now) => directory.refreshCard({ lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, project: PROJECT, now });
  assert.equal((await refresh(NOW)).outcome, 'published');
  // What 0.5.2 leaves: the same record without the word.
  store.setState(KEY, JSON.stringify({ project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A }));
  assert.equal((await refresh(NOW + MINUTE)).outcome, 'published', 'fresh, but it does not say what this side takes');
  assert.equal((await refresh(NOW + 2 * MINUTE)).outcome, 'fresh', 'not again');
  assert.deepEqual(pubsub.calls.map((m) => m.attributes.takes), ['long', 'long']);
  assert.equal(directory.publishedCard(store).takes, 'long');
});

test('the record of the published card carries the word', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  const record = { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A };
  directory.recordPublishedCard(store, record);
  assert.deepEqual(directory.publishedCard(store), { ...record, takes: 'long' });
});
