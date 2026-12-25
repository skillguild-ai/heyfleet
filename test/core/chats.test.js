// Tests of the chat identity table, core/chats.js.
// Spec: openspec/specs/identity-and-friends/spec.md "A chat's identity, set once with
//   whoami" (scenarios "Persistent chat sets its identity", "Set again in
//   another chat", "Set once"); openspec/specs/message-delivery/spec.md "Routing on the
//   receiving side" (named chat; no chat name or a chat nobody holds; bot
//   nobody set up; only a named chat set up; no fallback chat either);
//   docs/design.md "Chat identity, routing and reply-to (2026-12-19)" (store:
//   table chats; a move deletes the old row and logs one line).
//
// The store is real, under <repo>/.tmp. core/chats.js is new: it is imported
// inside each test, so a missing module fails each test by name.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { scratch } from './helpers/procs.js';
import { T0, MINUTE, HOUR } from './helpers/messages.js';

const chats = () => import('../../core/chats.js');

function store(t) {
  const s = scratch(t, 'issue43-chats-');
  const file = path.join(s.dir, 'store.db');
  const st = openStore(file);
  s.onCleanup(() => st.close());
  return { s, file, store: st };
}

// A log function that keeps its lines.
function logger() {
  const lines = [];
  const log = (line) => lines.push(line);
  return { lines, log };
}

// Two Claude Code session ids, as the hook input gives them.
const CHAT1 = '5f0c2a8e-1b7d-4c1e-9a3f-000000000001';
const CHAT2 = '5f0c2a8e-1b7d-4c1e-9a3f-000000000002';
const CHAT3 = '5f0c2a8e-1b7d-4c1e-9a3f-000000000003';

// ============================================================ setChat

// spec "Persistent chat sets its identity": whoami with bot kq and no chat name holds kq/home.
test('setChat with a bot and no name: set, the chat holds (bot, home), nothing moved, nothing logged', async (t) => {
  const { setChat, chatIdentity } = await chats();
  const { store: st } = store(t);
  const { lines, log } = logger();
  assert.equal(chatIdentity(st, CHAT1), null, 'set-up: no identity yet');
  assert.deepEqual(setChat(st, { chat: CHAT1, bot: 'kq', now: T0, log }), { status: 'set', moved: null, since: null });
  assert.deepEqual(chatIdentity(st, CHAT1), { bot: 'kq', name: 'home' });
  assert.deepEqual(lines, []);
});

test('setChat with a chat name holds that name', async (t) => {
  const { setChat, chatIdentity } = await chats();
  const { store: st } = store(t);
  assert.deepEqual(setChat(st, { chat: CHAT1, bot: 'kq', name: 'review', now: T0 }), { status: 'set', moved: null, since: null });
  assert.deepEqual(chatIdentity(st, CHAT1), { bot: 'kq', name: 'review' });
});

test('setChat of the same pair again: same, nothing changes, nothing logged', async (t) => {
  const { setChat, chatIdentity } = await chats();
  const { store: st } = store(t);
  const { lines, log } = logger();
  setChat(st, { chat: CHAT1, bot: 'kq', now: T0, log });
  assert.deepEqual(setChat(st, { chat: CHAT1, bot: 'kq', name: 'home', now: T0 + MINUTE, log }), { status: 'same', moved: null, since: null });
  assert.deepEqual(setChat(st, { chat: CHAT1, bot: 'kq', now: T0 + 2 * MINUTE, log }), { status: 'same', moved: null, since: null });
  assert.deepEqual(chatIdentity(st, CHAT1), { bot: 'kq', name: 'home' });
  assert.deepEqual(lines, []);
});

// spec "Set once": a chat holding kq/home calls whoami with bot qa: refused, it still holds kq/home.
test('Set once: setChat with another pair from a chat that holds one is refused, and the chat keeps its pair', async (t) => {
  const { setChat, chatIdentity, routeChat } = await chats();
  const { store: st } = store(t);
  const { lines, log } = logger();
  setChat(st, { chat: CHAT1, bot: 'kq', now: T0, log });
  for (const [bot, name] of [['qa', 'home'], ['kq', 'review'], ['qa', 'review']]) {
    assert.deepEqual(setChat(st, { chat: CHAT1, bot, name, now: T0 + MINUTE, log }), { status: 'refused', moved: null, since: null }, `${bot}/${name}`);
  }
  assert.deepEqual(chatIdentity(st, CHAT1), { bot: 'kq', name: 'home' });
  // The refused pairs were not taken: nobody holds qa/home or kq/review.
  assert.deepEqual(routeChat(st, { bot: 'qa' }), { chat: null, via: null });
  assert.deepEqual(routeChat(st, { bot: 'kq', chat: 'review' }), { chat: CHAT1, via: 'home' });
  assert.deepEqual(lines, []);
});

// spec "Set again in another chat": chat 2 takes kq/home; chat 1 holds nothing; one line logged.
test('Set again in another chat: the pair moves, the old chat holds nothing, moved names it, one line logged naming the pair and both chats', async (t) => {
  const { setChat, chatIdentity } = await chats();
  const { store: st } = store(t);
  const { lines, log } = logger();
  setChat(st, { chat: CHAT1, bot: 'kq', now: T0, log });
  assert.deepEqual(setChat(st, { chat: CHAT2, bot: 'kq', now: T0 + MINUTE, log }), { status: 'set', moved: CHAT1, since: T0 });
  assert.equal(chatIdentity(st, CHAT1), null);
  assert.deepEqual(chatIdentity(st, CHAT2), { bot: 'kq', name: 'home' });
  assert.equal(lines.length, 1, `one line: ${JSON.stringify(lines)}`);
  assert.equal(typeof lines[0], 'string');
  assert.ok(!lines[0].includes('\n'), 'a single line');
  for (const part of ['kq', 'home', CHAT1, CHAT2]) assert.ok(lines[0].includes(part), `the line names ${part}: ${lines[0]}`);
});

test('a moved named pair: only that pair moves; the old chat may then take another pair', async (t) => {
  const { setChat, chatIdentity } = await chats();
  const { store: st } = store(t);
  setChat(st, { chat: CHAT1, bot: 'kq', name: 'review', now: T0 });
  setChat(st, { chat: CHAT3, bot: 'kq', now: T0 });
  assert.deepEqual(setChat(st, { chat: CHAT2, bot: 'kq', name: 'review', now: T0 + 1 }), { status: 'set', moved: CHAT1, since: T0 });
  assert.deepEqual(chatIdentity(st, CHAT3), { bot: 'kq', name: 'home' }, 'kq/home stays where it was');
  assert.equal(chatIdentity(st, CHAT1), null);
  assert.deepEqual(setChat(st, { chat: CHAT1, bot: 'qa', now: T0 + 2 }), { status: 'set', moved: null, since: null }, 'a chat with no identity again sets one');
  assert.deepEqual(chatIdentity(st, CHAT1), { bot: 'qa', name: 'home' });
});

test('two bots may each have a home chat, and one bot a home and a named chat, at once', async (t) => {
  const { setChat, chatIdentity } = await chats();
  const { store: st } = store(t);
  assert.equal(setChat(st, { chat: CHAT1, bot: 'kq', now: T0 }).status, 'set');
  assert.equal(setChat(st, { chat: CHAT2, bot: 'qa', now: T0 }).status, 'set');
  assert.equal(setChat(st, { chat: CHAT3, bot: 'kq', name: 'review', now: T0 }).status, 'set');
  assert.deepEqual(
    [CHAT1, CHAT2, CHAT3].map((c) => chatIdentity(st, c)),
    [{ bot: 'kq', name: 'home' }, { bot: 'qa', name: 'home' }, { bot: 'kq', name: 'review' }],
  );
});

test('setChat is committed when it returns: another connection sees the identity', async (t) => {
  const { setChat, chatIdentity } = await chats();
  const { s, file, store: st } = store(t);
  setChat(st, { chat: CHAT1, bot: 'kq', now: T0 });
  const other = openStore(file);
  s.onCleanup(() => other.close());
  assert.deepEqual(chatIdentity(other, CHAT1), { bot: 'kq', name: 'home' });
});

// setChat throws TypeError on a missing chat or a bot/name not matching [a-z0-9-]{1,32}.
test('setChat throws TypeError on a missing chat, a bad bot or a bad name, and sets nothing', async (t) => {
  const { setChat, chatIdentity, routeChat } = await chats();
  const { store: st } = store(t);
  const cases = [
    ...[undefined, null, '', 7].map((chat) => [`chat ${JSON.stringify(chat)}`, { chat, bot: 'kq' }]),
    ...[undefined, '', 'KQ', 'kq/x', 'k q', 'k_q', 'kö', 'a'.repeat(33), 'kq\n', 3].map((bot) => [`bot ${JSON.stringify(bot)}`, { chat: CHAT1, bot }]),
    ...['', 'Home', 'ho me', 'x/y', 'a'.repeat(33), 'home\n', 5].map((name) => [`name ${JSON.stringify(name)}`, { chat: CHAT1, bot: 'kq', name }]),
  ];
  for (const [what, args] of cases) {
    assert.throws(() => setChat(st, { ...args, now: T0 }), TypeError, what);
  }
  assert.equal(chatIdentity(st, CHAT1), null);
  assert.deepEqual(routeChat(st, { bot: 'kq' }), { chat: null, via: null });
  // contrast: names at the edges of the rule are taken
  assert.equal(setChat(st, { chat: CHAT1, bot: 'z9-'.repeat(10) + 'ab', name: '-', now: T0 }).status, 'set');
  assert.equal(setChat(st, { chat: CHAT2, bot: 'x', name: 'a'.repeat(32), now: T0 }).status, 'set');
});

// ============================================================ chatIdentity

test('chatIdentity of a chat nobody set up is null; any non-empty string is a chat id', async (t) => {
  const { setChat, chatIdentity } = await chats();
  const { store: st } = store(t);
  assert.equal(chatIdentity(st, 'never-seen'), null);
  const odd = 'thread 019b2e3a/ÄÖ:with spaces';
  setChat(st, { chat: odd, bot: 'kq', now: T0 });
  assert.deepEqual(chatIdentity(st, odd), { bot: 'kq', name: 'home' });
  assert.equal(chatIdentity(st, 'thread 019b2e3a'), null, 'no prefix match');
});

// ============================================================ routeChat

function held(st, setChat, pairs) {
  for (const [chat, bot, name = 'home'] of pairs) assert.equal(setChat(st, { chat, bot, name, now: T0 }).status, 'set', `set-up ${bot}/${name}`);
}

// spec "Named chat": a notice for kq/review goes to the chat holding kq/review, not kq/home.
test('Named chat: routeChat gives the chat holding (bot, chat name), via named', async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  held(st, setChat, [['chat-home', 'kq'], ['chat-review', 'kq', 'review'], ['chat-main', 'main']]);
  assert.deepEqual(routeChat(st, { bot: 'kq', chat: 'review' }), { chat: 'chat-review', via: 'named' });
});

// spec "No chat name, or a chat nobody holds": kq and kq/nobody go to kq/home.
test('No chat name, or a chat name nobody holds: routeChat gives the chat holding (bot, home), via home', async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  held(st, setChat, [['chat-home', 'kq'], ['chat-qa-review', 'qa', 'review'], ['chat-main', 'main']]);
  assert.deepEqual(routeChat(st, { bot: 'kq' }), { chat: 'chat-home', via: 'home' });
  assert.deepEqual(routeChat(st, { bot: 'kq', chat: '' }), { chat: 'chat-home', via: 'home' });
  assert.deepEqual(routeChat(st, { bot: 'kq', chat: 'nobody' }), { chat: 'chat-home', via: 'home' });
  assert.deepEqual(routeChat(st, { bot: 'kq', chat: 'review' }), { chat: 'chat-home', via: 'home' }, "qa's review chat is not kq's");
  assert.deepEqual(routeChat(st, { bot: 'kq', chat: 'home' }), { chat: 'chat-home', via: 'named' }, 'home named outright is a named chat that is held');
});

// spec "Name nobody set up": kx goes to the chat holding main/home (default fallback).
test('Name nobody set up: routeChat gives the chat holding (fallback, home), default main', async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  held(st, setChat, [['chat-kq', 'kq'], ['chat-main', 'main'], ['chat-helper', 'helper']]);
  assert.deepEqual(routeChat(st, { bot: 'kx' }), { chat: 'chat-main', via: 'fallback' });
  assert.deepEqual(routeChat(st, { bot: 'kx', chat: 'review' }), { chat: 'chat-main', via: 'fallback' });
});

// routeChat takes the fallback; the default is 'main'.
test('routeChat takes the fallback name from its fallback option', async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  held(st, setChat, [['chat-boss', 'boss'], ['chat-main', 'main']]);
  assert.deepEqual(routeChat(st, { bot: 'kx', fallback: 'boss' }), { chat: 'chat-boss', via: 'fallback' });
  assert.deepEqual(routeChat(st, { bot: 'kx' }), { chat: 'chat-main', via: 'fallback' }, 'default main');
});

test("routeChat does not fall back to a fallback chat that is not its home", async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  held(st, setChat, [['chat-main-review', 'main', 'review']]);
  assert.deepEqual(routeChat(st, { bot: 'kx' }), { chat: null, via: null });
});

// spec "Only a named chat set up": kq/review held only; kq/review there, bare kq to fallback.
test('Only a named chat set up: the named notice goes to it, the bare one to the fallback', async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  held(st, setChat, [['chat-review', 'kq', 'review'], ['chat-main', 'main']]);
  assert.deepEqual(routeChat(st, { bot: 'kq', chat: 'review' }), { chat: 'chat-review', via: 'named' });
  assert.deepEqual(routeChat(st, { bot: 'kq' }), { chat: 'chat-main', via: 'fallback' });
});

// spec "No fallback chat either": no chat.
test('No fallback chat either: routeChat gives no chat', async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  assert.deepEqual(routeChat(st, { bot: 'kx' }), { chat: null, via: null }, 'an empty table');
  held(st, setChat, [['chat-kq', 'kq']]);
  assert.deepEqual(routeChat(st, { bot: 'kx' }), { chat: null, via: null });
  assert.deepEqual(routeChat(st, { bot: 'kx', chat: 'home' }), { chat: null, via: null });
});

test("a notice for the fallback's own name goes to its home chat via home", async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  held(st, setChat, [['chat-main', 'main'], ['chat-helper', 'helper']]);
  assert.deepEqual(routeChat(st, { bot: 'main' }), { chat: 'chat-main', via: 'home' });
  assert.deepEqual(routeChat(st, { bot: 'helper', fallback: 'helper' }), { chat: 'chat-helper', via: 'home' });
});

// spec "Set up later": the route follows the table as it is now.
test('Set up later: once a chat takes kx/home, routeChat gives it, not the fallback', async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  held(st, setChat, [['chat-main', 'main']]);
  assert.deepEqual(routeChat(st, { bot: 'kx' }), { chat: 'chat-main', via: 'fallback' });
  held(st, setChat, [['chat-kx', 'kx']]);
  assert.deepEqual(routeChat(st, { bot: 'kx' }), { chat: 'chat-kx', via: 'home' });
});

test('after a move, routeChat gives the chat that holds the pair now', async (t) => {
  const { setChat, routeChat } = await chats();
  const { store: st } = store(t);
  held(st, setChat, [[CHAT1, 'kq']]);
  setChat(st, { chat: CHAT2, bot: 'kq', now: T0 + 1 });
  assert.deepEqual(routeChat(st, { bot: 'kq' }), { chat: CHAT2, via: 'home' });
});

// ============================================================ tickets

const HEX32 = /^[0-9a-f]{32}$/;

test('issueTicket gives a fresh 32-character lowercase hex ticket each time; redeemTicket gives its chat once', async (t) => {
  const { issueTicket, redeemTicket } = await chats();
  const { store: st } = store(t);
  const one = issueTicket(st, { chat: CHAT1, now: T0 });
  const two = issueTicket(st, { chat: CHAT1, now: T0 });
  assert.match(one, HEX32);
  assert.match(two, HEX32);
  assert.notEqual(one, two);
  assert.equal(redeemTicket(st, one, { now: T0 + 1 }), CHAT1);
  assert.equal(redeemTicket(st, one, { now: T0 + 2 }), null, 'single use');
  assert.equal(redeemTicket(st, two, { now: T0 + 3 }), CHAT1, 'the other ticket is still good');
});

test('two chats at once: each ticket redeems to its own chat', async (t) => {
  const { issueTicket, redeemTicket } = await chats();
  const { store: st } = store(t);
  const t1 = issueTicket(st, { chat: CHAT1, now: T0 });
  const t2 = issueTicket(st, { chat: CHAT2, now: T0 });
  assert.equal(redeemTicket(st, t2, { now: T0 + 1 }), CHAT2);
  assert.equal(redeemTicket(st, t1, { now: T0 + 1 }), CHAT1);
});

test('a ticket is good for an hour: 1 ms short of an hour it redeems, past the hour it does not', async (t) => {
  const { issueTicket, redeemTicket } = await chats();
  const { store: st } = store(t);
  const early = issueTicket(st, { chat: CHAT1, now: T0 });
  const late = issueTicket(st, { chat: CHAT2, now: T0 });
  assert.equal(redeemTicket(st, early, { now: T0 + HOUR - 1 }), CHAT1);
  assert.equal(redeemTicket(st, late, { now: T0 + HOUR + 1 }), null);
});

test('issuing a ticket deletes tickets older than an hour', async (t) => {
  const { issueTicket, redeemTicket } = await chats();
  const { store: st } = store(t);
  const old = issueTicket(st, { chat: CHAT1, now: T0 });
  const recent = issueTicket(st, { chat: CHAT2, now: T0 + HOUR });
  issueTicket(st, { chat: CHAT3, now: T0 + HOUR + MINUTE });
  // Redeemed with a clock at which it would still be good: it is gone.
  assert.equal(redeemTicket(st, old, { now: T0 + 1 }), null, 'the old ticket was deleted');
  assert.equal(redeemTicket(st, recent, { now: T0 + HOUR + 2 * MINUTE }), CHAT2, 'a ticket under an hour old was kept');
});

test('redeemTicket of an unknown ticket, or of what is not a ticket string, is null', async (t) => {
  const { issueTicket, redeemTicket } = await chats();
  const { store: st } = store(t);
  const real = issueTicket(st, { chat: CHAT1, now: T0 });
  for (const bad of ['0123456789abcdef0123456789abcdef', '', real.toUpperCase(), `${real} `, undefined, null, 42, { ticket: real }, [real]]) {
    assert.equal(redeemTicket(st, bad, { now: T0 + 1 }), null, JSON.stringify(bad));
  }
  assert.equal(redeemTicket(st, real, { now: T0 + 1 }), CHAT1, 'contrast: the real one still redeems');
});

test('a ticket issued on one connection redeems on another (the hook and the tool server are two processes)', async (t) => {
  const { issueTicket, redeemTicket } = await chats();
  const { s, file, store: st } = store(t);
  const ticket = issueTicket(st, { chat: CHAT1, now: T0 });
  const other = openStore(file);
  s.onCleanup(() => other.close());
  assert.equal(redeemTicket(other, ticket, { now: T0 + 1 }), CHAT1);
  assert.equal(redeemTicket(st, ticket, { now: T0 + 2 }), null, 'used up for both');
});
