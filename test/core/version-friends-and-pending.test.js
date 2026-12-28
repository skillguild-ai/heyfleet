// Peer version tracking on friends, pending paths (waiting-hello, waiting-accept,
// kept-hello, waiting-notice), legacy NULL metadata, duplicates, repeated ends,
// unseen vs unknown, and friend removal + re-add under peer clock skew.
// Spec: identity-and-friends "A card says what its side takes";
//   message-delivery "Every message shows the Heyfleet version of the other side".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as directory from '../../core/directory.js';
import * as friends from '../../core/friends.js';
import { receiveBatch, settleWaiting } from '../../core/receive.js';
import {
  A, B, B2, C, T0, NOW, SECOND, MINUTE, HOUR, DAY, WEEK,
  ACCOUNT_B, ADDRESS, SUBSCRIPTION, certs, hex, mid, req,
  codeRaw, selfOf, makeMessage, notice, redeliver, setup,
  pendingRows, fakePubSub,
} from './helpers/messages.js';
import { befriendOn, cardKeys, clearOutbox } from './helpers/peers.js';
import { endFrom, queueJob, messageRow, sentRowOf } from './helpers/ends.js';
import { freshId, readOf } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const ID_B = friends.idText(B.id);
const ID_C = friends.idText(C.id);

const makeCardOf = (who, opts = {}) =>
  directory.makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT_B, now: NOW, ...opts });
const keepCard = (store, who, opts = {}) => {
  const made = makeCardOf(who, opts);
  const card = directory.readCard({ data: made.data, attributes: made.attributes });
  const out = directory.storeCard(store, card);
  assert.ok(out.outcome === 'stored' || out.outcome === 'duplicate', `card kept (${out.outcome})`);
  return card;
};
const deliver = (ctx, batch, now = NOW) =>
  receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now, certs });

// Exact 0.6.0 card write statement (sets takes, leaves cards.version NULL).
function storeCardAs060(store, card) {
  store.db
    .prepare(
      `INSERT INTO cards (id, created, expires, data, takes) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET created = excluded.created,
         expires = excluded.expires, data = excluded.data, takes = excluded.takes`,
    )
    .run(card.id, card.created, card.expires, card.data, `${card.messageId} ${card.takes ?? ''}`);
}

// Simulated 0.6.0 removeFriend: sets state = 'removed' and removed_at, without clearing peer_version* columns.
function removeFriendAs060(store, peerId, now) {
  const id = friends.idText(peerId);
  store.db
    .prepare(
      `UPDATE friends SET state = 'removed', owner_added_at = NULL, outstanding_request = NULL,
         pinned_keys = NULL, previous_keys = NULL, address = NULL, jobs = NULL, jobs_since = NULL,
         removed_at = ?
       WHERE id = ?`,
    )
    .run(now, id);
  store.db
    .prepare(`UPDATE messages SET state = 'read', removed = ? WHERE kind IN ('notice', 'end') AND from_id = ? AND state = 'unread'`)
    .run(now, id);
  store.db.prepare('UPDATE sent SET removed = ?, due = NULL WHERE to_id = ? AND removed IS NULL').run(now, id);
  store.db
    .prepare(`DELETE FROM pending WHERE kind IN ('kept-hello', 'waiting-notice', 'pending-rotate') AND from_id = ?`)
    .run(id);
}

// Simulated 0.6.0 addFriend + receiveHello: restores state = 'friend', pinned keys
// and address without touching removed_at or peer_version* columns.
function readdFriendAs060(store, peer, now) {
  const id = friends.idText(peer.id);
  const code = directory.readCard(makeCardOf(peer, { now })).code;
  store.db
    .prepare(
      `UPDATE friends SET code = ?, pinned_keys = ?, previous_keys = NULL, address = ?,
         state = 'friend', owner_added_at = ?, outstanding_request = ?, jobs = NULL, jobs_since = NULL
       WHERE id = ?`,
    )
    .run(code, friends.encodeKeys(cardKeys(peer)), ADDRESS.get(peer), now, hex(req(55)), id);
}

// ------------------------------------------------------------ unseen vs unknown vs known

test('peerVersion distinguishes unseen (no observation recorded) from unknown (no valid version received) and known', (t) => {
  const ctx = setup(t, { prefix: 'version-peer-states-' });

  // Non-friend or removed -> unseen.
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, 'stranger');

  // Connected / added friend with no card and no message -> unseen.
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, 'no card or message');

  // Friend whose card was stored by 0.6.0 (cards.version IS NULL) -> still unseen.
  const card060 = directory.readCard(makeCardOf(B, { now: NOW - HOUR, version: null }));
  storeCardAs060(ctx.store, card060);
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, '0.6.0 card has no version metadata');

  // Friend whose card has a mismatched code (B2) -> ignored, still unseen.
  keepCard(ctx.store, B2, { now: NOW - MINUTE, version: '0.9.0' });
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, 'mismatched card code ignored');

  // Card recorded by this version WITHOUT a valid heyfleet -> unknown.
  keepCard(ctx.store, B, { now: NOW, version: null });
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unknown', version: null }, 'versionless card -> unknown');

  // Newer verified message WITH valid heyfleet -> known.
  friends.notePeerVersion(ctx.store, { peerId: ID_B, version: '0.7.0', at: NOW + SECOND });
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.0' }, 'newer message -> known');

  // Newer versionless card clears known to unknown.
  keepCard(ctx.store, B, { now: NOW + 2 * SECOND, version: null });
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unknown', version: null }, 'newer versionless card clears known');

  // Older message does not overwrite newer card.
  friends.notePeerVersion(ctx.store, { peerId: ID_B, version: '0.7.1', at: NOW + SECOND });
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unknown', version: null }, 'older message ignored');

  // Newer card with valid version sets known; newer message with explicit absence clears to unknown.
  keepCard(ctx.store, B, { now: NOW + 3 * SECOND, version: '0.7.2' });
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.2' });
  friends.notePeerVersion(ctx.store, { peerId: ID_B, version: '', at: NOW + 4 * SECOND });
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unknown', version: null }, 'newer versionless message clears known');
});

test('newer verified notice with malformed heyfleet is accepted and clears a known peer version to unknown', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-malformed-clears-' });
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  keepCard(ctx.store, B, { now: NOW - MINUTE, version: '0.7.0' });
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.0' });

  const bad = notice({
    n: 21,
    from: B,
    created: NOW,
    expires: NOW + HOUR,
    attrs: { heyfleet: '1.2.3-verified' },
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  const out = await deliver(ctx, [bad.pulled], NOW);
  assert.equal(out.results[0].result, 'stored');
  assert.equal(messageRow(ctx.store, bad.idHex).sender_version, '', 'malformed stored as explicit absence');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unknown', version: null }, 'cleared to unknown');
});

// ------------------------------------------------------------ pending paths

test('waiting-hello preserves exact raw 4-part plaintext Buffer in pending.data, applies version only after card verifies, and keeps pending.sender_version', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-waiting-hello-' });
  friends.addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW - HOUR });

  const hello = makeMessage({
    kind: 'hello',
    from: B,
    to: A,
    id: mid(31),
    created: NOW - MINUTE,
    expires: NOW + DAY,
    attrs: { heyfleet: '0.7.0' },
    sealAttrs: { v: '1', k: 'hello', to: friends.idText(A.id) },
  });

  // Arrives before B's card: must wait, keep raw 4-part plaintext Buffer, and NOT update friends yet.
  const first = await deliver(ctx, [hello.pulled], NOW);
  assert.equal(first.results[0].result, 'waiting');
  const [row] = pendingRows(ctx.store).filter((r) => r.message_id === hello.idHex);
  assert.equal(row.kind, 'waiting-hello');
  assert.equal(row.sender_version, '0.7.0');
  assert.deepEqual(Buffer.from(row.data), hello.plaintext, 'pending.data stays exact 0.6.0 raw 4-part Buffer');
  assert.equal(ctx.store.db.prepare('SELECT peer_version FROM friends WHERE id = ?').get(ID_B).peer_version, null, 'not applied before verification');

  // Forged waiting-hello (wrong signer): must NEVER update friends when card arrives.
  const forged = makeMessage({
    kind: 'hello',
    from: B,
    to: A,
    signer: C,
    id: mid(32),
    created: NOW,
    expires: NOW + DAY,
    attrs: { heyfleet: '9.9.9' },
    sealAttrs: { v: '1', k: 'hello', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [forged.pulled], NOW)).results[0].result, 'waiting');

  // Store B's card without version metadata (as 0.6.0) so peerVersion comes solely from the settled hello.
  storeCardAs060(ctx.store, directory.readCard(makeCardOf(B, { now: NOW - 2 * HOUR, version: null })));
  const settled = await settleWaiting({ lease: ctx.lease, identity: A, now: NOW + SECOND, certs });
  assert.equal(settled.applied, 1);
  assert.equal(settled.refused, 1);
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.0' }, 'verified hello applied, forged 9.9.9 ignored');
});

test('waiting-accept preserves exact raw 4-part plaintext Buffer in pending.data and applies version once card arrives and verifies', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-waiting-accept-' });
  const { request } = friends.addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW - HOUR });

  const accept = makeMessage({
    kind: 'accept',
    from: B,
    to: A,
    id: mid(33),
    created: NOW - MINUTE,
    expires: NOW + DAY,
    payload: { request: Buffer.from(request, 'hex'), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
    attrs: { heyfleet: '0.7.1-rc.1' },
    sealAttrs: { v: '1', k: 'accept', to: friends.idText(A.id) },
  });

  assert.equal((await deliver(ctx, [accept.pulled], NOW)).results[0].result, 'waiting');
  const [row] = pendingRows(ctx.store).filter((r) => r.message_id === accept.idHex);
  assert.equal(row.kind, 'waiting-accept');
  assert.equal(row.sender_version, '0.7.1-rc.1');
  assert.deepEqual(Buffer.from(row.data), accept.plaintext, 'pending.data stays exact 0.6.0 raw 4-part Buffer');
  assert.equal(ctx.store.db.prepare('SELECT peer_version FROM friends WHERE id = ?').get(ID_B).peer_version, null);

  storeCardAs060(ctx.store, directory.readCard(makeCardOf(B, { now: NOW - 2 * HOUR, version: null })));
  const settled = await settleWaiting({ lease: ctx.lease, identity: A, now: NOW + SECOND, certs });
  assert.equal(settled.applied, 1);
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1-rc.1' });
});

test('kept-hello keeps 0.6.0 JSON pending.data shape and applies version only once owner calls addFriend', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-kept-hello-' });
  storeCardAs060(ctx.store, directory.readCard(makeCardOf(B, { now: NOW - 2 * HOUR, version: null })));

  const hello = makeMessage({
    kind: 'hello',
    from: B,
    to: A,
    id: mid(34),
    created: NOW - MINUTE,
    expires: NOW + DAY,
    attrs: { heyfleet: '0.7.2' },
    sealAttrs: { v: '1', k: 'hello', to: friends.idText(A.id) },
  });
  const res = await deliver(ctx, [hello.pulled], NOW);
  assert.equal(res.results[0].result, 'applied');
  assert.equal(res.results[0].reason, 'kept');

  const [row] = pendingRows(ctx.store).filter((r) => r.message_id === hello.idHex);
  assert.equal(row.kind, 'kept-hello');
  assert.equal(row.sender_version, '0.7.2');
  const parsed = JSON.parse(row.data);
  assert.deepEqual(Object.keys(parsed).sort(), ['received', 'receiverCode', 'request', 'senderCode'], '0.6.0 JSON shape unchanged');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, 'not a friend yet');

  const added = friends.addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW + SECOND });
  assert.equal(added.outcome, 'friend');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.2' }, 'applied once friend');
});

test('waiting-notice keeps 0.6.0 JSON pending.data shape, does not update friends before friendship, and promotes both messages.sender_version and friends.peer_version', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-waiting-notice-' });
  storeCardAs060(ctx.store, directory.readCard(makeCardOf(B, { now: NOW - 2 * HOUR, version: null })));
  friends.addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW - HOUR });

  const msg = notice({
    n: 35,
    from: B,
    created: NOW - MINUTE,
    expires: NOW + DAY,
    attrs: { heyfleet: '0.7.3' },
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  const res = await deliver(ctx, [msg.pulled], NOW);
  assert.equal(res.results[0].result, 'waiting');

  const [row] = pendingRows(ctx.store).filter((r) => r.message_id === msg.idHex);
  assert.equal(row.kind, 'waiting-notice');
  assert.equal(row.sender_version, '0.7.3');
  const parsed = JSON.parse(row.data);
  assert.deepEqual(Object.keys(parsed).sort(), ['account', 'outcome', 'plaintext', 'toBot'], '0.6.0 JSON shape unchanged');
  assert.equal(ctx.store.db.prepare('SELECT peer_version FROM friends WHERE id = ?').get(ID_B).peer_version, null, 'not applied before friendship');

  // Now B's hello arrives (older than the waiting notice, with 0.7.0) -> makes friendship and promotes waiting-notice.
  const hello = makeMessage({
    kind: 'hello',
    from: B,
    to: A,
    id: mid(36),
    created: NOW - 2 * MINUTE,
    expires: NOW + DAY,
    attrs: { heyfleet: '0.7.0' },
    sealAttrs: { v: '1', k: 'hello', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [hello.pulled], NOW + SECOND)).results[0].reason, 'friend');
  assert.equal(messageRow(ctx.store, msg.idHex).sender_version, '0.7.3', 'promoted notice keeps sender_version');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.3' }, 'newer promoted notice wins over older hello');
});

test('legacy pending rows with sender_version IS NULL preserve NULL on promoted messages and do not clear a known peer version', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-legacy-pending-' });
  keepCard(ctx.store, B, { now: NOW - 2 * HOUR, version: '0.7.0' });
  friends.addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW - HOUR });

  // Seed a 0.6.0 waiting-notice row (sender_version IS NULL) newer than B's card.
  const oldWaiting = notice({ n: 37, from: B, created: NOW - MINUTE, expires: NOW + DAY });
  ctx.store.db
    .prepare(`INSERT INTO pending (message_id, kind, from_id, created, expires, data, sender_version) VALUES (?, 'waiting-notice', ?, ?, ?, ?, NULL)`)
    .run(
      oldWaiting.idHex,
      ID_B,
      NOW - MINUTE,
      NOW + DAY,
      JSON.stringify({ plaintext: oldWaiting.plaintext.toString('base64'), outcome: 'label only', account: ACCOUNT_B, toBot: 'kq' }),
    );

  // Also seed a 0.6.0 waiting-hello row (sender_version IS NULL) newer than B's card.
  const oldHello = makeMessage({ kind: 'hello', from: B, to: A, id: mid(38), created: NOW, expires: NOW + DAY });
  ctx.store.db
    .prepare(`INSERT INTO pending (message_id, kind, from_id, created, expires, data, sender_version) VALUES (?, 'waiting-hello', ?, ?, ?, ?, NULL)`)
    .run(oldHello.idHex, ID_B, NOW, NOW + DAY, oldHello.plaintext);

  const settled = await settleWaiting({ lease: ctx.lease, identity: A, now: NOW + SECOND, certs });
  assert.equal(settled.applied, 1);
  assert.equal(messageRow(ctx.store, oldWaiting.idHex).sender_version, null, 'legacy waiting-notice stays NULL (not recorded)');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.0' }, 'legacy NULL metadata does not clear known peer');

  // Legacy kept-hello row with sender_version IS NULL on C also does not clear C's known 0.7.0 card.
  keepCard(ctx.store, C, { now: NOW - 2 * HOUR, version: '0.7.0' });
  ctx.store.db
    .prepare(`INSERT INTO pending (message_id, kind, from_id, created, expires, data, sender_version) VALUES (?, 'kept-hello', ?, ?, ?, ?, NULL)`)
    .run(
      hex(mid(39)),
      ID_C,
      NOW,
      NOW + DAY,
      JSON.stringify({ request: hex(req(39)), senderCode: hex(codeRaw(C)), receiverCode: hex(codeRaw(A)), received: NOW }),
    );
  const addedC = friends.addFriend(ctx.store, { self: selfOf(A), peer: { id: C.id, code: codeRaw(C) }, now: NOW + SECOND });
  assert.equal(addedC.outcome, 'friend');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_C), { state: 'known', version: '0.7.0' }, 'legacy kept-hello NULL metadata does not clear known peer');
});

// ------------------------------------------------------------ duplicates & repeated ends

test('duplicate redeliveries of notices and reads never update friends.peer_version', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-duplicates-' });
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  keepCard(ctx.store, B, { now: NOW - HOUR, version: '0.7.0' });

  const n1 = notice({
    n: 41,
    from: B,
    created: NOW,
    expires: NOW + DAY,
    attrs: { heyfleet: '0.7.0' },
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [n1.pulled], NOW)).results[0].result, 'stored');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.0' });

  // Redeliver the exact same notice with a tampered/different heyfleet attribute -> DUPLICATE, must NOT touch friends.
  const dupNotice = redeliver({ ...n1.pulled, attributes: { ...n1.pulled.attributes, heyfleet: '0.9.9' } }, 'ack-dup-1');
  assert.equal((await deliver(ctx, [dupNotice], NOW + MINUTE)).results[0].result, 'duplicate');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.0' }, 'duplicate notice ignored');
  assert.equal(messageRow(ctx.store, n1.idHex).sender_version, '0.7.0');

  // Same for a duplicate read.
  const r1 = readOf(hex(freshId()), {
    from: B,
    created: NOW + 2 * MINUTE,
    attrs: { heyfleet: '0.7.1' },
    sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [r1.pulled], NOW + 2 * MINUTE)).results[0].result, 'applied');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1' });

  const dupRead = redeliver({ ...r1.pulled, attributes: { ...r1.pulled.attributes, heyfleet: '0.9.8' } }, 'ack-dup-2');
  assert.equal((await deliver(ctx, [dupRead], NOW + 3 * MINUTE)).results[0].result, 'duplicate');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1' }, 'duplicate read ignored');
});

test('repeated end updates friends.peer_version and sent.end_version only when noteEnd actually ended an open job', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-repeated-end-' });
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  keepCard(ctx.store, B, { now: NOW - HOUR, version: '0.7.0' });
  const job = queueJob(ctx.store, { self: A, to: B, created: NOW - MINUTE });
  clearOutbox(ctx.store);

  // First end actually ends the open job -> updates friends.peer_version, sent.end_version, and messages.sender_version.
  const e1 = endFrom(job.messageId, {
    from: B,
    to: A,
    created: NOW,
    outcome: 'done',
    result: 'finished',
    attrs: { heyfleet: '0.7.1' },
  });
  assert.equal((await deliver(ctx, [e1.pulled], NOW)).results[0].result, 'applied');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1' });
  assert.equal(sentRowOf(ctx.store, job.messageId).end_version, '0.7.1');
  assert.equal(messageRow(ctx.store, `end-${job.messageId}`).sender_version, '0.7.1');

  // Redeliver the exact same end with a different heyfleet attribute (hits commitEnd again because row id is end-<jobId>).
  const e1Again = redeliver({ ...e1.pulled, attributes: { ...e1.pulled.attributes, heyfleet: '0.9.9' } }, 'ack-end-again');
  assert.equal((await deliver(ctx, [e1Again], NOW + SECOND)).results[0].result, 'applied');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1' }, 'repeated same end leaves peer_version untouched');
  assert.equal(sentRowOf(ctx.store, job.messageId).end_version, '0.7.1', 'repeated same end leaves end_version untouched');

  // A brand-new newer end for the already-ended job (different messageId, newer created, different version) -> noteEnd returns null -> untouched.
  const e2 = endFrom(job.messageId, {
    from: B,
    to: A,
    created: NOW + MINUTE,
    outcome: 'failed',
    result: 'late',
    attrs: { heyfleet: '0.8.0' },
  });
  assert.equal((await deliver(ctx, [e2.pulled], NOW + MINUTE)).results[0].result, 'applied');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1' }, 'no-op second end leaves peer_version untouched');
  assert.equal(sentRowOf(ctx.store, job.messageId).end_version, '0.7.1', 'no-op second end leaves end_version untouched');

  // An end for an unknown job id -> noteEnd returns null -> leaves peer_version untouched.
  const eUnknown = endFrom(hex(freshId()), {
    from: B,
    to: A,
    created: NOW + 2 * MINUTE,
    outcome: 'done',
    attrs: { heyfleet: '0.8.5' },
  });
  assert.equal((await deliver(ctx, [eUnknown.pulled], NOW + 2 * MINUTE)).results[0].result, 'applied');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1' }, 'end for unknown job leaves peer_version untouched');
});

// ------------------------------------------------------------ removal + re-add with peer clock skew

for (const [label, doRemove] of [
  ['new removeFriend', (store, peerId, now) => friends.removeFriend(store, { peerId, now })],
  ['simulated 0.6.0 removeFriend', (store, peerId, now) => removeFriendAs060(store, peerId, now)],
]) {
  test(`remove and re-add under peer clock skew (${label}): stale 0.7.0 does not survive, duplicate pre-removal notice does not revive it, and post-re-add earlier timestamp updates cleanly`, T, async (t) => {
    const ctx = setup(t, { prefix: 'version-clock-skew-' });
    const T_ADD = T0;
    const T_SKEWED_MSG = T0 + 900_000; // peer clock ahead of local time
    const T_REMOVE = T0 + 660_000;     // local removal earlier than peer's signed created
    const T_READD = T0 + 720_000;      // re-add after removal
    const T_CORRECTED = T0 + 780_000;  // peer clock corrected: after T_REMOVE, still < T_SKEWED_MSG

    // Befriend B with no versioned card (store a 0.6.0 card with cards.version NULL so pinned keys work).
    storeCardAs060(ctx.store, directory.readCard(makeCardOf(B, { now: T_ADD - DAY, version: null })));
    befriendOn(ctx.store, A, B, { card: false, now: T_ADD });

    // Verified notice from B carrying 0.7.0 with peer clock ahead (created = T_SKEWED_MSG).
    const skewedNotice = notice({
      n: 51,
      from: B,
      created: T_SKEWED_MSG,
      expires: T_SKEWED_MSG + DAY,
      attrs: { heyfleet: '0.7.0' },
      sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
    });
    assert.equal((await deliver(ctx, [skewedNotice.pulled], T_REMOVE - MINUTE)).results[0].result, 'stored');
    assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.0' }, 'set-up: 0.7.0 recorded');

    // Remove B at T_REMOVE (earlier than T_SKEWED_MSG).
    doRemove(ctx.store, B.id, T_REMOVE);
    assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, 'unseen while removed');
    // Historical message row keeps its sender_version after removal.
    assert.equal(messageRow(ctx.store, skewedNotice.idHex).sender_version, '0.7.0', 'history preserved after removal');

    // Re-add B and complete friendship via receiveHello at T_READD (without version metadata).
    friends.addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: T_READD });
    const reHello = friends.receiveHello(ctx.store, {
      self: selfOf(A),
      message: {
        kind: 'hello',
        from: B.id,
        to: A.id,
        id: mid(52),
        created: T_READD,
        expires: T_READD + DAY,
        payload: { request: req(52), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
      },
      now: T_READD,
      keys: cardKeys(B),
      address: ADDRESS.get(B),
    });
    assert.equal(reHello.outcome, 'friend');

    // Stale pre-removal 0.7.0 MUST NOT survive!
    assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, 'stale 0.7.0 did not survive removal');

    // Duplicate redelivery of the pre-removal notice MUST NOT revive 0.7.0.
    assert.equal((await deliver(ctx, [redeliver(skewedNotice.pulled, 'ack-skew-dup')], T_READD + SECOND)).results[0].result, 'duplicate');
    assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, 'duplicate did not revive stale 0.7.0');

    // Subsequent verified post-re-add message after peer clock correction (T_CORRECTED < T_SKEWED_MSG) MUST update peerVersion cleanly!
    const correctedNotice = notice({
      n: 53,
      from: B,
      created: T_CORRECTED,
      expires: T_CORRECTED + DAY,
      attrs: { heyfleet: '0.7.1' },
      sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
    });
    assert.equal((await deliver(ctx, [correctedNotice.pulled], T_CORRECTED)).results[0].result, 'stored');
    assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1' }, 'clock-corrected post-re-add message updated peerVersion');
  });
}

test('simulated 0.6.0 remove and 0.6.0 re-add under peer clock skew: mismatched peer_version_removed_at hides stale 0.7.0 and lets earlier post-re-add message update', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-clock-skew-060-readd-' });
  const T_ADD = T0;
  const T_SKEWED_MSG = T0 + 900_000;
  const T_REMOVE = T0 + 660_000;
  const T_READD = T0 + 720_000;
  const T_CORRECTED = T0 + 780_000;

  storeCardAs060(ctx.store, directory.readCard(makeCardOf(B, { now: T_ADD - DAY, version: null })));
  befriendOn(ctx.store, A, B, { card: false, now: T_ADD });

  const skewedNotice = notice({
    n: 56,
    from: B,
    created: T_SKEWED_MSG,
    expires: T_SKEWED_MSG + DAY,
    attrs: { heyfleet: '0.7.0' },
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [skewedNotice.pulled], T_REMOVE - MINUTE)).results[0].result, 'stored');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.0' }, 'set-up: 0.7.0 recorded');

  // An older 0.6.0 program runs BOTH removeFriend and addFriend + receiveHello,
  // leaving peer_version = '0.7.0', peer_version_at = T_SKEWED_MSG (> T_REMOVE),
  // and peer_version_removed_at = NULL while removed_at = T_REMOVE.
  removeFriendAs060(ctx.store, B.id, T_REMOVE);
  readdFriendAs060(ctx.store, B, T_READD);

  const row = ctx.store.db
    .prepare('SELECT state, removed_at, peer_version, peer_version_at, peer_version_removed_at FROM friends WHERE id = ?')
    .get(ID_B);
  assert.deepEqual({ ...row }, {
    state: 'friend',
    removed_at: T_REMOVE,
    peer_version: '0.7.0',
    peer_version_at: T_SKEWED_MSG,
    peer_version_removed_at: null,
  }, 'set-up: 0.6.0 left stale peer_version columns intact across remove + re-add');

  // New code must reject the stale cached observation via peer_version_removed_at IS removed_at.
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, 'mismatched peer_version_removed_at returns unseen');

  // Duplicate redelivery of the pre-removal notice does not revive 0.7.0.
  assert.equal((await deliver(ctx, [redeliver(skewedNotice.pulled, 'ack-skew-060-dup')], T_READD + SECOND)).results[0].result, 'duplicate');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unseen', version: null }, 'duplicate did not revive stale 0.7.0');

  // Verified post-re-add notice at T_CORRECTED (< T_SKEWED_MSG) discards the mismatched
  // cached timestamp before comparing and updates peerVersion cleanly.
  const correctedNotice = notice({
    n: 57,
    from: B,
    created: T_CORRECTED,
    expires: T_CORRECTED + DAY,
    attrs: { heyfleet: '0.7.1' },
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [correctedNotice.pulled], T_CORRECTED)).results[0].result, 'stored');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1' }, 'post-re-add earlier timestamp updated peerVersion');
});

// ------------------------------------------------------------ messages.sender_version retention scope

test('expired kept-hello leaves no permanent version history in messages after 8 days and settleWaiting', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-expired-hello-' });
  storeCardAs060(ctx.store, directory.readCard(makeCardOf(B, { now: NOW - 2 * HOUR, version: null })));

  const hello = makeMessage({
    kind: 'hello',
    from: B,
    to: A,
    id: mid(61),
    created: NOW,
    expires: NOW + WEEK,
    attrs: { heyfleet: '0.7.6' },
    sealAttrs: { v: '1', k: 'hello', to: friends.idText(A.id) },
  });
  const res = await deliver(ctx, [hello.pulled], NOW);
  assert.equal(res.results[0].result, 'applied');
  assert.equal(res.results[0].reason, 'kept');

  // Pending kept-hello holds 0.7.6 while unexpired, but messages duplicate row keeps sender_version NULL.
  const [kept] = pendingRows(ctx.store).filter((r) => r.message_id === hello.idHex);
  assert.equal(kept.kind, 'kept-hello');
  assert.equal(kept.sender_version, '0.7.6');
  assert.equal(messageRow(ctx.store, hello.idHex).sender_version, null, 'hello duplicate row holds no sender_version');

  // Never accept it; advance fake clock 8 days and settleWaiting.
  await settleWaiting({ lease: ctx.lease, identity: A, now: NOW + 8 * DAY, certs });
  assert.deepEqual(pendingRows(ctx.store).filter((r) => r.message_id === hello.idHex), [], 'expired kept-hello deleted');
  assert.equal(messageRow(ctx.store, hello.idHex).sender_version, null, 'messages row for expired hello leaves no version history');
});

test('messages.sender_version is null for accept, read, and rotate rows while kept on notice, end, friends, and sent', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-msg-col-scope-' });
  storeCardAs060(ctx.store, directory.readCard(makeCardOf(B, { now: NOW - 2 * HOUR, version: null })));
  const { request } = friends.addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW - HOUR });
  clearOutbox(ctx.store);

  // 1. accept -> becomes friend, updates friends.peer_version, messages.sender_version is NULL.
  const accept = makeMessage({
    kind: 'accept',
    from: B,
    to: A,
    id: mid(62),
    created: NOW,
    expires: NOW + DAY,
    payload: { request: Buffer.from(request, 'hex'), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
    attrs: { heyfleet: '0.7.1' },
    sealAttrs: { v: '1', k: 'accept', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [accept.pulled], NOW)).results[0].reason, 'friend');
  assert.equal(messageRow(ctx.store, accept.idHex).sender_version, null, 'accept row has null sender_version');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.1' });

  // 2. notice -> messages.sender_version IS stored and updates friends.peer_version.
  const msg = notice({
    n: 63,
    from: B,
    created: NOW + SECOND,
    expires: NOW + DAY,
    attrs: { heyfleet: '0.7.2' },
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [msg.pulled], NOW + SECOND)).results[0].result, 'stored');
  assert.equal(messageRow(ctx.store, msg.idHex).sender_version, '0.7.2', 'notice keeps sender_version');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.2' });

  // 3. read -> updates sent.read_version and friends.peer_version, messages.sender_version is NULL.
  const job = queueJob(ctx.store, { self: A, to: B, created: NOW });
  clearOutbox(ctx.store);
  const rd = readOf(job.messageId, {
    from: B,
    created: NOW + 2 * SECOND,
    attrs: { heyfleet: '0.7.3' },
    sealAttrs: { v: '1', k: 'read', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [rd.pulled], NOW + 2 * SECOND)).results[0].result, 'applied');
  assert.equal(messageRow(ctx.store, rd.idHex).sender_version, null, 'read row has null sender_version');
  assert.equal(sentRowOf(ctx.store, job.messageId).read_version, '0.7.3', 'sent.read_version preserved');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.3' });

  // 4. rotate -> updates friends.peer_version, messages.sender_version is NULL.
  const rot = makeMessage({
    kind: 'rotate',
    from: B,
    to: A,
    id: mid(64),
    created: NOW + 3 * SECOND,
    expires: NOW + DAY,
    attrs: { heyfleet: '0.7.4' },
    sealAttrs: { v: '1', k: 'rotate', to: friends.idText(A.id) },
  });
  assert.equal((await deliver(ctx, [rot.pulled], NOW + 3 * SECOND)).results[0].result, 'applied');
  assert.equal(messageRow(ctx.store, rot.idHex).sender_version, null, 'rotate row has null sender_version');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.4' });

  // 5. end -> updates sent.end_version, friends.peer_version, AND messages.sender_version on end-<jobId>.
  const endMsg = endFrom(job.messageId, {
    from: B,
    to: A,
    created: NOW + 4 * SECOND,
    outcome: 'done',
    result: 'ok',
    attrs: { heyfleet: '0.7.5' },
  });
  assert.equal((await deliver(ctx, [endMsg.pulled], NOW + 4 * SECOND)).results[0].result, 'applied');
  assert.equal(messageRow(ctx.store, `end-${job.messageId}`).sender_version, '0.7.5', 'end row keeps sender_version');
  assert.equal(sentRowOf(ctx.store, job.messageId).end_version, '0.7.5', 'sent.end_version preserved');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '0.7.5' });
});
