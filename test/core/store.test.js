// Tests of store.db with node:sqlite: tables, WAL mode, the audit log.
// Spec: docs/design.md "On each machine": `store.db` through node:sqlite, in WAL
//   mode so the chats can read while the mailroom writes; tables friends,
//   cards, pending, messages (message id primary key, ..., state
//   unread/read), announced (message id, chat id, primary key on both),
//   attempts (message id, channel, count), outbox, lease, audit (time,
//   direction, id, kind, from, to, account, outcome, result; never a body
//   or token).
// openspec/specs/secure-messages/spec.md: the log holds time, id, kind,
//   from, to, account, outcome, result, never a body and never a token.
// Interface: core/store.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import * as storeModule from '../../core/store.js';
import { idText, removeFriend } from '../../core/friends.js';
import { DatabaseSync, constants } from 'node:sqlite';
import { scratch } from './helpers/procs.js';
import { MAIN_SCHEMA } from './helpers/main-schema.js';
import { PRE_CHAT_SCHEMA } from './helpers/pre-chat-schema.js';
import { SCHEMA_0_3_0 } from './helpers/schema-0.3.0.js';

const TABLES = ['friends', 'cards', 'pending', 'messages', 'announced', 'attempts', 'outbox', 'lease', 'audit', 'chats', 'tickets', 'sent'];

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

const messageInsert = (db) => db.prepare(
  `INSERT INTO messages (message_id, kind, from_id, to_bot, body, created, expires, account, outcome, state)
   VALUES (?, 'notice', 'from-x', 'bot-y', 'hello', 1, 2, 'acc', 'label only', ?)`,
);

function insertMessage(db, id, state = 'unread') {
  messageInsert(db).run(id, state);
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

// docs/design.md: store.db in WAL mode.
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

// docs/design.md "On each machine": the nine tables, chats and tickets, and sent (2026-12-22).
test('all nine tables exist, and chats, tickets and sent', (t) => {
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

// interface / docs/design.md: messages.message_id is the primary key.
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

// interface / docs/design.md: announced has primary key (message_id, chat_id).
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

// interface: attempts is (message_id, chat_id, channel, count), primary key on
// the first three.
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

// ---- chats and tickets ----

// interface: chats (chat_id TEXT PRIMARY KEY, bot, name, set_at, UNIQUE (bot, name)).
test('chats: one row per chat id, and one chat per (bot, name)', (t) => {
  const s = scratch(t);
  const store = open(s);
  const add = store.db.prepare('INSERT INTO chats (chat_id, bot, name, set_at) VALUES (?, ?, ?, ?)');
  add.run('chat-a', 'kq', 'home', 1);
  assert.throws(() => add.run('chat-a', 'qa', 'home', 2), 'a chat holds one pair at most');
  assert.throws(() => add.run('chat-b', 'kq', 'home', 2), 'one chat per bot and chat name');
  add.run('chat-b', 'kq', 'review', 2);
  add.run('chat-c', 'qa', 'home', 3);
  assert.throws(() => store.db.prepare('INSERT INTO chats (chat_id, bot, name) VALUES (?, NULL, ?)').run('chat-d', 'home'), 'bot NOT NULL');
  assert.throws(() => store.db.prepare('INSERT INTO chats (chat_id, bot, name) VALUES (?, ?, NULL)').run('chat-d', 'kq'), 'name NOT NULL');
  const rows = store.db.prepare('SELECT chat_id, bot, name FROM chats ORDER BY chat_id').all().map(plain);
  assert.deepEqual(rows, [
    { chat_id: 'chat-a', bot: 'kq', name: 'home' },
    { chat_id: 'chat-b', bot: 'kq', name: 'review' },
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

// docs/design.md: WAL mode "so the chats can read while the mailroom writes".
test('another process can read while one holds an open write transaction', async (t) => {
  const s = scratch(t);
  const store = open(s);
  insertMessage(store.db, 'm-committed');
  const writer = await s.worker({ file: store.file });
  assert.equal(writer.startError, null, `writer could not open the store: ${JSON.stringify(writer.startError)}`);
  const locked = await writer.request('holdWrite', { id: 'm-uncommitted' });
  assert.equal(locked.ok, true, `writer failed: ${JSON.stringify(locked.error)}`);

  // The writer keeps its lock until told to commit, so a read that had to wait
  // for it could only fail; with no busy timeout it fails at once.
  store.db.exec('PRAGMA busy_timeout = 0');
  let seen;
  assert.doesNotThrow(() => { seen = messageIds(store.db); }, 'the read did not wait for the writer');
  assert.deepEqual(seen, ['m-committed'], 'the reader sees committed rows only');

  const done = await writer.request('commitWrite');
  assert.equal(done.ok, true);
  assert.deepEqual(messageIds(store.db), ['m-committed', 'm-uncommitted'], 'after commit the reader sees the row');
});

// interface: the busy timeout lets a second writer wait instead of failing. No
// test sees SQLite waiting. Checked here: the store's connection is set to wait
// 5 s, before and after its write, and the write goes through when the lock,
// held as the write is called, is given up inside it.
test('a second writer is set to wait 5 s, and writes when the first one commits inside its write', (t) => {
  const s = scratch(t);
  const store = open(s);
  // The first writer and a third connection, which tells whether the lock is
  // held. Neither waits.
  const holder = new DatabaseSync(store.file, { timeout: 0 });
  s.onCleanup(() => holder.close());
  const third = new DatabaseSync(store.file, { timeout: 0 });
  s.onCleanup(() => third.close());
  holder.exec('BEGIN IMMEDIATE');
  insertMessage(holder, 'm-first');

  const busyTimeout = () => Object.values(store.db.prepare('PRAGMA busy_timeout').get())[0];
  const insert = messageInsert(store.db);
  assert.equal(busyTimeout(), 5000, 'the store is set to wait for another writer');

  // An authorizer set now makes SQLite prepare the insert again inside run(),
  // before it takes the write lock. There, once, the third connection tries for
  // the lock and the first writer commits: the order is fixed, with no clock.
  const found = []; // recorded in the callback, asserted after it
  let running = false;
  store.db.setAuthorizer((action) => {
    if (action === constants.SQLITE_INSERT && found.length === 0) {
      let answer = 'the lock was free';
      try {
        third.exec('BEGIN IMMEDIATE');
        third.exec('ROLLBACK'); // given up at once
      } catch (error) {
        answer = error.message;
      }
      found.push({ running, answer });
      if (holder.isTransaction) holder.exec('COMMIT');
    }
    return constants.SQLITE_OK;
  });
  try {
    running = true;
    assert.doesNotThrow(() => insert.run('m-second', 'unread'), 'the second write does not fail');
  } finally {
    running = false;
    store.db.setAuthorizer(null);
  }
  assert.deepEqual(found, [{ running: true, answer: 'database is locked' }], 'the lock was held inside the second write');
  assert.deepEqual(messageIds(store.db), ['m-first', 'm-second']);
  assert.equal(busyTimeout(), 5000, 'the store is still set to wait after its write');
});

// ---- audit ----

// secure-messages spec: the log holds time, id, kind, from, to, account, outcome, result.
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

// docs/design.md: audit holds no body or token, so the table has no such column.
test('the audit table has no body, token or payload column', (t) => {
  const s = scratch(t);
  const store = open(s);
  const cols = store.db.prepare('PRAGMA table_info(audit)').all().map((c) => c.name.toLowerCase());
  assert.ok(cols.length >= 9, `audit has its columns (${cols.join(', ')})`);
  for (const bad of ['body', 'token', 'payload']) assert.ok(!cols.includes(bad), `no ${bad} column`);
});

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

// ---- inTransaction ----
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

// ---- a store made by main before from_bot, wake and from_address opens and works ----
// The schema transaction adds missing messages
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

// ---- a store made by the build before chat identities opens and is upgraded ----
// A store made by an older build (attempts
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

test('openStore on a store made before chat identities adds to_chat and reply_to and keeps its rows (both NULL)', (t) => {
  const s = scratch(t);
  const store = openStore(preChatStore(s));
  s.onCleanup(() => store.close());
  const cols = columns(store.db, 'messages');
  for (const name of ['to_chat', 'reply_to']) assert.ok(cols.includes(name), `messages has ${name}`);
  const row = plain(store.db.prepare('SELECT message_id, to_bot, to_chat, reply_to, state FROM messages').get());
  assert.deepEqual(row, { message_id: 'from-before', to_bot: 'bot-y', to_chat: null, reply_to: null, state: 'unread' });
});

test("openStore on a store made before chat identities keeps each attempt's count under chat_id ''", (t) => {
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

test('openStore on a store made before chat identities creates chats and tickets', (t) => {
  const s = scratch(t);
  const store = openStore(preChatStore(s));
  s.onCleanup(() => store.close());
  for (const name of ['chat_id', 'bot', 'name', 'set_at']) assert.ok(columns(store.db, 'chats').includes(name), `chats has ${name}`);
  for (const name of ['ticket', 'chat_id', 'created']) assert.ok(columns(store.db, 'tickets').includes(name), `tickets has ${name}`);
});

test('opening a store upgraded from before chat identities again changes nothing', (t) => {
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

test('a store made by main before from_bot, wake and from_address also opens with chat identities', (t) => {
  const s = scratch(t);
  const store = openStore(mainFormatStore(s));
  s.onCleanup(() => store.close());
  for (const name of ['to_chat', 'reply_to']) assert.ok(columns(store.db, 'messages').includes(name), `messages has ${name}`);
  assert.ok(columns(store.db, 'attempts').includes('chat_id'));
  assert.ok(columns(store.db, 'chats').includes('chat_id'));
});

// ---- a store made by version 0.3.0 opens, and 0.3.0 can go on working on it ----
// From 2026-12-22 the store lists the sent notices that expect something
// (table sent) and knows which friends report reading (friends.reports_reading).
// After an update, parts of 0.3.0 can still run beside this version for a while.

const FRIEND_030 = { id: 'friend-x', code: 'CODE', address: 'owner/mac-b/codex', state: 'friend', owner_added_at: 5 };

function store030(s) {
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec('PRAGMA journal_mode = WAL');
  old.exec(SCHEMA_0_3_0);
  insertMessage(old, 'from-030');
  insertMessage(old, 'read-030', 'read');
  const f = FRIEND_030;
  old.prepare('INSERT INTO friends (id, code, address, state, owner_added_at) VALUES (?, ?, ?, ?, ?)').run(f.id, f.code, f.address, f.state, f.owner_added_at);
  old.prepare(`INSERT INTO outbox (request_id, kind, payload, status, created) VALUES ('r1', 'notice', '{"messageId":"aa"}', 'pending', 7)`).run();
  old.prepare(`INSERT INTO chats (chat_id, bot, name, set_at) VALUES ('c1', 'kq', 'home', 3)`).run();
  old.prepare(`INSERT INTO audit (time, direction, id) VALUES (9, 'out', 'aa')`).run();
  old.close();
  return file;
}
const OLD_TABLES = [...SCHEMA_0_3_0.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
const allRows = (db) => Object.fromEntries(OLD_TABLES.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all().map(plain)]));

test('openStore on a store of 0.3.0 adds the table sent and friends.reports_reading, and loses nothing', (t) => {
  const s = scratch(t);
  const file = store030(s);
  const raw = new DatabaseSync(file);
  const before = allRows(raw);
  raw.close();
  const store = openStore(file);
  s.onCleanup(() => store.close());
  // The seven columns of the record came on 2026-12-25 (record-stays.test.js);
  // read_version and end_version came on 2026-12-28.
  assert.deepEqual(columns(store.db, 'sent').sort(), [
    'due', 'end_version', 'ended', 'ended_at', 'message_id', 'read_at', 'read_version', 'removed', 'request_id', 'result', 'start', 'start_at', 'state', 'tell_bot', 'tell_chat', 'to_id',
  ]);
  assert.ok(columns(store.db, 'friends').includes('reports_reading'));
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM sent').get().n, 0, 'notices sent before are not listed');
  const after = allRows(store.db);
  assert.equal(after.friends.length, 1);
  assert.equal(after.friends[0].reports_reading, 0, 'a friend from before has reported nothing yet');
  delete after.friends[0].reports_reading;
  // 2026-12-25: friends.jobs and jobs_since are added, not set: a friend from before is ask.
  assert.equal(after.friends[0].jobs, null);
  assert.equal(after.friends[0].jobs_since, null);
  delete after.friends[0].jobs;
  delete after.friends[0].jobs_since;
  for (const key of ['peer_version', 'peer_version_at', 'peer_version_removed_at']) {
    assert.equal(after.friends[0][key], null, `friends.${key}`);
    delete after.friends[0][key];
  }
  for (const row of after.cards) {
    assert.equal(row.version, null, `${row.id}: cards.version`);
    delete row.version;
  }
  for (const row of after.pending) {
    assert.equal(row.sender_version, null, `${row.message_id}: pending.sender_version`);
    delete row.sender_version;
  }
  // 2026-12-22: outbox may get columns of its own; what 0.3.0 wrote stays.
  after.outbox = after.outbox.map((row, i) => Object.fromEntries(Object.keys(before.outbox[i] ?? row).map((key) => [key, row[key]])));
  // 2026-12-25: messages gets the columns of the record, empty for a row from before.
  for (const row of after.messages) {
    for (const key of ['read_at', 'start', 'start_at', 'ended', 'ended_at', 'result', 'removed', 'sender_version']) {
      assert.equal(row[key], null, `${row.message_id}: ${key}`);
      delete row[key];
    }
  }
  assert.deepEqual(after, before);
});

test('a friend can be removed on a store upgraded from 0.3.0, with a notice of 0.3.0 to that friend in the outbox', (t) => {
  const s = scratch(t);
  const file = store030(s);
  const peerId = Buffer.alloc(16, 7);
  const old = new DatabaseSync(file);
  old.prepare("INSERT INTO friends (id, code, state, owner_added_at) VALUES (?, 'CODE-Z', 'friend', 5)").run(idText(peerId));
  old.prepare("INSERT INTO outbox (request_id, kind, payload, status, created) VALUES ('r9', 'notice', ?, 'pending', 7)").run(JSON.stringify({ messageId: 'bb', to: peerId.toString('hex') }));
  old.close();
  const store = openStore(file);
  s.onCleanup(() => store.close());
  assert.deepEqual(removeFriend(store, { peerId, now: 9 }), { outcome: 'removed' });
  assert.equal(store.db.prepare('SELECT state FROM friends WHERE id = ?').get(idText(peerId)).state, 'removed');
});

test('opening a store upgraded from 0.3.0 again changes nothing', (t) => {
  const s = scratch(t);
  const file = store030(s);
  const first = openStore(file);
  first.db.prepare('UPDATE friends SET reports_reading = 1').run();
  first.db.prepare("INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat, due) VALUES ('aa', 'r1', 'friend-x', 'kq', '', 11)").run();
  const shape = (db) => ({ rows: allRows(db), sent: db.prepare('SELECT * FROM sent').all().map(plain), columns: columns(db, 'sent') });
  const after1 = shape(first.db);
  first.close();
  const second = openStore(file);
  s.onCleanup(() => second.close());
  assert.deepEqual(shape(second.db), after1);
});

test('sent: one row for each notice, waiting with no time to be read until told otherwise', (t) => {
  const s = scratch(t);
  const store = open(s);
  const insert = store.db.prepare("INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat) VALUES (?, 'r', 'friend-x', 'kq', '')");
  insert.run('aa');
  assert.deepEqual(plain(store.db.prepare('SELECT due, state FROM sent').get()), { due: null, state: 'waiting' });
  assert.throws(() => insert.run('aa'));
});

// The statements 0.3.0 runs on these tables, as they stand in that version.
test('the statements of 0.3.0 still work on an upgraded store, also with a report in it', (t) => {
  const s = scratch(t);
  const file = store030(s);
  const upgraded = openStore(file);
  s.onCleanup(() => upgraded.close());
  upgraded.db.prepare(
    `INSERT INTO messages (message_id, kind, to_bot, to_chat, body, created, expires, state) VALUES ('report-aa', 'report', 'kq', '', 'x', 1, 9000, 'unread')`,
  ).run();
  upgraded.db.prepare("INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat) VALUES ('aa', 'r1', 'friend-x', 'kq', '')").run();

  const old = new DatabaseSync(file, { timeout: 5000 });
  s.onCleanup(() => old.close());
  old.exec(SCHEMA_0_3_0); // what its openStore runs first
  old.prepare(
    `INSERT INTO friends (id, code, state, owner_added_at, outstanding_request) VALUES (?, ?, 'added', ?, ?)
     ON CONFLICT (id) DO UPDATE SET code = excluded.code`,
  ).run('friend-y', 'CODE-Y', 6, 'q');
  assert.equal(old.prepare("SELECT reports_reading FROM friends WHERE id = 'friend-y'").get().reports_reading, 0);
  old.prepare(
    `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body,
                           created, expires, account, outcome, wake, state)
     VALUES ('new-030', 'notice', 'friend-x', 'b', 'a', 'kq', '', 'r', 'hi', 1, 9000, 'acc', 'label only', 1, 'unread')`,
  ).run();
  const unread = old.prepare("SELECT message_id FROM messages m WHERE m.kind = 'notice' AND m.state = 'unread' ORDER BY message_id").all().map((r) => r.message_id);
  assert.deepEqual(unread, ['from-030', 'new-030'], 'it shows notices and leaves the report alone');
  const read = old.prepare("UPDATE messages SET state = 'read' WHERE message_id = ? AND kind = 'notice' AND state = 'unread'");
  assert.equal(Number(read.run('new-030').changes), 1);
  assert.equal(Number(read.run('report-aa').changes), 0);
  old.prepare("INSERT INTO outbox (request_id, kind, payload, status, created) VALUES ('r2', 'notice', '{}', 'pending', 8)").run();
  old.prepare(`INSERT INTO friends (id, state, removed_at) VALUES (?, 'removed', ?) ON CONFLICT (id) DO UPDATE SET state = 'removed', removed_at = excluded.removed_at`).run('friend-x', 12);
  assert.equal(old.prepare("SELECT state FROM friends WHERE id = 'friend-x'").get().state, 'removed');
});
