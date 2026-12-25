// Tests of the setting of each friend: whether the jobs it sends ask the user
// first or start at once (core/friends.js friendJobs and setJobs, the columns
// jobs and jobs_since of the table friends in core/store.js, and what
// removeFriend, a removal by version 0.5.2, a new friendship and connectFriend
// do to it).
// Written from the requirement, not from the code: spec identity-and-friends
// "Each friend's jobs ask first or start at once" (scenarios "A new friend",
// "Removed and added again", "Removed by an older version", "Another identity
// at the same address"; "Each change SHALL be recorded with its time"; "It
// belongs to the friend's identity and not to its address"), design.md of the
// change hand-over-jobs-with-trust-per-friend, decisions 2 and 15, and
// "Old and new programs side by side".
// The tools' action `jobs` is in friend-jobs-tool.test.js; connect and the
// tool servers in friends-connect-action.test.js and
// test/plugins/friends-connect-servers.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as friendsModule from '../../core/friends.js';
import { openStore } from '../../core/store.js';
import { cardKeys } from '../../core/directory.js';
import { A, B, B2, C, DAY, HOUR, MINUTE, NOW, ADDRESS, setup, codeRaw, selfOf, mid, req } from './helpers/messages.js';
import { befriendOn, addOn, peer, putCard, keptHelloOn } from './helpers/peers.js';
import { scratch } from './helpers/procs.js';
import { SCHEMA_0_3_0 } from './helpers/schema-0.3.0.js';

const { idText, removeFriend, addFriend, receiveHello, connectFriend } = friendsModule;

// The new exports, looked up when a test runs, so that each test says what is missing.
function need(name) {
  const fn = friendsModule[name];
  assert.equal(typeof fn, 'function', `core/friends.js must export ${name}`);
  return fn;
}
const friendJobs = (store, id) => need('friendJobs')(store, id);
const setJobs = (store, args) => need('setJobs')(store, args);

const ASK = { jobs: 'ask', since: null };
const atOnce = (since) => ({ jobs: 'at-once', since });
// The API and the audit name a friend by its id as 32 lowercase hex characters;
// the table friends keys it by idText (base32).
const idOf = (who) => Buffer.from(who.id).toString('hex');
const keyOf = (who) => idText(who.id);

const jobsRows = (store) =>
  store.db
    .prepare(`SELECT time, direction, kind, from_id, outcome FROM audit WHERE kind = 'jobs' ORDER BY seq`)
    .all()
    .map((r) => ({ ...r }));
const columnsOf = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
const rowOf = (store, who) => {
  const row = store.db.prepare('SELECT * FROM friends WHERE id = ?').get(keyOf(who));
  return row ? { ...row } : null;
};

// A removal as the published 0.5.2 does it: it does not know the two columns
// and leaves them as they are (core/friends.js removeFriend of 0.5.2, its
// statement on friends; spec "Removed by an older version").
function removeAs052(db, who, now) {
  db.prepare(
    `UPDATE friends SET state = 'removed', owner_added_at = NULL, outstanding_request = NULL,
       pinned_keys = NULL, previous_keys = NULL, address = NULL, removed_at = ? WHERE id = ?`,
  ).run(now, keyOf(who));
}

// The owner adds `who` again and its new hello arrives, at `now` (after any removal).
function befriendAgain(store, who, now, n = 0x71) {
  addFriend(store, { self: selfOf(A), peer: { id: who.id, code: codeRaw(who) }, now });
  const out = receiveHello(store, {
    self: selfOf(A),
    message: {
      kind: 'hello',
      from: who.id,
      to: A.id,
      id: mid(n),
      created: now,
      expires: now + DAY,
      payload: { request: req(n & 0x0f), senderCode: codeRaw(who), receiverCode: codeRaw(A) },
    },
    now,
  });
  assert.equal(out.outcome, 'friend', 'set-up: friends again');
}

// What connect reads of a peer from its own files.
const peerOf = (who, address = ADDRESS.get(who)) => () => ({ id: who.id, keys: cardKeys(who), address });

// ============================================================ the columns

test('the table friends has the columns jobs and jobs_since; a new friend has neither set and is ask', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  const cols = columnsOf(store.db, 'friends');
  assert.ok(cols.includes('jobs'), `friends has jobs: ${cols}`);
  assert.ok(cols.includes('jobs_since'), `friends has jobs_since: ${cols}`);
  befriendOn(store, A, B);
  const row = rowOf(store, B);
  assert.equal(row.state, 'friend');
  assert.equal(row.jobs ?? null, null, 'NULL means ask');
  assert.equal(row.jobs_since ?? null, null);
  assert.deepEqual(friendJobs(store, idOf(B)), ASK);
});

test('a store made by an older version gets the two columns when it is opened, keeps its friend, and that friend is ask', (t) => {
  const s = scratch(t, 'jobs-old-');
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec('PRAGMA journal_mode = WAL');
  old.exec(SCHEMA_0_3_0);
  old.prepare(`INSERT INTO friends (id, code, address, state, owner_added_at) VALUES (?, 'CODE-B', 'owner/mac-b/codex', 'friend', 5)`).run(keyOf(B));
  old.close();

  const store = openStore(file, { now: () => NOW });
  s.onCleanup(() => store.close());
  const cols = columnsOf(store.db, 'friends');
  assert.ok(cols.includes('jobs') && cols.includes('jobs_since'), `the columns are added: ${cols}`);
  assert.equal(rowOf(store, B).code, 'CODE-B', 'the friend is kept');
  assert.deepEqual(friendJobs(store, idOf(B)), ASK);
  assert.deepEqual(setJobs(store, { id: idOf(B), start: 'at-once', now: NOW }), { outcome: 'changed' });
  assert.deepEqual(friendJobs(store, idOf(B)), atOnce(NOW));
});

test('an older program can still work on a store of this version: it inserts, removes and reads friends without naming the columns', (t) => {
  const { store, file } = setup(t, { prefix: 'jobs-compat-', acquire: false });
  befriendOn(store, A, B);
  assert.deepEqual(setJobs(store, { id: idOf(B), start: 'at-once', now: NOW }), { outcome: 'changed' });

  // A second connection, as a mailroom or tool server of 0.5.2 beside this one.
  const old = new DatabaseSync(file, { timeout: 5000 });
  try {
    old.prepare(
      `INSERT INTO friends (id, code, pinned_keys, address, state, owner_added_at) VALUES (?, 'CODE-C', NULL, 'owner/mac-c/orca', 'friend', ?)
       ON CONFLICT (id) DO UPDATE SET code = excluded.code, state = 'friend'`,
    ).run(keyOf(C), NOW);
    old.prepare(`INSERT INTO friends (id, state, removed_at) VALUES (?, 'removed', ?)`).run(idText(Buffer.alloc(16, 0x5d)), NOW);
    removeAs052(old, B, NOW + MINUTE);
    const rows = old.prepare('SELECT id, code, state, removed_at FROM friends ORDER BY id').all();
    assert.equal(rows.length, 3);
  } finally {
    old.close();
  }
  assert.deepEqual(friendJobs(store, idOf(C)), ASK, 'a friend that an older program made is ask');
  assert.deepEqual(friendJobs(store, idOf(B)), ASK, 'a removal by the older program ends at-once');
});

// ============================================================ friendJobs and setJobs

test('friendJobs is ask for an id with no row, an added peer, a removed friend and a kept hello', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  const D = peer(0x31, 'owner/mac-d/codex');
  const E = peer(0x35, 'owner/mac-e/codex');
  addOn(store, A, C); // added, not a friend
  befriendOn(store, A, D);
  removeFriend(store, { peerId: D.id, now: NOW });
  keptHelloOn(store, A, E); // E added this side; the owner has not added E
  for (const who of [B, C, D, E]) assert.deepEqual(friendJobs(store, idOf(who)), ASK, idOf(who));
});

test('setJobs refuses whoever is not a friend: no row, added, removed; nothing is written and no audit row', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  const D = peer(0x32, 'owner/mac-d/codex');
  addOn(store, A, C);
  befriendOn(store, A, D);
  removeFriend(store, { peerId: D.id, now: NOW - MINUTE });
  const before = store.db.prepare('SELECT * FROM friends ORDER BY id').all().map((r) => ({ ...r }));
  for (const who of [B, C, D]) {
    for (const start of ['at-once', 'ask']) {
      assert.deepEqual(setJobs(store, { id: idOf(who), start, now: NOW }), { outcome: 'not-a-friend' }, `${idOf(who)} ${start}`);
    }
  }
  assert.deepEqual(store.db.prepare('SELECT * FROM friends ORDER BY id').all().map((r) => ({ ...r })), before);
  assert.equal(rowOf(store, B), null, 'no row is made');
  assert.deepEqual(jobsRows(store), []);
});

test('set at once, the same again, set back, ask again: changed, unchanged, changed, unchanged; one audit row for each change', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false, storeNow: () => NOW });
  befriendOn(store, A, B);
  const id = idOf(B);

  assert.deepEqual(setJobs(store, { id, start: 'at-once', now: NOW }), { outcome: 'changed' });
  assert.deepEqual(friendJobs(store, id), atOnce(NOW));
  assert.equal(rowOf(store, B).jobs, 'at-once');
  assert.equal(rowOf(store, B).jobs_since, NOW);

  assert.deepEqual(setJobs(store, { id, start: 'at-once', now: NOW + HOUR }), { outcome: 'unchanged' });
  assert.deepEqual(friendJobs(store, id), atOnce(NOW), 'the time since which it holds stays');

  assert.deepEqual(setJobs(store, { id, start: 'ask', now: NOW + 2 * HOUR }), { outcome: 'changed' });
  assert.deepEqual(friendJobs(store, id), ASK);
  assert.equal(rowOf(store, B).jobs, 'ask');
  assert.equal(rowOf(store, B).jobs_since, NOW + 2 * HOUR);

  assert.deepEqual(setJobs(store, { id, start: 'ask', now: NOW + 3 * HOUR }), { outcome: 'unchanged' });

  const rows = jobsRows(store);
  assert.deepEqual(rows.map(({ direction, kind, from_id: from, outcome }) => ({ direction, kind, from, outcome })), [
    { direction: 'in', kind: 'jobs', from: id, outcome: 'at-once' },
    { direction: 'in', kind: 'jobs', from: id, outcome: 'ask' },
  ]);
  assert.match(rows[0].from_id, /^[0-9a-f]{32}$/);
  for (const row of rows) assert.equal(typeof row.time, 'number', 'each change is recorded with its time');
});

test('a new friend set to ask, which holds already, is unchanged and writes no audit row', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  befriendOn(store, A, B);
  assert.deepEqual(setJobs(store, { id: idOf(B), start: 'ask', now: NOW }), { outcome: 'unchanged' });
  assert.deepEqual(jobsRows(store), []);
  assert.deepEqual(friendJobs(store, idOf(B)), ASK);
});

test('the setting is kept per friend: B at once leaves C ask', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  befriendOn(store, A, B);
  befriendOn(store, A, C);
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW });
  assert.deepEqual(friendJobs(store, idOf(B)), atOnce(NOW));
  assert.deepEqual(friendJobs(store, idOf(C)), ASK);
});

// ============================================================ removed, and added again

test('removeFriend of an at-once friend clears jobs and jobs_since on its row, and they stay NULL after a new add until set again', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  befriendOn(store, A, B);
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW });
  assert.equal(rowOf(store, B).jobs, 'at-once', 'set-up: at-once');
  removeFriend(store, { peerId: B.id, now: NOW + MINUTE });
  let row = rowOf(store, B);
  assert.equal(row.state, 'removed');
  assert.equal(row.jobs, null, 'the removal ends the setting in the row itself');
  assert.equal(row.jobs_since, null);
  befriendAgain(store, B, NOW + 2 * MINUTE);
  row = rowOf(store, B);
  assert.equal(row.state, 'friend', 'set-up: friends again');
  assert.equal(row.jobs, null, 'still NULL after the new add');
  assert.equal(row.jobs_since, null);
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW + 3 * MINUTE });
  assert.equal(rowOf(store, B).jobs, 'at-once', 'set again');
  assert.equal(rowOf(store, B).jobs_since, NOW + 3 * MINUTE);
});

test('Removed and added again: removeFriend ends at-once, and the friend added again by its hello is ask', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  befriendOn(store, A, B);
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW });
  removeFriend(store, { peerId: B.id, now: NOW + MINUTE });
  assert.deepEqual(friendJobs(store, idOf(B)), ASK, 'removed');
  befriendAgain(store, B, NOW + 2 * MINUTE);
  assert.equal(rowOf(store, B).state, 'friend', 'set-up: friends again');
  assert.deepEqual(friendJobs(store, idOf(B)), ASK, 'added again');
  // It can be set again, and then holds.
  assert.deepEqual(setJobs(store, { id: idOf(B), start: 'at-once', now: NOW + 3 * MINUTE }), { outcome: 'changed' });
  assert.deepEqual(friendJobs(store, idOf(B)), atOnce(NOW + 3 * MINUTE));
});

test('Removed by an older version: a removal by 0.5.2 ends at-once, also before a new add, and the friend added again is ask', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  befriendOn(store, A, B);
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW });
  removeAs052(store.db, B, NOW + MINUTE);
  const row = rowOf(store, B);
  assert.equal(row.jobs, 'at-once', 'set-up: 0.5.2 left the column as it was');
  assert.deepEqual(friendJobs(store, idOf(B)), ASK, 'removed');
  befriendAgain(store, B, NOW + 2 * MINUTE);
  assert.deepEqual(friendJobs(store, idOf(B)), ASK, 'added again');
});

test('a setting from before the last removal counts as ask, also when the row says friend and at-once', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  befriendOn(store, A, B);
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW });
  // As if an older program had removed B later and then made it a friend again.
  store.db.prepare(`UPDATE friends SET removed_at = ? WHERE id = ?`).run(NOW + MINUTE, keyOf(B));
  assert.equal(rowOf(store, B).state, 'friend');
  assert.deepEqual(friendJobs(store, idOf(B)), ASK);
  store.db.prepare(`UPDATE friends SET removed_at = ? WHERE id = ?`).run(NOW, keyOf(B));
  assert.deepEqual(friendJobs(store, idOf(B)), ASK, 'set at the same time as the removal is not later than it');
  store.db.prepare(`UPDATE friends SET removed_at = ? WHERE id = ?`).run(NOW - 1, keyOf(B));
  assert.deepEqual(friendJobs(store, idOf(B)), atOnce(NOW), 'set after the removal');
});

test('a clock set back after a removal: a later at-once still counts, from one millisecond after the removal', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  const removedAt = NOW + 2 * HOUR; // the clock was ahead then
  befriendOn(store, A, B);
  removeFriend(store, { peerId: B.id, now: removedAt });
  befriendAgain(store, B, removedAt + MINUTE);
  assert.deepEqual(setJobs(store, { id: idOf(B), start: 'at-once', now: NOW }), { outcome: 'changed' }, 'now is before removed_at');
  assert.deepEqual(friendJobs(store, idOf(B)), atOnce(removedAt + 1));
  assert.equal(rowOf(store, B).jobs_since, removedAt + 1);
});

test('a friendship recorded anew is ask, even when a set-back clock made the old setting later than the removal by 0.5.2', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  befriendOn(store, A, B);
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW + HOUR });
  removeAs052(store.db, B, NOW); // the clock of 0.5.2 was behind
  befriendAgain(store, B, NOW + 2 * HOUR);
  assert.deepEqual(friendJobs(store, idOf(B)), ASK);
});

test('Another identity at the same address: after the at-once friend is removed, the new friend there is ask', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  const SAME = 'owner/mac-s/codex';
  const OLD = peer(0x33, SAME);
  const NEW = peer(0x34, SAME);
  befriendOn(store, A, OLD);
  setJobs(store, { id: idOf(OLD), start: 'at-once', now: NOW });
  removeFriend(store, { peerId: OLD.id, now: NOW + MINUTE });
  befriendOn(store, A, NEW, { now: NOW + 2 * MINUTE });
  assert.deepEqual(friendJobs(store, idOf(NEW)), ASK);
  assert.deepEqual(friendJobs(store, idOf(OLD)), ASK);
});

// ============================================================ connectFriend

test('connectFriend makes a new friend that is ask', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  const out = connectFriend(store, { peer: peerOf(B), now: NOW });
  assert.equal(out.outcome, 'connected');
  assert.deepEqual(friendJobs(store, idOf(B)), ASK);
});

test('connectFriend leaves an at-once friend at once when it updates its address and its keys; the time stays', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  assert.equal(connectFriend(store, { peer: peerOf(B), now: NOW }).outcome, 'connected');
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW + MINUTE });

  const moved = connectFriend(store, { peer: peerOf(B, 'owner/mac-new/codex'), now: NOW + 2 * MINUTE });
  assert.equal(moved.outcome, 'updated', 'set-up: a new address');
  assert.deepEqual(friendJobs(store, idOf(B)), atOnce(NOW + MINUTE), 'it belongs to the identity, not to its address');

  const rekeyed = connectFriend(store, { peer: () => ({ id: B.id, keys: cardKeys(B2), address: 'owner/mac-new/codex' }), now: NOW + 3 * MINUTE });
  assert.equal(rekeyed.outcome, 'updated', 'set-up: new keys');
  assert.deepEqual(friendJobs(store, idOf(B)), atOnce(NOW + MINUTE), 'new keys keep the setting');
  assert.deepEqual(jobsRows(store).map((r) => r.outcome), ['at-once'], 'connect writes no audit row of its own');
});

test('connectFriend on a peer that the owner removed and added again makes it a friend that is ask', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  befriendOn(store, A, B);
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW });
  removeFriend(store, { peerId: B.id, now: NOW + MINUTE });
  addFriend(store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW + 2 * MINUTE });
  assert.equal(rowOf(store, B).state, 'added', 'set-up: added again');
  const out = connectFriend(store, { peer: peerOf(B), now: NOW + 3 * MINUTE });
  assert.equal(out.outcome, 'connected');
  assert.deepEqual(friendJobs(store, idOf(B)), ASK);
});

test('connectFriend on a peer removed by 0.5.2 and added again makes it a friend that is ask', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  putCard(store, B);
  assert.equal(connectFriend(store, { peer: peerOf(B), now: NOW }).outcome, 'connected');
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW + MINUTE });
  removeAs052(store.db, B, NOW + 2 * MINUTE);
  addFriend(store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW + 3 * MINUTE });
  assert.equal(connectFriend(store, { peer: peerOf(B), now: NOW + 4 * MINUTE }).outcome, 'connected');
  assert.deepEqual(friendJobs(store, idOf(B)), ASK);
});

test('connectFriend records a friendship anew as ask and clears jobs and jobs_since, also when a set-back clock made the old setting later than the removal by 0.5.2', (t) => {
  const { store } = setup(t, { prefix: 'jobs-', acquire: false });
  assert.equal(connectFriend(store, { peer: peerOf(B), now: NOW }).outcome, 'connected');
  setJobs(store, { id: idOf(B), start: 'at-once', now: NOW + HOUR });
  removeAs052(store.db, B, NOW + MINUTE); // the clock of 0.5.2 was behind: removed_at is earlier than jobs_since
  addFriend(store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW + 2 * HOUR });
  const before = rowOf(store, B);
  assert.equal(before.state, 'added', 'set-up: added again, not a friend');
  assert.equal(before.jobs, 'at-once', 'set-up: 0.5.2 left the setting in the row');
  assert.ok(before.jobs_since > before.removed_at, 'set-up: the setting is later than removed_at');

  assert.equal(connectFriend(store, { peer: peerOf(B), now: NOW + 3 * HOUR }).outcome, 'connected');
  const row = rowOf(store, B);
  assert.equal(row.state, 'friend');
  assert.deepEqual(friendJobs(store, idOf(B)), ASK);
  assert.equal(row.jobs, null, 'the new friendship clears the old setting');
  assert.equal(row.jobs_since, null);
});
