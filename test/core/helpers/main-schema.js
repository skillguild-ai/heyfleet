// The store schema exactly as on main before issue 13 (git show origin/main:core/store.js,
// 2026-12-19): a store.db made by that version, for the upgrade test (issue 13 round 3, part 7).
// Not a test file.

export const MAIN_SCHEMA = `
CREATE TABLE IF NOT EXISTS friends (
  id TEXT PRIMARY KEY,
  code TEXT,
  pinned_keys BLOB,
  previous_keys BLOB,
  state TEXT,
  account_last_seen TEXT,
  owner_added_at INTEGER,
  removed_at INTEGER,
  outstanding_request TEXT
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
  to_bot TEXT,
  body TEXT,
  created INTEGER,
  expires INTEGER,
  account TEXT,
  outcome TEXT,
  state TEXT NOT NULL DEFAULT 'unread' CHECK (state IN ('unread', 'read'))
);
CREATE TABLE IF NOT EXISTS announced (
  message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  PRIMARY KEY (message_id, chat_id)
);
CREATE TABLE IF NOT EXISTS attempts (
  message_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (message_id, channel)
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
