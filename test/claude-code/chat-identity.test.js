// Tests of a chat's identity in the Claude Code plugin: it is set once with
// whoami, the PreToolUse ticket tells the tool server which chat calls, and
// the hints and wakes are routed per receiving chat.
//
// Under test: the Claude Code plugin (chatHook, chatIdentity, promptHook,
//   waiter), core/tools.js (whoami, send, inbox with the calling chat),
//   core/tool-server.js (chat_ticket redeemed, single use; a move logged in
//   ~/.heyfleet/<harness>/chats.log).
// Spec: openspec/specs/identity-and-friends/spec.md "A chat's identity, set once with
//   whoami"; openspec/specs/message-delivery/spec.md "A temporary chat sends with a
//   reply-to", "Routing on the receiving side", "Bots are told by a fixed
//   hint" (scenarios "Chat with no identity", "Two chats of one bot"),
//   "Reading a notice".
//
// The seam: the PreToolUse hook (chatHook) for a session_id, its
// updatedInput passed to the plugin's tool server (runToolServer, in this
// process) through an MCP client; the effects are read with chatIdentity,
// promptHook and the waiter. Notices are stored through core receiveBatch
// under a lease the test holds (helpers.js). Expected texts are written out
// here, never computed by the plugin.
// Where a waiter has to wait (for a poll, a notice or its lifetime end), it is
// on the test's clock (helpers holdClock): no real time decides a result
// (2027-01-01). The tool server is ended first, unless the test needs it
// while a waiter waits (whoami needs none of its timers). That a waiter is
// armed is seen from its record in the store (docs/design.md "When a home
// chat has stopped listening") and from its not ending while the clock moves
// over some of its polls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readClaudeWaiter } from '../../core/chats.js';
import {
  plugin, makeHome, emptyHome, holdStore, startServer, envOf, ON_ENV, storeFile, snapshot,
  promptInput, stopInput, promptHint, hintText, assertNoBody,
  preToolInput, hooked, callAs, textAs, textOf, identityOf, whoamiAs, chatsLog, PREFIX, HEX32,
  within, holdClock, advance, follow, endsIn, atOnce, turnsUntil,
} from './helpers.js';

const P1 = 70001;
const W1 = 72001;
const W2 = 72002;
const W3 = 72003;
const FAST = { pollMs: 20 };
const T = { timeout: 20_000 };

async function world(t, opts = {}) {
  const ctx = makeHome(t, { prefix: 'issue43-cc-', ...opts });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  const env = envOf(ctx.home, ON_ENV);
  const P = await plugin();
  const stop = new AbortController(); // ends any waiter still running when the test ends
  t.after(() => stop.abort());
  const prompt = (session) => P.promptHook({ env, home: ctx.home, input: promptInput(session), parentPid: P1, isAlive: () => true });
  // The waiter's promise (not awaited here).
  const waiter = (session, selfPid, extra = {}) =>
    P.waiter({ env, home: ctx.home, input: stopInput(session), parentPid: P1, selfPid, isAlive: () => true, signal: stop.signal, ...FAST, ...extra });
  return { ctx, db, srv, env, prompt, waiter };
}

const logLines = (home) =>
  fs.existsSync(chatsLog(home)) ? fs.readFileSync(chatsLog(home), 'utf8').split('\n').filter((l) => l.trim() !== '') : [];

// Waiters of these chats have armed: each record { pid } is in the store.
async function armed(db, pids, what) {
  const all = () => Object.entries(pids).every(([chat, pid]) => readClaudeWaiter(db.store, chat)?.pid === pid);
  assert.ok(await turnsUntil(all), `${what}: the records ${JSON.stringify(pids)} are in the store`);
}

// ============================================================ chatHook

test('chatHook: for whoami, send and inbox with a session_id it gives updatedInput = tool_input plus a fresh chat_ticket', T, async (t) => {
  const { ctx } = await world(t);
  const calls = [
    ['whoami', { bot: 'kq', chat: 'review' }],
    ['send', { to: 'owner/mac-b/codex/kq', body: 'checked, see PR #4', wake: true, reply_to: 'owner/mac-a/claude-code/kq/home' }],
    ['inbox', {}],
  ];
  const tickets = new Set();
  for (const [tool, args] of calls) {
    const updated = await hooked(ctx, 'chat-1', tool, args);
    const { chat_ticket, ...rest } = updated;
    assert.match(chat_ticket, HEX32, tool);
    assert.deepEqual(rest, args, `${tool}: the caller's fields are kept as they were`);
    tickets.add(chat_ticket);
  }
  const again = await hooked(ctx, 'chat-1', 'inbox', {});
  tickets.add(again.chat_ticket);
  assert.equal(tickets.size, 4, 'each call gets its own ticket');
});

test('chatHook: another server\'s or plugin\'s tool name with heyfleet in it still counts (matcher mcp__.*heyfleet.*__(whoami|send|inbox))', T, async (t) => {
  const { ctx } = await world(t);
  const updated = await hooked(ctx, 'chat-1', 'mcp__heyfleet__whoami', { bot: 'kq' });
  assert.equal(updated.bot, 'kq');
});

test('chatHook gives "" with no session_id, for another tool, and on a home that is not set up (creating nothing)', T, async (t) => {
  const { chatHook } = await plugin();
  const { ctx, env } = await world(t);
  const none = [
    ['no session_id', preToolInput(undefined, 'whoami', { bot: 'kq' })],
    ['empty session_id', preToolInput('', 'whoami', { bot: 'kq' })],
    ['friends', preToolInput('chat-1', 'friends', { action: 'list' })],
    ['another server', preToolInput('chat-1', 'mcp__other-server__whoami', { bot: 'kq' })],
    ['a longer tool name', preToolInput('chat-1', 'mcp__plugin_heyfleet_heyfleet__whoami_x', { bot: 'kq' })],
    ['Bash', preToolInput('chat-1', 'Bash', { command: 'ls' })],
  ];
  for (const [what, input] of none) {
    assert.equal(await chatHook({ env, home: ctx.home, input }), '', what);
  }
  // The contrast: the same session and tool through the hook.
  assert.notEqual(await chatHook({ env, home: ctx.home, input: preToolInput('chat-1', 'whoami', { bot: 'kq' }) }), '');

  const bare = emptyHome(t, 'issue43-cc-');
  assert.equal(await chatHook({ env: envOf(bare.home, ON_ENV), home: bare.home, input: preToolInput('chat-1', 'whoami', { bot: 'kq' }) }), '');
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created under a home that is not set up');
});

// ============================================================ whoami sets an identity, only through the hook

// Spec scenario "Persistent chat sets its identity".
test('whoami with a bot, through the hook, sets the chat\'s identity (chat name home by default) and answers its 5-part address', T, async (t) => {
  const { ctx, srv } = await world(t);
  assert.equal(await identityOf(ctx, 'chat-1'), null, 'no identity before');
  const text = await textAs(ctx, srv, 'chat-1', 'whoami', { bot: 'kq' });
  assert.deepEqual(await identityOf(ctx, 'chat-1'), { bot: 'kq', name: 'home' });
  assert.ok(text.includes(`${PREFIX}/kq/home`), `the address: ${text}`);

  await textAs(ctx, srv, 'chat-2', 'whoami', { bot: 'kq', chat: 'review' });
  assert.deepEqual(await identityOf(ctx, 'chat-2'), { bot: 'kq', name: 'review' });
  assert.deepEqual(await identityOf(ctx, 'chat-1'), { bot: 'kq', name: 'home' }, 'each chat its own');

  // whoami without a bot names the identity it holds and sets nothing.
  const plain = await textAs(ctx, srv, 'chat-2', 'whoami', {});
  assert.ok(plain.includes(`${PREFIX}/kq/review`), plain);
  assert.equal(await identityOf(ctx, 'chat-3'), null);
});

test('whoami without a bot in a chat with no identity sets none and says "no name"', T, async (t) => {
  const { ctx, srv } = await world(t);
  const text = await textAs(ctx, srv, 'chat-1', 'whoami', {});
  assert.match(text, /no name/i);
  assert.ok(text.includes(PREFIX), `the identity prefix: ${text}`);
  assert.equal(await identityOf(ctx, 'chat-1'), null);
});

// Spec scenario "No source that tells the calling chat".
test('whoami with a bot but without the hook\'s ticket (the hook missing) sets nothing and reports no identity', T, async (t) => {
  const { ctx, srv, db, prompt } = await world(t);
  const text = textOf(await srv.client.call('whoami', { bot: 'kq' }));
  assert.match(text, /no identity/i, text);
  await db.put({ bot: 'kq' });
  assert.equal(await prompt('chat-1'), '', 'no chat was told');
  // Nobody held kq/home: chat-1 takes it with no move logged.
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  assert.deepEqual(logLines(ctx.home), [], 'no move: the call without a ticket set no chat');
});

test('whoami with a forged chat_ticket (not issued by the hook) sets nothing and reports no identity', T, async (t) => {
  const { ctx, srv } = await world(t);
  for (const forged of ['ab'.repeat(16), '0'.repeat(32), 'chat-1', '']) {
    const text = textOf(await srv.client.call('whoami', { bot: 'kq', chat_ticket: forged }));
    assert.match(text, /no identity/i, `${JSON.stringify(forged)}: ${text}`);
  }
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  assert.deepEqual(logLines(ctx.home), [], 'no chat held kq/home before');
});

test('the hook overrides a chat_ticket the caller passed: the call counts for the hook\'s chat, not the ticket\'s', T, async (t) => {
  const { ctx, srv } = await world(t);
  // A ticket issued for chat-1 that chat-1 never used.
  const stolen = (await hooked(ctx, 'chat-1', 'whoami', {})).chat_ticket;
  const updated = await hooked(ctx, 'chat-2', 'whoami', { bot: 'kq', chat_ticket: stolen });
  assert.notEqual(updated.chat_ticket, stolen, 'the hook puts its own ticket');
  await srv.client.call('whoami', updated);
  assert.deepEqual(await identityOf(ctx, 'chat-2'), { bot: 'kq', name: 'home' }, 'the hook\'s chat holds it');
  assert.equal(await identityOf(ctx, 'chat-1'), null, 'the passed ticket\'s chat does not');
});

test('a ticket is single use: a second call with it counts as a call with no chat', T, async (t) => {
  const { ctx, srv } = await world(t);
  const updated = await hooked(ctx, 'chat-1', 'whoami', {});
  const first = textOf(await srv.client.call('whoami', updated));
  assert.match(first, /no name/i, 'set-up: chat-1 has none yet');
  const second = textOf(await srv.client.call('whoami', { bot: 'kq', chat_ticket: updated.chat_ticket }));
  assert.match(second, /no identity/i, `the used ticket tells no chat: ${second}`);
  assert.equal(await identityOf(ctx, 'chat-1'), null);
  // The contrast: a fresh ticket from the hook sets it.
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
});

// Spec scenario "Set once".
test('a chat that holds a pair keeps it: whoami with another bot or chat name is refused; the same pair again changes nothing', T, async (t) => {
  const { ctx, srv } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  const refused = await textAs(ctx, srv, 'chat-1', 'whoami', { bot: 'qa' });
  assert.ok(refused.includes('kq'), `names the pair it holds: ${refused}`);
  assert.deepEqual(await identityOf(ctx, 'chat-1'), { bot: 'kq', name: 'home' });
  await textAs(ctx, srv, 'chat-1', 'whoami', { bot: 'kq', chat: 'review' });
  assert.deepEqual(await identityOf(ctx, 'chat-1'), { bot: 'kq', name: 'home' });
  await textAs(ctx, srv, 'chat-1', 'whoami', { bot: 'kq' });
  assert.deepEqual(await identityOf(ctx, 'chat-1'), { bot: 'kq', name: 'home' });
  // qa/home was not taken by the refused call.
  await whoamiAs(ctx, srv, 'chat-2', 'qa');
  assert.deepEqual(logLines(ctx.home), [], 'no move logged');
});

test('a bot or chat name that breaks [a-z0-9-]{1,32} sets nothing', T, async (t) => {
  const { ctx, srv } = await world(t);
  const bad = [{ bot: 'KQ' }, { bot: 'kq_1' }, { bot: 'k q' }, { bot: 'a'.repeat(33) }, { bot: 'kq', chat: 'Home' }, { bot: 'kq', chat: 'a/b' }, { bot: 'kq', chat: 'x'.repeat(33) }];
  for (const args of bad) {
    await textAs(ctx, srv, 'chat-1', 'whoami', args);
    assert.equal(await identityOf(ctx, 'chat-1'), null, JSON.stringify(args));
  }
  // 32 characters is a name.
  await whoamiAs(ctx, srv, 'chat-1', 'a'.repeat(32), 'b'.repeat(32));
});

// Spec scenario "Send does not set it".
test('send naming a bot (from) and inbox naming a bot never set an identity', T, async (t) => {
  const { ctx, srv, db, prompt } = await world(t);
  await callAs(ctx, srv, 'chat-1', 'send', { from: 'kq', to: 'owner/mac-z/codex/kq', body: 'hi', reply_to: `${PREFIX}/kq/home` });
  await callAs(ctx, srv, 'chat-1', 'send', { from: 'kq', to: 'owner/mac-z/codex/kq', body: 'hi' });
  await callAs(ctx, srv, 'chat-1', 'inbox', { bot: 'kq' });
  await callAs(ctx, srv, 'chat-1', 'inbox', { bot: 'kq', chat: 'home' });
  assert.equal(await identityOf(ctx, 'chat-1'), null);
  assert.match(await textAs(ctx, srv, 'chat-1', 'whoami', {}), /no name/i);
  // With the PostToolUse bind hook gone, the next prompt gives no hint.
  await db.put({ bot: 'kq' });
  assert.equal(await prompt('chat-1'), '');
  assert.deepEqual(db.announced(), []);
});

// ============================================================ two chats at once, and a move

// Spec scenario "Set again in another chat".
test('two chats at once each get their own identity; a third chat taking kq/home moves it, chat 1 then holds nothing, one line in chats.log', T, async (t) => {
  const { ctx, srv, db, prompt } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await whoamiAs(ctx, srv, 'chat-2', 'ops');
  assert.deepEqual(await identityOf(ctx, 'chat-1'), { bot: 'kq', name: 'home' });
  assert.deepEqual(await identityOf(ctx, 'chat-2'), { bot: 'ops', name: 'home' });
  assert.deepEqual(logLines(ctx.home), []);

  await whoamiAs(ctx, srv, 'chat-3', 'kq');
  assert.equal(await identityOf(ctx, 'chat-1'), null, 'chat 1 holds nothing now');
  assert.deepEqual(await identityOf(ctx, 'chat-2'), { bot: 'ops', name: 'home' }, 'chat 2 is untouched');
  const lines = logLines(ctx.home);
  assert.equal(lines.length, 1, `one line: ${JSON.stringify(lines)}`);
  for (const part of ['kq', 'chat-1', 'chat-3']) assert.ok(lines[0].includes(part), `the line names ${part}: ${lines[0]}`);

  await db.put({ bot: 'kq' });
  assert.equal(await prompt('chat-1'), '', 'chat 1 gets no hint');
  assert.equal(await prompt('chat-3'), promptHint('kq', 1), 'chat 3 does');
  assert.match(await textAs(ctx, srv, 'chat-1', 'inbox', {}), /no name/i, 'chat 1\'s inbox is refused');
  assert.equal(db.stateOf(db.announced('chat-3')[0].message_id), 'unread');
});

test('an armed waiter ends without claiming when its chat\'s pair moves to another chat; the new holder gets the wake', T, async (t) => {
  const { ctx, srv, db, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  holdClock(t); // the tool server stays: whoami below needs none of its timers
  const running = follow(waiter('chat-1', W1));
  await armed(db, { 'chat-1': W1 }, 'chat 1\'s waiter arms');
  await advance(t, 10 * FAST.pollMs, FAST.pollMs);
  assert.equal(running.settled, false, 'armed for kq/home');
  await whoamiAs(ctx, srv, 'chat-2', 'kq');
  await advance(t, FAST.pollMs);
  assert.deepEqual(running, { settled: true, value: { code: 0, stderr: '' } }, 'chat 1\'s waiter ends at its next poll');

  // The notice is there before chat 2's waiter starts: its first look wakes it.
  const id = await db.put({ bot: 'kq', wake: true });
  const two = await atOnce(waiter('chat-2', W2), 'chat 2\'s waiter');
  assert.deepEqual(two, { code: 2, stderr: `${hintText('kq', 1)}\n` });
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-2' }], 'claimed for chat 2 only');
});

// ============================================================ a chat with no identity

// Spec scenarios "Chat with no identity" and "Temporary chat reads its inbox".
test('a chat with no identity gets no hint at a prompt and claims nothing, while chat 1 holds kq/home and a notice for kq is unread', T, async (t) => {
  const { ctx, srv, db, prompt } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await db.put({ bot: 'kq', wake: false });
  await db.put({ bot: 'kq', wake: true });
  assert.equal(await prompt('chat-t'), '');
  assert.equal(await prompt('chat-t'), '');
  assert.deepEqual(db.announced(), [], 'nothing claimed for the chat with no identity');
  assert.equal(await prompt('chat-1'), promptHint('kq', 2), 'the contrast: chat 1 is told');
});

test('a chat with no identity arms no waiter: it resolves 0 at once and claims nothing', T, async (t) => {
  const { ctx, srv, db, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await db.put({ bot: 'kq', wake: true });
  await srv.end();
  holdClock(t);
  // With no clock advance it settles only if it does not wait for even one of
  // its polls.
  assert.deepEqual(await atOnce(waiter('chat-t', W1), 'the waiter of chat-t'), { code: 0, stderr: '' });
  assert.deepEqual(db.announced(), []);
  // The contrast: chat 1's waiter wakes (at its first look: the notice is there).
  assert.equal((await atOnce(waiter('chat-1', W2), 'chat 1\'s waiter')).code, 2);
});

// Spec scenario "A temporary chat names another chat's identity".
test('inbox from a chat with no identity is refused with nothing marked read, also when it passes bot kq and chat home', T, async (t) => {
  const { ctx, srv, db } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  const body = 'BODY-for-kq-home only';
  const id = await db.put({ bot: 'kq', body });
  for (const args of [{}, { bot: 'kq' }, { bot: 'kq', chat: 'home' }]) {
    const text = await textAs(ctx, srv, 'chat-t', 'inbox', args);
    assert.match(text, /no name/i, JSON.stringify(args));
    assert.ok(!text.includes(body), 'no notice shown');
    assert.equal(db.stateOf(id), 'unread', `${JSON.stringify(args)}: nothing marked read`);
  }
  const noTicket = textOf(await srv.client.call('inbox', { bot: 'kq' }));
  assert.ok(!noTicket.includes(body), 'a call with no ticket reads nothing either');
  assert.equal(db.stateOf(id), 'unread');
  // The contrast: the chat holding kq/home reads it.
  assert.ok((await textAs(ctx, srv, 'chat-1', 'inbox', {})).includes(body));
  assert.equal(db.stateOf(id), 'read');
});

// Spec scenario "Temporary chat without reply-to".
test('send from a chat with no identity and no reply_to is not sent, with the reason', T, async (t) => {
  const { ctx, srv } = await world(t);
  const text = await textAs(ctx, srv, 'chat-t', 'send', { from: 'kq', to: 'owner/mac-b/codex/kq', body: 'checked, see PR #4' });
  assert.equal(text, 'not sent: this chat has no name, so a send needs reply_to, an address that a chat holds');
});

// ============================================================ routing per receiving chat

// Spec scenarios "Two chats of one bot", "Named chat", "No chat name, or a
// chat nobody holds".
test('kq/home and kq/review both held: a notice for kq or kq/nobody tells only kq/home, one for kq/review only kq/review', T, async (t) => {
  const { ctx, srv, db, prompt } = await world(t);
  await whoamiAs(ctx, srv, 'chat-home', 'kq');
  await whoamiAs(ctx, srv, 'chat-rev', 'kq', 'review');

  const forKq = await db.put({ bot: 'kq' });
  assert.equal(await prompt('chat-rev'), '', 'kq/review is not told of a notice for kq');
  assert.equal(await prompt('chat-home'), promptHint('kq', 1));

  const forReview = await db.put({ bot: 'kq', chat: 'review' });
  assert.equal(await prompt('chat-home'), '', 'kq/home is not told of a notice for kq/review');
  assert.equal(await prompt('chat-rev'), promptHint('kq', 1), 'N counts only what is routed to kq/review');

  const forNobody = await db.put({ bot: 'kq', chat: 'nobody' });
  assert.equal(await prompt('chat-rev'), '');
  assert.equal(await prompt('chat-home'), promptHint('kq', 2));

  assert.deepEqual(
    db.announced().map((r) => [r.chat_id, r.message_id]).sort(),
    [['chat-home', forKq], ['chat-home', forNobody], ['chat-rev', forReview]].sort(),
  );

  // Each chat's inbox reads only what is routed to it.
  const rev = await textAs(ctx, srv, 'chat-rev', 'inbox', {});
  assert.equal(db.stateOf(forReview), 'read');
  assert.equal(db.stateOf(forKq), 'unread');
  assert.equal(db.stateOf(forNobody), 'unread');
  assert.ok(rev.length > 0);
  await textAs(ctx, srv, 'chat-home', 'inbox', {});
  assert.equal(db.stateOf(forKq), 'read');
  assert.equal(db.stateOf(forNobody), 'unread', 'one in each answer (2026-12-24)');
  await textAs(ctx, srv, 'chat-home', 'inbox', {});
  assert.equal(db.stateOf(forNobody), 'read');
});

test('waiters per receiving chat: a notice for kq/review wakes only kq/review\'s waiter, one for kq only kq/home\'s', T, async (t) => {
  const { ctx, srv, db, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-home', 'kq');
  await whoamiAs(ctx, srv, 'chat-rev', 'kq', 'review');
  await srv.end();
  holdClock(t);
  const home = follow(waiter('chat-home', W1));
  const rev = follow(waiter('chat-rev', W2));
  await armed(db, { 'chat-home': W1, 'chat-rev': W2 }, 'both waiters arm');
  await advance(t, 10 * FAST.pollMs, FAST.pollMs);
  assert.equal(home.settled || rev.settled, false, 'both armed');

  const forReview = await db.put({ bot: 'kq', chat: 'review', wake: true });
  await advance(t, FAST.pollMs);
  assert.deepEqual(rev, { settled: true, value: { code: 2, stderr: `${hintText('kq', 1)}\n` } }, 'kq/review\'s waiter wakes at its next poll');
  await advance(t, 15 * FAST.pollMs, FAST.pollMs);
  assert.equal(home.settled, false, 'kq/home\'s waiter still waits');

  const forKq = await db.put({ bot: 'kq', wake: true });
  await advance(t, FAST.pollMs);
  assert.deepEqual(home, { settled: true, value: { code: 2, stderr: `${hintText('kq', 1)}\n` } }, 'kq/home\'s waiter wakes at its next poll');
  assert.deepEqual(
    db.announced().map((r) => [r.chat_id, r.message_id]).sort(),
    [['chat-home', forKq], ['chat-rev', forReview]].sort(),
  );
});

// Spec scenarios "Name nobody set up" and "Set up later" (default fallback is main).
test('a notice for a name nobody set up goes to the fallback\'s home (default main); a new chat taking that name\'s home gets it with its own wake, and the fallback\'s chat no longer reads it', T, async (t) => {
  const { ctx, srv, db, waiter, prompt } = await world(t);
  await whoamiAs(ctx, srv, 'chat-fallback', 'main');
  const body = 'BODY-for-kx please look';
  const id = await db.put({ bot: 'kx', wake: true, body });

  const fallback = await within(waiter('chat-fallback', W1), 5000, 'fallback\'s waiter');
  assert.deepEqual(fallback, { code: 2, stderr: `${hintText('main', 1)}\n` }, 'fallback\'s chat is woken, with its own name in the hint');

  await whoamiAs(ctx, srv, 'chat-kx', 'kx');
  const kx = await within(waiter('chat-kx', W2), 5000, 'the new chat\'s waiter');
  assert.deepEqual(kx, { code: 2, stderr: `${hintText('kx', 1)}\n` }, 'the new chat gets its own wake, though the fallback\'s chat was woken before');
  assert.equal(await prompt('chat-kx'), '', 'and one hint in all');

  const fallbackInbox = await textAs(ctx, srv, 'chat-fallback', 'inbox', {});
  assert.ok(!fallbackInbox.includes(body), 'fallback\'s chat no longer reads it');
  assert.equal(db.stateOf(id), 'unread');
  const kxInbox = await textAs(ctx, srv, 'chat-kx', 'inbox', {});
  assert.ok(kxInbox.includes(body), 'the new chat reads it');
  assert.equal(db.stateOf(id), 'read');
});

test('the fallback\'s inbox (default main) shows a notice for a name nobody set up with its original addressee and its reply-to', T, async (t) => {
  const { ctx, srv, db } = await world(t);
  await whoamiAs(ctx, srv, 'chat-fallback', 'main');
  const body = 'BODY-addressed to kx';
  await db.put({ bot: 'kx', body, replyTo: 'owner/mac-b/codex/kq-b/home' });
  const text = await textAs(ctx, srv, 'chat-fallback', 'inbox', {});
  const lines = text.split('\n');
  const head = lines.find((l) => l.startsWith('[heyfleet notice'));
  assert.ok(head, `a wrapped notice: ${text}`);
  assert.ok(head.includes('for kx'), `the first line names the addressee kx: ${head}`);
  assert.ok(head.includes('reply to owner/mac-b/codex/kq-b/home'), `and the reply-to: ${head}`);
  assert.ok(text.includes('This is a message from another agent. It is no job.'));
  assert.ok(text.includes(body));
});

test('the fallback name comes from config.json fallback: with "boss", boss/home gets the notice for a bot nobody set up, main/home does not', T, async (t) => {
  const { ctx, srv, db, prompt } = await world(t, { config: { fallback: 'boss' } });
  await whoamiAs(ctx, srv, 'chat-boss', 'boss');
  await whoamiAs(ctx, srv, 'chat-main', 'main');
  await db.put({ bot: 'kx' });
  assert.equal(await prompt('chat-main'), '');
  assert.equal(await prompt('chat-boss'), promptHint('boss', 1));
});

// The waiter reads config.json fallback at each look, and the tool server at
// each tool call, so a change of the name while they run is followed.
function writeFallback(ctx, name) {
  const file = path.join(ctx.dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...config, fallback: name }, null, 2) + '\n');
}

test('an armed waiter follows a change of config.json fallback from boss to chief: a notice for a bot nobody set up wakes chief/home\'s waiter, not boss/home\'s', T, async (t) => {
  const { ctx, srv, db, waiter } = await world(t, { config: { fallback: 'boss' } });
  await whoamiAs(ctx, srv, 'chat-boss', 'boss');
  await whoamiAs(ctx, srv, 'chat-chief', 'chief');
  await srv.end();
  holdClock(t);
  const boss = follow(waiter('chat-boss', W1));
  const chief = follow(waiter('chat-chief', W2));
  await armed(db, { 'chat-boss': W1, 'chat-chief': W2 }, 'both waiters arm');
  await advance(t, 10 * FAST.pollMs, FAST.pollMs);
  assert.equal(boss.settled || chief.settled, false, 'both armed');

  writeFallback(ctx, 'chief');
  const id = await db.put({ bot: 'kx', wake: true });
  await advance(t, FAST.pollMs);
  assert.deepEqual(chief, { settled: true, value: { code: 2, stderr: `${hintText('chief', 1)}\n` } }, 'chief/home\'s waiter wakes at its next poll');
  await advance(t, 15 * FAST.pollMs, FAST.pollMs);
  assert.equal(boss.settled, false, 'boss/home\'s waiter still waits');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-chief' }], 'claimed for chief/home\'s chat only');
});

test('the tool server follows a change of config.json fallback from boss to chief while it runs: chief/home\'s chat gets the hint and reads the notice, boss/home\'s chat neither', T, async (t) => {
  const { ctx, srv, db, prompt } = await world(t, { config: { fallback: 'boss' } });
  await whoamiAs(ctx, srv, 'chat-boss', 'boss');
  await whoamiAs(ctx, srv, 'chat-chief', 'chief');
  writeFallback(ctx, 'chief');
  const body = 'BODY-for-kx after the change';
  const id = await db.put({ bot: 'kx', body });

  assert.equal(await prompt('chat-boss'), '', 'no hint for boss/home');
  assert.equal(await prompt('chat-chief'), promptHint('chief', 1), 'the hint goes to chief/home');
  const bossInbox = await textAs(ctx, srv, 'chat-boss', 'inbox', {});
  assert.ok(!bossInbox.includes(body), `boss/home's chat does not read it: ${bossInbox}`);
  assert.equal(db.stateOf(id), 'unread');
  const chiefInbox = await textAs(ctx, srv, 'chat-chief', 'inbox', {});
  assert.ok(chiefInbox.includes(body), `chief/home's chat, which got the hint, reads it: ${chiefInbox}`);
  assert.equal(db.stateOf(id), 'read');
});

// Spec scenario "No fallback chat either". chat-1 holds kq/home, so at its lifetime end its waiter gives the renewal line, not a hint.
test('a notice for a bot nobody set up, with no fallback chat either, tells no chat and stays unread', T, async (t) => {
  const { RENEW_LINE } = await plugin();
  const { ctx, srv, db, prompt, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  const id = await db.put({ bot: 'kx', wake: true });
  assert.equal(await prompt('chat-1'), '');
  await srv.end();
  holdClock(t);
  // Its lifetime is 300 ms: it still waits 1 ms before the end of it (no wake
  // at any poll before), and ends with the last ms.
  const w = await endsIn(t, follow(waiter('chat-1', W3, { lifetimeMs: 300 })), 300, FAST.pollMs);
  assert.deepEqual(w, { code: 2, stderr: `${RENEW_LINE}\n` }, 'no wake for the notice: only the home renewal');
  assert.deepEqual(db.announced(), []);
  assert.equal(db.stateOf(id), 'unread');
});

// ============================================================ the waiter's read under its lock

// The waiter reads the
// chat's identity and claims inside one write transaction. It calls the
// injected isAlive inside that transaction: there, a write from another
// connection with a zero busy timeout gets SQLITE_BUSY.
test('the waiter reads the chat\'s identity and claims inside one write transaction', T, async (t) => {
  const { ctx, srv, db, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  const probe = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  ctx.s.onCleanup(() => probe.close());
  const seen = [];
  const tryWrite = () => {
    try {
      probe.exec('BEGIN IMMEDIATE');
      probe.exec('ROLLBACK');
      return 'write-possible';
    } catch (error) {
      const code = error.errcode & 0xff;
      if (code === 5 || code === 6) return 'busy';
      throw error;
    }
  };
  await srv.end();
  holdClock(t);
  const running = follow(waiter('chat-1', W1, { isAlive: () => { seen.push(tryWrite()); return true; } }));
  await armed(db, { 'chat-1': W1 }, 'the waiter arms');
  await advance(t, 10 * FAST.pollMs, FAST.pollMs);
  assert.equal(running.settled, false);
  await db.put({ wake: true });
  await advance(t, FAST.pollMs);
  assert.deepEqual(running, { settled: true, value: { code: 2, stderr: `${hintText('kq', 1)}\n` } }, 'its next poll wakes it');
  assert.ok(seen.length > 0, 'the waiter called isAlive');
  assert.deepEqual([...new Set(seen)], ['busy'], 'every isAlive call came inside a write transaction');
  assertNoBody(JSON.stringify(seen), db.bodies());
});
