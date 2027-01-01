// Tests of when the waker's check for a missing tool server starts its clock
// (review round 1 of the Copilot start records): core/copilot-waker.js
// copilotSend (its `sent` callback), wakeDue and startWaker.
//
// Requirement: openspec/changes/copilot-says-when-its-tools-did-not-start,
// specs/harness-plugins/spec.md: about 10 s after a wake was sent, "counted
// from the moment `github session send` ended well and not from the end of
// the work on the chat's queue that follows it" (scenario "A woken chat gets
// no server": "also while the waker is still working on the chat's queue").
// No line after a send that failed or whose outcome is uncertain, or when the
// waker stopped before the time was over.
//
// Interface (review round 1): copilotSend(appExecutable, { run, timeoutMs })
// gives (chat, message, { signal, sent } = {}); it calls sent() right after
// `session send` ended with exit 0, before `session queue` and `send-now`.
// wakeDue and startWaker pass such a `sent` to send, and start the check's
// timer when it is called; a send that never calls it but resolves true starts
// the timer at its return. The timer is cancelled by stop(), by a final
// outcome that is not true (false or 'unknown') that comes before it fires,
// and by a lease lost during the send that is found before it fires.
//
// A real store under <repo>/.tmp, the real Lease, the real copilotSend with a
// stand-in run: no program runs. The line is written out here.
//
// No real time decides a result (2027-01-01). The waker's cases run on mocked
// timers (node:test mock.timers, setTimeout and setInterval), held before the
// store is set up: the check's timer fires only on tick. A send, `session send` or the queue read that takes time
// waits on a gate that the test opens, so "before", "while" and "after" are
// the order of explicit events, and "after checkAfterMs" is a tick of that
// many mocked milliseconds. The intruder takes the lease on its first try (its
// clock is the stored heartbeat + 1), with no wait for the real clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Lease } from '../../core/lease.js';
import { openStore } from '../../core/store.js';
import { scratch, repoRoot } from './helpers/procs.js';
import { T0, MINUTE } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { APP, logRecorder, exitError, timeoutError, assertOneLeaseLine } from '../plugins/copilot/waker-helpers.js';

const load = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-waker.js')).href);
const NOW = T0 + 5 * MINUTE;
const T = { timeout: 30_000 };
const ONE_ROUND = 600_000;
const CHAT = 'chat-1';

const noServerLine = (name, chat) =>
  `heyfleet: wake for ${name} sent to chat ${chat}, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`;
const noServerLines = (lines) => lines.filter((line) => line.includes('did not start Heyfleet'));

async function world(t) {
  const W = await load();
  const s = scratch(t, 'issue119-clock-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  await setIdentity(ctx.store, CHAT, 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const log = logRecorder();
  const asked = [];
  const serverRuns = (chat) => { asked.push(chat); return false; };
  const start = (opts) => {
    const waker = W.startWaker({ store: ctx.store, lease: ctx.lease, everyMs: ONE_ROUND, clock: () => NOW, log: log.log, serverRuns, ...opts });
    // Not awaited: after a failed assertion a round may still wait on a send
    // that the test never ended, and it must not hold the run (2027-01-01).
    t.after(() => { waker.stop(); });
    return waker;
  };
  return { W, s, ctx, log, asked, start };
}

// Lets the promise callbacks that are already due run, and nothing else
// (setImmediate is not mocked where mock.timers is used here).
const settled = () => new Promise((resolve) => setImmediate(resolve));

// setTimeout and setInterval on a clock that moves only on tick. A case holds
// them before it sets up the store: the store's lease starts its renewal timer
// when it is taken, and node:test puts the real timers back only after the
// after hooks have released that lease, so the timer must be made and cleared
// on the same mocked clock, or a real one stays live (2027-01-01).
const holdTimers = (t) => t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

// A promise and the function that resolves it.
function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open: (value) => open(value) };
}

// Another connection to the store file, and a Lease on it that takes the lease
// from a live holder (takeoverMs 0). Its clock is always just after the stored
// heartbeat, read at call time, so it takes over on its first try with no wait
// for the real clock to pass the heartbeat (2027-01-01, as in
// test/plugins/antigravity/waker-issue98.test.js).
function intruderOn(s, file) {
  const other = openStore(file);
  s.onCleanup(() => other.close());
  const stored = other.db.prepare('SELECT heartbeat FROM lease WHERE one = 1');
  const clock = () => Number(stored.get().heartbeat) + 1;
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20, clock });
  s.onCleanup(() => intruder.release());
  return { other, intruder };
}

// A stand-in run for copilotSend: `session send` ends at once with exit 0 (or
// as `send` says); `session queue` gives an empty queue, at once, or with
// holdQueue only once the test calls endQueue(). `events` records each call
// and its end, in the order they came (2027-01-01: no times; the order is what
// is checked).
function fakeRun({ holdQueue = false, send = async () => ({ stdout: '', stderr: '' }) } = {}) {
  const events = [];
  const queue = holdQueue ? gate() : null;
  const run = async (file, args) => {
    const what = `${args[0]} ${args[1]}${args[1] === 'queue' && args[2] === 'send-now' ? ' send-now' : ''}`;
    events.push(`${what} called`);
    if (args[1] === 'send') {
      try {
        return await send();
      } finally {
        events.push(`${what} ended`);
      }
    }
    if (queue) await queue.promise;
    events.push(`${what} ended`);
    return { stdout: JSON.stringify({ items: [] }), stderr: '' };
  };
  return { events, run, endQueue: () => queue?.open(), has: (what) => events.includes(what) };
}

// ============================================================ copilotSend calls sent()

test('copilotSend calls sent() once, right after session send ended with exit 0, before the queue is read', T, async () => {
  const { copilotSend } = await load();
  const r = fakeRun();
  const order = [];
  const run = async (file, args, options) => {
    order.push(args.slice(0, 2).join(' '));
    return r.run(file, args, options);
  };
  const out = await copilotSend(APP, { run })(CHAT, 'heyfleet: 1 unread for kq', { sent: () => order.push('sent()') });
  assert.equal(out, true);
  assert.deepEqual(order, ['session send', 'sent()', 'session queue']);
});

test('copilotSend does not call sent() when session send fails, cannot start or times out, or the executable is not the app', T, async () => {
  const { copilotSend } = await load();
  const cases = [
    ['a non-zero exit', async () => { throw exitError(1, 'not found: session chat-1'); }, false],
    ['a code in the result', async () => ({ code: 2, stdout: '', stderr: '' }), false],
    ['a time-out', async () => { throw timeoutError(); }, 'unknown'],
  ];
  for (const [what, send, outcome] of cases) {
    const r = fakeRun({ send });
    let called = 0;
    const out = await copilotSend(APP, { run: r.run })(CHAT, 'm', { sent: () => { called += 1; } });
    assert.equal(out, outcome, what);
    assert.equal(called, 0, `${what}: sent() not called`);
  }
  const r = fakeRun();
  let called = 0;
  assert.equal(await copilotSend('/nonexistent/github', { run: r.run })(CHAT, 'm', { sent: () => { called += 1; } }), false);
  assert.equal(called, 0, 'not the app: sent() not called');
});

test('copilotSend with no sent given still sends and gives true', T, async () => {
  const { copilotSend } = await load();
  const r = fakeRun();
  assert.equal(await copilotSend(APP, { run: r.run })(CHAT, 'm'), true);
  assert.equal(await copilotSend(APP, { run: r.run })(CHAT, 'm', {}), true);
});

// ============================================================ wakeDue passes sent

test('wakeDue passes a sent callback to send', T, async (t) => {
  const w = await world(t);
  const seen = [];
  const send = async (chat, message, options) => {
    seen.push(typeof options?.sent);
    return true;
  };
  const result = await w.W.wakeDue(w.ctx.store, { lease: w.ctx.lease, send, now: NOW, log: () => {} });
  assert.deepEqual(result, [{ bot: 'kq', chat: CHAT, ok: true }]);
  assert.deepEqual(seen, ['function']);
});

// ============================================================ the clock starts at the send

test('the line comes about checkAfterMs after session send ended, while the queue is still being read', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  // session send itself takes mocked time here, so a clock that starts with
  // the round or with the send, and not at its end, shows (2027-01-01).
  const sendEnds = gate();
  const r = fakeRun({ holdQueue: true, send: () => sendEnds.promise });
  const send = w.W.copilotSend(APP, { run: r.run });
  const lineAt = [];
  const log = (line) => { lineAt.push([line, [...r.events]]); w.log.log(line); };
  w.start({ send, log, checkAfterMs: 100 });
  await settled();
  assert.deepEqual(r.events, ['session send called'], 'set-up: the first round, run at once, is in session send');
  t.mock.timers.tick(60);
  assert.deepEqual(noServerLines(w.log.lines), [], 'no line while session send runs');
  sendEnds.open({ stdout: '', stderr: '' });
  await settled();
  assert.deepEqual(r.events, ['session send called', 'session send ended', 'session queue called'], 'set-up: the queue is being read');
  t.mock.timers.tick(99);
  assert.deepEqual(noServerLines(w.log.lines), [], 'no line before checkAfterMs after session send ended');
  t.mock.timers.tick(1);
  const found = lineAt.filter(([l]) => l.includes('did not start Heyfleet'));
  assert.equal(found.length, 1, `the line at checkAfterMs after session send ended: ${JSON.stringify(w.log.lines)}`);
  const [[line, then]] = found;
  assert.equal(line, noServerLine('kq', CHAT));
  assert.ok(!then.includes('session queue ended'), `the queue was still being read when the line came: ${JSON.stringify(then)}`);
  r.endQueue();
  await settled();
  assert.ok(r.has('session queue ended'), 'set-up: the queue read ended');
  t.mock.timers.tick(150);
  await settled();
  assert.deepEqual(noServerLines(w.log.lines), [noServerLine('kq', CHAT)], 'one line in all');
  assert.deepEqual(w.asked, [CHAT]);
});

test('a send that calls sent() and then waits past checkAfterMs before true: the line comes before the send returns', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  const ends = gate();
  let returned = false;
  const send = async (chat, message, options) => {
    options.sent();
    const answer = await ends.promise;
    returned = true;
    return answer;
  };
  w.start({ send, checkAfterMs: 100 });
  await settled();
  t.mock.timers.tick(99);
  assert.deepEqual(noServerLines(w.log.lines), [], 'no line before checkAfterMs after sent()');
  t.mock.timers.tick(1);
  assert.deepEqual(noServerLines(w.log.lines), [noServerLine('kq', CHAT)], 'the line at checkAfterMs after sent()');
  assert.equal(returned, false, 'the send had not returned yet');
  ends.open(true);
  await settled();
  assert.equal(returned, true, 'set-up: the send returned');
  t.mock.timers.tick(150);
  await settled();
  assert.deepEqual(noServerLines(w.log.lines), [noServerLine('kq', CHAT)]);
});

// ============================================================ cancelled

for (const [what, outcome] of [["'unknown'", 'unknown'], ['false', false], ['a throw', null]]) {
  test(`sent() called, then the send ends as ${what} before the timer fires: no line`, T, async (t) => {
    holdTimers(t);
    const w = await world(t);
    const ends = gate();
    const send = async (chat, message, options) => {
      options.sent();
      await ends.promise;
      if (outcome === null) throw new Error('the queue read failed badly');
      return outcome;
    };
    w.start({ send, checkAfterMs: 150 });
    await settled();
    t.mock.timers.tick(149);
    assert.deepEqual(w.asked, [], 'set-up: the timer has not fired yet');
    ends.open();
    await settled();
    t.mock.timers.tick(600);
    await settled();
    assert.deepEqual(noServerLines(w.log.lines), [], JSON.stringify(w.log.lines));
    assert.deepEqual(w.asked, [], 'not asked');
  });
}

test('sent() called, then stop() while the send is still running: no line', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  const ends = gate();
  let called = false;
  const send = async (chat, message, options) => {
    options.sent();
    called = true;
    return ends.promise;
  };
  const waker = w.start({ send, checkAfterMs: 150 });
  await settled();
  assert.equal(called, true, 'set-up: the first round, run at once, is in the send');
  t.mock.timers.tick(149);
  assert.deepEqual(w.asked, [], 'set-up: the timer has not fired yet');
  // stop() gives the promise of the round that runs. It is followed with no
  // await: once the send has ended, it must settle in promise steps alone, with
  // no tick, and only then is it awaited, so that a stop() put off on the held
  // clock fails an assertion and does not hang the case (2027-01-01).
  let stopped = false;
  let failed = false;
  let error = null;
  const stopping = waker.stop();
  stopping.then(() => { stopped = true; }, (reason) => { stopped = true; failed = true; error = reason; });
  await settled();
  assert.equal(stopped, false, 'set-up: stop() waits for the round, whose send still runs');
  ends.open(true);
  for (let i = 0; i < 3 && !stopped; i += 1) await settled();
  assert.equal(stopped, true, 'stop() settles once the round has ended, with no tick');
  if (failed) throw error;
  await stopping;
  t.mock.timers.tick(500);
  await settled();
  assert.deepEqual(noServerLines(w.log.lines), []);
  assert.deepEqual(w.asked, []);
});

test('sent() called, then the lease is lost during the send, found before the timer fires: no such line', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  const ends = gate();
  let called = false;
  const send = async (chat, message, options) => {
    options.sent();
    called = true;
    return ends.promise;
  };
  w.start({ send, checkAfterMs: 300 });
  await settled();
  assert.equal(called, true, 'set-up: the first round, run at once, is in the send');
  t.mock.timers.tick(299);
  assert.deepEqual(w.asked, [], 'set-up: the timer has not fired yet');
  assert.equal(intruder.tryAcquire(), true, 'set-up: the intruder takes the lease while the send runs');
  ends.open(true);
  await settled();
  assertOneLeaseLine(w.log.lines);
  t.mock.timers.tick(600);
  await settled();
  assert.deepEqual(noServerLines(w.log.lines), [], JSON.stringify(w.log.lines));
  assert.deepEqual(w.asked, []);
});

test('a send that never calls sent() and resolves true: the timer starts at its return', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  const ends = gate();
  let returned = false;
  const send = async () => {
    const answer = await ends.promise;
    returned = true;
    return answer;
  };
  w.start({ send, checkAfterMs: 100 });
  await settled();
  t.mock.timers.tick(200);
  assert.deepEqual(noServerLines(w.log.lines), [], 'no line while the send runs');
  ends.open(true);
  await settled();
  assert.equal(returned, true, 'set-up: the send returned');
  t.mock.timers.tick(99);
  assert.deepEqual(noServerLines(w.log.lines), [], 'no line before checkAfterMs after the send returned');
  t.mock.timers.tick(1);
  assert.deepEqual(noServerLines(w.log.lines), [noServerLine('kq', CHAT)], 'the line at checkAfterMs after the send returned');
});
