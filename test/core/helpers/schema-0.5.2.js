// The store schema of version 0.5.2: dumped from sqlite_master of a store.db
// that its openStore created (2026-12-24), not copied from core/. For the upgrade
// tests: messages and sent have no columns for the end of a job. Not a test file.

export const SCHEMA_0_5_2 = `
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
  reports_reading INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  created INTEGER,
  expires INTEGER,
  data BLOB
);
CREATE TABLE IF NOT EXISTS pending (
  message_id TEXT PRIMARY KEY,
  kind TEXT,
  from_id TEXT,
  created INTEGER,
  expires INTEGER,
  data BLOB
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
  state TEXT NOT NULL DEFAULT 'unread' CHECK (state IN ('unread', 'read'))
);
CREATE TABLE IF NOT EXISTS sent (
  message_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  tell_bot TEXT NOT NULL,
  tell_chat TEXT NOT NULL DEFAULT '',
  due INTEGER,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'read', 'reported'))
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
INSERT OR IGNORE INTO lease (one, holder, generation, heartbeat) VALUES (1, NULL, 0, 0);
`;
