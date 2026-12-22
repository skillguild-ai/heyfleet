// Tests for issue 145, point 7: receiver audit log records `to === idText(self.id)`
// for `hello`, `accept`, and `rotate` across all outcomes (applied, refused,
// duplicate, waiting for card, and settled via settleWaiting including
// expired-in-pending), while `notice` keeps `to: toBot` and `card` keeps `to: null`.
// Requirement: issue.md point 7; interface.md section 7.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { idText, removeFriend } from '../../core/friends.js';
import { makeCard, readDirectory } from '../../core/directory.js';
import { setChat } from '../../core/chats.js';
import * as receive from '../../core/receive.js';
import { repoRoot } from './helpers/procs.js';
import {
  A, B, C, B2, T0, NOW, SECOND, MINUTE, HOUR,
  ACCOUNT_B, ADDRESS, SUBSCRIPTION, certs,
  mid, req, makeMessage, notice, redeliver,
  storeCardOf, befriend, addOnly, fakePubSub, fakeTime,
} from './helpers/messages.js';

const A_ID = idText(A.id);
const B_ID = idText(B.id);

function setupCtx(t) {
  const base = process.env.TMPDIR || path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'issue145-audit-to-'));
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

const receiveBatch = (ctx, batch, { now = NOW } = {}) =>
  receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch,
    now,
    certs,
  });

const settleWaiting = (ctx, { now = NOW + MINUTE } = {}) =>
  receive.settleWaiting({
    lease: ctx.lease,
    identity: A,
    now,
    certs,
  });

const auditFor = (store, idHex) => store.auditLog().filter((l) => l.direction === 'in' && l.id === idHex);

test('point 7: hello audit entries record to === idText(self.id) for applied (friend & kept), duplicate, refused, and waiting for card', async (t) => {
  // Applied: friend + duplicate on redelivery
  {
    const ctx = setupCtx(t);
    storeCardOf(ctx.store, B);
    addOnly(ctx.store, B);
    const m = makeMessage({ kind: 'hello', from: B, id: mid(1) });
    const out = await receiveBatch(ctx, [m.pulled]);
    assert.equal(out.results[0].result, 'applied');
    assert.equal(out.results[0].reason, 'friend');
    const [first] = auditFor(ctx.store, m.idHex);
    assert.equal(first.kind, 'hello');
    assert.equal(first.from, B_ID);
    assert.equal(first.to, A_ID, 'applied friend hello must log to = self id');

    const dup = await receiveBatch(ctx, [redeliver(m.pulled, 'ack-2')]);
    assert.equal(dup.results[0].result, 'duplicate');
    const lines = auditFor(ctx.store, m.idHex);
    assert.equal(lines.at(-1).to, A_ID, 'duplicate hello must log to = self id');
  }

  // Applied: kept (unadded peer)
  {
    const ctx = setupCtx(t);
    storeCardOf(ctx.store, B);
    const m = makeMessage({ kind: 'hello', from: B, id: mid(2) });
    const out = await receiveBatch(ctx, [m.pulled]);
    assert.equal(out.results[0].reason, 'kept');
    assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.to, A_ID, 'kept hello must log to = self id');
  }

  // Refused: bad signature, stale (created before removal), and expired
  {
    const ctx = setupCtx(t);
    storeCardOf(ctx.store, B);
    addOnly(ctx.store, B);
    const badSig = makeMessage({ kind: 'hello', from: B, id: mid(3), edSigner: C });
    const expired = makeMessage({ kind: 'hello', from: B, id: mid(4), created: T0 - HOUR, expires: T0 });
    const out = await receiveBatch(ctx, [badSig.pulled, expired.pulled]);
    assert.equal(out.results[0].reason, 'signature');
    assert.equal(out.results[1].reason, 'expired');
    assert.equal(auditFor(ctx.store, badSig.idHex).at(-1)?.to, A_ID, 'refused signature hello must log to = self id');
    assert.equal(auditFor(ctx.store, expired.idHex).at(-1)?.to, A_ID, 'refused expired hello must log to = self id');

    removeFriend(ctx.store, { peerId: B.id, now: T0 + 30 * SECOND });
    const stale = makeMessage({ kind: 'hello', from: B, id: mid(5), created: T0 });
    const outStale = await receiveBatch(ctx, [stale.pulled]);
    assert.equal(outStale.results[0].reason, 'stale');
    assert.equal(auditFor(ctx.store, stale.idHex).at(-1)?.to, A_ID, 'refused stale hello must log to = self id');
  }

  // Waiting for card
  {
    const ctx = setupCtx(t);
    addOnly(ctx.store, B);
    const m = makeMessage({ kind: 'hello', from: B, id: mid(6) });
    const out = await receiveBatch(ctx, [m.pulled]);
    assert.equal(out.results[0].result, 'waiting');
    const line = auditFor(ctx.store, m.idHex).at(-1);
    assert.equal(line?.result, 'waiting for card');
    assert.equal(line?.to, A_ID, 'waiting-for-card hello must log to = self id');
  }
});

test('point 7: waiting hello settled via settleWaiting logs to === idText(self.id) for applied, refused, and expired-in-pending', async (t) => {
  // Settled applied (friend)
  {
    const ctx = setupCtx(t);
    addOnly(ctx.store, B);
    const m = makeMessage({ kind: 'hello', from: B, id: mid(0x11) });
    await receiveBatch(ctx, [m.pulled]);
    storeCardOf(ctx.store, B);
    const out = await settleWaiting(ctx);
    assert.deepEqual(out, { applied: 1, refused: 0, expired: 0 });
    const lines = auditFor(ctx.store, m.idHex);
    assert.equal(lines.length, 2, 'waiting line + settled line');
    assert.equal(lines[0].to, A_ID, 'waiting line to = self id');
    assert.equal(lines[1].to, A_ID, 'settled applied hello to = self id');
  }

  // Settled refused (signature)
  {
    const ctx = setupCtx(t);
    addOnly(ctx.store, B);
    const m = makeMessage({ kind: 'hello', from: B, id: mid(0x12), edSigner: C });
    await receiveBatch(ctx, [m.pulled]);
    storeCardOf(ctx.store, B);
    const out = await settleWaiting(ctx);
    assert.deepEqual(out, { applied: 0, refused: 1, expired: 0 });
    const lines = auditFor(ctx.store, m.idHex);
    assert.equal(lines.at(-1)?.result, 'refused: signature');
    assert.equal(lines.at(-1)?.to, A_ID, 'settled refused signature hello to = self id');
  }

  // Settled refused (no-matching-card)
  {
    const ctx = setupCtx(t);
    addOnly(ctx.store, B);
    const m = makeMessage({ kind: 'hello', from: B, id: mid(0x13) });
    await receiveBatch(ctx, [m.pulled]);
    storeCardOf(ctx.store, B2);
    const out = await settleWaiting(ctx);
    assert.deepEqual(out, { applied: 0, refused: 1, expired: 0 });
    const lines = auditFor(ctx.store, m.idHex);
    assert.equal(lines.at(-1)?.result, 'refused: no-matching-card');
    assert.equal(lines.at(-1)?.to, A_ID, 'settled no-matching-card hello to = self id');
  }

  // Expired in pending before card arrives
  {
    const ctx = setupCtx(t);
    const m = makeMessage({ kind: 'hello', from: B, id: mid(0x14), created: T0, expires: T0 + HOUR });
    await receiveBatch(ctx, [m.pulled]);
    const out = await settleWaiting(ctx, { now: T0 + HOUR });
    assert.deepEqual(out, { applied: 0, refused: 0, expired: 1 });
    const lines = auditFor(ctx.store, m.idHex);
    assert.equal(lines.at(-1)?.result, 'refused: expired');
    assert.equal(lines.at(-1)?.to, A_ID, 'expired-in-pending hello to = self id');
  }
});

test('point 7: accept audit entries record to === idText(self.id) on arrival and via settleWaiting (applied, refused, duplicate, waiting, expired)', async (t) => {
  // Applied + duplicate
  {
    const ctx = setupCtx(t);
    storeCardOf(ctx.store, B);
    const request = addOnly(ctx.store, B);
    const m = makeMessage({ kind: 'accept', from: B, id: mid(0x21), payload: { request: Buffer.from(request, 'hex') } });
    const out = await receiveBatch(ctx, [m.pulled]);
    assert.equal(out.results[0].reason, 'friend');
    assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.to, A_ID, 'applied accept to = self id');

    const dup = await receiveBatch(ctx, [redeliver(m.pulled, 'ack-dup')]);
    assert.equal(dup.results[0].result, 'duplicate');
    assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.to, A_ID, 'duplicate accept to = self id');
  }

  // Refused (unknown-request and signature)
  {
    const ctx = setupCtx(t);
    storeCardOf(ctx.store, B);
    addOnly(ctx.store, B);
    const wrongReq = makeMessage({ kind: 'accept', from: B, id: mid(0x22), payload: { request: req(9) } });
    const badSig = makeMessage({ kind: 'accept', from: B, id: mid(0x23), edSigner: C });
    const out = await receiveBatch(ctx, [wrongReq.pulled, badSig.pulled]);
    assert.equal(out.results[0].reason, 'unknown-request');
    assert.equal(out.results[1].reason, 'signature');
    assert.equal(auditFor(ctx.store, wrongReq.idHex).at(-1)?.to, A_ID, 'refused unknown-request accept to = self id');
    assert.equal(auditFor(ctx.store, badSig.idHex).at(-1)?.to, A_ID, 'refused signature accept to = self id');
  }

  // Waiting for card -> settled applied via settleWaiting
  {
    const ctx = setupCtx(t);
    const request = addOnly(ctx.store, B);
    const m = makeMessage({ kind: 'accept', from: B, id: mid(0x24), payload: { request: Buffer.from(request, 'hex') } });
    const first = await receiveBatch(ctx, [m.pulled]);
    assert.equal(first.results[0].result, 'waiting');
    assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.to, A_ID, 'waiting accept to = self id');

    storeCardOf(ctx.store, B);
    const settled = await settleWaiting(ctx);
    assert.deepEqual(settled, { applied: 1, refused: 0, expired: 0 });
    assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.to, A_ID, 'settled applied accept to = self id');
  }

  // Expired in pending via settleWaiting
  {
    const ctx = setupCtx(t);
    const request = addOnly(ctx.store, B);
    const m = makeMessage({
      kind: 'accept',
      from: B,
      id: mid(0x25),
      created: T0,
      expires: T0 + HOUR,
      payload: { request: Buffer.from(request, 'hex') },
    });
    await receiveBatch(ctx, [m.pulled]);
    const settled = await settleWaiting(ctx, { now: T0 + HOUR });
    assert.deepEqual(settled, { applied: 0, refused: 0, expired: 1 });
    const line = auditFor(ctx.store, m.idHex).at(-1);
    assert.equal(line?.result, 'refused: expired');
    assert.equal(line?.to, A_ID, 'expired-in-pending accept to = self id');
  }
});

test('point 7: rotate audit entries record to === idText(self.id) for applied, duplicate, and refused', async (t) => {
  // Applied + duplicate
  {
    const ctx = setupCtx(t);
    befriend(ctx.store, B);
    const m = makeMessage({ kind: 'rotate', from: B, id: mid(0x31) });
    const out = await receiveBatch(ctx, [m.pulled]);
    assert.equal(out.results[0].result, 'applied');
    assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.to, A_ID, 'applied rotate to = self id');

    const dup = await receiveBatch(ctx, [redeliver(m.pulled, 'ack-dup')]);
    assert.equal(dup.results[0].result, 'duplicate');
    assert.equal(auditFor(ctx.store, m.idHex).at(-1)?.to, A_ID, 'duplicate rotate to = self id');
  }

  // Refused (signature and not-friends)
  {
    const ctx = setupCtx(t);
    befriend(ctx.store, B);
    storeCardOf(ctx.store, C);
    const badSig = makeMessage({ kind: 'rotate', from: B, id: mid(0x32), edSigner: C });
    const notFriend = makeMessage({ kind: 'rotate', from: C, id: mid(0x33) });
    const out = await receiveBatch(ctx, [badSig.pulled, notFriend.pulled]);
    assert.equal(out.results[0].reason, 'signature');
    assert.equal(out.results[1].reason, 'not-friends');
    assert.equal(auditFor(ctx.store, badSig.idHex).at(-1)?.to, A_ID, 'refused signature rotate to = self id');
    assert.equal(auditFor(ctx.store, notFriend.idHex).at(-1)?.to, A_ID, 'refused not-friends rotate to = self id');
  }
});

test('point 7 contrast: notice keeps to === toBot (both direct and promoted) and card keeps to === null', async (t) => {
  // Direct notice (stored and refused)
  {
    const ctx = setupCtx(t);
    befriend(ctx.store, B);
    const ok = notice({ n: 0x41, toBot: 'kb' });
    const bad = notice({ n: 0x42, toBot: 'reviewer', edSigner: C });
    await receiveBatch(ctx, [ok.pulled, bad.pulled]);
    assert.equal(auditFor(ctx.store, ok.idHex).at(-1)?.to, 'kb');
    assert.equal(auditFor(ctx.store, bad.idHex).at(-1)?.to, 'reviewer');
  }

  // Waiting notice promoted via settleWaiting
  {
    const ctx = setupCtx(t);
    addOnly(ctx.store, B);
    const n = notice({ n: 0x43, toBot: 'kb' });
    const hello = makeMessage({ kind: 'hello', from: B, id: mid(0x44), ackId: 'ack-h' });
    await receiveBatch(ctx, [n.pulled, hello.pulled]);
    assert.equal(auditFor(ctx.store, n.idHex).at(-1)?.to, 'kb', 'waiting notice to = toBot');
    storeCardOf(ctx.store, B);
    await settleWaiting(ctx);
    assert.equal(auditFor(ctx.store, n.idHex).at(-1)?.to, 'kb', 'promoted notice to = toBot');
  }

  // Card via readDirectory keeps to === null
  {
    const ctx = setupCtx(t);
    const cardMsg = makeCard({ identity: B, address: ADDRESS.get(B), account: ACCOUNT_B, now: T0 });
    const time = fakeTime({ start: T0 + 1000 });
    const ps = fakePubSub({
      pulls: [[{ ackId: 'ack-c', messageId: 'm-c', data: cardMsg.data, attributes: cardMsg.attributes }], [], []],
    });
    await readDirectory({ lease: ctx.lease, pubsub: ps, subscription: 'dir-self', clock: time.clock, sleep: time.sleep });
    const cardAudit = ctx.store.auditLog().find((l) => l.kind === 'card');
    assert.ok(cardAudit, 'card audit line exists');
    assert.equal(cardAudit.to, null, 'card audit keeps to = null');
  }
});
