// Offline tests of core/pubsub.js, against a fake Pub/Sub
// server (node:http on 127.0.0.1, port 0) started inside the tests.
// Written from the public interface, not from the code.
//
// No real time decides a result here (2027-01-01). Each request's timeout is a
// signal that only the test fires (createPubSub's timeoutSignal), so a timeout
// happens when the test says, once the fake server holds that request; the
// server then ends the connection. The retry pause is a recording fake. The
// fake server tells the test when a request has come. The time limits of the
// describe blocks are safety bounds only.
import { test, describe, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import http from 'node:http';
import util from 'node:util';
import { spawn } from 'node:child_process';
import {
  PubSubError,
  inboxFilter,
  backoffMs,
  createPubSub,
} from '../../core/pubsub.js';

const PROJECT = 'my-gcp-project';
const OWNER = 'owner@example.com';
const ROBOT = 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com';
const ID = 'abcdefghijklmnopqrstuvwxyz'; // 26 chars of [a-z2-7]
const ID2 = 'a234567bcdefghijklmnopqrst'; // 26 chars, with the digits 2-7
const TOPIC = 'test-topic';
const SUB = 'test-sub';
const OTHER_SUB = 'test-other-sub';
const TOPIC_PATH = `/v1/projects/${PROJECT}/topics/${TOPIC}`;
const SUB_PATH = `/v1/projects/${PROJECT}/subscriptions/${SUB}`;
const SEEK_ISO = '2026-12-18T10:00:00.000Z';
const SEEK_MS = 1797588000000; // Date.UTC(2026, 11, 18, 10, 0, 0)
const FAST = { timeout: 15_000 };

// Bytes 00 ff fe, then 'é漢' in UTF-8 (c3 a9 e6 bc a2).
const BINARY = Buffer.from([0x00, 0xff, 0xfe, 0xc3, 0xa9, 0xe6, 0xbc, 0xa2]);
const BINARY_B64 = 'AP/+w6nmvKI=';

// Markers that must never leave the module in an error or on any output.
const TOKEN_PREFIX = 'ya29.FAKE-TOKEN-SECRET-';
const DATA_TEXT = 'DATA-SECRET-payload-0123456789';
const DATA_B64 = Buffer.from(DATA_TEXT).toString('base64');
const ATTR_VALUE = 'ATTR-SECRET-value-42';
const SECRETS = ['FAKE-TOKEN-SECRET', 'DATA-SECRET', DATA_B64, 'ATTR-SECRET', 'BODY-SECRET'];

function assertClean(text, what) {
  for (const secret of SECRETS) {
    assert.ok(!String(text).includes(secret), `${what} contains a token, data, attribute value or body text`);
  }
}

// ---------- the fake Google ----------

const openServers = [];

// handler(req, res, n): req = { method, url, headers, body }, n = 1-based request number.
// responses[n - 1] is the answer of request n, so a test can end its
// connection. arrived(n) resolves once the server has had n requests: the
// server says so, and no clock is read; a request that never comes is a hang
// that the test's time limit stops, with no result. The server sends no Date
// header, whose cache would leave a timer of node:http behind (2027-01-01).
async function fakeGoogle(handler) {
  const requests = [];
  const responses = [];
  const waiting = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.sendDate = false;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rec = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(rec);
      responses.push(res);
      for (const w of waiting.splice(0)) {
        if (requests.length >= w.n) w.resolve();
        else waiting.push(w);
      }
      handler(rec, res, requests.length);
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const arrived = (n) =>
    requests.length >= n ? Promise.resolve() : new Promise((resolve) => waiting.push({ n, resolve }));
  const close = async () => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  openServers.push(close);
  return { endpoint, requests, responses, arrived, close };
}

afterEach(async () => {
  while (openServers.length) await openServers.pop()();
});

// Node's fetch (undici) keeps timers of its own, unref'd, for about half a
// second after its last request. So that no real timer outlives the tests, a
// process that used fetch waits before it ends until those timers are gone;
// async_hooks tells when each one ends. The wait decides nothing. A short
// interval keeps the process up meanwhile and wakes its event loop, which
// runs the destroy hooks only when it wakes (2027-01-01).
function watchFetchTimers(createHook) {
  const live = new Set();
  let onEnd = null;
  createHook({
    init(id, type) {
      if (type === 'Timeout' && String(new Error().stack).includes('undici')) live.add(id);
    },
    destroy(id) {
      if (live.delete(id) && live.size === 0 && onEnd) onEnd();
    },
  }).enable();
  return () => new Promise((resolve) => {
    if (live.size === 0) {
      resolve();
      return;
    }
    const stay = setInterval(() => {}, 100);
    onEnd = () => {
      onEnd = null;
      clearInterval(stay);
      resolve();
    };
  });
}

const fetchTimersGone = watchFetchTimers(createHook);
after(() => fetchTimersGone());

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

// Google's error body, with secrets echoed in it, as a hostile server might.
function googleError(status, statusText) {
  return {
    error: {
      code: status,
      message: `BODY-SECRET failed for ${TOKEN_PREFIX}echo ${DATA_TEXT} ${ATTR_VALUE}`,
      status: statusText,
    },
  };
}

const answer = (status, body) => (req, res) => send(res, status, body);
const fail = (status, statusText = 'X') => answer(status, googleError(status, statusText));
const hang = () => {}; // never answers
const destroy = (req, res) => res.socket.destroy();

// A port with nothing listening on it.
async function deadEndpoint() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

// ---------- fakes for tokens, sleep and request timeouts ----------

function fakeTokens({ reject } = {}) {
  const calls = [];
  return {
    calls,
    accessToken: async (args) => {
      calls.push({ ...args });
      if (reject) throw reject;
      return `${TOKEN_PREFIX}${calls.length}-zz`;
    },
  };
}

function fakeSleep() {
  const calls = [];
  const sleep = async (ms) => {
    calls.push(ms);
  };
  sleep.calls = calls;
  return sleep;
}

// The request timeouts of a client (createPubSub's timeoutSignal). Each request
// gets a signal of its own, made for the ms and op that the client asks for;
// none fires by itself. The test fires one when it lets that timeout happen,
// with the reason of a real timeout (2027-01-01).
function fakeTimeouts() {
  const made = [];
  const timeoutSignal = (ms, op) => {
    const controller = new AbortController();
    made.push({ ms, op, fire: () => controller.abort(new DOMException(`${op} timed out`, 'TimeoutError')) });
    return controller.signal;
  };
  const asked = () => made.map(({ ms, op }) => ({ ms, op }));
  return { made, timeoutSignal, asked };
}

// Every client gets request timeouts that only the test fires, so no real
// timeout runs in this file.
function client(endpoint, opts = {}) {
  const tokens = opts.tokens ?? fakeTokens();
  const sleep = opts.sleep ?? fakeSleep();
  const timeouts = fakeTimeouts();
  const c = createPubSub({ project: PROJECT, account: OWNER, endpoint, timeoutSignal: timeouts.timeoutSignal, ...opts, tokens, sleep });
  return { c, tokens, sleep, timeouts };
}

// A few turns of the event loop: what is already due runs (promise steps, a
// fetch whose signal has fired), with no timer and no wait on the network.
async function turns(n = 4) {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// A call whose end the test can look at, and wait for, while it runs.
function watch(promise) {
  const call = { promise, ended: false };
  call.settled = promise.then(() => { call.ended = true; }, () => { call.ended = true; });
  return call;
}

// Lets the timeout of request n happen, once the server holds that request.
// The client asks for a request's signal right before it sends it, after only
// promise steps (the fake token), so a few turns of the event loop after the
// call, or after the previous timeout, it has made one signal for each
// request, request n's for ms and op; a client stuck before that fails here,
// and does not hang. Then the test waits for the server to hold request n, or
// for the call to end, whichever comes first: the call must still be waiting.
// Then the test fires that signal and the server ends the connection. A
// client that ignored its signal then fails NETWORK, or is still waiting after
// the turns that follow, instead of hanging (2027-01-01).
async function timeOut(g, timeouts, call, n, { ms, op }) {
  await turns();
  assert.equal(timeouts.made.length, n, `one timeout signal for each request, ${n} so far`);
  assert.deepEqual(timeouts.asked()[n - 1], { ms, op }, `request ${n} has its timeout signal for ${ms} ms, of ${op}`);
  await Promise.race([g.arrived(n), call.settled]);
  await turns();
  assert.equal(call.ended, false, `${op} waits while the server holds request ${n}`);
  timeouts.made[n - 1].fire();
  g.responses[n - 1].socket?.destroy();
  await turns();
}

async function caught(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  assert.fail('expected a rejection');
}

// Expects a PubSubError with this code, and checks nothing secret is in it.
async function expectPubSubError(promise, code) {
  const err = await caught(promise);
  assert.ok(err instanceof PubSubError, `expected a PubSubError, got ${err?.name}`);
  assert.ok(err instanceof Error, 'PubSubError is an Error');
  assert.equal(err.name, 'PubSubError');
  assert.equal(err.code, code);
  assertClean(err.message, 'error message');
  assertClean(err.stack, 'error stack');
  assertClean(util.inspect(err, { depth: 10, showHidden: true }), 'inspected error');
  for (let c = err.cause, d = 0; c !== undefined && d < 10; c = c?.cause, d += 1) {
    assertClean(util.inspect(c, { depth: 10, showHidden: true }), 'error cause');
  }
  return err;
}

const json = (req) => JSON.parse(req.body);

// ---------- inboxFilter ----------

describe('inboxFilter (subscription filter syntax)', () => {
  test('a 26-char id gives attributes.to = "<id>"', () => {
    assert.equal(inboxFilter(ID), 'attributes.to = "abcdefghijklmnopqrstuvwxyz"');
    assert.equal(inboxFilter(ID2), 'attributes.to = "a234567bcdefghijklmnopqrst"');
  });

  for (const [name, bad] of [
    ['uppercase', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'],
    ['one uppercase letter', 'Abcdefghijklmnopqrstuvwxyz'],
    ['a double quote', 'abcdefghijklmnopqrstuvwxy"'],
    ['a quote breaking out', 'a" OR attributes.to != "bcd'],
    ['25 chars', 'abcdefghijklmnopqrstuvwxy'],
    ['27 chars', 'abcdefghijklmnopqrstuvwxyza'],
    ['digit 0', 'abcdefghijklmnopqrstuvwxy0'],
    ['digit 1', 'abcdefghijklmnopqrstuvwxy1'],
    ['digit 8', 'abcdefghijklmnopqrstuvwxy8'],
    ['digit 9', 'abcdefghijklmnopqrstuvwxy9'],
    ['a space', 'abcdefghijklm nopqrstuvwxy'],
    ['empty', ''],
    ['a number', 12345678901234567890123456],
    ['undefined', undefined],
    ['null', null],
  ]) {
    test(`refuses ${name} with TypeError`, () => {
      assert.throws(() => inboxFilter(bad), TypeError);
    });
  }
});

// ---------- backoffMs ----------

describe('backoffMs (retry with backoff, 1 s up to 60 s)', () => {
  test('doubles from 1000 ms and stops at 60000 ms', () => {
    for (const [attempt, ms] of [
      [0, 1000],
      [1, 2000],
      [2, 4000],
      [3, 8000],
      [5, 32000],
      [6, 60000],
      [10, 60000],
    ]) {
      assert.equal(backoffMs(attempt), ms, `backoffMs(${attempt})`);
    }
  });
});

// ---------- createPubSub options ----------

describe('createPubSub options', () => {
  const tokens = fakeTokens();
  for (const [name, opts] of [
    ['no options', undefined],
    ['empty options', {}],
    ['no project', { account: OWNER, tokens }],
    ['empty project', { project: '', account: OWNER, tokens }],
    ['no account', { project: PROJECT, tokens }],
    ['empty account', { project: PROJECT, account: '', tokens }],
    ['no tokens', { project: PROJECT, account: OWNER }],
  ]) {
    test(`${name} → TypeError`, () => {
      assert.throws(() => createPubSub(opts), TypeError);
    });
  }

  for (const ms of [45000, 45001, 60000, 0, -1]) {
    test(`pullTimeoutMs ${ms} is refused (must be > 0 and < 45000)`, () => {
      assert.throws(
        () => createPubSub({ project: PROJECT, account: OWNER, tokens, pullTimeoutMs: ms }),
        TypeError,
      );
    });
  }

  test('pullTimeoutMs 40000, 44999 and the default are accepted', () => {
    createPubSub({ project: PROJECT, account: OWNER, tokens });
    createPubSub({ project: PROJECT, account: OWNER, tokens, pullTimeoutMs: 40000 });
    createPubSub({ project: PROJECT, account: OWNER, tokens, pullTimeoutMs: 44999 });
  });
});

// ---------- request shape ----------

describe('publish request', FAST, () => {
  test('POST topics/<t>:publish with base64 data and attributes; resolves messageIds', async () => {
    const g = await fakeGoogle(answer(200, { messageIds: ['m-1', 'm-2'] }));
    const { c } = client(g.endpoint);
    const ids = await c.publish(TOPIC, [
      { data: Buffer.from('hello'), attributes: { to: ID, kind: 'notice' } },
      { data: BINARY, attributes: { to: ID2 } },
    ]);
    assert.deepEqual(ids, ['m-1', 'm-2']);
    assert.equal(g.requests.length, 1);
    const [req] = g.requests;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, `${TOPIC_PATH}:publish`);
    assert.match(req.headers['content-type'], /^application\/json\b/);
    assert.deepEqual(json(req), {
      messages: [
        { data: 'aGVsbG8=', attributes: { to: ID, kind: 'notice' } },
        { data: BINARY_B64, attributes: { to: ID2 } },
      ],
    });
  });

  test('non-ASCII binary bytes (00 ff fe ...) are sent as standard base64', async () => {
    const g = await fakeGoogle(answer(200, { messageIds: ['m-1'] }));
    const { c } = client(g.endpoint);
    await c.publish(TOPIC, [{ data: BINARY }]);
    assert.equal(json(g.requests[0]).messages[0].data, BINARY_B64);
  });

  test('a plain Uint8Array is accepted as data', async () => {
    const g = await fakeGoogle(answer(200, { messageIds: ['m-1'] }));
    const { c } = client(g.endpoint);
    await c.publish(TOPIC, [{ data: new Uint8Array([1, 2, 3]) }]);
    assert.equal(json(g.requests[0]).messages[0].data, 'AQID');
  });

  test('a message without attributes sends none (omitted or {})', async () => {
    const g = await fakeGoogle(answer(200, { messageIds: ['m-1'] }));
    const { c } = client(g.endpoint);
    await c.publish(TOPIC, [{ data: Buffer.from('x') }]);
    const m = json(g.requests[0]).messages[0];
    assert.equal(m.data, 'eA==');
    assert.ok(m.attributes === undefined || Object.keys(m.attributes).length === 0, 'no attributes');
  });
});

describe('pull request and result', FAST, () => {
  test('POST subscriptions/<s>:pull with body exactly { maxMessages: 50 } by default', async () => {
    const g = await fakeGoogle(answer(200, {}));
    const { c } = client(g.endpoint);
    await c.pull(SUB);
    const [req] = g.requests;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, `${SUB_PATH}:pull`);
    assert.match(req.headers['content-type'], /^application\/json\b/);
    assert.deepEqual(json(req), { maxMessages: 50 }); // no returnImmediately
  });

  test('maxMessages 1 and 7 are sent as given', async () => {
    const g = await fakeGoogle(answer(200, {}));
    const { c } = client(g.endpoint);
    await c.pull(SUB, { maxMessages: 1 });
    await c.pull(SUB, { maxMessages: 7 });
    assert.deepEqual(g.requests.map(json), [{ maxMessages: 1 }, { maxMessages: 7 }]);
  });

  test('{} from Google (nothing waiting) resolves to []', async () => {
    const g = await fakeGoogle(answer(200, {}));
    const { c } = client(g.endpoint);
    assert.deepEqual(await c.pull(SUB), []);
  });

  test('receivedMessages map to { ackId, messageId, publishTime, data: Buffer, attributes }', async () => {
    const g = await fakeGoogle(
      answer(200, {
        receivedMessages: [
          {
            ackId: 'ack-1',
            message: {
              data: BINARY_B64,
              attributes: { to: ID, kind: 'notice' },
              messageId: '111',
              publishTime: '2026-12-18T10:00:00.123Z',
            },
          },
          { ackId: 'ack-2', message: { messageId: '222', publishTime: '2026-12-18T10:00:01Z' } },
        ],
      }),
    );
    const { c } = client(g.endpoint);
    const got = await c.pull(SUB);
    assert.equal(got.length, 2);

    assert.equal(got[0].ackId, 'ack-1');
    assert.equal(got[0].messageId, '111');
    assert.equal(got[0].publishTime, '2026-12-18T10:00:00.123Z');
    assert.ok(Buffer.isBuffer(got[0].data), 'data is a Buffer');
    assert.deepEqual([...got[0].data], [0x00, 0xff, 0xfe, 0xc3, 0xa9, 0xe6, 0xbc, 0xa2]);
    assert.deepEqual(got[0].attributes, { to: ID, kind: 'notice' });

    assert.equal(got[1].ackId, 'ack-2');
    assert.equal(got[1].messageId, '222');
    assert.equal(got[1].publishTime, '2026-12-18T10:00:01Z');
    assert.ok(Buffer.isBuffer(got[1].data), 'absent data is a Buffer');
    assert.equal(got[1].data.length, 0);
    assert.deepEqual(got[1].attributes, {});
  });

  test('binary data round trip: what publish sends, pull gives back byte for byte', async () => {
    let stored;
    const g = await fakeGoogle((req, res) => {
      if (req.url.endsWith(':publish')) {
        stored = json(req).messages[0];
        send(res, 200, { messageIds: ['9'] });
      } else {
        send(res, 200, {
          receivedMessages: [{ ackId: 'a', message: { ...stored, messageId: '9', publishTime: SEEK_ISO } }],
        });
      }
    });
    const { c } = client(g.endpoint);
    await c.publish(TOPIC, [{ data: BINARY, attributes: { to: ID } }]);
    const [m] = await c.pull(SUB);
    assert.ok(Buffer.isBuffer(m.data), 'data is a Buffer');
    assert.ok(m.data.equals(BINARY), 'the same bytes came back');
    assert.deepEqual(m.attributes, { to: ID });
  });
});

describe('acknowledge, seek, getSubscription, createSubscription requests', FAST, () => {
  test('acknowledge: POST :acknowledge with { ackIds }, resolves undefined', async () => {
    const g = await fakeGoogle(answer(200, {}));
    const { c } = client(g.endpoint);
    assert.equal(await c.acknowledge(SUB, ['ack-1', 'ack-2']), undefined);
    const [req] = g.requests;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, `${SUB_PATH}:acknowledge`);
    assert.match(req.headers['content-type'], /^application\/json\b/);
    assert.deepEqual(json(req), { ackIds: ['ack-1', 'ack-2'] });
  });

  test('seek with a Date: POST :seek with { time: RFC 3339 UTC }', async () => {
    const g = await fakeGoogle(answer(200, {}));
    const { c } = client(g.endpoint);
    assert.equal(await c.seek(SUB, new Date(SEEK_ISO)), undefined);
    const [req] = g.requests;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, `${SUB_PATH}:seek`);
    assert.deepEqual(json(req), { time: SEEK_ISO });
  });

  test('seek with Unix milliseconds sends the same time', async () => {
    const g = await fakeGoogle(answer(200, {}));
    const { c } = client(g.endpoint);
    await c.seek(SUB, SEEK_MS);
    assert.deepEqual(json(g.requests[0]), { time: SEEK_ISO });
  });

  test('getSubscription: GET with no body, resolves Google JSON as returned', async () => {
    const sub = {
      name: `projects/${PROJECT}/subscriptions/${SUB}`,
      topic: `projects/${PROJECT}/topics/${TOPIC}`,
      filter: `attributes.to = "${ID}"`,
      ackDeadlineSeconds: 60,
      expirationPolicy: {},
    };
    const g = await fakeGoogle(answer(200, sub));
    const { c } = client(g.endpoint);
    assert.deepEqual(await c.getSubscription(SUB), sub);
    const [req] = g.requests;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, SUB_PATH);
    assert.equal(req.body, '');
  });

  test('getSubscription: 404 resolves null', async () => {
    const g = await fakeGoogle(fail(404, 'NOT_FOUND'));
    const { c } = client(g.endpoint);
    assert.equal(await c.getSubscription(SUB), null);
    assert.equal(g.requests.length, 1);
  });

  test('getSubscription: 403 still rejects PERMISSION_DENIED (only 404 is null)', async () => {
    const g = await fakeGoogle(fail(403, 'PERMISSION_DENIED'));
    const { c } = client(g.endpoint);
    await expectPubSubError(c.getSubscription(SUB), 'PERMISSION_DENIED');
  });

  test('createSubscription with filter: PUT, 60 s ack, 7-day retention, expirationPolicy {} (no ttl)', async () => {
    const created = { name: `projects/${PROJECT}/subscriptions/${SUB}`, ackDeadlineSeconds: 60 };
    const g = await fakeGoogle(answer(200, created));
    const { c } = client(g.endpoint);
    const filter = 'attributes.to = "abcdefghijklmnopqrstuvwxyz"';
    assert.deepEqual(await c.createSubscription(SUB, { topic: TOPIC, filter }), created);
    const [req] = g.requests;
    assert.equal(req.method, 'PUT');
    assert.equal(req.url, SUB_PATH);
    assert.match(req.headers['content-type'], /^application\/json\b/);
    assert.deepEqual(json(req), {
      topic: `projects/${PROJECT}/topics/${TOPIC}`,
      filter,
      ackDeadlineSeconds: 60,
      messageRetentionDuration: '604800s',
      expirationPolicy: {},
    });
  });

  test('createSubscription without filter: no filter key in the body', async () => {
    const g = await fakeGoogle(answer(200, { name: 'x' }));
    const { c } = client(g.endpoint);
    await c.createSubscription(SUB, { topic: TOPIC });
    assert.deepEqual(json(g.requests[0]), {
      topic: `projects/${PROJECT}/topics/${TOPIC}`,
      ackDeadlineSeconds: 60,
      messageRetentionDuration: '604800s',
      expirationPolicy: {},
    });
  });

  test('createSubscription: 409 → ALREADY_EXISTS, status 409, not retried', async () => {
    const g = await fakeGoogle(fail(409, 'ALREADY_EXISTS'));
    const { c, sleep } = client(g.endpoint);
    const err = await expectPubSubError(c.createSubscription(SUB, { topic: TOPIC }), 'ALREADY_EXISTS');
    assert.equal(err.status, 409);
    assert.equal(err.retryable, false);
    assert.equal(g.requests.length, 1);
    assert.deepEqual(sleep.calls, []);
  });
});

// ---------- the token and the account ----------

// Each operation once, with secrets in its data and attributes.
const OPS = [
  ['publish', TOPIC, (c) => c.publish(TOPIC, [{ data: Buffer.from(DATA_TEXT), attributes: { to: ID, note: ATTR_VALUE } }])],
  ['pull', SUB, (c) => c.pull(SUB)],
  ['acknowledge', SUB, (c) => c.acknowledge(SUB, ['ack-1'])],
  ['seek', SUB, (c) => c.seek(SUB, new Date(SEEK_ISO))],
  ['getSubscription', SUB, (c) => c.getSubscription(SUB)],
  [
    'createSubscription',
    SUB,
    (c) => c.createSubscription(SUB, { topic: TOPIC, filter: 'attributes.to = "abcdefghijklmnopqrstuvwxyz"' }),
  ],
];

const okFor = (req, res) => {
  if (req.url.endsWith(':publish')) return send(res, 200, { messageIds: ['1'] });
  if (req.method === 'GET' || req.method === 'PUT') return send(res, 200, { name: 'x' });
  return send(res, 200, {});
};

describe('token and account (access tokens, account always named)', FAST, () => {
  for (const [op, , call] of OPS) {
    test(`${op}: Bearer token in Authorization only; not in URL, query, body or other headers`, async () => {
      const g = await fakeGoogle(okFor);
      const { c } = client(g.endpoint);
      await call(c);
      assert.equal(g.requests.length, 1);
      const [req] = g.requests;
      assert.equal(req.headers.authorization, `Bearer ${TOKEN_PREFIX}1-zz`);
      assert.ok(!req.url.includes('FAKE-TOKEN'), 'token not in the URL or query');
      assert.ok(!req.url.includes('?'), 'no query string');
      assert.ok(!req.body.includes('FAKE-TOKEN'), 'token not in the body');
      for (const [name, value] of Object.entries(req.headers)) {
        if (name === 'authorization') continue;
        assert.ok(!String(value).includes('FAKE-TOKEN'), `token not in header ${name}`);
      }
    });
  }

  test('the account is passed to tokens.accessToken, with no impersonation', async () => {
    const g = await fakeGoogle(okFor);
    const { c, tokens } = client(g.endpoint);
    await c.pull(SUB);
    assert.equal(tokens.calls.length, 1);
    assert.equal(tokens.calls[0].account, OWNER);
    assert.equal(tokens.calls[0].impersonate, undefined);
  });

  test('account and impersonate are both passed to tokens.accessToken', async () => {
    const g = await fakeGoogle(okFor);
    const { c, tokens } = client(g.endpoint, { impersonate: ROBOT });
    await c.publish(TOPIC, [{ data: Buffer.from('x') }]);
    await c.acknowledge(SUB, ['a']);
    assert.equal(tokens.calls.length, 2);
    for (const call of tokens.calls) {
      assert.equal(call.account, OWNER);
      assert.equal(call.impersonate, ROBOT);
    }
  });

  test('a token is fetched for each HTTP attempt', async () => {
    const g = await fakeGoogle(fail(503, 'UNAVAILABLE'));
    const { c, tokens } = client(g.endpoint);
    await expectPubSubError(c.pull(SUB), 'UNAVAILABLE');
    assert.equal(g.requests.length, 3);
    assert.equal(tokens.calls.length, 3);
    assert.deepEqual(
      g.requests.map((r) => r.headers.authorization),
      [1, 2, 3].map((n) => `Bearer ${TOKEN_PREFIX}${n}-zz`),
    );
  });

  test('tokens.accessToken rejecting → the call rejects with that same error, no request', async () => {
    const g = await fakeGoogle(okFor);
    const boom = new Error('no token for you');
    const { c } = client(g.endpoint, { tokens: fakeTokens({ reject: boom }) });
    for (const [, , call] of OPS) {
      const err = await caught(call(c));
      assert.ok(err === boom, 'the same error object');
    }
    assert.equal(g.requests.length, 0);
  });
});

// ---------- bad input: TypeError, no request ----------

describe('bad input → TypeError and no request', FAST, () => {
  const BAD_NAMES = [
    ['2 chars', 'ab'],
    ['starts with a digit', '1abc'],
    ['starts with a dash', '-abc'],
    ['starts with goog', 'goog-topic'],
    ['starts with goog, no dash', 'googtopic'],
    ['a space', 'has space'],
    ['a slash', 'abc/def'],
    ['a path climb', 'abc/../../x'],
    ['a query', 'abc?x=1'],
    ['a hash', 'abc#x'],
    ['a colon', 'abc:publish'],
    ['non-ASCII', 'abcé'],
    ['256 chars', 'a'.repeat(256)],
    ['empty', ''],
    ['undefined', undefined],
    ['a number', 12345],
  ];

  for (const [what, name] of BAD_NAMES) {
    test(`short name with ${what} is refused by every method`, async () => {
      const g = await fakeGoogle(okFor);
      const { c } = client(g.endpoint);
      const calls = [
        () => c.publish(name, [{ data: Buffer.from('x') }]),
        () => c.pull(name),
        () => c.acknowledge(name, ['a']),
        () => c.seek(name, SEEK_MS),
        () => c.getSubscription(name),
        () => c.createSubscription(name, { topic: TOPIC }),
        () => c.createSubscription(SUB, { topic: name }),
      ];
      for (const call of calls) await assert.rejects(async () => call(), TypeError);
      assert.equal(g.requests.length, 0);
    });
  }

  test('names at the edges are accepted: 3 chars, 255 chars, all allowed signs', async () => {
    const g = await fakeGoogle(okFor);
    const { c } = client(g.endpoint);
    const long = 'a'.repeat(255);
    await c.getSubscription('abc');
    await c.getSubscription(long);
    await c.getSubscription('A1._~+%-z');
    assert.deepEqual(
      g.requests.map((r) => r.url),
      [
        `/v1/projects/${PROJECT}/subscriptions/abc`,
        `/v1/projects/${PROJECT}/subscriptions/${long}`,
        `/v1/projects/${PROJECT}/subscriptions/A1._~%2B%25-z`,
      ],
    );
  });

  test('publish: bad messages', async () => {
    const g = await fakeGoogle(okFor);
    const { c } = client(g.endpoint);
    for (const messages of [
      undefined,
      [],
      'hello',
      [{}],
      [null],
      [{ data: 'a string' }],
      [{ data: [1, 2, 3] }],
      [{ data: Buffer.from('x'), attributes: { to: 42 } }],
      [{ data: Buffer.from('ok') }, { data: 'not bytes' }],
    ]) {
      await assert.rejects(async () => c.publish(TOPIC, messages), TypeError);
    }
    assert.equal(g.requests.length, 0);
  });

  test('pull: maxMessages 0, 51, 1.5, -1, "5" refused', async () => {
    const g = await fakeGoogle(okFor);
    const { c } = client(g.endpoint);
    for (const maxMessages of [0, 51, 1.5, -1, '5']) {
      await assert.rejects(async () => c.pull(SUB, { maxMessages }), TypeError);
    }
    assert.equal(g.requests.length, 0);
  });

  test('pull: maxMessages 1 and 50 are accepted', async () => {
    const g = await fakeGoogle(okFor);
    const { c } = client(g.endpoint);
    await c.pull(SUB, { maxMessages: 1 });
    await c.pull(SUB, { maxMessages: 50 });
    assert.equal(g.requests.length, 2);
  });

  test('acknowledge: empty, not an array, empty string, non-string ids refused', async () => {
    const g = await fakeGoogle(okFor);
    const { c } = client(g.endpoint);
    for (const ackIds of [undefined, [], 'ack-1', [''], [1], ['ack-1', '']]) {
      await assert.rejects(async () => c.acknowledge(SUB, ackIds), TypeError);
    }
    assert.equal(g.requests.length, 0);
  });

  test('seek: a string, NaN, Infinity, undefined, null refused', async () => {
    const g = await fakeGoogle(okFor);
    const { c } = client(g.endpoint);
    for (const time of [SEEK_ISO, 'yesterday', NaN, Infinity, -Infinity, undefined, null]) {
      await assert.rejects(async () => c.seek(SUB, time), TypeError);
    }
    assert.equal(g.requests.length, 0);
  });

  test('createSubscription: missing options, missing topic, non-string filter refused', async () => {
    const g = await fakeGoogle(okFor);
    const { c } = client(g.endpoint);
    for (const opts of [undefined, {}, { filter: 'attributes.to = "x"' }, { topic: TOPIC, filter: 42 }]) {
      await assert.rejects(async () => c.createSubscription(SUB, opts), TypeError);
    }
    assert.equal(g.requests.length, 0);
  });
});

// ---------- error mapping and retry ----------

describe('error mapping (401, 403, 404, 409, 429, 5xx)', FAST, () => {
  for (const [status, code] of [
    [400, 'BAD_REQUEST'],
    [401, 'UNAUTHENTICATED'],
    [403, 'PERMISSION_DENIED'],
    [404, 'NOT_FOUND'],
    [409, 'ALREADY_EXISTS'],
    [412, 'BAD_REQUEST'],
  ]) {
    test(`${status} → ${code}, not retryable, exactly one request, no sleep`, async () => {
      const g = await fakeGoogle(fail(status));
      const { c, sleep } = client(g.endpoint);
      const err = await expectPubSubError(
        c.publish(TOPIC, [{ data: Buffer.from(DATA_TEXT), attributes: { note: ATTR_VALUE } }]),
        code,
      );
      assert.equal(err.status, status);
      assert.equal(err.retryable, false);
      assert.equal(g.requests.length, 1);
      assert.deepEqual(sleep.calls, []);
    });
  }

  for (const [status, code] of [
    [429, 'RATE_LIMITED'],
    [500, 'UNAVAILABLE'],
    [503, 'UNAVAILABLE'],
    [599, 'UNAVAILABLE'],
  ]) {
    // random () => 1 puts each sleep at its ceiling, backoffMs(attempt).
    test(`${status} → ${code}, retryable: 3 tries by default, sleeps 1000 then 2000 (random 1)`, async () => {
      const g = await fakeGoogle(fail(status));
      const { c, sleep } = client(g.endpoint, { random: () => 1 });
      const err = await expectPubSubError(c.pull(SUB), code);
      assert.equal(err.status, status);
      assert.equal(err.retryable, true);
      assert.equal(g.requests.length, 3);
      assert.deepEqual(sleep.calls, [1000, 2000]);
    });
  }

  // Was publish; publish is no longer retried, so a retried operation stands in.
  test('a retryable error followed by success resolves, after one sleep of 1000 (getSubscription)', async () => {
    const sub = { name: `projects/${PROJECT}/subscriptions/${SUB}` };
    const g = await fakeGoogle((req, res, n) =>
      n === 1 ? send(res, 503, googleError(503, 'UNAVAILABLE')) : send(res, 200, sub),
    );
    const { c, sleep } = client(g.endpoint, { random: () => 1 });
    assert.deepEqual(await c.getSubscription(SUB), sub);
    assert.equal(g.requests.length, 2);
    assert.deepEqual(sleep.calls, [1000]);
  });

  test('when all tries fail, the last error is the one rejected', async () => {
    const g = await fakeGoogle((req, res, n) =>
      n < 3 ? send(res, 503, googleError(503, 'UNAVAILABLE')) : send(res, 429, googleError(429, 'X')),
    );
    const { c } = client(g.endpoint);
    const err = await expectPubSubError(c.acknowledge(SUB, ['a']), 'RATE_LIMITED');
    assert.equal(err.status, 429);
  });

  test('a non-retryable error after a retryable one stops at once', async () => {
    const g = await fakeGoogle((req, res, n) =>
      n === 1 ? send(res, 500, googleError(500, 'X')) : send(res, 403, googleError(403, 'X')),
    );
    const { c, sleep } = client(g.endpoint, { attempts: 5, random: () => 1 });
    await expectPubSubError(c.pull(SUB), 'PERMISSION_DENIED');
    assert.equal(g.requests.length, 2);
    assert.deepEqual(sleep.calls, [1000]);
  });

  test('attempts 5: four sleeps, 1000 2000 4000 8000 (random 1)', async () => {
    const g = await fakeGoogle(fail(500));
    const { c, sleep } = client(g.endpoint, { attempts: 5, random: () => 1 });
    await expectPubSubError(c.pull(SUB), 'UNAVAILABLE');
    assert.equal(g.requests.length, 5);
    assert.deepEqual(sleep.calls, [1000, 2000, 4000, 8000]);
  });

  test('attempts 1: one request, no sleep', async () => {
    const g = await fakeGoogle(fail(500));
    const { c, sleep } = client(g.endpoint, { attempts: 1 });
    await expectPubSubError(c.pull(SUB), 'UNAVAILABLE');
    assert.equal(g.requests.length, 1);
    assert.deepEqual(sleep.calls, []);
  });

  test('a 2xx that is not JSON → BAD_RESPONSE, not retried', async () => {
    const g = await fakeGoogle(answer(200, `not json BODY-SECRET ${TOKEN_PREFIX}x`));
    const { c, sleep } = client(g.endpoint);
    const err = await expectPubSubError(c.publish(TOPIC, [{ data: Buffer.from('x') }]), 'BAD_RESPONSE');
    assert.equal(err.retryable, false);
    assert.equal(g.requests.length, 1);
    assert.deepEqual(sleep.calls, []);
  });

  test('pull: a 2xx that is not JSON → BAD_RESPONSE', async () => {
    const g = await fakeGoogle(answer(200, '<html>BODY-SECRET</html>'));
    const { c } = client(g.endpoint);
    await expectPubSubError(c.pull(SUB), 'BAD_RESPONSE');
  });

  for (const [op, name, call] of OPS) {
    test(`${op}: the error names the operation and ${name}, and carries no secret`, async () => {
      const g = await fakeGoogle(fail(403, 'PERMISSION_DENIED'));
      const { c } = client(g.endpoint);
      const err = await expectPubSubError(call(c), 'PERMISSION_DENIED');
      assert.ok(err.message.includes(op), `message names ${op}`);
      assert.ok(err.message.includes(name), `message names ${name}`);
    });
  }
});

// "Gave up near timeoutMs" means here: the call gave up when its own signal,
// made for that many ms, fired, and not before (2027-01-01).
describe('timeouts and network failure', FAST, () => {
  test('publish: timeoutMs fires → TIMEOUT, no status, retryable', async () => {
    const g = await fakeGoogle(hang);
    const { c, timeouts } = client(g.endpoint, { timeoutMs: 100, attempts: 1 });
    const call = watch(c.publish(TOPIC, [{ data: Buffer.from(DATA_TEXT) }]));
    await timeOut(g, timeouts, call, 1, { ms: 100, op: 'publish' });
    assert.equal(call.ended, true, 'gave up when its signal, made for timeoutMs, fired');
    const err = await expectPubSubError(call.promise, 'TIMEOUT');
    assert.equal(err.status, undefined);
    assert.equal(err.retryable, true);
  });

  test('pull uses pullTimeoutMs, not timeoutMs', async () => {
    const g = await fakeGoogle(hang);
    const { c, timeouts } = client(g.endpoint, { timeoutMs: 30000, pullTimeoutMs: 100, attempts: 1 });
    const call = watch(c.pull(SUB));
    await timeOut(g, timeouts, call, 1, { ms: 100, op: 'pull' });
    assert.equal(call.ended, true, 'gave up when its signal, made for pullTimeoutMs, fired');
    await expectPubSubError(call.promise, 'TIMEOUT');
    assert.deepEqual(timeouts.asked(), [{ ms: 100, op: 'pull' }], 'the pull asked for pullTimeoutMs, not timeoutMs');
  });

  test('getSubscription and createSubscription carry a timeout too', async () => {
    const g = await fakeGoogle(hang);
    const { c, timeouts } = client(g.endpoint, { timeoutMs: 100, attempts: 1 });
    const calls = [
      ['getSubscription', () => c.getSubscription(SUB)],
      ['createSubscription', () => c.createSubscription(SUB, { topic: TOPIC })],
      ['acknowledge', () => c.acknowledge(SUB, ['a'])],
      ['seek', () => c.seek(SUB, SEEK_MS)],
    ];
    for (const [i, [op, start]] of calls.entries()) {
      const call = watch(start());
      await timeOut(g, timeouts, call, i + 1, { ms: 100, op });
      assert.equal(call.ended, true, `${op} gave up when its signal, made for timeoutMs, fired`);
      await expectPubSubError(call.promise, 'TIMEOUT');
    }
    assert.deepEqual(timeouts.asked(), calls.map(([op]) => ({ ms: 100, op })), 'each gave up on its own timeoutMs');
    assert.equal(g.requests.length, 4);
  });

  // Was publish; publish is no longer retried, so a retried operation stands in.
  test('a timeout is retried: attempts 2 → two requests, one sleep of 1000 (getSubscription, random 1)', async () => {
    const g = await fakeGoogle(hang);
    const { c, sleep, timeouts } = client(g.endpoint, { timeoutMs: 100, attempts: 2, random: () => 1 });
    const call = watch(c.getSubscription(SUB));
    await timeOut(g, timeouts, call, 1, { ms: 100, op: 'getSubscription' });
    assert.deepEqual(sleep.calls, [1000], 'the first timeout is followed by one sleep');
    await timeOut(g, timeouts, call, 2, { ms: 100, op: 'getSubscription' });
    assert.equal(call.ended, true, 'gave up when the signal of its last try fired');
    await expectPubSubError(call.promise, 'TIMEOUT');
    assert.equal(g.requests.length, 2);
    assert.deepEqual(sleep.calls, [1000]);
  });

  // createPubSub's own timeoutSignal is AbortSignal.timeout(ms). It is stood
  // in for here, so that its signals fire only when the test says; the 40 s
  // pull timeout is in docs/design.md (2027-01-01).
  test('with no timeoutSignal given, a request asks AbortSignal.timeout for timeoutMs, a pull for pullTimeoutMs, 40 s by default', async (t) => {
    const timeouts = fakeTimeouts();
    t.mock.method(AbortSignal, 'timeout', (ms) => timeouts.timeoutSignal(ms, 'AbortSignal.timeout'));
    const g = await fakeGoogle(hang);
    const make = (opts) => createPubSub({ project: PROJECT, account: OWNER, endpoint: g.endpoint, tokens: fakeTokens(), sleep: fakeSleep(), attempts: 1, ...opts });
    const given = make({ timeoutMs: 1234, pullTimeoutMs: 4321 });
    const byDefault = make({});
    const calls = [
      [1234, () => given.publish(TOPIC, [{ data: Buffer.from('x') }])],
      [4321, () => given.pull(SUB)],
      [40000, () => byDefault.pull(SUB)],
    ];
    for (const [i, [ms, start]] of calls.entries()) {
      const call = watch(start());
      await timeOut(g, timeouts, call, i + 1, { ms, op: 'AbortSignal.timeout' });
      assert.equal(call.ended, true, `request ${i + 1} gave up when AbortSignal.timeout(${ms}) fired`);
      const err = await expectPubSubError(call.promise, 'TIMEOUT');
      assert.equal(err.retryable, true);
    }
    assert.deepEqual(timeouts.asked().map(({ ms }) => ms), [1234, 4321, 40000]);
  });

  test('connection refused → NETWORK, no status, retryable, sleeps 1000 then 2000 (pull, random 1)', async () => {
    const endpoint = await deadEndpoint();
    const { c, sleep, tokens } = client(endpoint, { random: () => 1 });
    const err = await expectPubSubError(c.pull(SUB), 'NETWORK');
    assert.equal(err.status, undefined);
    assert.equal(err.retryable, true);
    assert.equal(tokens.calls.length, 3, 'three HTTP attempts');
    assert.deepEqual(sleep.calls, [1000, 2000]);
  });

  test('socket closed without a response → NETWORK, retried (getSubscription, random 1)', async () => {
    const g = await fakeGoogle(destroy);
    const { c, sleep } = client(g.endpoint, { attempts: 2, random: () => 1 });
    const err = await expectPubSubError(c.getSubscription(SUB), 'NETWORK');
    assert.equal(err.retryable, true);
    assert.equal(g.requests.length, 2);
    assert.deepEqual(sleep.calls, [1000]);
  });
});

// ---------- publish makes one attempt only ----------

describe('publish: exactly one HTTP attempt, whatever attempts says', FAST, () => {
  const MSG = () => [{ data: Buffer.from(DATA_TEXT), attributes: { to: ID, note: ATTR_VALUE } }];

  test('reply dropped after Google read the whole request → NETWORK, one request, no sleep', async () => {
    // fakeGoogle hands the request to the handler only after the whole body is read.
    const g = await fakeGoogle(destroy);
    const { c, sleep, tokens } = client(g.endpoint);
    const err = await expectPubSubError(c.publish(TOPIC, MSG()), 'NETWORK');
    assert.equal(err.retryable, true);
    assert.equal(err.status, undefined);
    assert.equal(json(g.requests[0]).messages[0].data, DATA_B64, 'the server got the whole message');
    assert.equal(g.requests.length, 1);
    assert.equal(tokens.calls.length, 1);
    assert.deepEqual(sleep.calls, []);
  });

  test('reply dropped, with attempts 5 → still one request, no sleep', async () => {
    const g = await fakeGoogle(destroy);
    const { c, sleep } = client(g.endpoint, { attempts: 5 });
    await expectPubSubError(c.publish(TOPIC, MSG()), 'NETWORK');
    assert.equal(g.requests.length, 1);
    assert.deepEqual(sleep.calls, []);
  });

  for (const [status, code] of [
    [429, 'RATE_LIMITED'],
    [500, 'UNAVAILABLE'],
    [503, 'UNAVAILABLE'],
  ]) {
    test(`${status} → ${code} reaches the caller: one request, no sleep, even though a retry would succeed`, async () => {
      const g = await fakeGoogle((req, res, n) =>
        n === 1 ? send(res, status, googleError(status, 'X')) : send(res, 200, { messageIds: ['m-2'] }),
      );
      const { c, sleep } = client(g.endpoint, { attempts: 5 });
      const err = await expectPubSubError(c.publish(TOPIC, MSG()), code);
      assert.equal(err.status, status);
      assert.equal(err.retryable, true);
      assert.equal(g.requests.length, 1);
      assert.deepEqual(sleep.calls, []);
    });
  }

  test('timeout → TIMEOUT reaches the caller: one request, no sleep (default attempts)', async () => {
    const g = await fakeGoogle(hang);
    const { c, sleep, tokens, timeouts } = client(g.endpoint, { timeoutMs: 100 });
    const call = watch(c.publish(TOPIC, MSG()));
    await timeOut(g, timeouts, call, 1, { ms: 100, op: 'publish' });
    assert.equal(call.ended, true, 'the timeout reached the caller when its signal fired, with no second try');
    assert.equal(timeouts.made.length, 1, 'no second attempt asked for a timeout');
    const err = await expectPubSubError(call.promise, 'TIMEOUT');
    assert.equal(err.retryable, true);
    assert.equal(g.requests.length, 1);
    assert.equal(tokens.calls.length, 1);
    assert.deepEqual(sleep.calls, []);
  });

  test('connection refused → NETWORK reaches the caller: one attempt, no sleep', async () => {
    const endpoint = await deadEndpoint();
    const { c, sleep, tokens } = client(endpoint);
    const err = await expectPubSubError(c.publish(TOPIC, MSG()), 'NETWORK');
    assert.equal(err.retryable, true);
    assert.equal(tokens.calls.length, 1, 'one HTTP attempt');
    assert.deepEqual(sleep.calls, []);
  });
});

// ---------- a non-2xx whose body is cut off ----------

// Headers say 1000 bytes; 9 are sent, then the connection drops.
const cutOff = (status) => (req, res) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
  res.write('{"error":', () => res.socket.destroy());
};

describe('a response body cut off mid-way (the status decides the error)', FAST, () => {
  for (const [op, , call] of OPS) {
    test(`${op}: 403 with its body cut off → PERMISSION_DENIED, status 403, not retryable, one request`, async () => {
      const g = await fakeGoogle(cutOff(403));
      const { c, sleep } = client(g.endpoint);
      const err = await expectPubSubError(call(c), 'PERMISSION_DENIED');
      assert.equal(err.status, 403);
      assert.equal(err.retryable, false);
      assert.equal(g.requests.length, 1);
      assert.deepEqual(sleep.calls, []);
    });
  }

  for (const [op, call] of [
    ['getSubscription', (c) => c.getSubscription(SUB)],
    ['pull', (c) => c.pull(SUB)],
  ]) {
    test(`${op}: 503 with its body cut off → UNAVAILABLE, status 503, retryable, retried (random 1)`, async () => {
      const g = await fakeGoogle(cutOff(503));
      const { c, sleep } = client(g.endpoint, { random: () => 1 });
      const err = await expectPubSubError(call(c), 'UNAVAILABLE');
      assert.equal(err.status, 503);
      assert.equal(err.retryable, true);
      assert.equal(g.requests.length, 3);
      assert.deepEqual(sleep.calls, [1000, 2000]);
    });
  }

  test('getSubscription: a 200 with its body cut off stays NETWORK, retryable', async () => {
    const g = await fakeGoogle(cutOff(200));
    const { c } = client(g.endpoint, { attempts: 1 });
    const err = await expectPubSubError(c.getSubscription(SUB), 'NETWORK');
    assert.equal(err.retryable, true);
    assert.equal(g.requests.length, 1);
  });
});

// ---------- jitter ----------

// sleep before retry `attempt` = Math.round(backoffMs(attempt) * (0.5 + random() / 2)).
// Every expected number below is worked out by hand from that formula.
describe('jitter on retry sleeps', FAST, () => {
  for (const [what, random, attempts, expected] of [
    ['random 0 → half of each ceiling', () => 0, 3, [500, 1000]],
    ['random 0.5 → three quarters', () => 0.5, 3, [750, 1500]],
    ['random 1 → the ceiling', () => 1, 3, [1000, 2000]],
    // 0.50065 × 1000, 2000, 4000 = 500.65, 1001.3, 2002.6: round, not floor (500, 1001, 2002) or ceil (501, 1002, 2003)
    ['random 0.0013 → Math.round of each', () => 0.0013, 4, [501, 1001, 2003]],
    ['random 1, attempts 9 → capped at 60000', () => 1, 9, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]],
    ['random 0, attempts 9 → half the cap', () => 0, 9, [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]],
  ]) {
    test(`${what}: sleeps ${expected.join(', ')}`, async () => {
      const g = await fakeGoogle(fail(503));
      const { c, sleep } = client(g.endpoint, { attempts, random });
      await expectPubSubError(c.pull(SUB), 'UNAVAILABLE');
      assert.equal(g.requests.length, attempts);
      assert.deepEqual(sleep.calls, expected);
    });
  }

  test('random is drawn again for each sleep: 0 then 1 → 500 then 2000', async () => {
    const draws = [0, 1];
    const g = await fakeGoogle(fail(503));
    const { c, sleep } = client(g.endpoint, { random: () => draws.shift() });
    await expectPubSubError(c.pull(SUB), 'UNAVAILABLE');
    assert.deepEqual(sleep.calls, [500, 2000]);
  });

  test('default Math.random: every sleep lies within [half, all] of its ceiling', async () => {
    const ceilings = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
    const g = await fakeGoogle(fail(503));
    const all = [];
    for (let run = 0; run < 5; run++) {
      const { c, sleep } = client(g.endpoint, { attempts: 9 });
      await expectPubSubError(c.pull(SUB), 'UNAVAILABLE');
      assert.equal(sleep.calls.length, 8);
      sleep.calls.forEach((ms, i) => {
        assert.ok(Number.isInteger(ms), `sleep ${i} is a whole number of ms`);
        assert.ok(ms >= ceilings[i] / 2 && ms <= ceilings[i], `sleep ${i} (${ms}) within [${ceilings[i] / 2}, ${ceilings[i]}]`);
        all.push([ms, ceilings[i]]);
      });
    }
    // 40 sleeps all at the ceiling would mean no jitter was applied.
    assert.ok(all.some(([ms, ceiling]) => ms < ceiling), 'some sleep is below its ceiling');
  });
});

// ---------- one pull in flight per subscription ----------

// BUSY comes with no request and no wait: the call has ended a few turns of
// the event loop after it was made. A client that sends the pull instead fails
// here, and does not wait on a server that holds it (2027-01-01).
async function refusedAtOnce(promise, what) {
  const call = watch(promise);
  await turns();
  assert.equal(call.ended, true, `${what} is refused at once`);
  return call.promise;
}

describe('one pull in flight per subscription (pull loop)', FAST, () => {
  test('a second pull on the same subscription → BUSY, no request; another subscription is allowed', async () => {
    const held = [];
    const g = await fakeGoogle((req, res) => held.push(res));
    const { c } = client(g.endpoint);
    const first = c.pull(SUB);
    const err = await expectPubSubError(refusedAtOnce(c.pull(SUB), 'the second pull'), 'BUSY');
    assert.equal(err.retryable, false);
    assert.equal(err.status, undefined);
    const other = c.pull(OTHER_SUB);
    await g.arrived(2);
    assert.deepEqual(g.requests.map((r) => r.url).sort(), [
      `/v1/projects/${PROJECT}/subscriptions/${OTHER_SUB}:pull`,
      `${SUB_PATH}:pull`,
    ]);
    for (const res of held) send(res, 200, {});
    assert.deepEqual(await first, []);
    assert.deepEqual(await other, []);
    assert.equal(g.requests.length, 2);
  });

  test('after a pull resolves, a new pull on that subscription is allowed', async () => {
    const g = await fakeGoogle(answer(200, {}));
    const { c } = client(g.endpoint);
    await c.pull(SUB);
    await c.pull(SUB);
    assert.equal(g.requests.length, 2);
  });

  test('after a pull rejects, a new pull on that subscription is allowed', async () => {
    const g = await fakeGoogle((req, res, n) =>
      n === 1 ? send(res, 403, googleError(403, 'PERMISSION_DENIED')) : send(res, 200, {}),
    );
    const { c } = client(g.endpoint);
    await expectPubSubError(c.pull(SUB), 'PERMISSION_DENIED');
    assert.deepEqual(await c.pull(SUB), []);
    assert.equal(g.requests.length, 2);
  });

  test('a BUSY pull does not free the one in flight', async () => {
    const held = [];
    const g = await fakeGoogle((req, res) => held.push(res));
    const { c } = client(g.endpoint);
    const first = c.pull(SUB);
    await expectPubSubError(refusedAtOnce(c.pull(SUB), 'the second pull'), 'BUSY');
    await expectPubSubError(refusedAtOnce(c.pull(SUB), 'the third pull'), 'BUSY');
    await g.arrived(1);
    send(held[0], 200, {});
    await first;
    assert.equal(g.requests.length, 1);
  });
});

// ---------- nothing is written ----------

// Runs every operation, good and bad, against a server that echoes secrets.
// Returns what each one gave: 'ok' or the code of its error.
async function runEverything(c) {
  const outcomes = [];
  const outcome = (p) => p.then(() => 'ok', (e) => e?.code);
  for (const [, , call] of OPS) outcomes.push(await outcome(call(c)));
  outcomes.push(await outcome(c.pull(SUB)));
  return outcomes;
}

describe('the module writes nothing (never log a token or a body)', FAST, () => {
  test('console is never called, and stdout/stderr get no secret, on success and failure', async () => {
    const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'];
    const saved = Object.fromEntries(methods.map((m) => [m, console[m]]));
    const consoleCalls = [];
    const written = [];
    const outWrite = process.stdout.write;
    const errWrite = process.stderr.write;
    const record = (c) => written.push(typeof c === 'string' ? c : Buffer.from(c).toString());
    // The test runner itself writes to stdout, so stdout/stderr are checked for
    // secrets here, and for being empty in the child-process test below.
    process.stdout.write = function (c, ...rest) {
      record(c);
      return outWrite.call(process.stdout, c, ...rest);
    };
    process.stderr.write = function (c, ...rest) {
      record(c);
      return errWrite.call(process.stderr, c, ...rest);
    };
    for (const m of methods) console[m] = (...a) => consoleCalls.push(m);
    const outcomes = {};
    try {
      const good = await fakeGoogle((req, res) =>
        req.url.endsWith(':pull')
          ? send(res, 200, {
              receivedMessages: [
                { ackId: 'a', message: { data: DATA_B64, attributes: { note: ATTR_VALUE }, messageId: '1' } },
              ],
            })
          : okFor(req, res),
      );
      outcomes.good = await runEverything(client(good.endpoint).c);
      const bad = await fakeGoogle(fail(500));
      outcomes.bad = await runEverything(client(bad.endpoint).c);
      // The server holds each request; then the timeout of that request fires
      // and the connection ends. One signal for each request, in order.
      let timeouts;
      const hanging = await fakeGoogle((req, res, n) => {
        timeouts.made[n - 1]?.fire();
        res.socket.destroy();
      });
      const slow = client(hanging.endpoint, { timeoutMs: 100, pullTimeoutMs: 100, attempts: 1 });
      timeouts = slow.timeouts;
      outcomes.hanging = await runEverything(slow.c);
      outcomes.dead = await runEverything(client(await deadEndpoint()).c);
    } finally {
      process.stdout.write = outWrite;
      process.stderr.write = errWrite;
      for (const m of methods) console[m] = saved[m];
    }
    assert.deepEqual(consoleCalls, []);
    assertClean(written.join(''), 'stdout/stderr');
    // Every operation really ran, and failed where it should.
    const all = (what) => Array.from({ length: OPS.length + 1 }, () => what);
    assert.deepEqual(outcomes, { good: all('ok'), bad: all('UNAVAILABLE'), hanging: all('TIMEOUT'), dead: all('NETWORK') });
  });

  test('in a child process, stdout and stderr stay empty through every operation', { timeout: 30_000 }, async () => {
    const moduleUrl = new URL('../../core/pubsub.js', import.meta.url).href;
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD], {
      env: { ...process.env, PUBSUB_MODULE: moduleUrl },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '';
    let stderr = '';
    let results;
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('message', (m) => (results = m));
    const exitCode = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(stderr, '', 'nothing on stderr');
    assert.equal(stdout, '', 'nothing on stdout');
    assert.equal(exitCode, 0);
    // The child really ran the calls: what each one gave. Each of the three
    // tries of the hanging pull (attempts 3) gave up on its own signal, made
    // for pullTimeoutMs (150 ms, where timeoutMs is 200), while the pull still
    // waited; the refused second pull sent nothing.
    const hangingTry = { op: 'pull', ms: 150, whileWaiting: true };
    assert.deepEqual(results, {
      publish: 'ok',
      pull: 1,
      acknowledge: 'ok',
      seek: 'ok',
      getMissing: null,
      createExisting: 'ALREADY_EXISTS',
      publishFailing: 'UNAVAILABLE',
      pullHanging: 'TIMEOUT',
      busy: 'BUSY',
      hangingTimeouts: [hangingTry, hangingTry, hangingTry],
    });
  });
});

// The child: its own fake Google, every operation once, results over IPC only.
// Each request's timeout is a signal that only the child fires: its server,
// once it holds a hanging pull, fires the signals of the hanging pulls, and
// then ends the connection, so no real time decides TIMEOUT. The server sends
// no Date header, and the child ends only once fetch's own timers are gone, so
// that no real timer outlives it (watchFetchTimers above) (2027-01-01).
const CHILD = `
import http from 'node:http';
import { createHook } from 'node:async_hooks';
const { createPubSub } = await import(process.env.PUBSUB_MODULE);
const fetchTimersGone = (${watchFetchTimers})(createHook);
const SECRET = 'BODY-SECRET ya29.FAKE-TOKEN-SECRET-echo DATA-SECRET ATTR-SECRET';
const timeouts = [];
const timeoutSignal = (ms, op) => {
  const controller = new AbortController();
  timeouts.push({ ms, op, controller });
  return controller.signal;
};
let hangingFrom = Infinity; // the signals of the hanging pulls start here
let hangingEnded = false;
const r = { hangingTimeouts: [] };
const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
  res.sendDate = false;
  req.resume();
  req.on('end', () => {
    const u = req.url;
    if (u.includes('test-hang')) {
      for (const timeout of timeouts.slice(hangingFrom).filter((x) => !x.controller.signal.aborted)) {
        r.hangingTimeouts.push({ op: timeout.op, ms: timeout.ms, whileWaiting: !hangingEnded });
        timeout.controller.abort(new DOMException('pull timed out', 'TimeoutError'));
      }
      res.socket.destroy();
      return;
    }
    if (u.includes('test-failing')) return send(res, 500, { error: { code: 500, message: SECRET, status: 'INTERNAL' } });
    if (u.endsWith(':publish')) return send(res, 200, { messageIds: ['1'] });
    if (u.endsWith(':pull')) return send(res, 200, { receivedMessages: [{ ackId: 'a', message: { data: Buffer.from('DATA-SECRET').toString('base64'), attributes: { note: 'ATTR-SECRET' }, messageId: '1', publishTime: '2026-12-18T10:00:00Z' } }] });
    if (u.endsWith(':acknowledge') || u.endsWith(':seek')) return send(res, 200, {});
    if (req.method === 'GET') return send(res, 404, { error: { code: 404, message: SECRET, status: 'NOT_FOUND' } });
    if (req.method === 'PUT') return send(res, 409, { error: { code: 409, message: SECRET, status: 'ALREADY_EXISTS' } });
    send(res, 400, { error: { code: 400, message: SECRET, status: 'INVALID_ARGUMENT' } });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const endpoint = 'http://127.0.0.1:' + server.address().port;
const tokens = { accessToken: async () => 'ya29.FAKE-TOKEN-SECRET-child' };
const c = createPubSub({ project: 'my-gcp-project', account: 'owner@example.com', tokens, endpoint, timeoutMs: 200, pullTimeoutMs: 150, timeoutSignal, sleep: async () => {} });
const code = (p) => p.then(() => 'ok', (e) => e.code);
r.publish = await code(c.publish('test-topic', [{ data: Buffer.from('DATA-SECRET'), attributes: { note: 'ATTR-SECRET' } }]));
r.pull = await c.pull('test-sub').then((m) => m.length, (e) => e.code);
r.acknowledge = await code(c.acknowledge('test-sub', ['a']));
r.seek = await code(c.seek('test-sub', Date.now()));
r.getMissing = await c.getSubscription('test-sub').catch((e) => e.code);
r.createExisting = await code(c.createSubscription('test-sub', { topic: 'test-topic' }));
r.publishFailing = await code(c.publish('test-failing', [{ data: Buffer.from('DATA-SECRET') }]));
hangingFrom = timeouts.length;
const inFlight = code(c.pull('test-hang')).then((outcome) => { hangingEnded = true; return outcome; });
r.busy = await code(c.pull('test-hang'));
r.pullHanging = await inFlight;
server.closeAllConnections();
await new Promise((resolve) => server.close(resolve));
await fetchTimersGone();
process.send(r, () => process.disconnect());
`;

// ---------- guard (a former holder never talks to Pub/Sub again) ----------
// pull(subscription, { maxMessages, guard }) and
// acknowledge(subscription, ackIds, { guard }) call guard() before every HTTP
// attempt, after the token lookup and before fetch, retries included. If
// guard() throws, its error propagates at once: no request, no retry.

describe('guard on pull and acknowledge', FAST, () => {
  const GUARDED = [
    ['pull', (c, guard) => c.pull(SUB, { guard })],
    ['acknowledge', (c, guard) => c.acknowledge(SUB, ['ack-1'], { guard })],
  ];

  for (const [name, call] of GUARDED) {
    test(`${name}: guard runs before every attempt, after the token lookup and before the request`, async () => {
      const events = [];
      const g = await fakeGoogle((req, res) => {
        events.push('request');
        send(res, 503, googleError(503, 'UNAVAILABLE'));
      });
      const tokens = fakeTokens();
      const recordingTokens = {
        calls: tokens.calls,
        accessToken: async (args) => {
          events.push('token');
          return tokens.accessToken(args);
        },
      };
      const { c } = client(g.endpoint, { tokens: recordingTokens });
      await expectPubSubError(call(c, () => events.push('guard')), 'UNAVAILABLE');
      assert.deepEqual(events, ['token', 'guard', 'request', 'token', 'guard', 'request', 'token', 'guard', 'request']);
    });

    test(`${name}: a guard that throws on the first attempt: its error, no request, no retry sleep`, async () => {
      const g = await fakeGoogle(answer(200, {}));
      const { c, sleep } = client(g.endpoint);
      const lost = Object.assign(new Error('lease lost'), { code: 'HEYFLEET_LEASE_LOST' });
      const err = await caught(call(c, () => {
        throw lost;
      }));
      assert.ok(err === lost, 'the guard error itself');
      assert.equal(g.requests.length, 0);
      assert.deepEqual(sleep.calls, []);
    });

    test(`${name}: a guard that throws before a retry stops it: one request only`, async () => {
      const g = await fakeGoogle(fail(503, 'UNAVAILABLE'));
      const { c } = client(g.endpoint);
      const lost = Object.assign(new Error('lease lost'), { code: 'HEYFLEET_LEASE_LOST' });
      let calls = 0;
      const err = await caught(call(c, () => {
        calls += 1;
        if (calls >= 2) throw lost;
      }));
      assert.ok(err === lost, 'the guard error, not UNAVAILABLE');
      assert.equal(g.requests.length, 1);
    });
  }
});

// ---------- guard on publish and seek ----------
// publish(topic, messages,
// { guard }) and seek(subscription, time, { guard }) take a guard like pull
// and acknowledge: it runs after the token lookup and right before the
// request; if it throws, its error propagates at once, with no request.

describe('guard on publish and seek', FAST, () => {
  const GUARDED = [
    ['publish', (c, guard) => c.publish(TOPIC, [{ data: BINARY }], { guard }), 1, answer(200, { messageIds: ['1'] })],
    ['seek', (c, guard) => c.seek(SUB, SEEK_MS, { guard }), 3, answer(200, {})],
  ];

  for (const [name, call, attempts, ok] of GUARDED) {
    test(`${name}: guard runs after the token lookup and before the request, on every attempt`, async () => {
      const events = [];
      const g = await fakeGoogle((req, res) => {
        events.push('request');
        send(res, 503, googleError(503, 'UNAVAILABLE'));
      });
      const tokens = fakeTokens();
      const recordingTokens = {
        calls: tokens.calls,
        accessToken: async (args) => {
          events.push('token');
          return tokens.accessToken(args);
        },
      };
      const { c } = client(g.endpoint, { tokens: recordingTokens });
      await expectPubSubError(call(c, () => events.push('guard')), 'UNAVAILABLE');
      const once = ['token', 'guard', 'request'];
      assert.deepEqual(events, Array.from({ length: attempts }, () => once).flat());
    });

    test(`${name}: a guard that passes lets the request go out`, async () => {
      const g = await fakeGoogle(ok);
      const { c } = client(g.endpoint);
      let guards = 0;
      await call(c, () => { guards += 1; });
      assert.equal(guards, 1);
      assert.equal(g.requests.length, 1);
    });

    test(`${name}: a guard that throws: its error, no request, no retry sleep`, async () => {
      const g = await fakeGoogle(ok);
      const { c, sleep, tokens } = client(g.endpoint);
      const lost = Object.assign(new Error('lease lost'), { code: 'HEYFLEET_LEASE_LOST' });
      const err = await caught(call(c, () => {
        throw lost;
      }));
      assert.ok(err === lost, 'the guard error itself');
      assert.equal(tokens.calls.length, 1, 'the token was looked up first');
      assert.equal(g.requests.length, 0, 'no request');
      assert.deepEqual(sleep.calls, []);
    });
  }

  test('seek: a guard that throws before a retry stops it: one request only', async () => {
    const g = await fakeGoogle(fail(503, 'UNAVAILABLE'));
    const { c } = client(g.endpoint);
    const lost = Object.assign(new Error('lease lost'), { code: 'HEYFLEET_LEASE_LOST' });
    let calls = 0;
    const err = await caught(c.seek(SUB, SEEK_MS, {
      guard: () => {
        calls += 1;
        if (calls >= 2) throw lost;
      },
    }));
    assert.ok(err === lost, 'the guard error, not UNAVAILABLE');
    assert.equal(g.requests.length, 1);
  });
});
