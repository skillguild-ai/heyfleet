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
import { repoRoot, waitFor } from './helpers/procs.js';
import { A, B, C, NOW, ACCOUNT_A, certs } from './helpers/messages.js';
import { idText, codeOf, putCard, befriendOn, rowsOfKind } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';

const INBOX = `inbox-${idText(A.id)}`;
const DIR = `dir-${idText(A.id)}`;
const ADDRESS_A = 'owner/mac-a/claude-code';
const PROJECT = 'heyfleet-test';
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

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

// Wraps store.db.prepare to support:
// 1. `fault`: throws a transient non-LEASE_LOST error on the first `count`
//    outbox-handler friend lookups (`FROM friends WHERE id = ?`, no JOIN).
// 2. `pollFault`: throws a transient non-LEASE_LOST error on the first `count`
//    `.get()` calls of the outbox poll query
//    (`SELECT max(seq) AS seq FROM outbox WHERE status = 'pending'`).
// 3. `observer`: counts poll `.get()` calls and `FROM cards` lookups so tests
//    can wait deterministically for a deferred pass to complete without sleeps.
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

    if (/\bFROM\s+cards\b/i.test(text)) {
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

// The pauses of a second or more that are asked for from now on, in ms. On a
// busy machine the measured time between two attempts holds the work as well,
// so only this shows how the pause grows.
function longPauses(t) {
  const real = timers.setTimeout;
  const asked = [];
  timers.setTimeout = (ms, ...rest) => {
    if (ms >= 1000) asked.push(ms);
    return real(ms, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => {
    timers.setTimeout = real;
    syncBuiltinESMExports();
  });
  return asked;
}

async function withMailroom(t, { retryMs = 20_000 } = {}, fn) {
  const tmp = makeTmpDir(t);
  const file = path.join(tmp.dir, 'store.db');
  const toolStore = openStore(file);
  tmp.onCleanup(() => toolStore.close());
  befriendOn(toolStore, A, B);
  setChat(toolStore, { chat: 'chat-a', bot: 'kb-a', now: NOW });

  const roomStore = openStore(file);
  tmp.onCleanup(() => roomStore.close());
  const { fault, pollFault, observer } = instrumentStore(roomStore);

  const google = fakeGoogle({ emptyWaitMs: 10 });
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
    pollMs: 20,
    retryMs,
    minEmptyGapMs: 10,
    onError: (e) => errors.push(e),
    onState: (st) => states.push(st),
  });
  t.after(async () => {
    await within(Promise.resolve().then(() => room.stop()), 5000, 'room.stop()').catch(() => {});
  });

  try {
    await waitFor(() => room.state === 'active', { timeoutMs: 3000, what: 'mailroom to become active' });
    await waitFor(
      () => pubsub.publishes.some((p) => p.topic === 'directory'),
      { timeoutMs: 3000, what: 'initial card publish' },
    );
    await fn({ toolStore, roomStore, fault, pollFault, observer, google, pubsub, errors, states, room });
  } finally {
    await within(Promise.resolve().then(() => room.stop()), 5000, 'room.stop()').catch(() => {});
  }
}

test('single transient store failure retries after ~1 s backoff so send succeeds well before retryMs', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ toolStore, fault, pubsub, errors, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 5000,
      pollMs: 20,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    fault.arm(1);
    const start = performance.now();
    const out = await tools.send(
      { to: 'owner/mac-b/codex/kb', body: 'hello after one blip' },
      { chat: 'chat-a' },
    );
    const elapsed = performance.now() - start;

    assert.equal(out.status, 'published', `expected published after short retry, got ${JSON.stringify(out)}`);
    assert.equal(fault.failureTimes.length, 1, 'store failed exactly once before succeeding');
    assert.ok(
      errors.some((e) => e.message === 'SQLITE_BUSY: transient store failure'),
      `onError should record the transient failure: ${JSON.stringify(errors.map((e) => e.message))}`,
    );
    assert.ok(elapsed >= 700, `retry should pause ~1 s rather than spinning (elapsed ${Math.round(elapsed)} ms)`);
    assert.ok(elapsed < 5000, `send must succeed well before retryMs=20000 (elapsed ${Math.round(elapsed)} ms)`);
    const sentMessages = pubsub.publishes.filter((p) => p.topic === 'messages');
    assert.equal(sentMessages.length, 1, 'message published once after retry');
  });
});

test('consecutive store failures keep growing backoff (1 s, 2 s) without spinning and recover', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ toolStore, fault, pubsub, errors, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 15_000,
      pollMs: 20,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    const pauses = longPauses(t);
    fault.arm(2);
    const out = await tools.send(
      { to: 'owner/mac-b/codex/kb', body: 'hello after two blips' },
      { chat: 'chat-a' },
    );

    assert.equal(out.status, 'published', `expected published after two retries, got ${JSON.stringify(out)}`);
    assert.equal(fault.failureTimes.length, 2, 'store failed twice before the third attempt succeeded');
    assert.ok(fault.attemptTimes.length >= 3, `expected at least 3 attempts, got ${fault.attemptTimes.length}`);

    const gap1 = fault.attemptTimes[1] - fault.attemptTimes[0];
    const gap2 = fault.attemptTimes[2] - fault.attemptTimes[1];
    const totalGap = fault.attemptTimes[2] - fault.attemptTimes[0];

    assert.ok(gap1 >= 750, `first backoff should be ~1 s, not a fast spin (got ${Math.round(gap1)} ms)`);
    assert.ok(gap2 >= 1500, `second backoff should grow to ~2 s (got ${Math.round(gap2)} ms)`);
    assert.deepEqual(pauses, [1000, 2000], 'the second pause is longer than the first');
    assert.ok(totalGap >= 2400 && totalGap < 15_000, `total retry duration (${Math.round(totalGap)} ms) should reflect ~3 s growing backoff`);
    assert.equal(
      errors.filter((e) => e.message === 'SQLITE_BUSY: transient store failure').length,
      2,
      'both transient failures reported to onError',
    );
    assert.equal(pubsub.publishes.filter((p) => p.topic === 'messages').length, 1, 'message published once');
  });
});

test('contrast: healthy store with large retryMs publishes promptly with zero errors', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ toolStore, pubsub, errors, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 15_000,
      pollMs: 20,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    const start = performance.now();
    const out = await tools.send(
      { to: 'owner/mac-b/codex/kb', body: 'healthy send' },
      { chat: 'chat-a' },
    );
    const elapsed = performance.now() - start;

    assert.equal(out.status, 'published');
    assert.ok(elapsed < 5000, `healthy send should finish quickly (elapsed ${Math.round(elapsed)} ms)`);
    assert.deepEqual(errors, []);
    assert.equal(pubsub.publishes.filter((p) => p.topic === 'messages').length, 1);
  });
});

test('deferred row whose later kicked pass hits a transient store failure retries after ~1 s backoff instead of waiting retryMs', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ toolStore, fault, observer, pubsub, errors, room }) => {
    // Seed an `add` row for C with no card yet so the first pass defers it,
    // advancing `seen` to `pending` and recording `lastFull`.
    const cardsBefore = observer.cardLookups;
    enqueue(toolStore, { kind: 'add', payload: { code: codeOf(C) } });
    room.kick();

    await waitFor(
      () => observer.cardLookups > cardsBefore,
      { timeoutMs: 3000, what: 'first outbox pass to inspect cards and defer add row' },
    );
    const pollsAfterCard = observer.pollGets;
    await waitFor(
      () => observer.pollGets >= pollsAfterCard + 2,
      { timeoutMs: 3000, what: 'first outbox pass to finish and return to poll loop' },
    );

    assert.equal(rowsOfKind(toolStore, 'add')[0]?.status, 'pending', 'set-up: add row deferred on first pass');
    assert.deepEqual(errors, [], 'set-up: first pass succeeded cleanly');

    // Now store C's current card so the already-seen deferred row becomes publishable,
    // arm 1 transient failure on the outbox handler, and kick while retryMs=20s is not due.
    putCard(toolStore, C, { now: NOW - 1000 });
    fault.arm(1);
    const start = performance.now();
    room.kick();

    await waitFor(
      () => rowsOfKind(toolStore, 'add')[0]?.status === 'done' && pubsub.publishes.some((p) => p.topic === 'messages'),
      { timeoutMs: 5000, what: 'deferred add row to recover after ~1 s backoff and publish hello' },
    );
    const elapsed = performance.now() - start;

    assert.equal(fault.failureTimes.length, 1, 'kicked pass failed once before retrying');
    assert.ok(
      errors.some((e) => e.message === 'SQLITE_BUSY: transient store failure'),
      `onError recorded transient failure: ${JSON.stringify(errors.map((e) => e.message))}`,
    );
    assert.ok(elapsed >= 700, `retry should pause ~1 s rather than spinning (elapsed ${Math.round(elapsed)} ms)`);
    assert.ok(elapsed < 5000, `must retry well before retryMs=20000 (elapsed ${Math.round(elapsed)} ms)`);
    assert.equal(rowsOfKind(toolStore, 'add')[0]?.result?.status, 'added');
    assert.equal(pubsub.publishes.filter((p) => p.topic === 'messages').length, 1, 'hello published once');
  });
});

test('single transient failure on outbox poll query newest.get() keeps mailroom active, reports to onError, backs off ~1 s, and publishes', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ toolStore, pollFault, pubsub, errors, states, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 5000,
      pollMs: 20,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    const statesBefore = states.length;
    pollFault.arm(1);
    const start = performance.now();
    const out = await tools.send(
      { to: 'owner/mac-b/codex/kb', body: 'hello after one poll blip' },
      { chat: 'chat-a' },
    );
    const elapsed = performance.now() - start;
    const transitions = states.slice(statesBefore);

    assert.equal(room.state, 'active', 'mailroom must remain active');
    assert.deepEqual(transitions, [], `mailroom must never drop to standby on transient poll error (got ${JSON.stringify(transitions)})`);
    assert.equal(out.status, 'published', `expected published after poll retry, got ${JSON.stringify(out)}`);
    assert.equal(pollFault.failureTimes.length, 1, 'poll query failed once before succeeding');
    assert.ok(pollFault.attemptTimes.length >= 2, `expected retry attempt after poll failure, got ${pollFault.attemptTimes.length}`);
    assert.ok(
      errors.some((e) => e.message === 'SQLITE_BUSY: transient poll failure'),
      `onError must receive the poll error: ${JSON.stringify(errors.map((e) => e.message))}`,
    );
    const gap1 = pollFault.attemptTimes[1] - pollFault.attemptTimes[0];
    assert.ok(gap1 >= 700, `outboxLoop should back off ~1 s after poll failure (got ${Math.round(gap1)} ms)`);
    assert.ok(elapsed < 5000, `send must succeed well before retryMs/standby (elapsed ${Math.round(elapsed)} ms)`);
    assert.equal(pubsub.publishes.filter((p) => p.topic === 'messages').length, 1, 'message published once');
  });
});

test('consecutive transient failures on outbox poll query newest.get() grow backoff (1 s, 2 s) without spinning and recover without dropping to standby', T, async (t) => {
  await withMailroom(t, { retryMs: 20_000 }, async ({ toolStore, pollFault, pubsub, errors, states, room }) => {
    const tools = createTools({
      store: toolStore,
      identity: A,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      submitTimeoutMs: 15_000,
      pollMs: 20,
      kick: () => room.kick(),
      clock: () => NOW,
    });

    const statesBefore = states.length;
    const pauses = longPauses(t);
    pollFault.arm(2);
    const out = await tools.send(
      { to: 'owner/mac-b/codex/kb', body: 'hello after two poll blips' },
      { chat: 'chat-a' },
    );
    const transitions = states.slice(statesBefore);

    assert.equal(room.state, 'active', 'mailroom must remain active');
    assert.deepEqual(transitions, [], `mailroom must never drop to standby on consecutive poll errors (got ${JSON.stringify(transitions)})`);
    assert.equal(out.status, 'published', `expected published after two poll retries, got ${JSON.stringify(out)}`);
    assert.equal(pollFault.failureTimes.length, 2, 'poll query failed twice before succeeding');
    assert.ok(pollFault.attemptTimes.length >= 3, `expected at least 3 poll attempts, got ${pollFault.attemptTimes.length}`);

    const gap1 = pollFault.attemptTimes[1] - pollFault.attemptTimes[0];
    const gap2 = pollFault.attemptTimes[2] - pollFault.attemptTimes[1];
    const totalGap = pollFault.attemptTimes[2] - pollFault.attemptTimes[0];

    assert.ok(gap1 >= 750, `first poll backoff should be ~1 s (got ${Math.round(gap1)} ms)`);
    assert.ok(gap2 >= 1500, `second poll backoff should grow to ~2 s (got ${Math.round(gap2)} ms)`);
    assert.deepEqual(pauses, [1000, 2000], 'the second pause is longer than the first');
    assert.ok(totalGap >= 2400 && totalGap < 15_000, `total poll backoff (${Math.round(totalGap)} ms) should reflect ~3 s growing backoff`);
    assert.equal(
      errors.filter((e) => e.message === 'SQLITE_BUSY: transient poll failure').length,
      2,
      'both poll failures reported to onError',
    );
    assert.equal(pubsub.publishes.filter((p) => p.topic === 'messages').length, 1, 'message published once');
  });
});
