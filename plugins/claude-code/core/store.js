// The identity's local database (docs/design.md "On each machine"): store.db
// through node:sqlite, in WAL mode so chats can read while the mailroom
// writes. A busy timeout makes a second writer wait instead of failing.

import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readCard } from './directory.js';
import { encodeKeys } from './friends.js';

const CARD_ATTRS = Object.freeze({ v: '1', k: 'card' });

const BUSY_TIMEOUT_MS = 5000;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS friends (
  id TEXT PRIMARY KEY,
  code TEXT,
  pinned_keys BLOB,
  previous_keys BLOB,
  address TEXT,
  state TEXT,
  account_last_seen TEXT,
  owner_added_at INTEGER,
  removed_at INTEGER,
  outstanding_request TEXT,
  reports_reading INTEGER NOT NULL DEFAULT 0,
  jobs TEXT,
  jobs_since INTEGER,
  peer_version TEXT,
  peer_version_at INTEGER,
  peer_version_removed_at INTEGER
);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  created INTEGER,
  expires INTEGER,
  data BLOB,
  takes TEXT,
  version TEXT
);
CREATE TABLE IF NOT EXISTS pending (
  message_id TEXT PRIMARY KEY,
  kind TEXT,
  from_id TEXT,
  created INTEGER,
  expires INTEGER,
  data BLOB,
  sender_version TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  kind TEXT,
  from_id TEXT,
  from_bot TEXT,
  from_address TEXT,
  to_bot TEXT,
  to_chat TEXT,
  reply_to TEXT,
  body TEXT,
  created INTEGER,
  expires INTEGER,
  account TEXT,
  outcome TEXT,
  wake INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'unread' CHECK (state IN ('unread', 'read')),
  sender_version TEXT
);
CREATE TABLE IF NOT EXISTS sent (
  message_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  tell_bot TEXT NOT NULL,
  tell_chat TEXT NOT NULL DEFAULT '',
  due INTEGER,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'read', 'reported')),
  read_version TEXT,
  end_version TEXT
);
CREATE TABLE IF NOT EXISTS refused (
  message_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  expires INTEGER NOT NULL,
  reason TEXT,
  PRIMARY KEY (message_id, from_id)
);
CREATE TABLE IF NOT EXISTS announced (
  message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  PRIMARY KEY (message_id, chat_id)
);
CREATE TABLE IF NOT EXISTS attempts (
  message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (message_id, chat_id, channel)
);
CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  name TEXT NOT NULL,
  set_at INTEGER,
  UNIQUE (bot, name)
);
CREATE TABLE IF NOT EXISTS tickets (
  ticket TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
  result TEXT,
  created INTEGER
);
CREATE TABLE IF NOT EXISTS lease (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  holder TEXT,
  generation INTEGER NOT NULL,
  heartbeat INTEGER NOT NULL
);
INSERT OR IGNORE INTO lease (one, holder, generation, heartbeat) VALUES (1, NULL, 0, 0);
CREATE TABLE IF NOT EXISTS state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  time INTEGER NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  id TEXT,
  kind TEXT,
  from_id TEXT,
  to_id TEXT,
  account TEXT,
  outcome TEXT,
  result TEXT
);
`;

// The log holds these fields and nothing else: never a body, never a token.
const AUDIT_FIELDS = ['direction', 'id', 'kind', 'from', 'to', 'account', 'outcome', 'result'];

// Switching a new file to WAL does not wait on the busy timeout: when two
// processes create the same store at once, one can get SQLITE_BUSY at once.
// So it is retried with a short backoff, within the same five-second budget.
function switchToWal(db, budgetMs = BUSY_TIMEOUT_MS) {
  const deadline = Date.now() + budgetMs;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    try {
      return db.prepare('PRAGMA journal_mode = WAL').get().journal_mode;
    } catch (error) {
      const code = error.errcode & 0xff; // extended codes keep the primary code in the low byte
      const busy = code === SQLITE_BUSY || code === SQLITE_LOCKED;
      if (!busy || Date.now() + delay > deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

// Runs fn() in one transaction: the caller's when one is open (for example
// inside lease.commit), else its own BEGIN IMMEDIATE, committed when fn
// returns and rolled back when it throws.
export function inTransaction(store, fn) {
  const db = store.db;
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// Columns added after the first stores were made. CREATE TABLE IF NOT EXISTS
// leaves an older table as it was, so each missing column is added here, in
// the same transaction as the schema. Running it again changes nothing.
//
// RECORD is what each side keeps of a message beside its text (2026-12-25,
// spec message-delivery "Both sides keep a record"):
// - read_at: when it was first read. In `sent`, as the other side signed its
//   `read`. NULL with the state read: an older version read it, it ended
//   before a `read` came, or it was never read because its friend was removed.
// - start, start_at: how the start of a job was allowed, `none`, `at-once`,
//   `press` or `word` (core/wire.js STARTS), and when. NULL: none recorded.
// - ended, ended_at, result: `done`, `refused` or `failed`, when, and the text.
// - removed: when its friend was removed; from then on nothing counts for it.
const RECORD = [
  ['read_at', 'INTEGER'],
  ['start', 'TEXT'],
  ['start_at', 'INTEGER'],
  ['ended', 'TEXT'],
  ['ended_at', 'INTEGER'],
  ['result', 'TEXT'],
  ['removed', 'INTEGER'],
];
const ADDED_COLUMNS = {
  sent: [
    ...RECORD,
    ['read_version', 'TEXT'],
    ['end_version', 'TEXT'],
  ],
  friends: [
    ['address', 'TEXT'],
    ['reports_reading', 'INTEGER NOT NULL DEFAULT 0'],
    // Whether this friend's jobs ask the user first or start at once, and since
    // when (core/friends.js, friendJobs). NULL: ask.
    ['jobs', 'TEXT'],
    ['jobs_since', 'INTEGER'],
    // Latest verified message version claim ('' for explicit absence), peer
    // creation timestamp, and the local removed_at generation it belongs to.
    ['peer_version', 'TEXT'],
    ['peer_version_at', 'INTEGER'],
    ['peer_version_removed_at', 'INTEGER'],
  ],
  // What the card says its side takes and its Heyfleet version, each prefixed
  // with the message id of that card (core/directory.js storeCard).
  cards: [
    ['takes', 'TEXT'],
    ['version', 'TEXT'],
  ],
  pending: [
    ['sender_version', 'TEXT'],
  ],
  refused: [
    ['reason', 'TEXT'],
  ],
  messages: [
    ['from_bot', 'TEXT'],
    ['from_address', 'TEXT'],
    ['wake', 'INTEGER NOT NULL DEFAULT 0'],
    ['to_chat', 'TEXT'],
    ['reply_to', 'TEXT'],
    ...RECORD,
    ['sender_version', 'TEXT'],
  ],
};

// Attempts became per receiving chat: a table from before keeps
// its counts under chat_id '' (no receiving chat).
function upgradeAttempts(db) {
  const have = new Set(db.prepare('PRAGMA table_info(attempts)').all().map((c) => c.name));
  if (have.has('chat_id')) return;
  db.exec(`ALTER TABLE attempts RENAME TO attempts_before_chats;
    CREATE TABLE attempts (
      message_id TEXT NOT NULL,
      chat_id TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (message_id, chat_id, channel)
    );
    INSERT INTO attempts (message_id, chat_id, channel, count)
      SELECT message_id, '', channel, count FROM attempts_before_chats;
    DROP TABLE attempts_before_chats;`);
}

// Backfills pinned_keys and address on existing friendships whose pins were
// left empty by an older version, using only cards that match the stored id and code.
// Mismatched or damaged cards are left untouched so mismatches stay refused.
function backfillPinnedFriends(db) {
  const rows = db
    .prepare(
      `SELECT f.id, f.code, f.pinned_keys, f.address, c.data AS card_data
       FROM friends f JOIN cards c ON c.id = f.id
       WHERE f.state = 'friend' AND f.code IS NOT NULL AND (f.pinned_keys IS NULL OR f.address IS NULL)`,
    )
    .all();
  const update = db.prepare(
    `UPDATE friends SET pinned_keys = COALESCE(pinned_keys, ?), address = COALESCE(address, ?) WHERE id = ?`,
  );
  for (const r of rows) {
    if (!(r.card_data instanceof Uint8Array)) continue;
    let card;
    try {
      card = readCard({ data: r.card_data, attributes: CARD_ATTRS });
    } catch {
      continue;
    }
    if (card.code !== r.code) continue;
    update.run(encodeKeys(card.keys), card.address, r.id);
  }
}

function upgrade(db) {
  upgradeAttempts(db);
  for (const [table, columns] of Object.entries(ADDED_COLUMNS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, type] of columns) {
      if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
  backfillPinnedFriends(db);
}

// create: false opens a store that is there and never makes one.
// busyTimeoutMs: how long a write waits for another writer's lock, the
// opening's own one included (a caller that tries again later can pass 0).
export function openStore(file, { now = Date.now, create = true, busyTimeoutMs = BUSY_TIMEOUT_MS } = {}) {
  return new Store(file, now, create, busyTimeoutMs);
}

// SQLite makes a missing file unless the URI says mode=rw.
function existingOnly(file) {
  const url = pathToFileURL(file);
  url.searchParams.set('mode', 'rw');
  return url;
}

class Store {
  constructor(file, now, create, busyTimeoutMs = BUSY_TIMEOUT_MS) {
    this.file = file;
    this.now = now;
    this.db = new DatabaseSync(create ? file : existingOnly(file), { timeout: busyTimeoutMs });
    try {
      const mode = switchToWal(this.db, busyTimeoutMs);
      if (mode !== 'wal') throw new Error(`${file}: could not switch to WAL mode (${mode})`);
      this.db.exec(`BEGIN IMMEDIATE; ${SCHEMA}`);
      upgrade(this.db);
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }

  audit(entry) {
    if (entry === null || typeof entry !== 'object') throw new TypeError('audit entry must be an object');
    for (const key of Object.keys(entry)) {
      if (!AUDIT_FIELDS.includes(key)) throw new TypeError(`audit: "${key}" is not a log field`);
    }
    if (entry.direction !== 'in' && entry.direction !== 'out') {
      throw new TypeError('audit: direction must be "in" or "out"');
    }
    for (const key of AUDIT_FIELDS) {
      const value = entry[key];
      if (value != null && typeof value !== 'string') throw new TypeError(`audit: ${key} must be a string`);
    }
    this.db
      .prepare(
        `INSERT INTO audit (time, direction, id, kind, from_id, to_id, account, outcome, result)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.now(),
        ...AUDIT_FIELDS.map((key) => entry[key] ?? null),
      );
  }

  // A small key-value record of what setup, the directory, the login, a key
  // rotation and the wakers keep; docs/design.md, "On each machine", lists the
  // keys. getState gives null when nothing is recorded.
  getState(key) {
    const row = this.db.prepare('SELECT value FROM state WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  setState(key, value) {
    if (typeof key !== 'string' || typeof value !== 'string') throw new TypeError('setState needs a key and a value as strings');
    this.db
      .prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  auditLog() {
    return this.db
      .prepare(
        `SELECT time, direction, id, kind, from_id AS "from", to_id AS "to", account, outcome, result
         FROM audit ORDER BY seq`,
      )
      .all()
      .map((row) => ({ ...row }));
  }
}
