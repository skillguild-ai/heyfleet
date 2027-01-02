// More tests for one Orca mail from a terminal:
// plugins/orca/lib/deliver.js deliverMail.
// Requirement:
//   - a result that appears after timeoutMs is uncertain, even when the poll
//     wakes after the deadline and finds a clean success or refusal
//     (timeoutMs 560, pollMs 500: the exit file is written while the first
//     poll sleeps, and first seen when the clock reads 1000); delivered needs
//     a messageId non-empty after trimming, refused an error.code non-empty
//     after trimming; a blank one is uncertain.
//   - openTerminal may resolve { terminalId: null } or
//     with no terminalId: the command was handed to a terminal but no id
//     came back. deliverMail still waits up to timeoutMs, judges the result
//     as usual, and never calls closeTerminal. openTerminal rejecting is
//     still failed. A failure before openTerminal (the mail dir cannot be
//     made or written) is failed, never a throw and never uncertain, and
//     opens no terminal.
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom" (only
//   a confirmed refusal releases; anything else, or nothing in 60 s, keeps
//   the claim).
//
// As in deliver.test.js: a fake orca executable (helpers fakeOrcaBin) and
// terminals that run the send line in a real shell, its values as positional
// parameters of a fixed script (helpers sendLineArgs), and refuse any other
// line (2027-01-02).
//
// No real time decides a result here (rule of 2026-12-28; these tests moved
// to it 2026-12-29). A test about the deadline gives deliverMail a fake clock
// (its `now` and `sleep` options): the time moves only when the test moves
// it, and the command runs only when the test says. A test that is not about
// the deadline keeps real polls but gets a deadline that only a stalled child
// reaches: the test's own limit stops the test first, and such a run has no
// result. Every wait for a fake-clock event also ends when deliverMail
// settles first, with a clear message, so a deliverMail that ignores the
// clock fails the test instead of hanging it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { deliverMail } from '../../../plugins/orca/lib/deliver.js';
import { scratch } from '../../core/helpers/procs.js';
import { KQ_ID, OWN_S, fakeOrcaBin, listTree, sendLineArgs } from './helpers.js';

const TEST_LIMIT_MS = 30_000;
const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: TEST_LIMIT_MS };
// A deadline that only a stalled child reaches: the test's own limit stops
// the test first, and such a run has no result.
const NO_DEADLINE_MS = 10 * TEST_LIMIT_MS;
const TEXT = 'done, see PR #4';
const OK = (id = 'msg-123') => JSON.stringify({ ok: true, result: { messageId: id } }) + '\n';
const REFUSED = (code = 'runtime_error') => JSON.stringify({ ok: false, error: { code, message: 'kq has no chat' } }) + '\n';
const pick = (r) =>
  Object.fromEntries(['outcome', 'messageId', 'errorCode'].filter((k) => r?.[k] !== undefined).map((k) => [k, r[k]]));

// Runs the send line like helpers terminals, and exposes the child's exit
// event so eventClock wakes deliverMail on shell completion rather than
// elapsed real time (2027-01-01).
function eventTerminals(t, { noId = false } = {}) {
  const opened = [];
  const closed = [];
  const procs = new Map();
  let latestExit = null;
  let n = 0;
  const killGroup = async (proc) => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      await proc.exited;
    }
  };
  const cleanup = async () => {
    for (const proc of procs.values()) await killGroup(proc);
  };
  if (typeof t.onCleanup === 'function') t.onCleanup(cleanup);
  else t.after(cleanup);
  return {
    opened,
    closed,
    latestExit: () => latestExit,
    async openTerminal({ path: cwd, title, command } = {}) {
      n += 1;
      const terminalId = `term-${n}`;
      opened.push({ terminalId, path: cwd, title, command });
      const proc = spawn('/bin/sh', sendLineArgs(command), {
        cwd,
        env: { PATH: '/usr/bin:/bin', HOME: cwd },
        detached: true,
        stdio: 'ignore',
      });
      const exit = { done: false, woke: false, promise: null };
      exit.promise = new Promise((resolve) => {
        const finish = () => {
          exit.done = true;
          resolve();
        };
        proc.once('exit', finish);
        proc.once('error', finish);
      });
      proc.exited = exit.promise;
      latestExit = exit;
      procs.set(terminalId, proc);
      if (noId === 'missing') return {};
      if (noId) return { terminalId: null };
      return { terminalId };
    },
    async closeTerminal(terminalId) {
      closed.push(terminalId);
      const proc = procs.get(terminalId);
      if (proc) await killGroup(proc);
    },
  };
}

// Event-driven clock for tests that run the real shell command without testing
// a deadline: now() never reads Date.now(), deadline races (ref: false) wait
// only for signal abort, and poll sleeps wake on child exit (2027-01-01).
function eventClock(waitForExit) {
  let time = 0;
  const abortError = (signal) =>
    signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  const sleep = (ms, { signal, ref } = {}) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      if (!(ms > 0)) {
        resolve();
        return;
      }
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(abortError(signal));
      };
      const done = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (ref === false) return;
      const exit = waitForExit();
      if (!exit) {
        setImmediate(() => {
          time += ms;
          done();
        });
        return;
      }
      if (!exit.done) {
        exit.promise.then(() => {
          exit.woke = true;
          done();
        });
        return;
      }
      setImmediate(() => {
        if (exit.woke) time += ms;
        exit.woke = true;
        done();
      });
    });
  return { now: () => time, sleep };
}

function world(t, orcaOptions = {}, termOptions = {}) {
  // Before scratch: clean-ups run in this order, and a fake orca that still
  // starts (no terminal id) writes in the folder that scratch removes.
  const term = eventTerminals(t, termOptions);
  const s = scratch(t, 'orca-deliver2-');
  const botFolder = path.join(s.dir, 'home', '.orca', 'bots', 'kq');
  fs.mkdirSync(botFolder, { recursive: true });
  const dir = path.join(s.dir, 'mail');
  fs.mkdirSync(dir, { recursive: true });
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), orcaOptions);
  const clock = eventClock(term.latestExit);
  const send = (opts = {}) =>
    deliverMail({
      orcaBin: fake.bin, botId: KQ_ID, chatId: null, text: TEXT, path: botFolder, dir,
      openTerminal: term.openTerminal, closeTerminal: term.closeTerminal, timeoutMs: NO_DEADLINE_MS, pollMs: 20,
      now: clock.now, sleep: clock.sleep, ...opts,
    });
  return { s, botFolder, dir, fake, term, send };
}

// ------------------------------------------------------------ a fake clock

// now() reads a number that only the test moves. sleep(ms, { signal })
// records a sleeper due at now() + ms; it resolves only when the test moves
// the clock to or past that time with advance(), and it is removed and
// rejected when its signal aborts. A sleep of no time resolves at once.
// jump() only moves the time: the clock reads later, but no sleeper wakes, as
// after a blocked event loop. Each sleeper keeps the time it was registered
// at (`at`) and the `ref` it was given: deliverMail's race against
// openTerminal (and against closeTerminal) passes ref: false, a poll passes
// no ref. sleeperAfter(seq, filter) resolves with the newest pending sleeper
// registered after the seq-th one that passes filter, at once or when it is
// registered.
function fakeClock(start = 0) {
  let time = start;
  let registered = 0;
  const pending = new Set();
  const watchers = new Set();
  const notify = () => {
    for (const watch of [...watchers]) watch();
  };
  const sleep = (ms, { signal, ref } = {}) =>
    new Promise((resolve, reject) => {
      const abortError = () => signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      if (!(ms > 0)) {
        resolve();
        return;
      }
      registered += 1;
      const sleeper = { seq: registered, at: time, due: time + ms, ref, resolve };
      pending.add(sleeper);
      signal?.addEventListener(
        'abort',
        () => {
          if (pending.delete(sleeper)) reject(abortError());
        },
        { once: true },
      );
      notify();
    });
  const newestAfter = (seq, filter) => [...pending].filter((s) => s.seq > seq && filter(s)).sort((a, b) => b.seq - a.seq)[0];
  return {
    now: () => time,
    sleep,
    pendingCount: () => pending.size,
    isPending: (sleeper) => pending.has(sleeper),
    advance(to) {
      time = to;
      for (const s of [...pending]) {
        if (s.due <= time) {
          pending.delete(s);
          s.resolve();
        }
      }
    },
    jump(to) {
      time = to;
    },
    sleeperAfter(seq, filter = () => true) {
      return new Promise((resolve) => {
        const watch = () => {
          const s = newestAfter(seq, filter);
          if (s) {
            watchers.delete(watch);
            resolve(s);
          }
        };
        watchers.add(watch);
        watch();
      });
    },
  };
}

// A poll's sleep, not a race against openTerminal or closeTerminal.
const isPoll = (sleeper) => sleeper.ref !== false;
// One turn of the event loop, so that the promise callbacks waiting to run
// have run.
const oneTurn = () => new Promise((resolve) => setImmediate(resolve));

// Waits for a sleeper registered after the seq-th one (that passes filter).
// deliverMail must still be waiting then: if it settles first, this throws.
function untilSleeper(clock, pending, seq, what, filter) {
  return Promise.race([
    clock.sleeperAfter(seq, filter),
    pending.then((early) => {
      throw new Error(`deliverMail settled before ${what}: ${JSON.stringify(pick(early))}`);
    }),
  ]);
}

// Runs a recorded send line to its end the way helpers terminals does (its
// values as positional parameters of the fixed script, the same folder and
// env, a process group of its own), only when the test calls it. A child still
// running when the test ends is killed.
function commandRunner(s) {
  const procs = [];
  s.onCleanup(async () => {
    for (const proc of procs) {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      await proc.exited;
    }
  });
  return ({ path: cwd, command }) => {
    const proc = spawn('/bin/sh', sendLineArgs(command), { cwd, env: { PATH: '/usr/bin:/bin', HOME: cwd }, detached: true, stdio: 'ignore' });
    proc.exited = new Promise((resolve) => {
      proc.once('error', () => resolve());
      proc.once('exit', () => resolve());
    });
    procs.push(proc);
    return new Promise((resolve, reject) => {
      proc.once('error', reject);
      proc.once('exit', (code, signal) => resolve({ code, signal }));
    });
  };
}

// ------------------------------------------------------------ the deadline

for (const [what, orcaOptions] of [
  ['a clean success', { stdout: OK('msg-late'), code: 0 }],
  ['a clean refusal', { stdout: REFUSED('runtime_error'), stderr: 'error: kq has no chat\n', code: 1 }],
]) {
  test(`${what} that appears after timeoutMs, found by a poll that wakes after the deadline, is uncertain`, posixOnly, async (t) => {
    // The deadline is 560; the first look finds nothing and the poll sleeps;
    // the command then runs to its end; the poll wakes when the clock reads
    // 1000 and finds the clean result, after the deadline.
    const w = world(t, orcaOptions);
    const clock = fakeClock(0);
    const run = commandRunner(w.s);
    const opened = [];
    const closed = [];
    const openTerminal = async ({ path: cwd, title, command } = {}) => {
      opened.push({ terminalId: 'term-1', path: cwd, title, command });
      return { terminalId: 'term-1' };
    };
    const closeTerminal = async (id) => {
      closed.push(id);
    };
    const pending = w.send({ timeoutMs: 560, pollMs: 500, openTerminal, closeTerminal, now: clock.now, sleep: clock.sleep });
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });

    const poll = await untilSleeper(clock, pending, 0, 'its first poll sleep', isPoll);
    assert.equal(opened.length, 1, 'set-up: one terminal opened');
    assert.equal(poll.at, 0, 'set-up: the first poll sleeps at the start time');
    assert.equal(w.fake.ran(), false, 'set-up: the command had not run when the first look found nothing');

    const exit = await run(opened[0]);
    assert.equal(exit.signal, null, `set-up: the command ran to its end (${JSON.stringify(exit)})`);
    assert.ok(w.fake.ran(), 'set-up: the send ran');
    assert.ok(listTree(w.dir).some((f) => f.endsWith('.exit')), `set-up: the exit code file is there (${listTree(w.dir)})`);
    assert.equal(settled, false, 'set-up: deliverMail still waits while the clock stands still');

    clock.advance(1000);
    const r = await pending;
    assert.deepEqual(pick(r), { outcome: 'uncertain' });
    assert.deepEqual(closed, ['term-1'], 'the terminal is closed');
  });
}

// An event loop that wakes late: openTerminal runs the command to its end,
// then the clock passes the deadline before it resolves, and no sleeper
// wakes. deliverMail's first look at the result comes after the deadline,
// with a clean success already there: it must still be uncertain.
test('a clean success already written, but first seen after timeoutMs because the event loop woke late, is uncertain', posixOnly, async (t) => {
  const w = world(t, { stdout: OK('msg-seen-late'), code: 0 });
  const timeoutMs = 300;
  const clock = fakeClock(0);
  const run = commandRunner(w.s);
  let settled = false;
  let answeredBeforeSettle = null;
  let resultAt = null;
  let written = [];
  const openTerminal = async ({ path: cwd, command }) => {
    await run({ path: cwd, command });
    resultAt = clock.now();
    written = listTree(w.dir);
    clock.jump(timeoutMs + 300); // well past the deadline, no sleeper woken
    answeredBeforeSettle = !settled;
    return { terminalId: 'term-late' };
  };
  const closed = [];
  const pending = w.send({ timeoutMs, pollMs: 20, openTerminal, closeTerminal: async (id) => { closed.push(id); }, now: clock.now, sleep: clock.sleep });
  pending.then(() => { settled = true; }, () => { settled = true; });
  const r = await pending;
  assert.equal(answeredBeforeSettle, true, 'set-up: openTerminal answered before deliverMail settled');
  assert.equal(resultAt, 0, 'set-up: the result was written while the clock read the start time, inside timeoutMs');
  assert.ok(written.some((f) => f.endsWith('.exit')), `set-up: the exit code file was there before the clock moved (${written})`);
  assert.ok(w.fake.ran(), 'set-up: the send ran');
  assert.deepEqual(pick(r), { outcome: 'uncertain' });
  assert.deepEqual(closed, ['term-late'], 'the terminal it opened is closed');
});

// ------------------------------------------------------------ blank fields

for (const [what, orcaOptions] of [
  ['exit 0 with a messageId of spaces', { stdout: OK('   '), code: 0 }],
  ['exit 0 with a messageId of a tab and a newline', { stdout: OK('\t\n'), code: 0 }],
  ['exit 1 with an error code of spaces', { stdout: REFUSED('  '), code: 1 }],
  ['exit 1 with an error code of a tab', { stdout: REFUSED('\t'), code: 1 }],
]) {
  test(`${what} is uncertain`, posixOnly, async (t) => {
    const w = world(t, orcaOptions);
    const r = await w.send();
    assert.deepEqual(pick(r), { outcome: 'uncertain' });
    assert.ok(w.fake.ran(), 'the send did run');
  });
}

// ------------------------------------------------------------ no terminal id came back

for (const [label, noId] of [['{ terminalId: null }', true], ['no terminalId', 'missing']]) {
  test(`openTerminal resolves ${label}: the result is still judged (delivered, refused, or uncertain at the deadline), and closeTerminal is never called`, posixOnly, async (t) => {
    await t.test('delivered', async (st) => {
      const w = world(st, { stdout: OK('msg-noid'), code: 0 }, { noId });
      const r = await w.send({ chatId: OWN_S });
      assert.deepEqual(pick(r), { outcome: 'delivered', messageId: 'msg-noid' });
      assert.equal(w.fake.body(), TEXT);
      assert.deepEqual(w.term.closed, [], 'closeTerminal never called');
      assert.deepEqual(listTree(w.dir), [], 'no file left in dir');
    });
    await t.test('refused', async (st) => {
      const w = world(st, { stdout: REFUSED('runtime_error'), stderr: 'error: no chat\n', code: 1 }, { noId });
      const r = await w.send({ chatId: OWN_S });
      assert.deepEqual(pick(r), { outcome: 'refused', errorCode: 'runtime_error' });
      assert.deepEqual(w.term.closed, []);
    });
    await t.test('uncertain at the deadline', async (st) => {
      // The command is handed over but never run, so no result ever comes.
      // deliverMail must still wait when the clock reads timeoutMs - 1, and
      // give up when it reads timeoutMs.
      const w = world(st, { stdout: OK('late'), code: 0 });
      const timeoutMs = 400;
      const last = timeoutMs - 1;
      const clock = fakeClock(0);
      const opened = [];
      const closed = [];
      const openTerminal = async ({ path: cwd, title, command } = {}) => {
        opened.push({ path: cwd, title, command });
        return noId === 'missing' ? {} : { terminalId: null };
      };
      const pending = w.send({ timeoutMs, pollMs: 20, openTerminal, closeTerminal: async (id) => { closed.push(id); }, now: clock.now, sleep: clock.sleep });
      let settled = false;
      pending.then(() => { settled = true; }, () => { settled = true; });

      // Wake the polls one at a time, each at its own due time, from the
      // first one at the start time, until the poll that is due at the
      // deadline. That one stays asleep while the clock reads timeoutMs - 1.
      const polls = [];
      for (;;) {
        assert.ok(polls.length < 1000, 'set-up: the polls reach the deadline in a bounded number of sleeps');
        const seq = polls.at(-1)?.seq ?? 0;
        const poll = await untilSleeper(clock, pending, seq, `poll ${polls.length + 1} (the clock reads ${clock.now()})`, isPoll);
        assert.equal(poll.at, polls.at(-1)?.due ?? 0, `poll ${polls.length + 1} sleeps when the one before it woke (the first at the start time)`);
        polls.push(poll);
        if (poll.due >= timeoutMs) break;
        clock.advance(poll.due);
      }
      const finalPoll = polls.at(-1);
      assert.equal(finalPoll.due, timeoutMs, 'the last poll sleeps no further than the deadline');
      assert.equal(opened.length, 1, 'set-up: one terminal opened');

      clock.advance(last);
      await oneTurn();
      assert.equal(settled, false, `it still waits just before the deadline (the clock reads ${last})`);
      assert.equal(clock.isPending(finalPoll), true, 'set-up: the poll due at the deadline still sleeps');

      clock.advance(timeoutMs);
      // It ends at the deadline: a further sleep fails at once.
      const r = await Promise.race([
        pending,
        clock.sleeperAfter(finalPoll.seq).then((extra) => {
          throw new Error(`deliverMail slept again after the deadline (until ${extra.due}, ref ${extra.ref})`);
        }),
      ]);
      await oneTurn();
      assert.equal(settled, true, 'it settled at the deadline');
      assert.deepEqual(pick(r), { outcome: 'uncertain' });
      assert.equal(w.fake.ran(), false, 'set-up: the command never ran');
      assert.deepEqual(closed, []);
    });
  });
}

// ------------------------------------------------------------ failures before openTerminal

test('a mail dir that cannot be made or written is failed, not a throw, and opens no terminal', posixOnly, async (t) => {
  const cases = [
    ['a file where the dir should be', (w) => {
      const file = path.join(w.s.dir, 'not-a-dir');
      fs.writeFileSync(file, 'x');
      return file;
    }],
    ['a dir under a file', (w) => {
      const file = path.join(w.s.dir, 'plain-file');
      fs.writeFileSync(file, 'x');
      return path.join(file, 'mail');
    }],
  ];
  for (const [what, makeDir] of cases) {
    await t.test(what, async (st) => {
      const w = world(st, { stdout: OK(), code: 0 });
      const dir = makeDir(w);
      let r;
      try {
        r = await w.send({ dir });
      } catch (error) {
        assert.fail(`deliverMail threw: ${error?.message}`);
      }
      assert.deepEqual(pick(r), { outcome: 'failed' }, what);
      assert.deepEqual(w.term.opened, [], 'no terminal opened');
      assert.equal(w.fake.ran(), false, 'orca not run');
    });
  }
});
