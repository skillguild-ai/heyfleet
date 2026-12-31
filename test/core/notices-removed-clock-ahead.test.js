// Tests of the notices of a removed friend whose clock runs ahead (2026-12-31):
// - `removeFriend` takes stored unread notices of the removed peer out of
//   `unread` (`state = 'read'`, `removed = now`) in its own transaction, so
//   even when the peer's clock ran ahead (`created > removed_at`) and the
//   owner later re-adds them and becomes friends again, the pre-removal
//   notice stays hidden in `listUnread`, `claimAnnouncements`, `readInbox()`,
//   and `readInbox({ id })` (`m.removed IS NULL`), while new notices created
//   after removal are shown and redelivery of the old notice is logged as
//   `duplicate` without re-storing it.
// - A notice already read while the sender was a friend (`state = 'read'`,
//   `removed = NULL`) is hidden by `readInbox({ id })` after `removeFriend`
//   and after `addOnly`, even when `created > removed_at`, while a current
//   friend's notice remains readable by id.
// - `core/notices.js`'s `AND f.state = 'friend'` guard still hides any legacy
//   unread row (`state = 'unread'`, `removed = NULL`) from a `removed` or
//   `added` peer whose `created > removed_at`, across `listUnread`,
//   `claimAnnouncements`, `readInbox()`, and `readInbox({ id })`, while a
//   still-current friend's notice remains visible.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { isFriend, removeFriend } from '../../core/friends.js';
import { setChat } from '../../core/chats.js';
import * as receive from '../../core/receive.js';
import * as notices from '../../core/notices.js';
import { repoRoot } from './helpers/procs.js';
import {
  A, B, C, T0, NOW, MINUTE, HOUR,
  SUBSCRIPTION, certs, mid, notice, redeliver,
  befriend, addOnly, messageRows, fakePubSub, acks,
} from './helpers/messages.js';
import { readAll } from './helpers/read-all.js';

const CHAT = 'chat-kq-home';
const AHEAD_CREATED = NOW + 5 * MINUTE; // B's clock is 5 minutes ahead of A's NOW
const EXPIRES = NOW + HOUR;
const REMOVED_AT = NOW + 1; // strictly earlier than AHEAD_CREATED

function setupCtx(t) {
  const base = process.env.TMPDIR || path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'issue145-clock-ahead-'));
  const file = path.join(dir, 'store.db');
  const store = openStore(file, { now: () => T0 });
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  t.after(() => {
    try { lease.release(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(lease.tryAcquire(), true, 'test lease acquired');
  assert.equal(setChat(store, { chat: CHAT, bot: 'kq', name: 'home', now: T0 }).status, 'set');
  return { dir, file, store, lease };
}

async function deliver(ctx, messages, { now = NOW } = {}) {
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: messages.map((m) => m.pulled),
    now,
    certs,
  });
  assert.deepEqual(
    out.results.map((r) => r.result),
    messages.map(() => 'stored'),
    'set-up: notices stored while sender is a friend',
  );
}

const stateOf = (store, idHex) =>
  store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(idHex)?.state ?? null;
const removedOf = (store, idHex) =>
  store.db.prepare('SELECT removed FROM messages WHERE message_id = ?').get(idHex)?.removed ?? null;

test('removed friend notice with created > removed_at is hidden in listUnread, claimAnnouncements, and readInbox', async (t) => {
  const ctx = setupCtx(t);
  befriend(ctx.store, B);

  const fromB = notice({
    n: 1,
    from: B,
    toBot: 'kq',
    created: AHEAD_CREATED,
    expires: EXPIRES,
    wake: true,
    body: 'clock ahead from B',
  });
  await deliver(ctx, [fromB]);

  // Contrast before removal: visible in listUnread.
  assert.deepEqual(
    notices.listUnread(ctx.store, { chat: CHAT, now: NOW }).map((n) => n.messageId),
    [fromB.idHex],
    'visible before removal',
  );

  // Remove B at NOW + 1 while notice.created is NOW + 5 min (> removed_at).
  removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
  assert.ok(AHEAD_CREATED > REMOVED_AT, 'set-up: notice.created is ahead of removed_at');

  for (const checkNow of [REMOVED_AT + 1, AHEAD_CREATED + MINUTE]) {
    assert.deepEqual(
      notices.listUnread(ctx.store, { chat: CHAT, now: checkNow }),
      [],
      `listUnread must hide removed friend notice at now=${checkNow}`,
    );
    assert.deepEqual(
      notices.claimAnnouncements(ctx.store, { chat: CHAT, now: checkNow }),
      { claimed: 0, unread: 0, hint: null },
      `claimAnnouncements must claim nothing at now=${checkNow}`,
    );
    assert.deepEqual(
      readAll(ctx.store, { chat: CHAT, now: checkNow }),
      [],
      `readInbox must return [] at now=${checkNow}`,
    );
  }
});

test('clock-ahead notice stored before removal stays hidden after re-add (friend again), while a new post-removal notice is returned and redelivery of the old notice is duplicate', async (t) => {
  const ctx = setupCtx(t);
  befriend(ctx.store, B);
  befriend(ctx.store, C);

  const oldFromB = notice({
    n: 1,
    from: B,
    toBot: 'kq',
    created: AHEAD_CREATED, // > REMOVED_AT
    expires: EXPIRES,
    wake: true,
    body: 'clock ahead before removal',
  });
  const fromC = notice({
    n: 2,
    from: C,
    toBot: 'kq',
    created: NOW,
    expires: EXPIRES,
    wake: true,
    body: 'unrelated friend C notice',
  });
  await deliver(ctx, [oldFromB, fromC]);

  // Remove B at REMOVED_AT (< oldFromB.created), then re-add B and become friends again.
  removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
  const readdedAt = REMOVED_AT + 1000;
  befriend(ctx.store, B, { now: readdedAt, card: false, helloId: mid(0xf1) });
  assert.equal(isFriend(ctx.store, B.id), true, 'B is a friend again');

  // Even after becoming friends again, oldFromB stays hidden in all notice queries (only C is visible).
  const checkNow = readdedAt + 100;
  assert.deepEqual(
    notices.listUnread(ctx.store, { chat: CHAT, now: checkNow }).map((n) => n.messageId),
    [fromC.idHex],
    'listUnread must keep pre-removal clock-ahead notice hidden after re-add',
  );
  assert.equal(stateOf(ctx.store, oldFromB.idHex), 'read', 'removeFriend must mark B\'s stored unread notice as read');
  assert.equal(removedOf(ctx.store, oldFromB.idHex), REMOVED_AT, 'removeFriend must record removed timestamp on B\'s unread notice');
  assert.equal(stateOf(ctx.store, fromC.idHex), 'unread', 'removeFriend must leave other friends\' notices unread');
  assert.equal(
    notices.readInbox(ctx.store, { chat: CHAT, now: checkNow, id: oldFromB.idHex }).notice,
    null,
    'readInbox({ id }) must hide pre-removal unread clock-ahead notice even after re-add (m.removed IS NULL)',
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: CHAT, now: checkNow }),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' },
    'claimAnnouncements must not claim or count the pre-removal notice',
  );

  // Contrast: a new notice from B created after removal IS stored and shown.
  const newFromB = notice({
    n: 3,
    from: B,
    toBot: 'kq',
    created: readdedAt + 500,
    expires: EXPIRES,
    wake: true,
    body: 'fresh notice after re-add',
  });
  await deliver(ctx, [newFromB], { now: readdedAt + 600 });

  assert.deepEqual(
    notices.listUnread(ctx.store, { chat: CHAT, now: readdedAt + 700 }).map((n) => n.messageId),
    [fromC.idHex, newFromB.idHex],
    'listUnread shows C and the new post-removal notice from B, never the pre-removal one',
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: CHAT, now: readdedAt + 700 }),
    { claimed: 1, unread: 2, hint: 'heyfleet: 2 unread for kq' },
    'claimAnnouncements claims the new notice from B (not the old pre-removal one)',
  );

  const inbox = readAll(ctx.store, { chat: CHAT, now: readdedAt + 700 });
  assert.deepEqual(
    inbox.map((n) => n.messageId),
    [fromC.idHex, newFromB.idHex],
    'readInbox returns C and the new post-removal notice, never the pre-removal one',
  );
  assert.equal(inbox[1].body, 'fresh notice after re-add');
  assert.equal(
    notices.readInbox(ctx.store, { chat: CHAT, now: readdedAt + 750, id: oldFromB.idHex }).notice,
    null,
    'readInbox({ id }) still hides pre-removal notice after re-add',
  );
  assert.equal(
    notices.readInbox(ctx.store, { chat: CHAT, now: readdedAt + 750, id: newFromB.idHex }).notice?.messageId,
    newFromB.idHex,
    'readInbox({ id }) returns the new post-removal notice from B (positive contrast)',
  );

  // Redelivering the old pre-removal notice is logged as duplicate (row stayed in messages as read, not re-stored).
  const ps = fakePubSub();
  const redel = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: ps,
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [redeliver(oldFromB.pulled, 'ack-redeliver')],
    now: readdedAt + 800,
    certs,
  });
  assert.equal(redel.results[0].result, 'duplicate', 'redelivered pre-removal notice must be duplicate');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-redeliver']]);
  assert.equal(
    ctx.store.auditLog().filter((l) => l.id === oldFromB.idHex).at(-1)?.result,
    'duplicate',
    'audit log records duplicate on redelivery',
  );
  assert.equal(
    messageRows(ctx.store).filter((r) => r.message_id === oldFromB.idHex).length,
    1,
    'single row preserved in messages',
  );
  assert.equal(stateOf(ctx.store, oldFromB.idHex), 'read', 'old notice remains read');
  assert.deepEqual(notices.listUnread(ctx.store, { chat: CHAT, now: readdedAt + 900 }), []);
  assert.deepEqual(readAll(ctx.store, { chat: CHAT, now: readdedAt + 900 }), []);
});

test('a clock-ahead notice already read while B was a friend is hidden by readInbox({ id }) after removeFriend and after addOnly, while current friend C remains readable by id', async (t) => {
  for (const peerState of ['removed', 'added']) {
    const ctx = setupCtx(t);
    befriend(ctx.store, B);
    befriend(ctx.store, C);

    const fromB = notice({
      n: 1,
      from: B,
      toBot: 'kq',
      created: AHEAD_CREATED, // > REMOVED_AT
      expires: EXPIRES,
      wake: true,
      body: 'already read clock-ahead from B',
    });
    const fromC = notice({
      n: 2,
      from: C,
      toBot: 'kq',
      created: AHEAD_CREATED,
      expires: EXPIRES,
      wake: true,
      body: 'already read notice from C',
    });
    await deliver(ctx, [fromB, fromC]);

    // Read both via the public API while B is a friend (state='read', removed=NULL).
    const initial = readAll(ctx.store, { chat: CHAT, now: NOW });
    assert.deepEqual(
      initial.map((n) => n.messageId),
      [fromB.idHex, fromC.idHex],
      `${peerState}: set-up read both notices while B is a friend`,
    );
    assert.equal(
      notices.readInbox(ctx.store, { chat: CHAT, now: NOW, id: fromB.idHex }).notice?.messageId,
      fromB.idHex,
      `${peerState}: contrast before removal: readInbox({ id }) returns B`,
    );
    assert.equal(
      notices.readInbox(ctx.store, { chat: CHAT, now: NOW, id: fromC.idHex }).notice?.messageId,
      fromC.idHex,
      `${peerState}: contrast before removal: readInbox({ id }) returns C`,
    );

    removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
    if (peerState === 'added') {
      addOnly(ctx.store, B, { now: REMOVED_AT + 5 });
    }
    assert.equal(removedOf(ctx.store, fromB.idHex), null, `${peerState}: already-read row keeps removed=NULL`);

    for (const checkNow of [REMOVED_AT + 10, AHEAD_CREATED + MINUTE]) {
      assert.equal(
        notices.readInbox(ctx.store, { chat: CHAT, now: checkNow, id: fromB.idHex }).notice,
        null,
        `${peerState}: readInbox({ id }) hides B at now=${checkNow}`,
      );
      const gotC = notices.readInbox(ctx.store, { chat: CHAT, now: checkNow, id: fromC.idHex });
      assert.equal(gotC.notice?.messageId, fromC.idHex, `${peerState}: readInbox({ id }) still returns C at now=${checkNow}`);
      assert.equal(gotC.notice?.body, 'already read notice from C');
    }
  }
});

test('the guard in core/notices.js: AND f.state = \'friend\' still hides a legacy unread row (removed = NULL) from a removed or added peer with created > removed_at, while current friend C is returned', async (t) => {
  for (const peerState of ['removed', 'added']) {
    const ctx = setupCtx(t);
    befriend(ctx.store, B);
    befriend(ctx.store, C);

    const fromB = notice({
      n: 1,
      from: B,
      toBot: 'kq',
      created: AHEAD_CREATED,
      expires: EXPIRES,
      wake: true,
      body: 'legacy unread from B',
    });
    const fromC = notice({
      n: 2,
      from: C,
      toBot: 'kq',
      created: AHEAD_CREATED,
      expires: EXPIRES,
      wake: true,
      body: 'current notice from C',
    });
    await deliver(ctx, [fromB, fromC]);

    removeFriend(ctx.store, { peerId: B.id, now: REMOVED_AT });
    if (peerState === 'added') {
      addOnly(ctx.store, B, { now: REMOVED_AT + 5 });
    }
    // Simulate a row left unread by an earlier version's removeFriend before
    // the removed column existed: clear both state and removed so the queries
    // genuinely rely on f.state = 'friend' (2026-12-31).
    ctx.store.db.prepare(`UPDATE messages SET state = 'unread', removed = NULL WHERE message_id = ?`).run(fromB.idHex);
    assert.equal(stateOf(ctx.store, fromB.idHex), 'unread', `${peerState}: set-up row is unread`);
    assert.equal(removedOf(ctx.store, fromB.idHex), null, `${peerState}: set-up row has removed = NULL`);

    const afterNow = REMOVED_AT + 10;
    assert.deepEqual(
      notices.listUnread(ctx.store, { chat: CHAT, now: afterNow }).map((n) => n.messageId),
      [fromC.idHex],
      `${peerState}: listUnread hides B and returns only C`,
    );
    assert.deepEqual(
      notices.claimAnnouncements(ctx.store, { chat: CHAT, now: afterNow }),
      { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' },
      `${peerState}: claimAnnouncements claims only C`,
    );
    assert.equal(
      notices.readInbox(ctx.store, { chat: CHAT, now: afterNow, id: fromB.idHex }).notice,
      null,
      `${peerState}: readInbox({ id }) hides legacy unread row from B`,
    );
    const inbox = readAll(ctx.store, { chat: CHAT, now: afterNow });
    assert.deepEqual(
      inbox.map((n) => n.messageId),
      [fromC.idHex],
      `${peerState}: readInbox returns only C`,
    );
    assert.equal(inbox[0].body, 'current notice from C');
    assert.equal(
      notices.readInbox(ctx.store, { chat: CHAT, now: afterNow, id: fromC.idHex }).notice?.messageId,
      fromC.idHex,
      `${peerState}: readInbox({ id }) returns C (positive contrast)`,
    );
  }
});
