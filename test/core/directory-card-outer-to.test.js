// Tests for issue 145, point 6: a directory card carrying an outer `to`
// attribute is refused with AGENT_MSG_FORMAT by readCard and refused, not
// stored, audited AGENT_MSG_FORMAT, and acknowledged by readDirectory.
// Requirement: issue.md point 6; interface.md section 6.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { idText } from '../../core/friends.js';
import { makeCard, readCard, getCard, readDirectory } from '../../core/directory.js';
import { repoRoot } from './helpers/procs.js';
import {
  A, B, C, T0, ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ADDRESS,
  fakePubSub, acks, fakeTime,
} from './helpers/messages.js';
import { peer } from './helpers/peers.js';

const D = peer(0xd1, 'owner/mac-d/antigravity', 'd-msg@my-gcp-project.iam.gserviceaccount.com');

function setupCtx(t) {
  const base = process.env.TMPDIR || path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'issue145-card-to-'));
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

function buildCard(who, account) {
  return makeCard({ identity: who, address: ADDRESS.get(who), account, now: T0 });
}

function refusedFormat(e) {
  assert.ok(e instanceof Error, 'must throw an Error');
  assert.equal(e.code, 'AGENT_MSG_FORMAT');
  return true;
}

test('point 6: readCard throws AGENT_MSG_FORMAT when attributes.to is present (26-char id, empty string, or null)', () => {
  const { data } = buildCard(A, ACCOUNT_A);

  const badAttributes = [
    ['26-char peer id', { v: '1', k: 'card', to: idText(B.id) }],
    ['26-char own id', { v: '1', k: 'card', to: idText(A.id) }],
    ['empty string', { v: '1', k: 'card', to: '' }],
    ['null', { v: '1', k: 'card', to: null }],
  ];
  for (const [label, attributes] of badAttributes) {
    assert.throws(
      () => readCard({ data, attributes }),
      refusedFormat,
      `readCard must refuse attributes.to (${label}) with AGENT_MSG_FORMAT`,
    );
  }

  // Contrast: normal card without `to` attribute is accepted.
  const ok = readCard({ data, attributes: { v: '1', k: 'card' } });
  assert.equal(ok.id, idText(A.id));
  assert.equal(ok.account, ACCOUNT_A);
});

test('point 6: readDirectory refuses cards with attributes.to, does not store them, audits AGENT_MSG_FORMAT, and acknowledges them', async (t) => {
  const ctx = setupCtx(t);
  const time = fakeTime({ start: T0 + 1000 });

  const cardA = buildCard(A, ACCOUNT_A);
  const cardB = buildCard(B, ACCOUNT_B);
  const cardC = buildCard(C, ACCOUNT_C);
  const cardD = buildCard(D, 'd-msg@my-gcp-project.iam.gserviceaccount.com');

  const batch = [
    { ackId: 'ack-to-id', messageId: 'm-1', data: cardA.data, attributes: { v: '1', k: 'card', to: idText(B.id) } },
    { ackId: 'ack-to-empty', messageId: 'm-2', data: cardB.data, attributes: { v: '1', k: 'card', to: '' } },
    { ackId: 'ack-to-null', messageId: 'm-3', data: cardC.data, attributes: { v: '1', k: 'card', to: null } },
    { ackId: 'ack-valid', messageId: 'm-4', data: cardD.data, attributes: { v: '1', k: 'card' } },
  ];

  const ps = fakePubSub({ pulls: [batch, [], []] });
  const out = await readDirectory({
    lease: ctx.lease,
    pubsub: ps,
    subscription: 'dir-self',
    clock: time.clock,
    sleep: time.sleep,
  });

  assert.deepEqual(out, {
    caughtUp: true,
    received: 4,
    stored: 1,
    duplicate: 0,
    superseded: 0,
    refused: 3,
  });

  // Refused cards must NOT be stored; valid card IS stored.
  assert.equal(getCard(ctx.store, { id: A.id }), null, 'card with to=<id> not stored');
  assert.equal(getCard(ctx.store, { id: B.id }), null, 'card with to="" not stored');
  assert.equal(getCard(ctx.store, { id: C.id }), null, 'card with to=null not stored');
  assert.equal(getCard(ctx.store, { id: D.id })?.id, idText(D.id), 'valid card without to stored');

  // All 4 messages acknowledged (including the 3 refused ones).
  const acked = acks(ps).flatMap((c) => c.ackIds).sort();
  assert.deepEqual(acked, ['ack-to-empty', 'ack-to-id', 'ack-to-null', 'ack-valid']);

  // Audit log has 3 AGENT_MSG_FORMAT entries and 1 stored entry.
  const log = ctx.store.auditLog();
  assert.equal(log.length, 4);
  const formatRefusals = log.filter((l) => l.result === 'AGENT_MSG_FORMAT');
  assert.equal(formatRefusals.length, 3, `expected 3 AGENT_MSG_FORMAT audit lines, got ${JSON.stringify(log)}`);
  for (const line of formatRefusals) {
    assert.equal(line.direction, 'in');
    assert.equal(line.kind, 'card');
    assert.equal(line.to, null);
  }
  const storedLines = log.filter((l) => l.result === 'stored');
  assert.equal(storedLines.length, 1);
  assert.equal(storedLines[0].from, idText(D.id));
  assert.equal(storedLines[0].to, null);
});
