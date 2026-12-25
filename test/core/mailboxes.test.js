// Tests of the mailboxes of an app on this computer: core/mailboxes.js
// listMailboxes(store, { fallback, now }) -> [{ bot, name, chat, since }].
// Written from the requirement, not from the code: spec chat-views "The panel
// of an app" (the mailboxes, scenario "The mailboxes"); design.md of the
// change hand-over-jobs-with-trust-per-friend, decision 43 (which names are
// listed: the pairs in `chats`, the fallback with `home`, the pairs of current
// unread messages, an empty or NULL chat name counting as `home`; each once).
//
// The store is a scratch one; friends and notices are set up through the real
// paths (befriend, receiveBatch, removeFriend). A report of Heyfleet is
// inserted as core/sent.js inserts one.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as receive from '../../core/receive.js';
import { setChat } from '../../core/chats.js';
import { removeFriend, idText } from '../../core/friends.js';
import {
  A, B, C, T0, MINUTE, HOUR,
  SUBSCRIPTION, certs, hex, mid, notice, befriend, storeCardOf, fakePubSub, setup,
} from './helpers/messages.js';

const T = { timeout: 30_000 };

async function loadModule() {
  return import('../../core/mailboxes.js');
}

// Times: the friends are made at T0 - DAY (helpers); notices come at BASE + n.
const BASE = T0;
const RECEIVED = BASE + 2 * MINUTE; // when the batch is received
const NOW = BASE + 30 * MINUTE; // when the list is asked for
const SET_KQ = BASE - 9 * HOUR; // chat-1 took kq/home
const SET_HELPER = BASE - 2 * HOUR; // chat-2 took shop-helper/review

// A notice made by the shared helper, stored through receiveBatch.
const make = ({ n, from = B, toBot = 'kq', toChat = '', created = BASE + n, expires = BASE + HOUR }) =>
  notice({ n, from, toBot, toChat, body: `notice ${n}`, created, expires });

async function seed(ctx, list, { now = RECEIVED } = {}) {
  const made = list.map(make);
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: made.map((m) => m.pulled),
    now,
    certs,
  });
  assert.deepEqual(out.results.map((r) => r.result), made.map(() => 'stored'), 'set-up: notices stored through receiveBatch');
  return made;
}

// A report of Heyfleet itself, inserted the way core/sent.js reportUnread does.
function insertReport(store, { id, toBot, toChat, created = BASE + 50, expires = BASE + HOUR }) {
  store.db
    .prepare(
      `INSERT INTO messages (message_id, kind, to_bot, to_chat, body, created, expires, wake, state)
       VALUES (?, 'report', ?, ?, ?, ?, ?, 1, 'unread')`,
    )
    .run(id, toBot, toChat, 'a report of heyfleet', created, expires);
}

// Every row of every table, to see that nothing is written.
function snapshot(store) {
  const tables = store.db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((r) => r.name);
  const out = {};
  for (const name of tables) out[name] = store.db.prepare(`SELECT * FROM "${name}"`).all().map((r) => ({ ...r }));
  return out;
}

// The world of the scenario "The mailboxes", and more:
// - chat-1 holds kq/home since SET_KQ; chat-2 holds shop-helper/review since SET_HELPER;
// - a notice for kq with no chat name (n 1), and one whose to_chat is NULL (n 2);
// - a notice for qa/review (n 3) and one for qa with no chat name (n 4), held by no chat;
// - an expired unread notice for old/home (n 5, expired before NOW);
// - a read notice for done/home (n 6);
// - a notice from C for gone/home (n 7), C removed after it came;
// - a report of Heyfleet for ops/alerts, held by no chat.
async function world(t) {
  const ctx = setup(t, { prefix: 'mailboxes-', storeNow: () => BASE });
  const { store } = ctx;
  storeCardOf(store, B);
  befriend(store, B, { card: false, helloId: mid(0xf0) });
  storeCardOf(store, C);
  befriend(store, C, { card: false, helloId: mid(0xf1) });
  assert.equal(setChat(store, { chat: 'chat-1', bot: 'kq', name: 'home', now: SET_KQ }).status, 'set');
  assert.equal(setChat(store, { chat: 'chat-2', bot: 'shop-helper', name: 'review', now: SET_HELPER }).status, 'set');
  await seed(ctx, [
    { n: 1, toBot: 'kq', toChat: '' },
    { n: 2, toBot: 'kq', toChat: '' },
    { n: 3, toBot: 'qa', toChat: 'review' },
    { n: 4, toBot: 'qa', toChat: '' },
    { n: 5, toBot: 'old', toChat: '', expires: BASE + 10 * MINUTE },
    { n: 6, toBot: 'done', toChat: '' },
    { n: 7, from: C, toBot: 'gone', toChat: '' },
  ]);
  store.db.prepare('UPDATE messages SET to_chat = NULL WHERE message_id = ?').run(hex(mid(2)));
  store.db.prepare(`UPDATE messages SET state = 'read' WHERE message_id = ?`).run(hex(mid(6)));
  assert.equal(removeFriend(store, { peerId: C.id, now: RECEIVED + MINUTE }).outcome, 'removed', 'set-up: C is removed after its notice came');
  insertReport(store, { id: 'report-1', toBot: 'ops', toChat: 'alerts' });
  return ctx;
}

const EXPECTED = [
  { bot: 'kq', name: 'home', chat: 'chat-1', since: SET_KQ, fallback: false },
  { bot: 'main', name: 'home', chat: null, since: null, fallback: true },
  { bot: 'ops', name: 'alerts', chat: null, since: null, fallback: false },
  { bot: 'qa', name: 'home', chat: null, since: null, fallback: false },
  { bot: 'qa', name: 'review', chat: null, since: null, fallback: false },
  { bot: 'shop-helper', name: 'review', chat: 'chat-2', since: SET_HELPER, fallback: false },
];

test('listMailboxes: held pairs, the fallback, and the pairs of current unread messages, each once, sorted', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const out = listMailboxes(store, { fallback: 'main', now: NOW });
  assert.deepEqual(out, EXPECTED);
});

test('listMailboxes: the fallback may be given as a function, as currentFallback takes it', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  assert.deepEqual(listMailboxes(store, { fallback: () => 'main', now: NOW }), EXPECTED);
});

test('listMailboxes: a held pair has its chat id and set_at as a number', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const kq = listMailboxes(store, { fallback: 'main', now: NOW }).find((m) => m.bot === 'kq' && m.name === 'home');
  assert.equal(kq.chat, 'chat-1');
  assert.equal(typeof kq.since, 'number');
  assert.equal(kq.since, SET_KQ);
});

test('listMailboxes: a message for kq with an empty or NULL chat name counts as kq/home, listed once with the chat that holds it', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const out = listMailboxes(store, { fallback: 'main', now: NOW });
  const kq = out.filter((m) => m.bot === 'kq');
  assert.deepEqual(kq, [{ bot: 'kq', name: 'home', chat: 'chat-1', since: SET_KQ, fallback: false }]);
  assert.ok(!out.some((m) => m.name === '' || m.name === null), 'no mailbox with an empty chat name');
});

test('listMailboxes: a message for qa/review that no chat holds is listed with chat null and since null', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const out = listMailboxes(store, { fallback: 'main', now: NOW });
  assert.deepEqual(out.find((m) => m.bot === 'qa' && m.name === 'review'), { bot: 'qa', name: 'review', chat: null, since: null, fallback: false });
});

test('listMailboxes: an expired unread message, a read message and one from a friend removed after it came are left out', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const bots = listMailboxes(store, { fallback: 'main', now: NOW }).map((m) => m.bot);
  for (const left of ['old', 'done', 'gone']) assert.ok(!bots.includes(left), `${left} is not listed`);
});

test('listMailboxes: an unexpired message is listed until it expires', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  // Before n 5 expired, old/home is listed; after BASE + HOUR, only held pairs and the fallback are.
  const early = listMailboxes(store, { fallback: 'main', now: BASE + 5 * MINUTE });
  assert.deepEqual(early.find((m) => m.bot === 'old'), { bot: 'old', name: 'home', chat: null, since: null, fallback: false });
  const late = listMailboxes(store, { fallback: 'main', now: BASE + 2 * HOUR });
  assert.deepEqual(late, [
    { bot: 'kq', name: 'home', chat: 'chat-1', since: SET_KQ, fallback: false },
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true },
    { bot: 'shop-helper', name: 'review', chat: 'chat-2', since: SET_HELPER, fallback: false },
  ]);
});

test('listMailboxes: a report of Heyfleet counts, though no friend sent it', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const out = listMailboxes(store, { fallback: 'main', now: NOW });
  assert.deepEqual(out.find((m) => m.bot === 'ops'), { bot: 'ops', name: 'alerts', chat: null, since: null, fallback: false });
});

test('listMailboxes: a fallback that a chat holds is listed once, with that chat', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const at = BASE - HOUR;
  assert.equal(setChat(store, { chat: 'chat-3', bot: 'main', name: 'home', now: at }).status, 'set');
  const main = listMailboxes(store, { fallback: 'main', now: NOW }).filter((m) => m.bot === 'main');
  assert.deepEqual(main, [{ bot: 'main', name: 'home', chat: 'chat-3', since: at, fallback: true }]);
});

test('listMailboxes: another fallback name is the one listed', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const out = listMailboxes(store, { fallback: 'desk', now: NOW });
  assert.deepEqual(out.find((m) => m.bot === 'desk'), { bot: 'desk', name: 'home', chat: null, since: null, fallback: true });
  assert.ok(!out.some((m) => m.bot === 'main'), 'main is not the fallback here');
});

test('listMailboxes: each pair once, also when a held pair has messages and the fallback has messages', T, async (t) => {
  const ctx = await world(t);
  const { listMailboxes } = await loadModule();
  await seed(ctx, [
    { n: 8, toBot: 'kq', toChat: 'home' },
    { n: 9, toBot: 'main', toChat: '' },
    { n: 10, toBot: 'shop-helper', toChat: 'review' },
    { n: 11, toBot: 'qa', toChat: 'review' },
  ]);
  const out = listMailboxes(ctx.store, { fallback: 'main', now: NOW });
  const keys = out.map((m) => `${m.bot}/${m.name}`);
  assert.deepEqual(keys, [...new Set(keys)], 'no pair twice');
  assert.deepEqual(out, EXPECTED);
});

test('listMailboxes: an empty store lists only the fallback', T, async (t) => {
  const { store } = setup(t, { prefix: 'mailboxes-empty-', storeNow: () => BASE });
  const { listMailboxes } = await loadModule();
  assert.deepEqual(listMailboxes(store, { fallback: 'main', now: NOW }), [{ bot: 'main', name: 'home', chat: null, since: null, fallback: true }]);
});

test('listMailboxes: reads only, nothing is written to the store', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const before = snapshot(store);
  listMailboxes(store, { fallback: 'main', now: NOW });
  listMailboxes(store, { fallback: () => 'desk', now: NOW });
  assert.deepEqual(snapshot(store), before);
});

test('listMailboxes: fallback is true only on the fallback name\'s home row, also when a chat holds it', T, async (t) => {
  const { store } = await world(t);
  const { listMailboxes } = await loadModule();
  const marks = (list) => list.map((m) => [`${m.bot}/${m.name}`, m.fallback]);
  assert.deepEqual(marks(listMailboxes(store, { fallback: 'main', now: NOW })), [
    ['kq/home', false], ['main/home', true], ['ops/alerts', false], ['qa/home', false], ['qa/review', false], ['shop-helper/review', false],
  ]);
  // kq as the fallback: its held home row is the fallback row
  assert.deepEqual(marks(listMailboxes(store, { fallback: 'kq', now: NOW })), [
    ['kq/home', true], ['ops/alerts', false], ['qa/home', false], ['qa/review', false], ['shop-helper/review', false],
  ]);
  // a chat that holds main/home keeps the mark on main/home, and none on main's other names
  assert.equal(setChat(store, { chat: 'chat-3', bot: 'main', name: 'home', now: BASE - HOUR }).status, 'set');
  assert.equal(setChat(store, { chat: 'chat-4', bot: 'main', name: 'desk', now: BASE - HOUR }).status, 'set');
  const main = listMailboxes(store, { fallback: 'main', now: NOW }).filter((m) => m.bot === 'main');
  assert.deepEqual(main, [
    { bot: 'main', name: 'desk', chat: 'chat-4', since: BASE - HOUR, fallback: false },
    { bot: 'main', name: 'home', chat: 'chat-3', since: BASE - HOUR, fallback: true },
  ]);
});

// The rule `removed_at IS NULL OR created > removed_at`: C was removed and is a
// friend again, so the state alone lets its rows through. n 7 came before the
// removal and is set back to unread with no removal mark, as an older version's
// removeFriend left such rows; it must stay out. A notice that came after the
// removal counts.
test('listMailboxes: a friend removed and added again: a message from before the removal is left out, one from after counts', T, async (t) => {
  const ctx = await world(t);
  const { store } = ctx;
  store.db.prepare(`UPDATE messages SET state = 'unread', removed = NULL WHERE message_id = ?`).run(hex(mid(7)));
  const readded = RECEIVED + 2 * MINUTE;
  befriend(store, C, { now: readded, card: false, helloId: mid(0xf2) });
  const row = store.db.prepare('SELECT state, removed_at FROM friends WHERE id = ?').get(idText(C.id));
  assert.equal(row.state, 'friend', 'set-up: C is a friend again');
  assert.ok(row.removed_at != null && Number(row.removed_at) > BASE + 7, 'set-up: C\'s removal is still recorded, after n 7 came');
  await seed(ctx, [{ n: 12, from: C, toBot: 'back', toChat: '', created: readded + MINUTE }], { now: readded + 2 * MINUTE });
  const { listMailboxes } = await loadModule();
  const bots = listMailboxes(store, { fallback: 'main', now: NOW }).map((m) => m.bot);
  assert.ok(!bots.includes('gone'), 'the message from before the removal is left out');
  assert.ok(bots.includes('back'), 'the message from after the removal counts');
});
