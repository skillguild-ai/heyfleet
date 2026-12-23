// Tests of what runInbox (core/receive.js) tells onError about a message that
// fails for a temporary reason.
//
// Written by another author than the code, from the requirement (spec
// message-delivery "A mailroom that fails says so once") and the interface:
//   - once for each new problem, not for each delivery;
//   - onError gets an Error whose message is problemText of what failed, with
//     nothing else of it: no text, stack or cause;
//   - it is told after the acknowledgement was tried, also when that failed;
//   - what is stored and acknowledged stays the same, whatever onError does;
//   - no word about messages left because the batch's time ran out, nor about a
//     lost lease.
//
// Pub/Sub, sleep and the clock are fakes (helpers/messages.js); the store, the
// lease and the identity file are real, in a scratch folder.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { performance } from 'node:perf_hooks';
import { googleCerts } from '../../core/account-proof.js';
import { loadOrCreateIdentity, readIdentity } from '../../core/identity.js';
import * as receive from '../../core/receive.js';
import {
  A, B, T0, MINUTE, WEEK, ACCOUNT_B, SUBSCRIPTION, JWK, certs as goodCerts,
  makeToken, notice, redeliver, setup, befriend, takeOver, messageRows, fakePubSub, acks, fakeTime, leaseLost,
} from './helpers/messages.js';

const T = { timeout: 30_000 };
const ACCOUNT = 'someone.private@example.com';
const TOKEN = 'ya29.FAKE-access-token-0123456789';
const NOTICE = 'the notice text that only its reader may see';
const QUOTE = `${NOTICE} / ${ACCOUNT} / ${TOKEN}`;
const ROUNDS = 12;

// As a module of its own: while it is missing, only what needs it fails.
const loadProblems = () => import('../../core/problems.js');

const tokenOf = (signed) => makeToken({ signed, email: ACCOUNT_B });
// Its token makes the receiver ask for Google's keys; the good ones have none.
const badNotice = () => notice({ n: 200, body: NOTICE, token: tokenOf, expires: T0 + WEEK });
const goodNotice = (i) => redeliver(notice({ n: i + 1, expires: T0 + WEEK }).pulled, `good-${i}`);

const inboxArgs = (ctx, ps, time, controller, extra = {}) => ({
  lease: ctx.lease,
  pubsub: ps,
  subscription: SUBSCRIPTION,
  identity: A,
  clock: time.clock,
  sleep: time.sleep,
  certs: goodCerts,
  signal: controller.signal,
  ...extra,
});

// A name to look for in a stack: no frame of the first error may be passed on.
function rawFailureFrame(make) {
  return make();
}

// The told error may be logged with everything it holds.
function assertSafe(error, secrets) {
  assert.ok(error instanceof Error, 'an Error');
  assert.ok(!('cause' in error), 'no cause');
  const own = Object.getOwnPropertyNames(error).map((key) => `${key}=${inspect(error[key], { depth: 10, showHidden: true })}`);
  const all = [error.message, String(error.stack), String(error), inspect(error, { depth: 10, showHidden: true }), ...own].join('\n');
  for (const secret of [NOTICE, ACCOUNT, TOKEN, 'ya29.', 'rawFailureFrame', ...secrets]) {
    assert.ok(!all.includes(secret), `must not hold "${secret}": ${all}`);
  }
}

// ---------------------------------------------------------------- the faults

// Each gives: the options for runInbox, onPull (before each batch, whose first
// message is the bad one), heal, the words to expect, and more secrets.
const throwing = (make) => () => {
  const state = { broken: true };
  const certs = async () => {
    if (state.broken) throw rawFailureFrame(make);
    return { keys: [JWK] };
  };
  return { options: { certs }, heal: () => { state.broken = false; } };
};

const FAULTS = [
  ['Google\'s certs cannot be reached', "could not fetch Google's certs: no connection", () => {
    const state = { broken: true };
    const fetch = async () => {
      if (state.broken) throw rawFailureFrame(() => new TypeError(`fetch failed: ${QUOTE}`, { cause: new Error(TOKEN) }));
      return new Response(JSON.stringify({ keys: [JWK] }));
    };
    return { options: { certs: googleCerts({ fetch }) }, heal: () => { state.broken = false; } };
  }],
  ['an error that quotes a notice, an account and a token', 'RangeError', throwing(() => new RangeError(`bad value ${QUOTE}`, { cause: new Error(TOKEN) }))],
  ['an error with a code and other properties', 'Error EIO', throwing(() => Object.assign(new Error(QUOTE), { code: 'EIO', path: QUOTE, account: ACCOUNT }))],
  ['something thrown that is no error', 'an unknown error', throwing(() => QUOTE)],
  ['the store refuses the row', 'store.db: constraint failed', (ctx, bad) => {
    ctx.store.db.exec(
      `CREATE TRIGGER no_store BEFORE INSERT ON messages WHEN NEW.message_id = '${bad.idHex}'
       BEGIN SELECT RAISE(ABORT, '${QUOTE}'); END`,
    );
    return { options: {}, heal: () => ctx.store.db.exec('DROP TRIGGER no_store') };
  }],
  // Damaged only while the first message of a batch is handled: the loop reads
  // the identity before each pull too, and stops there while it stays damaged.
  ['identity.json is damaged', 'identity.json is damaged or cannot be read', (ctx) => {
    const dir = path.join(ctx.s.dir, 'private-folder');
    loadOrCreateIdentity(dir);
    fs.writeFileSync(path.join(dir, 'identity.json'), '{');
    assert.throws(() => readIdentity(dir), (error) => error.message.includes(dir), 'set-up: the first error holds the path');
    let damagedReads = 0;
    let broken = true;
    const identity = () => {
      if (damagedReads === 0) return A;
      damagedReads -= 1;
      return rawFailureFrame(() => readIdentity(dir));
    };
    return {
      options: { identity },
      onPull: () => { damagedReads = broken ? 1 : 0; },
      heal: () => { broken = false; },
      secrets: [dir, 'private-folder'],
    };
  }],
];

// Google delivers the bad notice ROUNDS times, each time with another good one;
// then the fault ends and it comes once more. onError: a function to use
// instead of the recorder, or null for none.
async function runFault(t, makeFault, { onError, bad = badNotice(), good = Array.from({ length: ROUNDS }, (_, i) => goodNotice(i)) } = {}) {
  const ctx = setup(t, { prefix: 'temporary-' });
  befriend(ctx.store, B);
  const fault = makeFault(ctx, bad);
  const time = fakeTime();
  const controller = new AbortController();
  const events = []; // 'ack' and 'told', in their order
  const told = [];
  let storedWhileFailing = null;
  const isStored = () => messageRows(ctx.store).some((row) => row.message_id === bad.idHex);
  const ps = fakePubSub({
    controller,
    pulls: [
      ...good.map((message, i) => () => {
        fault.onPull?.();
        return [redeliver(bad.pulled, `bad-${i}`), message];
      }),
      () => {
        storedWhileFailing = isStored();
        fault.heal();
        fault.onPull?.();
        return [redeliver(bad.pulled, 'bad-healed')];
      },
    ],
    onAck: () => { events.push('ack'); },
  });
  const record = (error) => {
    events.push('told');
    told.push(error);
  };
  const counts = await receive.runInbox(inboxArgs(ctx, ps, time, controller, { ...fault.options, onError: onError === null ? undefined : onError ?? record }));
  return {
    fault, told, events, counts, storedWhileFailing,
    ackIds: acks(ps).map((call) => call.ackIds),
    stored: isStored(),
    rows: messageRows(ctx.store),
    audit: ctx.store.auditLog(),
    sleeps: time.sleeps,
  };
}

const ACKS = [...Array.from({ length: ROUNDS }, (_, i) => [`good-${i}`]), ['bad-healed']];

describe('runInbox: a message that fails for a temporary reason', () => {
  for (const [what, words, makeFault] of FAULTS) {
    test(`${what}: told once over ${ROUNDS} deliveries, in safe words; stored and acknowledged once it ends`, T, async (t) => {
      const r = await runFault(t, makeFault);
      assert.deepEqual(r.ackIds, ACKS, 'the good ones each time, the bad one only at the end');
      assert.equal(r.storedWhileFailing, false, 'set-up: it failed until then');
      assert.equal(r.stored, true, 'stored once the failure ended');
      assert.equal(r.told.length, 1, `told once, got: ${r.told.map((e) => e?.message).join(' | ')}`);
      assert.equal(r.told[0].message, words);
      assertSafe(r.told[0], r.fault.secrets ?? []);
      assert.deepEqual(r.events.slice(0, 2), ['ack', 'told'], 'told after the acknowledgement of its batch');
      // So a tool server writes these words whole, and not "Error".
      const { problemText } = await loadProblems();
      assert.equal(problemText(r.told[0]), words);
    });
  }

  test('two kinds in the same batches: two words, once each', T, async (t) => {
    const ctx = setup(t, { prefix: 'temporary-' });
    befriend(ctx.store, B);
    const one = badNotice();
    const two = notice({ n: 201, body: NOTICE, expires: T0 + WEEK });
    const certs = async () => { throw new RangeError(QUOTE); };
    ctx.store.db.exec(
      `CREATE TRIGGER no_store BEFORE INSERT ON messages WHEN NEW.message_id = '${two.idHex}'
       BEGIN SELECT RAISE(ABORT, '${QUOTE}'); END`,
    );
    const controller = new AbortController();
    const told = [];
    const ps = fakePubSub({
      controller,
      pulls: Array.from({ length: ROUNDS }, (_, i) => [redeliver(one.pulled, `one-${i}`), redeliver(two.pulled, `two-${i}`)]),
    });
    await receive.runInbox(inboxArgs(ctx, ps, fakeTime(), controller, { certs, onError: (error) => told.push(error) }));
    assert.deepEqual(told.map((error) => error.message).sort(), ['RangeError', 'store.db: constraint failed']);
    for (const error of told) assertSafe(error, []);
    assert.deepEqual(acks(ps), [], 'nothing was handled, so nothing is acknowledged');
  });

  test('without onError, with one, and with one that throws: the same rows, audit lines, counts and acknowledgements', T, async (t) => {
    const [, , makeFault] = FAULTS[0];
    const same = { bad: badNotice(), good: Array.from({ length: ROUNDS }, (_, i) => goodNotice(i)) };
    let thrown = 0;
    const none = await runFault(t, makeFault, { ...same, onError: null });
    const recorded = await runFault(t, makeFault, same);
    const throws = await runFault(t, makeFault, {
      ...same,
      onError: () => {
        thrown += 1;
        throw new Error('the report itself fails');
      },
    });
    assert.deepEqual(none.ackIds, ACKS);
    for (const [name, other] of [['a recorder', recorded], ['one that throws', throws]]) {
      for (const key of ['ackIds', 'rows', 'audit', 'counts', 'sleeps']) {
        assert.deepEqual(other[key], none[key], `${name}: ${key}`);
      }
    }
    assert.equal(recorded.told.length, 1, 'set-up: there was something to tell');
    assert.equal(thrown, 1, 'the one that throws was told once too');
  });

  test('told also when the acknowledgement of the batch fails, and after it was tried', T, async (t) => {
    const ctx = setup(t, { prefix: 'temporary-' });
    befriend(ctx.store, B);
    const bad = badNotice();
    const good = goodNotice(0);
    const controller = new AbortController();
    const ackFailure = new Error('acknowledge failed');
    let failed = false;
    const events = [];
    const ps = fakePubSub({
      controller,
      pulls: [1, 2, 3].map((i) => [redeliver(bad.pulled, `bad-${i}`), redeliver(good, `good-${i}`)]),
      onAck: () => { events.push('ack'); },
      ackError: () => {
        if (failed) return null;
        failed = true;
        return ackFailure;
      },
    });
    const certs = async () => { throw new RangeError(QUOTE); };
    await receive.runInbox(inboxArgs(ctx, ps, fakeTime(), controller, { certs, onError: (error) => events.push(error) }));
    assert.equal(events[0], 'ack', 'first the acknowledgement');
    const told = events.filter((event) => event !== 'ack');
    assert.equal(told.filter((error) => error === ackFailure).length, 1, 'the failed acknowledgement, as it is');
    assert.deepEqual(told.filter((error) => error !== ackFailure).map((error) => error.message), ['RangeError'], 'and the message, once');
    assert.equal(events.indexOf('ack', 1), 3, 'both before the next batch, whose acknowledgement works');
    assert.deepEqual(acks(ps).map((call) => call.ackIds), [['good-1'], ['good-2'], ['good-3']]);
  });

  // The clock of the 10 minutes is the process's own; the message clock moves
  // with it, so the test holds for either.
  test('a failure that lasts for hours is told once; one that comes after more than 10 quiet minutes is told again, once', T, async (t) => {
    const ctx = setup(t, { prefix: 'temporary-' });
    befriend(ctx.store, B);
    const time = fakeTime();
    const now = performance.now.bind(performance);
    let moved = 0;
    t.mock.method(performance, 'now', () => now() + moved);
    const wait = (ms) => {
      moved += ms;
      time.advance(ms);
    };
    const bad = badNotice();
    const controller = new AbortController();
    const told = [];
    const toldBefore = [];
    let tries = 0;
    const again = (ms) => () => {
      wait(ms);
      toldBefore.push(told.length);
      tries += 1;
      return [redeliver(bad.pulled, `bad-${tries}`)];
    };
    const ps = fakePubSub({
      controller,
      pulls: [...Array.from({ length: 40 }, () => again(9 * MINUTE)), again(11 * MINUTE), again(MINUTE)],
    });
    const certs = async () => { throw new RangeError(QUOTE); };
    await receive.runInbox(inboxArgs(ctx, ps, time, controller, { certs, onError: (error) => told.push(error) }));
    assert.equal(toldBefore[40], 1, 'once in 6 hours');
    assert.equal(toldBefore[41], 2, 'new after 11 minutes');
    assert.equal(told.length, 2, 'and not repeated');
  });
});

describe('runInbox: what is no problem of a message', () => {
  test('messages left because the time of the batch ran out: nothing is told', T, async (t) => {
    const ctx = setup(t, { prefix: 'temporary-' });
    befriend(ctx.store, B);
    const time = fakeTime();
    const controller = new AbortController();
    const told = [];
    const ps = fakePubSub({ controller, pulls: [Array.from({ length: 14 }, (_, i) => notice({ n: i + 1, token: tokenOf }).pulled)] });
    const slowCerts = async () => {
      time.advance(5000);
      return { keys: [JWK] };
    };
    const counts = await receive.runInbox(inboxArgs(ctx, ps, time, controller, { certs: slowCerts, onError: (error) => told.push(error) }));
    assert.ok(counts.temporary > 0, 'set-up: some were left');
    assert.ok(counts.stored > 0, 'set-up: some were stored');
    assert.deepEqual(told, []);
  });

  test('some failed and the rest was left: only the failure is told', T, async (t) => {
    const ctx = setup(t, { prefix: 'temporary-' });
    befriend(ctx.store, B);
    const time = fakeTime();
    const controller = new AbortController();
    const told = [];
    let asked = 0;
    const ps = fakePubSub({ controller, pulls: [Array.from({ length: 14 }, (_, i) => notice({ n: i + 1, token: tokenOf }).pulled)] });
    const slowFailure = async () => {
      asked += 1;
      time.advance(5000);
      throw new RangeError(QUOTE);
    };
    await receive.runInbox(inboxArgs(ctx, ps, time, controller, { certs: slowFailure, onError: (error) => told.push(error) }));
    assert.ok(asked > 1 && asked < 14, `set-up: some failed, some were left (${asked} tried)`);
    assert.deepEqual(told.map((error) => error.message), ['RangeError']);
    assert.deepEqual(acks(ps), []);
  });

  test('a lease lost while a message is handled: runInbox rejects with it, and nothing is told', T, async (t) => {
    const ctx = setup(t, { prefix: 'temporary-' });
    befriend(ctx.store, B);
    const controller = new AbortController();
    const told = [];
    const ps = fakePubSub({ controller, pulls: [[badNotice().pulled]] });
    const certs = async () => {
      await takeOver(ctx.s, ctx.file);
      return { keys: [JWK] };
    };
    await assert.rejects(receive.runInbox(inboxArgs(ctx, ps, fakeTime(), controller, { certs, onError: (error) => told.push(error) })), leaseLost);
    assert.deepEqual(told, []);
    assert.deepEqual(acks(ps), []);
    assert.deepEqual(messageRows(ctx.store), []);
  });
});
