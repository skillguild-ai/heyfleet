// Cards advertise `takes: 'long,jobs'` and `send` warns when sending a job to a
// friend whose card does not include `jobs` (2026-12-25).
// Spec: identity-and-friends "A card says what its side takes".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as directory from '../../core/directory.js';
import { idText, removeFriend } from '../../core/friends.js';
import { friendCode } from '../../core/friend-code.js';
import { A, B, B2, C, NOW, MINUTE, ACCOUNT_A, ACCOUNT_B, ADDRESS, setup } from './helpers/messages.js';
import { befriendOn, cardKeys } from './helpers/peers.js';
import { world } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const ID_B = idText(B.id);
const ADDRESS_A = ADDRESS.get(A);
const CODE_A = friendCode({ id: A.id, ...cardKeys(A) });
const PROJECT = 'heyfleet-test';
const KEY = 'card-published';
const NO_JOBS_LINE =
  'As far as Heyfleet knows, the version there starts work only through an issue or pull request that the message links, and it reports no end.';

const make = (who, opts = {}) => directory.makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT_B, now: NOW, ...opts });
const pulled = (made) => directory.readCard({ data: made.data, attributes: made.attributes });
const keep = (store, who, opts) => {
  assert.equal(directory.storeCard(store, pulled(make(who, opts))).outcome, 'stored');
};

function publishes() {
  const calls = [];
  return {
    calls,
    async publish(_topic, messages) {
      calls.push(...messages);
      return messages.map((_, i) => `m${calls.length}-${i}`);
    },
  };
}

test('makeCard defaults takes to long,jobs and recordPublishedCard stores takes: long,jobs', (t) => {
  assert.deepEqual(make(B).attributes, { v: '1', k: 'card', takes: 'long,jobs' });
  assert.equal(pulled(make(B)).takes, 'long,jobs');

  const { store } = setup(t, { prefix: 'card-jobs-' });
  const record = { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A };
  directory.recordPublishedCard(store, record);
  assert.deepEqual(directory.publishedCard(store), { ...record, takes: 'long,jobs' });
});

test('refreshCard republishes once when card-published has takes: long or no takes, with takes: long,jobs', T, async (t) => {
  const { store, lease } = setup(t, { prefix: 'card-jobs-' });
  const pubsub = publishes();
  const refresh = (now) => directory.refreshCard({ lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, project: PROJECT, now });

  assert.equal((await refresh(NOW)).outcome, 'published');
  assert.equal((await refresh(NOW + MINUTE)).outcome, 'fresh');

  // Record from step 2/4: takes: 'long'
  store.setState(KEY, JSON.stringify({ project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A, takes: 'long' }));
  assert.equal((await refresh(NOW + 2 * MINUTE)).outcome, 'published', 'republishes when takes is only long');
  assert.equal((await refresh(NOW + 3 * MINUTE)).outcome, 'fresh', 'not again');

  // Record from 0.5.2: no takes
  store.setState(KEY, JSON.stringify({ project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A }));
  assert.equal((await refresh(NOW + 4 * MINUTE)).outcome, 'published', 'republishes when takes is missing');
  assert.equal((await refresh(NOW + 5 * MINUTE)).outcome, 'fresh', 'not again');

  assert.deepEqual(pubsub.calls.map((m) => m.attributes.takes), ['long,jobs', 'long,jobs', 'long,jobs']);
  assert.equal(directory.publishedCard(store).takes, 'long,jobs');
});

test('takesJobs checks comma-separated word jobs on the current friend card only', (t) => {
  assert.equal(typeof directory.takesJobs, 'function', 'takesJobs is exported');
  const { store } = setup(t, { prefix: 'card-jobs-' });
  befriendOn(store, A, B, { card: false });
  assert.equal(directory.takesJobs(store, ID_B), false, 'no card yet');

  const cases = [
    ['long,jobs', true], ['jobs', true], ['jobs,long', true], ['a,jobs,b', true],
    [null, false], ['', false], ['long', false], ['job', false], ['JOBS', false], ['no-jobs', false], ['jobs;long', false],
  ];
  cases.forEach(([takes, expected], i) => {
    keep(store, B, { now: NOW + i, takes });
    assert.equal(directory.takesJobs(store, ID_B), expected, JSON.stringify(takes));
  });

  // Wrong code (unconfirmed key rotation) -> false
  keep(store, B2, { now: NOW + 100, takes: 'long,jobs' });
  assert.equal(directory.takesJobs(store, ID_B), false, 'other keys');

  // Stranger and removed friend -> false
  keep(store, C, { now: NOW + 200, takes: 'long,jobs' });
  assert.equal(directory.takesJobs(store, idText(C.id)), false, 'stranger');
  keep(store, B, { now: NOW + 200, takes: 'long,jobs' });
  assert.equal(directory.takesJobs(store, ID_B), true, 'set-up');
  removeFriend(store, { peerId: B.id, now: NOW + 201 });
  assert.equal(directory.takesJobs(store, ID_B), false, 'removed');
});

test('send of a job to a friend without jobs publishes and adds the no-jobs line; fyi: true does NOT add it; friend with jobs does NOT add it', T, async (t) => {
  // 1. Friend with takes: null (version 0.5.2)
  {
    const w = await world(t);
    keep(w.store, B, { now: NOW, takes: null });
    const job = await w.send({ body: 'please check the sign-up page' });
    assert.equal(job.status, 'published');
    assert.ok(job.text.split('\n').includes(NO_JOBS_LINE), `job to 0.5.2 adds no-jobs line:\n${job.text}`);

    const info = await w.send({ body: 'all done', fyi: true });
    assert.equal(info.status, 'published');
    assert.ok(!info.text.includes(NO_JOBS_LINE), `fyi does NOT add no-jobs line:\n${info.text}`);
  }
  // 2. Friend with takes: 'long' (no jobs yet)
  {
    const w = await world(t);
    keep(w.store, B, { now: NOW, takes: 'long' });
    const job = await w.send({ body: 'x'.repeat(600) });
    assert.equal(job.status, 'published');
    assert.ok(job.text.split('\n').includes(NO_JOBS_LINE), `long job to long-only friend adds no-jobs line:\n${job.text}`);

    const info = await w.send({ body: 'x'.repeat(600), fyi: true });
    assert.equal(info.status, 'published');
    assert.ok(!info.text.includes(NO_JOBS_LINE), `long fyi does NOT add no-jobs line:\n${info.text}`);
  }
  // 3. Friend with takes: 'long,jobs'
  {
    const w = await world(t);
    keep(w.store, B, { now: NOW, takes: 'long,jobs' });
    const job = await w.send({ body: 'please check the sign-up page' });
    assert.equal(job.status, 'published');
    assert.ok(!job.text.includes(NO_JOBS_LINE), `job to friend with jobs has no warning:\n${job.text}`);
  }
});
