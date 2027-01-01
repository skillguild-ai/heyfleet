// Tests of the waker's log line when a woken Copilot chat got no Heyfleet tool
// server: core/copilot-waker.js startWaker with serverRuns and checkAfterMs.
//
// Requirement: openspec/changes/copilot-says-when-its-tools-did-not-start,
// specs/harness-plugins/spec.md "Copilot says when it did not start Heyfleet's
// tools in a chat" (the waker part; scenarios "A woken chat gets no server"
// and "A woken chat gets its server"), and design.md "The waker": after a send
// that ended well (true), one timer of checkAfterMs (default 10 s) for that
// chat; when it fires and serverRuns(chat) is false, one line to the log;
// anything else (true, null, an error, no serverRuns) gives none. No line
// after a failed or uncertain send, or when the waker stopped before the
// timer fired. Nothing else changes: no further send, and announced,
// attempts and the wake's record stay as they are without the check.
//
// A real store under <repo>/.tmp with notices stored through receiveBatch
// (codexStore: the file name is cosmetic), the real Lease, `send` and
// `serverRuns` stand-ins. No program runs. The line is written out here.
//
// No real time decides a result (2027-01-01): every case runs on mocked timers
// (node:test mock.timers, setTimeout and setInterval), held before the store
// is set up. The first round runs at once, the check's timer fires only on
// tick, and each look follows an explicit event: the send's call, the round's
// end (the promise steps done one setImmediate turn later) or a tick. A
// stop() is followed with no await until it has settled. The tests' timeout is
// only containment.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { attemptCount } from '../../core/notices.js';
import { scratch, repoRoot } from './helpers/procs.js';
import { T0, MINUTE } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { sendRecorder, snapshot, logRecorder } from '../plugins/copilot/waker-helpers.js';

const load = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-waker.js')).href);
const NOW = T0 + 5 * MINUTE; // after the seeded notices arrived, before they expire
const T = { timeout: 30_000 };
const CHECK = 50;
// One round only: the first, which startWaker runs at once.
const ONE_ROUND = 600_000;

const noServerLine = (name, chat) =>
  `heyfleet: wake for ${name} sent to chat ${chat}, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`;
const isNoServerLine = (line) => line.includes('did not start Heyfleet');

// Lets the promise callbacks that are already due run, and nothing else
// (setImmediate is not mocked where mock.timers is used here).
const settled = () => new Promise((resolve) => setImmediate(resolve));

// setTimeout and setInterval on a clock that moves only on tick. A case holds
// them before it sets up the store: the store's lease starts its renewal timer
// when it is taken, and node:test puts the real timers back only after the
// after hooks have released that lease, so the timer must be made and cleared
// on the same mocked clock, or a real one stays live (2027-01-01).
const holdTimers = (t) => t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

// stop() gives the promise of the round that runs. Once that round has ended
// it must settle in promise steps alone, with no tick. This follows it with
// no await over a few setImmediate turns, asserts that it has settled, and
// only then awaits it, so that a stop() put off on the held clock fails an
// assertion and does not hang the case (2027-01-01).
async function stopsNow(stopping) {
  let done = false;
  let failed = false;
  let error = null;
  stopping.then(() => { done = true; }, (reason) => { done = true; failed = true; error = reason; });
  for (let i = 0; i < 3 && !done; i += 1) await settled();
  assert.equal(done, true, 'stop() settles once its round has ended, with no tick');
  if (failed) throw error;
  await stopping;
}

const rows = (store) => {
  const { totalChanges, ...rest } = snapshot(store);
  return rest;
};

// The rows with the token of each wake record taken out. Since 2026-12-28 a
// first wake writes its record with a token of 8 random bytes, so that a
// round promotes only its own record: two runs never share it. Since the same
// day the records stand in the chat's row copilot-wake-chat:<chat>, as
// { chat, wakes }, and no copilot-wake-again row is written. Each token must
// still be there, 16 hex digits; all else in the row is compared as before.
const TOKEN = /^[0-9a-f]{16}$/;
const untokened = (snap) => ({
  ...snap,
  state: snap.state.map((row) => {
    assert.ok(!row.key.startsWith('copilot-wake-again:'), `no retry row is written: ${row.key}`);
    if (!row.key.startsWith('copilot-wake-chat:')) return row;
    const { wakes, ...rest } = JSON.parse(row.value);
    assert.ok(Array.isArray(wakes), `the chat's row holds its wake records: ${row.value}`);
    const value = {
      ...rest,
      wakes: wakes.map(({ token, ...record }) => {
        assert.match(String(token), TOKEN, `the wake record has its token: ${row.value}`);
        return record;
      }),
    };
    return { ...row, value };
  }),
});

// serverRuns(chat): records each call and answers `answer` (a value, or a
// function of chat, which may throw).
function serverRunsRecorder(answer) {
  const calls = [];
  const serverRuns = (chat) => {
    calls.push(chat);
    return typeof answer === 'function' ? answer(chat) : answer;
  };
  return { calls, serverRuns };
}

async function world(t, chats = [['chat-1', 'kq']]) {
  const { startWaker } = await load();
  const s = scratch(t, 'issue119-waker-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  const { store, lease } = ctx;
  for (const [chat, bot] of chats) await setIdentity(store, chat, bot);
  const made = await ctx.seed(chats.map(([, bot], i) => ({ n: i + 1, toBot: bot, wake: true })));
  const log = logRecorder();
  const start = (opts) => {
    const waker = startWaker({ store, lease, everyMs: ONE_ROUND, clock: () => NOW, log: log.log, ...opts });
    // Not awaited: after a failed assertion a round that waits on the held
    // clock must not hold the run (2027-01-01).
    t.after(() => { waker.stop(); });
    return waker;
  };
  const attempts = (id, chat = 'chat-1') => attemptCount(store, { messageId: id, chat, channel: 'send' });
  return { s, ctx, store, lease, made, log, start, attempts };
}

// ============================================================ the line

test('a sent wake and no server of that chat: exactly one line, after checkAfterMs, with that exact text', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  const q = sendRecorder(true);
  const r = serverRunsRecorder(false);
  const waker = w.start({ send: q.send, serverRuns: r.serverRuns, checkAfterMs: CHECK });
  assert.equal(q.calls.length, 1, 'set-up: the first round, run at once, sent the wake');
  await settled();
  t.mock.timers.tick(CHECK - 1);
  assert.deepEqual(r.calls, [], 'not asked before checkAfterMs');
  assert.deepEqual(w.log.lines, [], 'no line before checkAfterMs');
  t.mock.timers.tick(1);
  assert.deepEqual(w.log.lines, [noServerLine('kq', 'chat-1')]);
  assert.deepEqual(r.calls, ['chat-1'], 'asked once, about that chat');
  t.mock.timers.tick(4 * CHECK);
  await settled();
  assert.deepEqual(w.log.lines, [noServerLine('kq', 'chat-1')], 'still one line: one timer per wake');
  assert.deepEqual(r.calls, ['chat-1']);
  assert.equal(q.calls.length, 1, 'no further send');
  await stopsNow(waker.stop());
});

test('the line comes no sooner than checkAfterMs after the send', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  let elapsed = 0; // the mocked time, moved by tick() below
  const tick = (ms) => {
    elapsed += ms;
    t.mock.timers.tick(ms);
  };
  const sentAt = [];
  const send = async () => { sentAt.push(elapsed); return true; };
  const r = serverRunsRecorder(false);
  const askedAt = [];
  w.start({ send, serverRuns: (chat) => { askedAt.push(elapsed); return r.serverRuns(chat); }, checkAfterMs: 300 });
  await settled();
  tick(299);
  assert.deepEqual(askedAt, [], 'not asked before checkAfterMs');
  assert.deepEqual(w.log.lines, []);
  tick(1);
  assert.equal(sentAt.length, 1);
  assert.deepEqual(askedAt.map((at) => at - sentAt[0]), [300], 'asked once, checkAfterMs after the send, not before');
  assert.deepEqual(w.log.lines, [noServerLine('kq', 'chat-1')]);
});

test('the default checkAfterMs is not short: no check within the first 300 ms', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  const q = sendRecorder(true);
  const r = serverRunsRecorder(false);
  const waker = w.start({ send: q.send, serverRuns: r.serverRuns });
  assert.equal(q.calls.length, 1, 'set-up: the first round, run at once, sent the wake');
  await settled();
  t.mock.timers.tick(300);
  assert.deepEqual(r.calls, [], 'not asked yet');
  assert.deepEqual(w.log.lines, []);
  // The contrast: the check is there, and by the default of 10 s it has run,
  // so the no above is not for want of a timer (2027-01-01).
  t.mock.timers.tick(10_000 - 300);
  assert.deepEqual(r.calls, ['chat-1'], 'asked by the default 10 s');
  await stopsNow(waker.stop());
});

test('two chats woken, only one without a server: one line, for that chat and its name', T, async (t) => {
  holdTimers(t);
  const w = await world(t, [['chat-1', 'kq'], ['chat-2', 'ops']]);
  const q = sendRecorder(true);
  const r = serverRunsRecorder((chat) => chat !== 'chat-2');
  w.start({ send: q.send, serverRuns: r.serverRuns, checkAfterMs: CHECK });
  await settled();
  assert.equal(q.calls.length, 2, 'set-up: the first round woke both chats');
  t.mock.timers.tick(CHECK);
  assert.equal(r.calls.length, 2, 'both checks ran at checkAfterMs');
  t.mock.timers.tick(2 * CHECK);
  await settled();
  assert.deepEqual([...r.calls].sort(), ['chat-1', 'chat-2']);
  assert.deepEqual(w.log.lines, [noServerLine('ops', 'chat-2')]);
});

// ============================================================ no line

for (const [what, answer] of [
  ['true (a server of that chat runs)', true],
  ['null (it cannot tell)', null],
  ['undefined', undefined],
  ['an error', () => { throw new Error('cannot read servers/'); }],
]) {
  test(`serverRuns answers ${what}: no line`, T, async (t) => {
    holdTimers(t);
    const w = await world(t);
    const q = sendRecorder(true);
    const r = serverRunsRecorder(answer);
    const errors = [];
    const waker = w.start({ send: q.send, serverRuns: r.serverRuns, checkAfterMs: CHECK, onError: (e) => errors.push(e) });
    assert.equal(q.calls.length, 1, 'set-up: the first round, run at once, sent the wake');
    await settled();
    // The check runs inside this tick: an error it lets out would come out here.
    assert.doesNotThrow(() => t.mock.timers.tick(CHECK), 'the check lets no error of serverRuns out');
    assert.deepEqual(r.calls, ['chat-1'], 'set-up: the check ran');
    t.mock.timers.tick(2 * CHECK);
    await settled();
    assert.deepEqual(w.log.lines, []);
    assert.deepEqual(r.calls, ['chat-1']);
    assert.equal(q.calls.length, 1);
    await stopsNow(waker.stop());
  });
}

test('no serverRuns given: no line', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  const q = sendRecorder(true);
  const waker = w.start({ send: q.send, checkAfterMs: CHECK });
  assert.equal(q.calls.length, 1, 'set-up: the first round, run at once, sent the wake');
  await settled();
  t.mock.timers.tick(4 * CHECK);
  await settled();
  assert.deepEqual(w.log.lines, []);
  await stopsNow(waker.stop());
});

for (const [what, outcome] of [['failed (false)', false], ["uncertain ('unknown')", 'unknown'], ['thrown', () => { throw new Error('spawn failed'); }]]) {
  test(`a send that ${what}: no check and no such line`, T, async (t) => {
    holdTimers(t);
    const w = await world(t);
    const q = sendRecorder(outcome);
    const r = serverRunsRecorder(false);
    const waker = w.start({ send: q.send, serverRuns: r.serverRuns, checkAfterMs: CHECK });
    assert.equal(q.calls.length, 1, 'set-up: the first round, run at once, tried the wake');
    await settled();
    t.mock.timers.tick(4 * CHECK);
    await settled();
    assert.deepEqual(r.calls, [], 'not asked');
    assert.deepEqual(w.log.lines.filter(isNoServerLine), [], JSON.stringify(w.log.lines));
    await stopsNow(waker.stop());
  });
}

test('stop() before the timer fires: no check and no line', T, async (t) => {
  holdTimers(t);
  const w = await world(t);
  const q = sendRecorder(true);
  const r = serverRunsRecorder(false);
  const waker = w.start({ send: q.send, serverRuns: r.serverRuns, checkAfterMs: 300 });
  assert.equal(q.calls.length, 1, 'set-up: the first round, run at once, sent the wake');
  await settled(); // the send's outcome is handled
  assert.equal(w.attempts(w.made[0].id), 1, 'set-up: the attempt');
  t.mock.timers.tick(299);
  assert.deepEqual(r.calls, [], 'set-up: the timer has not fired yet');
  await stopsNow(waker.stop());
  t.mock.timers.tick(600);
  await settled();
  assert.deepEqual(r.calls, []);
  assert.deepEqual(w.log.lines, []);
});

// ============================================================ nothing else changes

// Since a review on 2026-12-28 this case is driven by mocked timers
// (node:test mock.timers): the first round runs at once and the check's timer
// fires only on tick, and each look at the rows follows an explicit event (the
// send's call, the attempt written, the line logged). No real time passes
// between them; the test's timeout is only containment.
test('the check changes no row: announced, attempts, the wake\'s record and the rest are as without it', T, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const worlds = { plain: await world(t), checked: await world(t) };
  const run = async (opts) => {
    const w = opts.check ? worlds.checked : worlds.plain;
    const q = sendRecorder(true);
    const r = serverRunsRecorder(false);
    const waker = w.start({ send: q.send, ...(opts.check ? { serverRuns: r.serverRuns, checkAfterMs: CHECK } : {}) });
    assert.equal(q.calls.length, 1, 'set-up: the first round, run at once, sent the wake');
    await settled();
    assert.equal(w.attempts(w.made[0].id), 1, 'set-up: the attempt');
    const afterSend = rows(w.store);
    t.mock.timers.tick(CHECK - 1);
    assert.deepEqual(w.log.lines, [], 'no check before checkAfterMs');
    t.mock.timers.tick(1);
    if (opts.check) assert.deepEqual(r.calls, ['chat-1'], 'the check ran at checkAfterMs');
    t.mock.timers.tick(4 * CHECK);
    await settled();
    const end = rows(w.store);
    await stopsNow(waker.stop());
    return { afterSend, end, sent: q.calls, lines: w.log.lines };
  };
  const plain = await run({ check: false });
  const checked = await run({ check: true });
  assert.deepEqual(checked.end, checked.afterSend, 'the check wrote nothing');
  assert.deepEqual(untokened(checked.end), untokened(plain.end), 'the same rows as a waker with no check, but for the random token of the wake record');
  assert.ok(checked.end.announced.length === 1 && checked.end.attempts.length === 1, `set-up: one claim and one attempt: ${JSON.stringify(checked.end)}`);
  assert.ok(checked.end.state.some((row) => row.key === 'copilot-wake-chat:chat-1'), 'the row of the wake\'s record stays');
  assert.deepEqual(checked.sent, plain.sent, 'the same one send');
  assert.deepEqual(plain.lines, []);
  assert.deepEqual(checked.lines, [noServerLine('kq', 'chat-1')]);
});
