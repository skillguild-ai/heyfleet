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
// the in-memory fake of helpers/google.js.
//
// Time (2026-12-29): no real time decides a result here. Until then these
// tests slept and polled on the real clock, and one failed on a busy machine:
// during a real wait of twice takeoverMs the holder's renewals came late and
// the second runner took the lease. Now each test puts Date, setTimeout,
// setInterval and performance.now on a clock of its own (Node's mock timers)
// before any runner starts, and moves it one millisecond at a time. After each
// millisecond the event loop gets a few real turns, so that what a timer
// started has run before the next look; a turn is not time. This rests on the timing
// interface of the runner and its lease: the waits and clocks of theirs that
// decide what these tests look at (the standby rounds, the holder's looks at
// standby(), the lease's heartbeat and renewals, and the pauses between
// pulls) are Node's setTimeout, setInterval, Date or the setTimeout of
// node:timers/promises, looked up when the wait starts. performance.now(),
// which decides when a pending outbox row is tried again, reads the same clock
// (since 2027-01-01; no row is pending in these tests). So:
// - a standby asks standby(), or tries the lease, once when it starts and
//   then once every acquireEveryMs;
// - a holder that was given standby asks it every acquireEveryMs, the first
//   time acquireEveryMs after it became active;
// - the lease's heartbeat is Date.now(), renewed every renewMs; another
//   runner takes the lease over once it is older than takeoverMs; a released
//   lease is free at once;
// - after an empty inbox pull the holder waits minEmptyGapMs before the next
//   (the gap is counted on the message clock, which stands still at NOW here);
// - the fake Google holds an empty pull for emptyWaitMs of the same clock, and
//   a runner that yields or stops waits for a pull in flight. So "within about
//   acquireEveryMs" is exact here: at most acquireEveryMs + emptyWaitMs.
// Each "this happens" is "after the clock moved by X it has happened", and
// each "this does not happen" is checked at every millisecond of a span, next
// to something that did happen in that span. At the end of a test every runner
// and server is stopped when none of its pulls is out, so that the stop has
// nothing to wait for and must end with the clock standing still; after it, a
// span is watched for a late call (2027-01-01). The only real time left is the
// safety limit of each test, and a run that it stops has no result.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { startMailroom } from '../../core/mailroom.js';
import { startToolServer, STORE_FILE } from '../../core/tool-server.js';
import { openStore } from '../../core/store.js';
import { scratch } from './helpers/procs.js';
import { A, NOW, ACCOUNT_A, certs } from './helpers/messages.js';
import { idText } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { makeHome } from '../plugins/codex/helpers.js';
import { pullsOut } from './fixtures/held-watch.js';

const INBOX = `inbox-${idText(A.id)}`;
const DIR = `dir-${idText(A.id)}`;
const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
// How long the fake Google holds an empty pull: small, because a yield may
// take this much longer than acquireEveryMs.
const EMPTY_WAIT_MS = 2;
// One inbox pull and its pause, while the inbox stays empty.
const PULL_EVERY_MS = EMPTY_WAIT_MS + FAST.minEmptyGapMs;
// A yield: the holder's next look at standby(), and a pull in flight.
const YIELD_MS = FAST.acquireEveryMs + EMPTY_WAIT_MS;
// Where each test's clock starts; the tests read it as milliseconds since then.
const START = NOW;
// How far the end of a test moves the clock at most to reach a moment with no
// pull out: a limit far above the emptyWaitMs that a pull needs.
const STOP_LIMIT_MS = 1000;
// How long a stopped runner is watched for a call: above every pause that one
// of these runners has between two calls.
const AFTER_STOP_MS = 2 * FAST.takeoverMs;
const T = { timeout: 30_000 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the mailroom gets no access token from the test');
  },
};

// The real setImmediate, kept before any test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const TURNS = 4;

// Puts Date, setTimeout, setInterval and performance.now of this process on a
// clock that only the test moves (put back when the test ends). Call it before
// a runner starts.
function ownClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: START });
  syncBuiltinESMExports(); // the named imports from node:timers/promises too
  t.mock.method(performance, 'now', () => Date.now());
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  const clock = {
    passed: 0, // milliseconds the test has moved the clock
    // Lets what is already due run, without moving the clock.
    async settle() {
      for (let i = 0; i < TURNS; i += 1) await turn();
    },
    // Moves the clock by ms, one millisecond at a time; after each one, when
    // all that it started has run, calls each(milliseconds moved in this call).
    async advance(ms, each = () => {}) {
      for (let i = 1; i <= ms; i += 1) {
        clock.passed += 1; // first: a timer's callback runs inside tick() and may read it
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
  };
  return clock;
}

const leaseOf = (store) => store.db.prepare('SELECT holder, generation, heartbeat FROM lease WHERE one = 1').get();
const holderOf = (store) => leaseOf(store)?.holder ?? null;
const pullsOf = (room) => room.pubsub.calls.filter((c) => c.op === 'pull').length;
const inboxPullsOf = (room) => room.pubsub.calls.filter((c) => c.op === 'pull' && c.sub === INBOX).length;
const everyMs = (from, to, step) => Array.from({ length: (to - from) / step + 1 }, (_, k) => from + k * step);

// `holder` has the lease now, under the generation it took it with, and has
// renewed it in time: no other runner could have taken it over.
function assertHolds(store, holder, generation, when) {
  const row = leaseOf(store);
  assert.equal(row?.holder, holder, `${when}: ${holder} holds the lease`);
  assert.equal(row.generation, generation, `${when}: ${holder} holds it without a break, under the generation it took it with`);
  const age = Date.now() - row.heartbeat;
  assert.ok(age < FAST.takeoverMs, `${when}: the heartbeat is ${age} ms old, not younger than takeoverMs (${FAST.takeoverMs} ms): the holder did not renew in time`);
}

// A scratch store, a fake Google and a mailroom maker; every mailroom made is
// stopped at the end, pass or fail. A stop waits for a pull in flight, which
// ends on the test's clock: the clock first moves to a moment with no pull out,
// and then every stop must end with no time passing. A stop that is late, or
// never ends, is an assertion, and so is a call after it.
async function withRooms(t, clock, fn) {
  const s = scratch(t, 'issue121-standby-');
  const file = path.join(s.dir, 'store.db');
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(INBOX);
  google.addSubscription(DIR);
  const rooms = [];
  const make = (over = {}) => {
    const n = rooms.length + 1;
    const { label = `room-${n}`, ...rest } = over;
    const roomStore = openStore(file);
    s.onCleanup(() => roomStore.close());
    const pubsub = google.client(label);
    const out = pullsOut(pubsub, EMPTY_WAIT_MS);
    const works = []; // when onWorks was told, on the test's clock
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
      onWorks: () => works.push(clock.passed),
      ...rest,
    });
    const room = { m, pubsub, out, works, store: roomStore };
    rooms.push(room);
    return room;
  };
  let failure = null;
  try {
    await fn({ s, file, store, google, make });
  } catch (error) {
    failure = error;
  }
  await clock.until(() => rooms.every((r) => r.out() === 0), STOP_LIMIT_MS);
  let running = rooms.length;
  const errors = [];
  const ended = () => { running -= 1; };
  for (const r of rooms) {
    Promise.resolve().then(() => r.m.stop()).then(ended, (error) => {
      errors.push(error);
      ended();
    });
  }
  await clock.settle();
  if (failure) throw failure;
  assert.equal(running, 0, 'every runner has stopped, with no pull out and the clock standing still');
  assert.deepEqual(errors, [], 'every stop ends without an error');
  const calls = rooms.map((r) => r.pubsub.calls.length);
  await clock.advance(AFTER_STOP_MS, (ms) => {
    assert.deepEqual(rooms.map((r) => r.pubsub.calls.length), calls, `${ms} ms after the stop: no stopped runner calls Google`);
    assert.equal(holderOf(store), null, `${ms} ms after the stop: the lease stays free`);
  });
}

test('while standby() is true the runner does not take a free lease, never pulls, and calls onWorks; once false it takes the lease', T, async (t) => {
  const clock = ownClock(t);
  await withRooms(t, clock, async ({ store, make }) => {
    const span = 2 * FAST.takeoverMs;
    let wait = true;
    const asked = []; // { at, args }
    const room = make({ standby: (...args) => { asked.push({ at: clock.passed, args }); return wait; } });
    await clock.settle();
    const standsBy = (when) => {
      assert.equal(holderOf(store), null, `${when}: the free lease is not taken`);
      assert.equal(room.m.state, 'standby', `${when}: a standby, not active`);
      assert.equal(pullsOf(room), 0, `${when}: no pull`);
      assert.equal(room.pubsub.calls.length, 0, `${when}: no Google call at all`);
    };
    standsBy('at the start');
    await clock.advance(span, (ms) => standsBy(`${ms} ms after the start`));

    // What did happen in that span: the runner asked, round after round.
    const rounds = everyMs(0, span, FAST.acquireEveryMs);
    assert.deepEqual(asked.map((a) => a.at), rounds, 'standby() is asked when the runner starts and then once every acquireEveryMs');
    assert.ok(asked.every((a) => a.args.length === 0), 'with no arguments');
    assert.deepEqual(room.works, rounds, 'onWorks is told in every one of these rounds, as when another process holds the lease');

    wait = false; // right after a round: the next one is acquireEveryMs away
    await clock.advance(FAST.acquireEveryMs);
    assert.equal(room.m.state, 'active', `${FAST.acquireEveryMs} ms (acquireEveryMs) after standby() turned false the runner is active`);
    assert.equal(holderOf(store), 'room-1', 'and holds the lease');
    assert.ok(pullsOf(room) > 0, 'and pulls at once');
  });
});

test('a runner that holds the lease stops its loops and releases the lease within about acquireEveryMs once standby() is true, and takes it again after', T, async (t) => {
  const clock = ownClock(t);
  await withRooms(t, clock, async ({ store, make }) => {
    // How long the yielded runner is watched: well past takeoverMs and a full
    // round after the yield, so a standby that took the free lease again once
    // its own old heartbeat had run out would be seen (2026-12-30; one
    // takeoverMs ended before the first such round).
    const span = 2 * FAST.takeoverMs;
    let wait = false;
    const asked = []; // when standby() was asked, on the test's clock
    const room = make({ standby: () => { asked.push(clock.passed); return wait; } });
    await clock.settle();
    assert.equal(room.m.state, 'active', 'the runner takes the free lease at once, with standby() false');
    assert.equal(holderOf(store), 'room-1', 'and holds it');
    assert.ok(pullsOf(room) > 0, 'and pulls');
    const { generation } = leaseOf(store);

    // While standby() is false the holder keeps the lease, and asks in time.
    const asAHolder = asked.length;
    await clock.advance(2 * FAST.acquireEveryMs, (ms) => {
      assert.equal(room.m.state, 'active', `${ms} ms after the start, standby() false: still active`);
      assertHolds(store, 'room-1', generation, `${ms} ms after the start, standby() false`);
    });
    assert.deepEqual(
      asked.slice(asAHolder),
      [FAST.acquireEveryMs, 2 * FAST.acquireEveryMs],
      'a holder asks standby() every acquireEveryMs, the first time acquireEveryMs after it became active',
    );

    wait = true; // right after the holder asked: it asks again acquireEveryMs from now
    await clock.advance(YIELD_MS);
    assert.equal(holderOf(store), null, `the lease is released ${YIELD_MS} ms after standby() turned true (acquireEveryMs + a pull in flight)`);
    assert.equal(room.m.state, 'standby', 'and the runner is a standby');

    const pulls = pullsOf(room);
    const calls = room.pubsub.calls.length;
    const before = asked.length;
    await clock.advance(span, (ms) => {
      const when = `${ms} ms after the yield`;
      assert.equal(pullsOf(room), pulls, `${when}: no more pulls while standby() is true`);
      assert.equal(room.pubsub.calls.length, calls, `${when}: no Google call at all`);
      assert.equal(holderOf(store), null, `${when}: the lease stays free`);
      assert.equal(room.m.state, 'standby', `${when}: still a standby`);
    });
    // What did happen in that span: the standby ran its rounds.
    assert.ok(
      asked.length - before >= span / FAST.acquireEveryMs,
      `in these ${span} ms the standby asked standby() once every acquireEveryMs (${asked.length - before} times)`,
    );

    wait = false;
    await clock.advance(FAST.acquireEveryMs);
    assert.equal(room.m.state, 'active', `${FAST.acquireEveryMs} ms (acquireEveryMs) after standby() turned false the runner is active again`);
    assert.equal(holderOf(store), 'room-1', 'and holds the lease again');

    // The same span of the clock, now as the holder: its loops run again. So
    // the span with no pull above shows loops that were stopped, not loops
    // that had nothing due.
    const inboxPulls = inboxPullsOf(room);
    await clock.advance(span);
    const more = inboxPullsOf(room) - inboxPulls;
    assert.ok(
      more >= span / PULL_EVERY_MS,
      `active again, the runner pulls the inbox as the clock moves, once every emptyWaitMs + minEmptyGapMs (${PULL_EVERY_MS} ms): ` +
        `at least ${span / PULL_EVERY_MS} new pulls in ${span} ms, not ${more}`,
    );
  });
});

test('a runner in standby leaves the lease to another runner without standby, which takes it at once', T, async (t) => {
  const clock = ownClock(t);
  await withRooms(t, clock, async ({ store, make }) => {
    const span = 2 * FAST.takeoverMs;
    let wait = false;
    const tool = make({ label: 'tool', standby: () => wait });
    await clock.settle();
    assert.equal(tool.m.state, 'active', 'set-up: the first runner takes the free lease at once');
    const { generation } = leaseOf(store);
    await clock.advance(7); // the second runner's rounds fall between the first one's
    const other = make({ label: 'process' });
    await clock.settle();
    assert.equal(other.m.state, 'standby', 'set-up: the second runner finds the lease held');

    await clock.advance(span, (ms) => {
      const when = `${ms} ms after the second runner started, the first's standby() false`;
      assertHolds(store, 'tool', generation, when);
      assert.equal(tool.m.state, 'active', `${when}: the first is active`);
      assert.equal(other.m.state, 'standby', `${when}: the second is a standby`);
    });
    // What did happen in that span: the second runner kept trying.
    assert.ok(
      other.works.length >= span / FAST.acquireEveryMs,
      `in these ${span} ms the second runner found the lease held once every acquireEveryMs (onWorks told ${other.works.length} times)`,
    );

    // "At once" is from the release: the first one's next look at standby(), a
    // pull in flight, and the second one's next round. A second runner that
    // had to wait for the heartbeat to run out would need takeoverMs.
    const atOnce = YIELD_MS + FAST.acquireEveryMs;
    assert.ok(atOnce * 3 < FAST.takeoverMs, 'set-up: "at once" is well below takeoverMs');
    wait = true;
    await clock.advance(atOnce);
    assert.equal(holderOf(store), 'process', `the second runner holds the lease ${atOnce} ms after the first's standby() turned true (takeoverMs is ${FAST.takeoverMs} ms)`);
    assert.equal(other.m.state, 'active', 'and is active');
    assert.equal(tool.m.state, 'standby', 'and the first is a standby');

    const taken = leaseOf(store).generation;
    const told = tool.works.length;
    await clock.advance(span, (ms) => {
      const when = `${ms} ms after the second runner took the lease`;
      assert.equal(tool.m.state, 'standby', `${when}: the first stays a standby`);
      assert.equal(other.m.state, 'active', `${when}: the second stays active`);
      assertHolds(store, 'process', taken, when);
    });
    // What did happen in that span: the first ran its rounds as a standby.
    assert.ok(
      tool.works.length - told >= span / FAST.acquireEveryMs,
      `in these ${span} ms the first runner's onWorks was told once every acquireEveryMs (${tool.works.length - told} times)`,
    );
  });
});

test('without standby nothing changes: a runner takes a free lease at once and keeps it', T, async (t) => {
  const clock = ownClock(t);
  await withRooms(t, clock, async ({ store, make }) => {
    const room = make({});
    assert.equal(room.m.state, 'active', 'active when startMailroom returns, before the clock has moved');
    assert.equal(holderOf(store), 'room-1', 'and holds the lease');
    const { generation } = leaseOf(store);
    await clock.settle();
    await clock.advance(2 * FAST.takeoverMs, (ms) => {
      assert.equal(room.m.state, 'active', `${ms} ms after the start: still active`);
      assertHolds(store, 'room-1', generation, `${ms} ms after the start`);
    });
  });
});

test('core/tool-server.js passes mailroom.standby on as () => standby(store) with its own store', T, async (t) => {
  const clock = ownClock(t);
  const span = 2 * FAST.takeoverMs;
  const s = scratch(t, 'issue121-standby-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const pubsub = google.client('tool-server');
  const out = pullsOut(pubsub, EMPTY_WAIT_MS);
  let wait = true;
  const given = [];
  const { input, output } = mcpStreams();
  // No timer in the client: a reply is an event, and the timers are the test's.
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startToolServer({
    harness: 'codex', home: b.home, input, output, pubsub, tokens: TOKENS, certs,
    mailroom: { ...FAST, onError: () => {}, standby: (...args) => { given.push(args); return wait; } },
  });
  const ownStore = fs.realpathSync(path.join(b.dir, STORE_FILE));
  const withItsStore = () => {
    for (const args of given) {
      assert.equal(args.length, 1, 'one argument');
      assert.equal(typeof args[0]?.getState, 'function', 'the tool server\'s store');
      assert.equal(typeof args[0]?.db?.prepare, 'function', 'a store with its database');
      assert.equal(fs.realpathSync(args[0].db.location()), ownStore, 'the store of the tool server\'s own home');
      assert.equal(args[0], given[0][0], 'the same store every time');
    }
  };
  let failure = null;
  try {
    let initialized = false;
    const answered = () => { initialized = true; };
    client.initialize().then(answered, () => {});
    assert.ok(await clock.until(() => initialized, 0), 'initialize is answered with the clock standing still');
    assert.ok(given.length > 0, 'standby is asked when the tool server starts, before the clock has moved');
    withItsStore();
    await clock.advance(span, (ms) => {
      assert.equal(server.mailroom.state, 'standby', `${ms} ms after the start: no lease while standby is true`);
      assert.equal(pubsub.pulls, 0, `${ms} ms after the start: no pull`);
    });
    // What did happen in that span: the tool server's mailroom asked, round after round.
    assert.ok(
      given.length >= 1 + span / FAST.acquireEveryMs,
      `in these ${span} ms standby was asked at the start and once every acquireEveryMs (${given.length} times)`,
    );
    wait = false;
    await clock.advance(FAST.acquireEveryMs);
    assert.equal(server.mailroom.state, 'active', `${FAST.acquireEveryMs} ms (acquireEveryMs) after standby turned false the mailroom has the lease`);
    assert.ok(pubsub.pulls > 0, 'and pulls');
    withItsStore();
  } catch (error) {
    failure = error;
  }
  // The tool server closes when its input ends; its mailroom's stop waits for
  // a pull in flight, so the input ends at a moment with no pull out, and the
  // close must then end with the clock standing still.
  await clock.until(() => out() === 0, STOP_LIMIT_MS);
  client.end();
  let settled = false;
  const end = () => { settled = true; };
  server.closed.then(end, end);
  await clock.settle();
  if (failure) throw failure;
  assert.ok(settled, "the tool server's close ends after its input ended, with no pull out and the clock standing still");
  // It has ended, so this waits for nothing; a close that failed rejects (2026-12-30).
  await assert.doesNotReject(server.closed, 'the tool server closes without an error');
  const pulls = pubsub.pulls;
  await clock.advance(AFTER_STOP_MS, (ms) => {
    assert.equal(pubsub.pulls, pulls, `${ms} ms after the close: no pull`);
  });
});

// Added 2026-12-29. The tests above can tell "the loops stopped" from "nothing
// was due" only when a holder's pauses between pulls run on the clock that the
// test moves, like its lease: this pins it, with a gap far above everything else.
test('a holder waits between two empty inbox pulls on the same clock as its lease: the next pull starts exactly minEmptyGapMs after the last came back', T, async (t) => {
  const clock = ownClock(t);
  await withRooms(t, clock, async ({ make }) => {
    const gap = 500;
    const room = make({ standby: () => false, minEmptyGapMs: gap });
    await clock.settle();
    assert.equal(room.m.state, 'active', 'set-up: the runner takes the free lease at once');
    assert.equal(inboxPullsOf(room), 1, 'the first inbox pull starts at once, before the clock has moved');
    for (const n of [1, 2]) {
      await clock.advance(EMPTY_WAIT_MS);
      assert.equal(room.works.length, n, `inbox pull ${n} comes back empty after emptyWaitMs (${EMPTY_WAIT_MS} ms): onWorks is told`);
      await clock.advance(gap - 1, (ms) => {
        assert.equal(inboxPullsOf(room), n, `${ms} ms of the test's clock after empty inbox pull ${n} came back (minEmptyGapMs is ${gap} ms): no new inbox pull yet`);
      });
      await clock.advance(1);
      assert.equal(inboxPullsOf(room), n + 1, `${gap} ms (minEmptyGapMs) of the test's clock after empty inbox pull ${n} came back, the next inbox pull has started`);
    }
  });
});
