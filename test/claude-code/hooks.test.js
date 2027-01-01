// Tests of the Claude Code plugin's hint and wake
// (plugins/claude-code/lib/plugin.js: runToolServer, chatIdentity, promptHook,
// waiter), in this process.
// Spec: docs/design.md, the Claude Code row of the wake table and the normative
//   rules under it; openspec/specs/message-delivery/spec.md "Every notice wakes its
//   chat" and "A chat is told by a fixed hint, as the wake table says" (scenarios
//   "Claude Code, idle", "Claude Code, no waiter", "Claude Code, one hint per
//   notice", "Claude Code, session stops after the claim", "Two chats of one
//   name").
// A notice for information (sent with fyi, stored with wake: false) wakes like
// any other (2026-12-22: the user wants every notice to wake its receiver).
//
// A chat is its session (input.session_id). A chat has an identity only after whoami with a bot,
// called through the PreToolUse hook chatHook, whose ticket tells the tool
// server which chat calls (helpers whoamiAs, textAs). The waiter gets
// the parent pid (it ends when the chat's process is gone). Pids are made up
// and isAlive is injected. Notices are stored through core receiveBatch under
// a lease the test holds (helpers.js). Identity and routing tests proper are
// in chat-identity.test.js.
// Where a waiter has to wait (for a poll, a notice or its lifetime end), it is
// on the test's clock (helpers holdClock), with the tool server ended first so
// that only the waiters' timers are on it: no real time decides a result
// (2027-01-01). That it is armed is seen from its record in the store
// (docs/design.md "When a home chat has stopped listening") and from its not
// ending while the clock moves over some of its polls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNotSetUpResult } from '../core/helpers/not-set-up.js';
import { readClaudeWaiter } from '../../core/chats.js';
import {
  plugin, makeHome, emptyHome, holdStore, startServer, envOf, ON_ENV,
  promptInput, stopInput, promptHint, hintText, assertNoBody, whoamiAs, textAs, textOf, identityOf,
  within, snapshot, MINUTE, HOUR, holdClock, advance, follow, endsIn, atOnce, turnsUntil,
} from './helpers.js';

const P1 = 70001; // chat 1's Claude Code process
const P2 = 70002; // chat 2's
const W1 = 72001; // waiter pids
const W2 = 72002;
const W3 = 72003;
const FAST = { pollMs: 20 };
const T = { timeout: 20_000 };

// isAlive with a set of dead pids that a test can change.
function liveness() {
  const dead = new Set();
  return { isAlive: (pid) => !dead.has(pid), kill: (pid) => dead.add(pid), dead };
}

// A set-up home, the test's store, a tool server (for inbox calls), and chat
// 'chat-1' holding `bot`/home, set with whoami through the hook.
async function chatWithIdentity(t, { bot = 'kq' } = {}) {
  const ctx = makeHome(t);
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  await whoamiAs(ctx, srv, 'chat-1', bot);
  return { ctx, db, srv, env: envOf(ctx.home, ON_ENV) };
}

// A waiter of `chat` with pid `pid` has armed: its record is in the store.
async function armed(db, chat, pid, what) {
  assert.ok(await turnsUntil(() => readClaudeWaiter(db.store, chat)?.pid === pid), `${what}: its record { pid: ${pid} } is in the store`);
}

// ============================================================ one hint per notice

// Spec "Claude Code, one hint per notice".
test('a wake followed by its own prompt and another prompt without reading gives one hint in all', T, async (t) => {
  const { promptHook, waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const live = liveness();
  const id = await db.put({ wake: true });
  const outputs = [];

  const woke = await within(
    waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, ...FAST }),
    5000,
    'the waiter to resolve',
  );
  outputs.push(woke.stderr);
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kq', 1)}\n` });
  assert.deepEqual(db.announced('chat-1'), [{ message_id: id, chat_id: 'chat-1' }], 'the waiter claimed it for chat-1');

  // The wake turn fires UserPromptSubmit too.
  const own = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: live.isAlive });
  outputs.push(own);
  assert.equal(own, '', 'the wake turn\'s own prompt gives no second hint');

  const another = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: live.isAlive });
  outputs.push(another);
  assert.equal(another, '', 'another prompt without reading gives no hint');

  assert.equal(db.stateOf(id), 'unread', 'hinted is not read');
  assertNoBody(outputs.join('\n'), db.bodies());
});

// Spec "A notice for information wakes too" and "A notice from before the
// update": what an older version stored as quiet has the same column.
for (const [what, count] of [['one notice', 1], ['two notices', 2]]) {
  test(`${what} for information and no other: the waiter gives the hint with the count of all and claims them, and no later prompt hints again`, T, async (t) => {
    const { promptHook, waiter } = await plugin();
    const { ctx, db, env } = await chatWithIdentity(t);
    const ids = [];
    for (let i = 0; i < count; i++) ids.push(await db.put({ wake: false }));

    const woke = await within(
      waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST, lifetimeMs: 3000 }),
      5000,
      'the waiter to resolve',
    );
    assert.deepEqual(woke, { code: 2, stderr: `${hintText('kq', count)}\n` });
    assert.deepEqual(db.announced('chat-1').map((r) => r.message_id).sort(), [...ids].sort(), 'claimed for chat-1');

    const prompt = () => promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true });
    assert.equal(await prompt(), '', 'the wake turn\'s own prompt gives no second hint');
    assert.equal(await prompt(), '', 'nor does a later one');
    for (const id of ids) assert.equal(db.stateOf(id), 'unread', 'hinted is not read');
    assertNoBody(woke.stderr, db.bodies());
  });
}

test('a notice for information that a prompt has hinted already does not wake the chat: the waiter only renews at its lifetime end', T, async (t) => {
  const { promptHook, waiter, RENEW_LINE } = await plugin();
  const { ctx, db, srv, env } = await chatWithIdentity(t);
  const id = await db.put({ wake: false });
  const first = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true });
  assert.equal(first, promptHint('kq', 1), 'the prompt came before any waiter: it hints');

  await srv.end();
  holdClock(t);
  const running = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, pollMs: 20, lifetimeMs: 300 }));
  // It waited out its lifetime: it still waits 1 ms before the end of it, and
  // ends with the last ms.
  const value = await endsIn(t, running, 300, 20);
  assert.deepEqual(value, { code: 2, stderr: `${RENEW_LINE}\n` }, 'the renewal line, not a second hint');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed once');
  assert.equal(db.stateOf(id), 'unread');
});

// Spec "Claude Code, session stops after the claim".
test('a notice the waiter claimed just before the session stops gets no hint, stays unread and shows at the next inbox call', T, async (t) => {
  const { promptHook, waiter } = await plugin();
  const { ctx, db, srv, env } = await chatWithIdentity(t);
  const live = liveness();
  const body = 'BODY-claimed-then-stopped see PR #7';
  const id = await db.put({ wake: true, body });

  const woke = await within(
    waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, ...FAST }),
    5000,
    'the waiter to resolve',
  );
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kq', 1)}\n` });

  // The session stops before the wake turn: the chat's process and its tool
  // server end.
  live.kill(P1);
  await srv.end();

  // The chat comes back (same session id) in a new process with a new tool
  // server; its identity is the session's, so it needs no second whoami.
  const again = await startServer(ctx);
  const hint = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P2, isAlive: live.isAlive });
  assert.equal(hint, '', 'no hint in that chat');
  assert.equal(db.stateOf(id), 'unread', 'it stays unread');

  const text = await textAs(ctx, again, 'chat-1', 'inbox');
  assert.ok(text.includes(body), 'the next inbox call shows it');
  assert.equal(db.stateOf(id), 'read');
  assertNoBody(woke.stderr + hint, [body]);
});

// Spec "Claude Code, no waiter" (hinted at the
// first prompt at which the notice is stored locally).
test('a notice still in Google at a prompt is hinted at a later prompt once the mailroom has stored it', T, async (t) => {
  const { promptHook } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const live = liveness();

  const before = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: live.isAlive });
  assert.equal(before, '', 'nothing stored yet: no hint');

  await db.put({ wake: true }); // the mailroom stores it now
  const after = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: live.isAlive });
  assert.equal(after, promptHint('kq', 1));
  assertNoBody(after, db.bodies());
});

// ============================================================ promptHook

test('promptHook: N counts every current unread notice of the bot; a later prompt hints only when it claims something new', T, async (t) => {
  const { promptHook } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const call = () => promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true });
  await db.put({ wake: false });
  await db.put({ wake: true });
  await db.put({ bot: 'reviewer', wake: true }); // another bot's notice
  assert.equal(await call(), promptHint('kq', 2));
  assert.equal(await call(), '');
  await db.put({ wake: false });
  assert.equal(await call(), promptHint('kq', 3), 'one new claim; N is all three unread');
  assert.equal(await call(), '');
});

test('promptHook: a read notice and an expired notice give no hint', T, async (t) => {
  const { promptHook } = await plugin();
  const { ctx, db, srv, env } = await chatWithIdentity(t);
  const call = () => promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true });
  const now = Date.now();
  await db.put({ created: now - 2 * HOUR, expires: now - HOUR, now: now - 90 * MINUTE }); // stored while current, expired now
  const read = await db.put({});
  await textAs(ctx, srv, 'chat-1', 'inbox');
  assert.equal(db.stateOf(read), 'read');
  assert.equal(await call(), '');
  assert.deepEqual(db.announced(), []);
});

test('promptHook gives "" with no session_id, and when the home is not set up (creating nothing)', T, async (t) => {
  const { promptHook } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  await db.put({});
  const noSession = { hook_event_name: 'UserPromptSubmit', cwd: '/', prompt: 'hi' };
  assert.equal(await promptHook({ env, home: ctx.home, input: noSession, parentPid: P1, isAlive: () => true }), '');
  assert.deepEqual(db.announced(), []);

  const bare = emptyHome(t);
  assert.equal(await promptHook({ env: envOf(bare.home, ON_ENV), home: bare.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true }), '');
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created under a home that is not set up');
});

// ============================================================ waiter

// Several notices that wait for one chat come with one wake.
test('waiter: a notice for information and another one end it once with code 2; N counts both, and both are claimed', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const info = await db.put({ wake: false });
  const other = await db.put({ wake: true });
  await db.put({ bot: 'reviewer', wake: false }); // another bot's notice
  const woke = await within(
    waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST }),
    5000,
    'the waiter to resolve',
  );
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kq', 2)}\n` });
  assert.deepEqual(
    db.announced(),
    [{ message_id: info, chat_id: 'chat-1' }, { message_id: other, chat_id: 'chat-1' }].sort((x, y) => (x.message_id < y.message_id ? -1 : 1)),
    'both of kq\'s notices are claimed for chat-1, and only those',
  );
  assert.equal(db.stateOf(info), 'unread');
  assert.equal(db.stateOf(other), 'unread');
  assertNoBody(woke.stderr, db.bodies());
});

// Spec "Claude Code, one hint per notice".
test('a wake for a notice for information and another one, then its own prompt and a later prompt, gives one hint for both in all', T, async (t) => {
  const { promptHook, waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const info = await db.put({ wake: false });
  const other = await db.put({ wake: true });
  const woke = await within(
    waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST }),
    5000,
    'the waiter to resolve',
  );
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kq', 2)}\n` });

  const own = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true });
  assert.equal(own, '', 'the wake turn\'s own prompt gives no second hint');
  const later = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true });
  assert.equal(later, '', 'a later prompt gives no hint either');

  assert.equal(db.stateOf(info), 'unread');
  assert.equal(db.stateOf(other), 'unread');
  assertNoBody(woke.stderr + own + later, db.bodies());
});

for (const [what, wake] of [['a notice', true], ['a notice for information', false]]) {
  test(`waiter: ${what} stored while it waits ends it with code 2`, T, async (t) => {
    const { waiter } = await plugin();
    const { ctx, db, srv, env } = await chatWithIdentity(t);
    await srv.end();
    holdClock(t);
    const running = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST, lifetimeMs: 3000 }));
    await armed(db, 'chat-1', W1, 'the waiter arms');
    await advance(t, 10 * FAST.pollMs, FAST.pollMs);
    assert.equal(running.settled, false, 'it waits while nothing is stored (ten of its polls)');
    await db.put({ wake });
    await advance(t, FAST.pollMs);
    assert.deepEqual(running, { settled: true, value: { code: 2, stderr: `${hintText('kq', 1)}\n` } }, 'its next poll ends it with code 2');
  });
}

test('waiter: one waiter per chat, no pile-up: a second Stop while the first waiter lives resolves 0 at once and claims nothing', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, srv, env } = await chatWithIdentity(t);
  await srv.end();
  holdClock(t);
  const first = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST }));
  await armed(db, 'chat-1', W1, 'the first waiter arms');
  await advance(t, 10 * FAST.pollMs, FAST.pollMs);
  assert.equal(first.settled, false, 'the first waiter is armed');

  // Its own pollMs is 60000: with no clock advance it settles only if it does
  // not wait at all.
  const second = await atOnce(
    waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: () => true, pollMs: 60_000 }),
    'the second waiter',
  );
  assert.equal(second.code, 0);
  assert.equal(second.stderr ?? '', '');

  const id = await db.put({ wake: true });
  await advance(t, FAST.pollMs);
  assert.deepEqual(first, { settled: true, value: { code: 2, stderr: `${hintText('kq', 1)}\n` } }, 'the first one still wakes, at its next poll');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

test('waiter: a recorded waiter that is no longer alive does not block a new one', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, srv, env } = await chatWithIdentity(t);
  await srv.end();
  holdClock(t);
  const live = liveness();
  const c1 = new AbortController();
  const first = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, ...FAST, signal: c1.signal }));
  await armed(db, 'chat-1', W1, 'the first waiter arms');
  await advance(t, 10 * FAST.pollMs, FAST.pollMs);
  assert.equal(first.settled, false, 'the first waiter is armed');
  live.kill(W1); // its process is gone (it still runs here, but isAlive says dead)

  const second = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: live.isAlive, ...FAST }));
  await armed(db, 'chat-1', W2, 'the second waiter arms');
  await advance(t, 15 * FAST.pollMs, FAST.pollMs);
  assert.equal(second.settled, false, 'the second waiter arms');
  c1.abort();
  assert.ok(await turnsUntil(() => first.settled), 'the first waiter ends on abort, with no timer');
  await db.put({ wake: true });
  await advance(t, FAST.pollMs);
  assert.deepEqual(second, { settled: true, value: { code: 2, stderr: `${hintText('kq', 1)}\n` } });
});

// chat-1 holds kq/home, so a lifetime end gives the
// renewal line.
test('waiter: whenever it resolves it clears its own record, so the next Stop arms a new one', T, async (t) => {
  const { waiter, RENEW_LINE } = await plugin();
  const { ctx, db, srv, env } = await chatWithIdentity(t);
  await srv.end();
  holdClock(t);
  // W1 counts as alive throughout, so only a cleared record lets W2 and W3 arm.
  const first = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, pollMs: 20, lifetimeMs: 100 }));
  assert.deepEqual(await endsIn(t, first, 100, 20), { code: 2, stderr: `${RENEW_LINE}\n` }, 'the first waiter ends at its lifetime');

  const c2 = new AbortController();
  const second = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: () => true, ...FAST, signal: c2.signal }));
  await armed(db, 'chat-1', W2, 'after a lifetime end, a new waiter arms');
  await advance(t, 15 * FAST.pollMs, FAST.pollMs);
  assert.equal(second.settled, false, 'after a lifetime end, a new waiter arms');
  c2.abort();
  assert.ok(await turnsUntil(() => second.settled), 'abort ends it, with no timer');
  assert.deepEqual(second, { settled: true, value: { code: 0, stderr: '' } }, 'abort');

  const third = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W3, isAlive: () => true, ...FAST }));
  await armed(db, 'chat-1', W3, 'after an abort, a new waiter arms');
  await advance(t, 15 * FAST.pollMs, FAST.pollMs);
  assert.equal(third.settled, false, 'after an abort, a new waiter arms');
  await db.put({ wake: true });
  await advance(t, FAST.pollMs);
  assert.equal(third.settled, true, 'the third waiter ends at its next poll');
  assert.equal(third.value?.code, 2, `the third waiter: ${JSON.stringify(third)}`);

  const fourth = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST, lifetimeMs: 3000 }));
  await armed(db, 'chat-1', W1, 'after a wake, a new waiter arms');
  // It still waits 1 ms before its lifetime ends, and ends with the last ms.
  assert.deepEqual(await endsIn(t, fourth, 3000, FAST.pollMs), { code: 2, stderr: `${RENEW_LINE}\n` }, 'and the claimed notice does not wake it again (only the renewal at its lifetime end)');
});

test('waiter: it resolves 0 without claiming when the chat\'s process is gone', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, srv, env } = await chatWithIdentity(t);
  await srv.end();
  holdClock(t);
  const live = liveness();
  // It looks once a second: the process is gone and the notice there before it
  // looks again.
  const running = follow(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, pollMs: 1000 }));
  await armed(db, 'chat-1', W1, 'the waiter arms');
  await advance(t, 200);
  assert.equal(running.settled, false);
  live.kill(P1);
  await db.put({});
  assert.deepEqual(await endsIn(t, running, 800), { code: 0, stderr: '' }, 'its next look, a second after it armed, ends it');
  assert.deepEqual(db.announced(), []);
});

// An identity is set once; a pair that moves ends the old chat's waiter (tested
// in chat-identity.test.js).
test('waiter: resolves { code: 0, stderr: "" } at once with no session_id, or when the home is not set up', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, srv, env } = await chatWithIdentity(t);
  await db.put({ wake: true });
  await srv.end();
  holdClock(t);
  // Its own pollMs is 60000: with no clock advance it settles only if it does
  // not wait at all.
  const noSession = await atOnce(
    waiter({ env, home: ctx.home, input: { hook_event_name: 'Stop', cwd: '/' }, parentPid: P1, selfPid: W1, isAlive: () => true, pollMs: 60_000 }),
    'the waiter with no session_id',
  );
  assert.deepEqual(noSession, { code: 0, stderr: '' });
  assert.deepEqual(db.announced(), []);

  const bare = emptyHome(t);
  const notSetUp = await atOnce(
    waiter({ env: envOf(bare.home, ON_ENV), home: bare.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: () => true, pollMs: 60_000 }),
    'the waiter on a home that is not set up',
  );
  assert.deepEqual(notSetUp, { code: 0, stderr: '' });
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created under a home that is not set up');
});

// ============================================================ tool server

test('runToolServer when on gives the five core tools and resolves closed when input ends', T, async (t) => {
  const ctx = makeHome(t);
  holdStore(ctx);
  const srv = await startServer(ctx);
  assert.equal(srv.result.on, true);
  const tools = (await srv.client.request('tools/list')).result.tools;
  // The five tools, the three tools of the choice (on in Claude Code since its
  // live check saw the mod draw it, 2026-12-26) and the panel's two page-only
  // tools for the plugin's mod (step 9, 2026-12-25).
  assert.deepEqual(tools.map((x) => x.name).sort(), ['choice_press', 'choice_state', 'friends', 'inbox', 'log', 'panel_change', 'panel_state', 'send', 'show_choice', 'whoami']);
  await srv.end();
  assert.deepEqual(srv.client.checkOnlyJsonLines(), []);
});

// Only whoami through the hook (its ticket) sets an identity; a
// whoami straight to the tool server, with no ticket, sets none.
test('runToolServer: a whoami that names a bot without the hook\'s ticket sets no identity: no hint, no waiter', T, async (t) => {
  const { waiter, promptHook } = await plugin();
  const ctx = makeHome(t);
  const db = holdStore(ctx);
  const env = envOf(ctx.home, ON_ENV);
  const srv = await startServer(ctx);
  const text = textOf(await srv.client.call('whoami', { bot: 'kq' }));
  assert.match(text, /no identity/i, text);
  await db.put({ wake: true });
  assert.equal(await identityOf(ctx, 'chat-1'), null);
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true }), '');
  await srv.end();
  holdClock(t);
  // Its own pollMs is 60000: with no clock advance it settles only if it does
  // not wait at all.
  const value = await atOnce(
    waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, pollMs: 60_000 }),
    'the waiter',
  );
  assert.deepEqual(value, { code: 0, stderr: '' }, 'a chat with no identity gets no waiter');
  assert.deepEqual(db.announced(), []);
});

test('runToolServer when on but not set up: five tools, each call says to run setup, nothing is created', T, async (t) => {
  const { chatIdentity } = await plugin();
  const bare = emptyHome(t);
  const srv = await startServer(bare);
  assert.equal(srv.result.on, true);
  const tools = (await srv.client.request('tools/list')).result.tools;
  // The five tools, the three tools of the choice (on in Claude Code since its
  // live check saw the mod draw it, 2026-12-26) and the panel's two page-only
  // tools for the plugin's mod (step 9, 2026-12-25).
  assert.deepEqual(tools.map((x) => x.name).sort(), ['choice_press', 'choice_state', 'friends', 'inbox', 'log', 'panel_change', 'panel_state', 'send', 'show_choice', 'whoami']);
  const result = await srv.client.call('whoami', { bot: 'kq' });
  assertNotSetUpResult(result, 'claude-code');
  assert.equal(await chatIdentity({ env: envOf(bare.home, ON_ENV), home: bare.home, input: promptInput('chat-1') }), null);
  await srv.end();
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created');
});

// ============================================================ two chats

// One chat at most holds kq/home. Spec "Two chats of one bot" (kq/home and
// kq/review, a notice for kq tells only kq/home) is in chat-identity.test.js.
