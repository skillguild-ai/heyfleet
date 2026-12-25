// Tests that the answers say why a friend is not a friend yet.
// Written from the requirements below and the public interface of core/tools.js,
// core/tool-server.js, core/friends.js, and core/receive.js only.
//
// Requirements covered (exact whole-text comparisons):
// 1. send to an address whose peer is `added` (stored card names that address
//    and matches the added code, including when the card has expired and a
//    valid accept is already waiting) is refused (`status: 'not-sent'`,
//    `messageId: null`, nothing queued) with exact reason:
//    "not friends yet: you added them and are waiting for their confirmed answer. It comes while a chat is running in their agent's app. If it stays like this, add their code again."
//    and exact text `not sent: <reason>` (4-part and 5-part `to`).
//    Refreshing an expired card alone and running settleWaiting settles a
//    waiting-accept into a friend without re-adding.
// 2. send to an address nobody added — and every non-matching case (no card,
//    card without friend, removed friend / removed added peer, added peer with
//    no card, added peer whose stored card has a different code, added peer
//    whose stored card names a different address, waiting-for-card pending
//    add) — keeps exact `reason: 'not friends yet'` and
//    `text: 'not sent: not friends yet'`; and a real `friend` at the same
//    address prefix as an `added` peer is never blocked.
// 3. friends list shows an `added` peer's displayed state as exact
//    `added (waiting for their confirmed answer)` (both with a card and with
//    no card yet), while `entry.state` stays `'added'`, and `friend` /
//    `waiting-for-card` lines keep their exact existing format.
// 4. friends add with `status: 'added'` answers exact:
//    `added <address>; their card names account <account>. You become friends when their answer is confirmed: they must add your code too, with a chat running in their agent's app.`
//    while `friend`, `already-friends`, `queued`, and `waiting-for-card` keep
//    their exact existing texts.
// 5. send to a valid 3-part `person/machine/harness` without a name answers
//    exact reason:
//    `to must be person/machine/harness/name, optionally /chat; ask the receiver which name it receives under`
//    and exact text `not sent: <reason>`. Any other address that cannot be
//    read keeps exact `to must be person/machine/harness/name, optionally /chat`
//    (and `not sent: ...`) with NO hint; `reply_to` refusal stays exact
//    `not sent: reply_to must be person/machine/harness/name, optionally /chat`.
// 6. Wording rule: none of the new fixed texts contains standalone
//    `bot`/`bots`.
// 7. core/friends.js `requireFriend` still throws `HEYFLEET_NOT_FRIENDS` with
//    `'not friends yet'` unchanged (including for an `added` peer with a card).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTools } from '../../core/tools.js';
import { startToolServer } from '../../core/tool-server.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { getCard } from '../../core/directory.js';
import { addFriend, removeFriend, requireFriend, isFriend } from '../../core/friends.js';
import * as receive from '../../core/receive.js';
import { setChat, issueTicket } from '../../core/chats.js';
import { scratch } from './helpers/procs.js';
import {
  A, B, C, B2, T0, NOW, MINUTE, HOUR, DAY, SUBSCRIPTION,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, certs, hex, mid, codeRaw, selfOf,
  makeMessage, pendingRows, fakePubSub, setup,
} from './helpers/messages.js';
import {
  peer, codeOf, putCard, befriendOn, addOn, keptHelloOn,
  notices as noticeRows, fakeHolder,
} from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';

const T = { timeout: 30_000 };
const ADDRESS_A = 'owner/mac-a/claude-code';
const TEMP_REPLY_TO = `${ADDRESS_A}/alpha/home`;
const C1 = '12800000-0000-4000-8000-000000000001';
const PROJECT = 'heyfleet-test';
const QUIET = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 60_000, pollMs: 20, retryMs: 1000, minEmptyGapMs: 10 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('no access token in these tests');
  },
};

// Wording rule: no standalone "bot"/"bots".
const FORBIDDEN_BOT_WORDS = /(?<![a-z])bots?(?![a-z])/i;

// Extra peers with distinct addresses and no "bot" in their names/addresses.
const D = peer(0x81, 'owner/mac-d/codex', 'd-msg@example.com');
const E = peer(0x82, 'owner/mac-e/codex', 'e-msg@example.com');
const P_DUP1 = peer(0x83, 'owner/mac-dup/codex', 'dup1@example.com');
const P_DUP2 = peer(0x84, 'owner/mac-dup/codex', 'dup2@example.com');
const P_SHARED_FRIEND = peer(0x85, 'owner/mac-shared/codex', 'shared-f@example.com');
const P_SHARED_ADDED = peer(0x86, 'owner/mac-shared/codex', 'shared-a@example.com');
const P_SHARED_FRIEND2 = peer(0x87, 'owner/mac-shared2/codex', 'shared-f2@example.com');
const P_SHARED_ADDED2 = peer(0x88, 'owner/mac-shared2/codex', 'shared-a2@example.com');
const BY_CODE = new Map(
  [A, B, C, B2, D, E, P_DUP1, P_DUP2, P_SHARED_FRIEND, P_SHARED_ADDED, P_SHARED_FRIEND2, P_SHARED_ADDED2].map((w) => [codeOf(w), w]),
);

function home(t, { acquire = false, ...over } = {}) {
  const ctx = setup(t, { prefix: 'issue128-', acquire });
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    robot: null,
    submitTimeoutMs: 3000,
    pollMs: 10,
    kick: () => {},
    clock: () => NOW,
    log: () => {},
    ...over,
  });
  return { ...ctx, tools };
}

function holder(ctx) {
  const h = fakeHolder(ctx.s, ctx.store, async (row) => {
    if (row.kind === 'notice') {
      return { status: 'published', messageId: row.payload.messageId };
    }
    if (row.kind === 'add') {
      const card = getCard(ctx.store, { code: row.payload.code });
      if (!card) return { status: 'test holder: no card' };
      const who = BY_CODE.get(row.payload.code);
      const { outcome } = h.lease.commit((s) =>
        addFriend(s, { self: selfOf(A), peer: { id: who.id, code: codeRaw(who) }, now: NOW }),
      );
      return { status: outcome, id: card.id, address: card.address, account: card.account };
    }
    return { status: 'test holder: closed' };
  });
  return h;
}

const sendArgs = (over = {}) => ({
  from: 'alpha',
  reply_to: TEMP_REPLY_TO,
  to: 'owner/mac-c/orca/gamma',
  body: 'hello from issue 128 test',
  ...over,
});

// Exact whole-text expectations (letter for letter).

const SEND_ADDED_REASON =
  "not friends yet: you added them and are waiting for their confirmed answer. It comes while a chat is running in their agent's app. If it stays like this, add their code again.";
const SEND_ADDED_TEXT = `not sent: ${SEND_ADDED_REASON}`;
const MISSING_NAME_TO_REASON =
  'to must be person/machine/harness/name, optionally /chat; ask the receiver which name it receives under';
const MISSING_NAME_TO_TEXT = `not sent: ${MISSING_NAME_TO_REASON}`;
const MALFORMED_TO_REASON = 'to must be person/machine/harness/name, optionally /chat';
const MALFORMED_TO_TEXT = `not sent: ${MALFORMED_TO_REASON}`;

const addedListLine = ({ address, code, account }) =>
  `${address ?? '(no card yet)'} — added (waiting for their confirmed answer) — ${code}${account ? ` — account ${account}` : ''}`;

const friendsAddAddedText = ({ address, account }) =>
  `added ${address}; their card names account ${account}. You become friends when their answer is confirmed: they must add your code too, with a chat running in their agent's app.`;

function assertSendAddedWait(out, label = '') {
  const prefix = label ? `${label}: ` : '';
  assert.equal(out.status, 'not-sent', `${prefix}status`);
  assert.equal(out.messageId, null, `${prefix}messageId`);
  assert.equal(out.reason, SEND_ADDED_REASON, `${prefix}reason`);
  assert.equal(out.text, SEND_ADDED_TEXT, `${prefix}text`);
}

function assertExactNotFriendsYet(out, label = '') {
  const prefix = label ? `${label}: ` : '';
  assert.equal(out.status, 'not-sent', `${prefix}status`);
  assert.equal(out.messageId, null, `${prefix}messageId`);
  assert.equal(out.reason, 'not friends yet', `${prefix}reason must stay exact "not friends yet"`);
  assert.equal(out.text, 'not sent: not friends yet', `${prefix}text must stay exact "not sent: not friends yet"`);
}

function assertAddedListLine(line, { address, code, account }) {
  assert.equal(line, addedListLine({ address, code, account }));
}

function assertFriendsAddAddedText(text, { address, account }) {
  assert.equal(text.split('\n')[0], friendsAddAddedText({ address, account }));
  assert.ok(text.includes('heyfleet allow'), `names heyfleet allow: ${text}`);
}

function assertMissingNameToRefusal(out, label = '') {
  const prefix = label ? `${label}: ` : '';
  assert.equal(out.status, 'not-sent', `${prefix}status`);
  assert.equal(out.messageId, null, `${prefix}messageId`);
  assert.equal(out.reason, MISSING_NAME_TO_REASON, `${prefix}reason`);
  assert.equal(out.text, MISSING_NAME_TO_TEXT, `${prefix}text`);
}

function assertMalformedToRefusal(out, label = '') {
  const prefix = label ? `${label}: ` : '';
  assert.equal(out.status, 'not-sent', `${prefix}status`);
  assert.equal(out.messageId, null, `${prefix}messageId`);
  assert.equal(out.reason, MALFORMED_TO_REASON, `${prefix}reason`);
  assert.equal(out.text, MALFORMED_TO_TEXT, `${prefix}text`);
}

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

// ============================================================ Requirement 1
// send to an `added` peer (card names address & matches added code)

test('req 1: send to an added peer (4-part and 5-part to) refuses with not-sent and explains waiting for their answer', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, C); // owner/mac-c/orca
  addOn(ctx.store, A, C);
  setChat(ctx.store, { chat: C1, bot: 'alpha', now: NOW });

  // 4-part `to` from a temporary chat
  const fourPart = await ctx.tools.send(sendArgs({ to: 'owner/mac-c/orca/gamma' }), { chat: null });
  assertSendAddedWait(fourPart);

  // 5-part `to` from a chat with an identity
  const fivePart = await ctx.tools.send({ to: 'owner/mac-c/orca/gamma/review', body: 'hi' }, { chat: C1 });
  assertSendAddedWait(fivePart);

  assert.equal(noticeRows(ctx.store).length, 0, 'nothing written to outbox');
});

test('req 1 (expired card with waiting accept): send and friends list report waiting for their confirmed answer while card is expired, and refreshing the card alone + settleWaiting makes them friends without re-adding', T, async (t) => {
  const ctx = home(t, { acquire: true });
  // Store an expired card for C matching its code and address, then add C.
  putCard(ctx.store, C, { now: NOW - 31 * DAY });
  const staleCard = getCard(ctx.store, { id: C.id }, { now: NOW });
  assert.equal(staleCard.stale, true, 'set-up: stored card is expired at NOW');
  assert.equal(staleCard.code, codeOf(C));
  assert.equal(staleCard.address, 'owner/mac-c/orca');
  const request = addOn(ctx.store, A, C, { now: T0 - DAY });

  // A valid signed+sealed accept naming the outstanding request arrives while C's card is expired.
  const accept = makeMessage({
    kind: 'accept',
    from: C,
    to: A,
    id: mid(1),
    created: T0,
    expires: T0 + HOUR,
    account: ACCOUNT_C,
    payload: { request: Buffer.from(request, 'hex') },
  });
  const batchOut = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [accept.pulled],
    now: NOW,
    certs,
  });
  assert.equal(batchOut.results[0].result, 'waiting');
  assert.deepEqual(
    pendingRows(ctx.store).map((r) => [r.message_id, r.kind]),
    [[accept.idHex, 'waiting-accept']],
  );
  assert.equal(isFriend(ctx.store, C.id), false, 'still added, not yet friend');

  // While the card is expired: send is refused (nothing queued) and friends list keeps state 'added'.
  const sentWhileExpired = await ctx.tools.send(sendArgs({ to: 'owner/mac-c/orca/gamma' }), { chat: null });
  assert.equal(sentWhileExpired.status, 'not-sent');
  assert.equal(sentWhileExpired.messageId, null);
  assert.equal(noticeRows(ctx.store).length, 0, 'nothing written to outbox');

  const listedWhileExpired = await ctx.tools.friends({ action: 'list' });
  assert.deepEqual(listedWhileExpired.friends, [
    { address: 'owner/mac-c/orca', code: codeOf(C), state: 'added', account: ACCOUNT_C },
  ]);

  // Refreshing the card alone (without re-adding) and running settleWaiting turns them into friends.
  putCard(ctx.store, C, { now: NOW - MINUTE });
  assert.equal(getCard(ctx.store, { id: C.id }, { now: NOW + MINUTE }).stale, false, 'refreshed card is current');
  const settled = await receive.settleWaiting({
    lease: ctx.lease,
    identity: A,
    now: NOW + MINUTE,
    certs,
  });
  assert.deepEqual(settled, { applied: 1, refused: 0, expired: 0 });
  assert.deepEqual(pendingRows(ctx.store), [], 'waiting-accept cleared');
  assert.equal(isFriend(ctx.store, C.id), true, 'now friends without re-adding');

  // Sending now publishes cleanly to C.
  ctx.lease.release();
  holder(ctx);
  const sentAfterRefresh = await ctx.tools.send(sendArgs({ to: 'owner/mac-c/orca/gamma' }), { chat: null });
  assert.equal(sentAfterRefresh.status, 'published', sentAfterRefresh.text);
  const rows = noticeRows(ctx.store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].payload.to, hex(C.id));

  // Exact whole-text checks for the refusal and list output captured while the card was expired.
  assertSendAddedWait(sentWhileExpired, 'expired card with waiting-accept');
  assertAddedListLine(listedWhileExpired.text, {
    address: 'owner/mac-c/orca',
    code: codeOf(C),
    account: ACCOUNT_C,
  });
});

// ============================================================ Requirement 2
// send to unadded / non-matching addresses keeps exact "not friends yet",
// and a real friend at the same address prefix is never blocked

test('req 2: send to an address nobody added or with any non-matching state keeps exact "not friends yet"', T, async (t) => {
  // (a) no friend and no card at that address
  {
    const ctx = home(t);
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-c/orca/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'no friend and no card');
    assert.equal(noticeRows(ctx.store).length, 0);
  }

  // (b) a card at that address with no friend row
  {
    const ctx = home(t);
    putCard(ctx.store, C);
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-c/orca/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'card without friend row');
    assert.equal(noticeRows(ctx.store).length, 0);
  }

  // (c) a removed friend (even with a card at that address)
  {
    const ctx = home(t);
    befriendOn(ctx.store, A, B);
    removeFriend(ctx.store, { peerId: B.id, now: NOW });
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-b/codex/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'removed friend with card');
    assert.equal(noticeRows(ctx.store).length, 0);
  }

  // (c2) an added-then-removed peer (even with a card at that address)
  {
    const ctx = home(t);
    putCard(ctx.store, C);
    addOn(ctx.store, A, C);
    removeFriend(ctx.store, { peerId: C.id, now: NOW });
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-c/orca/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'added-then-removed peer with card');
    assert.equal(noticeRows(ctx.store).length, 0);
  }

  // (d) an added peer with NO stored card
  {
    const ctx = home(t);
    addOn(ctx.store, A, D);
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-d/codex/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'added peer with no card');
    assert.equal(noticeRows(ctx.store).length, 0);
  }

  // (e1) an added peer whose stored card names that address but has a DIFFERENT code (same peer id, rotated keys)
  {
    const ctx = home(t);
    putCard(ctx.store, B2, { address: 'owner/mac-b/codex' }); // B's id, B2's code
    addOn(ctx.store, A, B); // added B's code
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-b/codex/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'added peer with mismatched card code (same peer id)');
    assert.equal(noticeRows(ctx.store).length, 0);
  }

  // (e2) an added peer whose code differs from another peer's card at that address
  {
    const ctx = home(t);
    putCard(ctx.store, P_DUP2); // card at owner/mac-dup/codex with P_DUP2's code
    addOn(ctx.store, A, P_DUP1); // added P_DUP1's code (no card for P_DUP1)
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-dup/codex/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'added peer with another peer card at address');
    assert.equal(noticeRows(ctx.store).length, 0);
  }

  // (f) an added peer whose stored card matches the added code but names a DIFFERENT address
  {
    const ctx = home(t);
    putCard(ctx.store, C); // card names owner/mac-c/orca
    addOn(ctx.store, A, C);
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-other/orca/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'added peer whose card names a different address');
    assert.equal(noticeRows(ctx.store).length, 0);
  }

  // (g1) a waiting-for-card pending add (no friends row with state = 'added', no card)
  {
    const ctx = home(t);
    const waiting = await ctx.tools.friends({ action: 'add', code: codeOf(E) });
    assert.equal(waiting.status, 'waiting-for-card');
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-e/codex/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'waiting-for-card pending add (no card)');
    assert.equal(noticeRows(ctx.store).length, 0);
  }

  // (g2) a waiting-for-card pending add whose card later sits in store before add drains (still no friends row)
  {
    const ctx = home(t);
    const waiting = await ctx.tools.friends({ action: 'add', code: codeOf(E) });
    assert.equal(waiting.status, 'waiting-for-card');
    putCard(ctx.store, E);
    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-e/codex/gamma' }), { chat: null });
    assertExactNotFriendsYet(out, 'waiting-for-card pending add (card arrived, no friend row yet)');
    assert.equal(noticeRows(ctx.store).length, 0);
  }
});

test('req 2 safety: when both a friend and an added peer share an address prefix, send still succeeds to the friend', T, async (t) => {
  // Order 1: friend card older, added peer card newer
  {
    const ctx = home(t);
    befriendOn(ctx.store, A, P_SHARED_FRIEND, { now: T0 - 2 * DAY, cardOpts: { now: T0 - 2 * DAY } });
    putCard(ctx.store, P_SHARED_ADDED, { now: T0 - HOUR });
    addOn(ctx.store, A, P_SHARED_ADDED, { now: T0 - HOUR });
    holder(ctx);

    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-shared/codex/gamma' }), { chat: null });
    assert.equal(out.status, 'published', out.text);
    const rows = noticeRows(ctx.store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.to, hex(P_SHARED_FRIEND.id));
  }

  // Order 2: added peer card older, friend card newer
  {
    const ctx = home(t);
    putCard(ctx.store, P_SHARED_ADDED2, { now: T0 - 2 * DAY });
    addOn(ctx.store, A, P_SHARED_ADDED2, { now: T0 - 2 * DAY });
    befriendOn(ctx.store, A, P_SHARED_FRIEND2, { now: T0 - HOUR, cardOpts: { now: T0 - HOUR } });
    holder(ctx);

    const out = await ctx.tools.send(sendArgs({ to: 'owner/mac-shared2/codex/gamma' }), { chat: null });
    assert.equal(out.status, 'published', out.text);
    const rows = noticeRows(ctx.store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.to, hex(P_SHARED_FRIEND2.id));
  }
});

// ============================================================ Requirement 3
// friends list shows `added` as added and waiting for their answer, state stays 'added'

test('req 3: friends list shows added peers (with and without card) as added and waiting for their answer while state stays "added"', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, B); // friend with card
  putCard(ctx.store, C);
  addOn(ctx.store, A, C); // added with card
  addOn(ctx.store, A, D); // added without card
  const waiting = await ctx.tools.friends({ action: 'add', code: codeOf(E) }); // waiting-for-card
  assert.equal(waiting.status, 'waiting-for-card');

  const out = await ctx.tools.friends({ action: 'list' });
  const byCode = new Map(out.friends.map((f) => [f.code, f]));

  // Structured state values stay unchanged.
  assert.equal(byCode.get(codeOf(B))?.state, 'friend');
  assert.equal(byCode.get(codeOf(C))?.state, 'added');
  assert.equal(byCode.get(codeOf(D))?.state, 'added');
  assert.equal(byCode.get(codeOf(E))?.state, 'waiting-for-card');

  const lines = out.text.split('\n');
  assert.equal(lines.length, out.friends.length, `one line per entry:\n${out.text}`);
  const lineFor = (who) => lines.find((l) => l.includes(codeOf(who)));

  // Contrast: friend and waiting-for-card keep their exact existing line format.
  assert.equal(lineFor(B), `owner/mac-b/codex — friend — ${codeOf(B)} — account ${ACCOUNT_B}`);
  assert.equal(lineFor(E), `(no card yet) — waiting-for-card — ${codeOf(E)}`);

  // Added peers (with card and without card) show added + waiting for their answer.
  assertAddedListLine(lineFor(C), { address: 'owner/mac-c/orca', code: codeOf(C), account: ACCOUNT_C });
  assertAddedListLine(lineFor(D), { address: null, code: codeOf(D), account: null });
});

// ============================================================ Requirement 4
// friends add with status 'added' explains waiting for their answer & app open

test('req 4: friends add with status added explains waiting for their answer (they must add your code and their agent app must be open)', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, C);
  holder(ctx);

  const out = await ctx.tools.friends({ action: 'add', code: codeOf(C) });
  assert.equal(out.status, 'added');
  assertFriendsAddAddedText(out.text, { address: 'owner/mac-c/orca', account: ACCOUNT_C });
});

test('req 4 contrast: friends add with status friend, already-friends, queued, and waiting-for-card keep existing texts', T, async (t) => {
  // friend (hello already kept)
  {
    const ctx = home(t);
    putCard(ctx.store, C);
    keptHelloOn(ctx.store, A, C, { now: NOW - MINUTE });
    holder(ctx);
    const out = await ctx.tools.friends({ action: 'add', code: codeOf(C) });
    assert.equal(out.status, 'friend');
    assert.equal(out.text.split('\n')[0], `friends with owner/mac-c/orca now; their card names account ${ACCOUNT_C}`);
    assert.ok(out.text.includes('heyfleet allow'), out.text);
    assert.equal(isFriend(ctx.store, C.id), true);
  }

  // already-friends
  {
    const ctx = home(t);
    befriendOn(ctx.store, A, B);
    const out = await ctx.tools.friends({ action: 'add', code: codeOf(B) });
    assert.equal(out.status, 'already-friends');
    assert.equal(out.text, 'already friends with owner/mac-b/codex');
  }

  // queued (no mailroom)
  {
    const ctx = home(t, { submitTimeoutMs: 150 });
    putCard(ctx.store, C);
    const out = await ctx.tools.friends({ action: 'add', code: codeOf(C) });
    assert.equal(out.status, 'queued');
    assert.equal(out.text.split('\n')[0], `queued: the mailroom adds owner/mac-c/orca when it runs; their card names account ${ACCOUNT_C}`);
    assert.ok(out.text.includes('heyfleet allow'), out.text);
  }

  // waiting-for-card
  {
    const ctx = home(t);
    const out = await ctx.tools.friends({ action: 'add', code: codeOf(E) });
    assert.equal(out.status, 'waiting-for-card');
    assert.equal(out.text.split('\n')[0], 'kept: no card with this code has arrived yet; the hello goes out when it does');
    assert.ok(out.text.includes('heyfleet allow'), out.text);
  }
});

// ============================================================ Requirement 5
// send to a valid person/machine/harness without a name vs other malformed `to`

test('req 5: send to a valid 3-part person/machine/harness (without a name) answers exact hint text; reply_to stays unchanged', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, B);
  setChat(ctx.store, { chat: C1, bot: 'alpha', now: NOW });

  // From a chat with an identity
  const fromNamed = await ctx.tools.send({ to: 'owner/mac-b/codex', body: 'hi' }, { chat: C1 });
  assertMissingNameToRefusal(fromNamed, 'named chat 3-part to');

  // From a temporary chat, with a different 3-part address (not even a friend)
  const fromTemp = await ctx.tools.send(sendArgs({ to: 'alice/laptop/copilot' }), { chat: null });
  assertMissingNameToRefusal(fromTemp, 'temp chat 3-part to');

  // Boundary lengths: 1-char parts and 32-char parts with digits and hyphens
  const minParts = await ctx.tools.send(sendArgs({ to: 'a/0/b' }), { chat: null });
  assertMissingNameToRefusal(minParts, '1-char parts');
  const maxParts = await ctx.tools.send(
    sendArgs({ to: `${'a'.repeat(32)}/${'b-1'.repeat(10)}bb/${'c'.repeat(32)}` }),
    { chat: null },
  );
  assertMissingNameToRefusal(maxParts, '32-char parts');

  // Contrast: 3-part reply_to without a name keeps exact existing refusal
  const badReply = await ctx.tools.send(
    sendArgs({ to: 'owner/mac-b/codex/gamma', reply_to: 'owner/mac-a/claude-code' }),
    { chat: null },
  );
  assert.equal(badReply.status, 'not-sent');
  assert.equal(badReply.messageId, null);
  assert.equal(badReply.reason, 'reply_to must be person/machine/harness/name, optionally /chat');
  assert.equal(badReply.text, 'not sent: reply_to must be person/machine/harness/name, optionally /chat');

  assert.equal(noticeRows(ctx.store).length, 0, 'nothing written to outbox');
});

test('req 5: any malformed to that is not a valid 3-part person/machine/harness keeps exact old sentence with NO hint', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, B);
  setChat(ctx.store, { chat: C1, bot: 'alpha', now: NOW });

  const malformed = [
    'owner//codex/kb',
    'owner/mac-b/codex/kb/review/x',
    'owner/mac-b/codex/kb/',
    'owner/mac-b/codex/kb/Review',
    'Owner/mac-b/codex',
    'owner//codex',
    'owner/mac-b',
    'owner/mac-b/codex ',
    'owner/mac-b/codex/',
    'owner/mac_b/codex',
    `owner/${'a'.repeat(33)}/codex`,
    '',
    42,
    undefined,
  ];
  for (const to of malformed) {
    const out = await ctx.tools.send({ to, body: 'hi' }, { chat: C1 });
    assertMalformedToRefusal(out, `to=${JSON.stringify(to)}`);
  }

  // Positive contrast: valid 3-part prefix gets the exact hint
  assertMissingNameToRefusal(
    await ctx.tools.send({ to: 'owner/mac-b/codex', body: 'hi' }, { chat: C1 }),
    'valid 3-part prefix contrast',
  );

  assert.equal(noticeRows(ctx.store).length, 0, 'nothing written to outbox');
});

// ============================================================ Requirement 6
// Wording rule on all new fixed texts

test('req 6: wording rule — none of the new fixed texts contains "bot"/"bots"', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, D); // owner/mac-d/codex, d-msg@example.com
  holder(ctx);

  // 1. friends add -> status 'added'
  const addOut = await ctx.tools.friends({ action: 'add', code: codeOf(D) });
  assert.equal(addOut.status, 'added');
  assertFriendsAddAddedText(addOut.text, { address: 'owner/mac-d/codex', account: 'd-msg@example.com' });
  assert.doesNotMatch(addOut.text, FORBIDDEN_BOT_WORDS, `friends add text: ${addOut.text}`);

  // 2. friends list -> added with card and added without card
  addOn(ctx.store, A, E);
  const listOut = await ctx.tools.friends({ action: 'list' });
  const lines = listOut.text.split('\n');
  assertAddedListLine(lines.find((l) => l.includes(codeOf(D))), { address: 'owner/mac-d/codex', code: codeOf(D), account: 'd-msg@example.com' });
  assertAddedListLine(lines.find((l) => l.includes(codeOf(E))), { address: null, code: codeOf(E), account: null });
  assert.doesNotMatch(listOut.text, FORBIDDEN_BOT_WORDS, `friends list text: ${listOut.text}`);

  // 3. send to added peer
  const sendAdded = await ctx.tools.send(sendArgs({ to: 'owner/mac-d/codex/gamma' }), { chat: null });
  assertSendAddedWait(sendAdded);
  assert.doesNotMatch(sendAdded.reason, FORBIDDEN_BOT_WORDS, `send added reason: ${sendAdded.reason}`);
  assert.doesNotMatch(sendAdded.text, FORBIDDEN_BOT_WORDS, `send added text: ${sendAdded.text}`);

  // 4. send to address without a name
  const sendNoName = await ctx.tools.send(sendArgs({ to: 'owner/mac-d/codex' }), { chat: null });
  assertMissingNameToRefusal(sendNoName);
  assert.doesNotMatch(sendNoName.reason, FORBIDDEN_BOT_WORDS, `send no-name reason: ${sendNoName.reason}`);
  assert.doesNotMatch(sendNoName.text, FORBIDDEN_BOT_WORDS, `send no-name text: ${sendNoName.text}`);
});

// ============================================================ Requirement 7
// core/friends.js requireFriend unchanged

test('req 7: core/friends.js requireFriend still throws HEYFLEET_NOT_FRIENDS with "not friends yet" unchanged', T, async (t) => {
  const ctx = home(t);

  // Unknown peer
  assert.throws(
    () => requireFriend(ctx.store, C.id),
    { code: 'HEYFLEET_NOT_FRIENDS', message: 'not friends yet' },
  );

  // Added peer WITH a stored card matching its code: requireFriend still throws exact 'not friends yet'
  putCard(ctx.store, C);
  addOn(ctx.store, A, C);
  assert.throws(
    () => requireFriend(ctx.store, C.id),
    { code: 'HEYFLEET_NOT_FRIENDS', message: 'not friends yet' },
  );

  // Removed peer
  removeFriend(ctx.store, { peerId: C.id, now: NOW });
  assert.throws(
    () => requireFriend(ctx.store, C.id),
    { code: 'HEYFLEET_NOT_FRIENDS', message: 'not friends yet' },
  );

  // Contrast: real friend does not throw (returns undefined)
  befriendOn(ctx.store, A, B);
  assert.equal(requireFriend(ctx.store, B.id), undefined);
});

// ============================================================ MCP seam
// startToolServer exposes the same responses over MCP

test('MCP tool-server exposes the same messages for send to added peer, friends list, and send without a name', T, async (t) => {
  const s = scratch(t, 'issue128-mcp-');
  const homeDir = path.join(s.dir, 'home');
  const harness = 'codex';
  const dir = path.join(homeDir, '.heyfleet', harness);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dir, 'identity.json'),
    JSON.stringify({ v: 1, id: hex(A.id), xwingSeed: hex(A.xwingSeed), ed25519Seed: hex(A.ed25519Seed), mldsaSeed: hex(A.mldsaSeed) }) + '\n',
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ v: 1, harness, person: 'owner', machine: 'mac-a', project: PROJECT, account: ACCOUNT_A, robot: null }, null, 2) + '\n',
  );
  const store = openStore(path.join(dir, 'store.db'));
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'test', takeoverMs: 600_000, renewMs: 60_000 });
  assert.equal(lease.tryAcquire(), true, 'set-up: test holds the lease');
  s.onCleanup(() => lease.release());

  putCard(store, C, { now: Date.now() - DAY });
  addOn(store, A, C, { now: Date.now() - DAY });
  setChat(store, { chat: C1, bot: 'alpha', now: Date.now() });

  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 15_000 });
  const server = await startToolServer({
    harness,
    home: homeDir,
    input,
    output,
    pubsub: fakeGoogle().client('server'),
    tokens: TOKENS,
    certs,
    mailroom: QUIET,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 5000, 'closed');
  });
  await client.initialize();

  // friends list over MCP shows exact confirmed-answer line for C
  const listText = await client.text('friends', { action: 'list' });
  assertAddedListLine(listText, { address: 'owner/mac-c/orca', code: codeOf(C), account: ACCOUNT_C });

  // send to added peer C over MCP returns the exact waiting explanation
  const sendAddedText = await client.text('send', {
    to: 'owner/mac-c/orca/gamma',
    body: 'hello over mcp',
    chat_ticket: issueTicket(store, { chat: C1 }),
  });
  assert.equal(sendAddedText, SEND_ADDED_TEXT);

  // send to valid 3-part address without a name over MCP returns exact hint text
  const sendNoNameText = await client.text('send', {
    to: 'owner/mac-c/orca',
    body: 'hello over mcp',
    chat_ticket: issueTicket(store, { chat: C1 }),
  });
  assert.equal(sendNoNameText, MISSING_NAME_TO_TEXT);

  // send to malformed non-prefix address over MCP keeps exact old text without hint
  const sendMalformedText = await client.text('send', {
    to: 'owner//orca/gamma',
    body: 'hello over mcp',
    chat_ticket: issueTicket(store, { chat: C1 }),
  });
  assert.equal(sendMalformedText, MALFORMED_TO_TEXT);
});
