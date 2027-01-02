// Independent tests that in-flight Pub/Sub pulls end on stop or lease loss
// (core/pubsub.js, core/receive.js, core/directory.js,
// core/mailroom.js, core/tool-server.js).
//
// Written from openspec/specs/message-delivery/spec.md and the public interface.
// All HTTP traffic stays on 127.0.0.1 (port 0). All stores live under
// <repo>/.tmp via scratch().
//
// Time (2027-01-01): no real time decides a result. Every test holds the clock
// (helpers/held-google.js) before it makes a client, a lease or a loop. "At
// once" means with that clock not moved at all, so that a delay of 1 ms fails.
// "No further request" is checked while the clock goes on in small steps. A
// pause is shown by the request that does not come before the pause is over.
// A request count to hold against after a shutdown is read before the call
// that starts it, so that a request begun during the shutdown shows (2027-01-01).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { createPubSub, PubSubError } from '../../core/pubsub.js';
import { runInbox } from '../../core/receive.js';
import { readDirectory, getCard, storeCard, cardKeys } from '../../core/directory.js';
import { startMailroom } from '../../core/mailroom.js';
import { startToolServer, main as coreServerMain } from '../../core/tool-server.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { enqueue } from '../../core/outbox.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { friendCode } from '../../core/friend-code.js';
import { setChat } from '../../core/chats.js';
import { listUnread } from '../../core/notices.js';
import { scratch } from './helpers/procs.js';
import { holdTime, noDeadline, deferred, follow, sendJson, turn } from './helpers/held-google.js';
import {
  A,
  B,
  C,
  T0,
  NOW,
  HOUR,
  ACCOUNT_A,
  ACCOUNT_B,
  SUBSCRIPTION,
  JWK,
  certs,
  notice,
  makeToken,
  setup as setupReceive,
  befriend,
  messageRows,
} from './helpers/messages.js';
import { idText, codeOf, cardOf, befriendOn } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { received } from './helpers/google-http.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';

const PROJECT = 'heyfleet-test';
const OWNER = 'owner@example.com';
const TOPIC = 'messages';
const SUB = 'test-sub';
const INBOX_A = `inbox-${idText(A.id)}`;
const DIR_A = `dir-${idText(A.id)}`;
const ADDRESS_A = 'owner/mac-a/claude-code';
// No test here is about a take-over, so the time for it is far longer than a busy
// machine stands still: a live holder keeps its lease, and only a release frees it.
const FAST = { takeoverMs: 600_000, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const T = { timeout: 25_000 };
// A pause far longer than any step of a test, so that its end is no accident.
const LONG_PAUSE_MS = 18_000;
// How far the clock goes on to see that no request comes late: past the first
// pause after a failed pull (1 s) and past every pause of FAST.
const AFTER_MS = 1_000;
// How long the fake Google of the older-pubsub case holds an empty pull.
const EMPTY_WAIT_MS = 10;

const TOKEN_PREFIX = 'ya29.ISSUE160-TOKEN-SECRET-';
const BODY_SECRET = 'ISSUE160-BODY-SECRET-98765';
const SECRETS = ['ISSUE160-TOKEN-SECRET', BODY_SECRET];

function assertClean(text, what) {
  for (const secret of SECRETS) {
    assert.ok(!String(text).includes(secret), `${what} must not leak ${secret}`);
  }
}

function assertCleanPubSubError(err, code) {
  assert.ok(err instanceof PubSubError, `expected PubSubError, got ${err?.name}: ${err?.message}`);
  assert.equal(err.code, code);
  assertClean(err.message, 'error message');
  assertClean(err.stack, 'error stack');
  assertClean(util.inspect(err, { depth: 10, showHidden: true }), 'inspected error');
  for (let c = err.cause, d = 0; c !== undefined && d < 10; c = c?.cause, d += 1) {
    assertClean(util.inspect(c, { depth: 10, showHidden: true }), 'error cause');
  }
  return err;
}

function fakeTokens() {
  let n = 0;
  return {
    get calls() { return n; },
    async accessToken() {
      n += 1;
      return `${TOKEN_PREFIX}${n}-zz`;
    },
    async idToken() {
      throw new Error('no robot ID token in these tests');
    },
  };
}

const leaseHolder = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;

function captureStderr(t) {
  const chunks = [];
  const orig = process.stderr.write;
  let restored = false;
  process.stderr.write = function (chunk, encoding, cb) {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };
  const restore = () => {
    if (!restored) {
      restored = true;
      process.stderr.write = orig;
    }
  };
  t.after(restore);
  return {
    restore,
    get text() { return chunks.join(''); },
    get lines() { return chunks.join('').split('\n').filter((l) => l.trim().length > 0); },
  };
}

function makeHome(s, name, harness, { person = 'owner', machine = 'mac-a', account = ACCOUNT_A, robot = null } = {}) {
  const home = path.join(s.dir, name);
  const dir = path.join(home, '.heyfleet', harness);
  const identity = loadOrCreateIdentity(dir);
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ v: 1, harness, person, machine, project: PROJECT, account, robot }, null, 2) + '\n',
  );
  const id = idText(identity.id);
  return {
    home,
    dir,
    harness,
    identity,
    id,
    code: friendCode({ id: identity.id, ...cardKeys(identity) }),
    address: `${person}/${machine}/${harness}`,
    account,
  };
}

// The store and the lease of a receive test, both used on the held clock: ctx.h.
const heldReceive = (t, prefix) => setupReceive(t, { prefix, holdClock: () => holdTime(t, NOW) });

const pullCalls = (h) => h.calls.filter((c) => c.op === 'pull');
const openPullCalls = (h) => pullCalls(h).filter((c) => !c.done);
const abortedFlags = (calls) => calls.map((c) => c.signal.aborted);

// ============================================================ 1. core/pubsub.js

describe('1. core/pubsub.js pull({ signal })', () => {
  test('aborts an in-flight HTTP pull waiting on headers at once, rejects PubSubError(ABORTED), leaks no secret, and frees BUSY lock', T, async (t) => {
    const h = holdTime(t, NOW);
    let pullNum = 0;
    const g = await h.google((rec, res, { hold }) => {
      pullNum += 1;
      if (pullNum === 1) return hold(rec, res);
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    pending.catch(() => {});
    await h.until(() => g.openPulls.size === 1, 'first pull to reach server');
    await h.settle();
    assert.equal(h.calls[0].signal.aborted, false);

    ac.abort();
    assert.equal(h.calls[0].signal.aborted, true, 'the abort reaches the request at once');
    const err = await h.rejection(pending, 'pull abort while waiting on headers');

    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(err.status, undefined);
    await h.settle();
    assert.equal(g.requests[0].abortedByClient, true, 'server to observe aborted request');
    assert.equal(g.requests.length, 1, 'no retry attempt after abort');
    await h.advance(AFTER_MS);
    assert.equal(h.calls.length, 1, 'no retry attempt after abort, however late');

    // Per-subscription BUSY lock must be released.
    const next = await h.result(pubsub.pull(SUB), 'follow-up pull after abort');
    assert.deepEqual(next, []);
    assert.equal(g.requests.length, 2);
  });

  test('aborts an in-flight HTTP pull waiting on response body at once, leaks no secret, and frees BUSY lock', T, async (t) => {
    const h = holdTime(t, NOW);
    let pullNum = 0;
    const partialWritten = deferred();
    const g = await h.google((rec, res, { hold }) => {
      pullNum += 1;
      if (pullNum === 1) {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
        res.write(`{"receivedMessages":[{"ackId":"${BODY_SECRET}",`, () => partialWritten.resolve());
        hold(rec, res);
        return;
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    pending.catch(() => {});
    await h.result(partialWritten.promise, 'partial response body to be sent');
    await h.until(() => h.calls[0]?.reading, 'the client to wait on the response body');
    await h.settle();

    ac.abort();
    assert.equal(h.calls[0].signal.aborted, true, 'the abort reaches the request at once');
    const err = await h.rejection(pending, 'pull abort while waiting on response body');

    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(g.requests.length, 1, 'no retry attempt');
    await h.settle();
    assert.equal(g.requests[0].abortedByClient, true, 'server to observe aborted request');
    await h.advance(AFTER_MS);
    assert.equal(h.calls.length, 1, 'no retry attempt, however late');

    const next = await h.result(pubsub.pull(SUB), 'follow-up pull after body abort');
    assert.deepEqual(next, []);
    assert.equal(g.requests.length, 2);
  });

  test('already-aborted signal rejects with PubSubError(ABORTED) without hitting the HTTP server and leaves BUSY lock free', T, async (t) => {
    const h = holdTime(t, NOW);
    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      timeoutSignal: noDeadline,
    });

    const err = await h.rejection(pubsub.pull(SUB, { signal: AbortSignal.abort() }), 'already-aborted pull');
    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(h.calls.length, 0, 'no request was begun');
    assert.equal(g.requests.length, 0, 'HTTP server was never hit');

    // Follow-up pull on the same subscription works.
    assert.deepEqual(await h.result(pubsub.pull(SUB), 'follow-up pull'), []);
    assert.equal(g.requests.length, 1);
  });

  test('guard throwing HEYFLEET_LEASE_LOST still rejects with HEYFLEET_LEASE_LOST even if signal aborts', T, async (t) => {
    const h = holdTime(t, NOW);
    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const lost = Object.assign(new Error('lease lost'), { code: 'HEYFLEET_LEASE_LOST' });
    const err = await h.rejection(
      pubsub.pull(SUB, {
        signal: ac.signal,
        guard: () => {
          ac.abort();
          throw lost;
        },
      }),
      'the pull with a lost lease',
    );
    assert.equal(err, lost);
    assert.equal(g.requests.length, 0);
    // Lock released.
    assert.deepEqual(await h.result(pubsub.pull(SUB), 'follow-up pull'), []);
  });

  test('aborts during a retry backoff pause between attempts at once and makes no further attempt', T, async (t) => {
    const h = holdTime(t, NOW);
    let failFirst = true;
    const g = await h.google((rec, res) => {
      if (failFirst) {
        return sendJson(res, 503, { error: { code: 503, message: BODY_SECRET, status: 'UNAVAILABLE' } });
      }
      sendJson(res, 200, {});
    });
    // Real default sleep. The pause is 1000 * (0.5 + random() / 2) ms, so this
    // random makes the first one LONG_PAUSE_MS.
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 3,
      random: () => (LONG_PAUSE_MS / 1000 - 0.5) * 2,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    const seen = follow(pending);
    await h.until(() => g.requests.length === 1 && g.requests[0].finished, 'first 503 attempt');
    // Through the whole backoff pause but its last millisecond.
    await h.advance(LONG_PAUSE_MS - 100, 100);
    await h.advance(99);
    assert.equal(h.calls.length, 1, 'the backoff pause is as long as the jitter says');
    assert.equal(seen.settled, false, 'the pull is still in the pause');

    ac.abort();
    const err = await h.rejection(pending, 'pull abort during retry backoff pause');

    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(g.requests.length, 1, 'no second attempt was made');

    // Ensure no delayed second attempt fires later, and lock is free.
    await h.advance(AFTER_MS);
    assert.equal(h.calls.length, 1);
    assert.equal(g.requests.length, 1);
    failFirst = false;
    assert.deepEqual(await h.result(pubsub.pull(SUB), 'follow-up pull'), []);
    assert.equal(g.requests.length, 2);
  });

  test('non-AbortSignal signal throws TypeError without hitting the HTTP server or sticking BUSY', T, async (t) => {
    const h = holdTime(t, NOW);
    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      timeoutSignal: noDeadline,
    });

    for (const bad of [null, 'abort', 123, {}, { aborted: false }, new AbortController()]) {
      await h.result(
        assert.rejects(
          async () => pubsub.pull(SUB, { signal: bad }),
          TypeError,
          `expected TypeError for ${util.inspect(bad)}`,
        ),
        `the answer to signal ${util.inspect(bad)}`,
      );
    }
    assert.equal(h.calls.length, 0, 'no request was begun for an invalid signal');
    assert.equal(g.requests.length, 0, 'no HTTP request for invalid signal');
    assert.deepEqual(await h.result(pubsub.pull(SUB, { signal: undefined }), 'pull with no signal'), []);
    assert.equal(g.requests.length, 1);
  });

  test('publish and acknowledge are unaffected by pull abort, and an in-flight publish is never cut', T, async (t) => {
    const h = holdTime(t, NOW);
    const publishArrived = deferred();
    const publishGate = deferred();
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish') {
        rec.held = true;
        publishArrived.resolve(rec);
        publishGate.promise.then(() => sendJson(res, 200, { messageIds: ['pub-1'] }));
        return;
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const pullPromise = pubsub.pull(SUB, { signal: ac.signal });
    const pubPromise = pubsub.publish(TOPIC, [{ data: Buffer.from('hello') }], { signal: ac.signal });
    pullPromise.catch(() => {});
    pubPromise.catch(() => {});

    try {
      await h.until(() => g.openPulls.size === 1, 'pull in flight');
      const pubRec = await h.result(publishArrived.promise, 'publish to reach server');
      await h.settle();
      const pullCall = h.calls.find((c) => c.op === 'pull');
      const publishCall = h.calls.find((c) => c.op === 'publish');

      ac.abort();
      assert.equal(pullCall.signal.aborted, true, 'the abort reaches the pull at once');
      assert.equal(publishCall.signal.aborted, false, 'the abort does not reach the publish');
      const pullErr = await h.rejection(pullPromise, 'pull abort');
      assertCleanPubSubError(pullErr, 'ABORTED');

      // The publish stays open while the clock goes on.
      await h.advance(AFTER_MS);
      assert.equal(pubRec.abortedByClient, false, 'publish HTTP request was NOT cut');
      assert.equal(pubRec.closed, false, 'the publish is still open');
      publishGate.resolve();

      const ids = await h.result(pubPromise, 'publish to complete');
      assert.deepEqual(ids, ['pub-1']);
      await h.settle();
      assert.equal(pubRec.finished, true);
      assert.equal(pubRec.abortedByClient, false);

      // acknowledge still succeeds normally after pull abort.
      assert.equal(await h.result(pubsub.acknowledge(SUB, ['ack-1']), 'acknowledge after the abort'), undefined);
      assert.equal(g.acksFor(SUB).length, 1);
    } finally {
      publishGate.resolve();
      await g.close();
      await h.drain(pullPromise, pubPromise);
    }
  });
});

// ============================================================ 2. core/receive.js & core/directory.js

describe('2. core/receive.js (runInbox) and core/directory.js (readDirectory)', () => {
  test('runInbox ends a held-open HTTP pull at once on abort, resolving cleanly with zero onError and no backoff', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-rx-');
    const { h } = ctx;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const errors = [];
    const loop = runInbox({
      lease: ctx.lease,
      pubsub,
      subscription: SUBSCRIPTION,
      identity: A,
      clock: () => NOW,
      certs,
      signal: ac.signal,
      onError: (e) => errors.push(e),
    });
    loop.catch(() => {});

    try {
      await h.until(() => g.openPulls.size === 1, 'inbox pull held open');
      await h.settle();
      ac.abort();
      assert.equal(h.calls[0].signal.aborted, true, 'the abort reaches the pull at once');
      const out = await h.result(loop, 'runInbox to resolve on abort');

      assert.equal(out.received, 0);
      assert.equal(out.stored, 0);
      assert.deepEqual(errors, [], 'no onError on abort');
      assert.equal(g.requests.length, 1, 'no second pull');
      await h.settle();
      assert.equal(g.requests[0].abortedByClient, true, 'HTTP pull aborted');
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, 1, 'no second pull, and no pause that ends in one');
      assert.deepEqual(errors, []);
    } finally {
      await g.close();
      ctx.lease.release();
      await h.drain(loop);
    }
  });

  test('runInbox ends a long empty-pull gap wait at once when signal aborts (default sleep)', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-rx-gap-');
    const { h } = ctx;
    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const errors = [];
    const loop = runInbox({
      lease: ctx.lease,
      pubsub,
      subscription: SUBSCRIPTION,
      identity: A,
      certs,
      minEmptyGapMs: LONG_PAUSE_MS,
      signal: ac.signal,
      onError: (e) => errors.push(e),
    });
    const seen = follow(loop);

    try {
      await h.until(() => g.requests.length === 1 && g.requests[0].finished, 'first empty pull');
      // Through the whole empty-pull gap but its last millisecond.
      await h.advance(LONG_PAUSE_MS - 100, 100);
      await h.advance(99);
      assert.equal(h.calls.length, 1, 'the gap lasts as long as it was told to');
      assert.equal(seen.settled, false);
      ac.abort();
      await h.result(loop, 'runInbox to end during empty-pull gap');
      assert.deepEqual(errors, []);
      assert.equal(g.requests.length, 1);
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, 1, 'no second pull after the abort');
    } finally {
      await g.close();
      ctx.lease.release();
      await h.drain(loop);
    }
  });

  test('runInbox ends its retry backoff wait at once when signal aborts (default sleep)', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-rx-backoff-');
    const { h } = ctx;
    const g = await h.google((rec, res) =>
      sendJson(res, 500, { error: { code: 500, message: 'down', status: 'INTERNAL' } }),
    );
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 1,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const errors = [];
    const loop = runInbox({
      lease: ctx.lease,
      pubsub,
      subscription: SUBSCRIPTION,
      identity: A,
      certs,
      signal: ac.signal,
      onError: (e) => errors.push(e),
    });
    const seen = follow(loop);

    try {
      // 1st error sleeps 1000 ms; 2nd error enters the longer sleep of 2000 ms.
      await h.until(() => errors.length === 1, 'first pull error');
      await h.settle();
      await h.advance(999);
      assert.equal(h.calls.length, 1, 'the first backoff lasts 1000 ms');
      await h.advance(1);
      assert.equal(errors.length, 2, 'second pull error before the long backoff');
      assert.equal(h.calls.length, 2);
      await h.advance(1999);
      assert.equal(h.calls.length, 2, 'the second backoff lasts 2000 ms');
      assert.equal(seen.settled, false);
      ac.abort();
      await h.result(loop, 'runInbox to end during the long retry backoff');
      assert.equal(errors.length, 2, 'no extra onError after abort');
      assert.equal(g.requests.length, 2, 'no third pull after abort');
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, 2, 'no third pull after abort, however late');
      assert.equal(errors.length, 2);
    } finally {
      await g.close();
      ctx.lease.release();
      await h.drain(loop);
    }
  });

  test('runInbox stores and acknowledges a batch that already came back before signal aborts, and starts no next pull', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-rx-batch-');
    const { h } = ctx;
    befriend(ctx.store, B);
    const m = notice({ n: 1, body: 'arrived before abort' });
    let pulls = 0;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') {
        pulls += 1;
        if (pulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return hold(rec, res);
      }
      sendJson(res, 200, {});
    });
    const real = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const ac = new AbortController();
    const pubsub = {
      ...real,
      async pull(sub, opts) {
        const batch = await real.pull(sub, opts);
        ac.abort(); // signal aborts right after batch came back, before commit/ack
        return batch;
      },
    };
    const errors = [];
    const out = await h.result(
      runInbox({
        lease: ctx.lease,
        pubsub,
        subscription: SUBSCRIPTION,
        identity: A,
        clock: () => NOW,
        certs,
        signal: ac.signal,
        onError: (e) => errors.push(e),
      }),
      'runInbox with in-hand batch',
    );
    await h.advance(AFTER_MS);

    assert.equal(out.received, 1);
    assert.equal(out.stored, 1);
    assert.deepEqual(errors, []);
    assert.equal(messageRows(ctx.store).length, 1);
    assert.equal(messageRows(ctx.store)[0].body, 'arrived before abort');
    assert.equal(g.acksFor(SUBSCRIPTION).length, 1, 'batch acknowledged');
    assert.deepEqual(g.acksFor(SUBSCRIPTION)[0].json.ackIds, ['ack-1']);
    assert.equal(g.pullsFor(SUBSCRIPTION).length, 1, 'no next pull started');
  });

  test('runInbox still reports a real pull failure through onError when signal is NOT aborted', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-rx-err-');
    const { h } = ctx;
    const ac = new AbortController();
    let pulls = 0;
    const g = await h.google((rec, res) => {
      if (rec.op === 'pull') {
        pulls += 1;
        if (pulls === 1) return sendJson(res, 403, { error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' } });
        ac.abort();
        return sendJson(res, 200, {});
      }
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 1,
      timeoutSignal: noDeadline,
    });
    const errors = [];
    let pauses = 0;
    await h.result(
      runInbox({
        lease: ctx.lease,
        pubsub,
        subscription: SUBSCRIPTION,
        identity: A,
        clock: () => NOW,
        // This pause never yields, so a loop that went on failing would hang
        // the file: it is ended here and the checks below fail (2027-01-01).
        sleep: async () => {
          pauses += 1;
          if (pauses > 3) ac.abort();
        },
        certs,
        signal: ac.signal,
        onError: (e) => errors.push(e),
      }),
      'runInbox real failure',
    );
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof PubSubError);
    assert.equal(errors[0].code, 'PERMISSION_DENIED');
  });

  test('runInbox works with a fake/older pubsub whose pull ignores signal', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-rx-old-');
    const { h } = ctx;
    befriend(ctx.store, B);
    const m = notice({ n: 1, body: 'from older pubsub' });
    const ac = new AbortController();
    const acked = [];
    let asked = 0;
    const olderPubsub = {
      async pull(_sub) {
        asked += 1;
        await turn(); // the answer comes a turn of the event loop later
        ac.abort();
        return [m.pulled];
      },
      async acknowledge(_sub, ackIds) {
        acked.push([...ackIds]);
      },
    };
    const errors = [];
    const out = await h.result(
      runInbox({
        lease: ctx.lease,
        pubsub: olderPubsub,
        subscription: SUBSCRIPTION,
        identity: A,
        clock: () => NOW,
        certs,
        signal: ac.signal,
        onError: (e) => errors.push(e),
      }),
      'runInbox with older pubsub',
    );
    await h.advance(AFTER_MS);
    assert.equal(out.stored, 1);
    assert.equal(asked, 1);
    assert.deepEqual(acked, [['ack-1']]);
    assert.deepEqual(errors, []);
    assert.equal(messageRows(ctx.store).length, 1);
  });

  test('readDirectory ends a held-open HTTP pull at once on abort and resolves cleanly with caughtUp: false', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-dir-');
    const { h } = ctx;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const loop = readDirectory({
      lease: ctx.lease,
      pubsub,
      subscription: DIR_A,
      clock: () => NOW,
      signal: ac.signal,
    });
    loop.catch(() => {});

    try {
      await h.until(() => g.openPulls.size === 1, 'directory pull held open');
      await h.settle();
      ac.abort();
      assert.equal(h.calls[0].signal.aborted, true, 'the abort reaches the pull at once');
      const out = await h.result(loop, 'readDirectory to resolve on abort');
      assert.deepEqual(out, { caughtUp: false, received: 0, stored: 0, duplicate: 0, superseded: 0, refused: 0 });
      assert.equal(g.requests.length, 1);
      await h.settle();
      assert.equal(g.requests[0].abortedByClient, true, 'directory HTTP pull aborted');
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, 1, 'no second directory pull');
    } finally {
      await g.close();
      ctx.lease.release();
      await h.drain(loop);
    }
  });

  test('readDirectory ends a long empty-pull gap wait at once when signal aborts (default sleep)', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-dir-gap-');
    const { h } = ctx;
    const g = await h.google((rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      timeoutSignal: noDeadline,
    });

    const ac = new AbortController();
    const loop = readDirectory({
      lease: ctx.lease,
      pubsub,
      subscription: DIR_A,
      minEmptyGapMs: LONG_PAUSE_MS,
      signal: ac.signal,
    });
    const seen = follow(loop);

    try {
      await h.until(() => g.requests.length === 1 && g.requests[0].finished, 'first empty directory pull');
      // Through the whole gap but its last millisecond.
      await h.advance(LONG_PAUSE_MS - 100, 100);
      await h.advance(99);
      assert.equal(h.calls.length, 1, 'the gap lasts as long as it was told to');
      assert.equal(seen.settled, false);
      ac.abort();
      const out = await h.result(loop, 'readDirectory to end during empty-pull gap');
      assert.equal(out.caughtUp, false);
      assert.equal(g.requests.length, 1);
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, 1, 'no second directory pull after the abort');
    } finally {
      await g.close();
      ctx.lease.release();
      await h.drain(loop);
    }
  });

  test('readDirectory stores and acknowledges a batch that already came back before signal aborts, and starts no next pull', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-dir-batch-');
    const { h } = ctx;
    const cCard = cardOf(C);
    let pulls = 0;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') {
        pulls += 1;
        if (pulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, { data: cCard.data, attributes: cCard.attributes })] });
        return hold(rec, res);
      }
      sendJson(res, 200, {});
    });
    const real = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const ac = new AbortController();
    const pubsub = {
      ...real,
      async pull(sub, opts) {
        const batch = await real.pull(sub, opts);
        ac.abort();
        return batch;
      },
    };

    const out = await h.result(
      readDirectory({
        lease: ctx.lease,
        pubsub,
        subscription: DIR_A,
        clock: () => NOW,
        signal: ac.signal,
      }),
      'readDirectory with in-hand batch',
    );
    await h.advance(AFTER_MS);
    assert.deepEqual(out, { caughtUp: false, received: 1, stored: 1, duplicate: 0, superseded: 0, refused: 0 });
    assert.equal(getCard(ctx.store, { id: C.id })?.code, codeOf(C));
    assert.equal(g.acksFor(DIR_A).length, 1);
    assert.deepEqual(g.acksFor(DIR_A)[0].json.ackIds, ['ack-1']);
    assert.equal(g.pullsFor(DIR_A).length, 1, 'no next pull started');
  });

  test('readDirectory still propagates a real pull failure when signal is NOT aborted', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-dir-err-');
    const { h } = ctx;
    const g = await h.google((rec, res) =>
      sendJson(res, 403, { error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' } }),
    );
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 1,
      timeoutSignal: noDeadline,
    });
    const ac = new AbortController();
    const err = await h.rejection(
      readDirectory({
        lease: ctx.lease,
        pubsub,
        subscription: DIR_A,
        clock: () => NOW,
        signal: ac.signal,
      }),
      'the directory read that Google refuses',
    );
    assert.ok(err instanceof PubSubError);
    assert.equal(err.code, 'PERMISSION_DENIED');
  });

  test('readDirectory works with a fake/older pubsub whose pull ignores signal', T, async (t) => {
    const ctx = heldReceive(t, 'issue160-dir-old-');
    const { h } = ctx;
    const cCard = cardOf(C);
    const ac = new AbortController();
    const acked = [];
    let asked = 0;
    const olderPubsub = {
      async pull(_sub) {
        asked += 1;
        await turn(); // the answer comes a turn of the event loop later
        ac.abort();
        return [{ ackId: 'ack-old-1', messageId: 'm-1', data: cCard.data, attributes: cCard.attributes }];
      },
      async acknowledge(_sub, ackIds) {
        acked.push([...ackIds]);
      },
    };
    const out = await h.result(
      readDirectory({
        lease: ctx.lease,
        pubsub: olderPubsub,
        subscription: DIR_A,
        clock: () => NOW,
        signal: ac.signal,
      }),
      'readDirectory with older pubsub',
    );
    await h.advance(AFTER_MS);
    assert.equal(out.caughtUp, false);
    assert.equal(out.stored, 1);
    assert.equal(asked, 1);
    assert.deepEqual(acked, [['ack-old-1']]);
    assert.equal(getCard(ctx.store, { id: C.id })?.code, codeOf(C));
  });
});

// ============================================================ 3. core/mailroom.js

describe('3. core/mailroom.js (startMailroom)', () => {
  function startRealRoom(s, file, pubsub, extra = {}) {
    const roomStore = openStore(file);
    s.onCleanup(() => roomStore.close());
    const errors = [];
    const states = [];
    const m = startMailroom({
      store: roomStore,
      identity: A,
      project: PROJECT,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      pubsub,
      tokens: fakeTokens(),
      inboxSubscription: INBOX_A,
      directorySubscription: DIR_A,
      certs,
      clock: () => NOW,
      holder: 'room-160',
      ...FAST,
      onError: (e) => errors.push(e),
      onState: (st) => states.push(st),
      ...extra,
    });
    return { m, store: roomStore, errors, states };
  }

  test('stop() with both inbox and directory HTTP pulls held open (18 s) finishes at once, releases lease, sets stopped, calls onError zero times', T, async (t) => {
    const s = scratch(t, 'issue160-room-stop-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());

    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await h.until(() => room.m.state === 'active', 'mailroom active');
      await h.until(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        'both inbox and directory HTTP pulls held open',
      );
      await h.runDue(); // the card goes out
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);
      const pulls = openPullCalls(h);

      const atStop = h.calls.length;
      const stopping = room.m.stop();
      assert.deepEqual(abortedFlags(pulls), [true, true], 'stop() reaches both pulls at once');
      await h.result(stopping, 'mailroom.stop() with both pulls held open');

      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null, 'lease released');
      const nextLease = new Lease(check, { holder: 'successor' }); // default 45 s takeover
      assert.equal(nextLease.tryAcquire(), true, 'fresh lease acquires immediately');
      nextLease.release();
      await h.settle();
      assert.equal(inboxReq.abortedByClient && dirReq.abortedByClient, true, 'both held HTTP pulls aborted on server');
      assert.deepEqual(room.errors, [], 'zero onError calls');
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, atStop, 'no request after stop()');
      assert.deepEqual(room.errors, []);
    } finally {
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('stop() during a retry pause between pull attempts finishes at once with no extra onError', T, async (t) => {
    const s = scratch(t, 'issue160-room-retry-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());

    const g = await h.google((rec, res) => {
      if (rec.op === 'pull') return sendJson(res, 503, { error: { code: 503, message: 'busy', status: 'UNAVAILABLE' } });
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    // Real default sleep, and a random that makes the pause after the first
    // attempt LONG_PAUSE_MS.
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 4,
      random: () => (LONG_PAUSE_MS / 1000 - 0.5) * 2,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await h.until(() => room.m.state === 'active', 'mailroom active');
      // Wait for attempt 1 on both loops so both sit inside the long retry pause.
      await h.until(
        () => g.pullsFor(INBOX_A).length >= 1 && g.pullsFor(DIR_A).length >= 1,
        'both loops to enter the long retry pause after the 503',
      );
      await h.runDue(); // the card goes out
      // Through the whole retry pause but its last millisecond.
      await h.advance(LONG_PAUSE_MS - 100, 100);
      await h.advance(99);
      assert.equal(pullCalls(h).length, 2, 'both loops are still in their first retry pause');

      const pullsBeforeStop = g.requests.filter((r) => r.op === 'pull').length;
      await h.result(room.m.stop(), 'mailroom.stop() during the long retry pause');

      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null, 'lease released');
      assert.deepEqual(room.errors, [], 'no onError during/after stop in retry pause');
      await h.advance(AFTER_MS);
      assert.equal(pullCalls(h).length, 2, 'no further request for a pull after stop');
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, pullsBeforeStop, 'no further pull after stop');
      assert.deepEqual(room.errors, []);
    } finally {
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('lost lease with both inbox and directory HTTP pulls held open ends both pulls at once, transitions to standby at once, and calls onError zero times', T, async (t) => {
    const s = scratch(t, 'issue160-room-lost-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const other = openStore(file);
    s.onCleanup(() => other.close());

    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub);
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    s.onCleanup(() => intruder.release());

    try {
      await h.until(() => room.m.state === 'active', 'mailroom active');
      await h.until(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        'both inbox and directory HTTP pulls held open',
      );
      await h.runDue(); // the card goes out
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);
      const pulls = openPullCalls(h);

      // Take over the lease from another SQLite connection, once the holder's
      // heartbeat is a millisecond old.
      await h.advance(1);
      assert.equal(intruder.tryAcquire(), true, 'intruder to take lease');

      // The holder finds this out at its next renewal, and ends the pulls then.
      await h.within(FAST.renewMs, () => !room.m.lease.held, 'the mailroom to find its lease gone');
      assert.deepEqual(abortedFlags(pulls), [true, true], 'both pulls are ended as the lease is found gone');
      assert.equal(room.m.state, 'standby', 'standby transition');
      assert.equal(inboxReq.abortedByClient && dirReq.abortedByClient, true, 'both HTTP pulls aborted');
      assert.deepEqual(room.errors, [], 'zero onError calls on lease loss');

      const pullsAtStandby = g.requests.filter((r) => r.op === 'pull').length;
      await h.advance(AFTER_MS);
      assert.equal(pullCalls(h).length, 2, 'no request for a pull while in standby');
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, pullsAtStandby, 'no pull while in standby');
      assert.deepEqual(room.errors, []);
    } finally {
      intruder.release();
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('a message that arrived before stop() stays stored and acknowledged while subsequent held-open inbox and directory pulls abort at once', T, async (t) => {
    const s = scratch(t, 'issue160-room-arrived-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    befriendOn(check, A, B);
    setChat(check, { chat: 'chat-kq', bot: 'kq', now: NOW });

    const m = notice({ n: 1, body: 'delivered before stop' });
    let inboxPulls = 0;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull' && rec.sub === INBOX_A) {
        inboxPulls += 1;
        if (inboxPulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return hold(rec, res);
      }
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await h.until(
        () => listUnread(check, { chat: 'chat-kq', now: NOW }).length === 1 && g.acksFor(INBOX_A).length === 1,
        'first message to be stored and acknowledged',
      );
      await h.until(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        'subsequent inbox and directory pulls held open',
      );
      await h.runDue(); // the card goes out
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);
      const pulls = openPullCalls(h);

      const atStop = h.calls.length;
      const stopping = room.m.stop();
      assert.deepEqual(abortedFlags(pulls), [true, true], 'stop() reaches both pulls at once');
      await h.result(stopping, 'stop() after message stored and acked');
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, []);

      await h.settle();
      assert.equal(inboxReq.abortedByClient && dirReq.abortedByClient, true, 'subsequent held pulls aborted on server');
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, atStop, 'no request after stop()');
      const unread = listUnread(check, { chat: 'chat-kq', now: NOW });
      assert.equal(unread.length, 1, 'message remains stored');
      assert.equal(unread[0].body, 'delivered before stop');
      assert.equal(g.acksFor(INBOX_A).length, 1, 'message acknowledged');
      assert.deepEqual(g.acksFor(INBOX_A)[0].json.ackIds, ['ack-1']);
    } finally {
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('stop() mid-verification releases the lease immediately, commits and acks nothing after lease release, aborts held directory pull at once, and reports zero errors', T, async (t) => {
    const s = scratch(t, 'issue160-room-midverify-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    befriendOn(check, A, B);
    setChat(check, { chat: 'chat-kq', bot: 'kq', now: NOW });

    const m = notice({
      n: 1,
      body: 'mid-verification at stop',
      token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: T0, expMs: T0 + HOUR }),
    });
    const inCerts = deferred();
    const releaseCerts = deferred();
    let inboxPulls = 0;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull' && rec.sub === INBOX_A) {
        inboxPulls += 1;
        if (inboxPulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return hold(rec, res);
      }
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub, {
      certs: async () => {
        inCerts.resolve();
        await releaseCerts.promise;
        return { keys: [JWK] };
      },
    });

    try {
      await h.result(inCerts.promise, 'inbox message to arrive and enter verification');
      await h.until(() => g.openPullFor(DIR_A), 'directory pull held open');
      await h.runDue(); // the card goes out
      const dirReq = g.openPullFor(DIR_A);
      const pulls = openPullCalls(h);

      const stopping = room.m.stop();
      // Lease is released immediately so another mailroom can take over.
      assert.equal(leaseHolder(check), null, 'lease released immediately on stop()');
      assert.deepEqual(abortedFlags(pulls), [true], 'stop() reaches the held pull at once');
      releaseCerts.resolve();

      await h.result(stopping, 'stop() to finish without committing after lease release');
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, [], 'zero onError calls');
      await h.settle();
      assert.equal(dirReq.abortedByClient, true, 'held directory pull aborted');
      await h.advance(AFTER_MS);

      // Because the lease was released before commit, nothing is committed or acked (Google redelivers).
      assert.equal(listUnread(check, { chat: 'chat-kq', now: NOW }).length, 0, 'not committed after lease release');
      assert.equal(g.acksFor(INBOX_A).length, 0, 'left unacknowledged for Google redelivery');
      assert.equal(g.pullsFor(INBOX_A).length, 1, 'no second inbox pull started');
    } finally {
      releaseCerts.resolve();
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('a publish under way in the outbox loop is NOT cut when stop() runs while both pulls end at once', T, async (t) => {
    const s = scratch(t, 'issue160-room-pub-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    storeCard(check, cardOf(C).card);

    const pubStarted = deferred();
    const pubGate = deferred();
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish' && rec.topic === 'messages') {
        rec.held = true;
        pubStarted.resolve(rec);
        pubGate.promise.then(() => sendJson(res, 200, { messageIds: ['hello-1'] }));
        return;
      }
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await h.until(() => room.m.state === 'active', 'mailroom active');
      await h.until(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        'both pulls held open',
      );
      await h.runDue(); // the card goes out
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);
      const pulls = openPullCalls(h);

      // Enqueue an add so the outbox loop publishes a hello to topics/messages.
      enqueue(check, { kind: 'add', payload: { code: codeOf(C) } });
      room.m.kick();
      const pubReq = await h.result(pubStarted.promise, 'outbox publish to reach HTTP server');
      await h.settle();
      const pubCall = h.calls.find((c) => c.op === 'publish' && c.topic === 'messages');

      const atStop = h.calls.length;
      const stopping = room.m.stop();
      assert.deepEqual(abortedFlags(pulls), [true, true], 'stop() reaches both pulls at once');
      assert.equal(pubCall.signal.aborted, false, 'stop() does not reach the publish');

      // Both pulls end at once while the publish stays open and uncut.
      await h.settle();
      assert.equal(inboxReq.abortedByClient && dirReq.abortedByClient, true, 'both pulls aborted while publish continues');
      await h.advance(AFTER_MS);
      assert.equal(pubReq.abortedByClient, false, 'in-flight HTTP publish must NOT be cut by stop()');
      assert.equal(pubReq.closed, false, 'the publish is still open');

      pubGate.resolve();
      await h.result(stopping, 'stop() to finish once publish completes');
      await h.settle();
      assert.equal(pubReq.finished, true, 'HTTP publish finished normally on the server');
      assert.equal(pubReq.abortedByClient, false);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, []);
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, atStop, 'no request after stop()');
    } finally {
      pubGate.resolve();
      await g.close();
      await h.drain(room.m.stop());
    }
  });

  test('works with a fake/older pubsub whose pull ignores signal', T, async (t) => {
    const s = scratch(t, 'issue160-room-old-');
    const h = holdTime(t, NOW);
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());

    const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
    google.addSubscription(INBOX_A);
    google.addSubscription(DIR_A);
    const base = google.client('old');
    const olderPubsub = {
      publish: (topic, msgs, opts) => base.publish(topic, msgs, opts),
      acknowledge: (sub, ackIds, opts) => base.acknowledge(sub, ackIds, opts),
      pull: (sub) => base.pull(sub), // ignores second argument / signal
    };
    const room = startRealRoom(s, file, olderPubsub);

    try {
      await h.until(() => room.m.state === 'active', 'mailroom active');
      await h.until(
        () => base.calls.some((c) => c.op === 'pull' && c.sub === INBOX_A) && base.calls.some((c) => c.op === 'pull' && c.sub === DIR_A),
        'older pubsub pulls',
      );
      // Its pull ignores the signal, so stop() waits for the pulls in flight:
      // the fake Google answers an empty one after EMPTY_WAIT_MS, and no later
      // pause of the mailroom may add to that.
      const atStop = base.calls.length;
      const stopped = follow(room.m.stop());
      await h.within(EMPTY_WAIT_MS, () => stopped.settled, 'stop() with older pubsub');
      assert.equal(stopped.ok, true);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, []);
      await h.advance(AFTER_MS);
      assert.equal(base.calls.length, atStop, 'no call after stop()');
    } finally {
      await h.drain(room.m.stop());
    }
  });
});

// ============================================================ 4. core/tool-server.js

describe('4. core/tool-server.js (startToolServer and main) stop with held HTTP pulls', () => {
  test('startToolServer: ending stdin with both inbox and directory HTTP pulls held open finishes at once, releases lease, logs zero pull-abort errors', T, async (t) => {
    const s = scratch(t, 'issue160-ts-start-');
    const h = holdTime(t, NOW);
    const me = makeHome(s, 'home', 'claude-code');
    const inboxSub = `inbox-${me.id}`;
    const dirSub = `dir-${me.id}`;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: me.account,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
      timeoutSignal: noDeadline,
    });
    const errCap = captureStderr(t);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: null });
    const server = await startToolServer({
      harness: 'claude-code',
      home: me.home,
      input,
      output,
      pubsub,
      tokens: fakeTokens(),
      certs,
      mailroom: FAST,
    });
    const check = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => check.close());

    try {
      await h.external(client.initialize(), 'initialize');
      await h.until(
        () => leaseHolder(check) !== null && g.openPullFor(inboxSub) && g.openPullFor(dirSub),
        'tool-server lease and both held HTTP pulls',
      );
      await h.runDue(); // the card goes out
      const inboxReq = g.openPullFor(inboxSub);
      const dirReq = g.openPullFor(dirSub);
      const pulls = openPullCalls(h);

      const atStop = h.calls.length;
      client.end();
      await h.result(server.closed, 'startToolServer.closed on stdin EOF');

      assert.deepEqual(abortedFlags(pulls), [true, true], 'both pulls are ended');
      assert.equal(leaseHolder(check), null, 'lease released');
      await h.settle();
      assert.equal(inboxReq.abortedByClient && dirReq.abortedByClient, true, 'both tool-server HTTP pulls aborted');
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, atStop, 'no request after the server closed');
      assert.deepEqual(errCap.lines, [], `zero errors logged to stderr, got: ${errCap.text}`);
    } finally {
      await g.close();
      client.end();
      await h.drain(server.closed);
    }
  });

  test('core/tool-server.js main(): ending stdin with both inbox and directory HTTP pulls held open finishes at once, releases lease, logs zero pull-abort errors', T, async (t) => {
    const s = scratch(t, 'issue160-ts-main-');
    const h = holdTime(t, NOW);
    const me = makeHome(s, 'home', 'codex');
    const inboxSub = `inbox-${me.id}`;
    const dirSub = `dir-${me.id}`;
    const g = await h.google((rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const errCap = captureStderr(t);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: null });
    const running = coreServerMain(['--harness', 'codex', '--home', me.home], {
      input,
      output,
      makePubSub: ({ project, account, robot }) =>
        createPubSub({
          project,
          account,
          impersonate: robot ?? undefined,
          endpoint: g.endpoint,
          tokens: fakeTokens(),
          pullTimeoutMs: 30_000,
          timeoutSignal: noDeadline,
        }),
      tokens: fakeTokens(),
      certs,
    });
    const check = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => check.close());

    try {
      await h.external(client.initialize(), 'initialize');
      await h.until(
        () => leaseHolder(check) !== null && g.openPullFor(inboxSub) && g.openPullFor(dirSub),
        'core/tool-server main() lease and both held HTTP pulls',
      );
      await h.runDue(); // the card goes out
      const inboxReq = g.openPullFor(inboxSub);
      const dirReq = g.openPullFor(dirSub);
      const pulls = openPullCalls(h);

      const atStop = h.calls.length;
      client.end();
      await h.result(running, 'core/tool-server.js main() on stdin EOF');

      assert.deepEqual(abortedFlags(pulls), [true, true], 'both pulls are ended');
      assert.equal(leaseHolder(check), null, 'lease released');
      await h.settle();
      assert.equal(inboxReq.abortedByClient && dirReq.abortedByClient, true, 'both main() HTTP pulls aborted');
      await h.advance(AFTER_MS);
      assert.equal(h.calls.length, atStop, 'no request after main() ended');
      assert.deepEqual(errCap.lines, [], `zero errors logged to stderr, got: ${errCap.text}`);
    } finally {
      await g.close();
      client.end();
      await h.drain(running);
    }
  });
});
