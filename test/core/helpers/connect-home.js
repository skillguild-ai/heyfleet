// Test helpers for `heyfleet connect`: one temporary home with
// several identities made by the real setup (fake gcloud, fake Pub/Sub), their
// real stores, tools, publisher and receiver, and the checks "each side holds
// the other's current code, keys and address" and "nothing was written".
// Written from the requirement, not from core/connect.js.
// Not a test file (no .test.js suffix).

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setup } from '../../../core/setup.js';
import { rotate } from '../../../core/rotate.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { createTools } from '../../../core/tools.js';
import { createPublisher } from '../../../core/publisher.js';
import { runOutbox } from '../../../core/outbox.js';
import { receiveBatch } from '../../../core/receive.js';
import { identityReader } from '../../../core/identity.js';
import { friendCodeRaw } from '../../../core/friend-code.js';
import { addFriend, receiveHello, friendKeys, idText } from '../../../core/friends.js';
import { readCard, storeCard } from '../../../core/directory.js';
import { world, identityFromFile, sink } from './setup-fakes.js';
import { fakeGoogle } from './google.js';
import { certs, makeToken } from './messages.js';
import { inboxAll } from './read-all.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;

// The one pair entry of connect's result for two harnesses, in either order.
export function pairOf(result, a, b) {
  const found = (result?.pairs ?? []).filter((p) => p.harnesses.includes(a) && p.harnesses.includes(b));
  assert.equal(found.length, 1, `connect must report the pair ${a} and ${b} once; it reported ${JSON.stringify(result)}`);
  return found[0];
}

export const outcomes = (result) =>
  Object.fromEntries((result?.pairs ?? []).map((p) => [p.harnesses.join('+'), p.reason ? `${p.outcome}: ${p.reason}` : p.outcome]));

export function assertNames(text, ...parts) {
  assert.equal(typeof text, 'string', `a line of text is expected, got ${text}`);
  assert.ok(!text.trim().includes('\n'), `one line is expected: ${text}`);
  for (const part of parts) assert.ok(text.includes(part), `"${part}" is missing in: ${text}`);
}

export function connectHome(t) {
  const w = world(t);
  const s = w.s;
  const node26 = w.fakeNode('node26', 'v26.1.0');
  w.env.PATH = `${w.bin}${path.delimiter}${node26}`;
  // A carrier of bytes for messages; setup itself talks to w.google.
  const mail = fakeGoogle({ emptyWaitMs: 1 });
  let time = w.T;
  const now = () => time;
  const tick = (ms = 1000) => {
    time += ms;
    return time;
  };
  const dir = (h) => w.dir(h);
  const file = (h) => path.join(dir(h), 'store.db');
  const deps = (extra = {}) => w.deps({ now, ...extra });
  const configFile = (h) => path.join(dir(h), 'config.json');
  const config = (h) => JSON.parse(fs.readFileSync(configFile(h), 'utf8'));

  async function install(harness, options = {}) {
    const r = await setup({ harness, fallback: 'main', ...deps(), ...options });
    assert.equal(r.ok, true, `set-up of ${harness}: ${JSON.stringify(r.problems)}`);
    mail.addSubscription(`inbox-${r.id}`);
    mail.addSubscription(`dir-${r.id}`);
    return r;
  }

  async function installAll(...harnesses) {
    for (const h of harnesses) await install(h);
  }

  // What the harness's own files say now.
  function me(h) {
    const own = identityFromFile(dir(h));
    const c = config(h);
    return {
      ...own,
      idBytes: own.identity.id,
      codeRaw: friendCodeRaw({ id: own.identity.id, ...own.keys }),
      address: `${c.person}/${c.machine}/${h}`,
      account: c.account,
      robot: c.robot ?? null,
      config: c,
    };
  }

  function openOf(h) {
    const store = openStore(file(h), { now });
    s.onCleanup(() => store.close());
    return store;
  }

  function withStore(h, fn) {
    const store = openStore(file(h), { now });
    try {
      return fn(store);
    } finally {
      store.close();
    }
  }

  // Every row of every table, through a read-only connection.
  function dump(h) {
    const db = new DatabaseSync(file(h), { readOnly: true });
    try {
      const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all();
      return Object.fromEntries(
        tables.map(({ name }) => [
          name,
          db.prepare(`SELECT * FROM "${name}"`).all().map((row) =>
            Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v])),
          ),
        ]),
      );
    } finally {
      db.close();
    }
  }
  const dumpAll = (...hs) => Object.fromEntries(hs.map((h) => [h, dump(h)]));

  const friendRow = (h, id) => dump(h).friends.find((r) => r.id === id) ?? null;
  const rowOf = (h, peer) => friendRow(h, me(peer).id);
  const outbox = (h) => dump(h).outbox;

  // h holds peer as a friend with peer's current code, keys and address.
  function assertHolds(h, peer, what = '') {
    const p = me(peer);
    const row = friendRow(h, p.id);
    const where = `${h} holds ${peer}${what ? ` (${what})` : ''}`;
    assert.ok(row, `${where}: there must be a row`);
    assert.equal(row.state, 'friend', `${where}: state`);
    assert.equal(row.code, p.code, `${where}: the current code`);
    assert.equal(row.address, p.address, `${where}: the current address`);
    const pinned = withStore(h, (store) => friendKeys(store, p.id).pinned);
    assert.ok(pinned, `${where}: pinned keys`);
    for (const k of ['x25519', 'mlkem', 'ed25519', 'mldsa']) {
      assert.ok(Buffer.from(pinned[k]).equals(Buffer.from(p.keys[k])), `${where}: the current ${k} key`);
    }
    return row;
  }
  function assertFriends(a, b, what) {
    assertHolds(a, b, what);
    assertHolds(b, a, what);
  }

  function previousKeys(h, id) {
    return withStore(h, (store) => friendKeys(store, id)?.previous ?? null);
  }

  // ---------------------------------------------------- making states

  const helloFrom = (from, to) => ({
    kind: 'hello',
    from: from.idBytes,
    to: to.idBytes,
    id: randomBytes(16),
    created: tick(),
    expires: time + DAY,
    payload: { request: randomBytes(16), senderCode: from.codeRaw, receiverCode: to.codeRaw },
  });

  // Rows that set-up queued are marked done, so only new ones are pending.
  function clearOutbox(h) {
    withStore(h, (store) =>
      store.db.prepare(`UPDATE outbox SET status = 'done', result = ? WHERE status = 'pending'`).run(JSON.stringify({ status: 'set-up' })),
    );
  }

  // The owner adds `peer` (what me() gives) on h, and peer's hello arrives.
  function befriendSide(h, peer, { address = peer.address } = {}) {
    const self = me(h);
    withStore(h, (store) => {
      addFriend(store, { self: { id: self.idBytes, code: self.codeRaw }, peer: { id: peer.idBytes, code: peer.codeRaw }, now: tick() });
      const out = receiveHello(store, {
        self: { id: self.idBytes, code: self.codeRaw },
        message: helloFrom(peer, self),
        now: time,
        keys: peer.keys,
        address,
      });
      assert.equal(out.outcome, 'friend', 'set-up: the peer is a friend');
    });
    clearOutbox(h);
  }
  function befriend(a, b) {
    befriendSide(a, me(b));
    befriendSide(b, me(a));
  }

  // A hello of `peer` that h keeps, because h's owner has not added peer.
  function keepHello(h, peer) {
    const self = me(h);
    withStore(h, (store) => {
      const out = receiveHello(store, { self: { id: self.idBytes, code: self.codeRaw }, message: helloFrom(peer, self), now: time });
      assert.equal(out.outcome, 'kept', 'set-up: the hello is kept');
    });
  }

  // The directory's work: `from`'s own published card arrives at h.
  function cardArrives(h, from) {
    const row = withStore(from, (store) => store.db.prepare('SELECT data FROM cards WHERE id = ?').get(me(from).id));
    const card = readCard({ data: row.data, attributes: { v: '1', k: 'card' } });
    withStore(h, (store) => storeCard(store, card));
  }

  // ---------------------------------------------------- mail

  const tokens = {
    async accessToken() {
      throw new Error('no access token in these tests');
    },
    async idToken({ impersonate, audience }) {
      return makeToken({ aud: audience, email: impersonate, iatMs: time - 1000, expMs: time + HOUR });
    },
  };

  function withLease(h, given, fn) {
    if (given) return fn(given);
    const store = openStore(file(h), { now });
    const lease = new Lease(store, { renewMs: 60_000 });
    const close = () => {
      lease.release();
      store.close();
    };
    try {
      assert.equal(lease.tryAcquire(), true, `the lease of ${h} is free`);
    } catch (error) {
      close();
      throw error;
    }
    return Promise.resolve(fn(lease)).finally(close);
  }

  // One drain of h's outbox by the real publisher. hooks: of the fake Pub/Sub
  // client (helpers/google.js), to make its calls fail.
  const drain = (h, { lease, hooks } = {}) =>
    withLease(h, lease, (l) => {
      const own = me(h);
      return runOutbox(
        l,
        createPublisher({ lease: l, identity: identityReader(dir(h)), pubsub: mail.client(h, hooks), account: own.account, robot: own.robot, tokens, clock: now }),
      );
    });

  // Everything waiting in Google for h goes through the real receiver.
  const deliver = (h, { lease } = {}) =>
    withLease(h, lease, async (l) => {
      const client = mail.client(h);
      const subscription = `inbox-${me(h).id}`;
      const batch = await client.pull(subscription);
      const { results } = await receiveBatch({ lease: l, pubsub: client, subscription, identity: identityReader(dir(h)), batch, clock: now, certs, fallback: 'main' });
      return results;
    });

  // The four real tools of h; a kick drains the outbox (as a mailroom would),
  // unless mailroom is false. They get the home folder, as the tool servers
  // give it, so that friends connect finds the apps of this computer
  // (2026-12-25); home: null leaves it out.
  function tools(h, { lease, mailroom = true, hooks, home = w.home } = {}) {
    const own = me(h);
    const store = openOf(h);
    const failures = [];
    const made = createTools({
      store,
      identity: identityReader(dir(h)),
      address: own.address,
      account: own.account,
      robot: own.robot,
      submitTimeoutMs: mailroom ? 5000 : 1,
      pollMs: 5,
      clock: now,
      fallback: 'main',
      ...(home === null ? {} : { home }),
      kick: () => {
        if (mailroom) drain(h, { lease, hooks }).catch((error) => failures.push(error));
      },
    });
    return { ...made, store, failures };
  }

  async function removeFriendAt(h, code) {
    tick();
    const r = await tools(h).friends({ action: 'remove', code });
    assert.equal(r.status, 'removed', `set-up: the owner removes the friend on ${h}: ${r.text}`);
    tick();
  }

  // The notice a -> b: sent with the real send tool to b's current address,
  // carried, received and read with b's inbox tool.
  async function noticeGoes(a, b) {
    tick();
    const from = me(a);
    const to = me(b);
    const body = `from ${a} to ${b} at ${time}`;
    const sent = await tools(a).send({ from: 'alpha', reply_to: `${from.address}/alpha`, to: `${to.address}/main`, body });
    assert.equal(sent.status, 'published', `${a} sends to ${to.address}: ${sent.text}`);
    const results = await deliver(b);
    assert.ok(results.some((r) => r.kind === 'notice' && r.result === 'stored'), `${b} stores the notice: ${JSON.stringify(results)}`);
    await readsNotice(b, body, `${from.address}/alpha`);
  }

  async function inboxOf(h) {
    const reader = tools(h);
    const chat = `chat-of-${h}`;
    const named = await reader.whoami({ name: 'main' }, { chat });
    assert.ok(['set', 'same'].includes(named.status), named.text);
    return (await inboxAll(reader, { chat })).notices; // one in each answer since 2026-12-24
  }

  async function readsNotice(h, body, fromAddress) {
    const got = (await inboxOf(h)).filter((n) => n.body === body);
    assert.equal(got.length, 1, `${h} reads the notice "${body}" in its inbox`);
    if (fromAddress) assert.equal(got[0].fromAddress, fromAddress);
  }

  async function mailBothWays(a, b) {
    await noticeGoes(a, b);
    await noticeGoes(b, a);
  }

  // The real rotate command, its letters carried by `mail`.
  async function rotateNow(harness, options = {}) {
    tick();
    return rotate({ harness, ...deps(), makePubSub: () => mail.client(harness), ...options });
  }
  async function rotated(harness) {
    const before = me(harness).code;
    const r = await rotateNow(harness);
    assert.equal(r.ok, true, `rotate ${harness}: ${JSON.stringify(r.problems)}`);
    assert.notEqual(me(harness).code, before, 'the code is new');
    return r;
  }

  const rotateLetters = (h, peerId) =>
    outbox(h).filter((r) => r.kind === 'rotate' && idText(Buffer.from(JSON.parse(r.payload).to, 'hex')) === peerId);

  // Any write to a row of `friends` in h's store fails until the returned
  // function is called.
  function breakFriendWrites(h) {
    const run = (sql) => {
      const db = new DatabaseSync(file(h));
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    };
    run(`CREATE TRIGGER broken_insert BEFORE INSERT ON friends BEGIN SELECT RAISE(ABORT, 'disk trouble'); END;
         CREATE TRIGGER broken_update BEFORE UPDATE ON friends BEGIN SELECT RAISE(ABORT, 'disk trouble'); END;`);
    return () => run('DROP TRIGGER broken_insert; DROP TRIGGER broken_update;');
  }

  return {
    w, s, home: w.home, mail, now, tick, dir, file, deps, config, configFile, install, installAll, me, openOf, withStore,
    dump, dumpAll, friendRow, rowOf, outbox, assertHolds, assertFriends, previousKeys, helloFrom, clearOutbox,
    befriendSide, befriend, keepHello, cardArrives, tokens, withLease, drain, deliver, tools, removeFriendAt,
    noticeGoes, inboxOf, readsNotice, mailBothWays, rotateNow, rotated, rotateLetters, breakFriendWrites,
  };
}

// Edits <dir>/config.json by hand, as an owner could.
export function editConfig(h, harness, change) {
  const next = { ...h.config(harness), ...change };
  for (const [k, v] of Object.entries(change)) if (v === undefined) delete next[k];
  fs.writeFileSync(h.configFile(harness), `${JSON.stringify(next, null, 2)}\n`);
}

export { sink };
