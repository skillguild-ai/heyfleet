// Live test of core/pubsub.js, with measurements. Run only
// by `npm run test:live`. It uses the real Pub/Sub of HEYFLEET_LIVE_PROJECT:
// the owner's gcloud login makes and deletes the test topic and subscriptions,
// and the robot account (impersonated) publishes and pulls.
// Everything it makes is named test-<suffix>-..., and `after` deletes what this
// run created, and only that, also when a test fails: a name that already
// existed (409) or a create that failed is never adopted or deleted. Tokens
// stay in memory: they are never printed, logged or put into an assertion
// message. Assertions near a token, a message body or a batch use assert.ok
// with fixed text, as account-proof.live.js does, so a failure prints no body.
// Measurements are reported with t.diagnostic, numbers only.
// Real-time waits here are intentional (2027-01-02): this live test exercises
// real Google Pub/Sub and network round trips under `npm run test:live`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createTokenHelper } from '../../core/gcloud-tokens.js';
import { createPubSub, inboxFilter, PubSubError } from '../../core/pubsub.js';
import { requireLiveEnv } from './helpers/live-env.js';

const { project: PROJECT, robot: ROBOT } = requireLiveEnv();
const API = `https://pubsub.googleapis.com/v1/projects/${PROJECT}`;
const SETUP_TIMEOUT = 180_000;
const TEST_TIMEOUT = 300_000;
const PULL_TIMEOUT_MS = 40_000;

const SUFFIX = randomBytes(4).toString('hex');
const PREFIX = `test-${SUFFIX}`;
const TOPIC = PREFIX;
const INBOX = `${PREFIX}-inbox`; // filtered to ID
const ALL = `${PREFIX}-all`; // no filter
const EMPTY = `${PREFIX}-empty`; // filtered to an id nobody sends to
const E2E = `${PREFIX}-e2e`; // filtered to E2E_ID, for the delivery times

// What this run created (a create that succeeded), and so may delete.
let createdTopic = false;
const createdSubs = [];

// A random identity id: 26 chars of lowercase base32.
function randomId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return [...randomBytes(26)].map((b) => alphabet[b % 32]).join('');
}
const ID = randomId();
const OTHER_ID = randomId();
const EMPTY_ID = randomId();
const E2E_ID = randomId();

const helper = createTokenHelper();
let account; // the owner's gcloud account, an email (not a secret, not a token)
let owner; // client as the owner, for setup and checks
let robot; // client as the robot, for publish, pull, acknowledge
let robotOnce; // the robot with one try per call, for timing

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A plain request as the owner. The token goes into the header only, and the
// response body is returned parsed, never printed.
async function admin(method, path, body) {
  const token = await helper.accessToken({ account });
  assert.ok(typeof token === 'string' && token.length > 0, 'got an owner access token');
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json };
}

// Every name under topics or subscriptions that starts with test-<suffix> and
// that this run created. A name with the prefix that this run did not create
// (one that collided and got a 409) was never ours, so it is not counted.
async function leftovers(kind, ours) {
  const found = [];
  let pageToken = '';
  do {
    const q = `?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const { status, json } = await admin('GET', `/${kind}${q}`);
    assert.equal(status, 200, `listing ${kind}`);
    for (const item of json?.[kind] ?? []) {
      const short = item.name.split('/').pop();
      if (short.startsWith(PREFIX) && ours.includes(short)) found.push(item.name);
    }
    pageToken = json?.nextPageToken ?? '';
  } while (pageToken);
  return found;
}

// Creates a subscription through the module, waiting out a topic that Google
// does not see yet (bounded). Records the name only when the create succeeded;
// any other error, ALREADY_EXISTS included, is thrown and nothing is recorded.
async function createWithRetry(name, opts) {
  for (let i = 0; ; i++) {
    try {
      const sub = await owner.createSubscription(name, opts);
      createdSubs.push(name);
      return sub;
    } catch (e) {
      if (e?.code !== 'NOT_FOUND' || i >= 9) throw e;
      await sleep(3000);
    }
  }
}

// Pulls until a message with this nonce arrives, or the deadline passes. Hands
// every message seen to onMessage. Empty pulls prove nothing, so it keeps going.
async function pullUntil(client, sub, nonce, deadlineMs, onMessage = () => {}) {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    const got = await client.pull(sub);
    let hit;
    for (const m of got) {
      onMessage(m);
      if (m.attributes.nonce === nonce) hit = m;
    }
    if (hit) return hit;
  }
  return undefined;
}

async function ackAll(client, sub, messages) {
  if (messages.length) await client.acknowledge(sub, messages.map((m) => m.ackId));
}

before(async () => {
  const { stdout } = await promisify(execFile)('gcloud', ['config', 'get-value', 'account'], {
    timeout: 30_000,
  });
  account = stdout.trim();
  assert.ok(account.includes('@'), 'gcloud has an active account');

  owner = createPubSub({ project: PROJECT, account, tokens: helper });
  robot = createPubSub({ project: PROJECT, account, impersonate: ROBOT, tokens: helper });
  robotOnce = createPubSub({
    project: PROJECT,
    account,
    impersonate: ROBOT,
    tokens: helper,
    attempts: 1,
    pullTimeoutMs: PULL_TIMEOUT_MS,
  });

  // The topic keeps messages for a day, so a seek can bring acknowledged ones back.
  const made = await admin('PUT', `/topics/${TOPIC}`, { messageRetentionDuration: '86400s' });
  if (made.status === 200) createdTopic = true;
  assert.equal(made.status, 200, 'the test topic was created');

  await createWithRetry(INBOX, { topic: TOPIC, filter: inboxFilter(ID) });
  await createWithRetry(ALL, { topic: TOPIC });
  await createWithRetry(EMPTY, { topic: TOPIC, filter: inboxFilter(EMPTY_ID) });
  await createWithRetry(E2E, { topic: TOPIC, filter: inboxFilter(E2E_ID) });
}, { timeout: SETUP_TIMEOUT });

after(async () => {
  if (!createdTopic && createdSubs.length === 0) return; // this run made nothing
  // Only what this run created. Each delete on its own, ignoring 404 and any
  // failure: the listing below is the check that nothing of ours is left.
  for (const name of createdSubs) {
    try {
      await admin('DELETE', `/subscriptions/${name}`);
    } catch {}
  }
  if (createdTopic) {
    try {
      await admin('DELETE', `/topics/${TOPIC}`);
    } catch {}
  }
  assert.deepEqual(await leftovers('subscriptions', createdSubs), [], 'no test subscription of this run left');
  assert.deepEqual(await leftovers('topics', createdTopic ? [TOPIC] : []), [], 'no test topic of this run left');
}, { timeout: SETUP_TIMEOUT });

// ---------- subscription get and create ----------

test('getSubscription: the filter, a 60 s ack deadline, 7-day retention, no expiry', { timeout: TEST_TIMEOUT }, async () => {
  const sub = await owner.getSubscription(INBOX);
  assert.ok(sub, 'the subscription exists');
  assert.equal(sub.name, `projects/${PROJECT}/subscriptions/${INBOX}`);
  assert.equal(sub.topic, `projects/${PROJECT}/topics/${TOPIC}`);
  assert.equal(sub.filter, `attributes.to = "${ID}"`);
  assert.equal(sub.ackDeadlineSeconds, 60);
  assert.equal(sub.messageRetentionDuration, '604800s');
  assert.ok(sub.expirationPolicy && typeof sub.expirationPolicy === 'object', 'has an expirationPolicy');
  assert.equal(sub.expirationPolicy.ttl, undefined, 'the expirationPolicy has no ttl: never expires');

  const all = await owner.getSubscription(ALL);
  assert.ok(all, 'the unfiltered subscription exists');
  assert.ok(!all.filter, 'no filter on the unfiltered subscription');
});

test('getSubscription of a missing test- name resolves null', { timeout: TEST_TIMEOUT }, async () => {
  assert.equal(await owner.getSubscription(`${PREFIX}-missing`), null);
});

test('createSubscription of an existing name rejects ALREADY_EXISTS', { timeout: TEST_TIMEOUT }, async () => {
  await assert.rejects(
    owner.createSubscription(INBOX, { topic: TOPIC, filter: inboxFilter(ID) }),
    (e) => e instanceof PubSubError && e.code === 'ALREADY_EXISTS' && e.status === 409 && e.retryable === false,
  );
});

// ---------- publish, filtered pull, acknowledge ----------

test('robot: the filtered pull gets only its own message, intact; acknowledged, repeats are counted', { timeout: TEST_TIMEOUT }, async (t) => {
  const nonce = randomBytes(8).toString('hex');
  const otherNonce = randomBytes(8).toString('hex');
  const data = Buffer.concat([Buffer.from([0x00, 0xff, 0xfe]), Buffer.from('é漢'), randomBytes(16)]);

  const ids = await robot.publish(TOPIC, [
    { data, attributes: { to: ID, nonce } },
    { data: Buffer.from('not for you'), attributes: { to: OTHER_ID, nonce: otherNonce } },
  ]);
  assert.equal(ids.length, 2);

  const seen = [];
  const mine = await pullUntil(robot, INBOX, nonce, 120_000, (m) => seen.push(m));
  assert.ok(mine, 'the message for ID arrived on its inbox');
  for (const m of seen) assert.ok(m.attributes.to === ID, 'the inbox only sees messages to ID');
  assert.ok(!seen.some((m) => m.attributes.nonce === otherNonce), 'the other message never came');
  assert.ok(Buffer.isBuffer(mine.data), 'data is a Buffer');
  assert.ok(Buffer.compare(mine.data, data) === 0, 'data intact');
  assert.ok(mine.attributes.to === ID, 'attribute to intact');
  assert.ok(mine.attributes.nonce === nonce, 'attribute nonce intact');
  assert.ok(Object.keys(mine.attributes).length === 2, 'no other attributes');
  assert.ok(mine.messageId === ids[0], 'the messageId publish gave');
  assert.ok(typeof mine.publishTime === 'string' && mine.publishTime.length > 0, 'has a publishTime');

  // The acknowledge itself: it resolves without error, so Google answered 2xx.
  await assert.doesNotReject(robot.acknowledge(INBOX, seen.map((m) => m.ackId)), 'acknowledge succeeded');
  const ackedAt = Date.now();

  // Pub/Sub may redeliver even after a good acknowledge, so a repeat is
  // counted and reported, not failed on. Unacknowledged, it would come back
  // once the 60 s ack deadline passed, so watch past that, plus a margin.
  const again = [];
  let repeats = 0;
  while (Date.now() - ackedAt < 75_000) {
    for (const m of await robot.pull(INBOX)) {
      again.push(m);
      assert.ok(m.attributes.to === ID, 'the inbox only sees messages to ID');
      if (m.attributes.nonce === nonce) repeats += 1;
    }
  }
  t.diagnostic(`repeats of the acknowledged message in 75 s: ${repeats}`);
  await ackAll(robot, INBOX, again);
});

// ---------- seek ----------

test('seek: after acknowledging, a seek to before the publish brings the message back', { timeout: TEST_TIMEOUT }, async () => {
  const nonce = randomBytes(8).toString('hex');
  const before = Date.now() - 60_000; // a margin for clock skew between this Mac and Google
  await robot.publish(TOPIC, [{ data: Buffer.from('seek me'), attributes: { to: OTHER_ID, nonce } }]);

  const seen = [];
  const first = await pullUntil(robot, ALL, nonce, 120_000, (m) => seen.push(m));
  assert.ok(first, 'the message arrived on the unfiltered subscription');
  await ackAll(robot, ALL, seen);

  await owner.seek(ALL, new Date(before));

  const again = [];
  const back = await pullUntil(robot, ALL, nonce, 120_000, (m) => again.push(m));
  assert.ok(back, 'the acknowledged message came back after the seek');
  assert.ok(back.messageId === first.messageId, 'the same message');
  assert.ok(Buffer.compare(back.data, Buffer.from('seek me')) === 0, 'data intact');
  await ackAll(robot, ALL, again);
});

// ---------- measurements ----------

test('how long an empty pull waits (3 pulls, nothing waiting)', { timeout: TEST_TIMEOUT }, async (t) => {
  const times = [];
  for (let i = 1; i <= 3; i++) {
    const started = Date.now();
    const got = await robotOnce.pull(EMPTY);
    const ms = Date.now() - started;
    times.push(ms);
    assert.ok(got.length === 0, 'no unexpected messages on the empty subscription');
    assert.ok(ms <= PULL_TIMEOUT_MS + 5000, 'the pull returned within the pull timeout');
    t.diagnostic(`empty pull ${i}: ${ms} ms`);
  }
  const sorted = [...times].sort((a, b) => a - b);
  t.diagnostic(`empty pull: min ${sorted[0]} ms, median ${sorted[1]} ms, max ${sorted[2]} ms`);
});

test('end-to-end delivery time, publish to pull (3 messages)', { timeout: TEST_TIMEOUT }, async (t) => {
  const times = [];
  // Each pull's batch is stamped in that pull's own fulfilment handler, so the
  // time is when the batch came back, not when this loop got round to it.
  const stampedPull = () =>
    robotOnce.pull(E2E).then(
      (msgs) => ({ msgs, at: performance.now() }),
      (error) => ({ error }),
    );
  for (let i = 1; i <= 3; i++) {
    const nonce = randomBytes(8).toString('hex');
    // A pull is already waiting when the message is published.
    let inFlight = stampedPull();
    await sleep(2000);
    const started = performance.now(); // just before the publish call
    await robotOnce.publish(TOPIC, [
      { data: Buffer.from('timing'), attributes: { to: E2E_ID, nonce, sentAt: String(Date.now()) } },
    ]);
    const publishMs = Math.round(performance.now() - started);
    let arrivedMs;
    const seen = [];
    while (performance.now() - started < 60_000) {
      const batch = await inFlight;
      if (batch.error) throw batch.error;
      seen.push(...batch.msgs);
      if (batch.msgs.some((m) => m.attributes.nonce === nonce)) {
        arrivedMs = Math.round(batch.at - started);
        break;
      }
      inFlight = stampedPull();
    }
    await ackAll(robotOnce, E2E, seen);
    assert.ok(arrivedMs !== undefined, 'the message arrived within 60 s');
    times.push(arrivedMs);
    t.diagnostic(`delivery ${i}: publish call ${publishMs} ms, publish start to pull return ${arrivedMs} ms`);
  }
  const sorted = [...times].sort((a, b) => a - b);
  t.diagnostic(`delivery: min ${sorted[0]} ms, median ${sorted[1]} ms, max ${sorted[2]} ms`);
});
