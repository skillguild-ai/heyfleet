// Tests for issue 15.1: the Claude Code plugin's hint and wake
// (plugins/claude-code/lib/plugin.js: runToolServer, chatIdentity, promptHook,
// waiter), in this process.
// Interface: work/issue-15-claude/interface.md.
// Spec: design.md, the Claude Code row of the wake table and the normative
//   rules under it; specs/message-delivery/spec.md "Bots are told by a fixed
//   hint" (scenarios "Claude Code, idle, wake on", "Claude Code, no waiter,
//   wake on", "Claude Code, one hint per notice", "Claude Code, session stops
//   after the claim", "Wake off", "Two chats of one bot").
//
// A chat is its session (input.session_id). Issue 43 (work/issue-43-chat-
// identity/interface.md): a chat has an identity only after whoami with a bot,
// called through the PreToolUse hook chatHook, whose ticket tells the tool
// server which chat calls (helpers whoamiAs, textAs). The round-2 binding
// (R2.1: bindHook after any call naming a bot) is gone. The waiter still gets
// the parent pid (it ends when the chat's process is gone). Pids are made up
// and isAlive is injected. Notices are stored through core receiveBatch under
// a lease the test holds (helpers.js). Identity and routing tests proper are
// in chat-identity.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  plugin, makeHome, emptyHome, holdStore, startServer, envOf, ON_ENV,
  promptInput, stopInput, promptHint, hintText, assertNoBody, whoamiAs, textAs, textOf, identityOf,
  settlesWithin, timed, within, sleep, snapshot, MINUTE, HOUR,
} from './helpers.js';

const P1 = 70001; // chat 1's Claude Code process
const P2 = 70002; // chat 2's
const S1 = 71001; // tool server pids
const S2 = 71002;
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
async function chatWithIdentity(t, { bot = 'kb' } = {}) {
  const ctx = makeHome(t);
  const db = holdStore(ctx);
  const srv = await startServer(ctx, { parentPid: P1, serverPid: S1 });
  await whoamiAs(ctx, srv, 'chat-1', bot);
  return { ctx, db, srv, env: envOf(ctx.home, ON_ENV) };
}

// ============================================================ the issue's four tests

// Issue 15.1, test 1; spec "Claude Code, one hint per notice".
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
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kb', 1)}\n` });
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

// Issue 15.1, test 2; spec "Wake off" and design "wake off never starts a turn of its own".
// Issue 44 (task 25.1): chat-1 holds kb/home, so at its lifetime end the
// waiter gives the home's renewal line, never the hint.
test('wake off alone starts no turn of its own: the waiter never gives the hint (only the home renewal at its lifetime end), and the next prompt hints it once', T, async (t) => {
  const { promptHook, waiter, RENEW_LINE } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const live = liveness();
  await db.put({ wake: false });

  // Until its lifetime ends.
  const byLifetime = await timed(() =>
    within(
      waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, pollMs: 20, lifetimeMs: 300 }),
      5000,
      'the waiter to end at its lifetime',
    ),
  );
  assert.deepEqual(byLifetime.value, { code: 2, stderr: `${RENEW_LINE}\n` }, 'the renewal line, not the hint');
  assert.ok(byLifetime.ms >= 250, `it waited out its lifetime (${byLifetime.ms} ms)`);
  assert.deepEqual(db.announced(), [], 'the waiter claimed nothing');

  // Until it is aborted.
  const controller = new AbortController();
  const running = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: live.isAlive, pollMs: 20, signal: controller.signal });
  assert.equal((await settlesWithin(running, 400)).settled, false, 'a wake-off notice does not end the waiter');
  controller.abort();
  assert.deepEqual(await within(running, 3000, 'the waiter to end on abort'), { code: 0, stderr: '' });
  assert.deepEqual(db.announced(), [], 'still nothing claimed');

  const first = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: live.isAlive });
  assert.equal(first, promptHint('kb', 1), 'the next prompt hints it');
  const second = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: live.isAlive });
  assert.equal(second, '', 'once');
  assertNoBody(first + second, db.bodies());
});

// Issue 15.1, test 3; spec "Claude Code, session stops after the claim".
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
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kb', 1)}\n` });

  // The session stops before the wake turn: the chat's process and its tool
  // server end.
  live.kill(P1);
  await srv.end();

  // The chat comes back (same session id) in a new process with a new tool
  // server; its identity is the session's, so it needs no second whoami.
  const again = await startServer(ctx, { parentPid: P2, serverPid: S2 });
  const hint = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P2, isAlive: live.isAlive });
  assert.equal(hint, '', 'no hint in that chat');
  assert.equal(db.stateOf(id), 'unread', 'it stays unread');

  const text = await textAs(ctx, again, 'chat-1', 'inbox');
  assert.ok(text.includes(body), 'the next inbox call shows it');
  assert.equal(db.stateOf(id), 'read');
  assertNoBody(woke.stderr + hint, [body]);
});

// Issue 15.1, test 4; spec "Claude Code, no waiter, wake on" (hinted at the
// first prompt at which the notice is stored locally).
test('a notice still in Google at a prompt is hinted at a later prompt once the mailroom has stored it', T, async (t) => {
  const { promptHook } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const live = liveness();

  const before = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: live.isAlive });
  assert.equal(before, '', 'nothing stored yet: no hint');

  await db.put({ wake: true }); // the mailroom stores it now
  const after = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: live.isAlive });
  assert.equal(after, promptHint('kb', 1));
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
  assert.equal(await call(), promptHint('kb', 2));
  assert.equal(await call(), '');
  await db.put({ wake: false });
  assert.equal(await call(), promptHint('kb', 3), 'one new claim; N is all three unread');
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

// Interface, waiter, "Changed after round 1": with a wake-on claim, the waiter
// also claims every other current notice of that bot for this chat.
test('waiter: a wake-on notice ends it with code 2; N counts the wake-off one too, and the waiter claims it with the wake-on one', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const off = await db.put({ wake: false });
  const on = await db.put({ wake: true });
  await db.put({ bot: 'reviewer', wake: false }); // another bot's notice
  const woke = await within(
    waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST }),
    5000,
    'the waiter to resolve',
  );
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kb', 2)}\n` });
  assert.deepEqual(
    db.announced(),
    [{ message_id: off, chat_id: 'chat-1' }, { message_id: on, chat_id: 'chat-1' }].sort((x, y) => (x.message_id < y.message_id ? -1 : 1)),
    'both of kb\'s notices are claimed for chat-1, and only those',
  );
  assert.equal(db.stateOf(off), 'unread');
  assert.equal(db.stateOf(on), 'unread');
  assertNoBody(woke.stderr, db.bodies());
});

// Interface, waiter, "Changed after round 1"; spec "Claude Code, one hint per notice".
test('a wake for one wake-on and one wake-off notice, then its own prompt and a later prompt, gives one hint for both in all', T, async (t) => {
  const { promptHook, waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const off = await db.put({ wake: false });
  const on = await db.put({ wake: true });
  const woke = await within(
    waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST }),
    5000,
    'the waiter to resolve',
  );
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kb', 2)}\n` });

  const own = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true });
  assert.equal(own, '', 'the wake turn\'s own prompt gives no second hint (the wake-off notice was counted in the wake)');
  const later = await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true });
  assert.equal(later, '', 'a later prompt gives no hint either');

  assert.equal(db.stateOf(off), 'unread');
  assert.equal(db.stateOf(on), 'unread');
  assertNoBody(woke.stderr + own + later, db.bodies());
});

test('waiter: a wake-on notice stored while it waits ends it with code 2', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const running = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST });
  assert.equal((await settlesWithin(running, 200)).settled, false, 'it waits while nothing is stored');
  await db.put({ wake: true });
  assert.deepEqual(await within(running, 5000, 'the waiter to resolve'), { code: 2, stderr: `${hintText('kb', 1)}\n` });
});

test('waiter: one waiter per chat, no pile-up: a second Stop while the first waiter lives resolves 0 at once and claims nothing', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const first = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST });
  assert.equal((await settlesWithin(first, 200)).settled, false, 'the first waiter is armed');

  const second = await timed(() =>
    within(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: () => true }), 3000, 'the second waiter'),
  );
  assert.equal(second.value.code, 0);
  assert.equal(second.value.stderr ?? '', '');
  assert.ok(second.ms < 500, `at once (${second.ms} ms; its own pollMs is 1000)`);

  const id = await db.put({ wake: true });
  assert.deepEqual(await within(first, 5000, 'the first waiter'), { code: 2, stderr: `${hintText('kb', 1)}\n` }, 'the first one still wakes');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

test('waiter: a recorded waiter that is no longer alive does not block a new one', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const live = liveness();
  const c1 = new AbortController();
  const first = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, ...FAST, signal: c1.signal });
  assert.equal((await settlesWithin(first, 200)).settled, false, 'the first waiter is armed');
  live.kill(W1); // its process is gone (it still runs here, but isAlive says dead)

  const second = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: live.isAlive, ...FAST });
  assert.equal((await settlesWithin(second, 300)).settled, false, 'the second waiter arms');
  c1.abort();
  await within(first, 3000, 'the first waiter to end');
  await db.put({ wake: true });
  assert.deepEqual(await within(second, 5000, 'the second waiter'), { code: 2, stderr: `${hintText('kb', 1)}\n` });
});

// Issue 44 (task 25.1): chat-1 holds kb/home, so a lifetime end gives the
// renewal line.
test('waiter: whenever it resolves it clears its own record, so the next Stop arms a new one', T, async (t) => {
  const { waiter, RENEW_LINE } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  // W1 counts as alive throughout, so only a cleared record lets W2 and W3 arm.
  const first = await within(
    waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, pollMs: 20, lifetimeMs: 100 }),
    3000,
    'the first waiter to end at its lifetime',
  );
  assert.deepEqual(first, { code: 2, stderr: `${RENEW_LINE}\n` });

  const c2 = new AbortController();
  const second = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: () => true, ...FAST, signal: c2.signal });
  assert.equal((await settlesWithin(second, 300)).settled, false, 'after a lifetime end, a new waiter arms');
  c2.abort();
  assert.deepEqual(await within(second, 3000, 'abort'), { code: 0, stderr: '' });

  const third = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W3, isAlive: () => true, ...FAST });
  assert.equal((await settlesWithin(third, 300)).settled, false, 'after an abort, a new waiter arms');
  await db.put({ wake: true });
  assert.equal((await within(third, 5000, 'the third waiter')).code, 2);

  const fourth = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST, lifetimeMs: 400 });
  assert.equal((await settlesWithin(fourth, 200)).settled, false, 'after a wake, a new waiter arms');
  assert.deepEqual(await within(fourth, 3000, 'the fourth waiter'), { code: 2, stderr: `${RENEW_LINE}\n` }, 'and the claimed notice does not wake it again (only the renewal at its lifetime end)');
});

test('waiter: it resolves 0 without claiming when the chat\'s process is gone', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  const live = liveness();
  await db.put({ wake: false });
  const running = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: live.isAlive, ...FAST });
  assert.equal((await settlesWithin(running, 200)).settled, false);
  live.kill(P1);
  assert.deepEqual(await within(running, 3000, 'the waiter to end'), { code: 0, stderr: '' });
  assert.deepEqual(db.announced(), []);
});

// Round 2's "an armed waiter follows a replaced binding" is gone (issue 43:
// an identity is set once; a pair that moves ends the old chat's waiter, in
// chat-identity.test.js).
test('waiter: resolves { code: 0, stderr: "" } at once with no session_id, or when the home is not set up', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, env } = await chatWithIdentity(t);
  await db.put({ wake: true });
  const noSession = await timed(() =>
    within(waiter({ env, home: ctx.home, input: { hook_event_name: 'Stop', cwd: '/' }, parentPid: P1, selfPid: W1, isAlive: () => true }), 3000, 'waiter'),
  );
  assert.deepEqual(noSession.value, { code: 0, stderr: '' });
  assert.ok(noSession.ms < 500, `at once (${noSession.ms} ms)`);
  assert.deepEqual(db.announced(), []);

  const bare = emptyHome(t);
  const notSetUp = await timed(() =>
    within(waiter({ env: envOf(bare.home, ON_ENV), home: bare.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W2, isAlive: () => true }), 3000, 'waiter'),
  );
  assert.deepEqual(notSetUp.value, { code: 0, stderr: '' });
  assert.ok(notSetUp.ms < 500, `at once (${notSetUp.ms} ms)`);
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created under a home that is not set up');
});

// ============================================================ tool server

test('runToolServer when on gives the four core tools and resolves closed when input ends', T, async (t) => {
  const ctx = makeHome(t);
  holdStore(ctx);
  const srv = await startServer(ctx, { parentPid: P1, serverPid: S1 });
  assert.equal(srv.result.on, true);
  const tools = (await srv.client.request('tools/list')).result.tools;
  assert.deepEqual(tools.map((x) => x.name).sort(), ['friends', 'inbox', 'send', 'whoami']);
  await srv.end();
  assert.deepEqual(srv.client.checkOnlyJsonLines(), []);
});

// Issue 43: only whoami through the hook (its ticket) sets an identity; a
// whoami straight to the tool server, with no ticket, sets none.
test('runToolServer: a whoami that names a bot without the hook\'s ticket sets no identity: no hint, no waiter', T, async (t) => {
  const { waiter, promptHook } = await plugin();
  const ctx = makeHome(t);
  const db = holdStore(ctx);
  const env = envOf(ctx.home, ON_ENV);
  const srv = await startServer(ctx, { parentPid: P1, serverPid: S1 });
  const text = textOf(await srv.client.call('whoami', { bot: 'kb' }));
  assert.match(text, /no identity/i, text);
  await db.put({ wake: true });
  assert.equal(await identityOf(ctx, 'chat-1'), null);
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: P1, isAlive: () => true }), '');
  const { value, ms } = await timed(() =>
    within(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive: () => true }), 3000, 'waiter'),
  );
  assert.deepEqual(value, { code: 0, stderr: '' }, 'a chat with no identity gets no waiter');
  assert.ok(ms < 500, `at once (${ms} ms)`);
  assert.deepEqual(db.announced(), []);
});

test('runToolServer when on but not set up: four tools, each call says to run setup, nothing is created', T, async (t) => {
  const { chatIdentity } = await plugin();
  const bare = emptyHome(t);
  const srv = await startServer(bare, { parentPid: P1, serverPid: S1 });
  assert.equal(srv.result.on, true);
  const tools = (await srv.client.request('tools/list')).result.tools;
  assert.deepEqual(tools.map((x) => x.name).sort(), ['friends', 'inbox', 'send', 'whoami']);
  const result = await srv.client.call('whoami', { bot: 'kb' });
  assert.deepEqual(result, { content: [{ type: 'text', text: 'not set up: run agent-msg setup --harness claude-code' }], isError: true });
  assert.equal(await chatIdentity({ env: envOf(bare.home, ON_ENV), home: bare.home, input: promptInput('chat-1') }), null);
  await srv.end();
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created');
});

// ============================================================ two chats

// Round 1's two tests of two chats of the same bot are gone: under issue 43
// one chat at most holds kb/home. Spec "Two chats of one bot" (kb/home and
// kb/review, a notice for kb tells only kb/home) is in chat-identity.test.js.
