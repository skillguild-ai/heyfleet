// Tests for issue 145, point 4: a hello over the MAX_KEPT_HELLOS (1,000)
// limit is refused as `full` (not applied, no messages row, audited
// `refused: full`, acknowledged), and once a slot frees up the redelivered
// hello is kept rather than dropped as a duplicate; same via settleWaiting.
// Requirement: issue.md point 4; interface.md section 4.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { MAX_KEPT_HELLOS, idText, keptHellos, receiveHello } from '../../core/friends.js';
import * as receive from '../../core/receive.js';
import { repoRoot } from './helpers/procs.js';
import {
  A, B, T0, NOW, MINUTE, DAY, WEEK,
  SUBSCRIPTION, certs,
  mid, req, selfOf,
  makeMessage, redeliver, storeCardOf,
  messageRows, pendingRows, fakePubSub, acks,
} from './helpers/messages.js';

const B_ID = idText(B.id);

function setupCtx(t) {
  const base = process.env.TMPDIR || path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'issue145-kept-full-'));
  const file = path.join(dir, 'store.db');
  const store = openStore(file, { now: () => T0 });
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  t.after(() => {
    try { lease.release(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(lease.tryAcquire(), true, 'test lease acquired');
  return { dir, file, store, lease };
}

function peerN(i) {
  const id = Buffer.alloc(16);
  id.writeUInt32BE(0x100000 + i, 0);
  const code = Buffer.alloc(32);
  code.writeUInt32BE(0x200000 + i, 0);
  return { id, code };
}

function msgN(i) {
  const b = Buffer.alloc(16);
  b.writeUInt32BE(0x300000 + i, 0);
  return b;
}

// Seeds `count` distinct unexpired kept-hello rows in a single transaction.
// Peer 0's kept hello expires at T0 + DAY; all others expire at T0 + WEEK.
function fillKeptHellos(store, count) {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < count; i++) {
      const peer = peerN(i);
      const out = receiveHello(store, {
        self: selfOf(A),
        message: {
          kind: 'hello',
          from: peer.id,
          to: A.id,
          id: msgN(i),
          created: T0,
          expires: i === 0 ? T0 + DAY : T0 + WEEK,
          payload: { request: req(1), senderCode: peer.code, receiverCode: selfOf(A).code },
        },
        now: T0 + 10,
      });
      assert.equal(out.outcome, 'kept', `seed kept hello #${i}`);
    }
    store.db.exec('COMMIT');
  } catch (e) {
    store.db.exec('ROLLBACK');
    throw e;
  }
}

const auditFor = (store, idHex) => store.auditLog().filter((l) => l.id === idHex);

test('point 4: 1,001st unadded hello via receiveBatch is refused full, not recorded in messages, and kept on redelivery once a slot frees up', async (t) => {
  assert.equal(MAX_KEPT_HELLOS, 1000);
  const ctx = setupCtx(t);
  storeCardOf(ctx.store, B);
  fillKeptHellos(ctx.store, MAX_KEPT_HELLOS);

  const m = makeMessage({
    kind: 'hello',
    from: B,
    id: mid(0x11),
    created: T0,
    expires: T0 + 2 * DAY,
    ackId: 'ack-full',
  });
  const ps1 = fakePubSub();
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: ps1,
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [m.pulled],
    now: NOW,
    certs,
  });

  assert.equal(out.results[0].result, 'refused', `1,001st hello must be refused, got ${JSON.stringify(out.results[0])}`);
  assert.equal(out.results[0].reason, 'full');
  assert.equal(out.results[0].kind, 'hello');
  assert.equal(out.results[0].from, B_ID);
  assert.equal(out.results[0].messageId, m.idHex);
  assert.equal(out.counts.refused, 1);
  assert.equal(out.counts.applied, 0);
  assert.deepEqual(acks(ps1).map((c) => c.ackIds), [['ack-full']]);
  assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.result, 'refused: full');
  assert.deepEqual(messageRows(ctx.store).filter((r) => r.message_id === m.idHex), [], 'no row in messages');
  assert.deepEqual(pendingRows(ctx.store).filter((r) => r.message_id === m.idHex), [], 'no row in pending');
  assert.deepEqual(keptHellos(ctx.store, B.id), []);

  // Once peer 0's kept hello expires at T0 + DAY, a slot frees up; redelivering
  // the exact same hello must keep it rather than drop it as a duplicate.
  const ps2 = fakePubSub();
  const retry = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: ps2,
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [redeliver(m.pulled, 'ack-retry')],
    now: T0 + DAY,
    certs,
  });

  assert.equal(retry.results[0].result, 'applied', `redelivered hello should be kept, got ${JSON.stringify(retry.results[0])}`);
  assert.equal(retry.results[0].reason, 'kept');
  assert.deepEqual(acks(ps2).map((c) => c.ackIds), [['ack-retry']]);
  assert.equal(keptHellos(ctx.store, B.id).length, 1);
  assert.equal(keptHellos(ctx.store, B.id)[0].messageId, m.idHex);
});

test('point 4: waiting-hello settled via settleWaiting when 1,000 kept hellos exist is refused full with no messages row, and kept on later redelivery', async (t) => {
  const ctx = setupCtx(t);
  const m = makeMessage({
    kind: 'hello',
    from: B,
    id: mid(0x12),
    created: T0,
    expires: T0 + 2 * DAY,
    ackId: 'ack-wait',
  });

  // Arrives before B's card -> waits in pending as waiting-hello.
  const first = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [m.pulled],
    now: NOW,
    certs,
  });
  assert.equal(first.results[0].result, 'waiting');

  // Fill 1,000 kept-hello slots and then deliver B's card.
  fillKeptHellos(ctx.store, MAX_KEPT_HELLOS);
  storeCardOf(ctx.store, B);

  const settled = await receive.settleWaiting({
    lease: ctx.lease,
    identity: A,
    now: NOW + MINUTE,
    certs,
  });
  assert.deepEqual(settled, { applied: 0, refused: 1, expired: 0 });
  assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.result, 'refused: full');
  assert.deepEqual(messageRows(ctx.store).filter((r) => r.message_id === m.idHex), [], 'no row in messages');
  assert.deepEqual(pendingRows(ctx.store).filter((r) => r.message_id === m.idHex), [], 'waiting-hello removed, not kept');
  assert.deepEqual(keptHellos(ctx.store, B.id), []);

  // Once a slot frees up at T0 + DAY, redelivering that same hello keeps it.
  const retry = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [redeliver(m.pulled, 'ack-retry-2')],
    now: T0 + DAY,
    certs,
  });
  assert.equal(retry.results[0].result, 'applied');
  assert.equal(retry.results[0].reason, 'kept');
  assert.equal(keptHellos(ctx.store, B.id).length, 1);
  assert.equal(keptHellos(ctx.store, B.id)[0].messageId, m.idHex);
});

test('point 4 boundary contrast: 1,000th unadded hello (999 existing) is accepted and kept', async (t) => {
  const ctx = setupCtx(t);
  storeCardOf(ctx.store, B);
  fillKeptHellos(ctx.store, MAX_KEPT_HELLOS - 1);

  const m = makeMessage({
    kind: 'hello',
    from: B,
    id: mid(0x13),
    created: T0,
    expires: T0 + 2 * DAY,
    ackId: 'ack-1000',
  });
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [m.pulled],
    now: NOW,
    certs,
  });

  assert.equal(out.results[0].result, 'applied');
  assert.equal(out.results[0].reason, 'kept');
  assert.equal(out.counts.applied, 1);
  assert.equal(out.counts.refused, 0);
  assert.equal(keptHellos(ctx.store, B.id).length, 1);
});
