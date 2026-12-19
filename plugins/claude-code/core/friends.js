// Friend state of one identity (design.md "Friend states"; spec.md "Mutual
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
// accept before it calls in (issue 13); the publisher signs, seals and sends
// the outbox rows queued here (issue 14). Each call that writes runs in one
// transaction: the caller's, when one is open (lease.commit), else its own.
//
// Stored forms: friends.id and pending.from_id are the identity id as 26
// lowercase base32 characters (the Pub/Sub `to` attribute); friends.code is
// the 52-character friend code; request ids are 32 lowercase hex characters.
// A hello from a code not added yet is kept in `pending` with kind
// 'kept-hello' (hellos still waiting for their card are issue 13's rows).
// At most one per peer (the latest signed `created`), expired ones purged
// before another is stored, expiry capped at receipt + 7 days, and at most
// MAX_KEPT_HELLOS in all.
//
// Issue 13: a hello waiting for its card and a kept hello share the pending
// table's message_id key. When the card arrives, delete the waiting row
// first, in the same transaction, and then call receiveHello.

import { createHash, randomBytes } from 'node:crypto';
import { encodeBase32 } from './friend-code.js';
import { refusal } from './errors.js';
import { inTransaction } from './store.js';

export const NOT_FRIENDS = 'AGENT_MSG_NOT_FRIENDS';
export const MAX_KEPT_HELLOS = 1000;

const ID = 16;
const CODE = 32;
const KEPT = 'kept-hello';
const KEPT_MAX_MS = 7 * 24 * 60 * 60 * 1000;

const format = (message) => refusal('AGENT_MSG_FORMAT', message);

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

function row(store, peerId) {
  return store.db.prepare('SELECT * FROM friends WHERE id = ?').get(idText(peerId));
}

function keptRows(store, peerId) {
  return store.db
    .prepare('SELECT * FROM pending WHERE kind = ? AND from_id = ? ORDER BY created, message_id')
    .all(KEPT, idText(peerId));
}

function setFriend(store, peerId) {
  store.db.prepare(`UPDATE friends SET state = 'friend' WHERE id = ?`).run(idText(peerId));
}

const stale = (friend, created) => friend?.removed_at != null && created <= friend.removed_at;

function queue(store, { requestId, kind, to, request, senderCode, receiverCode, now }) {
  const payload = JSON.stringify({
    to: hex(to),
    request: hex(request),
    senderCode: hex(senderCode),
    receiverCode: hex(receiverCode),
  });
  store.db
    .prepare(
      `INSERT OR IGNORE INTO outbox (request_id, kind, payload, status, created)
       VALUES (?, ?, ?, 'pending', ?)`,
    )
    .run(requestId, kind, payload, now);
}

// One accept per (peer, hello request): a hello answered twice queues one row.
function queueAccept(store, { self, peerId, peerCode, request, now }) {
  const requestId = createHash('sha256')
    .update('agent-msg/1 accept')
    .update(peerId)
    .update(request)
    .digest()
    .subarray(0, ID)
    .toString('hex');
  queue(store, {
    requestId,
    kind: 'accept',
    to: peerId,
    request,
    senderCode: self.code,
    receiverCode: peerCode,
    now,
  });
}

export function addFriend(store, { self, peer, now = Date.now() } = {}) {
  self = checkSelf(self);
  const peerId = bytes(peer?.id, ID, 'peer.id');
  const peerCode = bytes(peer?.code, CODE, 'peer.code');
  return inTransaction(store, () => {
    const friend = row(store, peerId);
    if (friend?.state === 'friend') {
      if (friend.code !== codeText(peerCode)) {
        throw format('this friend has a different code; a key change is confirmed, not added');
      }
      return { outcome: 'already-friends', request: friend.outstanding_request ?? null };
    }
    const request = randomBytes(ID);
    store.db
      .prepare(
        `INSERT INTO friends (id, code, state, owner_added_at, outstanding_request)
         VALUES (?, ?, 'added', ?, ?)
         ON CONFLICT (id) DO UPDATE SET code = excluded.code, state = 'added',
           owner_added_at = excluded.owner_added_at,
           outstanding_request = excluded.outstanding_request`,
      )
      .run(idText(peerId), codeText(peerCode), now, hex(request));
    queue(store, {
      requestId: hex(request),
      kind: 'hello',
      to: peerId,
      request,
      senderCode: self.code,
      receiverCode: peerCode,
      now,
    });
    // A kept hello is never stale here: a removal drops kept hellos, and a
    // hello created before the removal is refused, not kept. The receiver
    // code is checked again in case our own code changed (issue 18).
    let outcome = 'added';
    for (const kept of keptRows(store, peerId)) {
      const data = JSON.parse(kept.data);
      const ok =
        kept.expires > now &&
        data.senderCode === hex(peerCode) &&
        data.receiverCode === hex(self.code);
      if (!ok) continue;
      outcome = 'friend';
      queueAccept(store, { self, peerId, peerCode, request: Buffer.from(data.request, 'hex'), now });
    }
    if (outcome === 'friend') setFriend(store, peerId);
    store.db.prepare('DELETE FROM pending WHERE kind = ? AND from_id = ?').run(KEPT, idText(peerId));
    return { outcome, request: hex(request) };
  });
}

export function removeFriend(store, { peerId, now = Date.now() } = {}) {
  peerId = bytes(peerId, ID, 'peerId');
  return inTransaction(store, () => {
    if (!row(store, peerId) && keptRows(store, peerId).length === 0) return { outcome: 'unknown' };
    store.db
      .prepare(
        `INSERT INTO friends (id, state, removed_at) VALUES (?, 'removed', ?)
         ON CONFLICT (id) DO UPDATE SET state = 'removed', owner_added_at = NULL,
           outstanding_request = NULL, removed_at = excluded.removed_at`,
      )
      .run(idText(peerId), now);
    // Kept hellos and notices waiting for the friendship (issue 13) go too.
    store.db
      .prepare(`DELETE FROM pending WHERE kind IN (?, 'waiting-notice') AND from_id = ?`)
      .run(KEPT, idText(peerId));
    store.db
      .prepare(
        `UPDATE outbox SET status = 'done', result = ?
         WHERE status = 'pending' AND kind IN ('hello', 'accept')
           AND json_extract(payload, '$.to') = ?`,
      )
      .run(JSON.stringify({ status: 'cancelled' }), hex(peerId));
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

export function receiveHello(store, { self, message, now = Date.now() } = {}) {
  self = checkSelf(self);
  const m = checkMessage(message, 'hello');
  return inTransaction(store, () => {
    const friend = row(store, m.from);
    const refused = precheck(self, m, friend, now);
    if (refused) return { outcome: refused };
    if (friend?.owner_added_at == null) {
      store.db.prepare('DELETE FROM pending WHERE kind = ? AND expires <= ?').run(KEPT, now);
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
          `INSERT INTO pending (message_id, kind, from_id, created, expires, data)
           VALUES (?, ?, ?, ?, ?, ?)`,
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
          }),
        );
      return { outcome: 'kept' };
    }
    if (friend.code !== codeText(m.senderCode)) return { outcome: 'code-mismatch' };
    const already = friend.state === 'friend';
    if (!already) setFriend(store, m.from);
    queueAccept(store, { self, peerId: m.from, peerCode: m.senderCode, request: m.request, now });
    return { outcome: already ? 'already-friends' : 'friend' };
  });
}

export function receiveAccept(store, { self, message, now = Date.now() } = {}) {
  self = checkSelf(self);
  const m = checkMessage(message, 'accept');
  return inTransaction(store, () => {
    const friend = row(store, m.from);
    const refused = precheck(self, m, friend, now);
    if (refused) return { outcome: refused };
    if (friend?.owner_added_at == null) return { outcome: 'not-added' };
    if (friend.code !== codeText(m.senderCode)) return { outcome: 'code-mismatch' };
    if (friend.outstanding_request !== hex(m.request)) return { outcome: 'unknown-request' };
    if (friend.state === 'friend') return { outcome: 'already-friends' };
    setFriend(store, m.from);
    return { outcome: 'friend' };
  });
}

export function isFriend(store, peerId) {
  return row(store, bytes(peerId, ID, 'peerId'))?.state === 'friend';
}

export function requireFriend(store, peerId) {
  if (!isFriend(store, peerId)) throw refusal(NOT_FRIENDS, 'not friends yet');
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
