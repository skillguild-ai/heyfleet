// Tests of the mailroom runner, core/mailroom.js.
// The card record: each card the mailroom publishes is recorded
//   as setup records its own (store.getState('card-published')), so a later
//   setup sees it as published and fresh.
// Spec: docs/design.md "Mailroom: one per identity" (lease, only the holder talks
//   to Google, the outbox drain, pull loop, cards refreshed while it runs);
//   openspec/specs/message-delivery/spec.md "One mailroom per identity" (two chats
//   open: only one pulls; the mailroom chat closed: the other takes over;
//   paused mailroom wakes up late: it pulls, commits and acknowledges nothing
//   more), "Stored before acknowledged".
//
// Stores and leases are real, in a scratch folder under <repo>/.tmp. Google
// is the in-memory fake of helpers/google.js; times are short (takeoverMs
// 300, renewMs 50, acquireEveryMs 30, pollMs 20, retryMs 100, minEmptyGapMs
// 10). Every test stops its mailrooms in a finally block and has a hard
// timeout.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startMailroom } from '../../core/mailroom.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { enqueue, waitForResult } from '../../core/outbox.js';
import { readCard, getCard, storeCard } from '../../core/directory.js';
import { listUnread } from '../../core/notices.js';
import { scratch, sleep, waitFor, holdLeaseClock, keepsLease } from './helpers/procs.js';
import { A, B, C, NOW, ACCOUNT_A, ACCOUNT_C, certs, notice } from './helpers/messages.js';
import { idText, codeOf, cardOf, befriendOn } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import fs from 'node:fs';
import { setup as runSetup } from '../../core/setup.js';
import { friendCode } from '../../core/friend-code.js';
import { cardKeys } from '../../core/directory.js';
import { world, SKIP as SETUP_SKIP, identityFromFile } from './helpers/setup-fakes.js';

const INBOX = `inbox-${idText(A.id)}`;
const DIR = `dir-${idText(A.id)}`;
const ADDRESS_A = 'owner/mac-a/claude-code';
const ROBOT = 'mac-a-msg@my-gcp-project.iam.gserviceaccount.com';
const PROJECT = 'heyfleet-test';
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
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

// Runs fn with a scratch store file, a fake Google and a mailroom maker; every
// mailroom made is stopped at the end, pass or fail.
async function withRooms(t, fn) {
  const s = scratch(t, 'issue14-room-');
  const file = path.join(s.dir, 'store.db');
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const google = fakeGoogle({ emptyWaitMs: 10 });
  google.addSubscription(INBOX);
  google.addSubscription(DIR);
  const rooms = [];
  const make = (over = {}) => {
    const n = rooms.length + 1;
    const { hooks, label = `room-${n}`, ...rest } = over;
    const roomStore = openStore(file);
    s.onCleanup(() => roomStore.close());
    const pubsub = google.client(label, hooks);
    const states = [];
    const errors = [];
    const m = startMailroom({
      store: roomStore,
      identity: A,
      project: PROJECT,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      pubsub,
      tokens: TOKENS,
      inboxSubscription: INBOX,
      directorySubscription: DIR,
      certs,
      clock: () => NOW,
      holder: label,
      ...FAST,
      onError: (e) => errors.push(e),
      onState: (st) => states.push(st),
      ...rest,
    });
    const room = { m, pubsub, states, errors, store: roomStore };
    rooms.push(room);
    return room;
  };
  try {
    await fn({ s, file, store, google, make });
  } finally {
    await Promise.all(
      rooms.map((r) => within(Promise.resolve().then(() => r.m.stop()), 5000, 'stop()').catch(() => {})),
    );
  }
}

const active = (room, what = 'the mailroom to be active') =>
  waitFor(() => room.m.state === 'active', { timeoutMs: 3000, what });

const pullsOf = (room, sub) => room.pubsub.calls.filter((c) => c.op === 'pull' && (!sub || c.sub === sub)).length;
const cardPublishes = (room) => room.pubsub.publishes.filter((p) => p.topic === 'directory');

// ------------------------------------------------------------ one mailroom

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

test('a mailroom takes the lease, becomes active, pulls inbox and directory, and publishes its card', T, async (t) => {
  await withRooms(t, async ({ make }) => {
    const room = make();
    await active(room);
    assert.ok(room.states.includes('active'), `onState got active (${room.states})`);
    assert.ok(room.m.lease instanceof Lease, 'lease is the Lease object');
    assert.equal(room.m.lease.held, true);
    await waitFor(() => pullsOf(room, INBOX) > 0 && pullsOf(room, DIR) > 0, { timeoutMs: 3000, what: 'pulls of inbox and directory' });
    await waitFor(() => cardPublishes(room).length > 0, { timeoutMs: 3000, what: 'the card to be published' });
    const [{ messages }] = cardPublishes(room);
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].attributes, { v: '1', k: 'card', takes: 'long,jobs', heyfleet: PKG_VERSION });
    const card = readCard(messages[0]);
    assert.equal(card.id, idText(A.id));
    assert.equal(card.address, ADDRESS_A);
    assert.equal(card.account, ACCOUNT_A, 'label = account when no robot');
    assert.equal(room.errors.length, 0, `no errors: ${room.errors.map((e) => e.message)}`);
  });
});

test('with a robot, the card names the robot', T, async (t) => {
  await withRooms(t, async ({ make }) => {
    const room = make({ robot: ROBOT });
    await active(room);
    await waitFor(() => cardPublishes(room).length > 0, { timeoutMs: 3000, what: 'the card to be published' });
    assert.equal(readCard(cardPublishes(room)[0].messages[0]).account, ROBOT);
  });
});

test('the receive loop stores a notice from a friend and acknowledges it', T, async (t) => {
  await withRooms(t, async ({ store, google, make }) => {
    befriendOn(store, A, B);
    // Notices are listed per receiving chat; a chat holds kq/home.
    const { setChat } = await import('../../core/chats.js');
    setChat(store, { chat: 'chat-kq', bot: 'kq', now: NOW });
    const room = make();
    await active(room);
    const m = notice({ n: 1, body: 'build 41 is green' });
    await google.client('peer').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
    await waitFor(() => listUnread(store, { chat: 'chat-kq', now: NOW }).length === 1, { timeoutMs: 3000, what: 'the notice to be stored' });
    assert.equal(listUnread(store, { chat: 'chat-kq', now: NOW })[0].body, 'build 41 is green');
    await waitFor(() => room.pubsub.calls.some((c) => c.op === 'acknowledge' && c.sub === INBOX), { timeoutMs: 3000, what: 'the acknowledgement' });
    assert.equal(google.outstanding(INBOX), 0, 'nothing left unacknowledged');
  });
});

test('the directory loop stores cards it pulls', T, async (t) => {
  await withRooms(t, async ({ store, google, make }) => {
    const room = make();
    await active(room);
    const { data, attributes } = cardOf(C);
    await google.client('peer').publish('directory', [{ data, attributes }]);
    await waitFor(() => getCard(store, { id: C.id }) !== null, { timeoutMs: 5000, what: "C's card to be stored" });
    assert.equal(getCard(store, { id: C.id }).code, codeOf(C));
  });
});

// ------------------------------------------------------------ two mailrooms

// The real setImmediate, kept before a test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
// How far a test moves its clock at most while it waits for a mailroom: a
// safety limit, far above acquireEveryMs and the emptyWaitMs that a stop needs.
const CLOCK_LIMIT_MS = 1000;

// Puts Date, setTimeout and setInterval of this process on one clock that only
// the test moves, as mailroom-standby.test.js does (put back when the test
// ends). Call it before the first mailroom starts (2027-01-01).
function heldClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: NOW });
  const clock = {
    // Lets what is already due run, without moving the clock.
    async settle() {
      for (let i = 0; i < 4; i += 1) await turn();
    },
    // Moves the clock by ms, one millisecond at a time; after each one, when
    // all that it started has run, calls each(milliseconds moved in this call).
    async advance(ms, each = () => {}) {
      for (let i = 1; i <= ms; i += 1) {
        t.mock.timers.tick(1);
        await clock.settle();
        each(i);
      }
    },
    // Moves the clock until done() or by limitMs at most; says whether done().
    async until(done, limitMs = CLOCK_LIMIT_MS) {
      await clock.settle();
      for (let i = 0; i < limitMs && !done(); i += 1) await clock.advance(1);
      return Boolean(done());
    },
  };
  return clock;
}

// Stops the rooms while the clock moves on: a stop waits for a pull in
// flight, which ends on that clock. Says whether all of them have stopped.
async function stopOnClock(clock, rooms) {
  let running = rooms.length;
  const ended = () => { running -= 1; };
  for (const r of rooms) Promise.resolve().then(() => r.m.stop()).then(ended, ended);
  return clock.until(() => running === 0);
}

// One clock for Date, setTimeout and setInterval, which only the test moves
// (heldClock). The lease ages and renews on it, so a process that stands still
// does not make a renewal late. The clock goes over twice takeoverMs: a first
// that does not renew, or renews too late, loses the lease. keepsLease moves it
// in 10 ms steps, and at each step it kicks the second, which on standby then
// tries for the lease once at that clock reading. The mailrooms' own waits and
// the fake Google's empty pulls run on it too, so the stop, the takeover, the
// 200 ms after it and the clean-up all pass on that clock, with no real time:
// a pull that the stopped mailroom makes later, on a timer, comes due in that
// window and shows (2027-01-01).
test('two mailrooms on one store: one is active, the other waits and takes over after the first stops', T, async (t) => {
  const clock = heldClock(t);
  await withRooms(t, async ({ store, make }) => {
    const rooms = [];
    const room = (label) => {
      const r = make({ label });
      rooms.push(r);
      return r;
    };
    try {
      const one = room('one');
      assert.equal(await clock.until(() => one.m.state === 'active'), true, 'the first mailroom to be active');
      const two = room('two');
      await keepsLease(t, store, one.m.lease, FAST.takeoverMs, { waiting: [two.m] });
      assert.equal(one.m.state, 'active');
      assert.equal(two.m.state, 'standby', 'the second stays on standby');
      assert.equal(two.pubsub.calls.length, 0, 'the standby mailroom never talks to Google');

      let pullsAtStop = null; // the first's pulls when its stop() resolved
      let stopError = null;
      one.m.stop().then(() => { pullsAtStop = pullsOf(one); }, (e) => { stopError = e; });
      assert.equal(await clock.until(() => pullsAtStop !== null || stopError !== null), true, 'stop() ends on the test\'s clock');
      assert.equal(stopError, null, `stop() resolves: ${stopError?.message}`);
      assert.equal(one.m.state, 'stopped');
      const stillStopped = (when) => assert.equal(pullsOf(one), pullsAtStop, `the stopped mailroom pulls no more (${when})`);

      assert.equal(await clock.until(() => two.m.state === 'active'), true, 'the second mailroom to take over');
      assert.ok(two.states.includes('active'));
      assert.equal(await clock.until(() => pullsOf(two) > 0), true, 'the second to pull');
      stillStopped('once the second has taken over');

      const twoBefore = pullsOf(two);
      await clock.advance(200, (ms) => stillStopped(`${ms} ms after the takeover`));
      assert.ok(pullsOf(two) > twoBefore, `the second goes on pulling: ${twoBefore} pulls, 200 ms later ${pullsOf(two)}`);

      assert.equal(await stopOnClock(clock, rooms), true, 'both mailrooms stop on the test\'s clock');
      stillStopped('after the clean-up');
    } finally {
      // Also after a failure: no stop is left to wait on a clock that nobody moves.
      await stopOnClock(clock, rooms);
    }
  });
});

// Date.now(), which the lease reads, is held by the test: at exactly takeoverMs
// the quiet holder keeps its lease, 1 ms later the room takes it.
test('a mailroom whose lease holder went quiet takes over after takeoverMs', T, async (t) => {
  await withRooms(t, async ({ s, file, make }) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now); // put back when the test ends
    const other = openStore(file);
    s.onCleanup(() => other.close());
    const quiet = new Lease(other, { holder: 'quiet', takeoverMs: 300, renewMs: 60_000 });
    assert.equal(quiet.tryAcquire(), true);
    now += FAST.takeoverMs;
    try {
      const room = make();
      await sleep(100); // room for several tries
      assert.equal(room.m.state, 'standby', 'a fresh lease held by another holder is not taken');
      assert.equal(room.pubsub.calls.length, 0);
      now += 1;
      await active(room, 'the take-over of the quiet holder');
    } finally {
      quiet.release();
    }
  });
});

test('a mailroom whose lease is taken over goes to standby, stops pulling and publishing, and takes the lease back when it is free', T, async (t) => {
  await withRooms(t, async ({ s, file, store, make }) => {
    // On a real clock, a process that stands still for longer than takeoverMs
    // can run the room's try before the intruder's renewal, and the room then
    // wins the lease by the rules.
    holdLeaseClock(t);
    const room = make();
    await active(room);
    await waitFor(() => pullsOf(room) > 0, { timeoutMs: 3000, what: 'pulls' });

    const other = openStore(file);
    s.onCleanup(() => other.close());
    // takeoverMs 0 takes the lease from a live holder; renewMs 20 keeps it.
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    try {
      await waitFor(() => {
        t.mock.timers.tick(1); // takeoverMs 0 takes a heartbeat from before now, not one from now
        return intruder.tryAcquire() === true;
      }, { timeoutMs: 3000, what: 'the intruder to take the lease' });
      await waitFor(() => room.m.state === 'standby', { timeoutMs: 3000, what: 'the mailroom to go to standby' });
      assert.ok(room.states.includes('standby'), `onState got standby (${room.states})`);
      await sleep(150); // a pull that was in flight ends
      const pulls = pullsOf(room);
      const publishes = room.pubsub.publishes.length;
      const id = enqueue(store, { kind: 'zzz', payload: {} });
      room.m.kick();
      // 600 ms on the lease clock in 10 ms steps, no real time; at each step the
      // room on standby is kicked and tries for the lease once (2027-01-01).
      await keepsLease(t, store, intruder, FAST.takeoverMs, { waiting: [room.m] });
      assert.equal(pullsOf(room), pulls, 'no pull while on standby');
      assert.equal(room.pubsub.publishes.length, publishes, 'no publish while on standby');
      // One look: waitForResult counts its timeout on Date, which stands still.
      assert.deepEqual(await waitForResult(store, id, { timeoutMs: 0 }), { status: 'timeout' }, 'no outbox result while on standby');
      assert.equal(room.m.state, 'standby');
      intruder.release();
      await active(room, 'the mailroom to take the lease back');
      assert.deepEqual(await within(waitForResult(store, id, { pollMs: 20 }), 3000, 'the outbox row'), {
        status: 'done',
        result: { status: 'not-sent', reason: 'unknown request kind' },
      });
    } finally {
      intruder.release();
    }
  });
});

// ------------------------------------------------------------ the outbox

test('kick() drains the outbox at once', T, async (t) => {
  await withRooms(t, async ({ store, make }) => {
    const room = make({ pollMs: 60_000, retryMs: 60_000 });
    await active(room);
    await sleep(100);
    const id = enqueue(store, { kind: 'zzz', payload: {} });
    room.m.kick();
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 2000, pollMs: 20 }), {
      status: 'done',
      result: { status: 'not-sent', reason: 'unknown request kind' },
    });
  });
});

test('a row written by another process is drained by polling, with no kick', T, async (t) => {
  await withRooms(t, async ({ store, make }) => {
    const room = make({ retryMs: 60_000 });
    await active(room);
    await sleep(100);
    const id = enqueue(store, { kind: 'zzz', payload: {} });
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 2000, pollMs: 20 }), {
      status: 'done',
      result: { status: 'not-sent', reason: 'unknown request kind' },
    });
  });
});

test('a deferred row is retried every retryMs: an add waits for its card, then the hello goes out', T, async (t) => {
  await withRooms(t, async ({ store, make }) => {
    const room = make({ pollMs: 60_000, retryMs: 100 });
    await active(room);
    const id = enqueue(store, { kind: 'add', payload: { code: codeOf(C) } });
    room.m.kick();
    await sleep(400);
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 50, pollMs: 10 }), { status: 'timeout' }, 'deferred while no card is stored');
    storeCard(store, cardOf(C).card);
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 3000, pollMs: 20 }), {
      status: 'done',
      result: { status: 'added', id: idText(C.id), address: 'owner/mac-c/orca', account: ACCOUNT_C },
    });
    await waitFor(
      () => room.pubsub.publishes.some((p) => p.topic === 'messages' && p.messages[0].attributes.k === 'hello' && p.messages[0].attributes.to === idText(C.id)),
      { timeoutMs: 3000, what: 'the hello to C to be published' },
    );
  });
});

// ------------------------------------------------------------ stop and errors

test('stop() ends the loops, releases the lease at once, and kick() after it does nothing', T, async (t) => {
  await withRooms(t, async ({ s, file, store, make }) => {
    const room = make();
    await active(room);
    await waitFor(() => pullsOf(room) > 0, { timeoutMs: 3000, what: 'pulls' });
    await within(room.m.stop(), 5000, 'stop()');
    assert.equal(room.m.state, 'stopped');
    assert.equal(room.states.at(-1), 'stopped');
    const other = openStore(file);
    s.onCleanup(() => other.close());
    const next = new Lease(other, { holder: 'next' }); // default 45 s take-over
    assert.equal(next.tryAcquire(), true, 'the lease was released, not left to run out');
    next.release();
    const pulls = pullsOf(room);
    const id = enqueue(store, { kind: 'zzz', payload: {} });
    assert.doesNotThrow(() => room.m.kick());
    await sleep(300);
    assert.equal(pullsOf(room), pulls, 'no pull after stop');
    assert.equal(room.m.state, 'stopped');
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 50, pollMs: 10 }), { status: 'timeout' }, 'nothing drained after stop');
  });
});

test('errors that are not a lost lease go to onError and the loops go on', T, async (t) => {
  await withRooms(t, async ({ make }) => {
    let inboxFails = 1;
    let dirFails = 1;
    const room = make({
      hooks: {
        pull(sub) {
          if (sub === INBOX && inboxFails > 0) {
            inboxFails -= 1;
            return new Error('inbox pull broke');
          }
          if (sub === DIR && dirFails > 0) {
            dirFails -= 1;
            return new Error('directory pull broke');
          }
          return null;
        },
      },
    });
    await active(room);
    await waitFor(() => room.errors.some((e) => e.message === 'inbox pull broke'), { timeoutMs: 5000, what: 'the inbox error in onError' });
    await waitFor(() => room.errors.some((e) => e.message === 'directory pull broke'), { timeoutMs: 5000, what: 'the directory error in onError' });
    await waitFor(() => pullsOf(room, INBOX) >= 3, { timeoutMs: 10_000, what: 'the inbox loop to go on' });
    await waitFor(() => pullsOf(room, DIR) >= 3, { timeoutMs: 10_000, what: 'the directory loop to go on' });
    assert.equal(room.m.state, 'active');
    assert.ok(room.errors.every((e) => e?.code !== 'HEYFLEET_LEASE_LOST'), 'no lost-lease error reported');
  });
});

// ------------------------------------------------------------ the card record

test('the card the mailroom publishes is recorded as { project, address, account: label, code, takes }', T, async (t) => {
  await withRooms(t, async ({ store, make }) => {
    const room = make({ robot: ROBOT });
    await active(room);
    await waitFor(() => store.getState('card-published') !== null, { timeoutMs: 3000, what: 'the card record' });
    assert.deepEqual(
      JSON.parse(store.getState('card-published')),
      { project: PROJECT, address: ADDRESS_A, account: ROBOT, code: friendCode({ id: A.id, ...cardKeys(A) }), takes: 'long,jobs', version: PKG_VERSION },
    );
  });
});

// End to end with core/setup.js and its fakes: setup runs, its own record
// and card are taken away, a mailroom publishes the card, and a second setup
// finds that card fresh and publishes nothing.
test('after the mailroom published the card, setup reports it fresh and does not publish it again', { ...T, skip: SETUP_SKIP }, async (t) => {
  const w = world(t);
  const first = await runSetup({ harness: 'codex', ...w.deps() });
  assert.equal(first.ok, true, `setup: ${JSON.stringify(first.problems)}`);
  const dir = w.dir('codex');
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  const { identity, code } = identityFromFile(dir);
  const file = path.join(dir, 'store.db');
  const store = openStore(file);
  try {
    store.db.prepare(`DELETE FROM state WHERE key = 'card-published'`).run();
    store.db.prepare('DELETE FROM cards WHERE id = ?').run(first.id);

    const google = fakeGoogle({ emptyWaitMs: 10 });
    google.addSubscription(`inbox-${first.id}`);
    google.addSubscription(`dir-${first.id}`);
    const pubsub = google.client('mailroom');
    const m = startMailroom({
      store,
      identity,
      project: config.project,
      address: first.address,
      account: config.account,
      robot: config.robot,
      pubsub,
      tokens: TOKENS,
      inboxSubscription: `inbox-${first.id}`,
      directorySubscription: `dir-${first.id}`,
      certs,
      holder: 'mailroom',
      ...FAST,
    });
    try {
      await waitFor(() => store.getState('card-published') !== null, { timeoutMs: 5000, what: "the mailroom's card record" });
    } finally {
      await within(m.stop(), 5000, 'stop()');
    }
    assert.equal(pubsub.publishes.filter((p) => p.topic === 'directory').length, 1, 'the mailroom published the card');
    assert.deepEqual(JSON.parse(store.getState('card-published')), {
      project: config.project,
      address: first.address,
      account: config.robot ?? config.account,
      code,
      takes: 'long,jobs',
      version: PKG_VERSION,
    });
  } finally {
    store.close();
  }
  const mark = w.google.mark();
  const again = await runSetup({ harness: 'codex', ...w.deps() });
  assert.equal(again.ok, true, `second setup: ${JSON.stringify(again.problems)}`);
  assert.equal(again.card, 'fresh');
  assert.deepEqual(w.google.ops(w.google.since(mark), 'publish'), [], 'setup published nothing');
});

// ------------------------------------------------------------ the fallback
// startMailroom takes fallback
// (default 'main') and the receive loop routes with it; a notice no chat
// is routed to gets one audit line that says "no chat".

const noticeAudit = (store, idHex) => store.auditLog().filter((l) => l.id === idHex && l.direction === 'in');

test("startMailroom's fallback reaches the receive loop: a notice for kx is routed to boss's home chat, not logged as no chat", T, async (t) => {
  await withRooms(t, async ({ store, google, make }) => {
    befriendOn(store, A, B);
    const { setChat } = await import('../../core/chats.js');
    setChat(store, { chat: 'chat-boss', bot: 'boss', now: NOW });
    const room = make({ fallback: 'boss' });
    await active(room);
    const m = notice({ n: 1, toBot: 'kx', body: 'for kx' });
    await google.client('peer').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
    await waitFor(() => noticeAudit(store, m.idHex).length === 1, { timeoutMs: 3000, what: 'the notice to be stored' });
    assert.equal(noticeAudit(store, m.idHex)[0].result, 'stored');
    assert.deepEqual(listUnread(store, { chat: 'chat-boss', fallback: 'boss', now: NOW }).map((n) => n.body), ['for kx']);
  });
});

test('the mailroom logs one "no chat" line for a notice no chat is routed to (default fallback not set up)', T, async (t) => {
  await withRooms(t, async ({ store, google, make }) => {
    befriendOn(store, A, B);
    const { setChat } = await import('../../core/chats.js');
    setChat(store, { chat: 'chat-boss', bot: 'boss', now: NOW });
    const room = make();
    await active(room);
    const m = notice({ n: 1, toBot: 'kx', body: 'for kx' });
    await google.client('peer').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
    await waitFor(() => noticeAudit(store, m.idHex).length === 1, { timeoutMs: 3000, what: 'the notice to be stored' });
    assert.match(String(noticeAudit(store, m.idHex)[0].result), /no chat/);
    await waitFor(() => google.outstanding(INBOX) === 0, { timeoutMs: 3000, what: 'the acknowledgement' });
    assert.equal(noticeAudit(store, m.idHex).length, 1, 'one line');
  });
});

// startMailroom's
// fallback may be a function; the "no chat" audit line uses its current answer.
test('startMailroom with fallback as a function: a notice for kx stored while it says boss is routed; one stored after it says ghost is logged as no chat', T, async (t) => {
  await withRooms(t, async ({ store, google, make }) => {
    befriendOn(store, A, B);
    const { setChat } = await import('../../core/chats.js');
    setChat(store, { chat: 'chat-boss', bot: 'boss', now: NOW });
    let current = 'boss';
    const room = make({ fallback: () => current });
    await active(room);
    const m1 = notice({ n: 1, toBot: 'kx', body: 'for kx, 1' });
    await google.client('peer').publish('messages', [{ data: m1.pulled.data, attributes: m1.pulled.attributes }]);
    await waitFor(() => noticeAudit(store, m1.idHex).length === 1, { timeoutMs: 3000, what: 'the first notice to be stored' });
    assert.equal(noticeAudit(store, m1.idHex)[0].result, 'stored', 'boss/home holds it: no "no chat" line');
    current = 'ghost';
    const m2 = notice({ n: 2, toBot: 'kx', body: 'for kx, 2' });
    await google.client('peer').publish('messages', [{ data: m2.pulled.data, attributes: m2.pulled.attributes }]);
    await waitFor(() => noticeAudit(store, m2.idHex).length === 1, { timeoutMs: 3000, what: 'the second notice to be stored' });
    assert.match(String(noticeAudit(store, m2.idHex)[0].result), /no chat/, 'nobody holds ghost/home');
  });
});
