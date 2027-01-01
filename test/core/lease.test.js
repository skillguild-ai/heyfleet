// Tests of core/lease.js: the lease with generation.
// Spec: docs/design.md "Mailroom: one per identity" (lease bullet): one row
//   holder, generation, heartbeat; taken in one transaction
//   (UPDATE ... SET holder = me, generation = generation + 1 WHERE heartbeat
//   < now - 45 s); renewed every 15 s on its own timer, only while the
//   generation is still its own; before every commit and acknowledgement the
//   holder checks the generation; a paused holder that resumes after a
//   takeover does nothing.
// openspec/specs/message-delivery/spec.md "One mailroom per identity": scenarios
//   "Two chats open" (only one at a time) and "Paused mailroom wakes up late"
//   (the first SHALL NOT commit or acknowledge anything more).
// Timings: takeoverMs and renewMs are set short (hundreds of ms) in place of
// 45 s and 15 s, and no real time passes for them: every lease here reads a
// clock that only the test moves. Leases of this process are given one (the
// clock option). Cross-process cases run real child processes
// (fixtures/lease-child.js), whose Date and renewal timer move only on the
// parent's command; the parent reads the store as a third party.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { scratch } from './helpers/procs.js';

const TAKEOVER = 600;
const RENEW = 100;
// Where a case holds the lease for a long stretch: two take-over periods are
// many renewals.
const STEADY_TAKEOVER = 5000;
const T0 = 1_000_000_000_000; // where every clock of these tests starts
const CHILD = fileURLToPath(new URL('./fixtures/lease-child.js', import.meta.url));
const isWindows = process.platform === 'win32';
// A safety bound only, far above what such a test takes: it stops a test that
// hangs. No verdict depends on it.
const T = { timeout: 30_000 };

// A clock for the leases of this process that only the test moves.
function heldTime() {
  let now = T0;
  const clock = () => now;
  clock.move = (ms) => { now += ms; };
  return clock;
}

function open(s, name = 'store.db') {
  const store = openStore(path.join(s.dir, name));
  assert.ok(store && typeof store === 'object' && store.db, 'openStore returns a Store');
  s.onCleanup(() => store.close());
  return store;
}

const storedGeneration = (store) => store.db.prepare('SELECT generation FROM lease').get().generation;
const storedHeartbeat = (store) => store.db.prepare('SELECT heartbeat FROM lease').get().heartbeat;

// A holder in a process of its own (fixtures/lease-child.js), killed when the
// test ends. A request has no deadline: it is answered, or the child ends and
// the request fails.
async function holderProcess(s, file, holder, { takeoverMs = TAKEOVER, renewMs = RENEW, now = T0 } = {}) {
  const proc = fork(CHILD, [JSON.stringify({ file, holder, takeoverMs, renewMs, now })], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  let gone = null;
  let rid = 0;
  const messages = [];
  const waiting = []; // { match, resolve, reject }
  proc.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => {
    proc.once('exit', (code, signal) => {
      gone = new Error(`${holder} ended (code ${code}, signal ${signal}) without an answer. stderr: ${stderr}`);
      for (const w of waiting.splice(0)) w.reject(gone);
      resolve();
    });
  });
  s.onCleanup(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); // also ends a stopped child
    await exited;
  });
  proc.on('message', (m) => {
    messages.push(m);
    const at = waiting.findIndex((w) => w.match(m));
    if (at >= 0) waiting.splice(at, 1)[0].resolve(m);
  });
  const next = (match) => new Promise((resolve, reject) => {
    const found = messages.find(match);
    if (found) resolve(found);
    else if (gone) reject(gone);
    else waiting.push({ match, resolve, reject });
  });
  const request = (cmd, args = {}) => {
    const id = (rid += 1);
    const reply = next((m) => m.rid === id);
    // A child that has ended is reported by its exit; without a callback the
    // failed send would also be an 'error' that nothing handles.
    proc.send({ rid: id, cmd, ...args }, () => {});
    return reply;
  };
  const ready = await next((m) => m.type === 'ready');
  assert.equal(ready.startError, null, `${holder} could not start: ${JSON.stringify(ready.startError)}`);
  return {
    request,
    // Moves the child's clock; its renewals that come due run before the reply.
    async move(ms) {
      const reply = await request('move', { ms });
      assert.equal(reply.ok, true, `${holder}: ${JSON.stringify(reply.error)}`);
    },
    armed: () => next((m) => m.type === 'armed'),
    received: (type) => messages.some((m) => m.type === type),
    kill: (signal) => proc.kill(signal),
    exited,
  };
}

function assertLeaseLost(fn, what) {
  let caught;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, `${what} throws an Error`);
  assert.equal(caught.code, 'HEYFLEET_LEASE_LOST', `${what} throws HEYFLEET_LEASE_LOST`);
}

// Two leases on two connections to one file in this process. A has a renewal
// period far longer than its take-over time, so it stands for a holder that
// stopped renewing; B takes over once A's heartbeat is older than takeoverMs
// on their clock.
function takenOverPair(s) {
  const file = path.join(s.dir, 'store.db');
  const storeA = open(s);
  const storeB = openStore(file);
  s.onCleanup(() => storeB.close());
  let lostA = 0;
  const clock = heldTime();
  const a = new Lease(storeA, { holder: 'A', takeoverMs: 200, renewMs: 60000, clock, onLost: () => { lostA += 1; } });
  const b = new Lease(storeB, { holder: 'B', takeoverMs: 200, renewMs: 50, clock });
  s.onCleanup(() => a.release());
  s.onCleanup(() => b.release());
  assert.equal(a.tryAcquire(), true, 'A takes the fresh lease');
  clock.move(200);
  assert.equal(b.tryAcquire(), false, 'B does not take over at exactly takeoverMs after A\'s heartbeat');
  clock.move(1);
  assert.equal(b.tryAcquire(), true, 'B takes over once A\'s heartbeat is older than takeoverMs');
  return { storeA, storeB, a, b, lostA: () => lostA };
}

// ---- one process ----

// before tryAcquire, held is false and generation is null.
test('a new Lease holds nothing yet', (t) => {
  const s = scratch(t);
  const lease = new Lease(open(s), { holder: 'A', takeoverMs: TAKEOVER, renewMs: RENEW });
  assert.equal(lease.held, false);
  assert.equal(lease.generation, null);
});

// a fresh store has no holder, so the first tryAcquire wins; it takes generation + 1.
test('the first tryAcquire on a fresh store wins and takes the next generation', (t) => {
  const s = scratch(t);
  const store = open(s);
  const before = storedGeneration(store);
  const lease = new Lease(store, { holder: 'A', takeoverMs: TAKEOVER, renewMs: RENEW });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true);
  assert.equal(lease.held, true);
  assert.equal(lease.generation, before + 1);
  assert.equal(storedGeneration(store), before + 1);
  assert.equal(lease.check(), true);
});

// commit runs fn(store) and returns its value.
test('commit runs fn with the store and returns its value', (t) => {
  const s = scratch(t);
  const store = open(s);
  const lease = new Lease(store, { holder: 'A', takeoverMs: TAKEOVER, renewMs: RENEW });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true);
  let given;
  const out = lease.commit((st) => {
    given = st;
    st.audit({ direction: 'out', id: 'committed' });
    return 42;
  });
  assert.equal(out, 42);
  assert.equal(given, store);
  assert.deepEqual(store.auditLog().map((e) => e.id), ['committed']);
});

// if fn throws, the transaction is rolled back and the error rethrown.
test('commit rolls back everything fn wrote when fn throws', (t) => {
  const s = scratch(t);
  const store = open(s);
  const lease = new Lease(store, { holder: 'A', takeoverMs: TAKEOVER, renewMs: RENEW });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true);
  const boom = new Error('boom');
  assert.throws(
    () => lease.commit((st) => {
      st.audit({ direction: 'out', id: 'rolled-back' });
      throw boom;
    }),
    (e) => e === boom,
  );
  assert.deepEqual(store.auditLog(), [], 'nothing from the failed commit');
  assert.equal(lease.held, true, 'a failing fn does not lose the lease');
  lease.commit((st) => st.audit({ direction: 'out', id: 'after' }));
  assert.deepEqual(store.auditLog().map((e) => e.id), ['after'], 'the next commit works');
});

// ack(fn) returns await fn() while held.
test('ack runs fn and returns its value while the lease is held', async (t) => {
  const s = scratch(t);
  const lease = new Lease(open(s), { holder: 'A', takeoverMs: TAKEOVER, renewMs: RENEW });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true);
  assert.equal(await lease.ack(async () => 'acked'), 'acked');
});

// commit with a lost lease does not call fn, writes nothing, throws HEYFLEET_LEASE_LOST.
test('commit after a take-over does not call fn and throws HEYFLEET_LEASE_LOST', (t) => {
  const s = scratch(t);
  const { storeB, a, lostA } = takenOverPair(s);
  let called = false;
  assertLeaseLost(() => a.commit((st) => {
    called = true;
    st.audit({ direction: 'out', id: 'from-A' });
  }), 'commit');
  assert.equal(called, false, 'fn not called');
  assert.deepEqual(storeB.auditLog(), [], 'nothing written');
  assert.equal(a.held, false, 'marked lost');
  assert.equal(lostA(), 1, 'onLost called once');
});

// ack with a lost lease does not call fn and throws HEYFLEET_LEASE_LOST.
test('ack after a take-over does not call fn and throws HEYFLEET_LEASE_LOST', async (t) => {
  const s = scratch(t);
  const { a, lostA } = takenOverPair(s);
  let called = false;
  await assert.rejects(a.ack(async () => { called = true; }), (e) => e.code === 'HEYFLEET_LEASE_LOST');
  assert.equal(called, false, 'fn not called');
  assert.equal(a.held, false);
  assert.equal(lostA(), 1, 'onLost called once');
});

// check() is true only while the stored generation is mine; false marks lost.
test('check is false after a take-over and marks the lease lost', (t) => {
  const s = scratch(t);
  const { a, b, lostA } = takenOverPair(s);
  assert.equal(b.check(), true, 'the new holder checks true');
  assert.equal(a.check(), false);
  assert.equal(a.held, false);
  assert.equal(lostA(), 1, 'onLost called once');
  a.check();
  assertLeaseLost(() => a.commit(() => {}), 'commit');
  assert.equal(lostA(), 1, 'onLost still called only once');
});

// once lost, tryAcquire may be called again; success means a new generation.
test('a lost lease can be taken again, with a new generation', (t) => {
  const s = scratch(t);
  const { storeA, a, b } = takenOverPair(s);
  assert.equal(a.tryAcquire(), false, 'A, taken over, does not report the lease as its own');
  assert.equal(a.check(), false);
  const genB = b.generation;
  b.release();
  assert.equal(a.tryAcquire(), true, 'free again after release');
  assert.equal(a.generation, genB + 1);
  assert.equal(storedGeneration(storeA), genB + 1);
  assert.equal(a.held, true);
});

// ---- several processes ----

// message-delivery "Two chats open": only one holds it at a time. docs/design.md:
// renewal on its own timer keeps it well past takeoverMs.
test('while the holder renews, another process never gets the lease', T, async (t) => {
  const s = scratch(t);
  const store = open(s);
  const a = await holderProcess(s, store.file, 'A', { takeoverMs: STEADY_TAKEOVER });
  const b = await holderProcess(s, store.file, 'B', { takeoverMs: STEADY_TAKEOVER });
  const got = await a.request('tryAcquire');
  assert.equal(got.value, true, 'A takes the fresh lease');
  // Two take-over periods on the clocks of both: A does nothing but renew, and
  // B tries after each of A's renewal periods.
  let tries = 0;
  let wins = 0;
  for (let passed = RENEW; passed <= 2 * STEADY_TAKEOVER; passed += RENEW) {
    await a.move(RENEW);
    await b.move(RENEW);
    assert.equal(storedHeartbeat(store), T0 + passed, `A renewed at ${passed} ms`);
    const tried = await b.request('tryAcquire');
    tries += 1;
    if (tried.value !== false) wins += 1;
  }
  assert.ok(tries > 20, `B tried many times (${tries})`);
  assert.equal(wins, 0, 'B never won');
  const check = await a.request('check');
  assert.equal(check.value, true, 'A still holds it');
  assert.equal(storedGeneration(store), got.generation, 'the generation did not move');
  // B's tries could win: once A's renewals stop, B takes the lease.
  await b.move(STEADY_TAKEOVER + 1);
  assert.equal((await b.request('tryAcquire')).value, true, 'B takes over when A renews no more');
});

// message-delivery "Mailroom chat closed": another process takes over once the holder stops.
test('after the holder is killed, another process takes over within about takeoverMs', T, async (t) => {
  const s = scratch(t);
  const store = open(s);
  const a = await holderProcess(s, store.file, 'A');
  const b = await holderProcess(s, store.file, 'B');
  const got = await a.request('tryAcquire');
  assert.equal(got.value, true, 'A takes the fresh lease');
  await a.move(2 * RENEW); // A renews, so the kill lands mid-tenure
  a.kill('SIGKILL'); // no release
  await a.exited;
  const heartbeat = storedHeartbeat(store);
  assert.equal(heartbeat, T0 + 2 * RENEW, 'A\'s last renewal is the stored heartbeat');
  // B's clock: first exactly takeoverMs after that heartbeat, then 1 ms more.
  await b.move(2 * RENEW + TAKEOVER);
  assert.equal((await b.request('tryAcquire')).value, false, 'B does not take over before A\'s heartbeat is stale');
  await b.move(1);
  const won = await b.request('tryAcquire');
  assert.equal(won.value, true, 'B took over');
  assert.equal(won.generation, got.generation + 1);
  assert.equal(storedGeneration(store), got.generation + 1);
});

// release() lets another process take the lease at once.
test('release lets another process take over at once', T, async (t) => {
  const s = scratch(t);
  const store = open(s);
  const a = await holderProcess(s, store.file, 'A');
  const b = await holderProcess(s, store.file, 'B');
  const got = await a.request('tryAcquire');
  assert.equal(got.value, true, 'A takes the fresh lease');
  const rel = await a.request('release');
  assert.equal(rel.held, false, 'A no longer holds it');
  const bGot = await b.request('tryAcquire');
  assert.equal(bGot.value, true, 'B wins on its first try');
  assert.equal(bGot.generation, got.generation + 1);
});

// docs/design.md: taken in one transaction; tryAcquire is one atomic UPDATE.
async function racerProcesses(s, file, n, opts) {
  const racers = [];
  for (let i = 0; i < n; i++) racers.push(await holderProcess(s, file, `R${i}`, opts));
  return racers;
}

async function race(s, store, racers) {
  const n = racers.length;
  const before = storedGeneration(store);
  const go = path.join(s.dir, 'go');
  // Each reply is handled from the moment it is asked for: a racer that ends
  // early, or a failure before the gate opens, leaves no rejection that nothing
  // handles.
  const asked = racers.map((r) => r
    .request('tryAcquireOn', { go })
    .catch((e) => ({ ok: false, error: { message: e.message } })));
  let replies;
  try {
    const armed = await Promise.allSettled(racers.map((r) => r.armed()));
    assert.deepEqual(
      armed.filter((a) => a.status === 'rejected').map((a) => a.reason.message),
      [],
      'every racer waits at the gate',
    );
    fs.writeFileSync(go, ''); // every racer waits for this file, then tries
    replies = await Promise.all(asked);
  } catch (error) {
    // The racers may still spin at the gate: end them and take their replies.
    for (const r of racers) r.kill('SIGKILL');
    await Promise.all(asked);
    throw error;
  }
  for (const r of replies) assert.equal(r.ok, true, `a racer failed: ${JSON.stringify(r.error)}`);
  const winners = replies.filter((r) => r.value === true);
  assert.equal(winners.length, 1, `exactly one winner (got ${winners.length})`);
  assert.equal(replies.filter((r) => r.value === false).length, n - 1, 'the others got false');
  assert.equal(storedGeneration(store), before + 1, 'generation went up by exactly one');
  assert.equal(winners[0].generation, before + 1);
}

test('processes racing for a fresh lease: exactly one wins, generation +1', T, async (t) => {
  const s = scratch(t);
  const store = open(s);
  await race(s, store, await racerProcesses(s, store.file, 6, { takeoverMs: STEADY_TAKEOVER }));
});

test('processes racing for an expired lease: exactly one wins, generation +1', T, async (t) => {
  const s = scratch(t);
  const store = open(s);
  // A holder in this process that never renews in time (renewMs far above takeoverMs).
  const stale = new Lease(store, { holder: 'stale', takeoverMs: STEADY_TAKEOVER, renewMs: 60000, clock: heldTime() });
  s.onCleanup(() => stale.release());
  assert.equal(stale.tryAcquire(), true);
  // The racers' clocks: first exactly takeoverMs after its heartbeat, when it
  // is not yet stale, then 1 ms more.
  const racers = await racerProcesses(s, store.file, 6, { takeoverMs: STEADY_TAKEOVER, now: T0 + STEADY_TAKEOVER });
  for (const r of racers) assert.equal((await r.request('tryAcquire')).value, false, 'not stale at exactly takeoverMs');
  await Promise.all(racers.map((r) => r.move(1)));
  await race(s, store, racers);
  assert.equal(stale.check(), false, 'the stale holder has lost it');
});

// message-delivery "Paused mailroom wakes up late"; docs/design.md: a paused holder
// that resumes after a takeover does nothing; held false, onLost once.
test('a paused holder that resumes after a take-over commits and acknowledges nothing',
  { ...T, skip: isWindows && 'SIGSTOP and SIGCONT do not exist on Windows' },
  async (t) => {
    const s = scratch(t);
    const store = open(s);
    const ackFile = path.join(s.dir, 'acks-from-A.txt');
    const a = await holderProcess(s, store.file, 'A');
    const b = await holderProcess(s, store.file, 'B');

    const got = await a.request('tryAcquire');
    assert.equal(got.value, true, 'A takes the fresh lease');
    const before = await a.request('commitAudit', { id: 'A-before' });
    assert.equal(before.ok, true, `A can commit while it holds the lease: ${JSON.stringify(before.error)}`);
    assert.deepEqual(store.auditLog().map((e) => e.id), ['A-before']);

    // A is idle between two commands, so it stops outside every write.
    a.kill('SIGSTOP');
    await b.move(TAKEOVER + 1);
    const won = await b.request('tryAcquire');
    assert.equal(won.value, true, 'B takes over while A is paused');
    assert.equal(won.generation, got.generation + 1);
    const heartbeat = storedHeartbeat(store);
    a.kill('SIGCONT');
    // What a resumed process finds: the time it stood still is on its clock at
    // once, and its renewal timer has not had its turn yet.
    assert.equal((await a.request('setTime', { now: T0 + TAKEOVER + 1 })).ok, true);

    // A tries to commit and acknowledge again and again after it resumes.
    const work = await a.request('work', { rounds: 5, idPrefix: 'A-after-', ackFile });
    assert.equal(work.ok, true, JSON.stringify(work.error));
    assert.ok(work.rounds > 3, `A tried several times (${work.rounds})`);
    assert.equal(work.commits, 0, 'no commit went through');
    assert.equal(work.acks, 0, 'no ack went through');
    assert.equal(work.commitFnCalls, 0, 'commit fn never called');
    assert.equal(work.ackFnCalls, 0, 'ack fn never called');
    assert.deepEqual(work.codes, ['HEYFLEET_LEASE_LOST']);
    // Then its overdue renewals get their turns: they write nothing over B's.
    await a.move(4 * RENEW);
    assert.equal(storedHeartbeat(store), heartbeat, 'A did not renew over B\'s heartbeat');

    // Third party: the store holds nothing A wrote after the pause, and A acknowledged nothing.
    assert.deepEqual(store.auditLog().map((e) => e.id), ['A-before']);
    assert.equal(fs.existsSync(ackFile), false, 'A acknowledged nothing');

    const state = await a.request('state');
    assert.equal(state.held, false, 'A knows it lost the lease');
    assert.equal(state.lostCount, 1, 'onLost called exactly once');
    assert.equal((await b.request('check')).value, true, 'B still holds the lease');
    assert.equal(storedGeneration(store), got.generation + 1);
  },
);

// docs/design.md lease bullet: the holder renews "only while the generation is still
// its own"; when a renewal finds the generation changed, the lease
// is lost (held false, onLost once). A renews more slowly than B's take-over
// time, so B takes over between two of A's renewals. After that the test sends
// A nothing (no commit, ack or check): only A's own renewal timer can find the
// loss.
test('a holder whose renewal finds a new generation learns it lost, with no other call', T, async (t) => {
  const s = scratch(t);
  const store = open(s);
  const a = await holderProcess(s, store.file, 'A', { renewMs: 1200 });
  const b = await holderProcess(s, store.file, 'B');
  const got = await a.request('tryAcquire');
  assert.equal(got.value, true, 'A takes the fresh lease');
  await b.move(TAKEOVER + 1);
  const won = await b.request('tryAcquire');
  assert.equal(won.value, true, 'B takes over before A renews again');
  assert.equal(won.generation, got.generation + 1);

  await a.move(1199);
  assert.equal((await a.request('state')).lostCount, 0, 'nothing told A before its renewal'); // reads held and the onLost count only
  await a.move(1); // A's first renewal
  assert.ok(a.received('lost'), 'A reported the loss by itself (onLost) at its renewal');
  await a.move(2 * 1200); // the times of two more renewals
  const state = await a.request('state');
  assert.equal(state.held, false, 'A knows it lost the lease');
  assert.equal(state.lostCount, 1, 'onLost called exactly once');
  assert.equal(storedGeneration(store), won.generation, 'A did not take the lease back');
  assert.equal(storedHeartbeat(store), T0 + TAKEOVER + 1, 'A wrote nothing over B\'s heartbeat');
  assert.equal((await b.request('check')).value, true, 'B still holds the lease');
});

// message-delivery "Paused mailroom wakes up late" and "Mailroom chat closed";
// docs/design.md: renew only while the generation is still its own. A stale holder
// that sits idle after it resumes must not keep the lease alive for anyone:
// when the new holder B dies, a third process C takes over within about
// takeoverMs. The test sends A nothing after it resumes, until the end.
test('a resumed stale holder does not keep a dead successor\'s lease alive',
  { ...T, skip: isWindows && 'SIGSTOP and SIGCONT do not exist on Windows' },
  async (t) => {
    const s = scratch(t);
    const store = open(s);
    const a = await holderProcess(s, store.file, 'A');
    const b = await holderProcess(s, store.file, 'B');
    const c = await holderProcess(s, store.file, 'C');
    const got = await a.request('tryAcquire');
    assert.equal(got.value, true, 'A takes the fresh lease');

    a.kill('SIGSTOP');
    await b.move(TAKEOVER + 1);
    const wonB = await b.request('tryAcquire');
    assert.equal(wonB.value, true, 'B takes over while A is paused');
    a.kill('SIGCONT');
    // A's clock catches up and passes B's: its renewal timer gets several turns
    // while A is idle.
    await a.move(TAKEOVER + 1 + 3 * RENEW);

    b.kill('SIGKILL'); // no release
    await b.exited;
    assert.equal(storedHeartbeat(store), T0 + TAKEOVER + 1, 'A\'s renewals left B\'s heartbeat alone');
    // C's clock: exactly takeoverMs after B's last heartbeat, then 1 ms more.
    // A still runs, and has its turns up to that time.
    await c.move(2 * TAKEOVER + 1);
    await a.move(TAKEOVER - 3 * RENEW);
    assert.equal((await c.request('tryAcquire')).value, false, 'C does not take over before B\'s heartbeat is stale');
    await c.move(1);
    const wonC = await c.request('tryAcquire');
    assert.equal(wonC.value, true, 'C takes over after B dies');
    assert.equal(wonC.generation, wonB.generation + 1);

    assert.ok(a.received('lost'), 'A reported the loss by itself (onLost)');
    const state = await a.request('state'); // reads held and the onLost count only
    assert.equal(state.held, false, 'A knows it lost the lease');
    assert.equal(state.lostCount, 1, 'onLost called exactly once');
  },
);

// check() and ack() read the generation on the Lease's own connection, so an
// open iterator on store.db (which pins an old SQLite snapshot) cannot hide a
// take-over. A's renewMs is far above takeoverMs so that B can take over.
function takeOverWhileIteratorOpen(s) {
  const file = path.join(s.dir, 'store.db');
  const storeA = open(s);
  const clock = heldTime();
  const a = new Lease(storeA, { holder: 'A', takeoverMs: 200, renewMs: 60000, clock });
  s.onCleanup(() => a.release());
  assert.equal(a.tryAcquire(), true, 'A takes the fresh lease');
  storeA.audit({ direction: 'out', id: 'row-1' });
  storeA.audit({ direction: 'out', id: 'row-2' });
  const it = storeA.db.prepare('SELECT * FROM audit').iterate();
  s.onCleanup(() => it.return());
  assert.equal(it.next().done, false, 'read one row of two; the iterator stays open');

  const storeB = openStore(file);
  s.onCleanup(() => storeB.close());
  const b = new Lease(storeB, { holder: 'B', takeoverMs: 200, renewMs: 50, clock });
  s.onCleanup(() => b.release());
  clock.move(201);
  assert.equal(b.tryAcquire(), true, 'B takes over');
  assert.equal(b.generation, a.generation + 1, 'B took the next generation');
  return { a, it };
}

test('ack after a take-over is refused even while an iterator on store.db is open', async (t) => {
  const s = scratch(t);
  const { a, it } = takeOverWhileIteratorOpen(s);
  let calls = 0;
  await assert.rejects(a.ack(async () => { calls += 1; }), (e) => e.code === 'HEYFLEET_LEASE_LOST');
  assert.equal(calls, 0, 'ack fn not called');
  assert.equal(a.held, false);
  it.return();
});

test('check after a take-over is false even while an iterator on store.db is open', (t) => {
  const s = scratch(t);
  const { a, it } = takeOverWhileIteratorOpen(s);
  assert.equal(a.check(), false);
  assert.equal(a.held, false);
  it.return();
});
