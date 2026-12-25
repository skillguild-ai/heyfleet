// Tests that the hellos this side keeps from identities whose code its user
// has not added are listed under "added you, not added by you yet" in the
// answer of `friends` `list`, with address, account, when it came and the
// friend code the hello names; that adding that code makes the two friends
// and takes the entry away; that an entry that ran out is gone; and that a
// kept hello reaches no chat by itself.
//
// Requirements (openspec/changes/hand-over-jobs-with-trust-per-friend/specs/
// identity-and-friends/spec.md): "Those who added you are listed", "Friend
// code", "Mutual friend add" (scenario "A kept hello is listed and reaches no
// chat"), "Friend states shown to the owner" (scenario "Somebody added this
// side"). The panel is a later step and is not tested here.
//
// Since the step "Each friend's jobs ask first or start at once" (2026-12-25)
// each friend entry carries `jobs` and its line ends ` — jobs: <setting>`;
// every friend in this file is new, so `ask`. The setting itself is tested in
// friend-jobs.test.js.
//
// Written by another author than the code, 2026-12-25, from the requirement
// and the public interface of core/tools.js (createTools, `friends` `list` and
// `add`, `inbox`), core/friends.js, core/receive.js and core/notices.js.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../../core/tools.js';
import { addFriend, receiveHello, isFriend } from '../../core/friends.js';
import { getCard } from '../../core/directory.js';
import { receiveBatch } from '../../core/receive.js';
import { readInbox, claimAnnouncements, listUnread } from '../../core/notices.js';
import { setChat } from '../../core/chats.js';
import {
  A, B, C, B2, T0, NOW, MINUTE, HOUR, DAY, WEEK, SUBSCRIPTION, ACCOUNT_A, ACCOUNT_B, ACCOUNT_C,
  certs, codeRaw, identity, makeMessage, mid, req, selfOf, setup, fakePubSub, pendingRows, messageRows,
} from './helpers/messages.js';
import { peer, codeOf, putCard, befriendOn, fakeHolder } from './helpers/peers.js';

const T = { timeout: 30_000 };
const HEADING = 'added you, not added by you yet:';
const CHAT = '0b7f9a52-6c1e-4d0b-8f3e-000000000a01';

// Made-up peers, each with its own address and account.
const SAM = peer(0x71, 'sam/macbook/codex', 'sam-codex@example.com');
const KIM = peer(0x72, 'kim/desktop/orca', 'kim-orca@example.com');
const ZOE = peer(0x73, 'zoe/laptop/antigravity', 'zoe-agy@example.com');
const LEE = peer(0x74, 'lee/studio/copilot', 'lee-copilot@example.com');
const NOCARD1 = peer(0x75, 'ann/tower/codex', 'ann-codex@example.com');
const NOCARD2 = peer(0x76, 'bob/mini/codex', 'bob-codex@example.com');
// A's identity id with other (older) keys: a hello for this code was meant
// for a key of ours that is no longer the current one.
const A_OLD = { ...identity(0x5a), id: A.id };

// "YYYY-MM-DD HH:MM" of ms, local time (UTC in these tests).
const came = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const line = ({ address, account, received, code }) =>
  `${address ?? '(no card yet)'}${account ? ` — account ${account}` : ''} — came ${came(received)} — ${code}`;
const friendLine = (address, who, account) => `${address} — friend — ${codeOf(who)} — account ${account} — jobs: ask`;

// A's store and A's tools; the tools' clock is ctx.now (changeable).
function home(t, { acquire = true, ...over } = {}) {
  const ctx = setup(t, { prefix: 'added-you-', acquire });
  ctx.now = NOW;
  ctx.tools = createTools({
    store: ctx.store,
    identity: A,
    address: 'owner/mac-a/claude-code',
    account: ACCOUNT_A,
    robot: null,
    submitTimeoutMs: 150,
    pollMs: 10,
    kick: () => {},
    clock: () => ctx.now,
    log: () => {},
    ...over,
  });
  return ctx;
}

// A hello from `from` to `to` (default A) kept on the store through
// core/friends.js receiveHello, received at `now`, signed as made at `created`.
function keep(store, from, { now = T0, created = now, expires = created + DAY, n = 1, to = A } = {}) {
  const out = receiveHello(store, {
    self: selfOf(to),
    message: {
      kind: 'hello',
      from: from.id,
      to: to.id,
      id: mid(0x40 + n),
      created,
      expires,
      payload: { request: req(0x20 + n), senderCode: codeRaw(from), receiverCode: codeRaw(to) },
    },
    now,
  });
  assert.equal(out.outcome, 'kept', 'set-up: the hello is kept');
}

// A hello from `from` (default B) received through core/receive.js at `now`.
async function receiveKept(ctx, { from = B, created = T0, expires = created + HOUR, now = NOW, n = 1 } = {}) {
  const { pulled } = makeMessage({ kind: 'hello', from, id: mid(0x50 + n), created, expires, ackId: `ack-${n}` });
  const out = await receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [pulled], now, certs });
  assert.equal(out.results[0].reason, 'kept', `set-up: ${JSON.stringify(out.results[0])}`);
}

const list = (ctx) => ctx.tools.friends({ action: 'list' });
const keptRows = (store) => pendingRows(store).filter((r) => r.kind === 'kept-hello');

// Every table but the lease, for "listing changes nothing".
function snapshot(store) {
  const tables = store.db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'lease' ORDER BY name`)
    .all()
    .map((r) => r.name);
  return Object.fromEntries(tables.map((name) => [name, store.db.prepare(`SELECT * FROM "${name}"`).all().map((r) => ({ ...r }))]));
}

// ------------------------------------------------------------ listed

test('a kept hello whose card is stored is listed with address, account, when it came and the code', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, SAM);
  keep(ctx.store, SAM, { now: T0 + 5 * MINUTE, created: T0 - HOUR });
  const out = await list(ctx);
  const entry = { address: 'sam/macbook/codex', account: 'sam-codex@example.com', received: T0 + 5 * MINUTE, code: codeOf(SAM) };
  assert.deepEqual(out.addedYou, [entry]);
  assert.equal(out.addedYou[0].code.length, 52, 'the whole friend code');
  assert.deepEqual(out.friends, [], 'not a peer entry');
  assert.equal(
    out.text,
    `no friends yet\n\n${HEADING}\nsam/macbook/codex — account sam-codex@example.com — came 2027-01-15 08:05 — ${codeOf(SAM)}`,
  );
});

test('a hello received through the mailroom is listed with the time this side received it, not its signed time', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, B);
  await receiveKept(ctx, { created: T0 - 2 * HOUR, expires: T0 + HOUR, now: NOW });
  const out = await list(ctx);
  assert.deepEqual(out.addedYou, [{ address: 'owner/mac-b/codex', account: ACCOUNT_B, received: NOW, code: codeOf(B) }]);
});

test('no card with that code: (no card yet) and no account', T, async (t) => {
  const ctx = home(t);
  keep(ctx.store, SAM, { now: T0 });
  const out = await list(ctx);
  assert.deepEqual(out.addedYou, [{ address: null, account: null, received: T0, code: codeOf(SAM) }]);
  assert.equal(out.text, `no friends yet\n\n${HEADING}\n(no card yet) — came 2027-01-15 08:00 — ${codeOf(SAM)}`);
});

test('a card of the same identity with another code does not count', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, B2); // B's id, other keys, other code
  assert.ok(getCard(ctx.store, { code: codeOf(B2) }), 'set-up: the card of the other code is stored');
  keep(ctx.store, B, { now: T0 });
  const out = await list(ctx);
  assert.deepEqual(out.addedYou, [{ address: null, account: null, received: T0, code: codeOf(B) }]);
  assert.equal(out.text, `no friends yet\n\n${HEADING}\n(no card yet) — came 2027-01-15 08:00 — ${codeOf(B)}`);
});

test('nothing kept: addedYou is empty and the text has no such heading', T, async (t) => {
  const ctx = home(t);
  const none = await list(ctx);
  assert.equal(none.text, 'no friends yet');
  assert.deepEqual(none.addedYou, []);

  befriendOn(ctx.store, A, C);
  const out = await list(ctx);
  assert.deepEqual(out.friends, [{ address: 'owner/mac-c/orca', code: codeOf(C), state: 'friend', account: ACCOUNT_C, jobs: 'ask' }]);
  assert.equal(out.text, friendLine('owner/mac-c/orca', C, ACCOUNT_C));
  assert.deepEqual(out.addedYou, []);
});

// ------------------------------------------------------------ text and order

test('text for one entry below a peer: the peers as they are, an empty line, the heading, the entry', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, C);
  putCard(ctx.store, SAM);
  keep(ctx.store, SAM, { now: T0 + 5 * MINUTE });
  const out = await list(ctx);
  assert.deepEqual(out.friends, [{ address: 'owner/mac-c/orca', code: codeOf(C), state: 'friend', account: ACCOUNT_C, jobs: 'ask' }], 'peers unchanged');
  assert.equal(
    out.text,
    [
      friendLine('owner/mac-c/orca', C, ACCOUNT_C),
      '',
      HEADING,
      `sam/macbook/codex — account sam-codex@example.com — came 2027-01-15 08:05 — ${codeOf(SAM)}`,
    ].join('\n'),
  );
});

test('text for two entries, with and without peers: the one with a card first, then the one with none', T, async (t) => {
  for (const withPeer of [false, true]) {
    await t.test(withPeer ? 'with a peer' : 'no peers', async (t) => {
      const ctx = home(t);
      if (withPeer) befriendOn(ctx.store, A, C);
      putCard(ctx.store, KIM);
      keep(ctx.store, NOCARD1, { now: T0, n: 1 });
      keep(ctx.store, KIM, { now: T0 + MINUTE, n: 2 });
      const out = await list(ctx);
      const kim = { address: 'kim/desktop/orca', account: 'kim-orca@example.com', received: T0 + MINUTE, code: codeOf(KIM) };
      const nocard = { address: null, account: null, received: T0, code: codeOf(NOCARD1) };
      assert.deepEqual(out.addedYou, [kim, nocard]);
      const peers = withPeer ? friendLine('owner/mac-c/orca', C, ACCOUNT_C) : 'no friends yet';
      assert.equal(
        out.text,
        [
          peers,
          '',
          HEADING,
          `kim/desktop/orca — account kim-orca@example.com — came 2027-01-15 08:01 — ${codeOf(KIM)}`,
          `(no card yet) — came 2027-01-15 08:00 — ${codeOf(NOCARD1)}`,
        ].join('\n'),
      );
    });
  }
});

test('order: by address, entries with no address last, then by code', T, async (t) => {
  const ctx = home(t);
  for (const who of [ZOE, KIM, LEE]) putCard(ctx.store, who);
  [NOCARD1, ZOE, NOCARD2, LEE, KIM].forEach((who, i) => keep(ctx.store, who, { now: T0 + i * MINUTE, n: i + 1 }));
  const out = await list(ctx);
  const noAddress = [codeOf(NOCARD1), codeOf(NOCARD2)].sort();
  assert.deepEqual(
    out.addedYou.map((e) => [e.address, e.code]),
    [
      ['kim/desktop/orca', codeOf(KIM)],
      ['lee/studio/copilot', codeOf(LEE)],
      ['zoe/laptop/antigravity', codeOf(ZOE)],
      [null, noAddress[0]],
      [null, noAddress[1]],
    ],
  );
  assert.deepEqual(out.text.split('\n').slice(2), [HEADING, ...out.addedYou.map(line)], 'the text in the same order');
});

// ------------------------------------------------------------ runs out

test('listed one moment before its expiry, not at it, though the row is still stored', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, SAM);
  keep(ctx.store, SAM, { now: T0, created: T0, expires: T0 + HOUR });
  assert.deepEqual(keptRows(ctx.store).map((r) => r.expires), [T0 + HOUR], 'set-up: stored with that expiry');
  ctx.now = T0 + HOUR - 1;
  assert.deepEqual((await list(ctx)).addedYou.map((e) => e.code), [codeOf(SAM)], 'one moment before');
  ctx.now = T0 + HOUR;
  const out = await list(ctx);
  assert.deepEqual(out.addedYou, [], 'at the expiry');
  assert.equal(out.text, 'no friends yet');
  assert.equal(keptRows(ctx.store).length, 1, 'the mailroom has not deleted it yet, and listing does not');
});

test('a hello that says it lasts longer is gone seven days after it came', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, B);
  await receiveKept(ctx, { created: NOW + 30 * DAY, expires: NOW + 31 * DAY, now: NOW });
  ctx.now = NOW + WEEK - 1;
  assert.deepEqual((await list(ctx)).addedYou, [{ address: 'owner/mac-b/codex', account: ACCOUNT_B, received: NOW, code: codeOf(B) }]);
  ctx.now = NOW + WEEK;
  assert.deepEqual((await list(ctx)).addedYou, []);
});

// ------------------------------------------------------------ only for our current code

test('a kept hello that names an older code of ours is not listed', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, SAM);
  putCard(ctx.store, KIM);
  keep(ctx.store, SAM, { now: T0, to: A_OLD, n: 1 }); // meant for an older key of ours
  keep(ctx.store, KIM, { now: T0, n: 2 }); // meant for our current code
  assert.equal(keptRows(ctx.store).length, 2, 'set-up: both are kept');
  const out = await list(ctx);
  assert.deepEqual(out.addedYou.map((e) => e.code), [codeOf(KIM)]);
  assert.ok(!out.text.includes(codeOf(SAM)));
});

// ------------------------------------------------------------ adding the code

test('a pending add of that code hides the entry; the others stay', T, async (t) => {
  const ctx = home(t); // no mailroom: the add stays in the outbox
  putCard(ctx.store, SAM);
  putCard(ctx.store, KIM);
  keep(ctx.store, SAM, { now: T0, n: 1 });
  keep(ctx.store, KIM, { now: T0, n: 2 });
  const add = await ctx.tools.friends({ action: 'add', code: codeOf(SAM) });
  assert.ok(['queued', 'waiting-for-card'].includes(add.status), `set-up: the add waits for the mailroom (${add.status})`);
  assert.equal(keptRows(ctx.store).length, 2, 'set-up: both hellos still kept');
  const out = await list(ctx);
  assert.deepEqual(out.addedYou.map((e) => e.code), [codeOf(KIM)]);
  assert.ok(!out.text.split(HEADING)[1].includes(codeOf(SAM)), 'not under the heading');
});

// A fake mailroom that does with an add row what the mailroom does: the
// owner's add, in the mailroom's commit.
function addingHolder(ctx) {
  const holder = fakeHolder(ctx.s, ctx.store, async (row) => {
    if (row.kind !== 'add') return { status: 'test holder: closed' };
    const card = getCard(ctx.store, { code: row.payload.code });
    const who = [SAM, KIM].find((w) => codeOf(w) === row.payload.code);
    const { outcome } = holder.lease.commit((s) =>
      addFriend(s, { self: selfOf(A), peer: { id: who.id, code: codeRaw(who) }, now: NOW }),
    );
    return { status: outcome, id: card.id, address: card.address, account: card.account };
  });
  return holder;
}

test('friends add with the code of a kept hello makes the two friends, and the peer is listed as a friend', T, async (t) => {
  const ctx = home(t, { acquire: false, submitTimeoutMs: 3000 });
  putCard(ctx.store, SAM);
  keep(ctx.store, SAM, { now: NOW - MINUTE });
  const holder = addingHolder(ctx);
  const add = await ctx.tools.friends({ action: 'add', code: codeOf(SAM) });
  assert.equal(add.status, 'friend', add.text);
  holder.stop();
  assert.deepEqual(holder.errors, []);
  assert.equal(isFriend(ctx.store, SAM.id), true);
  assert.deepEqual(keptRows(ctx.store), [], 'the kept hello is used up');
  const out = await list(ctx);
  assert.deepEqual(out.friends, [{ address: 'sam/macbook/codex', code: codeOf(SAM), state: 'friend', account: 'sam-codex@example.com', jobs: 'ask' }]);
  assert.equal(out.text, friendLine('sam/macbook/codex', SAM, 'sam-codex@example.com'));
});

test('the code shown in the entry is the code to add; after the add the entry is gone and the other stays', T, async (t) => {
  const ctx = home(t, { acquire: false, submitTimeoutMs: 3000 });
  putCard(ctx.store, SAM);
  putCard(ctx.store, KIM);
  keep(ctx.store, SAM, { now: NOW - MINUTE, n: 1 });
  keep(ctx.store, KIM, { now: NOW - MINUTE, n: 2 });
  const before = await list(ctx);
  const entry = before.addedYou?.find((e) => e.address === 'sam/macbook/codex');
  assert.equal(entry?.code, codeOf(SAM), 'the code from the entry');
  const holder = addingHolder(ctx);
  const add = await ctx.tools.friends({ action: 'add', code: entry.code });
  assert.equal(add.status, 'friend', add.text);
  holder.stop();
  assert.equal(isFriend(ctx.store, SAM.id), true);
  const out = await list(ctx);
  assert.deepEqual(out.addedYou.map((e) => e.code), [codeOf(KIM)]);
  assert.deepEqual(out.friends.map((f) => [f.code, f.state]), [[codeOf(SAM), 'friend']]);
  assert.equal(
    out.text,
    [
      friendLine('sam/macbook/codex', SAM, 'sam-codex@example.com'),
      '',
      HEADING,
      `kim/desktop/orca — account kim-orca@example.com — came ${came(NOW - MINUTE)} — ${codeOf(KIM)}`,
    ].join('\n'),
  );
});

test('adding the code in the store directly (as the mailroom does) makes the two friends and the entry is gone', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, SAM);
  keep(ctx.store, SAM, { now: NOW - MINUTE });
  assert.equal(addFriend(ctx.store, { self: selfOf(A), peer: { id: SAM.id, code: codeRaw(SAM) }, now: NOW }).outcome, 'friend');
  assert.equal(isFriend(ctx.store, SAM.id), true);
  const out = await list(ctx);
  assert.deepEqual(out.friends.map((f) => [f.code, f.state]), [[codeOf(SAM), 'friend']]);
  assert.deepEqual(out.addedYou, []);
});

// ------------------------------------------------------------ no chat is told

test('a kept hello reaches no chat: no unread row, no hint, nothing in the inbox, no attempt, nothing announced', T, async (t) => {
  const ctx = home(t);
  setChat(ctx.store, { chat: CHAT, bot: 'kq', now: T0 });
  putCard(ctx.store, B);
  const chatsBefore = ctx.store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all();
  await receiveKept(ctx, { now: NOW });
  assert.equal(keptRows(ctx.store).length, 1, 'set-up: kept');
  assert.deepEqual(messageRows(ctx.store).filter((r) => r.state === 'unread'), [], 'no unread message');
  assert.deepEqual(listUnread(ctx.store, { chat: CHAT, now: NOW }), []);
  assert.deepEqual(claimAnnouncements(ctx.store, { chat: CHAT, now: NOW }), { claimed: 0, unread: 0, hint: null }, 'no hint');
  assert.deepEqual(readInbox(ctx.store, { chat: CHAT, now: NOW }), { notice: null, left: [] }, 'nothing new');
  const inbox = await ctx.tools.inbox({}, { chat: CHAT });
  assert.deepEqual(inbox.notices, [], 'the inbox tool shows nothing');
  assert.deepEqual(ctx.store.db.prepare('SELECT * FROM attempts').all(), [], 'no wake attempt');
  assert.deepEqual(ctx.store.db.prepare('SELECT * FROM announced').all(), [], 'nothing announced');
  assert.deepEqual(ctx.store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all(), chatsBefore, 'chats unchanged');
});

test('listing changes nothing in the store', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, C);
  putCard(ctx.store, SAM);
  keep(ctx.store, SAM, { now: T0, n: 1 }); // runs out at T0 + DAY
  keep(ctx.store, NOCARD1, { now: T0, created: T0, expires: T0 + HOUR, n: 2 }); // runs out at T0 + HOUR
  ctx.now = T0 + 2 * HOUR; // the tools' clock: one ran out, the other not
  const before = snapshot(ctx.store);
  const out = await list(ctx);
  assert.deepEqual(snapshot(ctx.store), before);
  assert.deepEqual(out.addedYou.map((e) => e.code), [codeOf(SAM)], 'one listed, one ran out');
});

// ------------------------------------------------------------ rows of an older version

test('a kept row with no receipt time shows the signed creation time of the hello', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, SAM);
  keep(ctx.store, SAM, { now: T0 + 5 * MINUTE, created: T0 - HOUR, expires: T0 + DAY });
  const [row] = keptRows(ctx.store);
  const asText = Buffer.isBuffer(row.data) || row.data instanceof Uint8Array ? Buffer.from(row.data).toString('utf8') : row.data;
  const data = JSON.parse(asText);
  delete data.received;
  const written = typeof row.data === 'string' ? JSON.stringify(data) : Buffer.from(JSON.stringify(data), 'utf8');
  ctx.store.db.prepare('UPDATE pending SET data = ? WHERE message_id = ?').run(written, row.message_id);
  const out = await list(ctx);
  assert.deepEqual(out.addedYou, [{ address: 'sam/macbook/codex', account: 'sam-codex@example.com', received: T0 - HOUR, code: codeOf(SAM) }]);
  assert.equal(
    out.text,
    `no friends yet\n\n${HEADING}\nsam/macbook/codex — account sam-codex@example.com — came 2027-01-15 07:00 — ${codeOf(SAM)}`,
  );
});
