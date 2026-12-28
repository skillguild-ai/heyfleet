// Offline re-export barrel for the verbatim pinned v0.5.2 and v0.6.0 release
// modules under ./releases/v0.5.2/ and ./releases/v0.6.0/ (zero imports from
// today's core/, zero runtime git calls).
// Not a test file (no .test.js suffix).

import * as store052 from './releases/v0.5.2/store.js';
import * as lease052 from './releases/v0.5.2/lease.js';
import * as directory052 from './releases/v0.5.2/directory.js';
import * as publisher052 from './releases/v0.5.2/publisher.js';
import * as receive052 from './releases/v0.5.2/receive.js';
import * as friends052 from './releases/v0.5.2/friends.js';
import * as outbox052 from './releases/v0.5.2/outbox.js';
import * as sent052 from './releases/v0.5.2/sent.js';
import * as wire052 from './releases/v0.5.2/wire.js';
import * as signature052 from './releases/v0.5.2/signature.js';

import * as store060 from './releases/v0.6.0/store.js';
import * as lease060 from './releases/v0.6.0/lease.js';
import * as directory060 from './releases/v0.6.0/directory.js';
import * as publisher060 from './releases/v0.6.0/publisher.js';
import * as receive060 from './releases/v0.6.0/receive.js';
import * as friends060 from './releases/v0.6.0/friends.js';
import * as outbox060 from './releases/v0.6.0/outbox.js';
import * as sent060 from './releases/v0.6.0/sent.js';
import * as wire060 from './releases/v0.6.0/wire.js';
import * as signature060 from './releases/v0.6.0/signature.js';

// Exact v0.6.0 store schema (before any version-of-other-side columns), for
// openStore upgrade tests.
export const SCHEMA_060 = `
CREATE TABLE friends (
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
  jobs_since INTEGER
);
CREATE TABLE cards (
  id TEXT PRIMARY KEY,
  created INTEGER,
  expires INTEGER,
  data BLOB,
  takes TEXT
);
CREATE TABLE pending (
  message_id TEXT PRIMARY KEY,
  kind TEXT,
  from_id TEXT,
  created INTEGER,
  expires INTEGER,
  data BLOB
);
CREATE TABLE messages (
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
  read_at INTEGER,
  start TEXT,
  start_at INTEGER,
  ended TEXT,
  ended_at INTEGER,
  result TEXT,
  removed INTEGER
);
CREATE TABLE sent (
  message_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  tell_bot TEXT NOT NULL,
  tell_chat TEXT NOT NULL DEFAULT '',
  due INTEGER,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'read', 'reported')),
  read_at INTEGER,
  start TEXT,
  start_at INTEGER,
  ended TEXT,
  ended_at INTEGER,
  result TEXT,
  removed INTEGER
);
CREATE TABLE refused (
  message_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  expires INTEGER NOT NULL,
  reason TEXT,
  PRIMARY KEY (message_id, from_id)
);
CREATE TABLE announced (
  message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  PRIMARY KEY (message_id, chat_id)
);
CREATE TABLE attempts (
  message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (message_id, chat_id, channel)
);
CREATE TABLE chats (
  chat_id TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  name TEXT NOT NULL,
  set_at INTEGER,
  UNIQUE (bot, name)
);
CREATE TABLE tickets (
  ticket TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
  result TEXT,
  created INTEGER
);
CREATE TABLE lease (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  holder TEXT,
  generation INTEGER NOT NULL,
  heartbeat INTEGER NOT NULL
);
INSERT OR IGNORE INTO lease (one, holder, generation, heartbeat) VALUES (1, NULL, 0, 0);
CREATE TABLE state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE audit (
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

export const v052 = Object.freeze({
  name: 'v0.5.2',
  openStore: store052.openStore,
  inTransaction: store052.inTransaction,
  Lease: lease052.Lease,
  makeCard: directory052.makeCard,
  readCard: directory052.readCard,
  storeCard: directory052.storeCard,
  getCard: directory052.getCard,
  cardKeys: directory052.cardKeys,
  sealMessage: publisher052.sealMessage,
  receiveBatch: receive052.receiveBatch,
  addFriend: friends052.addFriend,
  receiveHello: friends052.receiveHello,
  idText: friends052.idText,
  enqueue: outbox052.enqueue,
  listSent: sent052.listSent,
  encodeSigned: wire052.encodeSigned,
  signBoth: signature052.signBoth,
});

export const v060 = Object.freeze({
  name: 'v0.6.0',
  openStore: store060.openStore,
  inTransaction: store060.inTransaction,
  Lease: lease060.Lease,
  makeCard: directory060.makeCard,
  readCard: directory060.readCard,
  storeCard: directory060.storeCard,
  getCard: directory060.getCard,
  cardKeys: directory060.cardKeys,
  sealMessage: publisher060.sealMessage,
  receiveBatch: receive060.receiveBatch,
  addFriend: friends060.addFriend,
  receiveHello: friends060.receiveHello,
  idText: friends060.idText,
  enqueue: outbox060.enqueue,
  listSent: sent060.listSent,
  encodeSigned: wire060.encodeSigned,
  signBoth: signature060.signBoth,
});
