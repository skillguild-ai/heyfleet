// Tests of the `ready` option of Copilot's waker
// (core/copilot-waker.js wakeDue and startWaker).
//
// Requirement: while the app is closed, nothing is sent, nothing
// opens the app, and the try is not used up. The wake comes after the app is
// opened again. `ready` says whether the app runs. It is asked only when a wake
// would be tried now, and before anything is written. Without it the waker is
// as before (test/core/copilot-waker.test.js).
//
// A real store under <repo>/.tmp, notices stored through receiveBatch, `send`
// and `ready` stand-ins. No program runs.
//
// Time (2027-01-01): no real time decides a result here. Every test puts Date,
// setTimeout, setInterval and performance.now on a clock that only it moves
// (fixtures/held-clock.js), before any lease or waker exists. What is waited
// for is waited for on that clock, up to a limit, and one that does not come by
// then is an assertion. That something does not happen is checked after each
// millisecond of a span of that clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { claimAnnouncements, attemptCount, readInbox } from '../../core/notices.js';
import { readAll } from './helpers/read-all.js';
import { scratch, repoRoot } from './helpers/procs.js';
import { T0, MINUTE, HOUR, loseAndRetake } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { sendRecorder, intruderOn, snapshot, claimedIds, logRecorder, watchLease } from '../plugins/copilot/waker-helpers.js';
import { heldClock } from './fixtures/held-clock.js';
import { watch } from './fixtures/held-watch.js';

const load = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-waker.js')).href);
const NOW = T0 + 5 * MINUTE; // after the seeded notices arrived, before they expire
const FIFTEEN_MINUTES = 15 * MINUTE;
const FIVE_MINUTES = 5 * MINUTE; // the retry of a wake that nobody read (2026-12-28)
const T = { timeout: 30_000 };

const line = (bot, n) =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;

// ready(): records each call and answers `answer` (a value, or a function).
function readyRecorder(answer) {
  const r = { asked: 0, answer };
  r.ready = async () => {
    r.asked += 1;
    return typeof r.answer === 'function' ? r.answer() : r.answer;
  };
  return r;
}

// A ready whose first call waits until release(answer); later calls answer
// `later`. `started` resolves when the first call has begun.
function pausedReady({ later = true } = {}) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const p = {
    asked: 0,
    started,
    release: (answer = true) => release(answer),
    ready: async () => {
      p.asked += 1;
      if (p.asked > 1) return later;
      entered();
      return gate;
    },
  };
  return p;
}

// The lease to hand to a waker, which counts each commit and each check that is
// made on it: a round that finds nothing to do, or was stopped, writes nothing,
// and shows only here (2027-01-01).
function countedLease(real) {
  const counted = { uses: 0 };
  counted.lease = watchLease(real, {
    afterCommit: () => { counted.uses += 1; },
    check: (check) => {
      counted.uses += 1;
      return check();
    },
  });
  return counted;
}

// The chat's wake records (wakeRecords, since 2026-12-28, when the hold went):
// only each record's notices, the time its send ended and whether it is
// pending are compared, so that a field left out decides nothing.
async function world(t) {
  const waker = await load();
  const { wakeDue, startWaker } = waker;
  const records = (store, chat) => {
    assert.equal(typeof waker.wakeRecords, 'function', 'copilot-waker.js exports wakeRecords');
    return waker.wakeRecords(store, chat).map((r) => ({
      ids: [...r.ids].sort(), ...(r.at === undefined ? {} : { at: r.at }), ...(r.pending ? { pending: true } : {}),
    }));
  };
  const s = scratch(t, 'issue177-ready-');
  const clock = heldClock(t, NOW);
  const ctx = codexStore(s, path.join(s.dir, 'home')); // the file name is cosmetic
  const { store, lease, file } = ctx;
  await setIdentity(store, 'chat-1', 'kq');
  // start() begins one wake round; wake() also waits for it, and seed() for the
  // product's receive path. Neither waits for a timer here, so each must end
  // with the clock standing still: one that does not is an assertion, not a
  // hang (2027-01-01).
  const start = (send, ready, opts = {}) => wakeDue(store, { lease, send, ready, now: NOW, log: () => {}, ...opts });
  return {
    s, clock, store, lease, file, startWaker, records, start,
    wake: (send, ready, opts) => clock.finish(start(send, ready, opts), 'the wake round', 0),
    seed: (list) => clock.finish(ctx.seed(list), 'the notices are seeded', 0),
    attempts: (id, chat = 'chat-1') => attemptCount(store, { messageId: id, chat, channel: 'send' }),
    claimed: (chat = 'chat-1') => claimedIds(store, chat),
  };
}

// The rows without the count of this connection's own writes, for tests in
// which the test itself writes meanwhile.
const rows = (store) => {
  const { totalChanges, ...rest } = snapshot(store);
  return rest;
};

test('ready is not asked when no wake would be tried: no notice, one for no chat, one expired, one read, one already tried, or a wake outstanding', T, async (t) => {
  const w = await world(t);
  const r = readyRecorder(true);
  const q = sendRecorder(true);
  const none = async (what, opts) => {
    const before = snapshot(w.store);
    assert.deepEqual(await w.wake(q.send, r.ready, opts), [], what);
    assert.equal(r.asked, 0, `${what}: not asked`);
    assert.deepEqual(snapshot(w.store), before, `${what}: nothing written`);
  };
  await none('no notice');
  await w.seed([{ n: 2, toBot: 'nobody', wake: true }]);
  await none('a notice for no chat');
  await w.seed([{ n: 3, toBot: 'kq', wake: true }]);
  await none('an expired notice', { now: T0 + 2 * HOUR });
  readInbox(w.store, { chat: 'chat-1', now: NOW });
  await none('a read notice');
  assert.deepEqual(q.calls, []);

  // One is woken: then the same notice is no reason to ask. Since 2026-12-28
  // a wake that nobody read is retried once 5 minutes later, and that retry
  // asks; after it, nothing that was tried is a reason to ask. Since the
  // maintainer's rule of 2026-12-28 ("no reminder waits") a new notice while a
  // wake is outstanding is a reason to ask: it gets its own send at once. Since
  // the same day the two wakes share one retry, due 5 minutes after the
  // earlier send, which counts for both: after it, the later wake gives no
  // reason to ask. Until then the shared retry came after the later send, for
  // a while each wake had its own, and before that the new notice was no
  // reason to ask.
  await w.seed([{ n: 4, toBot: 'kq', wake: true }]);
  assert.deepEqual(await w.wake(q.send, r.ready), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.ok(r.asked >= 1, 'asked before the wake');
  r.asked = 0;
  await none('already tried, before its retry is due', { now: NOW + FIVE_MINUTES - 1 });
  await w.seed([{ n: 5, toBot: 'kq', wake: true }]);
  assert.deepEqual(await w.wake(q.send, r.ready, { now: NOW + 1000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'a new notice while a wake is outstanding: sent at once');
  assert.ok(r.asked >= 1, 'asked before that send');
  assert.equal(q.calls.length, 2);
  r.asked = 0;
  await w.wake(q.send, r.ready, { now: NOW + FIVE_MINUTES });
  assert.ok(r.asked >= 1, 'the shared retry asks');
  assert.equal(q.calls.length, 3, 'set-up: the shared retry, 5 minutes after the earlier send');
  r.asked = 0;
  // The retry's own send announced nothing new, so its record holds no
  // notice; the design lets the next round's sweep drop such a record
  // (2026-12-28). One round first, which must not ask either, so that the
  // check of "nothing written" does not depend on when that happens.
  assert.deepEqual(await w.wake(q.send, r.ready, { now: NOW + 1000 + FIVE_MINUTES + FIFTEEN_MINUTES }), [], 'set-up: nothing to try');
  assert.equal(r.asked, 0, 'set-up: not asked');
  await none('already tried and retried', { now: NOW + 1000 + FIVE_MINUTES + FIFTEEN_MINUTES + 1 });
  assert.equal(q.calls.length, 3, 'nothing after the shared retry: it counted for the later wake too');
});

test('ready is asked before anything is written; its yes gives exactly the wake that there is without ready', T, async (t) => {
  const w = await world(t);
  const [expects, forInfo] = await w.seed([{ n: 1, toBot: 'kq', wake: true }, { n: 2, toBot: 'kq', wake: false }]);
  const before = snapshot(w.store);
  const seen = [];
  const q = sendRecorder(() => {
    seen.push('send');
    return true;
  });
  const r = readyRecorder(() => {
    seen.push('ready');
    assert.deepEqual(snapshot(w.store), before, 'nothing written yet');
    return true;
  });
  assert.deepEqual(await w.wake(q.send, r.ready), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.deepEqual(seen, ['ready', 'send']);
  assert.deepEqual(q.calls, [['chat-1', line('kq', 2)]]);
  assert.equal(w.attempts(expects.id), 1);
  assert.equal(w.attempts(forInfo.id), 1);
  assert.deepEqual(w.claimed(), [expects.id, forInfo.id].sort());
  assert.deepEqual(w.records(w.store, 'chat-1'), [{ ids: [expects.id, forInfo.id].sort(), at: NOW }], 'its record (2026-12-28)');
});

test('while ready says no, or throws, nothing is sent and nothing is written (no attempt, no claim, no record), round after round; the first yes gives one wake', T, async (t) => {
  const noes = [
    ['false', () => false, true],
    ['false, for a notice for information', () => false, false],
    ['a rejection', async () => { throw new Error('ps failed'); }, true],
  ];
  for (const [what, no, wake] of noes) {
    await t.test(what, async (st) => {
      const w = await world(st);
      const [a] = await w.seed([{ n: 1, toBot: 'kq', wake }]);
      const before = snapshot(w.store);
      const q = sendRecorder(true);
      const r = readyRecorder(no);
      for (let i = 1; i <= 5; i++) {
        assert.deepEqual(await w.wake(q.send, r.ready, { now: NOW + i * 1000 }), []);
        assert.equal(r.asked, i, 'the next round tries again');
      }
      assert.deepEqual(q.calls, []);
      assert.deepEqual(snapshot(w.store), before, 'nothing written');
      assert.equal(w.attempts(a.id), 0);

      r.answer = true;
      assert.deepEqual(await w.wake(q.send, r.ready, { now: NOW + 6000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
      // Before its retry is due (since 2026-12-28, 5 minutes after the wake).
      assert.deepEqual(await w.wake(q.send, r.ready, { now: NOW + 6000 + FIVE_MINUTES - 1 }), []);
      assert.deepEqual(q.calls, [['chat-1', line('kq', 1)]], 'one wake');
      assert.equal(w.attempts(a.id), 1);
    });
  }
});

test('a ready that throws at once, not as a promise, counts as no', T, async (t) => {
  const w = await world(t);
  await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = snapshot(w.store);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send, () => { throw new Error('boom'); }), []);
  assert.deepEqual(q.calls, []);
  assert.deepEqual(snapshot(w.store), before);
});

test('a wake that ready allowed and that then fails keeps its attempt, as without ready: not tried again', T, async (t) => {
  const w = await world(t);
  const [a] = await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = sendRecorder(false);
  const r = readyRecorder(true);
  assert.deepEqual(await w.wake(q.send, r.ready), [{ bot: 'kq', chat: 'chat-1', ok: false }]);
  assert.deepEqual(await w.wake(q.send, r.ready, { now: NOW + 1000 }), []);
  assert.equal(q.calls.length, 1);
  assert.equal(w.attempts(a.id), 1);
  assert.deepEqual(w.claimed(), [], 'its claim is released');
});

test('a notice that the chat reads, or is told of by its session start, while ready is asked is not woken for', T, async (t) => {
  const meanwhile = [
    ['read', (store) => assert.equal(readAll(store, { chat: 'chat-1', now: NOW }).length, 1)],
    ['hinted', (store) => assert.ok(claimAnnouncements(store, { chat: 'chat-1', now: NOW }).hint)],
  ];
  for (const [what, act] of meanwhile) {
    await t.test(what, async (st) => {
      const w = await world(st);
      await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
      const q = sendRecorder(true);
      const r = readyRecorder(() => {
        act(w.store);
        return true;
      });
      assert.deepEqual(await w.wake(q.send, r.ready), []);
      assert.equal(r.asked, 1, 'set-up: ready was asked');
      assert.deepEqual(q.calls, []);
      assert.deepEqual(w.records(w.store, 'chat-1'), [], 'no record (2026-12-28: no hold any more)');
    });
  }
});

test('the lease taken over while ready is asked: nothing sent, nothing written', T, async (t) => {
  const w = await world(t);
  await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = snapshot(w.store);
  const { intruder } = intruderOn(w.s, w.file);
  const q = sendRecorder(true);
  const p = pausedReady();
  const round = w.start(q.send, p.ready);
  await w.clock.finish(p.started, 'ready to be asked', 0);
  let taken = false;
  await w.clock.until(() => (taken ||= intruder.tryAcquire()), 'the other process to take the lease', 1);
  p.release(true);
  assert.deepEqual(await w.clock.finish(round, 'that round', 0), []);
  assert.deepEqual(q.calls, []);
  assert.deepEqual(snapshot(w.store), before);
});

test('the lease lost and won back while ready is asked: that round sends and writes nothing; the next round wakes', T, async (t) => {
  const w = await world(t);
  await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = snapshot(w.store);
  const q = sendRecorder(true);
  const p = pausedReady();
  const round = w.start(q.send, p.ready);
  await w.clock.finish(p.started, 'ready to be asked', 0);
  // The other holder waits until this lease is 50 ms old, on this clock.
  await w.clock.finish(loseAndRetake(w.s, w.file, w.lease), 'the lease lost and won back', 3000);
  p.release(true);
  assert.deepEqual(await w.clock.finish(round, 'that round', 0), []);
  assert.deepEqual(q.calls, []);
  assert.deepEqual(snapshot(w.store), before);
  assert.deepEqual(await w.wake(q.send, p.ready), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(q.calls.length, 1);
});

test('startWaker passes ready on: no rounds of sends while it says no, one wake once it says yes', T, async (t) => {
  const w = await world(t);
  const [a] = await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = snapshot(w.store);
  const q = sendRecorder(true);
  const r = readyRecorder(false);
  const log = logRecorder();
  const counted = countedLease(w.lease);
  const waker = w.startWaker({ store: w.store, lease: counted.lease, send: q.send, ready: r.ready, everyMs: 5, clock: () => NOW, log: log.log });
  // Not awaited: the test's own stop() below is the one that is judged.
  t.after(() => { void waker.stop(); });
  const nothingSent = () => {
    assert.deepEqual(q.calls, []);
    assert.deepEqual(snapshot(w.store), before);
    assert.ok(log.lines.length <= 1, `no line per round while the app is closed: ${JSON.stringify(log.lines)}`);
  };
  // One round at the start and one every 5 ms: the fifth is due at 20 ms.
  await w.clock.until(() => r.asked >= 1, 'the first round', 0);
  const first = counted.uses;
  await w.clock.until(() => {
    nothingSent();
    return r.asked >= 5;
  }, 'five rounds', 20);
  assert.ok(counted.uses > first, `the later rounds use the lease handed in: ${first}, then ${counted.uses}`);
  await watch(w.clock, 20, nothingSent);
  r.answer = true;
  await w.clock.until(() => q.calls.length > 0, 'the wake', 5);
  await w.clock.until(() => w.attempts(a.id) === 1, 'the attempt', 0);
  await w.clock.finish(waker.stop(), 'stop()', 0);
  assert.deepEqual(q.calls, [['chat-1', line('kq', 1)]]);
  const asked = r.asked;
  const used = counted.uses;
  const after = snapshot(w.store);
  await watch(w.clock, 20, () => {
    assert.equal(counted.uses, used, 'no round uses the lease after stop()');
    assert.equal(r.asked, asked, 'no round after stop()');
    assert.equal(q.calls.length, 1, 'no send after stop()');
    assert.deepEqual(snapshot(w.store), after, 'nothing written after stop()');
  });
});

test('stop() while ready is being asked: nothing is sent and nothing is written, though ready then says yes', T, async (t) => {
  const w = await world(t);
  await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = rows(w.store);
  const q = sendRecorder(true);
  const p = pausedReady();
  const counted = countedLease(w.lease);
  const waker = w.startWaker({ store: w.store, lease: counted.lease, send: q.send, ready: p.ready, everyMs: 5, clock: () => NOW, log: () => {} });
  // Not awaited: the test's own stop() below is the one that is judged.
  t.after(() => { void waker.stop(); });
  await w.clock.finish(p.started, 'ready to be asked', 0);
  assert.ok(counted.uses > 0, 'the round uses the lease handed in');
  const stopped = waker.stop();
  p.release(true);
  await w.clock.finish(stopped, 'stop()', 0);
  const used = counted.uses;
  const quiet = () => {
    assert.equal(counted.uses, used, 'no round uses the lease after stop()');
    assert.deepEqual(q.calls, []);
    assert.deepEqual(rows(w.store), before);
    assert.equal(p.asked, 1, 'no further round');
  };
  quiet();
  await watch(w.clock, 20, quiet);
});
