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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { scratch, waitFor, sleep, repoRoot } from './helpers/procs.js';
import { T0, MINUTE } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { APP, logRecorder, exitError, timeoutError, intruderOn } from '../plugins/copilot/waker-helpers.js';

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
    t.after(() => waker.stop());
    return waker;
  };
  return { W, s, ctx, log, asked, start };
}

// A stand-in run for copilotSend: `session send` ends at once with exit 0 (or
// as `send` says); `session queue` waits queueMs and gives an empty queue.
// `events` records each call and its end, with the time.
function fakeRun({ queueMs = 0, send = async () => ({ stdout: '', stderr: '' }) } = {}) {
  const events = [];
  const at = (what) => events.push([what, performance.now()]);
  const run = async (file, args) => {
    const what = `${args[0]} ${args[1]}${args[1] === 'queue' && args[2] === 'send-now' ? ' send-now' : ''}`;
    at(`${what} called`);
    if (args[1] === 'send') {
      try {
        return await send();
      } finally {
        at(`${what} ended`);
      }
    }
    if (queueMs > 0) await sleep(queueMs);
    at(`${what} ended`);
    return { stdout: JSON.stringify({ items: [] }), stderr: '' };
  };
  return { events, run, time: (what) => events.find(([w]) => w === what)?.[1] };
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
  const w = await world(t);
  const r = fakeRun({ queueMs: 400 });
  const send = w.W.copilotSend(APP, { run: r.run });
  const lineAt = [];
  const log = (line) => { lineAt.push([line, performance.now(), r.time('session queue ended')]); w.log.log(line); };
  w.start({ send, log, checkAfterMs: 100 });
  await waitFor(() => noServerLines(w.log.lines).length > 0, { timeoutMs: 5000, what: 'the line' });
  const [line, at, queueEndedThen] = lineAt.find(([l]) => l.includes('did not start Heyfleet'));
  assert.equal(line, noServerLine('kq', CHAT));
  const sendEnded = r.time('session send ended');
  assert.ok(sendEnded !== undefined, 'set-up: session send ran');
  assert.ok(at - sendEnded >= 80, `the line ${Math.round(at - sendEnded)} ms after session send ended: not before checkAfterMs`);
  assert.equal(queueEndedThen, undefined, `the queue was still being read when the line came (line ${Math.round(at - sendEnded)} ms after the send)`);
  await waitFor(() => r.time('session queue ended') !== undefined, { timeoutMs: 5000, what: 'the queue read to end' });
  await sleep(150);
  assert.deepEqual(noServerLines(w.log.lines), [noServerLine('kq', CHAT)], 'one line in all');
  assert.deepEqual(w.asked, [CHAT]);
});

test('a send that calls sent() and then waits past checkAfterMs before true: the line comes before the send returns', T, async (t) => {
  const w = await world(t);
  let returned = null;
  const send = async (chat, message, options) => {
    options.sent();
    await sleep(400);
    returned = performance.now();
    return true;
  };
  w.start({ send, checkAfterMs: 100 });
  await waitFor(() => noServerLines(w.log.lines).length > 0, { timeoutMs: 5000, what: 'the line' });
  assert.equal(returned, null, 'the send had not returned yet');
  await waitFor(() => returned !== null, { timeoutMs: 5000, what: 'the send to return' });
  await sleep(150);
  assert.deepEqual(noServerLines(w.log.lines), [noServerLine('kq', CHAT)]);
});

// ============================================================ cancelled

for (const [what, outcome] of [["'unknown'", 'unknown'], ['false', false], ['a throw', null]]) {
  test(`sent() called, then the send ends as ${what} before the timer fires: no line`, T, async (t) => {
    const w = await world(t);
    const send = async (chat, message, options) => {
      options.sent();
      await sleep(20);
      if (outcome === null) throw new Error('the queue read failed badly');
      return outcome;
    };
    w.start({ send, checkAfterMs: 150 });
    await sleep(600);
    assert.deepEqual(noServerLines(w.log.lines), [], JSON.stringify(w.log.lines));
    assert.deepEqual(w.asked, [], 'not asked');
  });
}

test('sent() called, then stop() while the send is still running: no line', T, async (t) => {
  const w = await world(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let called = false;
  const send = async (chat, message, options) => {
    options.sent();
    called = true;
    return gate;
  };
  const waker = w.start({ send, checkAfterMs: 150 });
  await waitFor(() => called, { what: 'the send' });
  const stopped = waker.stop();
  release(true);
  await stopped;
  await sleep(500);
  assert.deepEqual(noServerLines(w.log.lines), []);
  assert.deepEqual(w.asked, []);
});

test('sent() called, then the lease is lost during the send, found before the timer fires: no such line', T, async (t) => {
  const w = await world(t);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  const send = async (chat, message, options) => {
    options.sent();
    await waitFor(() => intruder.tryAcquire() === true, { timeoutMs: 3000, intervalMs: 2, what: 'the intruder to take the lease' });
    return true;
  };
  w.start({ send, checkAfterMs: 300 });
  await waitFor(() => w.log.lines.length > 0, { timeoutMs: 5000, what: 'the lease line' });
  await sleep(600);
  assert.deepEqual(noServerLines(w.log.lines), [], JSON.stringify(w.log.lines));
  assert.deepEqual(w.asked, []);
});

test('a send that never calls sent() and resolves true: the timer starts at its return', T, async (t) => {
  const w = await world(t);
  let returned = null;
  const send = async () => {
    await sleep(200);
    returned = performance.now();
    return true;
  };
  const lineAt = [];
  w.start({ send, checkAfterMs: 100, log: (line) => { lineAt.push(performance.now()); w.log.log(line); } });
  await waitFor(() => noServerLines(w.log.lines).length > 0, { timeoutMs: 5000, what: 'the line' });
  assert.ok(lineAt[0] - returned >= 80, `the line ${Math.round(lineAt[0] - returned)} ms after the send returned`);
  assert.deepEqual(noServerLines(w.log.lines), [noServerLine('kq', CHAT)]);
});
