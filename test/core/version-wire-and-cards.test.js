// Wire compatibility (both directions), store schema upgrades, grammar enforcement
// across tool-server and build, startup-only version capture across lease
// re-acquisition, card refresh and single directory re-seek, and the display-only
// invariant.
// Spec: secure-messages "Only the receiver can read a message";
//   identity-and-friends "A card says what its side takes";
//   message-delivery "Every message shows the Heyfleet version of the other side".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import * as directory from '../../core/directory.js';
import { sealMessage, createPublisher } from '../../core/publisher.js';
import { open } from '../../core/seal.js';
import { openStore } from '../../core/store.js';
import { startMailroom } from '../../core/mailroom.js';
import { packageVersion } from '../../core/tool-server.js';
import { build } from '../../scripts/build.js';
import { setup as runSetup } from '../../core/setup.js';
import { rotate as runRotate } from '../../core/rotate.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { Lease } from '../../core/lease.js';
import { receiveBatch } from '../../core/receive.js';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { readInbox } from '../../core/notices.js';
import * as friends from '../../core/friends.js';
const { idText, setJobs } = friends;
import { friendCode } from '../../core/friend-code.js';
import { enqueue, runOutbox } from '../../core/outbox.js';
import { encodeSigned } from '../../core/wire.js';
import { signBoth } from '../../core/signature.js';
import { scratch, repoRoot } from './helpers/procs.js';
import { SCHEMA_052 } from './helpers/schema-0.5.2.js';
import { v052, v060, SCHEMA_060 } from './helpers/legacy-wire.js';
import { world as setupWorld, SKIP as SETUP_SKIP } from './helpers/setup-fakes.js';
import {
  A, B, B2, C, NOW, SECOND, MINUTE, HOUR, DAY, WEEK,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ADDRESS, REPLY_TO, SUBSCRIPTION,
  certs, hex, mid, req, codeRaw, selfOf, seedsOf,
  makeMessage, notice, setup, fakePubSub, acks, otherConnection,
} from './helpers/messages.js';
import { befriendOn, cardKeys, clearOutbox, peer } from './helpers/peers.js';
import { jobFrom, endFrom, opened, queueJob, messageRow, sentRowOf } from './helpers/ends.js';
import { freshId, readOf } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const ID_A = idText(A.id);
const ID_B = idText(B.id);
const ADDRESS_A = ADDRESS.get(A);
const CODE_A = friendCode({ id: A.id, ...cardKeys(A) });
const PROJECT = 'heyfleet-test';
const KEY_PUBLISHED = 'card-published';
const DIR_SUB = directory.directorySubscription(A.id);
const SEEK_EXPECTED = { op: 'seek', sub: DIR_SUB, time: NOW - directory.DIRECTORY_SEEK_BACK_MS };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
}

function deterministicOutboxTools({ store, lease, handler, identity, address, account, clock, choice = false }) {
  let drains = Promise.resolve();
  let waitCalls = 0;
  const kick = () => {
    drains = drains.then(() => runOutbox(lease, handler));
  };
  const wait = async (requestId) => {
    waitCalls += 1;
    await drains;
    const row = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(requestId);
    if (row?.status === 'done') return { status: 'done', result: JSON.parse(row.result ?? 'null') };
    return { status: 'timeout' };
  };
  const tools = createTools({ store, identity, address, account, clock, kick, wait, choice });
  return { tools, flush: () => drains, get waitCalls() { return waitCalls; } };
}

// Exact 0.6.0 card write statement (sets takes, leaves cards.version untouched/NULL).
function storeCardAs060(store, card) {
  const takes = `${card.messageId} ${card.takes ?? ''}`;
  store.db
    .prepare(
      `INSERT INTO cards (id, created, expires, data, takes) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET created = excluded.created,
         expires = excluded.expires, data = excluded.data, takes = excluded.takes`,
    )
    .run(card.id, card.created, card.expires, card.data, takes);
}

// Exact 0.5.2 card write statement (sets neither takes nor version).
function storeCardAs052(store, card) {
  store.db
    .prepare(
      `INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET created = excluded.created,
         expires = excluded.expires, data = excluded.data`,
    )
    .run(card.id, card.created, card.expires, card.data);
}

const make = (who, opts = {}) =>
  directory.makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT_B, now: NOW, ...opts });
const pulled = (made) => directory.readCard({ data: made.data, attributes: made.attributes });

// ------------------------------------------------------------ grammar in tool-server & build

test('packageVersion enforces the single version grammar and falls back to 0.0.0 on invalid manifests', (t) => {
  const s = scratch(t, 'version-tool-server-');
  for (const [label, ver, expected] of [
    ['release', '0.7.0', '0.7.0'],
    ['prerelease', '0.7.0-test.1', '0.7.0-test.1'],
    ['max-24', '9999.9999.9999-alpha.999', '9999.9999.9999-alpha.999'],
    ['zero', '0.0.0', '0.0.0'],
    ['leading-zero', '01.2.3', '0.0.0'],
    ['word-tag', '1.2.3-verified', '0.0.0'],
    ['build-meta', '1.2.3+build.1', '0.0.0'],
    ['too-long-25', '9999.9999.9999-alpha.9999', '0.0.0'],
    ['zero-prerelease', '1.2.3-test.0', '0.0.0'],
    ['newline', '0.7.0\n', '0.0.0'],
  ]) {
    const root = path.join(s.dir, label);
    writeJson(path.join(root, 'package.json'), { name: 'heyfleet', version: ver });
    const baseUrl = pathToFileURL(path.join(root, 'core', 'tool-server.js')).href;
    assert.equal(packageVersion(baseUrl), expected, label);
  }
});

test('scripts/build.js refuses invalid package.json versions under the single grammar and accepts valid ones', (t) => {
  const s = scratch(t, 'version-build-');
  function makeRoot(name, version) {
    const root = path.join(s.dir, name);
    fs.mkdirSync(path.join(root, 'core'), { recursive: true });
    fs.writeFileSync(path.join(root, 'core', 'placeholder.js'), 'export const ok = true;\n');
    writeJson(path.join(root, 'plugins', 'demo', 'plugin.json'), { name: 'demo', version: '0.6.0' });
    writeJson(path.join(root, 'package.json'), { name: 'heyfleet', version });
    return root;
  }

  for (const valid of ['0.7.0', '0.7.0-test.1', '1.0.0-rc.2', '9999.9999.9999-alpha.999']) {
    const root = makeRoot(`valid-${valid.replace(/[^a-z0-9]/gi, '_')}`, valid);
    assert.doesNotThrow(() => build(root), `build accepts ${valid}`);
    const synced = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'demo', 'plugin.json'), 'utf8'));
    assert.equal(synced.version, valid, `synced ${valid}`);
  }

  for (const invalid of [
    '0.0.0',
    '01.2.3',
    '1.2.3-a..b',
    '1.2.3-verified',
    '1.2.3+build.1',
    '1.2.3-test.0',
    '123456.2.3',
    '9999.9999.9999-alpha.9999',
    '0.7.0\n',
    '0.7.0]',
    '',
  ]) {
    const root = makeRoot(`bad-${Buffer.from(invalid).toString('hex') || 'empty'}`, invalid);
    assert.throws(() => build(root), Error, `build refuses ${JSON.stringify(invalid)}`);
  }
});

// ------------------------------------------------------------ cards & messages on the wire

test('makeCard and readCard carry valid heyfleet attributes, omit invalid/null ones, and never refuse malformed attributes', () => {
  const withVer = make(B, { version: '0.7.0-test.1' });
  assert.equal(withVer.attributes.heyfleet, '0.7.0-test.1');
  assert.equal(withVer.card.version, '0.7.0-test.1');
  assert.equal(pulled(withVer).version, '0.7.0-test.1');

  const max24 = make(B, { version: '9999.9999.9999-alpha.999' });
  assert.equal(max24.attributes.heyfleet, '9999.9999.9999-alpha.999');
  assert.equal(pulled(max24).version, '9999.9999.9999-alpha.999');

  for (const bad of [null, '0.0.0', '01.2.3', '1.2.3-verified', '1.2.3+build.1', '9999.9999.9999-alpha.9999', '0.7.0\n']) {
    const made = make(B, { version: bad });
    assert.equal(Object.hasOwn(made.attributes, 'heyfleet'), false, `makeCard omits invalid ${JSON.stringify(bad)}`);
    assert.equal(made.card.version, null, `card.version is null for ${JSON.stringify(bad)}`);
  }

  // Incoming card with missing or malformed heyfleet is accepted cleanly and yields version: null.
  const { version: _, ...baseFields } = pulled(withVer);
  for (const attr of [undefined, '', '0.0.0', '01.2.3', '1.2.3-verified', '1.2.3+build.1', '9999.9999.9999-alpha.9999', '0.7.0\n', '[0.7.0]']) {
    const attributes = { v: '1', k: 'card', takes: 'long,jobs', ...(attr === undefined ? {} : { heyfleet: attr }) };
    const card = directory.readCard({ data: withVer.data, attributes });
    const { version: readVer, ...same } = card;
    assert.equal(readVer, null, `readCard ignores ${JSON.stringify(attr)}`);
    assert.deepEqual(same, baseFields, `other fields untouched for ${JSON.stringify(attr)}`);
  }
});

test('wire compatibility (new -> old): sealed messages with heyfleet open with AAD computed from only { v, k, to } across all non-card kinds', () => {
  const target = { id: B.id, keys: cardKeys(B) };
  const rotateCard = encodeSigned({
    kind: 'card',
    from: A.id,
    to: Buffer.alloc(16),
    id: mid(0x71),
    created: NOW,
    expires: NOW + DAY,
    account: ACCOUNT_A,
    payload: { address: ADDRESS_A, ...cardKeys(A) },
  });
  const rotateCardSig = signBoth(rotateCard, seedsOf(A));
  const payloads = {
    notice: { fromBot: 'kq', toBot: 'kq-b', toChat: '', replyTo: `${ADDRESS_A}/kq/home`, wake: true, body: 'hello' },
    hello: { request: req(1), senderCode: codeRaw(A), receiverCode: codeRaw(B) },
    accept: { request: req(2), senderCode: codeRaw(A), receiverCode: codeRaw(B) },
    rotate: { card: rotateCard, ed25519: rotateCardSig.ed25519, mldsa: rotateCardSig.mldsa },
    read: { notice: mid(0x88) },
    end: { notice: mid(0x89), outcome: 'done', start: 'press', startAt: NOW - MINUTE, result: 'ok' },
  };

  for (const [kind, payload] of Object.entries(payloads)) {
    const sealed = sealMessage({
      identity: A,
      kind,
      to: target,
      messageId: freshId(),
      created: NOW,
      expires: NOW + HOUR,
      account: ACCOUNT_A,
      payload,
      version: '0.7.0-test.1',
    });
    assert.equal(sealed.attributes.heyfleet, '0.7.0-test.1', `${kind}: carries heyfleet`);
    // Old 0.6.0 / 0.5.2 receiver computes AAD from ONLY { v, k, to } (no heyfleet).
    const aadOnly = { v: sealed.attributes.v, k: sealed.attributes.k, to: sealed.attributes.to };
    assert.doesNotThrow(() => open(B.xwingSeed, aadOnly, sealed.data), `${kind}: opens without heyfleet in AAD`);
    // Changing v, k, or to still breaks AAD.
    assert.throws(() => open(B.xwingSeed, { ...aadOnly, v: '2' }, sealed.data), `${kind}: tampered v fails`);
  }

  // New card with takes + heyfleet is accepted cleanly by an old 0.6.0/0.5.2 reader ignoring heyfleet.
  const newCard = make(A, { version: '0.7.0-test.1', takes: 'long,jobs' });
  assert.equal(newCard.attributes.heyfleet, '0.7.0-test.1');
  assert.equal(Object.hasOwn(newCard.attributes, 'to'), false);
  const oldReadCard = directory.readCard({
    data: newCard.data,
    attributes: { v: newCard.attributes.v, k: newCard.attributes.k, takes: newCard.attributes.takes },
  });
  assert.equal(oldReadCard.id, ID_A);
  assert.equal(oldReadCard.takes, 'long,jobs');

  // Invalid or null version is omitted from attributes.
  for (const bad of [null, '0.0.0', '1.2.3-verified', '9999.9999.9999-alpha.9999']) {
    const sealed = sealMessage({
      identity: A,
      kind: 'notice',
      to: target,
      messageId: freshId(),
      created: NOW,
      expires: NOW + HOUR,
      account: ACCOUNT_A,
      payload: payloads.notice,
      version: bad,
    });
    assert.equal(Object.hasOwn(sealed.attributes, 'heyfleet'), false, `sealMessage omits ${JSON.stringify(bad)}`);
  }
});

test('wire compatibility (old -> new): 0.6.0/0.5.2 cards and messages without heyfleet are accepted normally and recorded as explicit absence', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-old-to-new-' });
  const oldCard = directory.readCard({
    data: make(B, { now: NOW - DAY, version: null, takes: null }).data,
    attributes: { v: '1', k: 'card' },
  });
  assert.equal(oldCard.version, null);
  assert.equal(directory.storeCard(ctx.store, oldCard).outcome, 'stored');
  const cardRow = ctx.store.db.prepare('SELECT version FROM cards WHERE id = ?').get(ID_B);
  assert.equal(cardRow.version, `${oldCard.messageId} `, 'explicit absence recorded on card');

  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  const oldNotice = notice({ n: 10, from: B, created: NOW, expires: NOW + HOUR });
  assert.equal(Object.hasOwn(oldNotice.pulled.attributes, 'heyfleet'), false, 'fixture has no heyfleet');
  const ps = fakePubSub();
  const out = await receiveBatch({
    lease: ctx.lease, pubsub: ps, subscription: SUBSCRIPTION, identity: A, batch: [oldNotice.pulled], now: NOW, certs,
  });
  assert.equal(out.results[0].result, 'stored');
  assert.deepEqual(acks(ps).map((c) => c.ackIds), [[oldNotice.pulled.ackId]]);
  const msgRow = ctx.store.db.prepare('SELECT sender_version FROM messages WHERE message_id = ?').get(oldNotice.idHex);
  assert.equal(msgRow.sender_version, '', 'explicit absence stored as empty string');
});

test('createPublisher attaches its startup-captured heyfleet version to all six non-card kinds (notice, read, end, hello, accept, rotate)', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-pub-kinds-' });
  befriendOn(ctx.store, A, B, { now: NOW - DAY });
  clearOutbox(ctx.store);

  const manifestDir = path.join(ctx.s.dir, 'manifest');
  const manifestFile = path.join(manifestDir, 'package.json');
  const versionBaseUrl = pathToFileURL(path.join(manifestDir, 'core', 'publisher.js')).href;
  writeJson(manifestFile, { name: 'heyfleet', version: '0.7.0-rc.3' });

  const published = [];
  const pubsub = {
    async publish(_topic, messages, opts) {
      opts?.guard?.();
      published.push(...messages);
      return messages.map((_, i) => `m-${published.length}-${i}`);
    },
  };
  const handler = createPublisher({
    lease: ctx.lease,
    identity: A,
    pubsub,
    account: ACCOUNT_A,
    clock: () => NOW,
    versionBaseUrl,
  });

  // Change manifest on disk AFTER createPublisher was called: publisher must keep '0.7.0-rc.3'.
  writeJson(manifestFile, { name: 'heyfleet', version: '0.9.9' });

  // 1. notice
  enqueue(ctx.store, {
    kind: 'notice',
    payload: {
      messageId: hex(freshId()),
      to: hex(B.id),
      fromBot: 'kq',
      toBot: 'kq-b',
      toChat: '',
      replyTo: `${ADDRESS_A}/kq/home`,
      fyi: false,
      wake: true,
      body: 'hi',
      created: NOW,
      expires: NOW + HOUR,
    },
    now: NOW,
  });
  // 2. read
  enqueue(ctx.store, { kind: 'read', payload: { to: hex(B.id), notice: hex(freshId()) }, now: NOW });
  // 3. end
  enqueue(ctx.store, {
    kind: 'end',
    payload: { to: hex(B.id), notice: hex(freshId()), outcome: 'done', start: 'press', startAt: NOW - MINUTE, result: 'done' },
    now: NOW,
  });
  // 4. hello
  enqueue(ctx.store, {
    kind: 'hello',
    payload: { to: hex(B.id), request: hex(req(11)), senderCode: hex(codeRaw(A)), receiverCode: hex(codeRaw(B)) },
    now: NOW,
  });
  // 5. accept
  enqueue(ctx.store, {
    kind: 'accept',
    payload: { to: hex(B.id), request: hex(req(12)), senderCode: hex(codeRaw(A)), receiverCode: hex(codeRaw(B)) },
    now: NOW,
  });
  // 6. rotate
  const rotCard = encodeSigned({
    kind: 'card', from: A.id, to: Buffer.alloc(16), id: freshId(), created: NOW, expires: NOW + DAY, account: ACCOUNT_A,
    payload: { address: ADDRESS_A, ...cardKeys(A) },
  });
  const rotCardSig = signBoth(rotCard, seedsOf(A));
  const rotSigned = encodeSigned({
    kind: 'rotate', from: A.id, to: B.id, id: freshId(), created: NOW, expires: NOW + WEEK, account: ACCOUNT_A,
    payload: { card: rotCard, ed25519: rotCardSig.ed25519, mldsa: rotCardSig.mldsa },
  });
  const rotOuterSig = signBoth(rotSigned, seedsOf(A));
  enqueue(ctx.store, {
    kind: 'rotate',
    payload: {
      to: hex(B.id),
      messageId: hex(freshId()),
      expires: NOW + WEEK,
      signed: rotSigned.toString('base64'),
      ed25519: rotOuterSig.ed25519.toString('base64'),
      mldsa: rotOuterSig.mldsa.toString('base64'),
    },
    now: NOW,
  });

  await runOutbox(ctx.lease, handler);

  const byKind = Object.fromEntries(published.map((m) => [m.attributes.k, m]));
  assert.deepEqual(Object.keys(byKind).sort(), ['accept', 'end', 'hello', 'notice', 'read', 'rotate']);
  for (const [kind, msg] of Object.entries(byKind)) {
    assert.equal(msg.attributes.heyfleet, '0.7.0-rc.3', `${kind} carries startup-captured version`);
    assert.doesNotThrow(
      () => open(B.xwingSeed, { v: msg.attributes.v, k: msg.attributes.k, to: msg.attributes.to }, msg.data),
      `${kind} opens cleanly with v/k/to AAD only`,
    );
  }
});

// ------------------------------------------------------------ store upgrades & backward SQL compatibility

for (const [label, schema, insertCard] of [
  ['0.5.2', SCHEMA_052, storeCardAs052],
  ['0.6.0', SCHEMA_060, storeCardAs060],
]) {
  test(`openStore upgrades a ${label} store with all new nullable columns, preserves existing rows, and remains writable by ${label} SQL`, (t) => {
    const s = scratch(t, `version-upgrade-${label}-`);
    const file = path.join(s.dir, 'store.db');
    const old = new DatabaseSync(file);
    old.exec(schema);
    const cardB = pulled(make(B, { now: NOW - DAY, version: null }));
    insertCard({ db: old }, cardB);
    old.prepare(`INSERT INTO friends (id, code, state) VALUES (?, ?, 'friend')`).run(ID_B, cardB.code);
    old.prepare(`INSERT INTO pending (message_id, kind, from_id, created, expires, data) VALUES (?, 'kept-hello', ?, ?, ?, ?)`)
      .run(hex(mid(1)), ID_B, NOW - HOUR, NOW + DAY, Buffer.from('{}'));
    old.prepare(`INSERT INTO messages (message_id, kind, from_id, to_bot, body, created, expires, wake, state) VALUES (?, 'notice', ?, 'kq', 'hi', ?, ?, 1, 'unread')`)
      .run(hex(mid(2)), ID_B, NOW - MINUTE, NOW + DAY);
    old.prepare(`INSERT INTO sent (message_id, request_id, to_id, tell_bot, state) VALUES (?, 'req-1', ?, 'kq', 'waiting')`)
      .run(hex(mid(3)), ID_B);
    old.close();

    const store = openStore(file);
    s.onCleanup(() => store.close());
    const cols = (table) => new Set(store.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));

    assert.ok(cols('cards').has('version'), 'cards.version');
    assert.ok(cols('pending').has('sender_version'), 'pending.sender_version');
    assert.ok(cols('friends').has('peer_version'), 'friends.peer_version');
    assert.ok(cols('friends').has('peer_version_at'), 'friends.peer_version_at');
    assert.ok(cols('friends').has('peer_version_removed_at'), 'friends.peer_version_removed_at');
    assert.ok(cols('messages').has('sender_version'), 'messages.sender_version');
    assert.ok(cols('sent').has('read_version'), 'sent.read_version');
    assert.ok(cols('sent').has('end_version'), 'sent.end_version');

    // Existing rows preserved with NULL in new columns.
    assert.equal(store.db.prepare('SELECT version FROM cards WHERE id = ?').get(ID_B).version, null);
    assert.equal(store.db.prepare('SELECT peer_version, peer_version_at, peer_version_removed_at FROM friends WHERE id = ?').get(ID_B).peer_version, null);
    assert.equal(store.db.prepare('SELECT sender_version FROM pending WHERE message_id = ?').get(hex(mid(1))).sender_version, null);
    assert.equal(store.db.prepare('SELECT sender_version FROM messages WHERE message_id = ?').get(hex(mid(2))).sender_version, null);
    const sentBefore = store.db.prepare('SELECT read_version, end_version FROM sent WHERE message_id = ?').get(hex(mid(3)));
    assert.deepEqual({ ...sentBefore }, { read_version: null, end_version: null });

    // Older SQL statements without the new columns still write cleanly into the upgraded store.
    assert.doesNotThrow(() => insertCard(store, pulled(make(C, { now: NOW, version: null }))));
    assert.doesNotThrow(() =>
      store.db.prepare(`INSERT INTO messages (message_id, kind, from_id, to_bot, body, created, expires, wake, state) VALUES (?, 'notice', ?, 'kq', 'old', ?, ?, 1, 'unread')`)
        .run(hex(mid(4)), ID_B, NOW, NOW + DAY),
    );
    assert.doesNotThrow(() =>
      store.db.prepare(`INSERT INTO sent (message_id, request_id, to_id, tell_bot, state) VALUES (?, 'req-2', ?, 'kq', 'waiting')`)
        .run(hex(mid(5)), ID_B),
    );
    // Re-opening is idempotent.
    openStore(file).close();
  });
}

// ------------------------------------------------------------ startup-only capture (startCardRefresh & startMailroom)

test('startCardRefresh captures version once at startup from versionBaseUrl and ignores later disk edits', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-refresh-capture-' });
  const manifestDir = path.join(ctx.s.dir, 'manifest');
  const manifestFile = path.join(manifestDir, 'package.json');
  const versionBaseUrl = pathToFileURL(path.join(manifestDir, 'core', 'directory.js')).href;
  writeJson(manifestFile, { name: 'heyfleet', version: '0.7.0' });

  let now = NOW;
  const published = [];
  let firstDone = deferred();
  let secondDone = deferred();
  const pubsub = {
    async publish(_topic, messages, opts) {
      opts?.guard?.();
      published.push(...messages);
      if (published.length === 1) firstDone.resolve();
      if (published.length === 2) secondDone.resolve();
      return [`c-${published.length}`];
    },
  };

  const handle = directory.startCardRefresh({
    lease: ctx.lease,
    pubsub,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    project: PROJECT,
    clock: () => now,
    intervalMs: directory.CARD_REFRESH_MS,
    versionBaseUrl,
  });
  ctx.s.onCleanup(() => handle.stop());

  await firstDone.promise;
  assert.equal(published[0].attributes.heyfleet, '0.7.0');

  // Edit manifest on disk and advance fake clock past refresh interval, then kick.
  writeJson(manifestFile, { name: 'heyfleet', version: '0.8.0' });
  now += directory.CARD_REFRESH_MS + SECOND;
  handle.kick();

  await secondDone.promise;
  await handle.stop();
  assert.equal(published[1].attributes.heyfleet, '0.7.0', 'kept startup-captured version across refresh');
});

test('startMailroom captures version once at startup and passes it through lease loss and re-acquisition despite manifest edit on disk', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-mailroom-lease-', acquire: false });
  befriendOn(ctx.store, A, B, { now: NOW - DAY });
  clearOutbox(ctx.store);

  const manifestDir = path.join(ctx.s.dir, 'manifest');
  const manifestFile = path.join(manifestDir, 'package.json');
  const versionBaseUrl = pathToFileURL(path.join(manifestDir, 'core', 'mailroom.js')).href;
  writeJson(manifestFile, { name: 'heyfleet', version: '0.7.0-beta.1' });

  let now = NOW;
  let leaseNow = NOW;
  const cardPublishes = [];
  const msgPublishes = [];
  const firstCard = deferred();
  const secondCard = deferred();
  const firstNotice = deferred();
  const secondNotice = deferred();
  let pullGate = deferred();
  let enteredStandbyAfterLoss = deferred();
  let becameActiveCount = 0;
  const secondActive = deferred();
  const errors = [];

  // Queue notice 1 before start.
  enqueue(ctx.store, {
    kind: 'notice',
    payload: {
      messageId: hex(freshId()),
      to: hex(B.id),
      fromBot: 'kq',
      toBot: 'kq-b',
      toChat: '',
      replyTo: `${ADDRESS_A}/kq/home`,
      fyi: true,
      wake: false,
      body: 'round 1',
      created: now,
      expires: now + HOUR,
    },
    now,
  });

  const pubsub = {
    async publish(topic, messages, opts) {
      opts?.guard?.();
      if (topic === directory.DIRECTORY_TOPIC) {
        cardPublishes.push(...messages);
        if (cardPublishes.length === 1) firstCard.resolve();
        if (cardPublishes.length === 2) secondCard.resolve();
      } else {
        msgPublishes.push(...messages);
        if (msgPublishes.length === 1) firstNotice.resolve();
        if (msgPublishes.length === 2) secondNotice.resolve();
      }
      return messages.map((_, i) => `pub-${topic}-${i}`);
    },
    async pull(_sub, opts) {
      opts?.guard?.();
      const signal = opts?.signal;
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.code = 'ABORTED';
        throw err;
      }
      await new Promise((resolve) => {
        const onAbort = () => resolve();
        signal?.addEventListener('abort', onAbort, { once: true });
        pullGate.promise.then(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.code = 'ABORTED';
        throw err;
      }
      opts?.guard?.();
      return [];
    },
    async acknowledge(_sub, _ids, opts) {
      opts?.guard?.();
    },
    async seek(_sub, _time, opts) {
      opts?.guard?.();
    },
  };

  const room = startMailroom({
    store: otherConnection(ctx.s, ctx.file),
    identity: A,
    project: PROJECT,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    pubsub,
    tokens: {
      async idToken() { throw new Error('unused'); },
      async accessToken() { throw new Error('unused'); },
    },
    inboxSubscription: SUBSCRIPTION,
    directorySubscription: DIR_SUB,
    certs,
    clock: () => now,
    leaseClock: () => leaseNow,
    holder: 'mailroom-test',
    takeoverMs: 600_000,
    renewMs: 600_000,
    acquireEveryMs: 600_000,
    pollMs: 600_000,
    retryMs: 600_000,
    minEmptyGapMs: 600_000,
    versionBaseUrl,
    onState: (st) => {
      if (st === 'active') {
        becameActiveCount += 1;
        if (becameActiveCount === 2) secondActive.resolve();
      }
      if (st === 'standby' && becameActiveCount === 1) {
        enteredStandbyAfterLoss.resolve();
      }
    },
    onError: (e) => errors.push(e),
  });
  ctx.s.onCleanup(() => room.stop());

  await Promise.all([firstCard.promise, firstNotice.promise]);
  assert.equal(cardPublishes[0].attributes.heyfleet, '0.7.0-beta.1', 'gen 1 card');
  assert.equal(msgPublishes[0].attributes.heyfleet, '0.7.0-beta.1', 'gen 1 notice');
  assert.equal(ctx.store.db.prepare('SELECT heartbeat FROM lease WHERE one = 1').get().heartbeat, leaseNow, 'lease uses injected leaseClock');

  // Force lease takeover in SQLite directly using the controlled lease clock (no Date.now),
  // then unblock pull so guard detects lease loss.
  const gen1 = room.lease.generation;
  ctx.store.db.prepare(`UPDATE lease SET holder = 'other', generation = generation + 1, heartbeat = ? WHERE one = 1`).run(leaseNow + 600_000);
  pullGate.resolve();
  await enteredStandbyAfterLoss.promise;

  // Modify manifest on disk while in standby, advance fake clocks, queue notice 2, release other holder, and kick to re-acquire immediately.
  writeJson(manifestFile, { name: 'heyfleet', version: '0.9.9' });
  now += directory.CARD_REFRESH_MS + SECOND;
  leaseNow += 1_000_000;
  enqueue(ctx.store, {
    kind: 'notice',
    payload: {
      messageId: hex(freshId()),
      to: hex(B.id),
      fromBot: 'kq',
      toBot: 'kq-b',
      toChat: '',
      replyTo: `${ADDRESS_A}/kq/home`,
      fyi: true,
      wake: false,
      body: 'round 2',
      created: now,
      expires: now + HOUR,
    },
    now,
  });
  pullGate = deferred();
  ctx.store.db.prepare(`UPDATE lease SET holder = NULL, heartbeat = 0 WHERE one = 1`).run();
  room.kick();

  await Promise.all([secondActive.promise, secondCard.promise, secondNotice.promise]);
  assert.ok(room.lease.generation > gen1, 're-acquired lease under a newer generation');
  await room.stop();

  assert.equal(cardPublishes[1].attributes.heyfleet, '0.7.0-beta.1', 'gen 2 card still carries startup version');
  assert.equal(msgPublishes[1].attributes.heyfleet, '0.7.0-beta.1', 'gen 2 notice still carries startup version');
  assert.deepEqual(errors.map((e) => e.message), []);
});

// ------------------------------------------------------------ card refresh & single directory re-seek

test('refreshCard republishes once when own version changes in card-published state, then stays fresh', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-card-refresh-' });
  const published = [];
  const pubsub = {
    async publish(_topic, messages, opts) {
      opts?.guard?.();
      published.push(...messages);
      return [`m-${published.length}`];
    },
  };
  const refresh = (now, version) =>
    directory.refreshCard({
      lease: ctx.lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, project: PROJECT, now, version,
    });

  // First publish at 0.7.0.
  assert.equal((await refresh(NOW, '0.7.0')).outcome, 'published');
  assert.equal((await refresh(NOW + MINUTE, '0.7.0')).outcome, 'fresh');
  assert.equal(directory.publishedCard(ctx.store).version, '0.7.0');

  // Record from 0.6.0 (has takes: 'long,jobs' but no version): triggers one republish.
  ctx.store.setState(KEY_PUBLISHED, JSON.stringify({ project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A, takes: 'long,jobs' }));
  assert.equal((await refresh(NOW + 2 * MINUTE, '0.7.0')).outcome, 'published');
  assert.equal((await refresh(NOW + 3 * MINUTE, '0.7.0')).outcome, 'fresh');

  // Version bump to 0.7.1: triggers one republish, then stays fresh.
  assert.equal((await refresh(NOW + 4 * MINUTE, '0.7.1')).outcome, 'published');
  assert.equal((await refresh(NOW + 5 * MINUTE, '0.7.1')).outcome, 'fresh');
  assert.equal(directory.publishedCard(ctx.store).version, '0.7.1');
  assert.deepEqual(published.map((m) => m.attributes.heyfleet), ['0.7.0', '0.7.0', '0.7.1']);

  // recordPublishedCard preserves valid version and omits invalid/null.
  directory.recordPublishedCard(ctx.store, { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A, version: '0.7.2-rc.1' });
  assert.equal(directory.publishedCard(ctx.store).version, '0.7.2-rc.1');
  directory.recordPublishedCard(ctx.store, { project: PROJECT, address: ADDRESS_A, account: ACCOUNT_A, code: CODE_A, version: null });
  assert.equal(directory.publishedCard(ctx.store).version, undefined);
});

test('missesWords detects missing or stale cards.version even when cards.takes is current, and clears after re-seeing the card (even without heyfleet)', (t) => {
  const ctx = setup(t, { prefix: 'version-misses-words-' });
  const cardB = pulled(make(B, { now: NOW, version: '0.7.0' }));
  const cardC = pulled(make(C, { now: NOW, version: null }));

  // Stored by 0.6.0: takes is current, version is NULL -> missesWords is true.
  storeCardAs060(ctx.store, cardB);
  assert.equal(directory.missesWords(ctx.store, NOW), true, 'missing cards.version triggers seek');

  // Re-seen with version -> backfills cards.version and clears missesWords.
  assert.deepEqual(directory.storeCard(ctx.store, cardB), { outcome: 'duplicate' });
  assert.equal(directory.missesWords(ctx.store, NOW), false, 'version learned');
  assert.equal(ctx.store.db.prepare('SELECT version FROM cards WHERE id = ?').get(ID_B).version, `${cardB.messageId} 0.7.0`);

  // Overwritten by 0.6.0 with a newer card: cards.version still has the OLD messageId -> missesWords is true.
  const newerB = pulled(make(B, { now: NOW + MINUTE, version: '0.7.1' }));
  storeCardAs060(ctx.store, newerB);
  assert.equal(directory.missesWords(ctx.store, NOW + MINUTE), true, 'stale messageId in cards.version triggers seek');

  // Stored by 0.6.0 without heyfleet, then re-seen without heyfleet -> records explicit absence and clears missesWords.
  storeCardAs060(ctx.store, cardC);
  assert.deepEqual(directory.storeCard(ctx.store, newerB), { outcome: 'duplicate' });
  assert.equal(directory.missesWords(ctx.store, NOW + MINUTE), true, 'C still missing cards.version');
  assert.deepEqual(directory.storeCard(ctx.store, cardC), { outcome: 'duplicate' });
  assert.equal(directory.missesWords(ctx.store, NOW + MINUTE), false, 'explicit absence clears missesWords');
  assert.equal(ctx.store.db.prepare('SELECT version FROM cards WHERE id = ?').get(idText(C.id)).version, `${cardC.messageId} `);
});

test('re-seeing the same card with a different heyfleet attribute does not overwrite an already-recorded cards.version', (t) => {
  const ctx = setup(t, { prefix: 'version-card-immutable-' });
  const raw = make(B, { now: NOW, version: '0.7.0' });
  const asVersion = (heyfleet) =>
    directory.readCard({
      data: raw.data,
      attributes: { v: '1', k: 'card', takes: 'long,jobs', ...(heyfleet === null ? {} : { heyfleet }) },
    });

  // Stored with 0.7.0 -> re-seen with 0.8.0 or absent -> stays 0.7.0.
  assert.equal(directory.storeCard(ctx.store, asVersion('0.7.0')).outcome, 'stored');
  assert.deepEqual(directory.storeCard(ctx.store, asVersion('0.8.0')), { outcome: 'duplicate' });
  assert.deepEqual(directory.storeCard(ctx.store, asVersion(null)), { outcome: 'duplicate' });
  assert.equal(ctx.store.db.prepare('SELECT version FROM cards WHERE id = ?').get(ID_B).version, `${raw.card.messageId} 0.7.0`);

  // Stored with explicit absence -> re-seen with 0.8.0 -> stays explicit absence.
  const raw2 = make(B, { now: NOW + MINUTE, version: null });
  const asVersion2 = (heyfleet) =>
    directory.readCard({
      data: raw2.data,
      attributes: { v: '1', k: 'card', takes: 'long,jobs', ...(heyfleet === null ? {} : { heyfleet }) },
    });
  assert.equal(directory.storeCard(ctx.store, asVersion2(null)).outcome, 'stored');
  assert.deepEqual(directory.storeCard(ctx.store, asVersion2('0.8.0')), { outcome: 'duplicate' });
  assert.equal(ctx.store.db.prepare('SELECT version FROM cards WHERE id = ?').get(ID_B).version, `${raw2.card.messageId} `);
});

test('mailroom seeks the directory back once when 0.6.0 stored a current card without cards.version, and does not seek on the next start', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-mailroom-seek-', acquire: false });
  const cardMsg = make(B, { now: NOW - DAY, version: '0.7.0' });
  storeCardAs060(ctx.store, pulled(cardMsg));
  assert.equal(directory.missesWords(ctx.store, NOW), true, 'set-up: missing cards.version');

  async function runOnce(deliverCardOnSeek) {
    const calls = [];
    const errors = [];
    const dirDone = deferred();
    let dirQueue = [];
    let dirEmpty = 0;
    const inboxGate = deferred();

    const pubsub = {
      async publish() { return ['c-1']; },
      async seek(sub, time, opts) {
        opts?.guard?.();
        calls.push({ op: 'seek', sub, time });
        if (deliverCardOnSeek && sub === DIR_SUB) {
          dirQueue.push({ ackId: 'dir-ack-1', messageId: 'dir-m-1', data: cardMsg.data, attributes: cardMsg.attributes });
        }
      },
      async pull(sub, opts) {
        opts?.guard?.();
        if (sub === DIR_SUB) {
          if (dirQueue.length > 0) return dirQueue.splice(0, 50);
          dirEmpty += 1;
          if (dirEmpty >= 2) {
            dirDone.resolve();
            await new Promise((resolve) => opts?.signal?.addEventListener('abort', resolve, { once: true }));
            const err = new Error('aborted');
            err.code = 'ABORTED';
            throw err;
          }
          return [];
        }
        await new Promise((resolve) => {
          opts?.signal?.addEventListener('abort', resolve, { once: true });
          inboxGate.promise.then(resolve);
        });
        const err = new Error('aborted');
        err.code = 'ABORTED';
        throw err;
      },
      async acknowledge(sub, ids, opts) {
        opts?.guard?.();
        calls.push({ op: 'acknowledge', sub, ids });
      },
    };

    const room = startMailroom({
      store: otherConnection(ctx.s, ctx.file),
      identity: A,
      project: PROJECT,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      pubsub,
      tokens: {
        async idToken() { throw new Error('unused'); },
        async accessToken() { throw new Error('unused'); },
      },
      inboxSubscription: SUBSCRIPTION,
      directorySubscription: DIR_SUB,
      certs,
      clock: () => NOW,
      holder: 'seek-test',
      takeoverMs: 600_000,
      renewMs: 600_000,
      acquireEveryMs: 600_000,
      pollMs: 600_000,
      retryMs: 600_000,
      minEmptyGapMs: 0,
      version: '0.7.0',
      onError: (e) => errors.push(e),
    });
    await dirDone.promise;
    await room.stop();
    return { calls, errors };
  }

  const first = await runOnce(true);
  assert.deepEqual(first.calls.filter((c) => c.op === 'seek'), [SEEK_EXPECTED], 'seeks directory once');
  assert.deepEqual(first.errors.map((e) => e.message), []);
  assert.equal(directory.missesWords(ctx.store, NOW), false, 'cards.version now recorded');
  assert.equal(ctx.store.db.prepare('SELECT version FROM cards WHERE id = ?').get(ID_B).version, `${cardMsg.card.messageId} 0.7.0`);

  const second = await runOnce(false);
  assert.deepEqual(second.calls.filter((c) => c.op === 'seek'), [], 'second start does not seek again');
  assert.deepEqual(second.errors.map((e) => e.message), []);
});

// ------------------------------------------------------------ display-only invariant

test('display-only invariant: heyfleet 999.999.999 never grants long texts, jobs, native end, or start-at-once; missing/replaced heyfleet never takes them away', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-display-only-' });
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  befriendOn(ctx.store, A, C, { card: false, now: NOW - DAY });
  assert.equal(setChat(ctx.store, { chat: 'chat-kq', bot: 'kq', now: NOW - DAY }).status, 'set');

  // B has NO takes, but advertises implausibly high heyfleet 999.999.999.
  directory.storeCard(ctx.store, pulled(make(B, { now: NOW - HOUR, takes: null, version: '999.999.999' })));
  // C has takes: 'long,jobs', with no heyfleet attribute at all.
  directory.storeCard(ctx.store, pulled(make(C, { now: NOW - HOUR, takes: 'long,jobs', version: null })));

  assert.equal(directory.takesLong(ctx.store, ID_B), false, 'high version does not grant long');
  assert.equal(directory.takesJobs(ctx.store, ID_B), false, 'high version does not grant jobs');
  assert.equal(directory.takesLong(ctx.store, idText(C.id)), true, 'absent version does not revoke long');
  assert.equal(directory.takesJobs(ctx.store, idText(C.id)), true, 'absent version does not revoke jobs');
  assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'known', version: '999.999.999' }, 'high version was actually stored');
  assert.deepEqual(friends.peerVersion(ctx.store, idText(C.id)), { state: 'unknown', version: null }, 'absent version was recorded as unknown');

  const sentToGoogle = [];
  const pubsub = {
    async publish(_topic, messages, opts) {
      opts?.guard?.();
      sentToGoogle.push(...messages);
      return [`m-${sentToGoogle.length}`];
    },
  };
  const handler = createPublisher({ lease: ctx.lease, identity: A, pubsub, account: ACCOUNT_A, clock: () => NOW, version: '0.7.0' });
  const driver = deterministicOutboxTools({
    store: ctx.store,
    lease: ctx.lease,
    handler,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    clock: () => NOW,
  });
  const { tools } = driver;

  // 1. 501-char limit follows takes, not heyfleet.
  const longToB = await tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'x'.repeat(501) }, { chat: 'chat-kq' });
  assert.equal(longToB.status, 'not-sent', '501 chars to B refused despite heyfleet 999.999.999');

  const longToC = await tools.send({ to: `${ADDRESS.get(C)}/kq-c`, body: 'x'.repeat(501) }, { chat: 'chat-kq' });
  assert.equal(longToC.status, 'published', '501 chars to C allowed despite missing heyfleet');

  // 2. Job downgrade follows takes, not heyfleet.
  const jobToB = await tools.send({ to: `${ADDRESS.get(B)}/kq-b`, body: 'do work', job: true }, { chat: 'chat-kq' });
  assert.equal(jobToB.status, 'published');
  const wireToB = opened(sentToGoogle.at(-1), B);
  assert.equal(Boolean(wireToB.message.payload.job), false, 'job to B downgraded to plain message despite heyfleet 999.999.999');

  const jobToC = await tools.send({ to: `${ADDRESS.get(C)}/kq-c`, body: 'do work', job: true }, { chat: 'chat-kq' });
  assert.equal(jobToC.status, 'published');
  const wireToC = opened(sentToGoogle.at(-1), C);
  assert.equal(wireToC.message.payload.job, true, 'job to C stays a job despite missing heyfleet');

  // 3. Start decision follows friends.jobs, never heyfleet.
  // B's jobs setting is default 'ask'; C's jobs setting is 'at-once'.
  assert.equal(setJobs(ctx.store, { id: hex(C.id), start: 'at-once', now: NOW - MINUTE }).outcome, 'changed');
  const jobFromB = jobFrom({ from: B, to: A, created: NOW - SECOND, body: 'run checks' });
  jobFromB.pulled.attributes.heyfleet = '999.999.999';
  const jobFromC = jobFrom({ from: C, to: A, created: NOW, replyTo: `${ADDRESS.get(C)}/kq-c/home`, body: 'run checks' });
  assert.equal(Object.hasOwn(jobFromC.pulled.attributes, 'heyfleet'), false);

  await receiveBatch({
    lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
    batch: [jobFromB.pulled, jobFromC.pulled], now: NOW, certs,
  });

  const readB = readInbox(ctx.store, { chat: 'chat-kq', now: NOW });
  assert.equal(readB.notice.messageId, jobFromB.idHex);
  assert.equal(readB.notice.start, null, 'job from B still waits for user despite heyfleet 999.999.999');

  const readC = readInbox(ctx.store, { chat: 'chat-kq', now: NOW });
  assert.equal(readC.notice.messageId, jobFromC.idHex);
  assert.equal(readC.notice.start, 'at-once', 'job from C starts at once despite missing heyfleet');

  // 4. Ending each job follows takes (fallback fyi notice for B, native end for C).
  clearOutbox(ctx.store);
  const endB = await tools.send({ ends: jobFromB.idHex, outcome: 'refused', body: 'no' }, { chat: 'chat-kq' });
  assert.equal(endB.status, 'published');
  assert.equal(sentToGoogle.at(-1).attributes.k, 'notice', 'B gets fallback fyi notice despite heyfleet 999.999.999');

  const endC = await tools.send({ ends: jobFromC.idHex, outcome: 'done', body: 'ok' }, { chat: 'chat-kq' });
  assert.equal(endC.status, 'ended');
  await driver.flush();
  assert.equal(sentToGoogle.at(-1).attributes.k, 'end', 'C gets native end despite missing heyfleet');
  assert.ok(driver.waitCalls >= 4, 'all sends completed through injected deterministic wait');
});

// ------------------------------------------------------------ CLI startup capture (setup & rotate)

test('setup() captures version synchronously at entry (valid or null) and ignores in-flight manifest edits', { ...T, skip: SETUP_SKIP }, async (t) => {
  // Case A: valid 0.7.1 at entry, overwritten to 0.8.2 before first await finishes.
  {
    const w = setupWorld(t);
    const manifestDir = path.join(w.home, 'manifest-a');
    const manifestFile = path.join(manifestDir, 'package.json');
    const versionBaseUrl = pathToFileURL(path.join(manifestDir, 'core', 'setup.js')).href;
    writeJson(manifestFile, { name: 'heyfleet', version: '0.7.1' });

    const pending = runSetup({ harness: 'codex', ...w.deps(), now: () => NOW, versionBaseUrl });
    writeJson(manifestFile, { name: 'heyfleet', version: '0.8.2' });
    const res = await pending;
    assert.equal(res.ok, true, JSON.stringify(res.problems));
    const cardPub = w.google.published.find((p) => p.topic === directory.DIRECTORY_TOPIC);
    assert.ok(cardPub, 'card was published');
    assert.equal(cardPub.messages[0].attributes.heyfleet, '0.7.1', 'kept startup-captured 0.7.1');
  }

  // Case B: invalid/unreadable manifest at entry (captures null), overwritten to 0.8.2 in flight.
  {
    const w = setupWorld(t);
    const manifestDir = path.join(w.home, 'manifest-b');
    const manifestFile = path.join(manifestDir, 'package.json');
    const versionBaseUrl = pathToFileURL(path.join(manifestDir, 'core', 'setup.js')).href;
    writeJson(manifestFile, { name: 'heyfleet', version: '1.2.3-verified' });

    const pending = runSetup({ harness: 'codex', ...w.deps(), now: () => NOW, versionBaseUrl });
    writeJson(manifestFile, { name: 'heyfleet', version: '0.8.2' });
    const res = await pending;
    assert.equal(res.ok, true, JSON.stringify(res.problems));
    const cardPub = w.google.published.find((p) => p.topic === directory.DIRECTORY_TOPIC);
    assert.ok(cardPub, 'card was published');
    assert.equal(Object.hasOwn(cardPub.messages[0].attributes, 'heyfleet'), false, 'null capture omits heyfleet despite later valid manifest');
  }
});

test('rotate() captures version synchronously at entry (valid or null) across card and rotate notices despite in-flight manifest edits', { ...T, skip: SETUP_SKIP }, async (t) => {
  async function runCase(initialVersion, expectedAttr) {
    const w = setupWorld(t);
    const init = await runSetup({ harness: 'codex', ...w.deps(), now: () => NOW, version: '0.6.0' });
    assert.equal(init.ok, true, JSON.stringify(init.problems));
    const dir = w.dir('codex');
    const self = loadOrCreateIdentity(dir);
    const st = openStore(path.join(dir, 'store.db'));
    befriendOn(st, self, B, { now: NOW - MINUTE });
    clearOutbox(st);
    st.close();

    const manifestDir = path.join(w.home, 'rot-manifest');
    const manifestFile = path.join(manifestDir, 'package.json');
    const versionBaseUrl = pathToFileURL(path.join(manifestDir, 'core', 'rotate.js')).href;
    writeJson(manifestFile, { name: 'heyfleet', version: initialVersion });

    const mark = w.google.published.length;
    const tokens = { async accessToken() { return 'tok'; } };
    const pending = runRotate({
      harness: 'codex',
      ...w.deps(),
      tokens,
      now: () => NOW + MINUTE,
      versionBaseUrl,
    });
    writeJson(manifestFile, { name: 'heyfleet', version: '0.8.2' });
    const res = await pending;
    assert.equal(res.ok, true, JSON.stringify(res.problems));
    assert.equal(res.rotated, true);

    const after = w.google.published.slice(mark);
    const cardMsg = after.find((p) => p.topic === directory.DIRECTORY_TOPIC)?.messages[0];
    const rotateMsg = after.find((p) => p.topic === 'messages')?.messages[0];
    assert.ok(cardMsg, 'new card published');
    assert.ok(rotateMsg, 'rotate notice published');
    assert.equal(rotateMsg.attributes.k, 'rotate');
    if (expectedAttr === null) {
      assert.equal(Object.hasOwn(cardMsg.attributes, 'heyfleet'), false, 'card omits heyfleet when null captured');
      assert.equal(Object.hasOwn(rotateMsg.attributes, 'heyfleet'), false, 'rotate notice omits heyfleet when null captured');
    } else {
      assert.equal(cardMsg.attributes.heyfleet, expectedAttr, 'card carries startup-captured version');
      assert.equal(rotateMsg.attributes.heyfleet, expectedAttr, 'rotate notice carries startup-captured version');
    }
  }

  await runCase('0.7.1', '0.7.1');
  await runCase('1.2.3-verified', null);
});

// ------------------------------------------------------------ pinned offline v0.5.2 & v0.6.0 wire compatibility

for (const legacy of [v052, v060]) {
  test(`pinned ${legacy.name} readCard and receiveBatch accept actual new envelopes with heyfleet intact across all supported kinds`, T, async (t) => {
    const s = scratch(t, `version-compat-${legacy.name}-`);
    const file = path.join(s.dir, 'legacy.db');
    const store = legacy.openStore(file, { now: () => NOW });
    s.onCleanup(() => store.close());
    const lease = new legacy.Lease(store, { holder: 'legacy', renewMs: 600_000 });
    s.onCleanup(() => lease.release());
    assert.equal(lease.tryAcquire(), true);

    // 1. Actual new card WITH heyfleet intact accepted by real pinned legacy readCard & storeCard.
    const newCard = make(B, { now: NOW - HOUR, version: '0.7.0-test.1', takes: 'long,jobs' });
    assert.equal(newCard.attributes.heyfleet, '0.7.0-test.1');
    const parsedCard = legacy.readCard({ data: newCard.data, attributes: newCard.attributes });
    assert.equal(parsedCard.id, ID_B);
    assert.equal(legacy.storeCard(store, parsedCard).outcome, 'stored');
    assert.ok(legacy.getCard(store, { id: B.id }, { now: NOW }), `${legacy.name} stored the new card`);

    // 2. Seed 'added' state via real legacy addFriend so accept confirms friendship.
    const added = legacy.addFriend(store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW - MINUTE });
    assert.equal(added.outcome, 'added');

    // Seed a real sent notice on the legacy store for the incoming `read` report to settle.
    const readTargetId = hex(freshId());
    const readTargetPayload = {
      messageId: readTargetId,
      to: hex(B.id),
      fromBot: 'kq',
      toBot: 'kq-b',
      toChat: '',
      replyTo: `${ADDRESS_A}/kq/home`,
      fyi: false,
      wake: true,
      body: 'did you read this',
      created: NOW - MINUTE,
      expires: NOW + DAY,
    };
    const readTargetReq = legacy.enqueue(store, { kind: 'notice', payload: readTargetPayload, now: NOW - MINUTE });
    legacy.listSent(store, { requestId: readTargetReq, payload: readTargetPayload, own: ADDRESS_A });

    // Prepare sender B -> receiver A envelopes via TODAY's sealMessage WITH heyfleet intact (never stripped).
    const toA = { id: A.id, keys: cardKeys(A) };
    const sealNew = (kind, payload, id = freshId(), created = NOW) => {
      const m = sealMessage({
        identity: B, kind, to: toA, messageId: id, created, expires: created + HOUR,
        account: ACCOUNT_B, payload, version: '0.7.0-test.1',
      });
      assert.equal(m.attributes.heyfleet, '0.7.0-test.1', `${kind}: new envelope carries heyfleet`);
      return { idHex: hex(id), pulled: { ackId: `ack-${hex(id)}`, messageId: `ps-${hex(id)}`, data: m.data, attributes: m.attributes } };
    };

    const acceptEnv = sealNew('accept', { request: Buffer.from(added.request, 'hex'), senderCode: codeRaw(B), receiverCode: codeRaw(A) });
    const helloEnv = sealNew('hello', { request: req(1), senderCode: codeRaw(B), receiverCode: codeRaw(A) });
    const noticeEnv = sealNew('notice', { fromBot: 'kq-b', toBot: 'kq', toChat: '', replyTo: REPLY_TO, wake: true, body: 'hello from new' });
    const readEnv = sealNew('read', { notice: Buffer.from(readTargetId, 'hex') });
    const rotCardSigned = encodeSigned({
      kind: 'card', from: B.id, to: Buffer.alloc(16), id: freshId(), created: NOW, expires: NOW + DAY, account: ACCOUNT_B,
      payload: { address: ADDRESS.get(B), ...cardKeys(B2) },
    });
    const rotCardSig = signBoth(rotCardSigned, seedsOf(B2));
    const rotateEnv = sealNew('rotate', { card: rotCardSigned, ed25519: rotCardSig.ed25519, mldsa: rotCardSig.mldsa });

    const batch = [acceptEnv.pulled, helloEnv.pulled, noticeEnv.pulled, readEnv.pulled, rotateEnv.pulled];
    let jobEnv = null;
    let openJobId = null;
    if (legacy === v060) {
      // Seed a REAL queued job (outbox notice with job: true + sent row) via real v0.6.0 enqueue & listSent.
      openJobId = hex(freshId());
      const openJobPayload = {
        messageId: openJobId,
        to: hex(B.id),
        fromBot: 'kq',
        toBot: 'kq-b',
        toChat: '',
        replyTo: `${ADDRESS_A}/kq/home`,
        fyi: false,
        wake: true,
        job: true,
        body: 'run the checks',
        created: NOW - MINUTE,
        expires: NOW + DAY,
      };
      const openJobReq = legacy.enqueue(store, { kind: 'notice', payload: openJobPayload, now: NOW - MINUTE });
      legacy.listSent(store, { requestId: openJobReq, payload: openJobPayload, own: ADDRESS_A });

      jobEnv = sealNew('notice', { fromBot: 'kq-b', toBot: 'kq', toChat: '', replyTo: REPLY_TO, wake: true, job: true, body: 'job from new' });
      const endEnv = sealNew('end', { notice: Buffer.from(openJobId, 'hex'), outcome: 'done', start: 'press', startAt: NOW - SECOND, result: 'all checks passed' });
      batch.push(jobEnv.pulled, endEnv.pulled);
    }

    const ps = fakePubSub();
    const out = await legacy.receiveBatch({ lease, pubsub: ps, subscription: SUBSCRIPTION, identity: A, batch, now: NOW, certs });
    for (const r of out.results) {
      assert.ok(r.result === 'stored' || r.result === 'applied', `${legacy.name} accepted ${r.kind}: ${JSON.stringify(r)}`);
    }
    assert.equal(acks(ps)[0].ackIds.length, batch.length, `${legacy.name} acknowledged all supported kinds`);

    // Assert actual rows committed by the real pinned legacy receiveBatch.
    assert.equal(store.db.prepare('SELECT state FROM friends WHERE id = ?').get(ID_B).state, 'friend');
    assert.equal(store.db.prepare('SELECT kind FROM messages WHERE message_id = ?').get(acceptEnv.idHex)?.kind, 'accept');
    assert.equal(store.db.prepare('SELECT kind FROM messages WHERE message_id = ?').get(helloEnv.idHex)?.kind, 'hello');
    assert.equal(store.db.prepare('SELECT body FROM messages WHERE message_id = ?').get(noticeEnv.idHex)?.body, 'hello from new');
    assert.equal(store.db.prepare('SELECT kind FROM messages WHERE message_id = ?').get(readEnv.idHex)?.kind, 'read');
    assert.equal(store.db.prepare('SELECT state FROM sent WHERE message_id = ?').get(readTargetId)?.state, 'read');
    assert.equal(store.db.prepare('SELECT kind FROM messages WHERE message_id = ?').get(rotateEnv.idHex)?.kind, 'rotate');
    assert.equal(store.db.prepare(`SELECT count(*) AS n FROM pending WHERE kind = 'pending-rotate' AND from_id = ?`).get(ID_B).n, 1);

    if (legacy === v060) {
      assert.equal(store.db.prepare('SELECT wake FROM messages WHERE message_id = ?').get(jobEnv.idHex)?.wake, 2);
      const sentJob = store.db.prepare('SELECT state, ended, result FROM sent WHERE message_id = ?').get(openJobId);
      assert.deepEqual({ ...sentJob }, { state: 'read', ended: 'done', result: 'all checks passed' }, 'v0.6.0 recorded sent.ended and sent.result');
      const endRow = store.db.prepare('SELECT kind, ended, result FROM messages WHERE message_id = ?').get(`end-${openJobId}`);
      assert.deepEqual({ ...endRow }, { kind: 'end', ended: 'done', result: 'all checks passed' }, 'v0.6.0 stored end-<jobId> message');
    }
  });

  test(`new readCard and receiveBatch accept actual envelopes produced by pinned ${legacy.name} makeCard and sealMessage`, T, async (t) => {
    const ctx = setup(t, { prefix: `version-from-${legacy.name}-` });

    // 1. Actual legacy cards for B and C -> new readCard & storeCard record explicit absence.
    const legCardB = legacy.makeCard({ identity: B, address: ADDRESS.get(B), account: ACCOUNT_B, now: NOW - HOUR });
    const legCardC = legacy.makeCard({ identity: C, address: ADDRESS.get(C), account: ACCOUNT_C, now: NOW - HOUR });
    assert.equal(Object.hasOwn(legCardB.attributes, 'heyfleet'), false, `${legacy.name} card has no heyfleet`);
    const parsedB = directory.readCard({ data: legCardB.data, attributes: legCardB.attributes });
    const parsedC = directory.readCard({ data: legCardC.data, attributes: legCardC.attributes });
    assert.equal(parsedB.version, null);
    assert.equal(directory.storeCard(ctx.store, parsedB).outcome, 'stored');
    assert.equal(directory.storeCard(ctx.store, parsedC).outcome, 'stored');
    assert.equal(ctx.store.db.prepare('SELECT version FROM cards WHERE id = ?').get(ID_B).version, `${parsedB.messageId} `);

    const { request } = friends.addFriend(ctx.store, { self: selfOf(A), peer: { id: B.id, code: codeRaw(B) }, now: NOW - MINUTE });
    clearOutbox(ctx.store);

    // Seed a real sent notice on today's store for the legacy `read` report to settle.
    const readTarget = queueJob(ctx.store, { self: A, to: B, created: NOW - MINUTE });
    clearOutbox(ctx.store);

    const toA = { id: A.id, keys: legacy.cardKeys(A) };
    const sealLeg = (from, kind, payload, id = freshId(), created = NOW, account = ACCOUNT_B) => {
      const m = legacy.sealMessage({
        identity: from, kind, to: toA, messageId: id, created, expires: created + HOUR, account, payload,
      });
      assert.equal(Object.hasOwn(m.attributes, 'heyfleet'), false, `${legacy.name} ${kind} has no heyfleet`);
      return { idHex: hex(id), pulled: { ackId: `ack-${hex(id)}`, messageId: `ps-${hex(id)}`, data: m.data, attributes: m.attributes } };
    };

    // Include hello (both pre-friendship kept-hello from C and post-accept hello from B), accept, notice, read, rotate.
    const helloKeptLeg = sealLeg(C, 'hello', { request: req(10), senderCode: codeRaw(C), receiverCode: codeRaw(A) }, freshId(), NOW, ACCOUNT_C);
    const acceptLeg = sealLeg(B, 'accept', { request: Buffer.from(request, 'hex'), senderCode: codeRaw(B), receiverCode: codeRaw(A) });
    const helloFriendLeg = sealLeg(B, 'hello', { request: req(11), senderCode: codeRaw(B), receiverCode: codeRaw(A) });
    const noticeLeg = sealLeg(B, 'notice', { fromBot: 'kq-b', toBot: 'kq', toChat: '', replyTo: REPLY_TO, wake: true, body: `from ${legacy.name}` });
    const readLeg = sealLeg(B, 'read', { notice: Buffer.from(readTarget.messageId, 'hex') });
    const rotCardSigned = legacy.encodeSigned({
      kind: 'card', from: B.id, to: Buffer.alloc(16), id: freshId(), created: NOW, expires: NOW + DAY, account: ACCOUNT_B,
      payload: { address: ADDRESS.get(B), ...legacy.cardKeys(B2) },
    });
    const rotCardSig = legacy.signBoth(rotCardSigned, seedsOf(B2));
    const rotateLeg = sealLeg(B, 'rotate', { card: rotCardSigned, ed25519: rotCardSig.ed25519, mldsa: rotCardSig.mldsa });

    const batch = [helloKeptLeg.pulled, acceptLeg.pulled, helloFriendLeg.pulled, noticeLeg.pulled, readLeg.pulled, rotateLeg.pulled];
    let jobLeg = null;
    let openJob = null;
    if (legacy === v060) {
      openJob = queueJob(ctx.store, { self: A, to: B, created: NOW - SECOND });
      clearOutbox(ctx.store);
      jobLeg = sealLeg(B, 'notice', { fromBot: 'kq-b', toBot: 'kq', toChat: '', replyTo: REPLY_TO, wake: true, job: true, body: 'job from 0.6.0' });
      const endLeg = sealLeg(B, 'end', { notice: Buffer.from(openJob.messageId, 'hex'), outcome: 'done', start: 'press', startAt: NOW - SECOND, result: 'finished on 0.6.0' });
      batch.push(jobLeg.pulled, endLeg.pulled);
    }

    const ps = fakePubSub();
    const out = await receiveBatch({ lease: ctx.lease, pubsub: ps, subscription: SUBSCRIPTION, identity: A, batch, now: NOW, certs });
    for (const r of out.results) {
      assert.ok(r.result === 'stored' || r.result === 'applied', `new receiver accepted ${legacy.name} ${r.kind}: ${JSON.stringify(r)}`);
    }
    assert.equal(ctx.store.db.prepare(`SELECT sender_version FROM pending WHERE message_id = ? AND kind = 'kept-hello'`).get(helloKeptLeg.idHex)?.sender_version, '', `${legacy.name} kept-hello carries explicit absence`);
    assert.equal(messageRow(ctx.store, helloKeptLeg.idHex).sender_version, null);
    assert.equal(messageRow(ctx.store, helloFriendLeg.idHex).sender_version, null);
    assert.equal(messageRow(ctx.store, noticeLeg.idHex).sender_version, '', `${legacy.name} notice recorded as explicit absence`);
    assert.equal(sentRowOf(ctx.store, readTarget.messageId).read_version, '', `${legacy.name} read recorded as explicit absence`);
    if (legacy === v060) {
      assert.equal(messageRow(ctx.store, jobLeg.idHex).sender_version, '', '0.6.0 job recorded as explicit absence');
      assert.equal(messageRow(ctx.store, jobLeg.idHex).wake, 2);
      const sentJob = sentRowOf(ctx.store, openJob.messageId);
      assert.equal(sentJob.ended, 'done');
      assert.equal(sentJob.result, 'finished on 0.6.0');
      assert.equal(sentJob.end_version, '');
      assert.equal(messageRow(ctx.store, `end-${openJob.messageId}`).sender_version, '', '0.6.0 end recorded as explicit absence');
    }
    assert.deepEqual(friends.peerVersion(ctx.store, ID_B), { state: 'unknown', version: null });
  });
}

// ------------------------------------------------------------ explicit job start decisions (display-only)

test('display-only invariant: explicit Start, Do not, Always (on fresh friendships per claim class), and word-based start decisions ignore missing, replaced, malformed, and 999.999.999 heyfleet claims', T, async (t) => {
  const ctx = setup(t, { prefix: 'version-explicit-decisions-' });
  const P_ABSENT = peer(0x61, 'owner/mac-p1/codex');
  const P_REPLACED = peer(0x62, 'owner/mac-p2/codex');
  const P_MALFORMED = peer(0x63, 'owner/mac-p3/codex');
  const P_HIGH = peer(0x64, 'owner/mac-p4/codex');

  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  directory.storeCard(ctx.store, pulled(make(B, { now: NOW - HOUR, takes: 'long,jobs', version: '999.999.999' })));
  for (const [who, cardVer] of [
    [P_ABSENT, null],
    [P_REPLACED, '0.5.0'],
    [P_MALFORMED, null],
    [P_HIGH, '999.999.999'],
  ]) {
    befriendOn(ctx.store, A, who, { card: false, now: NOW - DAY });
    directory.storeCard(ctx.store, pulled(make(who, { now: NOW - HOUR, takes: 'long,jobs', version: cardVer })));
  }
  assert.equal(setChat(ctx.store, { chat: 'chat-kq', bot: 'kq', now: NOW - DAY }).status, 'set');
  clearOutbox(ctx.store);

  const wire = [];
  const pubsub = {
    async publish(_topic, messages, opts) {
      opts?.guard?.();
      wire.push(...messages);
      return [`m-${wire.length}`];
    },
  };
  let now = NOW;
  const handler = createPublisher({ lease: ctx.lease, identity: A, pubsub, account: ACCOUNT_A, clock: () => now, version: '0.7.0' });
  const driver = deterministicOutboxTools({
    store: ctx.store,
    lease: ctx.lease,
    handler,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    clock: () => now,
    choice: true,
  });
  const { tools } = driver;
  try {

  async function receiveAndReadJob(from, heyfleetAttr, body) {
    now += SECOND;
    const job = jobFrom({
      from,
      to: A,
      created: now - 500,
      replyTo: `${ADDRESS.get(from)}/kq-peer/home`,
      body,
    });
    if (heyfleetAttr !== undefined) job.pulled.attributes.heyfleet = heyfleetAttr;
    const [res] = (await receiveBatch({
      lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A,
      batch: [job.pulled], now, certs,
    })).results;
    assert.equal(res.result, 'stored', `job stored (${res.reason})`);
    const read = await tools.inbox({ id: job.idHex }, { chat: 'chat-kq' });
    assert.equal(read.status, 'ok', read.text);
    return job.idHex;
  }

  // 1. Explicit Start button (`choice_press` 'start') across high, malformed, replaced, and missing claims; friend stays 'ask'.
  for (const [label, claim] of [
    ['high', '999.999.999'],
    ['malformed', 'not-a-version'],
    ['replaced', '0.5.0'],
    ['missing', undefined],
  ]) {
    const id = await receiveAndReadJob(B, claim, `start-${label}`);
    assert.equal(messageRow(ctx.store, id).start, null, `${label}: waits before press`);
    const pressed = await tools.choice_press({ id, choice: 'start' });
    assert.equal(pressed.status, 'ok', label);
    assert.equal(pressed.pressed, true, label);
    assert.equal(pressed.choice.state, 'started', label);
    assert.equal(messageRow(ctx.store, id).start, 'press', `${label}: started by press`);
    assert.equal(friends.friendJobs(ctx.store, hex(B.id)).jobs, 'ask', `${label}: friend remains ask`);
  }

  // 2. Explicit Do not button (`choice_press` 'do-not') across high, malformed, replaced, and missing claims; friend stays 'ask'.
  for (const [label, claim] of [
    ['high', '999.999.999'],
    ['malformed', 'not-a-version'],
    ['replaced', '0.5.0'],
    ['missing', undefined],
  ]) {
    const deniedId = await receiveAndReadJob(B, claim, `do-not-${label}`);
    const denied = await tools.choice_press({ id: deniedId, choice: 'do-not' });
    assert.equal(denied.status, 'ok', label);
    assert.equal(denied.pressed, true, label);
    assert.equal(messageRow(ctx.store, deniedId).ended, 'refused', label);
    assert.equal(messageRow(ctx.store, deniedId).result, 'The user said no.', label);
    assert.equal(friends.friendJobs(ctx.store, hex(B.id)).jobs, 'ask', label);
  }

  // 3. Word-based start (`inbox({ start: id })`) across high, malformed, replaced, and missing claims; friend stays 'ask'.
  for (const [label, claim] of [
    ['high', '999.999.999'],
    ['malformed', 'not-a-version'],
    ['replaced', '0.5.0'],
    ['missing', undefined],
  ]) {
    const id = await receiveAndReadJob(B, claim, `word-${label}`);
    const started = await tools.inbox({ start: id }, { chat: 'chat-kq' });
    assert.equal(started.status, 'ok', started.text);
    assert.equal(messageRow(ctx.store, id).start, 'word', `${label}: started by word`);
    assert.equal(friends.friendJobs(ctx.store, hex(B.id)).jobs, 'ask', `${label}: word start does not flip to at-once`);
  }

  // 4. Explicit "From now on always start" (`choice_press` 'always') tested separately on FOUR fresh friendships
  //    (each starting at jobs = 'ask'), one per claim class: absent, replaced, malformed, and 999.999.999.
  for (const [label, who, claim] of [
    ['absent', P_ABSENT, undefined],
    ['replaced', P_REPLACED, '0.5.0'],
    ['malformed', P_MALFORMED, 'not-a-version'],
    ['high', P_HIGH, '999.999.999'],
  ]) {
    assert.equal(friends.friendJobs(ctx.store, hex(who.id)).jobs, 'ask', `${label}: starts at ask`);
    const firstId = await receiveAndReadJob(who, claim, `always-first-${label}`);
    assert.equal(messageRow(ctx.store, firstId).start, null, `${label}: first job waits before press`);

    const pressedAlways = await tools.choice_press({ id: firstId, choice: 'always' });
    assert.equal(pressedAlways.status, 'ok', `${label}: choice_press always ok`);
    assert.equal(pressedAlways.pressed, true, `${label}: choice_press always pressed`);
    assert.equal(pressedAlways.choice.state, 'started', `${label}: choice state is started`);
    assert.equal(messageRow(ctx.store, firstId).start, 'press', `${label}: first job started by press`);
    assert.equal(friends.friendJobs(ctx.store, hex(who.id)).jobs, 'at-once', `${label}: friend switched to at-once`);

    // Subsequent job from that friend starts at once when read via inbox().
    const nextId = await receiveAndReadJob(who, claim, `always-next-${label}`);
    assert.equal(messageRow(ctx.store, nextId).start, 'at-once', `${label}: subsequent job starts at once`);
  }

  // 5. Subsequent version changes on an already-authorized at-once friend (P_ABSENT: '' -> '0.5.0' -> malformed '')
  //    never reset jobs from at-once back to ask.
  const changedToReplaced = await receiveAndReadJob(P_ABSENT, '0.5.0', 'always-changed-replaced');
  assert.deepEqual(friends.peerVersion(ctx.store, idText(P_ABSENT.id)), { state: 'known', version: '0.5.0' }, 'peer version updated to 0.5.0');
  assert.equal(messageRow(ctx.store, changedToReplaced).start, 'at-once', 'replaced claim on authorized friend still starts at once');
  assert.equal(friends.friendJobs(ctx.store, hex(P_ABSENT.id)).jobs, 'at-once', 'replaced claim keeps friend setting at-once');

  const changedToMalformed = await receiveAndReadJob(P_ABSENT, 'not-a-version', 'always-changed-malformed');
  assert.deepEqual(friends.peerVersion(ctx.store, idText(P_ABSENT.id)), { state: 'unknown', version: null }, 'peer version cleared to unknown by malformed claim');
  assert.equal(messageRow(ctx.store, changedToMalformed).start, 'at-once', 'malformed claim on authorized friend still starts at once');
  assert.equal(friends.friendJobs(ctx.store, hex(P_ABSENT.id)).jobs, 'at-once', 'malformed claim keeps friend setting at-once');
  } finally {
    await driver.flush();
  }
});
