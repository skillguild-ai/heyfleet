// Live test of core/directory.js: a newcomer reads old cards.
// Run only by `npm run test:live`. It uses the real Pub/Sub of the project
// in HEYFLEET_LIVE_PROJECT (with robot HEYFLEET_LIVE_ROBOT), as pubsub.live.js does: the owner's gcloud login makes and
// deletes the test topic and the test subscription (setup uses the owner's
// login to create subscriptions, docs/design.md "Google Cloud layout"), and the
// robot account (impersonated) publishes and pulls.
// Everything it makes is named test-<suffix>-..., and `after` deletes what this
// run created, and only that, also when a test fails: a name that already
// existed (409) or a create that failed is never adopted or deleted. Tokens
// stay in memory: they are never printed, logged or put into an assertion
// message. Assertions near a token or a card use fixed text.
// Spec: openspec/specs/identity-and-friends/spec.md, scenario "Newcomer reads old
// cards"; docs/design.md: the directory topic keeps 31 days, a newcomer's
// subscription seeks back 31 days, and empty pulls prove nothing, so the test
// waits for the expected card itself.
// Real-time waits here are intentional (2027-01-02): this live test exercises
// real Google Pub/Sub and network round trips under `npm run test:live`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createTokenHelper } from '../../core/gcloud-tokens.js';
import { createPubSub } from '../../core/pubsub.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { friendCode } from '../../core/friend-code.js';
import { idText } from '../../core/friends.js';
import {
  cardKeys,
  getCard,
  joinDirectory,
  publishCard,
  readDirectory,
} from '../../core/directory.js';
import { scratch } from './helpers/procs.js';
import { ownedSubscriptions } from './helpers/owned-subscriptions.js';
import { requireLiveEnv } from './helpers/live-env.js';

const { project: PROJECT, robot: ROBOT } = requireLiveEnv();
const API = `https://pubsub.googleapis.com/v1/projects/${PROJECT}`;
const SETUP_TIMEOUT = 180_000;
const TEST_TIMEOUT = 420_000;
const CARD_DEADLINE_MS = 240_000;
const DIRECTORY_RETENTION = '2678400s'; // 31 days

const SUFFIX = randomBytes(4).toString('hex');
const PREFIX = `test-${SUFFIX}`;
const TOPIC = `${PREFIX}-directory`;
const DIR_B = `${PREFIX}-dir-b`;

// What this run created (a create that succeeded), and so may delete.
// Subscriptions go through the guard (helpers/owned-subscriptions.js): a name
// is listed only once its create answered, before any later step can fail; a
// 409 or a name that already exists fails the test and is never sought,
// pulled or deleted.
let createdTopic = false;
const owned = ownedSubscriptions();
const createdSubs = owned.created;

const helper = createTokenHelper();
let account; // the owner's gcloud account, an email (not a secret, not a token)
let owner; // client as the owner, for setup
let robot; // client as the robot, for publish, pull, acknowledge
let ownerGuarded; // the same clients through the guard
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

// Every name under topics or subscriptions that starts with test-<suffix> and
// that this run created.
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
  const { stdout } = await promisify(execFile)('gcloud', ['config', 'get-value', 'account'], {
    timeout: 30_000,
  });
  account = stdout.trim();
  assert.ok(account.includes('@'), 'gcloud has an active account');

  owner = createPubSub({ project: PROJECT, account, tokens: helper });
  robot = createPubSub({ project: PROJECT, account, impersonate: ROBOT, tokens: helper });
  ownerGuarded = owned.wrap(owner);
  robotGuarded = owned.wrap(robot);

  // The directory topic keeps messages 31 days, so a seek brings back cards
  // published before the subscription existed.
  const made = await admin('PUT', `/topics/${TOPIC}`, { messageRetentionDuration: DIRECTORY_RETENTION });
  if (made.status === 200) createdTopic = true;
  assert.equal(made.status, 200, 'the test topic was created');
}, { timeout: SETUP_TIMEOUT });

after(async () => {
  if (!createdTopic && createdSubs.length === 0) return; // this run made nothing
  // A name looked up (404) before it was created can answer 404 for about
  // 10 s after the create (tested 2026-12-19), DELETE included. So a 404
  // is retried, 1.5 s apart, for up to 60 s.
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
  // Both checks run before either is asserted, so a leftover subscription
  // does not hide a leftover topic.
  const subsLeft = await leftovers('subscriptions', createdSubs);
  const topicsLeft = await leftovers('topics', createdTopic ? [TOPIC] : []);
  assert.deepEqual(
    { subscriptions: subsLeft, topics: topicsLeft },
    { subscriptions: [], topics: [] },
    'no test subscription or topic of this run left',
  );
}, { timeout: SETUP_TIMEOUT });

function openWithLease(s, name, holder) {
  const store = openStore(path.join(s.dir, name));
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, `${holder} takes its lease`);
  return { store, lease };
}

test('newcomer reads old cards: B joins after A published, seeks back and keeps A card', { timeout: TEST_TIMEOUT }, async (t) => {
  const s = scratch(t, 'issue10-live-');
  const A = newIdentity();
  const B = newIdentity();
  const a = openWithLease(s, 'a.db', 'A');
  const b = openWithLease(s, 'b.db', 'B');

  // A publishes its card before B exists.
  const published = await publishCard({
    lease: a.lease,
    pubsub: robotGuarded,
    identity: A,
    address: 'test/live-a/claude-code',
    account: ROBOT,
    topic: TOPIC,
  });
  assert.match(published.messageId, /^[0-9a-f]{32}$/);

  // B joins through the guard: its get must answer 404 and its create 200, or
  // the test fails without seeking; the name is listed once the create answered.
  const joined = await joinDirectory({
    pubsub: ownerGuarded,
    store: b.store,
    subscription: DIR_B,
    self: B.id,
    topic: TOPIC,
  });
  assert.deepEqual(joined, { created: true, sought: true });
  assert.deepEqual(createdSubs, [DIR_B], 'the name is on the cleanup list');

  // A GET by a name that answered 404 before the create can keep answering
  // 404 for about 10 s after it (tested 2026-12-19), so wait for it.
  let sub = null;
  const seen = Date.now() + 60_000;
  while (!sub && Date.now() < seen) {
    sub = await ownerGuarded.getSubscription(DIR_B);
    if (!sub) await sleep(1500);
  }
  assert.ok(sub, 'the directory subscription exists');
  assert.equal(sub.topic, `projects/${PROJECT}/topics/${TOPIC}`);
  assert.ok(!sub.filter, 'no filter on the directory subscription');

  // Empty pulls prove nothing after a seek: read until A's card is kept.
  const end = Date.now() + CARD_DEADLINE_MS;
  let got = null;
  let rounds = 0;
  while (!got && Date.now() < end) {
    const out = await readDirectory({ lease: b.lease, pubsub: robotGuarded, subscription: DIR_B });
    rounds += 1;
    assert.equal(out.refused, 0, 'no card refused');
    got = getCard(b.store, { id: A.id });
  }
  t.diagnostic(`readDirectory rounds until A's card was kept: ${rounds}`);
  assert.ok(got, "A's card reached B within the deadline");

  const now = Date.now();
  const onB = getCard(b.store, { id: A.id }, { now });
  const onA = getCard(a.store, { id: A.id }, { now });
  assert.ok(onA, 'A kept its own card when it published');
  assert.deepEqual(onB, onA, "B keeps exactly A's card");
  assert.equal(onB.messageId, published.messageId);
  assert.equal(onB.created, published.created);
  assert.equal(onB.expires, published.expires);
  assert.equal(onB.id, idText(A.id));
  assert.equal(onB.code, friendCode({ id: A.id, ...cardKeys(A) }));
  assert.equal(onB.address, 'test/live-a/claude-code');
  assert.equal(onB.account, ROBOT);
  assert.equal(onB.stale, false);
  assert.equal(getCard(b.store, { code: onB.code }, { now }).id, idText(A.id));
});
