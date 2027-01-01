// Tests of the mailroom's outbox loop (core/mailroom.js) when the store
// fails for a moment:
// - mailroom outbox retries after short backoff on a transient store failure
//   rather than stalling for retryMs, and keeps growing backoff across
//   consecutive failures instead of spinning.
// - a row deferred on an earlier pass (seen already at pending,
//   lastFull recorded) whose subsequent kicked pass hits a transient store
//   failure retries after ~1 s backoff instead of waiting for retryMs.
// - a transient non-LEASE_LOST store failure on the outbox poll query
//   (`SELECT max(seq) AS seq FROM outbox WHERE status = 'pending'`) does not
//   abort the active mailroom session or drop it to standby; it reports to
//   onError, backs off (1 s, 2 s, ...), and retries.
//
// Time (2027-01-01): no real time decides a result. Each test puts Date,
// setTimeout, setInterval and performance.now on a clock of its own before it
// makes a store or the mailroom, and moves it one millisecond at a time, with
// a few event-loop turns after each. So a backoff is asserted to the
// millisecond: the next attempt is not there one before, and is there on time.
// The only real time left is the safety limit of each test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
import { startMailroom } from '../../core/mailroom.js';
import { openStore } from '../../core/store.js';
import { enqueue } from '../../core/outbox.js';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { repoRoot } from './helpers/procs.js';
import { A, B, C, NOW, ACCOUNT_A, certs } from './helpers/messages.js';
import { idText, codeOf, putCard, befriendOn, rowsOfKind } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';

const INBOX = `inbox-${idText(A.id)}`;
const DIR = `dir-${idText(A.id)}`;
const ADDRESS_A = 'owner/mac-a/claude-code';
const PROJECT = 'heyfleet-test';
// How long the fake Google holds an empty pull; a stop waits at most for one.
const EMPTY_WAIT_MS = 10;
const STOP_MS = EMPTY_WAIT_MS;
// How often the mailroom looks for a new row, and send() for its result.
const POLL_MS = 20;
const T = { timeout: 30_000 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the mailroom gets no access token from the test');
  },
};

function makeTmpDir(t, prefix = 'issue145-mailroom-') {
  const base = process.env.TMPDIR || path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  const closers = [];
  t.after(() => {
    for (const close of closers.reverse()) {
      try { close(); } catch { /* already closed */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, onCleanup: (fn) => closers.push(fn) };
}

// The real setImmediate, kept before a test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));

// Puts Date, setTimeout, setInterval and performance.now of this process on one
// clock that only the test moves (put back when the test ends). The product's
// named imports of setTimeout are on it too. Call it before the first store or
// mailroom is made (2027-01-01).
function heldClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: NOW });
  syncBuiltinESMExports();
  t.mock.method(performance, 'now', () => Date.now());
  const restores = []; // what was put over the clock, taken off first
  t.after(() => {
    for (const restore of restores.reverse()) restore();
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  const clock = {
    beforeReset(restore) {
      restores.push(restore);
    },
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
  };
  return clock;
}

// Follows a promise without waiting on it.
function follow(promise) {
  const seen = { done: false, value: undefined, error: undefined };
  promise.then(
    (value) => Object.assign(seen, { done: true, value }),
    (error) => Object.assign(seen, { done: true, error }),
  );
  return seen;
}

// Wraps store.db.prepare to support:
// 1. `fault`: throws a transient non-LEASE_LOST error on the first `count`
//    outbox-handler friend lookups (`FROM friends WHERE id = ?`, no JOIN).
// 2. `pollFault`: throws a transient non-LEASE_LOST error on the first `count`
//    `.get()` calls of the outbox poll query
//    (`SELECT max(seq) AS seq FROM outbox WHERE status = 'pending'`).
// 3. `observer`: counts poll `.get()` calls and the lookups of a card by its
//    code (an add row does one each time it is tried), so a test can see that a
//    deferred pass ran and that the loop polls on.
function instrumentStore(store) {
  const realPrepare = store.db.prepare.bind(store.db);

  let friendRemaining = 0;
  let friendArmed = false;
  const friendFailureTimes = [];
  const friendAttemptTimes = [];

  let pollRemaining = 0;
  let pollArmed = false;
  const pollFailureTimes = [];
  const pollAttemptTimes = [];

  const observer = { pollGets: 0, cardLookups: 0 };

  store.db.prepare = (sql, ...args) => {
    const text = String(sql);

    if (text === 'SELECT data FROM cards') {
      observer.cardLookups += 1;
    }

    if (
      friendArmed &&
      !/\bJOIN\b/i.test(text) &&
      /\bFROM\s+friends\b/i.test(text) &&
      /\bWHERE\s+id\s*=/i.test(text)
    ) {
      friendAttemptTimes.push(performance.now());
      if (friendRemaining > 0) {
        friendRemaining -= 1;
        friendFailureTimes.push(performance.now());
        throw new Error('SQLITE_BUSY: transient store failure');
      }
      friendArmed = false;
    }

    const stmt = realPrepare(sql, ...args);

    if (/\bSELECT\s+max\s*\(\s*seq\s*\)/i.test(text) && /\bFROM\s+outbox\b/i.test(text)) {
      return new Proxy(stmt, {
        get(target, prop) {
          const val = target[prop];
          if (prop === 'get' && typeof val === 'function') {
            return (...gArgs) => {
              observer.pollGets += 1;
              if (pollArmed) {
                pollAttemptTimes.push(performance.now());
                if (pollRemaining > 0) {
                  pollRemaining -= 1;
                  pollFailureTimes.push(performance.now());
                  throw new Error('SQLITE_BUSY: transient poll failure');
                }
                pollArmed = false;
              }
              return val.apply(target, gArgs);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }

    return stmt;
  };

  return {
    fault: {
      arm(count) {
        friendArmed = true;
        friendRemaining = count;
      },
      failureTimes: friendFailureTimes,
      attemptTimes: friendAttemptTimes,
    },
    pollFault: {
      arm(count) {
        pollArmed = true;
        pollRemaining = count;
      },
      failureTimes: pollFailureTimes,
      attemptTimes: pollAttemptTimes,
    },
    observer,
  };
}

// The pauses of a second or more that are asked for from now on, in ms: what
// the loop asks for, beside when its next attempt comes.
function longPauses(clock) {
  const onClock = timers.setTimeout;
  const asked = [];
  timers.setTimeout = (ms, ...rest) => {
    if (ms >= 1000) asked.push(ms);
    return onClock(ms, ...rest);
  };
  syncBuiltinESMExports();
  clock.beforeReset(() => {
    timers.setTimeout = onClock;
  });
  return asked;
}

async function withMailroom(t, { retryMs = 20_000 } = {}, fn) {
  const clock = heldClock(t);
  const tmp = makeTmpDir(t);
  const file = path.join(tmp.dir, 'store.db');
  const toolStore = openStore(file);
  tmp.onCleanup(() => toolStore.close());
  befriendOn(toolStore, A, B);
  setChat(toolStore, { chat: 'chat-a', bot: 'kq-a', now: NOW });

  const roomStore = openStore(file);
  tmp.onCleanup(() => roomStore.close());
  const { fault, pollFault, observer } = instrumentStore(roomStore);

  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(INBOX);
  google.addSubscription(DIR);
  const pubsub = google.client('room-1');
  const errors = [];
  const states = [];

  const room = startMailroom({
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
    holder: 'room-1',
    takeoverMs: 3000,
    renewMs: 500,
    acquireEveryMs: 30,
    pollMs: POLL_MS,
    retryMs,
    minEmptyGapMs: 10,
    onError: (e) => errors.push(e),
    onState: (st) => states.push(st),
  });
  const messages = () => pubsub.publishes.filter((p) => p.topic === 'messages');
  let ended = null;
  let stopped = false;
  try {
    assert.equal(await clock.until(() => room.state === 'active', 0), true, 'mailroom to become active');
    assert.equal(await clock.until(() => pubsub.publishes.some((p) => p.topic === 'directory'), 1), true, 'initial card publish');
    await fn({ clock, toolStore, roomStore, fault, pollFault, observer, google, pubsub, messages, errors, states, room });
  } finally {
    // The stop is started, and the clock moved for the pull in flight.
    room.stop().then(() => { ended = 'stopped'; }, (error) => { ended = error; });
    stopped = await clock.until(() => ended !== null, STOP_MS);
  }
  assert.equal(stopped, true, `the mailroom stops within ${STOP_MS} ms of the clock`);
  assert.equal(ended, 'stopped', 'stop() resolves');
  const calls = pubsub.calls.length;
  await clock.advance(100, (ms) => assert.equal(pubsub.calls.length, calls, `no call to Google ${ms} ms after the stop`));
}

test('single transient store failure retries after ~1 s backoff so send succeeds well before retryMs', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ clock, toolStore, fault, messages, errors, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 5000,
      pollMs: POLL_MS,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    fault.arm(1);
    const start = Date.now();
    const sent = follow(tools.send(
      { to: 'owner/mac-b/codex/kq', body: 'hello after one blip' },
      { chat: 'chat-a' },
    ));
    await clock.settle();
    assert.equal(fault.failureTimes.length, 1, 'the first attempt, at once, failed');

    await clock.advance(999, (ms) => {
      assert.equal(fault.attemptTimes.length, 1, `the retry pauses 1 s rather than spinning, ${ms} ms in`);
      assert.equal(messages().length, 0, `nothing out yet, ${ms} ms in`);
      assert.equal(sent.done, false, `send still waits, ${ms} ms in`);
    });
    await clock.advance(1);
    assert.equal(messages().length, 1, 'published 1 s after the failure, long before retryMs=20000');
    assert.equal(await clock.until(() => sent.done, POLL_MS), true, 'send sees the result at its next look');
    assert.equal(sent.error, undefined);
    const out = sent.value;

    assert.equal(out.status, 'published', `expected published after short retry, got ${JSON.stringify(out)}`);
    assert.equal(fault.failureTimes.length, 1, 'store failed exactly once before succeeding');
    assert.ok(
      errors.some((e) => e.message === 'SQLITE_BUSY: transient store failure'),
      `onError should record the transient failure: ${JSON.stringify(errors.map((e) => e.message))}`,
    );
    assert.deepEqual(fault.attemptTimes.map((at) => at - start), [0, 1000], 'two attempts, 1 s apart');
    assert.equal(messages().length, 1, 'message published once after retry');
  });
});

test('consecutive store failures keep growing backoff (1 s, 2 s) without spinning and recover', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ clock, toolStore, fault, messages, errors, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 15_000,
      pollMs: POLL_MS,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    const pauses = longPauses(clock);
    fault.arm(2);
    const start = Date.now();
    const sent = follow(tools.send(
      { to: 'owner/mac-b/codex/kq', body: 'hello after two blips' },
      { chat: 'chat-a' },
    ));
    await clock.settle();
    assert.equal(fault.failureTimes.length, 1, 'the first attempt, at once, failed');

    // The second attempt is 1 s after the first, the third 2 s after that.
    await clock.advance(3000, (ms) => {
      assert.equal(fault.attemptTimes.length, ms < 1000 ? 1 : ms < 3000 ? 2 : 3, `attempts, ${ms} ms in`);
      assert.equal(messages().length, ms < 3000 ? 0 : 1, `published only by the third attempt, ${ms} ms in`);
    });
    assert.equal(await clock.until(() => sent.done, POLL_MS), true, 'send sees the result at its next look');
    assert.equal(sent.error, undefined);
    const out = sent.value;

    assert.equal(out.status, 'published', `expected published after two retries, got ${JSON.stringify(out)}`);
    assert.equal(fault.failureTimes.length, 2, 'store failed twice before the third attempt succeeded');
    assert.deepEqual(fault.attemptTimes.map((at) => at - start), [0, 1000, 3000], 'backoffs of 1 s and 2 s');
    assert.deepEqual(pauses, [1000, 2000], 'the second pause is longer than the first');
    assert.equal(
      errors.filter((e) => e.message === 'SQLITE_BUSY: transient store failure').length,
      2,
      'both transient failures reported to onError',
    );
    assert.equal(messages().length, 1, 'message published once');
  });
});

test('contrast: healthy store with large retryMs publishes promptly with zero errors', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ clock, toolStore, messages, errors, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 15_000,
      pollMs: POLL_MS,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    const sent = follow(tools.send(
      { to: 'owner/mac-b/codex/kq', body: 'healthy send' },
      { chat: 'chat-a' },
    ));
    await clock.settle();
    assert.equal(messages().length, 1, 'published with no time passing on the clock');
    assert.equal(await clock.until(() => sent.done, POLL_MS), true, 'send sees the result at its next look');
    assert.equal(sent.error, undefined);

    assert.equal(sent.value.status, 'published');
    assert.deepEqual(errors, []);
    assert.equal(messages().length, 1);
  });
});

test('deferred row whose later kicked pass hits a transient store failure retries after ~1 s backoff instead of waiting retryMs', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ clock, toolStore, fault, observer, messages, errors, room }) => {
    // Seed an `add` row for C with no card yet so the first pass defers it,
    // advancing `seen` to `pending` and recording `lastFull`.
    const cardsBefore = observer.cardLookups;
    enqueue(toolStore, { kind: 'add', payload: { code: codeOf(C) } });
    room.kick();
    await clock.settle();
    assert.equal(observer.cardLookups, cardsBefore + 1, 'the first outbox pass looked for the card and deferred the add row');

    const pollsAfterCard = observer.pollGets;
    await clock.advance(2 * POLL_MS);
    assert.equal(observer.pollGets, pollsAfterCard + 2, 'the first pass is over and the loop polls on');

    assert.equal(rowsOfKind(toolStore, 'add')[0]?.status, 'pending', 'set-up: add row deferred on first pass');
    assert.deepEqual(errors, [], 'set-up: first pass succeeded cleanly');

    // Now store C's current card so the already-seen deferred row becomes publishable,
    // arm 1 transient failure on the outbox handler, and kick while retryMs=20s is not due.
    putCard(toolStore, C, { now: NOW - 1000 });
    fault.arm(1);
    const start = Date.now();
    room.kick();
    await clock.settle();
    assert.equal(fault.failureTimes.length, 1, 'the kicked pass failed at once');

    await clock.advance(999, (ms) => {
      assert.equal(fault.attemptTimes.length, 1, `the retry pauses 1 s rather than spinning, ${ms} ms in`);
      assert.equal(rowsOfKind(toolStore, 'add')[0]?.status, 'pending', `still pending, ${ms} ms in`);
      assert.equal(messages().length, 0, `no hello yet, ${ms} ms in`);
    });
    await clock.advance(1);
    assert.equal(rowsOfKind(toolStore, 'add')[0]?.status, 'done', 'the add row is done 1 s after the failure, long before retryMs=20000');

    assert.equal(fault.failureTimes.length, 1, 'kicked pass failed once before retrying');
    assert.deepEqual(fault.attemptTimes.map((at) => at - start), [0, 1000], 'two attempts, 1 s apart');
    assert.ok(
      errors.some((e) => e.message === 'SQLITE_BUSY: transient store failure'),
      `onError recorded transient failure: ${JSON.stringify(errors.map((e) => e.message))}`,
    );
    assert.equal(rowsOfKind(toolStore, 'add')[0]?.result?.status, 'added');
    assert.equal(messages().length, 1, 'hello published once');
  });
});

test('single transient failure on outbox poll query newest.get() keeps mailroom active, reports to onError, backs off ~1 s, and publishes', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ clock, toolStore, pollFault, messages, errors, states, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 5000,
      pollMs: POLL_MS,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    const statesBefore = states.length;
    pollFault.arm(1);
    const start = Date.now();
    const sent = follow(tools.send(
      { to: 'owner/mac-b/codex/kq', body: 'hello after one poll blip' },
      { chat: 'chat-a' },
    ));
    await clock.settle();
    assert.equal(pollFault.failureTimes.length, 1, 'the poll at once, after the kick, failed');

    await clock.advance(999, (ms) => {
      assert.equal(pollFault.attemptTimes.length, 1, `outboxLoop backs off 1 s after the poll failure, ${ms} ms in`);
      assert.equal(messages().length, 0, `nothing out yet, ${ms} ms in`);
      assert.equal(room.state, 'active', `mailroom must remain active, ${ms} ms in`);
    });
    await clock.advance(1);
    assert.equal(messages().length, 1, 'published 1 s after the failure, long before retryMs/standby');
    assert.equal(await clock.until(() => sent.done, POLL_MS), true, 'send sees the result at its next look');
    assert.equal(sent.error, undefined);
    const out = sent.value;
    const transitions = states.slice(statesBefore);

    assert.equal(room.state, 'active', 'mailroom must remain active');
    assert.deepEqual(transitions, [], `mailroom must never drop to standby on transient poll error (got ${JSON.stringify(transitions)})`);
    assert.equal(out.status, 'published', `expected published after poll retry, got ${JSON.stringify(out)}`);
    assert.equal(pollFault.failureTimes.length, 1, 'poll query failed once before succeeding');
    assert.deepEqual(pollFault.attemptTimes.map((at) => at - start), [0, 1000], 'the retry is 1 s after the failure');
    assert.ok(
      errors.some((e) => e.message === 'SQLITE_BUSY: transient poll failure'),
      `onError must receive the poll error: ${JSON.stringify(errors.map((e) => e.message))}`,
    );
    assert.equal(messages().length, 1, 'message published once');
  });
});

test('consecutive transient failures on outbox poll query newest.get() grow backoff (1 s, 2 s) without spinning and recover without dropping to standby', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ clock, toolStore, pollFault, messages, errors, states, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 15_000,
      pollMs: POLL_MS,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    const statesBefore = states.length;
    const pauses = longPauses(clock);
    pollFault.arm(2);
    const start = Date.now();
    const sent = follow(tools.send(
      { to: 'owner/mac-b/codex/kq', body: 'hello after two poll blips' },
      { chat: 'chat-a' },
    ));
    await clock.settle();
    assert.equal(pollFault.failureTimes.length, 1, 'the poll at once, after the kick, failed');

    await clock.advance(3000, (ms) => {
      assert.equal(pollFault.attemptTimes.length, ms < 1000 ? 1 : ms < 3000 ? 2 : 3, `poll attempts, ${ms} ms in`);
      assert.equal(messages().length, ms < 3000 ? 0 : 1, `published only after the third, ${ms} ms in`);
      assert.equal(room.state, 'active', `mailroom must remain active, ${ms} ms in`);
    });
    assert.equal(await clock.until(() => sent.done, POLL_MS), true, 'send sees the result at its next look');
    assert.equal(sent.error, undefined);
    const out = sent.value;
    const transitions = states.slice(statesBefore);

    assert.equal(room.state, 'active', 'mailroom must remain active');
    assert.deepEqual(transitions, [], `mailroom must never drop to standby on consecutive poll errors (got ${JSON.stringify(transitions)})`);
    assert.equal(out.status, 'published', `expected published after two poll retries, got ${JSON.stringify(out)}`);
    assert.equal(pollFault.failureTimes.length, 2, 'poll query failed twice before succeeding');
    assert.deepEqual(pollFault.attemptTimes.map((at) => at - start), [0, 1000, 3000], 'backoffs of 1 s and 2 s');
    assert.deepEqual(pauses, [1000, 2000], 'the second pause is longer than the first');
    assert.equal(
      errors.filter((e) => e.message === 'SQLITE_BUSY: transient poll failure').length,
      2,
      'both poll failures reported to onError',
    );
    assert.equal(messages().length, 1, 'message published once');
  });
});
