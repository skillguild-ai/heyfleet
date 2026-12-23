// A pull that failed and was tried again inside the same call (2026-12-22: the
// first try got the `read` and broke off, the second came back empty while
// Google held the `read` back, and the sender was told that nobody had read a
// notice that had been read).
// Spec: openspec message-delivery, "The sender is told when nobody read a
//   notice", "A pull tried again comes back empty".
//
// The real Pub/Sub client talks to a small Google on 127.0.0.1 that hands out
// one message, holds it back for the ack deadline and takes acknowledgements.
// All waiting is the test's: every pause moves the clock and ends at once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ACK_DEADLINE_SECONDS, createPubSub } from '../../core/pubsub.js';
import { runInbox } from '../../core/receive.js';
import { A, NOW, SECOND, MINUTE, SUBSCRIPTION, certs } from './helpers/messages.js';
import { HALF_HOUR, world, readOf, sentRow } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const DUE = NOW + HALF_HOUR;
const HELD = ACK_DEADLINE_SECONDS * SECOND;
const GAP = 5 * SECOND; // the shortest time between two empty pulls

// The answers a try can get besides Google's own one.
const UNAVAILABLE = (res) => res.writeHead(503).end('{}');
const FORBIDDEN = (res) => res.writeHead(403).end('{}');
const cutOff = (body) => (res) => {
  // The headers promise more than comes: the answer breaks off on the way.
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length + 100) });
  res.write(body, () => res.destroy());
};

// `onPull(n)` runs as the n-th pull request comes in (from 1). It may give an
// answer of the kind above in place of Google's own.
async function google(t, { clock, onPull = () => {} }) {
  const g = { pulls: 0, message: null, heldUntil: 0, acknowledged: [] };
  g.take = () => {
    if (!g.message || clock() < g.heldUntil) return '{}';
    g.heldUntil = clock() + HELD;
    const { ackId, data, attributes } = g.message;
    return JSON.stringify({ receivedMessages: [{ ackId, message: { messageId: '1', data: Buffer.from(data).toString('base64'), attributes } }] });
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (part) => { body += part; });
    req.on('end', () => {
      if (req.url.endsWith(':acknowledge')) {
        g.acknowledged.push(...JSON.parse(body).ackIds);
        g.message = null;
        res.end('{}');
        return;
      }
      g.pulls += 1;
      const other = onPull(g.pulls, g);
      if (other) other(res);
      else res.end(g.take());
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  g.client = (over = {}) =>
    createPubSub({
      project: 'heyfleet-test', account: 'robot', endpoint: `http://127.0.0.1:${server.address().port}`,
      tokens: { accessToken: async () => 'token-of-the-test' }, random: () => 1, sleep: async () => {}, ...over,
    });
  return g;
}

// The receive loop with the real client. It starts ten minutes before the
// notice's time is over, unless `start` says otherwise; its second pull starts at `second`. Every pause of the
// client (`retries`) and of the loop (`pauses`) moves the clock. The loop ends
// at `until`. `starts` has one entry for each pull request.
async function loop(t, w, { start = DUE - 10 * MINUTE, second, until, gap = GAP, onPull = () => {} }) {
  const controller = new AbortController();
  const out = { starts: [], retries: [], pauses: [], errors: [], reports: [] };
  const g = await google(t, {
    clock: w.clock,
    onPull(n, self) {
      out.starts.push(w.time.now);
      out.reports.push(w.reports().length);
      if (w.time.now >= until || n > 200) controller.abort();
      if (n === 1) w.time.now = second;
      return onPull(n, self);
    },
  });
  const moves = (list) => async (ms) => {
    list.push(ms);
    w.time.now += Math.max(0, ms);
  };
  w.time.now = start;
  out.run = async () => {
    await runInbox({
      lease: w.lease, pubsub: g.client({ sleep: moves(out.retries) }), subscription: SUBSCRIPTION, identity: A, clock: w.clock, certs,
      minEmptyGapMs: gap, sleep: moves(out.pauses), signal: controller.signal, onError: (error) => out.errors.push(error.code),
    });
    return out;
  };
  out.google = g;
  return out;
}

test('A pull tried again comes back empty: the first try broke off with the read in it, nothing is reported, and the read that comes again settles the notice', T, async (t) => {
  const w = await world(t);
  const { messageId } = await w.send();
  const second = DUE + MINUTE;
  const l = await loop(t, w, {
    second,
    until: second + 5 * MINUTE,
    onPull(n, g) {
      if (n !== 2) return null;
      g.message = readOf(messageId, { created: NOW + 10 * MINUTE }).pulled; // it came to Google after the first pull
      const answer = g.take();
      assert.match(answer, /ackId/, 'set-up: the first try gets the read');
      return cutOff(answer);
    },
  });
  await l.run();
  assert.deepEqual(l.starts.slice(1, 3), [second, second + SECOND], 'set-up: one pull with a second try');
  assert.deepEqual(l.retries, [SECOND], 'set-up: no other pull was tried again');
  assert.deepEqual([...new Set(l.reports)], [0], 'no report at any time');
  assert.equal(w.reports().length, 0);
  assert.equal(l.google.acknowledged.length, 1, 'the read came again and was taken');
  assert.equal(sentRow(w.store, messageId).state, 'read');
});

test('an empty pull with no second try counts: the notice is reported right after it', T, async (t) => {
  const w = await world(t);
  await w.send();
  const second = DUE + MINUTE;
  const l = await loop(t, w, { second, until: second + 30 * SECOND });
  await l.run();
  assert.deepEqual(l.retries, [], 'set-up');
  assert.deepEqual(l.starts.slice(0, 3), [DUE - 10 * MINUTE, second, second + GAP], 'set-up');
  assert.deepEqual(l.reports.slice(0, 3), [0, 0, 1]);
});

test('a pull tried again holds the report back for 60 seconds from its failed try, not longer', T, async (t) => {
  const w = await world(t);
  await w.send();
  const second = DUE + MINUTE;
  const until = second + 2 * MINUTE;
  // With no gap between pulls, each starts at the time the one before it left.
  const l = await loop(t, w, {
    second,
    until,
    gap: 0,
    onPull(n) {
      if (n === 2) return UNAVAILABLE;
      w.time.now = { 3: second + HELD - 1, 4: second + HELD, 5: until }[n] ?? w.time.now;
      return null;
    },
  });
  await l.run();
  assert.deepEqual(l.starts, [DUE - 10 * MINUTE, second, second + SECOND, second + HELD - 1, second + HELD, until], 'set-up');
  assert.deepEqual(l.reports, [0, 0, 0, 0, 0, 1], 'only the pull that began 60 seconds after the failed try counts');
});

test('a pull tried again soon after the start of a mailroom does not make its 105 seconds shorter', T, async (t) => {
  const w = await world(t);
  await w.send();
  const start = DUE + MINUTE;
  const until = start + 3 * MINUTE;
  const l = await loop(t, w, {
    start,
    second: start,
    until,
    gap: 0,
    onPull(n) {
      if (n === 1) return UNAVAILABLE;
      w.time.now = { 2: start + 104_999, 3: start + 105_000, 4: until }[n] ?? w.time.now;
      return null;
    },
  });
  await l.run();
  assert.deepEqual(l.starts, [start, start + SECOND, start + 104_999, start + 105_000, until], 'set-up');
  assert.deepEqual(l.reports, [0, 0, 0, 0, 1]);
});

test('a pull tried again is no error of the loop: onError hears nothing, and no pause gets longer', T, async (t) => {
  const w = await world(t);
  const second = DUE + MINUTE;
  const l = await loop(t, w, {
    second,
    until: second + 30 * SECOND,
    onPull: (n) => ({ 2: UNAVAILABLE, 3: UNAVAILABLE, 6: FORBIDDEN })[n] ?? null,
  });
  await l.run();
  assert.deepEqual(l.retries, [SECOND, 2 * SECOND], 'set-up: the second pull had three tries');
  // Pull requests 2, 3 and 4 are one pull; the next starts one gap after it began.
  assert.equal(l.starts[4], second + GAP);
  // Request 6 fails for good: the first error the loop hears of, so its pause is the shortest one.
  assert.deepEqual(l.errors, ['PERMISSION_DENIED']);
  assert.equal(l.starts[6] - l.starts[5], SECOND);
});

// ------------------------------------------------------------ onRetry itself

// One pull whose tries get these answers (null: Google's own, an empty list).
// `log` has what happened, in order.
async function onePull(t, answers, { over = {}, options = {} } = {}) {
  const log = [];
  const g = await google(t, {
    clock: () => NOW,
    onPull(n) {
      log.push('try');
      return answers[n - 1];
    },
  });
  const client = g.client({ sleep: async (ms) => { log.push(`pause ${ms}`); }, ...over });
  const result = await client
    .pull(SUBSCRIPTION, { onRetry: () => log.push('onRetry'), ...options })
    .then((list) => `${list.length} messages`, (error) => error.code ?? error.message);
  return { log, result };
}

for (const [what, answers, result, log] of [
  ['the first try works: no call', [null], '0 messages', ['try']],
  ['one try fails: one call, before the pause', [UNAVAILABLE, null], '0 messages', ['try', 'onRetry', 'pause 1000', 'try']],
  ['one try breaks off in the answer: one call', [cutOff('{"receivedMessages":['), null], '0 messages', ['try', 'onRetry', 'pause 1000', 'try']],
  ['two tries fail: two calls', [UNAVAILABLE, UNAVAILABLE, null], '0 messages',
    ['try', 'onRetry', 'pause 1000', 'try', 'onRetry', 'pause 2000', 'try']],
  ['all three fail: no call for the last, which ends the pull', [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE], 'UNAVAILABLE',
    ['try', 'onRetry', 'pause 1000', 'try', 'onRetry', 'pause 2000', 'try']],
  ['a refusal is not tried again: no call', [FORBIDDEN], 'PERMISSION_DENIED', ['try']],
  ['a refusal at the second try: one call, for the first', [UNAVAILABLE, FORBIDDEN], 'PERMISSION_DENIED', ['try', 'onRetry', 'pause 1000', 'try']],
]) {
  test(`onRetry of pull: ${what}`, T, async (t) => {
    assert.deepEqual(await onePull(t, answers), { log, result });
  });
}

test('onRetry of pull: a client with one attempt never calls it', T, async (t) => {
  assert.deepEqual(await onePull(t, [UNAVAILABLE], { over: { attempts: 1 } }), { log: ['try'], result: 'UNAVAILABLE' });
});

test('onRetry of pull: a pull stopped by its signal during a try does not call it', T, async (t) => {
  const controller = new AbortController();
  const stop = () => controller.abort(); // no answer: the try ends because the pull is stopped
  assert.deepEqual(await onePull(t, [stop], { options: { signal: controller.signal } }), { log: ['try'], result: 'ABORTED' });
});
