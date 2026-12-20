// Tests for issue 18 (18.1): New keys / key rotation across core modules
// (identity, store, friends, receive, publisher, directory, mailroom, tools).
// Spec:
//   - openspec/changes/add-agent-messaging/specs/identity-and-friends/spec.md
//     ("New keys keep the same inbox", "Private keys stay inside the mailroom's code")
//   - openspec/changes/add-agent-messaging/specs/harness-plugins/spec.md
//     ("The same tools everywhere")
//   - openspec/changes/add-agent-messaging/design.md
//     ("On each machine", "Wire format v1", "Friend states")
// Interface: work/issue-18-new-keys/interface.md sections 1-7.
//
// All temp folders live under scratch(t) (<repo>/.tmp). Expected values are
// derived from the interface and spec, never by calling the implementation
// under test.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as identityMod from '../../core/identity.js';
import * as friendsMod from '../../core/friends.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { encodeSigned, decodeSigned } from '../../core/wire.js';
import { signBoth, verifyBoth } from '../../core/signature.js';
import { seal, open as openSealed } from '../../core/seal.js';
import { friendCode, friendCodeRaw, encodeBase32 } from '../../core/friend-code.js';
import { cardKeys, makeCard, readCard, storeCard, getCard, publishCard, refreshCard, startCardRefresh } from '../../core/directory.js';
import { createPublisher } from '../../core/publisher.js';
import { DEFER, enqueue, runOutbox } from '../../core/outbox.js';
import { startMailroom } from '../../core/mailroom.js';
import { createTools } from '../../core/tools.js';
import { listUnread } from '../../core/notices.js';
import { setChat } from '../../core/chats.js';
import * as receive from '../../core/receive.js';
import { TokenError } from '../../core/gcloud-tokens.js';
import { PubSubError } from '../../core/pubsub.js';
import { scratch, sleep, waitFor } from './helpers/procs.js';
import { PRE_CHAT_SCHEMA } from './helpers/pre-chat-schema.js';
import { fakeGoogle } from './helpers/google.js';
import {
  A, B, C, B2, T0, NOW, SECOND, MINUTE, HOUR, DAY, WEEK,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ADDRESS, SUBSCRIPTION, REPLY_TO,
  certs, hex, mid, req, seedsOf, codeRaw, selfOf, xwingPublic, frame,
  makeMessage, notice, redeliver, makeToken, audienceOf,
  setup, storeCardOf, befriend, addOnly, messageRows, pendingRows, outboxRows,
  fakePubSub, acks, fakeTime,
} from './helpers/messages.js';
import {
  idText, codeOf, cardOf, putCard, befriendOn, addOn, keptHelloOn,
  rowsOfKind, fakeHolder, secretsOf, assertNoSecret,
} from './helpers/peers.js';

const isWindows = process.platform === 'win32';
const WINDOWS_NOTE = 'Windows uses an icacls rule for the user alone; untested here';
const T = { timeout: 30_000 };
const ADDRESS_A = ADDRESS.get(A);
const ADDRESS_B = ADDRESS.get(B);
const ADDRESS_B2 = 'owner/mac-b/codex';
const ROBOT = 'mac-a-msg@my-gcp-project.iam.gserviceaccount.com';
const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };

// Additional rotated identities sharing B's id (for K1 -> K2 -> K3 tests).
const B3 = {
  id: Buffer.from(B.id),
  xwingSeed: Buffer.alloc(32, 0x71),
  ed25519Seed: Buffer.alloc(32, 0x72),
  mldsaSeed: Buffer.alloc(32, 0x73),
};

// Rotated identities sharing A's id (for opening with previous.xwingSeed).
const A2 = {
  id: Buffer.from(A.id),
  xwingSeed: Buffer.alloc(32, 0x81),
  ed25519Seed: Buffer.alloc(32, 0x82),
  mldsaSeed: Buffer.alloc(32, 0x83),
  previous: { xwingSeed: Buffer.from(A.xwingSeed), rotatedAt: T0 },
};
const A3 = {
  id: Buffer.from(A.id),
  xwingSeed: Buffer.alloc(32, 0x91),
  ed25519Seed: Buffer.alloc(32, 0x92),
  mldsaSeed: Buffer.alloc(32, 0x93),
  previous: { xwingSeed: Buffer.from(A2.xwingSeed), rotatedAt: T0 + HOUR },
};

const reqExport = (mod, name) => {
  assert.equal(typeof mod[name], 'function', `expected exported function ${name}`);
  return mod[name];
};

const modeOf = (p) => fs.statSync(p).mode & 0o777;

function assertKeysEqual(actual, expected, label = 'keys') {
  assert.ok(actual && typeof actual === 'object', `${label} must be an object`);
  for (const field of ['x25519', 'mlkem', 'ed25519', 'mldsa']) {
    assert.ok(Buffer.isBuffer(actual[field]), `${label}.${field} must be a Buffer`);
    assert.ok(actual[field].equals(expected[field]), `${label}.${field} must match`);
  }
}

function assertIdentityError(fn, fileContent, secrets = []) {
  let caught;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, 'must throw an Error');
  assert.equal(caught.code, 'AGENT_MSG_IDENTITY');
  const text = `${caught.message}\n${caught.stack ?? ''}`;
  const content = String(fileContent ?? '');
  for (let i = 0; i + 16 <= content.length; i += 8) {
    const piece = content.slice(i, i + 16);
    assert.ok(!text.includes(piece), `error must not leak file content: ${JSON.stringify(piece)}`);
  }
  for (const s of secrets) {
    for (const enc of ['hex', 'base64', 'base64url']) {
      assert.ok(!text.includes(Buffer.from(s).toString(enc)), `error must not leak seed (${enc})`);
    }
  }
}

// Build a signed inner card + parsed readCard result for an identity.
function buildInnerCard(who, {
  created = T0,
  expires = created + 10 * DAY,
  address = ADDRESS_B2,
  account = ACCOUNT_B,
  id = mid(0x7e),
  edSigner = who,
  mlSigner = who,
} = {}) {
  const signedCard = encodeSigned({
    kind: 'card',
    from: who.id,
    to: Buffer.alloc(16),
    id,
    created,
    expires,
    account,
    payload: { address, ...cardKeys(who) },
  });
  const ed25519 = signBoth(signedCard, seedsOf(edSigner)).ed25519;
  const mldsa = signBoth(signedCard, seedsOf(mlSigner)).mldsa;
  const card = readCard({
    data: frame(signedCard, ed25519, mldsa),
    attributes: { v: '1', k: 'card' },
  });
  return { signedCard, ed25519, mldsa, card };
}

// Build a decoded rotate message + parsed inner card for direct core/friends.js tests.
function buildDecodedRotate({
  from = B,
  to = A,
  newWho = B2,
  id = mid(0x41),
  created = T0,
  expires = created + DAY,
  cardCreated = created,
  cardExpires = cardCreated + 10 * DAY,
  address = ADDRESS_B2,
  account = ACCOUNT_B,
} = {}) {
  const inner = buildInnerCard(newWho, { created: cardCreated, expires: cardExpires, address, account });
  const message = {
    kind: 'rotate',
    from: from.id,
    to: to.id,
    id,
    created,
    expires,
    account,
    payload: { card: inner.signedCard, ed25519: inner.ed25519, mldsa: inner.mldsa },
  };
  return { message, card: inner.card, inner };
}

// Build a sealed Pub/Sub rotate message for core/receive.js tests.
function buildRotatePulled({
  from = B,
  to = A,
  newWho = B2,
  id = mid(0x41),
  created = T0,
  expires = created + DAY,
  cardCreated = created,
  cardExpires = cardCreated + 10 * DAY,
  address = ADDRESS_B2,
  account = ACCOUNT_B,
  signer = from,
  edSigner = signer,
  mlSigner = signer,
  innerEdSigner = newWho,
  innerMlSigner = newWho,
  sealFor = to,
  token = null,
  ackId = 'ack-rot-1',
} = {}) {
  const signedCard = encodeSigned({
    kind: 'card',
    from: newWho.id,
    to: Buffer.alloc(16),
    id: mid(0x7e),
    created: cardCreated,
    expires: cardExpires,
    account,
    payload: { address, ...cardKeys(newWho) },
  });
  const innerEd = signBoth(signedCard, seedsOf(innerEdSigner)).ed25519;
  const innerMl = signBoth(signedCard, seedsOf(innerMlSigner)).mldsa;
  return makeMessage({
    kind: 'rotate',
    from,
    to,
    id,
    created,
    expires,
    account,
    payload: { card: signedCard, ed25519: innerEd, mldsa: innerMl },
    signer,
    edSigner,
    mlSigner,
    sealFor,
    token,
    ackId,
  });
}

function unframe(buffer) {
  const parts = [];
  let at = 0;
  while (at < buffer.length) {
    const length = buffer.readUInt32BE(at);
    at += 4;
    parts.push(buffer.subarray(at, at + length));
    at += length;
  }
  return parts;
}

const lastAudit = (store) => store.auditLog().at(-1);

// ============================================================ 1. core/identity.js

describe('core/identity.js: rotation, previous key, identityReader and resolveIdentity', () => {
  // Requirement: identity-and-friends "New keys keep the same inbox"; interface §1.
  test('loadOrCreateIdentity and readIdentity expose previous: null before rotation, and previous is absent in identity.json', (t) => {
    const s = scratch(t, 'issue18-id-');
    const dir = path.join(s.dir, 'claude-code');
    const created = identityMod.loadOrCreateIdentity(dir);
    assert.equal(created.previous, null, 'previous is null before first rotation');
    const read = identityMod.readIdentity(dir);
    assert.equal(read.previous, null, 'readIdentity returns previous: null');
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'identity.json'), 'utf8'));
    assert.equal('previous' in json, false, 'previous is absent in identity.json before first rotation');
  });

  // Requirement: identity-and-friends "New keys keep the same inbox" & "Private keys stay inside"; interface §1.
  test('rotateIdentity keeps id, replaces all three seeds, writes only previous.xwingSeed + rotatedAt (no old signing seeds), keeps mode 0600', (t) => {
    const rotateIdentity = reqExport(identityMod, 'rotateIdentity');
    const s = scratch(t, 'issue18-id-');
    const dir = path.join(s.dir, 'claude-code');
    const file = path.join(dir, 'identity.json');
    const initial = identityMod.loadOrCreateIdentity(dir);

    const { previous, current } = rotateIdentity(dir, { now: T0 });

    // Returned previous matches initial (including signing seeds in memory only).
    assert.ok(previous.id.equals(initial.id));
    assert.ok(previous.xwingSeed.equals(initial.xwingSeed));
    assert.ok(previous.ed25519Seed.equals(initial.ed25519Seed));
    assert.ok(previous.mldsaSeed.equals(initial.mldsaSeed));

    // Returned current keeps id, replaces all three seeds, records previous.
    assert.ok(current.id.equals(initial.id), 'identity id does not change');
    assert.equal(current.xwingSeed.length, 32);
    assert.equal(current.ed25519Seed.length, 32);
    assert.equal(current.mldsaSeed.length, 32);
    assert.notEqual(hex(current.xwingSeed), hex(initial.xwingSeed), 'xwingSeed replaced');
    assert.notEqual(hex(current.ed25519Seed), hex(initial.ed25519Seed), 'ed25519Seed replaced');
    assert.notEqual(hex(current.mldsaSeed), hex(initial.mldsaSeed), 'mldsaSeed replaced');
    assert.ok(current.previous && typeof current.previous === 'object', 'current.previous set');
    assert.ok(Buffer.isBuffer(current.previous.xwingSeed), 'previous.xwingSeed is a Buffer');
    assert.ok(current.previous.xwingSeed.equals(initial.xwingSeed), 'previous.xwingSeed matches old xwingSeed');
    assert.equal(current.previous.rotatedAt, T0, 'previous.rotatedAt matches now');

    // Disk file: mode 0600, exact previous shape, NO old signing seeds anywhere in file!
    if (!isWindows) assert.equal(modeOf(file).toString(8), '600', 'identity.json stays mode 0600');
    const raw = fs.readFileSync(file, 'utf8');
    const json = JSON.parse(raw);
    assert.equal(json.id, hex(initial.id));
    assert.deepEqual(json.previous, { xwingSeed: hex(initial.xwingSeed), rotatedAt: T0 });
    for (const oldSigning of [initial.ed25519Seed, initial.mldsaSeed]) {
      for (const enc of ['hex', 'base64', 'base64url']) {
        assert.ok(!raw.includes(oldSigning.toString(enc)), `identity.json must not hold old signing seed (${enc})`);
        assert.ok(!raw.includes(oldSigning.toString(enc).toUpperCase()), `identity.json must not hold old signing seed (${enc} upper)`);
      }
      assert.ok(!raw.includes(encodeBase32(oldSigning)), 'identity.json must not hold old signing seed (base32)');
    }

    // Re-reading from disk returns current with previous.
    const reloaded = identityMod.readIdentity(dir);
    assert.ok(reloaded.id.equals(current.id));
    assert.ok(reloaded.xwingSeed.equals(current.xwingSeed));
    assert.ok(reloaded.ed25519Seed.equals(current.ed25519Seed));
    assert.ok(reloaded.mldsaSeed.equals(current.mldsaSeed));
    assert.ok(reloaded.previous.xwingSeed.equals(initial.xwingSeed));
    assert.equal(reloaded.previous.rotatedAt, T0);
  });

  // Requirement: "keep its previous X-Wing key for opening only until its next rotation"; interface §1.
  test('a second rotateIdentity replaces previous.xwingSeed with the second key, dropping the first', (t) => {
    const rotateIdentity = reqExport(identityMod, 'rotateIdentity');
    const s = scratch(t, 'issue18-id-');
    const dir = path.join(s.dir, 'codex');
    const k1 = identityMod.loadOrCreateIdentity(dir);
    const r1 = rotateIdentity(dir, { now: T0 });
    const k2 = r1.current;
    const r2 = rotateIdentity(dir, { now: T0 + HOUR });
    const k3 = r2.current;

    assert.ok(k3.id.equals(k1.id), 'same id across two rotations');
    assert.ok(k3.previous.xwingSeed.equals(k2.xwingSeed), 'previous is now K2');
    assert.equal(k3.previous.rotatedAt, T0 + HOUR);
    const raw = fs.readFileSync(path.join(dir, 'identity.json'), 'utf8');
    assert.ok(!raw.includes(hex(k1.xwingSeed)), 'K1 xwingSeed dropped from disk');
    assert.ok(!raw.includes(hex(k1.ed25519Seed)), 'K1 ed25519Seed absent from disk');
    assert.ok(!raw.includes(hex(k2.ed25519Seed)), 'K2 ed25519Seed absent from disk');
    assert.ok(!raw.includes(hex(k2.mldsaSeed)), 'K2 mldsaSeed absent from disk');
  });

  // Requirement: interface §1 error paths for rotateIdentity.
  test('rotateIdentity throws AGENT_MSG_IDENTITY when identity.json is missing or corrupt and writes nothing', (t) => {
    const rotateIdentity = reqExport(identityMod, 'rotateIdentity');
    const s = scratch(t, 'issue18-id-');
    const missingDir = path.join(s.dir, 'missing');
    assertIdentityError(() => rotateIdentity(missingDir, { now: T0 }), '');
    assert.equal(fs.existsSync(missingDir), false, 'does not create missing dir');

    const corruptDir = path.join(s.dir, 'corrupt');
    fs.mkdirSync(corruptDir, { recursive: true });
    const file = path.join(corruptDir, 'identity.json');
    const content = 'NOT-JSON-SECRET-MARKER-9988776655443322';
    fs.writeFileSync(file, content, { mode: 0o600 });
    assertIdentityError(() => rotateIdentity(corruptDir, { now: T0 }), content);
    assert.equal(fs.readFileSync(file, 'utf8'), content, 'corrupt file left byte for byte');
  });

  // Requirement: interface §1 invalid now -> TypeError, file untouched.
  test('rotateIdentity throws TypeError for invalid now values and leaves identity.json untouched', (t) => {
    const rotateIdentity = reqExport(identityMod, 'rotateIdentity');
    const s = scratch(t, 'issue18-id-');
    const dir = path.join(s.dir, 'codex');
    identityMod.loadOrCreateIdentity(dir);
    const before = fs.readFileSync(path.join(dir, 'identity.json'), 'utf8');
    for (const bad of [-1, 1.5, NaN, Infinity, -Infinity, '1700000000000', null, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => rotateIdentity(dir, { now: bad }), TypeError, `now=${String(bad)} must throw TypeError`);
    }
    assert.equal(fs.readFileSync(path.join(dir, 'identity.json'), 'utf8'), before, 'file untouched');
  });

  // Requirement: interface §1 malformed previous in identity.json throws AGENT_MSG_IDENTITY without leaking.
  test('malformed previous in identity.json throws AGENT_MSG_IDENTITY on readIdentity and loadOrCreateIdentity without leaking seeds', (t) => {
    const s = scratch(t, 'issue18-id-');
    const dir = path.join(s.dir, 'codex');
    const file = path.join(dir, 'identity.json');
    const base = identityMod.loadOrCreateIdentity(dir);
    const validObj = JSON.parse(fs.readFileSync(file, 'utf8'));
    const secrets = [base.xwingSeed, base.ed25519Seed, base.mldsaSeed];
    const badPreviousValues = [
      'not-an-object',
      ['array'],
      42,
      true,
      {},
      { xwingSeed: 'aa'.repeat(31), rotatedAt: T0 }, // too short
      { xwingSeed: 'aa'.repeat(33), rotatedAt: T0 }, // too long
      { xwingSeed: 'zz'.repeat(32), rotatedAt: T0 }, // non-hex
      { xwingSeed: 'ab'.repeat(32), rotatedAt: -1 }, // negative
      { xwingSeed: 'ab'.repeat(32), rotatedAt: 1.5 }, // non-integer
      { xwingSeed: 'ab'.repeat(32), rotatedAt: '1700000000000' }, // string
      { xwingSeed: 'ab'.repeat(32), rotatedAt: 1e20 }, // not safe integer
    ];
    for (const bad of badPreviousValues) {
      const content = JSON.stringify({ ...validObj, previous: bad }, null, 2);
      fs.writeFileSync(file, content, { mode: 0o600 });
      assertIdentityError(() => identityMod.readIdentity(dir), content, secrets);
      assertIdentityError(() => identityMod.loadOrCreateIdentity(dir), content, secrets);
      assert.equal(fs.readFileSync(file, 'utf8'), content, 'malformed file left untouched');
    }
  });

  // Requirement: interface §1 identityReader and resolveIdentity reload on atomic replacement.
  test('identityReader reloads automatically after rotateIdentity and resolveIdentity accepts object or getter', (t) => {
    const rotateIdentity = reqExport(identityMod, 'rotateIdentity');
    const identityReader = reqExport(identityMod, 'identityReader');
    const resolveIdentity = reqExport(identityMod, 'resolveIdentity');
    const s = scratch(t, 'issue18-id-');
    const dir = path.join(s.dir, 'claude-code');
    const first = identityMod.loadOrCreateIdentity(dir);

    const reader = identityReader(dir);
    assert.equal(typeof reader, 'function');
    assert.ok(reader().xwingSeed.equals(first.xwingSeed));
    assert.equal(reader().previous, null);

    // resolveIdentity with plain object vs function
    assert.equal(resolveIdentity(first), first);
    assert.ok(resolveIdentity(reader).xwingSeed.equals(first.xwingSeed));

    // Rotate on disk: reader picks up the new identity without creating a new reader.
    const { current } = rotateIdentity(dir, { now: T0 });
    const after = reader();
    assert.ok(after.id.equals(first.id));
    assert.ok(after.xwingSeed.equals(current.xwingSeed), 'reader reloaded new xwingSeed');
    assert.ok(after.ed25519Seed.equals(current.ed25519Seed), 'reader reloaded new ed25519Seed');
    assert.ok(after.previous.xwingSeed.equals(first.xwingSeed), 'reader reloaded previous.xwingSeed');
    assert.ok(resolveIdentity(reader).xwingSeed.equals(current.xwingSeed));
  });
});

// ============================================================ 2. core/store.js & core/friends.js

describe('core/store.js & core/friends.js: key pinning, receiveRotate, pendingRotations, confirmRotation, removeFriend', () => {
  // Requirement: interface §2 friends.address column in new stores and upgraded pre-18 stores.
  test('openStore creates friends.address on new databases and adds it when upgrading a pre-18 database', (t) => {
    const s = scratch(t, 'issue18-store-');
    const fresh = openStore(path.join(s.dir, 'fresh.db'));
    s.onCleanup(() => fresh.close());
    const freshCols = fresh.db.prepare('PRAGMA table_info(friends)').all().map((c) => c.name);
    assert.ok(freshCols.includes('address'), 'fresh store has friends.address');

    // Simulate a pre-18 store created with PRE_CHAT_SCHEMA (no friends.address).
    const oldFile = path.join(s.dir, 'old.db');
    const raw = new DatabaseSync(oldFile);
    raw.exec(PRE_CHAT_SCHEMA);
    raw.close();
    const upgraded = openStore(oldFile);
    s.onCleanup(() => upgraded.close());
    const upCols = upgraded.db.prepare('PRAGMA table_info(friends)').all().map((c) => c.name);
    assert.ok(upCols.includes('address'), 'upgraded pre-18 store gains friends.address');
  });

  // Requirement: interface §3 pinning on addFriend (kept hello), receiveHello, receiveAccept; getFriend 6-field shape.
  test('pinning keys and address when friendship is recorded via addFriend (kept hello), receiveHello and receiveAccept', (t) => {
    const friendKeys = reqExport(friendsMod, 'friendKeys');
    const pinnedKeys = reqExport(friendsMod, 'pinnedKeys');
    const pinnedAddress = reqExport(friendsMod, 'pinnedAddress');
    const s = scratch(t, 'issue18-fr-');

    // Case 1: receiveHello completes friendship with explicit keys & address.
    const st1 = openStore(path.join(s.dir, 's1.db'), { now: () => T0 });
    s.onCleanup(() => st1.close());
    friendsMod.addFriend(st1, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: T0 });
    const h1 = friendsMod.receiveHello(st1, {
      self: selfOf(A),
      message: {
        kind: 'hello', from: B.id, to: A.id, id: mid(1), created: T0, expires: T0 + DAY,
        payload: { request: req(1), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
      },
      now: T0,
      keys: cardKeys(B),
      address: ADDRESS_B,
    });
    assert.equal(h1.outcome, 'friend');
    const fk1 = friendKeys(st1, B.id);
    assertKeysEqual(fk1.pinned, cardKeys(B), 'receiveHello pinned keys');
    assert.equal(fk1.previous, null);
    assert.equal(fk1.address, ADDRESS_B);
    assertKeysEqual(friendKeys(st1, idText(B.id)).pinned, cardKeys(B), 'friendKeys accepts 26-char base32 id');
    assert.equal(friendKeys(st1, C.id), null, 'unknown peer returns null');
    // getFriend keeps its exact 6-field shape
    assert.deepEqual(
      Object.keys(friendsMod.getFriend(st1, B.id)).sort(),
      ['code', 'friend', 'id', 'outstandingRequest', 'ownerAddedAt', 'removedAt'],
    );

    // Case 2: addFriend completes friendship via kept hello (with explicit peer.keys/peer.address).
    const st2 = openStore(path.join(s.dir, 's2.db'), { now: () => T0 });
    s.onCleanup(() => st2.close());
    keptHelloOn(st2, A, B, { now: T0 });
    const a2 = friendsMod.addFriend(st2, {
      self: selfOf(A),
      peer: { id: B.id, code: codeRaw(B), keys: cardKeys(B), address: ADDRESS_B },
      now: T0 + MINUTE,
    });
    assert.equal(a2.outcome, 'friend');
    assertKeysEqual(pinnedKeys(st2, B.id, { now: T0 + MINUTE }), cardKeys(B), 'addFriend pinned keys');
    assert.equal(pinnedAddress(st2, B.id, { now: T0 + MINUTE }), ADDRESS_B);

    // Case 3: receiveAccept completes friendship and falls back to matching cards row when keys/address omitted.
    const st3 = openStore(path.join(s.dir, 's3.db'), { now: () => T0 });
    s.onCleanup(() => st3.close());
    putCard(st3, B, { now: T0 - HOUR });
    const reqId = friendsMod.addFriend(st3, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: T0 }).request;
    const acc = friendsMod.receiveAccept(st3, {
      self: selfOf(A),
      message: {
        kind: 'accept', from: B.id, to: A.id, id: mid(2), created: T0 + SECOND, expires: T0 + DAY,
        payload: { request: Buffer.from(reqId, 'hex'), senderCode: codeRaw(B), receiverCode: codeRaw(A) },
      },
      now: T0 + MINUTE,
    });
    assert.equal(acc.outcome, 'friend');
    assertKeysEqual(friendKeys(st3, B.id).pinned, cardKeys(B), 'receiveAccept pins from matching card');
    assert.equal(friendKeys(st3, B.id).address, ADDRESS_B);
  });

  // Requirement: interface §3 pinnedKeys/pinnedAddress survive card overwrite and handle pre-18 NULL rows.
  test('pinnedKeys and pinnedAddress survive a newer unconfirmed card in cards, and fall back safely for pre-18 NULL rows', (t) => {
    const pinnedKeys = reqExport(friendsMod, 'pinnedKeys');
    const pinnedAddress = reqExport(friendsMod, 'pinnedAddress');
    const s = scratch(t, 'issue18-pin-');
    const store = openStore(path.join(s.dir, 'store.db'), { now: () => T0 });
    s.onCleanup(() => store.close());

    befriendOn(store, A, B, { now: T0 - DAY });
    // Now a newer unconfirmed card for B2 overwrites cards for B's id!
    putCard(store, B2, { now: T0, address: 'owner/mac-new/codex' });
    assert.equal(getCard(store, { id: B.id }).code, codeOf(B2), 'setup: cards now holds B2');

    // Pinned keys & address still return B's original pinned values.
    assertKeysEqual(pinnedKeys(store, B.id, { now: NOW }), cardKeys(B), 'pinnedKeys ignores unconfirmed newer card');
    assert.equal(pinnedAddress(store, B.id, { now: NOW }), ADDRESS_B, 'pinnedAddress ignores unconfirmed newer card');

    // Simulate a pre-18 friend row where pinned_keys and address are NULL.
    const storeOld = openStore(path.join(s.dir, 'old.db'), { now: () => T0 });
    s.onCleanup(() => storeOld.close());
    befriendOn(storeOld, A, B, { now: T0 - DAY });
    storeOld.db.prepare('UPDATE friends SET pinned_keys = NULL, address = NULL WHERE id = ?').run(idText(B.id));
    // Matching card still in cards -> falls back cleanly.
    assertKeysEqual(pinnedKeys(storeOld, B.id, { now: NOW }), cardKeys(B), 'pre-18 NULL falls back to matching card');
    assert.equal(pinnedAddress(storeOld, B.id, { now: NOW }), ADDRESS_B, 'pre-18 NULL address falls back to matching card');
    // Once cards is overwritten by a different code (B2), fallback MUST return null (never unpinned keys!).
    putCard(storeOld, B2, { now: T0, address: 'owner/mac-new/codex' });
    assert.equal(pinnedKeys(storeOld, B.id, { now: NOW }), null, 'NULL pinned_keys + mismatched card returns null');
    assert.equal(pinnedAddress(storeOld, B.id, { now: NOW }), null, 'NULL address + mismatched card returns null');
  });

  // Requirement: interface §3 receiveRotate happy path, replacement, superseded, expiry cap, and all refusals.
  test('receiveRotate stores pending-rotate without changing friend keys, replaces with newer, refuses older/equal and invalid cases', (t) => {
    const receiveRotate = reqExport(friendsMod, 'receiveRotate');
    const pendingRotations = reqExport(friendsMod, 'pendingRotations');
    const friendKeys = reqExport(friendsMod, 'friendKeys');
    const s = scratch(t, 'issue18-rot-');
    const store = openStore(path.join(s.dir, 'store.db'), { now: () => T0 });
    s.onCleanup(() => store.close());

    // Refused: not-friends (unknown, added, removed)
    const r0 = buildDecodedRotate({ id: mid(1), created: T0, expires: T0 + DAY });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: r0.message, card: r0.card, now: NOW }), { outcome: 'not-friends' });

    addOn(store, A, C, { now: T0 - DAY });
    const rAdded = buildDecodedRotate({ from: C, newWho: { ...B2, id: C.id }, id: mid(2), created: T0, expires: T0 + DAY });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rAdded.message, card: rAdded.card, now: NOW }), { outcome: 'not-friends' });

    // Befriend B, remove, then re-befriend at T0 - HOUR so removed_at is set at T0 - 2*HOUR.
    befriendOn(store, A, B, { now: T0 - 3 * HOUR });
    friendsMod.removeFriend(store, { peerId: B.id, now: T0 - 2 * HOUR });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: r0.message, card: r0.card, now: NOW }), { outcome: 'not-friends' });

    // Re-befriend B after removal (card is already in store from initial befriendOn)
    befriendOn(store, A, B, { now: T0 - HOUR, card: false });

    // Refused: stale (created <= removed_at; test exact boundary created === removed_at)
    const rStale = buildDecodedRotate({ id: mid(3), created: T0 - 2 * HOUR, expires: T0 + DAY });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rStale.message, card: rStale.card, now: NOW }), { outcome: 'stale' });

    // Refused: not-for-us
    const rWrongTo = buildDecodedRotate({ to: C, id: mid(4), created: T0, expires: T0 + DAY });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rWrongTo.message, card: rWrongTo.card, now: NOW }), { outcome: 'not-for-us' });

    // Refused: expired (message expired at boundary now === message.expires, and inner card expired at boundary now === card.expires)
    const rMsgExp = buildDecodedRotate({ id: mid(5), created: T0, expires: NOW });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rMsgExp.message, card: rMsgExp.card, now: NOW }), { outcome: 'expired' });
    const rCardExp = buildDecodedRotate({ id: mid(6), created: T0, expires: NOW + DAY, cardCreated: T0, cardExpires: NOW });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rCardExp.message, card: rCardExp.card, now: NOW }), { outcome: 'expired' });

    // Refused: same-keys (inner card code equals current friend's code)
    const rSame = buildDecodedRotate({ newWho: B, id: mid(7), created: T0, expires: T0 + DAY });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rSame.message, card: rSame.card, now: NOW }), { outcome: 'same-keys' });

    // Valid rotate with far-future expiry (tests 7-day cap from receipt time `NOW`)
    const rValid = buildDecodedRotate({
      id: mid(10),
      created: T0 + 1000,
      expires: NOW + 10 * DAY,
      cardCreated: T0 + 1000,
      cardExpires: NOW + 20 * DAY,
      address: ADDRESS_B2,
      account: ACCOUNT_B,
    });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rValid.message, card: rValid.card, now: NOW }), { outcome: 'pending' });
    // Does NOT change friends.code or friends.pinned_keys!
    assert.equal(friendsMod.getFriend(store, B.id).code, codeOf(B));
    assertKeysEqual(friendKeys(store, B.id).pinned, cardKeys(B));

    // pendingRotations lists it with expiry capped at NOW + 7 days
    const list1 = pendingRotations(store, { now: NOW });
    assert.equal(list1.length, 1);
    assert.deepEqual(list1[0], {
      id: idText(B.id),
      messageId: hex(mid(10)),
      code: codeOf(B2),
      address: ADDRESS_B2,
      account: ACCOUNT_B,
      created: T0 + 1000,
      expires: NOW + WEEK,
    });
    assert.deepEqual(pendingRotations(store, { peerId: B.id, now: NOW }), list1);
    assert.deepEqual(pendingRotations(store, { peerId: C.id, now: NOW }), []);

    // Same message_id again -> pending (idempotent)
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rValid.message, card: rValid.card, now: NOW }), { outcome: 'pending' });

    // Older or equal created (different message_id) -> superseded, existing kept
    const rOlder = buildDecodedRotate({ newWho: B3, id: mid(11), created: T0 + 500, expires: NOW + DAY });
    const rEqual = buildDecodedRotate({ newWho: B3, id: mid(12), created: T0 + 1000, expires: NOW + DAY });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rOlder.message, card: rOlder.card, now: NOW }), { outcome: 'superseded' });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rEqual.message, card: rEqual.card, now: NOW }), { outcome: 'superseded' });
    assert.equal(pendingRotations(store, { now: NOW })[0].code, codeOf(B2), 'superseded did not replace existing');

    // Newer valid rotate (created > existing.created) replaces existing!
    const rNewer = buildDecodedRotate({ newWho: B3, id: mid(13), created: T0 + 2000, expires: NOW + 2 * DAY, address: 'owner/mac-b3/codex' });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rNewer.message, card: rNewer.card, now: NOW }), { outcome: 'pending' });
    const list2 = pendingRotations(store, { now: NOW });
    assert.equal(list2.length, 1);
    assert.equal(list2[0].messageId, hex(mid(13)));
    assert.equal(list2[0].code, codeOf(B3));
    assert.equal(list2[0].address, 'owner/mac-b3/codex');
    assert.equal(list2[0].expires, NOW + 2 * DAY);

    // At expiry boundary (now === expires), pendingRotations hides it.
    assert.deepEqual(pendingRotations(store, { now: NOW + 2 * DAY }), []);
  });

  // Requirement: interface §3 confirmRotation happy/unhappy, pre-18 fallback, cards not overwritten if newer.
  test('confirmRotation switches pinned keys, moves old to previous_keys, updates code/address, preserves newer card, and refuses invalid cases', (t) => {
    const receiveRotate = reqExport(friendsMod, 'receiveRotate');
    const confirmRotation = reqExport(friendsMod, 'confirmRotation');
    const pendingRotations = reqExport(friendsMod, 'pendingRotations');
    const friendKeys = reqExport(friendsMod, 'friendKeys');
    const s = scratch(t, 'issue18-conf-');
    const store = openStore(path.join(s.dir, 'store.db'), { now: () => T0 });
    s.onCleanup(() => store.close());

    befriendOn(store, A, B, { now: T0 - DAY });

    // Malformed code throws AGENT_MSG_FORMAT
    for (const bad of ['', 'SHORT', codeOf(B2) + 'A', codeOf(B2).slice(0, 51) + '1', 123]) {
      assert.throws(() => confirmRotation(store, { code: bad, now: NOW }), { code: 'AGENT_MSG_FORMAT' });
    }

    // Card alone in cards without a rotate notice -> not-found
    putCard(store, B2, { now: T0 + HOUR, address: 'owner/mac-b2-newer/codex' });
    assert.deepEqual(confirmRotation(store, { code: codeOf(B2), now: NOW }), { outcome: 'not-found' });

    // Store a pending rotate whose inner card is slightly older than the card already in `cards`
    const rot = buildDecodedRotate({
      newWho: B2, id: mid(20), created: T0, expires: NOW + DAY,
      cardCreated: T0, cardExpires: NOW + 5 * DAY, address: ADDRESS_B2, account: 'b-new@example.com',
    });
    assert.deepEqual(receiveRotate(store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW }), { outcome: 'pending' });

    // Wrong code -> not-found, pending rotate stays intact
    assert.deepEqual(confirmRotation(store, { code: codeOf(B3), now: NOW }), { outcome: 'not-found' });
    assert.equal(pendingRotations(store, { now: NOW }).length, 1);

    // Expired at confirm time -> not-found
    const storeExp = openStore(path.join(s.dir, 'exp.db'), { now: () => T0 });
    s.onCleanup(() => storeExp.close());
    befriendOn(storeExp, A, B, { now: T0 - DAY });
    receiveRotate(storeExp, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW });
    assert.deepEqual(confirmRotation(storeExp, { code: codeOf(B2), now: NOW + DAY }), { outcome: 'not-found' });
    assert.equal(friendsMod.getFriend(storeExp, B.id).code, codeOf(B), 'expired confirm changed nothing');

    // Valid confirm (trimmed & lowercase code)
    const out = confirmRotation(store, { code: `  ${codeOf(B2).toLowerCase()}\n`, now: NOW + MINUTE });
    assert.deepEqual(out, {
      outcome: 'confirmed',
      id: idText(B.id),
      code: codeOf(B2),
      previousCode: codeOf(B),
      address: ADDRESS_B2,
      account: 'b-new@example.com',
    });
    // Friendship kept, code updated, keys switched, old keys in previous_keys, pending deleted
    assert.equal(friendsMod.isFriend(store, B.id), true);
    assert.equal(friendsMod.getFriend(store, B.id).code, codeOf(B2));
    const fk = friendKeys(store, B.id);
    assertKeysEqual(fk.pinned, cardKeys(B2), 'pinned is now B2');
    assertKeysEqual(fk.previous, cardKeys(B), 'previous is now B');
    assert.equal(fk.address, ADDRESS_B2);
    assert.deepEqual(pendingRotations(store, { now: NOW + MINUTE }), [], 'pending-rotate deleted');
    // Newer card already in `cards` (created T0 + HOUR) was NOT overwritten by older inner card (created T0).
    assert.equal(getCard(store, { id: B.id }).created, T0 + HOUR, 'newer card in cards preserved');

    // Confirming again -> not-found
    assert.deepEqual(confirmRotation(store, { code: codeOf(B2), now: NOW + 2 * MINUTE }), { outcome: 'not-found' });

    // Pre-18 row migration: pinned_keys was NULL, fallback matching card moves to previous_keys on confirm.
    const storeMig = openStore(path.join(s.dir, 'mig.db'), { now: () => T0 });
    s.onCleanup(() => storeMig.close());
    befriendOn(storeMig, A, B, { now: T0 - DAY });
    storeMig.db.prepare('UPDATE friends SET pinned_keys = NULL, address = NULL WHERE id = ?').run(idText(B.id));
    receiveRotate(storeMig, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW });
    const migOut = confirmRotation(storeMig, { code: codeOf(B2), now: NOW + MINUTE });
    assert.equal(migOut.outcome, 'confirmed');
    const fkMig = friendKeys(storeMig, B.id);
    assertKeysEqual(fkMig.pinned, cardKeys(B2), 'migrated pinned is B2');
    assertKeysEqual(fkMig.previous, cardKeys(B), 'migrated fallback B moved to previous_keys');
    assert.equal(getCard(storeMig, { id: B.id }).code, codeOf(B2), 'verified inner card stored in cards');
  });

  // Requirement: interface §3 removeFriend clears pinned_keys, previous_keys, address, pending-rotate and rotate outbox rows.
  test('removeFriend clears pinned/previous/address, deletes pending-rotate and cancels pending rotate outbox rows', (t) => {
    const receiveRotate = reqExport(friendsMod, 'receiveRotate');
    const pendingRotations = reqExport(friendsMod, 'pendingRotations');
    const confirmRotation = reqExport(friendsMod, 'confirmRotation');
    const friendKeys = reqExport(friendsMod, 'friendKeys');
    const s = scratch(t, 'issue18-rem-');
    const store = openStore(path.join(s.dir, 'store.db'), { now: () => T0 });
    s.onCleanup(() => store.close());

    befriendOn(store, A, B, { now: T0 - 2 * DAY });
    befriendOn(store, A, C, { now: T0 - 2 * DAY });
    // First rotate + confirm so previous_keys is populated too, then queue another pending rotate.
    const rot1 = buildDecodedRotate({ newWho: B2, id: mid(30), created: T0 - DAY, expires: NOW + DAY });
    receiveRotate(store, { self: selfOf(A), message: rot1.message, card: rot1.card, now: T0 - DAY });
    assert.equal(confirmRotation(store, { code: codeOf(B2), now: T0 - DAY + MINUTE }).outcome, 'confirmed');
    const rot2 = buildDecodedRotate({ newWho: B3, id: mid(31), created: T0, expires: NOW + DAY });
    assert.equal(receiveRotate(store, { self: selfOf(A), message: rot2.message, card: rot2.card, now: NOW }).outcome, 'pending');

    // Enqueue pending rotate outbox rows for B and C.
    enqueue(store, { kind: 'rotate', payload: { to: hex(B.id), messageId: hex(mid(40)), expires: NOW + DAY, signed: '', ed25519: '', mldsa: '' }, now: NOW });
    enqueue(store, { kind: 'rotate', payload: { to: hex(C.id), messageId: hex(mid(41)), expires: NOW + DAY, signed: '', ed25519: '', mldsa: '' }, now: NOW });

    friendsMod.removeFriend(store, { peerId: B.id, now: NOW + MINUTE });

    const fk = friendKeys(store, B.id);
    assert.deepEqual(fk, { pinned: null, previous: null, address: null }, 'pinned_keys, previous_keys and address cleared');
    assert.deepEqual(pendingRotations(store, { now: NOW + MINUTE }), [], 'pending-rotate deleted');
    assert.deepEqual(confirmRotation(store, { code: codeOf(B3), now: NOW + MINUTE }), { outcome: 'not-found' });

    const rows = rowsOfKind(store, 'rotate');
    const rowB = rows.find((r) => r.payload.to === hex(B.id));
    const rowC = rows.find((r) => r.payload.to === hex(C.id));
    assert.equal(rowB.status, 'done');
    assert.deepEqual(rowB.result, { status: 'cancelled' }, 'rotate outbox row for removed peer cancelled');
    assert.equal(rowC.status, 'pending', 'rotate outbox row for other friend untouched');
  });
});

// ============================================================ 3. core/receive.js

describe('core/receive.js: rotate handling, key pinning on notices, opening with previous.xwingSeed, dynamic identity', () => {
  const recv = (ctx, ps, batch, extra = {}) =>
    receive.receiveBatch({
      lease: ctx.lease,
      pubsub: ps,
      subscription: SUBSCRIPTION,
      identity: A,
      batch,
      now: NOW,
      certs,
      ...extra,
    });

  // Requirement: identity-and-friends "New keys keep the same inbox"; interface §4.
  test('valid rotate from friend is applied as pending, audited, acknowledged, never in inbox, and duplicate on redelivery even after confirm', async (t) => {
    const pendingRotations = reqExport(friendsMod, 'pendingRotations');
    const confirmRotation = reqExport(friendsMod, 'confirmRotation');
    const ctx = setup(t, { prefix: 'issue18-rcv-' });
    befriend(ctx.store, B);
    await setChat(ctx.store, { chat: 'c1', bot: 'kb', name: 'home', now: T0 });

    const m = buildRotatePulled({ id: mid(50), ackId: 'ack-r1' });
    const ps = fakePubSub();
    const out = await recv(ctx, ps, [m.pulled]);

    assert.equal(out.results.length, 1);
    assert.equal(out.results[0].result, 'applied');
    assert.equal(out.results[0].reason, 'pending');
    assert.deepEqual(acks(ps), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: ['ack-r1'] }]);
    assert.equal(pendingRotations(ctx.store, { now: NOW }).length, 1);
    assert.equal(pendingRotations(ctx.store, { now: NOW })[0].code, codeOf(B2));

    // Stored in messages as kind='rotate', state='read' so never shown in listUnread!
    assert.deepEqual(listUnread(ctx.store, { chat: 'c1', now: NOW }), [], 'rotate never reaches inbox');
    const msg = messageRows(ctx.store).find((r) => r.message_id === hex(mid(50)));
    assert.ok(msg, 'rotate recorded in messages for dedup');
    assert.equal(msg.kind, 'rotate');
    assert.equal(msg.state, 'read');

    const line = lastAudit(ctx.store);
    assert.equal(line.direction, 'in');
    assert.equal(line.kind, 'rotate');
    assert.equal(line.id, hex(mid(50)));
    assert.ok(line.result.includes('pending'), `audit result: ${line.result}`);

    // Confirm rotation, then redeliver the exact same rotate message -> duplicate!
    assert.equal(confirmRotation(ctx.store, { code: codeOf(B2), now: NOW + MINUTE }).outcome, 'confirmed');
    const ps2 = fakePubSub();
    const dup = await recv(ctx, ps2, [redeliver(m.pulled, 'ack-r2')], { now: NOW + 2 * MINUTE });
    assert.equal(dup.results[0].result, 'duplicate', 'redelivered rotate after confirm is duplicate');
    assert.deepEqual(acks(ps2), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: ['ack-r2'] }]);
    assert.deepEqual(pendingRotations(ctx.store, { now: NOW + 2 * MINUTE }), [], 'no duplicate pending-rotate created');
  });

  // Requirement: interface §4 rotate verified against pinned_keys even after new card overwrote cards.
  test('valid rotate still verifies against friends.pinned_keys after the peer new card already overwrote cards', async (t) => {
    const pendingRotations = reqExport(friendsMod, 'pendingRotations');
    const ctx = setup(t, { prefix: 'issue18-rcv-' });
    befriend(ctx.store, B);
    // New card for B2 arrives on directory BEFORE the rotate message arrives on messages!
    putCard(ctx.store, B2, { now: T0 + MINUTE, address: ADDRESS_B2 });
    assert.equal(getCard(ctx.store, { id: B.id }).code, codeOf(B2), 'setup: cards overwritten with B2');

    const m = buildRotatePulled({ id: mid(51), ackId: 'ack-r-over' });
    const out = await recv(ctx, fakePubSub(), [m.pulled]);
    assert.equal(out.results[0].result, 'applied', JSON.stringify(out.results[0]));
    assert.equal(out.results[0].reason, 'pending');
    assert.equal(pendingRotations(ctx.store, { now: NOW })[0].code, codeOf(B2));
  });

  // Requirement: interface §4 unhappy rotate cases: refused, audited, acknowledged, never stored.
  const BAD_ROTATES = [
    {
      name: 'from a non-friend',
      noFriend: true,
      prepare: (store) => storeCardOf(store, B),
      reason: 'not-friends',
      build: () => buildRotatePulled({ id: mid(60) }),
    },
    {
      name: 'outer signed with the NEW keys instead of pinned current keys',
      reason: 'signature',
      build: () => buildRotatePulled({ id: mid(61), signer: B2 }),
    },
    {
      name: 'outer Ed25519 signature bad (ML-DSA good)',
      reason: 'signature',
      build: () => buildRotatePulled({ id: mid(62), edSigner: C, mlSigner: B }),
    },
    {
      name: 'outer ML-DSA signature bad (Ed25519 good)',
      reason: 'signature',
      build: () => buildRotatePulled({ id: mid(63), edSigner: B, mlSigner: C }),
    },
    {
      name: 'inner card Ed25519 signature bad',
      reason: 'signature',
      build: () => buildRotatePulled({ id: mid(64), innerEdSigner: C, innerMlSigner: B2 }),
    },
    {
      name: 'inner card ML-DSA signature bad',
      reason: 'signature',
      build: () => buildRotatePulled({ id: mid(65), innerEdSigner: B2, innerMlSigner: C }),
    },
    {
      name: 'inner card expired',
      reason: 'expired',
      build: () => buildRotatePulled({ id: mid(66), cardCreated: T0 - DAY, cardExpires: NOW }),
    },
    {
      name: 'rotate message expired',
      reason: 'expired',
      build: () => buildRotatePulled({ id: mid(67), created: T0 - DAY, expires: NOW }),
    },
    {
      name: 'same keys as current pinned friend code',
      reason: 'same-keys',
      build: () => buildRotatePulled({ id: mid(68), newWho: B }),
    },
    {
      name: 'wrong receiver (not-for-us)',
      reason: 'not-for-us',
      build: () => buildRotatePulled({ id: mid(69), to: C, sealFor: A }),
    },
  ];

  for (const c of BAD_ROTATES) {
    test(`refused rotate "${c.reason}": ${c.name}; audited, acknowledged, never stored`, async (t) => {
      const ctx = setup(t, { prefix: 'issue18-badrot-' });
      if (!c.noFriend) befriend(ctx.store, B);
      c.prepare?.(ctx.store);
      const m = c.build();
      const ps = fakePubSub();
      const out = await recv(ctx, ps, [m.pulled]);
      assert.equal(out.results[0].result, 'refused', JSON.stringify(out.results[0]));
      assert.equal(out.results[0].reason, c.reason);
      assert.deepEqual(acks(ps), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: [m.pulled.ackId] }]);
      assert.deepEqual(pendingRows(ctx.store), [], 'no pending row');
      assert.deepEqual(messageRows(ctx.store), [], 'no message row');
      const line = lastAudit(ctx.store);
      assert.equal(line.direction, 'in');
      assert.equal(line.result, `refused: ${c.reason}`);
    });
  }

  // Requirement: interface §4 account proof + account-change audit note on rotate.
  test('rotate checks Google ID token and logs account change in audit', async (t) => {
    const ctx = setup(t, { prefix: 'issue18-rotacct-' });
    befriend(ctx.store, B);
    await setChat(ctx.store, { chat: 'c1', bot: 'kb', name: 'home', now: T0 });
    // First establish ACCOUNT_B as last seen account on B.
    await recv(ctx, fakePubSub(), [notice({ n: 1, account: ACCOUNT_B }).pulled]);

    const NEW_ACCT = 'b-rotated@my-gcp-project.iam.gserviceaccount.com';
    const m = buildRotatePulled({
      id: mid(70),
      account: NEW_ACCT,
      token: (signed) => makeToken({ signed, email: NEW_ACCT }),
      ackId: 'ack-acct',
    });
    const out = await recv(ctx, fakePubSub(), [m.pulled]);
    assert.equal(out.results[0].result, 'applied');
    assert.equal(out.results[0].accountOutcome, 'verified by Google');
    const line = lastAudit(ctx.store);
    assert.equal(line.outcome, 'verified by Google');
    assert.equal(line.account, NEW_ACCT);
    assert.ok(line.result.includes(`account changed from ${ACCOUNT_B} to ${NEW_ACCT}`), `audit: ${line.result}`);
  });

  // Requirement: spec scenarios "Refused and logged until confirmed" & "Old keys refused after confirmation".
  test('notices around rotation: before confirm new keys refused & old keys accepted (even after card overwrite); after confirm new keys accepted & old keys refused', async (t) => {
    const confirmRotation = reqExport(friendsMod, 'confirmRotation');
    const ctx = setup(t, { prefix: 'issue18-notrot-' });
    befriend(ctx.store, B);
    await setChat(ctx.store, { chat: 'c1', bot: 'kb', name: 'home', now: T0 });

    // B's new card overwrites cards, and B's rotate arrives (still unconfirmed).
    putCard(ctx.store, B2, { now: T0 + SECOND, address: 'owner/mac-b2-unconfirmed/codex' });
    const rot = buildRotatePulled({ id: mid(75), ackId: 'ack-rot' });
    assert.equal((await recv(ctx, fakePubSub(), [rot.pulled])).results[0].result, 'applied');

    // Before confirm: notice signed with B2 (new keys) is REFUSED, audited, acknowledged, never stored.
    const nNewBefore = notice({ n: 80, from: B2, body: 'too early with new keys' });
    const ps1 = fakePubSub();
    const out1 = await recv(ctx, ps1, [nNewBefore.pulled]);
    assert.equal(out1.results[0].result, 'refused');
    assert.equal(out1.results[0].reason, 'signature');
    assert.deepEqual(acks(ps1), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: ['ack-80'] }]);
    assert.equal(lastAudit(ctx.store).result, 'refused: signature');
    assert.deepEqual(listUnread(ctx.store, { chat: 'c1', now: NOW }), [], 'refused notice never reaches inbox');

    // Before confirm: notice signed with B (old pinned keys) is STILL ACCEPTED, with pinned address!
    const nOldBefore = notice({ n: 81, from: B, body: 'still on old pinned keys' });
    const out2 = await recv(ctx, fakePubSub(), [nOldBefore.pulled]);
    assert.equal(out2.results[0].result, 'stored');
    const storedOld = messageRows(ctx.store).find((r) => r.message_id === hex(mid(81)));
    assert.equal(storedOld.from_address, `${ADDRESS_B}/kb-b`, 'uses pinned address, not unconfirmed card address');

    // Now owner confirms B2.
    assert.equal(confirmRotation(ctx.store, { code: codeOf(B2), now: NOW + MINUTE }).outcome, 'confirmed');

    // After confirm: notice signed with B2 (new keys) is ACCEPTED.
    const nNewAfter = notice({ n: 82, from: B2, body: 'after confirm new keys' });
    const out3 = await recv(ctx, fakePubSub(), [nNewAfter.pulled], { now: NOW + 2 * MINUTE });
    assert.equal(out3.results[0].result, 'stored');

    // After confirm: notice signed with B (old keys) is REFUSED, audited, acknowledged, never stored!
    const nOldAfter = notice({ n: 83, from: B, body: 'stale old keys after confirm' });
    const ps4 = fakePubSub();
    const out4 = await recv(ctx, ps4, [nOldAfter.pulled], { now: NOW + 2 * MINUTE });
    assert.equal(out4.results[0].result, 'refused');
    assert.equal(out4.results[0].reason, 'signature');
    assert.deepEqual(acks(ps4), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: ['ack-83'] }]);
    assert.equal(lastAudit(ctx.store).result, 'refused: signature');
    assert.equal(messageRows(ctx.store).find((r) => r.message_id === hex(mid(83))), undefined, 'old-key notice not stored');
  });

  // Requirement: spec scenario "In-flight mail sealed to previous key" & "only until its next rotation".
  test('opening with previous.xwingSeed: K1 and K2 open after first rotation; after second rotation K1 fails while K2 and K3 open', async (t) => {
    const ctx = setup(t, { prefix: 'issue18-open-' });
    befriend(ctx.store, B);

    // After 1st rotation (A -> A2, previous = A): notices sealed to A (old) and A2 (current) both open!
    const sealedToK1 = notice({ n: 90, sealFor: A, body: 'sealed to K1' });
    const sealedToK2 = notice({ n: 91, sealFor: A2, body: 'sealed to K2' });
    const out1 = await recv(ctx, fakePubSub(), [sealedToK1.pulled, sealedToK2.pulled], { identity: A2 });
    assert.equal(out1.results[0].result, 'stored', 'mail sealed to previous.xwingSeed opens');
    assert.equal(out1.results[1].result, 'stored', 'mail sealed to current xwingSeed opens');

    // After 2nd rotation (A2 -> A3, previous = A2): K1 fails (cannot-open), K2 and K3 both open!
    const k1Late = notice({ n: 92, sealFor: A, body: 'too late for K1' });
    const k2InFlight = notice({ n: 93, sealFor: A2, body: 'in flight for K2' });
    const k3Current = notice({ n: 94, sealFor: A3, body: 'current K3' });
    const out2 = await recv(ctx, fakePubSub(), [k1Late.pulled, k2InFlight.pulled, k3Current.pulled], { identity: A3 });
    assert.equal(out2.results[0].result, 'refused');
    assert.equal(out2.results[0].reason, 'cannot-open', 'K1 no longer opens after second rotation');
    assert.equal(out2.results[1].result, 'stored', 'K2 opens as previous');
    assert.equal(out2.results[2].result, 'stored', 'K3 opens as current');
  });

  // Requirement: interface §4 dynamic identity getter in receiveBatch and runInbox.
  test('receiveBatch and runInbox accept an identity getter and pick up rotated keys without restarting', async (t) => {
    const ctx = setup(t, { prefix: 'issue18-dyn-' });
    befriend(ctx.store, B);
    let current = A;
    const getIdentity = () => current;

    // First pull uses A; between pulls identity rotates to A2; second pull opens notice sealed to A2!
    const m1 = notice({ n: 95, sealFor: A, body: 'before rotate' });
    const m2 = notice({ n: 96, sealFor: A2, body: 'after rotate' });
    const controller = new AbortController();
    const time = fakeTime();
    const ps = fakePubSub({
      controller,
      pulls: [
        [m1.pulled],
        () => {
          current = A2;
          return [m2.pulled];
        },
        [],
      ],
    });
    await receive.runInbox({
      lease: ctx.lease,
      pubsub: ps,
      subscription: SUBSCRIPTION,
      identity: getIdentity,
      certs,
      clock: time.clock,
      sleep: time.sleep,
      signal: controller.signal,
    });
    const bodies = messageRows(ctx.store).map((r) => r.body).sort();
    assert.deepEqual(bodies, ['after rotate', 'before rotate'], 'runInbox picked up rotated identity dynamically');
  });
});

// ============================================================ 4. core/publisher.js

describe('core/publisher.js: rotate outbox rows, pinnedKeys on notice, dynamic identity getter', () => {
  function pubsubStub({ fail } = {}) {
    const calls = [];
    return {
      calls,
      async publish(topic, messages, opts) {
        opts?.guard?.();
        calls.push({ topic, messages });
        if (fail) throw fail;
        return messages.map((_, i) => `ps-${calls.length}-${i}`);
      },
      async pull() { throw new Error('unexpected pull'); },
      async acknowledge() { throw new Error('unexpected ack'); },
    };
  }

  function tokensStub({ fail } = {}) {
    const calls = [];
    return {
      calls,
      async idToken(opts) {
        calls.push({ ...opts });
        if (fail) throw fail;
        return makeToken({ signed: Buffer.alloc(0), email: opts.impersonate, aud: opts.audience });
      },
      async accessToken() { throw new Error('unexpected accessToken'); },
    };
  }

  function makeRotateOutboxPayload({ from = A, newWho = A2, to = B, id = mid(0xa1), created = T0, expires = NOW + DAY, account = ACCOUNT_A } = {}) {
    const inner = buildInnerCard(newWho, { created, expires: created + 10 * DAY, address: ADDRESS_A, account });
    const signed = encodeSigned({
      kind: 'rotate',
      from: from.id,
      to: to.id,
      id,
      created,
      expires,
      account,
      payload: { card: inner.signedCard, ed25519: inner.ed25519, mldsa: inner.mldsa },
    });
    const sig = signBoth(signed, seedsOf(from));
    return {
      signed,
      payload: {
        to: hex(to.id),
        messageId: hex(id),
        expires,
        signed: signed.toString('base64'),
        ed25519: sig.ed25519.toString('base64'),
        mldsa: sig.mldsa.toString('base64'),
      },
    };
  }

  // Requirement: interface §5 outbox kind 'rotate' seals, attaches robot ID token, audits, and is accepted by friend.
  test('outbox kind rotate seals to friend pinned X-Wing key, attaches robot ID token, audits, and is accepted by friend receiveBatch', T, async (t) => {
    const sctx = setup(t, { prefix: 'issue18-pub-' });
    befriendOn(sctx.store, A, B);
    // Overwrite cards with B2 to prove rotate seals to B's PINNED X-Wing key, not unconfirmed cards!
    putCard(sctx.store, B2, { now: T0 + MINUTE });

    const ps = pubsubStub();
    const tokens = tokensStub();
    const handler = createPublisher({
      lease: sctx.lease,
      identity: () => A2, // already rotated locally
      pubsub: ps,
      account: ACCOUNT_A,
      robot: ROBOT,
      tokens,
      clock: () => NOW,
    });

    const { signed, payload } = makeRotateOutboxPayload({ account: ROBOT });
    enqueue(sctx.store, { kind: 'rotate', payload, now: NOW });
    await runOutbox(sctx.lease, handler);

    const [row] = rowsOfKind(sctx.store, 'rotate');
    assert.equal(row.status, 'done');
    assert.deepEqual(row.result, { status: 'published', messageId: payload.messageId });
    assert.equal(ps.calls.length, 1);
    assert.equal(ps.calls[0].topic, 'messages');
    const [published] = ps.calls[0].messages;
    assert.deepEqual(published.attributes, { v: '1', k: 'rotate', to: idText(B.id) });
    assert.equal(tokens.calls.length, 1);
    assert.equal(tokens.calls[0].audience, audienceOf(signed));
    assert.equal(tokens.calls[0].impersonate, ROBOT);

    // Sealed to B's pinned X-Wing key (not B2's!).
    assert.throws(() => openSealed(B2.xwingSeed, published.attributes, published.data), 'must not seal to unconfirmed B2');
    const parts = unframe(openSealed(B.xwingSeed, published.attributes, published.data));
    assert.ok(parts[0].equals(signed), 'signed bytes preserved verbatim');

    // Audit line recorded
    const outAudit = sctx.store.auditLog().find((l) => l.direction === 'out' && l.kind === 'rotate' && l.id === payload.messageId);
    assert.ok(outAudit, 'out rotate audit line recorded');

    // Delivered to B's receiveBatch -> applied as pending with verified by Google!
    const rctx = setup(t, { prefix: 'issue18-pub-r-' });
    befriendOn(rctx.store, B, A);
    const got = await receive.receiveBatch({
      lease: rctx.lease,
      pubsub: fakePubSub(),
      subscription: `inbox-${idText(B.id)}`,
      identity: B,
      batch: [{ ackId: 'ack-1', messageId: 'm1', data: published.data, attributes: published.attributes }],
      now: NOW,
      certs,
    });
    assert.equal(got.results[0].result, 'applied');
    assert.equal(got.results[0].reason, 'pending');
    assert.equal(got.results[0].accountOutcome, 'verified by Google');
  });

  // Requirement: interface §5 outbox rotate cancelled / expired / deferred cases.
  test('outbox kind rotate: cancels when not friends, expires when past expires, defers on publish/token failure or missing pinned keys', T, async (t) => {
    // 1. Not friends (removed) -> cancelled
    const c1 = setup(t, { prefix: 'issue18-pub-' });
    const ps1 = pubsubStub();
    const h1 = createPublisher({ lease: c1.lease, identity: A2, pubsub: ps1, account: ACCOUNT_A, tokens: tokensStub(), clock: () => NOW });
    const r1 = makeRotateOutboxPayload();
    const res1 = await h1({ requestId: hex(req(1)), kind: 'rotate', payload: r1.payload, created: NOW });
    assert.deepEqual(res1, { status: 'cancelled' });
    assert.equal(ps1.calls.length, 0);

    // 2. Expired (now === expires) -> expired
    const c2 = setup(t, { prefix: 'issue18-pub-' });
    befriendOn(c2.store, A, B);
    const ps2 = pubsubStub();
    const h2 = createPublisher({ lease: c2.lease, identity: A2, pubsub: ps2, account: ACCOUNT_A, tokens: tokensStub(), clock: () => NOW });
    const r2 = makeRotateOutboxPayload({ expires: NOW });
    const res2 = await h2({ requestId: hex(req(2)), kind: 'rotate', payload: r2.payload, created: NOW });
    assert.deepEqual(res2, { status: 'expired' });
    assert.equal(ps2.calls.length, 0);

    // 3. Publish failure -> DEFER
    const ps3 = pubsubStub({ fail: new PubSubError('UNAVAILABLE', 'down', 503) });
    const h3 = createPublisher({ lease: c2.lease, identity: A2, pubsub: ps3, account: ACCOUNT_A, tokens: tokensStub(), clock: () => NOW });
    assert.equal(await h3({ requestId: hex(req(3)), kind: 'rotate', payload: r1.payload, created: NOW }), DEFER);

    // 4. Token failure with robot -> DEFER
    const ps4 = pubsubStub();
    const h4 = createPublisher({
      lease: c2.lease, identity: A2, pubsub: ps4, account: ACCOUNT_A, robot: ROBOT,
      tokens: tokensStub({ fail: new TokenError('SIGNED_OUT', 'signed out') }), clock: () => NOW,
    });
    assert.equal(await h4({ requestId: hex(req(4)), kind: 'rotate', payload: r1.payload, created: NOW }), DEFER);
    assert.equal(ps4.calls.length, 0);

    // 5. Missing pinned keys (pre-18 NULL + mismatched card) -> DEFER
    const c5 = setup(t, { prefix: 'issue18-pub-' });
    befriendOn(c5.store, A, B);
    c5.store.db.prepare('UPDATE friends SET pinned_keys = NULL WHERE id = ?').run(idText(B.id));
    putCard(c5.store, B2, { now: T0 + MINUTE });
    const ps5 = pubsubStub();
    const h5 = createPublisher({ lease: c5.lease, identity: A2, pubsub: ps5, account: ACCOUNT_A, tokens: tokensStub(), clock: () => NOW });
    assert.equal(await h5({ requestId: hex(req(5)), kind: 'rotate', payload: r1.payload, created: NOW }), DEFER);
    assert.equal(ps5.calls.length, 0);
  });

  // Requirement: interface §5 notice sealing uses pinnedKeys (before & after confirm) and dynamic identity getter.
  test('publisher seals notices to pinnedKeys (old before confirm even after card overwrite, new after confirm) and re-reads dynamic identity', T, async (t) => {
    const receiveRotate = reqExport(friendsMod, 'receiveRotate');
    const confirmRotation = reqExport(friendsMod, 'confirmRotation');
    const ctx = setup(t, { prefix: 'issue18-pubn-' });
    befriendOn(ctx.store, A, B);
    putCard(ctx.store, B2, { now: T0 + MINUTE }); // newer unconfirmed card

    let myId = A;
    const ps = pubsubStub();
    const handler = createPublisher({
      lease: ctx.lease,
      identity: () => myId,
      pubsub: ps,
      account: ACCOUNT_A,
      tokens: tokensStub(),
      clock: () => NOW,
    });

    const mkNoticeRow = (n) => ({
      requestId: hex(req(n)),
      kind: 'notice',
      created: NOW,
      payload: {
        messageId: hex(mid(n)),
        to: hex(B.id),
        fromBot: 'kb-a',
        toBot: 'kb',
        toChat: '',
        replyTo: 'owner/mac-a/claude-code/kb-a/home',
        wake: false,
        body: `msg ${n}`,
        created: T0,
        expires: T0 + HOUR,
      },
    });

    // Before confirm: seals to B's pinned old key, signs with A.
    const r1 = await handler(mkNoticeRow(1));
    assert.equal(r1.status, 'published');
    const m1 = ps.calls[0].messages[0];
    const p1 = unframe(openSealed(B.xwingSeed, m1.attributes, m1.data));
    assert.equal(verifyBoth(p1[0], { ed25519: p1[1], mldsa: p1[2] }, cardKeys(A)), true);
    assert.throws(() => openSealed(B2.xwingSeed, m1.attributes, m1.data), 'not sealed to unconfirmed B2');

    // Confirm B2 on A's store, and rotate A -> A2 via the getter!
    const rot = buildDecodedRotate({ newWho: B2, id: mid(20), created: T0, expires: NOW + DAY });
    receiveRotate(ctx.store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW });
    assert.equal(confirmRotation(ctx.store, { code: codeOf(B2), now: NOW + SECOND }).outcome, 'confirmed');
    myId = A2;

    // After confirm + local rotation: seals to B2's pinned new key, signs with A2!
    const r2 = await handler(mkNoticeRow(2));
    assert.equal(r2.status, 'published');
    const m2 = ps.calls[1].messages[0];
    const p2 = unframe(openSealed(B2.xwingSeed, m2.attributes, m2.data));
    assert.equal(verifyBoth(p2[0], { ed25519: p2[1], mldsa: p2[2] }, cardKeys(A2)), true, 'signed with rotated A2');
    assert.throws(() => openSealed(B.xwingSeed, m2.attributes, m2.data), 'no longer sealed to old B');
  });
});

// ============================================================ 5. core/directory.js & core/mailroom.js

describe('core/directory.js & core/mailroom.js: dynamic identity getter and prompt new-card publish on rotation', () => {
  // Requirement: interface §6 publishCard, refreshCard, startCardRefresh with getter and kick().
  test('publishCard, refreshCard and startCardRefresh accept an identity getter and kick() publishes the rotated card promptly', T, async (t) => {
    const ctx = setup(t, { prefix: 'issue18-dir-' });
    let current = A;
    const getId = () => current;
    const published = [];
    const ps = {
      async publish(topic, messages, opts) {
        opts?.guard?.();
        for (const m of messages) published.push(m);
        return messages.map((_, i) => `p-${i}`);
      },
    };

    // publishCard with getter
    const p1 = await publishCard({ lease: ctx.lease, pubsub: ps, identity: getId, address: ADDRESS_A, account: ACCOUNT_A, now: T0 });
    assert.ok(p1.messageId, 'publishCard returned messageId');
    assert.equal(readCard(published.at(-1)).code, codeOf(A));

    // refreshCard with rotated getter publishes even within refresh interval (or when kicked)
    current = A2;
    const p2 = await refreshCard({ lease: ctx.lease, pubsub: ps, identity: getId, address: ADDRESS_A, account: ACCOUNT_A, now: T0 + MINUTE });
    assert.equal(p2.outcome, 'published', 'refreshCard publishes new card when identity friend code changed');
    assert.equal(readCard(published.at(-1)).code, codeOf(A2));

    // startCardRefresh with kick() and long interval publishes immediately when kicked after rotation
    const ctx2 = setup(t, { prefix: 'issue18-dir-kick-' });
    const published2 = [];
    const ps2 = {
      async publish(topic, messages, opts) {
        opts?.guard?.();
        for (const m of messages) published2.push(m);
        return messages.map((_, i) => `p2-${i}`);
      },
    };
    current = A;
    const h = startCardRefresh({
      lease: ctx2.lease, pubsub: ps2, identity: getId, address: ADDRESS_A, account: ACCOUNT_A,
      intervalMs: 60_000, retryMs: 50,
    });
    t.after(() => h.stop());
    assert.equal(typeof h.kick, 'function', 'startCardRefresh exposes kick()');
    await waitFor(() => published2.some((m) => readCard(m).code === codeOf(A)), { timeoutMs: 3000, what: 'initial card' });
    const countBefore = published2.length;
    current = A2;
    h.kick();
    await waitFor(() => published2.length > countBefore && readCard(published2.at(-1)).code === codeOf(A2), {
      timeoutMs: 3000,
      what: 'kicked card refresh publishes A2',
    });
    h.stop();
  });

  // Requirement: interface §6 startMailroom detects identity change on disk and publishes new card without restart.
  test('startMailroom detects a rotated identity via its getter and publishes the new card promptly without restarting', T, async (t) => {
    const rotateIdentity = reqExport(identityMod, 'rotateIdentity');
    const identityReader = reqExport(identityMod, 'identityReader');
    const s = scratch(t, 'issue18-room-');
    const dir = path.join(s.dir, 'claude-code');
    const initial = identityMod.loadOrCreateIdentity(dir);
    const initialCode = friendCode({ id: initial.id, ...cardKeys(initial) });
    const file = path.join(dir, 'store.db');
    const store = openStore(file);
    s.onCleanup(() => store.close());

    const google = fakeGoogle({ emptyWaitMs: 10 });
    const inbox = `inbox-${idText(initial.id)}`;
    const directory = `dir-${idText(initial.id)}`;
    google.addSubscription(inbox);
    google.addSubscription(directory);

    const m = startMailroom({
      store,
      identity: identityReader(dir),
      project: 'agent-msg-test',
      address: ADDRESS_A,
      account: ACCOUNT_A,
      pubsub: google.client('room'),
      tokens: {
        async idToken() { throw new Error('no robot'); },
        async accessToken() { throw new Error('no access'); },
      },
      inboxSubscription: inbox,
      directorySubscription: directory,
      certs,
      holder: 'room-1',
      ...FAST,
    });
    t.after(() => m.stop());

    await waitFor(
      () => google.published.some((p) => p.topic === 'directory' && readCard(p.message).code === initialCode),
      { timeoutMs: 5000, what: 'initial card published by mailroom' },
    );

    // Rotate identity.json on disk while the mailroom is running!
    const { current } = rotateIdentity(dir, { now: Date.now() });
    const newCode = friendCode({ id: current.id, ...cardKeys(current) });
    assert.notEqual(newCode, initialCode);

    await waitFor(
      () => google.published.some((p) => p.topic === 'directory' && readCard(p.message).code === newCode),
      { timeoutMs: 5000, what: 'new card published by running mailroom without restart' },
    );
    await m.stop();
  });
});

// ============================================================ 6. core/tools.js

describe('core/tools.js: friends confirm/list/remove, send via pinned address, dynamic whoami', () => {
  function toolsHome(t, { identity = A, acquire = false } = {}) {
    const ctx = setup(t, { prefix: 'issue18-tools-', acquire });
    const tools = createTools({
      store: ctx.store,
      identity,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      robot: null,
      submitTimeoutMs: 3000,
      pollMs: 10,
      kick: () => {},
      clock: () => NOW,
    });
    return { ...ctx, tools };
  }

  // Requirement: interface §7 friends list shows pendingRotation when present and omits it when absent.
  test('friends list includes pendingRotation and appends text when pending, omits when absent', T, async (t) => {
    const receiveRotate = reqExport(friendsMod, 'receiveRotate');
    const ctx = toolsHome(t);
    befriendOn(ctx.store, A, B, { now: T0 - DAY });
    befriendOn(ctx.store, A, C, { now: T0 - DAY });

    // Before rotate: neither friend has pendingRotation (exact 4-field shape).
    const before = await ctx.tools.friends({ action: 'list' });
    const bBefore = before.friends.find((f) => f.code === codeOf(B));
    assert.deepEqual(Object.keys(bBefore).sort(), ['account', 'address', 'code', 'state']);
    assert.ok(!before.text.includes('pending rotation'));

    // Receive pending rotate for B (with new account)
    const NEW_ACCT = 'b-new@example.com';
    const rot = buildDecodedRotate({ newWho: B2, id: mid(0xb1), created: T0, expires: NOW + DAY, account: NEW_ACCT });
    assert.equal(receiveRotate(ctx.store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW }).outcome, 'pending');

    const after = await ctx.tools.friends({ action: 'list' });
    const bEntry = after.friends.find((f) => f.code === codeOf(B));
    const cEntry = after.friends.find((f) => f.code === codeOf(C));
    assert.deepEqual(bEntry.pendingRotation, {
      code: codeOf(B2),
      account: NEW_ACCT,
      created: T0,
      expires: NOW + DAY,
    });
    assert.equal('pendingRotation' in cEntry, false, 'friend without rotation keeps 4-field entry');
    assert.ok(after.text.includes(` — pending rotation ${codeOf(B2)} (account ${NEW_ACCT})`), after.text);
  });

  // Requirement: interface §7 friends confirm happy & unhappy paths, no secrets leaked.
  test('friends confirm: validates code, rejects own code and missing/expired rotation, confirms trimmed lowercase code', T, async (t) => {
    const receiveRotate = reqExport(friendsMod, 'receiveRotate');
    const ctx = toolsHome(t);
    befriendOn(ctx.store, A, B, { now: T0 - DAY });

    // Malformed codes
    for (const bad of ['', '  ', codeOf(B2).slice(0, 8), codeOf(B2) + 'A', undefined, 42]) {
      const out = await ctx.tools.friends({ action: 'confirm', code: bad });
      assert.equal(out.status, 'refused');
      assert.equal(out.text, 'give the whole friend code');
    }

    // Own code
    const own = await ctx.tools.friends({ action: 'confirm', code: ` ${codeOf(A).toLowerCase()} ` });
    assert.equal(own.status, 'refused');
    assert.equal(own.text, "that is this identity's own code");

    // No pending rotation (even if B2 card is in cards!)
    putCard(ctx.store, B2, { now: T0 });
    const none = await ctx.tools.friends({ action: 'confirm', code: codeOf(B2) });
    assert.equal(none.status, 'refused');
    assert.equal(none.text, `no pending key rotation for ${codeOf(B2)}`);

    // Store a pending rotate, then confirm with lowercase + whitespace
    const rot = buildDecodedRotate({ newWho: B2, id: mid(0xb2), created: T0, expires: NOW + DAY, address: ADDRESS_B2, account: ACCOUNT_B });
    receiveRotate(ctx.store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW });

    const ok = await ctx.tools.friends({ action: 'confirm', code: `  ${codeOf(B2).toLowerCase()}\n` });
    assert.equal(ok.status, 'confirmed');
    assert.equal(ok.id, idText(B.id));
    assert.equal(ok.code, codeOf(B2));
    assert.equal(ok.previousCode, codeOf(B));
    assert.equal(ok.address, ADDRESS_B2);
    assert.equal(ok.account, ACCOUNT_B);
    assert.ok(ok.text.includes(ADDRESS_B2) && ok.text.includes(ACCOUNT_B), ok.text);
    assertNoSecret(JSON.stringify(ok), A, 'friends confirm output');

    // Now list shows new code and no pendingRotation
    const listed = await ctx.tools.friends({ action: 'list' });
    assert.equal(listed.friends.length, 1);
    assert.equal(listed.friends[0].code, codeOf(B2));
    assert.equal('pendingRotation' in listed.friends[0], false);
  });

  // Requirement: interface §7 friends remove clears pending rotation.
  test('friends remove clears pending rotation and removes friend', T, async (t) => {
    const receiveRotate = reqExport(friendsMod, 'receiveRotate');
    const pendingRotations = reqExport(friendsMod, 'pendingRotations');
    const ctx = toolsHome(t);
    befriendOn(ctx.store, A, B, { now: T0 - DAY });
    const rot = buildDecodedRotate({ newWho: B2, id: mid(0xb3), created: T0, expires: NOW + DAY });
    receiveRotate(ctx.store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW });
    assert.equal(pendingRotations(ctx.store, { now: NOW }).length, 1);

    const out = await ctx.tools.friends({ action: 'remove', code: codeOf(B) });
    assert.equal(out.status, 'removed');
    assert.deepEqual(pendingRotations(ctx.store, { now: NOW }), []);
  });

  // Requirement: interface §7 send before confirm works after card overwrite; whoami reflects rotated identity.
  test('send resolves friend via pinned address even after card overwrite, and whoami reflects dynamic identity rotation', T, async (t) => {
    let current = A;
    const ctx = toolsHome(t, { identity: () => current });
    befriendOn(ctx.store, A, B, { now: T0 - DAY });
    await setChat(ctx.store, { chat: 'c1', bot: 'kb-a', name: 'home', now: T0 });

    // Overwrite cards with a different address and new keys (unconfirmed)
    putCard(ctx.store, B2, { now: T0 + MINUTE, address: 'owner/mac-other/codex' });

    // Start a fake holder that publishes notices
    fakeHolder(ctx.s, ctx.store, async (row) => ({ status: 'published', messageId: row.payload.messageId }));

    // send to B's pinned address succeeds even though cards has B2 with a different address!
    const sent = await ctx.tools.send({ to: `${ADDRESS_B}/kb`, body: 'hello on pinned address' }, { chat: 'c1' });
    assert.equal(sent.status, 'published', JSON.stringify(sent));

    // whoami returns A's code before rotation, then A2's code immediately after rotation!
    const w1 = await ctx.tools.whoami({}, { chat: 'c1' });
    assert.equal(w1.code, codeOf(A));
    assert.ok(w1.text.includes(codeOf(A)));

    current = A2;
    const w2 = await ctx.tools.whoami({}, { chat: 'c1' });
    assert.equal(w2.code, codeOf(A2));
    assert.ok(w2.text.includes(codeOf(A2)));
    assertNoSecret(JSON.stringify(w2), A, 'whoami output (old secrets)');
    assertNoSecret(JSON.stringify(w2), A2, 'whoami output (new secrets)');
  });
});
