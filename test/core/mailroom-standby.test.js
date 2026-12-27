// Tests of the `standby` option of the mailroom runner, core/mailroom.js
// startMailroom, and of how core/tool-server.js passes it on.
// Requirement: openspec/changes/codex-mailroom-lives-with-the-app
//   (specs/harness-plugins/spec.md: a tool server holds the lease only while
//   no background process runs, and gives it up when one runs again;
//   specs/message-delivery/spec.md "One mailroom per identity"), and its
//   public interface (2026-12-27): while standby() is true the runner does
//   not take the lease and calls onWorks as when another process holds it; a
//   runner that holds the lease stops its loops and releases it within about
//   acquireEveryMs; with no standby nothing changes; the tool server passes
//   mailroom.standby on as () => standby(store) with its own store.
//
// Written from the requirement and the interface only, before the code.
// Stores and leases are real, in a scratch folder under <repo>/.tmp; Google is
// the in-memory fake of helpers/google.js; times are short.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startMailroom } from '../../core/mailroom.js';
import { startToolServer } from '../../core/tool-server.js';
import { openStore } from '../../core/store.js';
import { scratch, sleep, waitFor } from './helpers/procs.js';
import { A, NOW, ACCOUNT_A, certs } from './helpers/messages.js';
import { idText } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { makeHome } from '../plugins/codex/helpers.js';

const INBOX = `inbox-${idText(A.id)}`;
const DIR = `dir-${idText(A.id)}`;
const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const T = { timeout: 30_000 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the mailroom gets no access token from the test');
  },
};

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const pullsOf = (room) => room.pubsub.calls.filter((c) => c.op === 'pull').length;

// A scratch store, a fake Google and a mailroom maker; every mailroom made is
// stopped at the end, pass or fail.
async function withRooms(t, fn) {
  const s = scratch(t, 'issue121-standby-');
  const file = path.join(s.dir, 'store.db');
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const google = fakeGoogle({ emptyWaitMs: 10 });
  google.addSubscription(INBOX);
  google.addSubscription(DIR);
  const rooms = [];
  const make = (over = {}) => {
    const n = rooms.length + 1;
    const { label = `room-${n}`, ...rest } = over;
    const roomStore = openStore(file);
    s.onCleanup(() => roomStore.close());
    const pubsub = google.client(label);
    const works = [];
    const m = startMailroom({
      store: roomStore,
      identity: A,
      project: 'heyfleet-test',
      address: 'owner/mac-a/codex',
      account: ACCOUNT_A,
      pubsub,
      tokens: TOKENS,
      inboxSubscription: INBOX,
      directorySubscription: DIR,
      certs,
      clock: () => NOW,
      holder: label,
      ...FAST,
      onError: () => {},
      onWorks: () => works.push(Date.now()),
      ...rest,
    });
    const room = { m, pubsub, works, store: roomStore };
    rooms.push(room);
    return room;
  };
  try {
    await fn({ s, file, store, google, make });
  } finally {
    await Promise.all(rooms.map((r) => within(r.m.stop(), 5000, 'stop()').catch(() => {})));
  }
}

test('while standby() is true the runner does not take a free lease, never pulls, and calls onWorks; once false it takes the lease', T, async (t) => {
  await withRooms(t, async ({ store, make }) => {
    let wait = true;
    const asked = [];
    const room = make({ standby: (...args) => { asked.push(args); return wait; } });
    await sleep(FAST.takeoverMs * 2);
    assert.equal(holderOf(store), null, 'the free lease is not taken');
    assert.notEqual(room.m.state, 'active', 'not active');
    assert.equal(pullsOf(room), 0, 'no pull');
    assert.equal(room.pubsub.calls.length, 0, 'no Google call at all');
    assert.ok(room.works.length > 0, 'onWorks is called, as when another process holds the lease');
    assert.ok(asked.length > 0, 'standby() is asked');
    assert.ok(asked.every((args) => args.length === 0), 'with no arguments');

    wait = false;
    await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'the runner to take the lease' });
    assert.equal(holderOf(store), 'room-1');
    await waitFor(() => pullsOf(room) > 0, { timeoutMs: 3000, what: 'a pull' });
  });
});

test('a runner that holds the lease stops its loops and releases the lease within about acquireEveryMs once standby() is true, and takes it again after', T, async (t) => {
  await withRooms(t, async ({ store, make }) => {
    let wait = false;
    const room = make({ standby: () => wait });
    await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'the runner to take the lease' });
    await waitFor(() => pullsOf(room) > 0, { timeoutMs: 3000, what: 'a pull' });

    wait = true;
    const from = Date.now();
    await waitFor(() => holderOf(store) === null, { timeoutMs: 2000, what: 'the lease to be released' });
    assert.ok(Date.now() - from < 1000, `released within about acquireEveryMs (${Date.now() - from} ms)`);
    await waitFor(() => room.m.state === 'standby', { timeoutMs: 2000, what: 'the runner to be a standby' });
    await sleep(100);
    const n = pullsOf(room);
    await sleep(FAST.takeoverMs);
    assert.equal(pullsOf(room), n, 'no more pulls while standby() is true');
    assert.equal(holderOf(store), null, 'the lease stays free');

    wait = false;
    await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'the runner to take the lease again' });
  });
});

test('a runner in standby leaves the lease to another runner without standby, which takes it at once', T, async (t) => {
  await withRooms(t, async ({ store, make }) => {
    let wait = false;
    const tool = make({ label: 'tool', standby: () => wait });
    await waitFor(() => tool.m.state === 'active', { timeoutMs: 3000, what: 'the first runner to be active' });
    const other = make({ label: 'process' });
    await sleep(FAST.takeoverMs * 2);
    assert.equal(holderOf(store), 'tool', 'set-up: the first holds the lease while its standby() is false');
    wait = true;
    await waitFor(() => other.m.state === 'active', { timeoutMs: 3000, what: 'the other runner to take the lease' });
    assert.equal(holderOf(store), 'process');
    await sleep(FAST.takeoverMs * 2);
    assert.equal(tool.m.state, 'standby', 'the first stays a standby');
  });
});

test('without standby nothing changes: a runner takes a free lease at once and keeps it', T, async (t) => {
  await withRooms(t, async ({ store, make }) => {
    const room = make({});
    await waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what: 'the runner to take the lease' });
    await sleep(FAST.takeoverMs * 2);
    assert.equal(room.m.state, 'active');
    assert.equal(holderOf(store), 'room-1');
  });
});

test('core/tool-server.js passes mailroom.standby on as () => standby(store) with its own store', T, async (t) => {
  const s = scratch(t, 'issue121-standby-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const pubsub = google.client('tool-server');
  let wait = true;
  const given = [];
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startToolServer({
    harness: 'codex', home: b.home, input, output, pubsub, tokens: TOKENS, certs,
    mailroom: { ...FAST, onError: () => {}, standby: (...args) => { given.push(args); return wait; } },
  });
  try {
    await client.initialize();
    await waitFor(() => given.length > 0, { timeoutMs: 3000, what: 'standby to be asked' });
    for (const args of given) {
      assert.equal(args.length, 1, 'one argument');
      assert.equal(typeof args[0]?.getState, 'function', 'the tool server\'s store');
      assert.equal(typeof args[0]?.db?.prepare, 'function', 'a store with its database');
    }
    await sleep(FAST.takeoverMs * 2);
    assert.notEqual(server.mailroom.state, 'active', 'no lease while standby is true');
    assert.equal(pubsub.calls.filter((c) => c.op === 'pull').length, 0, 'no pull');
    wait = false;
    await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 3000, what: 'the lease once standby is false' });
  } finally {
    client.end();
    await within(server.closed, 10_000, 'the tool server to close');
  }
});
