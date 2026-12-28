// The directory of cards (docs/design.md "Google Cloud layout", "Mailroom: one
// per identity" Cards, "Wire format v1"; spec identity-and-friends "Cards
// help find each other and grant nothing").
//
// - Topic `directory`, 31-day topic retention. Per identity a subscription
//   dir-<id>, no filter, no expiry. A newcomer's subscription seeks back 31
//   days, so it reads cards published before it joined.
// - The mailroom publishes its card and refreshes it every 24 h while it
//   runs. A card lives at most 30 days (wire.js checks it).
// - A card is checked against the keys it carries, and its friend code is
//   recomputed. It is kept only as a candidate, in the `cards` table: it
//   never touches `friends`, so it makes no one a friend, reaches no chat and
//   unpins nothing.
// - For each identity id the card with the newest `created` wins; on equal
//   `created`, the larger message id, so every machine keeps the same one.
// - A kept card at or after its expiry is shown as stale, and kept.
// - Cards carry no token, so the audit records their account as a label
//   only (OUTCOMES.LABEL_ONLY), apart from what was done with the card.
// - The attribute `takes` says what the card's side takes: words with commas
//   between them, `long` for a text over 500 characters (2026-12-25). It is not
//   signed and grants nothing; a version from before ignores it.
//
// Pub/Sub message of a card: attributes { v: '1', k: 'card', takes }; data =
// bytes signed ‖ bytes Ed25519 signature ‖ bytes ML-DSA-65 signature.

import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeSigned, decodeSigned, MAX_CARD_LIFETIME_MS } from './wire.js';
import { signBoth, verifyBoth } from './signature.js';
import { deriveKeyPair } from './xwing.js';
import { friendCode } from './friend-code.js';
import { idText } from './friends.js';
import { resolveIdentity } from './identity.js';
import { refusal } from './errors.js';
import { inTransaction } from './store.js';
import { LEASE_LOST } from './lease.js';
import { pin, bindPubSub } from './pinned.js';
import { OUTCOMES } from './account-proof.js';
import { subscriptionProblems, projectOf } from './subscriptions.js';
import { DIRECTORY_TOPIC, normAddressPart } from './pubsub.js';
import { parseVersion, resolveOwnVersion, VERSION_ATTR } from './version.js';

const DAY = 86_400_000;
export { DIRECTORY_TOPIC };
export const DIRECTORY_SEEK_BACK_MS = 31 * DAY;
export const CARD_REFRESH_MS = DAY;
export const CARD_LIFETIME_MS = MAX_CARD_LIFETIME_MS;
// A running mailroom makes its card new every day: a card younger than two
// refreshes belongs to an app that is in use.
export const CARD_IN_USE_MS = 2 * CARD_REFRESH_MS;
export const SIGNATURE = 'HEYFLEET_SIGNATURE';

const ID = 16;
const ED_SIG = 64;
const ML_SIG = 3309;
const ZERO_ID = Buffer.alloc(ID);
const ATTRIBUTES = Object.freeze({ v: '1', k: 'card' });
// What this version's card says: long texts, and jobs (2026-12-25).
const TAKES = 'long,jobs';
const ID_TEXT = /^[a-z2-7]{26}$/;

const format = (message) => refusal('HEYFLEET_FORMAT', message);
const hex = (value) => Buffer.from(value).toString('hex');

function idOf(id, name = 'id') {
  if (typeof id === 'string') {
    if (!ID_TEXT.test(id)) throw new TypeError(`${name} must be 16 bytes or 26 lowercase base32 characters`);
    return id;
  }
  if (!(id instanceof Uint8Array) || id.length !== ID) {
    throw new TypeError(`${name} must be 16 bytes or 26 lowercase base32 characters`);
  }
  return idText(id);
}

export function directorySubscription(id) {
  return `dir-${idOf(id)}`;
}

export function cardKeys(identity) {
  const { publicKey } = deriveKeyPair(identity?.xwingSeed);
  const ed = createPrivateKey({ key: identity?.ed25519Seed, format: 'raw-private', asymmetricKeyType: 'ed25519' });
  const ml = createPrivateKey({ key: identity?.mldsaSeed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65' });
  return {
    x25519: Buffer.from(publicKey.subarray(1184)),
    mlkem: Buffer.from(publicKey.subarray(0, 1184)),
    ed25519: createPublicKey(ed).export({ format: 'raw-public' }),
    mldsa: createPublicKey(ml).export({ format: 'raw-public' }),
  };
}

// ------------------------------------------------------------ the message

function frame(parts) {
  return Buffer.concat(
    parts.flatMap((part) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(part.length);
      return [length, part];
    }),
  );
}

function unframe(data) {
  const parts = [];
  let at = 0;
  while (at < data.length) {
    if (at + 4 > data.length) throw format('card data ends early');
    const length = data.readUInt32BE(at);
    at += 4;
    if (at + length > data.length) throw format('card data ends early');
    parts.push(data.subarray(at, at + length));
    at += length;
    if (parts.length > 3) throw format('extra bytes after the card signatures');
  }
  if (parts.length !== 3) throw format('card data must hold signed bytes and two signatures');
  return parts;
}

export function makeCard({ identity, address, account, now = Date.now(), lifetimeMs = CARD_LIFETIME_MS, messageId, takes = TAKES, version, versionBaseUrl } = {}) {
  identity = resolveIdentity(identity);
  const keys = cardKeys(identity);
  const signed = encodeSigned({
    kind: 'card',
    from: identity.id,
    to: ZERO_ID,
    id: messageId ?? randomBytes(ID),
    created: now,
    expires: now + lifetimeMs,
    account,
    payload: { address, ...keys },
  });
  const signatures = signBoth(signed, { ed25519: identity.ed25519Seed, mldsa: identity.mldsaSeed });
  const data = frame([signed, signatures.ed25519, signatures.mldsa]);
  const ownVersion = resolveOwnVersion({ version, versionBaseUrl });
  const attributes = {
    ...ATTRIBUTES,
    ...(takes === null ? {} : { takes }),
    ...(ownVersion !== null ? { [VERSION_ATTR]: ownVersion } : {}),
  };
  return { data, attributes, card: readCard({ data, attributes }) };
}

export function readCard({ data, attributes } = {}) {
  if (!(data instanceof Uint8Array)) throw format('card data must be bytes');
  if (attributes?.v !== ATTRIBUTES.v) throw format('attribute v must be 1');
  if (attributes?.k !== ATTRIBUTES.k) throw format('attribute k must be card');
  if (attributes.to !== undefined) throw format('a card must have no to attribute');
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const [signed, ed25519, mldsa] = unframe(buffer);
  if (ed25519.length !== ED_SIG || mldsa.length !== ML_SIG) throw format('card signatures have the wrong length');
  const message = decodeSigned(signed);
  // decodeSigned already refuses a card whose field 4 is not all zero.
  if (message.kind !== 'card') throw format('expected a card');
  const { address, ...keys } = message.payload;
  if (!verifyBoth(signed, { ed25519, mldsa }, keys)) {
    throw refusal(SIGNATURE, 'card signatures do not verify against its own keys');
  }
  return {
    id: idText(message.from),
    idBytes: Buffer.from(message.from),
    code: friendCode({ id: message.from, ...keys }),
    messageId: hex(message.id),
    address,
    account: message.account,
    created: message.created,
    expires: message.expires,
    keys,
    takes: typeof attributes.takes === 'string' ? attributes.takes : null,
    version: parseVersion(attributes[VERSION_ATTR]),
    data: Buffer.from(buffer),
  };
}

// -------------------------------------------------------------- the store

// Rows were checked when they were stored; they are read back the same way.
// A row that an older version stored and that is refused now (the rule for the
// account label came on 2026-12-22) counts as no card: null.
function fromRow(row) {
  try {
    return readCard({ data: row.data, attributes: ATTRIBUTES });
  } catch (error) {
    if (error?.code === 'HEYFLEET_FORMAT') return null;
    throw error;
  }
}

export function storeCard(store, card) {
  return inTransaction(store, () => {
    const row = store.db.prepare('SELECT data, takes, version FROM cards WHERE id = ?').get(card.id);
    const kept = row ? fromRow(row) : null;
    // The words and version, each after the message id of the card they came with.
    const prefix = `${card.messageId} `;
    const takes = `${prefix}${card.takes ?? ''}`;
    const version = `${prefix}${parseVersion(card.version) ?? ''}`;
    if (kept) {
      if (kept.messageId === card.messageId) {
        // An older program stored it without its words or version: backfill only what is missing.
        const needTakes = !(typeof row.takes === 'string' && row.takes.startsWith(prefix));
        const needVersion = !(typeof row.version === 'string' && row.version.startsWith(prefix));
        if (needTakes || needVersion) {
          store.db
            .prepare('UPDATE cards SET takes = ?, version = ? WHERE id = ?')
            .run(needTakes ? takes : row.takes, needVersion ? version : row.version, card.id);
        }
        return { outcome: 'duplicate' };
      }
      const newer =
        card.created > kept.created || (card.created === kept.created && card.messageId > kept.messageId);
      if (!newer) return { outcome: 'superseded' };
    }
    store.db
      .prepare(
        `INSERT INTO cards (id, created, expires, data, takes, version) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET created = excluded.created,
           expires = excluded.expires, data = excluded.data, takes = excluded.takes, version = excluded.version`,
      )
      .run(card.id, card.created, card.expires, card.data, takes, version);
    return { outcome: 'stored' };
  });
}

function view(card, now) {
  const { id, code, messageId, address, account, created, expires, keys } = card;
  return { id, code, messageId, address, account, created, expires, stale: now >= expires, keys };
}

export function getCard(store, { id, code } = {}, { now = Date.now() } = {}) {
  if (id !== undefined) {
    const row = store.db.prepare('SELECT data FROM cards WHERE id = ?').get(idOf(id));
    const card = row ? fromRow(row) : null;
    return card ? view(card, now) : null;
  }
  if (typeof code !== 'string') throw new TypeError('getCard needs an id or a code');
  const wanted = code.toUpperCase();
  for (const row of store.db.prepare('SELECT data FROM cards').all()) {
    const card = fromRow(row);
    if (card?.code === wanted) return view(card, now);
  }
  return null;
}

// Whether the newest card of this friend has the word (`long` for a text over
// 500 characters, `jobs` for a job and the kind `end`, 2026-12-25). The column names the card that the words came
// with: an older program that stores a newer card leaves the column as it was,
// and then the friend counts as an older version until the words are learned.
function takesWord(store, id, word) {
  const row = store.db
    .prepare('SELECT c.data, c.takes, f.code FROM cards c JOIN friends f ON f.id = c.id WHERE c.id = ? AND f.state = ?')
    .get(typeof id === 'string' ? id : idText(id), 'friend');
  if (typeof row?.takes !== 'string') return false;
  const card = fromRow(row);
  const space = row.takes.indexOf(' ');
  if (space < 0) return false;
  const messageId = row.takes.slice(0, space);
  const words = row.takes.slice(space + 1).split(',');
  return card?.code === row.code && card.messageId === messageId && words.includes(word);
}

export const takesLong = (store, id) => takesWord(store, id, 'long');
export const takesJobs = (store, id) => takesWord(store, id, 'jobs');

// The version observation recorded on the stored card for `id` matching `code`,
// or null when no matching card was recorded by a version-aware program.
export function cardVersion(store, id, code) {
  const row = store.db
    .prepare('SELECT data, version FROM cards WHERE id = ?')
    .get(typeof id === 'string' ? id : idText(id));
  if (typeof row?.version !== 'string') return null;
  const card = fromRow(row);
  if (!card || card.code !== code) return null;
  const prefix = `${card.messageId} `;
  if (!row.version.startsWith(prefix)) return null;
  const raw = row.version.slice(prefix.length);
  return { version: parseVersion(raw) ?? '', created: card.created };
}

// Whether a current card here is not the one its words or version were recorded
// for: an older program stored it. Then the mailroom reads the directory again,
// once (2026-12-25, extended for cards.version on 2026-12-28).
export function missesWords(store, now) {
  for (const row of store.db.prepare('SELECT data, takes, version FROM cards WHERE expires > ?').all(now)) {
    const card = fromRow(row);
    if (!card) continue;
    const prefix = `${card.messageId} `;
    if (!(typeof row.takes === 'string' && row.takes.startsWith(prefix))) return true;
    if (!(typeof row.version === 'string' && row.version.startsWith(prefix))) return true;
  }
  return false;
}

export function listCards(store, { now = Date.now() } = {}) {
  return store.db
    .prepare('SELECT data FROM cards')
    .all()
    .map(fromRow)
    .filter((card) => card !== null)
    .map((card) => view(card, now))
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// --------------------------------------------------------- the directory

export const SUBSCRIPTION = 'HEYFLEET_SUBSCRIPTION';

// An existing subscription is used only when it is the directory's own, by
// the one full check of core/subscriptions.js: its name and topic in the
// project, pull delivery, not detached, no filter, never expiring, the
// designed ack deadline and retention. Anything else (say, an inbox under the
// directory's name, or a topic of the same name in another project) would be
// sought back and its messages refused and acknowledged as bad cards.
function checkSubscription(sub, subscription, topic, project) {
  const wrong = subscriptionProblems(sub, { project: project ?? projectOf(sub?.name), name: subscription, topic });
  if (wrong.length > 0) {
    throw refusal(SUBSCRIPTION, `subscription ${subscription} is not a directory subscription: ${wrong.join('; ')}`);
  }
}

// The store's record that the first seek of this subscription finished, and
// a durable marker persisted before creating a subscription so a retry after
// a failed seek still catches up even when older peer cards are in the store.
// The pending marker is scoped by project as well as subscription and topic so
// another project cannot consume or clear it.
const soughtKey = (subscription, topic = DIRECTORY_TOPIC) =>
  topic === DIRECTORY_TOPIC ? `directory-sought:${subscription}` : `directory-sought:${subscription}:${topic}`;
const pendingSeekKey = (subscription, topic = DIRECTORY_TOPIC, project) =>
  `directory-seek-pending:${project ?? ''}:${subscription}:${topic}`;

// As core/publisher.js REFUSED_STATUS, only HTTP statuses that prove
// Google definitely refused the request (never HTTP 499 client-cancelled or
// 5xx). 409 is missing here: the subscription is there (ALREADY_EXISTS), and
// joinDirectory handles that before it asks this. Without an HTTP status, only
// TokenError, definite auth/permission/not-found/rate-limit codes, or offline
// network codes are definite refusals.
const DEFINITE_HTTP_REFUSED = new Set([400, 401, 403, 404, 413, 429]);
const DEFINITE_NO_STATUS = new Set(['UNAUTHENTICATED', 'PERMISSION_DENIED', 'NOT_FOUND', 'RATE_LIMITED']);
const OFFLINE_NETWORK = new Set(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);

function definitelyNotCreated(error) {
  if (error?.afterRetry) return false;
  if (error?.name === 'TokenError') return true;
  if (typeof error?.status === 'number') return DEFINITE_HTTP_REFUSED.has(error.status);
  if (DEFINITE_NO_STATUS.has(error?.code)) return true;
  if (error?.code === 'NETWORK' && OFFLINE_NETWORK.has(error?.networkCode)) return true;
  return false;
}

// The newest current card of another identity with this address, or null
// (docs/design.md "On each machine"). inUse: another computer made it. This
// computer's own old card, from before ~/.heyfleet was deleted, was never made
// again, so it is older than the seek back of the setup that came after. Reads
// store.db only. A row that cannot be read counts as no card: it must not
// stop setup or doctor. No id: the store was kept, its identity was not.
export function sameAddressCard({ db }, { id, address, topic = DIRECTORY_TOPIC }, { now = Date.now() } = {}) {
  const norm = (value) => value.split('/').map(normAddressPart).join('/');
  const own = id === undefined ? null : idOf(id);
  let newest = null;
  for (const row of db.prepare('SELECT data FROM cards WHERE id IS NOT ?').all(own)) {
    let card;
    try {
      card = view(fromRow(row), now);
    } catch {
      continue;
    }
    if (card.stale || norm(card.address) !== norm(address)) continue;
    if (newest === null || card.created > newest.created) newest = card;
  }
  if (newest === null) return null;
  let sought = null;
  try {
    sought = own && db.prepare('SELECT value FROM state WHERE key = ?').get(soughtKey(directorySubscription(own), topic));
  } catch {
    // a store from before the state table: the moment is not known
  }
  const inUse = Boolean(sought) && newest.created > Number(sought.value) && now - newest.created < CARD_IN_USE_MS;
  return { address: newest.address, created: newest.created, expires: newest.expires, inUse };
}

export async function joinDirectory({
  pubsub,
  store,
  subscription,
  self,
  topic = DIRECTORY_TOPIC,
  project,
  now = Date.now(),
  sleep = delay,
  existsWaitMs = 30_000,
  existsPollMs = 1000,
} = {}) {
  const selfId = idOf(self, 'self');
  const key = soughtKey(subscription, topic);
  const pendingKey = pendingSeekKey(subscription, topic, project);
  let created = false;
  let existing = await pubsub.getSubscription(subscription);
  if (existing === null) {
    const hadPending = store.getState(pendingKey) !== null;
    store.setState(pendingKey, '1');
    try {
      await pubsub.createSubscription(subscription, { topic });
      created = true;
    } catch (error) {
      if (error?.code !== 'ALREADY_EXISTS') {
        if (!hadPending && definitelyNotCreated(error)) {
          store.db.prepare('DELETE FROM state WHERE key = ?').run(pendingKey);
        }
        throw error;
      }
      // Clear pending only on a clean first-attempt 409 (another process
      // already owned the subscription); keep pending when 409 followed a
      // retried uncertain PUT (`afterRetry`) or an earlier pending create.
      if (!hadPending && !error?.afterRetry) {
        store.db.prepare('DELETE FROM state WHERE key = ?').run(pendingKey);
      }
      // After a lookup answered 404, Google can answer 404 for about 10 s
      // after the create (docs/design.md), so the read is retried for a while.
      for (let waited = 0; ; waited += existsPollMs) {
        existing = await pubsub.getSubscription(subscription);
        if (existing !== null) break;
        if (waited + existsPollMs > existsWaitMs) {
          throw refusal(SUBSCRIPTION, `subscription ${subscription} exists but could not be read`);
        }
        await sleep(existsPollMs);
      }
    }
  }
  if (!created) checkSubscription(existing, subscription, topic, project);
  // Seek back once per subscription: the store records when the first seek
  // finished, so a repeat run does not replay cards already read. A newly
  // created subscription (or a retry whose pending seek was persisted before
  // creation) always seeks back, even when older cards remain in the store.
  const pending = store.getState(pendingKey) !== null;
  const done = store.getState(key) !== null;
  const others = store.db.prepare('SELECT count(*) AS n FROM cards WHERE id != ?').get(selfId).n;
  const sought = created || pending || (!done && others === 0);
  if (sought) {
    await pubsub.seek(subscription, now - DIRECTORY_SEEK_BACK_MS);
    inTransaction(store, () => {
      store.setState(key, String(now));
      store.db.prepare('DELETE FROM state WHERE key = ?').run(pendingKey);
    });
  }
  return { created, sought };
}

const isRefusal = (error) => typeof error?.code === 'string' && error.code.startsWith('HEYFLEET_') && error.code !== LEASE_LOST;

function commitPinned(lease, stillMine, fn) {
  return lease.commit((store) => {
    stillMine();
    return fn(store);
  });
}

// Reads the directory until idle: `emptyPulls` empty pulls in a row. That is
// "caught up" in the sense of idle only. An empty pull does not prove that
// every card has arrived, especially after a seek, so a caller that needs a
// given card waits for that card.
export async function readDirectory({
  lease,
  pubsub,
  subscription,
  clock = Date.now,
  sleep = delay,
  emptyPulls = 2,
  minEmptyGapMs = 5000,
  signal,
} = {}) {
  const counts = { received: 0, stored: 0, duplicate: 0, superseded: 0, refused: 0 };
  if (signal?.aborted) return { caughtUp: false, ...counts };
  // Every pull and acknowledgement goes through the lease, at the network
  // boundary too (core/pinned.js).
  const stillMine = pin(lease);
  const google = bindPubSub(pubsub, stillMine);
  let empty = 0;
  let lastEmptyStart = null;
  for (;;) {
    if (signal?.aborted) return { caughtUp: false, ...counts };
    stillMine();
    if (lastEmptyStart !== null) {
      const wait = lastEmptyStart + minEmptyGapMs - clock();
      if (wait > 0) {
        if (sleep === delay && signal) await delay(wait, undefined, { signal, ref: false }).catch(() => {});
        else await sleep(wait);
      }
      if (signal?.aborted) return { caughtUp: false, ...counts };
      stillMine();
    }
    const started = clock();
    let batch;
    try {
      batch = await google.pull(subscription, signal ? { signal } : undefined);
    } catch (error) {
      if (error?.code === LEASE_LOST) throw error;
      if (error?.code === 'ABORTED') return { caughtUp: false, ...counts };
      throw error;
    }
    if (batch.length === 0) {
      empty += 1;
      if (empty >= emptyPulls) return { caughtUp: true, ...counts };
      lastEmptyStart = started;
      continue;
    }
    empty = 0;
    lastEmptyStart = null;
    await takeBatch(lease, stillMine, google, subscription, batch, counts, clock);
  }
}

async function takeBatch(lease, stillMine, google, subscription, batch, counts, clock) {
  const checked = batch.map((message) => {
    try {
      return { card: readCard(message) };
    } catch (error) {
      if (!isRefusal(error)) throw error;
      return { refused: error.code };
    }
  });
  const now = clock();
  commitPinned(lease, stillMine, (store) => {
    for (const { card, refused } of checked) {
      counts.received += 1;
      if (refused) {
        counts.refused += 1;
        store.audit({ direction: 'in', kind: 'card', result: refused });
        continue;
      }
      const { outcome } = storeCard(store, card);
      counts[outcome] += 1;
      // Cards carry no token: their account is a label only.
      store.audit({
        direction: 'in',
        kind: 'card',
        id: card.messageId,
        from: card.id,
        account: card.account,
        outcome: OUTCOMES.LABEL_ONLY,
        result: outcome === 'stored' && now >= card.expires ? 'stale' : outcome,
      });
    }
  });
  const ackIds = batch.map((message) => message.ackId).filter((id) => typeof id === 'string' && id);
  if (ackIds.length === 0) return;
  stillMine();
  await lease.ack(() => google.acknowledge(subscription, ackIds));
}

// ------------------------------------------------------------ publishing

// The store's record of the last card published: what it says, and in which
// project. `heyfleet setup` (core/setup.js) and the mailroom both write it
// with recordPublishedCard, so setup and doctor see a card the mailroom
// published.
const PUBLISHED_KEY = 'card-published';

export function recordPublishedCard(store, { project, address, account, code, topic, version, versionBaseUrl } = {}) {
  const ownVersion = resolveOwnVersion({ version, versionBaseUrl });
  const record = {
    project,
    address,
    account,
    code,
    takes: TAKES,
    ...(ownVersion !== null ? { version: ownVersion } : {}),
    ...(topic !== undefined && topic !== DIRECTORY_TOPIC ? { topic } : {}),
  };
  store.setState(PUBLISHED_KEY, JSON.stringify(record));
}

export function publishedCard(store) {
  try {
    const value = store.getState(PUBLISHED_KEY);
    if (value === null || value === undefined) return null;
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const topicOf = (record) => (Object.hasOwn(record, 'topic') ? record.topic : DIRECTORY_TOPIC);

const sameRecord = (a, b) =>
  a !== null &&
  b !== null &&
  a.project === b.project &&
  a.address === b.address &&
  a.account === b.account &&
  a.code === b.code &&
  a.takes === b.takes &&
  (a.version ?? null) === (b.version ?? null) &&
  topicOf(a) === topicOf(b);

// Thrown right before the request when the directory topic in config.json
// is no longer the one the card was meant for: nothing is sent
// or recorded. The refresh tries again on the new topic: at once in the
// mailroom, whose outbox loop kicks it when the directory topic changes.
const TOPIC_CHANGED = 'HEYFLEET_TOPIC_CHANGED';

function topicChangedError() {
  const error = new Error('directory topic changed before the card went out');
  error.code = TOPIC_CHANGED;
  return error;
}

async function publishPinned(lease, stillMine, { pubsub, identity, address, account, topic, topicNow, now, lifetimeMs, project, version }) {
  const current = resolveIdentity(identity);
  const { data, attributes, card } = makeCard({ identity: current, address, account, now, lifetimeMs, version });
  const guard = topicNow
    ? () => {
        if (topicNow() !== topic) throw topicChangedError();
      }
    : undefined;
  await bindPubSub(pubsub, stillMine).publish(topic, [{ data, attributes }], { guard });
  commitPinned(lease, stillMine, (store) => {
    storeCard(store, card);
    if (project !== undefined) recordPublishedCard(store, { project, address, account, code: card.code, topic, version });
    store.audit({
      direction: 'out',
      kind: 'card',
      id: card.messageId,
      from: card.id,
      account,
      outcome: OUTCOMES.LABEL_ONLY,
      result: 'published',
    });
  });
  return { messageId: card.messageId, created: card.created, expires: card.expires };
}

export async function publishCard({
  lease,
  pubsub,
  identity,
  address,
  account,
  topic = DIRECTORY_TOPIC,
  now = Date.now(),
  lifetimeMs = CARD_LIFETIME_MS,
  project,
  version,
  versionBaseUrl,
} = {}) {
  const stillMine = pin(lease);
  const topicNow = typeof topic === 'function' ? topic : undefined;
  const currentTopic = topicNow ? topicNow() : topic;
  const ownVersion = resolveOwnVersion({ version, versionBaseUrl });
  return publishPinned(lease, stillMine, { pubsub, identity, address, account, topic: currentTopic, topicNow, now, lifetimeMs, project, version: ownVersion });
}

const sameKeys = (a, b) => Object.keys(a).every((k) => Buffer.from(a[k]).equals(Buffer.from(b[k])));

// The next refresh: a day after the card was made, or when it expires, if
// that comes first.
const dueOf = (card, intervalMs) => Math.min(card.created + intervalMs, card.expires);

export async function refreshCard({
  lease,
  pubsub,
  identity,
  address,
  account,
  topic = DIRECTORY_TOPIC,
  now = Date.now(),
  intervalMs = CARD_REFRESH_MS,
  lifetimeMs = CARD_LIFETIME_MS,
  project,
  version,
  versionBaseUrl,
} = {}) {
  const stillMine = pin(lease);
  const topicNow = typeof topic === 'function' ? topic : undefined;
  const currentTopic = topicNow ? topicNow() : topic;
  const ownVersion = resolveOwnVersion({ version, versionBaseUrl });
  const current = resolveIdentity(identity);
  const own = getCard(lease.store, { id: current.id }, { now });
  // With a project, the card is fresh only when the store's record of the
  // last publish says the same, as setup judges it.
  const recorded =
    project === undefined ||
    (own !== null &&
      sameRecord(publishedCard(lease.store), {
        project,
        address,
        account,
        code: own.code,
        takes: TAKES, // a record from before an update has none: a new card goes out at once
        ...(ownVersion !== null ? { version: ownVersion } : {}),
        ...(currentTopic !== DIRECTORY_TOPIC ? { topic: currentTopic } : {}),
      }));
  const fresh =
    own !== null &&
    !own.stale &&
    now - own.created < intervalMs &&
    own.address === address &&
    own.account === account &&
    sameKeys(own.keys, cardKeys(current)) &&
    recorded;
  if (fresh) return { outcome: 'fresh', due: dueOf(own, intervalMs) };
  const published = await publishPinned(lease, stillMine, { pubsub, identity: current, address, account, topic: currentTopic, topicNow, now, lifetimeMs, project, version: ownVersion });
  return { outcome: 'published', due: dueOf(published, intervalMs), ...published };
}

export function startCardRefresh({
  lease,
  pubsub,
  identity,
  address,
  account,
  topic = DIRECTORY_TOPIC,
  intervalMs = CARD_REFRESH_MS,
  lifetimeMs = CARD_LIFETIME_MS,
  retryMs = 60_000,
  clock = Date.now,
  onError,
  project,
  version,
  versionBaseUrl,
} = {}) {
  const ownVersion = resolveOwnVersion({ version, versionBaseUrl });
  let running = true;
  let timer = null;
  let inFlight = false;
  let pendingKick = false;
  let current = Promise.resolve();
  const later = (ms) => {
    if (!running) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, Math.max(0, ms));
    timer.unref();
  };
  function run() {
    current = tick();
  }
  async function tick() {
    timer = null;
    if (!running) return;
    inFlight = true;
    pendingKick = false;
    try {
      const { due } = await refreshCard({ lease, pubsub, identity, address, account, topic, now: clock(), intervalMs, lifetimeMs, project, version: ownVersion });
      if (!running) return;
      if (pendingKick) later(0);
      else later(due - clock());
    } catch (error) {
      if (error?.code === LEASE_LOST) {
        stop();
        return;
      }
      try {
        onError?.(error);
      } catch {
        // a failing onError does not stop the refresh
      }
      if (!running) return;
      later(pendingKick ? 0 : retryMs);
    } finally {
      inFlight = false;
    }
  }
  function kick() {
    if (!running) return;
    if (inFlight) {
      pendingKick = true;
      return;
    }
    later(0);
  }
  function stop() {
    running = false;
    pendingKick = false;
    if (timer) clearTimeout(timer);
    timer = null;
    return current;
  }
  later(0);
  return {
    stop,
    kick,
    get running() {
      return running;
    },
    get done() {
      return current;
    },
  };
}
