// Tests for issue #11: friends (mutual add, kept hellos, accepts, remove).
// Spec: design.md "Friend states" (reading D) and "On each machine" (receive
//   order: the friendship change and the owed accept in one transaction).
// specs/identity-and-friends/spec.md, requirements "Mutual friend add" and
//   "Remove a friend".
// Interface: work/issue-11-friends/interface.md, core/friends.js.
// Both sides are simulated with two (or three) stores. A queued hello or
// accept is carried to the other side by building the decoded message from
// the outbox payload by hand (the publisher of issue 14 is not here).
// Expected values are worked out by hand from the interface and the spec.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { enqueue } from '../../core/outbox.js';
import { encodeBase32 } from '../../core/friend-code.js';
import {
  NOT_FRIENDS,
  idText,
  addFriend,
  removeFriend,
  receiveHello,
  receiveAccept,
  isFriend,
  requireFriend,
  getFriend,
  keptHellos,
} from '../../core/friends.js';
import * as friendsModule from '../../core/friends.js';
import { scratch } from './helpers/procs.js';

// Round 2 export; the literal is a fallback so a missing export fails on an
// assertion (its own test) rather than at import.
const MAX_KEPT = friendsModule.MAX_KEPT_HELLOS ?? 1000;

const HEX32 = /^[0-9a-f]{32}$/;
const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const WEEK = 7 * DAY;

// Three identities with fixed, distinct bytes.
const A = { id: Buffer.alloc(16, 0xa1), code: Buffer.alloc(32, 0xa2) };
const B = { id: Buffer.alloc(16, 0xb1), code: Buffer.alloc(32, 0xb2) };
const C = { id: Buffer.alloc(16, 0xc1), code: Buffer.alloc(32, 0xc2) };
const OTHER_CODE = Buffer.alloc(32, 0xee); // nobody's code

const hex = (b) => Buffer.from(b).toString('hex');
const mid = (n) => Buffer.alloc(16, n); // message ids
const req = (n) => Buffer.alloc(16, 0x50 + n); // hand-made request ids

const NOT_FRIENDS_ERROR = { code: 'AGENT_MSG_NOT_FRIENDS', message: 'not friends yet' };
const FORMAT_ERROR = { code: 'AGENT_MSG_FORMAT' };

function open(s, name) {
  const store = openStore(path.join(s.dir, name), { now: () => T0 });
  s.onCleanup(() => store.close());
  return store;
}

// The outbox as the interface lets a test read it.
function outbox(store) {
  return store.db
    .prepare('SELECT request_id, kind, payload, status, result FROM outbox ORDER BY seq')
    .all()
    .map((r) => ({
      request_id: r.request_id,
      kind: r.kind,
      payload: JSON.parse(r.payload),
      status: r.status,
      result: r.result == null ? null : JSON.parse(r.result),
    }));
}
const ofKind = (store, kind) => outbox(store).filter((r) => r.kind === kind);

// Every row of every table, to show that a call wrote nothing at all.
function snapshot(store) {
  const tables = store.db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((r) => r.name);
  const out = {};
  for (const t of tables) {
    out[t] = store.db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all().map((r) => ({ ...r }));
  }
  return out;
}

// A decoded, verified hello or accept, the shape of wire.js decodeSigned().
function message(kind, sender, receiver, opts) {
  const {
    id,
    request,
    created,
    expires = created + WEEK,
    to = receiver.id,
    senderCode = sender.code,
    receiverCode = receiver.code,
  } = opts;
  return {
    kind,
    from: sender.id,
    to,
    id,
    created,
    expires,
    account: 'msg@example.iam.gserviceaccount.com',
    payload: { request, senderCode, receiverCode },
  };
}
const hello = (sender, receiver, opts) => message('hello', sender, receiver, opts);
const accept = (sender, receiver, opts) => message('accept', sender, receiver, opts);

// Carry a queued outbox row of `sender` to the other side as a decoded message.
function carry(row, sender, { id, created, expires = created + WEEK }) {
  assert.ok(row, 'there is a queued row to carry');
  return {
    kind: row.kind,
    from: sender.id,
    to: Buffer.from(row.payload.to, 'hex'),
    id,
    created,
    expires,
    account: 'msg@example.iam.gserviceaccount.com',
    payload: {
      request: Buffer.from(row.payload.request, 'hex'),
      senderCode: Buffer.from(row.payload.senderCode, 'hex'),
      receiverCode: Buffer.from(row.payload.receiverCode, 'hex'),
    },
  };
}

const plain = (o) => (o == null ? o : { ...o });

// A and B become friends the usual way: A adds, B keeps A's hello, B adds,
// A gets B's accept. Times T0 .. T0+300. Returns both stores and requests.
function makeFriends(s) {
  const storeA = open(s, 'a.db');
  const storeB = open(s, 'b.db');
  const rA = addFriend(storeA, { self: A, peer: B, now: T0 })?.request;
  const helloA = ofKind(storeA, 'hello')[0];
  receiveHello(storeB, { self: B, message: carry(helloA, A, { id: mid(1), created: T0 + 10 }), now: T0 + 100 });
  const rB = addFriend(storeB, { self: B, peer: A, now: T0 + 200 })?.request;
  const acceptB = ofKind(storeB, 'accept')[0];
  receiveAccept(storeA, { self: A, message: carry(acceptB, B, { id: mid(2), created: T0 + 210 }), now: T0 + 300 });
  assert.equal(isFriend(storeA, B.id), true, 'setup: A has B as friend');
  assert.equal(isFriend(storeB, A.id), true, 'setup: B has A as friend');
  return { storeA, storeB, rA, rB };
}

// ---- idText and getFriend shape ----

// interface "Encodings": identity id out as 26 lowercase base32 chars (RFC 4648, no padding).
test('idText gives 26 lowercase base32 characters', () => {
  assert.equal(idText(Buffer.alloc(16, 0)), 'a'.repeat(26));
  // 128 one-bits: 25 groups of 11111 ('7'), then 111 + 00 padding = 28 ('4').
  assert.equal(idText(Buffer.alloc(16, 0xff)), '7'.repeat(25) + '4');
  // 0xf0 then zeros: 11110 = 30 ('6'), then all zero groups ('a').
  const f0 = Buffer.alloc(16, 0);
  f0[0] = 0xf0;
  assert.equal(idText(f0), '6' + 'a'.repeat(25));
  // A Uint8Array works too, and agrees with the tested encodeBase32.
  assert.equal(idText(new Uint8Array(A.id)), encodeBase32(A.id).toLowerCase());
  assert.match(idText(B.id), /^[a-z2-7]{26}$/);
  assert.equal(NOT_FRIENDS, 'AGENT_MSG_NOT_FRIENDS');
});

// interface "Encodings": wrong-length bytes throw AGENT_MSG_FORMAT.
test('idText refuses an id that is not 16 bytes', () => {
  assert.throws(() => idText(Buffer.alloc(15)), FORMAT_ERROR);
  assert.throws(() => idText(Buffer.alloc(17)), FORMAT_ERROR);
});

// interface getFriend: null with no record; else id (26 base32), code (52-char
// friend code), friend, ownerAddedAt, removedAt, outstandingRequest (32 hex).
test('getFriend: null for an unknown peer, the full record after an add', (t) => {
  const s = scratch(t, 'issue11-');
  const store = open(s, 'a.db');
  assert.equal(getFriend(store, B.id), null);
  const r = addFriend(store, { self: A, peer: B, now: T0 });
  assert.match(String(r?.request), HEX32);
  assert.deepEqual(plain(getFriend(store, B.id)), {
    id: encodeBase32(B.id).toLowerCase(),
    code: encodeBase32(B.code),
    friend: false,
    ownerAddedAt: T0,
    removedAt: null,
    outstandingRequest: r?.request,
  });
  assert.equal(encodeBase32(B.code).length, 52);
  // Another peer is still unknown.
  assert.equal(getFriend(store, C.id), null);
  assert.equal(isFriend(store, C.id), false);
});

// ---- 1. Mutual friend add: A adds, then B adds ----

// spec "Mutual friend add", scenario "Either order" and "Hello kept until the
// add"; interface addFriend (outbox hello row) and the accept row shape.
test('A adds then B adds: both end friends, the rows name the right codes and requests', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  const storeB = open(s, 'b.db');

  const addA = addFriend(storeA, { self: A, peer: B, now: T0 });
  assert.equal(addA?.outcome, 'added');
  const rA = addA?.request;
  assert.match(String(rA), HEX32);
  assert.deepEqual(outbox(storeA), [
    {
      request_id: rA,
      kind: 'hello',
      payload: { to: hex(B.id), request: rA, senderCode: hex(A.code), receiverCode: hex(B.code) },
      status: 'pending',
      result: null,
    },
  ]);
  assert.equal(isFriend(storeA, B.id), false);
  assert.throws(() => requireFriend(storeA, B.id), NOT_FRIENDS_ERROR);

  // A's hello reaches B before B's add: kept.
  const helloA = carry(outbox(storeA)[0], A, { id: mid(1), created: T0 + 10 });
  assert.equal(receiveHello(storeB, { self: B, message: helloA, now: T0 + 100 })?.outcome, 'kept');
  assert.equal(isFriend(storeB, A.id), false);
  assert.deepEqual(outbox(storeB), []);

  // B adds A: friend on the kept hello; a hello of its own and an accept of A's request.
  const addB = addFriend(storeB, { self: B, peer: A, now: T0 + 200 });
  assert.equal(addB?.outcome, 'friend');
  const rB = addB?.request;
  assert.match(String(rB), HEX32);
  assert.notEqual(rB, rA);
  assert.equal(isFriend(storeB, A.id), true);
  assert.deepEqual(keptHellos(storeB, A.id), []);
  const bRows = outbox(storeB);
  assert.equal(bRows.length, 2);
  const bHello = bRows.find((r) => r.kind === 'hello');
  const bAccept = bRows.find((r) => r.kind === 'accept');
  assert.deepEqual(bHello, {
    request_id: rB,
    kind: 'hello',
    payload: { to: hex(A.id), request: rB, senderCode: hex(B.code), receiverCode: hex(A.code) },
    status: 'pending',
    result: null,
  });
  assert.deepEqual(bAccept?.payload, { to: hex(A.id), request: rA, senderCode: hex(B.code), receiverCode: hex(A.code) });
  assert.equal(bAccept?.status, 'pending');
  assert.equal(bAccept?.result, null);

  // B's accept reaches A: A becomes friend; no accept for an accept.
  const acc = carry(bAccept, B, { id: mid(2), created: T0 + 210 });
  assert.equal(receiveAccept(storeA, { self: A, message: acc, now: T0 + 300 })?.outcome, 'friend');
  assert.equal(isFriend(storeA, B.id), true);
  assert.equal(ofKind(storeA, 'accept').length, 0);

  // B's hello then reaches A: already friends, and it is answered.
  const helloB = carry(bHello, B, { id: mid(3), created: T0 + 205 });
  assert.equal(receiveHello(storeA, { self: A, message: helloB, now: T0 + 400 })?.outcome, 'already-friends');
  const aAccepts = ofKind(storeA, 'accept');
  assert.equal(aAccepts.length, 1);
  assert.deepEqual(aAccepts[0].payload, { to: hex(B.id), request: rB, senderCode: hex(A.code), receiverCode: hex(B.code) });
  assert.equal(isFriend(storeA, B.id), true);

  assert.equal(requireFriend(storeA, B.id), undefined);
  assert.equal(requireFriend(storeB, A.id), undefined);
  assert.equal(getFriend(storeA, B.id)?.friend, true);
  assert.equal(getFriend(storeB, A.id)?.friend, true);
  // Settled 5: the outstanding request stays set once the pair are friends.
  assert.equal(getFriend(storeA, B.id)?.outstandingRequest, rA);
  assert.equal(getFriend(storeB, A.id)?.outstandingRequest, rB);
});

// spec "Mutual friend add": a hello from the peer is enough once added; a
// later duplicate accept changes nothing ("a duplicate accept changes nothing").
test('A adds then B adds: A becomes friend on B hello alone; the accept after it changes nothing', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  const storeB = open(s, 'b.db');
  const rA = addFriend(storeA, { self: A, peer: B, now: T0 })?.request;
  receiveHello(storeB, { self: B, message: carry(ofKind(storeA, 'hello')[0], A, { id: mid(1), created: T0 + 10 }), now: T0 + 100 });
  assert.equal(addFriend(storeB, { self: B, peer: A, now: T0 + 200 })?.outcome, 'friend');

  const helloB = carry(ofKind(storeB, 'hello')[0], B, { id: mid(3), created: T0 + 205 });
  assert.equal(receiveHello(storeA, { self: A, message: helloB, now: T0 + 300 })?.outcome, 'friend');
  assert.equal(isFriend(storeA, B.id), true);
  assert.equal(ofKind(storeA, 'accept').length, 1);

  const before = snapshot(storeA);
  const acc = carry(ofKind(storeB, 'accept')[0], B, { id: mid(2), created: T0 + 210 });
  assert.equal(acc.payload.request.toString('hex'), rA);
  assert.equal(receiveAccept(storeA, { self: A, message: acc, now: T0 + 400 })?.outcome, 'already-friends');
  assert.deepEqual(snapshot(storeA), before);
});

// ---- 2. Crossed hellos ----

// spec "Mutual friend add", scenario "Crossed hellos": each side becomes
// friends on the other's hello, even one created before its own add; each
// queues an accept; a duplicate accept changes nothing.
test('crossed hellos: both friends, each queues an accept, the late accepts change nothing', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  const storeB = open(s, 'b.db');
  const rA = addFriend(storeA, { self: A, peer: B, now: T0 })?.request;
  const addB = addFriend(storeB, { self: B, peer: A, now: T0 + 100 });
  assert.equal(addB?.outcome, 'added');
  const rB = addB?.request;

  // A's hello was created at T0+5, before B's add at T0+100.
  const helloA = carry(ofKind(storeA, 'hello')[0], A, { id: mid(1), created: T0 + 5 });
  const helloB = carry(ofKind(storeB, 'hello')[0], B, { id: mid(2), created: T0 + 105 });
  assert.equal(receiveHello(storeB, { self: B, message: helloA, now: T0 + 200 })?.outcome, 'friend');
  assert.equal(receiveHello(storeA, { self: A, message: helloB, now: T0 + 210 })?.outcome, 'friend');
  assert.equal(isFriend(storeA, B.id), true);
  assert.equal(isFriend(storeB, A.id), true);

  const bAccepts = ofKind(storeB, 'accept');
  const aAccepts = ofKind(storeA, 'accept');
  assert.equal(bAccepts.length, 1);
  assert.equal(aAccepts.length, 1);
  assert.deepEqual(bAccepts[0].payload, { to: hex(A.id), request: rA, senderCode: hex(B.code), receiverCode: hex(A.code) });
  assert.deepEqual(aAccepts[0].payload, { to: hex(B.id), request: rB, senderCode: hex(A.code), receiverCode: hex(B.code) });

  // The accepts cross back: already friends, nothing written on either side.
  const beforeA = snapshot(storeA);
  const beforeB = snapshot(storeB);
  const accB = carry(bAccepts[0], B, { id: mid(3), created: T0 + 220 });
  const accA = carry(aAccepts[0], A, { id: mid(4), created: T0 + 230 });
  assert.equal(receiveAccept(storeA, { self: A, message: accB, now: T0 + 300 })?.outcome, 'already-friends');
  assert.equal(receiveAccept(storeB, { self: B, message: accA, now: T0 + 310 })?.outcome, 'already-friends');
  assert.deepEqual(snapshot(storeA), beforeA);
  assert.deepEqual(snapshot(storeB), beforeB);
  assert.equal(requireFriend(storeA, B.id), undefined);
  assert.equal(requireFriend(storeB, A.id), undefined);
});

// ---- 3. Hello before the add ----

// spec "Mutual friend add": a hello from a code not yet added is kept as
// pending, never reaches a chat; while not friends, "not friends yet".
// interface round 2: at most one kept hello per peer; the same message id
// again is 'kept' and changes nothing; an older one is 'superseded'.
// Settled 2: getFriend is null for a peer known only by a kept hello.
// (Round 1 expected two kept hellos for one peer here; round 2 changed that.)
test('hello before the add is kept: not friend, nothing queued, listed once; an older one is superseded', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  const h1 = hello(A, B, { id: mid(1), request: req(1), created: T0 + 50, expires: T0 + WEEK });
  assert.equal(receiveHello(storeB, { self: B, message: h1, now: T0 + 100 })?.outcome, 'kept');
  assert.equal(isFriend(storeB, A.id), false);
  assert.throws(() => requireFriend(storeB, A.id), NOT_FRIENDS_ERROR);
  assert.deepEqual(outbox(storeB), []);
  assert.deepEqual(keptHellos(storeB, A.id)?.map(plain), [
    { messageId: hex(mid(1)), request: hex(req(1)), created: T0 + 50, expires: T0 + WEEK },
  ]);

  assert.equal(getFriend(storeB, A.id), null);

  // The same message id again: still one.
  assert.equal(receiveHello(storeB, { self: B, message: h1, now: T0 + 150 })?.outcome, 'kept');
  assert.equal(keptHellos(storeB, A.id)?.length, 1);

  // A second hello, created earlier, arriving later: superseded, not stored.
  const h0 = hello(A, B, { id: mid(2), request: req(2), created: T0 + 20, expires: T0 + WEEK - 1 });
  assert.equal(receiveHello(storeB, { self: B, message: h0, now: T0 + 200 })?.outcome, 'superseded');
  assert.deepEqual(keptHellos(storeB, A.id)?.map(plain), [
    { messageId: hex(mid(1)), request: hex(req(1)), created: T0 + 50, expires: T0 + WEEK },
  ]);
  // Hellos are kept per peer.
  assert.deepEqual(keptHellos(storeB, C.id), []);
  assert.deepEqual(outbox(storeB), []);
});

// interface addFriend: a kept hello counts only if unexpired (expires > now).
test('kept hello: add one ms before it expires makes friends and answers it', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  const h = hello(A, B, { id: mid(1), request: req(1), created: T0, expires: T0 + 1000 });
  assert.equal(receiveHello(storeB, { self: B, message: h, now: T0 + 500 })?.outcome, 'kept');
  const r = addFriend(storeB, { self: B, peer: A, now: T0 + 999 });
  assert.equal(r?.outcome, 'friend');
  assert.equal(isFriend(storeB, A.id), true);
  const accepts = ofKind(storeB, 'accept');
  assert.equal(accepts.length, 1);
  assert.deepEqual(accepts[0].payload, { to: hex(A.id), request: hex(req(1)), senderCode: hex(B.code), receiverCode: hex(A.code) });
  assert.equal(ofKind(storeB, 'hello').length, 1);
  assert.deepEqual(keptHellos(storeB, A.id), []);
});

// interface addFriend: expires == now is expired; the kept hello is dropped anyway.
test('kept hello: add exactly at its expiry does not make friends and drops it', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  const h = hello(A, B, { id: mid(1), request: req(1), created: T0, expires: T0 + 1000 });
  assert.equal(receiveHello(storeB, { self: B, message: h, now: T0 + 500 })?.outcome, 'kept');
  const r = addFriend(storeB, { self: B, peer: A, now: T0 + 1000 });
  assert.equal(r?.outcome, 'added');
  assert.match(String(r?.request), HEX32);
  assert.equal(isFriend(storeB, A.id), false);
  assert.equal(ofKind(storeB, 'accept').length, 0);
  assert.equal(ofKind(storeB, 'hello').length, 1);
  assert.deepEqual(keptHellos(storeB, A.id), []);
});

// interface addFriend: the kept hello's sender code must equal peer.code.
test('kept hello under another sender code: the add does not make friends', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  const bad = hello(A, B, { id: mid(1), request: req(1), created: T0, senderCode: OTHER_CODE });
  assert.equal(receiveHello(storeB, { self: B, message: bad, now: T0 + 10 })?.outcome, 'kept');
  // A good one from C beside it, to show adding one peer leaves the other's kept hellos.
  const fromC = hello(C, B, { id: mid(2), request: req(2), created: T0 });
  assert.equal(receiveHello(storeB, { self: B, message: fromC, now: T0 + 10 })?.outcome, 'kept');

  assert.equal(addFriend(storeB, { self: B, peer: A, now: T0 + 100 })?.outcome, 'added');
  assert.equal(isFriend(storeB, A.id), false);
  assert.equal(ofKind(storeB, 'accept').length, 0);
  assert.deepEqual(keptHellos(storeB, A.id), []);
  assert.equal(keptHellos(storeB, C.id)?.length, 1);

  // Positive beside it: adding C makes friends on C's kept hello.
  assert.equal(addFriend(storeB, { self: B, peer: C, now: T0 + 200 })?.outcome, 'friend');
  assert.equal(isFriend(storeB, C.id), true);
  const accepts = ofKind(storeB, 'accept');
  assert.equal(accepts.length, 1);
  assert.equal(accepts[0].payload.to, hex(C.id));
  assert.equal(accepts[0].payload.request, hex(req(2)));
});

// interface addFriend + rule: a kept hello counts only if created after the
// last removal; a hello created at the removal is 'stale' and never kept.
test('kept hello after a removal: one created at the removal is stale, one after it counts', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  addFriend(storeB, { self: B, peer: A, now: T0 });
  const Tr = T0 + 1000;
  assert.equal(removeFriend(storeB, { peerId: A.id, now: Tr })?.outcome, 'removed');

  const atRemoval = hello(A, B, { id: mid(1), request: req(1), created: Tr });
  assert.equal(receiveHello(storeB, { self: B, message: atRemoval, now: Tr + 10 })?.outcome, 'stale');
  assert.deepEqual(keptHellos(storeB, A.id), []);

  const after = hello(A, B, { id: mid(2), request: req(2), created: Tr + 1 });
  assert.equal(receiveHello(storeB, { self: B, message: after, now: Tr + 20 })?.outcome, 'kept');
  assert.equal(keptHellos(storeB, A.id)?.length, 1);

  assert.equal(addFriend(storeB, { self: B, peer: A, now: Tr + 100 })?.outcome, 'friend');
  assert.equal(isFriend(storeB, A.id), true);
  const accepts = ofKind(storeB, 'accept');
  assert.equal(accepts.length, 1);
  assert.equal(accepts[0].payload.request, hex(req(2)));
});

// ---- 4. Accepts that make no friend ----

// interface receiveAccept 'unknown-request': not the current outstanding request.
test('accept for an unknown request: no friend, nothing written', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  const rA = addFriend(storeA, { self: A, peer: B, now: T0 })?.request;
  const before = snapshot(storeA);
  const acc = accept(B, A, { id: mid(1), request: req(9), created: T0 + 10 });
  assert.equal(receiveAccept(storeA, { self: A, message: acc, now: T0 + 100 })?.outcome, 'unknown-request');
  assert.equal(isFriend(storeA, B.id), false);
  assert.deepEqual(snapshot(storeA), before);

  // Positive beside it: the accept naming the outstanding request.
  const good = accept(B, A, { id: mid(2), request: Buffer.from(String(rA), 'hex'), created: T0 + 10 });
  assert.equal(receiveAccept(storeA, { self: A, message: good, now: T0 + 100 })?.outcome, 'friend');
  assert.equal(isFriend(storeA, B.id), true);
});

// interface addFriend: a new outstanding request replaces any earlier one;
// receiveAccept: an older one is 'unknown-request'.
test('accept for an older request after a second add: no friend; the new one works', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  const first = addFriend(storeA, { self: A, peer: B, now: T0 });
  const second = addFriend(storeA, { self: A, peer: B, now: T0 + 100 });
  assert.equal(first?.outcome, 'added');
  assert.equal(second?.outcome, 'added');
  assert.notEqual(second?.request, first?.request);
  assert.equal(getFriend(storeA, B.id)?.outstandingRequest, second?.request);
  assert.equal(getFriend(storeA, B.id)?.ownerAddedAt, T0 + 100);
  assert.deepEqual(ofKind(storeA, 'hello').map((r) => r.request_id), [first?.request, second?.request]);

  const old = accept(B, A, { id: mid(1), request: Buffer.from(String(first?.request), 'hex'), created: T0 + 150 });
  assert.equal(receiveAccept(storeA, { self: A, message: old, now: T0 + 200 })?.outcome, 'unknown-request');
  assert.equal(isFriend(storeA, B.id), false);

  const cur = accept(B, A, { id: mid(2), request: Buffer.from(String(second?.request), 'hex'), created: T0 + 150 });
  assert.equal(receiveAccept(storeA, { self: A, message: cur, now: T0 + 200 })?.outcome, 'friend');
  assert.equal(isFriend(storeA, B.id), true);
});

// interface receiveAccept 'not-added': the owner has not added the peer; nothing written.
test('accept from a peer not added: not-added, nothing written', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  addFriend(storeA, { self: A, peer: C, now: T0 }); // another peer, so the store is not empty
  const before = snapshot(storeA);
  const acc = accept(B, A, { id: mid(1), request: req(1), created: T0 + 10 });
  assert.equal(receiveAccept(storeA, { self: A, message: acc, now: T0 + 100 })?.outcome, 'not-added');
  assert.equal(isFriend(storeA, B.id), false);
  assert.equal(getFriend(storeA, B.id), null);
  assert.deepEqual(keptHellos(storeA, B.id), []);
  assert.deepEqual(snapshot(storeA), before);
});

// interface receiveAccept/receiveHello 'code-mismatch': sender code is not the added code.
test('accept or hello under a wrong sender code: code-mismatch, nothing written', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  const rA = Buffer.from(String(addFriend(storeA, { self: A, peer: B, now: T0 })?.request), 'hex');
  const before = snapshot(storeA);
  const badAcc = accept(B, A, { id: mid(1), request: rA, created: T0 + 10, senderCode: OTHER_CODE });
  assert.equal(receiveAccept(storeA, { self: A, message: badAcc, now: T0 + 100 })?.outcome, 'code-mismatch');
  const badHello = hello(B, A, { id: mid(2), request: req(2), created: T0 + 10, senderCode: C.code });
  assert.equal(receiveHello(storeA, { self: A, message: badHello, now: T0 + 100 })?.outcome, 'code-mismatch');
  assert.equal(isFriend(storeA, B.id), false);
  assert.deepEqual(snapshot(storeA), before);

  const good = accept(B, A, { id: mid(3), request: rA, created: T0 + 10 });
  assert.equal(receiveAccept(storeA, { self: A, message: good, now: T0 + 100 })?.outcome, 'friend');
  assert.equal(isFriend(storeA, B.id), true);
});

// interface receive*: 'not-for-us' when to is not self.id or receiverCode is not self.code.
test('accept or hello for another receiver id or code: not-for-us, nothing written', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  const rA = Buffer.from(String(addFriend(storeA, { self: A, peer: B, now: T0 })?.request), 'hex');
  const before = snapshot(storeA);
  const cases = [
    ['accept', { to: C.id }],
    ['accept', { receiverCode: C.code }],
    ['hello', { to: C.id }],
    ['hello', { receiverCode: OTHER_CODE }],
  ];
  let n = 1;
  for (const [kind, extra] of cases) {
    const m = message(kind, B, A, { id: mid(n++), request: rA, created: T0 + 10, ...extra });
    const fn = kind === 'hello' ? receiveHello : receiveAccept;
    assert.equal(fn(storeA, { self: A, message: m, now: T0 + 100 })?.outcome, 'not-for-us', `${kind} ${Object.keys(extra)[0]}`);
  }
  assert.equal(isFriend(storeA, B.id), false);
  assert.deepEqual(snapshot(storeA), before);

  // Not-for-us also before 'kept': a hello from an unadded peer to someone else is not kept.
  const stray = hello(C, A, { id: mid(9), request: req(9), created: T0 + 10, to: B.id });
  assert.equal(receiveHello(storeA, { self: A, message: stray, now: T0 + 100 })?.outcome, 'not-for-us');
  assert.deepEqual(keptHellos(storeA, C.id), []);

  const good = accept(B, A, { id: mid(10), request: rA, created: T0 + 10 });
  assert.equal(receiveAccept(storeA, { self: A, message: good, now: T0 + 100 })?.outcome, 'friend');
});

// ---- 5. Remove ----

// spec "Remove a friend"; interface removeFriend 'removed': clears friend,
// owner-added, outstanding request; removedAt = now; pending hello/accept rows
// to that peer cancelled, other rows untouched.
test('remove clears the friendship and cancels pending hellos and accepts to that peer only', (t) => {
  const s = scratch(t, 'issue11-');
  const { storeA } = makeFriends(s);
  // A owes B an accept as well (B's second hello, request req(1)).
  assert.equal(
    receiveHello(storeA, { self: A, message: hello(B, A, { id: mid(20), request: req(1), created: T0 + 400 }), now: T0 + 410 })?.outcome,
    'already-friends',
  );
  // And one more accept (req(2)) that the publisher has already sent.
  receiveHello(storeA, { self: A, message: hello(B, A, { id: mid(21), request: req(2), created: T0 + 420 }), now: T0 + 430 });
  const sentRow = ofKind(storeA, 'accept').find((r) => r.payload.request === hex(req(2)));
  assert.ok(sentRow, 'an accept for req(2) is queued');
  // Stands in for the publisher (issue 14) marking the row done.
  storeA.db.prepare(`UPDATE outbox SET status = 'done', result = ? WHERE request_id = ?`).run('{"published":true}', sentRow.request_id);
  // A hello to C, and a notice to B: neither is a hello or accept to B.
  addFriend(storeA, { self: A, peer: C, now: T0 + 500 });
  const noticeId = enqueue(storeA, { kind: 'notice', payload: { to: hex(B.id), text: 'checked' } });

  const Tr = T0 + 1000;
  assert.equal(removeFriend(storeA, { peerId: B.id, now: Tr })?.outcome, 'removed');
  assert.equal(isFriend(storeA, B.id), false);
  assert.throws(() => requireFriend(storeA, B.id), NOT_FRIENDS_ERROR);
  const rec = plain(getFriend(storeA, B.id));
  assert.equal(rec?.friend, false);
  assert.equal(rec?.ownerAddedAt, null);
  assert.equal(rec?.outstandingRequest, null);
  assert.equal(rec?.removedAt, Tr);
  assert.equal(rec?.id, encodeBase32(B.id).toLowerCase());

  const rows = outbox(storeA);
  const toB = rows.filter((r) => (r.kind === 'hello' || r.kind === 'accept') && r.payload.to === hex(B.id));
  const unsentToB = toB.filter((r) => r.request_id !== sentRow.request_id);
  assert.equal(unsentToB.length, 2, 'the hello to B and the unsent accept to B');
  for (const r of unsentToB) {
    assert.equal(r.status, 'done', `${r.kind} to B is done`);
    assert.deepEqual(r.result, { status: 'cancelled' });
  }
  const sent = rows.find((r) => r.request_id === sentRow.request_id);
  assert.equal(sent.status, 'done');
  assert.deepEqual(sent.result, { published: true });
  const toC = rows.filter((r) => r.payload?.to === hex(C.id));
  assert.equal(toC.length, 1);
  assert.equal(toC[0].status, 'pending');
  assert.equal(toC[0].result, null);
  const notice = rows.find((r) => r.request_id === noticeId);
  assert.equal(notice.status, 'pending');
  assert.equal(notice.result, null);
});

// spec "Remove a friend", scenario "Late acceptance after removal"; interface:
// any hello or accept created at or before the removal is ignored ever after,
// also after a re-add ('stale', checked before 'kept'/'not-added'/'unknown-request').
test('after remove, a hello or accept created at or before the removal is stale, also after a re-add', (t) => {
  const s = scratch(t, 'issue11-');
  const { storeA } = makeFriends(s);
  const Tr = T0 + 1000;
  removeFriend(storeA, { peerId: B.id, now: Tr });
  let before = snapshot(storeA);
  for (const created of [Tr - 500, Tr]) {
    const h = hello(B, A, { id: mid(created === Tr ? 30 : 31), request: req(3), created });
    assert.equal(receiveHello(storeA, { self: A, message: h, now: Tr + 10 })?.outcome, 'stale', `hello created ${created - Tr}`);
    const a = accept(B, A, { id: mid(created === Tr ? 32 : 33), request: req(4), created });
    assert.equal(receiveAccept(storeA, { self: A, message: a, now: Tr + 10 })?.outcome, 'stale', `accept created ${created - Tr}`);
  }
  assert.equal(isFriend(storeA, B.id), false);
  assert.deepEqual(keptHellos(storeA, B.id), []);
  assert.deepEqual(snapshot(storeA), before);

  // Re-add: still stale for anything created at or before Tr, even naming the new request.
  const r2 = addFriend(storeA, { self: A, peer: B, now: Tr + 100 })?.request;
  before = snapshot(storeA);
  const oldHello = hello(B, A, { id: mid(34), request: req(5), created: Tr });
  assert.equal(receiveHello(storeA, { self: A, message: oldHello, now: Tr + 200 })?.outcome, 'stale');
  const oldAcc = accept(B, A, { id: mid(35), request: Buffer.from(String(r2), 'hex'), created: Tr });
  assert.equal(receiveAccept(storeA, { self: A, message: oldAcc, now: Tr + 200 })?.outcome, 'stale');
  assert.equal(isFriend(storeA, B.id), false);
  assert.deepEqual(snapshot(storeA), before);

  // Positive: an accept of the new request created after the removal.
  const newAcc = accept(B, A, { id: mid(36), request: Buffer.from(String(r2), 'hex'), created: Tr + 1 });
  assert.equal(receiveAccept(storeA, { self: A, message: newAcc, now: Tr + 200 })?.outcome, 'friend');
  assert.equal(isFriend(storeA, B.id), true);
});

// interface removeFriend 'unknown': no record of that peer; nothing written.
test('removing an unknown peer gives unknown and writes nothing', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  addFriend(storeA, { self: A, peer: B, now: T0 });
  const before = snapshot(storeA);
  assert.equal(removeFriend(storeA, { peerId: C.id, now: T0 + 100 })?.outcome, 'unknown');
  assert.equal(getFriend(storeA, C.id), null);
  assert.deepEqual(snapshot(storeA), before);
  // Positive beside it: a known peer (added, not yet a friend) is 'removed'.
  assert.equal(removeFriend(storeA, { peerId: B.id, now: T0 + 200 })?.outcome, 'removed');
  assert.equal(getFriend(storeA, B.id)?.removedAt, T0 + 200);
  assert.equal(getFriend(storeA, B.id)?.outstandingRequest, null);
  const hellos = ofKind(storeA, 'hello');
  assert.equal(hellos.length, 1);
  assert.equal(hellos[0].status, 'done');
  assert.deepEqual(hellos[0].result, { status: 'cancelled' });
});

// interface removeFriend: a peer known only by kept hellos is 'removed'; a
// record with removedAt is made; its kept hellos are dropped.
test('removing a peer known only by a kept hello: removed, record made, kept hello dropped', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  receiveHello(storeB, { self: B, message: hello(A, B, { id: mid(1), request: req(1), created: T0 }), now: T0 + 10 });
  assert.equal(keptHellos(storeB, A.id)?.length, 1);
  const Tr = T0 + 100;
  assert.equal(removeFriend(storeB, { peerId: A.id, now: Tr })?.outcome, 'removed');
  const rec = plain(getFriend(storeB, A.id));
  assert.equal(rec?.id, encodeBase32(A.id).toLowerCase());
  assert.equal(rec?.friend, false);
  assert.equal(rec?.ownerAddedAt, null);
  assert.equal(rec?.outstandingRequest, null);
  assert.equal(rec?.removedAt, Tr);
  assert.equal(rec?.code, null, 'settled 3: no code for a record made only by a removal');
  assert.deepEqual(keptHellos(storeB, A.id), []);
  // The add afterwards finds no kept hello to become friends on.
  assert.equal(addFriend(storeB, { self: B, peer: A, now: Tr + 100 })?.outcome, 'added');
  assert.equal(isFriend(storeB, A.id), false);
  assert.equal(ofKind(storeB, 'accept').length, 0);
});

// ---- 6. Re-add after remove ----

// spec "Remove a friend": only a new add by the owner restores it; design
// "a fresh id for each add, cleared on remove".
test('re-add after remove: a new request and hello; a new hello makes friends, the old accept does not', (t) => {
  const s = scratch(t, 'issue11-');
  const { storeA, rA } = makeFriends(s);
  const Tr = T0 + 1000;
  removeFriend(storeA, { peerId: B.id, now: Tr });

  const re = addFriend(storeA, { self: A, peer: B, now: Tr + 100 });
  assert.equal(re?.outcome, 'added');
  const r2 = re?.request;
  assert.match(String(r2), HEX32);
  assert.notEqual(r2, rA);
  const rec = plain(getFriend(storeA, B.id));
  assert.equal(rec?.outstandingRequest, r2);
  assert.equal(rec?.ownerAddedAt, Tr + 100);
  assert.equal(rec?.removedAt, Tr);
  assert.equal(rec?.friend, false);
  const newHello = outbox(storeA).find((r) => r.request_id === r2);
  assert.deepEqual(newHello, {
    request_id: r2,
    kind: 'hello',
    payload: { to: hex(B.id), request: r2, senderCode: hex(A.code), receiverCode: hex(B.code) },
    status: 'pending',
    result: null,
  });

  // An accept of the old request, created after the removal: unknown-request.
  const oldAcc = accept(B, A, { id: mid(40), request: Buffer.from(String(rA), 'hex'), created: Tr + 200 });
  assert.equal(receiveAccept(storeA, { self: A, message: oldAcc, now: Tr + 300 })?.outcome, 'unknown-request');
  assert.equal(isFriend(storeA, B.id), false);

  // A hello created just after the removal: friends again, answered.
  const h = hello(B, A, { id: mid(41), request: req(6), created: Tr + 1 });
  assert.equal(receiveHello(storeA, { self: A, message: h, now: Tr + 400 })?.outcome, 'friend');
  assert.equal(isFriend(storeA, B.id), true);
  const ans = ofKind(storeA, 'accept').filter((r) => r.payload.request === hex(req(6)));
  assert.equal(ans.length, 1);
  assert.equal(ans[0].status, 'pending');
  assert.deepEqual(ans[0].payload, { to: hex(B.id), request: hex(req(6)), senderCode: hex(A.code), receiverCode: hex(B.code) });
});

// ---- 7. One accept per hello request ----

// interface accept row: request_id derived from (peer id, hello request id):
// the same hello answered twice queues one accept; another request its own.
test('one accept per hello request: redelivery and a new message id with the same request add none', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  addFriend(storeB, { self: B, peer: A, now: T0 });
  const h1 = hello(A, B, { id: mid(1), request: req(1), created: T0 + 10 });
  assert.equal(receiveHello(storeB, { self: B, message: h1, now: T0 + 100 })?.outcome, 'friend');
  assert.equal(receiveHello(storeB, { self: B, message: h1, now: T0 + 200 })?.outcome, 'already-friends');
  const sameReq = hello(A, B, { id: mid(2), request: req(1), created: T0 + 20 });
  assert.equal(receiveHello(storeB, { self: B, message: sameReq, now: T0 + 300 })?.outcome, 'already-friends');
  assert.equal(ofKind(storeB, 'accept').length, 1);

  const h2 = hello(A, B, { id: mid(3), request: req(2), created: T0 + 30 });
  assert.equal(receiveHello(storeB, { self: B, message: h2, now: T0 + 400 })?.outcome, 'already-friends');
  const accepts = ofKind(storeB, 'accept');
  assert.equal(accepts.length, 2);
  assert.deepEqual(accepts.map((r) => r.payload.request), [hex(req(1)), hex(req(2))]);
  assert.notEqual(accepts[0].request_id, accepts[1].request_id);
});

// interface: "kept and then also live" queues one accept only.
test('one accept per hello request: a kept hello delivered again after the add adds none', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  const h = hello(A, B, { id: mid(1), request: req(1), created: T0 });
  assert.equal(receiveHello(storeB, { self: B, message: h, now: T0 + 10 })?.outcome, 'kept');
  assert.equal(addFriend(storeB, { self: B, peer: A, now: T0 + 100 })?.outcome, 'friend');
  assert.equal(ofKind(storeB, 'accept').length, 1);
  assert.equal(receiveHello(storeB, { self: B, message: h, now: T0 + 200 })?.outcome, 'already-friends');
  assert.equal(ofKind(storeB, 'accept').length, 1);
});

// interface: the accept's request_id is derived from (peer id, request), so two
// peers whose hellos carry the same request bytes each get their own accept.
test('one accept per hello request is per peer: two peers with the same request bytes get one each', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  addFriend(storeB, { self: B, peer: A, now: T0 });
  addFriend(storeB, { self: B, peer: C, now: T0 });
  assert.equal(receiveHello(storeB, { self: B, message: hello(A, B, { id: mid(1), request: req(1), created: T0 + 1 }), now: T0 + 10 })?.outcome, 'friend');
  assert.equal(receiveHello(storeB, { self: B, message: hello(C, B, { id: mid(2), request: req(1), created: T0 + 1 }), now: T0 + 10 })?.outcome, 'friend');
  const accepts = ofKind(storeB, 'accept');
  assert.equal(accepts.length, 2);
  assert.deepEqual(accepts.map((r) => r.payload.to).sort(), [hex(A.id), hex(C.id)].sort());
  assert.equal(isFriend(storeB, A.id), true);
  assert.equal(isFriend(storeB, C.id), true);
});

// ---- 8. Transactions and refusals ----

// interface "Transactions": inside the caller's transaction a call does not
// commit; the friendship change and the owed accept go together.
test('inside a caller transaction: nothing committed; a rollback undoes friend and accept together', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  const reader = open(s, 'b.db'); // a second connection to the same file
  addFriend(storeB, { self: B, peer: A, now: T0 });
  const rowsAfterAdd = outbox(storeB).length;
  const h = hello(A, B, { id: mid(1), request: req(1), created: T0 + 10 });

  storeB.db.exec('BEGIN IMMEDIATE');
  assert.equal(receiveHello(storeB, { self: B, message: h, now: T0 + 100 })?.outcome, 'friend');
  assert.equal(storeB.db.isTransaction, true, 'the caller transaction is still open');
  assert.equal(isFriend(storeB, A.id), true, 'visible inside the transaction');
  assert.equal(isFriend(reader, A.id), false, 'not committed');
  assert.equal(outbox(reader).length, rowsAfterAdd);
  storeB.db.exec('ROLLBACK');
  assert.equal(isFriend(storeB, A.id), false);
  assert.equal(ofKind(storeB, 'accept').length, 0);

  // The caller commits: both are there for the other connection.
  storeB.db.exec('BEGIN IMMEDIATE');
  assert.equal(receiveHello(storeB, { self: B, message: h, now: T0 + 100 })?.outcome, 'friend');
  storeB.db.exec('COMMIT');
  assert.equal(isFriend(reader, A.id), true);
  assert.equal(ofKind(reader, 'accept').length, 1);
});

// interface "Transactions": addFriend inside a caller transaction is undone by its rollback.
test('addFriend inside a caller transaction is undone by a rollback', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  storeA.db.exec('BEGIN IMMEDIATE');
  assert.equal(addFriend(storeA, { self: A, peer: B, now: T0 })?.outcome, 'added');
  assert.equal(storeA.db.isTransaction, true);
  storeA.db.exec('ROLLBACK');
  assert.equal(getFriend(storeA, B.id), null);
  assert.deepEqual(outbox(storeA), []);
});

// interface "Transactions": called outside a transaction, it commits itself.
test('outside a transaction a call commits its change', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  const reader = open(s, 'b.db');
  assert.equal(addFriend(storeB, { self: B, peer: A, now: T0 })?.outcome, 'added');
  assert.equal(storeB.db.isTransaction, false);
  assert.equal(getFriend(reader, A.id)?.ownerAddedAt, T0);
  assert.equal(ofKind(reader, 'hello').length, 1);
  assert.equal(receiveHello(storeB, { self: B, message: hello(A, B, { id: mid(1), request: req(1), created: T0 }), now: T0 + 10 })?.outcome, 'friend');
  assert.equal(storeB.db.isTransaction, false);
  assert.equal(isFriend(reader, A.id), true);
  assert.equal(ofKind(reader, 'accept').length, 1);
  assert.equal(removeFriend(storeB, { peerId: A.id, now: T0 + 20 })?.outcome, 'removed');
  assert.equal(storeB.db.isTransaction, false);
  assert.equal(getFriend(reader, A.id)?.removedAt, T0 + 20);
});

// interface "Encodings": wrong-length bytes throw AGENT_MSG_FORMAT and change nothing.
test('wrong-length bytes throw AGENT_MSG_FORMAT and change nothing', (t) => {
  const s = scratch(t, 'issue11-');
  const store = open(s, 'a.db');
  addFriend(store, { self: A, peer: C, now: T0 }); // so the store is not empty
  const before = snapshot(store);
  const short = Buffer.alloc(15, 1);
  const long = Buffer.alloc(33, 1);
  const adds = [
    { self: { id: short, code: A.code }, peer: B },
    { self: { id: A.id, code: Buffer.alloc(31, 1) }, peer: B },
    { self: A, peer: { id: Buffer.alloc(17, 1), code: B.code } },
    { self: A, peer: { id: B.id, code: long } },
  ];
  for (const [i, a] of adds.entries()) {
    assert.throws(() => addFriend(store, { ...a, now: T0 + 10 }), FORMAT_ERROR, `addFriend case ${i}`);
  }
  const base = { id: mid(1), request: req(1), created: T0 };
  const msgs = [
    { ...hello(B, A, base), from: short },
    { ...hello(B, A, base), to: short },
    { ...hello(B, A, base), id: short },
    hello(B, A, { ...base, request: short }),
    hello(B, A, { ...base, senderCode: long }),
    hello(B, A, { ...base, receiverCode: Buffer.alloc(31, 1) }),
  ];
  for (const [i, m] of msgs.entries()) {
    assert.throws(() => receiveHello(store, { self: A, message: m, now: T0 + 10 }), FORMAT_ERROR, `receiveHello case ${i}`);
    assert.throws(() => receiveAccept(store, { self: A, message: { ...m, kind: 'accept' }, now: T0 + 10 }), FORMAT_ERROR, `receiveAccept case ${i}`);
  }
  assert.throws(() => removeFriend(store, { peerId: short, now: T0 + 10 }), FORMAT_ERROR);
  assert.throws(() => isFriend(store, short), FORMAT_ERROR);
  assert.throws(() => requireFriend(store, short), FORMAT_ERROR, 'settled 4');
  assert.throws(() => getFriend(store, Buffer.alloc(17)), FORMAT_ERROR);
  assert.throws(() => keptHellos(store, short), FORMAT_ERROR);
  assert.deepEqual(snapshot(store), before);
  // Positive beside it: well-formed bytes are taken.
  assert.equal(receiveHello(store, { self: A, message: hello(B, A, base), now: T0 + 10 })?.outcome, 'kept');
});

// interface receiveHello/receiveAccept: a message of the other kind throws AGENT_MSG_FORMAT.
test('a message of the other kind throws AGENT_MSG_FORMAT and changes nothing', (t) => {
  const s = scratch(t, 'issue11-');
  const store = open(s, 'a.db');
  const rA = Buffer.from(String(addFriend(store, { self: A, peer: B, now: T0 })?.request), 'hex');
  const before = snapshot(store);
  assert.throws(() => receiveHello(store, { self: A, message: accept(B, A, { id: mid(1), request: rA, created: T0 }), now: T0 + 10 }), FORMAT_ERROR);
  assert.throws(() => receiveAccept(store, { self: A, message: hello(B, A, { id: mid(2), request: req(2), created: T0 }), now: T0 + 10 }), FORMAT_ERROR);
  assert.deepEqual(snapshot(store), before);
  assert.equal(isFriend(store, B.id), false);
});

// interface addFriend: a friend under a DIFFERENT code throws AGENT_MSG_FORMAT, changes nothing.
test('addFriend for a friend under a different code throws AGENT_MSG_FORMAT and changes nothing', (t) => {
  const s = scratch(t, 'issue11-');
  const { storeA } = makeFriends(s);
  const before = snapshot(storeA);
  assert.throws(() => addFriend(storeA, { self: A, peer: { id: B.id, code: OTHER_CODE }, now: T0 + 5000 }), FORMAT_ERROR);
  assert.deepEqual(snapshot(storeA), before);
  assert.equal(getFriend(storeA, B.id)?.code, encodeBase32(B.code));
  assert.equal(isFriend(storeA, B.id), true);
});

// interface addFriend 'already-friends': same code; nothing changes, nothing
// queued; request is the current outstanding request id.
test('addFriend on a friend with the same code: already-friends, nothing queued', (t) => {
  const s = scratch(t, 'issue11-');
  const { storeA } = makeFriends(s);
  const outstanding = getFriend(storeA, B.id)?.outstandingRequest;
  const before = snapshot(storeA);
  const r = addFriend(storeA, { self: A, peer: B, now: T0 + 5000 });
  assert.equal(r?.outcome, 'already-friends');
  assert.equal(r?.request, outstanding);
  assert.deepEqual(snapshot(storeA), before);
  assert.equal(getFriend(storeA, B.id)?.ownerAddedAt, T0);
});

// rule: "Once recorded, the friendship stays until removed; it is not recomputed."
test('a friendship is not undone by a later mismatched hello or unknown accept', (t) => {
  const s = scratch(t, 'issue11-');
  const { storeA } = makeFriends(s);
  const before = snapshot(storeA);
  const badHello = hello(B, A, { id: mid(50), request: req(7), created: T0 + 600, senderCode: OTHER_CODE });
  assert.equal(receiveHello(storeA, { self: A, message: badHello, now: T0 + 700 })?.outcome, 'code-mismatch');
  const oddAcc = accept(B, A, { id: mid(51), request: req(8), created: T0 + 600 });
  // unknown-request is checked before already-friends.
  assert.equal(receiveAccept(storeA, { self: A, message: oddAcc, now: T0 + 700 })?.outcome, 'unknown-request');
  assert.deepEqual(snapshot(storeA), before);
  assert.equal(isFriend(storeA, B.id), true);
  assert.equal(requireFriend(storeA, B.id), undefined);
});

// ---- 9. Expiry and the order of checks ----

// interface receive*: 'expired' when message.expires <= now.
test('expired at expires == now; one ms later it counts', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  const storeB = open(s, 'b.db');
  const rA = Buffer.from(String(addFriend(storeA, { self: A, peer: B, now: T0 })?.request), 'hex');
  const before = snapshot(storeA);
  const dead = accept(B, A, { id: mid(1), request: rA, created: T0, expires: T0 + 500 });
  assert.equal(receiveAccept(storeA, { self: A, message: dead, now: T0 + 500 })?.outcome, 'expired');
  assert.equal(isFriend(storeA, B.id), false);
  assert.deepEqual(snapshot(storeA), before);
  const live = accept(B, A, { id: mid(2), request: rA, created: T0, expires: T0 + 501 });
  assert.equal(receiveAccept(storeA, { self: A, message: live, now: T0 + 500 })?.outcome, 'friend');

  const deadHello = hello(A, B, { id: mid(3), request: req(1), created: T0, expires: T0 + 500 });
  assert.equal(receiveHello(storeB, { self: B, message: deadHello, now: T0 + 500 })?.outcome, 'expired');
  assert.deepEqual(keptHellos(storeB, A.id), []);
  const liveHello = hello(A, B, { id: mid(4), request: req(1), created: T0, expires: T0 + 501 });
  assert.equal(receiveHello(storeB, { self: B, message: liveHello, now: T0 + 500 })?.outcome, 'kept');
  assert.equal(keptHellos(storeB, A.id)?.length, 1);
});

// interface: checks in order not-for-us, expired, stale, then the kind's own.
test('the order of checks: not-for-us before expired before stale before the rest', (t) => {
  const s = scratch(t, 'issue11-');
  const storeA = open(s, 'a.db');
  addFriend(storeA, { self: A, peer: C, now: T0 });
  const Tr = T0 + 1000;
  addFriend(storeA, { self: A, peer: B, now: T0 });
  removeFriend(storeA, { peerId: B.id, now: Tr });
  const rC = Buffer.from(String(getFriend(storeA, C.id)?.outstandingRequest), 'hex');
  const now = Tr + 5000;
  const cases = [
    // [fn, message, expected]
    [receiveHello, hello(C, A, { id: mid(1), request: req(1), created: T0, expires: now, to: B.id }), 'not-for-us'],
    [receiveAccept, accept(C, A, { id: mid(2), request: rC, created: T0, expires: now, receiverCode: OTHER_CODE }), 'not-for-us'],
    // expired and stale: expired
    [receiveHello, hello(B, A, { id: mid(3), request: req(3), created: Tr - 1, expires: now }), 'expired'],
    [receiveAccept, accept(B, A, { id: mid(4), request: req(4), created: Tr, expires: now - 1 }), 'expired'],
    // stale and code mismatch / not added: stale
    [receiveHello, hello(B, A, { id: mid(5), request: req(5), created: Tr, senderCode: OTHER_CODE }), 'stale'],
    [receiveAccept, accept(B, A, { id: mid(6), request: req(6), created: Tr - 1, senderCode: OTHER_CODE }), 'stale'],
    // accept: not-added before code-mismatch
    [receiveAccept, accept({ id: Buffer.alloc(16, 0xd1), code: Buffer.alloc(32, 0xd2) }, A, { id: mid(7), request: req(7), created: now - 10, senderCode: OTHER_CODE }), 'not-added'],
    // accept: code-mismatch before unknown-request
    [receiveAccept, accept(C, A, { id: mid(8), request: req(8), created: now - 10, senderCode: OTHER_CODE }), 'code-mismatch'],
    // hello: added peer, wrong code and expired: expired
    [receiveHello, hello(C, A, { id: mid(9), request: req(9), created: T0, expires: now, senderCode: OTHER_CODE }), 'expired'],
  ];
  const before = snapshot(storeA);
  for (const [i, [fn, m, want]] of cases.entries()) {
    assert.equal(fn(storeA, { self: A, message: m, now })?.outcome, want, `case ${i}`);
  }
  assert.deepEqual(snapshot(storeA), before);
  // Positive beside it: the well-formed accept from C makes friends.
  const ok = accept(C, A, { id: mid(10), request: rC, created: now - 10 });
  assert.equal(receiveAccept(storeA, { self: A, message: ok, now })?.outcome, 'friend');
});

// ---- Round 2: kept hellos (review of PR 26) ----
// interface "Round 2", design.md "Friend states" (kept-hello bullet),
// spec "Mutual friend add" (at most one per identity, expired ones deleted,
// expiry at most 7 days after receipt, at most 1,000 in all) and scenario
// "Kept hello expired at the add".

// Kept hellos of all peers, read straight from the table, so that rows that
// keptHellos would not show (expired, or of another peer) are counted too.
const keptCount = (store) =>
  store.db.prepare(`SELECT count(*) AS n FROM pending WHERE kind = 'kept-hello'`).get().n;

// Many distinct peers and message ids, with fixed bytes.
function peerN(i) {
  const id = Buffer.alloc(16, 0x11);
  id.writeUInt32BE(i, 0);
  const code = Buffer.alloc(32, 0x22);
  code.writeUInt32BE(i, 0);
  return { id, code };
}
function msgN(i) {
  const id = Buffer.alloc(16, 0x33);
  id.writeUInt32BE(i, 0);
  return id;
}

// interface round 2: export const MAX_KEPT_HELLOS = 1000.
test('MAX_KEPT_HELLOS is exported as 1000', () => {
  assert.equal(friendsModule.MAX_KEPT_HELLOS, 1000);
});

// interface round 2 (1): at most one kept hello per peer; expired kept hellos
// of every peer are deleted before another is stored.
test('a peer never added, one hello a day for eight days: one kept row left; another peer\'s expired one deleted', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  // C's kept hello expires at T0 + 2 days.
  assert.equal(receiveHello(storeB, { self: B, message: hello(C, B, { id: mid(90), request: req(9), created: T0, expires: T0 + 2 * DAY }), now: T0 + 10 })?.outcome, 'kept');
  assert.equal(keptCount(storeB), 1);
  for (let i = 0; i < 8; i++) {
    const created = T0 + i * DAY + 100;
    const now = created + 1000;
    const h = hello(A, B, { id: mid(i + 1), request: req(i), created, expires: created + WEEK });
    assert.equal(receiveHello(storeB, { self: B, message: h, now })?.outcome, 'kept', `day ${i}`);
    // Until day 2, C's is still there beside A's one; from day 2 on it has expired.
    assert.equal(keptCount(storeB), i < 2 ? 2 : 1, `rows after day ${i}`);
    assert.equal(keptHellos(storeB, A.id)?.length, 1, `A's kept hellos after day ${i}`);
  }
  assert.deepEqual(keptHellos(storeB, A.id)?.map(plain), [
    { messageId: hex(mid(8)), request: hex(req(7)), created: T0 + 7 * DAY + 100, expires: T0 + 7 * DAY + 100 + WEEK },
  ]);
  assert.deepEqual(keptHellos(storeB, C.id), []);
  assert.equal(isFriend(storeB, A.id), false);
  assert.deepEqual(outbox(storeB), []);
});

// interface round 2 (1): "whose stored expiry is <= now are deleted": at the
// expiry exactly, and not one ms before.
test('another peer\'s kept hello is deleted when a hello is stored at its expiry, not one ms before', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  assert.equal(receiveHello(storeB, { self: B, message: hello(C, B, { id: mid(90), request: req(9), created: T0, expires: T0 + 5000 }), now: T0 + 10 })?.outcome, 'kept');
  assert.equal(receiveHello(storeB, { self: B, message: hello(A, B, { id: mid(1), request: req(1), created: T0 + 100 }), now: T0 + 4999 })?.outcome, 'kept');
  assert.equal(keptCount(storeB), 2);
  assert.equal(keptHellos(storeB, C.id)?.length, 1);
  assert.equal(receiveHello(storeB, { self: B, message: hello(A, B, { id: mid(2), request: req(2), created: T0 + 200 }), now: T0 + 5000 })?.outcome, 'kept');
  assert.equal(keptCount(storeB), 1);
  assert.deepEqual(keptHellos(storeB, C.id), []);
  assert.deepEqual(keptHellos(storeB, A.id)?.map((k) => k.messageId), [hex(mid(2))]);
});

// interface round 2 (1): a newer created replaces; older or equal (another id)
// is 'superseded' and the kept one stays; the same id again is 'kept' and
// changes nothing. Then only the latest is answered on the add.
test('kept hello: a newer one replaces it, an older or equal one is superseded, the same id changes nothing', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  const h1 = hello(A, B, { id: mid(1), request: req(1), created: T0 + 100 });
  assert.equal(receiveHello(storeB, { self: B, message: h1, now: T0 + 200 })?.outcome, 'kept');
  const listed = (store) => keptHellos(store, A.id)?.map((k) => k.messageId);

  let before = snapshot(storeB);
  const older = hello(A, B, { id: mid(2), request: req(2), created: T0 + 50 });
  assert.equal(receiveHello(storeB, { self: B, message: older, now: T0 + 300 })?.outcome, 'superseded');
  const equal = hello(A, B, { id: mid(3), request: req(3), created: T0 + 100 });
  assert.equal(receiveHello(storeB, { self: B, message: equal, now: T0 + 300 })?.outcome, 'superseded');
  assert.equal(receiveHello(storeB, { self: B, message: h1, now: T0 + 300 })?.outcome, 'kept');
  assert.deepEqual(snapshot(storeB), before);
  assert.deepEqual(listed(storeB), [hex(mid(1))]);

  const newer = hello(A, B, { id: mid(4), request: req(4), created: T0 + 150 });
  assert.equal(receiveHello(storeB, { self: B, message: newer, now: T0 + 400 })?.outcome, 'kept');
  assert.deepEqual(keptHellos(storeB, A.id)?.map(plain), [
    { messageId: hex(mid(4)), request: hex(req(4)), created: T0 + 150, expires: T0 + 150 + WEEK },
  ]);
  assert.equal(keptCount(storeB), 1);

  // The replaced one, redelivered, is now older than the kept one.
  before = snapshot(storeB);
  assert.equal(receiveHello(storeB, { self: B, message: h1, now: T0 + 500 })?.outcome, 'superseded');
  assert.deepEqual(snapshot(storeB), before);

  // The add answers the kept (latest) hello only.
  assert.equal(addFriend(storeB, { self: B, peer: A, now: T0 + 600 })?.outcome, 'friend');
  const accepts = ofKind(storeB, 'accept');
  assert.deepEqual(accepts.map((r) => r.payload.request), [hex(req(4))]);
});

// interface round 2 (1): at most MAX_KEPT_HELLOS kept hellos in all; over that
// a new peer's hello is 'full' and not stored; a newer hello from a peer
// already kept still replaces; an expired one frees room.
test('kept hellos overflow: a new peer is full; a kept peer still replaces; an expiry frees room', (t) => {
  const s = scratch(t, 'issue11-');
  const storeB = open(s, 'b.db');
  let notKept = 0;
  storeB.db.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < MAX_KEPT; i++) {
    const expires = i === 0 ? T0 + DAY : T0 + WEEK; // peer 0's expires first
    const m = hello(peerN(i), B, { id: msgN(i), request: req(1), created: T0, expires });
    if (receiveHello(storeB, { self: B, message: m, now: T0 + 10 })?.outcome !== 'kept') notKept++;
  }
  storeB.db.exec('COMMIT');
  assert.equal(notKept, 0);
  assert.equal(keptCount(storeB), MAX_KEPT);

  // A new peer: full, nothing stored.
  let before = snapshot(storeB);
  assert.equal(receiveHello(storeB, { self: B, message: hello(A, B, { id: mid(1), request: req(2), created: T0 + 20 }), now: T0 + 20 })?.outcome, 'full');
  assert.deepEqual(snapshot(storeB), before);
  assert.deepEqual(keptHellos(storeB, A.id), []);

  // A peer already kept: a newer hello replaces (no 'full'), the total stays.
  const p5 = peerN(5);
  const newer5 = hello(p5, B, { id: msgN(5000), request: req(3), created: T0 + 5 });
  assert.equal(receiveHello(storeB, { self: B, message: newer5, now: T0 + 30 })?.outcome, 'kept');
  assert.equal(keptCount(storeB), MAX_KEPT);
  assert.deepEqual(keptHellos(storeB, p5.id)?.map(plain), [
    { messageId: hex(msgN(5000)), request: hex(req(3)), created: T0 + 5, expires: T0 + 5 + WEEK },
  ]);
  // The same id again while full: still 'kept', nothing changes.
  before = snapshot(storeB);
  assert.equal(receiveHello(storeB, { self: B, message: newer5, now: T0 + 40 })?.outcome, 'kept');
  // An older one from a kept peer while full: superseded, not full.
  assert.equal(receiveHello(storeB, { self: B, message: hello(peerN(6), B, { id: msgN(6000), request: req(4), created: T0 - 1 }), now: T0 + 40 })?.outcome, 'superseded');
  assert.deepEqual(snapshot(storeB), before);

  // At peer 0's expiry its row goes, so a new peer's hello is kept again.
  assert.equal(receiveHello(storeB, { self: B, message: hello(A, B, { id: mid(2), request: req(5), created: T0 + DAY - 100 }), now: T0 + DAY })?.outcome, 'kept');
  assert.equal(keptCount(storeB), MAX_KEPT);
  assert.deepEqual(keptHellos(storeB, peerN(0).id), []);
  assert.equal(keptHellos(storeB, A.id)?.length, 1);
  // And the store is full again for the next new peer.
  assert.equal(receiveHello(storeB, { self: B, message: hello(C, B, { id: mid(3), request: req(6), created: T0 + DAY }), now: T0 + DAY + 1 })?.outcome, 'full');
  assert.deepEqual(keptHellos(storeB, C.id), []);
});

// interface round 2 (2): stored expiry = min(message.expires, receipt + 7 days);
// spec scenario "Kept hello expired at the add": the add then queues only its own hello.
test('kept hello expiry is capped at receipt + 7 days; an add at or after it makes no friends', (t) => {
  const s = scratch(t, 'issue11-');
  const R = T0;
  // created 2 days ahead of our clock, signed expiry created + 7 days = R + 9 days.
  const ahead = () => hello(A, B, { id: mid(1), request: req(1), created: R + 2 * DAY, expires: R + 9 * DAY });

  const late = open(s, 'late.db');
  assert.equal(receiveHello(late, { self: B, message: ahead(), now: R })?.outcome, 'kept');
  assert.deepEqual(keptHellos(late, A.id)?.map(plain), [
    { messageId: hex(mid(1)), request: hex(req(1)), created: R + 2 * DAY, expires: R + WEEK },
  ]);
  const r = addFriend(late, { self: B, peer: A, now: R + 8 * DAY });
  assert.equal(r?.outcome, 'added');
  assert.equal(isFriend(late, A.id), false);
  assert.deepEqual(outbox(late).map((row) => [row.kind, row.request_id]), [['hello', r?.request]]);

  // Exactly at the capped expiry: still no friends.
  const atCap = open(s, 'at-cap.db');
  assert.equal(receiveHello(atCap, { self: B, message: ahead(), now: R })?.outcome, 'kept');
  assert.equal(addFriend(atCap, { self: B, peer: A, now: R + WEEK })?.outcome, 'added');
  assert.equal(isFriend(atCap, A.id), false);
  assert.equal(ofKind(atCap, 'accept').length, 0);

  // Positive beside it: one ms before the capped expiry, the add makes friends.
  const early = open(s, 'early.db');
  assert.equal(receiveHello(early, { self: B, message: ahead(), now: R })?.outcome, 'kept');
  assert.equal(addFriend(early, { self: B, peer: A, now: R + WEEK - 1 })?.outcome, 'friend');
  assert.equal(isFriend(early, A.id), true);
  assert.deepEqual(ofKind(early, 'accept').map((row) => row.payload.request), [hex(req(1))]);
});
