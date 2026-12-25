// What a store keeps of the jobs, whatever happens to the friend (2026-12-24):
// when a message was read, what a removal leaves, and what a store of version 0.5.2
// becomes. Until then a removal deleted the list of what was sent to that friend.
// Spec: openspec message-delivery "Both sides keep a record" and "The end of a job
//   travels back"; design of the change, section 6.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeFriend } from '../../core/friends.js';
import { listUnread, markRead } from '../../core/notices.js';
import { openStore } from '../../core/store.js';
import { A, B, C, NOW, MINUTE, HOUR, DAY, hex, ADDRESS } from './helpers/messages.js';
import { befriendOn, idText } from './helpers/peers.js';
import { scratch } from './helpers/procs.js';
import { removeAsOlderVersion } from './helpers/older-remove.js';
import { SCHEMA_0_5_2 } from './helpers/schema-0.5.2.js';
import { HALF_HOUR, KB_HOME, world, readOf, readRequests, sentRow, sentRows } from './helpers/read-report.js';
import { NEW_COLUMNS, NOTHING, arrives, cardSays, JOBS, endOf, endRows, messageRow, recordOf, settled, tables } from './helpers/ends.js';
import { split } from './helpers/answers.js';

const T = { timeout: 30_000 };
const REMOVED = NOW + 10 * MINUTE;
const LATER = NOW + HOUR;
const remove = (w, at = REMOVED) => assert.deepEqual(removeFriend(w.store, { peerId: B.id, now: at }), { outcome: 'removed' });
const addAgain = (w, at = REMOVED + MINUTE) => befriendOn(w.store, A, B, { now: at, card: false });
const messageRecord = (w, id) => recordOf(messageRow(w.store, id));
const sentRecord = (w, id) => recordOf(sentRow(w.store, id));
const unread = (w) => listUnread(w.store, { chat: KB_HOME, now: w.time.now }).map((n) => n.messageId);

// ------------------------------------------------------------ the time of reading

test('a notice, one for information, a report and an end keep the time of their first reading', T, async (t) => {
  const w = await world(t);
  const [job, quiet] = [await arrives(w), await arrives(w, { wake: false })];
  const { messageId: silent } = await w.send();
  const { messageId: finished } = await w.send();
  await w.run([{ at: NOW + MINUTE, give: [endOf(finished)] }, { at: NOW + 20 * MINUTE }, { at: NOW + HALF_HOUR + MINUTE }]);
  const ids = [job, quiet, `report-${silent}`, `end-${finished}`];
  assert.deepEqual(unread(w).sort(), [...ids].sort(), 'set-up');
  for (const id of ids) assert.equal(messageRow(w.store, id).read_at, null, 'unread: no time');
  w.time.now = LATER;
  assert.equal(markRead(w.store, ids, { now: LATER }), 4);
  assert.equal(markRead(w.store, ids, { now: LATER + MINUTE }), 0);
  w.time.now = LATER + 2 * MINUTE;
  await w.tools.inbox({ id: job }, { chat: KB_HOME });
  for (const id of ids) assert.deepEqual([messageRow(w.store, id).state, messageRow(w.store, id).read_at], ['read', LATER], id);
});

// ------------------------------------------------------------ the friend is removed

test('a removal marks the jobs that went to that friend and deletes none; those of another friend stay as they were', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  const { messageId: open } = await w.send();
  const { messageId: finished } = await w.send();
  const { messageId: other } = await w.send({ to: `${ADDRESS.get(C)}/ops` });
  await w.receive([readOf(finished, { created: NOW + MINUTE }), endOf(finished, { created: NOW + 2 * MINUTE })]);
  await settled(w);
  const before = Object.fromEntries(sentRows(w.store).map((row) => [row.message_id, row]));
  remove(w);
  const after = Object.fromEntries(sentRows(w.store).map((row) => [row.message_id, row]));
  assert.deepEqual(after, {
    [open]: { ...before[open], removed: REMOVED },
    [finished]: { ...before[finished], removed: REMOVED },
    [other]: { ...before[other], removed: null },
  });
  assert.deepEqual(sentRecord(w, finished), {
    ...NOTHING, state: 'read', read_at: NOW + MINUTE, start: 'waits', ended: 'done', ended_at: NOW + 2 * MINUTE, result: 'all done', removed: REMOVED,
  });
});

test('a removal keeps what came from that friend: what was unread is marked, never read, and shown to no chat', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  const seen = await arrives(w, { body: 'the first' });
  await w.tools.inbox({ id: seen }, { chat: KB_HOME });
  const { messageId: finished } = await w.send();
  await w.receive([endOf(finished)]);
  const [job, quiet, other] = [await arrives(w), await arrives(w, { wake: false }), await arrives(w, { from: C })];
  await settled(w);
  const before = tables(w.store).messages;
  remove(w);
  w.time.now = REMOVED + MINUTE;
  const never = { state: 'read', read_at: null, removed: REMOVED };
  for (const id of [job, quiet, `end-${finished}`]) {
    const { state, read_at, removed } = messageRecord(w, id);
    assert.deepEqual({ state, read_at, removed }, never, id);
  }
  assert.deepEqual([messageRecord(w, seen).read_at, messageRow(w.store, seen).body], [NOW, 'the first'], 'one that was read stays read');
  assert.deepEqual(unread(w), [other]);
  assert.equal(messageRecord(w, other).removed, null);
  const texts = (rows) => rows.map((row) => [row.message_id, row.body]);
  assert.deepEqual(texts(tables(w.store).messages), texts(before), 'no row and no text is gone');
  assert.deepEqual([readRequests(w.store).length, endRows(w.store).length], [1, 0], 'nobody is told that they were read');
});

for (const again of [false, true]) {
  test(`after the removal${again ? ' and a new add' : ''} an old job is never reported as unread and takes no read and no end`, T, async (t) => {
    const w = await world(t);
    const { messageId: id } = await w.send();
    remove(w);
    if (again) addAgain(w);
    const row = sentRow(w.store, id);
    assert.equal(row.removed, REMOVED);
    w.time.now = REMOVED + 5 * MINUTE;
    await w.receive([readOf(id, { created: REMOVED + 2 * MINUTE }), endOf(id, { created: REMOVED + 3 * MINUTE }), readOf(id, { created: NOW }), endOf(id, { created: NOW })]);
    const { seen } = await w.run([{ at: LATER }, { at: LATER + HOUR }, { at: LATER + 2 * HOUR }]);
    assert.deepEqual(seen, [0, 0, 0, 0]);
    assert.deepEqual(sentRow(w.store, id), row);
    assert.deepEqual(unread(w), []);
  });
}

test('a second removal leaves the time of the first one on what was there before it', T, async (t) => {
  const w = await world(t);
  const { messageId: first } = await w.send();
  const received = await arrives(w);
  remove(w);
  addAgain(w);
  w.time.now = REMOVED + 2 * MINUTE;
  const { messageId: second } = await w.send();
  remove(w, LATER);
  assert.deepEqual([sentRow(w.store, first).removed, sentRow(w.store, second).removed], [REMOVED, LATER]);
  assert.equal(messageRow(w.store, received).removed, REMOVED);
});

test('a retry of an old job after the removal and a new add sends nothing, promises no report and leaves the record', T, async (t) => {
  const w = await world(t);
  const { messageId: published } = await w.send();
  w.google.fail = () => Object.assign(new Error('HTTP 503'), { status: 503 });
  const { messageId: open } = await w.send({}, { status: 'unknown' });
  w.google.fail = null;
  remove(w);
  addAgain(w);
  w.time.now = REMOVED + 2 * MINUTE;
  const [tries, rows] = [w.google.messages.length, sentRows(w.store)];
  assert.deepEqual(rows.map((row) => row.removed), [REMOVED, REMOVED]);
  const one = await w.send({ retry: published });
  assert.match(one.text, /You are not told if nobody reads it/);
  const two = await w.send({ retry: open }, { status: 'unknown' });
  assert.match(two.text, /was removed as a friend/);
  assert.equal(w.google.messages.length, tries);
  assert.deepEqual(sentRows(w.store), rows);
});

// The clock of the friend's computer runs ahead (2026-12-24): what it wrote before the
// removal has a later time than the removal, and looks like something from after it.
const AHEAD = REMOVED + HOUR;
const showsNothing = async (w, ids) => {
  for (const now of [REMOVED + 2 * MINUTE, AHEAD + MINUTE]) {
    w.time.now = now;
    const unknown = await w.tools.inbox({ id: 'ff'.repeat(16) }, { chat: KB_HOME });
    assert.equal(unknown.status, 'refused', 'set-up');
    for (const id of ids) assert.deepEqual(await w.tools.inbox({ id }, { chat: KB_HOME }), unknown, `${id}, ${now - REMOVED} ms after the removal`);
  }
};

test('a notice of a clock that runs ahead, unread when the friend is removed, is not shown by its id after a new add', T, async (t) => {
  const w = await world(t);
  const id = await arrives(w, { created: AHEAD, expires: AHEAD + DAY, body: 'the secret plan' });
  remove(w);
  const { state, read_at, removed } = messageRecord(w, id);
  assert.deepEqual({ state, read_at, removed }, { state: 'read', read_at: null, removed: REMOVED }, 'set-up: marked');
  addAgain(w);
  await showsNothing(w, [id]);
  assert.deepEqual(unread(w), []);
});

test('an end of a clock that runs ahead, unread when the friend is removed, is not shown by the id of its job after a new add', T, async (t) => {
  const w = await world(t);
  const { messageId: id } = await w.send();
  await w.receive([endOf(id, { created: AHEAD })]);
  assert.deepEqual(unread(w), [`end-${id}`], 'set-up: it waits');
  remove(w);
  const { state, read_at, removed } = messageRecord(w, `end-${id}`);
  assert.deepEqual({ state, read_at, removed }, { state: 'read', read_at: null, removed: REMOVED }, 'set-up: marked');
  addAgain(w);
  await showsNothing(w, [id, `end-${id}`]);
  assert.deepEqual(unread(w), []);
});

test('contrast: a notice of a clock that runs ahead that was read before the removal is still shown by its id after a new add', T, async (t) => {
  const w = await world(t);
  const id = await arrives(w, { created: AHEAD, expires: AHEAD + DAY });
  await w.tools.inbox({ id }, { chat: KB_HOME });
  assert.equal(messageRecord(w, id).read_at, NOW, 'set-up: read');
  remove(w);
  addAgain(w);
  w.time.now = REMOVED + 2 * MINUTE;
  const out = await w.tools.inbox({ id }, { chat: KB_HOME });
  assert.equal(out.status, 'ok', out.text);
  // 2026-12-25: closing line of Heyfleet stands below the sender's text.
  assert.equal(split(out.text).text, 'please check the numbers', out.text);
});

// ------------------------------------------------------------ a store of 0.5.2

// A store as version 0.5.2 leaves it: a friend, a notice read, one unread, one job
// sent and read, one sent and still open.
function store052(s) {
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec('PRAGMA journal_mode = WAL');
  old.exec(SCHEMA_0_5_2);
  const message = old.prepare(
    `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state)
     VALUES (?, 'notice', ?, 'kb-b', 'owner/mac-b/codex/kb-b', 'kb', '', 'owner/mac-b/codex/kb-b/home', ?, 1, 9000, 'b@example.com', 'label only', 1, ?)`,
  );
  message.run('a1'.repeat(16), idText(B.id), 'was read', 'read');
  message.run('a2'.repeat(16), idText(B.id), 'waits', 'unread');
  const out = old.prepare(`INSERT INTO outbox (request_id, kind, payload, status, result, created) VALUES (?, 'notice', ?, 'done', '{"status":"published"}', 7)`);
  const sent = old.prepare(`INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat, due, state) VALUES (?, ?, ?, 'kb', 'home', 11, ?)`);
  for (const [n, state] of [['b1', 'read'], ['b2', 'waiting']]) {
    out.run(`r-${n}`, JSON.stringify({ messageId: n.repeat(16), to: hex(B.id), body: 'a job', created: 7, expires: 9000 }));
    sent.run(n.repeat(16), `r-${n}`, idText(B.id), state);
  }
  old.prepare(`INSERT INTO chats (chat_id, bot, name, set_at) VALUES ('c1', 'kb', 'home', 3)`).run();
  old.prepare(`INSERT INTO audit (time, direction, id) VALUES (9, 'out', 'aa')`).run();
  old.close();
  return file;
}
const OLD_TABLES = [...SCHEMA_0_5_2.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
const rowsOf = (db) => Object.fromEntries(OLD_TABLES.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all().map((row) => ({ ...row }))]));

test('a store of 0.5.2 gets the new columns, with nothing in them, and loses nothing; opened again it stays the same', T, (t) => {
  const s = scratch(t, 'record-');
  const file = store052(s);
  const raw = new DatabaseSync(file);
  const before = rowsOf(raw);
  raw.close();
  const store = openStore(file);
  const after = rowsOf(store.db);
  for (const table of ['messages', 'sent']) {
    after[table] = after[table].map((row) => {
      const old = { ...row };
      for (const name of NEW_COLUMNS) {
        assert.equal(row[name], null, `${table}.${name}`);
        delete old[name];
      }
      return old;
    });
  }
  assert.deepEqual(after, before);
  const whole = tables(store);
  store.close();
  const again = openStore(file);
  s.onCleanup(() => again.close());
  assert.deepEqual(tables(again), whole);
});

// After an update, a program of 0.5.2 can still run beside this version for a while.
test('the statements of 0.5.2 still work on an upgraded store', T, (t) => {
  const s = scratch(t, 'record-');
  const file = store052(s);
  const store = openStore(file);
  s.onCleanup(() => store.close());
  assert.ok(NEW_COLUMNS.every((name) => name in sentRow(store, 'b1'.repeat(16))), 'set-up: upgraded');
  const old = new DatabaseSync(file, { timeout: 5000 });
  s.onCleanup(() => old.close());
  old.exec(SCHEMA_0_5_2); // what its openStore runs first
  old.prepare('INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat) VALUES (?, ?, ?, ?, ?)').run('cc', 'r3', 'x', 'kb', '');
  assert.equal(Number(old.prepare(`UPDATE messages SET state = 'read' WHERE message_id = ? AND kind IN ('notice', 'report') AND state = 'unread'`).run('a2'.repeat(16)).changes), 1);
  assert.equal(messageRow(store, 'a2'.repeat(16)).read_at, null, 'it keeps no time');
  removeAsOlderVersion(store, idText(B.id), 20);
  assert.equal(Number(old.prepare('DELETE FROM sent WHERE to_id = ?').run(idText(B.id)).changes), 2);
  assert.deepEqual(sentRows(store).map((row) => row.message_id), ['cc']);
});

test('jobs from before the update can end: one that came, and one that was sent', T, async (t) => {
  const w = await world(t);
  cardSays(w.store, B, JOBS);
  const received = await arrives(w);
  const { messageId: sent } = await w.send();
  await w.tools.inbox({ id: received }, { chat: KB_HOME });
  // As an update leaves them: read, or sent, with nothing in the new columns.
  for (const table of ['messages', 'sent']) w.store.db.exec(`UPDATE ${table} SET ${NEW_COLUMNS.map((name) => `${name} = NULL`).join(', ')}`);
  w.time.now = LATER;
  // 2026-12-25: outcome 'done' requires a recorded yes or advance; legacy row with start=NULL still ends as 'refused'.
  assert.equal((await w.tools.send({ ends: received, outcome: 'refused' }, { chat: KB_HOME })).status, 'ended');
  assert.deepEqual([messageRecord(w, received).start, messageRecord(w, received).read_at], ['waits', null], 'the time of reading was not kept');
  assert.deepEqual(endRows(w.store).map(({ payload }) => [payload.start, payload.startAt]), [['waits', 0]]);
  await w.receive([endOf(sent, { created: LATER })]);
  assert.equal(sentRecord(w, sent).ended, 'done');
});
