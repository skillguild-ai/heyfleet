// Independent tests of two friends at the same address.
// Spec: openspec/specs/identity-and-friends/spec.md "Two friends at the same address"
//
// Tests observable behavior through the public interface (createTools,
// createPublisher, runOutbox, receiveBatch, addFriend, removeFriend,
// storeCard/makeCard via helpers). All tests run offline with scratch stores
// under <repo>/.tmp.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../../core/tools.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { createPublisher } from '../../core/publisher.js';
import { runOutbox } from '../../core/outbox.js';
import { addFriend, removeFriend, isFriend, getFriend } from '../../core/friends.js';
import { getCard } from '../../core/directory.js';
import { encodeSigned } from '../../core/wire.js';
import { signBoth } from '../../core/signature.js';
import { setChat } from '../../core/chats.js';
import * as receive from '../../core/receive.js';
import {
  A, T0, NOW, MINUTE, HOUR, DAY, HEX32, mid,
  ACCOUNT_A, certs, hex, identity, codeRaw, selfOf, seedsOf,
  makeMessage, setup, fakePubSub,
} from './helpers/messages.js';
import {
  ACCOUNT, idText, peer, codeOf, putCard, befriendOn, addOn, keptHelloOn,
  rowsOfKind, notices as noticeRows, fakeHolder, secretsOf, cardKeys,
} from './helpers/peers.js';

const ADDRESS_A = 'owner/mac-a/claude-code';
const TEMP_REPLY_TO = `${ADDRESS_A}/kq-a/home`;
const T = { timeout: 30_000 };
const C1 = '0b7f9a52-6c1e-4d0b-8f3e-000000001651';

// Distinct identities (stepped by 4 so seed bytes never overlap).
const SAME_ADDR = 'sam/macbook/codex';
const RENAMED_ADDR = 'sam/macbook-2/codex';
const OTHER_ADDR = 'sam/studio/claude-code';
const ORCA_SAME_ADDR = 'sam/macbook/orca';

const P1 = peer(0x10, SAME_ADDR, 'p1-msg@my-gcp-project.iam.gserviceaccount.com');
const P2 = peer(0x14, SAME_ADDR, 'p2-msg@my-gcp-project.iam.gserviceaccount.com');
const P3 = peer(0x18, SAME_ADDR, 'p3-msg@my-gcp-project.iam.gserviceaccount.com');
const OTHER = peer(0x1c, OTHER_ADDR, 'other-msg@my-gcp-project.iam.gserviceaccount.com');
const O1 = peer(0x20, ORCA_SAME_ADDR, 'o1-msg@my-gcp-project.iam.gserviceaccount.com');
const O2 = peer(0x24, ORCA_SAME_ADDR, 'o2-msg@my-gcp-project.iam.gserviceaccount.com');
const NOCARD1 = peer(0x28, 'sam/nocard-1/codex', 'nc1-msg@my-gcp-project.iam.gserviceaccount.com');
const NOCARD2 = peer(0x2c, 'sam/nocard-2/codex', 'nc2-msg@my-gcp-project.iam.gserviceaccount.com');

// Same identity id as P1, different keys (for rotated code / mismatched code tests).
const P1_ROT = { ...identity(0x30), id: P1.id };
// Same identity id as P2, different keys (for rotation confirmation recovery).
const P2_ROT = { ...identity(0x34), id: P2.id };
// Same identity id as NOCARD1, different keys (for mismatched-code card on an added peer).
const NOCARD1_MISMATCH = { ...identity(0x38), id: NOCARD1.id };

const ALL_PEERS = [A, P1, P2, P3, OTHER, O1, O2, NOCARD1, NOCARD2, P1_ROT, P2_ROT, NOCARD1_MISMATCH];
const BY_CODE = new Map(ALL_PEERS.map((w) => [codeOf(w), w]));

// Record all tool outputs for the private-seed leak check at the end of the file.
const recordedOutputs = [];
const record = (val) => {
  recordedOutputs.push(JSON.stringify(val));
  return val;
};

function assertDupRefusal(out, prefix, label = prefix) {
  assert.equal(out.status, 'not-sent', label);
  assert.equal(out.messageId, null, label);
  assert.equal(typeof out.reason, 'string', label);
  assert.equal(out.text, `not sent: ${out.reason}`, label);
  assert.ok(out.reason.includes(prefix), `${label}: names duplicate prefix ${prefix}: ${out.reason}`);
  assert.match(out.reason, /\bask\s+(?:your|their)\s+agent\b.*\b(?:computers?|machines?)\b.*\banother name\b/i, `${label}: tells user to ask their agent on one of those computers to give it another name: ${out.reason}`);
  assert.match(out.reason, /\bquit\b.*\b(?:reopen|open)\b/i, `${label}: mentions quitting and reopening the app: ${out.reason}`);
  assert.match(out.reason, /\bremove\b.*\b(?:re-?add|add)\b/i, `${label}: mentions removing and re-adding that friend: ${out.reason}`);
  assert.match(out.reason, /\bfriends list\b/i, `${label}: mentions checking friends list: ${out.reason}`);
  assert.match(out.reason, /\bwait a minute\b/i, `${label}: mentions waiting a minute and repeating: ${out.reason}`);
  assert.doesNotMatch(out.reason, FORBIDDEN_CLI, `${label}: must not name any CLI command: ${out.reason}`);
}

const listLine = (entry) => {
  const stateLabel = entry.state === 'added' ? 'added (waiting for their confirmed answer)' : entry.state;
  const acct = entry.account ? ` — account ${entry.account}` : '';
  const dup = entry.duplicateAddress ? ' — same address as another friend' : '';
  // A friend shows its jobs setting right after the account (2026-12-25); none is set in this file, so each is ask.
  const jobs = entry.state === 'friend' ? ' — jobs: ask' : '';
  return `${entry.address ?? '(no card yet)'} — ${stateLabel} — ${entry.code}${acct}${jobs}${dup}`;
};

function home(t, { acquire = false, clock = () => NOW, ...over } = {}) {
  const ctx = setup(t, { prefix: 'issue165-', acquire, storeNow: clock });
  const kicks = [];
  const raw = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    submitTimeoutMs: 3000,
    pollMs: 10,
    kick: () => kicks.push(Date.now()),
    clock,
    ...over,
  });
  const tools = {
    whoami: async (a, c) => record(await raw.whoami(a, c)),
    send: async (a, c) => record(await raw.send(a, c)),
    inbox: async (a, c) => record(await raw.inbox(a, c)),
    friends: async (a, c) => record(await raw.friends(a, c)),
  };
  return { ...ctx, tools, kicks };
}

function holdChat(store, chat, bot, name = 'home', now = NOW) {
  assert.equal(setChat(store, { chat, bot, name, now }).status, 'set');
}

function holder(ctx, { notice: onNotice = (row) => ({ status: 'published', messageId: row.payload.messageId }), now = () => NOW } = {}) {
  let seen = 0;
  const h = fakeHolder(ctx.s, ctx.store, async (row) => {
    if (row.kind === 'notice') {
      seen += 1;
      return onNotice(row, seen);
    }
    if (row.kind === 'add') {
      const card = getCard(ctx.store, { code: row.payload.code });
      if (!card) return { status: 'test holder: no card' };
      const who = BY_CODE.get(row.payload.code);
      const { outcome } = h.lease.commit((s) =>
        addFriend(s, { self: selfOf(A), peer: { id: who.id, code: codeRaw(who) }, now: now() }),
      );
      return { status: outcome, id: card.id, address: card.address, account: card.account };
    }
    return { status: 'test holder: closed' };
  });
  return h;
}

function publisherHolder(ctx, { clock = () => NOW } = {}) {
  const published = [];
  let handler;
  const h = fakeHolder(ctx.s, ctx.store, (row) => handler(row));
  handler = createPublisher({
    lease: h.lease,
    identity: A,
    pubsub: {
      async publish(topic, messages, opts) {
        opts?.guard?.();
        for (const m of messages) published.push({ topic, attributes: { ...m.attributes }, data: m.data });
        return messages.map((_, i) => `srv-${i}`);
      },
    },
    account: ACCOUNT_A,
    tokens: {
      async idToken() { throw new Error('no robot'); },
      async accessToken() { throw new Error('no access token'); },
    },
    clock,
  });
  return { holder: h, published, handler };
}

function assertMarkedDuplicate(listOut, code, { address, state, account }) {
  const entry = listOut.friends.find((f) => f.code === code);
  assert.ok(entry, `expected entry for ${code} in friends list`);
  assert.equal(entry.address, address);
  assert.equal(entry.state, state);
  assert.equal(entry.account, account);
  assert.equal(entry.duplicateAddress, true, `expected duplicateAddress: true on ${code}`);
  const lines = listOut.text.split('\n');
  assert.ok(lines.includes(listLine(entry)), `expected duplicate line in text:\n${listOut.text}`);
}

function assertNotDuplicate(listOut, code, { address, state, account }) {
  const entry = listOut.friends.find((f) => f.code === code);
  assert.ok(entry, `expected entry for ${code} in friends list`);
  assert.equal(entry.address, address);
  assert.equal(entry.state, state);
  assert.equal(entry.account, account);
  assert.equal(Object.hasOwn(entry, 'duplicateAddress'), false, `expected no duplicateAddress property on ${code}`);
  const lines = listOut.text.split('\n');
  const line = lines.find((l) => l.includes(code));
  assert.ok(line, `expected line for ${code} in text`);
  assert.equal(line, listLine(entry));
  assert.ok(!line.includes('same address as another friend'), `unexpected duplicate suffix on ${code}: ${line}`);
}

// ============================================================
// 1. Two (and three) confirmed friends at the same address
// ============================================================

test('two confirmed friends at same address: send refuses from named and temporary chats with 4- and 5-part to, queues/kicks nothing; other address still publishes', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  befriendOn(ctx.store, A, P2);
  befriendOn(ctx.store, A, OTHER);
  holdChat(ctx.store, C1, 'kq-a', 'home');
  holder(ctx);

  const cases = [
    ['named chat, 4-part to', { to: `${SAME_ADDR}/kq`, body: 'hello 4-part' }, { chat: C1 }],
    ['named chat, 5-part to', { to: `${SAME_ADDR}/kq/home`, body: 'hello 5-part' }, { chat: C1 }],
    ['temporary chat, 4-part to', { from: 'kq-a', reply_to: TEMP_REPLY_TO, to: `${SAME_ADDR}/kq`, body: 'temp 4-part' }, { chat: null }],
    ['temporary chat, 5-part to', { from: 'kq-a', reply_to: TEMP_REPLY_TO, to: `${SAME_ADDR}/kq/home`, body: 'temp 5-part' }, { chat: null }],
  ];

  for (const [label, args, callCtx] of cases) {
    const out = await ctx.tools.send(args, callCtx);
    assertDupRefusal(out, SAME_ADDR, label);
  }
  assert.equal(noticeRows(ctx.store).length, 0, 'no notice queued for colliding sends');
  assert.equal(ctx.kicks.length, 0, 'kick never called for colliding sends');

  // Contrast: friend at a different address still sends normally.
  const ok = await ctx.tools.send({ to: `${OTHER_ADDR}/kq`, body: 'reaches studio' }, { chat: C1 });
  assert.equal(ok.status, 'published', ok.text);
  assert.match(ok.messageId, HEX32);
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(OTHER.id));
  assert.ok(ctx.kicks.length >= 1, 'contrast: kick called for valid send');

  // friends list marks P1 and P2, leaves OTHER unmarked.
  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 3);
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P2) });
  assertNotDuplicate(listed, codeOf(OTHER), { address: OTHER_ADDR, state: 'friend', account: ACCOUNT.get(OTHER) });
});

test('two confirmed friends at another harness (orca): refusal names that address prefix and asks agent with no CLI command', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, O1);
  befriendOn(ctx.store, A, O2);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const out = await ctx.tools.send({ to: `${ORCA_SAME_ADDR}/kq`, body: 'hi orca' }, { chat: C1 });
  assertDupRefusal(out, ORCA_SAME_ADDR, 'orca duplicate');
  assert.equal(noticeRows(ctx.store).length, 0);
  assert.equal(ctx.kicks.length, 0);
});

test('three confirmed friends at the same address: send refuses and friends list marks all three', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  befriendOn(ctx.store, A, P2);
  befriendOn(ctx.store, A, P3);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'three way' }, { chat: C1 });
  assertDupRefusal(out, SAME_ADDR, 'three way');
  assert.equal(noticeRows(ctx.store).length, 0);
  assert.equal(ctx.kicks.length, 0);

  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 3);
  for (const who of [P1, P2, P3]) {
    assertMarkedDuplicate(listed, codeOf(who), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(who) });
  }
});

// ============================================================
// 2. One confirmed friend + one added peer at the same address
// ============================================================

test('one confirmed friend + one added peer with stored card at same address: friends list marks both while send still reaches the sole confirmed friend; once second becomes friend, send refuses', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  putCard(ctx.store, P2);
  addOn(ctx.store, A, P2);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  // friends list marks both immediately while keeping their states unchanged.
  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 2);
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'added', account: ACCOUNT.get(P2) });

  // While P2 is still unconfirmed (added), send still publishes to the sole confirmed friend P1.
  const whileAdded = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'reaches sole friend P1' }, { chat: C1 });
  assert.equal(whileAdded.status, 'published', whileAdded.text);
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));

  // Once P2 also becomes a confirmed friend at SAME_ADDR, send refuses and queues/kicks nothing.
  befriendOn(ctx.store, A, P2, { card: false });
  const kicksBefore = ctx.kicks.length;
  const blocked = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'blocked once both are friends' }, { chat: C1 });
  assertDupRefusal(blocked, SAME_ADDR, 'blocked once both are friends');
  assert.equal(noticeRows(ctx.store).length, 1, 'no new notice queued');
  assert.equal(ctx.kicks.length, kicksBefore, 'kick not called on refused send');
});

test('contrast: an added peer with no stored card does not collide with a friend at that address', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  addOn(ctx.store, A, P2); // P2 has no card stored
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'ok for P1' }, { chat: C1 });
  assert.equal(out.status, 'published', out.text);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));

  const listed = await ctx.tools.friends({ action: 'list' });
  assertNotDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertNotDuplicate(listed, codeOf(P2), { address: null, state: 'added', account: null });
});

test('contrast: an added peer whose stored card has a mismatched code does not collide with a friend at that address', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  // NOCARD1 is added with NOCARD1's code, but the stored card for NOCARD1.id belongs to NOCARD1_MISMATCH (different keys/code) at SAME_ADDR.
  addOn(ctx.store, A, NOCARD1);
  putCard(ctx.store, NOCARD1_MISMATCH, { address: SAME_ADDR, account: ACCOUNT.get(NOCARD1), now: T0 - HOUR });
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'mismatched card ignored' }, { chat: C1 });
  assert.equal(out.status, 'published', out.text);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));

  const listed = await ctx.tools.friends({ action: 'list' });
  assertNotDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertNotDuplicate(listed, codeOf(NOCARD1), { address: null, state: 'added', account: null });
});

// ============================================================
// 3. One confirmed friend + one non-void pending add (waiting-for-card)
// ============================================================

test('one confirmed friend + one non-void pending add whose stored card holds same address: friends list marks both while send still reaches the sole confirmed friend', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150 });
  befriendOn(ctx.store, A, P1);
  // Card stored before add, no mailroom running -> pending 'add' row in outbox.
  putCard(ctx.store, P2);
  const added = await ctx.tools.friends({ action: 'add', code: codeOf(P2) });
  assert.equal(added.status, 'queued');

  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 2);
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'waiting-for-card', account: ACCOUNT.get(P2) });

  // While P2 is still unconfirmed (waiting-for-card), send still queues for the sole confirmed friend P1.
  holdChat(ctx.store, C1, 'kq-a');
  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'reaches sole friend P1' }, { chat: C1 });
  assert.equal(out.status, 'unknown', out.text);
  assert.equal(out.reason, 'still waiting for the mailroom');
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));
});

test('one confirmed friend + pending add queued before card arrived, then card arrives with same address: friends list marks both while send still reaches the sole confirmed friend', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150 });
  befriendOn(ctx.store, A, P1);
  const waiting = await ctx.tools.friends({ action: 'add', code: codeOf(P2) });
  assert.equal(waiting.status, 'waiting-for-card');
  // Now P2's card arrives holding SAME_ADDR.
  putCard(ctx.store, P2);

  const listed = await ctx.tools.friends({ action: 'list' });
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'waiting-for-card', account: ACCOUNT.get(P2) });

  // While P2 is unconfirmed, send still queues for the sole confirmed friend P1.
  holdChat(ctx.store, C1, 'kq-a');
  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'card arrived late, P1 still sole friend' }, { chat: C1 });
  assert.equal(out.status, 'unknown', out.text);
  assert.equal(out.reason, 'still waiting for the mailroom');
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));
});

test('contrast: a single waiting-for-card peer alone (even queued twice for same identity) still answers not friends yet and is not marked duplicate', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150 });
  putCard(ctx.store, P2);
  assert.equal((await ctx.tools.friends({ action: 'add', code: codeOf(P2) })).status, 'queued');
  assert.equal((await ctx.tools.friends({ action: 'add', code: codeOf(P2) })).status, 'queued');

  holdChat(ctx.store, C1, 'kq-a');
  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'not friends yet' }, { chat: C1 });
  assert.equal(out.status, 'not-sent');
  assert.equal(out.messageId, null);
  assert.equal(out.reason, 'not friends yet');
  assert.equal(out.text, 'not sent: not friends yet');

  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 1);
  assertNotDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'waiting-for-card', account: ACCOUNT.get(P2) });
});

test('contrast: a pending add whose card has the same identity id as an existing friend (rotated code) does not trigger duplicate address', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150 });
  befriendOn(ctx.store, A, P1);
  // Newer card for P1's identity id with rotated keys, same address.
  putCard(ctx.store, P1_ROT, { address: SAME_ADDR, account: ACCOUNT.get(P1), now: T0 - HOUR });
  const queued = await ctx.tools.friends({ action: 'add', code: codeOf(P1_ROT) });
  assert.equal(queued.status, 'queued');

  // friends list should not mark P1 duplicate (and should not double-count P1's id).
  // P1_ROT's newer card replaced P1's card in directory (different code), so P1's account is null while its pinned address remains SAME_ADDR.
  const listed = await ctx.tools.friends({ action: 'list' });
  assertNotDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: null });
  assert.equal(listed.friends.filter((f) => f.duplicateAddress).length, 0);

  // While P1_ROT's add row is still pending in outbox, send to SAME_ADDR must NOT refuse for duplicate address:
  // it queues a notice to P1's identity id (and with a real publisher it publishes to P1).
  holdChat(ctx.store, C1, 'kq-a');
  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'same identity not duplicate' }, { chat: C1 });
  assert.equal(out.status, 'unknown', out.text);
  assert.equal(out.reason, 'still waiting for the mailroom');
  assert.match(out.messageId, HEX32);
  const rows = noticeRows(ctx.store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].payload.to, hex(P1.id));

  const pub = publisherHolder(ctx);
  const retried = await ctx.tools.send({ retry: out.messageId }, { chat: C1 });
  assert.equal(retried.status, 'published', retried.text);
  assert.equal(pub.published.filter((m) => m.attributes.k === 'notice')[0]?.attributes.to, idText(P1.id));
});

test('contrast: a pending add for an already-friend identity (rotated code) whose card carries another friend\'s address does not mark that other friend or the pending add duplicate', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150 });
  // P1 is pinned at RENAMED_ADDR, P2 is pinned at SAME_ADDR (distinct addresses, both state = 'friend').
  befriendOn(ctx.store, A, P1, { cardOpts: { address: RENAMED_ADDR } });
  befriendOn(ctx.store, A, P2);
  // Newer card for P1's identity id with a rotated code (P1_ROT) carrying P2's address (SAME_ADDR).
  putCard(ctx.store, P1_ROT, { address: SAME_ADDR, account: ACCOUNT.get(P1), now: T0 - HOUR });
  const queued = await ctx.tools.friends({ action: 'add', code: codeOf(P1_ROT) });
  assert.equal(queued.status, 'queued');

  // Because P1.id is already state = 'friend', the invalid pending add for P1_ROT must NOT count
  // as an active peer holding SAME_ADDR, so neither P2 nor P1_ROT may be marked duplicate.
  const listed = await ctx.tools.friends({ action: 'list' });
  assertNotDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P2) });
  assertNotDuplicate(listed, codeOf(P1), { address: RENAMED_ADDR, state: 'friend', account: null });
  for (const entry of listed.friends) {
    assert.equal(Object.hasOwn(entry, 'duplicateAddress'), false, `unexpected duplicateAddress on ${entry.code}`);
  }
  assert.ok(!listed.text.includes('same address as another friend'), listed.text);

  // Send to SAME_ADDR still queues for P2 (the sole active peer at SAME_ADDR).
  holdChat(ctx.store, C1, 'kq-a');
  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'reaches P2' }, { chat: C1 });
  assert.equal(out.status, 'unknown', out.text);
  assert.equal(out.reason, 'still waiting for the mailroom');
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P2.id));
});

test('contrast: a pending add voided by a later removed_at > created does not trigger duplicate address in friends list; a later re-add (created > removed_at) does', T, async (t) => {
  let now = NOW - 2 * HOUR;
  const ctx = home(t, { submitTimeoutMs: 150, clock: () => now });
  befriendOn(ctx.store, A, P1);
  putCard(ctx.store, P2);

  // Queue a pending add for P2 at NOW - 2*HOUR (no mailroom).
  const q1 = await ctx.tools.friends({ action: 'add', code: codeOf(P2) });
  assert.equal(q1.status, 'queued');

  // Later (NOW - HOUR), P2 is removed in the friends table (removed_at > outbox.created),
  // leaving the earlier pending add row voided.
  now = NOW - HOUR;
  addFriend(ctx.store, { self: selfOf(A), peer: { id: P2.id, code: codeRaw(P2) }, now: now - MINUTE });
  removeFriend(ctx.store, { peerId: P2.id, now });

  now = NOW;
  const listedVoid = await ctx.tools.friends({ action: 'list' });
  assertNotDuplicate(listedVoid, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assert.equal(listedVoid.friends.filter((f) => f.duplicateAddress).length, 0);
  assert.ok(!listedVoid.text.includes('same address as another friend'), listedVoid.text);

  // Boundary contrast: a new pending add queued AFTER removed_at (created > removed_at) is NOT voided
  // and DOES trigger duplicateAddress marking in friends list (while send still reaches sole friend P1).
  now = NOW + MINUTE;
  const q2 = await ctx.tools.friends({ action: 'add', code: codeOf(P2) });
  assert.equal(q2.status, 'queued');

  const listedActive = await ctx.tools.friends({ action: 'list' });
  assertMarkedDuplicate(listedActive, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listedActive, codeOf(P2), { address: SAME_ADDR, state: 'waiting-for-card', account: ACCOUNT.get(P2) });

  holdChat(ctx.store, C1, 'kq-a', 'home', now);
  const queuedNotice = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 're-added still unconfirmed, P1 sole friend' }, { chat: C1 });
  assert.equal(queuedNotice.status, 'unknown', queuedNotice.text);
  assert.equal(queuedNotice.reason, 'still waiting for the mailroom');
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));
});

// ============================================================
// 4. Two added peers at the same address
// ============================================================

test('two added peers whose stored cards hold the same address: send refuses with duplicate-address message (not single-added waiting text) and friends list marks both', T, async (t) => {
  const ctx = home(t);
  putCard(ctx.store, P1);
  putCard(ctx.store, P2);
  addOn(ctx.store, A, P1);
  addOn(ctx.store, A, P2);
  // Single added peer at another address as contrast.
  putCard(ctx.store, OTHER);
  addOn(ctx.store, A, OTHER);
  holdChat(ctx.store, C1, 'kq-a');

  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'two added' }, { chat: C1 });
  assertDupRefusal(out, SAME_ADDR, 'two added');
  assert.equal(noticeRows(ctx.store).length, 0);
  assert.equal(ctx.kicks.length, 0);

  // Contrast: single added peer at OTHER_ADDR still gets the single-added waiting text.
  const single = await ctx.tools.send({ to: `${OTHER_ADDR}/kq`, body: 'one added' }, { chat: C1 });
  assert.equal(single.status, 'not-sent');
  assert.equal(
    single.reason,
    "not friends yet: you added them and are waiting for their confirmed answer. It comes while a chat is running in their agent's app. If it stays like this, add their code again.",
  );

  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 3);
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'added', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'added', account: ACCOUNT.get(P2) });
  assertNotDuplicate(listed, codeOf(OTHER), { address: OTHER_ADDR, state: 'added', account: ACCOUNT.get(OTHER) });
});

// ============================================================
// 5. Excluded peers (removed, unadded card/hello, null address)
// ============================================================

test('excluded peers: removed friend, unadded directory card, and unadded kept hello at same address do not block send or mark friends list', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);

  // Removed friend whose former card held SAME_ADDR.
  befriendOn(ctx.store, A, P2);
  removeFriend(ctx.store, { peerId: P2.id, now: NOW - MINUTE });

  // Unadded directory card + unadded kept hello holding SAME_ADDR.
  putCard(ctx.store, P3);
  keptHelloOn(ctx.store, A, P3, { now: NOW - MINUTE });

  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'only P1 is active' }, { chat: C1 });
  assert.equal(out.status, 'published', out.text);
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));

  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 1);
  assertNotDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
});

test('excluded peers: multiple peers with address null (no card yet) are never marked duplicate in friends list', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150 });
  addOn(ctx.store, A, NOCARD1); // added, no card
  addOn(ctx.store, A, NOCARD2); // added, no card
  const w = await ctx.tools.friends({ action: 'add', code: codeOf(P2) }); // waiting-for-card, no card
  assert.equal(w.status, 'waiting-for-card');

  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 3);
  assertNotDuplicate(listed, codeOf(NOCARD1), { address: null, state: 'added', account: null });
  assertNotDuplicate(listed, codeOf(NOCARD2), { address: null, state: 'added', account: null });
  assertNotDuplicate(listed, codeOf(P2), { address: null, state: 'waiting-for-card', account: null });
});

// ============================================================
// 6. friends add stays unchanged (not refused, not lost)
// ============================================================

test('friends add of second peer at same address when hello was kept succeeds as friend and next friends list marks both', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  putCard(ctx.store, P2);
  keptHelloOn(ctx.store, A, P2, { now: NOW - MINUTE });
  holder(ctx);

  const out = await ctx.tools.friends({ action: 'add', code: codeOf(P2) });
  assert.equal(out.status, 'friend');
  assert.equal(out.text, `friends with ${SAME_ADDR} now; their card names account ${ACCOUNT.get(P2)}`);
  assert.equal(isFriend(ctx.store, P2.id), true);

  const listed = await ctx.tools.friends({ action: 'list' });
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P2) });
});

test('friends add of second peer at same address with no hello yet succeeds as added and next friends list marks both', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  putCard(ctx.store, P2);
  holder(ctx);

  const out = await ctx.tools.friends({ action: 'add', code: codeOf(P2) });
  assert.equal(out.status, 'added');
  assert.equal(
    out.text,
    `added ${SAME_ADDR}; their card names account ${ACCOUNT.get(P2)}. You become friends when their answer is confirmed: they must add your code too, with a chat running in their agent's app.`,
  );
  assert.ok(getFriend(ctx.store, P2.id)?.ownerAddedAt != null, 'P2 add was persisted');

  const listed = await ctx.tools.friends({ action: 'list' });
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'added', account: ACCOUNT.get(P2) });
});

test('friends add of second peer at same address with no mailroom succeeds as queued and next friends list marks both', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150 });
  befriendOn(ctx.store, A, P1);
  putCard(ctx.store, P2);

  const out = await ctx.tools.friends({ action: 'add', code: codeOf(P2) });
  assert.equal(out.status, 'queued');
  assert.equal(out.text, `queued: the mailroom adds ${SAME_ADDR} when it runs; their card names account ${ACCOUNT.get(P2)}`);
  assert.equal(rowsOfKind(ctx.store, 'add').filter((r) => r.status === 'pending').length, 1);

  const listed = await ctx.tools.friends({ action: 'list' });
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'waiting-for-card', account: ACCOUNT.get(P2) });
});

// ============================================================
// 7. retry and already-queued outbox rows keep stored receiver id
// ============================================================

test('send retry after unknown outcome keeps original receiver id even after a second friend is added at the same address', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  holdChat(ctx.store, C1, 'kq-a');

  // First send gets unknown outcome while P1 is sole friend.
  const failHolder = holder(ctx, {
    notice: (row) => ({ status: 'unknown', reason: 'connection reset', messageId: row.payload.messageId }),
  });
  const first = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'intended for P1' }, { chat: C1 });
  assert.equal(first.status, 'unknown');
  assert.match(first.messageId, HEX32);
  failHolder.stop();

  // Now befriend P2 at the exact same address.
  befriendOn(ctx.store, A, P2);

  // Retry of the earlier send must still publish to P1's id (never P2's) without resolving by address again.
  const pub = publisherHolder(ctx);
  const retried = await ctx.tools.send({ retry: first.messageId }, { chat: C1 });
  assert.equal(retried.status, 'published', retried.text);
  assert.equal(retried.messageId, first.messageId);
  assert.deepEqual(pub.holder.errors, []);

  const noticePubs = pub.published.filter((m) => m.attributes.k === 'notice');
  assert.equal(noticePubs.length, 1);
  assert.equal(noticePubs[0].attributes.to, idText(P1.id), 'published to P1');
  assert.notEqual(noticePubs[0].attributes.to, idText(P2.id), 'never published to P2');

  const rows = noticeRows(ctx.store);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].payload.to, hex(P1.id));
});

test('send retry of a still-pending outbox row keeps original receiver id after a second friend is added at the same address', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150 });
  befriendOn(ctx.store, A, P1);
  holdChat(ctx.store, C1, 'kq-a');

  // Queued with no mailroom while P1 is sole friend.
  const first = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'queued for P1' }, { chat: C1 });
  assert.equal(first.status, 'unknown');
  assert.equal(first.reason, 'still waiting for the mailroom');

  // Befriend P2 at the same address, keeping the pending notice row intact.
  befriendOn(ctx.store, A, P2, { keepRows: true });

  // Start real publisher and retry the pending id.
  const pub = publisherHolder(ctx);
  const retried = await ctx.tools.send({ retry: first.messageId }, { chat: C1 });
  assert.equal(retried.status, 'published', retried.text);
  assert.equal(retried.messageId, first.messageId);

  const noticePubs = pub.published.filter((m) => m.attributes.k === 'notice');
  assert.equal(noticePubs.length, 1);
  assert.equal(noticePubs[0].attributes.to, idText(P1.id));
  assert.notEqual(noticePubs[0].attributes.to, idText(P2.id));
  assert.equal(noticeRows(ctx.store).length, 1, 'reused pending outbox row');
});

test('a notice row already waiting in outbox is published by createPublisher to its stored receiver id even after a second friend is added at the same address', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150, acquire: true });
  befriendOn(ctx.store, A, P1);
  holdChat(ctx.store, C1, 'kq-a');

  const first = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'waiting in outbox' }, { chat: C1 });
  assert.equal(first.status, 'unknown');
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].status, 'pending');
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));

  // Add and befriend P2 at the same address while keeping the pending notice row in outbox.
  befriendOn(ctx.store, A, P2, { keepRows: true });

  const published = [];
  const handler = createPublisher({
    lease: ctx.lease,
    identity: A,
    pubsub: {
      async publish(topic, messages, opts) {
        opts?.guard?.();
        for (const m of messages) published.push({ topic, attributes: { ...m.attributes } });
        return messages.map((_, i) => `srv-${i}`);
      },
    },
    account: ACCOUNT_A,
    tokens: {
      async idToken() { throw new Error('no robot'); },
      async accessToken() { throw new Error('no access token'); },
    },
    clock: () => NOW,
  });

  await runOutbox(ctx.lease, handler);

  const noticePubs = published.filter((m) => m.attributes.k === 'notice');
  assert.equal(noticePubs.length, 1);
  assert.equal(noticePubs[0].attributes.to, idText(P1.id));
  assert.notEqual(noticePubs[0].attributes.to, idText(P2.id));
  const [row] = noticeRows(ctx.store);
  assert.equal(row.status, 'done');
  assert.equal(row.result.status, 'published');
});

// ============================================================
// 8. Recovery
// ============================================================

test('recovery by removing one of two colliding friends clears friends list mark and lets send publish to remaining friend', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  befriendOn(ctx.store, A, P2);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  // Confirm collision before removal.
  assert.equal((await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'blocked' }, { chat: C1 })).status, 'not-sent');

  // Remove P2.
  const rm = await ctx.tools.friends({ action: 'remove', code: codeOf(P2) });
  assert.equal(rm.status, 'removed');

  // Remaining friend P1 is no longer marked duplicate.
  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 1);
  assertNotDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });

  // Send now publishes to P1.
  const ok = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'now goes to P1' }, { chat: C1 });
  assert.equal(ok.status, 'published', ok.text);
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));
});

test('recovery for two confirmed friends: storing renamed card alone does not clear pinned collision; removing and re-adding P2 pins new address and lets send reach both', T, async (t) => {
  let now = NOW;
  const ctx = home(t, { clock: () => now });
  befriendOn(ctx.store, A, P1);
  befriendOn(ctx.store, A, P2);
  holdChat(ctx.store, C1, 'kq-a', 'home', now);
  holder(ctx, { now: () => now });

  // Storing a newer card for P2 with a renamed machine does NOT overwrite P2's pinned address.
  putCard(ctx.store, P2, { address: RENAMED_ADDR, now: T0 - HOUR });

  const stillListed = await ctx.tools.friends({ action: 'list' });
  assertMarkedDuplicate(stillListed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(stillListed, codeOf(P2), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P2) });

  const stillBlocked = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'still pinned' }, { chat: C1 });
  assertDupRefusal(stillBlocked, SAME_ADDR, 'still pinned');

  // Remove P2, then add P2 again with its renamed card + kept hello.
  const rm = await ctx.tools.friends({ action: 'remove', code: codeOf(P2) });
  assert.equal(rm.status, 'removed');

  now = NOW + MINUTE;
  keptHelloOn(ctx.store, A, P2, { now, id: mid(0x91) });
  const readded = await ctx.tools.friends({ action: 'add', code: codeOf(P2) });
  assert.equal(readded.status, 'friend', readded.text);

  // Both friends now have distinct pinned addresses and neither is marked duplicate.
  const cleared = await ctx.tools.friends({ action: 'list' });
  assert.equal(cleared.friends.length, 2);
  assertNotDuplicate(cleared, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertNotDuplicate(cleared, codeOf(P2), { address: RENAMED_ADDR, state: 'friend', account: ACCOUNT.get(P2) });

  // Send works to both addresses and routes to the right identity id.
  const toP1 = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'for P1' }, { chat: C1 });
  assert.equal(toP1.status, 'published', toP1.text);
  const toP2 = await ctx.tools.send({ to: `${RENAMED_ADDR}/kq`, body: 'for P2' }, { chat: C1 });
  assert.equal(toP2.status, 'published', toP2.text);

  const rows = noticeRows(ctx.store);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].payload.to, hex(P1.id));
  assert.equal(rows[1].payload.to, hex(P2.id));
});

test('recovery by confirming a key rotation whose carried card has a new machine name updates pinned address, clears duplicate mark, and lets send reach both', T, async (t) => {
  const ctx = home(t, { acquire: true });
  befriendOn(ctx.store, A, P1);
  befriendOn(ctx.store, A, P2);
  holdChat(ctx.store, C1, 'kq-a');

  // Build and deliver a signed key rotation from P2 carrying a new card at RENAMED_ADDR.
  const rotCreated = NOW - MINUTE;
  const rotCard = encodeSigned({
    kind: 'card',
    from: P2.id,
    to: Buffer.alloc(16),
    id: mid(0x7c),
    created: rotCreated,
    expires: rotCreated + DAY,
    account: ACCOUNT.get(P2),
    payload: { address: RENAMED_ADDR, ...cardKeys(P2_ROT) },
  });
  const rotSig = signBoth(rotCard, seedsOf(P2_ROT));
  const rotMsg = makeMessage({
    kind: 'rotate',
    from: P2,
    to: A,
    id: mid(0x7d),
    created: rotCreated,
    expires: rotCreated + DAY,
    account: ACCOUNT.get(P2),
    payload: { card: rotCard, ed25519: rotSig.ed25519, mldsa: rotSig.mldsa },
  });

  const batchOut = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: `inbox-${idText(A.id)}`,
    identity: A,
    batch: [rotMsg.pulled],
    now: NOW,
    certs,
  });
  assert.equal(batchOut.results.length, 1);
  assert.equal(batchOut.results[0].result, 'applied', JSON.stringify(batchOut.results));
  assert.equal(batchOut.results[0].reason, 'pending', JSON.stringify(batchOut.results));

  // Before confirmation, both are still marked duplicate and send still refuses.
  const beforeConfirm = await ctx.tools.friends({ action: 'list' });
  const p2Before = beforeConfirm.friends.find((f) => f.code === codeOf(P2));
  assert.equal(p2Before.duplicateAddress, true);
  assert.equal(p2Before.pendingRotation?.code, codeOf(P2_ROT));
  assert.equal((await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'before confirm' }, { chat: C1 })).status, 'not-sent');

  // Confirm the rotation.
  ctx.lease.release();
  const confirmed = await ctx.tools.friends({ action: 'confirm', code: codeOf(P2_ROT) });
  assert.equal(confirmed.status, 'confirmed', confirmed.text);

  // Duplicate mark clears and P2 now holds RENAMED_ADDR with its new code.
  const afterConfirm = await ctx.tools.friends({ action: 'list' });
  assert.equal(afterConfirm.friends.length, 2);
  assertNotDuplicate(afterConfirm, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertNotDuplicate(afterConfirm, codeOf(P2_ROT), { address: RENAMED_ADDR, state: 'friend', account: ACCOUNT.get(P2) });

  // Send works to both addresses.
  holder(ctx);
  const toP1 = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'after confirm P1' }, { chat: C1 });
  assert.equal(toP1.status, 'published', toP1.text);
  const toP2 = await ctx.tools.send({ to: `${RENAMED_ADDR}/kq`, body: 'after confirm P2' }, { chat: C1 });
  assert.equal(toP2.status, 'published', toP2.text);

  const rows = noticeRows(ctx.store);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].payload.to, hex(P1.id));
  assert.equal(rows[1].payload.to, hex(P2.id));
});

test('recovery for one friend + one added peer: storing a newer card with another machine name for the added peer clears the duplicate mark in friends list immediately without removing either peer while send keeps reaching the friend', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  putCard(ctx.store, P2);
  addOn(ctx.store, A, P2);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  // Duplicate mark active before new card, while send still reaches sole confirmed friend P1.
  const before = await ctx.tools.friends({ action: 'list' });
  assertMarkedDuplicate(before, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(before, codeOf(P2), { address: SAME_ADDR, state: 'added', account: ACCOUNT.get(P2) });
  const beforeSend = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'still reaches P1 before card' }, { chat: C1 });
  assert.equal(beforeSend.status, 'published', beforeSend.text);

  // Store P2's newer card with RENAMED_ADDR (same keys/code).
  putCard(ctx.store, P2, { address: RENAMED_ADDR, now: T0 - HOUR });

  // Duplicate mark clears immediately without removing either peer, and send keeps reaching P1.
  const after = await ctx.tools.friends({ action: 'list' });
  assert.equal(after.friends.length, 2);
  assertNotDuplicate(after, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertNotDuplicate(after, codeOf(P2), { address: RENAMED_ADDR, state: 'added', account: ACCOUNT.get(P2) });

  const afterSend = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'reaches P1 after card' }, { chat: C1 });
  assert.equal(afterSend.status, 'published', afterSend.text);
  assert.equal(noticeRows(ctx.store).length, 2);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P1.id));
  assert.equal(noticeRows(ctx.store)[1].payload.to, hex(P1.id));
});

// ============================================================
// 9. No private seeds leak
// ============================================================

test('no refusal or friends list output in this file contains any private seed', T, async () => {
  assert.ok(recordedOutputs.length >= 20, `expected tool outputs recorded (got ${recordedOutputs.length})`);
  const all = recordedOutputs.join('\n');
  for (const who of ALL_PEERS) {
    for (const secret of secretsOf(who)) {
      assert.ok(!all.includes(secret), `tool output leaked a private seed of ${idText(who.id)}`);
    }
  }
});
