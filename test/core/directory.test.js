// Tests of core/directory.js: the directory and cards.
// Spec: docs/design.md "Google Cloud layout" (topic `directory`, 31-day retention,
//   `dir-<id>` with no filter, seek back 31 days), "Mailroom: one per
//   identity" (pull interval; Cards: refreshed every 24 h, lifetime at most
//   30 days, newest `created` wins), "Wire format v1" (card framing,
//   attributes, checks for cards).
// openspec/specs/identity-and-friends/spec.md "Cards help find each other and grant
//   nothing" (newcomer reads old cards; card out of order).
// openspec/specs/secure-messages/spec.md "No duplicates, nothing stale" (expired when
//   the time is at or after expiry; card lifetime over 30 days refused).
// Pub/Sub is a fake built here that records every call. The store and the
// lease are real, in a scratch folder under <repo>/.tmp. Identities come from
// fixed seeds. Expected values are worked out by hand from the interface and
// the spec (keys straight from node:crypto, card bytes from encodeSigned and
// signBoth), not copied from running code.
// No real time passes in these tests: waits are injected sleeps that take no
// time, take-overs and the card refresh run on clocks that the test moves.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { encodeSigned } from '../../core/wire.js';
import { signBoth, verifyBoth } from '../../core/signature.js';
import { deriveKeyPair } from '../../core/xwing.js';
import { friendCode } from '../../core/friend-code.js';
import { idText } from '../../core/friends.js';
import { openStore } from '../../core/store.js';
import { Lease, leaseLostError } from '../../core/lease.js';
import { PubSubError } from '../../core/pubsub.js';
import { OUTCOMES as ACCOUNT_OUTCOMES } from '../../core/account-proof.js';
import {
  DIRECTORY_TOPIC,
  DIRECTORY_SEEK_BACK_MS,
  CARD_REFRESH_MS,
  CARD_LIFETIME_MS,
  SIGNATURE,
  directorySubscription,
  cardKeys,
  makeCard,
  readCard,
  storeCard,
  getCard,
  listCards,
  joinDirectory,
  readDirectory,
  publishCard,
  refreshCard,
  startCardRefresh,
} from '../../core/directory.js';
import * as directoryModule from '../../core/directory.js';
import { scratch } from './helpers/procs.js';
import { heldClock } from './fixtures/held-clock.js';

// The literal is a fallback so
// a missing export fails on its own test rather than at import.
const SUBSCRIPTION = directoryModule.SUBSCRIPTION ?? 'HEYFLEET_SUBSCRIPTION';
// A card has no token, so its account outcome is "label only".
const LABEL_ONLY = 'label only';

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const HEX32 = /^[0-9a-f]{32}$/;
const ID26 = /^[a-z2-7]{26}$/;
const CODE52 = /^[A-Z2-7]{52}$/;
const ACCOUNT = 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com';
const ZERO16 = Buffer.alloc(16);

// ------------------------------------------------------------ identities

function identity(n) {
  return {
    id: Buffer.alloc(16, n),
    xwingSeed: Buffer.alloc(32, n + 1),
    ed25519Seed: Buffer.alloc(32, n + 2),
    mldsaSeed: Buffer.alloc(32, n + 3),
  };
}
// ids 0xa1.., 0xb1.., 0xc1..: as base32 text they start with u, w, y, so the
// text order and the byte order agree.
const A = identity(0xa1);
const B = identity(0xb1);
const C = identity(0xc1);
// Same id as A, other seeds: a card of A with other keys.
const A2 = { ...identity(0x51), id: A.id };

// The four public keys, straight from node:crypto (docs/design.md "Crypto";
// x25519 and mlkem from deriveKeyPair, publicKey = mlkem ‖ x25519).
function keysByHand(who) {
  const xw = Buffer.from(deriveKeyPair(who.xwingSeed).publicKey);
  const ed = createPublicKey(
    createPrivateKey({ key: who.ed25519Seed, format: 'raw-private', asymmetricKeyType: 'ed25519' }),
  ).export({ format: 'raw-public' });
  const ml = createPublicKey(
    createPrivateKey({ key: who.mldsaSeed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65' }),
  ).export({ format: 'raw-public' });
  return {
    x25519: Buffer.from(xw.subarray(1184, 1216)),
    mlkem: Buffer.from(xw.subarray(0, 1184)),
    ed25519: Buffer.from(ed),
    mldsa: Buffer.from(ml),
  };
}
const KEYS = new Map([A, B, C, A2].map((who) => [who, keysByHand(who)]));
const keysOf = (who) => KEYS.get(who);
const seedsOf = (who) => ({ ed25519: who.ed25519Seed, mldsa: who.mldsaSeed });
const codeOf = (who) => friendCode({ id: who.id, ...keysOf(who) });

const hex = (b) => Buffer.from(b).toString('hex');
const mid = (n) => Buffer.alloc(16, n); // message ids

// ------------------------------------------------------------ hand-built cards

// bytes = 4-byte big-endian length, then the bytes (docs/design.md "Wire format v1").
function frame(...parts) {
  return Buffer.concat(
    parts.flatMap((p) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(p.length);
      return [len, Buffer.from(p)];
    }),
  );
}

// The signed bytes of a card, from encodeSigned.
function signedCard(who, {
  messageId = mid(1),
  created = T0,
  expires = created + CARD_LIFETIME_MS,
  account = ACCOUNT,
  address = 'owner/mac-mini/claude-code',
  keys = keysOf(who),
} = {}) {
  return encodeSigned({
    kind: 'card',
    from: who.id,
    to: ZERO16,
    id: messageId,
    created,
    expires,
    account,
    payload: { address, ...keys },
  });
}

// Card data: bytes signed ‖ bytes Ed25519 sig ‖ bytes ML-DSA sig, signed by `signer`.
function cardData(signed, signer) {
  const sig = signBoth(signed, seedsOf(signer));
  return { data: frame(signed, sig.ed25519, sig.mldsa), sig };
}

// A whole hand-made card message of `who`, signed with who's own seeds.
function handCard(who, opts = {}) {
  const signed = signedCard(who, opts);
  const { data } = cardData(signed, who);
  return { data, attributes: { v: '1', k: 'card' }, signed };
}

// Offsets in the signed bytes, worked out from the field table:
//   0..4 len(10), 4..14 magic, 14 kind, 15..19 len, 19..35 from,
//   35..39 len, 39..55 to, 55..59 len, 59..75 id, 75..83 created,
//   83..91 expires, 91..95 account length, 95.. account.
const OFF = { kind: 14, from: 19, to: 39, id: 59, created: 75, expires: 83, accountLen: 91, account: 95 };

function checkOffsets(signed, who, messageId) {
  assert.equal(signed[OFF.kind], 1, 'kind byte of a card is 1');
  assert.ok(signed.subarray(OFF.from, OFF.from + 16).equals(who.id), 'from offset');
  assert.ok(signed.subarray(OFF.id, OFF.id + 16).equals(messageId), 'id offset');
}

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

// The card readCard must give for a hand-made card.
function expectedCard(who, data, {
  messageId = mid(1),
  created = T0,
  expires = created + CARD_LIFETIME_MS,
  account = ACCOUNT,
  address = 'owner/mac-mini/claude-code',
  takes = null, // the attribute of 2026-12-24; a card built by hand here has none
  version = null,
} = {}) {
  return {
    id: idText(who.id),
    idBytes: Buffer.from(who.id),
    code: codeOf(who),
    messageId: hex(messageId),
    address,
    account,
    created,
    expires,
    keys: keysOf(who),
    data,
    takes,
    version,
  };
}

// The view getCard and listCards give.
function expectedView(who, { now, ...opts } = {}) {
  const { data: _data, idBytes: _idBytes, takes: _takes, version: _version, ...rest } = expectedCard(who, null, opts);
  return { ...rest, stale: now >= rest.expires };
}

function refusedWith(code) {
  return (e) => {
    assert.ok(e instanceof Error, 'an Error');
    assert.equal(e.code, code);
    return true;
  };
}

// ------------------------------------------------------------ store, lease, fakes

function setup(t, { leaseOpts = {}, acquire = true, hold = false } = {}) {
  const s = scratch(t, 'issue10-');
  // Held from here on: after scratch(), so that its cleanups can still move the
  // clock, and before the Lease, which takes Date.now and arms its renewals.
  const clock = hold ? heldClock(t, T0) : null;
  const file = path.join(s.dir, 'store.db');
  const store = openStore(file, { now: () => T0 });
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'A', ...leaseOpts });
  s.onCleanup(() => lease.release());
  if (acquire) assert.equal(lease.tryAcquire(), true, 'the test lease is taken');
  return { s, file, store, lease, clock };
}

// Another process takes the lease: a second connection and Lease, on a clock
// that reads 1 ms past its take-over time after the first holder's last
// heartbeat, so that no time has to pass. The first lease must have a long
// renewMs, so that it finds the loss by the call under test and not by its
// renewal.
async function takeOver(s, file) {
  const storeB = openStore(file);
  s.onCleanup(() => storeB.close());
  const { heartbeat } = storeB.db.prepare('SELECT heartbeat FROM lease').get();
  const b = new Lease(storeB, { holder: 'B', takeoverMs: 50, renewMs: 60_000, clock: () => heartbeat + 51 });
  s.onCleanup(() => b.release());
  assert.equal(b.tryAcquire(), true, 'B takes over the lease');
  return b;
}
const LOSABLE = { leaseOpts: { renewMs: 60_000 } };

// Another holder takes the lease over and lets it go, then
// the first Lease object takes it again, with a new generation. Work that
// started under the old generation must not go on. The first tryAcquire
// after the take-over only finds the loss; the next one takes the lease again.
async function loseAndRetake(s, file, lease) {
  const before = lease.generation;
  const b = await takeOver(s, file);
  b.release();
  assert.equal(lease.tryAcquire(), false, 'A, taken over, does not report the lease as its own');
  assert.equal(lease.tryAcquire(), true, 'A takes the lease again');
  assert.equal(lease.check(), true, 'A holds the lease again');
  assert.ok(lease.generation > before + 1, `a new generation (${before} -> ${lease.generation})`);
}

// Every row of every table but `cards`, to show storeCard writes nothing else.
function snapshotBut(store, skip) {
  const tables = store.db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((r) => r.name)
    .filter((n) => n !== skip);
  const out = {};
  for (const name of tables) {
    out[name] = store.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map((r) => ({ ...r }));
  }
  return out;
}
const cardRows = (store) => store.db.prepare('SELECT COUNT(*) AS n FROM cards').get().n;

// A Pub/Sub message as core/pubsub.js pull() gives it.
function pulled(n, msg) {
  return {
    ackId: `ack-${n}`,
    messageId: `pubsub-${n}`,
    publishTime: new Date(T0).toISOString(),
    data: msg.data,
    attributes: msg.attributes,
  };
}

// A fake Pub/Sub client: pulls are served from a script (an array per pull, or
// a function returning one); every call is recorded.
function fakePubSub({ pulls = [], subscription = null, createError, publishError, seekError } = {}) {
  const script = [...pulls];
  const calls = [];
  const published = [];
  let pullCount = 0;
  let getCount = 0;
  return {
    calls,
    published,
    get pullCount() { return pullCount; },
    async pull(sub, opts) {
      pullCount += 1;
      calls.push({ op: 'pull', sub, opts });
      if (opts?.maxMessages !== undefined) assert.ok(opts.maxMessages <= 50, 'pull asks for at most 50');
      const next = script.shift();
      const batch = typeof next === 'function' ? await next() : next;
      return batch ?? [];
    },
    async acknowledge(sub, ackIds) {
      calls.push({ op: 'acknowledge', sub, ackIds: [...ackIds] });
    },
    async seek(sub, time) {
      calls.push({ op: 'seek', sub, time: time instanceof Date ? time.getTime() : time });
      if (seekError) throw seekError;
    },
    async getSubscription(sub) {
      calls.push({ op: 'getSubscription', sub });
      // `subscription` may be a function of the call number (0 = first get).
      const n = getCount++;
      return typeof subscription === 'function' ? subscription(n) : subscription;
    },
    async createSubscription(sub, opts) {
      calls.push({ op: 'createSubscription', sub, opts: { ...opts } });
      if (createError) throw createError;
      return { name: `projects/p/subscriptions/${sub}` };
    },
    async publish(topic, messages) {
      calls.push({ op: 'publish', topic, messages });
      const err = typeof publishError === 'function' ? publishError() : publishError;
      if (err) throw err;
      for (const m of messages) published.push({ topic, data: Buffer.from(m.data), attributes: { ...m.attributes } });
      return messages.map((_, i) => `server-${published.length}-${i}`);
    },
  };
}
const ops = (ps, op) => ps.calls.filter((c) => c.op === op);

// A fake clock and sleep: time moves only when a pull takes time or sleep runs.
function fakeTime({ start = T0, pullMs = 0 } = {}) {
  let now = start;
  const sleeps = [];
  return {
    clock: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (ms > 0) now += ms;
    },
    advance(ms) { now += ms; },
    sleeps,
    pullMs,
  };
}

// Wraps the script so each pull records its start and end on the fake clock
// and takes pullMs of fake time.
function timedPulls(time, batches) {
  const starts = [];
  const ends = [];
  const pulls = batches.map((b) => async () => {
    starts.push(time.clock());
    time.advance(time.pullMs);
    ends.push(time.clock());
    return typeof b === 'function' ? b() : b;
  });
  return { pulls, starts, ends };
}

// An audit line holds only the listed fields, never a card body.
// outcome is the account outcome ('label only' for a
// valid card, absent for a refused one); result is the processing result or
// the refusal code.
const RESULTS = new Set(['stored', 'stale', 'duplicate', 'superseded', 'published']);
function assertAuditHasNoBody(store, cards = []) {
  for (const line of store.auditLog()) {
    assert.deepEqual(
      Object.keys(line).sort(),
      ['account', 'direction', 'from', 'id', 'kind', 'outcome', 'result', 'time', 'to'],
    );
    assert.equal(line.kind, 'card');
    assert.equal(line.to, null, 'a card names no receiver');
    assert.ok(line.id === null || HEX32.test(line.id), 'id is a message id or absent');
    assert.ok(line.from === null || ID26.test(line.from), 'from is an identity id or absent');
    assert.ok(line.outcome === LABEL_ONLY || line.outcome === null, `outcome ${line.outcome}`);
    assert.ok(
      typeof line.result === 'string' && (RESULTS.has(line.result) || line.result.startsWith('HEYFLEET_')),
      `result ${line.result}`,
    );
    if (line.outcome === null) {
      assert.ok(line.result.startsWith('HEYFLEET_'), 'a line with no account outcome is a refusal');
      assert.equal(line.id, null, 'a refusal names no message id');
      assert.equal(line.from, null, 'a refusal names no sender');
      assert.equal(line.account, null, 'a refusal names no account');
    }
    for (const value of Object.values(line)) {
      if (typeof value !== 'string') continue;
      assert.ok(value.length <= 128, 'no long value in the log');
      for (const card of cards) {
        assert.ok(!value.includes(card.address), 'no address in the log');
        assert.ok(!value.includes(card.code), 'no friend code in the log');
      }
    }
  }
}

// ============================================================ constants and names

test('the constants are the spec values', () => {
  assert.equal(DIRECTORY_TOPIC, 'directory');
  assert.equal(DIRECTORY_SEEK_BACK_MS, 31 * 86_400_000);
  assert.equal(DIRECTORY_SEEK_BACK_MS, 2_678_400_000);
  assert.equal(CARD_REFRESH_MS, 86_400_000);
  assert.equal(CARD_LIFETIME_MS, 30 * 86_400_000);
  assert.equal(SIGNATURE, 'HEYFLEET_SIGNATURE');
});

// Cards are audited with OUTCOMES.LABEL_ONLY.
test('the card account outcome is OUTCOMES.LABEL_ONLY of account-proof', () => {
  assert.equal(ACCOUNT_OUTCOMES.LABEL_ONLY, LABEL_ONLY);
});

// docs/design.md: per identity a subscription dir-<id>, id in lowercase base32.
test('directorySubscription is dir- and the 26-character id, from bytes or text', () => {
  const text = idText(A.id);
  assert.match(text, ID26);
  assert.equal(directorySubscription(A.id), `dir-${text}`);
  assert.equal(directorySubscription(text), `dir-${text}`);
  assert.equal(directorySubscription(B.id), `dir-${idText(B.id)}`);
});

// ============================================================ cardKeys, makeCard, readCard

// cardKeys -> the four public keys, from the seeds.
test('cardKeys gives the four public keys of the seeds, with their sizes', () => {
  const keys = cardKeys(A);
  assert.deepEqual(keys, keysOf(A));
  assert.equal(keys.x25519.length, 32);
  assert.equal(keys.mlkem.length, 1184);
  assert.equal(keys.ed25519.length, 32);
  assert.equal(keys.mldsa.length, 1952);
  // The keys really belong to the seeds: a signature by the seeds verifies.
  const msg = Buffer.from('check');
  assert.equal(verifyBoth(msg, signBoth(msg, seedsOf(A)), keys), true);
  assert.notDeepEqual(cardKeys(B), keys);
});

// makeCard -> { data, attributes, card }; card is what readCard gives.
test('makeCard and readCard round trip; the code is recomputed from the keys', () => {
  const made = makeCard({
    identity: A,
    address: 'owner/mac-mini/claude-code',
    account: ACCOUNT,
    now: T0,
    messageId: mid(7),
  });
  assert.ok(Buffer.isBuffer(made.data));
  assert.deepEqual(made.attributes, { v: '1', k: 'card', takes: 'long,jobs', heyfleet: PKG_VERSION });
  const expected = expectedCard(A, made.data, { messageId: mid(7), takes: 'long,jobs', version: PKG_VERSION });
  assert.deepEqual(made.card, expected);
  const read = readCard({ data: made.data, attributes: { v: '1', k: 'card', takes: 'long,jobs', heyfleet: PKG_VERSION } });
  assert.deepEqual(read, expected);
  assert.match(read.code, CODE52);
  assert.equal(read.code, friendCode({ id: A.id, ...cardKeys(A) }));
  assert.match(read.id, ID26);
  assert.match(read.messageId, HEX32);
  assert.equal(read.expires - read.created, CARD_LIFETIME_MS, 'default lifetime is 30 days');
});

// data = bytes signed ‖ bytes Ed25519 sig (64) ‖ bytes ML-DSA sig (3309).
test('makeCard data is framed as the wire format says, over the encodeSigned bytes', () => {
  const made = makeCard({
    identity: B,
    address: 'owner/laptop/codex',
    account: 'me@example.com',
    now: T0 + 5,
    lifetimeMs: DAY,
    messageId: mid(9),
  });
  const signed = signedCard(B, {
    messageId: mid(9),
    created: T0 + 5,
    expires: T0 + 5 + DAY,
    account: 'me@example.com',
    address: 'owner/laptop/codex',
  });
  const data = made.data;
  let at = 0;
  const part = () => {
    const n = data.readUInt32BE(at);
    const out = data.subarray(at + 4, at + 4 + n);
    at += 4 + n;
    return out;
  };
  const gotSigned = part();
  const ed = part();
  const ml = part();
  assert.equal(at, data.length, 'nothing after the last part');
  assert.ok(gotSigned.equals(signed), 'the signed part is encodeSigned of the card fields');
  assert.equal(ed.length, 64);
  assert.equal(ml.length, 3309);
  assert.equal(verifyBoth(signed, { ed25519: ed, mldsa: ml }, keysOf(B)), true, 'both signatures by B');
  // Ed25519 is deterministic: the same signature as signBoth by hand.
  assert.ok(ed.equals(signBoth(signed, seedsOf(B)).ed25519));
});

// The receiver accepts a card built by hand from encodeSigned + signBoth.
test('readCard accepts a card built by hand and gives every field', () => {
  const msg = handCard(C, {
    messageId: mid(3),
    created: T0 - 1000,
    expires: T0 + 1000,
    account: 'label-only',
    address: 'amy/box-1/orca',
  });
  checkOffsets(msg.signed, C, mid(3));
  const card = readCard(msg);
  assert.deepEqual(
    card,
    expectedCard(C, msg.data, {
      messageId: mid(3),
      created: T0 - 1000,
      expires: T0 + 1000,
      account: 'label-only',
      address: 'amy/box-1/orca',
    }),
  );
});

// readCard does not look at the clock.
test('readCard accepts a card long expired', () => {
  const msg = handCard(A, { created: 1_000_000, expires: 1_000_000 + DAY });
  const card = readCard(msg);
  assert.equal(card.expires, 1_000_000 + DAY);
});

test('makeCard picks a random 16-byte message id when none is given', () => {
  const one = makeCard({ identity: A, address: 'a/b/c', account: ACCOUNT, now: T0 });
  const two = makeCard({ identity: A, address: 'a/b/c', account: ACCOUNT, now: T0 });
  assert.match(one.card.messageId, HEX32);
  assert.match(two.card.messageId, HEX32);
  assert.notEqual(one.card.messageId, two.card.messageId);
});

// spec: card lifetime at most 30 days; at least 1 s.
test('makeCard: lifetime of exactly 30 days and of 1 s is fine; over 30 days or under 1 s is refused', () => {
  const max = makeCard({ identity: A, address: 'a/b/c', account: ACCOUNT, now: T0, lifetimeMs: 30 * DAY });
  assert.equal(max.card.expires, T0 + 30 * DAY);
  const min = makeCard({ identity: A, address: 'a/b/c', account: ACCOUNT, now: T0, lifetimeMs: 1000 });
  assert.equal(min.card.expires, T0 + 1000);
  assert.throws(
    () => makeCard({ identity: A, address: 'a/b/c', account: ACCOUNT, now: T0, lifetimeMs: 30 * DAY + 1 }),
    refusedWith('HEYFLEET_LIFETIME'),
  );
  assert.throws(
    () => makeCard({ identity: A, address: 'a/b/c', account: ACCOUNT, now: T0, lifetimeMs: 999 }),
    refusedWith('HEYFLEET_LIFETIME'),
  );
});

// wire: address is person/machine/harness, each [a-z0-9-]{1,32}.
test('makeCard refuses a bad address with HEYFLEET_FORMAT', () => {
  for (const address of ['Owner/mac/claude-code', 'owner/mac', 'owner/mac/claude/code', 'owner//x', '']) {
    assert.throws(
      () => makeCard({ identity: A, address, account: ACCOUNT, now: T0 }),
      refusedWith('HEYFLEET_FORMAT'),
      address,
    );
  }
});

// ------------------------------------------------------------ readCard refusals

test('readCard refuses attribute v other than "1"', () => {
  const msg = handCard(A);
  for (const attributes of [{ v: '2', k: 'card' }, { k: 'card' }, { v: 1, k: 'card' }]) {
    assert.throws(() => readCard({ data: msg.data, attributes }), refusedWith('HEYFLEET_FORMAT'), JSON.stringify(attributes));
  }
});

test('readCard refuses attribute k other than "card"', () => {
  const msg = handCard(A);
  for (const attributes of [{ v: '1', k: 'hello' }, { v: '1' }, { v: '1', k: 'Card' }]) {
    assert.throws(() => readCard({ data: msg.data, attributes }), refusedWith('HEYFLEET_FORMAT'), JSON.stringify(attributes));
  }
});

// wire: a kind byte other than card is refused, even well signed.
test('readCard refuses signed bytes of another kind (a hello), well signed', () => {
  const signed = encodeSigned({
    kind: 'hello',
    from: A.id,
    to: B.id,
    id: mid(4),
    created: T0,
    expires: T0 + DAY,
    account: ACCOUNT,
    payload: { request: mid(5), senderCode: Buffer.alloc(32, 1), receiverCode: Buffer.alloc(32, 2) },
  });
  const { data } = cardData(signed, A);
  assert.throws(() => readCard({ data, attributes: { v: '1', k: 'card' } }), refusedWith('HEYFLEET_FORMAT'));
});

// wire: field 4 of a card is 16 zero bytes. Reached by patching the signed
// bytes after encodeSigned and signing them again.
test('readCard refuses a card whose field 4 is not all zero, well signed', () => {
  const signed = Buffer.from(signedCard(A));
  assert.ok(signed.subarray(OFF.to, OFF.to + 16).equals(ZERO16), 'to offset');
  signed[OFF.to + 15] = 1;
  const { data } = cardData(signed, A);
  assert.throws(() => readCard({ data, attributes: { v: '1', k: 'card' } }), refusedWith('HEYFLEET_FORMAT'));
});

test('readCard refuses a changed byte in the signed bytes with HEYFLEET_SIGNATURE', () => {
  const msg = handCard(A, { account: 'robot-a@example.com' });
  const data = Buffer.from(msg.data);
  // 4 bytes of outer length, then the signed bytes: change a letter of the account.
  const at = 4 + OFF.account;
  assert.equal(String.fromCharCode(data[at]), 'r');
  data[at] = 's'.charCodeAt(0);
  assert.throws(() => readCard({ data, attributes: msg.attributes }), refusedWith('HEYFLEET_SIGNATURE'));
  assert.throws(() => readCard({ data, attributes: msg.attributes }), refusedWith(SIGNATURE));
});

test('readCard refuses a card whose Ed25519 signature alone is wrong', () => {
  const signed = signedCard(A);
  const sig = signBoth(signed, seedsOf(A));
  const ed = Buffer.from(sig.ed25519);
  ed[10] ^= 1;
  assert.throws(
    () => readCard({ data: frame(signed, ed, sig.mldsa), attributes: { v: '1', k: 'card' } }),
    refusedWith('HEYFLEET_SIGNATURE'),
  );
});

test('readCard refuses a card whose ML-DSA signature alone is wrong', () => {
  const signed = signedCard(A);
  const sig = signBoth(signed, seedsOf(A));
  const ml = Buffer.from(sig.mldsa);
  ml[100] ^= 1;
  assert.throws(
    () => readCard({ data: frame(signed, sig.ed25519, ml), attributes: { v: '1', k: 'card' } }),
    refusedWith('HEYFLEET_SIGNATURE'),
  );
});

test('readCard refuses one good signature mixed with one by other keys', () => {
  const signed = signedCard(A);
  const good = signBoth(signed, seedsOf(A));
  const other = signBoth(signed, seedsOf(B));
  assert.throws(
    () => readCard({ data: frame(signed, other.ed25519, good.mldsa), attributes: { v: '1', k: 'card' } }),
    refusedWith('HEYFLEET_SIGNATURE'),
  );
  assert.throws(
    () => readCard({ data: frame(signed, good.ed25519, other.mldsa), attributes: { v: '1', k: 'card' } }),
    refusedWith('HEYFLEET_SIGNATURE'),
  );
});

// spec: a card is checked against its own keys, not just any valid signature.
test('readCard refuses a card carrying A keys but signed by B', () => {
  const signed = signedCard(A);
  const { data } = cardData(signed, B);
  assert.throws(() => readCard({ data, attributes: { v: '1', k: 'card' } }), refusedWith('HEYFLEET_SIGNATURE'));
});

test('readCard refuses wrong signature lengths with HEYFLEET_FORMAT', () => {
  const signed = signedCard(A);
  const sig = signBoth(signed, seedsOf(A));
  const cases = [
    frame(signed, sig.ed25519.subarray(0, 63), sig.mldsa),
    frame(signed, Buffer.concat([sig.ed25519, Buffer.alloc(1)]), sig.mldsa),
    frame(signed, sig.ed25519, sig.mldsa.subarray(0, 3308)),
    frame(signed, sig.ed25519, Buffer.concat([sig.mldsa, Buffer.alloc(1)])),
  ];
  for (const [i, data] of cases.entries()) {
    assert.throws(() => readCard({ data, attributes: { v: '1', k: 'card' } }), refusedWith('HEYFLEET_FORMAT'), `case ${i}`);
  }
});

test('readCard refuses badly framed data with HEYFLEET_FORMAT', () => {
  const msg = handCard(A);
  const signed = msg.signed;
  const sig = signBoth(signed, seedsOf(A));
  const tooLong = Buffer.from(msg.data);
  tooLong.writeUInt32BE(tooLong.length, 0); // first length runs past the end
  const cases = {
    'trailing byte': Buffer.concat([msg.data, Buffer.from([0])]),
    'trailing part': Buffer.concat([msg.data, frame(Buffer.from('x'))]),
    'cut short': msg.data.subarray(0, msg.data.length - 1),
    'no ML-DSA part': frame(signed, sig.ed25519),
    'signed only': frame(signed),
    empty: Buffer.alloc(0),
    'length past the end': tooLong,
    'three bytes': Buffer.from([0, 0, 0]),
  };
  for (const [name, data] of Object.entries(cases)) {
    assert.throws(() => readCard({ data, attributes: { v: '1', k: 'card' } }), refusedWith('HEYFLEET_FORMAT'), name);
  }
});

test('readCard refuses trailing bytes inside the signed part, well signed', () => {
  const signed = Buffer.concat([signedCard(A), Buffer.from([0])]);
  const { data } = cardData(signed, A);
  assert.throws(() => readCard({ data, attributes: { v: '1', k: 'card' } }), refusedWith('HEYFLEET_FORMAT'));
});

// spec: a card lifetime over 30 days is refused. Reached by patching expires
// after encodeSigned and signing again.
test('readCard refuses a card lifetime over 30 days with HEYFLEET_LIFETIME, well signed', () => {
  const signed = Buffer.from(signedCard(A, { created: T0, expires: T0 + 30 * DAY }));
  assert.equal(Number(signed.readBigUInt64BE(OFF.created)), T0, 'created offset');
  assert.equal(Number(signed.readBigUInt64BE(OFF.expires)), T0 + 30 * DAY, 'expires offset');
  // exactly 30 days is accepted
  assert.equal(readCard({ data: cardData(signed, A).data, attributes: { v: '1', k: 'card' } }).expires, T0 + 30 * DAY);
  signed.writeBigUInt64BE(BigInt(T0 + 30 * DAY + 1), OFF.expires);
  const { data } = cardData(signed, A);
  assert.throws(() => readCard({ data, attributes: { v: '1', k: 'card' } }), refusedWith('HEYFLEET_LIFETIME'));
});

test('readCard refuses a lifetime under 1 s with HEYFLEET_LIFETIME, well signed', () => {
  const signed = Buffer.from(signedCard(A, { created: T0, expires: T0 + 1000 }));
  signed.writeBigUInt64BE(BigInt(T0 + 999), OFF.expires);
  const { data } = cardData(signed, A);
  assert.throws(() => readCard({ data, attributes: { v: '1', k: 'card' } }), refusedWith('HEYFLEET_LIFETIME'));
});

test('readCard refuses an account label that is not UTF-8 with HEYFLEET_UTF8, well signed', () => {
  const signed = Buffer.from(signedCard(A, { account: 'x' }));
  assert.equal(signed.readUInt32BE(OFF.accountLen), 1, 'account length offset');
  signed[OFF.account] = 0xff;
  const { data } = cardData(signed, A);
  assert.throws(() => readCard({ data, attributes: { v: '1', k: 'card' } }), refusedWith('HEYFLEET_UTF8'));
});

// ============================================================ storeCard, getCard, listCards

const card = (who, opts) => readCard(handCard(who, opts));

test('storeCard keeps the first card for an id', (t) => {
  const { store } = setup(t, { acquire: false });
  const a = card(A, { messageId: mid(1), created: T0 });
  assert.deepEqual(storeCard(store, a), { outcome: 'stored' });
  assert.deepEqual(getCard(store, { id: A.id }, { now: T0 }), expectedView(A, { messageId: mid(1), now: T0 }));
  assert.equal(cardRows(store), 1);
});

// spec scenario "Card out of order": the newer card stays in use.
test('newest created wins when the newer card arrives first', (t) => {
  const { store } = setup(t, { acquire: false });
  const newer = card(A, { messageId: mid(1), created: T0 + 10, address: 'owner/new/claude-code' });
  const older = card(A, { messageId: mid(2), created: T0, address: 'owner/old/claude-code' });
  assert.equal(storeCard(store, newer).outcome, 'stored');
  assert.equal(storeCard(store, older).outcome, 'superseded');
  const view = getCard(store, { id: A.id }, { now: T0 });
  assert.equal(view.messageId, hex(mid(1)));
  assert.equal(view.created, T0 + 10);
  assert.equal(view.address, 'owner/new/claude-code');
  assert.equal(cardRows(store), 1);
});

test('newest created wins when the newer card arrives second', (t) => {
  const { store } = setup(t, { acquire: false });
  const older = card(A, { messageId: mid(2), created: T0, address: 'owner/old/claude-code' });
  const newer = card(A, { messageId: mid(1), created: T0 + 1, address: 'owner/new/claude-code' });
  assert.equal(storeCard(store, older).outcome, 'stored');
  assert.equal(storeCard(store, newer).outcome, 'stored');
  const view = getCard(store, { id: A.id }, { now: T0 });
  assert.equal(view.messageId, hex(mid(1)));
  assert.equal(view.created, T0 + 1);
  assert.equal(view.address, 'owner/new/claude-code');
  assert.equal(cardRows(store), 1);
});

// equal created, the larger message id (hex order) wins.
test('equal created: the larger message id wins, in either order', (t) => {
  const { store } = setup(t, { acquire: false });
  const small = card(A, { messageId: mid(0x10), created: T0, address: 'owner/small/claude-code' });
  const large = card(A, { messageId: mid(0xf0), created: T0, address: 'owner/large/claude-code' });
  assert.equal(storeCard(store, small).outcome, 'stored');
  assert.equal(storeCard(store, large).outcome, 'stored');
  assert.equal(getCard(store, { id: A.id }).address, 'owner/large/claude-code');
  assert.equal(storeCard(store, small).outcome, 'superseded');
  assert.equal(getCard(store, { id: A.id }).address, 'owner/large/claude-code');

  const { store: other } = setup(t, { acquire: false });
  assert.equal(storeCard(other, large).outcome, 'stored');
  assert.equal(storeCard(other, small).outcome, 'superseded');
  assert.equal(getCard(other, { id: A.id }).messageId, hex(mid(0xf0)));
});

test('the same card again is a duplicate and changes nothing', (t) => {
  const { store } = setup(t, { acquire: false });
  const a = card(A, { messageId: mid(1) });
  assert.equal(storeCard(store, a).outcome, 'stored');
  const before = getCard(store, { id: A.id }, { now: T0 });
  assert.deepEqual(storeCard(store, a), { outcome: 'duplicate' });
  assert.deepEqual(storeCard(store, card(A, { messageId: mid(1) })), { outcome: 'duplicate' });
  assert.deepEqual(getCard(store, { id: A.id }, { now: T0 }), before);
  assert.equal(cardRows(store), 1);
});

test('cards of different ids are kept side by side', (t) => {
  const { store } = setup(t, { acquire: false });
  assert.equal(storeCard(store, card(A, { messageId: mid(1) })).outcome, 'stored');
  assert.equal(storeCard(store, card(B, { messageId: mid(1) })).outcome, 'stored');
  assert.equal(cardRows(store), 2);
  assert.equal(getCard(store, { id: A.id }).code, codeOf(A));
  assert.equal(getCard(store, { id: B.id }).code, codeOf(B));
});

// spec: a card grants nothing; storeCard writes only the cards table.
test('storeCard never touches the friends table or any table but cards', (t) => {
  const { store } = setup(t, { acquire: false });
  // A friend row for A, pinned to A's first keys.
  store.db
    .prepare('INSERT INTO friends (id, code, pinned_keys, state) VALUES (?, ?, ?, ?)')
    .run(idText(A.id), codeOf(A), Buffer.from('pinned'), 'friend');
  const before = snapshotBut(store, 'cards');
  storeCard(store, card(A, { messageId: mid(1), created: T0 }));
  storeCard(store, readCard(handCard(A2, { messageId: mid(2), created: T0 + 1 }))); // A's id, other keys
  storeCard(store, card(B, { messageId: mid(3) }));
  storeCard(store, card(B, { messageId: mid(3) }));
  storeCard(store, card(C, { messageId: mid(4), created: T0 + 5 }));
  storeCard(store, card(C, { messageId: mid(5), created: T0 }));
  assert.deepEqual(snapshotBut(store, 'cards'), before);
  // The newer card with other keys replaced only the candidate card.
  assert.equal(getCard(store, { id: A.id }).code, codeOf(A2));
  assert.notEqual(codeOf(A2), codeOf(A));
});

// storeCard runs in the caller's transaction when one is open.
test('storeCard runs inside an open transaction and rolls back with it', (t) => {
  const { store } = setup(t, { acquire: false });
  store.db.exec('BEGIN IMMEDIATE');
  assert.equal(storeCard(store, card(A)).outcome, 'stored');
  assert.equal(store.db.isTransaction, true, 'the caller transaction is still open');
  store.db.exec('ROLLBACK');
  assert.equal(getCard(store, { id: A.id }), null);
  assert.equal(cardRows(store), 0);
});

test('storeCard outside a transaction commits on its own', (t) => {
  const { store, file } = setup(t, { acquire: false });
  storeCard(store, card(A));
  assert.equal(store.db.isTransaction, false);
  const reader = openStore(file);
  try {
    assert.equal(getCard(reader, { id: A.id }).messageId, hex(mid(1)));
  } finally {
    reader.close();
  }
});

test('getCard finds a card by id bytes, id text and friend code, else null', (t) => {
  const { store } = setup(t, { acquire: false });
  storeCard(store, card(A, { messageId: mid(1) }));
  storeCard(store, card(B, { messageId: mid(2), address: 'owner/b/codex' }));
  const viewA = expectedView(A, { messageId: mid(1), now: T0 });
  assert.deepEqual(getCard(store, { id: A.id }, { now: T0 }), viewA);
  assert.deepEqual(getCard(store, { id: idText(A.id) }, { now: T0 }), viewA);
  assert.deepEqual(getCard(store, { code: codeOf(A) }, { now: T0 }), viewA);
  assert.deepEqual(
    getCard(store, { code: codeOf(B) }, { now: T0 }),
    expectedView(B, { messageId: mid(2), address: 'owner/b/codex', now: T0 }),
  );
  assert.equal(getCard(store, { id: C.id }, { now: T0 }), null);
  assert.equal(getCard(store, { code: codeOf(C) }, { now: T0 }), null);
});

// spec: expired when the time is at or after its expiry; stale is shown, not deleted.
test('stale exactly at expires, not one ms before; the stale card is kept', (t) => {
  const { store } = setup(t, { acquire: false });
  const expires = T0 + DAY;
  storeCard(store, card(A, { created: T0, expires }));
  assert.equal(getCard(store, { id: A.id }, { now: expires - 1 }).stale, false);
  assert.equal(getCard(store, { id: A.id }, { now: expires }).stale, true);
  assert.equal(getCard(store, { id: A.id }, { now: expires + 365 * DAY }).stale, true);
  assert.equal(listCards(store, { now: expires - 1 })[0].stale, false);
  assert.equal(listCards(store, { now: expires })[0].stale, true);
  // Still there: nothing was deleted by reading it stale.
  assert.equal(cardRows(store), 1);
  assert.equal(getCard(store, { id: A.id }, { now: T0 }).stale, false);
});

test('listCards gives every kept card, sorted by address then id', (t) => {
  const { store } = setup(t, { acquire: false });
  assert.deepEqual(listCards(store, { now: T0 }), []);
  storeCard(store, card(A, { messageId: mid(1), address: 'zed/m/h' }));
  storeCard(store, card(C, { messageId: mid(3), address: 'amy/m/h' }));
  storeCard(store, card(B, { messageId: mid(2), address: 'amy/m/h' }));
  const now = T0 + 31 * DAY; // all stale
  assert.deepEqual(listCards(store, { now }), [
    expectedView(B, { messageId: mid(2), address: 'amy/m/h', now }),
    expectedView(C, { messageId: mid(3), address: 'amy/m/h', now }),
    expectedView(A, { messageId: mid(1), address: 'zed/m/h', now }),
  ]);
  assert.ok(listCards(store, { now }).every((v) => v.stale === true));
});

// ============================================================ joinDirectory

test('joinDirectory creates the subscription with no filter and seeks back 31 days', async (t) => {
  const { store } = setup(t, { acquire: false });
  const sub = directorySubscription(A.id);
  const ps = fakePubSub({ subscription: null });
  const out = await joinDirectory({ pubsub: ps, store, subscription: sub, self: A.id, now: T0 });
  assert.deepEqual(out, { created: true, sought: true });
  assert.deepEqual(ops(ps, 'getSubscription').map((c) => c.sub), [sub]);
  const creates = ops(ps, 'createSubscription');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].sub, sub);
  assert.equal(creates[0].opts.topic, 'directory');
  assert.equal(creates[0].opts.filter, undefined, 'no filter on the directory subscription');
  assert.deepEqual(ops(ps, 'seek').map((c) => [c.sub, c.time]), [[sub, T0 - 31 * DAY]]);
  assert.deepEqual(ops(ps, 'pull'), []);
  assert.deepEqual(ops(ps, 'publish'), []);
});

test('joinDirectory creates on the topic given', async (t) => {
  const { store } = setup(t, { acquire: false });
  const ps = fakePubSub({ subscription: null });
  await joinDirectory({ pubsub: ps, store, subscription: 'test-x-dir', self: idText(A.id), topic: 'test-topic', now: T0 });
  assert.equal(ops(ps, 'createSubscription')[0].opts.topic, 'test-topic');
  assert.equal(ops(ps, 'seek')[0].time, T0 - DIRECTORY_SEEK_BACK_MS);
});

// What Google gives for a subscription (docs/design.md "Google Cloud layout"): the
// full topic name, no filter, no expiry. joinDirectory checks these.
const MATCH = Object.freeze({
  name: 'projects/p/subscriptions/dir-x',
  topic: 'projects/p/topics/directory',
  ackDeadlineSeconds: 60,
  messageRetentionDuration: '604800s',
  expirationPolicy: {},
});
const exists = () => new PubSubError('ALREADY_EXISTS', 'createSubscription dir-x: HTTP 409 ALREADY_EXISTS', 409);
// A sleep that records each wait and takes no time: joinDirectory counts its
// wait in steps of existsPollMs, not on a clock. A joinDirectory that never
// gives up ends at the bound, with an assertion.
function recordingSleep() {
  const sleeps = [];
  const fn = async (ms) => {
    sleeps.push(ms);
    if (sleeps.length > 100) assert.fail(`slept ${sleeps.length} times: joinDirectory does not give up`);
  };
  return { fn, sleeps };
}
const refusedSubscription = (what) => (e) => {
  assert.ok(e instanceof Error, 'an Error');
  assert.equal(e.code, 'HEYFLEET_SUBSCRIPTION');
  if (what) assert.match(e.message, what, 'the message names what differs');
  return true;
};

test('SUBSCRIPTION is the code HEYFLEET_SUBSCRIPTION', () => {
  assert.equal(directoryModule.SUBSCRIPTION, 'HEYFLEET_SUBSCRIPTION');
});

test('joinDirectory reuses an existing subscription without seeking when other cards are kept', async (t) => {
  const { store } = setup(t, { acquire: false });
  storeCard(store, card(B));
  storeCard(store, card(A, { messageId: mid(2) })); // self's own card too
  const ps = fakePubSub({ subscription: MATCH });
  const out = await joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0 });
  assert.deepEqual(out, { created: false, sought: false });
  assert.deepEqual(ops(ps, 'createSubscription'), []);
  assert.deepEqual(ops(ps, 'seek'), []);
});

// a setup that stopped between create and seek still seeks when run again.
test('joinDirectory seeks again on an existing subscription when no card is kept', async (t) => {
  const { store } = setup(t, { acquire: false });
  const ps = fakePubSub({ subscription: MATCH });
  const out = await joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0 + 7 });
  assert.deepEqual(out, { created: false, sought: true });
  assert.deepEqual(ops(ps, 'createSubscription'), []);
  assert.deepEqual(ops(ps, 'seek').map((c) => [c.sub, c.time]), [['dir-x', T0 + 7 - 31 * DAY]]);
});

// A store that
// recorded a finished seek does not seek again, so each form of self gets its
// own store here.
test('joinDirectory seeks again when only self card is kept (self as bytes or text)', async (t) => {
  for (const self of [A.id, idText(A.id)]) {
    const { store } = setup(t, { acquire: false });
    storeCard(store, card(A));
    const ps = fakePubSub({ subscription: MATCH });
    const out = await joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self, now: T0 });
    assert.deepEqual(out, { created: false, sought: true });
    assert.equal(ops(ps, 'seek').length, 1);
  }
});

// The check accepts an empty filter and a ttl that is
// absent or ''. An absent expirationPolicy is not accepted (Google then
// applies its 31-day default); that form is among the refusals below.
test('joinDirectory reuses each form of a matching subscription', async (t) => {
  const forms = {
    'expirationPolicy {}': MATCH,
    'ttl empty': { ...MATCH, expirationPolicy: { ttl: '' } },
    'filter empty': { ...MATCH, filter: '' },
  };
  for (const [name, sub] of Object.entries(forms)) {
    const { store } = setup(t, { acquire: false });
    const ps = fakePubSub({ subscription: sub });
    const out = await joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0 });
    assert.deepEqual(out, { created: false, sought: true }, name);
    assert.deepEqual(ops(ps, 'createSubscription'), [], name);
  }
});

test('joinDirectory checks against the topic given', async (t) => {
  const { store } = setup(t, { acquire: false });
  const ps = fakePubSub({ subscription: { ...MATCH, topic: 'projects/p/topics/test-topic' } });
  const out = await joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, topic: 'test-topic', now: T0 });
  assert.deepEqual(out, { created: false, sought: true });

  const { store: other } = setup(t, { acquire: false });
  const ps2 = fakePubSub({ subscription: MATCH }); // on `directory`, not test-topic
  await assert.rejects(
    joinDirectory({ pubsub: ps2, store: other, subscription: 'dir-x', self: A.id, topic: 'test-topic', now: T0 }),
    refusedSubscription(/topic/i),
  );
  assert.deepEqual(ops(ps2, 'seek'), []);
});

// An inbox-like subscription under the directory name must
// never be sought or read as the directory. The store is empty, so a matching
// subscription would have been sought.
test('joinDirectory refuses an existing subscription that does not match, and does not seek', async (t) => {
  const cases = {
    'filtered, on messages': [{ ...MATCH, topic: 'projects/p/topics/messages', filter: 'attributes.to = "abc"' }, /topic|filter/i],
    'wrong topic alone': [{ ...MATCH, topic: 'projects/p/topics/messages' }, /topic/i],
    'topic only ending in directory': [{ ...MATCH, topic: 'projects/p/topics/my-directory' }, /topic/i],
    'filter alone': [{ ...MATCH, filter: 'attributes.to = "abc"' }, /filter/i],
    'expiry ttl alone': [{ ...MATCH, expirationPolicy: { ttl: '2678400s' } }, /expir/i],
    // an omitted policy is not "never expires"
    'no expirationPolicy': [(({ expirationPolicy: _e, ...rest }) => rest)(MATCH), /expir/i],
  };
  for (const [name, [sub, what]] of Object.entries(cases)) {
    const { store } = setup(t, { acquire: false });
    const ps = fakePubSub({ subscription: sub });
    await assert.rejects(
      joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0 }),
      refusedSubscription(what),
      name,
    );
    assert.deepEqual(ops(ps, 'seek'), [], `${name}: no seek`);
    assert.deepEqual(ops(ps, 'createSubscription'), [], `${name}: no create`);
  }
});

// After ALREADY_EXISTS the subscription is read again,
// every existsPollMs, until it is there (Google can answer 404 for about 10 s).
test('joinDirectory after ALREADY_EXISTS re-reads until the subscription is there, then checks and seeks', async (t) => {
  // the first get (before the create) and three more answer null
  const script = (n) => (n <= 3 ? null : MATCH);
  // with no card kept: seek
  {
    const { store } = setup(t, { acquire: false });
    const ps = fakePubSub({ subscription: script, createError: exists() });
    const sl = recordingSleep();
    const out = await joinDirectory({
      pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0,
      sleep: sl.fn, existsPollMs: 20, existsWaitMs: 5000,
    });
    assert.deepEqual(out, { created: false, sought: true });
    assert.equal(ops(ps, 'createSubscription').length, 1);
    assert.equal(ops(ps, 'getSubscription').length, 5, 'one get, three nulls after the create, then found');
    assert.ok(sl.sleeps.length >= 3 && sl.sleeps.length <= 4, `slept ${sl.sleeps.length} times between reads`);
    assert.ok(sl.sleeps.every((ms) => ms === 20), 'each wait is existsPollMs');
    assert.deepEqual(ops(ps, 'seek').map((c) => c.time), [T0 - 31 * DAY]);
  }
  // with another card kept: no seek
  {
    const { store } = setup(t, { acquire: false });
    storeCard(store, card(B));
    const ps = fakePubSub({ subscription: script, createError: exists() });
    const sl = recordingSleep();
    const out = await joinDirectory({
      pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0,
      sleep: sl.fn, existsPollMs: 20, existsWaitMs: 5000,
    });
    assert.deepEqual(out, { created: false, sought: false });
    assert.deepEqual(ops(ps, 'seek'), []);
  }
});

test('joinDirectory after ALREADY_EXISTS with the subscription found at once counts it as existing', async (t) => {
  const { store } = setup(t, { acquire: false });
  const ps = fakePubSub({ subscription: (n) => (n === 0 ? null : MATCH), createError: exists() });
  const sl = recordingSleep();
  const out = await joinDirectory({
    pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0,
    sleep: sl.fn, existsPollMs: 20, existsWaitMs: 5000,
  });
  assert.deepEqual(out, { created: false, sought: true });
  assert.ok(sl.sleeps.length <= 1);
});

test('joinDirectory after ALREADY_EXISTS still finding nothing past existsWaitMs throws HEYFLEET_SUBSCRIPTION, no seek', async (t) => {
  const { store } = setup(t, { acquire: false });
  const ps = fakePubSub({ subscription: null, createError: exists() });
  const sl = recordingSleep();
  await assert.rejects(
    joinDirectory({
      pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0,
      sleep: sl.fn, existsPollMs: 50, existsWaitMs: 300,
    }),
    refusedSubscription(),
  );
  assert.deepEqual(ops(ps, 'seek'), []);
  assert.ok(ops(ps, 'getSubscription').length >= 3, 'it read again while waiting');
  assert.ok(sl.sleeps.every((ms) => ms > 0 && ms <= 50), 'each wait is existsPollMs (the last may be cut to the deadline)');
  const waited = sl.sleeps.reduce((a, b) => a + b, 0);
  assert.ok(waited >= 250, `waited about existsWaitMs (${waited} ms of sleeps)`);
  assert.ok(waited <= 300, `gave up after existsWaitMs of waits, not later (${waited} ms of sleeps)`);
});

test('joinDirectory after ALREADY_EXISTS then a mismatching subscription throws, no seek', async (t) => {
  const { store } = setup(t, { acquire: false });
  const inboxLike = { ...MATCH, topic: 'projects/p/topics/messages', filter: 'attributes.to = "abc"' };
  const ps = fakePubSub({ subscription: (n) => (n <= 1 ? null : inboxLike), createError: exists() });
  const sl = recordingSleep();
  await assert.rejects(
    joinDirectory({
      pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0,
      sleep: sl.fn, existsPollMs: 20, existsWaitMs: 5000,
    }),
    refusedSubscription(/topic|filter/i),
  );
  assert.deepEqual(ops(ps, 'seek'), []);
});

test('joinDirectory throws any other create error and does not seek', async (t) => {
  const { store } = setup(t, { acquire: false });
  const denied = new PubSubError('PERMISSION_DENIED', 'createSubscription dir-x: HTTP 403 PERMISSION_DENIED', 403);
  const ps = fakePubSub({ subscription: null, createError: denied });
  await assert.rejects(
    joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0 }),
    (e) => e === denied,
  );
  assert.deepEqual(ops(ps, 'seek'), []);
});

// ============================================================ joinDirectory: the full check, and one seek
// The full subscription check before reuse, after ALREADY_EXISTS and
// before any seek, with the project given or taken from the subscription's
// name; and the 31-day seek made once per store and subscription.

// MATCH as Google returns it: a pull subscription has pushConfig: {}.
const GOOGLE_MATCH = Object.freeze({ ...MATCH, pushConfig: {}, state: 'ACTIVE' });

test('joinDirectory reuses a matching subscription in Google\'s shape (project given)', async (t) => {
  const { store } = setup(t, { acquire: false });
  const ps = fakePubSub({ subscription: GOOGLE_MATCH });
  const out = await joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, project: 'p', now: T0 });
  assert.deepEqual(out, { created: false, sought: true });
  assert.deepEqual(ops(ps, 'createSubscription'), []);
});

test('joinDirectory refuses each wrong existing subscription, and neither seeks nor creates', async (t) => {
  const cases = {
    'topic in another project': [{ topic: 'projects/other-project/topics/directory' }, /topic/i],
    'push delivery': [{ pushConfig: { pushEndpoint: 'https://example.com/push' } }, /push/i],
    detached: [{ detached: true }, /detached/i],
    'a filter': [{ filter: 'attributes.k = "card"' }, /filter/i],
    'no expirationPolicy': [{ expirationPolicy: undefined }, /expir/i],
    'a ttl': [{ expirationPolicy: { ttl: '2678400s' } }, /expir/i],
    'an ack deadline of 10': [{ ackDeadlineSeconds: 10 }, /ack deadline/i],
    "a retention of '600s'": [{ messageRetentionDuration: '600s' }, /retention/i],
  };
  for (const [name, [change, what]] of Object.entries(cases)) {
    const sub = { ...GOOGLE_MATCH };
    for (const [k, v] of Object.entries(change)) {
      if (v === undefined) delete sub[k];
      else sub[k] = v;
    }
    const { store } = setup(t, { acquire: false });
    const ps = fakePubSub({ subscription: sub });
    await assert.rejects(
      joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, project: 'p', now: T0 }),
      refusedSubscription(what),
      name,
    );
    assert.deepEqual(ops(ps, 'seek'), [], `${name}: no seek`);
    assert.deepEqual(ops(ps, 'createSubscription'), [], `${name}: no create`);
  }
});

test('without the project option, the project comes from the subscription\'s name', async (t) => {
  const { store } = setup(t, { acquire: false });
  const ps = fakePubSub({ subscription: { ...GOOGLE_MATCH, topic: 'projects/q/topics/directory' } });
  await assert.rejects(
    joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, now: T0 }),
    refusedSubscription(/topic/i),
  );
  assert.deepEqual(ops(ps, 'seek'), []);
});

test('a subscription of another project than the one given is refused', async (t) => {
  const { store } = setup(t, { acquire: false });
  const ps = fakePubSub({ subscription: GOOGLE_MATCH }); // all in project p
  await assert.rejects(
    joinDirectory({ pubsub: ps, store, subscription: 'dir-x', self: A.id, project: 'other-project', now: T0 }),
    refusedSubscription(/name|topic/i),
  );
  assert.deepEqual(ops(ps, 'seek'), []);
});

test('after ALREADY_EXISTS, a topic in another project is refused, no seek', async (t) => {
  const { store } = setup(t, { acquire: false });
  const other = { ...GOOGLE_MATCH, topic: 'projects/other-project/topics/directory' };
  const ps = fakePubSub({ subscription: (n) => (n === 0 ? null : other), createError: exists() });
  const sl = recordingSleep();
  await assert.rejects(
    joinDirectory({
      pubsub: ps, store, subscription: 'dir-x', self: A.id, project: 'p', now: T0,
      sleep: sl.fn, existsPollMs: 20, existsWaitMs: 5000,
    }),
    refusedSubscription(/topic/i),
  );
  assert.deepEqual(ops(ps, 'seek'), []);
});

test('joinDirectory twice on one store seeks once (created, then reused)', async (t) => {
  const { store } = setup(t, { acquire: false });
  const first = fakePubSub({ subscription: (n) => (n === 0 ? null : GOOGLE_MATCH) });
  const out1 = await joinDirectory({ pubsub: first, store, subscription: 'dir-x', self: A.id, project: 'p', now: T0 });
  assert.deepEqual(out1, { created: true, sought: true });
  assert.equal(ops(first, 'seek').length, 1);
  const second = fakePubSub({ subscription: GOOGLE_MATCH });
  const out2 = await joinDirectory({ pubsub: second, store, subscription: 'dir-x', self: A.id, project: 'p', now: T0 + 1000 });
  assert.deepEqual(out2, { created: false, sought: false });
  assert.deepEqual(ops(second, 'seek'), []);
});

test('joinDirectory twice on one store seeks once (existing subscription, no card kept)', async (t) => {
  const { store } = setup(t, { acquire: false });
  const first = fakePubSub({ subscription: GOOGLE_MATCH });
  await joinDirectory({ pubsub: first, store, subscription: 'dir-x', self: A.id, now: T0 });
  assert.equal(ops(first, 'seek').length, 1);
  const second = fakePubSub({ subscription: GOOGLE_MATCH });
  const out = await joinDirectory({ pubsub: second, store, subscription: 'dir-x', self: A.id, now: T0 });
  assert.deepEqual(out, { created: false, sought: false });
  assert.deepEqual(ops(second, 'seek'), []);
});

test('a seek that failed is made again by the next joinDirectory on the store', async (t) => {
  const { store } = setup(t, { acquire: false });
  const failing = fakePubSub({
    subscription: GOOGLE_MATCH,
    seekError: new PubSubError('UNAVAILABLE', 'seek dir-x: HTTP 503 UNAVAILABLE', 503),
  });
  await assert.rejects(joinDirectory({ pubsub: failing, store, subscription: 'dir-x', self: A.id, now: T0 }));
  const retry = fakePubSub({ subscription: GOOGLE_MATCH });
  const out = await joinDirectory({ pubsub: retry, store, subscription: 'dir-x', self: A.id, now: T0 });
  assert.deepEqual(out, { created: false, sought: true });
  assert.deepEqual(ops(retry, 'seek').map((c) => c.time), [T0 - 31 * DAY]);
});

test('the record is per subscription: another subscription on the same store still seeks', async (t) => {
  const { store } = setup(t, { acquire: false });
  await joinDirectory({ pubsub: fakePubSub({ subscription: GOOGLE_MATCH }), store, subscription: 'dir-x', self: A.id, now: T0 });
  const otherSub = { ...GOOGLE_MATCH, name: 'projects/p/subscriptions/dir-y' };
  const ps = fakePubSub({ subscription: otherSub });
  const out = await joinDirectory({ pubsub: ps, store, subscription: 'dir-y', self: A.id, now: T0 });
  assert.deepEqual(out, { created: false, sought: true });
  assert.equal(ops(ps, 'seek').length, 1);
});

// ============================================================ readDirectory

const readArgs = (lease, ps, time, extra = {}) => ({
  lease,
  pubsub: ps,
  subscription: 'dir-self',
  clock: time.clock,
  sleep: time.sleep,
  ...extra,
});

test('readDirectory stops after two empty pulls in a row and reports caught up', async (t) => {
  const { lease } = setup(t);
  const time = fakeTime({ pullMs: 1000 });
  const { pulls } = timedPulls(time, [[], [], [], []]);
  const ps = fakePubSub({ pulls });
  const out = await readDirectory(readArgs(lease, ps, time));
  assert.deepEqual(out, { caughtUp: true, received: 0, stored: 0, duplicate: 0, superseded: 0, refused: 0 });
  assert.equal(ps.pullCount, 2);
  assert.ok(ops(ps, 'pull').every((c) => c.sub === 'dir-self'));
  assert.deepEqual(ops(ps, 'acknowledge'), []);
});

test('readDirectory honours emptyPulls', async (t) => {
  const { lease } = setup(t);
  const time = fakeTime({ pullMs: 1000 });
  const { pulls } = timedPulls(time, [[], [], [], [], []]);
  const ps = fakePubSub({ pulls });
  const out = await readDirectory(readArgs(lease, ps, time, { emptyPulls: 3 }));
  assert.equal(out.caughtUp, true);
  assert.equal(ps.pullCount, 3);
});

// docs/design.md: two empty pulls start at least 5 s apart.
test('readDirectory starts two empty pulls at least minEmptyGapMs apart', async (t) => {
  const { lease } = setup(t);
  const time = fakeTime({ pullMs: 1000 });
  const { pulls, starts } = timedPulls(time, [[], [], []]);
  const ps = fakePubSub({ pulls });
  await readDirectory(readArgs(lease, ps, time));
  assert.equal(starts.length, 2);
  const gap = starts[1] - starts[0];
  assert.ok(gap >= 5000, `empty pulls start ${gap} ms apart, at least 5000`);
  assert.ok(gap <= 6000, `no longer wait than needed: ${gap} ms`);
  assert.ok(time.sleeps.some((ms) => ms > 0), 'it slept through the fake sleep');
});

test('readDirectory honours minEmptyGapMs', async (t) => {
  const { lease } = setup(t);
  const time = fakeTime({ pullMs: 100 });
  const { pulls, starts } = timedPulls(time, [[], [], []]);
  const ps = fakePubSub({ pulls });
  await readDirectory(readArgs(lease, ps, time, { minEmptyGapMs: 30_000 }));
  assert.ok(starts[1] - starts[0] >= 30_000);
  assert.ok(starts[1] - starts[0] <= 30_100);
});

test('readDirectory does not sleep when an empty pull already took longer than the gap', async (t) => {
  const { lease } = setup(t);
  const time = fakeTime({ pullMs: 18_500 }); // as measured: Google holds an empty pull 18.5 s
  const { pulls, starts, ends } = timedPulls(time, [[], [], []]);
  const ps = fakePubSub({ pulls });
  await readDirectory(readArgs(lease, ps, time));
  assert.equal(starts[1], ends[0], 'the second pull starts at once');
  assert.ok(time.sleeps.every((ms) => ms <= 0), 'no real sleep');
});

test('readDirectory: a non-empty pull resets the count; the next pull after it starts at once', async (t) => {
  const { lease } = setup(t);
  const time = fakeTime({ pullMs: 1000 });
  const a = handCard(A);
  const { pulls, starts, ends } = timedPulls(time, [[], [pulled(1, a)], [], [], []]);
  const ps = fakePubSub({ pulls });
  const out = await readDirectory(readArgs(lease, ps, time));
  assert.equal(ps.pullCount, 4, 'empty, card, empty, empty');
  assert.deepEqual(out, { caughtUp: true, received: 1, stored: 1, duplicate: 0, superseded: 0, refused: 0 });
  assert.ok(starts[1] - starts[0] >= 5000, 'after an empty pull, the gap');
  assert.equal(starts[2], ends[1], 'after a non-empty pull, at once');
  assert.ok(starts[3] - starts[2] >= 5000, 'the gap again between the last two empty pulls');
});

test('readDirectory stores, audits and acknowledges a batch; refused ones are audited and acknowledged', async (t) => {
  const { store, lease } = setup(t);
  const time = fakeTime({ start: T0 + 1000 });
  const a = handCard(A, { messageId: mid(1), created: T0 });
  const b = handCard(B, { messageId: mid(2), created: T0, account: 'b@example.com' });
  const bad = { data: Buffer.from([1, 2, 3]), attributes: { v: '1', k: 'card' } };
  const batch = [pulled(1, a), pulled(2, bad), pulled(3, b), pulled(4, a)];
  let storedAtAck = null;
  const ps = fakePubSub({ pulls: [batch, [], []] });
  const ack = ps.acknowledge;
  ps.acknowledge = async (sub, ids) => {
    // The batch is committed before it is acknowledged.
    storedAtAck = [getCard(store, { id: A.id }) !== null, getCard(store, { id: B.id }) !== null, store.auditLog().length];
    return ack(sub, ids);
  };
  const out = await readDirectory(readArgs(lease, ps, time));
  assert.deepEqual(out, { caughtUp: true, received: 4, stored: 2, duplicate: 1, superseded: 0, refused: 1 });
  const acks = ops(ps, 'acknowledge');
  assert.equal(acks.length, 1, 'one acknowledge for the batch');
  assert.equal(acks[0].sub, 'dir-self');
  assert.deepEqual([...acks[0].ackIds].sort(), ['ack-1', 'ack-2', 'ack-3', 'ack-4']);
  assert.deepEqual(storedAtAck, [true, true, 4]);

  assert.equal(getCard(store, { id: A.id }).messageId, hex(mid(1)));
  assert.equal(getCard(store, { id: B.id }).account, 'b@example.com');

  const log = store.auditLog();
  assert.equal(log.length, 4, 'one audit line per message');
  // Outcome 'label only', result the processing result.
  const line = (result) => log.filter((l) => l.result === result);
  const stored = line('stored').map((l) => ({ ...l, time: undefined })).sort((x, y) => x.from.localeCompare(y.from));
  assert.deepEqual(stored, [
    { time: undefined, direction: 'in', id: hex(mid(1)), kind: 'card', from: idText(A.id), to: null, account: ACCOUNT, outcome: LABEL_ONLY, result: 'stored' },
    { time: undefined, direction: 'in', id: hex(mid(2)), kind: 'card', from: idText(B.id), to: null, account: 'b@example.com', outcome: LABEL_ONLY, result: 'stored' },
  ]);
  assert.deepEqual(line('duplicate').map((l) => ({ ...l, time: undefined })), [
    { time: undefined, direction: 'in', id: hex(mid(1)), kind: 'card', from: idText(A.id), to: null, account: ACCOUNT, outcome: LABEL_ONLY, result: 'duplicate' },
  ]);
  // A refused message: no account outcome; result the refusal code; id, from, account absent.
  assert.deepEqual(line('HEYFLEET_FORMAT').map((l) => ({ ...l, time: undefined })), [
    { time: undefined, direction: 'in', id: null, kind: 'card', from: null, to: null, account: null, outcome: null, result: 'HEYFLEET_FORMAT' },
  ]);
  assertAuditHasNoBody(store, [readCard(a), readCard(b)]);
});

test('readDirectory refuses each kind of bad card, records its code and acknowledges it', async (t) => {
  const { store, lease } = setup(t);
  const time = fakeTime();
  const good = handCard(A);
  const badSig = Buffer.from(good.data);
  badSig[4 + OFF.account] ^= 1;
  const wrongV = { data: good.data, attributes: { v: '2', k: 'card' } };
  const longLife = Buffer.from(signedCard(B, { created: T0, expires: T0 + 30 * DAY }));
  longLife.writeBigUInt64BE(BigInt(T0 + 30 * DAY + 1), OFF.expires);
  const batch = [
    pulled(1, { data: badSig, attributes: good.attributes }),
    pulled(2, wrongV),
    pulled(3, { data: cardData(longLife, B).data, attributes: { v: '1', k: 'card' } }),
  ];
  const ps = fakePubSub({ pulls: [batch, [], []] });
  const out = await readDirectory(readArgs(lease, ps, time));
  assert.deepEqual(out, { caughtUp: true, received: 3, stored: 0, duplicate: 0, superseded: 0, refused: 3 });
  assert.deepEqual([...ops(ps, 'acknowledge')[0].ackIds].sort(), ['ack-1', 'ack-2', 'ack-3']);
  const log = store.auditLog();
  // A refusal has no account outcome, and no id, from or account.
  assert.deepEqual(log.map((l) => l.outcome), [null, null, null]);
  assert.deepEqual(
    log.map((l) => l.result).sort(),
    ['HEYFLEET_FORMAT', 'HEYFLEET_LIFETIME', 'HEYFLEET_SIGNATURE'],
  );
  for (const l of log) {
    assert.equal(l.id, null);
    assert.equal(l.from, null);
    assert.equal(l.account, null);
  }
  assert.equal(listCards(store).length, 0);
  assertAuditHasNoBody(store, [readCard(good)]);
});

test('readDirectory: an older card after a newer one is superseded', async (t) => {
  const { store, lease } = setup(t);
  const time = fakeTime();
  const newer = handCard(A, { messageId: mid(1), created: T0 + 10 });
  const older = handCard(A, { messageId: mid(2), created: T0 });
  const ps = fakePubSub({ pulls: [[pulled(1, newer)], [pulled(2, older)], [], []] });
  const out = await readDirectory(readArgs(lease, ps, time));
  assert.deepEqual(out, { caughtUp: true, received: 2, stored: 1, duplicate: 0, superseded: 1, refused: 0 });
  assert.equal(getCard(store, { id: A.id }).messageId, hex(mid(1)));
  assert.deepEqual(store.auditLog().map((l) => [l.outcome, l.result]), [
    [LABEL_ONLY, 'stored'],
    [LABEL_ONLY, 'superseded'],
  ]);
  assert.equal(ops(ps, 'acknowledge').length, 2, 'each batch acknowledged');
});

// result 'stale' when a stored card is already expired (by clock).
test('readDirectory stores an expired card and audits it stale', async (t) => {
  const { store, lease } = setup(t);
  const expires = T0 + DAY;
  const time = fakeTime({ start: expires });
  const a = handCard(A, { created: T0, expires });
  const b = handCard(B, { created: T0, expires: expires + 1 });
  const ps = fakePubSub({ pulls: [[pulled(1, a), pulled(2, b)], [], []] });
  const out = await readDirectory(readArgs(lease, ps, time));
  assert.equal(out.stored, 2);
  const log = store.auditLog();
  const byFrom = Object.fromEntries(log.map((l) => [l.from, l]));
  // 'stale' is the result of a card stored already expired.
  assert.equal(byFrom[idText(A.id)].outcome, LABEL_ONLY);
  assert.equal(byFrom[idText(A.id)].result, 'stale', 'at its expiry: stale');
  assert.equal(byFrom[idText(B.id)].outcome, LABEL_ONLY);
  assert.equal(byFrom[idText(B.id)].result, 'stored', 'one ms before its expiry: not stale');
  assert.equal(getCard(store, { id: A.id }, { now: expires }).stale, true);
});

// One commit per batch: each batch's audit lines appear in one commit.
test('readDirectory commits each batch in one lease.commit', async (t) => {
  const { store, lease } = setup(t);
  const time = fakeTime();
  const grew = [];
  const counting = {
    get store() { return lease.store; },
    get held() { return lease.held; },
    get generation() { return lease.generation; },
    tryAcquire: () => lease.tryAcquire(),
    release: () => lease.release(),
    check: () => lease.check(),
    ack: (fn) => lease.ack(fn),
    commit: (fn) => {
      const before = store.auditLog().length;
      const out = lease.commit(fn);
      const added = store.auditLog().length - before;
      if (added > 0) grew.push(added);
      return out;
    },
  };
  const batch1 = [pulled(1, handCard(A, { messageId: mid(1) })), pulled(2, handCard(B, { messageId: mid(2) })), pulled(3, { data: Buffer.alloc(0), attributes: { v: '1', k: 'card' } })];
  const batch2 = [pulled(4, handCard(C, { messageId: mid(3) })), pulled(5, handCard(A, { messageId: mid(1) }))];
  const ps = fakePubSub({ pulls: [batch1, batch2, [], []] });
  const out = await readDirectory(readArgs(counting, ps, time));
  assert.deepEqual(out, { caughtUp: true, received: 5, stored: 3, duplicate: 1, superseded: 0, refused: 1 });
  assert.deepEqual(grew, [3, 2], 'one commit wrote all three lines, the next all two');
  assert.deepEqual(ops(ps, 'acknowledge').map((c) => [...c.ackIds].sort()), [
    ['ack-1', 'ack-2', 'ack-3'],
    ['ack-4', 'ack-5'],
  ]);
});

// Acknowledge only through lease.ack; docs/design.md: the holder
// checks its generation before every acknowledgement. A real Lease cannot be
// lost between commit and ack from outside, so this lease is built here: it
// commits like the real one, and its ack reports the lease lost without
// calling fn.
test('readDirectory acknowledges only through lease.ack: a lease lost at the ack acknowledges nothing', async (t) => {
  const { store, lease } = setup(t);
  const time = fakeTime();
  let ackCalls = 0;
  const lostAtAck = {
    get store() { return lease.store; },
    get held() { return lease.held; },
    get generation() { return lease.generation; },
    tryAcquire: () => lease.tryAcquire(),
    release: () => lease.release(),
    check: () => lease.check(),
    commit: (fn) => lease.commit(fn),
    ack: async () => {
      ackCalls += 1;
      throw leaseLostError();
    },
  };
  const ps = fakePubSub({ pulls: [[pulled(1, handCard(A)), pulled(2, handCard(B))], [pulled(3, handCard(C))], [], []] });
  await assert.rejects(readDirectory(readArgs(lostAtAck, ps, time)), refusedWith('HEYFLEET_LEASE_LOST'));
  assert.equal(ackCalls, 1, 'the acknowledgement went through lease.ack');
  assert.deepEqual(ops(ps, 'acknowledge'), [], 'pubsub.acknowledge was never called');
  assert.equal(ps.pullCount, 1, 'nothing more pulled');
  // The commit before the ack did happen: the batch is kept and audited.
  assert.equal(cardRows(store), 2);
  assert.equal(store.auditLog().length, 2);
});

// a non-HEYFLEET_ error is temporary: thrown, nothing committed or acked.
test('readDirectory: a temporary error commits and acknowledges nothing of the batch', async (t) => {
  const { store, lease } = setup(t);
  const time = fakeTime();
  const temporary = Object.assign(new Error('disk hiccup'), { code: 'EIO' });
  const broken = {
    ackId: 'ack-2',
    messageId: 'pubsub-2',
    publishTime: new Date(T0).toISOString(),
    get data() { throw temporary; },
    attributes: { v: '1', k: 'card' },
  };
  const batch = [pulled(1, handCard(A)), broken, pulled(3, handCard(B))];
  const ps = fakePubSub({ pulls: [batch, [], []] });
  await assert.rejects(readDirectory(readArgs(lease, ps, time)), (e) => e === temporary);
  assert.deepEqual(ops(ps, 'acknowledge'), []);
  assert.equal(cardRows(store), 0);
  assert.deepEqual(store.auditLog(), []);
  assert.equal(ps.pullCount, 1, 'nothing more pulled');
  // Redelivered later, the same cards go in.
  const again = fakePubSub({ pulls: [[pulled(1, handCard(A)), pulled(3, handCard(B))], [], []] });
  const out = await readDirectory(readArgs(lease, again, time));
  assert.equal(out.stored, 2);
});

test('readDirectory throws a pull error as it comes', async (t) => {
  const { lease } = setup(t);
  const time = fakeTime();
  const denied = new PubSubError('PERMISSION_DENIED', 'pull dir-self: HTTP 403 PERMISSION_DENIED', 403);
  const ps = fakePubSub({ pulls: [() => { throw denied; }] });
  await assert.rejects(readDirectory(readArgs(lease, ps, time)), (e) => e === denied);
  assert.deepEqual(ops(ps, 'acknowledge'), []);
});

test('readDirectory with the lease already lost pulls nothing and throws HEYFLEET_LEASE_LOST', async (t) => {
  const { s, file, store, lease } = setup(t, LOSABLE);
  await takeOver(s, file);
  const time = fakeTime();
  const ps = fakePubSub({ pulls: [[pulled(1, handCard(A))], [], []] });
  await assert.rejects(readDirectory(readArgs(lease, ps, time)), refusedWith('HEYFLEET_LEASE_LOST'));
  assert.equal(ps.pullCount, 0);
  assert.deepEqual(ops(ps, 'acknowledge'), []);
  assert.equal(cardRows(store), 0);
});

test('readDirectory: lease lost during a pull commits nothing, acknowledges nothing, pulls no more', async (t) => {
  const { s, file, store, lease } = setup(t, LOSABLE);
  const time = fakeTime();
  const batch = [pulled(1, handCard(A)), pulled(2, handCard(B))];
  const ps = fakePubSub({
    pulls: [
      async () => {
        await takeOver(s, file);
        return batch;
      },
      [pulled(3, handCard(C))],
      [],
      [],
    ],
  });
  await assert.rejects(readDirectory(readArgs(lease, ps, time)), refusedWith('HEYFLEET_LEASE_LOST'));
  assert.equal(ps.pullCount, 1);
  assert.deepEqual(ops(ps, 'acknowledge'), []);
  assert.equal(cardRows(store), 0);
  assert.deepEqual(store.auditLog(), []);
});

// During a pull another holder takes
// over and releases, then the first Lease object takes the lease again.
test('readDirectory: lease lost and taken again during a pull: no audit row, no acknowledge, no further pull', async (t) => {
  const { s, file, store, lease } = setup(t, LOSABLE);
  const time = fakeTime();
  const batch = [pulled(1, handCard(A)), pulled(2, handCard(B))];
  const ps = fakePubSub({
    pulls: [
      async () => {
        await loseAndRetake(s, file, lease);
        return batch;
      },
      [pulled(3, handCard(C))],
      [],
      [],
    ],
  });
  await assert.rejects(readDirectory(readArgs(lease, ps, time)), refusedWith('HEYFLEET_LEASE_LOST'));
  assert.equal(ps.pullCount, 1, 'no further pull under the new generation');
  assert.deepEqual(ops(ps, 'acknowledge'), []);
  assert.equal(cardRows(store), 0);
  assert.deepEqual(store.auditLog(), []);
  assert.equal(lease.check(), true, 'the lease itself is held again; only the old read stopped');
});

test('readDirectory: lease lost and taken again during the empty-pull wait: no further pull', async (t) => {
  const { s, file, store, lease } = setup(t, LOSABLE);
  const time = fakeTime({ pullMs: 1000 });
  const ps = fakePubSub({ pulls: [[], [pulled(1, handCard(A))], [], []] });
  let retaken = false;
  const sleepAndRetake = async (ms) => {
    if (!retaken) {
      retaken = true;
      await loseAndRetake(s, file, lease);
    }
    await time.sleep(ms);
  };
  await assert.rejects(
    readDirectory({ ...readArgs(lease, ps, time), sleep: sleepAndRetake }),
    refusedWith('HEYFLEET_LEASE_LOST'),
  );
  assert.ok(retaken, 'the wait between empty pulls ran');
  assert.equal(ps.pullCount, 1, 'no pull after the generation changed');
  assert.deepEqual(ops(ps, 'acknowledge'), []);
  assert.equal(cardRows(store), 0);
});

// Before each acknowledgement, lease.generation must still be the
// pinned one, even when lease.check() is true. This lease reports a new
// generation once the batch is committed; everything else is the real lease.
test('readDirectory: a new generation after the commit stops the acknowledgement', async (t) => {
  const { store, lease } = setup(t);
  const time = fakeTime();
  let committed = false;
  const bumped = {
    get store() { return lease.store; },
    get held() { return lease.held; },
    get generation() { return committed ? lease.generation + 1 : lease.generation; },
    tryAcquire: () => lease.tryAcquire(),
    release: () => lease.release(),
    check: () => lease.check(),
    commit: (fn) => {
      const out = lease.commit(fn);
      committed = true;
      return out;
    },
    ack: (fn) => lease.ack(fn),
  };
  const ps = fakePubSub({ pulls: [[pulled(1, handCard(A))], [], []] });
  await assert.rejects(readDirectory(readArgs(bumped, ps, time)), refusedWith('HEYFLEET_LEASE_LOST'));
  assert.deepEqual(ops(ps, 'acknowledge'), [], 'not acknowledged under another generation');
  assert.equal(ps.pullCount, 1);
});

test('readDirectory with an aborted signal pulls nothing and is not caught up', async (t) => {
  const { lease } = setup(t);
  const time = fakeTime();
  const ps = fakePubSub({ pulls: [[pulled(1, handCard(A))], [], []] });
  const ac = new AbortController();
  ac.abort();
  const out = await readDirectory(readArgs(lease, ps, time, { signal: ac.signal }));
  assert.equal(out.caughtUp, false);
  assert.equal(ps.pullCount, 0);
});

test('readDirectory: a signal aborted during a pull stops before the next pull', async (t) => {
  const { store, lease } = setup(t);
  const time = fakeTime();
  const ac = new AbortController();
  const ps = fakePubSub({
    pulls: [
      () => {
        ac.abort();
        return [pulled(1, handCard(A))];
      },
      [pulled(2, handCard(B))],
      [],
      [],
    ],
  });
  const out = await readDirectory(readArgs(lease, ps, time, { signal: ac.signal }));
  assert.equal(out.caughtUp, false);
  assert.equal(ps.pullCount, 1);
  assert.equal(out.received, 1);
  assert.equal(out.stored, 1);
  assert.notEqual(getCard(store, { id: A.id }), null, 'the batch in hand was kept');
  assert.equal(ops(ps, 'acknowledge').length, 1, 'and acknowledged');
});

test('readDirectory: a signal aborted during the empty-pull wait stops before the next pull', async (t) => {
  const { lease } = setup(t);
  const time = fakeTime({ pullMs: 1000 });
  const ac = new AbortController();
  const sleep = async (ms) => {
    ac.abort();
    await time.sleep(ms);
  };
  const ps = fakePubSub({ pulls: [[], [], []] });
  const out = await readDirectory({ ...readArgs(lease, ps, time), sleep, signal: ac.signal });
  assert.equal(out.caughtUp, false);
  assert.equal(ps.pullCount, 1);
});

// ============================================================ publishCard

test('publishCard publishes the card on the directory topic, stores it and audits it', async (t) => {
  const { store, lease } = setup(t);
  const ps = fakePubSub();
  const out = await publishCard({
    lease,
    pubsub: ps,
    identity: A,
    address: 'owner/mac-mini/claude-code',
    account: ACCOUNT,
    now: T0,
  });
  assert.match(out.messageId, HEX32);
  assert.equal(out.created, T0);
  assert.equal(out.expires, T0 + 30 * DAY);
  const pubs = ops(ps, 'publish');
  assert.equal(pubs.length, 1, 'one attempt');
  assert.equal(pubs[0].topic, 'directory');
  assert.equal(pubs[0].messages.length, 1);
  assert.deepEqual({ ...pubs[0].messages[0].attributes }, { v: '1', k: 'card', takes: 'long,jobs', heyfleet: PKG_VERSION });
  const sent = readCard(ps.published[0]);
  assert.deepEqual(
    { ...sent, data: null },
    { ...expectedCard(A, null, { messageId: Buffer.from(out.messageId, 'hex'), takes: 'long,jobs', version: PKG_VERSION }), data: null },
  );
  assert.deepEqual(
    getCard(store, { id: A.id }, { now: T0 }),
    expectedView(A, { messageId: Buffer.from(out.messageId, 'hex'), now: T0 }),
  );
  const log = store.auditLog();
  assert.equal(log.length, 1);
  assert.deepEqual({ ...log[0], time: undefined }, {
    time: undefined,
    direction: 'out',
    id: out.messageId,
    kind: 'card',
    from: idText(A.id),
    to: null,
    account: ACCOUNT,
    outcome: LABEL_ONLY,
    result: 'published',
  });
  assertAuditHasNoBody(store, [sent]);
});

test('publishCard uses the topic and lifetime given', async (t) => {
  const { lease } = setup(t);
  const ps = fakePubSub();
  const out = await publishCard({
    lease, pubsub: ps, identity: B, address: 'owner/b/codex', account: ACCOUNT,
    topic: 'test-topic', now: T0 + 3, lifetimeMs: 2 * DAY,
  });
  assert.equal(ops(ps, 'publish')[0].topic, 'test-topic');
  assert.equal(out.created, T0 + 3);
  assert.equal(out.expires, T0 + 3 + 2 * DAY);
  assert.equal(readCard(ps.published[0]).expires, T0 + 3 + 2 * DAY);
});

test('publishCard without the lease publishes nothing and throws HEYFLEET_LEASE_LOST', async (t) => {
  const { store, lease } = setup(t, { acquire: false });
  const ps = fakePubSub();
  await assert.rejects(
    publishCard({ lease, pubsub: ps, identity: A, address: 'a/b/c', account: ACCOUNT, now: T0 }),
    refusedWith('HEYFLEET_LEASE_LOST'),
  );
  assert.deepEqual(ops(ps, 'publish'), []);
  assert.equal(cardRows(store), 0);
  assert.deepEqual(store.auditLog(), []);
});

test('publishCard after the lease was taken over publishes nothing', async (t) => {
  const { s, file, store, lease } = setup(t, LOSABLE);
  await takeOver(s, file);
  const ps = fakePubSub();
  await assert.rejects(
    publishCard({ lease, pubsub: ps, identity: A, address: 'a/b/c', account: ACCOUNT, now: T0 }),
    refusedWith('HEYFLEET_LEASE_LOST'),
  );
  assert.deepEqual(ops(ps, 'publish'), []);
  assert.equal(cardRows(store), 0);
});

// The generation is pinned when publishCard starts. Lost and taken
// again while the publish is in flight: nothing is stored or audited after it.
test('publishCard: lease lost and taken again during the publish stores and audits nothing', async (t) => {
  const { s, file, store, lease } = setup(t, LOSABLE);
  const ps = fakePubSub();
  const publish = ps.publish;
  ps.publish = async (topic, messages) => {
    const ids = await publish(topic, messages);
    await loseAndRetake(s, file, lease);
    return ids;
  };
  await assert.rejects(
    publishCard({ lease, pubsub: ps, identity: A, address: 'a/b/c', account: ACCOUNT, now: T0 }),
    refusedWith('HEYFLEET_LEASE_LOST'),
  );
  assert.equal(ops(ps, 'publish').length, 1);
  assert.equal(cardRows(store), 0);
  assert.deepEqual(store.auditLog(), []);
});

test('publishCard: a publish error is thrown after one attempt, and nothing is stored', async (t) => {
  const { store, lease } = setup(t);
  const down = new PubSubError('UNAVAILABLE', 'publish directory: HTTP 503 UNAVAILABLE', 503);
  const ps = fakePubSub({ publishError: down });
  await assert.rejects(
    publishCard({ lease, pubsub: ps, identity: A, address: 'a/b/c', account: ACCOUNT, now: T0 }),
    (e) => e === down,
  );
  assert.equal(ops(ps, 'publish').length, 1);
  assert.equal(cardRows(store), 0);
  assert.equal(getCard(store, { id: A.id }), null);
});

// ============================================================ refreshCard

const refreshArgs = (lease, ps, extra) => ({
  lease,
  pubsub: ps,
  identity: A,
  address: 'owner/mac-mini/claude-code',
  account: ACCOUNT,
  ...extra,
});

test('refreshCard publishes when no own card is kept', async (t) => {
  const { store, lease } = setup(t);
  storeCard(store, card(B)); // another identity's card does not count
  const ps = fakePubSub();
  const out = await refreshCard(refreshArgs(lease, ps, { now: T0, intervalMs: 1000 }));
  assert.equal(out.outcome, 'published');
  assert.equal(out.created, T0);
  assert.equal(out.expires, T0 + 30 * DAY);
  assert.equal(out.due, T0 + 1000);
  assert.match(out.messageId, HEX32);
  assert.equal(ops(ps, 'publish').length, 1);
  assert.equal(getCard(store, { id: A.id }).messageId, out.messageId);
});

// The same for refreshCard.
test('refreshCard: lease lost and taken again during the publish stores and audits nothing', async (t) => {
  const { s, file, store, lease } = setup(t, LOSABLE);
  const ps = fakePubSub();
  const publish = ps.publish;
  ps.publish = async (topic, messages) => {
    const ids = await publish(topic, messages);
    await loseAndRetake(s, file, lease);
    return ids;
  };
  await assert.rejects(refreshCard(refreshArgs(lease, ps, { now: T0 })), refusedWith('HEYFLEET_LEASE_LOST'));
  assert.equal(ops(ps, 'publish').length, 1);
  assert.equal(cardRows(store), 0);
  assert.deepEqual(store.auditLog(), []);
});

test('refreshCard is fresh within the interval and publishes at exactly the interval', async (t) => {
  const { lease } = setup(t);
  const ps = fakePubSub();
  const first = await refreshCard(refreshArgs(lease, ps, { now: T0 }));
  assert.equal(first.outcome, 'published');
  assert.equal(first.due, T0 + CARD_REFRESH_MS);

  const fresh = await refreshCard(refreshArgs(lease, ps, { now: T0 + CARD_REFRESH_MS - 1 }));
  assert.deepEqual(fresh, { outcome: 'fresh', due: T0 + CARD_REFRESH_MS });
  assert.equal(ops(ps, 'publish').length, 1, 'nothing published while fresh');

  const again = await refreshCard(refreshArgs(lease, ps, { now: T0 + CARD_REFRESH_MS }));
  assert.equal(again.outcome, 'published');
  assert.equal(again.created, T0 + CARD_REFRESH_MS);
  assert.equal(again.due, T0 + 2 * CARD_REFRESH_MS);
  assert.equal(ops(ps, 'publish').length, 2);
});

test('refreshCard publishes at once when the address changed', async (t) => {
  const { lease } = setup(t);
  const ps = fakePubSub();
  await refreshCard(refreshArgs(lease, ps, { now: T0 }));
  const out = await refreshCard(refreshArgs(lease, ps, { now: T0 + 1, address: 'owner/new-mac/claude-code' }));
  assert.equal(out.outcome, 'published');
  assert.equal(readCard(ps.published[1]).address, 'owner/new-mac/claude-code');
});

test('refreshCard publishes at once when the account changed', async (t) => {
  const { lease } = setup(t);
  const ps = fakePubSub();
  await refreshCard(refreshArgs(lease, ps, { now: T0 }));
  const out = await refreshCard(refreshArgs(lease, ps, { now: T0 + 1, account: 'someone-else@example.com' }));
  assert.equal(out.outcome, 'published');
  assert.equal(readCard(ps.published[1]).account, 'someone-else@example.com');
});

test('refreshCard publishes at once when the kept own card has other keys', async (t) => {
  const { store, lease } = setup(t);
  storeCard(store, readCard(handCard(A2, { created: T0, address: 'owner/mac-mini/claude-code' })));
  const ps = fakePubSub();
  const out = await refreshCard(refreshArgs(lease, ps, { now: T0 + 1 }));
  assert.equal(out.outcome, 'published');
  assert.equal(getCard(store, { id: A.id }).code, codeOf(A));
});

test('refreshCard is fresh for a kept card that matches, made elsewhere', async (t) => {
  const { store, lease } = setup(t);
  storeCard(store, card(A, { created: T0, address: 'owner/mac-mini/claude-code', account: ACCOUNT }));
  const ps = fakePubSub();
  const out = await refreshCard(refreshArgs(lease, ps, { now: T0 + 5, intervalMs: 100 }));
  assert.deepEqual(out, { outcome: 'fresh', due: T0 + 100 });
  assert.deepEqual(ops(ps, 'publish'), []);
});

// With the default 24 h
// interval, an own card that expires sooner is fresh only until its expiry,
// and due is min(created + intervalMs, expires).
test('refreshCard with the default interval: a 1 s own card is fresh until its expiry, then published', async (t) => {
  const { store, lease } = setup(t);
  storeCard(store, card(A, { created: T0, expires: T0 + 1000, address: 'owner/mac-mini/claude-code', account: ACCOUNT }));
  const ps = fakePubSub();
  const fresh = await refreshCard(refreshArgs(lease, ps, { now: T0 + 999 }));
  assert.deepEqual(fresh, { outcome: 'fresh', due: T0 + 1000 }, 'due is the expiry, not 24 h on');
  assert.deepEqual(ops(ps, 'publish'), []);

  const out = await refreshCard(refreshArgs(lease, ps, { now: T0 + 1000 }));
  assert.equal(out.outcome, 'published', 'expired at its expiry: not fresh');
  assert.equal(out.created, T0 + 1000);
  assert.equal(out.expires, T0 + 1000 + CARD_LIFETIME_MS);
  assert.equal(out.due, T0 + 1000 + CARD_REFRESH_MS, 'the new card: 24 h comes before its 30-day expiry');
  assert.equal(ops(ps, 'publish').length, 1);
  assert.equal(getCard(store, { id: A.id }, { now: T0 + 1000 }).stale, false);
});

test('refreshCard: a card published with a lifetime under the interval is due at its expiry', async (t) => {
  const { lease } = setup(t);
  const ps = fakePubSub();
  const out = await refreshCard(refreshArgs(lease, ps, { now: T0, lifetimeMs: 1000 }));
  assert.equal(out.outcome, 'published');
  assert.equal(out.expires, T0 + 1000);
  assert.equal(out.due, T0 + 1000, 'min(created + 24 h, expires)');
  const fresh = await refreshCard(refreshArgs(lease, ps, { now: T0 + 999, lifetimeMs: 1000 }));
  assert.deepEqual(fresh, { outcome: 'fresh', due: T0 + 1000 });
  const again = await refreshCard(refreshArgs(lease, ps, { now: T0 + 1000, lifetimeMs: 1000 }));
  assert.equal(again.outcome, 'published');
  assert.equal(again.due, T0 + 2000);
});

test('refreshCard: an own card expired long ago is not fresh', async (t) => {
  const { store, lease } = setup(t);
  // created "now - 1 h", but expired: the interval alone would call it fresh
  storeCard(store, card(A, { created: T0 - 3_600_000, expires: T0 - 3_600_000 + 1000 }));
  const ps = fakePubSub();
  const out = await refreshCard(refreshArgs(lease, ps, { now: T0 }));
  assert.equal(out.outcome, 'published');
});

// ============================================================ startCardRefresh

// A safety bound only, far above what such a test takes: it stops a test that
// hangs. No verdict depends on it.
const T = { timeout: 30_000 };

// The refresh waits on setTimeout and reads Date, so these cases hold both
// (fixtures/held-clock.js) and move them one millisecond at a time, turning the
// event loop after each: work that a timer starts runs at its own time, and a
// wait that this work arms still falls inside the span being watched. What is
// promised at an instant is checked there. Nothing awaits the refresh without
// moving the clock, and stop() has a limit on that clock, so a late refresh, or
// a stop that never ends, fails an assertion instead of hanging.
const STOP_LIMIT_MS = 5000;

function heldRefresh(t, setupOptions) {
  const { s, file, lease, clock } = setup(t, { ...setupOptions, hold: true });
  const start = (options) => {
    const h = startCardRefresh({ lease, ...options });
    // Also after a failed assertion; a stop() that stays pending does not
    // keep the rest of the cleanup from running.
    s.onCleanup(() => clock.finish(h.stop(), 'stop() at the end of the test', STOP_LIMIT_MS));
    return h;
  };
  const stopped = (promise) => clock.finish(promise, 'stop()', STOP_LIMIT_MS);
  return { s, file, clock, start, stopped };
}

test('startCardRefresh publishes at once, again after the interval, and stops on stop()', T, async (t) => {
  const { clock, start, stopped } = heldRefresh(t);
  const ps = fakePubSub();
  const errors = [];
  const h = start({
    pubsub: ps, identity: A, address: 'a/b/c', account: ACCOUNT,
    intervalMs: 300, retryMs: 50, onError: (e) => errors.push(e),
  });
  assert.equal(h.running, true);
  await clock.runDue();
  assert.equal(ps.published.length, 1, 'the first publish, at once');
  await clock.advance(299);
  assert.equal(ps.published.length, 1, 'nothing more before the interval');
  await clock.advance(1);
  assert.equal(ps.published.length, 2, 'the second publish, after the interval');
  const [c1, c2] = ps.published.map((p) => readCard(p));
  assert.equal(c2.created - c1.created, 300, `second card ${c2.created - c1.created} ms after the first`);
  assert.equal(c1.id, idText(A.id));
  const count = ps.published.length; // counted at the stop, before anything else runs
  const ending = h.stop();
  assert.equal(h.running, false);
  await stopped(ending);
  await clock.advance(700); // past the moments when the next two would have been due
  assert.equal(ps.published.length, count, 'nothing after stop');
  assert.deepEqual(errors, []);
});

// startCardRefresh wakes at the expiry when it comes before the interval.
test('startCardRefresh wakes at the card expiry when that comes before the interval', T, async (t) => {
  const { clock, start, stopped } = heldRefresh(t);
  const ps = fakePubSub();
  const errors = [];
  const h = start({
    pubsub: ps, identity: A, address: 'a/b/c', account: ACCOUNT,
    lifetimeMs: 1000, retryMs: 50, onError: (e) => errors.push(e),
  }); // intervalMs: the default 24 h
  await clock.runDue();
  assert.equal(ps.published.length, 1, 'the first publish');
  await clock.advance(999);
  assert.equal(ps.published.length, 1, 'nothing more before the first card expires');
  await clock.advance(1);
  assert.equal(ps.published.length, 2, 'a publish at the first card expiry');
  const [c1, c2] = ps.published.map((p) => readCard(p));
  assert.equal(c1.expires - c1.created, 1000);
  assert.equal(c2.created, c1.expires, `the second card (${c2.created - c1.created} ms later) comes at the first expiry`);
  await stopped(h.stop());
  assert.deepEqual(errors, []);
});

test('startCardRefresh retries after an error through onError', T, async (t) => {
  const { clock, start, stopped } = heldRefresh(t);
  const down = new PubSubError('UNAVAILABLE', 'publish directory: HTTP 503 UNAVAILABLE', 503);
  let attempts = 0;
  const times = [];
  const ps = fakePubSub({
    publishError: () => {
      attempts += 1;
      times.push(Date.now());
      return attempts === 1 ? down : null;
    },
  });
  const errors = [];
  const h = start({
    pubsub: ps, identity: A, address: 'a/b/c', account: ACCOUNT,
    intervalMs: 60_000, retryMs: 100, onError: (e) => errors.push(e),
  });
  await clock.runDue();
  assert.equal(attempts, 1, 'the first attempt, at once');
  await clock.advance(99);
  assert.equal(attempts, 1, 'no retry before retryMs');
  await clock.advance(1);
  assert.equal(ps.published.length, 1, 'the retry publishes');
  assert.deepEqual(errors, [down]);
  assert.equal(times[1] - times[0], 100, `retried after ${times[1] - times[0]} ms`);
  assert.equal(h.running, true);
  const ending = h.stop();
  assert.equal(h.running, false);
  await stopped(ending);
});

test('startCardRefresh stops for good when the lease is lost', T, async (t) => {
  const { s, file, clock, start } = heldRefresh(t, LOSABLE);
  const ps = fakePubSub();
  const h = start({
    pubsub: ps, identity: A, address: 'a/b/c', account: ACCOUNT,
    intervalMs: 200, retryMs: 50, onError: () => {},
  });
  await clock.runDue();
  assert.equal(ps.published.length, 1, 'the first publish');
  await takeOver(s, file);
  await clock.advance(200); // the next refresh is due
  assert.equal(h.running, false, 'the refresh stopped');
  await clock.advance(500); // past every retry and refresh that could still be due
  assert.equal(ps.published.length, 1, 'nothing published after the lease was lost');
});

test('startCardRefresh without the lease stops at once and publishes nothing', T, async (t) => {
  const { clock, start } = heldRefresh(t, { acquire: false });
  const ps = fakePubSub();
  const h = start({
    pubsub: ps, identity: A, address: 'a/b/c', account: ACCOUNT,
    intervalMs: 200, retryMs: 50, onError: () => {},
  });
  await clock.runDue();
  assert.equal(h.running, false, 'the refresh stopped');
  await clock.advance(300); // past the moments a retry or a refresh would have been due
  assert.deepEqual(ops(ps, 'publish'), []);
});
