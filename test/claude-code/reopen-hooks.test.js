// Tests of the Claude Code side of reopening a stopped chat: every hook of a chat
// with an identity records the chat's process, and a SessionStart hook on
// `resume` runs the waiter, so a reopened home chat listens again with no turn.
//
// Under test: the chat's process record (CHAT_KEY) and the SessionStart waiter
//   (hooks.json).
// Spec: openspec/specs/harness-plugins/spec.md "A stopped Claude Code home chat is
//   reopened when the Mac is idle" (scenarios "A wake-on notice after the
//   reopen", "Notice claimed before the stop"); docs/design.md "Reopening a stopped
//   Claude Code home chat when the Mac is idle", "What is built" (1) and (2).
//
// The seam: promptHook and waiter in this process, with made-up pids and an
// injected isAlive; chats get their identity through core setChat (what
// whoami stores); notices go into store.db through the real receive path
// (helpers holdStore). Two tests run the real scripts/ entry points as child
// processes, to see that a hook records its own parent's pid.
// Where a waiter in this process has to wait, or ends "at once", it is on the
// test's clock (helpers holdClock): no real time decides a result
// (2027-01-01). That it is armed is seen from its record in the store and
// from its not ending while the clock moves over some of its polls; "at once"
// is a settle with no clock advance at all.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setChat } from '../../core/chats.js';
import {
  plugin, makeHome, emptyHome, holdStore, envOf, childEnv, ON_ENV, OFF_ENVS, PLUGIN_DIR,
  promptInput, stopInput, preToolInput, promptHint, hintText,
  within, runBin, sleep, holdClock, advance, follow, endsIn, atOnce, turnsUntil,
} from './helpers.js';

const P1 = 70101; // the chat's Claude Code process
const P2 = 70102; // the same chat's process after a restart
const W1 = 72101; // waiter pids
const W2 = 72102;
const LOCAL = 'local_4d5e6f7a-0000-4000-8000-000000000066';
const T = { timeout: 30_000 };
const LONG = { pollMs: 20, lifetimeMs: 600_000 }; // no renewal within a test

const chatKey = (chat) => `claude-code/chat/${chat}`;
const waiterKey = (chat) => `claude-code/waiter/${chat}`;

// The waiter record as docs/design.md "When a home chat has stopped listening"
// documents it: { pid, until }, with until the end of the waiter's lifetime
// (ms since 1970), which counts from the waiter's own start. `before` and
// `after` are Date.now() read just before and just after the waiter started.
const DEFAULT_LIFETIME = 86_340_000;
function assertWaiterRecord(value, { pid, lifetimeMs, before, after }, what) {
  const record = JSON.parse(value);
  assert.deepEqual(Object.keys(record).sort(), ['pid', 'until'], `${what}: the record has pid and until and nothing else (${value})`);
  assert.equal(record.pid, pid, what);
  assert.ok(Number.isFinite(record.until), `${what}: until is a finite number (${value})`);
  assert.ok(
    record.until >= before + lifetimeMs && record.until <= after + lifetimeMs,
    `${what}: until is the waiter's start plus its lifetime ${lifetimeMs} ms (${record.until} not in [${before + lifetimeMs}, ${after + lifetimeMs}])`,
  );
}

function liveness(dead = []) {
  const gone = new Set(dead);
  return { isAlive: (pid) => !gone.has(pid), kill: (pid) => gone.add(pid) };
}

// A set-up home with the test's store (and the mailroom lease), and helpers
// for the state table.
function world(t) {
  const ctx = makeHome(t, { prefix: 'issue65-cc-' });
  const db = holdStore(ctx);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const state = (key) => db.store.getState(key);
  const record = (chat) => {
    const value = state(chatKey(chat));
    return value === null ? null : JSON.parse(value);
  };
  const allState = () => db.store.db.prepare('SELECT key, value FROM state ORDER BY key').all().map((r) => ({ ...r }));
  const hold = (chat, bot, name = 'home') => setChat(db.store, { chat, bot, name });
  const env = (local) => envOf(ctx.home, local === undefined ? ON_ENV : { ...ON_ENV, CLAUDE_CODE_HOST_SESSION_ID: local });
  return { ctx, db, stop, state, record, allState, hold, env };
}

const sessionStart = (session, source) => {
  const input = { session_id: session, hook_event_name: 'SessionStart', cwd: '/' };
  if (source !== undefined) input.source = source;
  return input;
};

// The waiter with pid `pid` has armed: its record is in the store.
async function armed(w, pid, what, chat = 'chat-1') {
  const recorded = () => {
    const value = w.state(waiterKey(chat));
    return value !== null && JSON.parse(value).pid === pid;
  };
  assert.ok(await turnsUntil(recorded), `${what}: its record { pid: ${pid} } is in the store`);
}

// ============================================================ the process record

test('CHAT_KEY(session_id) is "claude-code/chat/" + session_id', T, async () => {
  const P = await plugin();
  assert.equal(typeof P.CHAT_KEY, 'function', 'plugin.js exports CHAT_KEY');
  assert.equal(P.CHAT_KEY('chat-1'), 'claude-code/chat/chat-1');
  assert.equal(P.CHAT_KEY('abc-def'), 'claude-code/chat/abc-def');
});

test('promptHook in a chat with an identity records { pid: parentPid, local: CLAUDE_CODE_HOST_SESSION_ID }', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const out = await P.promptHook({ env: w.env(LOCAL), home: w.ctx.home, input: promptInput('chat-1'), parentPid: P1 });
  assert.equal(out, '', 'nothing to hint');
  assert.deepEqual(w.record('chat-1'), { pid: P1, local: LOCAL });
  assert.equal(w.state(chatKey('chat-1')), JSON.stringify({ pid: P1, local: LOCAL }), 'the value is JSON.stringify({ pid, local })');
});

test('promptHook with no CLAUDE_CODE_HOST_SESSION_ID, or an empty one, records local: null', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  w.hold('chat-2', 'qa');
  await P.promptHook({ env: w.env(), home: w.ctx.home, input: promptInput('chat-1'), parentPid: P1 });
  await P.promptHook({ env: w.env(''), home: w.ctx.home, input: promptInput('chat-2'), parentPid: P2 });
  assert.deepEqual(w.record('chat-1'), { pid: P1, local: null }, 'variable absent');
  assert.deepEqual(w.record('chat-2'), { pid: P2, local: null }, 'variable empty');
});

test('promptHook records the process also when it gives a hint', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  await w.db.put({ bot: 'kq', wake: false });
  const out = await P.promptHook({ env: w.env(LOCAL), home: w.ctx.home, input: promptInput('chat-1'), parentPid: P1 });
  assert.equal(out, promptHint('kq', 1), 'set-up: the hint is given');
  assert.deepEqual(w.record('chat-1'), { pid: P1, local: LOCAL });
});

test('each hook replaces the record: a later hook with another parent and no CLAUDE_CODE_HOST_SESSION_ID writes { pid: <new>, local: null }', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  await P.promptHook({ env: w.env(LOCAL), home: w.ctx.home, input: promptInput('chat-1'), parentPid: P1 });
  assert.deepEqual(w.record('chat-1'), { pid: P1, local: LOCAL });
  await P.promptHook({ env: w.env(), home: w.ctx.home, input: promptInput('chat-1'), parentPid: P2 });
  assert.deepEqual(w.record('chat-1'), { pid: P2, local: null });
  await P.promptHook({ env: w.env('local_other'), home: w.ctx.home, input: promptInput('chat-1'), parentPid: P1 });
  assert.deepEqual(w.record('chat-1'), { pid: P1, local: 'local_other' });
});

test('a chat with no identity gets no process record from promptHook', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-kq', 'kq'); // another chat has one
  await P.promptHook({ env: w.env(LOCAL), home: w.ctx.home, input: promptInput('chat-none'), parentPid: P1 });
  assert.equal(w.state(chatKey('chat-none')), null);
  await P.promptHook({ env: w.env(LOCAL), home: w.ctx.home, input: promptInput('chat-kq'), parentPid: P2 });
  assert.deepEqual(w.record('chat-kq'), { pid: P2, local: LOCAL }, 'the contrast: the chat with an identity is recorded');
});

test('promptHook writes no record when parentPid is not a positive integer', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  for (const parentPid of [undefined, null, 0, -5, 1.5, '70101', Number.NaN]) {
    await P.promptHook({ env: w.env(LOCAL), home: w.ctx.home, input: promptInput('chat-1'), parentPid });
    assert.equal(w.state(chatKey('chat-1')), null, `parentPid ${String(parentPid)}: no record`);
  }
});

test('promptHook writes no record when session_id is missing or empty', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const before = w.allState();
  await P.promptHook({ env: w.env(LOCAL), home: w.ctx.home, input: { hook_event_name: 'UserPromptSubmit', cwd: '/', prompt: 'hi' }, parentPid: P1 });
  await P.promptHook({ env: w.env(LOCAL), home: w.ctx.home, input: promptInput(''), parentPid: P1 });
  assert.deepEqual(w.allState(), before, 'the state table is unchanged');
});

test('with the plugin off, promptHook writes no record', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  for (const [label, variant] of OFF_ENVS) {
    const env = envOf(w.ctx.home, { ...variant, CLAUDE_CODE_HOST_SESSION_ID: LOCAL });
    assert.equal(await P.promptHook({ env, home: w.ctx.home, input: promptInput('chat-1'), parentPid: P1 }), '', label);
    assert.equal(w.state(chatKey('chat-1')), null, `${label}: no record`);
  }
});

test('with setup missing, promptHook writes nothing and makes no folder', T, async (t) => {
  const P = await plugin();
  const ctx = emptyHome(t, 'issue65-cc-');
  const env = envOf(ctx.home, { ...ON_ENV, CLAUDE_CODE_HOST_SESSION_ID: LOCAL });
  assert.equal(await P.promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1 }), '');
  assert.equal(fs.existsSync(path.join(ctx.home, '.heyfleet')), false, 'no ~/.heyfleet made');
});

test('chatHook and guardHook write no process record', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const env = w.env(LOCAL);
  await P.chatHook({ env, home: w.ctx.home, input: preToolInput('chat-1', 'inbox'), parentPid: P1 });
  await P.guardHook({ env, home: w.ctx.home, input: { ...preToolInput('chat-1', 'Read', { file_path: '/tmp/x' }) }, parentPid: P1 });
  assert.equal(w.state(chatKey('chat-1')), null);
});

test('the Stop waiter records the process when it starts, with local, while it waits', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const live = liveness();
  holdClock(t);
  const before = Date.now();
  const running = follow(P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }));
  const after = Date.now();
  await armed(w, W1, 'the Stop waiter arms');
  await advance(t, 10 * LONG.pollMs, LONG.pollMs);
  assert.equal(running.settled, false, 'armed');
  assert.deepEqual(w.record('chat-1'), { pid: P1, local: LOCAL });
  assertWaiterRecord(w.state(waiterKey('chat-1')), { pid: W1, lifetimeMs: LONG.lifetimeMs, before, after }, 'its own waiter record as today');
  w.stop.abort();
  assert.ok(await turnsUntil(() => running.settled), 'the waiter ends on abort, with no timer');
  assert.deepEqual(running, { settled: true, value: { code: 0, stderr: '' } });
});

test('a Stop waiter that does not arm, because a live waiter is recorded, still records the process', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  w.db.store.setState(waiterKey('chat-1'), JSON.stringify({ pid: W1 }));
  const live = liveness();
  const value = await within(
    P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: stopInput('chat-1'), parentPid: P2, selfPid: W2, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }),
    3000,
    'the second waiter to end at once',
  );
  assert.deepEqual(value, { code: 0, stderr: '' });
  assert.deepEqual(JSON.parse(w.state(waiterKey('chat-1'))), { pid: W1 }, 'the live waiter keeps its record');
  assert.deepEqual(w.record('chat-1'), { pid: P2, local: LOCAL });
});

test('a waiter in a chat with no identity writes no process record', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  const live = liveness();
  for (const input of [stopInput('chat-none'), sessionStart('chat-none', 'resume')]) {
    const value = await within(
      P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input, parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }),
      3000,
      `the ${input.hook_event_name} waiter to end`,
    );
    assert.deepEqual(value, { code: 0, stderr: '' });
    assert.equal(w.state(chatKey('chat-none')), null, input.hook_event_name);
    assert.equal(w.state(waiterKey('chat-none')), null, input.hook_event_name);
  }
});

test('with the plugin off, a waiter writes no process record', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const live = liveness();
  for (const [label, variant] of OFF_ENVS) {
    const env = envOf(w.ctx.home, { ...variant, CLAUDE_CODE_HOST_SESSION_ID: LOCAL });
    for (const input of [stopInput('chat-1'), sessionStart('chat-1', 'resume')]) {
      const value = await within(
        P.waiter({ env, home: w.ctx.home, input, parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }),
        3000,
        `${label}: the waiter to end`,
      );
      assert.deepEqual(value, { code: 0, stderr: '' }, label);
    }
    assert.equal(w.state(chatKey('chat-1')), null, `${label}: no record`);
  }
});

// The real hook entry points, run as Claude Code runs them: the hook's parent
// is this test process, so the record's pid is process.pid.
test('scripts/prompt.js records this process (its parent) and CLAUDE_CODE_HOST_SESSION_ID from its environment', T, async (t) => {
  const w = world(t);
  w.hold('chat-1', 'kq');
  const run = runBin(t, 'prompt', { env: childEnv(w.ctx.home, { ...ON_ENV, CLAUDE_CODE_HOST_SESSION_ID: LOCAL }), input: promptInput('chat-1') });
  const done = await within(run.done, 15_000, 'scripts/prompt.js to exit');
  assert.equal(done.code, 0, `exit 0 (stderr: ${done.stderr})`);
  assert.deepEqual(w.record('chat-1'), { pid: process.pid, local: LOCAL });
});

// The child is a real process, whose clock the test cannot hold: the test
// looks every 20 ms until the child has done something that settles the
// test (written its waiter record or the chat's process record, or exited),
// and the test's assertions then judge what it did. So a child that exits at
// once, or records the process and never arms, fails on an assertion at once.
// The 15 s limit only stops a hang; a pass never depends on it (2027-01-01: no
// event of the child tells that it armed, so a condition wait stays here).
// Seeing one record ends the wait, so the test expects the child to write both
// in one transaction, as it did on 2027-01-01; a child that wrote them apart
// could fail here on an assertion.
async function untilArmedOrOut(w, run, what) {
  let stop = false;
  const out = () => run.proc.exitCode !== null || run.proc.signalCode !== null;
  const settled = () => out() || w.state(waiterKey('chat-1')) !== null || w.state(chatKey('chat-1')) !== null;
  const look = async () => {
    while (!stop && !settled()) await sleep(20);
  };
  try {
    await within(look(), 15_000, what);
  } finally {
    stop = true;
  }
  assert.equal(run.proc.exitCode, null, `${what}: the waiter is still running, not exited with code ${run.proc.exitCode} (stderr: ${run.stderr})`);
  assert.equal(run.proc.signalCode, null, `${what}: the waiter is still running, not stopped by ${run.proc.signalCode} (stderr: ${run.stderr})`);
}

test('scripts/waiter.js on SessionStart resume records this process and arms; on SIGTERM it exits 0', T, async (t) => {
  const w = world(t);
  w.hold('chat-1', 'kq');
  const before = Date.now();
  const run = runBin(t, 'waiter', { env: childEnv(w.ctx.home, { ...ON_ENV, CLAUDE_CODE_HOST_SESSION_ID: LOCAL }), input: sessionStart('chat-1', 'resume') });
  await untilArmedOrOut(w, run, 'the SessionStart waiter to arm');
  const after = Date.now(); // the child started at some point before its record appeared
  assert.deepEqual(w.record('chat-1'), { pid: process.pid, local: LOCAL });
  assert.notEqual(w.state(waiterKey('chat-1')), null, 'the waiter armed: its record is in the store');
  assertWaiterRecord(w.state(waiterKey('chat-1')), { pid: run.proc.pid, lifetimeMs: DEFAULT_LIFETIME, before, after }, 'the waiter records its own pid');
  run.proc.kill('SIGTERM');
  const done = await within(run.done, 10_000, 'scripts/waiter.js to exit');
  assert.equal(done.code, 0, `exit 0 (stderr: ${done.stderr})`);
});

test('scripts/waiter.js on SessionStart startup exits 0 at once and writes nothing', T, async (t) => {
  const w = world(t);
  w.hold('chat-1', 'kq');
  await w.db.put({ bot: 'kq', wake: true });
  const before = w.allState();
  const announcedBefore = w.db.announced();
  const run = runBin(t, 'waiter', { env: childEnv(w.ctx.home, { ...ON_ENV, CLAUDE_CODE_HOST_SESSION_ID: LOCAL }), input: sessionStart('chat-1', 'startup') });
  const done = await within(run.done, 10_000, 'scripts/waiter.js to exit');
  assert.equal(done.code, 0, `exit 0 (stderr: ${done.stderr})`);
  assert.equal(done.stderr, '', 'no hint');
  assert.deepEqual(w.allState(), before, 'the state table is unchanged');
  assert.deepEqual(w.db.announced(), announcedBefore, 'nothing claimed');
});

// ============================================================ the SessionStart waiter

for (const source of ['startup', 'clear', 'compact', undefined]) {
  test(`SessionStart with source ${source ?? '(missing)'}: { code: 0, stderr: "" } at once, nothing written, nothing armed or claimed, also with a notice waiting`, T, async (t) => {
    const w = world(t);
    const P = await plugin();
    w.hold('chat-1', 'kq');
    await w.db.put({ bot: 'kq', wake: true });
    const before = w.allState();
    const announcedBefore = w.db.announced();
    const live = liveness();
    holdClock(t);
    const value = await atOnce(
      P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: sessionStart('chat-1', source), parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }),
      'the waiter',
    );
    assert.deepEqual(value, { code: 0, stderr: '' });
    assert.deepEqual(w.allState(), before, 'no process record, no waiter record');
    assert.deepEqual(w.db.announced(), announcedBefore, 'nothing claimed');
  });
}

test('SessionStart resume arms a waiter (its record { pid: selfPid }) that wakes the chat with the hint for a notice stored later', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const live = liveness();
  holdClock(t);
  const before = Date.now();
  const running = follow(P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: sessionStart('chat-1', 'resume'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }));
  const after = Date.now();
  await armed(w, W1, 'the SessionStart waiter arms');
  await advance(t, 15 * LONG.pollMs, LONG.pollMs);
  assert.equal(running.settled, false, 'armed and waiting: no turn with nothing to announce');
  assertWaiterRecord(w.state(waiterKey('chat-1')), { pid: W1, lifetimeMs: LONG.lifetimeMs, before, after }, 'its record');
  assert.deepEqual(w.record('chat-1'), { pid: P1, local: LOCAL });
  const id = await w.db.put({ bot: 'kq', wake: true });
  await advance(t, LONG.pollMs);
  assert.deepEqual(running, { settled: true, value: { code: 2, stderr: `${hintText('kq', 1)}\n` } }, 'its next poll wakes it');
  assert.deepEqual(w.db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed for this chat');
  assert.equal(w.db.stateOf(id), 'unread');
});

// Spec "A wake-on notice after the reopen".
for (const [what, wake] of [['a notice', true], ['a notice for information', false]]) test(`SessionStart resume with ${what} already waiting, not yet announced in the chat, wakes it with the hint and claims it`, T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const id = await w.db.put({ bot: 'kq', wake });
  const live = liveness();
  const value = await within(
    P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: sessionStart('chat-1', 'resume'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }),
    5000,
    'the waiter to wake',
  );
  assert.deepEqual(value, { code: 2, stderr: `${hintText('kq', 1)}\n` });
  assert.deepEqual(w.db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

// Spec "Notice claimed before the stop".
test('a notice a Stop waiter claimed before the stop gives the reopened chat\'s SessionStart waiter no hint, and stays unread', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const live = liveness();
  holdClock(t);
  const first = follow(P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }));
  await armed(w, W1, 'set-up: the Stop waiter arms');
  await advance(t, 10 * LONG.pollMs, LONG.pollMs);
  assert.equal(first.settled, false, 'set-up: the Stop waiter is armed');
  const id = await w.db.put({ bot: 'kq', wake: true });
  await advance(t, LONG.pollMs);
  assert.deepEqual(first, { settled: true, value: { code: 2, stderr: `${hintText('kq', 1)}\n` } }, 'set-up: claimed by the Stop waiter');
  live.kill(P1); // the app stops the session before the turn runs

  const reopened = follow(P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: sessionStart('chat-1', 'resume'), parentPid: P2, selfPid: W2, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }));
  await armed(w, W2, 'the reopened chat\'s waiter arms');
  await advance(t, 25 * LONG.pollMs, LONG.pollMs);
  assert.equal(reopened.settled, false, 'the reopened chat\'s waiter arms and gives no hint');
  assert.deepEqual(w.record('chat-1'), { pid: P2, local: LOCAL }, 'the new process is recorded');
  w.stop.abort();
  assert.ok(await turnsUntil(() => reopened.settled), 'the waiter ends on abort, with no timer');
  assert.deepEqual(reopened, { settled: true, value: { code: 0, stderr: '' } });
  assert.deepEqual(w.db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed once, as before');
  assert.equal(w.db.stateOf(id), 'unread', 'it stays unread for the inbox');
});

test('at most one waiter per chat: a SessionStart resume waiter does not arm while a Stop waiter lives, and keeps its record', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const live = liveness();
  holdClock(t);
  const before = Date.now();
  const stopWaiter = follow(P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }));
  const after = Date.now();
  await armed(w, W1, 'set-up: the Stop waiter arms');
  await advance(t, 10 * LONG.pollMs, LONG.pollMs);
  assert.equal(stopWaiter.settled, false, 'set-up: the Stop waiter is armed');
  const value = await atOnce(
    P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: sessionStart('chat-1', 'resume'), parentPid: P1, selfPid: W2, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }),
    'the SessionStart waiter ends',
  );
  assert.deepEqual(value, { code: 0, stderr: '' });
  assertWaiterRecord(w.state(waiterKey('chat-1')), { pid: W1, lifetimeMs: LONG.lifetimeMs, before, after }, 'the Stop waiter keeps its record');

  // The live one still wakes the chat, once.
  const id = await w.db.put({ bot: 'kq', wake: true });
  await advance(t, LONG.pollMs);
  assert.deepEqual(stopWaiter, { settled: true, value: { code: 2, stderr: `${hintText('kq', 1)}\n` } }, 'the Stop waiter wakes at its next poll');
  assert.deepEqual(w.db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

test('at most one waiter per chat: a Stop waiter does not arm while a SessionStart resume waiter lives', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const live = liveness();
  holdClock(t);
  const before = Date.now();
  const resumed = follow(P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: sessionStart('chat-1', 'resume'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }));
  const after = Date.now();
  await armed(w, W1, 'set-up: the SessionStart waiter arms');
  await advance(t, 10 * LONG.pollMs, LONG.pollMs);
  assert.equal(resumed.settled, false, 'set-up: the SessionStart waiter is armed');
  const value = await atOnce(
    P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }),
    'the Stop waiter ends',
  );
  assert.deepEqual(value, { code: 0, stderr: '' });
  assertWaiterRecord(w.state(waiterKey('chat-1')), { pid: W1, lifetimeMs: LONG.lifetimeMs, before, after }, 'the SessionStart waiter keeps its record');
});

test('SessionStart resume arms when the recorded waiter is dead (the waiter of the stopped session)', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  w.db.store.setState(waiterKey('chat-1'), JSON.stringify({ pid: W1 }));
  const live = liveness([W1, P1]);
  holdClock(t);
  const before = Date.now();
  const running = follow(P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: sessionStart('chat-1', 'resume'), parentPid: P2, selfPid: W2, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }));
  const after = Date.now();
  await armed(w, W2, 'the SessionStart waiter arms');
  await advance(t, 15 * LONG.pollMs, LONG.pollMs);
  assert.equal(running.settled, false, 'armed');
  assertWaiterRecord(w.state(waiterKey('chat-1')), { pid: W2, lifetimeMs: LONG.lifetimeMs, before, after }, 'its record');
  w.stop.abort();
  assert.ok(await turnsUntil(() => running.settled), 'the waiter ends on abort, with no timer');
  assert.deepEqual(running, { settled: true, value: { code: 0, stderr: '' } });
});

test('a SessionStart resume waiter ends with { code: 0, stderr: "" } when the chat\'s process is gone, and clears its record', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const live = liveness();
  holdClock(t);
  const running = follow(P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: sessionStart('chat-1', 'resume'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, ...LONG }));
  await armed(w, W1, 'the SessionStart waiter arms');
  await advance(t, 10 * LONG.pollMs, LONG.pollMs);
  assert.equal(running.settled, false, 'armed');
  live.kill(P1);
  await advance(t, LONG.pollMs);
  assert.deepEqual(running, { settled: true, value: { code: 0, stderr: '' } }, 'its next poll ends it');
  assert.equal(w.state(waiterKey('chat-1')), null, 'its waiter record is cleared');
});

test('a SessionStart resume waiter of a home chat gives the daily renewal at its lifetime end, as a Stop waiter does', T, async (t) => {
  const w = world(t);
  const P = await plugin();
  w.hold('chat-1', 'kq');
  const live = liveness();
  holdClock(t);
  const running = follow(P.waiter({ env: w.env(LOCAL), home: w.ctx.home, input: sessionStart('chat-1', 'resume'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, signal: w.stop.signal, pollMs: 20, lifetimeMs: 400 }));
  // It still waits 1 ms before its lifetime ends, and ends with the last ms.
  const value = await endsIn(t, running, 400, 20);
  assert.equal(typeof P.RENEW_LINE, 'string');
  assert.deepEqual(value, { code: 2, stderr: `${P.RENEW_LINE}\n` });
});

// ============================================================ hooks.json

test('hooks.json has one SessionStart group, matcher "resume", running scripts/waiter.js async with asyncRewake and timeout 86400; Stop is unchanged', T, () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.ok(Array.isArray(hooks.SessionStart), 'a SessionStart entry');
  assert.equal(hooks.SessionStart.length, 1, 'one group');
  const group = hooks.SessionStart[0];
  assert.equal(group.matcher, 'resume');
  assert.equal(group.hooks.length, 1, 'one hook');
  const hook = group.hooks[0];
  assert.equal(hook.type, 'command');
  assert.equal(hook.command, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/waiter.js"');
  assert.equal(hook.async, true);
  assert.equal(hook.asyncRewake, true);
  assert.equal(hook.timeout, 86400);

  assert.equal(hooks.Stop.length, 1);
  assert.equal(hooks.Stop[0].matcher, undefined, 'Stop has no matcher, as before');
  assert.deepEqual(hooks.Stop[0].hooks, [
    { type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/waiter.js"', async: true, asyncRewake: true, timeout: 86400 },
  ]);
});
