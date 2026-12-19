// Offline tests of the live-test guard test/core/helpers/owned-subscriptions.js
// (issue 10, interface-round2.md section 3): a confirmed create registers the
// name; a 409 and a name that already exists fail hard and register nothing;
// nothing is sought, pulled or acknowledged on a name this run did not create.
// Also run through the real joinDirectory, as the live test uses it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { PubSubError } from '../../core/pubsub.js';
import { openStore } from '../../core/store.js';
import { joinDirectory } from '../../core/directory.js';
import { NOT_OURS, ownedSubscriptions } from './helpers/owned-subscriptions.js';
import { scratch } from './helpers/procs.js';

const T0 = 1_800_000_000_000;
const SELF = Buffer.alloc(16, 0xa1);
const EXISTING = Object.freeze({
  name: 'projects/p/subscriptions/test-x-dir',
  topic: 'projects/p/topics/test-x-directory',
  expirationPolicy: {},
});

// A fake client: `existing` names answer getSubscription; createSubscription
// answers per `create` ('ok', or an error); every call is recorded.
function fakeClient({ existing = {}, create = {}, seekError } = {}) {
  const calls = [];
  const subs = { ...existing };
  return {
    calls,
    async getSubscription(name) {
      calls.push(['getSubscription', name]);
      return subs[name] ?? null;
    },
    async createSubscription(name, opts) {
      calls.push(['createSubscription', name]);
      const answer = create[name] ?? 'ok';
      if (answer !== 'ok') throw answer;
      subs[name] = { name: `projects/p/subscriptions/${name}`, topic: `projects/p/topics/${opts.topic}`, expirationPolicy: {} };
      return subs[name];
    },
    async seek(name) {
      calls.push(['seek', name]);
      if (seekError) throw seekError;
    },
    async pull(name) {
      calls.push(['pull', name]);
      return [];
    },
    async acknowledge(name) {
      calls.push(['acknowledge', name]);
    },
    async publish(topic) {
      calls.push(['publish', topic]);
      return ['1'];
    },
  };
}
const opsOf = (c, op) => c.calls.filter(([o]) => o === op);
const conflict = () => new PubSubError('ALREADY_EXISTS', 'createSubscription test-x: HTTP 409 ALREADY_EXISTS', 409);
const notOurs = (e) => {
  assert.ok(e instanceof Error);
  assert.equal(e.code, NOT_OURS);
  assert.notEqual(e.code, 'ALREADY_EXISTS');
  return true;
};

test('NOT_OURS is its own code, not ALREADY_EXISTS', () => {
  assert.equal(typeof NOT_OURS, 'string');
  assert.notEqual(NOT_OURS, 'ALREADY_EXISTS');
});

test('a confirmed create registers the name; seek, pull and acknowledge then pass through', async () => {
  const owned = ownedSubscriptions();
  const client = fakeClient();
  const ps = owned.wrap(client);
  assert.equal(await ps.getSubscription('test-x-a'), null, 'a free name answers null');
  assert.deepEqual(owned.created, []);
  const sub = await ps.createSubscription('test-x-a', { topic: 't' });
  assert.equal(sub.name, 'projects/p/subscriptions/test-x-a', "the client's answer");
  assert.deepEqual(owned.created, ['test-x-a']);
  assert.equal(owned.owns('test-x-a'), true);
  assert.ok(await ps.getSubscription('test-x-a'), 'our own subscription can be read');
  await ps.seek('test-x-a', T0);
  await ps.pull('test-x-a');
  await ps.acknowledge('test-x-a', ['x']);
  assert.deepEqual(client.calls.slice(-3).map(([o]) => o), ['seek', 'pull', 'acknowledge']);
  await ps.publish('t', [{ data: Buffer.from('x') }]);
  assert.equal(opsOf(client, 'publish').length, 1);
});

test('a create answered 409 is a hard failure and registers nothing', async () => {
  const owned = ownedSubscriptions();
  const client = fakeClient({ create: { 'test-x-a': conflict() } });
  const ps = owned.wrap(client);
  await assert.rejects(ps.createSubscription('test-x-a', { topic: 't' }), notOurs);
  assert.deepEqual(owned.created, []);
  assert.equal(owned.owns('test-x-a'), false);
  await assert.rejects(ps.seek('test-x-a', T0), notOurs);
  await assert.rejects(ps.pull('test-x-a'), notOurs);
  await assert.rejects(ps.acknowledge('test-x-a', ['x']), notOurs);
  assert.deepEqual(opsOf(client, 'seek'), [], 'the client was never asked to seek');
  assert.deepEqual(opsOf(client, 'pull'), []);
  assert.deepEqual(opsOf(client, 'acknowledge'), []);
});

test('a name that already exists before this run creates it is a hard failure and registers nothing', async () => {
  const owned = ownedSubscriptions();
  const client = fakeClient({ existing: { 'test-x-dir': EXISTING } });
  const ps = owned.wrap(client);
  await assert.rejects(ps.getSubscription('test-x-dir'), notOurs);
  assert.deepEqual(owned.created, []);
  await assert.rejects(ps.seek('test-x-dir', T0), notOurs);
  assert.deepEqual(opsOf(client, 'seek'), []);
});

test('any other create error is thrown as it is and registers nothing', async () => {
  const owned = ownedSubscriptions();
  const denied = new PubSubError('PERMISSION_DENIED', 'createSubscription test-x-a: HTTP 403 PERMISSION_DENIED', 403);
  const ps = owned.wrap(fakeClient({ create: { 'test-x-a': denied } }));
  await assert.rejects(ps.createSubscription('test-x-a', { topic: 't' }), (e) => e === denied);
  assert.deepEqual(owned.created, []);
});

test('a name is never used twice in a run, even after a failed create', async () => {
  const owned = ownedSubscriptions();
  const client = fakeClient();
  const ps = owned.wrap(client);
  await ps.createSubscription('test-x-a', { topic: 't' });
  await assert.rejects(ps.createSubscription('test-x-a', { topic: 't' }), notOurs);
  assert.equal(opsOf(client, 'createSubscription').length, 1, 'the client was asked once');
  assert.deepEqual(owned.created, ['test-x-a'], 'still listed once');

  const failing = fakeClient({ create: { 'test-x-b': conflict() } });
  const ps2 = owned.wrap(failing);
  await assert.rejects(ps2.createSubscription('test-x-b', { topic: 't' }), notOurs);
  await assert.rejects(ps2.createSubscription('test-x-b', { topic: 't' }), notOurs);
  assert.equal(opsOf(failing, 'createSubscription').length, 1);
});

test('one registry covers every client of the run: created by the owner, pulled by the robot', async () => {
  const owned = ownedSubscriptions();
  const ownerClient = fakeClient();
  const robotClient = fakeClient();
  const owner = owned.wrap(ownerClient);
  const robot = owned.wrap(robotClient);
  await assert.rejects(robot.pull('test-x-a'), notOurs);
  await owner.createSubscription('test-x-a', { topic: 't' });
  await robot.pull('test-x-a');
  assert.deepEqual(opsOf(robotClient, 'pull'), [['pull', 'test-x-a']]);
});

// ---- through joinDirectory, as the live test runs it ----

function storeIn(t) {
  const s = scratch(t, 'issue10-owned-');
  const store = openStore(path.join(s.dir, 'store.db'));
  s.onCleanup(() => store.close());
  return store;
}

test('joinDirectory on a free name: the name is registered before the seek, and stays when the seek fails', async (t) => {
  const owned = ownedSubscriptions();
  const failingSeek = new PubSubError('UNAVAILABLE', 'seek test-x-dir: HTTP 503 UNAVAILABLE', 503);
  const client = fakeClient({ seekError: failingSeek });
  await assert.rejects(
    joinDirectory({
      pubsub: owned.wrap(client), store: storeIn(t), subscription: 'test-x-dir',
      self: SELF, topic: 'test-x-directory', now: T0,
    }),
    (e) => e === failingSeek,
  );
  assert.deepEqual(owned.created, ['test-x-dir'], 'on the cleanup list though the seek failed');
  assert.equal(opsOf(client, 'seek').length, 1);
});

test('joinDirectory on a free name: created, sought and registered', async (t) => {
  const owned = ownedSubscriptions();
  const client = fakeClient();
  const out = await joinDirectory({
    pubsub: owned.wrap(client), store: storeIn(t), subscription: 'test-x-dir',
    self: SELF, topic: 'test-x-directory', now: T0,
  });
  assert.deepEqual(out, { created: true, sought: true });
  assert.deepEqual(owned.created, ['test-x-dir']);
});

test('joinDirectory on a name that already exists fails hard: no seek, nothing registered', async (t) => {
  const owned = ownedSubscriptions();
  const client = fakeClient({ existing: { 'test-x-dir': EXISTING } }); // even a matching one
  await assert.rejects(
    joinDirectory({
      pubsub: owned.wrap(client), store: storeIn(t), subscription: 'test-x-dir',
      self: SELF, topic: 'test-x-directory', now: T0,
    }),
    notOurs,
  );
  assert.deepEqual(opsOf(client, 'seek'), []);
  assert.deepEqual(opsOf(client, 'createSubscription'), []);
  assert.deepEqual(owned.created, []);
});

test('joinDirectory whose create answers 409 fails hard: no seek, nothing registered', async (t) => {
  const owned = ownedSubscriptions();
  const client = fakeClient({ create: { 'test-x-dir': conflict() } });
  await assert.rejects(
    joinDirectory({
      pubsub: owned.wrap(client), store: storeIn(t), subscription: 'test-x-dir',
      self: SELF, topic: 'test-x-directory', now: T0,
      sleep: async () => {}, existsPollMs: 1, existsWaitMs: 5,
    }),
    notOurs,
  );
  assert.deepEqual(opsOf(client, 'seek'), []);
  assert.deepEqual(owned.created, []);
});
