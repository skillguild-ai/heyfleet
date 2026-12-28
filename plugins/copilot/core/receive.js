// The mailroom's receive loop (docs/design.md "Mailroom: one per identity" Pull
// loop, "Wire format v1" receiver checks, "On each machine" Receive order,
// "Friend states"; spec message-delivery "Stored before acknowledged").
//
// For each pulled message, in this order:
// 1. Verify, writing nothing: attributes v, k and to; open the seal; decode
//    the signed bytes; the signed kind and receiver; expiry; the sender's
//    keys (for a notice, rotate, read or end the ones pinned for that friend;
//    for a notice of a peer that is added but not a friend yet, its stored
//    card, if there is one; for a hello or accept, the newest card, if it is
//    current); both signatures; the text rule of a notice or an end; the
//    account proof. The time is read for each message.
// 2. One transaction, under the lease's pinned generation, with the time read
//    again after the write lock is taken and the expiry checked again: a
//    duplicate is found by its message id; else the notice is stored, or
//    waits for the friendship, or the hello or accept goes to
//    core/friends.js (friendship and owed accept together, and the waiting
//    notices of a new friend become mail), or a hello or accept whose card
//    has not arrived waits; and one audit line. A permanent refusal gets only
//    its audit line (and, for a verified notice from a sender not added, or
//    one signed with a friend's new keys that wait for a confirm, a row in
//    `refused`, so a redelivery is refused again).
// 3. Acknowledge every message but those that failed for a temporary reason
//    (a busy or broken store, the account-proof check throwing) or that the
//    batch's time budget left unhandled: Google delivers those again. Then
//    runInbox tells onError why messages failed, once for each new problem.
//
// A crash before the commit leaves nothing, and Google delivers again; a
// crash after it finds the message id stored, so the redelivery is a
// duplicate and is acknowledged.
//
// The lease generation is pinned when the work starts and checked before
// every commit, pull and acknowledgement, and before each HTTP attempt of a
// pull or acknowledgement (the `guard` of core/pubsub.js, given to every call
// by bindPubSub in core/pinned.js): a former holder
// never talks to Pub/Sub again.
//
// Waiting rows in `pending`:
// - waiting-hello, waiting-accept: the opened plaintext, unverified, until a
//   current card of the sender is stored. settleWaiting then verifies it and
//   deletes the waiting row before it calls receiveHello or receiveAccept, in
//   the same transaction, because a kept hello uses the same message id.
//   The row's capped expiry goes with it. Anybody who can publish can send one,
//   so at most MAX_WAITING_LETTERS wait, none over MAX_WAITING_LETTER_BYTES.
// - waiting-notice: a notice from a sender the owner has added but that is
//   not a friend yet (Pub/Sub does not keep order). It becomes mail in the
//   transaction that makes the friendship, after its check against the
//   friend's card.
//
// Rotation: a rotate from a friend is verified against the friend's
// pinned keys (outer) and the new keys inside its carried card (inner), then
// stored in `pending` ('pending-rotate') and recorded in `messages` as read
// until the owner confirms. Opening tries the current X-Wing seed first and
// falls back to identity.previous.xwingSeed when present.

import { routeChat, currentFallback } from './chats.js';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeSigned, KINDS as WIRE_KINDS } from './wire.js';
import { verifyBoth } from './signature.js';
import { open } from './seal.js';
import { checkAccountProof } from './account-proof.js';
import { isCleanText } from './clean-text.js';
import { encodeBase32, friendCodeRaw } from './friend-code.js';
import { resolveIdentity } from './identity.js';
import { LEASE_LOST } from './lease.js';
import { pin, bindPubSub } from './pinned.js';
import {
  idText,
  isFriend,
  getFriend,
  friendKeys,
  pinnedKeys,
  pinnedAddress,
  pendingRotateKeys,
  askAgain,
  dropExpiredHellos,
  receiveHello,
  receiveAccept,
  receiveRotate,
  notePeerVersion,
  MAX_KEPT_HELLOS,
} from './friends.js';
import { cardKeys, getCard, readCard } from './directory.js';
import { parseVersion, VERSION_ATTR } from './version.js';
import { ACK_DEADLINE_SECONDS, MAX_PULL_TIMEOUT_MS, backoffMs } from './pubsub.js';
import { endId, noteEnd, noteRead, reportUnread } from './sent.js';
import { DEFAULT_TAKEOVER_MS } from './lease.js';
import { refusal } from './errors.js';
import { messageProblem, newProblems, problemText } from './problems.js';

export const RESULTS = Object.freeze({
  STORED: 'stored',
  APPLIED: 'applied',
  WAITING: 'waiting',
  DUPLICATE: 'duplicate',
  REFUSED: 'refused',
  TEMPORARY: 'temporary',
});

export const MAX_WAITING_NOTICES_PER_PEER = 50;
export const MAX_WAITING_NOTICES = MAX_KEPT_HELLOS;
export const MAX_WAITING_LETTERS = MAX_KEPT_HELLOS; // hellos and accepts together
// A real one: under 4 KB, and a Google ID token of about 1 KB.
export const MAX_WAITING_LETTER_BYTES = 8 * 1024;
export const BATCH_BUDGET_MS = DEFAULT_TAKEOVER_MS;

const KINDS = new Set(['hello', 'accept', 'rotate', 'notice', 'read', 'end']);
const WAITING_KIND = { hello: 'waiting-hello', accept: 'waiting-accept' };
const WAITING_NOTICE = 'waiting-notice';
const PENDING_ROTATE = 'pending-rotate';
const WAIT_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const ED_SIG = 64;
const ML_SIG = 3309;
const CARD_ATTRS = Object.freeze({ v: '1', k: 'card' });
// Outcomes of core/friends.js that refuse the message.
const FRIEND_REFUSALS = new Set(['stale', 'code-mismatch', 'not-for-us', 'expired', 'not-added', 'unknown-request', 'full']);
const ROTATE_REFUSALS = new Set(['not-for-us', 'expired', 'not-friends', 'stale', 'same-keys']);

const hex = (value) => Buffer.from(value).toString('hex');
const format = (message) => refusal('HEYFLEET_FORMAT', message);

function frame(parts) {
  return Buffer.concat(
    parts.flatMap((part) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(part.length);
      return [length, part];
    }),
  );
}

function selfOf(identity, fallback) {
  const current = resolveIdentity(identity);
  const keys = cardKeys(current);
  const id = Buffer.from(current.id);
  return {
    id,
    idText: idText(id),
    code: friendCodeRaw({ id, ...keys }),
    xwingSeed: current.xwingSeed,
    previousXwingSeed: current.previous?.xwingSeed ?? null,
    fallback: () => currentFallback(fallback),
  };
}

function commitPinned(lease, stillMine, fn) {
  return lease.commit((store) => {
    stillMine();
    return fn(store);
  });
}

function clockOf(now, clock) {
  return now === undefined ? clock : () => now;
}

// plaintext = bytes signed ‖ bytes Ed25519 sig ‖ bytes ML-DSA sig ‖ bytes token
function unframe(data) {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const parts = [];
  let at = 0;
  while (at < buffer.length) {
    if (parts.length === 4) throw format('extra bytes after the token');
    if (at + 4 > buffer.length) throw format('plaintext ends early');
    const length = buffer.readUInt32BE(at);
    at += 4;
    if (at + length > buffer.length) throw format('plaintext ends early');
    parts.push(buffer.subarray(at, at + length));
    at += length;
  }
  if (parts.length !== 4) throw format('plaintext must hold signed bytes, two signatures and a token');
  if (parts[1].length !== ED_SIG || parts[2].length !== ML_SIG) throw format('signatures have the wrong length');
  return parts;
}

class Refused {
  // record: for a verified notice from a sender not added, or one signed with
  // new keys that wait for a confirm, the row that makes the refusal last
  // ({ messageId, from, expires, reason }).
  constructor(reason, record = null) {
    this.reason = reason;
    this.record = record;
  }
}

// A hello or accept whose sender has no current card in settleWaiting.
const NO_CARD_YET = Symbol('no current card yet');

function refuseOnDecode(error) {
  if (error?.code === 'HEYFLEET_LIFETIME') return new Refused('lifetime');
  if (error?.code === 'HEYFLEET_FORMAT' || error?.code === 'HEYFLEET_UTF8') return new Refused('format');
  throw error;
}

function decodeParts(plaintext) {
  const parts = unframe(plaintext);
  return { parts, m: decodeSigned(parts[0]) };
}

const signaturesOk = (parts, keys) => verifyBoth(parts[0], { ed25519: parts[1], mldsa: parts[2] }, keys);
const sameKeys = (a, b) =>
  a !== null && b !== null && ['x25519', 'mlkem', 'ed25519', 'mldsa'].every((k) => Buffer.from(a[k]).equals(Buffer.from(b[k])));

// Only a current card makes a hello or accept count (docs/design.md "Friend states").
function currentCard(store, id, now) {
  const card = getCard(store, { id }, { now });
  return card && now < card.expires ? card : null;
}

async function accountProof(parts, m, certs, now) {
  const { outcome } = await checkAccountProof({
    token: parts[3].length > 0 ? parts[3] : null,
    signedBytes: parts[0],
    label: m.account,
    certs,
    now: () => now,
  });
  return outcome;
}

// The keys of a notice's sender, by friend state:
// - not added: refused not-friends; recorded when it verifies against the
//   sender's card;
// - added, not a friend yet: it waits, checked now when a card is stored;
// - a friend: the keys pinned for that friend (falling back to a matching card
//   for rows from before keys were pinned), so an unconfirmed newer card in
//   `cards` never unpins it.
async function checkNotice(store, parts, m, info, now, certs) {
  const friend = getFriend(store, m.from);
  if (friend?.ownerAddedAt == null) {
    const card = getCard(store, { id: m.from }, { now });
    const verified = card !== null && signaturesOk(parts, card.keys);
    return new Refused('not-friends', verified ? { messageId: info.messageId, from: info.from, expires: m.expires } : null);
  }
  if (friend.friend) {
    const keys = pinnedKeys(store, m.from, { now });
    if (!keys) return new Refused('no-matching-card');
    if (!signaturesOk(parts, keys)) {
      const pending = pendingRotateKeys(store, m.from, { now });
      const record =
        pending !== null && signaturesOk(parts, pending.keys)
          ? { messageId: info.messageId, from: info.from, expires: Math.max(m.expires, pending.expires), reason: 'signature' }
          : null;
      return new Refused('signature', record);
    }
    if (!isCleanText(m.payload.body)) return new Refused('text');
    info.accountOutcome = await accountProof(parts, m, certs, now);
    const addr = pinnedAddress(store, m.from, { now });
    return {
      m,
      verified: true,
      address: addr ? `${addr}/${m.payload.fromBot}` : null,
      verifiedCode: friend.code,
      verifiedKeys: keys,
      parts,
    };
  }
  const card = getCard(store, { id: m.from }, { now });
  if (card && card.code !== friend.code) return new Refused('no-matching-card');
  if (card) {
    if (!signaturesOk(parts, card.keys)) return new Refused('signature');
    if (!isCleanText(m.payload.body)) return new Refused('text');
  }
  info.accountOutcome = await accountProof(parts, m, certs, now);
  return {
    m,
    verified: card !== null,
    address: card ? `${card.address}/${m.payload.fromBot}` : null,
    verifiedCode: card ? friend.code : null,
    verifiedKeys: card ? card.keys : null,
    parts,
  };
}

async function checkRotate(store, parts, m, info, now, certs) {
  const friend = getFriend(store, m.from);
  if (!friend?.friend) return new Refused('not-friends');
  const keys = pinnedKeys(store, m.from, { now });
  if (!keys) return new Refused('no-matching-card');
  if (!signaturesOk(parts, keys)) {
    // A redelivery of an already-applied rotate after confirmation was signed
    // with the previous keys; recognize it as a duplicate only when it verifies
    // against previous_keys and matches the recorded rotate row.
    const prev = friendKeys(store, m.from)?.previous;
    const seen = prev && store.db
      .prepare(`SELECT 1 FROM messages WHERE message_id = ? AND kind = 'rotate' AND from_id = ?`)
      .get(info.messageId, info.from);
    if (!seen || !signaturesOk(parts, prev)) return new Refused('signature');
    info.accountOutcome = await accountProof(parts, m, certs, now);
    return { m, card: null, duplicatePrev: true };
  }
  let card;
  try {
    const data = frame([m.payload.card, m.payload.ed25519, m.payload.mldsa]);
    card = readCard({ data, attributes: CARD_ATTRS });
  } catch (error) {
    if (error?.code === 'HEYFLEET_SIGNATURE') return new Refused('signature');
    return refuseOnDecode(error);
  }
  if (now >= card.expires) return new Refused('expired');
  if (card.code === friend.code) return new Refused('same-keys');
  info.accountOutcome = await accountProof(parts, m, certs, now);
  return { m, card, verifiedCode: friend.code, verifiedKeys: keys, parts };
}

// A `read` or an `end` comes from a friend and is checked against its pinned
// keys; the result of an end follows the text rule of a body.
async function checkFromFriend(store, parts, m, info, now, certs) {
  const friend = getFriend(store, m.from);
  if (!friend?.friend) return new Refused('not-friends');
  const keys = pinnedKeys(store, m.from, { now });
  if (!keys) return new Refused('no-matching-card');
  if (!signaturesOk(parts, keys)) return new Refused('signature');
  if (m.kind === 'end' && !isCleanText(m.payload.result)) return new Refused('text');
  info.accountOutcome = await accountProof(parts, m, certs, now);
  return { m, verifiedCode: friend.code, verifiedKeys: keys, parts };
}

// Checks the opened plaintext of a message of kind `kind`. Fills `info` as it
// learns. Returns a Refused; { waiting: true, m } (a hello or accept with no
// current card, when allowed; else NO_CARD_YET); { m, verified, address } for
// a notice; { m } and the keys it was checked with for a read or an end; { m, card } for a rotate; or { m, card } for a hello or accept.
async function check(store, self, plaintext, kind, info, now, certs, { allowWaiting }) {
  let parts;
  let m;
  try {
    ({ parts, m } = decodeParts(plaintext));
  } catch (error) {
    return refuseOnDecode(error);
  }
  info.messageId = hex(m.id);
  info.kind = m.kind;
  info.from = idText(m.from);
  info.account = m.account;
  if (m.kind === 'notice') info.toBot = m.payload.toBot;
  if (m.kind !== kind) return new Refused('kind');
  if (!Buffer.from(m.to).equals(self.id)) return new Refused('not-for-us');
  if (m.kind !== 'notice') info.toBot = self.idText;
  if (now >= m.expires) return new Refused('expired');
  if (m.kind === 'rotate') return checkRotate(store, parts, m, info, now, certs);
  if (m.kind === 'notice') return checkNotice(store, parts, m, info, now, certs);
  if (m.kind === 'read' || m.kind === 'end') return checkFromFriend(store, parts, m, info, now, certs);

  const card = currentCard(store, m.from, now);
  if (!card) return allowWaiting ? { waiting: true, m } : NO_CARD_YET;
  if (card.code !== encodeBase32(m.payload.senderCode)) return new Refused('no-matching-card');
  if (!signaturesOk(parts, card.keys)) return new Refused('signature');
  info.accountOutcome = await accountProof(parts, m, certs, now);
  return { m, card };
}

async function verifyMessage(store, self, message, now, certs, info) {
  const a = message?.attributes ?? {};
  // Nobody signed the attribute: only a kind that we know goes into the log.
  if (typeof a.k === 'string' && Object.hasOwn(WIRE_KINDS, a.k)) info.kind = a.k;
  // Unsigned display-only version claim; missing or invalid becomes '' (no valid version received).
  info.senderVersion = parseVersion(a[VERSION_ATTR]) ?? '';
  if (a.v !== '1') return new Refused('version');
  if (!KINDS.has(a.k)) return new Refused('kind');
  if (a.to !== self.idText) return new Refused('not-for-us');
  const ad = { v: a.v, k: a.k, to: a.to };
  let plaintext;
  try {
    plaintext = open(self.xwingSeed, ad, message.data);
  } catch {
    if (!self.previousXwingSeed) return new Refused('cannot-open');
    try {
      plaintext = open(self.previousXwingSeed, ad, message.data);
    } catch {
      return new Refused('cannot-open');
    }
  }
  const checked = await check(store, self, plaintext, a.k, info, now, certs, { allowWaiting: true });
  if (!(checked instanceof Refused)) checked.plaintext = plaintext;
  return checked;
}

// ------------------------------------------------------------ the commit

function isKnown(store, messageId) {
  return (
    store.db.prepare('SELECT 1 FROM messages WHERE message_id = ?').get(messageId) !== undefined ||
    store.db.prepare('SELECT 1 FROM pending WHERE message_id = ?').get(messageId) !== undefined
  );
}

// Records the account last seen for a known peer; returns the audit note
// when it changed.
function noteAccount(store, from, account) {
  const row = store.db.prepare('SELECT account_last_seen FROM friends WHERE id = ?').get(from);
  if (!row) return '';
  store.db.prepare('UPDATE friends SET account_last_seen = ? WHERE id = ?').run(account, from);
  const old = row.account_last_seen;
  return old != null && old !== account ? `; account changed from ${old} to ${account}` : '';
}

function audit(store, info, result) {
  store.audit({
    direction: 'in',
    id: info.messageId,
    kind: info.kind,
    from: info.from,
    to: info.toBot,
    account: info.account,
    outcome: info.accountOutcome,
    result,
  });
}

function refuse(store, info, reason, record = null) {
  if (record) {
    store.db
      .prepare('INSERT OR IGNORE INTO refused (message_id, from_id, expires, reason) VALUES (?, ?, ?, ?)')
      .run(record.messageId, record.from, record.expires, record.reason ?? reason);
  }
  audit(store, info, `refused: ${reason}`);
  return { result: RESULTS.REFUSED, reason };
}

function insertMessage(store, m, info, extra) {
  const senderVersion = extra.senderVersion ?? null;
  store.db
    .prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body,
                             created, expires, account, outcome, wake, state, ended, result, start, start_at, sender_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      extra.messageId ?? info.messageId,
      m.kind,
      info.from,
      extra.fromBot ?? null,
      extra.address ?? null,
      extra.toBot ?? null,
      extra.toChat ?? null,
      extra.replyTo ?? null,
      extra.body ?? null,
      m.created,
      m.expires,
      m.account,
      info.accountOutcome,
      // The wire's byte: 2 a job, 1 expects something, 0 for information.
      extra.job ? 2 : extra.wake ? 1 : 0,
      extra.state,
      extra.ended ?? null,
      extra.result ?? null,
      extra.start ?? null,
      extra.startAt ?? null,
      senderVersion,
    );
}

// A notice no chat is routed to (no chat holds the name's home or the
// fallback's home) stays unread; its audit line says so, once, when it is stored.
function storeNotice(store, m, info, address, setting) {
  const fallback = currentFallback(setting);
  const { fromBot, toBot, toChat, replyTo, wake, job, body } = m.payload;
  insertMessage(store, m, info, {
    fromBot,
    toBot,
    toChat,
    replyTo,
    wake,
    job,
    body,
    address,
    state: 'unread',
    senderVersion: info.senderVersion ?? null,
  });
  if (info.senderVersion !== null && info.senderVersion !== undefined) {
    notePeerVersion(store, { peerId: m.from, version: info.senderVersion, at: m.created });
  }
  const routed = routeChat(store, { bot: toBot, chat: toChat, fallback }).chat !== null;
  audit(store, info, 'stored' + noteAccount(store, info.from, m.account) + (routed ? '' : `; no chat holds ${toBot}/home or ${fallback}/home`));
  return { result: RESULTS.STORED, reason: null };
}

// Deletes every waiting notice at or after its expiry, with its audit line.
function dropExpiredNotices(store, now) {
  const rows = store.db
    .prepare('SELECT message_id, from_id, data FROM pending WHERE kind = ? AND expires <= ?')
    .all(WAITING_NOTICE, now);
  for (const row of rows) {
    store.db.prepare('DELETE FROM pending WHERE message_id = ? AND kind = ?').run(row.message_id, WAITING_NOTICE);
    const data = JSON.parse(row.data);
    refuse(store, { messageId: row.message_id, kind: 'notice', from: row.from_id, toBot: data.toBot, account: data.account, accountOutcome: data.outcome }, 'expired');
  }
  return rows.length;
}

function waitForFriendship(store, checked, info, now) {
  const { m } = checked;
  dropExpiredNotices(store, now);
  const count = (sql, ...args) => store.db.prepare(sql).get(...args).n;
  const mine = count('SELECT count(*) AS n FROM pending WHERE kind = ? AND from_id = ?', WAITING_NOTICE, info.from);
  const all = count('SELECT count(*) AS n FROM pending WHERE kind = ?', WAITING_NOTICE);
  if (mine >= MAX_WAITING_NOTICES_PER_PEER || all >= MAX_WAITING_NOTICES) return refuse(store, info, 'full');
  const data = JSON.stringify({
    plaintext: Buffer.from(checked.plaintext).toString('base64'),
    outcome: info.accountOutcome,
    account: m.account,
    toBot: m.payload.toBot,
  });
  store.db
    .prepare(`INSERT INTO pending (message_id, kind, from_id, created, expires, data, sender_version) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(info.messageId, WAITING_NOTICE, info.from, m.created, Math.min(m.expires, now + WAIT_MAX_MS), data, info.senderVersion ?? null);
  audit(store, info, 'waiting for friendship');
  return { result: RESULTS.WAITING, reason: 'not-friends-yet' };
}

function commitNotice(store, checked, info, now, fallback) {
  const { m } = checked;
  const refusedBefore = store.db
    .prepare('SELECT reason FROM refused WHERE message_id = ? AND from_id = ?')
    .get(info.messageId, info.from);
  if (refusedBefore) return refuse(store, info, refusedBefore.reason ?? 'not-friends');
  const friend = getFriend(store, m.from);
  if (friend?.friend && checked.verified) {
    const currentKeys = pinnedKeys(store, m.from, { now });
    if (!currentKeys) return refuse(store, info, 'no-matching-card');
    let address = checked.address;
    if (friend.code !== checked.verifiedCode || !sameKeys(currentKeys, checked.verifiedKeys)) {
      if (!signaturesOk(checked.parts, currentKeys)) {
        const pending = pendingRotateKeys(store, m.from, { now });
        const record =
          pending !== null && signaturesOk(checked.parts, pending.keys)
            ? { messageId: info.messageId, from: info.from, expires: Math.max(m.expires, pending.expires), reason: 'signature' }
            : null;
        return refuse(store, info, 'signature', record);
      }
      const addr = pinnedAddress(store, m.from, { now });
      address = addr ? `${addr}/${m.payload.fromBot}` : null;
    }
    if (friend.removedAt != null && m.created <= friend.removedAt) return refuse(store, info, 'stale');
    return storeNotice(store, m, info, address, fallback);
  }
  // A friend whose card was not there at the check keeps it waiting too; the
  // next settleWaiting checks it against the card.
  if (friend?.ownerAddedAt != null) {
    if (friend.removedAt != null && m.created <= friend.removedAt) return refuse(store, info, 'stale');
    return waitForFriendship(store, checked, info, now);
  }
  // Removed since the check.
  const record = checked.verified ? { messageId: info.messageId, from: info.from, expires: m.expires } : null;
  return refuse(store, info, 'not-friends', record);
}

// The waiting notices of a peer that is a friend now become mail, each after
// its check against the friend's pinned keys; the rest are dropped and logged.
function promoteNotices(store, from, now, fallback) {
  const friend = store.db.prepare('SELECT code, state, removed_at FROM friends WHERE id = ?').get(from);
  if (friend?.state !== 'friend') return 0;
  const keys = pinnedKeys(store, from, { now });
  const addr = pinnedAddress(store, from, { now });
  const rows = store.db
    .prepare('SELECT message_id, expires, data, sender_version FROM pending WHERE kind = ? AND from_id = ? ORDER BY created, message_id')
    .all(WAITING_NOTICE, from);
  let stored = 0;
  for (const row of rows) {
    store.db.prepare('DELETE FROM pending WHERE message_id = ? AND kind = ?').run(row.message_id, WAITING_NOTICE);
    const data = JSON.parse(row.data);
    const info = {
      messageId: row.message_id,
      kind: 'notice',
      from,
      toBot: data.toBot,
      account: data.account,
      accountOutcome: data.outcome,
      senderVersion: row.sender_version ?? null,
    };
    if (now >= row.expires) {
      refuse(store, info, 'expired');
      continue;
    }
    let parts;
    let m;
    try {
      ({ parts, m } = decodeParts(Buffer.from(data.plaintext, 'base64')));
    } catch (error) {
      refuse(store, info, refuseOnDecode(error).reason);
      continue;
    }
    if (!keys) refuse(store, info, 'no-matching-card');
    else if (!signaturesOk(parts, keys)) refuse(store, info, 'signature');
    else if (!isCleanText(m.payload.body)) refuse(store, info, 'text');
    else if (friend.removed_at != null && m.created <= friend.removed_at) refuse(store, info, 'stale');
    else if (isKnown(store, row.message_id)) audit(store, info, 'duplicate');
    else {
      storeNotice(store, m, info, addr ? `${addr}/${m.payload.fromBot}` : null, fallback);
      stored += 1;
    }
  }
  return stored;
}

// A hello or accept with its card: core/friends.js, in this transaction.
// `expires` is the waiting row's capped expiry, when it comes from one.
function apply(store, self, m, info, now, expires = m.expires, card = null) {
  const fn = m.kind === 'hello' ? receiveHello : receiveAccept;
  const message = { ...m, expires };
  const { outcome } = fn(store, {
    self: { id: self.id, code: self.code },
    message,
    now,
    keys: card?.keys,
    address: card?.address,
    senderVersion: info.senderVersion ?? null,
  });
  if (FRIEND_REFUSALS.has(outcome)) return refuse(store, info, outcome);
  insertMessage(store, m, info, { state: 'read' });
  audit(store, info, outcome + noteAccount(store, info.from, m.account));
  if (isFriend(store, m.from)) promoteNotices(store, info.from, now, self.fallback);
  return { result: RESULTS.APPLIED, reason: outcome };
}

// Why a message checked against a friend's pinned keys no longer counts now
// that the write lock is held, or null.
function friendRefusal(store, checked, now) {
  const { m } = checked;
  const friend = getFriend(store, m.from);
  if (!friend?.friend) return 'not-friends';
  const currentKeys = pinnedKeys(store, m.from, { now });
  if (!currentKeys) return 'no-matching-card';
  if (friend.code !== checked.verifiedCode || !sameKeys(currentKeys, checked.verifiedKeys)) {
    if (!signaturesOk(checked.parts, currentKeys)) return 'signature';
  }
  return friend.removedAt != null && m.created <= friend.removedAt ? 'stale' : null;
}

function commitRead(store, checked, info, now) {
  const { m } = checked;
  const refused = friendRefusal(store, checked, now);
  if (refused) return refuse(store, info, refused);
  const settled = noteRead(store, { from: info.from, messageId: hex(m.payload.notice), at: m.created, version: info.senderVersion ?? null });
  insertMessage(store, m, info, { state: 'read' });
  if (info.senderVersion !== null && info.senderVersion !== undefined) {
    notePeerVersion(store, { peerId: m.from, version: info.senderVersion, at: m.created });
  }
  audit(store, info, (settled ? 'noted' : 'no such notice') + noteAccount(store, info.from, m.account));
  return { result: RESULTS.APPLIED, reason: null };
}

// The end of a job becomes one unread message for the chat that waits for it,
// the one a report that nobody read the job would go to. An end that ends
// nothing leaves only its audit line; a second delivery is such a one, because
// the job has ended, so peer and sent versions update only when noteEnd succeeds.
function commitEnd(store, checked, info, now) {
  const { m } = checked;
  const refused = friendRefusal(store, checked, now);
  if (refused) return refuse(store, info, refused);
  const { notice, ...end } = m.payload;
  const jobId = hex(notice);
  const job = noteEnd(store, { from: info.from, messageId: jobId, at: m.created, version: info.senderVersion ?? null, ...end });
  if (job) {
    const { toBot, toChat } = job.payload;
    const address = [pinnedAddress(store, m.from, { now }) ?? info.from, toBot, ...(toChat ? [toChat] : [])].join('/');
    insertMessage(store, m, info, {
      messageId: endId(jobId),
      fromBot: toBot,
      address,
      toBot: job.tellBot,
      toChat: job.tellChat,
      body: end.result,
      ended: end.outcome,
      result: end.result,
      start: end.start,
      startAt: end.startAt === 0 ? null : end.startAt,
      state: 'unread',
      senderVersion: info.senderVersion ?? null,
    });
    if (info.senderVersion !== null && info.senderVersion !== undefined) {
      notePeerVersion(store, { peerId: m.from, version: info.senderVersion, at: m.created });
    }
  }
  audit(store, info, (job ? 'noted' : 'no such open job') + noteAccount(store, info.from, m.account));
  return { result: RESULTS.APPLIED, reason: null };
}

function commitRotate(store, self, checked, info, now) {
  const { m, card } = checked;
  if (checked.duplicatePrev || !card) return refuse(store, info, 'signature');
  const refused = friendRefusal(store, checked, now);
  if (refused) return refuse(store, info, refused);
  const { outcome } = receiveRotate(store, { self: { id: self.id }, message: m, card, now });
  if (ROTATE_REFUSALS.has(outcome)) return refuse(store, info, outcome);
  insertMessage(store, m, info, { state: 'read' });
  if (info.senderVersion !== null && info.senderVersion !== undefined) {
    notePeerVersion(store, { peerId: m.from, version: info.senderVersion, at: m.created });
  }
  audit(store, info, outcome + noteAccount(store, info.from, m.account));
  return { result: RESULTS.APPLIED, reason: outcome };
}

function commitOne(store, self, checked, info, clock) {
  // The time once the write lock is held: an expiry passed while this
  // message waited for the lock counts.
  const now = clock();
  if (checked instanceof Refused) return refuse(store, info, checked.reason, checked.record);
  const { m } = checked;
  if (now >= m.expires) return refuse(store, info, 'expired');
  if (isKnown(store, info.messageId)) {
    audit(store, info, 'duplicate');
    return { result: RESULTS.DUPLICATE, reason: null };
  }
  if (m.kind === 'notice') return commitNotice(store, checked, info, now, self.fallback);
  if (m.kind === 'rotate') return commitRotate(store, self, checked, info, now);
  if (m.kind === 'read') return commitRead(store, checked, info, now);
  if (m.kind === 'end') return commitEnd(store, checked, info, now);
  if (checked.waiting) {
    if (checked.plaintext.length > MAX_WAITING_LETTER_BYTES) return refuse(store, info, 'too-large');
    const { n } = store.db
      .prepare(`SELECT count(*) AS n FROM pending WHERE kind IN ('waiting-hello', 'waiting-accept') AND expires > ?`)
      .get(now);
    if (n >= MAX_WAITING_LETTERS) return refuse(store, info, 'full');
    store.db
      .prepare(
        `INSERT INTO pending (message_id, kind, from_id, created, expires, data, sender_version) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(info.messageId, WAITING_KIND[m.kind], info.from, m.created, Math.min(m.expires, now + WAIT_MAX_MS), checked.plaintext, info.senderVersion ?? null);
    audit(store, info, 'waiting for card');
    return { result: RESULTS.WAITING, reason: null };
  }
  return apply(store, self, m, info, now, m.expires, checked.card);
}

// ------------------------------------------------------------ a batch

async function handleBatch(lease, stillMine, getSelf, pubsub, subscription, batch, clock, certs, deadline, tellFailure) {
  const store = lease.store;
  const counts = { received: 0, stored: 0, applied: 0, waiting: 0, duplicate: 0, refused: 0, temporary: 0 };
  const results = [];
  const failures = [];
  let late = false;
  for (const message of batch) {
    const info = { messageId: null, kind: null, from: null, toBot: null, account: null, accountOutcome: null };
    let outcome;
    if (!late && deadline !== undefined && clock() >= deadline) late = true;
    if (late) {
      // Left for Google to deliver again, so the acknowledgement of the rest
      // still fits the ack deadline.
      outcome = { result: RESULTS.TEMPORARY, reason: 'deadline' };
    } else {
      try {
        stillMine();
        const self = getSelf();
        const checked = await verifyMessage(store, self, message, clock(), certs, info);
        outcome = commitPinned(lease, stillMine, (s) => commitOne(s, self, checked, info, clock));
      } catch (error) {
        if (error?.code === LEASE_LOST) throw error;
        failures.push(error);
        outcome = { result: RESULTS.TEMPORARY, reason: String(error?.code ?? error?.name ?? 'error') };
      }
    }
    counts.received += 1;
    counts[outcome.result] += 1;
    results.push({
      ackId: message?.ackId,
      result: outcome.result,
      reason: outcome.reason,
      messageId: info.messageId,
      kind: info.kind,
      from: info.from,
      accountOutcome: info.accountOutcome,
    });
  }
  const ackIds = results
    .filter((r) => r.result !== RESULTS.TEMPORARY && typeof r.ackId === 'string' && r.ackId)
    .map((r) => r.ackId);
  try {
    if (ackIds.length > 0) {
      stillMine();
      await lease.ack(() => pubsub.acknowledge(subscription, ackIds));
    }
  } finally {
    // Last, so that nothing the caller does then can cost an acknowledgement.
    for (const error of failures) tellFailure?.(error);
  }
  return { results, counts };
}

export async function receiveBatch({
  lease,
  pubsub,
  subscription,
  identity,
  batch,
  now,
  clock = Date.now,
  certs,
  deadline,
  fallback,
} = {}) {
  const stillMine = pin(lease);
  if (!Array.isArray(batch)) throw new TypeError('receiveBatch needs a batch array');
  return handleBatch(
    lease,
    stillMine,
    () => selfOf(identity, fallback),
    bindPubSub(pubsub, stillMine),
    subscription,
    batch,
    clockOf(now, clock),
    certs,
    deadline,
  );
}

// ------------------------------------------------------- waiting rows

async function settle(lease, stillMine, getSelf, clock, certs, onError) {
  const store = lease.store;
  const counts = { applied: 0, refused: 0, expired: 0 };
  stillMine();
  commitPinned(lease, stillMine, (s) => {
    const now = clock();
    const self = getSelf();
    s.db.prepare('DELETE FROM refused WHERE expires <= ?').run(now);
    s.db.prepare('DELETE FROM pending WHERE kind = ? AND expires <= ?').run(PENDING_ROTATE, now);
    dropExpiredHellos(s, now);
    counts.expired += dropExpiredNotices(s, now);
    // Waiting notices of senders who are friends now.
    const friends = s.db
      .prepare(
        `SELECT DISTINCT p.from_id AS id FROM pending p JOIN friends f ON f.id = p.from_id
         WHERE p.kind = ? AND f.state = 'friend'`,
      )
      .all(WAITING_NOTICE);
    for (const { id } of friends) promoteNotices(s, id, now, self.fallback);
    askAgain(s, { self: { id: self.id, code: self.code }, now });
  });
  const rows = store.db
    .prepare(
      `SELECT message_id, kind, from_id, expires, data, sender_version FROM pending
       WHERE kind IN ('waiting-hello', 'waiting-accept') ORDER BY created, message_id`,
    )
    .all();
  for (const row of rows) {
    stillMine();
    const now = clock();
    const self = getSelf();
    const kind = row.kind === 'waiting-hello' ? 'hello' : 'accept';
    const info = { messageId: row.message_id, kind, from: row.from_id, toBot: self.idText, account: null, accountOutcome: null, senderVersion: row.sender_version ?? null };
    const take = (s) =>
      Number(s.db.prepare('DELETE FROM pending WHERE message_id = ? AND kind = ?').run(row.message_id, row.kind).changes) > 0;
    const expire = () =>
      commitPinned(lease, stillMine, (s) => {
        if (!take(s)) return false;
        refuse(s, info, 'expired');
        return true;
      });
    if (now >= row.expires) {
      if (expire()) counts.expired += 1;
      continue;
    }
    if (!currentCard(store, row.from_id, now)) continue;
    let checked;
    try {
      checked = await check(store, self, Buffer.from(row.data), kind, info, now, certs, { allowWaiting: false });
    } catch (error) {
      // A temporary failure (say, Google's keys out of reach) is reported to
      // onError and leaves the row for the next turn; the other rows go on.
      if (error?.code === LEASE_LOST) throw error;
      quietly(onError, error);
      continue;
    }
    if (checked === NO_CARD_YET) continue;
    const outcome = commitPinned(lease, stillMine, (s) => {
      const nowLocked = clock();
      if (nowLocked >= row.expires) {
        if (!take(s)) return null;
        counts.expired += 1;
        refuse(s, info, 'expired');
        return null;
      }
      // The waiting row goes first: a kept hello takes the same message id.
      if (!take(s)) return null;
      if (checked instanceof Refused) return refuse(s, info, checked.reason);
      if (s.db.prepare('SELECT 1 FROM messages WHERE message_id = ?').get(row.message_id)) {
        audit(s, info, 'duplicate');
        return null;
      }
      // The row's capped expiry goes on with the hello (docs/design.md "Friend states").
      return apply(s, self, checked.m, info, nowLocked, row.expires, checked.card);
    });
    if (outcome?.result === RESULTS.APPLIED) counts.applied += 1;
    else if (outcome?.result === RESULTS.REFUSED) counts.refused += 1;
  }
  stillMine();
  return counts;
}

export async function settleWaiting({ lease, identity, now, clock = Date.now, certs, fallback } = {}) {
  const stillMine = pin(lease);
  return settle(lease, stillMine, () => selfOf(identity, fallback), clockOf(now, clock), certs);
}

// ------------------------------------------------------------ the loop

const running = new WeakSet(); // leases with a runInbox in progress

export async function runInbox({
  lease,
  pubsub,
  subscription,
  identity,
  clock = Date.now,
  sleep = delay,
  certs,
  minEmptyGapMs = 5000,
  batchBudgetMs = BATCH_BUDGET_MS,
  signal,
  onError,
  fallback,
} = {}) {
  const stillMine = pin(lease);
  if (running.has(lease)) return null;
  running.add(lease);
  try {
    return await loop({
      lease,
      stillMine,
      pubsub: bindPubSub(pubsub, stillMine),
      subscription,
      getSelf: () => selfOf(identity, fallback),
      clock,
      sleep,
      certs,
      minEmptyGapMs,
      batchBudgetMs,
      signal,
      onError,
    });
  } finally {
    running.delete(lease);
  }
}

function quietly(fn, ...args) {
  try {
    fn?.(...args);
  } catch {
    // a failing callback does not stop the loop
  }
}

const pause = (sleep, ms, signal) =>
  sleep === delay && signal ? delay(Math.max(0, ms), undefined, { signal, ref: false }).catch(() => {}) : sleep(ms);

async function loop({ lease, stillMine, pubsub, subscription, getSelf, clock, sleep, certs, minEmptyGapMs, batchBudgetMs, signal, onError }) {
  const counts = { pulls: 0, received: 0, stored: 0, applied: 0, waiting: 0, duplicate: 0, refused: 0, temporary: 0 };
  // Google delivers a message that failed again and again.
  const isNew = newProblems();
  const tellFailure = (error) => {
    const text = problemText(error);
    if (isNew(text)) quietly(onError, messageProblem(text));
  };
  let errors = 0;
  let lastEmptyStart = null;
  // What Google handed out and nobody acknowledged (in a pull whose answer was
  // lost, or left over here) comes again only after the ack deadline. An empty
  // pull that began before that does not show that no `read` waits. At the
  // start, the mailroom before this one can still have a pull open.
  let provesFrom = clock() + ACK_DEADLINE_SECONDS * 1000 + MAX_PULL_TIMEOUT_MS;
  const heldBack = () => {
    provesFrom = Math.max(provesFrom, clock() + ACK_DEADLINE_SECONDS * 1000);
  };
  for (;;) {
    if (signal?.aborted) return counts;
    stillMine();
    try {
      await settle(lease, stillMine, getSelf, clock, certs, onError);
      stillMine();
      if (lastEmptyStart !== null) {
        const wait = lastEmptyStart + minEmptyGapMs - clock();
        if (wait > 0) {
          await pause(sleep, wait, signal);
          if (signal?.aborted) return counts;
          stillMine();
        }
      }
      const started = clock();
      let batch;
      try {
        batch = await pubsub.pull(subscription, { ...(signal ? { signal } : {}), onRetry: heldBack });
      } catch (error) {
        if (error?.code === 'ABORTED') return counts;
        throw error;
      }
      const returned = clock();
      counts.pulls += 1;
      errors = 0;
      if (!Array.isArray(batch) || batch.length === 0) {
        lastEmptyStart = started;
        if (started >= provesFrom) commitPinned(lease, stillMine, (s) => reportUnread(s, { since: started, now: clock() }));
        continue;
      }
      lastEmptyStart = null;
      const { counts: got } = await handleBatch(lease, stillMine, getSelf, pubsub, subscription, batch, clock, certs, returned + batchBudgetMs, tellFailure);
      for (const [key, value] of Object.entries(got)) counts[key] += value;
      if (got.temporary > 0) heldBack();
    } catch (error) {
      if (error?.code === LEASE_LOST) throw error;
      quietly(onError, error);
      if (signal?.aborted) return counts;
      heldBack();
      await pause(sleep, backoffMs(errors), signal);
      errors += 1;
      if (signal?.aborted) return counts;
    }
  }
}
