// Tests of three faults in the Codex waker
// (plugins/codex/scripts/waker.js):
// - generation-pinned lease across the whole wakeDue round, and no
//         unchecked writes after lease loss (pre-queue loss, in-flight loss,
//         reacquire under a new generation, and loss between post-queue
//         check() and the failure-release commit).
// - lease lost before queue(...) (after the selection commit), while
//         codex queue is in flight, or between post-queue check() and the
//         failure-release commit is always logged in one line naming the lost
//         lease (whole word "lease" + a loss word, not "released") with no
//         notice body text, writes nothing, and stops the round for every
//         queue outcome (true, false, 'unknown', throws).
// - codexQueue passes killSignal: 'SIGKILL' (shell: false, timeoutMs /
//         default 15000) so a child that traps SIGTERM and exits 0 past
//         timeoutMs resolves 'unknown' near timeoutMs and never counts as queued.
//
// Spec: docs/design.md ("Mailroom: one per
//   identity" and the Codex row of the wake table);
//   openspec/specs/harness-plugins/spec.md
//   ("Codex plugin in the Codex app").
//
// All lease takeover and reacquire tests use the real core/lease.js Lease over
// two SQLite connections to the same scratch store.db under <repo>/.tmp.
// No test runs the real codex CLI or touches ~/.heyfleet or /tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { wakeDue, codexQueue } from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { scratch } from '../../core/helpers/procs.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { T0, MINUTE } from '../../core/helpers/messages.js';
import { codexStore, transcript, hookInput, setIdentity, queueRecorder, scriptsDir } from './helpers.js';
import { lines } from './wake-lines.js';

const realExecFile = promisify(execFile);

const NOW = T0 + 5 * MINUTE;

// The chat's line records, by what a lost lease leaves of them (2026-12-28).
// The round's own record stands for the hold: a round stopped after its
// selection commit, before or while its line is queued, writes nothing more,
// so its record stays pending, as the selection wrote it; the next round's
// sweep keeps it as an uncertain line with no notices of its own (the
// change's spec, "Mailroom takeover before or during queue"). For a while
// that day a launch step marked the record before the queue, and these tests
// told the two cases apart by it; it was taken back (decision 15).
const roundRecord = (store, chat) =>
  lines(store, chat).map((l) => ({ pending: l.pending === true, ids: l.ids }));
const stopped = (ids) => [{ pending: true, ids }];
const inFlight = stopped;
const BUNDLED = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

function world(t, prefix = 'issue96-faults-') {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const store = ctx.store;
  const desktop = transcript(s.dir, 'Codex Desktop');
  const take = (chat, bot, name = 'home') => setIdentity(store, chat, bot, name);
  const attempts = (messageId, chat) => attemptCount(store, { messageId, chat, channel: 'queue' });
  const claimed = (chat) => claimedIds(store, chat);
  const hint = (chat, now = NOW) => hintFor({ input: hookInput({ session: chat, transcriptPath: desktop }), env: {}, home, now });
  return { s, home, ctx, store, take, attempts, claimed, hint };
}

function intruderOn(s, file) {
  const other = openStore(file);
  s.onCleanup(() => other.close());
  // takeoverMs: 0 still requires heartbeat < now strictly; read the stored
  // heartbeat so takeover succeeds deterministically even on a frozen clock or
  // within the same millisecond (2027-01-01).
  const nextNow = () => {
    const hb = other.db.prepare('SELECT heartbeat FROM lease WHERE one = 1').get()?.heartbeat ?? 0;
    return Math.max(Date.now(), hb + 1);
  };
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20, clock: nextNow });
  s.onCleanup(() => intruder.release());
  return { other, intruder };
}

function watchLease(real, { beforeCommit, afterCommit, check } = {}) {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          beforeCommit?.();
          const result = target.commit(fn);
          afterCommit?.(result);
          return result;
        };
      }
      if (prop === 'check' && check) return () => check(() => target.check());
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function snapshot(store) {
  const all = (sql) => store.db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    announced: all('SELECT message_id, chat_id FROM announced ORDER BY chat_id, message_id'),
    attempts: all('SELECT message_id, chat_id, channel, count FROM attempts ORDER BY chat_id, message_id, channel'),
    state: all('SELECT key, value FROM state ORDER BY key'),
    messages: all('SELECT message_id, state FROM messages ORDER BY message_id'),
    chats: all('SELECT chat_id, bot, name FROM chats ORDER BY chat_id'),
    totalChanges: Number(store.db.prepare('SELECT total_changes() AS n').get().n),
  };
}

function claimedIds(store, chat) {
  return store.db
    .prepare('SELECT message_id FROM announced WHERE chat_id = ? ORDER BY message_id')
    .all(chat)
    .map((row) => row.message_id);
}

function logRecorder() {
  const lines = [];
  return { lines, log: (...args) => lines.push(args.join(' ')) };
}

// Strict lost-lease matcher: requires whole word "lease" AND a loss word so
// unrelated phrases such as "claims not released" do not pass.
function assertOneLeaseLine(lines, secrets = []) {
  assert.equal(lines.length, 1, `exactly one log line: ${JSON.stringify(lines)}`);
  const line = lines[0];
  assert.ok(!line.trim().includes('\n'), `single line with no newline inside: ${JSON.stringify(line)}`);
  assert.match(line, /\blease\b/i, `the one log line names the lease (whole word): ${JSON.stringify(line)}`);
  assert.match(line, /\b(lost|loss|replaced|taken over)\b/i, `the one log line says the lease was lost: ${JSON.stringify(line)}`);
  for (const secret of secrets) {
    assert.ok(!line.includes(secret), `no notice body text in the log: ${JSON.stringify(line)}`);
  }
}

// A queue stand-in whose first call pauses until release(answer) or reject(err).
function pausedQueue({ later = true } = {}) {
  const calls = [];
  let resolveGate;
  let rejectGate;
  const gate = new Promise((resolve, reject) => {
    resolveGate = resolve;
    rejectGate = reject;
  });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const queue = async (chat, message) => {
    calls.push([chat, message]);
    if (calls.length === 1) {
      entered();
      return gate;
    }
    return later;
  };
  return {
    calls,
    queue,
    started,
    release: (answer = true) => resolveGate(answer),
    reject: (error) => rejectGate(error),
  };
}

// ============================================================ lease lost before queue(...)

test('lease taken over right after the selection commit, before queue: no queue, no write after takeover (claims and hold stay), no further chat, one log line, resolves []', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const pairs = [[made[0].id, 'chat-a'], [made[1].id, 'chat-z']];
  const tried = () => pairs.filter(([id, chat]) => w.attempts(id, chat) > 0);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  let after = null;
  const lease = watchLease(w.ctx.lease, {
    afterCommit: () => {
      if (after || tried().length === 0) return;
      assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes over right after selection commit');
      after = snapshot(w.store);
    },
  });

  const q = queueRecorder(true);
  const logged = logRecorder();
  const result = await wakeDue(w.store, { lease, queue: q.queue, now: NOW, log: logged.log });
  assert.ok(after, 'set-up: a selection commit went through');
  assert.deepEqual(q.calls, [], 'no queue call');
  assert.deepEqual(result, [], 'resolves with nothing tried');
  assert.deepEqual(snapshot(w.store), after, 'no write after the takeover');
  assert.equal(tried().length, 1, 'the other chat was not processed');
  const [[, chat]] = tried();
  assert.ok(w.claimed(chat).length > 0, 'the committed selection\'s claims stay');
  assert.deepEqual(roundRecord(w.store, chat), stopped(w.claimed(chat).length), 'and its record stays pending');
  assert.equal(w.hint(chat, NOW + 1000), '', 'claim stays: no hint');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
});

test('lease taken over and reacquired by the same Lease object right after the selection commit, before queue: no queue, no write, no further chat, one log line, resolves []', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const pairs = [[made[0].id, 'chat-a'], [made[1].id, 'chat-z']];
  const tried = () => pairs.filter(([id, chat]) => w.attempts(id, chat) > 0);
  const real = w.ctx.lease;
  const { intruder } = intruderOn(w.s, w.ctx.file);
  let after = null;
  const lease = watchLease(real, {
    afterCommit: () => {
      if (after || tried().length === 0) return;
      const startGen = real.generation;
      assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes over right after selection commit');
      intruder.release();
      assert.equal(real.check(), false, 'set-up: the round\'s Lease sees the takeover');
      assert.equal(real.tryAcquire(), true, 'set-up: the same Lease object reacquires the lease');
      assert.notEqual(real.generation, startGen, 'set-up: reacquired under a new generation');
      after = snapshot(w.store);
    },
  });

  const q = queueRecorder(true);
  const logged = logRecorder();
  const result = await wakeDue(w.store, { lease, queue: q.queue, now: NOW, log: logged.log });
  assert.ok(after, 'set-up: a selection commit went through');
  assert.deepEqual(q.calls, [], 'no queue call');
  assert.deepEqual(result, [], 'resolves with nothing tried');
  assert.deepEqual(snapshot(w.store), after, 'no write after takeover and reacquire');
  assert.equal(tried().length, 1, 'the other chat was not processed');
  const [[, chat]] = tried();
  assert.ok(w.claimed(chat).length > 0, 'the committed selection\'s claims stay');
  assert.deepEqual(roundRecord(w.store, chat), stopped(w.claimed(chat).length), 'and its record stays pending');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
});

test('a notice for information and another one after lease takeover before queue: claims and hold stay, one log line, prompt hint is empty, inbox still returns both notices', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  const [other, info] = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'other secret body' },
    { n: 2, toBot: 'alpha', wake: false, body: 'info secret body' },
  ]);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  let after = null;
  const lease = watchLease(w.ctx.lease, {
    afterCommit: () => {
      if (after || w.attempts(other.id, 'chat-a') === 0) return;
      assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes over right after selection commit');
      after = snapshot(w.store);
    },
  });

  const q = queueRecorder(true);
  const logged = logRecorder();
  const result = await wakeDue(w.store, { lease, queue: q.queue, now: NOW, log: logged.log });
  assert.ok(after, 'set-up: the selection commit went through');
  assert.deepEqual(q.calls, [], 'queue is never called');
  assert.deepEqual(result, [], 'resolves []');
  assert.deepEqual(snapshot(w.store), after, 'nothing is written to store.db after the takeover');
  assert.deepEqual(w.claimed('chat-a'), [other.id, info.id].sort(), 'both claims stay');
  assert.deepEqual([other, info].map((m) => w.attempts(m.id, 'chat-a')), [1, 1], 'both attempts stay');
  assert.deepEqual(roundRecord(w.store, 'chat-a'), stopped(2), 'the record stays pending');
  assert.equal(w.hint('chat-a', NOW + 1000), '', 'both notices were claimed: prompt hint returns empty string');
  const inbox = readAll(w.store, { chat: 'chat-a', now: NOW + 1000 });
  assert.deepEqual(
    inbox.map((m) => m.body).sort(),
    ['info secret body', 'other secret body'],
    'readInbox returns both notices',
  );
  assertOneLeaseLine(logged.lines, ['other secret body', 'info secret body']);
});

test('lease taken over and reacquired by the same Lease object right after the first commit: no queue, no write after reacquire, resolves []', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true },
    { n: 2, toBot: 'zeta', wake: true },
  ]);
  const real = w.ctx.lease;
  const { intruder } = intruderOn(w.s, w.ctx.file);
  let after = null;
  const lease = watchLease(real, {
    afterCommit: () => {
      if (after) return;
      const startGen = real.generation;
      assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes over right after the first commit');
      intruder.release();
      assert.equal(real.check(), false, 'set-up: the round\'s Lease sees the takeover');
      assert.equal(real.tryAcquire(), true, 'set-up: the same Lease object reacquires the lease');
      assert.notEqual(real.generation, startGen, 'set-up: reacquired under a new generation');
      after = snapshot(w.store);
    },
  });

  const q = queueRecorder(true);
  const result = await wakeDue(w.store, { lease, queue: q.queue, now: NOW, log: () => {} });
  assert.ok(after, 'set-up: the first commit ran');
  assert.deepEqual(q.calls, [], 'no queue call under the new generation');
  assert.deepEqual(result, [], 'resolves []');
  assert.deepEqual(snapshot(w.store), after, 'no further commit or write under the new generation');
});

// ============================================================ lease lost while queue(...) is in flight

async function lossInFlight(t, { answer, error, reacquire = false }) {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const idOf = { 'chat-a': made[0].id, 'chat-z': made[1].id };
  const lease = w.ctx.lease;
  const { other, intruder } = intruderOn(w.s, w.ctx.file);
  const q = pausedQueue({ later: true });
  const logged = logRecorder();
  const round = wakeDue(w.store, { lease, queue: q.queue, now: NOW, log: logged.log });
  await q.started;
  const first = q.calls[0][0];
  const second = first === 'chat-a' ? 'chat-z' : 'chat-a';
  const startGen = lease.generation;

  assert.equal(intruder.tryAcquire(), true, 'the intruder to take the lease');
  if (reacquire) {
    intruder.release();
    assert.equal(lease.check(), false, 'set-up: the round\'s Lease sees the takeover');
    assert.equal(lease.tryAcquire(), true, 'set-up: the same Lease object reacquires the lease');
    assert.equal(lease.held, true, 'set-up: held again');
    assert.notEqual(lease.generation, startGen, 'set-up: reacquired under a new generation');
  }
  const before = snapshot(w.store);
  assert.ok(w.claimed(first).includes(idOf[first]), 'set-up: claimed before the queue call');
  assert.deepEqual(roundRecord(w.store, first), inFlight(1), 'set-up: its record pending while the queue call runs');
  assert.deepEqual(logged.lines, [], 'set-up: nothing logged before queue settles');

  if (error) q.reject(error);
  else q.release(answer);

  const result = await round;
  assert.ok(Array.isArray(result), 'resolves with an array');
  assert.ok(!result.some((entry) => entry.chat === second), `second chat is not in result: ${JSON.stringify(result)}`);
  assert.deepEqual(q.calls.map(([chat]) => chat), [first], 'one queue call only: no further chat');
  assert.deepEqual(snapshot(w.store), before, 'nothing written to store.db after the takeover');
  assert.ok(w.claimed(first).includes(idOf[first]), 'the first chat\'s claim stays');
  assert.deepEqual(roundRecord(w.store, first), inFlight(1), 'the first chat\'s record stays as it was');
  assert.equal(w.attempts(idOf[second], second), 0, 'the second chat was not processed');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
  return { w, other, intruder, first, second };
}

test('lease taken over while queue is in flight and queue returns false: one log line, nothing written (claims and hold stay), no further chat; new holder wakes only the other chat', async (t) => {
  const { other, intruder, second } = await lossInFlight(t, { answer: false });

  // The new holder wakes the other chat while the first is not woken again.
  const next = queueRecorder(true);
  const taken = await wakeDue(other, { lease: intruder, queue: next.queue, now: NOW + 1000, log: () => {} });
  assert.deepEqual(taken, [{ bot: second === 'chat-a' ? 'alpha' : 'zeta', chat: second, ok: true }]);
  assert.deepEqual(next.calls.map(([chat]) => chat), [second]);
});

test('lease taken over while queue is in flight and queue throws: one log line, nothing written (claims and hold stay), no further chat', async (t) => {
  await lossInFlight(t, { error: new Error('spawn failed') });
});

test('lease taken over while queue is in flight and queue returns true or \'unknown\': one log line, nothing written, no further chat', async (t) => {
  for (const answer of [true, 'unknown']) {
    await t.test(String(answer), async (st) => {
      await lossInFlight(st, { answer });
    });
  }
});

test('lease taken over and reacquired by the same Lease object under a new generation while queue is in flight: one log line, nothing written, no further chat, for every outcome', async (t) => {
  const cases = [
    ['false', { answer: false }],
    ['true', { answer: true }],
    ['unknown', { answer: 'unknown' }],
    ['throws', { error: new Error('spawn failed') }],
  ];
  for (const [label, opts] of cases) {
    await t.test(label, async (st) => {
      await lossInFlight(st, { ...opts, reacquire: true });
    });
  }
});

// ============================================================ lease lost between post-queue check() and failure-release commit

test('lease taken over between post-queue check() and the failure-release commit: one log line, nothing written (claims and hold stay), no further chat', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const idOf = { 'chat-a': made[0].id, 'chat-z': made[1].id };
  const { intruder } = intruderOn(w.s, w.ctx.file);
  const q = queueRecorder(false);
  const logged = logRecorder();
  let before = null;
  const lease = watchLease(w.ctx.lease, {
    check: (real) => {
      const held = real();
      if (q.calls.length > 0 && !before) {
        assert.equal(held, true, 'set-up: still held at the post-queue check');
        assert.equal(intruder.tryAcquire(), true, 'set-up: taken over right after the post-queue check');
        before = snapshot(w.store);
      }
      return held;
    },
  });

  const result = await wakeDue(w.store, { lease, queue: q.queue, now: NOW, log: logged.log });
  assert.ok(before, 'lease.check() must be called after queue(...) settles');
  assert.ok(Array.isArray(result), 'resolves with an array');
  assert.equal(q.calls.length, 1, 'one queue call only: no further chat');
  assert.deepEqual(snapshot(w.store), before, 'nothing written after the takeover');
  const [[chat]] = q.calls;
  const second = chat === 'chat-a' ? 'chat-z' : 'chat-a';
  assert.ok(!result.some((entry) => entry.chat === second), 'second chat is not in result');
  assert.equal(w.attempts(idOf[second], second), 0, 'the second chat was not processed');
  assert.equal(w.claimed(chat).length, 1, 'the claim stays');
  assert.deepEqual(roundRecord(w.store, chat), inFlight(1), 'the record stays as it was, pending');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
});

test('lease taken over and reacquired by the same Lease object between post-queue check() and the failure-release commit: does not commit under new generation, one log line, claims and hold stay, no further chat', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const idOf = { 'chat-a': made[0].id, 'chat-z': made[1].id };
  const realLease = w.ctx.lease;
  const startGen = realLease.generation;
  const { intruder } = intruderOn(w.s, w.ctx.file);
  const q = queueRecorder(false);
  const logged = logRecorder();
  let postQueueChecks = 0;
  let before = null;
  const lease = watchLease(realLease, {
    check: (real) => {
      const held = real();
      if (q.calls.length > 0 && !before) {
        postQueueChecks += 1;
        assert.equal(held, true, 'set-up: still held at the post-queue check under old generation');
        assert.equal(realLease.generation, startGen, 'set-up: still on starting generation at post-queue check');
      }
      return held;
    },
    beforeCommit: () => {
      if (q.calls.length > 0 && !before) {
        assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes over as failure-release commit is entered');
        intruder.release();
        assert.equal(realLease.check(), false, 'set-up: Lease sees the takeover');
        assert.equal(realLease.tryAcquire(), true, 'set-up: the same Lease reacquires under a new generation');
        assert.notEqual(realLease.generation, startGen, 'set-up: new generation differs from starting generation');
        before = snapshot(w.store);
      }
    },
  });

  const result = await wakeDue(w.store, { lease, queue: q.queue, now: NOW, log: logged.log });
  assert.ok(postQueueChecks > 0, 'lease.check() must be called after queue(...) settles');
  assert.ok(before, 'failure-release commit must be entered after post-queue check succeeded');
  assert.ok(Array.isArray(result), 'resolves with an array');
  assert.equal(q.calls.length, 1, 'one queue call only: no further chat');
  assert.deepEqual(snapshot(w.store), before, 'failure release must not commit under the new generation');
  const [[chat]] = q.calls;
  const second = chat === 'chat-a' ? 'chat-z' : 'chat-a';
  assert.ok(!result.some((entry) => entry.chat === second), 'second chat is not in result');
  assert.equal(w.attempts(idOf[second], second), 0, 'the second chat was not processed');
  assert.equal(w.claimed(chat).length, 1, 'the claim stays');
  assert.deepEqual(roundRecord(w.store, chat), inFlight(1), 'the record stays as it was, pending');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
});

// ============================================================ codexQueue killSignal: 'SIGKILL'

test('codexQueue passes killSignal: \'SIGKILL\', shell: false, and timeout (explicit and default 15000)', async () => {
  const runs = [];
  const run = async (...args) => {
    runs.push(args);
    return { stdout: '', stderr: '' };
  };
  assert.equal(await codexQueue(BUNDLED, { run, timeoutMs: 1234 })('chat-1', 'heyfleet: 1 unread for kq'), true);
  assert.equal(runs.length, 1);
  assert.equal(runs[0][2].timeout, 1234);
  assert.equal(runs[0][2].shell, false);
  assert.equal(runs[0][2].killSignal, 'SIGKILL', 'must kill with SIGKILL so a child cannot trap it');

  const defaultRuns = [];
  assert.equal(
    await codexQueue(BUNDLED, { run: async (...a) => { defaultRuns.push(a); return { stdout: '', stderr: '' }; } })('chat-1', 'm'),
    true,
  );
  assert.equal(defaultRuns.length, 1);
  assert.equal(defaultRuns[0][2].timeout, 15000, 'default timeout is 15000 ms');
  assert.equal(defaultRuns[0][2].shell, false);
  assert.equal(defaultRuns[0][2].killSignal, 'SIGKILL', 'default options include killSignal: SIGKILL');
});

const SIGTERM_TRAP_CASES = [
  ['exits 0 at once on SIGTERM', 'immediate'],
  ['exits 0 after SIGTERM (released once SIGTERM is seen)', 'delayed'],
];

// Static child script: installs SIGTERM handler and fs.watch before writing
// READY_FILE, with no timers or sleeps (2027-01-01).
const TRAP_SCRIPT = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "const watchDir = process.env.WATCH_DIR;",
  "const signalDir = process.env.SIGNAL_DIR;",
  "const readyName = process.env.READY_NAME;",
  "const sigtermName = process.env.SIGTERM_NAME;",
  "const releaseName = process.env.RELEASE_NAME;",
  "const mode = process.env.TRAP_MODE;",
  "const releaseTarget = releaseName ? path.join(watchDir, releaseName) : null;",
  "const watcher = fs.watch(watchDir, () => {",
  "  if (releaseTarget && fs.existsSync(releaseTarget)) {",
  "    watcher.close();",
  "    process.exit(0);",
  "  }",
  "});",
  "process.on('SIGTERM', () => {",
  "  if (mode === 'immediate') {",
  "    watcher.close();",
  "    process.exit(0);",
  "  }",
  "  fs.writeFileSync(path.join(signalDir, sigtermName), 'sigterm');",
  "  if (releaseTarget && fs.existsSync(releaseTarget)) {",
  "    watcher.close();",
  "    process.exit(0);",
  "  }",
  "});",
  "fs.writeFileSync(path.join(signalDir, readyName), 'ready');",
].join('\n');

// Static preload for the default execFile test: holds JS timers (while real
// child I/O and fs.watch stay live), records the options and trigger flags
// (ready, killAttempted, killSucceeded, childClosed), runs the real execFile
// with timeout: 0 so a collapsed deadline cannot kill startup, waits for
// READY_FILE via fs.watch, then signals the child with
// options.killSignal ?? 'SIGTERM'. If SIGTERM_NAME appears (only if SIGTERM
// was sent instead of SIGKILL), writes RELEASE_NAME so the delayed trap exits
// 0 cleanly without hanging (2027-01-01).
const EXECFILE_PRELOAD_SCRIPT = [
  "import assert from 'node:assert/strict';",
  "import childProcess from 'node:child_process';",
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { syncBuiltinESMExports } from 'node:module';",
  "import { performance } from 'node:perf_hooks';",
  "import { mock } from 'node:test';",
  "import { promisify } from 'node:util';",
  "const realSetImmediate = setImmediate;",
  "const turn = () => new Promise((resolve) => realSetImmediate(resolve));",
  "const origExecFile = childProcess.execFile;",
  "const recordFile = process.env.RECORD_FILE;",
  "const signalDir = process.env.SIGNAL_DIR;",
  "const readyName = process.env.READY_NAME;",
  "const sigtermName = process.env.SIGTERM_NAME;",
  "const watchDir = process.env.WATCH_DIR;",
  "const releaseName = process.env.RELEASE_NAME;",
  "const pidFile = process.env.PID_FILE;",
  "const settleLimitMs = process.env.SETTLE_LIMIT_MS ? Number(process.env.SETTLE_LIMIT_MS) : null;",
  "if (settleLimitMs !== null) {",
  "  const startNow = Number(process.env.CLOCK_NOW) || Date.now();",
  "  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: startNow });",
  "  syncBuiltinESMExports();",
  "  mock.method(performance, 'now', () => Date.now());",
  "}",
  "const settle = async () => {",
  "  for (let i = 0; i < 4; i += 1) await turn();",
  "};",
  "const finish = async (promise, what, limitMs) => {",
  "  let done = false;",
  "  const result = Promise.resolve(promise);",
  "  const mark = () => { done = true; };",
  "  result.then(mark, mark);",
  "  await settle();",
  "  for (let i = 0; i < limitMs && !done; i += 1) {",
  "    mock.timers.tick(1);",
  "    await settle();",
  "  }",
  "  assert.ok(done, `${what}: not within ${limitMs} ms of the test's clock`);",
  "  return result;",
  "};",
  "const watchFor = (dir, name, child) => {",
  "  const target = path.join(dir, name);",
  "  let done = false;",
  "  let watcher = null;",
  "  const stop = () => {",
  "    if (done) return;",
  "    done = true;",
  "    try { watcher?.close(); } catch {}",
  "  };",
  "  const promise = new Promise((resolve) => {",
  "    const check = () => {",
  "      if (done) return;",
  "      if (fs.existsSync(target)) {",
  "        stop();",
  "        resolve(true);",
  "      }",
  "    };",
  "    const onExit = () => {",
  "      if (done) return;",
  "      stop();",
  "      resolve(false);",
  "    };",
  "    watcher = fs.watch(dir, check);",
  "    child.once('exit', onExit);",
  "    child.once('error', onExit);",
  "    check();",
  "    if (done) {",
  "      child.removeListener('exit', onExit);",
  "      child.removeListener('error', onExit);",
  "    }",
  "  });",
  "  return { promise, stop };",
  "};",
  "const recorded = [];",
  "const children = [];",
  "const watchers = [];",
  "const closedPromises = [];",
  "const persist = () => fs.writeFileSync(recordFile, JSON.stringify(recorded));",
  "const runWithTrigger = (file, args, options, callback) => {",
  "  let argv = args;",
  "  let opts = options;",
  "  let cb = callback;",
  "  if (typeof argv === 'function') { cb = argv; argv = []; opts = {}; }",
  "  else if (typeof opts === 'function') { cb = opts; opts = {}; }",
  "  const entry = {",
  "    file,",
  "    args: Array.isArray(argv) ? [...argv] : [],",
  "    options: opts ? { timeout: opts.timeout, shell: opts.shell, killSignal: opts.killSignal } : null,",
  "    ready: false,",
  "    killAttempted: false,",
  "    killSucceeded: false,",
  "    childClosed: false,",
  "  };",
  "  recorded.push(entry);",
  "  persist();",
  "  const childOpts = opts ? { ...opts, timeout: 0 } : { timeout: 0 };",
  "  const child = origExecFile(file, argv, childOpts, cb);",
  "  if (child?.pid && pidFile) fs.writeFileSync(pidFile, String(child.pid));",
  "  children.push(child);",
  "  const closed = new Promise((resolve) => {",
  "    if (child.exitCode !== null || child.signalCode !== null) {",
  "      entry.childClosed = true;",
  "      persist();",
  "      resolve();",
  "      return;",
  "    }",
  "    child.once('close', () => {",
  "      entry.childClosed = true;",
  "      persist();",
  "      resolve();",
  "    });",
  "  });",
  "  closedPromises.push(closed);",
  "  const readyWatch = watchFor(signalDir, readyName, child);",
  "  const sigtermWatch = sigtermName ? watchFor(signalDir, sigtermName, child) : null;",
  "  watchers.push(readyWatch);",
  "  if (sigtermWatch) {",
  "    watchers.push(sigtermWatch);",
  "    sigtermWatch.promise.then((seen) => {",
  "      if (seen && watchDir && releaseName) {",
  "        fs.writeFileSync(path.join(watchDir, releaseName), 'release');",
  "      }",
  "    });",
  "  }",
  "  readyWatch.promise.then((ready) => {",
  "    if (!ready) return;",
  "    entry.ready = true;",
  "    if (child.exitCode === null && child.signalCode === null) {",
  "      entry.killAttempted = true;",
  "      entry.killSucceeded = child.kill(opts?.killSignal ?? 'SIGTERM') === true;",
  "    }",
  "    persist();",
  "  });",
  "  child.once('close', () => {",
  "    readyWatch.stop();",
  "    sigtermWatch?.stop();",
  "  });",
  "  return child;",
  "};",
  "runWithTrigger[promisify.custom] = (file, args, options) => {",
  "  let child;",
  "  const promise = new Promise((resolve, reject) => {",
  "    child = runWithTrigger(file, args, options, (error, stdout, stderr) => {",
  "      if (error) {",
  "        error.stdout = stdout;",
  "        error.stderr = stderr;",
  "        reject(error);",
  "        return;",
  "      }",
  "      resolve({ stdout, stderr });",
  "    });",
  "  });",
  "  promise.child = child;",
  "  return promise;",
  "};",
  "childProcess.execFile = runWithTrigger;",
  "syncBuiltinESMExports();",
  "globalThis[Symbol.for('heyfleet.testExecFile')] = {",
  "  hasChild: () => closedPromises.length > 0,",
  "  waitForChildrenClosed: () => Promise.all(closedPromises),",
  "  finish,",
  "  cleanup: async () => {",
  "    for (const w of watchers) w.stop();",
  "    for (const child of children) {",
  "      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');",
  "    }",
  "    await Promise.all(closedPromises);",
  "    if (settleLimitMs !== null) {",
  "      mock.timers.reset();",
  "      mock.restoreAll();",
  "      syncBuiltinESMExports();",
  "    }",
  "  },",
  "};",
].join('\n');

const CODEX_QUEUE_DRIVER_SCRIPT = [
  "const wakerUrl = process.env.WAKER_URL;",
  "const codexPath = process.env.CODEX_PATH;",
  "const timeoutMs = Number(process.env.TIMEOUT_MS);",
  "const chat = process.env.CHAT;",
  "const message = process.env.MESSAGE;",
  "const settleLimitMs = process.env.SETTLE_LIMIT_MS ? Number(process.env.SETTLE_LIMIT_MS) : null;",
  "const hook = globalThis[Symbol.for('heyfleet.testExecFile')];",
  "const { codexQueue } = await import(wakerUrl);",
  "let answer;",
  "try {",
  "  const answerPromise = codexQueue(codexPath, { timeoutMs })(chat, message);",
  "  answerPromise.catch(() => {});",
  "  if (settleLimitMs !== null && hook) {",
  "    if (hook.hasChild()) await hook.waitForChildrenClosed();",
  "    answer = await hook.finish(answerPromise, 'codexQueue to settle after kill', settleLimitMs);",
  "  } else {",
  "    answer = await answerPromise;",
  "  }",
  "} finally {",
  "  await hook?.cleanup();",
  "}",
  "process.stdout.write(JSON.stringify({ answer }));",
].join('\n');

function watchForFile(dir, name, child) {
  const target = path.join(dir, name);
  let done = false;
  let watcher = null;
  const stop = () => {
    if (done) return;
    done = true;
    try { watcher?.close(); } catch {}
  };
  const promise = new Promise((resolve) => {
    const check = () => {
      if (done) return;
      if (fs.existsSync(target)) {
        stop();
        resolve(true);
      }
    };
    const onExit = () => {
      if (done) return;
      stop();
      resolve(false);
    };
    watcher = fs.watch(dir, check);
    child.once('exit', onExit);
    child.once('error', onExit);
    check();
    if (done) {
      child.removeListener('exit', onExit);
      child.removeListener('error', onExit);
    }
  });
  return { promise, stop };
}

function trapDirs(s) {
  const watchDir = path.join(s.dir, 'watch');
  const signalDir = path.join(s.dir, 'signal');
  fs.mkdirSync(watchDir, { recursive: true });
  fs.mkdirSync(signalDir, { recursive: true });
  const trapFile = path.join(s.dir, 'trap.mjs');
  fs.writeFileSync(trapFile, TRAP_SCRIPT);
  return { watchDir, signalDir, trapFile, readyName: 'ready', sigtermName: 'sigterm', releaseName: 'release' };
}

test('codexQueue resolves \'unknown\' when a real child traps SIGTERM and exits 0 (via promisify(execFile) wrapper)', { timeout: 25_000 }, async (t) => {
  const timeoutMs = 500;
  for (const [what, mode] of SIGTERM_TRAP_CASES) {
    await t.test(what, async (st) => {
      const s = scratch(st, 'issue96-wrap-');
      const clock = heldClock(st, NOW);
      const dirs = trapDirs(s);
      const children = [];
      const watchers = [];
      const closed = [];
      const state = { ready: false, killAttempted: false, killSucceeded: false, childClosed: false };
      st.after(async () => {
        for (const w of watchers) w.stop();
        for (const child of children) {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        await Promise.all(closed);
      });
      const seen = [];
      const run = (file, args, options) => {
        seen.push([file, args, options]);
        const env = {
          ...process.env,
          WATCH_DIR: dirs.watchDir,
          SIGNAL_DIR: dirs.signalDir,
          READY_NAME: dirs.readyName,
          SIGTERM_NAME: dirs.sigtermName,
          RELEASE_NAME: dirs.releaseName,
          TRAP_MODE: mode,
        };
        const pending = realExecFile(process.execPath, [dirs.trapFile], { ...options, timeout: 0, env });
        const child = pending.child;
        children.push(child);
        closed.push(new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            state.childClosed = true;
            resolve();
            return;
          }
          child.once('close', () => {
            state.childClosed = true;
            resolve();
          });
        }));
        const readyWatch = watchForFile(dirs.signalDir, dirs.readyName, child);
        const sigtermWatch = mode === 'delayed' ? watchForFile(dirs.signalDir, dirs.sigtermName, child) : null;
        watchers.push(readyWatch);
        if (sigtermWatch) {
          watchers.push(sigtermWatch);
          sigtermWatch.promise.then((hit) => {
            if (hit) fs.writeFileSync(path.join(dirs.watchDir, dirs.releaseName), 'release');
          });
        }
        readyWatch.promise.then((ready) => {
          if (!ready) return;
          state.ready = true;
          if (child.exitCode === null && child.signalCode === null) {
            state.killAttempted = true;
            state.killSucceeded = child.kill(options.killSignal ?? 'SIGTERM') === true;
          }
        });
        child.once('close', () => {
          readyWatch.stop();
          sigtermWatch?.stop();
        });
        return pending;
      };
      const answerPromise = codexQueue(BUNDLED, { run, timeoutMs })('chat-1', 'heyfleet: 1 unread for kq');
      answerPromise.catch(() => {});
      if (closed.length > 0) await Promise.all(closed);
      // Count the simulated timeout once against the original < timeoutMs + 2000 limit (2027-01-01).
      const answer = await clock.finish(answerPromise, 'codexQueue to settle after kill', 2000 - 1);
      assert.equal(seen.length, 1, 'run once');
      assert.equal(seen[0][0], BUNDLED);
      assert.deepEqual(seen[0][1], ['queue', '--thread', 'chat-1', '--message', 'heyfleet: 1 unread for kq']);
      assert.equal(seen[0][2].timeout, timeoutMs);
      assert.equal(seen[0][2].shell, false);
      assert.equal(state.childClosed, true, `${what}: child must close`);
      assert.equal(state.ready, true, `${what}: stand-in must report ready before exit`);
      assert.equal(state.killAttempted, true, `${what}: test must trigger the kill itself`);
      assert.equal(state.killSucceeded, true, `${what}: test-triggered kill must succeed`);
      assert.equal(answer, 'unknown', `${what}: a timed-out child must never count as queued (true)`);
      assert.equal(seen[0][2].killSignal, 'SIGKILL');
    });
  }
});

const shQuote = (str) => `'${str.replace(/'/g, `'\\''`)}'`;

function fakeTrappingCodex(s, name, trapFile) {
  const dir = path.join(s.dir, name);
  const binDir = path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'codex');
  const pidFile = path.join(dir, 'pid');
  fs.writeFileSync(
    file,
    `#!/bin/sh\necho $$ > ${shQuote(pidFile)}\nexec ${shQuote(process.execPath)} ${shQuote(trapFile)}\n`,
  );
  fs.chmodSync(file, 0o755);
  return { file, pidFile };
}

test('codexQueue default execFile resolves \'unknown\' when a fake bundled codex script traps SIGTERM and exits 0', posixOnly, async (t) => {
  const timeoutMs = 500;
  for (const [what, mode] of SIGTERM_TRAP_CASES) {
    await t.test(what, async (st) => {
      const s = scratch(st, 'issue96-sigkill-');
      const dirs = trapDirs(s);
      const codex = fakeTrappingCodex(s, 'trap', dirs.trapFile);
      const preloadFile = path.join(s.dir, 'execfile-preload.mjs');
      const driverFile = path.join(s.dir, 'driver.mjs');
      const recordFile = path.join(s.dir, 'recorded.json');
      fs.writeFileSync(preloadFile, EXECFILE_PRELOAD_SCRIPT);
      fs.writeFileSync(driverFile, CODEX_QUEUE_DRIVER_SCRIPT);
      const wakerUrl = pathToFileURL(path.join(scriptsDir, 'waker.js')).href;
      const proc = spawn(
        process.execPath,
        ['--import', pathToFileURL(preloadFile).href, driverFile],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            WAKER_URL: wakerUrl,
            CODEX_PATH: codex.file,
            TIMEOUT_MS: String(timeoutMs),
            CHAT: 'chat-1',
            MESSAGE: 'heyfleet: 1 unread for kq',
            RECORD_FILE: recordFile,
            WATCH_DIR: dirs.watchDir,
            SIGNAL_DIR: dirs.signalDir,
            READY_NAME: dirs.readyName,
            SIGTERM_NAME: dirs.sigtermName,
            RELEASE_NAME: dirs.releaseName,
            TRAP_MODE: mode,
            PID_FILE: codex.pidFile,
            CLOCK_NOW: String(NOW),
            // Count the simulated timeout once against the original < timeoutMs + 2000 limit (2027-01-01).
            SETTLE_LIMIT_MS: String(2000 - 1),
          },
        },
      );
      let stdout = '';
      let stderr = '';
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (d) => { stdout += d; });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (d) => { stderr += d; });
      const closed = new Promise((resolve) => proc.once('close', (code, signal) => resolve({ code, signal })));
      st.after(async () => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
        await closed;
        if (!fs.existsSync(codex.pidFile)) return;
        const pid = Number(fs.readFileSync(codex.pidFile, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 1) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // already exited
          }
        }
      });
      const exit = await closed;
      assert.equal(exit.code, 0, `driver exited ${exit.code} (signal ${exit.signal}); stderr: ${stderr}`);
      const { answer } = JSON.parse(stdout);
      const recorded = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
      assert.equal(recorded.length, 1, 'execFile called once');
      assert.equal(recorded[0].file, codex.file);
      assert.deepEqual(recorded[0].args, ['queue', '--thread', 'chat-1', '--message', 'heyfleet: 1 unread for kq']);
      assert.equal(recorded[0].options.timeout, timeoutMs);
      assert.equal(recorded[0].options.shell, false);
      assert.equal(recorded[0].childClosed, true, `${what}: child must close`);
      assert.equal(recorded[0].ready, true, `${what}: stand-in must report ready before exit`);
      assert.equal(recorded[0].killAttempted, true, `${what}: test must trigger the kill itself`);
      assert.equal(recorded[0].killSucceeded, true, `${what}: test-triggered kill must succeed`);
      assert.equal(answer, 'unknown', `${what}: default execFile must resolve 'unknown', never true`);
      assert.equal(recorded[0].options.killSignal, 'SIGKILL');
    });
  }
});
