// Shared test helpers for the publisher, mailroom and tools tests: cards and
// friends set up on any identity's store (helpers/messages.js sets them up on
// A's store only), friend codes as text, a fake outbox holder, and the secret
// strings of an identity that no tool output may contain.
// Not a test file (no .test.js suffix).

import assert from 'node:assert/strict';
import { makeCard, storeCard, cardKeys } from '../../../core/directory.js';
import { addFriend, receiveHello, idText } from '../../../core/friends.js';
import { encodeBase32 } from '../../../core/friend-code.js';
import { Lease } from '../../../core/lease.js';
import { runOutbox } from '../../../core/outbox.js';
import { A, B, C, B2, T0, DAY, ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ADDRESS, identity, codeRaw, selfOf, req } from './messages.js';

export { idText };

export const ACCOUNT = new Map([
  [A, ACCOUNT_A],
  [B, ACCOUNT_B],
  [C, ACCOUNT_C],
  [B2, ACCOUNT_B],
]);

// Code text: 52 uppercase base32 characters.
export const codeOf = (who) => encodeBase32(codeRaw(who));

// More identities, with an address prefix each (one per harness).
export function peer(n, address, account = `p${n}-msg@my-gcp-project.iam.gserviceaccount.com`) {
  const who = identity(n);
  ADDRESS.set(who, address);
  ACCOUNT.set(who, account);
  return who;
}

// A card of `who`, made at `now` (default T0 - DAY, valid 30 days).
export function cardOf(who, { now = T0 - DAY, address = ADDRESS.get(who), account = ACCOUNT.get(who), lifetimeMs } = {}) {
  return makeCard({ identity: who, address, account, now, ...(lifetimeMs ? { lifetimeMs } : {}) });
}

// Stores the card of `who` on a store; returns the card.
export function putCard(store, who, opts = {}) {
  const { card } = cardOf(who, opts);
  const out = storeCard(store, card);
  assert.ok(out.outcome === 'stored' || out.outcome === 'duplicate', `card of ${idText(who.id)} kept (${out.outcome})`);
  return card;
}

// On `self`'s store: the owner adds `other`, and other's hello arrives, so
// other is a friend. Stores other's card first unless card is false. The
// hello and accept rows this queues are marked done unless keepRows.
export function befriendOn(store, self, other, { now = T0 - DAY, card = true, cardOpts = {}, keepRows = false, code = codeRaw(other) } = {}) {
  if (card) putCard(store, other, cardOpts);
  addFriend(store, { self: selfOf(self), peer: { id: other.id, code }, now });
  const out = receiveHello(store, {
    self: selfOf(self),
    message: {
      kind: 'hello',
      from: other.id,
      to: self.id,
      id: Buffer.alloc(16, 0xf0 ^ other.id[0]),
      created: now,
      expires: now + DAY,
      payload: { request: req(0x0f), senderCode: code, receiverCode: codeRaw(self) },
    },
    now,
  });
  assert.equal(out.outcome, 'friend', 'set-up: the peer is a friend');
  if (!keepRows) clearOutbox(store);
}

// On `self`'s store: the owner adds `other` only. Returns the request id (hex).
export function addOn(store, self, other, { now = T0 - DAY, keepRows = false } = {}) {
  const out = addFriend(store, { self: selfOf(self), peer: { id: other.id, code: codeRaw(other) }, now });
  if (!keepRows) clearOutbox(store);
  return out.request;
}

// A hello from `other` kept on self's store (self has not added other).
export function keptHelloOn(store, self, other, { now = T0 - DAY, id = Buffer.alloc(16, 0x3c) } = {}) {
  const out = receiveHello(store, {
    self: selfOf(self),
    message: {
      kind: 'hello',
      from: other.id,
      to: self.id,
      id,
      created: now,
      expires: now + DAY,
      payload: { request: req(0x0e), senderCode: codeRaw(other), receiverCode: codeRaw(self) },
    },
    now,
  });
  assert.equal(out.outcome, 'kept', 'set-up: the hello is kept');
}

// Marks set-up rows done, so only the rows a test queues are pending.
export function clearOutbox(store) {
  store.db
    .prepare(`UPDATE outbox SET status = 'done', result = ? WHERE status = 'pending'`)
    .run(JSON.stringify({ status: 'set-up' }));
}

export const notices = (store) =>
  store.db
    .prepare(`SELECT request_id, kind, payload, status, result, created FROM outbox WHERE kind = 'notice' ORDER BY seq`)
    .all()
    .map((r) => ({ ...r, payload: JSON.parse(r.payload), result: r.result == null ? null : JSON.parse(r.result) }));

export const rowsOfKind = (store, kind) =>
  store.db
    .prepare(`SELECT request_id, kind, payload, status, result, created FROM outbox WHERE kind = ? ORDER BY seq`)
    .all(kind)
    .map((r) => ({ ...r, payload: JSON.parse(r.payload), result: r.result == null ? null : JSON.parse(r.result) }));

// The real setImmediate, kept before any test puts the timers on its own clock.
const realSetImmediate = setImmediate;

// A fake mailroom for tool tests: its own Lease on the store, and a runOutbox
// with the given handler every everyMs (setInterval), and at once on kick().
// everyMs null: no interval, it runs only when kicked, so no timer decides
// when a row is handled. A kick during a run gives one more run, one
// event-loop turn after it, so runs that never stopped would not starve the
// test; idle() resolves once no run is going on and none is due. Stopped when
// the test ends (2027-01-01).
export function fakeHolder(s, store, handler, { everyMs = 20 } = {}) {
  const lease = new Lease(store, { holder: 'test-holder', takeoverMs: 60_000, renewMs: 60_000 });
  assert.equal(lease.tryAcquire(), true, 'the fake holder takes the lease');
  const errors = [];
  let busy = false;
  let again = false; // kicked during a run
  let stopped = false;
  let idleWaiters = [];
  const settle = () => {
    if (busy || again) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };
  const run = () => {
    again = false;
    if (stopped) { // stopped while this run waited for its turn
      busy = false;
      settle();
      return;
    }
    busy = true;
    runOutbox(lease, handler)
      .catch((e) => errors.push(e))
      .finally(() => {
        if (again && !stopped) {
          realSetImmediate(run); // still busy until that run
          return;
        }
        busy = false;
        again = false;
        settle();
      });
  };
  const timer = everyMs === null ? null : setInterval(() => {
    if (!busy) run();
  }, everyMs);
  const kick = () => {
    if (stopped) return;
    if (busy) again = true;
    else run();
  };
  const idle = () => new Promise((resolve) => {
    idleWaiters.push(resolve);
    settle();
  });
  const stop = () => {
    stopped = true;
    if (timer) clearInterval(timer);
    lease.release();
  };
  s.onCleanup(stop);
  return { lease, errors, stop, kick, idle };
}

// Every form in which a private seed of `who` could leak into text.
export function secretsOf(who) {
  const out = [];
  for (const name of ['xwingSeed', 'ed25519Seed', 'mldsaSeed']) {
    const b = Buffer.from(who[name]);
    out.push(b.toString('hex'), b.toString('hex').toUpperCase(), b.toString('base64'), b.toString('base64url'));
    out.push(encodeBase32(b), encodeBase32(b).toLowerCase());
  }
  return out;
}

export function assertNoSecret(text, who, what = 'output') {
  for (const secret of secretsOf(who)) {
    assert.ok(!text.includes(secret), `${what} must not contain a private seed`);
  }
}

export { cardKeys };
