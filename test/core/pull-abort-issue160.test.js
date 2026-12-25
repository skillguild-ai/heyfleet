// Independent tests that in-flight Pub/Sub pulls end on stop or lease loss
// (core/pubsub.js, core/receive.js, core/directory.js,
// core/mailroom.js, core/tool-server.js).
//
// Written from openspec/specs/message-delivery/spec.md and the public interface.
// All HTTP traffic stays on 127.0.0.1 (port 0). All stores live under
// <repo>/.tmp via scratch(). No real multi-second waits on passing runs.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import util from 'node:util';
import { performance } from 'node:perf_hooks';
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
import { scratch, sleep, waitFor } from './helpers/procs.js';
import { longBackoff } from './helpers/long-backoff.js';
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
// What a stop may take on a busy machine. What a stop must not wait for (a held
// pull, a pause) takes far longer.
const STOP_BUDGET_MS = 5000;
const LONG_PAUSE_MS = 18_000;
const HOLD_PULL_MS = 18_000;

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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function within(promise, ms, what) {
  let timer;
  const raced = Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
  // Prevent unhandled rejection if the underlying promise rejects after timeout.
  Promise.resolve(promise).catch(() => {});
  return raced;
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

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function opOf(url) {
  const m = /:(publish|pull|acknowledge|seek)$/.exec(url.split('?')[0]);
  return m ? m[1] : 'other';
}

function subOf(url) {
  const m = /\/subscriptions\/([^/:?]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

function topicOf(url) {
  const m = /\/topics\/([^/:?]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

// Local Pub/Sub HTTP server on 127.0.0.1:0. Tracks every request, active
// sockets, timers, and whether the client aborted a response before end().
async function createHttpGoogle(t, handler) {
  const requests = [];
  const openPulls = new Set();
  const sockets = new Set();
  const timers = new Set();
  let closed = false;

  const hold = (rec, res, ms = HOLD_PULL_MS) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      sendJson(res, 200, {});
    }, ms);
    timers.add(timer);
    res.once('close', () => {
      clearTimeout(timer);
      timers.delete(timer);
    });
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const op = opOf(req.url);
      const rec = {
        n: requests.length + 1,
        method: req.method,
        url: req.url,
        op,
        sub: subOf(req.url),
        topic: topicOf(req.url),
        headers: req.headers,
        body: bodyText,
        json: bodyText ? JSON.parse(bodyText) : undefined,
        abortedByClient: false,
        finished: false,
        closed: false,
      };
      requests.push(rec);
      if (op === 'pull') openPulls.add(rec);
      res.once('finish', () => { rec.finished = true; });
      res.once('close', () => {
        rec.closed = true;
        if (!res.writableEnded) rec.abortedByClient = true;
        openPulls.delete(rec);
      });
      handler(rec, res, { hold, sendJson });
    });
  });

  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  const close = async () => {
    if (closed) return;
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  t.after(close);

  return {
    endpoint,
    requests,
    openPulls,
    close,
    pullsFor: (sub) => requests.filter((r) => r.op === 'pull' && r.sub === sub),
    openPullFor: (sub) => [...openPulls].find((r) => r.sub === sub) ?? null,
    acksFor: (sub) => requests.filter((r) => r.op === 'acknowledge' && r.sub === sub),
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

// ============================================================ 1. core/pubsub.js

describe('1. core/pubsub.js pull({ signal })', () => {
  test('aborts an in-flight HTTP pull waiting on headers at once, rejects PubSubError(ABORTED), leaks no secret, and frees BUSY lock', T, async (t) => {
    let pullNum = 0;
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      pullNum += 1;
      if (pullNum === 1) return hold(rec, res, HOLD_PULL_MS);
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    await waitFor(() => g.openPulls.size === 1, { timeoutMs: 3000, what: 'first pull to reach server' });

    const started = performance.now();
    ac.abort();
    const err = await within(
      pending.then(() => { assert.fail('expected pull to reject'); }, (e) => e),
      STOP_BUDGET_MS,
      'pull abort while waiting on headers',
    );
    const elapsed = performance.now() - started;

    assert.ok(elapsed < STOP_BUDGET_MS, `aborted pull took ${elapsed.toFixed(1)} ms`);
    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(err.status, undefined);
    await waitFor(() => g.requests[0].abortedByClient, { timeoutMs: 1000, what: 'server to observe aborted request' });
    assert.equal(g.requests.length, 1, 'no retry attempt after abort');

    // Per-subscription BUSY lock must be released.
    const next = await within(pubsub.pull(SUB), 2000, 'follow-up pull after abort');
    assert.deepEqual(next, []);
    assert.equal(g.requests.length, 2);
  });

  test('aborts an in-flight HTTP pull waiting on response body at once, leaks no secret, and frees BUSY lock', T, async (t) => {
    let pullNum = 0;
    const partialWritten = deferred();
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      pullNum += 1;
      if (pullNum === 1) {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
        res.write(`{"receivedMessages":[{"ackId":"${BODY_SECRET}",`, () => partialWritten.resolve());
        hold(rec, res, HOLD_PULL_MS);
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
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    await within(partialWritten.promise, 3000, 'partial response body to be sent');

    const started = performance.now();
    ac.abort();
    const err = await within(
      pending.then(() => { assert.fail('expected pull to reject'); }, (e) => e),
      STOP_BUDGET_MS,
      'pull abort while waiting on response body',
    );
    const elapsed = performance.now() - started;

    assert.ok(elapsed < STOP_BUDGET_MS, `aborted pull took ${elapsed.toFixed(1)} ms`);
    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(g.requests.length, 1, 'no retry attempt');

    const next = await within(pubsub.pull(SUB), 2000, 'follow-up pull after body abort');
    assert.deepEqual(next, []);
    assert.equal(g.requests.length, 2);
  });

  test('already-aborted signal rejects with PubSubError(ABORTED) without hitting the HTTP server and leaves BUSY lock free', T, async (t) => {
    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
    });

    const err = await within(
      pubsub.pull(SUB, { signal: AbortSignal.abort() }).then(() => { assert.fail('expected rejection'); }, (e) => e),
      STOP_BUDGET_MS,
      'already-aborted pull',
    );
    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(g.requests.length, 0, 'HTTP server was never hit');

    // Follow-up pull on the same subscription works.
    assert.deepEqual(await pubsub.pull(SUB), []);
    assert.equal(g.requests.length, 1);
  });

  test('guard throwing HEYFLEET_LEASE_LOST still rejects with HEYFLEET_LEASE_LOST even if signal aborts', T, async (t) => {
    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
    });

    const ac = new AbortController();
    const lost = Object.assign(new Error('lease lost'), { code: 'HEYFLEET_LEASE_LOST' });
    const err = await pubsub
      .pull(SUB, {
        signal: ac.signal,
        guard: () => {
          ac.abort();
          throw lost;
        },
      })
      .then(() => { assert.fail('expected rejection'); }, (e) => e);
    assert.equal(err, lost);
    assert.equal(g.requests.length, 0);
    // Lock released.
    assert.deepEqual(await pubsub.pull(SUB), []);
  });

  test('aborts during a retry backoff pause between attempts at once and makes no further attempt', T, async (t) => {
    let failFirst = true;
    const g = await createHttpGoogle(t, (rec, res) => {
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
    });

    const ac = new AbortController();
    const pending = pubsub.pull(SUB, { signal: ac.signal });
    await waitFor(() => g.requests.length === 1, { timeoutMs: 3000, what: 'first 503 attempt' });
    await sleep(30); // now inside the long backoff pause

    const started = performance.now();
    ac.abort();
    const err = await within(
      pending.then(() => { assert.fail('expected rejection'); }, (e) => e),
      STOP_BUDGET_MS,
      'pull abort during retry backoff pause',
    );
    const elapsed = performance.now() - started;

    assert.ok(elapsed < STOP_BUDGET_MS, `aborted backoff took ${elapsed.toFixed(1)} ms`);
    assertCleanPubSubError(err, 'ABORTED');
    assert.equal(err.retryable, false);
    assert.equal(g.requests.length, 1, 'no second attempt was made');

    // Ensure no delayed second attempt fires after a short wait, and lock is free.
    await sleep(80);
    assert.equal(g.requests.length, 1);
    failFirst = false;
    assert.deepEqual(await pubsub.pull(SUB), []);
    assert.equal(g.requests.length, 2);
  });

  test('non-AbortSignal signal throws TypeError without hitting the HTTP server or sticking BUSY', T, async (t) => {
    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
    });

    for (const bad of [null, 'abort', 123, {}, { aborted: false }, new AbortController()]) {
      await assert.rejects(
        async () => pubsub.pull(SUB, { signal: bad }),
        TypeError,
        `expected TypeError for ${util.inspect(bad)}`,
      );
    }
    assert.equal(g.requests.length, 0, 'no HTTP request for invalid signal');
    assert.deepEqual(await pubsub.pull(SUB, { signal: undefined }), []);
    assert.equal(g.requests.length, 1);
  });

  test('publish and acknowledge are unaffected by pull abort, and an in-flight publish is never cut', T, async (t) => {
    const publishArrived = deferred();
    const publishGate = deferred();
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish') {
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
    });

    const ac = new AbortController();
    const pullPromise = pubsub.pull(SUB, { signal: ac.signal });
    const pubPromise = pubsub.publish(TOPIC, [{ data: Buffer.from('hello') }], { signal: ac.signal });
    pullPromise.catch(() => {});
    pubPromise.catch(() => {});

    try {
      await waitFor(() => g.openPulls.size === 1, { timeoutMs: 3000, what: 'pull in flight' });
      const pubRec = await within(publishArrived.promise, 3000, 'publish to reach server');

      ac.abort();
      const pullErr = await within(
        pullPromise.then(() => { assert.fail('expected pull abort'); }, (e) => e),
        STOP_BUDGET_MS,
        'pull abort',
      );
      assertCleanPubSubError(pullErr, 'ABORTED');

      // Wait briefly to confirm publish was not aborted by the signal.
      await sleep(80);
      assert.equal(pubRec.abortedByClient, false, 'publish HTTP request was NOT cut');
      publishGate.resolve();

      const ids = await within(pubPromise, 2000, 'publish to complete');
      assert.deepEqual(ids, ['pub-1']);
      assert.equal(pubRec.finished, true);
      assert.equal(pubRec.abortedByClient, false);

      // acknowledge still succeeds normally after pull abort.
      assert.equal(await pubsub.acknowledge(SUB, ['ack-1']), undefined);
      assert.equal(g.acksFor(SUB).length, 1);
    } finally {
      publishGate.resolve();
      await g.close();
      await Promise.allSettled([pullPromise, pubPromise]);
    }
  });
});

// ============================================================ 2. core/receive.js & core/directory.js

describe('2. core/receive.js (runInbox) and core/directory.js (readDirectory)', () => {
  test('runInbox ends a held-open HTTP pull at once on abort, resolving cleanly with zero onError and no backoff', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160-rx-' });
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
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

    try {
      await waitFor(() => g.openPulls.size === 1, { timeoutMs: 3000, what: 'inbox pull held open' });
      const started = performance.now();
      ac.abort();
      const out = await within(loop, STOP_BUDGET_MS, 'runInbox to resolve on abort');
      const elapsed = performance.now() - started;

      assert.ok(elapsed < STOP_BUDGET_MS, `runInbox took ${elapsed.toFixed(1)} ms`);
      assert.equal(out.received, 0);
      assert.equal(out.stored, 0);
      assert.deepEqual(errors, [], 'no onError on abort');
      assert.equal(g.requests.length, 1, 'no second pull');
      await waitFor(() => g.requests[0].abortedByClient, { timeoutMs: 1000, what: 'HTTP pull aborted' });
    } finally {
      await g.close();
      await within(loop, 3500, 'cleanup runInbox').catch(() => {});
    }
  });

  test('runInbox ends a long empty-pull gap wait at once when signal aborts (default sleep)', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160-rx-gap-' });
    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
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

    try {
      await waitFor(() => g.requests.length === 1 && g.requests[0].finished, { timeoutMs: 3000, what: 'first empty pull' });
      await sleep(30); // inside the long empty-pull gap sleep
      const started = performance.now();
      ac.abort();
      await within(loop, STOP_BUDGET_MS, 'runInbox to end during empty-pull gap');
      assert.ok(performance.now() - started < STOP_BUDGET_MS);
      assert.deepEqual(errors, []);
      assert.equal(g.requests.length, 1);
    } finally {
      await g.close();
      await within(loop, 3500, 'cleanup runInbox gap').catch(() => {});
    }
  });

  test('runInbox ends its retry backoff wait at once when signal aborts (default sleep)', T, async (t) => {
    longBackoff(t, { attempt: 1, ms: LONG_PAUSE_MS });
    const ctx = setupReceive(t, { prefix: 'issue160-rx-backoff-' });
    const g = await createHttpGoogle(t, (rec, res) =>
      sendJson(res, 500, { error: { code: 500, message: 'down', status: 'INTERNAL' } }),
    );
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 1,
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

    try {
      // 1st error sleeps 1000 ms; 2nd error enters the long backoff sleep.
      await waitFor(() => errors.length === 2, { timeoutMs: 3000, what: 'second pull error before the long backoff' });
      await sleep(30);
      const started = performance.now();
      ac.abort();
      await within(loop, STOP_BUDGET_MS, 'runInbox to end during the long retry backoff');
      assert.ok(performance.now() - started < STOP_BUDGET_MS);
      assert.equal(errors.length, 2, 'no extra onError after abort');
      assert.equal(g.requests.length, 2, 'no third pull after abort');
    } finally {
      await g.close();
      await within(loop, 3500, 'cleanup runInbox backoff').catch(() => {});
    }
  });

  test('runInbox stores and acknowledges a batch that already came back before signal aborts, and starts no next pull', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160-rx-batch-' });
    befriend(ctx.store, B);
    const m = notice({ n: 1, body: 'arrived before abort' });
    let pulls = 0;
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') {
        pulls += 1;
        if (pulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return hold(rec, res, HOLD_PULL_MS);
      }
      sendJson(res, 200, {});
    });
    const real = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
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
    const out = await within(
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
      3000,
      'runInbox with in-hand batch',
    );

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
    const ctx = setupReceive(t, { prefix: 'issue160-rx-err-' });
    const ac = new AbortController();
    let pulls = 0;
    const g = await createHttpGoogle(t, (rec, res) => {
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
    });
    const errors = [];
    await within(
      runInbox({
        lease: ctx.lease,
        pubsub,
        subscription: SUBSCRIPTION,
        identity: A,
        clock: () => NOW,
        sleep: async () => {},
        certs,
        signal: ac.signal,
        onError: (e) => errors.push(e),
      }),
      3000,
      'runInbox real failure',
    );
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof PubSubError);
    assert.equal(errors[0].code, 'PERMISSION_DENIED');
  });

  test('runInbox works with a fake/older pubsub whose pull ignores signal', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160-rx-old-' });
    befriend(ctx.store, B);
    const m = notice({ n: 1, body: 'from older pubsub' });
    const ac = new AbortController();
    const acked = [];
    let pullCalls = 0;
    const olderPubsub = {
      async pull(_sub) {
        pullCalls += 1;
        await sleep(10);
        ac.abort();
        return [m.pulled];
      },
      async acknowledge(_sub, ackIds) {
        acked.push([...ackIds]);
      },
    };
    const errors = [];
    const out = await within(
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
      3000,
      'runInbox with older pubsub',
    );
    assert.equal(out.stored, 1);
    assert.equal(pullCalls, 1);
    assert.deepEqual(acked, [['ack-1']]);
    assert.deepEqual(errors, []);
    assert.equal(messageRows(ctx.store).length, 1);
  });

  test('readDirectory ends a held-open HTTP pull at once on abort and resolves cleanly with caughtUp: false', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160-dir-' });
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
    });

    const ac = new AbortController();
    const loop = readDirectory({
      lease: ctx.lease,
      pubsub,
      subscription: DIR_A,
      clock: () => NOW,
      signal: ac.signal,
    });

    try {
      await waitFor(() => g.openPulls.size === 1, { timeoutMs: 3000, what: 'directory pull held open' });
      const started = performance.now();
      ac.abort();
      const out = await within(loop, STOP_BUDGET_MS, 'readDirectory to resolve on abort');
      assert.ok(performance.now() - started < STOP_BUDGET_MS);
      assert.deepEqual(out, { caughtUp: false, received: 0, stored: 0, duplicate: 0, superseded: 0, refused: 0 });
      assert.equal(g.requests.length, 1);
      await waitFor(() => g.requests[0].abortedByClient, { timeoutMs: 1000, what: 'directory HTTP pull aborted' });
    } finally {
      await g.close();
      await within(loop, 3500, 'cleanup readDirectory').catch(() => {});
    }
  });

  test('readDirectory ends a long empty-pull gap wait at once when signal aborts (default sleep)', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160-dir-gap-' });
    const g = await createHttpGoogle(t, (rec, res) => sendJson(res, 200, {}));
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
    });

    const ac = new AbortController();
    const loop = readDirectory({
      lease: ctx.lease,
      pubsub,
      subscription: DIR_A,
      minEmptyGapMs: LONG_PAUSE_MS,
      signal: ac.signal,
    });

    try {
      await waitFor(() => g.requests.length === 1 && g.requests[0].finished, { timeoutMs: 3000, what: 'first empty directory pull' });
      await sleep(30); // inside the long gap sleep
      const started = performance.now();
      ac.abort();
      const out = await within(loop, STOP_BUDGET_MS, 'readDirectory to end during empty-pull gap');
      assert.ok(performance.now() - started < STOP_BUDGET_MS);
      assert.equal(out.caughtUp, false);
      assert.equal(g.requests.length, 1);
    } finally {
      await g.close();
      await within(loop, 3500, 'cleanup readDirectory gap').catch(() => {});
    }
  });

  test('readDirectory stores and acknowledges a batch that already came back before signal aborts, and starts no next pull', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160-dir-batch-' });
    const cCard = cardOf(C);
    let pulls = 0;
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') {
        pulls += 1;
        if (pulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, { data: cCard.data, attributes: cCard.attributes })] });
        return hold(rec, res, HOLD_PULL_MS);
      }
      sendJson(res, 200, {});
    });
    const real = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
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

    const out = await within(
      readDirectory({
        lease: ctx.lease,
        pubsub,
        subscription: DIR_A,
        clock: () => NOW,
        signal: ac.signal,
      }),
      3000,
      'readDirectory with in-hand batch',
    );
    assert.deepEqual(out, { caughtUp: false, received: 1, stored: 1, duplicate: 0, superseded: 0, refused: 0 });
    assert.equal(getCard(ctx.store, { id: C.id })?.code, codeOf(C));
    assert.equal(g.acksFor(DIR_A).length, 1);
    assert.deepEqual(g.acksFor(DIR_A)[0].json.ackIds, ['ack-1']);
    assert.equal(g.pullsFor(DIR_A).length, 1, 'no next pull started');
  });

  test('readDirectory still propagates a real pull failure when signal is NOT aborted', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160-dir-err-' });
    const g = await createHttpGoogle(t, (rec, res) =>
      sendJson(res, 403, { error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' } }),
    );
    const pubsub = createPubSub({
      project: PROJECT,
      account: OWNER,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      attempts: 1,
    });
    const ac = new AbortController();
    const err = await readDirectory({
      lease: ctx.lease,
      pubsub,
      subscription: DIR_A,
      clock: () => NOW,
      signal: ac.signal,
    }).then(() => { assert.fail('expected rejection'); }, (e) => e);
    assert.ok(err instanceof PubSubError);
    assert.equal(err.code, 'PERMISSION_DENIED');
  });

  test('readDirectory works with a fake/older pubsub whose pull ignores signal', T, async (t) => {
    const ctx = setupReceive(t, { prefix: 'issue160-dir-old-' });
    const cCard = cardOf(C);
    const ac = new AbortController();
    const acked = [];
    let pullCalls = 0;
    const olderPubsub = {
      async pull(_sub) {
        pullCalls += 1;
        await sleep(10);
        ac.abort();
        return [{ ackId: 'ack-old-1', messageId: 'm-1', data: cCard.data, attributes: cCard.attributes }];
      },
      async acknowledge(_sub, ackIds) {
        acked.push([...ackIds]);
      },
    };
    const out = await within(
      readDirectory({
        lease: ctx.lease,
        pubsub: olderPubsub,
        subscription: DIR_A,
        clock: () => NOW,
        signal: ac.signal,
      }),
      3000,
      'readDirectory with older pubsub',
    );
    assert.equal(out.caughtUp, false);
    assert.equal(out.stored, 1);
    assert.equal(pullCalls, 1);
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
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());

    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'mailroom active' });
      await waitFor(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        { timeoutMs: 3000, what: 'both inbox and directory HTTP pulls held open' },
      );
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      const started = performance.now();
      await within(room.m.stop(), STOP_BUDGET_MS, 'mailroom.stop() with both pulls held open');
      const elapsed = performance.now() - started;

      assert.ok(elapsed < STOP_BUDGET_MS, `stop() took ${elapsed.toFixed(1)} ms`);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null, 'lease released');
      const nextLease = new Lease(check, { holder: 'successor' }); // default 45 s takeover
      assert.equal(nextLease.tryAcquire(), true, 'fresh lease acquires immediately');
      nextLease.release();
      await waitFor(() => inboxReq.abortedByClient && dirReq.abortedByClient, {
        timeoutMs: 1000,
        what: 'both held HTTP pulls aborted on server',
      });
      assert.deepEqual(room.errors, [], 'zero onError calls');
    } finally {
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('stop() during a retry pause between pull attempts finishes at once with no extra onError', T, async (t) => {
    const s = scratch(t, 'issue160-room-retry-');
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());

    const g = await createHttpGoogle(t, (rec, res) => {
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
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'mailroom active' });
      // Wait for attempt 1 on both loops so both sit inside the long retry pause.
      await waitFor(
        () => g.pullsFor(INBOX_A).length >= 1 && g.pullsFor(DIR_A).length >= 1,
        { timeoutMs: 3000, what: 'both loops to enter the long retry pause after the 503' },
      );
      await sleep(30); // inside the long retry pause

      const pullsBeforeStop = g.requests.filter((r) => r.op === 'pull').length;
      const started = performance.now();
      await within(room.m.stop(), STOP_BUDGET_MS, 'mailroom.stop() during the long retry pause');
      const elapsed = performance.now() - started;

      assert.ok(elapsed < STOP_BUDGET_MS, `stop() took ${elapsed.toFixed(1)} ms`);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null, 'lease released');
      assert.deepEqual(room.errors, [], 'no onError during/after stop in retry pause');
      await sleep(100);
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, pullsBeforeStop, 'no further pull after stop');
    } finally {
      await g.close();
      await within(room.m.stop(), 3500, 'cleanup stop()').catch(() => {});
    }
  });

  test('lost lease with both inbox and directory HTTP pulls held open ends both pulls at once, transitions to standby at once, and calls onError zero times', T, async (t) => {
    const s = scratch(t, 'issue160-room-lost-');
    const file = path.join(s.dir, 'store.db');
    const other = openStore(file);
    s.onCleanup(() => other.close());

    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
    });
    const room = startRealRoom(s, file, pubsub);
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    s.onCleanup(() => intruder.release());

    try {
      await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'mailroom active' });
      await waitFor(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        { timeoutMs: 3000, what: 'both inbox and directory HTTP pulls held open' },
      );
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      // Take over the lease from another SQLite connection.
      await waitFor(() => intruder.tryAcquire() === true, { timeoutMs: 2000, intervalMs: 5, what: 'intruder to take lease' });
      const lostAt = performance.now();

      await waitFor(
        () => room.m.state === 'standby' && inboxReq.abortedByClient && dirReq.abortedByClient,
        { timeoutMs: STOP_BUDGET_MS, intervalMs: 10, what: 'standby transition and both HTTP pulls aborted' },
      );
      const elapsed = performance.now() - lostAt;
      assert.ok(elapsed < STOP_BUDGET_MS, `lease loss cleanup took ${elapsed.toFixed(1)} ms`);
      assert.equal(room.m.state, 'standby');
      assert.deepEqual(room.errors, [], 'zero onError calls on lease loss');

      const pullsAtStandby = g.requests.filter((r) => r.op === 'pull').length;
      await sleep(150);
      assert.equal(g.requests.filter((r) => r.op === 'pull').length, pullsAtStandby, 'no pull while in standby');
      assert.deepEqual(room.errors, []);
    } finally {
      intruder.release();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('a message that arrived before stop() stays stored and acknowledged while subsequent held-open inbox and directory pulls abort at once', T, async (t) => {
    const s = scratch(t, 'issue160-room-arrived-');
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    befriendOn(check, A, B);
    setChat(check, { chat: 'chat-kq', bot: 'kq', now: NOW });

    const m = notice({ n: 1, body: 'delivered before stop' });
    let inboxPulls = 0;
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull' && rec.sub === INBOX_A) {
        inboxPulls += 1;
        if (inboxPulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return hold(rec, res, HOLD_PULL_MS);
      }
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await waitFor(
        () => listUnread(check, { chat: 'chat-kq', now: NOW }).length === 1 && g.acksFor(INBOX_A).length === 1,
        { timeoutMs: 3000, what: 'first message to be stored and acknowledged' },
      );
      await waitFor(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        { timeoutMs: 3000, what: 'subsequent inbox and directory pulls held open' },
      );
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      const started = performance.now();
      await within(room.m.stop(), STOP_BUDGET_MS, 'stop() after message stored and acked');
      assert.ok(performance.now() - started < STOP_BUDGET_MS);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, []);

      await waitFor(() => inboxReq.abortedByClient && dirReq.abortedByClient, {
        timeoutMs: 1000,
        what: 'subsequent held pulls aborted on server',
      });
      const unread = listUnread(check, { chat: 'chat-kq', now: NOW });
      assert.equal(unread.length, 1, 'message remains stored');
      assert.equal(unread[0].body, 'delivered before stop');
      assert.equal(g.acksFor(INBOX_A).length, 1, 'message acknowledged');
      assert.deepEqual(g.acksFor(INBOX_A)[0].json.ackIds, ['ack-1']);
    } finally {
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('stop() mid-verification releases the lease immediately, commits and acks nothing after lease release, aborts held directory pull at once, and reports zero errors', T, async (t) => {
    const s = scratch(t, 'issue160-room-midverify-');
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
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull' && rec.sub === INBOX_A) {
        inboxPulls += 1;
        if (inboxPulls === 1) return sendJson(res, 200, { receivedMessages: [received(1, m.pulled)] });
        return hold(rec, res, HOLD_PULL_MS);
      }
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: ACCOUNT_A,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
    });
    const room = startRealRoom(s, file, pubsub, {
      certs: async () => {
        inCerts.resolve();
        await releaseCerts.promise;
        return { keys: [JWK] };
      },
    });

    try {
      await within(inCerts.promise, 3000, 'inbox message to arrive and enter verification');
      await waitFor(() => g.openPullFor(DIR_A), { timeoutMs: 3000, what: 'directory pull held open' });
      const dirReq = g.openPullFor(DIR_A);

      const started = performance.now();
      const stopping = room.m.stop();
      // Lease is released immediately so another mailroom can take over.
      assert.equal(leaseHolder(check), null, 'lease released immediately on stop()');
      releaseCerts.resolve();

      await within(stopping, STOP_BUDGET_MS, 'stop() to finish without committing after lease release');
      assert.ok(performance.now() - started < STOP_BUDGET_MS);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, [], 'zero onError calls');
      await waitFor(() => dirReq.abortedByClient, { timeoutMs: 1000, what: 'held directory pull aborted' });

      // Because the lease was released before commit, nothing is committed or acked (Google redelivers).
      assert.equal(listUnread(check, { chat: 'chat-kq', now: NOW }).length, 0, 'not committed after lease release');
      assert.equal(g.acksFor(INBOX_A).length, 0, 'left unacknowledged for Google redelivery');
      assert.equal(g.pullsFor(INBOX_A).length, 1, 'no second inbox pull started');
    } finally {
      releaseCerts.resolve();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('a publish under way in the outbox loop is NOT cut when stop() runs while both pulls end at once', T, async (t) => {
    const s = scratch(t, 'issue160-room-pub-');
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());
    storeCard(check, cardOf(C).card);

    const pubStarted = deferred();
    const pubGate = deferred();
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish' && rec.topic === 'messages') {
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
    });
    const room = startRealRoom(s, file, pubsub);

    try {
      await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'mailroom active' });
      await waitFor(
        () => g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        { timeoutMs: 3000, what: 'both pulls held open' },
      );
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      // Enqueue an add so the outbox loop publishes a hello to topics/messages.
      enqueue(check, { kind: 'add', payload: { code: codeOf(C) } });
      room.m.kick();
      const pubReq = await within(pubStarted.promise, 3000, 'outbox publish to reach HTTP server');

      const stopping = room.m.stop();

      // Both pulls end at once while the publish stays open and uncut.
      await waitFor(
        () => inboxReq.abortedByClient && dirReq.abortedByClient,
        { timeoutMs: STOP_BUDGET_MS, intervalMs: 10, what: 'both pulls aborted while publish continues' },
      );
      await sleep(120);
      assert.equal(pubReq.abortedByClient, false, 'in-flight HTTP publish must NOT be cut by stop()');

      pubGate.resolve();
      await within(stopping, STOP_BUDGET_MS, 'stop() to finish once publish completes');
      assert.equal(pubReq.finished, true, 'HTTP publish finished normally on the server');
      assert.equal(pubReq.abortedByClient, false);
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, []);
    } finally {
      pubGate.resolve();
      await g.close();
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });

  test('works with a fake/older pubsub whose pull ignores signal', T, async (t) => {
    const s = scratch(t, 'issue160-room-old-');
    const file = path.join(s.dir, 'store.db');
    const check = openStore(file);
    s.onCleanup(() => check.close());

    const google = fakeGoogle({ emptyWaitMs: 10 });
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
      await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'mailroom active' });
      await waitFor(
        () => base.calls.some((c) => c.op === 'pull' && c.sub === INBOX_A) && base.calls.some((c) => c.op === 'pull' && c.sub === DIR_A),
        { timeoutMs: 3000, what: 'older pubsub pulls' },
      );
      await within(room.m.stop(), STOP_BUDGET_MS, 'stop() with older pubsub');
      assert.equal(room.m.state, 'stopped');
      assert.equal(leaseHolder(check), null);
      assert.deepEqual(room.errors, []);
    } finally {
      await within(room.m.stop(), 3000, 'cleanup stop()').catch(() => {});
    }
  });
});

// ============================================================ 4. core/tool-server.js

describe('4. core/tool-server.js (startToolServer and main) stop with held HTTP pulls', () => {
  test('startToolServer: ending stdin with both inbox and directory HTTP pulls held open finishes at once, releases lease, logs zero pull-abort errors', T, async (t) => {
    const s = scratch(t, 'issue160-ts-start-');
    const me = makeHome(s, 'home', 'claude-code');
    const inboxSub = `inbox-${me.id}`;
    const dirSub = `dir-${me.id}`;
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const pubsub = createPubSub({
      project: PROJECT,
      account: me.account,
      endpoint: g.endpoint,
      tokens: fakeTokens(),
      pullTimeoutMs: 30_000,
    });
    const errCap = captureStderr(t);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 10_000 });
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
      await client.initialize();
      await waitFor(
        () => leaseHolder(check) !== null && g.openPullFor(inboxSub) && g.openPullFor(dirSub),
        { timeoutMs: 5000, what: 'tool-server lease and both held HTTP pulls' },
      );
      const inboxReq = g.openPullFor(inboxSub);
      const dirReq = g.openPullFor(dirSub);

      const started = performance.now();
      client.end();
      await within(server.closed, STOP_BUDGET_MS, 'startToolServer.closed on stdin EOF');
      const elapsed = performance.now() - started;

      assert.ok(elapsed < STOP_BUDGET_MS, `startToolServer close took ${elapsed.toFixed(1)} ms`);
      assert.equal(leaseHolder(check), null, 'lease released');
      await waitFor(() => inboxReq.abortedByClient && dirReq.abortedByClient, {
        timeoutMs: 1000,
        what: 'both tool-server HTTP pulls aborted',
      });
      assert.deepEqual(errCap.lines, [], `zero errors logged to stderr, got: ${errCap.text}`);
    } finally {
      await g.close();
      client.end();
      await within(server.closed, 3000, 'cleanup startToolServer.closed').catch(() => {});
    }
  });

  test('core/tool-server.js main(): ending stdin with both inbox and directory HTTP pulls held open finishes at once, releases lease, logs zero pull-abort errors', T, async (t) => {
    const s = scratch(t, 'issue160-ts-main-');
    const me = makeHome(s, 'home', 'codex');
    const inboxSub = `inbox-${me.id}`;
    const dirSub = `dir-${me.id}`;
    const g = await createHttpGoogle(t, (rec, res, { hold }) => {
      if (rec.op === 'pull') return hold(rec, res, HOLD_PULL_MS);
      if (rec.op === 'publish') return sendJson(res, 200, { messageIds: ['card-1'] });
      sendJson(res, 200, {});
    });
    const errCap = captureStderr(t);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 10_000 });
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
        }),
      tokens: fakeTokens(),
      certs,
    });
    const check = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => check.close());

    try {
      await client.initialize();
      await waitFor(
        () => leaseHolder(check) !== null && g.openPullFor(inboxSub) && g.openPullFor(dirSub),
        { timeoutMs: 5000, what: 'core/tool-server main() lease and both held HTTP pulls' },
      );
      const inboxReq = g.openPullFor(inboxSub);
      const dirReq = g.openPullFor(dirSub);

      const started = performance.now();
      client.end();
      await within(running, STOP_BUDGET_MS, 'core/tool-server.js main() on stdin EOF');
      const elapsed = performance.now() - started;

      assert.ok(elapsed < STOP_BUDGET_MS, `main() close took ${elapsed.toFixed(1)} ms`);
      assert.equal(leaseHolder(check), null, 'lease released');
      await waitFor(() => inboxReq.abortedByClient && dirReq.abortedByClient, {
        timeoutMs: 1000,
        what: 'both main() HTTP pulls aborted',
      });
      assert.deepEqual(errCap.lines, [], `zero errors logged to stderr, got: ${errCap.text}`);
    } finally {
      await g.close();
      client.end();
      await within(running, 3000, 'cleanup main()').catch(() => {});
    }
  });
});
