// Tests of the record of the last card publish, shared by
// `heyfleet setup` and the mailroom (core/directory.js).
// Interface: recordPublishedCard
//   writes store.setState('card-published', JSON of { project, address,
//   account, code, takes }; `takes` since 2026-12-24); publishedCard reads it back, or null when none or
//   unreadable; publishCard, refreshCard and startCardRefresh take an optional
//   project and, when it is given, record each publish in the same commit that
//   stores the card; without it they record nothing.
// Stores and leases are real, in scratch folders under <repo>/.tmp; Pub/Sub
// is a fake that records publishes.
//
// Time (2027-01-01): no real time decides a result here. Every test puts Date,
// setTimeout, setInterval and performance.now on a clock that only it moves
// (fixtures/held-clock.js), before setup() takes the lease, whose renewal is a
// timer. What is waited for is waited for on that clock, up to a limit, and
// one that does not come by then is an assertion.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as directory from '../../core/directory.js';
import { friendCode } from '../../core/friend-code.js';
import { A, NOW, DAY, ACCOUNT_A, setup } from './helpers/messages.js';
import { cardKeys } from './helpers/peers.js';
import { heldClock } from './fixtures/held-clock.js';
import { watch } from './fixtures/held-watch.js';

const PROJECT = 'heyfleet-test';
const ADDRESS_A = 'owner/mac-a/claude-code';
const CODE_A = friendCode({ id: A.id, ...cardKeys(A) });
const KEY = 'card-published';
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const T = { timeout: 30_000 };

function publishes() {
  const calls = [];
  return {
    calls,
    async publish(topic, messages) {
      calls.push({ topic, messages });
      return messages.map((_, i) => `m${calls.length}-${i}`);
    },
  };
}

test('recordPublishedCard writes the JSON of { project, address, account, code } with takes, and publishedCard reads it back', (t) => {
  heldClock(t, NOW);
  const { store } = setup(t, { prefix: 'issue14-rec-' });
  const record = { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A };
  directory.recordPublishedCard(store, record);
  assert.deepEqual(JSON.parse(store.getState(KEY)), { ...record, takes: 'long,jobs', version: PKG_VERSION });
  assert.deepEqual(directory.publishedCard(store), { ...record, takes: 'long,jobs', version: PKG_VERSION });
});

test('publishedCard is null when nothing is recorded or the record is not readable JSON', (t) => {
  heldClock(t, NOW);
  const { store } = setup(t, { prefix: 'issue14-rec-' });
  assert.equal(directory.publishedCard(store), null);
  store.setState(KEY, '{"project": "heyfleet-test", ');
  assert.equal(directory.publishedCard(store), null);
});

test('publishCard with a project records the card it published', T, async (t) => {
  heldClock(t, NOW);
  const { store, lease } = setup(t, { prefix: 'issue14-rec-' });
  const pubsub = publishes();
  await directory.publishCard({ lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, project: PROJECT, now: NOW });
  assert.equal(pubsub.calls.length, 1);
  assert.deepEqual(directory.publishedCard(store), { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A, takes: 'long,jobs', version: PKG_VERSION });
  assert.deepEqual(JSON.parse(store.getState(KEY)), { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A, takes: 'long,jobs', version: PKG_VERSION });
  assert.ok(directory.getCard(store, { id: A.id }), 'the card is stored too');
});

test('publishCard without a project records nothing', T, async (t) => {
  heldClock(t, NOW);
  const { store, lease } = setup(t, { prefix: 'issue14-rec-' });
  await directory.publishCard({ lease, pubsub: publishes(), identity: A, address: ADDRESS_A, account: ACCOUNT_A, now: NOW });
  assert.equal(store.getState(KEY), null);
});

test('a publish whose commit fails records nothing: the record goes in the commit that stores the card', T, async (t) => {
  const clock = heldClock(t, NOW);
  const ctx = setup(t, { prefix: 'issue14-rec-' });
  const { takeOver } = await import('./helpers/messages.js');
  const pubsub = {
    async publish(topic, messages) {
      // The lease is lost after Google accepted the card, before the commit.
      await takeOver(ctx.s, ctx.file);
      return messages.map(() => 'm1');
    },
  };
  // The take-over waits until the holder's lease is 50 ms old, on this clock.
  await assert.rejects(
    clock.finish(
      directory.publishCard({ lease: ctx.lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, project: PROJECT, now: NOW }),
      'the publish',
      3000,
    ),
    (e) => e.code === 'HEYFLEET_LEASE_LOST',
  );
  assert.equal(ctx.store.getState(KEY), null, 'no record without the card');
  assert.equal(directory.getCard(ctx.store, { id: A.id }), null, 'no card either');
});

test('refreshCard with a project records a publish; a fresh card publishes nothing', T, async (t) => {
  heldClock(t, NOW);
  const { store, lease } = setup(t, { prefix: 'issue14-rec-' });
  const pubsub = publishes();
  const first = await directory.refreshCard({ lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, project: PROJECT, now: NOW });
  assert.equal(first.outcome, 'published');
  assert.deepEqual(directory.publishedCard(store), { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A, takes: 'long,jobs', version: PKG_VERSION });
  const second = await directory.refreshCard({ lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, project: PROJECT, now: NOW + 1000 });
  assert.equal(second.outcome, 'fresh');
  assert.equal(pubsub.calls.length, 1);
});

test('refreshCard with a new account label records the new label', T, async (t) => {
  heldClock(t, NOW);
  const { store, lease } = setup(t, { prefix: 'issue14-rec-' });
  const pubsub = publishes();
  await directory.refreshCard({ lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, project: PROJECT, now: NOW });
  const robot = 'mac-a-msg@my-gcp-project.iam.gserviceaccount.com';
  const again = await directory.refreshCard({ lease, pubsub, identity: A, address: ADDRESS_A, account: robot, project: PROJECT, now: NOW + DAY / 2 });
  assert.equal(again.outcome, 'published');
  assert.deepEqual(directory.publishedCard(store), { project: PROJECT, address: ADDRESS_A, account: robot, code: CODE_A, takes: 'long,jobs', version: PKG_VERSION });
});

test('refreshCard without a project records nothing', T, async (t) => {
  heldClock(t, NOW);
  const { store, lease } = setup(t, { prefix: 'issue14-rec-' });
  const out = await directory.refreshCard({ lease, pubsub: publishes(), identity: A, address: ADDRESS_A, account: ACCOUNT_A, now: NOW });
  assert.equal(out.outcome, 'published');
  assert.equal(store.getState(KEY), null);
});

for (const project of [PROJECT, undefined]) {
  test(`startCardRefresh ${project ? 'with' : 'without'} a project ${project ? 'records' : 'records nothing for'} the card it publishes`, T, async (t) => {
    const clock = heldClock(t, NOW);
    const { store, lease } = setup(t, { prefix: 'issue14-rec-' });
    const pubsub = publishes();
    const refresh = directory.startCardRefresh({
      lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, clock: () => NOW, ...(project ? { project } : {}),
    });
    try {
      // The first refresh is due at once.
      await clock.until(() => pubsub.calls.length === 1 && directory.getCard(store, { id: A.id }) !== null, 'the first refresh', 1);
      const recorded = () => {
        if (project) assert.deepEqual(directory.publishedCard(store), { project, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A, takes: 'long,jobs', version: PKG_VERSION });
        else assert.equal(store.getState(KEY), null);
      };
      recorded();
      // No publish follows it before the card is due again, and none after stop().
      await watch(clock, 20, () => {
        assert.equal(pubsub.calls.length, 1, 'one publish');
        recorded();
      });
      await clock.finish(refresh.stop(), 'refresh.stop()', 0);
      await watch(clock, 20, () => {
        assert.equal(pubsub.calls.length, 1, 'nothing published after stop()');
        recorded();
      });
    } finally {
      refresh.stop();
    }
  });
}
