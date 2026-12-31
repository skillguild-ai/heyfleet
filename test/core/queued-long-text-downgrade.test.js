// A queued or retried text over 500 Unicode code points must be checked against
// what the friend can take now (its newest stored card matching its friend
// code), not what it took when the notice was queued (2026-12-31).
// Spec: secure-messages "Plain, short text only"; identity-and-friends
// "A card says what its side takes"; message-delivery "The sender learns what
// happens to a notice" and "Every message shows the Heyfleet version of the
// other side".
//
// Zero real timers: uses injected clock and deterministic injected wait.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setChat } from '../../core/chats.js';
import { makeCard, readCard, storeCard } from '../../core/directory.js';
import { removeFriend } from '../../core/friends.js';
import { attemptCount } from '../../core/notices.js';
import { runOutbox } from '../../core/outbox.js';
import { createPublisher } from '../../core/publisher.js';
import { receiveBatch } from '../../core/receive.js';
import { open } from '../../core/seal.js';
import { createTools } from '../../core/tools.js';
import { decodeSigned } from '../../core/wire.js';
import {
  A, B, B2, C, NOW, SECOND, MINUTE, HOUR, DAY,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ADDRESS, SUBSCRIPTION,
  certs, fakePubSub, hex, otherConnection, setup,
} from './helpers/messages.js';
import { assertNoSecret, befriendOn, clearOutbox, idText, notices } from './helpers/peers.js';
import { freshId, readOf, sentRow } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const SHORT_LIFETIME = 600;
const SHORT_END = NOW + 10 * MINUTE;
const BODY_MARKER = 'PRIVATE_QUEUED_BODY_DO_NOT_LOG';
const ID_TOKEN = 'secret-robot-id-token-do-not-log';

const tooLongReason = (prefix) =>
  `too long for ${prefix}: as far as Heyfleet knows, its version takes 500 characters. Update Heyfleet there and open the app, or put the text where both sides can open it and send the link.`;
const EXPIRED = 'it has expired, so it does not go out any more';
const REMOVED = 'its receiver was removed as a friend after it was written, so it does not go out any more';
const EARLIER = 'an earlier attempt may have reached Google';

const RX_NONE = 'receiver version: no valid version received';
const RX_NONE_AT_SEND = 'receiver version: no valid version received (at send)';
const rxLive = (v) => `receiver version: Heyfleet ${v} (unverified, as far as Heyfleet knows)`;
const rxAtSend = (v) => `receiver version: Heyfleet ${v} (unverified, at send)`;

const notSent = (reason, id, ver = RX_NONE) => `not sent: ${reason}\n${ver}\nid: ${id}`;
const leftOpen = (reason, id, why, ver = RX_NONE) => `outcome unknown: ${why}; ${reason}\n${ver}\nid: ${id}`;

const HTTP_403 = () => Object.assign(new Error('HTTP 403'), { status: 403 });
const HTTP_503 = () => Object.assign(new Error('HTTP 503'), { status: 503 });

const longBody = (prefix = BODY_MARKER) => `${prefix} ${'x'.repeat(501)}`;

function keepCard(store, who, { now = NOW - HOUR, takes = 'long,jobs', version = '0.7.0', account } = {}) {
  const acc = account ?? (who === C ? ACCOUNT_C : ACCOUNT_B);
  const made = makeCard({ identity: who, address: ADDRESS.get(who), account: acc, now, takes, version });
  const parsed = readCard({ data: made.data, attributes: made.attributes });
  const out = storeCard(store, parsed);
  assert.ok(out.outcome === 'stored' || out.outcome === 'duplicate', `set-up: card kept (${out.outcome})`);
}

function openPublished(who, message) {
  const plain = open(who.xwingSeed, message.attributes, message.data);
  return decodeSigned(plain.subarray(4, 4 + plain.readUInt32BE(0)));
}

const outLines = (store, id) => store.auditLog().filter((l) => l.direction === 'out' && l.id === id);
const attemptsOf = (store, id) => attemptCount(store, { messageId: id, channel: 'publish' });

function assertNoLeak(text, { body = BODY_MARKER, token = ID_TOKEN } = {}) {
  assert.ok(!text.includes(body), `text must not contain message body:\n${text}`);
  assert.ok(!text.includes(token), `text must not contain token:\n${text}`);
  assertNoSecret(text, A, 'sender output');
  assertNoSecret(text, B, 'sender output');
}

// Completely deterministic harness: injected clock and deterministic wait
// (resolves after outbox drains when mailroom is on, or returns timeout
// synchronously when mailroom is off).
async function makeHarness(t, { prefix = 'queued-long-', friendsList = [B], reporting = friendsList } = {}) {
  const ctx = setup(t, { prefix });
  const { store, lease } = ctx;
  const time = { now: NOW };
  const clock = () => time.now;

  for (const who of friendsList) {
    keepCard(store, who, { now: NOW - 2 * DAY, takes: 'long,jobs', version: '0.7.0' });
    befriendOn(store, A, who, { card: false, now: NOW - DAY });
  }
  assert.equal(setChat(store, { chat: 'chat-kq', bot: 'kq', now: NOW - DAY }).status, 'set');
  clearOutbox(store);

  // Establish prior read reports so the reporting friends start 30-minute
  // unread timers on real publishes, then refresh their card at NOW - HOUR so
  // their live version is 0.7.0.
  for (const who of reporting) {
    const { results } = await receiveBatch({
      lease,
      pubsub: fakePubSub(),
      subscription: SUBSCRIPTION,
      identity: A,
      batch: [readOf(hex(freshId()), { from: who, created: NOW - 2 * HOUR }).pulled],
      now: NOW - 2 * HOUR,
      certs,
    });
    assert.equal(results[0].result, 'applied', `set-up: prior read of ${ADDRESS.get(who)} applied (${results[0].reason})`);
  }

  for (const who of friendsList) {
    keepCard(store, who, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });
  }

  const state = { mailroom: true, failPublish: null };
  const published = [];
  const errors = [];

  const pubsub = {
    async publish(_topic, messages, opts) {
      opts?.guard?.();
      published.push(...messages);
      if (state.failPublish) throw state.failPublish();
      return messages.map((_, i) => `p-${published.length - messages.length + i + 1}`);
    },
  };

  const handler = createPublisher({ lease, identity: A, pubsub, account: ACCOUNT_A, clock, version: '0.7.0' });
  let drains = Promise.resolve();
  const drain = () => {
    drains = drains.then(() => runOutbox(lease, handler));
    return drains;
  };
  const kick = () => {
    if (state.mailroom) drain().catch((error) => errors.push(error));
  };
  const wait = async (requestId) => {
    await drains;
    const row = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(requestId);
    if (row?.status === 'done') return { status: 'done', result: JSON.parse(row.result ?? 'null') };
    return { status: 'timeout' };
  };

  const tools = createTools({
    store,
    identity: A,
    address: ADDRESS.get(A),
    account: ACCOUNT_A,
    clock,
    kick,
    wait,
  });

  const send = async (args, { status = 'published', via = tools } = {}) => {
    const out = await via.send(args, { chat: 'chat-kq' });
    assert.deepEqual(errors, [], 'no unexpected drain errors');
    assert.equal(out.status, status, out.text);
    return out;
  };

  const queueNotice = async ({ to = `${ADDRESS.get(B)}/kq-b`, body = longBody(), ...rest } = {}) => {
    state.mailroom = false;
    const out = await send({ to, body, ...rest }, { status: 'unknown' });
    state.mailroom = true;
    assert.equal(notices(store).at(-1).status, 'pending', 'set-up: notice waits in outbox');
    return out.messageId;
  };

  const tryNotice = async (fail, expectedStatus, { to = `${ADDRESS.get(B)}/kq-b`, body = longBody(), ...rest } = {}) => {
    const before = published.length;
    state.failPublish = fail;
    const out = await send({ to, body, ...rest }, { status: expectedStatus });
    state.failPublish = null;
    assert.equal(published.length, before + 1, 'set-up: notice was tried once');
    return out.messageId;
  };

  return { ...ctx, time, clock, state, published, errors, drain, tools, send, queueNotice, tryNotice };
}

// Deterministic robot mailroom for mid-flight checks during ID-token lookup,
// access-token lookup, and right at the publish commit lock.
function makeRobotMailroom(h, { whileIdToken, whileAccessToken, atLock } = {}) {
  const sent = [];
  const ran = [];
  let armed = false;
  let lockHappened = false;

  if (atLock) {
    const { commit } = h.lease;
    h.lease.commit = function (fn) {
      if (armed) {
        armed = false;
        lockHappened = true;
        atLock();
      }
      return commit.call(this, fn);
    };
  }

  const handler = createPublisher({
    lease: h.lease,
    identity: A,
    account: 'owner@example.com',
    robot: ACCOUNT_A,
    clock: h.clock,
    version: '0.7.0',
    tokens: {
      async idToken() {
        if (whileIdToken) {
          ran.push('id-token');
          whileIdToken();
        }
        return ID_TOKEN;
      },
    },
    pubsub: {
      async publish(_topic, messages, opts) {
        if (whileAccessToken) {
          ran.push('access-token');
          whileAccessToken();
        }
        if (atLock && !lockHappened) armed = true;
        opts?.guard?.();
        sent.push(...messages);
        return messages.map((_, i) => `r-${sent.length - messages.length + i + 1}`);
      },
    },
  });

  let drains = Promise.resolve();
  const drain = () => {
    drains = drains.then(() => runOutbox(h.lease, handler));
    return drains;
  };
  const tools = createTools({
    store: h.store,
    identity: A,
    address: ADDRESS.get(A),
    account: ACCOUNT_A,
    clock: h.clock,
    kick: () => { drain().catch((error) => h.errors.push(error)); },
    wait: async (requestId) => {
      await drains;
      const row = h.store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(requestId);
      if (row?.status === 'done') return { status: 'done', result: JSON.parse(row.result ?? 'null') };
      return { status: 'timeout' };
    },
  });

  return {
    tools,
    drain,
    sent,
    ran,
    get lockHappened() { return lockHappened; },
  };
}

// ------------------------------------------------------------ queued >500 chars drained after downgrade

for (const { label, takes, version, rxLine, fyi, toSuffix } of [
  { label: 'takes null, version null (normal)', takes: null, version: null, rxLine: RX_NONE, fyi: false, toSuffix: '/kq-b' },
  { label: 'takes jobs, version 0.6.1 (5-part address)', takes: 'jobs', version: '0.6.1', rxLine: rxLive('0.6.1'), fyi: false, toSuffix: '/kq-b/review' },
  { label: 'takes jobs,longer, version 0.6.2 (fyi)', takes: 'jobs,longer', version: '0.6.2', rxLine: rxLive('0.6.2'), fyi: true, toSuffix: '/kq-b/review' },
]) {
  test(`queued >500-char text drained after friend downgrades (${label}): not published, no attempt or timer, audit log explains why, retry refuses`, T, async (t) => {
    const h = await makeHarness(t, { prefix: 'queued-long-drain-' });
    const id = await h.queueNotice({ to: `${ADDRESS.get(B)}${toSuffix}`, body: longBody(), fyi });

    // Friend announces an older card that does not include `long`.
    keepCard(h.store, B, { now: NOW + MINUTE, takes, version });
    h.time.now = NOW + 2 * MINUTE;

    await h.drain();

    assert.equal(h.published.length, 0, 'nothing published to Google');
    assert.equal(attemptsOf(h.store, id), 0, 'no publish attempt counted');
    assert.equal(sentRow(h.store, id)?.due ?? null, null, 'no 30-minute unread report timer started');

    const [row] = notices(h.store);
    assert.equal(row.status, 'done', 'outbox row completes cleanly');
    assert.deepEqual(
      [row.result.status, row.result.reason, row.result.messageId],
      ['not-sent', tooLongReason(ADDRESS.get(B)), id],
    );

    const lines = outLines(h.store, id);
    assert.equal(lines.length, 1, 'sender audit log records one line');
    assert.equal(lines[0].kind, 'notice');
    assert.equal(lines[0].to, idText(B.id));
    assert.equal(lines[0].result, `not sent: ${tooLongReason(ADDRESS.get(B))}`);
    assertNoLeak(lines[0].result);

    // Retrying while still downgraded still refuses without publishing.
    const retried = await h.send({ retry: id }, { status: 'not-sent' });
    assert.equal(retried.messageId, id);
    assert.equal(retried.text, notSent(tooLongReason(ADDRESS.get(B)), id, rxLine));
    assertNoLeak(retried.text);
    assert.equal(h.published.length, 0);
    assert.equal(attemptsOf(h.store, id), 0);

    // Positive contrast: a 500-char notice to the same downgraded friend publishes
    // and starts the 30-minute unread report timer when not fyi.
    const shortOut = await h.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 's'.repeat(500), fyi });
    assert.equal(h.published.length, 1);
    if (!fyi) {
      assert.ok(sentRow(h.store, shortOut.messageId)?.due != null, 'contrast: published non-fyi notice starts unread timer');
    }
  });
}

test('queued >500-char text met directly by send({ retry }) while still pending after downgrade: not published, returns not-sent with live receiver version and id', T, async (t) => {
  const h = await makeHarness(t, { prefix: 'queued-long-pending-retry-' });
  const id = await h.queueNotice({ body: longBody() });

  keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
  h.time.now = NOW + 2 * MINUTE;

  const out = await h.send({ retry: id }, { status: 'not-sent' });
  assert.equal(out.messageId, id);
  assert.equal(out.text, notSent(tooLongReason(ADDRESS.get(B)), id, RX_NONE));
  assertNoLeak(out.text);
  assert.equal(h.published.length, 0);
  assert.equal(attemptsOf(h.store, id), 0);
  assert.equal(sentRow(h.store, id)?.due ?? null, null);

  const lines = outLines(h.store, id);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].result, `not sent: ${tooLongReason(ADDRESS.get(B))}`);
  assertNoLeak(lines[0].result);
});

// ------------------------------------------------------------ retry after HTTP 403 (definite refusal)

test('retry after definite refusal (HTTP 403) when friend downgrades: not published, no new attempt, audit log records reason, answer is not-sent with live receiver version and id', T, async (t) => {
  const h = await makeHarness(t, { prefix: 'queued-long-retry-403-' });
  const id = await h.tryNotice(HTTP_403, 'not-sent', { body: longBody() });
  const attemptsBefore = attemptsOf(h.store, id);
  const linesBefore = outLines(h.store, id).length;

  keepCard(h.store, B, { now: NOW + MINUTE, takes: 'jobs', version: '0.6.1' });
  h.time.now = NOW + 2 * MINUTE;

  const retried = await h.send({ retry: id }, { status: 'not-sent' });
  assert.equal(retried.messageId, id);
  assert.equal(retried.text, notSent(tooLongReason(ADDRESS.get(B)), id, rxLive('0.6.1')));
  assertNoLeak(retried.text);

  assert.equal(h.published.length, 1, 'no second publish to Google');
  assert.equal(attemptsOf(h.store, id), attemptsBefore, 'no new publish attempt counted');
  assert.equal(sentRow(h.store, id)?.due ?? null, null, 'no unread report timer started');

  const lines = outLines(h.store, id);
  assert.equal(lines.length, linesBefore + 1, 'new audit log line recorded for the refused retry');
  assert.equal(lines.at(-1).kind, 'notice');
  assert.equal(lines.at(-1).to, idText(B.id));
  assert.equal(lines.at(-1).result, `not sent: ${tooLongReason(ADDRESS.get(B))}`);
  assertNoLeak(lines.at(-1).result);
});

// ------------------------------------------------------------ retry after HTTP 503 (outcome unknown)

for (const { label, takes, version, rxLine } of [
  { label: 'takes null, version null', takes: null, version: null, rxLine: RX_NONE },
  { label: 'takes jobs, version 0.6.1', takes: 'jobs', version: '0.6.1', rxLine: rxLive('0.6.1') },
]) {
  test(`retry after outcome unknown (HTTP 503) when friend downgrades (${label}): not published, keeps status unknown, audit log and answer give both earlier-attempt and too-long reasons`, T, async (t) => {
    const h = await makeHarness(t, { prefix: 'queued-long-retry-503-' });
    const id = await h.tryNotice(HTTP_503, 'unknown', { body: longBody() });
    const attemptsBefore = attemptsOf(h.store, id);
    const linesBefore = outLines(h.store, id).length;
    assert.equal(attemptsBefore, 1, 'set-up: first attempt counted');

    keepCard(h.store, B, { now: NOW + MINUTE, takes, version });
    h.time.now = NOW + 2 * MINUTE;

    const retried = await h.send({ retry: id }, { status: 'unknown' });
    assert.equal(retried.messageId, id);
    assert.equal(h.published.length, 1, 'must not publish again to Google');
    assert.equal(attemptsOf(h.store, id), attemptsBefore, 'must not count a new publish attempt');

    assert.match(retried.text, /^outcome unknown: /, `answer must stay outcome unknown:\n${retried.text}`);
    assert.ok(retried.text.includes(EARLIER), `answer must mention earlier attempt:\n${retried.text}`);
    assert.ok(retried.text.includes(tooLongReason(ADDRESS.get(B))), `answer must include too-long reason:\n${retried.text}`);
    assert.ok(retried.text.split('\n').includes(rxLine), `answer must include live receiver version "${rxLine}":\n${retried.text}`);
    assert.ok(retried.text.includes(id), `answer must reference message id:\n${retried.text}`);
    assertNoLeak(retried.text);

    const lines = outLines(h.store, id);
    assert.equal(lines.length, linesBefore + 1, 'audit log records a line for the blocked retry');
    const last = lines.at(-1);
    assert.equal(last.kind, 'notice');
    assert.equal(last.to, idText(B.id));
    assert.match(last.result, /^outcome unknown: /, `audit log line must stay outcome unknown: ${last.result}`);
    assert.ok(last.result.includes(EARLIER), `audit log line must mention earlier attempt: ${last.result}`);
    assert.ok(last.result.includes(tooLongReason(ADDRESS.get(B))), `audit log line must include too-long reason: ${last.result}`);
    assertNoLeak(last.result);
  });
}

test('queued retry row after HTTP 503 drained after friend downgrades: not published, row keeps outcome unknown, audit log records both reasons', T, async (t) => {
  const h = await makeHarness(t, { prefix: 'queued-long-503-queued-retry-' });
  const id = await h.tryNotice(HTTP_503, 'unknown', { body: longBody() });
  const linesBefore = outLines(h.store, id).length;

  // Queue a retry row while B still takes long and no mailroom is running.
  h.state.mailroom = false;
  await h.send({ retry: id }, { status: 'unknown' });
  h.state.mailroom = true;
  assert.equal(notices(h.store).length, 2, 'set-up: retry row queued');
  assert.equal(notices(h.store).at(-1).status, 'pending');

  keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
  h.time.now = NOW + 2 * MINUTE;

  await h.drain();

  assert.equal(h.published.length, 1, 'retry row must not publish');
  assert.equal(attemptsOf(h.store, id), 1, 'no second publish attempt counted');

  const retryRow = notices(h.store).at(-1);
  assert.equal(retryRow.status, 'done');
  assert.equal(retryRow.result.status, 'unknown', 'must not downgrade unknown outcome to not-sent');

  const lines = outLines(h.store, id);
  assert.equal(lines.length, linesBefore + 1);
  assert.match(lines.at(-1).result, /^outcome unknown: /);
  assert.ok(lines.at(-1).result.includes(EARLIER));
  assert.ok(lines.at(-1).result.includes(tooLongReason(ADDRESS.get(B))));
  assertNoLeak(lines.at(-1).result);
});

// ------------------------------------------------------------ boundary: 500 vs 501 Unicode code points

for (const [kind, ch] of [['ASCII', 'a'], ['Chinese', '字'], ['4-byte emoji', '😀']]) {
  test(`code-point boundary contrast (${kind}): exactly 500 code points still publish on drain and retry after downgrade`, T, async (t) => {
    const exact500 = ch.repeat(500);
    if (kind === '4-byte emoji') {
      assert.equal(exact500.length, 1000, 'sanity: 500 4-byte emoji have UTF-16 length 1000');
    }

    // 1. Drain path.
    {
      const h = await makeHarness(t, { prefix: 'queued-long-500-drain-' });
      const id500 = await h.queueNotice({ body: exact500 });

      keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
      h.time.now = NOW + 2 * MINUTE;

      await h.drain();

      assert.equal(h.published.length, 1, `500 ${kind} code points must publish on drain`);
      const opened = openPublished(B, h.published[0]);
      assert.equal(hex(opened.id), id500);
      assert.equal(opened.payload.body, exact500);
      assert.equal(notices(h.store)[0].result.status, 'published');
    }

    // 2. Retry path after HTTP 403.
    {
      const h = await makeHarness(t, { prefix: 'queued-long-500-retry-' });
      const id500 = await h.tryNotice(HTTP_403, 'not-sent', { body: exact500 });

      keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
      h.time.now = NOW + 2 * MINUTE;

      const retried = await h.send({ retry: id500 }, { status: 'published' });
      assert.equal(retried.messageId, id500);
      assert.equal(h.published.length, 2, `500 ${kind} code points must publish on retry`);
      assert.equal(openPublished(B, h.published[1]).payload.body, exact500);
    }
  });

  test(`code-point boundary refusal (${kind}): 501 code points are refused on drain and retry after downgrade`, T, async (t) => {
    const over501 = ch.repeat(501);

    // 1. Drain path.
    {
      const h = await makeHarness(t, { prefix: 'queued-long-501-drain-' });
      const id501 = await h.queueNotice({ body: over501 });

      keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
      h.time.now = NOW + 2 * MINUTE;

      await h.drain();

      assert.equal(h.published.length, 0, `501 ${kind} code points must not publish on drain`);
      const [row] = notices(h.store);
      assert.deepEqual([row.status, row.result.status, row.result.reason], ['done', 'not-sent', tooLongReason(ADDRESS.get(B))]);
      assert.equal(attemptsOf(h.store, id501), 0);
      assert.equal(sentRow(h.store, id501)?.due ?? null, null);
      assert.equal(outLines(h.store, id501).at(-1).result, `not sent: ${tooLongReason(ADDRESS.get(B))}`);
    }

    // 2. Retry path after HTTP 403.
    {
      const h = await makeHarness(t, { prefix: 'queued-long-501-retry-' });
      const id501 = await h.tryNotice(HTTP_403, 'not-sent', { body: over501 });
      assert.equal(h.published.length, 1, 'set-up: tried once');

      keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
      h.time.now = NOW + 2 * MINUTE;

      const retry501 = await h.send({ retry: id501 }, { status: 'not-sent' });
      assert.equal(retry501.messageId, id501);
      assert.equal(retry501.text, notSent(tooLongReason(ADDRESS.get(B)), id501, RX_NONE));
      assert.equal(h.published.length, 1, `501 ${kind} code points must not publish on retry`);
    }
  });
}

// ------------------------------------------------------------ display-only heyfleet version invariant

test('display-only heyfleet version never grants long: takes null with version 999.999.999 still refuses queued >500-char text', T, async (t) => {
  const h = await makeHarness(t, { prefix: 'queued-long-ver-high-' });
  const id = await h.queueNotice({ body: longBody() });

  keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: '999.999.999' });
  h.time.now = NOW + 2 * MINUTE;

  await h.drain();
  assert.equal(h.published.length, 0, 'must refuse when takes lacks long even if heyfleet version is 999.999.999');
  const [row] = notices(h.store);
  assert.deepEqual([row.status, row.result.status, row.result.reason], ['done', 'not-sent', tooLongReason(ADDRESS.get(B))]);

  const retried = await h.send({ retry: id }, { status: 'not-sent' });
  assert.equal(retried.text, notSent(tooLongReason(ADDRESS.get(B)), id, rxLive('999.999.999')));
  assert.equal(h.published.length, 0);
});

test('display-only heyfleet version never blocks long: takes long with version null or 0.5.2 still publishes queued >500-char text', T, async (t) => {
  for (const version of [null, '0.5.2']) {
    const h = await makeHarness(t, { prefix: 'queued-long-ver-low-' });
    const body = longBody();
    const id = await h.queueNotice({ body });

    keepCard(h.store, B, { now: NOW + MINUTE, takes: 'long', version });
    h.time.now = NOW + 2 * MINUTE;

    await h.drain();
    assert.equal(h.published.length, 1, `must publish when takes has long even with version ${version}`);
    const opened = openPublished(B, h.published[0]);
    assert.equal(hex(opened.id), id);
    assert.equal(opened.payload.body, body);
  }
});

// ------------------------------------------------------------ re-upgrade before expiry

test('friend announces takes long again before expiry: subsequent send({ retry }) publishes cleanly with the same message id (after both not-sent and unknown downgrade refusals)', T, async (t) => {
  // 1. After queued -> downgraded drain (not-sent) -> upgraded -> retry publishes.
  {
    const h = await makeHarness(t, { prefix: 'queued-long-reupgrade-notsent-' });
    const body = longBody();
    const id = await h.queueNotice({ body });

    keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
    h.time.now = NOW + 2 * MINUTE;
    await h.drain();
    assert.equal(h.published.length, 0);
    assert.equal(notices(h.store)[0].result.status, 'not-sent');

    keepCard(h.store, B, { now: NOW + 3 * MINUTE, takes: 'jobs,long', version: '0.7.1' });
    h.time.now = NOW + 4 * MINUTE;

    const retried = await h.send({ retry: id }, { status: 'published' });
    assert.equal(retried.messageId, id);
    assert.ok(retried.text.split('\n').includes(rxLive('0.7.1')), retried.text);
    assert.ok(retried.text.split('\n').includes(`id: ${id}`), retried.text);
    assert.equal(h.published.length, 1);
    const opened = openPublished(B, h.published[0]);
    assert.equal(hex(opened.id), id);
    assert.equal(opened.payload.body, body);
  }

  // 2. After HTTP 503 (unknown) -> downgraded retry (still unknown, not published) -> upgraded -> retry publishes.
  {
    const h = await makeHarness(t, { prefix: 'queued-long-reupgrade-unknown-' });
    const body = longBody();
    const id = await h.tryNotice(HTTP_503, 'unknown', { body });

    keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
    h.time.now = NOW + 2 * MINUTE;
    await h.send({ retry: id }, { status: 'unknown' });
    assert.equal(h.published.length, 1);

    keepCard(h.store, B, { now: NOW + 3 * MINUTE, takes: 'long', version: '0.7.2' });
    h.time.now = NOW + 4 * MINUTE;

    const retried = await h.send({ retry: id }, { status: 'published' });
    assert.equal(retried.messageId, id);
    assert.ok(retried.text.split('\n').includes(rxLive('0.7.2')), retried.text);
    assert.equal(h.published.length, 2);
    const opened = openPublished(B, h.published[1]);
    assert.equal(hex(opened.id), id);
    assert.equal(opened.payload.body, body);
  }
});

// ------------------------------------------------------------ mid-flight downgrade (ID token, access token, publish commit guard)

for (const [label, hookKey, useOtherConn] of [
  ['while waiting for ID token', 'whileIdToken', false],
  ['while waiting for access token', 'whileAccessToken', false],
  ['right before the publish commit guard (another connection)', 'atLock', true],
]) {
  test(`mid-flight downgrade ${label}: >500-char text is not published and audit log explains why without leaking body or token; contrast publishes`, T, async (t) => {
    // 1. Downgrade to takes: null mid-flight -> refused, nothing published.
    {
      const h = await makeHarness(t, { prefix: 'queued-long-midflight-' });
      const targetStore = useOtherConn ? otherConnection(h.s, h.file) : h.store;
      let downgraded = false;
      const room = makeRobotMailroom(h, {
        [hookKey]: () => {
          if (!downgraded) {
            downgraded = true;
            keepCard(targetStore, B, { now: NOW + MINUTE, takes: null, version: null });
          }
        },
      });

      const out = await h.send({ to: `${ADDRESS.get(B)}/kq-b`, body: longBody() }, { status: 'not-sent', via: room.tools });
      assert.equal(downgraded, true, `set-up: downgrade hook ran (${label})`);
      if (useOtherConn) assert.equal(room.lockHappened, true, 'set-up: ran at publish commit lock');
      assert.equal(out.text, notSent(tooLongReason(ADDRESS.get(B)), out.messageId, RX_NONE));
      assertNoLeak(out.text);
      assert.deepEqual(room.sent, [], 'nothing published to Google');
      assert.equal(attemptsOf(h.store, out.messageId), 0, 'no publish attempt counted');
      assert.equal(sentRow(h.store, out.messageId)?.due ?? null, null, 'no unread timer started');

      const lines = outLines(h.store, out.messageId);
      assert.equal(lines.length, 1, 'audit log records one line');
      assert.equal(lines[0].result, `not sent: ${tooLongReason(ADDRESS.get(B))}`);
      assertNoLeak(lines[0].result);
    }

    // 2. Positive contrast: a 500-code-point text downgraded mid-flight STILL publishes.
    {
      const h = await makeHarness(t, { prefix: 'queued-long-midflight-ok-' });
      const targetStore = useOtherConn ? otherConnection(h.s, h.file) : h.store;
      const body500 = '😀'.repeat(500);
      let downgraded = false;
      const room = makeRobotMailroom(h, {
        [hookKey]: () => {
          if (!downgraded) {
            downgraded = true;
            keepCard(targetStore, B, { now: NOW + MINUTE, takes: null, version: null });
          }
        },
      });

      const out = await h.send({ to: `${ADDRESS.get(B)}/kq-b`, body: body500 }, { status: 'published', via: room.tools });
      assert.equal(downgraded, true, `set-up: downgrade hook ran (${label})`);
      assert.equal(room.sent.length, 1, '500 code points still publish after mid-flight downgrade');
      assert.equal(openPublished(B, room.sent[0]).payload.body, body500);
      assert.equal(attemptsOf(h.store, out.messageId), 1);
    }
  });
}

// ------------------------------------------------------------ does not block subsequent outbox rows

test('a queued >500-char notice to a downgraded friend completes cleanly and does not hold up a short notice to that friend or a long notice to another friend behind it', T, async (t) => {
  const h = await makeHarness(t, { prefix: 'queued-long-no-block-', friendsList: [B, C] });
  const longToB = await h.queueNotice({ to: `${ADDRESS.get(B)}/kq-b`, body: longBody() });
  const shortToB = await h.queueNotice({ to: `${ADDRESS.get(B)}/kq-b`, body: 'short notice to B' });
  const longToCBody = longBody('FOR_C');
  const longToC = await h.queueNotice({ to: `${ADDRESS.get(C)}/ops`, body: longToCBody });

  // Downgrade B only; C still takes long.
  keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
  h.time.now = NOW + 2 * MINUTE;

  await h.drain();

  const rows = notices(h.store);
  assert.deepEqual(
    rows.map((r) => [r.payload.messageId, r.status, r.result.status]),
    [
      [longToB, 'done', 'not-sent'],
      [shortToB, 'done', 'published'],
      [longToC, 'done', 'published'],
    ],
  );
  assert.equal(rows[0].result.reason, tooLongReason(ADDRESS.get(B)));
  assert.equal(h.published.length, 2);
  assert.equal(openPublished(B, h.published[0]).payload.body, 'short notice to B');
  assert.equal(openPublished(C, h.published[1]).payload.body, longToCBody);
});

// ------------------------------------------------------------ newest card matching the friend's code

test('capability check uses the newest stored card matching the friend code, ignoring a newer card with the same id under different keys', T, async (t) => {
  const h = await makeHarness(t, { prefix: 'queued-long-code-match-' });
  const body = longBody();
  const longId = await h.queueNotice({ body });
  const shortId = await h.queueNotice({ body: 'short still goes' });

  // B's own code announces takes: null at NOW + 1m.
  keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
  // A newer card with B's id but different keys (B2) announces takes: long at NOW + 2m.
  keepCard(h.store, B2, { now: NOW + 2 * MINUTE, takes: 'long', version: '0.8.0', account: ACCOUNT_B });
  h.time.now = NOW + 3 * MINUTE;

  await h.drain();
  const rows = notices(h.store);
  assert.deepEqual(
    rows.map((r) => [r.payload.messageId, r.status, r.result.status]),
    [
      [longId, 'done', 'not-sent'],
      [shortId, 'done', 'published'],
    ],
  );
  assert.equal(rows[0].result.reason, tooLongReason(ADDRESS.get(B)), 'unmatched-code card must not grant long capability');
  assert.equal(h.published.length, 1, 'only the short notice should publish');
  assert.equal(openPublished(B, h.published[0]).payload.body, 'short still goes');

  // Contrast: a newer card matching B's pinned code with takes: long allows retry to publish.
  keepCard(h.store, B, { now: NOW + 4 * MINUTE, takes: 'long', version: '0.7.3' });
  h.time.now = NOW + 5 * MINUTE;
  const retried = await h.send({ retry: longId }, { status: 'published' });
  assert.equal(retried.messageId, longId);
  assert.equal(h.published.length, 2);
  assert.equal(openPublished(B, h.published[1]).payload.body, body);
});

// ------------------------------------------------------------ precedence: expiry and removal before downgrade

test('precedence: expiry takes precedence over downgrade on drain and on retry (both never-published and after HTTP 503)', T, async (t) => {
  // 1. Never-published queued notice: downgraded + expired -> expiry reason wins.
  {
    const h = await makeHarness(t, { prefix: 'queued-long-prec-exp-drain-' });
    const id = await h.queueNotice({ body: longBody(), lifetime: SHORT_LIFETIME });
    keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
    h.time.now = SHORT_END;

    await h.drain();
    assert.equal(h.published.length, 0);
    assert.deepEqual(
      [notices(h.store)[0].status, notices(h.store)[0].result.status, notices(h.store)[0].result.reason],
      ['done', 'not-sent', EXPIRED],
    );
    const retried = await h.send({ retry: id }, { status: 'not-sent' });
    assert.equal(retried.text, notSent(EXPIRED, id, RX_NONE));
    assert.equal(h.published.length, 0);
  }

  // 2. After HTTP 503: downgraded + expired -> outcome unknown citing expiry, not too-long.
  {
    const h = await makeHarness(t, { prefix: 'queued-long-prec-exp-503-' });
    const id = await h.tryNotice(HTTP_503, 'unknown', { body: longBody(), lifetime: SHORT_LIFETIME });
    keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
    h.time.now = SHORT_END;

    const retried = await h.send({ retry: id }, { status: 'unknown' });
    assert.equal(retried.text, leftOpen(EXPIRED, id, 'Google answered HTTP 503, which leaves it open', RX_NONE));
    assert.equal(h.published.length, 1);
  }
});

test('precedence: receiver removal (still removed, or removed and re-added with takes null) takes precedence over downgrade on drain and on retry', T, async (t) => {
  for (const readd of [false, true]) {
    const applyRemoval = (h) => {
      keepCard(h.store, B, { now: NOW + MINUTE, takes: null, version: null });
      assert.equal(removeFriend(h.store, { peerId: B.id, now: NOW + 2 * MINUTE }).outcome, 'removed');
      if (readd) {
        keepCard(h.store, B, { now: NOW + 3 * MINUTE, takes: null, version: null });
        befriendOn(h.store, A, B, { card: false, now: NOW + 3 * MINUTE, keepRows: true });
        h.store.db
          .prepare(`UPDATE outbox SET status = 'done', result = '{"status":"set-up"}' WHERE status = 'pending' AND kind <> 'notice'`)
          .run();
      }
      h.time.now = NOW + 4 * MINUTE;
    };

    // 1. Never-published queued notice: downgraded + removed -> removal reason wins.
    {
      const h = await makeHarness(t, { prefix: `queued-long-prec-rem-drain-${readd}-` });
      const id = await h.queueNotice({ body: longBody() });
      applyRemoval(h);

      await h.drain();
      assert.equal(h.published.length, 0);
      assert.deepEqual(
        [notices(h.store)[0].status, notices(h.store)[0].result.status, notices(h.store)[0].result.reason],
        ['done', 'not-sent', REMOVED],
      );
      const retried = await h.send({ retry: id }, { status: 'not-sent' });
      assert.equal(retried.text, notSent(REMOVED, id, rxAtSend('0.7.0')));
      assert.equal(h.published.length, 0);
    }

    // 2. After HTTP 503: downgraded + removed -> outcome unknown citing removal, not too-long.
    {
      const h = await makeHarness(t, { prefix: `queued-long-prec-rem-503-${readd}-` });
      const id = await h.tryNotice(HTTP_503, 'unknown', { body: longBody() });
      applyRemoval(h);

      const retried = await h.send({ retry: id }, { status: 'unknown' });
      assert.equal(retried.text, leftOpen(REMOVED, id, 'Google answered HTTP 503, which leaves it open', rxAtSend('0.7.0')));
      assert.equal(h.published.length, 1);
    }
  }
});
