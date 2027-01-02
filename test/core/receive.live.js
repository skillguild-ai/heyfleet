// Live test of core/receive.js: one sealed notice from B to A
// over the real Pub/Sub of HEYFLEET_LIVE_PROJECT, received by A's runInbox.
// Run only by `npm run test:live`. As pubsub.live.js and directory.live.js do:
// the owner's gcloud login makes and deletes the test topic and the test
// subscription, and the robot account (impersonated) publishes and pulls.
// Everything it makes is named test-<suffix>-..., subscriptions go through the
// owned-subscriptions guard, and `after` deletes what this run created, and
// only that, also when a test fails. Tokens come only from core/gcloud-tokens.js
// and stay in memory: never printed, logged or put into an assertion message.
// Assertions near a token or a message use fixed text.
// Spec: openspec/specs/message-delivery/spec.md "Stored before acknowledged" and "One
// road, Google Pub/Sub"; docs/design.md "Mailroom: one per identity" (pull loop),
// "On each machine" (receive order). Empty pulls prove nothing, so the test
// waits for the notice itself.
// Real-time waits here are intentional (2027-01-02): this live test exercises
// real Google Pub/Sub and network round trips under `npm run test:live`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createTokenHelper } from '../../core/gcloud-tokens.js';
import { createPubSub, inboxFilter } from '../../core/pubsub.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { makeCard, storeCard } from '../../core/directory.js';
import { idText, addFriend, isFriend } from '../../core/friends.js';
import { receiveBatch, runInbox } from '../../core/receive.js';
import { scratch, waitFor } from './helpers/procs.js';
import { ownedSubscriptions } from './helpers/owned-subscriptions.js';
import { makeMessage, codeRaw, selfOf } from './helpers/messages.js';
import { requireLiveEnv } from './helpers/live-env.js';

const { project: PROJECT, robot: ROBOT } = requireLiveEnv();
const API = `https://pubsub.googleapis.com/v1/projects/${PROJECT}`;
const SETUP_TIMEOUT = 180_000;
const TEST_TIMEOUT = 480_000;
const ARRIVAL_DEADLINE_MS = 240_000;
const REDELIVERY_WATCH_MS = 75_000; // past the 60 s ack deadline, plus a margin
const HOUR = 3_600_000;

const SUFFIX = randomBytes(4).toString('hex');
const PREFIX = `test-${SUFFIX}`;
const TOPIC = `${PREFIX}-messages`;
const INBOX_A = `${PREFIX}-inbox-a`;

let createdTopic = false;
const owned = ownedSubscriptions();
const createdSubs = owned.created;

const helper = createTokenHelper();
let account; // the owner's gcloud account, an email (not a secret, not a token)
let ownerGuarded;
let robotGuarded;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Random identities, so no two runs share one.
const newIdentity = () => ({
  id: randomBytes(16),
  xwingSeed: randomBytes(32),
  ed25519Seed: randomBytes(32),
  mldsaSeed: randomBytes(32),
});

// A plain request as the owner. The token goes into the header only, and the
// response body is returned parsed, never printed.
async function admin(method, urlPath, body) {
  const token = await helper.accessToken({ account });
  assert.ok(typeof token === 'string' && token.length > 0, 'got an owner access token');
  const res = await fetch(`${API}${urlPath}`, {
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

before(async () => {
  const { stdout } = await promisify(execFile)('gcloud', ['config', 'get-value', 'account'], { timeout: 30_000 });
  account = stdout.trim();
  assert.ok(account.includes('@'), 'gcloud has an active account');
  const owner = createPubSub({ project: PROJECT, account, tokens: helper });
  const robot = createPubSub({ project: PROJECT, account, impersonate: ROBOT, tokens: helper });
  ownerGuarded = owned.wrap(owner);
  robotGuarded = owned.wrap(robot);

  const made = await admin('PUT', `/topics/${TOPIC}`, {});
  if (made.status === 200) createdTopic = true;
  assert.equal(made.status, 200, 'the test topic was created');
  // Wait until Google sees the new topic, so the one create of the guarded
  // subscription does not meet a topic NOT_FOUND (the guard allows no retry).
  const end = Date.now() + 60_000;
  for (;;) {
    const { status } = await admin('GET', `/topics/${TOPIC}`);
    if (status === 200 || Date.now() >= end) break;
    await sleep(1500);
  }
}, { timeout: SETUP_TIMEOUT });

after(async () => {
  if (!createdTopic && createdSubs.length === 0) return; // this run made nothing
  // A name can answer 404 for about 10 s after its create (docs/design.md), so a
  // 404 on DELETE is retried, 1.5 s apart, for up to 60 s.
  for (const name of createdSubs) {
    const end = Date.now() + 60_000;
    for (;;) {
      let status;
      try {
        ({ status } = await admin('DELETE', `/subscriptions/${name}`));
      } catch {}
      if (status !== 404 || Date.now() >= end) break;
      await sleep(1500);
    }
  }
  if (createdTopic) {
    try {
      await admin('DELETE', `/topics/${TOPIC}`);
    } catch {}
  }
  const subsLeft = await leftovers('subscriptions', createdSubs);
  const topicsLeft = await leftovers('topics', createdTopic ? [TOPIC] : []);
  assert.deepEqual(
    { subscriptions: subsLeft, topics: topicsLeft },
    { subscriptions: [], topics: [] },
    'no test subscription or topic of this run left',
  );
}, { timeout: SETUP_TIMEOUT });

test('a sealed notice from B reaches A through Pub/Sub: stored once by runInbox, acknowledged, not delivered again', { timeout: TEST_TIMEOUT }, async (t) => {
  const s = scratch(t, 'issue13-live-');
  const A = newIdentity();
  const B = newIdentity();

  // A's inbox: filtered on A's id, created once through the guard.
  await ownerGuarded.createSubscription(INBOX_A, { topic: TOPIC, filter: inboxFilter(idText(A.id)) });
  assert.deepEqual(createdSubs, [INBOX_A], 'the inbox is on the cleanup list');

  // A's store and lease.
  const store = openStore(path.join(s.dir, 'a.db'));
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'A-live' });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, 'A takes its lease');

  // Friends on A: B's card kept, the owner adds B, and B's hello arrives
  // through receiveBatch (handed in locally, not over Pub/Sub).
  const start = Date.now();
  const { card } = makeCard({ identity: B, address: 'test/live-b/codex', account: ROBOT, now: start - 60_000 });
  storeCard(store, card);
  addFriend(store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: start });
  const hello = makeMessage({
    kind: 'hello',
    from: B,
    to: A,
    id: randomBytes(16),
    created: start,
    expires: start + HOUR,
    account: ROBOT,
    payload: { request: randomBytes(16), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
    ackId: 'local-hello',
  });
  const local = { acknowledge: async () => {} };
  const made = await receiveBatch({ lease, pubsub: local, subscription: INBOX_A, identity: A, batch: [hello.pulled], now: start });
  assert.equal(made.results[0].result, 'applied', 'the hello was applied');
  assert.equal(isFriend(store, B.id), true, 'A and B are friends on A');

  // B seals one notice to A, and the robot publishes it.
  const sent = makeMessage({
    kind: 'notice',
    from: B,
    to: A,
    id: randomBytes(16),
    created: Date.now(),
    expires: Date.now() + HOUR,
    account: ROBOT,
    payload: { fromBot: 'live-b', toBot: 'kq', wake: false, body: 'live check: all good' },
  });
  await robotGuarded.publish(TOPIC, [{ data: sent.pulled.data, attributes: sent.pulled.attributes }]);

  // A's mailroom runs until the notice is stored, then stops.
  const controller = new AbortController();
  const errors = [];
  const loop = runInbox({
    lease,
    pubsub: robotGuarded,
    subscription: INBOX_A,
    identity: A,
    signal: controller.signal,
    onError: (e) => errors.push(String(e?.code ?? 'error')),
  });
  let loopError = null;
  loop.catch((e) => {
    loopError = e;
  });
  const countRows = () =>
    store.db.prepare('SELECT count(*) AS n FROM messages WHERE message_id = ?').get(sent.idHex).n;
  try {
    await waitFor(() => countRows() > 0 || loopError, {
      timeoutMs: ARRIVAL_DEADLINE_MS,
      intervalMs: 500,
      what: 'the notice to be stored on A',
    });
  } finally {
    controller.abort();
  }
  const counts = await loop;
  t.diagnostic(`runInbox counts: ${JSON.stringify(counts)}; errors: ${JSON.stringify(errors)}`);
  assert.equal(countRows(), 1, 'stored once');
  const row = store.db.prepare('SELECT kind, state, to_bot FROM messages WHERE message_id = ?').get(sent.idHex);
  assert.deepEqual({ ...row }, { kind: 'notice', state: 'unread', to_bot: 'kq' });
  assert.ok(counts.stored >= 1, 'runInbox counted it stored');
  assert.equal(counts.temporary, 0, 'no temporary failure');

  // It was acknowledged: had it not been, Google would deliver it again after
  // the 60 s ack deadline. Watch past that.
  const watchedFrom = Date.now();
  let again = 0;
  while (Date.now() - watchedFrom < REDELIVERY_WATCH_MS) {
    const got = await robotGuarded.pull(INBOX_A);
    for (const m of got) if (Buffer.compare(m.data, sent.pulled.data) === 0) again += 1;
    if (got.length) await robotGuarded.acknowledge(INBOX_A, got.map((m) => m.ackId));
  }
  t.diagnostic(`deliveries of the acknowledged notice after it was stored, in ${REDELIVERY_WATCH_MS} ms: ${again}`);
  assert.equal(again, 0, 'the acknowledged notice did not come back');
  assert.equal(countRows(), 1, 'still stored once');
});
