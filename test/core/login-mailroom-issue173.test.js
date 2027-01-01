// Tests of a Google login that ran out, the mailroom's side:
// core/login.js and core/mailroom.js startMailroom({ loginTries, onLogin }).
//
// Requirement: openspec/specs/
//   message-delivery/spec.md "A Google login that ran out is shown" (all
//   scenarios).
//
// Stores and leases are real, in a scratch folder. Google is the in-memory fake
// behind a gate that plays "gcloud gives no token" (helpers/login-issue173.js),
// or the real Pub/Sub client with a stand-in for gcloud and a server on
// 127.0.0.1.
//
// Time (2027-01-01): no real time decides a result here. Until then these
// tests slept through the real pauses after failed pulls and bounded each wait
// by the wall clock, so that a busy machine could decide them. Now each test
// puts Date, setTimeout, setInterval and performance.now on one clock that only
// it moves, before any store, lease or mailroom exists, and moves it one
// millisecond at a time. "X happens at N ms", counted from the start of the
// test, means: not at any millisecond before N, and there at N. "X does not
// happen" is checked at every millisecond of a span, next to something that did
// happen in that span. The clock stands still while a call is on its way to
// gcloud or to the local server: that is real work, waited for as an event. The
// only real time left is the safety bound of such a wait (a monotonic clock and
// a count of looks, helpers/procs.js waitFor) and the limit of each test.
// The times rest on the timing of the runner and its lease: a pull that fails
// is tried again after 1, 2, 4, 8 ... s; an empty pull is followed by
// minEmptyGapMs (the message clock stands still at NOW here, so always by the
// whole gap); the lease is renewed every renewMs; a standby tries for it every
// acquireEveryMs; and the fake Google holds an empty pull for EMPTY_WAIT_MS.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { startMailroom } from '../../core/mailroom.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { createTools } from '../../core/tools.js';
import { createPubSub } from '../../core/pubsub.js';
import { createTokenHelper } from '../../core/gcloud-tokens.js';
import { captureProcessVersion } from '../../core/version.js';
import { scratch, waitFor } from './helpers/procs.js';
import { A, B, NOW, ACCOUNT_A, certs } from './helpers/messages.js';
import { idText, befriendOn } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { localGoogle, PROJECT } from './helpers/google-http.js';
import {
  LOGIN_KEY, PROBLEM, ENDED, STARTED, STEADY, NO_TOKENS, ACCOUNT, MARKER,
  loginKey, writeKey, removeKey, gated, standInGcloud,
} from './helpers/login-issue173.js';

const INBOX = `inbox-${idText(A.id)}`;
const DIR = `dir-${idText(A.id)}`;
// Only a safety limit: a run that it stops has no result.
const T = { timeout: 180_000 };
const POSIX = { ...T, skip: process.platform === 'win32' ? 'the stand-in for gcloud is a shell script' : false };

const START = [PROBLEM, STARTED];
const END = [null, ENDED];

// How long the fake Google holds an empty pull, and so how long a stop may wait
// for one in flight.
const EMPTY_WAIT_MS = 10;
// Beyond any pause that a mailroom of these tests can have pending.
const LONG_AFTER_MS = 60_000;

// The real timers, kept before a test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const realSetTimeout = setTimeout;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const realPause = () => new Promise((resolve) => realSetTimeout(resolve, 1));

// Waits for real work (a child process, a socket) to end. The bound only stops
// a hang.
const realWork = (done, what) =>
  waitFor(done, { timeoutMs: 30_000, what, pause: realPause }).catch((error) => assert.fail(error.message));

// fetch takes setTimeout and clearTimeout from the global at each call, and
// keeps some of its timers beyond a test. The mock's clear takes a timer of an
// earlier test's clock for one of its own, and removes whichever timer of this
// clock has the same place in line. So after enable(), a clear of a timer that
// this clock did not make does nothing. Returns what puts the mock's own
// functions back (2027-01-01).
function clearOwnTimersOnly() {
  const mocked = { setTimeout, setInterval, clearTimeout, clearInterval };
  const own = new WeakSet();
  for (const [set, clear] of [['setTimeout', 'clearTimeout'], ['setInterval', 'clearInterval']]) {
    globalThis[set] = (...args) => {
      const timer = mocked[set](...args);
      own.add(timer);
      return timer;
    };
    globalThis[clear] = (timer) => {
      if (own.has(timer)) mocked[clear](timer);
    };
  }
  return () => Object.assign(globalThis, mocked);
}

// The runs of a stand-in for gcloud that a signal ended.
const signalled = (runs) => runs.map(({ child }) => child.signalCode).filter(Boolean);
const NO_SIGNAL = 'a signal ended a run of gcloud: that is no login outcome';

// Puts Date, setTimeout, setInterval and performance.now of this process on a
// clock that only the test moves.
function ownClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: NOW });
  syncBuiltinESMExports(); // the product's named imports from node:timers/promises too
  const restore = clearOwnTimersOnly();
  t.mock.method(performance, 'now', () => Date.now());
  const clock = {
    wire: 0, // calls that are on their way to gcloud or to a local server
    runs: [], // the runs of a stand-in for gcloud, see standIn() in world()
    now: () => Date.now() - NOW, // ms that the test has moved the clock
    // Puts the real timers back.
    end() {
      restore();
      t.mock.timers.reset();
      syncBuiltinESMExports();
    },
    // Lets all that is due run, without moving the clock.
    async settle() {
      do {
        if (clock.wire !== 0) await realWork(() => clock.wire === 0, 'gcloud and the local server');
        for (let i = 0; i < 4; i += 1) {
          t.mock.timers.tick(0);
          await turn();
        }
      } while (clock.wire !== 0);
      assert.deepEqual(signalled(clock.runs), [], NO_SIGNAL); // before anything is judged
    },
    // Moves the clock by ms, one millisecond at a time; after each one, when all
    // that it started has run, calls each().
    async advance(ms, each = () => {}) {
      for (let i = 0; i < ms; i += 1) {
        t.mock.timers.tick(1);
        await clock.settle();
        each();
      }
    },
    // done() becomes true at `at` ms, and at no millisecond before; each() is
    // called at every one before.
    async happensAt(at, done, what, each = () => {}) {
      const notYet = () => {
        assert.equal(Boolean(done()), false, `${what}: already at ${clock.now()} ms, due at ${at} ms`);
        each();
      };
      await clock.settle();
      assert.ok(clock.now() < at, `${what}: the clock is at ${clock.now()} ms, not before ${at} ms`);
      notYet();
      await clock.advance(at - 1 - clock.now(), notYet);
      await clock.advance(1);
      assert.equal(Boolean(done()), true, `${what}: not there at ${at} ms`);
    },
    // Moves the clock by at most ms until `promise` settles; gives its value.
    async within(promise, ms, what) {
      let out = null;
      promise.then((value) => { out = { value }; }, (error) => { out = { error }; });
      await clock.settle();
      for (let i = 0; i < ms && !out; i += 1) await clock.advance(1);
      assert.ok(out, `${what} did not finish within ${ms} ms of the clock`);
      if (out.error) throw out.error;
      return out.value;
    },
  };
  return clock;
}

// The real Pub/Sub client, one attempt for each request. Its deadline for a
// request would run on the real clock (AbortSignal.timeout), which must decide
// nothing here, so it gets one that never fires; a request that hangs runs into
// the bound of realWork (2027-01-01).
const realClient = (tokens, endpoint) =>
  createPubSub({ project: PROJECT, account: ACCOUNT, tokens, endpoint, attempts: 1, timeoutSignal: () => new AbortController().signal });

// A real client, with each call noted, and counted as on the wire until it ends.
function onTheWire(client, clock, note) {
  const counted = (op) => async (name, ...rest) => {
    note(op, name);
    clock.wire += 1;
    try {
      return await client[op](name, ...rest);
    } finally {
      clock.wire -= 1;
    }
  };
  return Object.fromEntries(['publish', 'pull', 'acknowledge', 'seek'].map((op) => [op, counted(op)]));
}

// The one clock of a test, and all that ends with it.
const benches = new WeakMap();
function bench(t) {
  if (!benches.has(t)) benches.set(t, { clock: ownClock(t), rooms: [], releases: [], leases: [], stores: [], cleans: false });
  return benches.get(t);
}

// Stops every mailroom on the test's clock, and checks that none pulls later.
async function tearDown(t, { clock, rooms, releases, leases, stores }) {
  try {
    for (const release of releases) release(); // first: a stop waits for a token that a test holds back
    await clock.within(Promise.all(rooms.map((r) => r.m.stop())), EMPTY_WAIT_MS, 'stop()');
    for (const lease of leases) lease.release();
    const pulls = () => rooms.map((r) => r.count('pull'));
    const atStop = pulls();
    await clock.advance(50, () => assert.deepEqual(pulls(), atStop, 'a stopped mailroom pulls no more'));
    t.mock.timers.tick(LONG_AFTER_MS);
    await clock.settle();
    assert.deepEqual(pulls(), atStop, 'a stopped mailroom pulls no more, however late');
  } finally {
    for (const lease of leases) lease.release();
    for (const store of stores) store.close();
    clock.end();
  }
}

// Kills any run of a stand-in for gcloud that is left at the end of a test, and
// fails the test for it, as for one that a signal ended.
async function endRuns({ clock }) {
  const left = clock.runs.filter((run) => !run.over);
  for (const { child } of left) child.kill('SIGKILL');
  await realWork(() => left.every((run) => run.over), 'the end of a run of gcloud');
  clock.unmock?.();
  assert.equal(left.length, 0, 'a run of gcloud was left at the end of the test');
  assert.deepEqual(signalled(clock.runs), [], NO_SIGNAL);
}

// One scratch store and a maker of mailrooms on it, each with a connection of
// its own, as another process has.
function world(t) {
  const b = bench(t);
  const { clock } = b;
  const s = scratch(t, 'issue173-room-');
  if (!b.cleans) {
    b.cleans = true;
    s.onCleanup(() => endRuns(b)); // the last opened is closed first: after tearDown
    s.onCleanup(() => tearDown(t, b));
  }
  const file = path.join(s.dir, 'store.db');
  const open = () => {
    const store = openStore(file);
    b.stores.push(store);
    return store;
  };
  const store = open();
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(INBOX);
  google.addSubscription(DIR);

  // gate: see gated(). pubsub: a real client instead of the gated fake.
  // asked: each call to Google, noted when it is made, with the clock's reading.
  // logins: each onLogin call as [problem, line]; at: the inbox pulls tried by then.
  const make = ({ gate = () => false, hang, hooks, pubsub, ...over } = {}) => {
    const fake = google.client('room', hooks);
    const room = { logins: [], at: [], errors: [], asked: [], atGoogle: fake.calls };
    const note = (op, name) => room.asked.push({ op, name, ms: clock.now() });
    room.pubsub = pubsub
      ? onTheWire(pubsub, clock, note)
      : gated(fake, (op, name, n) => {
        note(op, name);
        return gate(op, name, n);
      }, { hang });
    room.count = (op, name) => room.asked.filter((x) => x.op === op && (name === undefined || x.name === name)).length;
    room.inbox = () => room.count('pull', INBOX);
    room.pulledAt = () => room.asked.filter((x) => x.op === 'pull' && x.name === INBOX).map((x) => x.ms);
    room.m = startMailroom({
      store: open(),
      identity: A,
      project: PROJECT,
      address: 'owner/mac-a/claude-code',
      account: ACCOUNT_A,
      pubsub: room.pubsub,
      tokens: NO_TOKENS,
      inboxSubscription: INBOX,
      directorySubscription: DIR,
      certs,
      clock: () => NOW,
      ...STEADY,
      loginTries: 2,
      onError: (e) => room.errors.push(e),
      onLogin: (...args) => {
        room.logins.push(args);
        room.at.push(room.inbox());
      },
      ...over,
    });
    b.rooms.push(room);
    // The first card refresh is a 0 ms timer. Run now, its token is asked for
    // with those of the first pulls, so that they share one run of gcloud
    // however fast that run is.
    t.mock.timers.tick(0);
    return room;
  };

  // The tools of a chat that sends to B through this mailroom.
  const sender = (room) => {
    befriendOn(store, A, B);
    const tools = createTools({
      store, identity: A, address: 'owner/mac-a/claude-code', account: ACCOUNT_A,
      submitTimeoutMs: 10_000, pollMs: 10, clock: () => NOW, kick: () => room.m.kick(),
    });
    return (body) => tools.send({ from: 'kq-a', reply_to: 'owner/mac-a/claude-code/kq-a', to: 'owner/mac-b/codex/kq', body });
  };

  // Takes the lease from whoever holds it, and keeps it until release().
  // takeoverMs 0 takes a heartbeat from before now, not one from now, so the
  // clock moves a millisecond first, or two when the holder renews just then.
  const intruder = async () => {
    const lease = new Lease(open(), { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    b.leases.push(lease);
    await clock.advance(1);
    if (lease.tryAcquire()) return lease;
    await clock.advance(1);
    assert.equal(lease.tryAcquire(), true, 'the intruder takes the lease');
    return lease;
  };

  // The witness after a span in standby, which began at `since`: the runner is
  // still there, and takes the freed lease at its next try.
  const comesBack = async (room, other, since) => {
    other.release();
    const tries = Math.floor((clock.now() - since) / STEADY.acquireEveryMs) + 1;
    await clock.happensAt(since + tries * STEADY.acquireEveryMs, () => room.m.state === 'active', 'the standby takes the free lease');
  };

  // A token lookup that the test holds back; the clean-up ends it with `value`.
  const hold = (value) => {
    const waiting = Promise.withResolvers();
    b.releases.push(() => waiting.resolve(value));
    return waiting;
  };
  // A stand-in for gcloud. The product gives each run of it a deadline on the
  // real clock, which must decide nothing here, so it runs with that switched
  // off, as in test/core/gcloud-tokens.test.js; a run that hangs ends at a
  // bound of the test. Each run is kept: see NO_SIGNAL and endRuns()
  // (2027-01-01).
  const standIn = (...modes) => {
    const gcloud = standInGcloud(s.dir, ...modes);
    const { execFile } = childProcess;
    const mocked = t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
      const child = execFile(file, args, { ...options, timeout: 0 }, callback);
      const run = { child, over: false };
      child.once('close', () => { run.over = true; });
      clock.runs.push(run);
      return child;
    });
    syncBuiltinESMExports(); // the product's named import of execFile too
    clock.unmock = () => {
      mocked.mock.restore();
      syncBuiltinESMExports();
    };
    return gcloud;
  };
  return { clock, s, store, make, sender, intruder, comesBack, hold, standIn };
}

const tokenErrors = (room) => room.errors.filter((e) => e?.name === 'TokenError').map((e) => e.message);

function nothingShown(room, store) {
  assert.deepEqual(room.logins, [], 'onLogin was not called');
  assert.equal(loginKey(store), null, 'no key in the store');
  assert.deepEqual(tokenErrors(room), [], 'no failed try reached onError');
}

// One test at a time: the mock clock belongs to the whole process.
describe('a Google login that ran out: the mailroom', () => {
  // -------------------------------------------------------- core/login.js

  test('core/login.js: the key, the sentence, and loginProblem while the key is there', T, async (t) => {
    const login = await import('../../core/login.js');
    const { store } = world(t);
    assert.equal(login.LOGIN_KEY, LOGIN_KEY);
    assert.equal(login.LOGIN_PROBLEM, PROBLEM);
    assert.equal(login.loginProblem(store), null);
    writeKey(store);
    assert.equal(login.loginProblem(store), PROBLEM);
    store.setState(LOGIN_KEY, '0');
    assert.equal(login.loginProblem(store), PROBLEM, 'only the presence of the key has a meaning');
    removeKey(store);
    assert.equal(login.loginProblem(store), null);
  });

  // -------------------------------------------------------- the start

  test('Login ran out overnight, with the default limit: four failed inbox pulls show nothing, the fifth starts the failure', T, async (t) => {
    const { clock, store, make } = world(t);
    const room = make({ gate: () => true, loginTries: undefined });
    // Pulls after pauses of 1, 2, 4 and 8 s: at 0, 1, 3, 7 and 15 s.
    await clock.happensAt(7000, () => room.inbox() >= 4, 'the fourth inbox pull', () => nothingShown(room, store));
    await clock.happensAt(15_000, () => room.logins.length > 0, 'the start of the failure', () => {
      assert.equal(room.inbox(), 4);
      nothingShown(room, store);
    });
    assert.deepEqual(room.logins, [START]);
    assert.deepEqual(room.at, [5], 'at the fifth inbox pull');
    assert.deepEqual(room.pulledAt(), [0, 1000, 3000, 7000, 15_000]);
    assert.notEqual(loginKey(store), null, 'the key is in the store');
  });

  test('many more failed tries give no second line and nothing to onError; the key holds a time as text', T, async (t) => {
    const { clock, store, make } = world(t);
    const room = make({ gate: () => true });
    await clock.happensAt(1000, () => room.logins.length >= 1, 'the start of the failure');
    assert.deepEqual(room.at, [2], 'loginTries inbox pulls');
    assert.match(String(loginKey(store)), /^\d{10,}$/);
    const oneLine = () => {
      assert.deepEqual(room.logins, [START], 'one line');
      assert.deepEqual(room.errors, [], 'no TokenError from the inbox, the directory or the card');
      assert.notEqual(loginKey(store), null);
      assert.equal(room.m.state, 'active');
    };
    // Three more, after 2, 4 and 8 s; the directory fails as often.
    await clock.happensAt(3000, () => room.inbox() >= 3, 'the third inbox pull', oneLine);
    await clock.happensAt(7000, () => room.inbox() >= 4, 'the fourth inbox pull', oneLine);
    await clock.happensAt(15_000, () => room.inbox() >= 5, 'the fifth inbox pull', oneLine);
    oneLine();
    assert.equal(room.count('pull', DIR), 5, 'the directory failed as often');
    assert.ok(room.count('publish', 'directory') >= 1, 'the card was tried');
  });

  // -------------------------------------------------------- too few tries

  test('One gcloud call fails: a success in between starts the count again, so single failures never add up', T, async (t) => {
    const { clock, store, make } = world(t);
    // Inbox pulls 1, 3, 5 get no token; the directory and the card never do, so
    // only the inbox pulls between them had one.
    const room = make({ gate: (op, name, n) => (name === INBOX ? n <= 5 && n % 2 === 1 : true) });
    await clock.happensAt(3100, () => room.inbox() >= 8, 'the eighth inbox pull', () => nothingShown(room, store));
    nothingShown(room, store);
    assert.deepEqual(room.pulledAt(), [0, 1000, 1020, 2030, 2050, 3060, 3080, 3100]);
  });

  test('one gcloud run that the inbox, the directory and the card share is one try', POSIX, async (t) => {
    const { clock, store, make, standIn } = world(t);
    const google = await localGoogle(t);
    const gcloud = standIn('fail', 'ok');
    const helper = createTokenHelper({ command: gcloud.command });
    let refused = 0;
    const tokens = {
      ...helper,
      accessToken: (args) =>
        helper.accessToken(args).catch((error) => {
          refused += 1;
          throw error;
        }),
    };
    const room = make({ pubsub: realClient(tokens, google.endpoint) });
    await clock.settle();
    assert.deepEqual(gcloud.runs(), ['fail']);
    assert.equal(refused, 3, 'the inbox, the directory and the card shared the failed run');
    await clock.happensAt(1000, () => google.count('pull') > 0, 'the first pulls that reach Google', () => {
      assert.deepEqual(gcloud.runs(), ['fail']);
      nothingShown(room, store);
    });
    assert.equal(google.count('pull'), 2, 'the inbox and the directory');
    await clock.happensAt(1010, () => google.count('pull') >= 4, 'four pulls that reach Google', () => nothingShown(room, store));
    assert.deepEqual(gcloud.runs(), ['fail', 'ok']);
    assert.equal(refused, 3, `the failed run was shared by ${refused} requests`);
    nothingShown(room, store);
  });

  test('a request of another loop that has a token starts the count again: with the directory working, a failing inbox pull alone shows nothing', T, async (t) => {
    const { clock, store, make } = world(t);
    const room = make({ gate: (op, name) => name === INBOX });
    const nothing = () => nothingShown(room, store);
    await clock.happensAt(3000, () => room.inbox() >= 3, 'the third inbox pull', nothing);
    await clock.happensAt(7000, () => room.inbox() >= 4, 'the fourth inbox pull', nothing);
    nothing();
    assert.ok(room.count('pull', DIR) > 100, 'the directory was read all along');
  });

  test('failures of the directory pull, the card and sent notices never start it', T, async (t) => {
    const { clock, store, make, sender } = world(t);
    // The inbox pull has its token and waits at Google, as a long poll does.
    const room = make({ gate: (op, name) => name !== INBOX, hang: INBOX });
    const send = sender(room);
    const quiet = () => {
      assert.equal(room.inbox(), 1);
      nothingShown(room, store);
    };
    for (let n = 0; n < 3; n += 1) {
      const out = await clock.within(send(`n ${n}`), 10, 'the send');
      assert.equal(out.reason, 'could not get a Google token');
      assert.equal(
        out.text,
        `not sent: could not get a Google token\nreceiver version: Heyfleet ${captureProcessVersion()} (unverified, as far as Heyfleet knows)\nid: ${out.messageId}`,
      );
      quiet();
    }
    await clock.happensAt(3000, () => room.count('pull', DIR) >= 3, 'three directory pulls', quiet);
    await clock.happensAt(7000, () => room.count('pull', DIR) >= 4, 'a fourth directory pull', quiet);
    assert.ok(room.count('publish', 'directory') >= 1, 'the card was tried');
    assert.ok(room.count('publish', 'messages') >= 3, 'the notices were tried');
    quiet();
  });

  // -------------------------------------------------------- other errors

  test('an inbox pull that Google refuses is no failed login, reaches onError, and starts the count again', T, async (t) => {
    const { clock, store, make } = world(t);
    // Inbox pulls: no token, HTTP 403, no token, then all well. The directory
    // and the card get no token, so only the 403 itself had one.
    const room = make({
      gate: (op, name, n) => (name === INBOX ? n === 1 || n === 3 : true),
      hooks: { pull: () => (room.inbox() === 2 ? Object.assign(new Error('HTTP 403'), { code: 'PERMISSION_DENIED' }) : null) },
    });
    const nothing = () => nothingShown(room, store);
    await clock.happensAt(1000, () => room.errors.length > 0, 'the refusal in onError', nothing);
    await clock.happensAt(7020, () => room.inbox() >= 5, 'the fifth inbox pull', nothing);
    assert.deepEqual(room.errors.map((e) => e.message), ['HTTP 403'], 'only the refusal');
    assert.deepEqual(room.pulledAt(), [0, 1000, 3000, 7000, 7020]);
    nothing();
  });

  for (const [what, code] of [['answers HTTP 403', 'PERMISSION_DENIED'], ['breaks the connection', 'NETWORK']]) {
    test(`Google cannot be reached with a working login: gcloud gives a token and Google ${what}`, POSIX, async (t) => {
      const { clock, store, make, standIn } = world(t);
      let endpoint;
      if (code === 'PERMISSION_DENIED') {
        ({ endpoint } = await localGoogle(t, { handler: () => ({ status: 403, body: {} }) }));
      } else {
        const server = net.createServer((socket) => socket.destroy());
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise((resolve) => server.close(resolve)));
        endpoint = `http://127.0.0.1:${server.address().port}`;
      }
      const gcloud = standIn('ok');
      const tokens = createTokenHelper({ command: gcloud.command });
      const room = make({ pubsub: realClient(tokens, endpoint) });
      const inboxErrors = () => room.errors.filter((e) => e.message.includes(`pull ${INBOX}`));
      await clock.settle();
      assert.equal(inboxErrors().length, 1, 'the first failed inbox pull');
      await clock.happensAt(3000, () => inboxErrors().length >= 3, 'three failed inbox pulls in onError', () => nothingShown(room, store));
      assert.deepEqual(room.pulledAt(), [0, 1000, 3000]);
      for (const error of room.errors) assert.equal(error.code, code, error.message);
      assert.deepEqual(gcloud.runs(), ['ok']);
      nothingShown(room, store);
    });
  }

  test('while the login counts as failed, a request that has a token but fails at Google ends it', POSIX, async (t) => {
    const { clock, store, make, standIn } = world(t);
    const google = await localGoogle(t, { handler: () => ({ status: 403, body: {} }) });
    const gcloud = standIn('fail');
    const tokens = createTokenHelper({ command: gcloud.command });
    const room = make({ pubsub: realClient(tokens, google.endpoint) });
    await clock.happensAt(1000, () => room.logins.length >= 1, 'the start of the failure');
    assert.notEqual(loginKey(store), null);
    assert.equal(google.requests.length, 0, 'nothing reached Google without a token');
    gcloud.say('ok');
    await clock.happensAt(3000, () => room.logins.length >= 2, 'the end of the failure', () => assert.equal(google.requests.length, 0));
    assert.deepEqual(room.logins, [START, END]);
    assert.equal(loginKey(store), null, 'the key is gone');
    assert.ok(room.errors.length > 0, 'the refusal in onError');
    assert.ok(room.errors.every((e) => e.code === 'PERMISSION_DENIED'), room.errors.map((e) => e.message).join('; '));
  });

  // -------------------------------------------------------- the end

  test('Login works again: it ends by itself with one line, and can start and end again, with one line each', T, async (t) => {
    const { clock, store, make } = world(t);
    let out = true;
    const room = make({ gate: () => out });
    await clock.happensAt(1000, () => room.logins.length >= 1, 'the first start');
    assert.notEqual(loginKey(store), null);
    out = false;
    await clock.happensAt(3000, () => room.logins.length >= 2, 'the first end');
    assert.equal(loginKey(store), null, 'the key goes with the end');
    const before = room.inbox();
    // More pulls that work say nothing.
    await clock.happensAt(3060, () => room.inbox() >= before + 3, 'three more inbox pulls', () => assert.deepEqual(room.logins, [START, END]));
    assert.deepEqual(room.logins, [START, END]);
    out = true;
    await clock.happensAt(4090, () => room.logins.length >= 3, 'the second start', () => assert.equal(loginKey(store), null));
    assert.notEqual(loginKey(store), null, 'the key is back');
    assert.ok(room.at[2] - room.at[1] >= 2, 'again after loginTries pulls, not at the first');
    out = false;
    await clock.happensAt(6080, () => room.logins.length >= 4, 'the second end');
    assert.equal(loginKey(store), null, 'the key goes again');
    const inbox = room.inbox();
    await clock.advance(200, () => assert.deepEqual(room.logins, [START, END, START, END]));
    assert.ok(room.inbox() > inbox, 'the pulls went on');
    assert.deepEqual(room.errors, []);
  });

  test('a sent notice that has a token ends it, while every pull still fails', T, async (t) => {
    const { clock, store, make, sender } = world(t);
    let out = true;
    const room = make({ gate: (op) => op === 'pull' || out });
    const send = sender(room);
    await clock.happensAt(1000, () => room.logins.length >= 1, 'the start');
    out = false;
    const sent = await clock.within(send('hello'), 10, 'the send');
    assert.equal(sent.status, 'published', sent.text);
    assert.deepEqual(room.logins, [START, END]);
    assert.equal(loginKey(store), null);
  });

  test('a directory pull that has a token ends it, while the inbox pull still fails', T, async (t) => {
    const { clock, store, make } = world(t);
    let out = true;
    const room = make({ gate: (op, name) => name === INBOX || out });
    await clock.happensAt(1000, () => room.logins.length >= 1, 'the start');
    out = false; // the directory works from here on, the inbox pull does not
    await clock.happensAt(3000, () => room.logins.length >= 2, 'the end');
    await clock.happensAt(7000, () => room.inbox() >= 4, 'a further failed inbox pull', () => assert.deepEqual(room.logins, [START, END]));
    assert.deepEqual(room.logins, [START, END]);
    assert.equal(loginKey(store), null);
  });

  test('an onLogin that throws stops nothing: the key comes and goes, and the pulls go on', T, async (t) => {
    const { clock, store, make } = world(t);
    let out = true;
    const told = [];
    const room = make({
      gate: () => out,
      onLogin: (...args) => {
        told.push(args);
        throw new Error('the caller broke');
      },
    });
    await clock.happensAt(1000, () => told.length === 1, 'the start');
    assert.notEqual(loginKey(store), null, 'the key');
    out = false;
    await clock.happensAt(3000, () => told.length === 2, 'the end');
    assert.equal(loginKey(store), null, 'the key is gone');
    const before = room.inbox();
    await clock.happensAt(3100, () => room.inbox() >= before + 5, 'five more inbox pulls', () => assert.deepEqual(told, [START, END]));
    assert.deepEqual(told, [START, END]);
    assert.equal(room.m.state, 'active');
    assert.equal(room.atGoogle.length, room.pubsub.withToken, 'each request that had a token went out, the one that ended the failure too');
  });

  // -------------------------------------------------------- more than one mailroom

  test('the key outlives the mailroom that wrote it; the next one ends it at its first request with a token, with one line', T, async (t) => {
    const { clock, store, make } = world(t);
    const one = make({ gate: () => true, onLogin: undefined }); // no callback: the key comes all the same
    await clock.happensAt(1000, () => loginKey(store) !== null, 'the key');
    await clock.within(one.m.stop(), EMPTY_WAIT_MS, 'stop()');
    assert.notEqual(loginKey(store), null, 'still there after its mailroom stopped');
    const pullsOfOne = one.count('pull');
    const two = make();
    const started = clock.now();
    await clock.settle();
    assert.deepEqual(two.logins, [END], 'the end, said by the second at its first request');
    await clock.happensAt(started + 60, () => two.inbox() >= 4, 'four inbox pulls of the second', () => assert.deepEqual(two.logins, [END]));
    assert.deepEqual(two.logins, [END]);
    assert.equal(loginKey(store), null);
    assert.equal(one.count('pull'), pullsOfOne, 'the stopped mailroom pulls no more');
  });

  test('a mailroom that starts while the login counts as failed says it once, at its first failed try, and once when it ends', T, async (t) => {
    const { clock, store, make } = world(t);
    writeKey(store);
    let out = true;
    const room = make({ gate: () => out, loginTries: 5 });
    await clock.settle();
    assert.deepEqual(room.logins, [START], 'the line at its first failed try');
    assert.deepEqual(room.at, [1], 'the first inbox pull, long before loginTries');
    const said = () => {
      assert.deepEqual(room.logins, [START]);
      assert.deepEqual(room.errors, []);
      assert.notEqual(loginKey(store), null);
    };
    await clock.happensAt(3000, () => room.inbox() >= 3, 'the third inbox pull', said);
    await clock.advance(200, said);
    out = false;
    await clock.happensAt(7000, () => room.logins.length >= 2, 'the end', said);
    assert.equal(loginKey(store), null, 'the key goes with the end');
    assert.deepEqual(room.logins, [START, END]);
  });

  test('a mailroom that lost the lease while the login failed, and gets it back after another one ended the failure, says the end and notices a new failure', T, async (t) => {
    const { clock, store, make, intruder } = world(t);
    let out = true;
    const room = make({ gate: () => out });
    await clock.happensAt(1000, () => room.logins.length >= 1, 'the start');
    const other = await intruder();
    await clock.happensAt(1050, () => room.m.state === 'standby', 'standby, at the next renewal');
    removeKey(store); // the other mailroom had a token
    out = false;
    other.release();
    const before = room.inbox();
    await clock.happensAt(1080, () => room.logins.length >= 2, 'the end, at the next try for the lease');
    await clock.happensAt(1120, () => room.inbox() >= before + 3, 'three more inbox pulls');
    assert.deepEqual(room.logins, [START, END], 'the caller hears that it is over');
    out = true;
    await clock.happensAt(2150, () => room.logins.length >= 3, 'the new failure');
    assert.deepEqual(room.logins, [START, END, START]);
    assert.notEqual(loginKey(store), null, 'the key is written again');
  });

  test('the same, with the login failing again before that mailroom ever had a token: the key is written again', T, async (t) => {
    const { clock, store, make, intruder } = world(t);
    const room = make({ gate: () => true });
    await clock.happensAt(1000, () => room.logins.length >= 1, 'the start');
    const other = await intruder();
    await clock.happensAt(1050, () => room.m.state === 'standby', 'standby, at the next renewal');
    removeKey(store);
    other.release();
    await clock.happensAt(2080, () => loginKey(store) !== null, 'the key is written again');
    const last = () => {
      assert.deepEqual(room.logins.at(-1), START, 'the last word is the failure');
      assert.ok(room.logins.every(([problem]) => problem === PROBLEM), 'no end is told');
      assert.deepEqual(room.errors, []);
    };
    await clock.happensAt(4080, () => room.inbox() >= 5, 'a further failed inbox pull', last);
    last();
  });

  test('tries counted before the lease was lost do not count after it is back: only loginTries failed pulls of the new run start the failure', T, async (t) => {
    const { clock, store, make, intruder } = world(t);
    const room = make({ gate: () => true, loginTries: 3 });
    const nothing = () => nothingShown(room, store);
    await clock.happensAt(1000, () => room.inbox() >= 2, 'one pull short of the limit', nothing);
    const other = await intruder();
    await clock.happensAt(1050, () => room.m.state === 'standby', 'standby, at the next renewal', nothing);
    assert.equal(room.inbox(), 2, 'set-up: two failed pulls before the lease was lost');
    nothing();
    other.release();
    // The third pull in all is the first of the new run.
    await clock.happensAt(4080, () => room.logins.length > 0, 'the start of the failure', nothing);
    assert.deepEqual(room.pulledAt(), [0, 1000, 1080, 2080, 4080]);
    assert.deepEqual(room.at, [5], 'at the third failed pull of the new run');
    assert.deepEqual(room.logins, [START]);
    assert.notEqual(loginKey(store), null);
  });

  test('without the lease the key is neither written nor removed: a gcloud run that ends after the lease was lost changes nothing', T, async (t) => {
    for (const failed of [false, true]) {
      const { clock, store, make, intruder, comesBack, hold } = world(t);
      if (failed) writeKey(store);
      const waiting = hold(true);
      let ended = 0; // held token lookups that have ended
      const held = () => waiting.promise.then((none) => {
        ended += 1;
        return none;
      });
      const started = clock.now();
      // Not failed yet: inbox pull 1 fails, and pull 2 would start the failure,
      // but its gcloud run ends late, without a token. Failed: the first run of
      // all ends late, with a token.
      const room = make({ gate: (op, name, n) => (!failed && name === INBOX && n === 1 ? true : held()) });
      if (failed) {
        await clock.settle();
        assert.equal(room.inbox(), 1);
      } else {
        await clock.happensAt(started + 1000, () => room.inbox() >= 2, 'the second inbox pull');
      }
      const key = loginKey(store);
      const other = await intruder();
      const renewal = started + (Math.floor((clock.now() - started) / STEADY.renewMs) + 1) * STEADY.renewMs;
      await clock.happensAt(renewal, () => !room.m.lease.held, 'the mailroom loses the lease');
      assert.equal(ended, 0, 'set-up: no held run has ended yet');
      waiting.resolve(!failed);
      await clock.settle();
      const standby = clock.now();
      assert.ok(ended > 0, 'the held runs did end');
      const unchanged = () => {
        assert.equal(room.m.state, 'standby');
        assert.equal(loginKey(store), key, failed ? 'the key stays' : 'no key is written');
        assert.deepEqual(room.logins, [], failed ? 'no end is told' : 'no start is told');
      };
      unchanged();
      await clock.advance(100, unchanged);
      await comesBack(room, other, standby);
    }
  });

  // In the next three the mailroom's renewal timer never runs, so it still takes
  // the lease for its own when its waiting token lookup ends.
  const UNAWARE = { renewMs: 600_000 };

  test('a lookup without a token that ends after another holder took the lease and wrote the key: no onLogin, and the key stays', T, async (t) => {
    const { clock, store, make, intruder, comesBack, hold } = world(t);
    const waiting = hold(true);
    const room = make({ gate: () => waiting.promise, ...UNAWARE });
    await clock.settle();
    assert.equal(room.inbox(), 1, 'set-up: the inbox lookup waits');
    assert.equal(room.count('pull', DIR), 1, 'set-up: the directory lookup waits');
    const other = await intruder();
    writeKey(store);
    const key = loginKey(store);
    assert.equal(room.m.lease.held, true, 'set-up: it has not noticed');
    waiting.resolve(true);
    await clock.settle();
    const standby = clock.now();
    const untouched = () => {
      assert.equal(room.m.state, 'standby');
      assert.deepEqual(room.logins, [], 'the start is the new holder\'s to tell');
      assert.equal(loginKey(store), key);
    };
    untouched();
    await clock.advance(100, untouched);
    await comesBack(room, other, standby);
  });

  test('a lookup with a token that ends after another holder took the lease and removed the key: no end is told, and the key stays away', T, async (t) => {
    const { clock, store, make, intruder, comesBack, hold } = world(t);
    const waiting = hold(true);
    // Pulls 1 and 2 of the inbox and the directory fail, and pulls 3 wait.
    const room = make({ gate: (op, name, n) => (op !== 'pull' || n <= 2 ? true : waiting.promise), ...UNAWARE });
    await clock.happensAt(1000, () => room.logins.length >= 1, 'the start');
    await clock.happensAt(3000, () => room.inbox() === 3 && room.count('pull', DIR) === 3, 'the waiting lookups');
    const other = await intruder();
    removeKey(store);
    assert.equal(room.m.lease.held, true, 'set-up: it has not noticed');
    waiting.resolve(false);
    await clock.settle();
    const standby = clock.now();
    const away = () => {
      assert.equal(room.m.state, 'standby');
      assert.deepEqual(room.logins, [START], 'no end from a mailroom without the lease');
      assert.equal(loginKey(store), null);
    };
    away();
    await clock.advance(100, away);
    await comesBack(room, other, standby);
  });

  for (const real of [false, true]) {
    test(`no request reaches Google when the lease is lost while its token is fetched: pulls, the card and a sent notice, with ${real ? 'the real client' : 'a client that heeds only the guard'}`, T, async (t) => {
      const { clock, make, sender, intruder, hold } = world(t);
      const google = await localGoogle(t);
      const waiting = hold(false);
      let asked = 0;
      const lookup = () => {
        asked += 1;
        if (!real) return waiting.promise; // false: there is a token
        clock.wire -= 1; // a held lookup is not on the wire: the clock may move
        return waiting.promise.finally(() => { clock.wire += 1; });
      };
      const tokens = { accessToken: async () => ((await lookup()) ? null : 'stand-in-token') };
      const pubsub = real ? realClient(tokens, google.endpoint) : undefined;
      const room = make({ gate: lookup, pubsub, ...UNAWARE });
      const reached = () => (real ? google.requests : room.atGoogle).map((r) => r.op);
      const sending = sender(room)('hello');
      sending.catch(() => {});
      await clock.settle();
      assert.equal(asked, 4, 'the lookups for the inbox, the directory, the card and the notice');
      const other = await intruder();
      assert.equal(room.m.lease.held, true, 'set-up: it has not noticed, and every check before the lookup has passed');
      waiting.resolve(false);
      await clock.settle();
      assert.equal(room.m.state, 'standby');
      const standby = clock.now();
      const none = () => assert.deepEqual(reached(), []);
      none();
      await clock.advance(200, none);
      // With the lease back the notice goes out, so there was a request to stop.
      // The standby tries for it every acquireEveryMs: next 210 ms after it began.
      other.release();
      await clock.happensAt(standby + 7 * STEADY.acquireEveryMs, () => reached().length > 0, 'requests with the lease back');
      const sent = await clock.within(sending, 10, 'the send');
      assert.equal(sent.status, 'published', sent.text);
      assert.ok(reached().includes('publish') && reached().includes('pull'));
    });
  }

  // -------------------------------------------------------- what the texts hold

  test('with a stand-in gcloud that prints the account and more, neither onLogin nor the store gets any of it, and each TokenError counts, whatever its reason', POSIX, async (t) => {
    const { clock, store, make, standIn } = world(t);
    const google = await localGoogle(t);
    const gcloud = standIn('fail');
    let shown = null; // run by hand, with no deadline either
    childProcess.execFile(gcloud.command, [`--account=${ACCOUNT}`], {}, (error, stdout, stderr) => {
      shown = { code: error?.code, stdout, stderr };
    });
    await realWork(() => shown !== null, 'the stand-in for gcloud, run by hand');
    assert.equal(shown.code, 1, 'set-up: it fails');
    for (const out of [shown.stdout, shown.stderr]) assert.ok(out.includes(MARKER) && out.includes(ACCOUNT), 'set-up: it prints both');
    gcloud.say('fail', 'garbage'); // exit 1, then exit 0 with nothing usable
    const tokens = createTokenHelper({ command: gcloud.command });
    const room = make({
      account: ACCOUNT,
      pubsub: realClient(tokens, google.endpoint),
    });
    await clock.happensAt(1000, () => room.logins.length >= 1, 'the start');
    assert.deepEqual(gcloud.runs(), ['fail', 'garbage'], 'two runs, two failed tries');
    assert.deepEqual(room.logins, [[PROBLEM, `${PROBLEM} (gcloud config config-helper printed no readable credential)`]]);
    const state = JSON.stringify(store.db.prepare('SELECT * FROM state').all().filter((row) => row.key === LOGIN_KEY));
    gcloud.say('ok');
    await clock.happensAt(3000, () => room.logins.length >= 2, 'the end');
    assert.deepEqual(room.logins[1], END);
    for (const text of [state, JSON.stringify(room.logins), room.errors.map(String).join('\n')]) {
      assert.ok(!text.includes(MARKER), `nothing gcloud printed: ${text}`);
      assert.ok(!text.includes(ACCOUNT), `no account: ${text}`);
    }
  });
});
