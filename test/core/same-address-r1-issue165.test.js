// Independent tests of two friends at the same address: one transaction or
// snapshot per lookup, friends with missing usable keys, recovery when the
// acceptance comes before the card, and legacy friend rows.
// Spec: openspec/specs/identity-and-friends/spec.md "Two friends at the same address"
//
// Tests observable behavior through the public interface with no product-code
// test hooks. Uses scratch stores under <repo>/.tmp and second SQLite
// connections on the same file to test atomic transaction isolation.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../../core/tools.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { addFriend, isFriend } from '../../core/friends.js';
import { getCard } from '../../core/directory.js';
import { setChat } from '../../core/chats.js';
import * as receive from '../../core/receive.js';
import {
  A, T0, NOW, MINUTE, HOUR, DAY, HEX32, mid,
  ACCOUNT_A, certs, hex, identity, codeRaw, selfOf,
  makeMessage, setup, otherConnection, fakePubSub,
} from './helpers/messages.js';
import {
  ACCOUNT, idText, peer, codeOf, putCard, befriendOn, addOn,
  notices as noticeRows, fakeHolder, secretsOf,
} from './helpers/peers.js';

const ADDRESS_A = 'owner/mac-a/claude-code';
const T = { timeout: 30_000 };
const C1 = '0b7f9a52-6c1e-4d0b-8f3e-000000001661';

const SAME_ADDR = 'sam/macbook/codex';
const RENAMED_ADDR = 'sam/macbook-2/codex';

// Distinct identities (stepped by 4 so seed bytes never overlap).
const P1 = peer(0x10, SAME_ADDR, 'r1p1-msg@my-gcp-project.iam.gserviceaccount.com');
const P2 = peer(0x14, SAME_ADDR, 'r1p2-msg@my-gcp-project.iam.gserviceaccount.com');
const P3 = peer(0x18, SAME_ADDR, 'r1p3-msg@my-gcp-project.iam.gserviceaccount.com');
const P_LEGACY = peer(0x1c, SAME_ADDR, 'r1leg-msg@my-gcp-project.iam.gserviceaccount.com');
// Same identity id as P2, different keys/code (to simulate missing usable keys).
const P2_ROT = { ...identity(0x34), id: P2.id };

const ALL_PEERS = [A, P1, P2, P3, P_LEGACY, P2_ROT];
const BY_CODE = new Map(ALL_PEERS.map((w) => [codeOf(w), w]));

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

function home(t, { acquire = false, clock = () => NOW, onKick, ...over } = {}) {
  const ctx = setup(t, { prefix: 'issue165-r1-', acquire, storeNow: clock });
  const kicks = [];
  const raw = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    submitTimeoutMs: 3000,
    pollMs: 10,
    kick: (id) => {
      kicks.push({ id, inTx: ctx.store.db.isTransaction });
      onKick?.(id);
    },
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

// Wraps db.prepare on a store instance without modifying any product code,
// invoking `onQuery({ sql, method, inTx, result })` after each statement method.
function spyPrepare(db, onQuery) {
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    for (const method of ['all', 'get', 'run']) {
      const orig = stmt[method].bind(stmt);
      stmt[method] = (...args) => {
        const inTxBefore = db.isTransaction;
        const result = orig(...args);
        onQuery({ sql, method, inTx: inTxBefore, inTxAfter: db.isTransaction, args, result });
        return result;
      };
    }
    return stmt;
  };
  return () => {
    db.prepare = origPrepare;
  };
}

function assertMarkedDuplicate(listOut, code, { address, state, account }) {
  const entry = listOut.friends.find((f) => f.code === code);
  assert.ok(entry, `expected entry for ${code} in friends list`);
  assert.equal(entry.address, address);
  assert.equal(entry.state, state);
  if (account !== undefined) assert.equal(entry.account, account);
  assert.equal(entry.duplicateAddress, true, `expected duplicateAddress: true on ${code}`);
  assert.ok(listOut.text.split('\n').includes(listLine(entry)), `expected duplicate line in text:\n${listOut.text}`);
}

function assertNotDuplicate(listOut, code, { address, state, account }) {
  const entry = listOut.friends.find((f) => f.code === code);
  assert.ok(entry, `expected entry for ${code} in friends list`);
  assert.equal(entry.address, address);
  assert.equal(entry.state, state);
  if (account !== undefined) assert.equal(entry.account, account);
  assert.equal(Object.hasOwn(entry, 'duplicateAddress'), false, `expected no duplicateAddress on ${code}`);
  const line = listOut.text.split('\n').find((l) => l.includes(code));
  assert.ok(line, `expected line for ${code}`);
  assert.equal(line, listLine(entry));
  assert.ok(!line.includes('same address as another friend'), `unexpected duplicate suffix on ${code}: ${line}`);
}

function makeUnusableKeyFriend(store, who, { address = SAME_ADDR, rotated = P2_ROT } = {}) {
  befriendOn(store, A, who);
  store.db.prepare('UPDATE friends SET pinned_keys = NULL WHERE id = ?').run(idText(who.id));
  // Newer card for who.id under a different code replaces the matching card in `cards`,
  // so pinnedKeys(store, who.id) returns null while pinnedAddress still returns `address`.
  putCard(store, rotated, { address, account: ACCOUNT.get(who), now: T0 - HOUR });
}

// ============================================================
// Atomic fresh send lookup + enqueue in one transaction
// ============================================================

test('fresh send runs recipient lookup inside an immediate transaction, preventing a 2 -> 3 -> 2 interleave from a second SQLite connection', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  befriendOn(ctx.store, A, P2);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  // Second SQLite connection with busy_timeout = 0 so a write lock held by send's
  // BEGIN IMMEDIATE transaction blocks it immediately with SQLITE_BUSY instead of waiting.
  const other = otherConnection(ctx.s, ctx.file);
  other.db.exec('PRAGMA busy_timeout = 0');

  let firstFriendsReadInTx = null;
  let interleaveAttempted = false;
  let interleaveBlockedByLock = false;
  let interleaveCommitted = false;

  const unspy = spyPrepare(ctx.store.db, ({ sql, method, inTx }) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    if (!interleaveAttempted && /^SELECT\b/i.test(norm) && /\bFROM\s+friends\b/i.test(norm) && (method === 'all' || method === 'get')) {
      interleaveAttempted = true;
      firstFriendsReadInTx = inTx;
      // Attempt the 2 -> 3 -> 2 race: move P2 off SAME_ADDR while adding P3 at SAME_ADDR.
      // At every real point in time there are 2 friends at SAME_ADDR ({P1, P2} before, {P1, P3} after).
      try {
        other.db.exec('BEGIN IMMEDIATE');
        try {
          other.db.prepare('UPDATE friends SET address = ? WHERE id = ?').run(RENAMED_ADDR, idText(P2.id));
          befriendOn(other, A, P3, { keepRows: true });
          other.db.exec('COMMIT');
          interleaveCommitted = true;
        } catch (err) {
          if (other.db.isTransaction) other.db.exec('ROLLBACK');
          throw err;
        }
      } catch (err) {
        if (/locked|busy/i.test(String(err?.message ?? err))) {
          interleaveBlockedByLock = true;
        } else {
          throw err;
        }
      }
    }
  });

  let out;
  try {
    out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'must not slip through race' }, { chat: C1 });
  } finally {
    unspy();
  }

  assert.equal(interleaveAttempted, true, 'spy intercepted the friends SELECT during send');
  assert.equal(firstFriendsReadInTx, true, 'recipient lookup must run inside an active SQLite transaction');
  assert.equal(interleaveBlockedByLock, true, 'second connection write must be blocked by BEGIN IMMEDIATE lock');
  assert.equal(interleaveCommitted, false, 'second connection must not commit mid-lookup');
  assertDupRefusal(out, SAME_ADDR, `send must refuse instead of publishing (${out.text})`);
  assert.equal(noticeRows(ctx.store).length, 0, 'refusal inside transaction queues nothing');
  assert.equal(ctx.kicks.length, 0, 'refusal kicks nothing');
});

test('fresh send runs recipient lookup and outbox INSERT in the same single transaction, and calls kick only after commit', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const other = otherConnection(ctx.s, ctx.file);
  other.db.exec('PRAGMA busy_timeout = 0');

  const events = [];
  const origExec = ctx.store.db.exec.bind(ctx.store.db);
  ctx.store.db.exec = (sql) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(norm)) events.push({ kind: 'exec', sql: norm });
    return origExec(sql);
  };

  let lockHeldAtFriendsRead = false;
  let lockHeldAtOutboxInsert = false;
  const unspy = spyPrepare(ctx.store.db, ({ sql, inTx }) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT\b/i.test(norm) && /\bFROM\s+friends\b/i.test(norm)) {
      events.push({ kind: 'friends-select', inTx });
      try {
        other.db.exec('BEGIN IMMEDIATE');
        other.db.exec('ROLLBACK');
      } catch (err) {
        if (/locked|busy/i.test(String(err?.message ?? err))) lockHeldAtFriendsRead = true;
      }
    }
    if (/^INSERT\s+INTO\s+outbox\b/i.test(norm)) {
      events.push({ kind: 'outbox-insert', inTx });
      try {
        other.db.exec('BEGIN IMMEDIATE');
        other.db.exec('ROLLBACK');
      } catch (err) {
        if (/locked|busy/i.test(String(err?.message ?? err))) lockHeldAtOutboxInsert = true;
      }
    }
  });

  let out;
  try {
    out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'atomic send' }, { chat: C1 });
  } finally {
    unspy();
    ctx.store.db.exec = origExec;
  }

  assert.equal(out.status, 'published', out.text);
  assert.match(out.messageId, HEX32);

  const friendsIdx = events.findIndex((e) => e.kind === 'friends-select');
  const insertIdx = events.findIndex((e) => e.kind === 'outbox-insert');
  assert.ok(friendsIdx >= 0, 'observed friends SELECT');
  assert.ok(insertIdx > friendsIdx, 'observed outbox INSERT after friends SELECT');
  assert.equal(events[friendsIdx].inTx, true, 'friends SELECT ran inside a transaction');
  assert.equal(events[insertIdx].inTx, true, 'outbox INSERT ran inside a transaction');
  assert.equal(lockHeldAtFriendsRead, true, 'write lock held during friends SELECT');
  assert.equal(lockHeldAtOutboxInsert, true, 'write lock held during outbox INSERT');

  const between = events.slice(friendsIdx + 1, insertIdx).filter((e) => e.kind === 'exec' && /^COMMIT\b/i.test(e.sql));
  assert.deepEqual(between, [], 'no COMMIT between recipient lookup and outbox INSERT (must be ONE transaction)');

  assert.ok(ctx.kicks.length >= 1, 'kick was called');
  assert.equal(ctx.kicks[0].inTx, false, 'kick must run AFTER the transaction commits');
});

// ============================================================
// Missing usable keys must not hide a confirmed friend
// ============================================================

test('confirmed friend with missing usable keys still collides with another confirmed friend at same address; friends list marks both and send refuses', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  makeUnusableKeyFriend(ctx.store, P2);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 2);
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P2), { address: SAME_ADDR, state: 'friend', account: null });

  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'must refuse, not publish to P1' }, { chat: C1 });
  assertDupRefusal(out, SAME_ADDR, out.text);
  assert.equal(noticeRows(ctx.store).length, 0);
  assert.equal(ctx.kicks.length, 0);
});

test('sole confirmed friend with missing usable keys plus an added peer at same address answers not friends yet and never falls through to added waiting text', T, async (t) => {
  const ctx = home(t);
  makeUnusableKeyFriend(ctx.store, P2);
  putCard(ctx.store, P3);
  addOn(ctx.store, A, P3);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'must not fall through to P3' }, { chat: C1 });
  assert.equal(out.status, 'not-sent');
  assert.equal(out.messageId, null);
  assert.equal(out.reason, 'not friends yet');
  assert.equal(out.text, 'not sent: not friends yet');
  assert.equal(noticeRows(ctx.store).length, 0);
  assert.equal(ctx.kicks.length, 0);
});

// ============================================================
// Single-snapshot friends list reusing pending-add card
// ============================================================

test('friends list reads friends, pending adds and cards in one snapshot and reuses each pending-add card, preventing a torn list when a card arrives concurrently', T, async (t) => {
  const ctx = home(t, { submitTimeoutMs: 150 });
  befriendOn(ctx.store, A, P1);
  // Queue a pending add for P2 with NO card stored yet.
  const waiting = await ctx.tools.friends({ action: 'add', code: codeOf(P2) });
  assert.equal(waiting.status, 'waiting-for-card');

  const other = otherConnection(ctx.s, ctx.file);
  other.db.exec('PRAGMA busy_timeout = 0');

  const selectTxStates = [];
  let sawOutboxSelect = false;
  let cardsQueriesForP2 = 0;
  let interleaveAttempted = false;
  let interleaveBlockedByLock = false;
  let interleaveCommitted = false;

  const unspy = spyPrepare(ctx.store.db, ({ sql, inTx, args }) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT\b/i.test(norm)) {
      selectTxStates.push({ sql: norm, inTx });
      if (/\bFROM\s+outbox\b/i.test(norm)) sawOutboxSelect = true;
    }
    // getCard(store, { code }) scans `cards` with no WHERE clause / args (unlike getCard({ id })).
    if (sawOutboxSelect && /^SELECT\b/i.test(norm) && /\bFROM\s+cards\b/i.test(norm) && !/\bWHERE\b/i.test(norm) && args.length === 0) {
      cardsQueriesForP2 += 1;
      if (!interleaveAttempted) {
        interleaveAttempted = true;
        // Try to store P2's card at SAME_ADDR from a second connection right after the first cards read.
        try {
          putCard(other, P2);
          interleaveCommitted = true;
        } catch (err) {
          if (/locked|busy/i.test(String(err?.message ?? err))) {
            interleaveBlockedByLock = true;
          } else {
            throw err;
          }
        }
      }
    }
  });

  let listed;
  try {
    listed = await ctx.tools.friends({ action: 'list' });
  } finally {
    unspy();
  }

  assert.ok(selectTxStates.length >= 3, `expected reads on friends/outbox/cards (got ${selectTxStates.length})`);
  for (const s of selectTxStates) {
    assert.equal(s.inTx, true, `every SELECT in friends list must run inside one transaction (${s.sql})`);
  }
  assert.equal(interleaveAttempted, true, 'spy intercepted the pending-add card lookup');
  assert.equal(interleaveBlockedByLock, true, 'second connection card insert must be blocked while list snapshot runs');
  assert.equal(interleaveCommitted, false, 'second connection must not commit mid-list');
  assert.equal(cardsQueriesForP2, 1, 'pending-add card should be read once and reused for both counting and display');

  // Consistency invariant: never show SAME_ADDR twice without marking both entries.
  const atSame = listed.friends.filter((f) => f.address === SAME_ADDR);
  if (atSame.length >= 2) {
    for (const f of atSame) assert.equal(f.duplicateAddress, true);
  }
  // Because the snapshot preceded P2's card arrival, P1 is at SAME_ADDR and P2 is at null.
  assertNotDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertNotDuplicate(listed, codeOf(P2), { address: null, state: 'waiting-for-card', account: null });
});

// ============================================================
// Acceptance-before-card recovery flow (matches updated refusal advice)
// ============================================================

test('when acceptance arrives before renamed card, collision persists and refusal tells owner to wait a minute and repeat; repeating after card arrives resolves it', T, async (t) => {
  let now = NOW;
  const ctx = home(t, { acquire: true, clock: () => now });
  befriendOn(ctx.store, A, P1);
  befriendOn(ctx.store, A, P2);
  holdChat(ctx.store, C1, 'kq-a', 'home', now);

  // --- Attempt 1: owner removes and re-adds P2, and P2's accept arrives BEFORE P2's renamed card reaches A ---
  assert.equal((await ctx.tools.friends({ action: 'remove', code: codeOf(P2) })).status, 'removed');

  now += MINUTE;
  const add1 = addFriend(ctx.store, { self: selfOf(A), peer: { id: P2.id, code: codeRaw(P2) }, now });
  assert.equal(add1.outcome, 'added');
  const accept1 = makeMessage({
    kind: 'accept',
    from: P2,
    to: A,
    id: mid(0x81),
    created: now,
    expires: now + DAY,
    account: ACCOUNT.get(P2),
    payload: { request: Buffer.from(add1.request, 'hex'), senderCode: codeRaw(P2), receiverCode: codeRaw(A) },
  });
  const rx1 = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: `inbox-${idText(A.id)}`,
    identity: A,
    batch: [accept1.pulled],
    now,
    certs,
  });
  assert.equal(rx1.results[0].result, 'applied', JSON.stringify(rx1.results));
  assert.equal(isFriend(ctx.store, P2.id), true);

  // Now P2's renamed card arrives AFTER acceptance already re-pinned SAME_ADDR.
  now += MINUTE;
  putCard(ctx.store, P2, { address: RENAMED_ADDR, now });
  now += MINUTE;

  // Both friends still show SAME_ADDR marked duplicate; send to SAME_ADDR still refuses with the updated advice;
  // send to RENAMED_ADDR answers not friends yet.
  const stuckList = await ctx.tools.friends({ action: 'list' });
  assert.equal(stuckList.friends.length, 2);
  assertMarkedDuplicate(stuckList, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(stuckList, codeOf(P2), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P2) });

  const stuckSend = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'still stuck' }, { chat: C1 });
  assertDupRefusal(stuckSend, SAME_ADDR, 'still stuck');
  assert.equal(noticeRows(ctx.store).length, 0);

  const renamedNotYet = await ctx.tools.send({ to: `${RENAMED_ADDR}/kq`, body: 'not pinned yet' }, { chat: C1 });
  assert.equal(renamedNotYet.status, 'not-sent');
  assert.equal(renamedNotYet.reason, 'not friends yet');

  // --- Attempt 2: owner follows the advice (waits a minute and removes + re-adds P2 now that the renamed card is stored) ---
  assert.equal((await ctx.tools.friends({ action: 'remove', code: codeOf(P2) })).status, 'removed');

  now += MINUTE;
  const add2 = addFriend(ctx.store, { self: selfOf(A), peer: { id: P2.id, code: codeRaw(P2) }, now });
  assert.equal(add2.outcome, 'added');
  const accept2 = makeMessage({
    kind: 'accept',
    from: P2,
    to: A,
    id: mid(0x82),
    created: now,
    expires: now + DAY,
    account: ACCOUNT.get(P2),
    payload: { request: Buffer.from(add2.request, 'hex'), senderCode: codeRaw(P2), receiverCode: codeRaw(A) },
  });
  const rx2 = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: `inbox-${idText(A.id)}`,
    identity: A,
    batch: [accept2.pulled],
    now,
    certs,
  });
  assert.equal(rx2.results[0].result, 'applied', JSON.stringify(rx2.results));

  // Both marks clear and send publishes to both addresses.
  const clearList = await ctx.tools.friends({ action: 'list' });
  assert.equal(clearList.friends.length, 2);
  assertNotDuplicate(clearList, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertNotDuplicate(clearList, codeOf(P2), { address: RENAMED_ADDR, state: 'friend', account: ACCOUNT.get(P2) });

  ctx.lease.release();
  holder(ctx, { now: () => now });
  const toP1 = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'reaches P1' }, { chat: C1 });
  assert.equal(toP1.status, 'published', toP1.text);
  const toP2 = await ctx.tools.send({ to: `${RENAMED_ADDR}/kq`, body: 'reaches P2' }, { chat: C1 });
  assert.equal(toP2.status, 'published', toP2.text);

  const rows = noticeRows(ctx.store);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].payload.to, hex(P1.id));
  assert.equal(rows[1].payload.to, hex(P2.id));
});

// ============================================================
// Legacy unpinned friend row (address = NULL, pinned_keys = NULL) with expired matching card
// ============================================================

function makeLegacyUnpinnedFriend(store, who) {
  // Store a card at T0 - DAY that expires at T0 - DAY + HOUR (strictly expired by NOW = T0 + MINUTE).
  putCard(store, who, { now: T0 - DAY, lifetimeMs: HOUR });
  befriendOn(store, A, who, { card: false, now: T0 - DAY });
  store.db.prepare('UPDATE friends SET address = NULL, pinned_keys = NULL WHERE id = ?').run(idText(who.id));
}

test('legacy unpinned friend with expired matching card at same address as pinned friend marks both in friends list and refuses send', T, async (t) => {
  const ctx = home(t);
  befriendOn(ctx.store, A, P1);
  makeLegacyUnpinnedFriend(ctx.store, P_LEGACY);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 2);
  assertMarkedDuplicate(listed, codeOf(P1), { address: SAME_ADDR, state: 'friend', account: ACCOUNT.get(P1) });
  assertMarkedDuplicate(listed, codeOf(P_LEGACY), { address: SAME_ADDR, state: 'friend' });

  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'legacy collision' }, { chat: C1 });
  assertDupRefusal(out, SAME_ADDR, out.text);
  assert.equal(noticeRows(ctx.store).length, 0);
  assert.equal(ctx.kicks.length, 0);
});

test('legacy unpinned friend alone with expired matching card shows unmarked in friends list and send still publishes', T, async (t) => {
  const ctx = home(t);
  makeLegacyUnpinnedFriend(ctx.store, P_LEGACY);
  holdChat(ctx.store, C1, 'kq-a');
  holder(ctx);

  const listed = await ctx.tools.friends({ action: 'list' });
  assert.equal(listed.friends.length, 1);
  assertNotDuplicate(listed, codeOf(P_LEGACY), { address: SAME_ADDR, state: 'friend' });

  const out = await ctx.tools.send({ to: `${SAME_ADDR}/kq`, body: 'reaches legacy friend' }, { chat: C1 });
  assert.equal(out.status, 'published', out.text);
  assert.equal(noticeRows(ctx.store).length, 1);
  assert.equal(noticeRows(ctx.store)[0].payload.to, hex(P_LEGACY.id));
});

// ============================================================
// Secrets check across all tool outputs
// ============================================================

test('no tool output in this file leaks a private seed', T, async () => {
  assert.ok(recordedOutputs.length >= 10, `expected tool outputs recorded (got ${recordedOutputs.length})`);
  const all = recordedOutputs.join('\n');
  for (const who of ALL_PEERS) {
    for (const secret of secretsOf(who)) {
      assert.ok(!all.includes(secret), `tool output leaked a private seed of ${idText(who.id)}`);
    }
  }
});
