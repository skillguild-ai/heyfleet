// Pinned offline implementations of Heyfleet v0.5.2 and v0.6.0 wire readers,
// card builders, message sealers, and batch receivers (no git calls at runtime,
// so shallow CI checkouts run every compatibility assertion with zero skips).
// Derived directly from the v0.5.2 and v0.6.0 release trees.
// Not a test file (no .test.js suffix).

import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { encodeSigned, decodeSigned } from '../../../core/wire.js';
import { signBoth, verifyBoth } from '../../../core/signature.js';
import { seal, open } from '../../../core/seal.js';
import { friendCode, encodeBase32 } from '../../../core/friend-code.js';
import { cardKeys } from '../../../core/directory.js';
import { idText, encodeKeys } from '../../../core/friends.js';
import { resolveIdentity } from '../../../core/identity.js';
import { checkAccountProof } from '../../../core/account-proof.js';
import { isCleanText } from '../../../core/clean-text.js';
import { OLD_MAX_CODE_POINTS } from '../../../core/limits.js';
import { refusal } from '../../../core/errors.js';
import { pin, bindPubSub } from '../../../core/pinned.js';
import { SCHEMA_052 } from './schema-0.5.2.js';

const ID = 16;
const ED_SIG = 64;
const ML_SIG = 3309;
const ZERO_ID = Buffer.alloc(ID);
const DAY = 86_400_000;
const CARD_LIFETIME_MS = 30 * DAY;
const CARD_ATTRS = Object.freeze({ v: '1', k: 'card' });
const hex = (b) => Buffer.from(b).toString('hex');
const format = (msg) => refusal('HEYFLEET_FORMAT', msg);

// Exact v0.6.0 store schema (before any version-of-other-side columns).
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

function frame(parts) {
  return Buffer.concat(
    parts.flatMap((part) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(part.length);
      return [length, Buffer.from(part)];
    }),
  );
}

function unframe(data, count) {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const parts = [];
  let at = 0;
  while (at < buffer.length) {
    if (parts.length === count) throw format('extra bytes after parts');
    if (at + 4 > buffer.length) throw format('data ends early');
    const length = buffer.readUInt32BE(at);
    at += 4;
    if (at + length > buffer.length) throw format('data ends early');
    parts.push(buffer.subarray(at, at + length));
    at += length;
  }
  if (parts.length !== count) throw format(`expected ${count} framed parts`);
  return parts;
}

const KEY_PARTS = [
  ['x25519', 32],
  ['mlkem', 1184],
  ['ed25519', 32],
  ['mldsa', 1952],
];
const KEY_BLOB_LEN = KEY_PARTS.reduce((s, [, n]) => s + n, 0);

function decodeKeys(blob) {
  if (!(blob instanceof Uint8Array) || blob.length !== KEY_BLOB_LEN) return null;
  const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  const out = {};
  let at = 0;
  for (const [k, n] of KEY_PARTS) {
    out[k] = Buffer.from(buf.subarray(at, at + n));
    at += n;
  }
  return out;
}

function makeLegacyRelease({ name, schema, hasTakes, hasEnd, maxBodyCodePoints }) {
  const KINDS = new Set(hasEnd ? ['hello', 'accept', 'rotate', 'notice', 'read', 'end'] : ['hello', 'accept', 'rotate', 'notice', 'read']);

  function openLegacyStore(file) {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`BEGIN IMMEDIATE; ${schema}; INSERT OR IGNORE INTO lease (one, holder, generation, heartbeat) VALUES (1, NULL, 0, 0); COMMIT;`);
    return {
      file,
      db,
      close() {
        if (db.isOpen) db.close();
      },
      audit(entry) {
        db.prepare(
          `INSERT INTO audit (time, direction, id, kind, from_id, to_id, account, outcome, result)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(0, entry.direction, entry.id ?? null, entry.kind ?? null, entry.from ?? null, entry.to ?? null, entry.account ?? null, entry.outcome ?? null, entry.result ?? null);
      },
    };
  }

  function readCard({ data, attributes } = {}) {
    if (!(data instanceof Uint8Array)) throw format('card data must be bytes');
    if (attributes?.v !== CARD_ATTRS.v) throw format('attribute v must be 1');
    if (attributes?.k !== CARD_ATTRS.k) throw format('attribute k must be card');
    if (attributes.to !== undefined) throw format('a card must have no to attribute');
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const [signed, ed25519, mldsa] = unframe(buffer, 3);
    if (ed25519.length !== ED_SIG || mldsa.length !== ML_SIG) throw format('card signatures have the wrong length');
    const message = decodeSigned(signed);
    if (message.kind !== 'card') throw format('expected a card');
    const { address, ...keys } = message.payload;
    if (!verifyBoth(signed, { ed25519, mldsa }, keys)) {
      throw refusal('HEYFLEET_SIGNATURE', 'card signatures do not verify against its own keys');
    }
    const card = {
      id: idText(message.from),
      idBytes: Buffer.from(message.from),
      code: friendCode({ id: message.from, ...keys }),
      messageId: hex(message.id),
      address,
      account: message.account,
      created: message.created,
      expires: message.expires,
      keys,
      data: Buffer.from(buffer),
    };
    if (hasTakes) card.takes = typeof attributes.takes === 'string' ? attributes.takes : null;
    return card;
  }

  function makeCard({ identity, address, account, now, lifetimeMs = CARD_LIFETIME_MS, messageId, takes = 'long,jobs' } = {}) {
    identity = resolveIdentity(identity);
    const keys = cardKeys(identity);
    const signed = encodeSigned({
      kind: 'card',
      from: identity.id,
      to: ZERO_ID,
      id: messageId ?? randomBytes(ID),
      created: now,
      expires: now + lifetimeMs,
      account,
      payload: { address, ...keys },
    });
    const sig = signBoth(signed, { ed25519: identity.ed25519Seed, mldsa: identity.mldsaSeed });
    const data = frame([signed, sig.ed25519, sig.mldsa]);
    const attributes = hasTakes
      ? { ...CARD_ATTRS, ...(takes === null ? {} : { takes }) }
      : { ...CARD_ATTRS };
    return { data, attributes, card: readCard({ data, attributes }) };
  }

  function storeCard(store, card) {
    if (hasTakes) {
      store.db
        .prepare(
          `INSERT INTO cards (id, created, expires, data, takes) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET created = excluded.created, expires = excluded.expires, data = excluded.data, takes = excluded.takes`,
        )
        .run(card.id, card.created, card.expires, card.data, `${card.messageId} ${card.takes ?? ''}`);
    } else {
      store.db
        .prepare(
          `INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET created = excluded.created, expires = excluded.expires, data = excluded.data`,
        )
        .run(card.id, card.created, card.expires, card.data);
    }
    return { outcome: 'stored' };
  }

  function sealMessage({ identity, kind, to, messageId, created, expires, account, payload, idToken = null } = {}) {
    if (!KINDS.has(kind)) throw format(`${name} does not support kind ${kind}`);
    const signed = encodeSigned({ kind, from: identity.id, to: to.id, id: messageId, created, expires, account, payload });
    const signatures = signBoth(signed, { ed25519: identity.ed25519Seed, mldsa: identity.mldsaSeed });
    const token = idToken ? Buffer.from(idToken, 'utf8') : Buffer.alloc(0);
    const plaintext = frame([signed, signatures.ed25519, signatures.mldsa, token]);
    // Neither v0.5.2 nor v0.6.0 ever emits a heyfleet attribute.
    const attributes = { v: '1', k: kind, to: idText(to.id) };
    const publicKey = Buffer.concat([Buffer.from(to.keys.mlkem), Buffer.from(to.keys.x25519)]);
    return { data: seal(publicKey, attributes, plaintext), attributes, signed };
  }

  function seedFriend(store, peer, { address, now, state = 'friend', request = null } = {}) {
    const keys = cardKeys(peer);
    const id = idText(peer.id);
    const code = friendCode({ id: peer.id, ...keys });
    store.db
      .prepare(
        `INSERT INTO friends (id, code, pinned_keys, address, state, owner_added_at, outstanding_request)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET code = excluded.code, pinned_keys = excluded.pinned_keys,
           address = excluded.address, state = excluded.state, owner_added_at = excluded.owner_added_at,
           outstanding_request = excluded.outstanding_request`,
      )
      .run(id, code, state === 'friend' ? encodeKeys(keys) : null, state === 'friend' ? address : null, state, now, request);
  }

  function getStoredCard(store, id, now) {
    const row = store.db.prepare('SELECT data FROM cards WHERE id = ?').get(typeof id === 'string' ? id : idText(id));
    if (!row) return null;
    const card = readCard({ data: row.data, attributes: CARD_ATTRS });
    return { ...card, stale: now >= card.expires };
  }

  // Exact v0.5.2 / v0.6.0 receiveBatch: computes AAD from ONLY { v, k, to } while
  // receiving the caller's actual unmodified attributes object (with heyfleet intact).
  async function receiveBatch({ lease, pubsub, subscription, identity, batch, now, certs } = {}) {
    const stillMine = pin(lease);
    const google = bindPubSub(pubsub, stillMine);
    const store = lease.store;
    const current = resolveIdentity(identity);
    const selfId = idText(current.id);
    const selfCode = friendCode({ id: current.id, ...cardKeys(current) });
    const results = [];
    const ackIds = [];

    for (const message of batch) {
      const a = message?.attributes ?? {};
      let result = 'refused';
      let reason = null;
      let messageId = null;
      let kind = a.k ?? null;
      let from = null;

      try {
        if (a.v !== '1') {
          reason = 'version';
        } else if (!KINDS.has(a.k)) {
          reason = 'kind';
        } else if (a.to !== selfId) {
          reason = 'not-for-us';
        } else {
          // Exact v0.5.2 / v0.6.0 AAD extraction: only v, k, to.
          const ad = { v: a.v, k: a.k, to: a.to };
          let plaintext;
          try {
            plaintext = open(current.xwingSeed, ad, message.data);
          } catch {
            reason = 'cannot-open';
          }
          if (plaintext) {
            const parts = unframe(plaintext, 4);
            if (parts[1].length !== ED_SIG || parts[2].length !== ML_SIG) {
              reason = 'format';
            } else {
              const m = decodeSigned(parts[0]);
              messageId = hex(m.id);
              kind = m.kind;
              from = idText(m.from);
              if (m.kind !== a.k) {
                reason = 'kind';
              } else if (!Buffer.from(m.to).equals(current.id)) {
                reason = 'not-for-us';
              } else if (now >= m.expires) {
                reason = 'expired';
              } else if (m.kind === 'notice' && !hasEnd && m.payload.job === true) {
                // v0.5.2 rejects wake === 2 (job).
                reason = 'format';
              } else if (m.kind === 'notice' && maxBodyCodePoints !== null && [...m.payload.body].length > maxBodyCodePoints) {
                reason = 'text';
              } else {
                const { outcome: accountOutcome } = await checkAccountProof({
                  token: parts[3].length > 0 ? parts[3] : null,
                  signedBytes: parts[0],
                  label: m.account,
                  certs,
                  now: () => now,
                });
                const friend = store.db.prepare('SELECT * FROM friends WHERE id = ?').get(from);
                const sigOk = (keys) => verifyBoth(parts[0], { ed25519: parts[1], mldsa: parts[2] }, keys);

                if (m.kind === 'hello' || m.kind === 'accept') {
                  const card = getStoredCard(store, m.from, now);
                  if (!card || card.stale) {
                    reason = 'no-card';
                  } else if (card.code !== encodeBase32(m.payload.senderCode)) {
                    reason = 'no-matching-card';
                  } else if (!sigOk(card.keys)) {
                    reason = 'signature';
                  } else if (encodeBase32(m.payload.receiverCode) !== selfCode) {
                    reason = 'not-for-us';
                  } else {
                    lease.commit((s) => {
                      stillMine();
                      if (m.kind === 'hello') {
                        if (friend?.owner_added_at != null && friend.code === card.code) {
                          s.db
                            .prepare(`UPDATE friends SET state = 'friend', pinned_keys = COALESCE(?, pinned_keys), address = COALESCE(?, address) WHERE id = ?`)
                            .run(encodeKeys(card.keys), card.address, from);
                          reason = friend.state === 'friend' ? 'already-friends' : 'friend';
                        } else {
                          s.db
                            .prepare(`INSERT OR IGNORE INTO pending (message_id, kind, from_id, created, expires, data) VALUES (?, 'kept-hello', ?, ?, ?, ?)`)
                            .run(messageId, from, m.created, m.expires, JSON.stringify({ request: hex(m.payload.request), senderCode: hex(m.payload.senderCode), receiverCode: hex(m.payload.receiverCode) }));
                          reason = 'kept';
                        }
                      } else {
                        if (friend?.owner_added_at != null && friend.code === card.code && friend.outstanding_request === hex(m.payload.request)) {
                          s.db
                            .prepare(`UPDATE friends SET state = 'friend', pinned_keys = COALESCE(?, pinned_keys), address = COALESCE(?, address) WHERE id = ?`)
                            .run(encodeKeys(card.keys), card.address, from);
                          reason = friend.state === 'friend' ? 'already-friends' : 'friend';
                        } else {
                          reason = 'unknown-request';
                        }
                      }
                      if (reason !== 'unknown-request') {
                        s.db
                          .prepare(`INSERT INTO messages (message_id, kind, from_id, created, expires, account, outcome, wake, state) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'read')`)
                          .run(messageId, m.kind, from, m.created, m.expires, m.account, accountOutcome);
                        result = 'applied';
                      }
                    });
                  }
                } else if (m.kind === 'notice') {
                  const keys = friend?.state === 'friend' ? decodeKeys(friend.pinned_keys) : null;
                  if (!keys) {
                    reason = 'not-friends';
                  } else if (!sigOk(keys)) {
                    reason = 'signature';
                  } else if (!isCleanText(m.payload.body)) {
                    reason = 'text';
                  } else {
                    lease.commit((s) => {
                      stillMine();
                      const wakeByte = m.payload.job ? 2 : m.payload.wake ? 1 : 0;
                      s.db
                        .prepare(
                          `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state)
                           VALUES (?, 'notice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread')`,
                        )
                        .run(
                          messageId, from, m.payload.fromBot,
                          friend.address ? `${friend.address}/${m.payload.fromBot}` : null,
                          m.payload.toBot, m.payload.toChat ?? '', m.payload.replyTo, m.payload.body,
                          m.created, m.expires, m.account, accountOutcome, wakeByte,
                        );
                      result = 'stored';
                    });
                  }
                } else if (m.kind === 'read') {
                  const keys = friend?.state === 'friend' ? decodeKeys(friend.pinned_keys) : null;
                  if (!keys) {
                    reason = 'not-friends';
                  } else if (!sigOk(keys)) {
                    reason = 'signature';
                  } else {
                    lease.commit((s) => {
                      stillMine();
                      s.db.prepare('UPDATE friends SET reports_reading = 1 WHERE id = ?').run(from);
                      if (hasEnd) {
                        s.db.prepare(`UPDATE sent SET state = 'read', read_at = COALESCE(read_at, ?) WHERE message_id = ? AND to_id = ? AND removed IS NULL`).run(m.created, hex(m.payload.notice), from);
                      } else {
                        s.db.prepare(`UPDATE sent SET state = 'read' WHERE message_id = ? AND to_id = ?`).run(hex(m.payload.notice), from);
                      }
                      s.db
                        .prepare(`INSERT INTO messages (message_id, kind, from_id, created, expires, account, outcome, wake, state) VALUES (?, 'read', ?, ?, ?, ?, ?, 0, 'read')`)
                        .run(messageId, from, m.created, m.expires, m.account, accountOutcome);
                      result = 'applied';
                    });
                  }
                } else if (m.kind === 'rotate') {
                  const keys = friend?.state === 'friend' ? decodeKeys(friend.pinned_keys) : null;
                  if (!keys) {
                    reason = 'not-friends';
                  } else if (!sigOk(keys)) {
                    reason = 'signature';
                  } else {
                    const cardData = frame([m.payload.card, m.payload.ed25519, m.payload.mldsa]);
                    const newCard = readCard({ data: cardData, attributes: CARD_ATTRS });
                    if (now >= newCard.expires) {
                      reason = 'expired';
                    } else if (newCard.code === friend.code) {
                      reason = 'same-keys';
                    } else {
                      lease.commit((s) => {
                        stillMine();
                        s.db
                          .prepare(`INSERT INTO pending (message_id, kind, from_id, created, expires, data) VALUES (?, 'pending-rotate', ?, ?, ?, ?)`)
                          .run(messageId, from, m.created, newCard.expires, JSON.stringify({ code: newCard.code }));
                        s.db
                          .prepare(`INSERT INTO messages (message_id, kind, from_id, created, expires, account, outcome, wake, state) VALUES (?, 'rotate', ?, ?, ?, ?, ?, 0, 'read')`)
                          .run(messageId, from, m.created, m.expires, m.account, accountOutcome);
                        result = 'applied';
                        reason = 'pending';
                      });
                    }
                  }
                } else if (m.kind === 'end' && hasEnd) {
                  const keys = friend?.state === 'friend' ? decodeKeys(friend.pinned_keys) : null;
                  if (!keys) {
                    reason = 'not-friends';
                  } else if (!sigOk(keys)) {
                    reason = 'signature';
                  } else if (!isCleanText(m.payload.result)) {
                    reason = 'text';
                  } else {
                    lease.commit((s) => {
                      stillMine();
                      const jobId = hex(m.payload.notice);
                      const job = s.db
                        .prepare(
                          `UPDATE sent SET state = 'read', ended = ?, ended_at = ?, result = ?, start = ?, start_at = ?
                           WHERE message_id = ? AND to_id = ? AND ended IS NULL AND removed IS NULL
                           RETURNING tell_bot, tell_chat`,
                        )
                        .get(m.payload.outcome, m.created, m.payload.result, m.payload.start, m.payload.startAt === 0 ? null : m.payload.startAt, jobId, from);
                      if (job) {
                        s.db
                          .prepare(
                            `INSERT INTO messages (message_id, kind, from_id, to_bot, to_chat, body, created, expires, account, outcome, wake, state, ended, result, start, start_at)
                             VALUES (?, 'end', ?, ?, ?, ?, ?, ?, ?, ?, 0, 'unread', ?, ?, ?, ?)`,
                          )
                          .run(
                            `end-${jobId}`, from, job.tell_bot, job.tell_chat, m.payload.result,
                            m.created, m.expires, m.account, accountOutcome,
                            m.payload.outcome, m.payload.result, m.payload.start, m.payload.startAt === 0 ? null : m.payload.startAt,
                          );
                      }
                      result = 'applied';
                    });
                  }
                }
              }
            }
          }
        }
      } catch (err) {
        reason = err?.code ?? 'error';
      }

      if (typeof message?.ackId === 'string' && message.ackId) ackIds.push(message.ackId);
      results.push({ ackId: message?.ackId, result, reason, messageId, kind, from });
    }

    if (ackIds.length > 0) {
      stillMine();
      await lease.ack(() => google.acknowledge(subscription, ackIds));
    }
    return { results };
  }

  return { name, schema, openStore: openLegacyStore, makeCard, readCard, storeCard, sealMessage, seedFriend, receiveBatch };
}

export const v052 = makeLegacyRelease({
  name: 'v0.5.2',
  schema: SCHEMA_052,
  hasTakes: false,
  hasEnd: false,
  maxBodyCodePoints: OLD_MAX_CODE_POINTS,
});

export const v060 = makeLegacyRelease({
  name: 'v0.6.0',
  schema: SCHEMA_060,
  hasTakes: true,
  hasEnd: true,
  maxBodyCodePoints: null,
});

// Helper to verify hash stability (no-op import guard).
export const legacyHash = (buf) => createHash('sha256').update(buf).digest('hex');
