// Tests for issue #13 (13.2): announcements and reading, core/notices.js.
// Spec: design.md "Mailroom: one per identity", the normative rules under the
//   wake table (check again that the notice is unread, unexpired and from a
//   friend; claim the (message, chat) pair in one statement so each notice is
//   announced at most once per chat; it stays unread until read; delivery
//   attempts counted in the database).
// specs/message-delivery/spec.md: "Bots are told by a fixed hint" (the hint
//   "agent-msg: N unread for <bot>", scenario "Two chats of one bot"),
//   "Reading a notice" (expiry and current friendship checked again at read;
//   scenario "Friend removed after storing").
// specs/secure-messages/spec.md: "No duplicates, nothing stale" (scenario
//   "Redelivered after it was read"; expired at or after expires).
// Interface: work/issue-13-receive/interface.md, core/notices.js.
//
// Notices are seeded through receiveBatch (the real path), with the sender
// made a friend through core/friends.js. Expected values come from the
// interface and the spec. The store is real, under <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idText, removeFriend } from '../../core/friends.js';
import { openStore } from '../../core/store.js';
import * as receive from '../../core/receive.js';
import * as notices from '../../core/notices.js';
import {
  A, B, B2, T0, NOW, MINUTE, HOUR,
  ACCOUNT_B, ADDRESS, SUBSCRIPTION, certs,
  hex, mid, notice, redeliver, makeToken,
  setup, befriend, storeCardOf, messageRows, fakePubSub,
} from './helpers/messages.js';

const LATER = T0 + 10 * MINUTE; // when the bot looks

// A notice from B (or `from`) and the Notice listUnread must give for it.
function noticeOf({
  n,
  from = B,
  fromBot = 'kb-b',
  toBot = 'kb',
  wake = false,
  body = `notice ${n}`,
  created = T0 + n,
  expires = T0 + HOUR,
  account = ACCOUNT_B,
  token = null,
  accountOutcome = 'label only',
} = {}) {
  const m = notice({ n, from, fromBot, toBot, wake, body, created, expires, account, token });
  return {
    m,
    id: hex(mid(n)),
    expected: {
      messageId: hex(mid(n)),
      from: idText(from.id),
      fromBot,
      fromAddress: `${ADDRESS.get(from)}/${fromBot}`,
      toBot,
      wake,
      body,
      created,
      expires,
      account,
      accountOutcome,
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

function friendSetup(t) {
  const ctx = setup(t, { prefix: 'issue13-notices-' });
  befriend(ctx.store, B);
  return ctx;
}
const stateOf = (store, id) => store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;

// ============================================================ hintText

// spec "Bots are told by a fixed hint": "agent-msg: N unread for <bot>".
test('hintText is "agent-msg: N unread for <bot>"', () => {
  assert.equal(notices.hintText('kb', 3), 'agent-msg: 3 unread for kb');
  assert.equal(notices.hintText('reviewer', 1), 'agent-msg: 1 unread for reviewer');
});

// ============================================================ listUnread

// interface listUnread: current notices, oldest first (created, then message id), Notice shape.
test('listUnread gives the notices to the bot, oldest first by created then message id, each a full Notice', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 5, created: T0 + 1 });
  const b = noticeOf({ n: 3, created: T0 + 2, wake: true, body: 'second' });
  const c = noticeOf({ n: 4, created: T0 + 1 });
  await seed(ctx, [b, a, c]);
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }), [c.expected, a.expected, b.expected]);
});

test('listUnread gives only the notices to that bot', async (t) => {
  const ctx = friendSetup(t);
  const toKb = noticeOf({ n: 1, toBot: 'kb' });
  const toReviewer = noticeOf({ n: 2, toBot: 'reviewer' });
  await seed(ctx, [toKb, toReviewer]);
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }).map((x) => x.messageId), [toKb.id]);
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'reviewer', now: LATER }).map((x) => x.messageId), [toReviewer.id]);
});

test('listUnread marks nothing: a second call gives the same notices', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  notices.listUnread(ctx.store, { bot: 'kb', now: LATER });
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }), [a.expected]);
  assert.equal(stateOf(ctx.store, a.id), 'unread');
});

test('listUnread with wakeOnly gives only the wake-on notices', async (t) => {
  const ctx = friendSetup(t);
  const on = noticeOf({ n: 1, wake: true });
  const off = noticeOf({ n: 2, wake: false });
  await seed(ctx, [on, off]);
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER, wakeOnly: true }), [on.expected]);
  assert.equal(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }).length, 2, 'both without wakeOnly');
});

// spec "No duplicates, nothing stale": expired at or after expires.
test('listUnread keeps a notice 1 ms before its expiry and drops it at its expiry', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1, expires: T0 + HOUR });
  await seed(ctx, [a]);
  assert.equal(notices.listUnread(ctx.store, { bot: 'kb', now: T0 + HOUR - 1 }).length, 1);
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: T0 + HOUR }), []);
});

// interface "current": the sender is a friend now.
test('listUnread drops a notice whose sender was removed after it was stored', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  assert.equal(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }).length, 1, 'listed while a friend');
  removeFriend(ctx.store, { peerId: B.id, now: NOW + 1 });
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }), []);
});

// interface "current": created after that friend's last removal.
test('after a remove and a new add, a notice created before the removal stays hidden; a newer one is listed', async (t) => {
  const ctx = friendSetup(t);
  const old = noticeOf({ n: 1, created: T0 + 1 });
  await seed(ctx, [old]);
  removeFriend(ctx.store, { peerId: B.id, now: T0 + 2 * MINUTE });
  befriend(ctx.store, B, { now: T0 + 3 * MINUTE, card: false, helloId: mid(0xf1) });
  const fresh = noticeOf({ n: 2, created: T0 + 4 * MINUTE });
  await seed(ctx, [fresh], { now: T0 + 5 * MINUTE });
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: T0 + 6 * MINUTE }), [fresh.expected]);
});

// interface Notice.accountOutcome: the outcome stored at receive.
test('listUnread gives the account outcome stored at receive', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({
    n: 1,
    token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: T0, expMs: T0 + HOUR }),
    accountOutcome: 'verified by Google',
  });
  await seed(ctx, [a]);
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }), [a.expected]);
});

// interface-round3.md part 8: fromAddress is the value stored at receipt. (Row-level: no API removes a card.)
test("listUnread keeps the fromAddress stored at receipt after the sender's card row is gone", async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  ctx.store.db.prepare('DELETE FROM cards').run();
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }), [a.expected]);
});

// ============================================================ claimAnnouncements

// design.md normative rule: claim the (message, chat) pair once; hint only when one was claimed.
test('claimAnnouncements claims each notice once per chat; the second call claims nothing and gives no hint', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1 }), noticeOf({ n: 2 })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER }),
    { claimed: 2, unread: 2, hint: 'agent-msg: 2 unread for kb' },
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER }),
    { claimed: 0, unread: 2, hint: null },
  );
});

test('another chat of the same bot can still claim the same notices', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1 }), noticeOf({ n: 2 })]);
  notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER });
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-2', now: LATER }),
    { claimed: 2, unread: 2, hint: 'agent-msg: 2 unread for kb' },
  );
});

// design.md Antigravity wake-off: "a notice left unread across two turns is hinted once".
test('a notice left unread across turns is hinted once per chat; a new one brings a hint with the full count', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1 })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER }),
    { claimed: 1, unread: 1, hint: 'agent-msg: 1 unread for kb' },
  );
  await seed(ctx, [noticeOf({ n: 2 })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER }),
    { claimed: 1, unread: 2, hint: 'agent-msg: 2 unread for kb' },
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER }),
    { claimed: 0, unread: 2, hint: null },
  );
});

test('claimAnnouncements does not claim or count a read notice', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  const b = noticeOf({ n: 2 });
  await seed(ctx, [a, b]);
  assert.equal(notices.markRead(ctx.store, [a.id]), 1);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER }),
    { claimed: 1, unread: 1, hint: 'agent-msg: 1 unread for kb' },
  );
});

test('claimAnnouncements does not claim an expired notice (at its expiry), and does 1 ms before', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1, expires: T0 + HOUR })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-late', now: T0 + HOUR }),
    { claimed: 0, unread: 0, hint: null },
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-early', now: T0 + HOUR - 1 }),
    { claimed: 1, unread: 1, hint: 'agent-msg: 1 unread for kb' },
  );
});

test('claimAnnouncements does not claim a notice from a friend removed since it was stored', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1 })]);
  assert.equal(notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-before', now: LATER }).claimed, 1);
  removeFriend(ctx.store, { peerId: B.id, now: NOW + 1 });
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-after', now: LATER }),
    { claimed: 0, unread: 0, hint: null },
  );
});

test('claimAnnouncements claims only notices to that bot', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1, toBot: 'reviewer' })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER }),
    { claimed: 0, unread: 0, hint: null },
  );
  assert.equal(notices.claimAnnouncements(ctx.store, { bot: 'reviewer', chat: 'chat-1', now: LATER }).claimed, 1);
});

// interface: wake-on ones only when wakeOnly; unread counts all.
test('claimAnnouncements with wakeOnly claims only wake-on notices but counts all unread ones', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1, wake: true }), noticeOf({ n: 2, wake: false })]);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER, wakeOnly: true }),
    { claimed: 1, unread: 2, hint: 'agent-msg: 2 unread for kb' },
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER }),
    { claimed: 1, unread: 2, hint: 'agent-msg: 2 unread for kb' },
    'the wake-off one is still unclaimed in that chat',
  );
});

// spec: "It SHALL stay unread until a chat of that bot reads it."
test('claiming an announcement does not mark the notice read', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER });
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }), [a.expected]);
});

// ============================================================ attempts

// design.md: delivery attempts are counted in the database.
test('recordAttempt counts 1, 2, ... per (message, channel); attemptCount is 0 when none', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  const b = noticeOf({ n: 2 });
  await seed(ctx, [a, b]);
  assert.equal(notices.attemptCount(ctx.store, { messageId: a.id, channel: 'orca-mail' }), 0);
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, channel: 'orca-mail' }), 1);
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, channel: 'orca-mail' }), 2);
  assert.equal(notices.recordAttempt(ctx.store, { messageId: a.id, channel: 'notification' }), 1, 'per channel');
  assert.equal(notices.recordAttempt(ctx.store, { messageId: b.id, channel: 'orca-mail' }), 1, 'per message');
  assert.equal(notices.attemptCount(ctx.store, { messageId: a.id, channel: 'orca-mail' }), 2);
  assert.equal(notices.attemptCount(ctx.store, { messageId: b.id, channel: 'notification' }), 0);
});

// interface: committed before the caller tries.
test('recordAttempt is committed when it returns: another connection sees the count', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  notices.recordAttempt(ctx.store, { messageId: a.id, channel: 'orca-mail' });
  const other = openStore(ctx.file);
  ctx.s.onCleanup(() => other.close());
  assert.equal(notices.attemptCount(other, { messageId: a.id, channel: 'orca-mail' }), 1);
});

// ============================================================ markRead

test('markRead counts only notices changed from unread to read', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  const b = noticeOf({ n: 2 });
  const c = noticeOf({ n: 3 });
  await seed(ctx, [a, b, c]);
  assert.equal(notices.markRead(ctx.store, [a.id, b.id]), 2);
  assert.equal(notices.markRead(ctx.store, [a.id, c.id]), 1, 'a was already read');
  assert.equal(notices.markRead(ctx.store, [hex(mid(0x99))]), 0, 'an unknown id');
  assert.equal(notices.markRead(ctx.store, []), 0);
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }), []);
});

// ============================================================ readInbox

// spec "Reading a notice": inbox returns the unread notices and marks them read.
test('readInbox gives the current notices oldest first and marks them read in the same call', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1, created: T0 + 2 });
  const b = noticeOf({ n: 2, created: T0 + 1 });
  await seed(ctx, [a, b]);
  assert.deepEqual(notices.readInbox(ctx.store, { bot: 'kb', now: LATER }), [b.expected, a.expected]);
  assert.equal(stateOf(ctx.store, a.id), 'read');
  assert.equal(stateOf(ctx.store, b.id), 'read');
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }), []);
});

test('a second readInbox call does not give the same notices again', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1 })]);
  assert.equal(notices.readInbox(ctx.store, { bot: 'kb', now: LATER }).length, 1);
  assert.deepEqual(notices.readInbox(ctx.store, { bot: 'kb', now: LATER }), []);
});

test('readInbox reads only the notices to that bot', async (t) => {
  const ctx = friendSetup(t);
  const toKb = noticeOf({ n: 1, toBot: 'kb' });
  const toReviewer = noticeOf({ n: 2, toBot: 'reviewer' });
  await seed(ctx, [toKb, toReviewer]);
  assert.deepEqual(notices.readInbox(ctx.store, { bot: 'kb', now: LATER }), [toKb.expected]);
  assert.equal(stateOf(ctx.store, toReviewer.id), 'unread');
});

// spec "Reading a notice": expiry checked again at read time.
test('readInbox does not give an expired notice and leaves it unread', async (t) => {
  const ctx = friendSetup(t);
  const gone = noticeOf({ n: 1, expires: T0 + HOUR });
  const kept = noticeOf({ n: 2, expires: T0 + 2 * HOUR });
  await seed(ctx, [gone, kept]);
  assert.deepEqual(notices.readInbox(ctx.store, { bot: 'kb', now: T0 + HOUR }), [kept.expected]);
  assert.equal(stateOf(ctx.store, gone.id), 'unread');
});

// spec scenario "Friend removed after storing".
test('Friend removed after storing: readInbox does not show it, and it stays unread', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  removeFriend(ctx.store, { peerId: B.id, now: NOW + 1 });
  assert.deepEqual(notices.readInbox(ctx.store, { bot: 'kb', now: LATER }), []);
  assert.equal(stateOf(ctx.store, a.id), 'unread');
});

// spec scenario "Two chats of one bot": one reads, the other is not told again.
test('after one chat reads a notice, another chat of the bot claims nothing for it', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1 })]);
  assert.equal(notices.readInbox(ctx.store, { bot: 'kb', now: LATER }).length, 1);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-2', now: LATER }),
    { claimed: 0, unread: 0, hint: null },
  );
});

// spec scenario "Redelivered after it was read": acknowledged, not shown or hinted again.
test('a notice redelivered after it was read is a duplicate, stays read and is not hinted again', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  assert.equal(notices.readInbox(ctx.store, { bot: 'kb', now: LATER }).length, 1);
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
  assert.deepEqual(notices.listUnread(ctx.store, { bot: 'kb', now: LATER }), []);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', now: LATER }),
    { claimed: 0, unread: 0, hint: null },
  );
  assert.equal(messageRows(ctx.store).filter((r) => r.message_id === a.id).length, 1);
});

// ============================================================ round 3 (review of PR 36)
// Contract: work/issue-13-receive/interface-round3.md.

// Part 5, review reproduction: another process holds SQLite's write lock for
// 600 ms while a notice has about 300 ms left. With no `now`, the time is read
// after the lock is taken, so the notice has expired by then. Real clock, real
// second process (helpers/worker.js holdWrite).
async function noticeExpiringUnderALock(t) {
  const ctx = friendSetup(t);
  const expires = Date.now() + 400; // about 300 ms left once seeded and the lock is held
  const a = noticeOf({ n: 1, created: expires - HOUR, expires });
  await seed(ctx, [a], { now: Date.now() });
  const locker = await ctx.s.worker({ file: ctx.file });
  assert.equal(locker.startError, null, 'the lock holder started');
  await locker.request('holdWrite', { id: 'held-by-another-process', holdMs: 600 });
  const left = expires - Date.now();
  t.diagnostic(`ms left on the notice when the call starts: ${left}`);
  assert.ok(left > 0, 'set-up: the notice has not expired yet when the call starts');
  return { ctx, a };
}

test('round 3 part 5: claimAnnouncements without now does not claim a notice that expired while it waited for the write lock', { timeout: 20_000 }, async (t) => {
  const { ctx } = await noticeExpiringUnderALock(t);
  const out = notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1' });
  assert.deepEqual(out, { claimed: 0, unread: 0, hint: null });
});

test('round 3 part 5: readInbox without now does not return a notice that expired while it waited for the write lock', { timeout: 20_000 }, async (t) => {
  const { ctx, a } = await noticeExpiringUnderALock(t);
  assert.deepEqual(notices.readInbox(ctx.store, { bot: 'kb' }), []);
  assert.equal(stateOf(ctx.store, a.id), 'unread', 'it was not marked read');
});

test('round 3 part 5: claimAnnouncements and readInbox read the time from clock() when now is not given', async (t) => {
  const ctx = friendSetup(t);
  await seed(ctx, [noticeOf({ n: 1, expires: T0 + HOUR })]);
  const atExpiry = () => T0 + HOUR;
  assert.deepEqual(notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', clock: atExpiry }), { claimed: 0, unread: 0, hint: null });
  assert.deepEqual(notices.readInbox(ctx.store, { bot: 'kb', clock: atExpiry }), []);
  const before = () => T0 + HOUR - 1;
  assert.equal(notices.claimAnnouncements(ctx.store, { bot: 'kb', chat: 'chat-1', clock: before }).claimed, 1);
  assert.equal(notices.readInbox(ctx.store, { bot: 'kb', clock: before }).length, 1);
});

// Part 8, review note: a newer card with B's id but another code must not change
// the sender address of a notice already verified.
test('round 3 part 8: a newer card with the same id and another code does not change a stored notice\'s fromAddress', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  storeCardOf(ctx.store, B2, { now: T0 - HOUR }); // newer than B's card, address owner/mac-b2/codex
  assert.equal(notices.listUnread(ctx.store, { bot: 'kb', now: LATER })[0]?.fromAddress, 'owner/mac-b/codex/kb-b');
  assert.equal(notices.readInbox(ctx.store, { bot: 'kb', now: LATER })[0]?.fromAddress, 'owner/mac-b/codex/kb-b');
});

test('round 3 part 8: a notice is stored with from_address taken from the card that verified it', async (t) => {
  const ctx = friendSetup(t);
  const a = noticeOf({ n: 1 });
  await seed(ctx, [a]);
  assert.equal(messageRows(ctx.store)[0]?.from_address, 'owner/mac-b/codex/kb-b');
});
