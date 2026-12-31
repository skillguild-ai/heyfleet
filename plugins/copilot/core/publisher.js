// The publisher the outbox drain calls (docs/design.md "Mailroom: one per
// identity", "Wire format v1"; spec message-delivery "The sender learns what
// happens to a notice").
//
// Only the lease holder talks to Google. runOutbox (core/outbox.js) hands it
// each pending outbox row; it signs, seals and publishes the row's message
// and returns the result the drain writes back:
// - notice (queued by the send tool): one attempt. published, not sent
//   (nothing can have reached Google) or outcome unknown (the request may
//   have gone out). Never deferred: the agent decides about a retry, and
//   a retry reuses the row's message id, so the receiver drops a repeat.
//   The one exception: the messages topic changed before the request went
//   out, so nothing was sent and the row waits for the next round.
//   A notice past its end, or written before its receiver was removed, never
//   goes out any more (noticePin). One that cannot be encoded is not sent.
// - hello and accept (queued by core/friends.js): the message id comes from
//   the request id (messageIdFor), so a retry after a failure or a take-over
//   is the same message. Without the peer's current card, or when the publish
//   did not succeed, the row is deferred and a later drain tries again.
// - read (queued when a notice was read, core/notices.js) and end (queued when
//   a job was ended, core/tools.js): deferred and tried again like them, for
//   at most 7 days from the reading or the end, with the same message id.
// - add (queued by the friends tool): adds the peer once its card is stored,
//   under the lease; until then deferred. The hello it queues is a later row.
//
// Before each publish the lease must still be held under the generation the
// call began with: a holder that lost the lease publishes nothing.
// The messages topic is read again right before the request: if config.json
// now names another topic, nothing goes out, no attempt or audit line is
// written, and the row is deferred to the next round.
//
// Each attempt writes one audit line (direction out): never a body or token.

import { createHash } from 'node:crypto';
import { encodeSigned } from './wire.js';
import { signBoth } from './signature.js';
import { seal } from './seal.js';
import { cardKeys, getCard, takesLong } from './directory.js';
import { friendCodeRaw, encodeBase32 } from './friend-code.js';
import { idText, idFromText, addFriend, pinnedAddress, pinnedKeys } from './friends.js';
import { OLD_MAX_CODE_POINTS, tooLongForFriendReason } from './limits.js';
import { resolveIdentity } from './identity.js';
import { audienceFor } from './account-proof.js';
import { LEASE_LOST } from './lease.js';
import { DEFER, inCommit } from './outbox.js';
import { pin, bindPubSub } from './pinned.js';
import { recordAttempt, attemptCount } from './notices.js';
import { neverAgain, neverOut, wentOut } from './sent.js';
import { MESSAGES_TOPIC } from './pubsub.js';
import { parseVersion, resolveOwnVersion, VERSION_ATTR } from './version.js';

export { MESSAGES_TOPIC };

const ID = 16;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const OFFLINE = new Set(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);
const NO_TOKEN = 'could not get a Google token';

const hex = (value) => Buffer.from(value).toString('hex');
const fromHex = (text) => Buffer.from(text, 'hex');

export function messageIdFor(requestId) {
  if (typeof requestId !== 'string' || requestId === '') throw new TypeError('messageIdFor needs a request id');
  return createHash('sha256')
    .update(Buffer.from('heyfleet/1 message', 'utf8'))
    .update(Buffer.from(requestId, 'utf8'))
    .digest()
    .subarray(0, ID);
}

function frame(parts) {
  return Buffer.concat(
    parts.flatMap((part) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(part.length);
      return [length, part];
    }),
  );
}

// The signed bytes alone, so the caller can ask for an ID token over them.
function signedBytes({ identity, kind, to, messageId, created, expires, account, payload }) {
  return encodeSigned({ kind, from: identity.id, to: to.id, id: messageId, created, expires, account, payload });
}

function sealFramed({ kind, to, signed, signatures, idToken, version = null }) {
  const token = idToken ? Buffer.from(idToken, 'utf8') : Buffer.alloc(0);
  const plaintext = frame([signed, signatures.ed25519, signatures.mldsa, token]);
  const validVersion = parseVersion(version);
  const attributes = {
    v: '1',
    k: kind,
    to: idText(to.id),
    ...(validVersion !== null ? { [VERSION_ATTR]: validVersion } : {}),
  };
  // The X-Wing public key is ML-KEM-768 ‖ X25519 (as cardKeys splits it).
  const publicKey = Buffer.concat([Buffer.from(to.keys.mlkem), Buffer.from(to.keys.x25519)]);
  return { data: seal(publicKey, attributes, plaintext), attributes, signed };
}

function sealSigned({ identity, kind, to, signed, idToken, version = null }) {
  const signatures = signBoth(signed, { ed25519: identity.ed25519Seed, mldsa: identity.mldsaSeed });
  return sealFramed({ kind, to, signed, signatures, idToken, version });
}

export function sealMessage({ identity, kind, to, messageId, created, expires, account, payload, idToken = null, version, versionBaseUrl } = {}) {
  const signed = signedBytes({ identity, kind, to, messageId, created, expires, account, payload });
  const ownVersion = resolveOwnVersion({ version, versionBaseUrl });
  return sealSigned({ identity, kind, to, signed, idToken, version: ownVersion });
}

// What a publish failure means for the sender. Only a definite refusal is
// "not sent": a status that says Google did not take it, offline before
// connecting, or no token. Everything else (HTTP 499 cancelled, 504 deadline,
// 5xx, a timeout, a broken connection, an unreadable answer) leaves open
// whether Google took the publish, so it is "outcome unknown"
// (https://docs.cloud.google.com/pubsub/docs/reference/error-codes).
const REFUSED_STATUS = new Set([400, 401, 403, 404, 409, 413, 429]);

function classify(error) {
  if (error?.name === 'TokenError') return { status: 'not-sent', reason: NO_TOKEN };
  if (error?.code === 'TIMEOUT') return { status: 'unknown', reason: 'no answer from Google in time' };
  if (error?.code === 'BAD_RESPONSE') return { status: 'unknown', reason: 'Google gave an answer that could not be read' };
  if (error?.code === 'NETWORK') {
    if (OFFLINE.has(error.networkCode)) return { status: 'not-sent', reason: 'offline' };
    return { status: 'unknown', reason: 'the connection broke' };
  }
  if (typeof error?.status === 'number') {
    if (REFUSED_STATUS.has(error.status)) return { status: 'not-sent', reason: `Google refused it (HTTP ${error.status})` };
    return { status: 'unknown', reason: `Google answered HTTP ${error.status}, which leaves it open` };
  }
  return { status: 'unknown', reason: 'the publish failed' };
}

// The refusals of encodeSigned. Their messages name a field and no value.
const NOT_ENCODED = new Set(['HEYFLEET_FORMAT', 'HEYFLEET_TEXT', 'HEYFLEET_UTF8', 'HEYFLEET_LIFETIME']);

const auditResult = ({ status, reason }) =>
  status === 'published' ? 'published' : status === 'not-sent' ? `not sent: ${reason}` : `outcome unknown: ${reason}`;

// Thrown by the final guard when the message is no longer wanted.
class NotWanted extends Error {
  constructor(result) {
    super('no longer wanted');
    this.result = result;
  }
}

// Thrown by the final guard when the messages topic in config.json changed
// since the target was taken (setup switched it during a token lookup): the
// publish does not go out and the row waits for the next round, on the new
// topic.
class TopicChanged extends Error {
  constructor() {
    super('messages topic changed');
  }
}

// Thrown by the final guard when the recipient's pinned key changed during a
// Google lookup so the caller re-seals to the newly pinned key.
class PinChanged extends Error {
  constructor() {
    super('recipient pin changed');
  }
}

const sameKeys = (a, b) =>
  a !== null && b !== null && ['x25519', 'mlkem', 'ed25519', 'mldsa'].every((k) => Buffer.from(a[k]).equals(Buffer.from(b[k])));

// Attempts per notice id, in the attempts table: 'publish' counts those that
// reached the network step, 'publish-refused' those Google then definitely
// refused. While the two differ, an attempt may have gone out.
const ATTEMPTED = 'publish';
const REFUSED = 'publish-refused';

// The attempts so far that may have reached Google (also read by core/log.js).
export const mayBeOut = (store, messageId) =>
  attemptCount(store, { messageId, channel: ATTEMPTED }) - attemptCount(store, { messageId, channel: REFUSED });

export function createPublisher({
  lease,
  identity,
  pubsub,
  account,
  robot = null,
  tokens,
  clock = Date.now,
  topic = MESSAGES_TOPIC,
  version,
  versionBaseUrl,
} = {}) {
  const ownVersion = resolveOwnVersion({ version, versionBaseUrl });
  const label = robot ?? account;
  const currentIdentity = () => resolveIdentity(identity);
  const currentTopic = () => (typeof topic === 'function' ? topic() : topic);
  const selfIdOf = () => idText(currentIdentity().id);
  const store = lease.store;

  // Every write is pinned: a handler whose lease was taken over, even by the
  // same Lease object again, writes nothing.
  const commit = (stillMine, fn) =>
    lease.commit((s) => {
      stillMine();
      return fn(s);
    });

  function auditIn(s, { messageId, kind, to, token, result }) {
    s.audit({
      direction: 'out',
      id: messageId,
      kind,
      from: selfIdOf(),
      to,
      account: label,
      outcome: token ? 'id token' : 'label only',
      result: auditResult(result),
    });
  }

  function audit(stillMine, entry) {
    commit(stillMine, (s) => auditIn(s, entry));
  }

  // Publishes already-signed bytes with their signatures (either made now
  // for notice/hello/accept or made at rotate time for rotate). When
  // `track` is the payload of a notice, whose attempts are counted. When
  // `resolvePin` is provided (for friend notices and rotates), the recipient's
  // exact pinned keys are resolved after the token lookup and re-checked in
  // the pre-publish guard; if a confirmation changed the pin in between, it
  // re-seals to the newly pinned key instead of publishing to the old one.
  async function publishSigned(stillMine, { kind, to, signed, signatures, resolvePin, refusal, track }) {
    const targetTopic = currentTopic();
    let token = null;
    if (robot) {
      try {
        token = await tokens.idToken({ account, impersonate: robot, audience: audienceFor(signed) });
      } catch {
        stillMine();
        return { result: { status: 'not-sent', reason: NO_TOKEN }, token: null };
      }
    }
    const maxTries = resolvePin ? 3 : 1;
    for (let tries = 0; tries < maxTries; tries += 1) {
      let target = to;
      let sealedPin = null;
      if (resolvePin) {
        const pin = resolvePin();
        if (pin.refusal) return { result: pin.refusal, token };
        sealedPin = pin;
        target = { id: to.id, keys: pin.keys };
      }
      const message = sealFramed({ kind, to: target, signed, signatures, idToken: token, version: ownVersion });
      let reached = false;
      // The messages topic now in config.json, compared with the target. A
      // topic that cannot be read now (config.json cut off or invalid) counts
      // as changed: nothing goes out and the row waits.
      const sameTopic = () => {
        let now;
        try {
          now = currentTopic();
        } catch {
          throw new TopicChanged();
        }
        if (now !== targetTopic) throw new TopicChanged();
      };
      const stillGood = () => {
        if (resolvePin) {
          const current = resolvePin();
          if (current.refusal) throw new NotWanted(current.refusal);
          if (current.code !== sealedPin.code || !sameKeys(current.keys, sealedPin.keys)) {
            throw new PinChanged();
          }
        } else {
          const refused = refusal();
          if (refused) throw new NotWanted(refused);
        }
        sameTopic();
      };
      const guard = () => {
        if (track) {
          // Friend, end, keys and topic are looked at once the write lock is
          // held, in the same transaction as the attempt: a change while this
          // waited for the lock rolls back and records nothing. If the wait
          // for the lock gave up, nothing went out either; a changed topic
          // then defers.
          try {
            commit(stillMine, (s) => {
              stillGood();
              // The first attempt that may be out starts the time to be read.
              if (mayBeOutHere(track.messageId) === 0) wentOut(s, track, clock());
              recordAttempt(s, { messageId: track.messageId, channel: ATTEMPTED });
            });
          } catch (error) {
            const decided = error instanceof NotWanted || error instanceof PinChanged || error instanceof TopicChanged;
            if (!decided && error?.code !== LEASE_LOST) sameTopic();
            throw error;
          }
        } else {
          stillGood();
        }
        reached = true;
      };
      try {
        await bindPubSub(pubsub, stillMine).publish(targetTopic, [{ data: message.data, attributes: message.attributes }], { guard });
        return { result: { status: 'published' }, token };
      } catch (error) {
        if (error?.code === LEASE_LOST) throw error;
        if (error instanceof PinChanged) continue;
        if (error instanceof TopicChanged) return { result: { status: 'deferred' }, token };
        if (error instanceof NotWanted) return { result: error.result, token };
        const result = classify(error);
        if (result.status === 'not-sent' && reached && track) {
          commit(stillMine, (s) => {
            recordAttempt(s, { messageId: track.messageId, channel: REFUSED });
            if (mayBeOutHere(track.messageId) === 0) neverOut(s, track);
          });
        }
        return { result, token };
      }
    }
    return { result: { status: 'unknown', reason: 'recipient keys changed during publish' }, token };
  }

  // One attempt: sign with current identity, token (with a robot), then publish.
  async function attempt(stillMine, { kind, to, messageId, created, expires, payload, resolvePin, refusal, track }) {
    const current = currentIdentity();
    let signed;
    try {
      signed = signedBytes({ identity: current, kind, to, messageId, created, expires, account: label, payload });
    } catch (error) {
      // An older tool server can queue a text that this version does not send
      // (2026-12-23). Thrown on, it would stop the drain at this row each time.
      if (!NOT_ENCODED.has(error?.code)) throw error;
      // Only a notice has somebody who waits for an answer; another row waits.
      if (kind !== 'notice') return { result: { status: 'deferred' }, token: null };
      return { result: { status: 'not-sent', reason: `it cannot be sent as it is (${error.message})` }, token: null };
    }
    const signatures = signBoth(signed, { ed25519: current.ed25519Seed, mldsa: current.mldsaSeed });
    return publishSigned(stillMine, { kind, to, signed, signatures, resolvePin, refusal, track });
  }

  function friendPin(to) {
    const friend = store.db.prepare('SELECT code, state FROM friends WHERE id = ?').get(to);
    if (friend?.state !== 'friend') return null;
    const keys = pinnedKeys(store, to, { now: clock() });
    if (!keys) return null;
    return { code: friend.code, keys };
  }

  // The pin of a notice (resolvePin), or why it cannot go now.
  function noticePin(to, payload) {
    const now = clock();
    const never = neverAgain(store, payload, now);
    if (never) return { refusal: { status: 'not-sent', reason: never } };
    const pin = friendPin(to);
    if (!pin) return { refusal: { status: 'not-sent', reason: 'not friends yet' } };
    // Recheck long-text capability at publish time so a queued or retried
    // text over 500 code points does not go to a friend that stepped back
    // to an older version (2026-12-31).
    if (typeof payload.body === 'string' && [...payload.body].length > OLD_MAX_CODE_POINTS && !takesLong(store, to)) {
      const target = pinnedAddress(store, to, { now }) ?? payload.toAddress ?? to;
      const reason = tooLongForFriendReason(target);
      return { refusal: { status: 'not-sent', reason, why: reason } };
    }
    return pin;
  }

  const mayBeOutHere = (messageId) => mayBeOut(store, messageId);

  // "Not sent" only when every attempt so far was definitely refused.
  function settled(messageId, result) {
    if (result.status !== 'not-sent') return result;
    if (mayBeOutHere(messageId) > 0) {
      const reason = result.why
        ? `an earlier attempt may have reached Google; ${result.why}`
        : 'an earlier attempt may have reached Google';
      return { status: 'unknown', reason };
    }
    return result.why ? { status: result.status, reason: result.reason } : result;
  }

  // Heyfleet's notice that a job waits (payload.waitsFor, core/tools.js
  // queueWaitNotice) is true only while that job has no start and no end
  // (2026-12-25); then it is dropped and nothing goes out.
  function jobStillWaits(jobId) {
    const job = store.db.prepare(`SELECT start, ended FROM messages WHERE message_id = ? AND kind = 'notice'`).get(jobId);
    return job !== undefined && job.start === null && job.ended === null;
  }

  async function notice(stillMine, requestId, payload) {
    const messageId = payload.messageId;
    const peerId = fromHex(payload.to);
    const to = idText(peerId);
    const waitNotice = typeof payload.waitsFor === 'string' && payload.waitsFor !== '';
    if (waitNotice && !jobStillWaits(payload.waitsFor)) return { status: 'cancelled' };
    // v1: a row an older build wrote has no reply-to; none is inferred for it.
    const early = typeof payload.replyTo !== 'string'
      ? { status: 'not-sent', reason: 'no reply-to (written by an older build)' }
      : noticePin(to, payload).refusal;
    if (early) {
      const result = settled(messageId, early);
      const entry = { messageId, kind: 'notice', to, token: null, result };
      // A v1 row is dropped with one audit line: in a drain the line and the
      // row's completion commit together (inCommit), so a drain stopped in
      // between logs nothing and the next one logs it once.
      if (typeof payload.replyTo !== 'string' && rowStatus(requestId) !== null) {
        return inCommit((s) => {
          stillMine();
          auditIn(s, entry);
          return { ...result, messageId };
        });
      }
      audit(stillMine, entry);
      return { ...result, messageId };
    }
    const { result: raw, token } = await attempt(stillMine, {
      kind: 'notice',
      to: { id: peerId },
      messageId: fromHex(messageId),
      created: payload.created,
      expires: payload.expires,
      payload: {
        fromBot: payload.fromBot,
        toBot: payload.toBot,
        toChat: payload.toChat ?? '',
        replyTo: payload.replyTo,
        // An older build's row has no fyi: it goes out as one that expects something.
        wake: payload.fyi !== true,
        // A job (2026-12-25): the byte wake is 2.
        ...(payload.job === true ? { job: true } : {}),
        body: payload.body,
      },
      resolvePin: () => (waitNotice && !jobStillWaits(payload.waitsFor) ? { refusal: { status: 'cancelled' } } : noticePin(to, payload)),
      track: payload,
    });
    if (raw.status === 'deferred') return DEFER;
    if (waitNotice && raw.status === 'cancelled') return { status: 'cancelled' };
    const result = settled(messageId, raw);
    audit(stillMine, { messageId, kind: 'notice', to, token, result });
    // No chat waits to send it again, so it is tried again later with the same
    // id while it can still go out: the notice that a job waits, and the end of
    // a job by a press that goes as a notice to an older version (2026-12-25).
    if ((waitNotice || payload.untilExpires === true) && (result.status === 'not-sent' || result.status === 'unknown') && !noticePin(to, payload).refusal) return DEFER;
    return { ...result, messageId };
  }

  // A row is still wanted while it is pending. A row the outbox does not hold
  // (a handler called outside a drain) has nothing that could cancel it.
  const rowStatus = (requestId) =>
    store.db.prepare(`SELECT status FROM outbox WHERE request_id = ?`).get(requestId)?.status ?? null;
  const stillWanted = (requestId) => {
    const status = rowStatus(requestId);
    return status === null || status === 'pending';
  };

  async function helloOrAccept(stillMine, kind, requestId, payload) {
    const peerId = fromHex(payload.to);
    const to = idText(peerId);
    const now = clock();
    const card = getCard(store, { id: to }, { now });
    if (!card || now >= card.expires || card.code !== encodeBase32(fromHex(payload.receiverCode))) return DEFER;
    const messageId = messageIdFor(requestId);
    const { result, token } = await attempt(stillMine, {
      kind,
      to: { id: peerId, keys: card.keys },
      messageId,
      created: now,
      expires: now + WEEK,
      payload: {
        request: fromHex(payload.request),
        senderCode: fromHex(payload.senderCode),
        receiverCode: fromHex(payload.receiverCode),
      },
      // A removal cancels the row (core/friends.js removeFriend).
      refusal: () => (stillWanted(requestId) ? null : { status: 'cancelled' }),
    });
    if (result.status === 'cancelled') return { status: 'cancelled' };
    if (result.status === 'deferred') return DEFER;
    audit(stillMine, { messageId: hex(messageId), kind, to, token, result });
    return result.status === 'published' ? { status: 'published', messageId: hex(messageId) } : DEFER;
  }

  // The pin of a row to a friend (resolvePin). Without the friendship, or when
  // a removal cancelled the row (core/friends.js removeFriend), it is cancelled.
  const friendRowPin = (requestId, to) => () => {
    if (!stillWanted(requestId)) return { refusal: { status: 'cancelled' } };
    const friend = store.db.prepare('SELECT code, state FROM friends WHERE id = ?').get(to);
    if (friend?.state !== 'friend') return { refusal: { status: 'cancelled' } };
    const keys = pinnedKeys(store, to, { now: clock() });
    if (!keys) return { refusal: { status: 'deferred' } };
    return { code: friend.code, keys };
  };

  // A `read` or an `end`; `created` is when the notice was read or the job ended.
  async function reportRow(stillMine, kind, requestId, { to: toHex, notice, ...rest }, created) {
    const peerId = fromHex(toHex);
    const to = idText(peerId);
    const expires = created + WEEK;
    if (clock() >= expires) return { status: 'expired' };
    const messageId = messageIdFor(requestId);
    const { result, token } = await attempt(stillMine, {
      kind,
      to: { id: peerId },
      messageId,
      created,
      expires,
      payload: kind === 'end' ? { notice: fromHex(notice), ...rest } : { notice: fromHex(notice) },
      resolvePin: friendRowPin(requestId, to),
    });
    if (result.status === 'cancelled') return result;
    if (result.status === 'deferred') return DEFER;
    audit(stillMine, { messageId: hex(messageId), kind, to, token, result });
    return result.status === 'published' ? { status: 'published', messageId: hex(messageId) } : DEFER;
  }

  // Pre-signed rotate row: signed with the old signing keys at
  // rotate time, sealed to the friend's pinned X-Wing key here.
  async function rotateRow(stillMine, requestId, payload) {
    const peerId = fromHex(payload.to);
    const to = idText(peerId);
    const messageId = payload.messageId;
    const resolveRotatePin = friendRowPin(requestId, to);
    const initial = resolveRotatePin();
    if (initial.refusal) {
      if (initial.refusal.status === 'deferred') return DEFER;
      return initial.refusal;
    }
    if (clock() >= payload.expires) return { status: 'expired' };
    const signed = Buffer.from(payload.signed, 'base64');
    const signatures = {
      ed25519: Buffer.from(payload.ed25519, 'base64'),
      mldsa: Buffer.from(payload.mldsa, 'base64'),
    };
    const { result, token } = await publishSigned(stillMine, {
      kind: 'rotate',
      to: { id: peerId },
      signed,
      signatures,
      resolvePin: resolveRotatePin,
    });
    if (result.status === 'cancelled') return { status: 'cancelled' };
    if (result.status === 'deferred') return DEFER;
    audit(stillMine, { messageId, kind: 'rotate', to, token, result });
    return result.status === 'published' ? { status: 'published', messageId } : DEFER;
  }

  // The add, the hello it queues and the row's completion are one
  // transaction (inCommit): a replay adds once, a cancelled add adds nothing.
  // `queued` is when the user asked: a later removal makes the add void.
  function add(stillMine, requestId, payload, queued) {
    const code = typeof payload?.code === 'string' ? payload.code.toUpperCase() : null;
    const card = code ? getCard(store, { code }, { now: clock() }) : null;
    if (!card) return DEFER;
    const id = idFromText(card.id);
    const about = { id: card.id, address: card.address, account: card.account };
    const apply = (s) => {
      stillMine();
      try {
        const current = currentIdentity();
        const selfCode = friendCodeRaw({ id: current.id, ...cardKeys(current) });
        const { outcome } = addFriend(s, {
          self: { id: current.id, code: selfCode },
          peer: { id, code: friendCodeRaw({ id, ...card.keys }), keys: card.keys, address: card.address },
          now: clock(),
          queued,
        });
        return { status: outcome, ...about };
      } catch (error) {
        // A refusal for good (a friend with this id has another code: a key
        // change is confirmed) completes the row, so the drain goes on.
        if (error?.code === 'HEYFLEET_FORMAT') return { status: 'refused', reason: error.message, ...about };
        throw error;
      }
    };
    // In a drain the row is in the outbox: the drain's commit applies the add
    // and completes the row together. Outside one there is no row to complete.
    if (rowStatus(requestId) !== null) return inCommit(apply);
    return commit(stillMine, apply);
  }

  return async function handler({ requestId, kind, payload, created } = {}) {
    const stillMine = pin(lease);
    switch (kind) {
      case 'notice':
        return notice(stillMine, requestId, payload);
      case 'hello':
      case 'accept':
        return helloOrAccept(stillMine, kind, requestId, payload);
      case 'rotate':
        return rotateRow(stillMine, requestId, payload);
      case 'read':
      case 'end':
        return reportRow(stillMine, kind, requestId, payload, created);
      case 'add':
        return add(stillMine, requestId, payload, created);
      default:
        return { status: 'not-sent', reason: 'unknown request kind' };
    }
  };
}
