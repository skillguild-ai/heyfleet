// Friend state of one identity (docs/design.md "Friend states"; spec.md "Mutual
// friend add" and "Remove a friend").
//
// A peer becomes a friend when the owner has added its code and one of these
// has arrived from it, naming both current codes and created after our last
// removal of it (any time if never removed): a hello, or an accept naming our
// current outstanding request. The order of the add and the hello does not
// matter. Once stored, the friendship is not recomputed; only a removal ends
// it, and the removal time makes every older hello or accept stale.
//
// This module works on the store only. The mailroom verifies a hello or
// accept before it calls in; the publisher signs, seals and sends
// the outbox rows queued here. Each call that writes runs in one
// transaction: the caller's, when one is open (lease.commit), else its own.
//
// Stored forms: friends.id and pending.from_id are the identity id as 26
// lowercase base32 characters (the Pub/Sub `to` attribute); friends.code is
// the 52-character friend code; request ids are 32 lowercase hex characters.
// A hello from a code not added yet is kept in `pending` with kind
// 'kept-hello' (hellos still waiting for their card are the receive loop's rows).
// At most one per peer (the latest signed `created`), expired ones purged
// in each round of the mailroom and before another is stored, expiry capped at receipt + 7 days, and at most
// MAX_KEPT_HELLOS in all.
//
// A hello waiting for its card and a kept hello share the pending
// table's message_id key. When the card arrives, delete the waiting row
// first, in the same transaction, and then call receiveHello.

import { createHash, randomBytes } from 'node:crypto';
import { encodeBase32, friendCode } from './friend-code.js';
import { refusal } from './errors.js';
import { inTransaction } from './store.js';
import { cardVersion, getCard, readCard, storeCard } from './directory.js';
import { isAccountLabel } from './wire.js';
import { parseVersion } from './version.js';

export const NOT_FRIENDS = 'HEYFLEET_NOT_FRIENDS';
export const MAX_KEPT_HELLOS = 1000;
export const ASK_AGAIN_MS = 6 * 60 * 60 * 1000;

const ID = 16;
const CODE = 32;
const KEPT = 'kept-hello';
const PENDING_ROTATE = 'pending-rotate';
const KEPT_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const ID_TEXT = /^[a-z2-7]{26}$/;
const CODE_TEXT = /^[A-Z2-7]{52}$/;
const KEY_PARTS = [
  ['x25519', 32],
  ['mlkem', 1184],
  ['ed25519', 32],
  ['mldsa', 1952],
];
const KEY_BLOB_LEN = KEY_PARTS.reduce((sum, [, n]) => sum + n, 0);
const CARD_ATTRS = Object.freeze({ v: '1', k: 'card' });

const format = (message) => refusal('HEYFLEET_FORMAT', message);

function bytes(value, length, name) {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw format(`${name} must be ${length} bytes`);
  }
  return Buffer.from(value);
}

const hex = (value) => Buffer.from(value).toString('hex');
const codeText = (code) => encodeBase32(code);

export function idText(idBytes) {
  return encodeBase32(bytes(idBytes, ID, 'id')).toLowerCase();
}

// The other way: 26 lowercase base32 characters back to the 16-byte id.
export function idFromText(text) {
  if (typeof text !== 'string' || !/^[a-z2-7]{26}$/.test(text)) throw format('id must be 26 lowercase base32 characters');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const out = Buffer.alloc(ID);
  let buffer = 0;
  let bits = 0;
  let at = 0;
  for (const ch of text) {
    buffer = ((buffer << 5) | alphabet.indexOf(ch)) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (buffer >> bits) & 0xff;
    }
  }
  return out;
}

function checkSelf(self) {
  return { id: bytes(self?.id, ID, 'self.id'), code: bytes(self?.code, CODE, 'self.code') };
}

function checkMessage(message, kind) {
  if (message === null || typeof message !== 'object') throw format('message must be an object');
  if (message.kind !== kind) throw format(`expected a ${kind}`);
  const p = message.payload;
  if (p === null || typeof p !== 'object') throw format('payload must be an object');
  for (const name of ['created', 'expires']) {
    if (!Number.isSafeInteger(message[name]) || message[name] < 0) {
      throw format(`${name} must be a non-negative safe integer`);
    }
  }
  return {
    from: bytes(message.from, ID, 'from'),
    to: bytes(message.to, ID, 'to'),
    id: bytes(message.id, ID, 'id'),
    created: message.created,
    expires: message.expires,
    request: bytes(p.request, ID, 'request'),
    senderCode: bytes(p.senderCode, CODE, 'senderCode'),
    receiverCode: bytes(p.receiverCode, CODE, 'receiverCode'),
  };
}

function peerIdText(peerId, name = 'peerId') {
  if (typeof peerId === 'string') {
    if (!ID_TEXT.test(peerId)) throw format(`${name} must be 16 bytes or 26 lowercase base32 characters`);
    return peerId;
  }
  return idText(bytes(peerId, ID, name));
}

export function encodeKeys(keys) {
  if (keys === null || typeof keys !== 'object') throw format('keys must be an object');
  return Buffer.concat(KEY_PARTS.map(([k, n]) => bytes(keys[k], n, `keys.${k}`)));
}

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

function matchingCard(store, id, code, now) {
  if (!code) return null;
  let card;
  try {
    card = getCard(store, { id }, { now });
  } catch {
    return null;
  }
  return card && card.code === code ? card : null;
}

function row(store, peerId) {
  return store.db.prepare('SELECT * FROM friends WHERE id = ?').get(idText(peerId));
}

function keptRows(store, peerId) {
  return store.db
    .prepare('SELECT * FROM pending WHERE kind = ? AND from_id = ? ORDER BY created, message_id')
    .all(KEPT, idText(peerId));
}

// A friendship recorded anew starts as ask (spec identity-and-friends "Each
// friend's jobs ask first or start at once") and drops any cached peer version
// from before; an existing friend keeps its setting and cached version. In an
// UPDATE every right side reads the row as it was.
const NEW_FRIEND_ASKS = `jobs = CASE WHEN state = 'friend' THEN jobs END,
         jobs_since = CASE WHEN state = 'friend' THEN jobs_since END,
         peer_version = CASE WHEN state = 'friend' THEN peer_version END,
         peer_version_at = CASE WHEN state = 'friend' THEN peer_version_at END,
         peer_version_removed_at = CASE WHEN state = 'friend' THEN peer_version_removed_at END`;

function setFriend(store, peerId, { code, keys, address, now = Date.now() } = {}) {
  const id = idText(peerId);
  const card = (!keys || address == null) ? matchingCard(store, id, code, now) : null;
  const pin = keys ?? card?.keys ?? null;
  const addr = address ?? card?.address ?? null;
  store.db
    .prepare(
      `UPDATE friends SET state = 'friend',
         pinned_keys = COALESCE(?, pinned_keys),
         address = COALESCE(?, address),
         ${NEW_FRIEND_ASKS}
       WHERE id = ?`,
    )
    .run(pin ? encodeKeys(pin) : null, addr, id);
}

const stale = (friend, created) => friend?.removed_at != null && created <= friend.removed_at;

const outboxPayload = ({ to, request, senderCode, receiverCode }) =>
  JSON.stringify({
    to: hex(to),
    request: hex(request),
    senderCode: hex(senderCode),
    receiverCode: hex(receiverCode),
  });

function queue(store, { requestId, kind, to, request, senderCode, receiverCode, now }) {
  store.db
    .prepare(
      `INSERT OR IGNORE INTO outbox (request_id, kind, payload, status, created)
       VALUES (?, ?, ?, 'pending', ?)`,
    )
    .run(requestId, kind, outboxPayload({ to, request, senderCode, receiverCode }), now);
}

// One accept per (peer, hello request): a repeated hello with the same
// request replaces the row as pending with both current codes and a new seq,
// so the mailroom notices and sends it at once.
function queueAccept(store, { self, peerId, peerCode, request, now }) {
  const requestId = createHash('sha256')
    .update('heyfleet/1 accept')
    .update(peerId)
    .update(request)
    .digest()
    .subarray(0, ID)
    .toString('hex');
  store.db
    .prepare(
      `INSERT OR REPLACE INTO outbox (request_id, kind, payload, status, result, created)
       VALUES (?, 'accept', ?, 'pending', NULL, ?)`,
    )
    .run(requestId, outboxPayload({ to: peerId, request, senderCode: self.code, receiverCode: peerCode }), now);
}

export function askAgain(store, { self, now = Date.now() } = {}) {
  self = checkSelf(self);
  return inTransaction(store, () => {
    const peers = store.db
      .prepare(`SELECT id, outstanding_request FROM friends WHERE state = 'added'`)
      .all();
    if (peers.length === 0) return { queued: 0 };
    const wanted = new Map();
    for (const friend of peers) {
      if (friend.outstanding_request) wanted.set(hex(idFromText(friend.id)), friend.outstanding_request);
    }
    if (wanted.size === 0) return { queued: 0 };
    const due = [];
    const hellos = store.db.prepare(
      `SELECT status, created, payload FROM outbox WHERE kind = 'hello' ORDER BY seq DESC`,
    );
    for (const entry of hellos.iterate()) {
      const payload = JSON.parse(entry.payload);
      const request = wanted.get(payload.to);
      if (request === undefined) continue;
      wanted.delete(payload.to);
      if (
        entry.status === 'done' &&
        payload.request === request &&
        typeof entry.created === 'number' &&
        now - entry.created >= ASK_AGAIN_MS
      ) {
        due.push({ ...payload, senderCode: hex(self.code) });
      }
      if (wanted.size === 0) break;
    }
    const insert = store.db.prepare(
      `INSERT INTO outbox (request_id, kind, payload, status, created)
       VALUES (?, 'hello', ?, 'pending', ?)`,
    );
    for (const payload of due) {
      insert.run(hex(randomBytes(ID)), JSON.stringify(payload), now);
    }
    return { queued: due.length };
  });
}

// An ask to this peer that is still unsent has no more use.
function cancelHellos(store, peerId) {
  store.db
    .prepare(
      `UPDATE outbox SET status = 'done', result = ?
       WHERE status = 'pending' AND kind = 'hello'
         AND json_extract(payload, '$.to') = ?`,
    )
    .run(JSON.stringify({ status: 'cancelled' }), hex(peerId));
}

// queued: when the user asked for this add, if it waited. A removal of the
// identity after that makes it void.
export function addFriend(store, { self, peer, now = Date.now(), queued } = {}) {
  self = checkSelf(self);
  const peerId = bytes(peer?.id, ID, 'peer.id');
  const peerCode = bytes(peer?.code, CODE, 'peer.code');
  return inTransaction(store, () => {
    const friend = row(store, peerId);
    if (friend?.removed_at > queued) return { outcome: 'cancelled', request: null };
    if (friend?.state === 'friend') {
      if (friend.code !== codeText(peerCode)) {
        throw format('this friend has a different code; a key change is confirmed, not added');
      }
      return { outcome: 'already-friends', request: friend.outstanding_request ?? null };
    }
    const request = randomBytes(ID);
    store.db
      .prepare(
        `INSERT INTO friends (id, code, pinned_keys, previous_keys, address, state, owner_added_at, outstanding_request, peer_version, peer_version_at, peer_version_removed_at)
         VALUES (?, ?, NULL, NULL, NULL, 'added', ?, ?, NULL, NULL, NULL)
         ON CONFLICT (id) DO UPDATE SET code = excluded.code,
           pinned_keys = NULL, previous_keys = NULL, address = NULL,
           state = 'added',
           owner_added_at = excluded.owner_added_at,
           outstanding_request = excluded.outstanding_request,
           peer_version = NULL, peer_version_at = NULL, peer_version_removed_at = NULL`,
      )
      .run(idText(peerId), codeText(peerCode), now, hex(request));
    cancelHellos(store, peerId);
    queue(store, {
      requestId: hex(request),
      kind: 'hello',
      to: peerId,
      request,
      senderCode: self.code,
      receiverCode: peerCode,
      now,
    });
    // A kept hello is not checked against the last removal: a removal drops kept
    // hellos, and a hello created before it is refused, not kept. Only a removal
    // that did no more than cancel an add notes no time: an older hello can come
    // in after it and counts here. The receiver
    // code is checked again in case our own code changed (a key rotation).
    let outcome = 'added';
    const keptVersions = [];
    for (const kept of keptRows(store, peerId)) {
      const data = JSON.parse(kept.data);
      const ok =
        kept.expires > now &&
        data.senderCode === hex(peerCode) &&
        data.receiverCode === hex(self.code);
      if (!ok) continue;
      outcome = 'friend';
      if (kept.sender_version !== null && kept.sender_version !== undefined) {
        keptVersions.push({ version: kept.sender_version, at: kept.created });
      }
      queueAccept(store, { self, peerId, peerCode, request: Buffer.from(data.request, 'hex'), now });
    }
    if (outcome === 'friend') {
      setFriend(store, peerId, { code: codeText(peerCode), keys: peer?.keys, address: peer?.address, now });
      for (const obs of keptVersions) {
        notePeerVersion(store, { peerId, version: obs.version, at: obs.at });
      }
    }
    store.db.prepare('DELETE FROM pending WHERE kind = ? AND from_id = ?').run(KEPT, idText(peerId));
    return { outcome, request: hex(request) };
  });
}

export function removeFriend(store, { peerId, now = Date.now() } = {}) {
  peerId = bytes(peerId, ID, 'peerId');
  return inTransaction(store, () => {
    if (!row(store, peerId) && keptRows(store, peerId).length === 0) return { outcome: 'unknown' };
    const id = idText(peerId);
    store.db
      .prepare(
        `INSERT INTO friends (id, state, removed_at) VALUES (?, 'removed', ?)
         ON CONFLICT (id) DO UPDATE SET state = 'removed', owner_added_at = NULL,
           outstanding_request = NULL, pinned_keys = NULL, previous_keys = NULL,
           address = NULL, jobs = NULL, jobs_since = NULL,
           peer_version = NULL, peer_version_at = NULL, peer_version_removed_at = NULL,
           removed_at = excluded.removed_at`,
      )
      .run(id, now);
    // The record of its messages and of ours to it stays, marked: its unread
    // ones were never read, no chat gets them, and nothing that comes later
    // counts for them. No due time is left in `sent`, so that an older version
    // on this store reports none of them as unread either (2026-12-25).
    store.db
      .prepare(`UPDATE messages SET state = 'read', removed = ? WHERE kind IN ('notice', 'end') AND from_id = ? AND state = 'unread'`)
      .run(now, id);
    store.db.prepare('UPDATE sent SET removed = ?, due = NULL WHERE to_id = ? AND removed IS NULL').run(now, id);
    // Kept hellos, waiting notices and pending rotations go.
    store.db
      .prepare(`DELETE FROM pending WHERE kind IN (?, 'waiting-notice', ?) AND from_id = ?`)
      .run(KEPT, PENDING_ROTATE, id);
    store.db
      .prepare(
        `UPDATE outbox SET status = 'done', result = ?
         WHERE status = 'pending' AND kind IN ('hello', 'accept', 'rotate', 'read', 'end')
           AND json_extract(payload, '$.to') = ?`,
      )
      .run(JSON.stringify({ status: 'cancelled' }), hex(peerId));
    // Our notices to it, sent or not, are marked: none may go out from here on,
    // also after a new add (neverAgain in core/sent.js). A mark and not the
    // time, because this store knows the order and a clock can be set back.
    store.db
      .prepare(
        `UPDATE outbox SET payload = json_set(payload, '$.receiverRemoved', 1)
         WHERE kind = 'notice' AND json_extract(payload, '$.to') = ?`,
      )
      .run(hex(peerId));
    return { outcome: 'removed' };
  });
}

// The checks every hello and accept goes through first, in this order.
function precheck(self, m, friend, now) {
  if (!m.to.equals(self.id) || !m.receiverCode.equals(self.code)) return 'not-for-us';
  if (m.expires <= now) return 'expired';
  if (stale(friend, m.created)) return 'stale';
  return null;
}

export function dropExpiredHellos(store, now) {
  store.db.prepare('DELETE FROM pending WHERE kind = ? AND expires <= ?').run(KEPT, now);
}

const normalizeStoredVersion = (version) =>
  version === null || version === undefined ? null : version === '' ? '' : (parseVersion(version) ?? '');

export function receiveHello(store, { self, message, now = Date.now(), keys, address, senderVersion = null } = {}) {
  self = checkSelf(self);
  const m = checkMessage(message, 'hello');
  const sv = normalizeStoredVersion(senderVersion);
  return inTransaction(store, () => {
    const friend = row(store, m.from);
    const refused = precheck(self, m, friend, now);
    if (refused) return { outcome: refused };
    if (friend?.owner_added_at == null) {
      dropExpiredHellos(store, now);
      const [kept] = keptRows(store, m.from);
      if (kept) {
        if (kept.message_id === hex(m.id)) return { outcome: 'kept' };
        if (m.created <= kept.created) return { outcome: 'superseded' };
        store.db.prepare('DELETE FROM pending WHERE message_id = ?').run(kept.message_id);
      } else {
        const { n } = store.db.prepare('SELECT count(*) AS n FROM pending WHERE kind = ?').get(KEPT);
        if (n >= MAX_KEPT_HELLOS) return { outcome: 'full' };
      }
      // A peer clock running ahead cannot stretch the kept hello.
      store.db
        .prepare(
          `INSERT INTO pending (message_id, kind, from_id, created, expires, data, sender_version)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          hex(m.id),
          KEPT,
          idText(m.from),
          m.created,
          Math.min(m.expires, now + KEPT_MAX_MS),
          JSON.stringify({
            request: hex(m.request),
            senderCode: hex(m.senderCode),
            receiverCode: hex(m.receiverCode),
            received: now,
          }),
          sv,
        );
      return { outcome: 'kept' };
    }
    if (friend.code !== codeText(m.senderCode)) return { outcome: 'code-mismatch' };
    const already = friend.state === 'friend';
    if (!already) setFriend(store, m.from, { code: friend.code, keys, address, now });
    if (sv !== null) notePeerVersion(store, { peerId: m.from, version: sv, at: m.created });
    queueAccept(store, { self, peerId: m.from, peerCode: m.senderCode, request: m.request, now });
    return { outcome: already ? 'already-friends' : 'friend' };
  });
}

export function receiveAccept(store, { self, message, now = Date.now(), keys, address, senderVersion = null } = {}) {
  self = checkSelf(self);
  const m = checkMessage(message, 'accept');
  const sv = normalizeStoredVersion(senderVersion);
  return inTransaction(store, () => {
    const friend = row(store, m.from);
    const refused = precheck(self, m, friend, now);
    if (refused) return { outcome: refused };
    if (friend?.owner_added_at == null) return { outcome: 'not-added' };
    if (friend.code !== codeText(m.senderCode)) return { outcome: 'code-mismatch' };
    if (friend.outstanding_request !== hex(m.request)) return { outcome: 'unknown-request' };
    if (friend.state === 'friend') {
      if (sv !== null) notePeerVersion(store, { peerId: m.from, version: sv, at: m.created });
      return { outcome: 'already-friends' };
    }
    setFriend(store, m.from, { code: friend.code, keys, address, now });
    if (sv !== null) notePeerVersion(store, { peerId: m.from, version: sv, at: m.created });
    return { outcome: 'friend' };
  });
}

// Records a verified non-duplicate message's version claim ('' for explicit
// absence) on a confirmed friend, tied to the friend row's local removed_at
// generation so an older 0.6.0 remover cannot leave stale data behind even
// when the peer's clock runs ahead. Legacy null metadata is a no-op.
export function notePeerVersion(store, { peerId, version, at } = {}) {
  const value = normalizeStoredVersion(version);
  if (value === null) return false;
  if (!Number.isSafeInteger(at)) throw new TypeError('at must be a safe integer');
  const id = peerIdText(peerId);
  return inTransaction(store, () => {
    const friend = store.db
      .prepare('SELECT state, removed_at, peer_version, peer_version_at, peer_version_removed_at FROM friends WHERE id = ?')
      .get(id);
    if (friend?.state !== 'friend') return false;
    const sameGen = (friend.peer_version_removed_at ?? null) === (friend.removed_at ?? null);
    if (sameGen && friend.peer_version_at !== null) {
      if (at < friend.peer_version_at) return false;
      if (at === friend.peer_version_at && !(friend.peer_version === '' && value !== '')) return false;
    }
    store.db
      .prepare('UPDATE friends SET peer_version = ?, peer_version_at = ?, peer_version_removed_at = ? WHERE id = ?')
      .run(value, at, friend.removed_at ?? null, id);
    return true;
  });
}

// Resolves a confirmed friend's current unverified Heyfleet version from the
// newest verified observation (matching card vs latest verified message on
// friends, compared by peer creation time). Returns { state, version } where
// state is 'known' | 'unknown' (no valid version received) | 'unseen' (no
// observation recorded).
export function peerVersion(store, peerId) {
  const id = peerIdText(peerId);
  const friend = store.db
    .prepare('SELECT state, code, removed_at, peer_version, peer_version_at, peer_version_removed_at FROM friends WHERE id = ?')
    .get(id);
  if (friend?.state !== 'friend') return { state: 'unseen', version: null };
  const cardObs = friend.code ? cardVersion(store, id, friend.code) : null;
  const msgObs =
    friend.peer_version !== null &&
    friend.peer_version_at !== null &&
    (friend.peer_version_removed_at ?? null) === (friend.removed_at ?? null)
      ? { version: friend.peer_version === '' ? '' : (parseVersion(friend.peer_version) ?? ''), created: friend.peer_version_at }
      : null;
  if (!cardObs && !msgObs) return { state: 'unseen', version: null };
  let chosen;
  if (cardObs && !msgObs) chosen = cardObs.version;
  else if (!cardObs && msgObs) chosen = msgObs.version;
  else if (cardObs.created > msgObs.created) chosen = cardObs.version;
  else if (msgObs.created > cardObs.created) chosen = msgObs.version;
  else chosen = cardObs.version !== '' ? cardObs.version : msgObs.version;
  return chosen !== '' ? { state: 'known', version: chosen } : { state: 'unknown', version: null };
}

export function isFriend(store, peerId) {
  return row(store, bytes(peerId, ID, 'peerId'))?.state === 'friend';
}

export function requireFriend(store, peerId) {
  if (!isFriend(store, peerId)) throw refusal(NOT_FRIENDS, 'not friends yet');
}

// ------------------------------------------------------------ jobs
//
// Whether the jobs of a friend ask the user first or start at once (spec
// identity-and-friends "Each friend's jobs ask first or start at once";
// design decision 15 of the change hand-over-jobs-with-trust-per-friend). Kept
// only here, never sent. Version 0.5.2 removes a friend without knowing the
// columns, so a setting from before the last removal counts as ask.

// The friend's id as 32 hex characters, as the log and the outbox name it, to
// its key in the table friends.
const rowId = (id) => {
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new TypeError('id must be 32 lowercase hex characters');
  return idText(Buffer.from(id, 'hex'));
};

// { jobs: 'ask' | 'at-once', since } for this friend (id as 32 hex
// characters); since is the time from which it starts at once, null for ask.
export function friendJobs(store, id) {
  return jobsOfRow(store, rowId(id));
}

function jobsOfRow(store, id) {
  const row = store.db
    .prepare(
      `SELECT jobs_since AS since FROM friends
       WHERE id = ? AND state = 'friend' AND jobs = 'at-once' AND jobs_since > COALESCE(removed_at, -1)`,
    )
    .get(id);
  return row ? { jobs: 'at-once', since: row.since } : { jobs: 'ask', since: null };
}

// Sets a friend (id as 32 hex characters) to 'ask' or 'at-once', with a row in
// the audit log. { outcome: 'changed' | 'unchanged' | 'not-a-friend' }.
export function setJobs(store, { id, start, now = Date.now() } = {}) {
  if (start !== 'ask' && start !== 'at-once') throw new TypeError("start must be 'ask' or 'at-once'");
  const key = rowId(id);
  return inTransaction(store, () => {
    const friend = store.db.prepare(`SELECT removed_at FROM friends WHERE id = ? AND state = 'friend'`).get(key);
    if (!friend) return { outcome: 'not-a-friend' };
    if (jobsOfRow(store, key).jobs === start) return { outcome: 'unchanged' };
    // After the last removal, also when the clock was set back since then.
    const since = Math.max(now, (friend.removed_at ?? -1) + 1);
    store.db.prepare('UPDATE friends SET jobs = ?, jobs_since = ? WHERE id = ?').run(start, since, key);
    store.audit({ direction: 'in', kind: 'jobs', from: id, outcome: start });
    return { outcome: 'changed' };
  });
}

export function getFriend(store, peerId) {
  const friend = row(store, bytes(peerId, ID, 'peerId'));
  if (!friend) return null;
  return {
    id: friend.id,
    code: friend.code ?? null,
    friend: friend.state === 'friend',
    ownerAddedAt: friend.owner_added_at ?? null,
    removedAt: friend.removed_at ?? null,
    outstandingRequest: friend.outstanding_request ?? null,
  };
}

export function keptHellos(store, peerId) {
  return keptRows(store, bytes(peerId, ID, 'peerId')).map((kept) => ({
    messageId: kept.message_id,
    request: JSON.parse(kept.data).request,
    created: kept.created,
    expires: kept.expires,
  }));
}

// The kept hellos that the owner can still answer by adding the code they
// name: unexpired, and meant for our current code (one meant for an older key
// of ours could not make the two friends). `received` is when this side kept
// it; a row written before 2026-12-25 has no such time and gives the hello's
// signed creation time.
// ownCode is this identity's current friend code, as text, or null when it
// cannot be read (a damaged identity): then nothing is left out for it.
export function addedYou(store, { ownCode = null, now = Date.now() } = {}) {
  const out = [];
  for (const kept of store.db
    .prepare('SELECT from_id, created, expires, data FROM pending WHERE kind = ? AND expires > ?')
    .all(KEPT, now)) {
    let data;
    try {
      data = JSON.parse(kept.data);
    } catch {
      continue;
    }
    if (typeof data?.receiverCode !== 'string' || typeof data.senderCode !== 'string') continue;
    if (ownCode !== null && codeText(Buffer.from(data.receiverCode, 'hex')) !== ownCode) continue;
    out.push({
      id: kept.from_id,
      code: codeText(Buffer.from(data.senderCode, 'hex')),
      received: typeof data.received === 'number' ? data.received : kept.created,
      expires: kept.expires,
    });
  }
  return out;
}

export function friendKeys(store, peerId) {
  const id = peerIdText(peerId);
  const friend = store.db.prepare('SELECT pinned_keys, previous_keys, address FROM friends WHERE id = ?').get(id);
  if (!friend) return null;
  return {
    pinned: decodeKeys(friend.pinned_keys),
    previous: decodeKeys(friend.previous_keys),
    address: friend.address ?? null,
  };
}

export function pinnedKeys(store, peerId, { now = Date.now() } = {}) {
  const id = peerIdText(peerId);
  const friend = store.db.prepare('SELECT code, pinned_keys FROM friends WHERE id = ?').get(id);
  if (!friend) return null;
  const pinned = decodeKeys(friend.pinned_keys);
  if (pinned) return pinned;
  const card = matchingCard(store, id, friend.code, now);
  return card ? card.keys : null;
}

export function pinnedAddress(store, peerId, { now = Date.now() } = {}) {
  const id = peerIdText(peerId);
  const friend = store.db.prepare('SELECT code, address FROM friends WHERE id = ?').get(id);
  if (!friend) return null;
  if (friend.address != null) return friend.address;
  const card = matchingCard(store, id, friend.code, now);
  return card ? card.address : null;
}

export function receiveRotate(store, { self, message, card, now = Date.now() } = {}) {
  const selfId = bytes(self?.id, ID, 'self.id');
  if (message === null || typeof message !== 'object' || message.kind !== 'rotate') {
    throw format('expected a rotate');
  }
  const from = bytes(message.from, ID, 'from');
  const to = bytes(message.to, ID, 'to');
  const id = bytes(message.id, ID, 'id');
  for (const name of ['created', 'expires']) {
    if (!Number.isSafeInteger(message[name]) || message[name] < 0) {
      throw format(`${name} must be a non-negative safe integer`);
    }
  }
  if (card === null || typeof card !== 'object') throw format('card must be an object');
  if (typeof card.code !== 'string' || !CODE_TEXT.test(card.code)) throw format('card.code must be a 52-character friend code');
  if (!Number.isSafeInteger(card.expires) || card.expires < 0) throw format('card.expires must be a non-negative safe integer');
  const encodedKeys = encodeKeys(card.keys);
  const fromId = idText(from);

  return inTransaction(store, () => {
    if (!to.equals(selfId)) return { outcome: 'not-for-us' };
    if (now >= message.expires || now >= card.expires) return { outcome: 'expired' };
    const friend = row(store, from);
    if (friend?.state !== 'friend') return { outcome: 'not-friends' };
    if (stale(friend, message.created)) return { outcome: 'stale' };
    if (card.code === friend.code) return { outcome: 'same-keys' };

    store.db.prepare('DELETE FROM pending WHERE kind = ? AND expires <= ?').run(PENDING_ROTATE, now);
    const existing = store.db
      .prepare('SELECT message_id, created FROM pending WHERE kind = ? AND from_id = ?')
      .get(PENDING_ROTATE, fromId);
    if (existing) {
      if (existing.message_id === hex(id)) return { outcome: 'pending' };
      if (message.created <= existing.created) return { outcome: 'superseded' };
      store.db.prepare('DELETE FROM pending WHERE kind = ? AND from_id = ?').run(PENDING_ROTATE, fromId);
    }
    const expires = Math.min(message.expires, card.expires, now + KEPT_MAX_MS);
    const data = JSON.stringify({
      code: card.code,
      address: card.address ?? null,
      account: card.account ?? null,
      cardCreated: card.created ?? null,
      cardExpires: card.expires,
      keys: encodedKeys.toString('base64'),
      cardData: card.data instanceof Uint8Array ? Buffer.from(card.data).toString('base64') : null,
    });
    store.db
      .prepare(
        `INSERT INTO pending (message_id, kind, from_id, created, expires, data)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(hex(id), PENDING_ROTATE, fromId, message.created, expires, data);
    return { outcome: 'pending' };
  });
}

// A pending rotation that an older version stored with an account label that is
// refused now (the rule came on 2026-12-22) counts as none.
const refusedNow = (data) => data.account != null && !isAccountLabel(data.account);

export function pendingRotations(store, { peerId, now = Date.now() } = {}) {
  const rows =
    peerId !== undefined
      ? store.db
          .prepare(
            `SELECT p.message_id, p.from_id, p.created, p.expires, p.data
             FROM pending p JOIN friends f ON f.id = p.from_id
             WHERE p.kind = ? AND p.from_id = ? AND p.expires > ? AND f.state = 'friend'
             ORDER BY p.created, p.message_id`,
          )
          .all(PENDING_ROTATE, peerIdText(peerId), now)
      : store.db
          .prepare(
            `SELECT p.message_id, p.from_id, p.created, p.expires, p.data
             FROM pending p JOIN friends f ON f.id = p.from_id
             WHERE p.kind = ? AND p.expires > ? AND f.state = 'friend'
             ORDER BY p.from_id, p.created, p.message_id`,
          )
          .all(PENDING_ROTATE, now);
  const out = [];
  for (const r of rows) {
    const data = JSON.parse(r.data);
    if (typeof data.cardExpires === 'number' && now >= data.cardExpires) continue;
    if (refusedNow(data)) continue;
    out.push({
      id: r.from_id,
      messageId: r.message_id,
      code: data.code,
      address: data.address ?? null,
      account: data.account ?? null,
      created: r.created,
      expires: r.expires,
    });
  }
  return out;
}

export function pendingRotateKeys(store, peerId, { now = Date.now() } = {}) {
  const id = peerIdText(peerId);
  const row = store.db
    .prepare(
      `SELECT p.expires, p.data FROM pending p JOIN friends f ON f.id = p.from_id
       WHERE p.kind = ? AND p.from_id = ? AND p.expires > ? AND f.state = 'friend'
       ORDER BY p.created DESC, p.message_id DESC LIMIT 1`,
    )
    .get(PENDING_ROTATE, id, now);
  if (!row) return null;
  const data = JSON.parse(row.data);
  if (typeof data.cardExpires === 'number' && now >= data.cardExpires) return null;
  const keys = decodeKeys(Buffer.from(data.keys, 'base64'));
  if (!keys) return null;
  return { keys, code: data.code, expires: row.expires };
}

export function confirmRotation(store, { code, now, clock = Date.now } = {}) {
  if (typeof code !== 'string') throw format('code must be a 52-character base32 friend code');
  const wanted = code.trim().toUpperCase();
  if (!CODE_TEXT.test(wanted)) throw format('code must be a 52-character base32 friend code');

  return inTransaction(store, () => {
    const at = now === undefined ? clock() : now;
    store.db.prepare('DELETE FROM pending WHERE kind = ? AND expires <= ?').run(PENDING_ROTATE, at);
    const rows = store.db
      .prepare('SELECT message_id, from_id, expires, data FROM pending WHERE kind = ? AND expires > ?')
      .all(PENDING_ROTATE, at);
    let found = null;
    for (const r of rows) {
      const data = JSON.parse(r.data);
      if (data.code === wanted && !refusedNow(data)) {
        found = { row: r, data };
        break;
      }
    }
    if (!found) return { outcome: 'not-found' };
    const { row: r, data } = found;
    if (typeof data.cardExpires === 'number' && at >= data.cardExpires) {
      store.db.prepare('DELETE FROM pending WHERE message_id = ? AND kind = ?').run(r.message_id, PENDING_ROTATE);
      return { outcome: 'not-found' };
    }
    const friend = store.db.prepare('SELECT * FROM friends WHERE id = ?').get(r.from_id);
    if (friend?.state !== 'friend') {
      store.db.prepare('DELETE FROM pending WHERE message_id = ? AND kind = ?').run(r.message_id, PENDING_ROTATE);
      return { outcome: 'not-found' };
    }
    const oldKeys = pinnedKeys(store, r.from_id, { now: at });
    const newKeysBlob = Buffer.from(data.keys, 'base64');
    if (decodeKeys(newKeysBlob) === null) throw format('pending rotation holds damaged keys');
    const prevBlob = oldKeys ? encodeKeys(oldKeys) : friend.pinned_keys ?? null;
    store.db
      .prepare(
        `UPDATE friends SET code = ?, pinned_keys = ?, previous_keys = ?, address = ? WHERE id = ?`,
      )
      .run(data.code, newKeysBlob, prevBlob, data.address ?? friend.address ?? null, r.from_id);
    if (typeof data.cardData === 'string') {
      const card = readCard({ data: Buffer.from(data.cardData, 'base64'), attributes: CARD_ATTRS });
      storeCard(store, card);
    }
    store.db.prepare('DELETE FROM pending WHERE kind = ? AND from_id = ?').run(PENDING_ROTATE, r.from_id);
    return {
      outcome: 'confirmed',
      id: r.from_id,
      code: data.code,
      previousCode: friend.code,
      address: data.address ?? friend.address ?? null,
      account: data.account ?? null,
    };
  });
}

// ------------------------------------------------------------ connect
//
// Two identities in one home folder belong to one owner, so connecting them
// (`heyfleet connect`, or the action connect of the tool friends) writes the
// friendship on both sides, with no hello and no accept. A new friend asks; a
// friend keeps its setting.

// Set while a rotate is not finished (core/rotate.js).
const PENDING_ROTATION = 'pending-rotation';

export const rotationPending = (store) =>
  store.db.prepare('SELECT 1 FROM state WHERE key = ?').get(PENDING_ROTATION) !== undefined;

// What connecting `peer` ({ id, keys, address }, as it is now) means for this
// store. The first that fits counts: rotation-pending, removed, address-taken
// (with the friend code to remove), already-friends; else connected, or
// updated when it is a friend with an older code, key or address. Only reads.
export function connectOutcome(store, { id, keys, address }, { now = Date.now() } = {}) {
  if (rotationPending(store)) return { outcome: 'rotation-pending' };
  const friend = row(store, id);
  const code = friendCode({ id, ...keys });
  if (friend ? friend.state === 'removed' : addCancelled(store, code)) return { outcome: 'removed' };
  const others = store.db.prepare(`SELECT id, code FROM friends WHERE state = 'friend' AND id <> ?`).all(idText(id));
  const taken = others.find((other) => pinnedAddress(store, other.id, { now }) === address);
  if (taken) return { outcome: 'address-taken', code: taken.code };
  if (friend?.state !== 'friend') return { outcome: 'connected' };
  const current =
    friend.code === code &&
    friend.address === address &&
    friend.pinned_keys !== null &&
    encodeKeys(keys).equals(friend.pinned_keys);
  return { outcome: current ? 'already-friends' : 'updated' };
}

// A remove before the peer's card came leaves no friends row, only the add it
// cancelled (core/tools.js). SQLite reads the JSON: its error quotes nothing.
function addCancelled(store, code) {
  const add = store.db
    .prepare(
      `SELECT json_extract(result, '$.status') AS status FROM outbox
       WHERE kind = 'add' AND json_extract(payload, '$.code') = ? ORDER BY seq DESC LIMIT 1`,
    )
    .get(code);
  return add?.status === 'cancelled';
}

// Makes the peer a friend in this store, or brings a friend up to date.
// `peer` is a function, so the peer is read inside the transaction; null says
// that it is not fit to connect now, and nothing is written. Queues no
// letter, and cancels an unsent hello to the peer. Notices that waited become
// mail at the mailroom's next settle.
export function connectFriend(store, { peer, now = Date.now() } = {}) {
  return inTransaction(store, () => {
    const them = peer();
    if (!them) return { outcome: 'not-ready' };
    const result = connectOutcome(store, them, { now });
    if (result.outcome !== 'connected' && result.outcome !== 'updated') return result;
    const id = idText(them.id);
    store.db
      .prepare(
        `INSERT INTO friends (id, code, pinned_keys, address, state, owner_added_at)
         VALUES (?, ?, ?, ?, 'friend', ?)
         ON CONFLICT (id) DO UPDATE SET code = excluded.code,
           previous_keys = CASE WHEN pinned_keys <> excluded.pinned_keys THEN pinned_keys ELSE previous_keys END,
           pinned_keys = excluded.pinned_keys,
           address = excluded.address,
           ${NEW_FRIEND_ASKS},
           state = 'friend',
           owner_added_at = COALESCE(owner_added_at, excluded.owner_added_at)`,
      )
      .run(id, friendCode({ id: them.id, ...them.keys }), encodeKeys(them.keys), them.address, now);
    store.db.prepare('DELETE FROM pending WHERE kind IN (?, ?) AND from_id = ?').run(KEPT, PENDING_ROTATE, id);
    cancelHellos(store, them.id);
    return result;
  });
}
