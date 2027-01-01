// Tests of announcements and reading per receiving chat, core/notices.js.
// Spec: docs/design.md "Mailroom: one per identity", the normative rules under the
//   wake table (check again that the notice is unread, unexpired and from a
//   friend; claim the (message, chat) pair in one statement so each notice is
//   announced at most once per chat; it stays unread until read; delivery
//   attempts counted per message, receiving chat and channel), "Chat
//   identity, routing and reply-to (2026-12-19)" (routing done again at each
//   announcement and each read; v1 rows with no chat name route to home).
// openspec/specs/message-delivery/spec.md: "Routing on the receiving side" (named
//   chat; no chat name or a chat nobody holds; bot nobody set up; only a named
//   chat set up; set up later; no fallback chat either), "Bots are told by a fixed
//   hint" ("heyfleet: N unread for <bot>"; chat with no identity; two chats of
//   one bot), "Reading a notice" (expiry and current friendship checked again
//   at read; friend removed after storing).
//   "Every notice wakes its chat" (a notice from before the update).
// openspec/specs/secure-messages/spec.md: "No duplicates, nothing stale".
// Under test: core/notices.js and core/chats.js. listUnread,
//   claimAnnouncements, readInbox and the attempts work per chat: only the
//   chat the routing picks is told, not another chat of the same bot.
//
// Notices are seeded through receiveBatch (the real path), with the sender
// made a friend through core/friends.js; chats take their identity through
// core/chats.js setChat. Expected values come from the interface and the
// spec. The store is real, under <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { idText, removeFriend } from '../../core/friends.js';
import { openStore } from '../../core/store.js';
import * as receive from '../../core/receive.js';
import * as notices from '../../core/notices.js';
import { scratch } from './helpers/procs.js';
import { PRE_CHAT_SCHEMA } from './helpers/pre-chat-schema.js';
import {
  A, B, B2, T0, NOW, MINUTE, HOUR,
  ACCOUNT_B, ADDRESS, SUBSCRIPTION, REPLY_TO, certs,
  hex, mid, notice, redeliver, makeToken,
  setup, befriend, storeCardOf, messageRows, fakePubSub,
} from './helpers/messages.js';
import { readAll } from './helpers/read-all.js';

const LATER = T0 + 10 * MINUTE; // when the bot looks
const chats = () => import('../../core/chats.js');

// Chat ids as a harness gives them.
const HOME = 'chat-kq-home';
const REVIEW = 'chat-kq-review';
const FALLBACK = 'chat-fallback-home';
const KX = 'chat-kx-home';
const TEMP = 'chat-temporary';

// A notice from B (or `from`) and the Notice listUnread must give for it. The
// byte `wake` says whether the sender expects something; in the Notice it is
// `fyi`, true when nothing is expected.
function noticeOf({
  n,
  from = B,
  fromBot = 'kq-b',
  toBot = 'kq',
  toChat = '',
  replyTo = REPLY_TO,
  wake = false,
  body = `notice ${n}`,
  created = T0 + n,
  expires = T0 + HOUR,
  account = ACCOUNT_B,
  token = null,
  accountOutcome = 'label only',
} = {}) {
  const m = notice({ n, from, fromBot, toBot, toChat, replyTo, wake, body, created, expires, account, token });
  return {
    m,
    id: hex(mid(n)),
    expected: {
      messageId: hex(mid(n)),
      from: idText(from.id),
      fromBot,
      fromAddress: `${ADDRESS.get(from)}/${fromBot}`,
      toBot,
      toChat,
      replyTo,
      fyi: !wake,
      body,
      created,
      expires,
      account,
      accountOutcome,
      senderVersion: '',
    },
  };
}

// Stores the notices through receiveBatch; each must come back stored.
async function seed(ctx, list, { now = NOW } = {}) {
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: list.map((x) => x.m.pulled),
    now,
    certs,
  });
  assert.deepEqual(out.results.map((r) => r.result), list.map(() => 'stored'), 'seeded through receiveBatch');
}

// A's store with B a friend; `holds` gives chats their identity first:
// [[chatId, bot, name = 'home'], ...].
async function friendSetup(t, holds = [[HOME, 'kq']]) {
  const ctx = setup(t, { prefix: 'issue43-notices-' });
  befriend(ctx.store, B);
  for (const [chat, bot, name = 'home'] of holds) await hold(ctx.store, chat, bot, name);
  return ctx;
}
async function hold(store, chat, bot, name = 'home') {
  const { setChat } = await chats();
  const out = setChat(store, { chat, bot, name, now: T0 });
  assert.equal(out.status, 'set', `set-up: ${chat} holds ${bot}/${name}`);
}
const stateOf = (store, id) => store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;
const ids = (list) => list.map((x) => x.messageId);
const announcedRows = (store) =>
  store.db.prepare('SELECT message_id, chat_id FROM announced ORDER BY chat_id, message_id').all().map((r) => ({ ...r }));

// ============================================================ hintText

// spec "Bots are told by a fixed hint": "heyfleet: N unread for <bot>".
test('hintText is "heyfleet: N unread for <bot>"', () => {
  assert.equal(notices.hintText('kq', 3), 'heyfleet: 3 unread for kq');
  assert.equal(notices.hintText('reviewer', 1), 'heyfleet: 1 unread for reviewer');
});

// ============================================================ listUnread

// listUnread: current notices routed to the chat, oldest first, Notice shape with toChat and replyTo.
test('listUnread gives the notices routed to the chat, oldest first by created then message id, each a full Notice with toChat and replyTo', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 5, created: T0 + 1 });
  const b = noticeOf({ n: 3, created: T0 + 2, wake: true, body: 'second', replyTo: 'owner/mac-b/codex/qa' });
  const c = noticeOf({ n: 4, created: T0 + 1, toChat: 'nobody' });
  await seed(ctx, [b, a, c]);
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER }), [c.expected, a.expected, b.expected]);
});

test('listUnread gives each chat only the notices routed to it', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], ['chat-reviewer', 'reviewer']]);
  const toKq = noticeOf({ n: 1, toBot: 'kq' });
  const toReviewer = noticeOf({ n: 2, toBot: 'reviewer' });
  await seed(ctx, [toKq, toReviewer]);
  assert.deepEqual(ids(notices.listUnread(ctx.store, { chat: HOME, now: LATER })), [toKq.id]);
  assert.deepEqual(ids(notices.listUnread(ctx.store, { chat: 'chat-reviewer', now: LATER })), [toReviewer.id]);
});

// spec "Chat with no identity": a chat with no identity gets [].
test('listUnread for a chat with no identity is empty, while the chat holding the pair sees the notice', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], [FALLBACK, 'main']]);
  await seed(ctx, [noticeOf({ n: 1 }), noticeOf({ n: 2, toBot: 'kx' })]);
  assert.deepEqual(notices.listUnread(ctx.store, { chat: TEMP, now: LATER }), []);
  assert.equal(notices.listUnread(ctx.store, { chat: HOME, now: LATER }).length, 1);
});

test('listUnread marks nothing: a second call gives the same notices', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  notices.listUnread(ctx.store, { chat: HOME, now: LATER });
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER }), [a.expected]);
  assert.equal(stateOf(ctx.store, a.id), 'unread');
});

// spec "Every notice wakes its chat": there is no quiet notice, and no switch that leaves one out.
test('listUnread gives every current notice, fyi true for one for information and false for one that expects something; the old wakeOnly leaves none out', async (t) => {
  const ctx = await friendSetup(t);
  const expects = noticeOf({ n: 1, wake: true });
  const forInfo = noticeOf({ n: 2, wake: false });
  await seed(ctx, [expects, forInfo]);
  const list = notices.listUnread(ctx.store, { chat: HOME, now: LATER });
  assert.deepEqual(list, [expects.expected, forInfo.expected]);
  assert.deepEqual(list.map((n) => n.fyi), [false, true]);
  for (const n of list) assert.ok(!('wake' in n), 'no wake in a notice');
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER, wakeOnly: true }), list);
});

// spec "No duplicates, nothing stale": expired at or after expires.
test('listUnread keeps a notice 1 ms before its expiry and drops it at its expiry', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1, expires: T0 + HOUR });
  await seed(ctx, [a]);
  assert.equal(notices.listUnread(ctx.store, { chat: HOME, now: T0 + HOUR - 1 }).length, 1);
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: T0 + HOUR }), []);
});

// "current": the sender is a friend now.
test('listUnread drops a notice whose sender was removed after it was stored', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  assert.equal(notices.listUnread(ctx.store, { chat: HOME, now: LATER }).length, 1, 'listed while a friend');
  removeFriend(ctx.store, { peerId: B.id, now: NOW + 1 });
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER }), []);
});

// "current": created after that friend's last removal.
test('after a remove and a new add, a notice created before the removal stays hidden; a newer one is listed', async (t) => {
  const ctx = await friendSetup(t);
  const old = noticeOf({ n: 1, created: T0 + 1 });
  await seed(ctx, [old]);
  removeFriend(ctx.store, { peerId: B.id, now: T0 + 2 * MINUTE });
  befriend(ctx.store, B, { now: T0 + 3 * MINUTE, card: false, helloId: mid(0xf1) });
  const fresh = noticeOf({ n: 2, created: T0 + 4 * MINUTE });
  await seed(ctx, [fresh], { now: T0 + 5 * MINUTE });
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: T0 + 6 * MINUTE }), [fresh.expected]);
});

// Notice.accountOutcome: the outcome stored at receive.
test('listUnread gives the account outcome stored at receive', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({
    n: 1,
    token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: T0, expMs: T0 + HOUR }),
    accountOutcome: 'verified by Google',
  });
  await seed(ctx, [a]);
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER }), [a.expected]);
});

// fromAddress is the value stored at receipt. (Row-level: no API removes a card.)
test("listUnread keeps the fromAddress stored at receipt after the sender's card row is gone", async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  ctx.store.db.prepare('DELETE FROM cards').run();
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER }), [a.expected]);
});

// ============================================================ routing (spec "Routing on the receiving side")

// spec "Named chat": kq/review is told, kq/home is not.
test('Named chat: a notice for kq/review goes to the chat holding kq/review, not to kq/home', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], [REVIEW, 'kq', 'review']]);
  const a = noticeOf({ n: 1, toChat: 'review' });
  await seed(ctx, [a]);
  assert.deepEqual(notices.listUnread(ctx.store, { chat: REVIEW, now: LATER }), [a.expected]);
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }), { claimed: 0, unread: 0, hint: null });
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: REVIEW, now: LATER }), { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' });
});

// spec "No chat name, or a chat nobody holds", and "Two chats of one bot".
test('No chat name, or a chat name nobody holds: the chat holding kq/home is told, not kq/review', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], [REVIEW, 'kq', 'review']]);
  const bare = noticeOf({ n: 1 });
  const nobody = noticeOf({ n: 2, toChat: 'nobody' });
  await seed(ctx, [bare, nobody]);
  assert.deepEqual(ids(notices.listUnread(ctx.store, { chat: HOME, now: LATER })), [bare.id, nobody.id]);
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: REVIEW, now: LATER }), { claimed: 0, unread: 0, hint: null });
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }), { claimed: 2, unread: 2, hint: 'heyfleet: 2 unread for kq' });
});

// spec "Name nobody set up": the default fallback's home (main) is told, and sees the addressee kx.
test("Name nobody set up: the chat holding main/home is told with its own name's hint, and the notice keeps the addressee kx", async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], [FALLBACK, 'main']]);
  const a = noticeOf({ n: 1, toBot: 'kx' });
  await seed(ctx, [a]);
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: FALLBACK, now: LATER }), { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for main' });
  const read = readAll(ctx.store, { chat: FALLBACK, now: LATER });
  assert.deepEqual(read, [a.expected]);
  assert.equal(read[0].toBot, 'kx');
  assert.equal(stateOf(ctx.store, a.id), 'read');
});

// Each call takes the fallback; the default is 'main'.
test('the fallback name comes from the fallback option', async (t) => {
  const ctx = await friendSetup(t, [['chat-boss', 'boss'], [FALLBACK, 'main']]);
  const a = noticeOf({ n: 1, toBot: 'kx' });
  await seed(ctx, [a]);
  assert.deepEqual(ids(notices.listUnread(ctx.store, { chat: 'chat-boss', fallback: 'boss', now: LATER })), [a.id]);
  assert.deepEqual(notices.listUnread(ctx.store, { chat: FALLBACK, fallback: 'boss', now: LATER }), []);
  assert.deepEqual(ids(notices.listUnread(ctx.store, { chat: FALLBACK, now: LATER })), [a.id], 'default: main');
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: 'chat-boss', fallback: 'boss', now: LATER }),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for boss' },
  );
  assert.deepEqual(readAll(ctx.store, { chat: FALLBACK, fallback: 'boss', now: LATER }), []);
  assert.equal(stateOf(ctx.store, a.id), 'unread', "another fallback's chat read nothing");
});

// spec "Only a named chat set up".
test('Only a named chat set up: kq/review gets the named notice, the fallback the bare one', async (t) => {
  const ctx = await friendSetup(t, [[REVIEW, 'kq', 'review'], [FALLBACK, 'main']]);
  const named = noticeOf({ n: 1, toChat: 'review' });
  const bare = noticeOf({ n: 2 });
  await seed(ctx, [named, bare]);
  assert.deepEqual(ids(notices.listUnread(ctx.store, { chat: REVIEW, now: LATER })), [named.id]);
  assert.deepEqual(ids(notices.listUnread(ctx.store, { chat: FALLBACK, now: LATER })), [bare.id]);
});

// spec "Set up later": the new chat is told (an earlier claim by the fallback does not count), and the fallback can no longer read it.
test("Set up later: a chat that takes kx/home later is told though the fallback's chat was told before, and the fallback's chat can no longer read it", async (t) => {
  const ctx = await friendSetup(t, [[FALLBACK, 'main']]);
  const a = noticeOf({ n: 1, toBot: 'kx', wake: true });
  await seed(ctx, [a]);
  assert.equal(notices.claimAnnouncements(ctx.store, { chat: FALLBACK, now: LATER }).claimed, 1, "set-up: the fallback's chat was told");
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, chat: FALLBACK, channel: 'queue' }), 1, "set-up: a wake attempt for the fallback's chat");
  await hold(ctx.store, KX, 'kx');
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: KX, now: LATER }),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kx' },
  );
  assert.equal(notices.attemptCount(ctx.store, { messageId: a.id, chat: KX, channel: 'queue' }), 0, "the fallback's attempt does not count for the new chat");
  assert.deepEqual(notices.listUnread(ctx.store, { chat: FALLBACK, now: LATER }), []);
  assert.deepEqual(readAll(ctx.store, { chat: FALLBACK, now: LATER }), []);
  assert.equal(stateOf(ctx.store, a.id), 'unread', "the fallback's read did not take it");
  assert.deepEqual(readAll(ctx.store, { chat: KX, now: LATER }), [a.expected]);
});

// spec "No fallback chat either": nobody told, it stays unread.
test('No fallback chat either: no chat is told and the notice stays unread', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], [REVIEW, 'kq', 'review']]);
  const a = noticeOf({ n: 1, toBot: 'kx' });
  await seed(ctx, [a]);
  for (const chat of [HOME, REVIEW, TEMP]) {
    assert.deepEqual(notices.listUnread(ctx.store, { chat, now: LATER }), [], chat);
    assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat, now: LATER }), { claimed: 0, unread: 0, hint: null }, chat);
  }
  assert.deepEqual(readAll(ctx.store, { chat: HOME, now: LATER }), []);
  assert.equal(stateOf(ctx.store, a.id), 'unread');
  assert.deepEqual(announcedRows(ctx.store), []);
});

// spec "Set again in another chat" with the routing done again at each announcement and read.
test('after kq/home moves to another chat, the new chat is told and reads, and the old chat (no identity now) gets nothing', async (t) => {
  const ctx = await friendSetup(t, [['chat-old', 'kq']]);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  assert.equal(notices.claimAnnouncements(ctx.store, { chat: 'chat-old', now: LATER }).claimed, 1, 'set-up: the old chat was told');
  const { setChat } = await chats();
  assert.deepEqual(setChat(ctx.store, { chat: 'chat-new', bot: 'kq', now: LATER }), { status: 'set', moved: 'chat-old', since: T0 });
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: 'chat-old', now: LATER }), { claimed: 0, unread: 0, hint: null });
  assert.equal(readAll(ctx.store, { chat: 'chat-old', now: LATER }), null, 'the old chat has no identity now');
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: 'chat-new', now: LATER }), { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' });
  assert.deepEqual(readAll(ctx.store, { chat: 'chat-new', now: LATER }), [a.expected]);
});

// docs/design.md v1 note: an unread row stored without a chat name routes to home.
test('v1: an unread notice row from a store made before chat identities (no to_chat) routes to the home chat', async (t) => {
  const s = scratch(t, 'issue43-v1-');
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec('PRAGMA journal_mode = WAL');
  old.exec(PRE_CHAT_SCHEMA);
  // The row as a build from before chat identities stored it.
  old.prepare(
    `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, body, created, expires, account, outcome, wake, state)
     VALUES (?, 'notice', ?, 'kq-b', 'owner/mac-b/codex/kq-b', 'kq', 'from before', ?, ?, ?, 'label only', 1, 'unread')`,
  ).run(hex(mid(1)), idText(B.id), T0 + 1, T0 + HOUR, ACCOUNT_B);
  old.close();
  const store = openStore(file, { now: () => T0 });
  s.onCleanup(() => store.close());
  befriend(store, B);
  await hold(store, HOME, 'kq');
  await hold(store, REVIEW, 'kq', 'review');
  const list = notices.listUnread(store, { chat: HOME, now: LATER });
  assert.deepEqual(ids(list), [hex(mid(1))]);
  assert.equal(list[0].toChat, '', "no chat name reads as ''");
  assert.equal(list[0].body, 'from before');
  assert.deepEqual(notices.listUnread(store, { chat: REVIEW, now: LATER }), []);
  assert.deepEqual(notices.claimAnnouncements(store, { chat: HOME, now: LATER }), { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' });
});

// ============================================================ claimAnnouncements

// docs/design.md normative rule: claim the (message, chat) pair once; hint only when one was claimed.
test('claimAnnouncements claims each notice once per chat; the second call claims nothing and gives no hint', async (t) => {
  const ctx = await friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1 }), noticeOf({ n: 2 })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }),
    { claimed: 2, unread: 2, hint: 'heyfleet: 2 unread for kq' },
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }),
    { claimed: 0, unread: 2, hint: null },
  );
  assert.deepEqual(announcedRows(ctx.store), [
    { message_id: hex(mid(1)), chat_id: HOME },
    { message_id: hex(mid(2)), chat_id: HOME },
  ]);
});

// spec "Chat with no identity": no hint, no wake; nothing written.
test('claimAnnouncements for a chat with no identity claims nothing, writes nothing and gives no hint', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], [FALLBACK, 'main']]);
  await seed(ctx, [noticeOf({ n: 1, wake: true }), noticeOf({ n: 2, toBot: 'kx' })]);
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: TEMP, now: LATER }), { claimed: 0, unread: 0, hint: null });
  assert.deepEqual(announcedRows(ctx.store), []);
  assert.equal(notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }).claimed, 1, 'contrast: the home chat claims');
});

// spec "A chat is told by a fixed hint": each notice is announced at most once per chat.
test('a notice left unread across turns is hinted once per chat; a new one brings a hint with the full count', async (t) => {
  const ctx = await friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1 })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' },
  );
  await seed(ctx, [noticeOf({ n: 2 })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }),
    { claimed: 1, unread: 2, hint: 'heyfleet: 2 unread for kq' },
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }),
    { claimed: 0, unread: 2, hint: null },
  );
});

test('claimAnnouncements does not claim or count a read notice', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  const b = noticeOf({ n: 2 });
  await seed(ctx, [a, b]);
  assert.equal(notices.markRead(ctx.store, [a.id]), 1);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' },
  );
});

test('claimAnnouncements does not claim an expired notice (at its expiry), and does 1 ms before', async (t) => {
  const ctx = await friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1, expires: T0 + HOUR })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: T0 + HOUR }),
    { claimed: 0, unread: 0, hint: null },
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: T0 + HOUR - 1 }),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' },
  );
});

test('claimAnnouncements does not claim a notice from a friend removed since it was stored', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], [REVIEW, 'kq', 'review']]);
  await seed(ctx, [noticeOf({ n: 1 }), noticeOf({ n: 2, toChat: 'review' })]);
  assert.equal(notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }).claimed, 1);
  removeFriend(ctx.store, { peerId: B.id, now: NOW + 1 });
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: REVIEW, now: LATER }),
    { claimed: 0, unread: 0, hint: null },
  );
});

test('claimAnnouncements claims only the notices routed to that chat', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], ['chat-reviewer', 'reviewer']]);
  await seed(ctx, [noticeOf({ n: 1, toBot: 'reviewer' })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }),
    { claimed: 0, unread: 0, hint: null },
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: 'chat-reviewer', now: LATER }),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for reviewer' },
  );
});

test('claimAnnouncements claims notices for information with the others, in one call; the old wakeOnly leaves none out', async (t) => {
  for (const options of [{}, { wakeOnly: true }]) {
    const ctx = await friendSetup(t);
    await seed(ctx, [noticeOf({ n: 1, wake: true }), noticeOf({ n: 2, wake: false })]);
    assert.deepEqual(
      notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER, ...options }),
      { claimed: 2, unread: 2, hint: 'heyfleet: 2 unread for kq' },
      JSON.stringify(options),
    );
    assert.deepEqual(
      notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER, ...options }),
      { claimed: 0, unread: 2, hint: null },
      `${JSON.stringify(options)}: nothing left to claim`,
    );
  }
});

// spec "A notice from before the update": told once, unless it was announced in that chat before.
test('a notice an older version stored as quiet is claimed once by its chat, and not again when that chat was already told of it', async (t) => {
  const ctx = await friendSetup(t);
  const [old, told] = [noticeOf({ n: 1, wake: false }), noticeOf({ n: 2, wake: false })];
  await seed(ctx, [old, told]);
  ctx.store.db.prepare('INSERT INTO announced (message_id, chat_id) VALUES (?, ?)').run(told.id, HOME);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }),
    { claimed: 1, unread: 2, hint: 'heyfleet: 2 unread for kq' },
  );
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }), { claimed: 0, unread: 2, hint: null });
  assert.deepEqual(readAll(ctx.store, { chat: HOME, now: LATER }), [old.expected, told.expected], 'inbox gives both, for information');
});

// spec: "It SHALL stay unread until the chat the routing picks reads it."
test('claiming an announcement does not mark the notice read', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER });
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER }), [a.expected]);
});

// ============================================================ attempts

// docs/design.md: delivery attempts are counted per message, receiving chat and channel.
test('recordAttempt counts 1, 2, ... per (message, chat, channel); attemptCount is 0 when none', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  const b = noticeOf({ n: 2 });
  await seed(ctx, [a, b]);
  assert.equal(notices.attemptCount(ctx.store, { messageId: a.id, chat: HOME, channel: 'queue' }), 0);
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, chat: HOME, channel: 'queue' }), 1);
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, chat: HOME, channel: 'queue' }), 2);
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, chat: HOME, channel: 'orca-mail' }), 1, 'per channel');
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, chat: REVIEW, channel: 'queue' }), 1, 'per chat');
  assert.equal(notices.recordAttempt(ctx.store, { messageId: b.id, chat: HOME, channel: 'queue' }), 1, 'per message');
  assert.equal(notices.attemptCount(ctx.store, { messageId: a.id, chat: HOME, channel: 'queue' }), 2);
  assert.equal(notices.attemptCount(ctx.store, { messageId: a.id, chat: REVIEW, channel: 'queue' }), 1);
  assert.equal(notices.attemptCount(ctx.store, { messageId: b.id, chat: HOME, channel: 'orca-mail' }), 0);
});

// chat = '' for attempts with no receiving chat (the publisher's own counts).
test("recordAttempt and attemptCount with no chat count under chat '', apart from any chat", async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, channel: 'publish' }), 1);
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, chat: '', channel: 'publish' }), 2, "no chat is chat ''");
  assert.equal(notices.attemptCount(ctx.store, { messageId: a.id, channel: 'publish' }), 2);
  assert.equal(notices.attemptCount(ctx.store, { messageId: a.id, chat: HOME, channel: 'publish' }), 0);
});

// Committed before the caller tries.
test('recordAttempt is committed when it returns: another connection sees the count', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  notices.recordAttempt(ctx.store, { messageId: a.id, chat: HOME, channel: 'queue' });
  const other = openStore(ctx.file);
  ctx.s.onCleanup(() => other.close());
  assert.equal(notices.attemptCount(other, { messageId: a.id, chat: HOME, channel: 'queue' }), 1);
});

// ============================================================ markRead

test('markRead counts only notices changed from unread to read', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  const b = noticeOf({ n: 2 });
  const c = noticeOf({ n: 3 });
  await seed(ctx, [a, b, c]);
  assert.equal(notices.markRead(ctx.store, [a.id, b.id]), 2);
  assert.equal(notices.markRead(ctx.store, [a.id, c.id]), 1, 'a was already read');
  assert.equal(notices.markRead(ctx.store, [hex(mid(0x99))]), 0, 'an unknown id');
  assert.equal(notices.markRead(ctx.store, []), 0);
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER }), []);
});

// ============================================================ readInbox

// spec "Reading a notice": inbox gives the oldest unread notice and marks it read
// (one in each call since 2026-12-24; it gave all of them before).
test('readInbox gives the current notices routed to the chat, oldest first, one in each call, and marks that one read in the same call', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1, created: T0 + 2 });
  const b = noticeOf({ n: 2, created: T0 + 1, toChat: 'nobody' });
  await seed(ctx, [a, b]);
  assert.deepEqual(notices.readInbox(ctx.store, { chat: HOME, now: LATER }), { notice: b.expected, left: [a.id] });
  assert.equal(stateOf(ctx.store, b.id), 'read');
  assert.equal(stateOf(ctx.store, a.id), 'unread', 'the next one waits');
  assert.deepEqual(notices.readInbox(ctx.store, { chat: HOME, now: LATER }), { notice: a.expected, left: [] });
  assert.equal(stateOf(ctx.store, a.id), 'read');
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER }), []);
});

// spec "Temporary chat reads its inbox": no notice, and none marked read.
test('readInbox for a chat with no identity is null and marks nothing read', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], [FALLBACK, 'main']]);
  const a = noticeOf({ n: 1 });
  const b = noticeOf({ n: 2, toBot: 'kx' });
  await seed(ctx, [a, b]);
  assert.equal(readAll(ctx.store, { chat: TEMP, now: LATER }), null);
  assert.equal(stateOf(ctx.store, a.id), 'unread');
  assert.equal(stateOf(ctx.store, b.id), 'unread');
});

test('a second readInbox call does not give the same notices again', async (t) => {
  const ctx = await friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1 })]);
  assert.equal(readAll(ctx.store, { chat: HOME, now: LATER }).length, 1);
  assert.deepEqual(readAll(ctx.store, { chat: HOME, now: LATER }), []);
});

test('readInbox reads only the notices routed to that chat; the others stay unread', async (t) => {
  const ctx = await friendSetup(t, [[HOME, 'kq'], [REVIEW, 'kq', 'review']]);
  const toHome = noticeOf({ n: 1 });
  const toReview = noticeOf({ n: 2, toChat: 'review' });
  const toReviewer = noticeOf({ n: 3, toBot: 'reviewer' });
  await seed(ctx, [toHome, toReview, toReviewer]);
  assert.deepEqual(readAll(ctx.store, { chat: HOME, now: LATER }), [toHome.expected]);
  assert.equal(stateOf(ctx.store, toReview.id), 'unread');
  assert.equal(stateOf(ctx.store, toReviewer.id), 'unread');
});

// spec "Reading a notice": expiry checked again at read time.
test('readInbox does not give an expired notice and leaves it unread', async (t) => {
  const ctx = await friendSetup(t);
  const gone = noticeOf({ n: 1, expires: T0 + HOUR });
  const kept = noticeOf({ n: 2, expires: T0 + 2 * HOUR });
  await seed(ctx, [gone, kept]);
  assert.deepEqual(readAll(ctx.store, { chat: HOME, now: T0 + HOUR }), [kept.expected]);
  assert.equal(stateOf(ctx.store, gone.id), 'unread');
});

// spec scenario "Friend removed after storing".
test('Friend removed after storing: readInbox does not show it, and removeFriend marks it read', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  removeFriend(ctx.store, { peerId: B.id, now: NOW + 1 });
  assert.deepEqual(readAll(ctx.store, { chat: HOME, now: LATER }), []);
  assert.equal(stateOf(ctx.store, a.id), 'read');
});

// spec scenario "Redelivered after it was read": acknowledged, not shown or hinted again.
test('a notice redelivered after it was read is a duplicate, stays read and is not hinted again', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  assert.equal(readAll(ctx.store, { chat: HOME, now: LATER }).length, 1);
  const ps = fakePubSub();
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: ps,
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [redeliver(a.m.pulled, 'ack-again')],
    now: LATER,
    certs,
  });
  assert.equal(out.results[0].result, 'duplicate');
  assert.deepEqual(ps.calls.filter((c) => c.op === 'acknowledge').map((c) => c.ackIds), [['ack-again']]);
  assert.equal(stateOf(ctx.store, a.id), 'read');
  assert.deepEqual(notices.listUnread(ctx.store, { chat: HOME, now: LATER }), []);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: HOME, now: LATER }),
    { claimed: 0, unread: 0, hint: null },
  );
  assert.equal(messageRows(ctx.store).filter((r) => r.message_id === a.id).length, 1);
});

// ============================================================ the time of the check, and the sender's address

// Another connection holds SQLite's write lock while a notice expires. With no
// `now`, the time is read after the lock is taken, so the notice has expired by
// then. Real lock, a second connection to the file; both are in this process, so
// that the call itself says when it asks for the lock, and only then does the
// other connection commit: no clock says which comes first (2027-01-01).
// Date.now() is the test's: 1 ms before the expiry until that commit, at the
// expiry from then on. So a time read before the lock is taken finds the notice
// current, every time.
const SQLITE_BUSY = 5;
const HELD_MS = 2000; // how long the lock may be held: a store set to wait less would give up
async function noticeExpiringUnderALock(t) {
  const ctx = await friendSetup(t);
  const expires = Date.now() + HOUR;
  const a = noticeOf({ n: 1, created: expires - HOUR, expires });
  await seed(ctx, [a], { now: Date.now() });
  const other = new DatabaseSync(ctx.file);
  ctx.s.onCleanup(() => other.close());
  other.exec('BEGIN IMMEDIATE');
  let committed = false;
  // The wait that the store has set for a lock is read when the call asks for
  // it. That one ask is then made with no wait, so that it is refused while the
  // other connection holds the lock, which shows that the lock is real. Then
  // the other commits, as it would during the wait, and the ask is made again.
  const lock = { asks: [], wait: undefined }; // what the first ask met, and the ms set for it
  const exec = ctx.store.db.exec;
  t.mock.method(ctx.store.db, 'exec', function (sql) { // put back when the test ends
    if (sql !== 'BEGIN IMMEDIATE' || committed) return exec.call(this, sql);
    lock.wait = this.prepare('PRAGMA busy_timeout').get().timeout;
    exec.call(this, 'PRAGMA busy_timeout = 0');
    try {
      exec.call(this, sql);
      lock.asks.push('the lock was free');
      return undefined;
    } catch (error) {
      lock.asks.push(error.errcode);
    } finally {
      exec.call(this, `PRAGMA busy_timeout = ${lock.wait}`);
    }
    other.exec('COMMIT');
    committed = true;
    return exec.call(this, sql);
  });
  t.mock.method(Date, 'now', () => (committed ? expires : expires - 1)); // put back when the test ends
  assert.equal(committed, false, 'set-up: the other connection still holds the lock when the call starts');
  const left = expires - Date.now();
  assert.ok(left > 0, 'set-up: the notice has not expired yet when the call starts');
  return { ctx, a, lock };
}

test('claimAnnouncements without now does not claim a notice that expired while it waited for the write lock', { timeout: 20_000 }, async (t) => {
  const { ctx, lock } = await noticeExpiringUnderALock(t);
  let out;
  assert.doesNotThrow(() => { out = notices.claimAnnouncements(ctx.store, { chat: HOME }); });
  assert.deepEqual(out, { claimed: 0, unread: 0, hint: null });
  assert.deepEqual(lock.asks, [SQLITE_BUSY], 'set-up: the call met the write lock of the other connection');
  assert.ok(lock.wait >= HELD_MS, `the store was set to wait for the lock: ${lock.wait} ms`);
});

test('readInbox without now does not return a notice that expired while it waited for the write lock', { timeout: 20_000 }, async (t) => {
  const { ctx, a, lock } = await noticeExpiringUnderALock(t);
  let read;
  assert.doesNotThrow(() => { read = readAll(ctx.store, { chat: HOME }); });
  assert.deepEqual(read, []);
  assert.equal(stateOf(ctx.store, a.id), 'unread', 'it was not marked read');
  assert.deepEqual(lock.asks, [SQLITE_BUSY], 'set-up: the call met the write lock of the other connection');
  assert.ok(lock.wait >= HELD_MS, `the store was set to wait for the lock: ${lock.wait} ms`);
});

test('claimAnnouncements and readInbox read the time from clock() when now is not given', async (t) => {
  const ctx = await friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1, expires: T0 + HOUR })]);
  const atExpiry = () => T0 + HOUR;
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { chat: HOME, clock: atExpiry }), { claimed: 0, unread: 0, hint: null });
  assert.deepEqual(readAll(ctx.store, { chat: HOME, clock: atExpiry }), []);
  const before = () => T0 + HOUR - 1;
  assert.equal(notices.claimAnnouncements(ctx.store, { chat: HOME, clock: before }).claimed, 1);
  assert.equal(readAll(ctx.store, { chat: HOME, clock: before }).length, 1);
});

// A newer card with B's id but another code must not change
// the sender address of a notice already verified.
test('a newer card with the same id and another code does not change a stored notice\'s fromAddress', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  storeCardOf(ctx.store, B2, { now: T0 - HOUR }); // newer than B's card, address owner/mac-b2/codex
  assert.equal(notices.listUnread(ctx.store, { chat: HOME, now: LATER })[0]?.fromAddress, 'owner/mac-b/codex/kq-b');
  assert.equal(readAll(ctx.store, { chat: HOME, now: LATER })[0]?.fromAddress, 'owner/mac-b/codex/kq-b');
});

test('a notice is stored with from_address taken from the card that verified it', async (t) => {
  const ctx = await friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  assert.equal(messageRows(ctx.store)[0]?.from_address, 'owner/mac-b/codex/kq-b');
});
