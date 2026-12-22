// Tests for issue 145, point 9 (code already right): a notice with BOTH a bad
// signature AND a bad body (> 500 code points or hidden/control character) is
// refused for `signature` (audit `refused: signature`), NOT `text`, on all
// three receive paths: direct friend notice, waiting notice from an added peer
// with a stored card, and promoted waiting-notice in pending.
// Requirement: issue.md point 9; interface.md section 9.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { isFriend } from '../../core/friends.js';
import * as receive from '../../core/receive.js';
import { repoRoot } from './helpers/procs.js';
import {
  A, B, C, T0, NOW, MINUTE,
  SUBSCRIPTION, certs, mid,
  makeMessage, notice,
  storeCardOf, befriend, addOnly,
  messageRows, pendingRows, fakePubSub, acks,
} from './helpers/messages.js';

const BAD_BODIES = [
  ['over 500 code points', 'a'.repeat(501)],
  ['hidden zero-width space', 'hello\u200bworld'],
  ['control character', 'hello\x07world'],
];

function setupCtx(t) {
  const base = process.env.TMPDIR || path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'issue145-sig-before-text-'));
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

const receiveBatch = (ctx, ps, batch, { now = NOW } = {}) =>
  receive.receiveBatch({
    lease: ctx.lease,
    pubsub: ps,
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

test('point 9 path 1 (direct friend notice): bad signature + bad body is refused as signature, not text', async (t) => {
  for (const [label, badBody] of BAD_BODIES) {
    const ctx = setupCtx(t);
    befriend(ctx.store, B);

    const badBoth = notice({ n: 1, raw: true, body: badBody, edSigner: C });
    const badTextOnly = notice({ n: 2, raw: true, body: badBody }); // good signature, bad body (contrast)
    const ps = fakePubSub();
    const out = await receiveBatch(ctx, ps, [badBoth.pulled, badTextOnly.pulled]);

    assert.equal(out.results[0].result, 'refused', `${label}: badBoth refused`);
    assert.equal(out.results[0].reason, 'signature', `${label}: signature must precede text`);
    assert.equal(auditFor(ctx.store, badBoth.idHex).at(-1)?.result, 'refused: signature', `${label}: audit`);

    assert.equal(out.results[1].result, 'refused', `${label}: contrast badTextOnly refused`);
    assert.equal(out.results[1].reason, 'text', `${label}: contrast proves body triggers text refusal`);
    assert.equal(auditFor(ctx.store, badTextOnly.idHex).at(-1)?.result, 'refused: text');

    assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2']]);
    assert.deepEqual(messageRows(ctx.store).filter((r) => r.kind === 'notice'), []);
  }
});

test('point 9 path 2 (added peer with stored card): bad signature + bad body is refused as signature, not text', async (t) => {
  for (const [label, badBody] of BAD_BODIES) {
    const ctx = setupCtx(t);
    storeCardOf(ctx.store, B);
    addOnly(ctx.store, B);

    const badBoth = notice({ n: 1, raw: true, body: badBody, mlSigner: C });
    const badTextOnly = notice({ n: 2, raw: true, body: badBody }); // contrast
    const ps = fakePubSub();
    const out = await receiveBatch(ctx, ps, [badBoth.pulled, badTextOnly.pulled]);

    assert.equal(out.results[0].result, 'refused', `${label}: badBoth refused`);
    assert.equal(out.results[0].reason, 'signature', `${label}: signature must precede text`);
    assert.equal(auditFor(ctx.store, badBoth.idHex).at(-1)?.result, 'refused: signature', `${label}: audit`);

    assert.equal(out.results[1].result, 'refused', `${label}: contrast badTextOnly refused`);
    assert.equal(out.results[1].reason, 'text', `${label}: contrast proves body triggers text refusal`);
    assert.equal(auditFor(ctx.store, badTextOnly.idHex).at(-1)?.result, 'refused: text');

    assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1', 'ack-2']]);
    assert.deepEqual(pendingRows(ctx.store), []);
    assert.deepEqual(messageRows(ctx.store), []);
  }
});

test('point 9 path 3a (promoted waiting-notice via settleWaiting): bad signature + bad body is refused as signature, not text', async (t) => {
  for (const [label, badBody] of BAD_BODIES) {
    const ctx = setupCtx(t);
    addOnly(ctx.store, B); // no card yet -> notices wait unverified in pending

    const badBoth = notice({ n: 1, raw: true, body: badBody, edSigner: C });
    const badTextOnly = notice({ n: 2, raw: true, body: badBody }); // contrast
    const hello = makeMessage({ kind: 'hello', from: B, id: mid(0x30), ackId: 'ack-hello' });

    const arrived = await receiveBatch(ctx, fakePubSub(), [badBoth.pulled, badTextOnly.pulled, hello.pulled]);
    assert.deepEqual(arrived.results.map((r) => r.result), ['waiting', 'waiting', 'waiting'], 'set-up: all wait without card');

    storeCardOf(ctx.store, B);
    await settleWaiting(ctx);

    assert.equal(isFriend(ctx.store, B.id), true, 'hello still makes friends');
    assert.deepEqual(pendingRows(ctx.store), []);
    assert.deepEqual(messageRows(ctx.store).filter((r) => r.kind === 'notice'), []);
    assert.equal(
      auditFor(ctx.store, badBoth.idHex).at(-1)?.result,
      'refused: signature',
      `${label}: promoted badBoth must be audited refused: signature, not text`,
    );
    assert.equal(
      auditFor(ctx.store, badTextOnly.idHex).at(-1)?.result,
      'refused: text',
      `${label}: contrast badTextOnly audited refused: text`,
    );
  }
});

test('point 9 path 3b (promoted waiting-notice via hello in receiveBatch): bad signature + bad body is refused as signature, not text', async (t) => {
  for (const [label, badBody] of BAD_BODIES) {
    const ctx = setupCtx(t);
    addOnly(ctx.store, B); // no card yet -> notices wait unverified in pending

    const badBoth = notice({ n: 1, raw: true, body: badBody, mlSigner: C });
    const badTextOnly = notice({ n: 2, raw: true, body: badBody }); // contrast
    const first = await receiveBatch(ctx, fakePubSub(), [badBoth.pulled, badTextOnly.pulled]);
    assert.deepEqual(first.results.map((r) => r.result), ['waiting', 'waiting']);

    // Card arrives, then hello arrives in receiveBatch and promotes waiting notices.
    storeCardOf(ctx.store, B);
    const hello = makeMessage({ kind: 'hello', from: B, id: mid(0x31), ackId: 'ack-hello' });
    const out = await receiveBatch(ctx, fakePubSub(), [hello.pulled]);
    assert.equal(out.results[0].result, 'applied');
    assert.equal(out.results[0].reason, 'friend');

    assert.deepEqual(pendingRows(ctx.store), []);
    assert.deepEqual(messageRows(ctx.store).filter((r) => r.kind === 'notice'), []);
    assert.equal(
      auditFor(ctx.store, badBoth.idHex).at(-1)?.result,
      'refused: signature',
      `${label}: promoted badBoth must be audited refused: signature, not text`,
    );
    assert.equal(
      auditFor(ctx.store, badTextOnly.idHex).at(-1)?.result,
      'refused: text',
      `${label}: contrast badTextOnly audited refused: text`,
    );
  }
});
