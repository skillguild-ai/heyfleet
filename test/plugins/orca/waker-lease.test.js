// Tests for the lease in the Orca plugin's wake:
// plugins/orca/lib/waker.js wakeDue, startWaker.
// Requirement: a round belongs to the lease generation it started
// under. The mailroom keeps one Lease object, which can lose the lease and
// win it back under a new generation while a round waits.
//   A lost, or lost and won back, during a delivery: whatever deliver gives,
//     the old round writes nothing, delivers nothing more, resolves, and logs
//     one line about the lease with no notice text; also while another writer
//     holds the database;
//   B lost, or lost and won back, after a claim, before its delivery: no
//     delivery, no write (the claim is not released), nothing further, and the
//     same one line;
//   C taken over between the check after a delivery and the recording commit:
//     nothing written, one line, the round stops;
//   D startWaker: getBots, the home sync and the wake are one generation;
//   E a later round under the new generation delivers the rest, and not the
//     notice that was in flight.
// Spec: docs/design.md "Mailroom: one per identity" (the lease checks) and the
//   normative rules under the wake table (at most once per chat).
//
// The store and the Lease objects are real; the lease is taken over from a
// second connection. Notices are stored through receiveBatch (orcaStore).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, startWaker } from '../../../plugins/orca/lib/waker.js';
import { setChat, chatIdentity } from '../../../core/chats.js';
import { attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { LAST_MAIL, split } from '../../core/helpers/answers.js';
import { T0, MINUTE } from '../../core/helpers/messages.js';
import { KB_ID, OPS_ID, OWN_S, orcaStore, holdHome, announcedRows, messageState } from './helpers.js';
import { intruderOn, watchLease, pausedSend, snapshot, logRecorder, assertOneLine } from '../copilot/waker-helpers.js';

const NOW = T0 + 5 * MINUTE; // after the seeded notices arrived, before they expire
const KB = { name: 'kb', id: KB_ID, path: '/Users/someone/.orca/bots/kb' };
const OPS = { name: 'ops', id: OPS_ID, path: '/Users/someone/.orca/bots/ops' };
const DELIVERED = { outcome: 'delivered', messageId: 'orca-1' };

// Two notices for kb's Home Chat and two for ops's: whichever chat comes
// first, one notice is left in it and another chat waits.
const NOTICES = [
  { n: 1, toBot: 'kb', wake: true, body: 'kb first secret' },
  { n: 2, toBot: 'ops', wake: true, body: 'ops first secret' },
  { n: 3, toBot: 'kb', wake: true, body: 'kb second secret' },
  { n: 4, toBot: 'ops', wake: true, body: 'ops second secret' },
];
const BODIES = NOTICES.map((x) => x.body);

async function world(t, { list = NOTICES } = {}) {
  const s = scratch(t, 'orca-lease-');
  const ctx = orcaStore(s, path.join(s.dir, 'home'));
  for (const b of [KB, OPS]) holdHome(ctx.store, b.name);
  const made = await ctx.seed(list);
  const { intruder } = intruderOn(s, ctx.file);
  const calls = [];
  return {
    s,
    file: ctx.file,
    store: ctx.store,
    lease: ctx.lease,
    intruder,
    made,
    calls,
    // A deliver stand-in: records each call and answers `answer`.
    deliverer: (answer = DELIVERED) => async (args) => {
      calls.push(args);
      return answer;
    },
    wake: (deliver, opts = {}) =>
      wakeDue(ctx.store, { lease: ctx.lease, bots: new Map([['kb', KB], ['ops', OPS]]), deliver, now: NOW, log: () => {}, ...opts }),
  };
}

// Another process takes the lease and gives it up; then the same Lease object
// wins it back under a new generation, as the mailroom's one Lease does.
function loseAndRegain(lease, intruder) {
  const generation = lease.generation;
  assert.equal(intruder.tryAcquire(), true, 'set-up: another process takes the lease');
  intruder.release();
  assert.equal(lease.check(), false, 'set-up: the Lease sees that it lost');
  assert.equal(lease.tryAcquire(), true, 'set-up: the same Lease object wins it back');
  assert.notEqual(lease.generation, generation, 'set-up: under a new generation');
}

// The real lease, with a hook right before each commit begins.
const beforeCommit = (real, hook) =>
  new Proxy(real, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          hook();
          return target.commit(fn);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

// 2026-12-25: closing line of Heyfleet stands below the sender's text.
const bodyOf = (args) => BODIES.find((b) => split(args.text, LAST_MAIL).text === b);
const madeFor = (w, args) => w.made.find((m) => m.body === bodyOf(args));
const claimedAnywhere = (store) => announcedRows(store).map((r) => r.message_id);
const attemptsOf = (store, id) =>
  ['orca-home:kb', 'orca-home:ops', OWN_S].reduce((sum, chat) => sum + attemptCount(store, { messageId: id, chat, channel: 'orca-mail' }), 0);

// Whole words: "released" is not a lease, and a lease alone is not a loss.
function assertLeaseLine(lines, secrets = BODIES) {
  assertOneLine(lines, secrets);
  assert.match(lines[0], /\blease\b/i, `the one line is about the lease: ${lines[0]}`);
  assert.match(lines[0], /\b(lost|loses?|losing|loss)\b/i, `and says that it is lost: ${lines[0]}`);
}

// ------------------------------------------------------------ the contrast: the lease is kept

test('a round that keeps its lease delivers both notices of both chats and logs nothing', async (t) => {
  const w = await world(t);
  const logged = logRecorder();
  const result = await w.wake(w.deliverer(), { log: logged.log });
  assert.deepEqual(w.calls.map(bodyOf).sort(), [...BODIES].sort());
  assert.deepEqual(result.map((r) => r.outcome), ['delivered', 'delivered', 'delivered', 'delivered']);
  for (const m of w.made) assert.equal(messageState(w.store, m.id), 'read');
  assert.deepEqual(logged.lines, []);
});

// ------------------------------------------------------------ A and E: during a delivery

// A second connection that can hold the write lock, and an intruder Lease that
// does not renew during the test: a renewal would wait for that lock in a
// synchronous call and stop the test's own event loop.
function lockHolder(w) {
  const other = openStore(w.file);
  w.s.onCleanup(() => other.close());
  const intruder = new Lease(other, { holder: 'quiet intruder', takeoverMs: 0, renewMs: 60_000 });
  w.s.onCleanup(() => intruder.release());
  const unlock = () => {
    if (other.db.isTransaction) other.db.exec('ROLLBACK');
  };
  w.s.onCleanup(unlock); // runs first, also when the test fails
  return { intruder, lock: () => other.db.exec('BEGIN IMMEDIATE'), unlock };
}

// The first delivery is paused; the lease is lost (and with regain won back
// by the same Lease object); then the delivery settles with `answer`. With
// locked, another connection holds the write lock from after the loss until the
// round has settled.
async function lossInFlight(t, answer, { regain, locked = false }) {
  const w = await world(t);
  const writer = locked ? lockHolder(w) : null;
  const q = pausedSend({ later: DELIVERED });
  const logged = logRecorder();
  const round = w.wake(q.send, { log: logged.log });
  await q.started;
  const inFlight = madeFor(w, q.calls[0][0]);
  const intruder = writer?.intruder ?? w.intruder;
  if (regain) loseAndRegain(w.lease, intruder);
  else assert.equal(intruder.tryAcquire(), true, 'set-up: another process takes the lease');
  writer?.lock();
  const before = snapshot(w.store);
  assert.deepEqual(claimedAnywhere(w.store), [inFlight.id], 'set-up: only the notice in flight is claimed');
  assert.deepEqual(logged.lines, [], 'set-up: nothing logged yet');

  q.release(answer());
  const settled = await round.then((result) => ({ result }), (error) => ({ error }));
  writer?.unlock();
  assert.deepEqual(q.calls.map(([args]) => bodyOf(args)), [inFlight.body], 'no further delivery, of this chat or another');
  assert.deepEqual(snapshot(w.store), before, 'nothing written after the lease was lost');
  assert.equal(messageState(w.store, inFlight.id), 'unread', 'the notice in flight stays unread');
  assert.deepEqual(claimedAnywhere(w.store), [inFlight.id], 'its claim stays');
  assert.equal(attemptsOf(w.store, inFlight.id), 1, 'its one attempt stays');
  assertLeaseLine(logged.lines);
  assert.equal(settled.error, undefined, 'the round resolves');
  assert.ok(Array.isArray(settled.result), 'with an array');
  assert.deepEqual(settled.result.filter((r) => r.messageId !== inFlight.id), [], 'no later notice in the result');
  return { w, inFlight };
}

const ANSWERS = [
  ['delivered', () => DELIVERED],
  ['refused', () => ({ outcome: 'refused', errorCode: 'runtime_error' })],
  ['failed', () => ({ outcome: 'failed' })],
  ['uncertain', () => ({ outcome: 'uncertain' })],
  ['throws', () => Promise.reject(new Error('the send broke'))],
];

for (const [name, answer] of ANSWERS) {
  test(`A lease lost during a delivery (${name}): nothing written, no further notice or chat, one line about the lease`, { timeout: 20_000 }, async (t) => {
    await lossInFlight(t, answer, { regain: false });
  });

  test(`A lease lost and won back by the same Lease during a delivery (${name}): nothing written, no further notice or chat, one line about the lease`, { timeout: 20_000 }, async (t) => {
    await lossInFlight(t, answer, { regain: true });
  });
}

// The time limit leaves room for a round that waits 5 s for the lock.
for (const [how, regain] of [['lost', false], ['lost and won back by the same Lease', true]]) {
  test(`A lease ${how} during a delivery (delivered) while another writer holds the database: nothing written, no further notice or chat, one line about the lease`, { timeout: 30_000 }, async (t) => {
    await lossInFlight(t, () => DELIVERED, { regain, locked: true });
  });
}

for (const [name, answer] of ANSWERS.slice(0, 3)) {
  test(`E after a lease lost and won back during a delivery (${name}), a later round delivers the other three notices and not the one in flight, which inbox still shows`, { timeout: 20_000 }, async (t) => {
    const w = await world(t);
    const q = pausedSend({ later: DELIVERED });
    const round = w.wake(q.send);
    await q.started;
    const inFlight = madeFor(w, q.calls[0][0]);
    loseAndRegain(w.lease, w.intruder);
    q.release(answer());
    await round;

    const rest = w.made.filter((m) => m.id !== inFlight.id);
    const result = await w.wake(w.deliverer(), { now: NOW + 1000 });
    assert.deepEqual(w.calls.map(bodyOf).sort(), rest.map((m) => m.body).sort(), 'the later round delivers the rest');
    assert.deepEqual(result.map((r) => [r.messageId, r.outcome]).sort(), rest.map((m) => [m.id, 'delivered']).sort());
    for (const m of rest) assert.equal(messageState(w.store, m.id), 'read');
    const chat = inFlight.body.startsWith('kb') ? 'orca-home:kb' : 'orca-home:ops';
    assert.deepEqual(readAll(w.store, { chat, now: NOW + 2000 }).map((n) => n.messageId), [inFlight.id]);
  });
}

// ------------------------------------------------------------ B: between the claim and the delivery

// Runs a round whose lease is lost (and with regain won back by the same Lease
// object) right after the first commit that claimed a notice.
async function lossAfterClaim(w, { regain }) {
  let after = null;
  const lease = watchLease(w.lease, {
    afterCommit: () => {
      if (after || claimedAnywhere(w.store).length === 0) return;
      if (regain) loseAndRegain(w.lease, w.intruder);
      else assert.equal(w.intruder.tryAcquire(), true, 'set-up: another process takes the lease');
      after = snapshot(w.store);
    },
  });
  const logged = logRecorder();
  const settled = await w.wake(w.deliverer(), { lease, log: logged.log }).then((result) => ({ result }), (error) => ({ error }));
  assert.ok(after, 'set-up: a notice was claimed');
  assert.equal(after.announced.length, 1, 'set-up: one claim');
  const claimed = after.announced[0];

  assert.deepEqual(w.calls, [], 'no delivery');
  assert.deepEqual(snapshot(w.store), after, 'nothing written after the lease was lost');
  assert.equal(messageState(w.store, claimed.message_id), 'unread', 'the notice stays unread');
  assert.deepEqual(announcedRows(w.store), [claimed], 'its claim stays');
  assert.equal(attemptsOf(w.store, claimed.message_id), 1, 'its one attempt stays');
  assertLeaseLine(logged.lines, w.made.map((m) => m.body));
  assert.equal(settled.error, undefined, 'the round resolves');
}

for (const [how, regain] of [['lost', false], ['lost and won back by the same Lease', true]]) {
  test(`B lease ${how} after a claim, before its delivery: no delivery, no write, no further notice or chat, one line about the lease`, async (t) => {
    await lossAfterClaim(await world(t), { regain });
  });

  // A named chat whose bot is no Orca bot: its claim is released with no
  // delivery, so here the release is the write that must not happen.
  test(`B lease ${how} after a claim for a bot that is no Orca bot: the old round does not release the claim, one line about the lease`, async (t) => {
    const w = await world(t, { list: [{ n: 1, toBot: 'gone', toChat: 'review', wake: true, body: 'a secret body' }] });
    setChat(w.store, { chat: OWN_S, bot: 'gone', name: 'review' });
    await lossAfterClaim(w, { regain });
  });
}

// ------------------------------------------------------------ C: between the check and the recording commit

for (const [name, answer] of ANSWERS.slice(0, 2)) {
  test(`C lease taken over right before the commit that records a delivery (${name}): nothing written, one line about the lease, the round stops`, async (t) => {
    const w = await world(t);
    const logged = logRecorder();
    let before = null;
    const lease = beforeCommit(w.lease, () => {
      if (before || w.calls.length === 0) return;
      assert.equal(w.lease.held, true, 'set-up: still held after the delivery');
      assert.equal(w.intruder.tryAcquire(), true, 'set-up: another process takes the lease');
      before = snapshot(w.store);
    });
    const settled = await w.wake(w.deliverer(answer()), { lease, log: logged.log }).then((result) => ({ result }), (error) => ({ error }));
    assert.ok(before, 'set-up: there was a commit after the delivery');
    assert.equal(w.calls.length, 1, 'no further delivery');
    assert.deepEqual(snapshot(w.store), before, 'nothing written after the lease was lost');
    assert.equal(messageState(w.store, madeFor(w, w.calls[0]).id), 'unread');
    assertLeaseLine(logged.lines);
    assert.equal(settled.error, undefined, 'the round resolves');
  });
}

// ------------------------------------------------------------ D: startWaker

// startWaker over one notice for kb, with no home rows yet, so a home sync is
// seen in `chats`. The test resolves each getBots call itself: gates[i] is the
// i-th call's. A second call means the first round has ended.
async function running(t, { wrap = (lease) => lease } = {}) {
  const s = scratch(t, 'orca-lease-');
  const base = Date.now() - MINUTE; // startWaker reads the real clock
  const ctx = orcaStore(s, path.join(s.dir, 'home'), { base });
  const [made] = await ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'for kb' }], { now: base + 1000 });
  const { intruder } = intruderOn(s, ctx.file);
  const calls = [];
  const gates = [];
  const waker = startWaker({
    store: ctx.store,
    lease: wrap(ctx.lease, { ctx, intruder }),
    deliver: async (args) => {
      calls.push(args);
      return DELIVERED;
    },
    getBots: () => new Promise((resolve) => gates.push(() => resolve(new Map([['kb', KB]])))),
    everyMs: 10,
    log: () => {},
    onError: () => {},
  });
  t.after(() => {
    waker.stop();
    for (const open of gates) open();
  });
  const round = (n) => waitFor(() => gates.length >= n, { timeoutMs: 5000, intervalMs: 2, what: `getBots call ${n}` });
  await round(1);
  return { store: ctx.store, lease: ctx.lease, intruder, made, calls, gates, round };
}

// The round after the loss, under the new generation, works as always.
async function assertLaterRoundWorks(r) {
  r.gates[1]();
  await waitFor(() => messageState(r.store, r.made.id) === 'read', { timeoutMs: 5000, what: 'the later round to deliver the notice' });
  assert.deepEqual(r.calls.map((c) => [c.botId, c.chatId]), [[KB_ID, null]], 'delivered once, to the Home Chat');
  assert.deepEqual(chatIdentity(r.store, 'orca-home:kb'), { bot: 'kb', name: 'home' }, 'the later round synced the homes');
}

test('D startWaker: lease lost and won back by the same Lease while getBots is pending: that round syncs no homes and delivers nothing; the next one works', { timeout: 20_000 }, async (t) => {
  const r = await running(t);
  loseAndRegain(r.lease, r.intruder);
  const before = snapshot(r.store);
  assert.deepEqual(before.chats, [], 'set-up: no home row yet');
  r.gates[0]();
  await r.round(2); // the old round has ended; the next waits for its bots
  assert.deepEqual(snapshot(r.store).chats, [], 'the old round synced no homes');
  assert.deepEqual(r.calls, [], 'the old round delivered nothing');
  assert.deepEqual(snapshot(r.store), before, 'and wrote nothing else');
  await assertLaterRoundWorks(r);
});

test('D startWaker: lease lost and won back by the same Lease right after the home sync: that round claims and delivers nothing; the next one works', { timeout: 20_000 }, async (t) => {
  let after = null;
  const r = await running(t, {
    wrap: (real, { ctx, intruder }) =>
      watchLease(real, {
        afterCommit: () => {
          if (after || !chatIdentity(ctx.store, 'orca-home:kb')) return;
          loseAndRegain(real, intruder);
          after = snapshot(ctx.store);
        },
      }),
  });
  r.gates[0]();
  await r.round(2);
  assert.ok(after, 'set-up: the homes were synced in a commit');
  assert.deepEqual(after.announced, [], 'set-up: nothing claimed yet');
  assert.deepEqual(r.calls, [], 'the old round delivered nothing');
  assert.deepEqual(snapshot(r.store), after, 'and claimed and wrote nothing');
  await assertLaterRoundWorks(r);
});
