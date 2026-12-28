// Tests of the topic check right before a send.
//
// When `setup` changes a topic while a mailroom is sending (say, during the
// token lookup), the mailroom must not publish to the old topic. Right before
// each publish (notice, hello, accept, rotate, card) the target topic is
// compared with the topic now in force; on a change nothing is sent, no send
// attempt is recorded, and the row is left for the next round on the new
// topic. With no topic change, everything stays as it was.
//
// Written from the requirement and the public interface only:
// - core/publisher.js createPublisher({ ..., topic }) with `topic` a function;
// - core/outbox.js runOutbox and DEFER; core/notices.js attemptCount;
// - core/directory.js publishCard, refreshCard, startCardRefresh, publishedCard;
// - core/mailroom.js startMailroom({ ..., topics }) with core/pubsub.js
//   topicsReader over a config.json in a temporary folder;
// - core/pubsub.js createPubSub, whose publish awaits tokens.accessToken, then
//   runs the guard, then calls global fetch. fetch is stubbed: no request
//   leaves this machine.
//
// Temporary folders are scratch folders under <repo>/.tmp (helpers/procs.js),
// removed when each test ends. Nothing reads or writes ~/.heyfleet.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPublisher, messageIdFor } from '../../core/publisher.js';
import { DEFER, enqueue, runOutbox } from '../../core/outbox.js';
import { attemptCount } from '../../core/notices.js';
import { createPubSub, topicsReader } from '../../core/pubsub.js';
import {
  publishCard,
  refreshCard,
  startCardRefresh,
  publishedCard,
  readCard,
  CARD_LIFETIME_MS,
} from '../../core/directory.js';
import { startMailroom } from '../../core/mailroom.js';
import { encodeSigned } from '../../core/wire.js';
import { signBoth } from '../../core/signature.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { A, B, T0, NOW, HOUR, DAY, ACCOUNT_A, certs, hex, mid, identity, seedsOf } from './helpers/messages.js';
import { idText, codeOf, cardKeys, putCard, befriendOn, addOn, keptHelloOn } from './helpers/peers.js';

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
import { scratch } from './helpers/procs.js';

const PROJECT = 'example-project';
const ENDPOINT = 'http://pubsub.test.invalid';
const ADDRESS_A = 'owner/mac-a/codex';
const REPLY_A = 'owner/mac-a/codex/kq-a/home';
const T = { timeout: 30_000 };
const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const NO_ROBOT_TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests');
  },
  async accessToken() {
    throw new Error('the fake Pub/Sub client asks for no token');
  },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeoutMs = 5000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(10);
  }
}

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

// ------------------------------------------------------------ set-up

// A temporary folder with A's store and a held lease.
// A scratch folder (helpers/procs.js) with A's store and a held lease.
// node:test runs after hooks in the order they were added, so the async
// cleanups (a mailroom's stop, a refresh's stop) are added before scratch's
// own hook, which releases the lease, closes the store and removes the folder.
function room(t) {
  const cleanups = []; // run last-added first, before the store closes
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
  });
  const s = scratch(t, 'issue122-');
  const store = openStore(path.join(s.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, 'set-up: the test lease is taken');
  return { dir: s.dir, store, lease, onCleanup: (fn) => cleanups.push(fn) };
}

// Stubs global fetch for the Pub/Sub REST publish call; puts it back when the
// test ends. Each request is recorded with its topic and message kinds.
function stubFetch(t) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(String(url));
    const match = /\/topics\/([^/]+):publish$/.exec(pathname);
    if (!match) throw new Error(`unexpected request ${init.method} ${pathname}`);
    const body = JSON.parse(init.body);
    requests.push({
      topic: decodeURIComponent(match[1]),
      kinds: body.messages.map((m) => m.attributes.k),
      messages: body.messages,
    });
    const messageIds = body.messages.map((_, i) => `pubsub-${requests.length}-${i}`);
    return new Response(JSON.stringify({ messageIds }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return requests;
}

// A real Pub/Sub client (core/pubsub.js) whose token lookup runs `during`
// (with the call number) before it answers.
function realClient({ during } = {}) {
  const tokens = { calls: 0 };
  tokens.accessToken = async () => {
    tokens.calls += 1;
    await during?.(tokens.calls);
    return 'test-access-token';
  };
  const pubsub = createPubSub({ project: PROJECT, account: ACCOUNT_A, tokens, endpoint: ENDPOINT, attempts: 1, sleep: async () => {} });
  return { pubsub, tokens };
}

const outLines = (store, kind) =>
  store.auditLog().filter((l) => l.direction === 'out' && (kind === undefined || l.kind === kind)).map(({ time, ...rest }) => rest);

const rowOf = (store, requestId) => {
  const row = store.db.prepare('SELECT kind, status, result FROM outbox WHERE request_id = ?').get(requestId);
  return row ? { kind: row.kind, status: row.status, result: row.result == null ? null : JSON.parse(row.result) } : null;
};

const pendingOthersDone = (store, requestId) =>
  store.db
    .prepare(`UPDATE outbox SET status = 'done', result = ? WHERE status = 'pending' AND request_id != ?`)
    .run(JSON.stringify({ status: 'set-up' }), requestId);

const noticePayload = (n = 7) => ({
  messageId: hex(mid(n)),
  to: hex(B.id),
  fromBot: 'kq-a',
  toBot: 'kq',
  toChat: '',
  replyTo: REPLY_A,
  wake: false,
  body: `issue 122 notice ${n}`,
  created: T0,
  expires: T0 + HOUR,
});

// A rotate row as core/rotate.js queues it: pre-signed with A's keys, carrying
// a new card of A with other keys.
function rotatePayload(n = 0x91) {
  const next = { ...identity(0x52), id: A.id };
  const card = encodeSigned({
    kind: 'card',
    from: A.id,
    to: Buffer.alloc(16),
    id: mid(n + 1),
    created: T0,
    expires: T0 + 10 * DAY,
    account: ACCOUNT_A,
    payload: { address: ADDRESS_A, ...cardKeys(next) },
  });
  const cardSig = signBoth(card, seedsOf(next));
  const signed = encodeSigned({
    kind: 'rotate',
    from: A.id,
    to: B.id,
    id: mid(n),
    created: T0,
    expires: NOW + DAY,
    account: ACCOUNT_A,
    payload: { card, ed25519: cardSig.ed25519, mldsa: cardSig.mldsa },
  });
  const sig = signBoth(signed, seedsOf(A));
  return {
    to: hex(B.id),
    messageId: hex(mid(n)),
    expires: NOW + DAY,
    signed: signed.toString('base64'),
    ed25519: sig.ed25519.toString('base64'),
    mldsa: sig.mldsa.toString('base64'),
  };
}

// One pending outbox row of `kind` on A's store, with everything it needs to
// be published. Returns { requestId, messageId } (messageId as hex).
function queueRow(ctx, kind) {
  const { store } = ctx;
  if (kind === 'notice') {
    befriendOn(store, A, B);
    const payload = noticePayload();
    return { requestId: enqueue(store, { kind, payload }), messageId: payload.messageId };
  }
  if (kind === 'rotate') {
    befriendOn(store, A, B);
    const payload = rotatePayload();
    return { requestId: enqueue(store, { kind, payload }), messageId: payload.messageId };
  }
  putCard(store, B);
  if (kind === 'accept') keptHelloOn(store, A, B, { now: NOW - 60_000 });
  addOn(store, A, B, { now: NOW - 60_000, keepRows: true });
  const row = store.db.prepare(`SELECT request_id FROM outbox WHERE kind = ? AND status = 'pending'`).get(kind);
  assert.ok(row, `set-up: a pending ${kind} row`);
  pendingOthersDone(store, row.request_id);
  return { requestId: row.request_id, messageId: hex(messageIdFor(row.request_id)) };
}

// Runs one drain and gives back what the handler returned for each row.
async function drain(lease, handler) {
  const returned = [];
  await runOutbox(lease, async (row) => {
    const value = await handler(row);
    returned.push(value);
    return value;
  });
  return returned;
}

const publisherOf = (ctx, pubsub, topic) =>
  createPublisher({ lease: ctx.lease, identity: A, pubsub, account: ACCOUNT_A, tokens: NO_ROBOT_TOKENS, clock: () => NOW, topic });

const expectedPublished = (kind, messageId) => ({ status: 'published', messageId });

const auditOut = (kind, messageId) => ({
  direction: 'out',
  id: messageId,
  kind,
  from: idText(A.id),
  to: idText(B.id),
  account: ACCOUNT_A,
  outcome: 'label only',
  result: 'published',
});

// ------------------------------------------------------------ messages topic

describe('the messages topic is checked again right before each publish', () => {
  for (const kind of ['notice', 'hello', 'accept', 'rotate']) {
    for (const [what, from, to] of [
      ['to a new name', 'm-one', 'm-two'],
      // The new name is the old directory name: the new pair is still valid,
      // so only a check of the exact topic stops the stale target.
      ['to the old directory name (topics swapped)', 'm-one', 'd-one'],
    ]) {
      test(`a ${kind} row whose messages topic changes ${what} during the token lookup sends nothing, records nothing, and goes out on the new topic in a later drain`, T, async (t) => {
        const ctx = room(t);
        const requests = stubFetch(t);
        const { requestId, messageId } = queueRow(ctx, kind);
        let topic = from;
        const { pubsub, tokens } = realClient({
          during: (n) => {
            if (n === 1) topic = to;
          },
        });
        const handler = publisherOf(ctx, pubsub, () => topic);

        const first = await drain(ctx.lease, handler);
        assert.ok(tokens.calls >= 1, 'set-up: the token lookup ran');
        assert.deepEqual(
          requests.map((r) => r.topic),
          [],
          `nothing is published in the call that saw the change (not to ${from}, not to ${to})`,
        );
        assert.equal(first.length, 1, 'set-up: the drain handed over the row');
        assert.equal(first[0], DEFER, `the handler defers the row (got ${String(first[0]?.status ?? first[0])})`);
        assert.equal(rowOf(ctx.store, requestId).status, 'pending', 'the row stays pending');
        assert.equal(attemptCount(ctx.store, { messageId, channel: 'publish' }), 0, 'no send attempt recorded');
        assert.deepEqual(outLines(ctx.store), [], 'no out audit line');

        const second = await drain(ctx.lease, handler);
        assert.deepEqual(requests.map((r) => ({ topic: r.topic, kinds: r.kinds })), [{ topic: to, kinds: [kind] }], 'the later drain publishes on the new topic');
        assert.deepEqual(second, [expectedPublished(kind, messageId)]);
        assert.deepEqual(rowOf(ctx.store, requestId), { kind, status: 'done', result: expectedPublished(kind, messageId) });
        if (kind === 'notice') assert.equal(attemptCount(ctx.store, { messageId, channel: 'publish' }), 1, 'one attempt, the one that went out');
        assert.deepEqual(outLines(ctx.store), [auditOut(kind, messageId)]);
      });
    }

    test(`a ${kind} row with no topic change is published and recorded as before`, T, async (t) => {
      const ctx = room(t);
      const requests = stubFetch(t);
      const { requestId, messageId } = queueRow(ctx, kind);
      const { pubsub, tokens } = realClient();
      const handler = publisherOf(ctx, pubsub, () => 'm-one');

      const returned = await drain(ctx.lease, handler);
      assert.equal(tokens.calls, 1, 'one token lookup');
      assert.deepEqual(requests.map((r) => ({ topic: r.topic, kinds: r.kinds })), [{ topic: 'm-one', kinds: [kind] }]);
      assert.deepEqual(requests[0].messages[0].attributes, { v: '1', k: kind, to: idText(B.id), heyfleet: PKG_VERSION });
      assert.deepEqual(returned, [expectedPublished(kind, messageId)]);
      assert.deepEqual(rowOf(ctx.store, requestId), { kind, status: 'done', result: expectedPublished(kind, messageId) });
      if (kind === 'notice') {
        assert.equal(attemptCount(ctx.store, { messageId, channel: 'publish' }), 1);
        assert.equal(attemptCount(ctx.store, { messageId, channel: 'publish-refused' }), 0);
      }
      assert.deepEqual(outLines(ctx.store), [auditOut(kind, messageId)]);
    });
  }

  test('a notice whose messages topic is a fixed string is published as before', T, async (t) => {
    const ctx = room(t);
    const requests = stubFetch(t);
    const { requestId, messageId } = queueRow(ctx, 'notice');
    const { pubsub } = realClient();
    const returned = await drain(ctx.lease, publisherOf(ctx, pubsub, 'm-one'));
    assert.deepEqual(requests.map((r) => r.topic), ['m-one']);
    assert.deepEqual(returned, [{ status: 'published', messageId }]);
    assert.equal(rowOf(ctx.store, requestId).status, 'done');
    assert.equal(attemptCount(ctx.store, { messageId, channel: 'publish' }), 1);
    assert.deepEqual(outLines(ctx.store), [auditOut('notice', messageId)]);
  });
});

// ------------------------------------------------------------ directory topic

const cardOpts = (ctx, pubsub, topic) => ({
  lease: ctx.lease,
  pubsub,
  identity: A,
  address: ADDRESS_A,
  account: ACCOUNT_A,
  topic,
  now: NOW,
  project: PROJECT,
});

const cardIdOf = (request) => readCard({ data: Buffer.from(request.messages[0].data, 'base64'), attributes: request.messages[0].attributes }).messageId;

const cardAudit = (messageId) => ({
  direction: 'out',
  id: messageId,
  kind: 'card',
  from: idText(A.id),
  to: null,
  account: ACCOUNT_A,
  outcome: 'label only',
  result: 'published',
});

describe('the directory topic is checked again right before a card publish', () => {
  for (const [what, from, to] of [
    ['to a new name', 'd-one', 'd-two'],
    ['to the old messages name (topics swapped)', 'd-one', 'm-one'],
  ]) {
    test(`a card whose directory topic changes ${what} during the token lookup is not published or recorded, and a later refresh publishes it on the new topic`, T, async (t) => {
      const ctx = room(t);
      const requests = stubFetch(t);
      let topic = from;
      const { pubsub, tokens } = realClient({
        during: (n) => {
          if (n === 1) topic = to;
        },
      });

      // The first call may throw or return; either way nothing may go out.
      await publishCard(cardOpts(ctx, pubsub, () => topic)).catch(() => {});
      assert.ok(tokens.calls >= 1, 'set-up: the token lookup ran');
      assert.deepEqual(requests.map((r) => r.topic), [], `nothing is published in the call that saw the change (not to ${from}, not to ${to})`);
      assert.equal(publishedCard(ctx.store), null, 'the card record stays as it was (none)');
      assert.deepEqual(outLines(ctx.store, 'card'), [], 'no out card audit line');

      const later = await refreshCard(cardOpts(ctx, pubsub, () => topic));
      assert.equal(later.outcome, 'published');
      assert.deepEqual(requests.map((r) => ({ topic: r.topic, kinds: r.kinds })), [{ topic: to, kinds: ['card'] }]);
      assert.deepEqual(publishedCard(ctx.store), { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: codeOf(A), topic: to, takes: 'long,jobs', version: PKG_VERSION });
      assert.deepEqual(outLines(ctx.store, 'card'), [cardAudit(cardIdOf(requests[0]))]);
    });
  }

  test('a card refresh whose directory topic changes during the token lookup publishes nothing to the old topic, and the running refresh publishes on the new topic', T, async (t) => {
    const ctx = room(t);
    const requests = stubFetch(t);
    let topic = 'd-one';
    const { pubsub } = realClient({
      during: (n) => {
        if (n === 1) topic = 'd-two';
      },
    });
    const errors = [];
    const refresh = startCardRefresh({
      lease: ctx.lease,
      pubsub,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      topic: () => topic,
      retryMs: 50,
      clock: () => NOW,
      onError: (e) => errors.push(e),
      project: PROJECT,
    });
    ctx.onCleanup(() => refresh.stop());
    await waitFor(
      () => publishedCard(ctx.store)?.topic === 'd-two' || requests.some((r) => r.topic === 'd-one'),
      { timeoutMs: 5000, what: 'a card on d-two (or one on the stale d-one)' },
    );
    await sleep(300); // the retry settles (retryMs is 50)
    refresh.stop();
    assert.deepEqual(requests.filter((r) => r.topic === 'd-one').map((r) => r.topic), [], 'nothing went to the stale directory topic');
    assert.deepEqual(publishedCard(ctx.store), { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: codeOf(A), topic: 'd-two', takes: 'long,jobs', version: PKG_VERSION });
    assert.deepEqual(requests.map((r) => ({ topic: r.topic, kinds: r.kinds })), [{ topic: 'd-two', kinds: ['card'] }], 'exactly one card request, on d-two');
    assert.deepEqual(outLines(ctx.store, 'card'), [cardAudit(cardIdOf(requests[0]))], 'exactly one out card line, for that card');
  });

  for (const [topic, record] of [
    ['d-one', { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: codeOf(A), topic: 'd-one', takes: 'long,jobs', version: PKG_VERSION }],
    ['directory', { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: codeOf(A), takes: 'long,jobs', version: PKG_VERSION }],
  ]) {
    test(`a card on directory topic ${topic} with no topic change is published and recorded as before`, T, async (t) => {
      const ctx = room(t);
      const requests = stubFetch(t);
      const { pubsub, tokens } = realClient();
      const out = await publishCard(cardOpts(ctx, pubsub, () => topic));
      assert.equal(tokens.calls, 1, 'one token lookup');
      assert.deepEqual(requests.map((r) => ({ topic: r.topic, kinds: r.kinds })), [{ topic, kinds: ['card'] }]);
      assert.deepEqual(requests[0].messages[0].attributes, { v: '1', k: 'card', takes: 'long,jobs', heyfleet: PKG_VERSION });
      const messageId = cardIdOf(requests[0]);
      assert.deepEqual(out, { messageId, created: NOW, expires: NOW + CARD_LIFETIME_MS });
      assert.deepEqual(publishedCard(ctx.store), record);
      assert.deepEqual(outLines(ctx.store, 'card'), [cardAudit(messageId)]);

      // A refresh right after finds the card fresh and sends nothing.
      const again = await refreshCard(cardOpts(ctx, pubsub, topic));
      assert.equal(again.outcome, 'fresh');
      assert.equal(requests.length, 1);
    });
  }
});

// ------------------------------------------------------------ through startMailroom

// A fake Pub/Sub client in the shape the mailroom uses. Like core/pubsub.js,
// publish waits (the token lookup) and then runs the caller's guard right
// before the request; a guard that throws stops it, and nothing is recorded.
// `onLookup(topic, messages)` runs inside that wait, so a test can change
// config.json there.
function fakeClient() {
  const published = [];
  const client = {
    published,
    onLookup: null,
    async publish(topic, messages, opts = {}) {
      client.onLookup?.(topic, messages);
      await sleep(5);
      opts?.guard?.();
      published.push({ topic, kinds: messages.map((m) => m.attributes?.k), messages });
      return messages.map((_, i) => `fake-${published.length}-${i}`);
    },
    async pull(subscription, opts = {}) {
      opts?.guard?.();
      await sleep(20);
      opts?.guard?.();
      return [];
    },
    async acknowledge(subscription, ackIds, opts = {}) {
      opts?.guard?.();
    },
    async seek(subscription, time, opts = {}) {
      opts?.guard?.();
    },
  };
  return client;
}

function writeConfig(dir, topics) {
  const config = {
    v: 1,
    harness: 'codex',
    person: 'owner',
    machine: 'mac-a',
    project: PROJECT,
    account: ACCOUNT_A,
    robot: null,
    fallback: 'main',
    ...topics,
  };
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return config;
}

function mailroomOf(ctx, client, initial) {
  ctx.lease.release(); // the mailroom takes the lease itself
  const config = writeConfig(ctx.dir, initial);
  const errors = [];
  const m = startMailroom({
    store: ctx.store,
    identity: A,
    project: PROJECT,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    pubsub: client,
    tokens: NO_ROBOT_TOKENS,
    inboxSubscription: `inbox-${idText(A.id)}`,
    directorySubscription: `dir-${idText(A.id)}`,
    topics: topicsReader(ctx.dir, config),
    certs,
    clock: () => NOW,
    onError: (e) => errors.push(e),
    ...FAST,
  });
  ctx.onCleanup(() => within(m.stop(), 5000, 'mailroom stop'));
  return { m, errors };
}

const ofKind = (client, kind) => client.published.filter((p) => p.kinds.includes(kind));

describe('a running mailroom with topics from config.json', () => {
  for (const [what, initial, changed, stale] of [
    ['to a new name', { messagesTopic: 'm-one', directoryTopic: 'd-one' }, { messagesTopic: 'm-two', directoryTopic: 'd-one' }, 'm-one'],
    ['by swapping the two topics', { messagesTopic: 'm-one', directoryTopic: 'd-one' }, { messagesTopic: 'd-one', directoryTopic: 'm-one' }, 'm-one'],
  ]) {
    test(`a notice whose messages topic changes ${what} in config.json during the token lookup is not sent to the stale topic, and goes out on the new one`, T, async (t) => {
      const ctx = room(t);
      befriendOn(ctx.store, A, B);
      const client = fakeClient();
      const { m } = mailroomOf(ctx, client, initial);
      await waitFor(() => m.state === 'active' && ofKind(client, 'card').length > 0, { what: 'mailroom active with its card out' });

      client.onLookup = (topic, messages) => {
        if (topic === initial.messagesTopic && messages.some((x) => x.attributes?.k === 'notice')) {
          client.onLookup = null;
          writeConfig(ctx.dir, changed);
        }
      };
      const payload = noticePayload(0x22);
      const requestId = enqueue(ctx.store, { kind: 'notice', payload });
      m.kick();

      await waitFor(() => ofKind(client, 'notice').length > 0 && rowOf(ctx.store, requestId)?.status === 'done', {
        timeoutMs: 8000,
        what: 'the notice published and its row done',
      });
      assert.equal(client.onLookup, null, 'set-up: config.json was changed during the lookup');
      assert.deepEqual(
        ofKind(client, 'notice').map((p) => p.topic),
        [changed.messagesTopic],
        `the notice went out once, on ${changed.messagesTopic}, and never on the stale ${stale}`,
      );
      assert.deepEqual(rowOf(ctx.store, requestId), { kind: 'notice', status: 'done', result: { status: 'published', messageId: payload.messageId } });
      assert.equal(attemptCount(ctx.store, { messageId: payload.messageId, channel: 'publish' }), 1, 'only the attempt that went out is recorded');
      assert.deepEqual(outLines(ctx.store, 'notice'), [auditOut('notice', payload.messageId)]);
    });
  }

  for (const [what, initial, changed, stale] of [
    ['to a new name', { messagesTopic: 'm-one', directoryTopic: 'd-one' }, { messagesTopic: 'm-one', directoryTopic: 'd-two' }, 'd-one'],
    ['by swapping the two topics', { messagesTopic: 'm-one', directoryTopic: 'd-one' }, { messagesTopic: 'd-one', directoryTopic: 'm-one' }, 'd-one'],
  ]) {
    test(`a card whose directory topic changes ${what} in config.json during the token lookup is not sent to the stale topic or recorded, and goes out on the new one`, T, async (t) => {
      const ctx = room(t);
      const client = fakeClient();
      client.onLookup = (topic, messages) => {
        if (topic === initial.directoryTopic && messages.some((x) => x.attributes?.k === 'card')) {
          client.onLookup = null;
          writeConfig(ctx.dir, changed);
        }
      };
      const { m } = mailroomOf(ctx, client, initial);
      await waitFor(
        () => publishedCard(ctx.store)?.topic === changed.directoryTopic || ofKind(client, 'card').some((p) => p.topic === stale),
        { timeoutMs: 8000, what: `a card on ${changed.directoryTopic} (or one on the stale ${stale})` },
      );
      await sleep(300); // the retry settles: several outbox rounds (pollMs 20)
      await within(m.stop(), 5000, 'mailroom stop');
      assert.equal(client.onLookup, null, 'set-up: config.json was changed during the lookup');
      const cards = ofKind(client, 'card');
      assert.deepEqual(cards.filter((p) => p.topic === stale).map((p) => p.topic), [], `no card went to the stale ${stale}`);
      assert.deepEqual(cards.map((p) => p.topic), [changed.directoryTopic], `exactly one card request, on ${changed.directoryTopic}`);
      assert.deepEqual(publishedCard(ctx.store), { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: codeOf(A), topic: changed.directoryTopic, takes: 'long,jobs', version: PKG_VERSION });
      assert.deepEqual(outLines(ctx.store, 'card'), [cardAudit(readCard(cards[0].messages[0]).messageId)], 'exactly one out card line, for that card');
    });
  }

  test('with no topic change, the mailroom sends one card and one notice on the configured topics and records them as before', T, async (t) => {
    const ctx = room(t);
    befriendOn(ctx.store, A, B);
    const client = fakeClient();
    const { m } = mailroomOf(ctx, client, { messagesTopic: 'm-one', directoryTopic: 'd-one' });
    await waitFor(() => m.state === 'active' && ofKind(client, 'card').length > 0, { what: 'mailroom active with its card out' });
    const payload = noticePayload(0x23);
    const requestId = enqueue(ctx.store, { kind: 'notice', payload });
    m.kick();
    await waitFor(() => rowOf(ctx.store, requestId)?.status === 'done', { timeoutMs: 8000, what: 'the notice row done' });
    await sleep(150); // a retry round passes
    await within(m.stop(), 5000, 'mailroom stop');

    assert.deepEqual(client.published.map((p) => ({ topic: p.topic, kinds: p.kinds })), [
      { topic: 'd-one', kinds: ['card'] },
      { topic: 'm-one', kinds: ['notice'] },
    ]);
    assert.deepEqual(rowOf(ctx.store, requestId), { kind: 'notice', status: 'done', result: { status: 'published', messageId: payload.messageId } });
    assert.equal(attemptCount(ctx.store, { messageId: payload.messageId, channel: 'publish' }), 1);
    assert.equal(attemptCount(ctx.store, { messageId: payload.messageId, channel: 'publish-refused' }), 0);
    assert.deepEqual(outLines(ctx.store, 'notice'), [auditOut('notice', payload.messageId)]);
    const cardId = readCard(ofKind(client, 'card')[0].messages[0]).messageId;
    assert.deepEqual(outLines(ctx.store, 'card'), [cardAudit(cardId)]);
    assert.deepEqual(publishedCard(ctx.store), { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: codeOf(A), topic: 'd-one', takes: 'long,jobs', version: PKG_VERSION });
  });
});
