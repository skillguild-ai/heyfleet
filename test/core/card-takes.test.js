// A card says what its side takes: the attribute `takes` of the Pub/Sub message
// of a card, with the word `long` for a version that takes texts of up to 7,500
// UTF-8 bytes. It is not signed: it opens nothing, and what a wrong word costs is
// one refused text. The store keeps the word in the column `takes` of `cards`,
// tied to the card it came with; a store that an older program wrote to is
// caught up by reading the directory back once.
// Spec (change hand-over-jobs-with-trust-per-friend): identity-and-friends "A card
// says what its side takes", for the word `long` only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as directory from '../../core/directory.js';
import { openStore } from '../../core/store.js';
import { idText, removeFriend } from '../../core/friends.js';
import { startMailroom } from '../../core/mailroom.js';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { friendCode } from '../../core/friend-code.js';
import { scratch, sleep, waitFor } from './helpers/procs.js';
import { fakeGoogle } from './helpers/google.js';
import { MAIN_SCHEMA } from './helpers/main-schema.js';
import { SCHEMA_052 } from './helpers/schema-0.5.2.js';
import { A, B, B2, C, NOW, DAY, MINUTE, ACCOUNT_A, ACCOUNT_B, ADDRESS, certs, messageRows, notice, otherConnection, setup, takeOver } from './helpers/messages.js';
import { befriendOn, addOn, cardKeys } from './helpers/peers.js';

const T = { timeout: 30_000 };
const ID_B = idText(B.id);
const ADDRESS_A = ADDRESS.get(A);
const CODE_A = friendCode({ id: A.id, ...cardKeys(A) });
const PROJECT = 'heyfleet-test';
const KEY = 'card-published';
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

const make = (who, opts = {}) => directory.makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT_B, now: NOW, ...opts });
// The card as another machine sees it: from the Pub/Sub message, not from makeCard.
const pulled = (made) => directory.readCard({ data: made.data, attributes: made.attributes });
const keep = (store, who, opts) => {
  const out = directory.storeCard(store, pulled(make(who, opts)));
  assert.equal(out.outcome, 'stored', 'set-up: the card is kept');
};

// ------------------------------------------------------------ on the wire

test('makeCard says `long,jobs` for this version, nothing for an older one, and another text as it is', () => {
  assert.deepEqual(make(B).attributes, { v: '1', k: 'card', takes: 'long,jobs', heyfleet: PKG_VERSION });
  assert.deepEqual(make(B, { takes: null }).attributes, { v: '1', k: 'card', heyfleet: PKG_VERSION });
  assert.deepEqual(make(B, { takes: 'long' }).attributes, { v: '1', k: 'card', takes: 'long', heyfleet: PKG_VERSION });
});

test('readCard gives what the attribute says, or null', () => {
  assert.equal(pulled(make(B)).takes, 'long,jobs');
  assert.equal(pulled(make(B, { takes: null })).takes, null);
  assert.equal(pulled(make(B, { takes: 'long' })).takes, 'long');
});

test('the attribute is not signed: a changed, strange or missing one never refuses the card, and changes nothing else in it', () => {
  const made = make(B);
  const { takes: _, version: _v, ...rest } = pulled(made);
  for (const takes of [undefined, '', ',,,', 'LONG', 'x'.repeat(2000), 'long\nlong', '😀']) {
    const attributes = { v: '1', k: 'card', ...(takes === undefined ? {} : { takes }) };
    const card = directory.readCard({ data: made.data, attributes });
    const { takes: read, version: _rv, ...same } = card;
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

test('a store of 0.5.2 gets the column `takes` in `cards` when it is opened, and a new store has it', (t) => {
  const s = scratch(t, 'card-takes-');
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec(SCHEMA_052);
  storeAsOlder({ db: old }, pulled(make(B, { now: NOW - DAY })));
  old.close();
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const columns = (db) => db.prepare('PRAGMA table_info(cards)').all().map((c) => c.name);
  assert.ok(columns(store.db).includes('takes'), `the columns: ${columns(store.db)}`);
  assert.equal(directory.getCard(store, { id: B.id }, { now: NOW })?.id, ID_B, 'the card of 0.5.2 is still there');
  const fresh = setup(t, { prefix: 'card-takes-' }).store;
  assert.ok(columns(fresh.db).includes('takes'));
});

test('0.5.2 can still store a card into a store of this version, with its own statement', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  keep(store, B, { now: NOW });
  assert.doesNotThrow(() => storeAsOlder(store, pulled(make(B, { now: NOW + MINUTE }))));
  assert.equal(directory.getCard(store, { id: B.id }, { now: NOW + MINUTE }).created, NOW + MINUTE);
});

// ------------------------------------------------------------ missesWords

test('missesWords: false for an empty store and for cards that this version stored, with a word or without', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  assert.equal(directory.missesWords(store, NOW), false, 'no cards');
  keep(store, B, { now: NOW });
  keep(store, C, { now: NOW, takes: null });
  assert.equal(directory.missesWords(store, NOW), false);
});

test('missesWords: true for a current card that an older program stored, also over a row that had the words of the card before', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  storeAsOlder(store, pulled(make(B, { now: NOW })));
  assert.equal(directory.missesWords(store, NOW), true, 'the column is empty');

  const other = setup(t, { prefix: 'card-takes-' }).store;
  keep(other, B, { now: NOW });
  storeAsOlder(other, pulled(make(B, { now: NOW + MINUTE })));
  assert.equal(directory.missesWords(other, NOW + MINUTE), true, 'the words there are those of the card before');
});

test('missesWords: false again once the same card was seen again and its words learned, also when it says nothing', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  const long = pulled(make(B, { now: NOW }));
  const silent = pulled(make(C, { now: NOW, takes: null }));
  storeAsOlder(store, long);
  storeAsOlder(store, silent);
  assert.equal(directory.missesWords(store, NOW), true, 'set-up');
  assert.equal(directory.storeCard(store, long).outcome, 'duplicate');
  assert.equal(directory.missesWords(store, NOW), true, 'the card of C still misses its words');
  assert.equal(directory.storeCard(store, silent).outcome, 'duplicate');
  assert.equal(directory.missesWords(store, NOW), false);
});

test('missesWords: a card of an older program that has expired does not count', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  const card = pulled(make(B, { now: NOW - DAY, lifetimeMs: DAY / 2 }));
  storeAsOlder(store, card);
  assert.equal(directory.missesWords(store, NOW), false, 'expired');
  assert.equal(directory.missesWords(store, NOW - DAY + 1000), true, 'while it was current');
});

// ------------------------------------------------------------ the same card seen again

// A card that was there already must still give its word, or a friend that was
// updated counts as old until its next card, up to a day.

const again = (store, card, outcome = 'duplicate') => assert.deepEqual(directory.storeCard(store, card), { outcome });

test('a card that an older program stored gives its word when it is seen again', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, { card: false });
  const first = pulled(make(B, { now: NOW }));
  storeAsOlder(store, first);
  assert.equal(directory.takesLong(store, ID_B), false, 'set-up: the store has no word');
  again(store, first);
  assert.equal(directory.takesLong(store, ID_B), true);

  const second = pulled(make(B, { now: NOW + MINUTE }));
  storeAsOlder(store, second);
  assert.equal(directory.takesLong(store, ID_B), false, 'set-up: the word there is that of the card before');
  again(store, second);
  assert.equal(directory.takesLong(store, ID_B), true);

  const third = pulled(make(B, { now: NOW + 2 * MINUTE, takes: null }));
  storeAsOlder(store, third);
  again(store, third);
  assert.equal(directory.takesLong(store, ID_B), false, 'a card that says nothing gives no word');
  assert.equal(directory.getCard(store, { id: B.id }, { now: NOW }).messageId, third.messageId, 'the card is as it was');
});

test('seeing the card again gives a stranger nothing', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  const card = pulled(make(C));
  storeAsOlder(store, card);
  again(store, card);
  assert.equal(directory.takesLong(store, idText(C.id)), false);
});

test('what the store knows of a card stays: the same card with another word changes nothing, in either direction', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, { card: false });
  // The attribute is not signed, so the same card can come with another one.
  const both = (now) => {
    const { data } = make(B, { now });
    const as = (takes) => directory.readCard({ data, attributes: { v: '1', k: 'card', ...takes } });
    return [as({ takes: 'long' }), as({})];
  };
  const [long, silent] = both(NOW);
  assert.equal(directory.storeCard(store, long).outcome, 'stored');
  again(store, silent);
  assert.equal(directory.takesLong(store, ID_B), true, 'stored with the word');

  const [long2, silent2] = both(NOW + 1);
  assert.equal(directory.storeCard(store, silent2).outcome, 'stored');
  again(store, long2);
  assert.equal(directory.takesLong(store, ID_B), false, 'stored without it');

  const [long3, silent3] = both(NOW + 2);
  storeAsOlder(store, long3);
  again(store, silent3);
  again(store, long3);
  assert.equal(directory.takesLong(store, ID_B), false, 'an older program stored it, and it was seen without the word first');

  const [long4, silent4] = both(NOW + 3);
  storeAsOlder(store, long4);
  again(store, long4);
  again(store, silent4);
  assert.equal(directory.takesLong(store, ID_B), true, 'and with the word first');
});

test('an older card that is seen again never gives its word to the newer one', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  befriendOn(store, A, B, { card: false });
  const old = pulled(make(B, { now: NOW }));
  const card = pulled(make(B, { now: NOW + MINUTE, takes: null }));
  for (const put of [storeAsOlder, directory.storeCard]) {
    store.db.prepare('DELETE FROM cards').run();
    directory.storeCard(store, old);
    put(store, card);
    again(store, old, 'superseded');
    assert.equal(directory.takesLong(store, ID_B), false);
    again(store, card);
    again(store, old, 'superseded');
    assert.equal(directory.takesLong(store, ID_B), false);
  }
});

// ------------------------------------------------------------ the mailroom has the cards sent again

const INBOX = `inbox-${idText(A.id)}`;
const DIR = directory.directorySubscription(A.id);
const SEEK = { op: 'seek', sub: DIR, time: NOW - directory.DIRECTORY_SEEK_BACK_MS };

// A's store with B as a friend, no card yet, and a Google that keeps all cards.
// w.time is the clock of every mailroom and tool here.
function older(t) {
  const ctx = setup(t, { prefix: 'card-takes-', acquire: false });
  befriendOn(ctx.store, A, B, { card: false });
  const google = fakeGoogle({ emptyWaitMs: 10 });
  google.addSubscription(INBOX);
  google.addSubscription(DIR);
  const w = { ...ctx, google, time: { now: NOW } };
  w.publish = (who, opts) => {
    const { data, attributes } = make(who, opts);
    return google.client('peer').publish('directory', [{ data, attributes }]);
  };
  // An older program is the mailroom for a while: it takes what waits and stores it its way.
  w.olderRuns = async () => {
    const client = google.client('older');
    for (;;) {
      const batch = await client.pull(DIR);
      if (batch.length === 0) return;
      for (const message of batch) {
        const card = directory.readCard(message);
        const kept = directory.getCard(w.store, { id: card.id }, { now: w.time.now });
        if (!kept || card.created > kept.created) storeAsOlder(w.store, card);
      }
      await client.acknowledge(DIR, batch.map((m) => m.ackId));
    }
  };
  // This version, on a connection of its own, with fast loops.
  w.start = ({ hooks, change = () => {}, ...over } = {}) => {
    const client = google.client('room', hooks);
    change(client);
    const errors = [];
    const room = startMailroom({
      store: otherConnection(ctx.s, ctx.file), identity: A, project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A,
      pubsub: client,
      tokens: {
        async idToken() { throw new Error('no robot in this test'); },
        async accessToken() { throw new Error('no token in this test'); },
      },
      inboxSubscription: INBOX, directorySubscription: DIR, certs, clock: () => w.time.now, holder: 'room',
      takeoverMs: 600_000, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10,
      onError: (error) => errors.push(error),
      ...over,
    });
    ctx.s.onCleanup(() => room.stop());
    const pulls = (sub) => client.calls.filter((c) => c.op === 'pull' && c.sub === sub).length;
    return {
      room, client, errors, stop: () => room.stop(),
      seeks: () => client.calls.filter((c) => c.op === 'seek'),
      // It has looked through the directory: nothing waits there, and it pulled some times more.
      async read() {
        await waitFor(() => pulls(DIR) > 0 && google.queued(DIR) + google.outstanding(DIR) === 0, { timeoutMs: 10_000, what: 'the directory to be read' });
        const before = pulls(DIR);
        await waitFor(() => pulls(DIR) >= before + 5 && google.queued(DIR) + google.outstanding(DIR) === 0, { timeoutMs: 10_000, what: 'more pulls' });
      },
      long: () => waitFor(() => directory.takesLong(w.store, ID_B), { timeoutMs: 10_000, what: "the word of B's card" }),
    };
  };
  return w;
}

test('The older version here read the friend\'s card first: the mailroom goes back 31 days in the directory once, at its start, before it reads it', T, async (t) => {
  const w = older(t);
  keep(w.store, C, { now: NOW }); // known: it does not hide the other one
  await w.publish(B, { now: NOW - DAY });
  await w.olderRuns();
  assert.equal(directory.takesLong(w.store, ID_B), false, 'set-up');

  const one = w.start();
  await one.long();
  await one.read();
  await one.stop();
  assert.deepEqual(one.seeks(), [SEEK], 'one seek, of the directory and not of the inbox');
  const ops = one.client.calls.filter((c) => c.sub === DIR).map((c) => c.op);
  assert.equal(ops[0], 'seek', 'before the first pull of the directory');
  assert.deepEqual(one.errors.map((e) => e.message), []);

  const two = w.start();
  await two.read();
  await two.stop();
  assert.deepEqual(two.seeks(), [], 'the next start knows all cards');
  assert.equal(directory.takesLong(w.store, ID_B), true);
});

test('a card that says nothing is known after it came back: the next start does not go back again', T, async (t) => {
  const w = older(t);
  await w.publish(B, { takes: null });
  await w.olderRuns();
  const one = w.start();
  await one.read();
  await one.stop();
  assert.deepEqual(one.seeks(), [SEEK]);
  const two = w.start();
  await two.read();
  await two.stop();
  assert.deepEqual(two.seeks(), []);
  assert.equal(directory.takesLong(w.store, ID_B), false);
});

for (const [what, fill] of [
  ['no cards', () => {}],
  ['cards that this version stored, with a word and without', (store) => {
    keep(store, B, { takes: null });
    keep(store, C);
  }],
  // A card lives 30 days, and ends at that moment.
  ['only a card of an older program that has expired', (store) => storeAsOlder(store, pulled(make(B, { now: NOW - 30 * DAY })))],
]) {
  test(`the mailroom does not go back in the directory for ${what}`, T, async (t) => {
    const w = older(t);
    fill(w.store);
    const one = w.start();
    await one.read();
    await one.stop();
    assert.deepEqual(one.seeks(), []);
    assert.deepEqual(one.errors.map((e) => e.message), []);
  });
}

test('a card that does not come back: one seek, however many rounds of reading follow', T, async (t) => {
  const w = older(t);
  storeAsOlder(w.store, pulled(make(B))); // never published here: no seek can bring its word
  const one = w.start();
  // A round of reading ends after two empty pulls, so twelve are at least three rounds.
  const pullsAfterSeek = () => {
    const calls = one.client.calls.filter((c) => c.sub === DIR);
    const at = calls.findIndex((c) => c.op === 'seek');
    return at < 0 ? 0 : calls.slice(at).filter((c) => c.op === 'pull').length;
  };
  await waitFor(() => pullsAfterSeek() >= 12, { timeoutMs: 10_000, what: 'three rounds of reading after the seek' });
  assert.equal(one.room.state, 'active');
  await one.stop();
  assert.deepEqual(one.seeks(), [SEEK]);
  assert.equal(directory.takesLong(w.store, ID_B), false, 'set-up: its word never became known');
  assert.deepEqual(one.errors.map((e) => e.message), []);
});

test('no seek goes out for a mailroom that lost the lease while it waited for its token', T, async (t) => {
  const w = older(t);
  await w.publish(B);
  await w.olderRuns();
  let waits = false;
  let go;
  const token = new Promise((resolve) => { go = resolve; });
  const one = w.start({
    renewMs: 600_000, // so that another process can take the lease
    change(client) {
      const { seek } = client;
      client.seek = async (...args) => {
        waits = true;
        await token;
        return seek(...args); // runs the guard first, as the real client does
      };
    },
  });
  await waitFor(() => waits, { timeoutMs: 5000, what: 'the seek to begin' });
  await takeOver(w.s, w.file);
  go();
  await waitFor(() => one.room.state === 'standby', { timeoutMs: 5000, what: 'the mailroom to stand by' });
  await one.stop();
  assert.deepEqual(one.seeks(), []);
});

test('the friend was updated while an older program ran here: after the update `send` takes a long text for it, and so again when the older one ran in between', T, async (t) => {
  const w = older(t);
  assert.equal(setChat(w.store, { chat: 'chat-kq', bot: 'kq', now: NOW }).status, 'set', 'set-up');
  let one = null;
  const tools = createTools({
    store: w.store, identity: A, address: ADDRESS_A, account: ACCOUNT_A, submitTimeoutMs: 10_000, pollMs: 5,
    clock: () => w.time.now, kick: () => one?.room.kick(),
  });
  const send = () => tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'x'.repeat(501) }, { chat: 'chat-kq' });

  for (const round of ['the first time', 'the older one ran in between']) {
    w.time.now += MINUTE;
    await w.publish(B, { now: w.time.now });
    await w.olderRuns();
    assert.equal((await send()).status, 'not-sent', `${round}: set-up, refused before`);
    one = w.start();
    await one.long();
    const out = await send();
    assert.equal(out.status, 'published', `${round}: ${out.text}`);
    await one.read();
    await one.stop();
    assert.equal(one.seeks().length, 1, round);
    assert.deepEqual(one.errors.map((e) => e.message), [], round);
  }
  assert.equal(w.google.published.filter((p) => p.topic === 'messages').length, 2);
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
  assert.deepEqual(pubsub.calls.map((m) => m.attributes.takes), ['long,jobs', 'long,jobs']);
  assert.equal(directory.publishedCard(store).takes, 'long,jobs');
});

test('after an update from the version whose card said long only, the card goes out again, once, with long,jobs', T, async (t) => {
  const { store, lease } = setup(t, { prefix: 'card-takes-' });
  const pubsub = publishes();
  const refresh = (now) => directory.refreshCard({ lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, project: PROJECT, now });
  assert.equal((await refresh(NOW)).outcome, 'published');
  // What the version before jobs leaves: the same record with the word long only.
  store.setState(KEY, JSON.stringify({ project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A, takes: 'long' }));
  assert.equal((await refresh(NOW + MINUTE)).outcome, 'published', 'fresh, but its friends do not know that this side takes jobs');
  assert.equal((await refresh(NOW + 2 * MINUTE)).outcome, 'fresh', 'not again');
  assert.deepEqual(pubsub.calls.map((m) => m.attributes.takes), ['long,jobs', 'long,jobs']);
  assert.equal(directory.publishedCard(store).takes, 'long,jobs');
});

test('the record of the published card carries the word', (t) => {
  const { store } = setup(t, { prefix: 'card-takes-' });
  const record = { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A };
  directory.recordPublishedCard(store, record);
  assert.deepEqual(directory.publishedCard(store), { ...record, takes: 'long,jobs', version: PKG_VERSION });
});
