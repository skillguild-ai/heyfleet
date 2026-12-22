// Tests for issue 145, point 2: pre-removal notices refused as `stale` on
// arrival after re-add (when `friend` and when `added`) and upon promotion
// from `pending` (`waiting-notice`), with boundary `created === removed_at`
// vs `created === removed_at + 1`, signature precedence, and `not-friends`
// for currently-removed peers.
// Requirement: issue.md point 2; openspec/changes/refuse-notices-from-before-a-removal/specs/identity-and-friends/spec.md; interface.md section 2.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { idText, isFriend, removeFriend } from '../../core/friends.js';
import { setChat } from '../../core/chats.js';
import { listUnread } from '../../core/notices.js';
import * as receive from '../../core/receive.js';
import { repoRoot } from './helpers/procs.js';
import {
  A, B, C, T0, MINUTE, HOUR, DAY,
  ACCOUNT_B, SUBSCRIPTION, JWK, certs,
  mid, makeMessage, notice, makeToken,
  storeCardOf, befriend, addOnly,
  messageRows, pendingRows, fakePubSub, acks,
} from './helpers/messages.js';

const B_ID = idText(B.id);
const REMOVED_AT = T0 + 5 * MINUTE;
const READDED_AT = T0 + 6 * MINUTE;
const ARRIVAL = T0 + 10 * MINUTE;

function setupCtx(t) {
  const base = process.env.TMPDIR || path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'issue145-preremoval-'));
  const file = path.join(dir, 'store.db');
  const store = openStore(file, { now: () => T0 });
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  t.after(() => {
    try { lease.release(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(lease.tryAcquire(), true, 'test lease acquired');
  setChat(store, { chat: 'chat-kb', bot: 'kb', now: T0 });
  return { dir, file, store, lease };
}

const receiveBatch = (ctx, ps, batch, { now = ARRIVAL, certs: certsFn = certs } = {}) =>
  receive.receiveBatch({
    lease: ctx.lease,
    pubsub: ps,
    subscription: SUBSCRIPTION,
    identity: A,
    batch,
    now,
    certs: certsFn,
  });

const settleWaiting = (ctx, { now = ARRIVAL } = {}) =>
  receive.settleWaiting({
    lease: ctx.lease,
    identity: A,
    now,
    certs,
  });

const auditFor = (store, idHex) => store.auditLog().filter((l) => l.id === idHex);

// Captures a real `waiting-notice` pending row created by receiveBatch (before
// removal) so promotion tests exercise the exact stored row shape without
// fabricating internal binary formats.
async function captureWaitingNoticeRow(t, noticeMsg, { now = T0 + MINUTE } = {}) {
  const tmp = setupCtx(t);
  storeCardOf(tmp.store, B);
  addOnly(tmp.store, B, { now: T0 - DAY });
  const out = await receiveBatch(tmp, fakePubSub(), [noticeMsg.pulled], { now });
  assert.equal(out.results[0].result, 'waiting', 'capture set-up: notice stored as waiting-notice');
  const rows = pendingRows(tmp.store).filter((r) => r.kind === 'waiting-notice');
  assert.equal(rows.length, 1);
  return rows[0];
}

function insertPendingRow(store, row) {
  store.db
    .prepare('INSERT INTO pending (message_id, kind, from_id, data, created, expires) VALUES (?, ?, ?, ?, ?, ?)')
    .run(row.message_id, row.kind, row.from_id, row.data, row.created, row.expires);
}

test('point 2: pre-removal notice arriving after re-add (friend) is refused as stale, acknowledged, and not stored', async (t) => {
  const ctx = setupCtx(t);
  befriend(ctx.store, B, { now: T0 - DAY });
  removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
  befriend(ctx.store, B, { now: READDED_AT, card: false, helloId: mid(0xf1) });
  assert.equal(isFriend(ctx.store, B.id), true);

  const oldNotice = notice({ n: 1, created: REMOVED_AT - 10_000, expires: T0 + HOUR, body: 'written before removal' });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [oldNotice.pulled]);

  assert.equal(out.results[0].result, 'refused');
  assert.equal(out.results[0].reason, 'stale');
  assert.equal(out.results[0].messageId, oldNotice.idHex);
  assert.equal(out.results[0].from, B_ID);
  assert.equal(out.counts.refused, 1);
  assert.equal(out.counts.stored, 0);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
  assert.deepEqual(messageRows(ctx.store).filter((r) => r.kind === 'notice'), []);
  assert.deepEqual(pendingRows(ctx.store), []);
  assert.deepEqual(listUnread(ctx.store, { chat: 'chat-kb', now: ARRIVAL }), []);
  assert.equal(auditFor(ctx.store, oldNotice.idHex).at(-1)?.result, 'refused: stale');
});

test('point 2 boundary: created === removed_at is refused as stale; created === removed_at + 1 is stored', async (t) => {
  const ctx = setupCtx(t);
  befriend(ctx.store, B, { now: T0 - DAY });
  removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
  befriend(ctx.store, B, { now: READDED_AT, card: false, helloId: mid(0xf1) });

  const atRemoval = notice({ n: 1, created: REMOVED_AT, expires: T0 + HOUR, body: 'at exact removal' });
  const justAfter = notice({ n: 2, created: REMOVED_AT + 1, expires: T0 + HOUR, body: '1 ms after removal' });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [atRemoval.pulled, justAfter.pulled]);

  assert.equal(out.results[0].result, 'refused');
  assert.equal(out.results[0].reason, 'stale');
  assert.equal(out.results[1].result, 'stored');
  assert.equal(out.counts.refused, 1);
  assert.equal(out.counts.stored, 1);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2']]);
  assert.equal(auditFor(ctx.store, atRemoval.idHex).at(-1)?.result, 'refused: stale');
  assert.equal(auditFor(ctx.store, justAfter.idHex).at(-1)?.result, 'stored');

  const unread = listUnread(ctx.store, { chat: 'chat-kb', now: ARRIVAL });
  assert.deepEqual(unread.map((n) => n.messageId), [justAfter.idHex]);
  assert.equal(unread[0].body, '1 ms after removal');
});

test('point 2: pre-removal notice arriving while peer is re-added (state added) is refused as stale, not queued in pending; post-removal waits', async (t) => {
  const ctx = setupCtx(t);
  befriend(ctx.store, B, { now: T0 - DAY });
  removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
  addOnly(ctx.store, B, { now: READDED_AT });
  assert.equal(isFriend(ctx.store, B.id), false);

  const before = notice({ n: 1, created: REMOVED_AT - 1000, expires: T0 + HOUR });
  const exact = notice({ n: 2, created: REMOVED_AT, expires: T0 + HOUR });
  const after = notice({ n: 3, created: REMOVED_AT + 1, expires: T0 + HOUR });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [before.pulled, exact.pulled, after.pulled]);

  assert.equal(out.results[0].result, 'refused');
  assert.equal(out.results[0].reason, 'stale');
  assert.equal(out.results[1].result, 'refused');
  assert.equal(out.results[1].reason, 'stale');
  assert.equal(out.results[2].result, 'waiting');
  assert.equal(out.results[2].reason, 'not-friends-yet');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2', 'ack-3']]);
  assert.equal(auditFor(ctx.store, before.idHex).at(-1)?.result, 'refused: stale');
  assert.equal(auditFor(ctx.store, exact.idHex).at(-1)?.result, 'refused: stale');
  assert.deepEqual(
    pendingRows(ctx.store).filter((r) => r.kind === 'waiting-notice').map((r) => r.message_id),
    [after.idHex],
    'only the post-removal notice may wait in pending',
  );
  assert.deepEqual(messageRows(ctx.store).filter((r) => r.kind === 'notice'), []);
});

test('point 2: pre-removal waiting-notice in pending is refused as stale upon promotion via hello in receiveBatch; post-removal is stored', async (t) => {
  const staleNotice = notice({ n: 1, created: REMOVED_AT, expires: T0 + HOUR, body: 'stale waiting' });
  const freshNotice = notice({ n: 2, created: REMOVED_AT + 1, expires: T0 + HOUR, body: 'fresh waiting' });
  const staleRow = await captureWaitingNoticeRow(t, staleNotice);
  const freshRow = await captureWaitingNoticeRow(t, freshNotice);

  const ctx = setupCtx(t);
  befriend(ctx.store, B, { now: T0 - DAY });
  removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
  addOnly(ctx.store, B, { now: READDED_AT });
  insertPendingRow(ctx.store, staleRow);
  insertPendingRow(ctx.store, freshRow);

  const hello = makeMessage({
    kind: 'hello',
    from: B,
    id: mid(0x30),
    ackId: 'ack-hello',
    created: READDED_AT + 1000,
    expires: T0 + HOUR,
  });
  const out = await receiveBatch(ctx, fakePubSub(), [hello.pulled]);
  assert.equal(out.results[0].result, 'applied');
  assert.equal(out.results[0].reason, 'friend');
  assert.equal(isFriend(ctx.store, B.id), true);

  assert.deepEqual(pendingRows(ctx.store).filter((r) => r.kind === 'waiting-notice'), [], 'both waiting notices consumed');
  assert.deepEqual(
    messageRows(ctx.store).filter((r) => r.kind === 'notice').map((r) => r.message_id),
    [freshNotice.idHex],
    'only the post-removal waiting notice is stored',
  );
  assert.equal(auditFor(ctx.store, staleNotice.idHex).at(-1)?.result, 'refused: stale');
  assert.equal(auditFor(ctx.store, freshNotice.idHex).at(-1)?.result, 'stored');
  assert.deepEqual(listUnread(ctx.store, { chat: 'chat-kb', now: ARRIVAL }).map((n) => n.messageId), [freshNotice.idHex]);
});

test('point 2: pre-removal waiting-notice in pending is refused as stale upon promotion via settleWaiting; post-removal is stored', async (t) => {
  const staleNotice = notice({ n: 1, created: REMOVED_AT - 500, expires: T0 + HOUR, body: 'stale settle' });
  const freshNotice = notice({ n: 2, created: REMOVED_AT + 1, expires: T0 + HOUR, body: 'fresh settle' });
  const staleRow = await captureWaitingNoticeRow(t, staleNotice);
  const freshRow = await captureWaitingNoticeRow(t, freshNotice);

  const ctx = setupCtx(t);
  befriend(ctx.store, B, { now: T0 - DAY });
  removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
  befriend(ctx.store, B, { now: READDED_AT, card: false, helloId: mid(0xf2) });
  insertPendingRow(ctx.store, staleRow);
  insertPendingRow(ctx.store, freshRow);

  await settleWaiting(ctx, { now: ARRIVAL });

  assert.deepEqual(pendingRows(ctx.store).filter((r) => r.kind === 'waiting-notice'), []);
  assert.deepEqual(
    messageRows(ctx.store).filter((r) => r.kind === 'notice').map((r) => r.message_id),
    [freshNotice.idHex],
  );
  assert.equal(auditFor(ctx.store, staleNotice.idHex).at(-1)?.result, 'refused: stale');
  assert.equal(auditFor(ctx.store, freshNotice.idHex).at(-1)?.result, 'stored');
});

test('point 2 precedence: bad signature on a pre-removal notice is still refused as signature, not stale', async (t) => {
  for (const state of ['friend', 'added']) {
    const ctx = setupCtx(t);
    befriend(ctx.store, B, { now: T0 - DAY });
    removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
    if (state === 'friend') befriend(ctx.store, B, { now: READDED_AT, card: false, helloId: mid(0xf3) });
    else addOnly(ctx.store, B, { now: READDED_AT });

    const forged = notice({ n: 1, created: REMOVED_AT - 1000, expires: T0 + HOUR, edSigner: C });
    const out = await receiveBatch(ctx, fakePubSub(), [forged.pulled]);
    assert.equal(out.results[0].result, 'refused', `state=${state}`);
    assert.equal(out.results[0].reason, 'signature', `state=${state}: signature must precede stale`);
    assert.equal(auditFor(ctx.store, forged.idHex).at(-1)?.result, 'refused: signature');
    assert.deepEqual(messageRows(ctx.store).filter((r) => r.kind === 'notice'), []);
    assert.deepEqual(pendingRows(ctx.store), []);
  }
});

test('point 2: currently-removed peer (not re-added) is still refused as not-friends, not stale', async (t) => {
  const ctx = setupCtx(t);
  befriend(ctx.store, B, { now: T0 - DAY });
  removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });

  const pre = notice({ n: 1, created: REMOVED_AT - 1000, expires: T0 + HOUR });
  const post = notice({ n: 2, created: REMOVED_AT + 1000, expires: T0 + HOUR });
  const ps = fakePubSub();
  const out = await receiveBatch(ctx, ps, [pre.pulled, post.pulled]);

  assert.equal(out.results[0].result, 'refused');
  assert.equal(out.results[0].reason, 'not-friends');
  assert.equal(out.results[1].result, 'refused');
  assert.equal(out.results[1].reason, 'not-friends');
  assert.equal(auditFor(ctx.store, pre.idHex).at(-1)?.result, 'refused: not-friends');
  assert.equal(auditFor(ctx.store, post.idHex).at(-1)?.result, 'refused: not-friends');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2']]);
});

test('point 4a race (friend): B removed and re-added as friend while certs() is fetching Google keys -> pre-removal notice refused as stale at commit; contrast post-removal stored', async (t) => {
  // Pre-removal notice (created === REMOVED_AT): refused as stale at commit.
  {
    const ctx = setupCtx(t);
    befriend(ctx.store, B, { now: T0 - DAY });

    const m = notice({
      n: 1,
      created: REMOVED_AT,
      expires: T0 + HOUR,
      body: 'sent before mid-flight removal',
      token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: REMOVED_AT, expMs: T0 + HOUR }),
    });
    const ps = fakePubSub();
    let certsCalled = 0;
    const out = await receiveBatch(ctx, ps, [m.pulled], {
      certs: async () => {
        certsCalled += 1;
        removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
        befriend(ctx.store, B, { now: READDED_AT, card: false, helloId: mid(0xf4) });
        return { keys: [JWK] };
      },
    });

    assert.equal(certsCalled, 1, 'race ran inside certs()');
    assert.equal(out.results[0].result, 'refused');
    assert.equal(out.results[0].reason, 'stale');
    assert.equal(out.counts.refused, 1);
    assert.equal(out.counts.stored, 0);
    assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
    assert.deepEqual(messageRows(ctx.store).filter((r) => r.kind === 'notice'), []);
    assert.deepEqual(pendingRows(ctx.store), []);
    assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.result, 'refused: stale');
  }

  // Contrast: notice created 1 ms after removal (created === REMOVED_AT + 1) during the same race is stored.
  {
    const ctx = setupCtx(t);
    befriend(ctx.store, B, { now: T0 - DAY });

    const m = notice({
      n: 2,
      created: REMOVED_AT + 1,
      expires: T0 + HOUR,
      body: 'sent after mid-flight removal',
      token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: REMOVED_AT + 1, expMs: T0 + HOUR }),
    });
    const ps = fakePubSub();
    let certsCalled = 0;
    const out = await receiveBatch(ctx, ps, [m.pulled], {
      certs: async () => {
        certsCalled += 1;
        removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
        befriend(ctx.store, B, { now: READDED_AT, card: false, helloId: mid(0xf5) });
        return { keys: [JWK] };
      },
    });

    assert.equal(certsCalled, 1, 'contrast: race ran inside certs()');
    assert.equal(out.results[0].result, 'stored', 'contrast: post-removal notice must be stored');
    assert.deepEqual(messageRows(ctx.store).filter((r) => r.kind === 'notice').map((r) => r.message_id), [m.idHex]);
  }
});

test('point 4a race (added): B removed and re-added as added while certs() is fetching Google keys -> pre-removal notice refused as stale at commit, not queued in pending; contrast post-removal waits', async (t) => {
  // Pre-removal notice (created === REMOVED_AT): refused as stale at commit, not inserted into pending.
  {
    const ctx = setupCtx(t);
    storeCardOf(ctx.store, B);
    addOnly(ctx.store, B, { now: T0 - DAY });

    const m = notice({
      n: 1,
      created: REMOVED_AT,
      expires: T0 + HOUR,
      body: 'sent before mid-flight removal while added',
      token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: REMOVED_AT, expMs: T0 + HOUR }),
    });
    const ps = fakePubSub();
    let certsCalled = 0;
    const out = await receiveBatch(ctx, ps, [m.pulled], {
      certs: async () => {
        certsCalled += 1;
        removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
        addOnly(ctx.store, B, { now: READDED_AT });
        return { keys: [JWK] };
      },
    });

    assert.equal(certsCalled, 1, 'race ran inside certs()');
    assert.equal(out.results[0].result, 'refused');
    assert.equal(out.results[0].reason, 'stale');
    assert.equal(out.counts.refused, 1);
    assert.equal(out.counts.waiting, 0);
    assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
    assert.deepEqual(pendingRows(ctx.store), []);
    assert.deepEqual(messageRows(ctx.store).filter((r) => r.kind === 'notice'), []);
    assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.result, 'refused: stale');
  }

  // Contrast: notice created 1 ms after removal (created === REMOVED_AT + 1) during the same race waits in pending.
  {
    const ctx = setupCtx(t);
    storeCardOf(ctx.store, B);
    addOnly(ctx.store, B, { now: T0 - DAY });

    const m = notice({
      n: 2,
      created: REMOVED_AT + 1,
      expires: T0 + HOUR,
      body: 'sent after mid-flight removal while added',
      token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: REMOVED_AT + 1, expMs: T0 + HOUR }),
    });
    const ps = fakePubSub();
    let certsCalled = 0;
    const out = await receiveBatch(ctx, ps, [m.pulled], {
      certs: async () => {
        certsCalled += 1;
        removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
        addOnly(ctx.store, B, { now: READDED_AT });
        return { keys: [JWK] };
      },
    });

    assert.equal(certsCalled, 1, 'contrast: race ran inside certs()');
    assert.equal(out.results[0].result, 'waiting', 'contrast: post-removal notice must wait in pending');
    assert.deepEqual(
      pendingRows(ctx.store).filter((r) => r.kind === 'waiting-notice').map((r) => r.message_id),
      [m.idHex],
    );
  }
});
