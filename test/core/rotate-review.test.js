// Tests for PR 54 review findings (R1-R6) on issue 18 (New keys / key rotation).
// Review findings: work/issue-18-new-keys/review-pr-54.md
// Public interface: work/issue-18-new-keys/interface-review.md
// Spec:
//   - openspec/changes/add-agent-messaging/specs/identity-and-friends/spec.md
//     ("New keys keep the same inbox", "Private keys stay inside the mailroom's code")
//   - openspec/changes/add-agent-messaging/design.md
//
// All temp folders live under scratch(t) (<repo>/.tmp). Every worker is stopped
// when its test ends.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { main as cliMain } from '../../core/cli.js';
import { setup as runSetup } from '../../core/setup.js';
import { rotate } from '../../core/rotate.js';
import * as identityMod from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import * as friendsMod from '../../core/friends.js';
import { encodeSigned } from '../../core/wire.js';
import { signBoth, verifyBoth } from '../../core/signature.js';
import { open as openSealed } from '../../core/seal.js';
import { friendCode, encodeBase32 } from '../../core/friend-code.js';
import { cardKeys, readCard, getCard } from '../../core/directory.js';
import { createPublisher } from '../../core/publisher.js';
import { createTools } from '../../core/tools.js';
import { listUnread } from '../../core/notices.js';
import { setChat } from '../../core/chats.js';
import * as receive from '../../core/receive.js';
import { PubSubError } from '../../core/pubsub.js';
import { scratch } from './helpers/procs.js';
import { PRE_CHAT_SCHEMA } from './helpers/pre-chat-schema.js';
import { MAIN_SCHEMA } from './helpers/main-schema.js';
import {
  A, B, C, B2, T0, NOW, SECOND, MINUTE, HOUR, DAY,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ADDRESS, SUBSCRIPTION,
  certs, hex, mid, req, seedsOf, selfOf, frame,
  makeMessage, notice, redeliver, makeToken, audienceOf,
  setup, otherConnection, befriend, messageRows, pendingRows,
  fakePubSub, acks, identity,
} from './helpers/messages.js';
import {
  idText, codeOf, cardOf, putCard, befriendOn, rowsOfKind, ACCOUNT,
} from './helpers/peers.js';
import {
  SKIP, OWNER, ROBOT, world, identityFromFile, modeOf, assertNoSecrets, deepText, sink,
} from './helpers/setup-fakes.js';

const isWindows = process.platform === 'win32';
const T = { timeout: 30_000 };
const ADDRESS_A = ADDRESS.get(A);
const ADDRESS_B = ADDRESS.get(B);
const ADDRESS_B2 = 'owner/mac-b/codex';

// Additional identities sharing existing ids for multi-step rotation & mismatch tests.
const A2 = {
  id: Buffer.from(A.id),
  xwingSeed: Buffer.alloc(32, 0x81),
  ed25519Seed: Buffer.alloc(32, 0x82),
  mldsaSeed: Buffer.alloc(32, 0x83),
  previous: { xwingSeed: Buffer.from(A.xwingSeed), rotatedAt: T0 },
};
const B3 = {
  id: Buffer.from(B.id),
  xwingSeed: Buffer.alloc(32, 0x71),
  ed25519Seed: Buffer.alloc(32, 0x72),
  mldsaSeed: Buffer.alloc(32, 0x73),
};
const C2 = { ...identity(0x61), id: Buffer.from(C.id) };
ADDRESS.set(C2, 'owner/mac-c2/orca');
ACCOUNT.set(C2, ACCOUNT_C);

const D = identity(0xd1);
ADDRESS.set(D, 'owner/mac-d/orca');
ACCOUNT.set(D, 'd-msg@my-gcp-project.iam.gserviceaccount.com');

const reqExport = (mod, name) => {
  assert.equal(typeof mod[name], 'function', `expected exported function ${name}`);
  return mod[name];
};

const lastAudit = (store) => store.auditLog().at(-1);

function assertKeysEqual(actual, expected, label = 'keys') {
  assert.ok(actual && typeof actual === 'object', `${label} must be an object`);
  for (const field of ['x25519', 'mlkem', 'ed25519', 'mldsa']) {
    assert.ok(Buffer.isBuffer(actual[field]), `${label}.${field} must be a Buffer`);
    assert.ok(actual[field].equals(expected[field]), `${label}.${field} must match`);
  }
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

// Check that none of `seeds` appears in raw bytes or common text encodings inside `buf`.
function assertNoSeedBytes(buf, seeds, label) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  const text = raw.toString('utf8');
  for (const seed of seeds) {
    const b = Buffer.from(seed);
    assert.equal(raw.includes(b), false, `${label} must not contain raw seed bytes`);
    for (const enc of ['hex', 'base64', 'base64url']) {
      const s = b.toString(enc);
      assert.equal(text.includes(s), false, `${label} must not contain seed (${enc})`);
      assert.equal(text.includes(s.toUpperCase()), false, `${label} must not contain seed (${enc} upper)`);
    }
    const b32 = encodeBase32(b);
    assert.equal(text.includes(b32), false, `${label} must not contain seed (base32)`);
    assert.equal(text.includes(b32.toLowerCase()), false, `${label} must not contain seed (base32 lower)`);
  }
}

function assertNoOldSigningSeedsInDir(dir, oldIdentity) {
  const oldSigning = [oldIdentity.ed25519Seed, oldIdentity.mldsaSeed];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (!fs.statSync(full).isFile()) continue;
    assertNoSeedBytes(fs.readFileSync(full), oldSigning, `file ${name}`);
  }
}

function gate() {
  let resolveEntered;
  let resolveRelease;
  const entered = new Promise((r) => { resolveEntered = r; });
  const release = new Promise((r) => { resolveRelease = r; });
  return {
    entered,
    async wait() {
      resolveEntered();
      await release;
    },
    open() {
      resolveRelease();
    },
  };
}

function buildInnerCard(who, {
  created = T0,
  expires = created + 10 * DAY,
  address = ADDRESS_B2,
  account = ACCOUNT_B,
  id = mid(0x7e),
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
  const sig = signBoth(signedCard, seedsOf(who));
  const card = readCard({
    data: frame(signedCard, sig.ed25519, sig.mldsa),
    attributes: { v: '1', k: 'card' },
  });
  return { signedCard, ed25519: sig.ed25519, mldsa: sig.mldsa, card };
}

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
  token = null,
  ackId = 'ack-rot-1',
} = {}) {
  const inner = buildInnerCard(newWho, { created: cardCreated, expires: cardExpires, address, account });
  return makeMessage({
    kind: 'rotate',
    from,
    to,
    id,
    created,
    expires,
    account,
    payload: { card: inner.signedCard, ed25519: inner.ed25519, mldsa: inner.mldsa },
    signer,
    token,
    ackId,
  });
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

async function setUpCodex(t, extra = {}) {
  const w = world(t);
  const r = await runSetup({ harness: 'codex', ...w.deps(), ...extra });
  assert.equal(r.ok, true, `setup failed: ${JSON.stringify(r.problems)}`);
  return { w, r, dir: w.dir('codex') };
}

async function runCli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await cliMain(argv, { stdout, stderr, ...w.deps(extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

// ============================================================ R1: All-or-nothing, crash-recoverable rotation

describe('R1: All-or-nothing, crash-recoverable rotation (core/identity.js, core/rotate.js)', () => {
  // R1: prepareRotation & finishRotation contract in core/identity.js.
  test('R1: prepareRotation writes mode-0600 identity.next.json with no old signing seeds, leaves identity.json untouched; finishRotation replaces it atomically', (t) => {
    const prepareRotation = reqExport(identityMod, 'prepareRotation');
    const finishRotation = reqExport(identityMod, 'finishRotation');
    const s = scratch(t, 'r1-id-');
    const dir = path.join(s.dir, 'codex');
    const idFile = path.join(dir, 'identity.json');
    const nextFile = path.join(dir, 'identity.next.json');

    // Missing identity.json -> throws AGENT_MSG_IDENTITY and writes nothing.
    const missingDir = path.join(s.dir, 'missing');
    assert.throws(() => prepareRotation(missingDir, { now: T0 }), { code: 'AGENT_MSG_IDENTITY' });
    assert.equal(fs.existsSync(missingDir), false);

    const initial = identityMod.loadOrCreateIdentity(dir);
    const beforeRaw = fs.readFileSync(idFile);

    // Invalid now -> TypeError, identity.json untouched, no identity.next.json created.
    for (const bad of [-1, 1.5, NaN, Infinity, '1700000000000', null, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => prepareRotation(dir, { now: bad }), TypeError, `now=${String(bad)}`);
    }
    assert.ok(fs.readFileSync(idFile).equals(beforeRaw), 'identity.json untouched after invalid now');
    assert.equal(fs.existsSync(nextFile), false, 'no identity.next.json after invalid now');

    // Valid prepareRotation: writes identity.next.json, leaves identity.json byte-for-byte untouched!
    const staged = prepareRotation(dir, { now: T0 });
    assert.equal(staged.nextFile, nextFile);
    assert.ok(staged.previous.id.equals(initial.id));
    assert.ok(staged.previous.xwingSeed.equals(initial.xwingSeed));
    assert.ok(staged.previous.ed25519Seed.equals(initial.ed25519Seed));
    assert.ok(staged.previous.mldsaSeed.equals(initial.mldsaSeed));
    assert.ok(staged.current.id.equals(initial.id));
    assert.notEqual(hex(staged.current.xwingSeed), hex(initial.xwingSeed));
    assert.notEqual(hex(staged.current.ed25519Seed), hex(initial.ed25519Seed));
    assert.notEqual(hex(staged.current.mldsaSeed), hex(initial.mldsaSeed));
    assert.ok(staged.current.previous.xwingSeed.equals(initial.xwingSeed));
    assert.equal(staged.current.previous.rotatedAt, T0);

    assert.ok(fs.readFileSync(idFile).equals(beforeRaw), 'identity.json untouched until finishRotation');
    assert.equal(fs.existsSync(nextFile), true, 'identity.next.json written');
    if (!isWindows) assert.equal(modeOf(nextFile).toString(8), '600', 'identity.next.json is mode 0600');
    assertNoSeedBytes(fs.readFileSync(nextFile), [initial.ed25519Seed, initial.mldsaSeed], 'identity.next.json');

    // finishRotation atomically renames identity.next.json -> identity.json and returns current.
    const finished = finishRotation(dir);
    assert.equal(fs.existsSync(nextFile), false, 'identity.next.json removed after rename');
    if (!isWindows) assert.equal(modeOf(idFile).toString(8), '600', 'identity.json stays mode 0600');
    assert.ok(finished.id.equals(initial.id));
    assert.ok(finished.xwingSeed.equals(staged.current.xwingSeed));
    assert.ok(finished.ed25519Seed.equals(staged.current.ed25519Seed));
    assert.ok(finished.mldsaSeed.equals(staged.current.mldsaSeed));
    assert.ok(finished.previous.xwingSeed.equals(initial.xwingSeed));
    assert.equal(finished.previous.rotatedAt, T0);
    assertNoOldSigningSeedsInDir(dir, initial);

    const reloaded = identityMod.readIdentity(dir);
    assert.ok(reloaded.xwingSeed.equals(finished.xwingSeed));
    assert.ok(reloaded.previous.xwingSeed.equals(initial.xwingSeed));
  });

  // R1: Invalid config.json (machine: "Mac Mini", invalid person) and invalid now() fail in Phase 1 before any write.
  test('R1: saved config.json with invalid machine ("Mac Mini") or person fails in Phase 1 without touching identity.json or outbox', { skip: SKIP }, async (t) => {
    for (const [label, patch] of [
      ['machine "Mac Mini"', { machine: 'Mac Mini' }],
      ['person "Owner Name"', { person: 'Owner Name' }],
      ['person "UPPER"', { person: 'UPPER' }],
      ['empty machine', { machine: '' }],
    ]) {
      const { w, dir } = await setUpCodex(t);
      const before = identityFromFile(dir);
      const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
      befriendOn(store, before.identity, B, { now: w.T - DAY, cardOpts: { now: w.T - DAY } });
      store.close();

      const cfgPath = path.join(dir, 'config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, ...patch }, null, 2) + '\n');

      const idBefore = fs.readFileSync(path.join(dir, 'identity.json'));
      const pubMark = w.google.published.length;

      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, false, `${label}: ok must be false`);
      assert.equal(res.rotated, false, `${label}: rotated must be false`);
      assert.ok(res.problems.length > 0, `${label}: must report problems`);
      assert.ok(fs.readFileSync(path.join(dir, 'identity.json')).equals(idBefore), `${label}: identity.json byte-for-byte unchanged`);
      assert.equal(fs.existsSync(path.join(dir, 'identity.next.json')), false, `${label}: no identity.next.json left`);
      assert.equal(w.google.published.length, pubMark, `${label}: nothing published`);

      const check = openStore(path.join(dir, 'store.db'));
      w.s.onCleanup(() => check.close());
      assert.equal(rowsOfKind(check, 'rotate').length, 0, `${label}: outbox has 0 rotate rows`);
      const staged = check.db.prepare("SELECT value FROM state WHERE key = 'pending-rotation'").get();
      assert.equal(staged, undefined, `${label}: no pending-rotation staged`);
      check.close();
    }

    // Also invalid now() fails in Phase 1 with identity.json untouched and outbox empty.
    const { w, dir } = await setUpCodex(t);
    const idBefore = fs.readFileSync(path.join(dir, 'identity.json'));
    const resBadNow = await rotate({ harness: 'codex', ...w.deps({ now: () => -1 }) });
    assert.equal(resBadNow.ok, false);
    assert.equal(resBadNow.rotated, false);
    assert.ok(resBadNow.problems.length > 0);
    assert.ok(fs.readFileSync(path.join(dir, 'identity.json')).equals(idBefore), 'identity.json untouched on bad now()');
  });

  // R1: Abort on 2nd outbox insert rolls back all rotate rows, keeps durable pending-rotation with NO old signing seeds,
  // and re-running rotate() recovers cleanly without rotating a second time.
  test('R1: aborting 2nd outbox insert leaves 0 rotate rows and durable pending-rotation (no old signing seeds); re-running rotate() recovers same keys and both friends accept', { skip: SKIP }, async (t) => {
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);

    const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
    befriendOn(store, before.identity, B, { now: w.T - DAY, cardOpts: { now: w.T - DAY } });
    befriendOn(store, before.identity, C, { now: w.T - DAY, cardOpts: { now: w.T - DAY } });
    // Trigger aborts the 2nd rotate row insert.
    store.db.exec(`
      CREATE TRIGGER abort_second_rotate
      BEFORE INSERT ON outbox
      WHEN NEW.kind = 'rotate' AND (SELECT COUNT(*) FROM outbox WHERE kind = 'rotate') >= 1
      BEGIN
        SELECT RAISE(ABORT, 'simulated crash on 2nd outbox row');
      END;
    `);
    store.close();

    // First rotate(): fails after identity replacement, rolls back outbox, keeps durable pending-rotation.
    const res1 = await rotate({ harness: 'codex', ...w.deps() });
    assert.equal(res1.ok, false, 'first rotate must fail when outbox commit aborts');
    assert.equal(res1.rotated, true, 'identity was rotated');
    assert.equal(res1.friendsQueued, 0, 'rolled-back outbox must report 0 queued');
    assert.equal(res1.friendsPublished, 0, 'rolled-back outbox must report 0 published');
    assert.equal(res1.friendsPending, 0, 'rolled-back outbox must report 0 pending');
    assert.ok(res1.problems.length > 0, 'must report problem');

    const after1 = identityFromFile(dir);
    const after1Full = identityMod.readIdentity(dir);
    assert.notEqual(after1.code, before.code, 'keys rotated once');
    assert.ok(after1Full.previous.xwingSeed.equals(before.identity.xwingSeed), 'previous.xwingSeed is original');

    // Inspect store.db and every file in dir: 0 rotate rows in outbox, durable pending-rotation in state, NO old signing seeds anywhere!
    const inspect = openStore(path.join(dir, 'store.db'));
    assert.equal(rowsOfKind(inspect, 'rotate').length, 0, '0 rotate rows committed into outbox');
    const stateRow = inspect.db.prepare("SELECT value FROM state WHERE key = 'pending-rotation'").get();
    assert.ok(stateRow && typeof stateRow.value === 'string', 'state[pending-rotation] must persist after rollback');
    const pendingRec = JSON.parse(stateRow.value);
    assert.equal(pendingRec.code, after1.code);
    assert.equal(pendingRec.previousCode, before.code);
    assert.equal(pendingRec.at, w.T);
    assert.ok(Array.isArray(pendingRec.rows) && pendingRec.rows.length === 2, 'staged rows for both friends');

    // No private seeds of ANY kind in state['pending-rotation']!
    assertNoSeedBytes(
      stateRow.value,
      [
        before.identity.xwingSeed, before.identity.ed25519Seed, before.identity.mldsaSeed,
        after1.identity.xwingSeed, after1.identity.ed25519Seed, after1.identity.mldsaSeed,
      ],
      'state[pending-rotation]',
    );
    // Drop the trigger and close before scanning files & re-running rotate().
    inspect.db.exec('DROP TRIGGER abort_second_rotate');
    inspect.close();

    // No old signing seeds anywhere in dir (store.db, identity.json, WAL/SHM, any other file).
    assertNoOldSigningSeedsInDir(dir, before.identity);

    // Re-run rotate(): must recover WITHOUT rotating keys a second time!
    const pubMark = w.google.published.length;
    const res2 = await rotate({ harness: 'codex', ...w.deps() });
    assert.equal(res2.ok, true, `recovery rotate failed: ${JSON.stringify(res2.problems)}`);
    assert.equal(res2.rotated, true);
    assert.equal(res2.code, after1.code, 'must keep the staged rotation code (no second rotation)');
    assert.equal(res2.previousCode, before.code, 'previousCode stays original');
    assert.equal(res2.card, 'published');
    assert.equal(res2.friendsQueued, 2);
    assert.equal(res2.friendsPublished, 2);
    assert.equal(res2.friendsPending, 0);

    const after2Full = identityMod.readIdentity(dir);
    assert.ok(after2Full.xwingSeed.equals(after1Full.xwingSeed), 'xwingSeed unchanged on recovery');
    assert.ok(after2Full.ed25519Seed.equals(after1Full.ed25519Seed), 'ed25519Seed unchanged on recovery');
    assert.ok(after2Full.mldsaSeed.equals(after1Full.mldsaSeed), 'mldsaSeed unchanged on recovery');
    assert.ok(after2Full.previous.xwingSeed.equals(before.identity.xwingSeed), 'previous.xwingSeed still original');

    // pending-rotation cleared and both rotate rows committed + published.
    const post = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => post.close());
    assert.equal(post.db.prepare("SELECT value FROM state WHERE key = 'pending-rotation'").get(), undefined, 'pending-rotation cleared');
    const rotOutbox = rowsOfKind(post, 'rotate');
    assert.equal(rotOutbox.length, 2, 'both rotate rows committed');
    for (const row of rotOutbox) {
      assert.equal(row.status, 'done');
      assert.equal(row.result.status, 'published');
    }

    // Verify published card and BOTH friends accept the recovered rotate notices!
    const recent = w.google.published.slice(pubMark);
    const dirPubs = recent.filter((p) => p.topic === 'directory');
    assert.ok(dirPubs.some((p) => readCard(p.messages[0]).code === after1.code), 'recovered card published');

    const msgPubs = recent.filter((p) => p.topic === 'messages').flatMap((p) => p.messages);
    assert.equal(msgPubs.length, 2, 'two rotate notices published');

    for (const [label, friend] of [['B', B], ['C', C]]) {
      const rotMsg = msgPubs.find((m) => m.attributes.to === idText(friend.id));
      assert.ok(rotMsg, `rotate notice published for ${label}`);
      assert.equal(rotMsg.attributes.k, 'rotate');

      const fStore = openStore(path.join(w.s.dir, `friend-${label}.db`), { now: () => w.T });
      w.s.onCleanup(() => fStore.close());
      const fLease = new Lease(fStore, { holder: label, renewMs: 60_000 });
      w.s.onCleanup(() => fLease.release());
      assert.equal(fLease.tryAcquire(), true);
      befriendOn(fStore, friend, before.identity, {
        now: w.T - DAY,
        cardOpts: { now: w.T - DAY, address: 'owner/mac-mini/codex', account: OWNER },
      });
      const got = await receive.receiveBatch({
        lease: fLease,
        pubsub: fakePubSub(),
        subscription: `inbox-${idText(friend.id)}`,
        identity: friend,
        batch: [{ ackId: `ack-${label}`, messageId: `m-${label}`, data: rotMsg.data, attributes: rotMsg.attributes }],
        now: w.T + 1000,
        certs,
      });
      assert.equal(got.results[0].result, 'applied', `${label} must accept recovered rotate: ${JSON.stringify(got.results[0])}`);
      assert.equal(got.results[0].reason, 'pending');
      assert.equal(friendsMod.pendingRotations(fStore, { now: w.T + 1000 })[0].code, after1.code);
    }

    assertNoOldSigningSeedsInDir(dir, before.identity);
    assertNoSecrets(deepText(res1) + '\n' + deepText(res2), 'R1 rotate results', [...before.seedForms, ...after1.seedForms]);
  });

  // R1: Recovery when crash occurred right BEFORE renaming identity.next.json -> identity.json
  // (identity.next.json still exists, identity.json still holds previousCode, state['pending-rotation'] is committed).
  test('R1: rotate() recovers when crash happened before renaming identity.next.json (identity.json still holds previousCode)', { skip: SKIP }, async (t) => {
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);
    const idFile = path.join(dir, 'identity.json');
    const nextFile = path.join(dir, 'identity.next.json');
    const beforeIdRaw = fs.readFileSync(idFile);

    const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
    befriendOn(store, before.identity, B, { now: w.T - DAY, cardOpts: { now: w.T - DAY } });
    // Abort on the very first rotate insert so rotate() leaves state['pending-rotation'] intact.
    store.db.exec(`
      CREATE TRIGGER abort_first_rotate
      BEFORE INSERT ON outbox
      WHEN NEW.kind = 'rotate'
      BEGIN
        SELECT RAISE(ABORT, 'simulated crash before outbox');
      END;
    `);
    store.close();

    const first = await rotate({ harness: 'codex', ...w.deps() });
    assert.equal(first.ok, false);
    const stagedCode = identityFromFile(dir).code;
    const stagedIdentity = identityMod.readIdentity(dir);

    // Move the new identity back to identity.next.json and restore original identity.json (previousCode)
    // to reproduce the exact crash window after state['pending-rotation'] commit and before rename.
    fs.renameSync(idFile, nextFile);
    fs.writeFileSync(idFile, beforeIdRaw, { mode: 0o600 });
    assert.equal(identityFromFile(dir).code, before.code, 'setup: identity.json holds previousCode');
    assert.equal(fs.existsSync(nextFile), true, 'setup: identity.next.json exists');

    const db = openStore(path.join(dir, 'store.db'));
    db.db.exec('DROP TRIGGER abort_first_rotate');
    assert.ok(db.db.prepare("SELECT value FROM state WHERE key = 'pending-rotation'").get(), 'setup: pending-rotation exists');
    db.close();

    // Recovery run: finishes rename, keeps exact staged keys, commits outbox, publishes card + rotate notice.
    const pubMark = w.google.published.length;
    const recovered = await rotate({ harness: 'codex', ...w.deps() });
    assert.equal(recovered.ok, true, JSON.stringify(recovered.problems));
    assert.equal(recovered.rotated, true);
    assert.equal(recovered.code, stagedCode, 'recovered exact staged code without rotating again');
    assert.equal(recovered.previousCode, before.code);
    assert.equal(recovered.friendsQueued, 1);
    assert.equal(recovered.friendsPublished, 1);
    assert.equal(recovered.friendsPending, 0);

    assert.equal(fs.existsSync(nextFile), false, 'identity.next.json renamed into place');
    const finalId = identityMod.readIdentity(dir);
    assert.ok(finalId.xwingSeed.equals(stagedIdentity.xwingSeed), 'xwingSeed matches staged');
    assert.ok(finalId.previous.xwingSeed.equals(before.identity.xwingSeed), 'previous.xwingSeed matches original');
    assertNoOldSigningSeedsInDir(dir, before.identity);

    const msgPubs = w.google.published.slice(pubMark).filter((p) => p.topic === 'messages').flatMap((p) => p.messages);
    assert.equal(msgPubs.length, 1);
    assert.equal(msgPubs[0].attributes.to, idText(B.id));
  });
});

// ============================================================ R2: Upgrade/backfill of old pre-18 store

describe('R2: Upgrade/backfill of old pre-18 store (core/store.js)', () => {
  function buildOldStore(file, schema) {
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec(schema);

    // Friend B: state='friend', code=codeOf(B), pinned_keys=NULL, matching card in cards.
    const cardB = cardOf(B, { now: T0 - DAY }).card;
    raw.prepare(
      `INSERT INTO friends (id, code, pinned_keys, previous_keys, state, owner_added_at)
       VALUES (?, ?, NULL, NULL, 'friend', ?)`,
    ).run(idText(B.id), codeOf(B), T0 - DAY);
    raw.prepare('INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)')
      .run(cardB.id, cardB.created, cardB.expires, cardB.data);

    // Friend C: state='friend', code=codeOf(C), pinned_keys=NULL, MISMATCHED card (C2) in cards.
    const cardC2 = cardOf(C2, { now: T0 - DAY, address: ADDRESS.get(C) }).card;
    raw.prepare(
      `INSERT INTO friends (id, code, pinned_keys, previous_keys, state, owner_added_at)
       VALUES (?, ?, NULL, NULL, 'friend', ?)`,
    ).run(idText(C.id), codeOf(C), T0 - DAY);
    raw.prepare('INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)')
      .run(cardC2.id, cardC2.created, cardC2.expires, cardC2.data);

    // Friend D: state='friend', code=codeOf(D), pinned_keys=NULL, DAMAGED card bytes in cards.
    raw.prepare(
      `INSERT INTO friends (id, code, pinned_keys, previous_keys, state, owner_added_at)
       VALUES (?, ?, NULL, NULL, 'friend', ?)`,
    ).run(idText(D.id), codeOf(D), T0 - DAY);
    raw.prepare('INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)')
      .run(idText(D.id), T0 - DAY, T0 + 10 * DAY, Buffer.from('not-a-valid-card'));

    raw.close();
  }

  // R2: Backfills matching friends, refuses mismatched/damaged cards, and survives new card arriving before rotate.
  test('R2: upgrading PRE_CHAT_SCHEMA backfills matching friend B, leaves mismatched C and damaged D NULL; B2 card before rotate still verifies, seals to old key, and sets previous_keys on confirm', T, async (t) => {
    const s = scratch(t, 'r2-prechat-');
    const file = path.join(s.dir, 'store.db');
    buildOldStore(file, PRE_CHAT_SCHEMA);

    const store = openStore(file, { now: () => NOW });
    s.onCleanup(() => store.close());
    const lease = new Lease(store, { holder: 'A', renewMs: 60_000 });
    s.onCleanup(() => lease.release());
    assert.equal(lease.tryAcquire(), true);

    // 1. Friend B's pinned_keys and address ARE backfilled in friends!
    const rowB = store.db.prepare('SELECT pinned_keys, address FROM friends WHERE id = ?').get(idText(B.id));
    assert.ok(rowB.pinned_keys !== null, 'friends.pinned_keys backfilled for matching friend B');
    assert.equal(rowB.address, ADDRESS_B, 'friends.address backfilled for matching friend B');
    assertKeysEqual(friendsMod.friendKeys(store, B.id).pinned, cardKeys(B), 'B backfilled pinned keys');

    // 2. Friend C (mismatched card) and D (damaged card) stay NULL and mismatches remain refused!
    const rowC = store.db.prepare('SELECT pinned_keys, address FROM friends WHERE id = ?').get(idText(C.id));
    assert.equal(rowC.pinned_keys, null, 'mismatched friend C pinned_keys stays NULL');
    assert.equal(rowC.address, null, 'mismatched friend C address stays NULL');
    assert.equal(friendsMod.pinnedKeys(store, C.id, { now: NOW }), null);

    const rowD = store.db.prepare('SELECT pinned_keys, address FROM friends WHERE id = ?').get(idText(D.id));
    assert.equal(rowD.pinned_keys, null, 'damaged card friend D pinned_keys stays NULL');
    assert.equal(rowD.address, null, 'damaged card friend D address stays NULL');

    // Refusal of mismatched C on receive and send:
    const msgC = notice({ n: 10, from: C, body: 'from mismatched C' });
    const rcvC = await receive.receiveBatch({
      lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [msgC.pulled], now: NOW, certs,
    });
    assert.equal(rcvC.results[0].result, 'refused');
    assert.equal(rcvC.results[0].reason, 'no-matching-card');

    await setChat(store, { chat: 'c1', bot: 'kb-a', name: 'home', now: T0 });
    const tools = createTools({
      store, identity: A, address: ADDRESS_A, account: ACCOUNT_A, robot: null,
      submitTimeoutMs: 200, pollMs: 10, kick: () => {}, clock: () => NOW,
    });
    const sendC = await tools.send({ to: `${ADDRESS.get(C)}/kb`, body: 'to mismatched C' }, { chat: 'c1' });
    assert.equal(sendC.status, 'not-sent');
    assert.match(sendC.text, /not friends yet/i);

    // 3. Receive B's new directory card B2 FIRST (overwriting cards for B), THEN receive B's rotate!
    putCard(store, B2, { now: T0 + MINUTE, address: ADDRESS_B2 });
    assert.equal(getCard(store, { id: B.id }).code, codeOf(B2), 'setup: cards overwritten with B2');

    const rot = buildRotatePulled({ from: B, to: A, newWho: B2, id: mid(11), ackId: 'ack-r2-rot' });
    const rcvRot = await receive.receiveBatch({
      lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [rot.pulled], now: NOW, certs,
    });
    assert.equal(rcvRot.results[0].result, 'applied', `rotate must verify via backfilled pin: ${JSON.stringify(rcvRot.results[0])}`);
    assert.equal(rcvRot.results[0].reason, 'pending');
    assert.equal(friendsMod.pendingRotations(store, { now: NOW })[0].code, codeOf(B2));

    // 4. Before confirm: sending to B still works and seals to B's OLD X-Wing key!
    const ps = pubsubStub();
    const handler = createPublisher({
      lease, identity: A, pubsub: ps, account: ACCOUNT_A,
      tokens: { async idToken() { throw new Error('no robot'); }, async accessToken() { throw new Error('no access'); } },
      clock: () => NOW,
    });
    const pubRes = await handler({
      requestId: hex(req(1)),
      kind: 'notice',
      created: NOW,
      payload: {
        messageId: hex(mid(12)),
        to: hex(B.id),
        fromBot: 'kb-a',
        toBot: 'kb',
        toChat: '',
        replyTo: `${ADDRESS_A}/kb-a/home`,
        wake: false,
        body: 'before confirm after upgrade',
        created: T0,
        expires: T0 + HOUR,
      },
    });
    assert.equal(pubRes.status, 'published', JSON.stringify(pubRes));
    const sentMsg = ps.calls[0].messages[0];
    assert.doesNotThrow(() => openSealed(B.xwingSeed, sentMsg.attributes, sentMsg.data), 'must seal to B old X-Wing key');
    assert.throws(() => openSealed(B2.xwingSeed, sentMsg.attributes, sentMsg.data), 'must NOT seal to unconfirmed B2');

    // 5. Confirm B2: succeeds and populates friends.previous_keys with B's old keys (NOT NULL)!
    const conf = friendsMod.confirmRotation(store, { code: codeOf(B2), now: NOW + MINUTE });
    assert.equal(conf.outcome, 'confirmed');
    const rowBAfter = store.db.prepare('SELECT pinned_keys, previous_keys FROM friends WHERE id = ?').get(idText(B.id));
    assert.ok(rowBAfter.previous_keys !== null, 'friends.previous_keys must be populated on confirm');
    const fk = friendsMod.friendKeys(store, B.id);
    assertKeysEqual(fk.pinned, cardKeys(B2), 'pinned switched to B2');
    assertKeysEqual(fk.previous, cardKeys(B), 'previous holds B old keys');
  });

  // R2: Upgrading MAIN_SCHEMA (earliest store schema) also backfills matching B and leaves mismatched C NULL.
  test('R2: upgrading MAIN_SCHEMA backfills matching friend B and leaves mismatched friend C NULL', (t) => {
    const s = scratch(t, 'r2-main-');
    const file = path.join(s.dir, 'store.db');
    buildOldStore(file, MAIN_SCHEMA);

    const store = openStore(file, { now: () => NOW });
    s.onCleanup(() => store.close());

    const rowB = store.db.prepare('SELECT pinned_keys, address FROM friends WHERE id = ?').get(idText(B.id));
    assert.ok(rowB.pinned_keys !== null, 'MAIN_SCHEMA: B pinned_keys backfilled');
    assert.equal(rowB.address, ADDRESS_B, 'MAIN_SCHEMA: B address backfilled');
    assertKeysEqual(friendsMod.friendKeys(store, B.id).pinned, cardKeys(B));

    const rowC = store.db.prepare('SELECT pinned_keys, address FROM friends WHERE id = ?').get(idText(C.id));
    assert.equal(rowC.pinned_keys, null, 'MAIN_SCHEMA: mismatched C pinned_keys stays NULL');
    assert.equal(rowC.address, null, 'MAIN_SCHEMA: mismatched C address stays NULL');
  });
});

// ============================================================ R3: Pin-change race during async Google lookups

describe('R3: Pin-change race during async Google lookups (core/receive.js, core/publisher.js)', () => {
  // R3a: Receive notice race — confirm on second connection while certs is paused.
  test('R3: receiveBatch refuses old-key notice if friend rotation is confirmed on a second connection during async certs lookup', T, async (t) => {
    const ctx = setup(t, { prefix: 'r3-rcv-notice-' });
    befriend(ctx.store, B);
    await setChat(ctx.store, { chat: 'c1', bot: 'kb', name: 'home', now: T0 });

    // Stage pending rotation B -> B2.
    const rot = buildDecodedRotate({ from: B, to: A, newWho: B2, id: mid(0x31), created: T0, expires: NOW + DAY });
    assert.equal(friendsMod.receiveRotate(ctx.store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW }).outcome, 'pending');

    // Old-key notice with robot ID token so checkAccountProof awaits certs().
    const oldNotice = notice({
      n: 31,
      from: B,
      body: 'old-key notice racing confirm',
      token: (signed) => makeToken({ signed, email: ACCOUNT_B }),
    });
    const g = gate();
    const ps = fakePubSub();

    const inFlight = receive.receiveBatch({
      lease: ctx.lease,
      pubsub: ps,
      subscription: SUBSCRIPTION,
      identity: A,
      batch: [oldNotice.pulled],
      now: NOW,
      certs: async () => {
        await g.wait();
        return certs();
      },
    });

    await g.entered;

    // Confirm B -> B2 on a second connection while certs() is paused!
    const conn2 = otherConnection(ctx.s, ctx.file);
    assert.equal(friendsMod.confirmRotation(conn2, { code: codeOf(B2), now: NOW + SECOND }).outcome, 'confirmed');

    g.open();
    const out = await inFlight;

    assert.equal(out.results[0].result, 'refused', `old-key notice must be refused after pin change: ${JSON.stringify(out.results[0])}`);
    assert.equal(out.results[0].reason, 'signature');
    assert.deepEqual(acks(ps), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: [oldNotice.pulled.ackId] }]);
    assert.equal(lastAudit(ctx.store).result, 'refused: signature');
    assert.equal(messageRows(ctx.store).find((r) => r.message_id === oldNotice.idHex), undefined, 'never stored in messages');
    assert.deepEqual(listUnread(ctx.store, { chat: 'c1', now: NOW + 2 * SECOND }), [], 'never stored as unread');
  });

  // R3b: Receive rotate race — confirm rotation #1 on second connection while certs is paused on rotation #2 from retired signer.
  test('R3: receiveBatch refuses a second rotate from retired signer if rotation #1 is confirmed on a second connection during async certs lookup', T, async (t) => {
    const ctx = setup(t, { prefix: 'r3-rcv-rot-' });
    befriend(ctx.store, B);

    // Stage rotation #1 (B -> B2).
    const rot1 = buildDecodedRotate({ from: B, to: A, newWho: B2, id: mid(0x32), created: T0, expires: NOW + DAY });
    assert.equal(friendsMod.receiveRotate(ctx.store, { self: selfOf(A), message: rot1.message, card: rot1.card, now: NOW }).outcome, 'pending');

    // Rotation #2 (B -> B3, signed with retired keys B, newer created) with robot ID token.
    const rot2 = buildRotatePulled({
      from: B,
      to: A,
      newWho: B3,
      id: mid(0x33),
      created: T0 + MINUTE,
      expires: NOW + DAY,
      token: (signed) => makeToken({ signed, email: ACCOUNT_B }),
      ackId: 'ack-rot2-race',
    });
    const g = gate();
    const ps = fakePubSub();

    const inFlight = receive.receiveBatch({
      lease: ctx.lease,
      pubsub: ps,
      subscription: SUBSCRIPTION,
      identity: A,
      batch: [rot2.pulled],
      now: NOW,
      certs: async () => {
        await g.wait();
        return certs();
      },
    });

    await g.entered;

    // Confirm rotation #1 (B -> B2) on a second connection while certs() is paused!
    const conn2 = otherConnection(ctx.s, ctx.file);
    assert.equal(friendsMod.confirmRotation(conn2, { code: codeOf(B2), now: NOW + SECOND }).outcome, 'confirmed');

    g.open();
    const out = await inFlight;

    assert.equal(out.results[0].result, 'refused', `second rotate from retired signer must be refused: ${JSON.stringify(out.results[0])}`);
    assert.equal(out.results[0].reason, 'signature');
    assert.deepEqual(acks(ps), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: ['ack-rot2-race'] }]);
    assert.equal(lastAudit(ctx.store).result, 'refused: signature');
    assert.deepEqual(friendsMod.pendingRotations(ctx.store, { now: NOW + 2 * SECOND }), [], 'never stored as pending rotation');
    assert.deepEqual(pendingRows(ctx.store), [], 'pending table empty');
    assert.equal(messageRows(ctx.store).find((r) => r.message_id === rot2.idHex), undefined, 'not recorded in messages');
  });

  // R3c: Publisher notice race — confirm B -> B2 on second connection while tokens.idToken is paused.
  test('R3: publisher seals notice to newly confirmed B2 X-Wing key when B rotation is confirmed while tokens.idToken is paused', T, async (t) => {
    const ctx = setup(t, { prefix: 'r3-pub-notice-' });
    befriendOn(ctx.store, A, B);
    const rot = buildDecodedRotate({ from: B, to: A, newWho: B2, id: mid(0x34), created: T0, expires: NOW + DAY });
    assert.equal(friendsMod.receiveRotate(ctx.store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW }).outcome, 'pending');

    const g = gate();
    let tokenCalls = 0;
    const tokens = {
      async idToken(opts) {
        tokenCalls += 1;
        if (tokenCalls === 1) await g.wait();
        return makeToken({ signed: Buffer.alloc(0), email: opts.impersonate, aud: opts.audience });
      },
      async accessToken() { throw new Error('unexpected accessToken'); },
    };
    const ps = pubsubStub();
    const handler = createPublisher({
      lease: ctx.lease,
      identity: A,
      pubsub: ps,
      account: ACCOUNT_A,
      robot: ROBOT,
      tokens,
      clock: () => NOW,
    });

    const inFlight = handler({
      requestId: hex(req(31)),
      kind: 'notice',
      created: NOW,
      payload: {
        messageId: hex(mid(35)),
        to: hex(B.id),
        fromBot: 'kb-a',
        toBot: 'kb',
        toChat: '',
        replyTo: `${ADDRESS_A}/kb-a/home`,
        wake: false,
        body: 'notice racing confirm during idToken',
        created: T0,
        expires: T0 + HOUR,
      },
    });

    await g.entered;

    // Confirm B -> B2 on a second connection while tokens.idToken is paused!
    const conn2 = otherConnection(ctx.s, ctx.file);
    assert.equal(friendsMod.confirmRotation(conn2, { code: codeOf(B2), now: NOW + SECOND }).outcome, 'confirmed');

    g.open();
    const res = await inFlight;

    assert.equal(res.status, 'published', JSON.stringify(res));
    assert.equal(ps.calls.length, 1, 'pubsub.publish called once');
    const published = ps.calls[0].messages[0];
    const opened = unframe(openSealed(B2.xwingSeed, published.attributes, published.data));
    assert.equal(verifyBoth(opened[0], { ed25519: opened[1], mldsa: opened[2] }, cardKeys(A)), true);
    assert.throws(() => openSealed(B.xwingSeed, published.attributes, published.data), 'must NOT open with retired B X-Wing key');
  });

  // R3d: Publisher rotate race — confirm B -> B2 on second connection while tokens.idToken is paused for outbox kind 'rotate'.
  test('R3: publisher seals rotate outbox row to newly confirmed B2 X-Wing key when B rotation is confirmed while tokens.idToken is paused', T, async (t) => {
    const ctx = setup(t, { prefix: 'r3-pub-rot-' });
    befriendOn(ctx.store, A, B);
    const rot = buildDecodedRotate({ from: B, to: A, newWho: B2, id: mid(0x36), created: T0, expires: NOW + DAY });
    assert.equal(friendsMod.receiveRotate(ctx.store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW }).outcome, 'pending');

    const g = gate();
    let tokenCalls = 0;
    const tokens = {
      async idToken(opts) {
        tokenCalls += 1;
        if (tokenCalls === 1) await g.wait();
        return makeToken({ signed: Buffer.alloc(0), email: opts.impersonate, aud: opts.audience });
      },
      async accessToken() { throw new Error('unexpected accessToken'); },
    };
    const ps = pubsubStub();
    const handler = createPublisher({
      lease: ctx.lease,
      identity: () => A2,
      pubsub: ps,
      account: ACCOUNT_A,
      robot: ROBOT,
      tokens,
      clock: () => NOW,
    });

    const { signed, payload } = makeRotateOutboxPayload({ from: A, newWho: A2, to: B, id: mid(37), account: ROBOT });
    const inFlight = handler({
      requestId: hex(req(32)),
      kind: 'rotate',
      created: NOW,
      payload,
    });

    await g.entered;

    // Confirm B -> B2 on a second connection while tokens.idToken is paused!
    const conn2 = otherConnection(ctx.s, ctx.file);
    assert.equal(friendsMod.confirmRotation(conn2, { code: codeOf(B2), now: NOW + SECOND }).outcome, 'confirmed');

    g.open();
    const res = await inFlight;

    assert.equal(res.status, 'published', JSON.stringify(res));
    assert.equal(ps.calls.length, 1, 'pubsub.publish called once');
    const published = ps.calls[0].messages[0];
    const opened = unframe(openSealed(B2.xwingSeed, published.attributes, published.data));
    assert.ok(opened[0].equals(signed), 'signed rotate bytes preserved');
    assert.throws(() => openSealed(B.xwingSeed, published.attributes, published.data), 'must NOT open with retired B X-Wing key');
  });

  // R3e: Friend removed during tokens.idToken lookup -> publisher refuses/cancels without publishing.
  test('R3: publisher refuses notice and cancels rotate without publishing if friend is removed while tokens.idToken is paused', T, async (t) => {
    for (const kind of ['notice', 'rotate']) {
      const ctx = setup(t, { prefix: `r3-pub-rem-${kind}-` });
      befriendOn(ctx.store, A, B);

      const g = gate();
      const tokens = {
        async idToken(opts) {
          await g.wait();
          return makeToken({ signed: Buffer.alloc(0), email: opts.impersonate, aud: opts.audience });
        },
        async accessToken() { throw new Error('unexpected accessToken'); },
      };
      const ps = pubsubStub();
      const handler = createPublisher({
        lease: ctx.lease,
        identity: kind === 'rotate' ? () => A2 : A,
        pubsub: ps,
        account: ACCOUNT_A,
        robot: ROBOT,
        tokens,
        clock: () => NOW,
      });

      const row = kind === 'notice'
        ? {
          requestId: hex(req(33)),
          kind: 'notice',
          created: NOW,
          payload: {
            messageId: hex(mid(38)),
            to: hex(B.id),
            fromBot: 'kb-a',
            toBot: 'kb',
            toChat: '',
            replyTo: `${ADDRESS_A}/kb-a/home`,
            wake: false,
            body: 'removed mid-token',
            created: T0,
            expires: T0 + HOUR,
          },
        }
        : {
          requestId: hex(req(34)),
          kind: 'rotate',
          created: NOW,
          payload: makeRotateOutboxPayload({ from: A, newWho: A2, to: B, id: mid(39), account: ROBOT }).payload,
        };

      const inFlight = handler(row);
      await g.entered;

      const conn2 = otherConnection(ctx.s, ctx.file);
      friendsMod.removeFriend(conn2, { peerId: B.id, now: NOW + SECOND });

      g.open();
      const res = await inFlight;
      assert.equal(ps.calls.length, 0, `${kind}: must not publish after friend removed`);
      assert.equal(res.status, kind === 'notice' ? 'not-sent' : 'cancelled', JSON.stringify(res));
    }
  });
});

// ============================================================ R4: Persist refused sender + ID for pending-key notices

describe('R4: Persist refused sender + ID for notices signed by pending proposed keys (core/store.js, core/friends.js, core/receive.js)', () => {
  // R4: refused.reason column in new and upgraded stores; pendingRotateKeys export.
  test('R4: openStore adds refused.reason on fresh and upgraded stores, and pendingRotateKeys returns unexpired pending keys only for current friends', (t) => {
    const pendingRotateKeys = reqExport(friendsMod, 'pendingRotateKeys');
    const s = scratch(t, 'r4-schema-');

    const fresh = openStore(path.join(s.dir, 'fresh.db'), { now: () => NOW });
    s.onCleanup(() => fresh.close());
    assert.ok(
      fresh.db.prepare('PRAGMA table_info(refused)').all().map((c) => c.name).includes('reason'),
      'fresh store refused table has reason column',
    );

    const oldFile = path.join(s.dir, 'old.db');
    const raw = new DatabaseSync(oldFile);
    raw.exec(PRE_CHAT_SCHEMA);
    raw.prepare('INSERT INTO refused (message_id, from_id, expires) VALUES (?, ?, ?)').run(hex(mid(1)), idText(B.id), NOW + DAY);
    raw.close();
    const upgraded = openStore(oldFile, { now: () => NOW });
    s.onCleanup(() => upgraded.close());
    assert.ok(
      upgraded.db.prepare('PRAGMA table_info(refused)').all().map((c) => c.name).includes('reason'),
      'upgraded store refused table gains reason column',
    );
    const oldRefused = upgraded.db.prepare('SELECT reason FROM refused WHERE message_id = ?').get(hex(mid(1)));
    assert.equal(oldRefused.reason, null, 'pre-R4 refused row keeps NULL reason (treated as not-friends on redelivery)');

    // pendingRotateKeys: null before pending rotate, returns { keys, code, expires } while unexpired, null at/after expiry.
    befriend(fresh, B);
    assert.equal(pendingRotateKeys(fresh, B.id, { now: NOW }), null, 'null when no rotation pending');
    const rot = buildDecodedRotate({ from: B, to: A, newWho: B2, id: mid(40), created: T0, expires: NOW + DAY });
    assert.equal(friendsMod.receiveRotate(fresh, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW }).outcome, 'pending');

    const got = pendingRotateKeys(fresh, B.id, { now: NOW });
    assert.ok(got, 'returns pending keys object');
    assert.equal(got.code, codeOf(B2));
    assert.equal(got.expires, NOW + DAY);
    assertKeysEqual(got.keys, cardKeys(B2), 'pendingRotateKeys.keys');
    assert.equal(pendingRotateKeys(fresh, B.id, { now: NOW + DAY }), null, 'null at expiry boundary');
    assert.equal(pendingRotateKeys(fresh, C.id, { now: NOW }), null, 'null for non-friend');
  });

  // R4: Notice signed by pending proposed keys refused before confirm stays refused on redelivery after confirm;
  // brand-new notice after confirm IS accepted.
  test('R4: notice signed by pending proposed B2 is recorded in refused and still refused on redelivery after confirm, while a new B2 notice is accepted', T, async (t) => {
    const ctx = setup(t, { prefix: 'r4-pending-refuse-' });
    befriend(ctx.store, B);
    await setChat(ctx.store, { chat: 'c1', bot: 'kb', name: 'home', now: T0 });

    // Verified rotate B -> B2 is pending on A (expires NOW + DAY).
    const rot = buildRotatePulled({ from: B, to: A, newWho: B2, id: mid(0x41), created: T0, expires: NOW + DAY, ackId: 'ack-rot-4' });
    const rotOut = await receive.receiveBatch({
      lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [rot.pulled], now: NOW, certs,
    });
    assert.equal(rotOut.results[0].result, 'applied');

    // Early notice signed by proposed keys B2 arrives before confirm (expires NOW + HOUR < pending.expires).
    const mEarly = notice({ n: 201, from: B2, body: 'too early with proposed B2', expires: NOW + HOUR });
    const ps1 = fakePubSub();
    const out1 = await receive.receiveBatch({
      lease: ctx.lease, pubsub: ps1, subscription: SUBSCRIPTION, identity: A,
      batch: [mEarly.pulled], now: NOW, certs,
    });
    assert.equal(out1.results[0].result, 'refused');
    assert.equal(out1.results[0].reason, 'signature');
    assert.deepEqual(acks(ps1), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: [mEarly.pulled.ackId] }]);
    assert.equal(lastAudit(ctx.store).result, 'refused: signature');

    // Persisted in refused with reason='signature' and expires = max(m.expires, pending.expires).
    const refRow = ctx.store.db.prepare('SELECT * FROM refused WHERE message_id = ?').get(mEarly.idHex);
    assert.ok(refRow, 'pending-key notice recorded in refused table');
    assert.equal(refRow.from_id, idText(B.id));
    assert.equal(refRow.reason, 'signature');
    assert.equal(refRow.expires, NOW + DAY, 'refused.expires covers max(notice.expires, pending.expires)');
    assert.equal(messageRows(ctx.store).find((r) => r.message_id === mEarly.idHex), undefined);

    // Owner confirms B2.
    assert.equal(friendsMod.confirmRotation(ctx.store, { code: codeOf(B2), now: NOW + 2 * MINUTE }).outcome, 'confirmed');

    // Redeliver that EXACT SAME notice (same message_id) after confirm -> MUST STILL BE REFUSED!
    const ps2 = fakePubSub();
    const out2 = await receive.receiveBatch({
      lease: ctx.lease, pubsub: ps2, subscription: SUBSCRIPTION, identity: A,
      batch: [redeliver(mEarly.pulled, 'ack-201-redeliver')],
      now: NOW + 3 * MINUTE,
      certs,
    });
    assert.equal(out2.results[0].result, 'refused', `redelivered pre-confirm notice must stay refused: ${JSON.stringify(out2.results[0])}`);
    assert.equal(out2.results[0].reason, 'signature');
    assert.deepEqual(acks(ps2), [{ op: 'acknowledge', sub: SUBSCRIPTION, ackIds: ['ack-201-redeliver'] }]);
    assert.equal(lastAudit(ctx.store).result, 'refused: signature');
    assert.equal(messageRows(ctx.store).find((r) => r.message_id === mEarly.idHex), undefined, 'never stored in messages');
    assert.deepEqual(listUnread(ctx.store, { chat: 'c1', now: NOW + 3 * MINUTE }), [], 'never delivered to any chat');

    // Contrast: a brand-new notice (new message_id) signed by B2 after confirm IS accepted and stored unread!
    const mFresh = notice({ n: 202, from: B2, body: 'brand new after confirm', expires: NOW + 2 * HOUR });
    const out3 = await receive.receiveBatch({
      lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [mFresh.pulled],
      now: NOW + 3 * MINUTE,
      certs,
    });
    assert.equal(out3.results[0].result, 'stored');
    const unread = listUnread(ctx.store, { chat: 'c1', now: NOW + 3 * MINUTE });
    assert.deepEqual(unread.map((u) => u.body), ['brand new after confirm']);
  });

  // R4: Unverified IDs (forged signature with pending rotation, half-valid signature, or B2 when no rotation is pending) write NOTHING to refused.
  test('R4: forged or unverified notices write nothing to refused, both with and without a pending rotation', T, async (t) => {
    // Case A & B: With pending rotation B -> B2.
    const ctx = setup(t, { prefix: 'r4-unverified-' });
    befriend(ctx.store, B);
    const rot = buildDecodedRotate({ from: B, to: A, newWho: B2, id: mid(0x42), created: T0, expires: NOW + DAY });
    assert.equal(friendsMod.receiveRotate(ctx.store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW }).outcome, 'pending');

    // Forged notice claiming from=B, signed by C (matches neither pinned B nor pending B2).
    const forged = notice({ n: 210, from: B, signer: C, body: 'forged by C' });
    const outForged = await receive.receiveBatch({
      lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [forged.pulled], now: NOW, certs,
    });
    assert.equal(outForged.results[0].result, 'refused');
    assert.equal(outForged.results[0].reason, 'signature');
    assert.equal(ctx.store.db.prepare('SELECT * FROM refused WHERE message_id = ?').get(forged.idHex), undefined, 'forged ID not written to refused');

    // Half-valid notice: Ed25519 by pending B2, ML-DSA by C -> unverified, must not write to refused.
    const halfValid = notice({ n: 211, from: B, edSigner: B2, mlSigner: C, body: 'half valid' });
    const outHalf = await receive.receiveBatch({
      lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [halfValid.pulled], now: NOW, certs,
    });
    assert.equal(outHalf.results[0].result, 'refused');
    assert.equal(outHalf.results[0].reason, 'signature');
    assert.equal(ctx.store.db.prepare('SELECT * FROM refused WHERE message_id = ?').get(halfValid.idHex), undefined, 'half-valid ID not written to refused');

    // Contrast: a real notice from B with the same id as the forged one (210) is NOT blocked!
    const realSameId = notice({ n: 210, from: B, body: 'real B with id 210' });
    const outReal = await receive.receiveBatch({
      lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [realSameId.pulled], now: NOW, certs,
    });
    assert.equal(outReal.results[0].result, 'stored', 'unverified forged ID must not poison refused');

    // Contrast: a notice genuinely signed by pending B2 IS written to refused, proving the absence above is selective.
    const validPendingB2 = notice({ n: 213, from: B2, body: 'valid pending B2' });
    const outValidPending = await receive.receiveBatch({
      lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [validPendingB2.pulled], now: NOW, certs,
    });
    assert.equal(outValidPending.results[0].result, 'refused');
    assert.equal(outValidPending.results[0].reason, 'signature');
    const validPendingRow = ctx.store.db.prepare('SELECT * FROM refused WHERE message_id = ?').get(validPendingB2.idHex);
    assert.ok(validPendingRow, 'verified pending-B2 notice IS written to refused');
    assert.equal(validPendingRow.reason, 'signature');

    // Case C: With NO pending rotation, a notice signed by B2 writes NOTHING to refused.
    const ctx2 = setup(t, { prefix: 'r4-nopending-' });
    befriend(ctx2.store, B);
    const noPendingB2 = notice({ n: 212, from: B2, body: 'B2 without pending rotate' });
    const outNoPending = await receive.receiveBatch({
      lease: ctx2.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [noPendingB2.pulled], now: NOW, certs,
    });
    assert.equal(outNoPending.results[0].result, 'refused');
    assert.equal(outNoPending.results[0].reason, 'signature');
    assert.equal(ctx2.store.db.prepare('SELECT * FROM refused WHERE message_id = ?').get(noPendingB2.idHex), undefined, 'no-pending B2 not written to refused');
  });
});

// ============================================================ R5: Clock read inside transaction in confirmRotation and tools.friends confirm

describe('R5: Clock read inside transaction in confirmRotation and tools.friends confirm (core/friends.js, core/tools.js)', () => {
  // R5: Real second worker holding SQLite write lock across pending rotation expiry via tools.friends confirm.
  test('R5: tools.friends confirm refuses a pending rotation that expires while waiting for the SQLite write lock', T, async (t) => {
    const s = scratch(t, 'r5-tools-');
    const file = path.join(s.dir, 'store.db');
    const store = openStore(file);
    s.onCleanup(() => store.close());
    const now0 = Date.now();
    befriendOn(store, A, B, { now: now0 - DAY, cardOpts: { now: now0 - DAY } });

    const tools = createTools({
      store,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      robot: null,
      submitTimeoutMs: 3000,
      pollMs: 10,
      kick: () => {},
      clock: Date.now,
    });

    const locker = await s.worker({ file });
    assert.equal(locker.startError, null, `lock holder started: ${JSON.stringify(locker.startError)}`);

    const expires = Date.now() + 300;
    const rot = buildDecodedRotate({
      from: B,
      to: A,
      newWho: B2,
      id: mid(0x51),
      created: expires - HOUR,
      expires,
      cardCreated: expires - HOUR,
      cardExpires: expires + DAY,
    });
    assert.equal(
      friendsMod.receiveRotate(store, { self: selfOf(A), message: rot.message, card: rot.card, now: Date.now() }).outcome,
      'pending',
    );

    // Hold SQLite write lock for 700 ms in worker process so rotation expires while confirm waits for lock.
    await locker.request('holdWrite', { id: 'r5-tools-lock', holdMs: 700 });
    const left = expires - Date.now();
    t.diagnostic(`ms left on pending rotation when tools.friends confirm starts: ${left}`);
    assert.ok(left > 0, 'setup: rotation has not expired when confirm is called');

    const out = await tools.friends({ action: 'confirm', code: codeOf(B2) });
    assert.ok(Date.now() >= expires, 'setup: write lock outlasted the pending rotation');
    assert.equal(out.status, 'refused', `expired-under-lock confirm must be refused: ${JSON.stringify(out)}`);
    assert.equal(out.text, `no pending key rotation for ${codeOf(B2)}`);
    assert.equal(friendsMod.getFriend(store, B.id).code, codeOf(B), 'friends.code unchanged');
    assertKeysEqual(friendsMod.friendKeys(store, B.id).pinned, cardKeys(B), 'friends.pinned_keys unchanged');
  });

  // R5: confirmRotation(store, { code, clock }) reads clock() inside the transaction (real holdWrite + deterministic clock check).
  test('R5: confirmRotation reads clock inside the transaction (deterministic isTransaction check + real holdWrite)', T, async (t) => {
    // Part 1: Deterministic check — clock() is called only after BEGIN IMMEDIATE (store.db.isTransaction === true).
    {
      const s = scratch(t, 'r5-det-');
      const store = openStore(path.join(s.dir, 'store.db'), { now: () => T0 });
      s.onCleanup(() => store.close());
      befriendOn(store, A, B, { now: T0 - DAY });

      const rot = buildDecodedRotate({ from: B, to: A, newWho: B2, id: mid(0x52), created: T0, expires: NOW + 100 });
      assert.equal(friendsMod.receiveRotate(store, { self: selfOf(A), message: rot.message, card: rot.card, now: NOW }).outcome, 'pending');

      let sawInTx = null;
      const expiredRes = friendsMod.confirmRotation(store, {
        code: codeOf(B2),
        clock: () => {
          sawInTx = store.db.isTransaction;
          return NOW + 100; // exact expiry boundary
        },
      });
      assert.equal(sawInTx, true, 'clock() must be read inside the SQLite transaction');
      assert.deepEqual(expiredRes, { outcome: 'not-found' });
      assert.equal(friendsMod.getFriend(store, B.id).code, codeOf(B), 'friends.code unchanged');

      // Contrast: 1 ms before expiry inside transaction confirms cleanly.
      const rot2 = buildDecodedRotate({ from: B, to: A, newWho: B2, id: mid(0x53), created: T0 + SECOND, expires: NOW + 100 });
      assert.equal(friendsMod.receiveRotate(store, { self: selfOf(A), message: rot2.message, card: rot2.card, now: NOW }).outcome, 'pending');
      let sawInTx2 = null;
      const okRes = friendsMod.confirmRotation(store, {
        code: codeOf(B2),
        clock: () => {
          sawInTx2 = store.db.isTransaction;
          return NOW + 99;
        },
      });
      assert.equal(sawInTx2, true, 'clock() read inside transaction on confirm');
      assert.equal(okRes.outcome, 'confirmed');
    }

    // Part 2: Real holdWrite worker with confirmRotation(store, { code, clock: Date.now }).
    {
      const s = scratch(t, 'r5-direct-lock-');
      const file = path.join(s.dir, 'store.db');
      const store = openStore(file);
      s.onCleanup(() => store.close());
      const now0 = Date.now();
      befriendOn(store, A, B, { now: now0 - DAY, cardOpts: { now: now0 - DAY } });

      const locker = await s.worker({ file });
      assert.equal(locker.startError, null);

      const expires = Date.now() + 300;
      const rot = buildDecodedRotate({
        from: B,
        to: A,
        newWho: B2,
        id: mid(0x54),
        created: expires - HOUR,
        expires,
        cardCreated: expires - HOUR,
        cardExpires: expires + DAY,
      });
      friendsMod.receiveRotate(store, { self: selfOf(A), message: rot.message, card: rot.card, now: Date.now() });

      await locker.request('holdWrite', { id: 'r5-direct-lock', holdMs: 700 });
      assert.ok(expires - Date.now() > 0, 'setup: unexpired before lock wait');
      const res = friendsMod.confirmRotation(store, { code: codeOf(B2), clock: Date.now });
      assert.ok(Date.now() >= expires, 'setup: expired during lock wait');
      assert.deepEqual(res, { outcome: 'not-found' });
      assert.equal(friendsMod.getFriend(store, B.id).code, codeOf(B));
    }
  });
});

// ============================================================ R6: Honest CLI / rotate() queued vs published vs pending counts

describe('R6: Honest queued / published / pending counts in rotate() and CLI (core/rotate.js, core/cli.js)', { skip: SKIP }, () => {
  async function setupTwoFriends(t) {
    const { w, dir } = await setUpCodex(t);
    const before = identityFromFile(dir);
    const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
    befriendOn(store, before.identity, B, { now: w.T - DAY, cardOpts: { now: w.T - DAY } });
    befriendOn(store, before.identity, C, { now: w.T - DAY, cardOpts: { now: w.T - DAY } });
    store.close();
    return { w, dir, before };
  }

  // Wrap w.google.makePubSub so the first `succeedCount` publishes to 'messages' succeed and later ones fail.
  function partialMessagePublish(w, succeedCount) {
    let msgAttempts = 0;
    return (args) => {
      const real = w.google.makePubSub(args);
      return {
        ...real,
        async publish(topic, messages) {
          if (topic === 'messages') {
            msgAttempts += 1;
            if (msgAttempts > succeedCount) {
              throw new PubSubError('UNAVAILABLE', 'simulated message publish failure', 503);
            }
          }
          return real.publish(topic, messages);
        },
      };
    };
  }

  // R6a: Directory succeeds, ALL 2 message publishes fail -> 2 queued (0 published, 2 pending), never "friends notified".
  test('R6: when directory succeeds and all 2 message publishes fail, rotate() and CLI report 2 queued (0 published, 2 pending)', async (t) => {
    // core/rotate.js
    {
      const { w } = await setupTwoFriends(t);
      w.google.fail('publish', { prefix: 'messages' });
      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, true, JSON.stringify(res.problems));
      assert.equal(res.card, 'published');
      assert.equal(res.friendsQueued, 2);
      assert.equal(res.friendsPublished, 0);
      assert.equal(res.friendsPending, 2);
    }

    // core/cli.js
    {
      const { w } = await setupTwoFriends(t);
      w.google.fail('publish', { prefix: 'messages' });
      const cli = await runCli(w, ['rotate', '--harness', 'codex']);
      assert.equal(cli.code, 0, cli.err);
      assert.ok(cli.outLines.includes('rotate notices: 2 queued (0 published, 2 pending)'), cli.out);
      assert.ok(!cli.out.includes('friends notified'), `must not print friends notified:\n${cli.out}`);
    }
  });

  // R6b: Directory succeeds, 1 of 2 message publishes succeeds -> 2 queued (1 published, 1 pending).
  test('R6: when directory succeeds and 1 of 2 message publishes succeeds, rotate() and CLI report 2 queued (1 published, 1 pending)', async (t) => {
    // core/rotate.js
    {
      const { w } = await setupTwoFriends(t);
      const res = await rotate({ harness: 'codex', ...w.deps({ makePubSub: partialMessagePublish(w, 1) }) });
      assert.equal(res.ok, true, JSON.stringify(res.problems));
      assert.equal(res.card, 'published');
      assert.equal(res.friendsQueued, 2);
      assert.equal(res.friendsPublished, 1);
      assert.equal(res.friendsPending, 1);
    }

    // core/cli.js
    {
      const { w } = await setupTwoFriends(t);
      const cli = await runCli(w, ['rotate', '--harness', 'codex'], { makePubSub: partialMessagePublish(w, 1) });
      assert.equal(cli.code, 0, cli.err);
      assert.ok(cli.outLines.includes('rotate notices: 2 queued (1 published, 1 pending)'), cli.out);
      assert.ok(!cli.out.includes('friends notified'), `must not print friends notified:\n${cli.out}`);
    }
  });

  // R6c: Directory succeeds, all 2 message publishes succeed -> 2 queued (2 published, 0 pending).
  test('R6: when directory and all 2 message publishes succeed, rotate() and CLI report 2 queued (2 published, 0 pending)', async (t) => {
    // core/rotate.js
    {
      const { w } = await setupTwoFriends(t);
      const res = await rotate({ harness: 'codex', ...w.deps() });
      assert.equal(res.ok, true, JSON.stringify(res.problems));
      assert.equal(res.card, 'published');
      assert.equal(res.friendsQueued, 2);
      assert.equal(res.friendsPublished, 2);
      assert.equal(res.friendsPending, 0);
    }

    // core/cli.js
    {
      const { w } = await setupTwoFriends(t);
      const cli = await runCli(w, ['rotate', '--harness', 'codex']);
      assert.equal(cli.code, 0, cli.err);
      assert.ok(cli.outLines.includes('rotate notices: 2 queued (2 published, 0 pending)'), cli.out);
      assert.ok(!cli.out.includes('friends notified'), `must not print friends notified:\n${cli.out}`);
    }
  });
});
