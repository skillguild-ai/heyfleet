// Tests for issue 145, point 10 (code already right): a robot-account notice
// arriving at exact expiry (`now === m.expires`) is refused as `expired` and
// acknowledged without calling `certs()`, even if `certs()` would throw;
// contrast with `now === m.expires - 1` which calls `certs()` and stores it.
// Requirement: issue.md point 10; interface.md section 10.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import * as receive from '../../core/receive.js';
import { repoRoot } from './helpers/procs.js';
import {
  A, B, T0, HOUR,
  ACCOUNT_B, SUBSCRIPTION, JWK,
  notice, makeToken, befriend,
  messageRows, fakePubSub, acks,
} from './helpers/messages.js';

const EXPIRES = T0 + HOUR;

function setupCtx(t) {
  const base = process.env.TMPDIR || path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'issue145-expired-certs-'));
  const file = path.join(dir, 'store.db');
  const store = openStore(file, { now: () => T0 });
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  t.after(() => {
    try { lease.release(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(lease.tryAcquire(), true, 'test lease acquired');
  befriend(store, B);
  return { dir, file, store, lease };
}

function robotNotice(n = 1) {
  return notice({
    n,
    from: B,
    created: T0,
    expires: EXPIRES,
    account: ACCOUNT_B,
    token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: T0, expMs: EXPIRES }),
  });
}

test('point 10: robot notice arriving at exact expiry (now === m.expires) is refused expired without calling certs()', async (t) => {
  const ctx = setupCtx(t);
  const m = robotNotice(1);
  let certsCalls = 0;
  const throwingCerts = async () => {
    certsCalls += 1;
    throw new Error('certs() must not be called for an expired notice');
  };

  const ps = fakePubSub();
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: ps,
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [m.pulled],
    now: EXPIRES,
    certs: throwingCerts,
  });

  assert.equal(certsCalls, 0, 'certs() must not be called at exact expiry');
  assert.equal(out.results[0].result, 'refused');
  assert.equal(out.results[0].reason, 'expired');
  assert.equal(out.counts.refused, 1);
  assert.equal(out.counts.stored, 0);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-1']]);
  assert.deepEqual(messageRows(ctx.store), []);
  const audit = ctx.store.auditLog().find((l) => l.id === m.idHex);
  assert.equal(audit?.result, 'refused: expired');
});

test('point 10: robot notice arriving past expiry (now === m.expires + 1) is also refused expired without calling certs()', async (t) => {
  const ctx = setupCtx(t);
  const m = robotNotice(2);
  let certsCalls = 0;
  const ps = fakePubSub();
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: ps,
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [m.pulled],
    now: EXPIRES + 1,
    certs: async () => {
      certsCalls += 1;
      throw new Error('certs() must not be called');
    },
  });

  assert.equal(certsCalls, 0);
  assert.equal(out.results[0].result, 'refused');
  assert.equal(out.results[0].reason, 'expired');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-2']]);
  assert.deepEqual(messageRows(ctx.store), []);
});

test('point 10 contrast: robot notice arriving 1 ms before expiry (now === m.expires - 1) calls certs() and is stored', async (t) => {
  const ctx = setupCtx(t);
  const m = robotNotice(3);
  let certsCalls = 0;
  const ps = fakePubSub();
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: ps,
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [m.pulled],
    now: EXPIRES - 1,
    certs: async () => {
      certsCalls += 1;
      return { keys: [JWK] };
    },
  });

  assert.equal(certsCalls, 1, 'certs() must be called when notice is not yet expired');
  assert.equal(out.results[0].result, 'stored');
  assert.equal(out.results[0].accountOutcome, 'verified by Google');
  assert.equal(out.counts.stored, 1);
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [['ack-3']]);
  assert.equal(messageRows(ctx.store).length, 1);
  assert.equal(messageRows(ctx.store)[0].outcome, 'verified by Google');
});
