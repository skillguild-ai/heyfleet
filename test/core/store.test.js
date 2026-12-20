// Tests for issue #9.2, store.db with node:sqlite: tables, WAL mode, the audit log.
// Spec: design.md "On each machine": `store.db` through node:sqlite, in WAL
//   mode so the chats can read while the mailroom writes; tables friends,
//   cards, pending, messages (message id primary key, ..., state
//   unread/read), announced (message id, chat id, primary key on both),
//   attempts (message id, channel, count), outbox, lease, audit (time,
//   direction, id, kind, from, to, account, outcome, result; never a body
//   or token).
// specs/secure-messages/spec.md (~line 87): the log holds time, id, kind,
//   from, to, account, outcome, result, never a body and never a token.
// Interface: work/issue-9-store/interface.md, core/store.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import * as storeModule from '../../core/store.js';
import { DatabaseSync } from 'node:sqlite';
import { scratch } from './helpers/procs.js';
import { MAIN_SCHEMA } from './helpers/main-schema.js';
import { PRE_CHAT_SCHEMA } from './helpers/pre-chat-schema.js';

const TABLES = ['friends', 'cards', 'pending', 'messages', 'announced', 'attempts', 'outbox', 'lease', 'audit', 'chats', 'tickets'];

// node:sqlite rows have a null prototype; compare plain copies.
const plain = (row) => ({ ...row });

function open(s, name = 'store.db', opts) {
  const file = path.join(s.dir, name);
  const store = openStore(file, opts);
  assert.ok(store && typeof store === 'object', 'openStore returns a Store');
  assert.ok(store.db && typeof store.db.prepare === 'function', 'store.db is a node:sqlite database');
  s.onCleanup(() => store.close());
  return store;
}

function insertMessage(db, id, state = 'unread') {
  db.prepare(
    `INSERT INTO messages (message_id, kind, from_id, to_bot, body, created, expires, account, outcome, state)
     VALUES (?, 'notice', 'from-x', 'bot-y', 'hello', 1, 2, 'acc', 'label only', ?)`,
  ).run(id, state);
}

const messageIds = (db) => db.prepare('SELECT message_id FROM messages ORDER BY message_id').all().map((r) => r.message_id);

// ---- opening ----

// interface: openStore(file) returns a Store whose file is the path given; creates the database.
test('openStore creates the database file and keeps the path', (t) => {
  const s = scratch(t);
  const file = path.join(s.dir, 'store.db');
  const store = open(s);
  assert.equal(store.file, file);
  assert.ok(fs.existsSync(file), 'store.db exists');
});

// issue 9.2 / design.md: store.db in WAL mode.
test('the store is in WAL journal mode', (t) => {
  const s = scratch(t);
  const store = open(s);
  assert.equal(plain(store.db.prepare('PRAGMA journal_mode').get()).journal_mode, 'wal');
});

// interface: a busy timeout of 5 s, so a second writer waits instead of failing.
test('the busy timeout is 5 seconds', (t) => {
  const s = scratch(t);
  const store = open(s);
  const row = plain(store.db.prepare('PRAGMA busy_timeout').get());
  assert.equal(Object.values(row)[0], 5000);
});

// issue 9.2 / design.md "On each machine": the nine tables, and issue 43's chats and tickets.
test('all nine tables exist, and chats and tickets', (t) => {
  const s = scratch(t);
  const store = open(s);
  const names = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const table of TABLES) assert.ok(names.includes(table), `table ${table} exists`);
});

// interface: lease has exactly one row (holder, generation, heartbeat).
test('the lease table holds exactly one row with holder, generation and heartbeat', (t) => {
  const s = scratch(t);
  const store = open(s);
  const rows = store.db.prepare('SELECT holder, generation, heartbeat FROM lease').all();
  assert.equal(rows.length, 1);
});

// interface: opening an existing store keeps its data.
test('data survives close and reopen', (t) => {
  const s = scratch(t);
  const store = open(s, 'store.db', { now: () => 1700000000000 });
  insertMessage(store.db, 'm-keep');
  store.audit({ direction: 'in', id: 'm-keep', kind: 'notice' });
  store.close();
  const again = open(s, 'store.db');
  assert.deepEqual(messageIds(again.db), ['m-keep']);
  const log = again.auditLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].id, 'm-keep');
  assert.equal(log[0].time, 1700000000000);
  assert.equal(again.db.prepare('SELECT COUNT(*) AS n FROM lease').get().n, 1, 'still one lease row');
});

// ---- table keys ----

// interface / design.md: messages.message_id is the primary key.
test('messages: a second row with the same message_id fails', (t) => {
  const s = scratch(t);
  const store = open(s);
  insertMessage(store.db, 'm1');
  assert.throws(() => insertMessage(store.db, 'm1'));
  insertMessage(store.db, 'm2');
  assert.deepEqual(messageIds(store.db), ['m1', 'm2']);
});

// interface: messages.state is 'unread' or 'read' (CHECK).
test("messages: state accepts only 'unread' and 'read'", (t) => {
  const s = scratch(t);
  const store = open(s);
  insertMessage(store.db, 'm-unread', 'unread');
  insertMessage(store.db, 'm-read', 'read');
  assert.throws(() => insertMessage(store.db, 'm-bad', 'deleted'));
  assert.deepEqual(messageIds(store.db), ['m-read', 'm-unread']);
});

// interface / design.md: announced has primary key (message_id, chat_id).
test('announced: the same message and chat twice fails, another chat is allowed', (t) => {
  const s = scratch(t);
  const store = open(s);
  insertMessage(store.db, 'm1');
  const add = store.db.prepare('INSERT INTO announced (message_id, chat_id) VALUES (?, ?)');
  add.run('m1', 'chat-a');
  assert.throws(() => add.run('m1', 'chat-a'));
  add.run('m1', 'chat-b');
  const rows = store.db.prepare('SELECT message_id, chat_id FROM announced ORDER BY chat_id').all().map(plain);
  assert.deepEqual(rows, [
    { message_id: 'm1', chat_id: 'chat-a' },
    { message_id: 'm1', chat_id: 'chat-b' },
  ]);
});

// Issue 43 (interface.md "core/store.js"): attempts is (message_id, chat_id,
// channel, count), primary key on the first three. Rewritten from the issue 9
// test, which keyed it on (message_id, channel).
test('attempts: the same message, chat and channel twice fails; another chat or channel is allowed', (t) => {
  const s = scratch(t);
  const store = open(s);
  const add = store.db.prepare('INSERT INTO attempts (message_id, chat_id, channel, count) VALUES (?, ?, ?, ?)');
  add.run('m1', 'chat-a', 'queue', 1);
  assert.throws(() => add.run('m1', 'chat-a', 'queue', 2));
  add.run('m1', 'chat-b', 'queue', 1);
  add.run('m1', 'chat-a', 'orca-mail', 1);
  add.run('m1', '', 'publish', 1);
  assert.throws(() => add.run('m1', '', 'publish', 1));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM attempts').get().n, 4);
});

// ---- issue 43: chats and tickets ----

// interface: chats (chat_id TEXT PRIMARY KEY, bot, name, set_at, UNIQUE (bot, name)).
test('chats: one row per chat id, and one chat per (bot, name)', (t) => {
  const s = scratch(t);
  const store = open(s);
  const add = store.db.prepare('INSERT INTO chats (chat_id, bot, name, set_at) VALUES (?, ?, ?, ?)');
  add.run('chat-a', 'kb', 'home', 1);
  assert.throws(() => add.run('chat-a', 'qa', 'home', 2), 'a chat holds one pair at most');
  assert.throws(() => add.run('chat-b', 'kb', 'home', 2), 'one chat per bot and chat name');
  add.run('chat-b', 'kb', 'review', 2);
  add.run('chat-c', 'qa', 'home', 3);
  assert.throws(() => store.db.prepare('INSERT INTO chats (chat_id, bot, name) VALUES (?, NULL, ?)').run('chat-d', 'home'), 'bot NOT NULL');
  assert.throws(() => store.db.prepare('INSERT INTO chats (chat_id, bot, name) VALUES (?, ?, NULL)').run('chat-d', 'kb'), 'name NOT NULL');
  const rows = store.db.prepare('SELECT chat_id, bot, name FROM chats ORDER BY chat_id').all().map(plain);
  assert.deepEqual(rows, [
    { chat_id: 'chat-a', bot: 'kb', name: 'home' },
    { chat_id: 'chat-b', bot: 'kb', name: 'review' },
    { chat_id: 'chat-c', bot: 'qa', name: 'home' },
  ]);
});

// interface: tickets (ticket TEXT PRIMARY KEY, chat_id TEXT NOT NULL, created INTEGER NOT NULL).
test('tickets: one row per ticket, with a chat id and a creation time', (t) => {
  const s = scratch(t);
  const store = open(s);
  const add = store.db.prepare('INSERT INTO tickets (ticket, chat_id, created) VALUES (?, ?, ?)');
  add.run('t1', 'chat-a', 1);
  assert.throws(() => add.run('t1', 'chat-b', 2));
  assert.throws(() => add.run('t2', null, 2), 'chat_id NOT NULL');
  assert.throws(() => add.run('t3', 'chat-a', null), 'created NOT NULL');
  add.run('t4', 'chat-a', 2);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n, 2);
});

// interface: messages gains to_chat and reply_to.
test('messages has to_chat and reply_to columns', (t) => {
  const s = scratch(t);
  const store = open(s);
  const cols = store.db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  for (const name of ['to_chat', 'reply_to']) assert.ok(cols.includes(name), `messages has ${name}`);
});

// ---- several processes ----

// design.md: WAL mode "so the chats can read while the mailroom writes".
test('another process can read while one holds an open write transaction', async (t) => {
  const s = scratch(t);
  const store = open(s);
  insertMessage(store.db, 'm-committed');
  const writer = await s.worker({ file: store.file });
  assert.equal(writer.startError, null, `writer could not open the store: ${JSON.stringify(writer.startError)}`);
  const locked = await writer.request('holdWrite', { id: 'm-uncommitted' });
  assert.equal(locked.ok, true, `writer failed: ${JSON.stringify(locked.error)}`);

  const start = Date.now();
  const seen = messageIds(store.db);
  const elapsed = Date.now() - start;
  assert.deepEqual(seen, ['m-committed'], 'the reader sees committed rows only');
  assert.ok(elapsed < 1000, `the read did not wait for the writer (took ${elapsed} ms)`);

  const done = await writer.request('commitWrite');
  assert.equal(done.ok, true);
  assert.deepEqual(messageIds(store.db), ['m-committed', 'm-uncommitted'], 'after commit the reader sees the row');
});

// interface: the busy timeout lets a second writer wait instead of failing.
test('a second writer waits for the first one to commit instead of failing', async (t) => {
  const s = scratch(t);
  const store = open(s);
  const writer = await s.worker({ file: store.file });
  assert.equal(writer.startError, null, `writer could not open the store: ${JSON.stringify(writer.startError)}`);
  const holdMs = 700; // the writer commits on its own timer after this long
  const locked = await writer.request('holdWrite', { id: 'm-first', holdMs });
  assert.equal(locked.ok, true, `writer failed: ${JSON.stringify(locked.error)}`);

  insertMessage(store.db, 'm-second'); // blocks this process until the lock is free
  const finished = Date.now();
  assert.ok(
    finished >= locked.lockedAt + holdMs - 50,
    `the second write finished ${finished - locked.lockedAt} ms after the lock; it should have waited about ${holdMs} ms`,
  );
  assert.deepEqual(messageIds(store.db), ['m-first', 'm-second']);
});

// ---- audit ----

// issue 9.2 / secure-messages spec: the log holds time, id, kind, from, to, account, outcome, result.
test('audit writes the given fields, with time from the now option', (t) => {
  const s = scratch(t);
  const store = open(s, 'store.db', { now: () => 1765000000123 });
  store.audit({
    direction: 'out', id: 'msg-1', kind: 'notice', from: 'id-a', to: 'id-b',
    account: 'robot@example.iam', outcome: 'verified by Google', result: 'published',
  });
  assert.deepEqual(store.auditLog().map(plain), [{
    time: 1765000000123, direction: 'out', id: 'msg-1', kind: 'notice', from: 'id-a', to: 'id-b',
    account: 'robot@example.iam', outcome: 'verified by Google', result: 'published',
  }]);
});

// interface: all fields but direction are optional; read back as null.
test('audit with only a direction leaves the other fields null', (t) => {
  const s = scratch(t);
  const store = open(s, 'store.db', { now: () => 42 });
  store.audit({ direction: 'in' });
  const log = store.auditLog().map(plain);
  assert.equal(log.length, 1);
  assert.equal(log[0].time, 42);
  assert.equal(log[0].direction, 'in');
  for (const k of ['id', 'kind', 'from', 'to', 'account', 'outcome', 'result']) {
    assert.equal(log[0][k], null, `${k} is null`);
  }
});

// interface: auditLog returns entries oldest first.
test('auditLog returns entries oldest first', (t) => {
  const s = scratch(t);
  let clock = 1000;
  const store = open(s, 'store.db', { now: () => (clock += 10) });
  store.audit({ direction: 'in', id: 'first' });
  store.audit({ direction: 'out', id: 'second' });
  store.audit({ direction: 'in', id: 'third' });
  const log = store.auditLog();
  assert.deepEqual(log.map((e) => e.id), ['first', 'second', 'third']);
  assert.deepEqual(log.map((e) => e.time), [1010, 1020, 1030]);
});

// secure-messages spec: never a body and never a token. interface: other keys throw TypeError, write nothing.
test('audit refuses a body, token or payload and writes nothing', (t) => {
  const s = scratch(t);
  const store = open(s);
  for (const key of ['body', 'token', 'payload']) {
    assert.throws(
      () => store.audit({ direction: 'in', id: 'm1', kind: 'notice', [key]: 'SECRET-VALUE' }),
      TypeError,
      `key ${key} must be refused`,
    );
  }
  assert.throws(() => store.audit({ direction: 'out', id: 'm2', extra: 'x' }), TypeError, 'an unknown key is refused');
  assert.deepEqual(store.auditLog(), []);
  const dump = JSON.stringify(store.db.prepare('SELECT * FROM audit').all());
  assert.ok(!dump.includes('SECRET-VALUE'));
});

// interface: direction must be 'in' or 'out', else TypeError and nothing written.
test('audit refuses a missing or unknown direction and writes nothing', (t) => {
  const s = scratch(t);
  const store = open(s);
  for (const direction of [undefined, '', 'sideways', 'IN', 1]) {
    assert.throws(() => store.audit({ direction, id: 'm1' }), TypeError, `direction ${String(direction)} must be refused`);
  }
  assert.deepEqual(store.auditLog(), []);
  store.audit({ direction: 'in', id: 'ok' }); // a valid entry still goes in
  assert.deepEqual(store.auditLog().map((e) => e.id), ['ok']);
});

// design.md: audit holds no body or token, so the table has no such column.
test('the audit table has no body, token or payload column', (t) => {
  const s = scratch(t);
  const store = open(s);
  const cols = store.db.prepare('PRAGMA table_info(audit)').all().map((c) => c.name.toLowerCase());
  assert.ok(cols.length >= 9, `audit has its columns (${cols.join(', ')})`);
  for (const bad of ['body', 'token', 'payload']) assert.ok(!cols.includes(bad), `no ${bad} column`);
});

// Review of PR 25, finding 4; interface "Changes after the review round", item 4:
// openStore on a file that does not exist yet succeeds when several processes
// open it at the same moment, and the store ends in WAL mode. Twelve rounds of
// two processes, each round on a new file, started at one shared instant.
test('two processes opening a new store at the same moment both succeed, in WAL mode', async (t) => {
  const s = scratch(t);
  const children = [await s.openChild(), await s.openChild()];
  const failures = [];
  for (let round = 0; round < 12; round++) {
    const file = path.join(s.dir, `race-${round}.db`);
    assert.equal(fs.existsSync(file), false, 'the file does not exist yet');
    const at = Date.now() + 100;
    const replies = await Promise.all(children.map((c) => c.request('open', { file, at })));
    for (const r of replies) {
      if (!r.ok) failures.push(`round ${round}: ${r.error.code ?? ''} ${r.error.message}`);
      else if (r.mode !== 'wal') failures.push(`round ${round}: journal mode ${r.mode}`);
    }
  }
  assert.deepEqual(failures, [], `${failures.length} of 24 opens failed`);
});

// ---- inTransaction (issue 10, interface-round2.md section 6) ----
// inTransaction(store, fn): inside the caller's open transaction, runs fn and
// returns its result without committing; otherwise BEGIN IMMEDIATE, fn,
// COMMIT; on an error, ROLLBACK (if a transaction is still open) and rethrow.
// Looked up on the module so a missing export fails these tests only.
const inTransaction = (...args) => {
  assert.equal(typeof storeModule.inTransaction, 'function', 'core/store.js exports inTransaction');
  return storeModule.inTransaction(...args);
};
const auditIds = (store) => store.auditLog().map((e) => e.id);

test('inTransaction commits on its own and returns the result of fn', (t) => {
  const s = scratch(t);
  const store = open(s);
  let inside;
  const out = inTransaction(store, () => {
    inside = store.db.isTransaction;
    store.audit({ direction: 'out', id: 'one' });
    return 42;
  });
  assert.equal(out, 42);
  assert.equal(inside, true, 'fn ran inside a transaction');
  assert.equal(store.db.isTransaction, false, 'committed and closed');
  // Another connection sees the row: it was committed.
  const reader = openStore(store.file);
  try {
    assert.deepEqual(auditIds(reader), ['one']);
  } finally {
    reader.close();
  }
});

test('inTransaction takes the write lock at once (BEGIN IMMEDIATE)', (t) => {
  const s = scratch(t);
  const store = open(s);
  const other = openStore(store.file);
  s.onCleanup(() => other.close());
  // While fn runs, another connection cannot start a write transaction.
  inTransaction(store, () => {
    other.db.exec('PRAGMA busy_timeout = 0');
    assert.throws(() => other.db.exec('BEGIN IMMEDIATE'), 'the other writer is locked out');
    if (other.db.isTransaction) other.db.exec('ROLLBACK');
  });
});

test('inTransaction runs inside an open transaction without committing it', (t) => {
  const s = scratch(t);
  const store = open(s);
  store.db.exec('BEGIN IMMEDIATE');
  const out = inTransaction(store, () => {
    store.audit({ direction: 'out', id: 'inner' });
    return 'inner result';
  });
  assert.equal(out, 'inner result');
  assert.equal(store.db.isTransaction, true, 'the caller transaction is still open');
  store.db.exec('ROLLBACK');
  assert.deepEqual(auditIds(store), [], 'the caller rolled it back: inTransaction did not commit');
});

test('inTransaction inside an open transaction rethrows and leaves the rollback to the caller', (t) => {
  const s = scratch(t);
  const store = open(s);
  store.db.exec('BEGIN IMMEDIATE');
  store.audit({ direction: 'out', id: 'before' });
  const boom = new Error('boom');
  assert.throws(
    () => inTransaction(store, () => {
      store.audit({ direction: 'out', id: 'inner' });
      throw boom;
    }),
    (e) => e === boom,
  );
  assert.equal(store.db.isTransaction, true, 'the caller transaction is still open');
  store.db.exec('COMMIT');
  assert.deepEqual(auditIds(store), ['before', 'inner']);
});

test('inTransaction rolls back everything fn wrote when fn throws, and rethrows', (t) => {
  const s = scratch(t);
  const store = open(s);
  const boom = Object.assign(new Error('boom'), { code: 'X' });
  assert.throws(
    () => inTransaction(store, () => {
      store.audit({ direction: 'out', id: 'rolled-back' });
      throw boom;
    }),
    (e) => e === boom,
  );
  assert.equal(store.db.isTransaction, false, 'no transaction left open');
  assert.deepEqual(auditIds(store), []);
  // The store still works afterwards.
  assert.equal(inTransaction(store, () => {
    store.audit({ direction: 'out', id: 'after' });
    return 'ok';
  }), 'ok');
  assert.deepEqual(auditIds(store), ['after']);
});

test('inTransaction rethrows fn error even when fn already ended the transaction', (t) => {
  const s = scratch(t);
  const store = open(s);
  const boom = new Error('boom after rollback');
  assert.throws(
    () => inTransaction(store, () => {
      store.db.exec('ROLLBACK');
      throw boom;
    }),
    (e) => e === boom,
  );
  assert.equal(store.db.isTransaction, false);
});

// ---- issue 13 round 3, part 7: a store made by main opens and works ----
// interface-round3.md part 7: the schema transaction adds missing messages
// columns (from_bot, wake, from_address) with ALTER TABLE ... ADD COLUMN, and
// creates the `refused` table; running it again changes nothing.

function mainFormatStore(s) {
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec('PRAGMA journal_mode = WAL');
  old.exec(MAIN_SCHEMA);
  insertMessage(old, 'from-main');
  old.close();
  return file;
}
const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

test('openStore on a store made by main adds from_bot, wake and from_address, and keeps its rows', (t) => {
  const s = scratch(t);
  const file = mainFormatStore(s);
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const cols = columns(store.db, 'messages');
  for (const name of ['from_bot', 'wake', 'from_address']) assert.ok(cols.includes(name), `messages has ${name}`);
  const row = plain(store.db.prepare('SELECT message_id, from_bot, wake, from_address FROM messages').get());
  assert.deepEqual(row, { message_id: 'from-main', from_bot: null, wake: 0, from_address: null });
});

test('openStore on a store made by main creates the refused table', (t) => {
  const s = scratch(t);
  const store = openStore(mainFormatStore(s));
  s.onCleanup(() => store.close());
  const cols = columns(store.db, 'refused');
  for (const name of ['message_id', 'from_id', 'expires']) assert.ok(cols.includes(name), `refused has ${name}`);
});

test('opening an upgraded store again changes nothing', (t) => {
  const s = scratch(t);
  const file = mainFormatStore(s);
  const first = openStore(file);
  const after1 = { messages: columns(first.db, 'messages'), refused: columns(first.db, 'refused') };
  first.close();
  const second = openStore(file);
  s.onCleanup(() => second.close());
  assert.deepEqual({ messages: columns(second.db, 'messages'), refused: columns(second.db, 'refused') }, after1);
  assert.deepEqual(messageIds(second.db), ['from-main']);
});

// ---- issue 43: a store made by the build before chat identities opens and is upgraded ----
// interface.md "core/store.js": a store made by an older build (attempts
// without chat_id, messages without to_chat and reply_to) opens and is
// upgraded in place; its old attempt rows keep their counts with chat_id ''.
// helpers/pre-chat-schema.js holds that build's schema.

function preChatStore(s) {
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec('PRAGMA journal_mode = WAL');
  old.exec(PRE_CHAT_SCHEMA);
  insertMessage(old, 'from-before');
  old.prepare('INSERT INTO attempts (message_id, channel, count) VALUES (?, ?, ?)').run('from-before', 'publish', 3);
  old.prepare('INSERT INTO attempts (message_id, channel, count) VALUES (?, ?, ?)').run('from-before', 'queue', 1);
  old.close();
  return file;
}

test('24 openStore on a store made before chat identities adds to_chat and reply_to and keeps its rows (both NULL)', (t) => {
  const s = scratch(t);
  const store = openStore(preChatStore(s));
  s.onCleanup(() => store.close());
  const cols = columns(store.db, 'messages');
  for (const name of ['to_chat', 'reply_to']) assert.ok(cols.includes(name), `messages has ${name}`);
  const row = plain(store.db.prepare('SELECT message_id, to_bot, to_chat, reply_to, state FROM messages').get());
  assert.deepEqual(row, { message_id: 'from-before', to_bot: 'bot-y', to_chat: null, reply_to: null, state: 'unread' });
});

test("24 openStore on a store made before chat identities keeps each attempt's count under chat_id ''", (t) => {
  const s = scratch(t);
  const store = openStore(preChatStore(s));
  s.onCleanup(() => store.close());
  assert.ok(columns(store.db, 'attempts').includes('chat_id'), 'attempts has chat_id');
  const rows = store.db.prepare('SELECT message_id, chat_id, channel, count FROM attempts ORDER BY channel').all().map(plain);
  assert.deepEqual(rows, [
    { message_id: 'from-before', chat_id: '', channel: 'publish', count: 3 },
    { message_id: 'from-before', chat_id: '', channel: 'queue', count: 1 },
  ]);
  // The new key: the same message and channel for another chat is a new row.
  store.db.prepare('INSERT INTO attempts (message_id, chat_id, channel, count) VALUES (?, ?, ?, ?)').run('from-before', 'chat-a', 'queue', 1);
  assert.throws(() => store.db.prepare('INSERT INTO attempts (message_id, chat_id, channel, count) VALUES (?, ?, ?, ?)').run('from-before', '', 'queue', 5));
});

test('24 openStore on a store made before chat identities creates chats and tickets', (t) => {
  const s = scratch(t);
  const store = openStore(preChatStore(s));
  s.onCleanup(() => store.close());
  for (const name of ['chat_id', 'bot', 'name', 'set_at']) assert.ok(columns(store.db, 'chats').includes(name), `chats has ${name}`);
  for (const name of ['ticket', 'chat_id', 'created']) assert.ok(columns(store.db, 'tickets').includes(name), `tickets has ${name}`);
});

test('24 opening a store upgraded from before chat identities again changes nothing', (t) => {
  const s = scratch(t);
  const file = preChatStore(s);
  const first = openStore(file);
  const shape = (db) => ({
    messages: columns(db, 'messages'),
    attempts: columns(db, 'attempts'),
    chats: columns(db, 'chats'),
    tickets: columns(db, 'tickets'),
    attemptRows: db.prepare('SELECT message_id, chat_id, channel, count FROM attempts ORDER BY channel').all().map(plain),
  });
  const after1 = shape(first.db);
  first.close();
  const second = openStore(file);
  s.onCleanup(() => second.close());
  assert.deepEqual(shape(second.db), after1);
  assert.deepEqual(messageIds(second.db), ['from-before']);
});

test('24 a store made by main before issue 13 also opens with chat identities', (t) => {
  const s = scratch(t);
  const store = openStore(mainFormatStore(s));
  s.onCleanup(() => store.close());
  for (const name of ['to_chat', 'reply_to']) assert.ok(columns(store.db, 'messages').includes(name), `messages has ${name}`);
  assert.ok(columns(store.db, 'attempts').includes('chat_id'));
  assert.ok(columns(store.db, 'chats').includes('chat_id'));
});
