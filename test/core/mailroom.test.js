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
// 10).
//
// Time (2027-01-01): no real time decides a result. Before a test makes a
// store, a lease or a mailroom, it puts Date, setTimeout, setInterval and
// performance.now on a clock of its own, and moves it one millisecond at a
// time, with a few event-loop turns after each. So "this happens" is "after
// the clock moved by X it has happened", and "this does not happen" is checked
// at every millisecond of a span. Every test stops its mailrooms on that clock
// in a finally block, and fails when a stop is late or a call to Google comes
// after it. The only real time left is the safety limit of each test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { startMailroom } from '../../core/mailroom.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { enqueue, waitForResult } from '../../core/outbox.js';
import { readCard, getCard, storeCard } from '../../core/directory.js';
import { listUnread } from '../../core/notices.js';
import { scratch, keepsLease } from './helpers/procs.js';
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
// How long the fake Google holds an empty pull.
const EMPTY_WAIT_MS = 10;
// A stop waits at most for a pull in flight.
const STOP_MS = EMPTY_WAIT_MS;
// How far the clock goes on after the stops, to see that no call follows.
const AFTER_STOP_MS = 100;
const T = { timeout: 30_000 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the mailroom gets no access token from the test');
  },
};

// The real setImmediate, kept before a test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));

// Puts Date, setTimeout, setInterval and performance.now of this process on one
// clock that only the test moves (put back when the test ends). The product's
// named imports of setTimeout are on it too. Call it before the first store,
// lease or mailroom is made (2027-01-01).
function heldClock(t, now = NOW) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
  syncBuiltinESMExports();
  t.mock.method(performance, 'now', () => Date.now());
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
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
    async until(done, limitMs) {
      await clock.settle();
      for (let i = 0; i < limitMs && !done(); i += 1) await clock.advance(1);
      return Boolean(done());
    },
    // done() comes after exactly ms of the clock, and not a millisecond before.
    async exactly(ms, done, what) {
      await clock.settle();
      assert.equal(Boolean(done()), false, `${what}: already before the clock moved`);
      await clock.advance(ms - 1, (i) => assert.equal(Boolean(done()), false, `${what}: early, after ${i} of ${ms} ms`));
      await clock.advance(1);
      assert.equal(Boolean(done()), true, `${what}: not after ${ms} ms`);
    },
  };
  return clock;
}

// Stops the rooms while the clock moves on: a stop waits for a pull in
// flight, which ends on that clock. Says whether all of them have stopped,
// without an error, within STOP_MS.
async function stopOnClock(clock, rooms) {
  let running = rooms.length;
  let failed = 0;
  for (const r of rooms) {
    Promise.resolve()
      .then(() => r.m.stop())
      .then(() => { running -= 1; }, () => { running -= 1; failed += 1; });
  }
  return (await clock.until(() => running === 0, STOP_MS)) && failed === 0;
}

// Runs fn with a clock, a scratch store file, a fake Google and a mailroom
// maker; every mailroom made is stopped at the end, pass or fail.
async function withRooms(t, fn) {
  const clock = heldClock(t);
  const s = scratch(t, 'issue14-room-');
  const file = path.join(s.dir, 'store.db');
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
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
  let stopped = false;
  try {
    await fn({ clock, s, file, store, google, make });
  } finally {
    stopped = await stopOnClock(clock, rooms);
  }
  assert.equal(stopped, true, `every mailroom stops within ${STOP_MS} ms of the clock`);
  const calls = () => rooms.map((r) => r.pubsub.calls.length);
  const atStop = calls();
  await clock.advance(AFTER_STOP_MS, (ms) => assert.deepEqual(calls(), atStop, `no call to Google ${ms} ms after the stops`));
}

// A free lease is taken as the mailroom starts: the clock does not move.
const active = async (clock, room, what = 'the mailroom to be active') =>
  assert.equal(await clock.until(() => room.m.state === 'active', 0), true, what);

const pullsOf = (room, sub) => room.pubsub.calls.filter((c) => c.op === 'pull' && (!sub || c.sub === sub)).length;
const cardPublishes = (room) => room.pubsub.publishes.filter((p) => p.topic === 'directory');
const rowStatus = (store, id) => store.db.prepare('SELECT status FROM outbox WHERE request_id = ?').get(id)?.status;

// ------------------------------------------------------------ one mailroom

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

test('a mailroom takes the lease, becomes active, pulls inbox and directory, and publishes its card', T, async (t) => {
  await withRooms(t, async ({ clock, make }) => {
    const room = make();
    await active(clock, room);
    assert.ok(room.states.includes('active'), `onState got active (${room.states})`);
    assert.ok(room.m.lease instanceof Lease, 'lease is the Lease object');
    assert.equal(room.m.lease.held, true);
    assert.ok(pullsOf(room, INBOX) > 0 && pullsOf(room, DIR) > 0, 'pulls of inbox and directory at once');
    assert.equal(await clock.until(() => cardPublishes(room).length > 0, 1), true, 'the card to be published');
    const [{ messages }] = cardPublishes(room);
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].attributes, { v: '1', k: 'card', takes: 'long,jobs', heyfleet: PKG_VERSION });
    const card = readCard(messages[0]);
    assert.equal(card.id, idText(A.id));
    assert.equal(card.address, ADDRESS_A);
    assert.equal(card.account, ACCOUNT_A, 'label = account when no robot');
    // On through an empty pull and the gap after it, so that an error from a
    // pull's answer shows too (2027-01-01).
    const pulls = pullsOf(room, INBOX);
    await clock.advance(EMPTY_WAIT_MS + FAST.minEmptyGapMs);
    assert.ok(pullsOf(room, INBOX) > pulls, 'an empty pull was answered and the next one went out');
    assert.equal(room.errors.length, 0, `no errors: ${room.errors.map((e) => e.message)}`);
  });
});

test('with a robot, the card names the robot', T, async (t) => {
  await withRooms(t, async ({ clock, make }) => {
    const room = make({ robot: ROBOT });
    await active(clock, room);
    assert.equal(await clock.until(() => cardPublishes(room).length > 0, 1), true, 'the card to be published');
    assert.equal(readCard(cardPublishes(room)[0].messages[0]).account, ROBOT);
  });
});

test('the receive loop stores a notice from a friend and acknowledges it', T, async (t) => {
  await withRooms(t, async ({ clock, store, google, make }) => {
    befriendOn(store, A, B);
    // Notices are listed per receiving chat; a chat holds kq/home.
    const { setChat } = await import('../../core/chats.js');
    setChat(store, { chat: 'chat-kq', bot: 'kq', now: NOW });
    const room = make();
    await active(clock, room);
    const m = notice({ n: 1, body: 'build 41 is green' });
    await google.client('peer').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
    // The inbox pull in flight ends after the fake Google's empty wait and brings it.
    assert.equal(await clock.until(() => listUnread(store, { chat: 'chat-kq', now: NOW }).length === 1, EMPTY_WAIT_MS), true, 'the notice to be stored');
    assert.equal(listUnread(store, { chat: 'chat-kq', now: NOW })[0].body, 'build 41 is green');
    assert.equal(await clock.until(() => room.pubsub.calls.some((c) => c.op === 'acknowledge' && c.sub === INBOX), 0), true, 'the acknowledgement');
    assert.equal(google.outstanding(INBOX), 0, 'nothing left unacknowledged');
  });
});

test('the directory loop stores cards it pulls', T, async (t) => {
  await withRooms(t, async ({ clock, store, google, make }) => {
    const room = make();
    await active(clock, room);
    const { data, attributes } = cardOf(C);
    await google.client('peer').publish('directory', [{ data, attributes }]);
    assert.equal(await clock.until(() => getCard(store, { id: C.id }) !== null, EMPTY_WAIT_MS), true, "C's card to be stored");
    assert.equal(getCard(store, { id: C.id }).code, codeOf(C));
  });
});

// ------------------------------------------------------------ two mailrooms

// The lease ages and renews on the test's clock, so a process that stands still
// does not make a renewal late. The clock goes over twice takeoverMs: a first
// that does not renew, or renews too late, loses the lease. keepsLease moves it
// in 10 ms steps, and at each step it kicks the second, which on standby then
// tries for the lease once at that clock reading. The mailrooms' own waits and
// the fake Google's empty pulls run on it too, so the stop, the takeover, the
// 200 ms after it and the clean-up all pass on that clock, with no real time:
// a pull that the stopped mailroom makes later, on a timer, comes due in that
// window and shows (2027-01-01).
test('two mailrooms on one store: one is active, the other waits and takes over after the first stops', T, async (t) => {
  await withRooms(t, async ({ clock, store, make }) => {
    const one = make({ label: 'one' });
    await active(clock, one, 'the first mailroom to be active');
    const two = make({ label: 'two' });
    await keepsLease(t, store, one.m.lease, FAST.takeoverMs, { waiting: [two.m] });
    // The second was kicked at the last step: its next try of its own is
    // acquireEveryMs after this clock reading.
    const lastTry = Date.now();
    assert.equal(one.m.state, 'active');
    assert.equal(two.m.state, 'standby', 'the second stays on standby');
    assert.equal(two.pubsub.calls.length, 0, 'the standby mailroom never talks to Google');

    let pullsAtStop = null; // the first's pulls when its stop() resolved
    let stopError = null;
    one.m.stop().then(() => { pullsAtStop = pullsOf(one); }, (e) => { stopError = e; });
    assert.equal(await clock.until(() => pullsAtStop !== null || stopError !== null, STOP_MS), true, 'stop() ends on the test\'s clock');
    assert.equal(stopError, null, `stop() resolves: ${stopError?.message}`);
    assert.equal(one.m.state, 'stopped');
    const stillStopped = (when) => assert.equal(pullsOf(one), pullsAtStop, `the stopped mailroom pulls no more (${when})`);

    await clock.exactly(lastTry + FAST.acquireEveryMs - Date.now(), () => two.m.state === 'active', 'the second mailroom takes over');
    assert.ok(two.states.includes('active'));
    assert.ok(pullsOf(two) > 0, 'the second pulls');
    stillStopped('once the second has taken over');

    const twoBefore = pullsOf(two);
    await clock.advance(200, (ms) => stillStopped(`${ms} ms after the takeover`));
    assert.ok(pullsOf(two) > twoBefore, `the second goes on pulling: ${twoBefore} pulls, 200 ms later ${pullsOf(two)}`);

    assert.equal(await stopOnClock(clock, [one, two]), true, 'both mailrooms stop on the test\'s clock');
    stillStopped('after the clean-up');
  });
});

// The lease reads Date.now(), which the test holds: at exactly takeoverMs the
// quiet holder keeps its lease, 1 ms later the room takes it.
test('a mailroom whose lease holder went quiet takes over after takeoverMs', T, async (t) => {
  await withRooms(t, async ({ clock, s, file, make }) => {
    const other = openStore(file);
    s.onCleanup(() => other.close());
    const quiet = new Lease(other, { holder: 'quiet', takeoverMs: 300, renewMs: 60_000 });
    assert.equal(quiet.tryAcquire(), true);
    try {
      let refused = 0;
      // A try at every millisecond, so the one that wins is the first that may.
      const room = make({ acquireEveryMs: 1, onWorks: () => { refused += 1; } });
      const standsBy = (when) => {
        assert.equal(room.m.state, 'standby', `a fresh lease held by another holder is not taken (${when})`);
        assert.equal(room.pubsub.calls.length, 0, `no call to Google (${when})`);
      };
      await clock.settle();
      standsBy('at once');
      await clock.advance(FAST.takeoverMs, (ms) => standsBy(`${ms} ms after the holder went quiet`));
      assert.equal(refused, FAST.takeoverMs + 1, 'a refused try at each millisecond, the last one at exactly takeoverMs');
      for (let i = 0; i < 3; i += 1) {
        room.m.kick();
        await clock.settle();
      }
      assert.equal(refused, FAST.takeoverMs + 4, 'and three more tries at exactly takeoverMs');
      standsBy('at exactly takeoverMs');
      await clock.advance(1);
      assert.equal(room.m.state, 'active', 'the take-over of the quiet holder, 1 ms after takeoverMs');
    } finally {
      quiet.release();
    }
  });
});

test('a mailroom whose lease is taken over goes to standby, stops pulling and publishing, and takes the lease back when it is free', T, async (t) => {
  await withRooms(t, async ({ clock, s, file, store, make }) => {
    let tries = 0; // each time the room finds the lease held by another, and each answered pull
    const room = make({ onWorks: () => { tries += 1; } });
    await active(clock, room);
    assert.ok(pullsOf(room) > 0, 'pulls');
    await clock.advance(1); // the card goes out before the take-over
    assert.equal(cardPublishes(room).length, 1, 'set-up: the card went out');

    const other = openStore(file);
    s.onCleanup(() => other.close());
    // takeoverMs 0 takes the lease from a live holder; renewMs 20 keeps it.
    const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    try {
      await clock.advance(1); // takeoverMs 0 takes a heartbeat from before now, not one from now
      assert.equal(intruder.tryAcquire(), true, 'the intruder takes the lease');
      const pulls = pullsOf(room);
      const publishes = room.pubsub.publishes.length;
      // The pull in flight ends, and its lease check stops the mailroom.
      assert.equal(await clock.until(() => room.m.state === 'standby', EMPTY_WAIT_MS), true, 'the mailroom to go to standby');
      assert.deepEqual(room.states, ['standby', 'active', 'standby'], `onState got standby (${room.states})`);
      const id = enqueue(store, { kind: 'zzz', payload: {} });
      room.m.kick();
      const triesBefore = tries;
      // 600 ms on the lease clock in 10 ms steps; at each step the room on
      // standby is kicked and tries for the lease once (2027-01-01).
      await keepsLease(t, store, intruder, FAST.takeoverMs, { waiting: [room.m] });
      assert.ok(tries - triesBefore >= (2 * FAST.takeoverMs) / 10, `the room on standby goes on trying: ${tries - triesBefore} tries`);
      assert.equal(pullsOf(room), pulls, 'no pull while on standby');
      assert.equal(room.pubsub.publishes.length, publishes, 'no publish while on standby');
      // One look: waitForResult counts its timeout on Date, which stands still.
      assert.deepEqual(await waitForResult(store, id, { timeoutMs: 0 }), { status: 'timeout' }, 'no outbox result while on standby');
      assert.equal(room.m.state, 'standby');
      intruder.release();
      // The room was kicked at the last step: its next try is acquireEveryMs later.
      await clock.exactly(FAST.acquireEveryMs, () => room.m.state === 'active', 'the mailroom takes the lease back');
      assert.deepEqual(await waitForResult(store, id, { timeoutMs: 0 }), {
        status: 'done',
        result: { status: 'not-sent', reason: 'unknown request kind' },
      }, 'the outbox row');
    } finally {
      intruder.release();
    }
  });
});

// ------------------------------------------------------------ the outbox

test('kick() drains the outbox at once', T, async (t) => {
  await withRooms(t, async ({ clock, store, make }) => {
    const room = make({ pollMs: 60_000, retryMs: 60_000 });
    await active(clock, room);
    await clock.advance(100); // the first drain is over and the outbox waits
    const id = enqueue(store, { kind: 'zzz', payload: {} });
    room.m.kick();
    await clock.settle(); // the clock stands still: only the kick can drain
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 0 }), {
      status: 'done',
      result: { status: 'not-sent', reason: 'unknown request kind' },
    });
  });
});

test('a row written by another process is drained by polling, with no kick', T, async (t) => {
  await withRooms(t, async ({ clock, store, make }) => {
    const room = make({ retryMs: 60_000 });
    await active(clock, room);
    await clock.advance(100); // the outbox looks every 20 ms, the last time just now
    const id = enqueue(store, { kind: 'zzz', payload: {} });
    await clock.exactly(FAST.pollMs, () => rowStatus(store, id) === 'done', 'the next poll drains the row');
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 0 }), {
      status: 'done',
      result: { status: 'not-sent', reason: 'unknown request kind' },
    });
  });
});

test('a deferred row is retried every retryMs: an add waits for its card, then the hello goes out', T, async (t) => {
  await withRooms(t, async ({ clock, store, make }) => {
    const retryMs = 100;
    const room = make({ pollMs: 60_000, retryMs });
    await active(clock, room);
    // Each try of the add looks the card up by its code, once.
    let lookups = 0;
    const prepare = room.store.db.prepare.bind(room.store.db);
    room.store.db.prepare = (sql, ...args) => {
      if (sql === 'SELECT data FROM cards') lookups += 1;
      return prepare(sql, ...args);
    };
    const id = enqueue(store, { kind: 'add', payload: { code: codeOf(C) } });
    room.m.kick();
    await clock.settle();
    assert.equal(lookups, 1, 'tried at once');
    // Watched for four and a half retries: the card comes half way between two
    // tries, and the row is done at the next one, not before (2027-01-01).
    const watched = 4.5 * retryMs;
    await clock.advance(watched, (ms) => {
      assert.equal(lookups, 1 + Math.floor(ms / retryMs), `one more try each retryMs, ${ms} ms in`);
      assert.equal(rowStatus(store, id), 'pending', `still deferred, ${ms} ms in`);
    });
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 0 }), { status: 'timeout' }, 'deferred while no card is stored');
    storeCard(store, cardOf(C).card);
    await clock.exactly(5 * retryMs - watched, () => rowStatus(store, id) === 'done', 'the next retry finds the card');
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 0 }), {
      status: 'done',
      result: { status: 'added', id: idText(C.id), address: 'owner/mac-c/orca', account: ACCOUNT_C },
    });
    assert.ok(
      room.pubsub.publishes.some((p) => p.topic === 'messages' && p.messages[0].attributes.k === 'hello' && p.messages[0].attributes.to === idText(C.id)),
      'the hello to C is published in the same drain',
    );
  });
});

// ------------------------------------------------------------ stop and errors

test('stop() ends the loops, releases the lease at once, and kick() after it does nothing', T, async (t) => {
  await withRooms(t, async ({ clock, s, file, store, make }) => {
    const room = make();
    await active(clock, room);
    assert.ok(pullsOf(room) > 0, 'pulls');
    let ended = null;
    room.m.stop().then(() => { ended = 'stopped'; }, (error) => { ended = error; });
    assert.equal(store.db.prepare('SELECT holder FROM lease WHERE one = 1').get().holder, null, 'released before anything else ends');
    assert.equal(await clock.until(() => ended !== null, STOP_MS), true, 'stop() ends');
    assert.equal(ended, 'stopped');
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
    let clockRan = false;
    // Watched for 350 ms, so that a late pull or drain shows (2027-01-01).
    setTimeout(() => { clockRan = true; }, 350);
    await clock.advance(350, (ms) => {
      assert.equal(pullsOf(room), pulls, `no pull after stop, ${ms} ms in`);
      assert.equal(room.m.state, 'stopped', `still stopped, ${ms} ms in`);
      assert.equal(rowStatus(store, id), 'pending', `nothing drained, ${ms} ms in`);
    });
    assert.equal(clockRan, true, 'a timer of 350 ms, set after the stop, went off in that span');
    assert.deepEqual(await waitForResult(store, id, { timeoutMs: 0 }), { status: 'timeout' }, 'nothing drained after stop');
  });
});

test('errors that are not a lost lease go to onError and the loops go on', T, async (t) => {
  await withRooms(t, async ({ clock, make }) => {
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
    const pulls = () => [pullsOf(room, INBOX), pullsOf(room, DIR)];
    await active(clock, room);
    assert.ok(room.errors.some((e) => e.message === 'inbox pull broke'), 'the inbox error in onError');
    assert.ok(room.errors.some((e) => e.message === 'directory pull broke'), 'the directory error in onError');
    assert.deepEqual(pulls(), [1, 1]);
    // Each loop pauses 1 s after its first error.
    await clock.advance(999, (ms) => assert.deepEqual(pulls(), [1, 1], `paused, ${ms} ms in`));
    await clock.advance(1);
    // The directory's second pull finds the mailroom's own card, published
    // while it paused, so it pulls once more at once.
    assert.deepEqual(pulls(), [2, 3], 'both loops go on after 1 s');
    // Then an empty pull and the gap after it.
    const round = EMPTY_WAIT_MS + FAST.minEmptyGapMs;
    await clock.advance(round - 1, (ms) => assert.deepEqual(pulls(), [2, 3], `${ms} ms after that`));
    await clock.advance(1);
    assert.deepEqual(pulls(), [3, 4], 'and again after the empty pull and its gap');
    assert.equal(room.m.state, 'active');
    assert.ok(room.errors.every((e) => e?.code !== 'HEYFLEET_LEASE_LOST'), 'no lost-lease error reported');
    assert.deepEqual(room.errors.map((e) => e.message).sort(), ['directory pull broke', 'inbox pull broke'], 'each error once');
  });
});

// ------------------------------------------------------------ the card record

test('the card the mailroom publishes is recorded as { project, address, account: label, code, takes }', T, async (t) => {
  await withRooms(t, async ({ clock, store, make }) => {
    const room = make({ robot: ROBOT });
    await active(clock, room);
    assert.equal(await clock.until(() => store.getState('card-published') !== null, 1), true, 'the card record');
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
  // From the real time: the fake gcloud runs in a process of its own, which
  // dates its token by the real clock. Setup waits for it as it is, with the
  // test's clock standing still (2027-01-01).
  const clock = heldClock(t, Date.now());
  // Setup gives each run of gcloud 30 s of real time. Lifted here, so that no
  // busy machine decides setup's answer; the test's own limit ends a hang.
  const execFile = childProcess.execFile;
  const unbounded = t.mock.method(childProcess, 'execFile', (file, args, options, done) => execFile(file, args, { ...options, timeout: 0 }, done));
  syncBuiltinESMExports();
  t.after(() => {
    unbounded.mock.restore();
    syncBuiltinESMExports();
  });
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

    const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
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
    let stopped = false;
    try {
      assert.equal(await clock.until(() => store.getState('card-published') !== null, 1), true, "the mailroom's card record");
    } finally {
      stopped = await stopOnClock(clock, [{ m }]);
    }
    assert.equal(stopped, true, `stop() ends within ${STOP_MS} ms of the clock`);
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
  await withRooms(t, async ({ clock, store, google, make }) => {
    befriendOn(store, A, B);
    const { setChat } = await import('../../core/chats.js');
    setChat(store, { chat: 'chat-boss', bot: 'boss', now: NOW });
    const room = make({ fallback: 'boss' });
    await active(clock, room);
    const m = notice({ n: 1, toBot: 'kx', body: 'for kx' });
    await google.client('peer').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
    assert.equal(await clock.until(() => noticeAudit(store, m.idHex).length === 1, EMPTY_WAIT_MS), true, 'the notice to be stored');
    assert.equal(noticeAudit(store, m.idHex)[0].result, 'stored');
    assert.deepEqual(listUnread(store, { chat: 'chat-boss', fallback: 'boss', now: NOW }).map((n) => n.body), ['for kx']);
  });
});

test('the mailroom logs one "no chat" line for a notice no chat is routed to (default fallback not set up)', T, async (t) => {
  await withRooms(t, async ({ clock, store, google, make }) => {
    befriendOn(store, A, B);
    const { setChat } = await import('../../core/chats.js');
    setChat(store, { chat: 'chat-boss', bot: 'boss', now: NOW });
    const room = make();
    await active(clock, room);
    const m = notice({ n: 1, toBot: 'kx', body: 'for kx' });
    await google.client('peer').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
    assert.equal(await clock.until(() => noticeAudit(store, m.idHex).length === 1, EMPTY_WAIT_MS), true, 'the notice to be stored');
    assert.match(String(noticeAudit(store, m.idHex)[0].result), /no chat/);
    assert.equal(await clock.until(() => google.outstanding(INBOX) === 0, 0), true, 'the acknowledgement');
    assert.equal(noticeAudit(store, m.idHex).length, 1, 'one line');
  });
});

// startMailroom's
// fallback may be a function; the "no chat" audit line uses its current answer.
test('startMailroom with fallback as a function: a notice for kx stored while it says boss is routed; one stored after it says ghost is logged as no chat', T, async (t) => {
  await withRooms(t, async ({ clock, store, google, make }) => {
    befriendOn(store, A, B);
    const { setChat } = await import('../../core/chats.js');
    setChat(store, { chat: 'chat-boss', bot: 'boss', now: NOW });
    let current = 'boss';
    const room = make({ fallback: () => current });
    await active(clock, room);
    // Within one empty pull and the gap after it, whenever it is published.
    const round = EMPTY_WAIT_MS + FAST.minEmptyGapMs;
    const m1 = notice({ n: 1, toBot: 'kx', body: 'for kx, 1' });
    await google.client('peer').publish('messages', [{ data: m1.pulled.data, attributes: m1.pulled.attributes }]);
    assert.equal(await clock.until(() => noticeAudit(store, m1.idHex).length === 1, round), true, 'the first notice to be stored');
    assert.equal(noticeAudit(store, m1.idHex)[0].result, 'stored', 'boss/home holds it: no "no chat" line');
    current = 'ghost';
    const m2 = notice({ n: 2, toBot: 'kx', body: 'for kx, 2' });
    await google.client('peer').publish('messages', [{ data: m2.pulled.data, attributes: m2.pulled.attributes }]);
    assert.equal(await clock.until(() => noticeAudit(store, m2.idHex).length === 1, round), true, 'the second notice to be stored');
    assert.match(String(noticeAudit(store, m2.idHex)[0].result), /no chat/, 'nobody holds ghost/home');
  });
});
