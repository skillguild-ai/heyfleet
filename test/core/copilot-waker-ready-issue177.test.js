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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { claimAnnouncements, attemptCount, readInbox } from '../../core/notices.js';
import { readAll } from './helpers/read-all.js';
import { scratch, waitFor, repoRoot } from './helpers/procs.js';
import { T0, MINUTE, HOUR, loseAndRetake } from './helpers/messages.js';
import { codexStore, setIdentity, within } from '../plugins/codex/helpers.js';
import { sendRecorder, intruderOn, snapshot, claimedIds, logRecorder } from '../plugins/copilot/waker-helpers.js';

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

async function world(t) {
  const { wakeDue, startWaker, wakeHold } = await load();
  const s = scratch(t, 'issue177-ready-');
  const ctx = codexStore(s, path.join(s.dir, 'home')); // the file name is cosmetic
  const { store, lease, file } = ctx;
  await setIdentity(store, 'chat-1', 'kq');
  return {
    s, ctx, store, lease, file, startWaker, wakeHold,
    wake: (send, ready, opts = {}) => wakeDue(store, { lease, send, ready, now: NOW, log: () => {}, ...opts }),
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
  await w.ctx.seed([{ n: 2, toBot: 'nobody', wake: true }]);
  await none('a notice for no chat');
  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true }]);
  await none('an expired notice', { now: T0 + 2 * HOUR });
  readInbox(w.store, { chat: 'chat-1', now: NOW });
  await none('a read notice');
  assert.deepEqual(q.calls, []);

  // One is woken: then the same notice is no reason to ask. Since 2026-12-28
  // a wake that nobody read is retried once 5 minutes later, and that retry
  // asks; after it, nothing that was tried is a reason to ask, also after the
  // hold. Since the maintainer's rule of 2026-12-28 ("no reminder waits") a
  // new notice while a wake is outstanding is a reason to ask: it gets its own
  // send at once, and the two share one retry, 5 minutes after the later send.
  // Until then it was no reason to ask.
  await w.ctx.seed([{ n: 4, toBot: 'kq', wake: true }]);
  assert.deepEqual(await w.wake(q.send, r.ready), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.ok(r.asked >= 1, 'asked before the wake');
  r.asked = 0;
  await none('already tried, before its retry is due', { now: NOW + FIVE_MINUTES - 1 });
  await w.ctx.seed([{ n: 5, toBot: 'kq', wake: true }]);
  assert.deepEqual(await w.wake(q.send, r.ready, { now: NOW + 1000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'a new notice while a wake is outstanding: sent at once');
  assert.ok(r.asked >= 1, 'asked before that send');
  assert.equal(q.calls.length, 2);
  await w.wake(q.send, r.ready, { now: NOW + 1000 + FIVE_MINUTES });
  assert.equal(q.calls.length, 3, 'set-up: the shared retry');
  r.asked = 0;
  await none('already tried and retried, the hold over', { now: NOW + 1000 + FIVE_MINUTES + FIFTEEN_MINUTES + 1 });
  assert.equal(q.calls.length, 3);
});

test('ready is asked before anything is written; its yes gives exactly the wake that there is without ready', T, async (t) => {
  const w = await world(t);
  const [expects, forInfo] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }, { n: 2, toBot: 'kq', wake: false }]);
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
  assert.deepEqual(w.wakeHold(w.store, 'chat-1'), { chat: 'chat-1', at: NOW });
});

test('while ready says no, or throws, nothing is sent and nothing is written (no attempt, no claim, no hold), round after round; the first yes gives one wake', T, async (t) => {
  const noes = [
    ['false', () => false, true],
    ['false, for a notice for information', () => false, false],
    ['a rejection', async () => { throw new Error('ps failed'); }, true],
  ];
  for (const [what, no, wake] of noes) {
    await t.test(what, async (st) => {
      const w = await world(st);
      const [a] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake }]);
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
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = snapshot(w.store);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send, () => { throw new Error('boom'); }), []);
  assert.deepEqual(q.calls, []);
  assert.deepEqual(snapshot(w.store), before);
});

test('a wake that ready allowed and that then fails keeps its attempt, as without ready: not tried again', T, async (t) => {
  const w = await world(t);
  const [a] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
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
      await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
      const q = sendRecorder(true);
      const r = readyRecorder(() => {
        act(w.store);
        return true;
      });
      assert.deepEqual(await w.wake(q.send, r.ready), []);
      assert.equal(r.asked, 1, 'set-up: ready was asked');
      assert.deepEqual(q.calls, []);
      assert.equal(w.wakeHold(w.store, 'chat-1'), null, 'no hold');
    });
  }
});

test('the lease taken over while ready is asked: nothing sent, nothing written', T, async (t) => {
  const w = await world(t);
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = snapshot(w.store);
  const { intruder } = intruderOn(w.s, w.file);
  const q = sendRecorder(true);
  const p = pausedReady();
  const round = w.wake(q.send, p.ready);
  await within(p.started, 5000, 'ready to be asked');
  await waitFor(() => intruder.tryAcquire(), { what: 'the other process to take the lease' });
  p.release(true);
  assert.deepEqual(await round, []);
  assert.deepEqual(q.calls, []);
  assert.deepEqual(snapshot(w.store), before);
});

test('the lease lost and won back while ready is asked: that round sends and writes nothing; the next round wakes', T, async (t) => {
  const w = await world(t);
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = snapshot(w.store);
  const q = sendRecorder(true);
  const p = pausedReady();
  const round = w.wake(q.send, p.ready);
  await within(p.started, 5000, 'ready to be asked');
  await loseAndRetake(w.s, w.file, w.lease);
  p.release(true);
  assert.deepEqual(await round, []);
  assert.deepEqual(q.calls, []);
  assert.deepEqual(snapshot(w.store), before);
  assert.deepEqual(await w.wake(q.send, p.ready), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(q.calls.length, 1);
});

test('startWaker passes ready on: no rounds of sends while it says no, one wake once it says yes', T, async (t) => {
  const w = await world(t);
  const [a] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = snapshot(w.store);
  const q = sendRecorder(true);
  const r = readyRecorder(false);
  const log = logRecorder();
  const waker = w.startWaker({ store: w.store, lease: w.lease, send: q.send, ready: r.ready, everyMs: 5, clock: () => NOW, log: log.log });
  t.after(() => waker.stop());
  await waitFor(() => r.asked >= 5, { what: 'five rounds' });
  assert.deepEqual(q.calls, []);
  assert.deepEqual(snapshot(w.store), before);
  assert.ok(log.lines.length <= 1, `no line per round while the app is closed: ${JSON.stringify(log.lines)}`);
  r.answer = true;
  await waitFor(() => q.calls.length > 0, { what: 'the wake' });
  await waitFor(() => w.attempts(a.id) === 1, { what: 'the attempt' });
  await waker.stop();
  assert.deepEqual(q.calls, [['chat-1', line('kq', 1)]]);
});

test('stop() while ready is being asked: nothing is sent and nothing is written, though ready then says yes', T, async (t) => {
  const w = await world(t);
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const before = rows(w.store);
  const q = sendRecorder(true);
  const p = pausedReady();
  const waker = w.startWaker({ store: w.store, lease: w.lease, send: q.send, ready: p.ready, everyMs: 5, clock: () => NOW, log: () => {} });
  t.after(() => waker.stop());
  await within(p.started, 5000, 'ready to be asked');
  const stopped = waker.stop();
  p.release(true);
  await within(stopped, 5000, 'stop()');
  assert.deepEqual(q.calls, []);
  assert.deepEqual(rows(w.store), before);
  assert.equal(p.asked, 1, 'no further round');
});
