// Tests of "A name that moves is said on both sides": core/chats.js setChat
// (since) and lastMoveAway, core/tools.js createTools({ readChatsLog }), and
// core/tool-server.js chatsLogReader.
// Written from the requirement, not from the code: spec identity-and-friends
// "A name that moves is said on both sides" (openspec/changes/
// hand-over-jobs-with-trust-per-friend/specs/identity-and-friends/spec.md),
// every scenario but the Orca one (test/plugins/name-moves-servers.test.js);
// harness-plugins "An answer fits the chat that asked" for the chat that lost
// its name; design decisions 39, 41 and 42 of that change.
//
// The store is real, under <repo>/.tmp. The new exports are read from module
// namespaces, so a missing one fails each test that needs it, by name.

process.env.TZ = 'UTC'; // localTime gives the local time

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as chats from '../../core/chats.js';
import * as toolServer from '../../core/tool-server.js';
import { createTools } from '../../core/tools.js';
import { localTime } from '../../core/sent.js';
import { listUnread } from '../../core/notices.js';
import * as receive from '../../core/receive.js';
import { scratch } from './helpers/procs.js';
import { A, B, T0, MINUTE, HOUR, certs, notice, setup, fakePubSub } from './helpers/messages.js';
import { idText, befriendOn } from './helpers/peers.js';

const T = { timeout: 30_000 };
const ADDRESS_A = 'owner/mac-a/claude-code';
const ACCOUNT_A = 'a-msg@my-gcp-project.iam.gserviceaccount.com';

// Chat ids as a harness gives them (Claude Code session ids).
const C1 = '0b7f9a52-6c1e-4d0b-8f3e-000000000d01';
const C2 = '0b7f9a52-6c1e-4d0b-8f3e-000000000d02';
const C3 = '0b7f9a52-6c1e-4d0b-8f3e-000000000d03';

// T0 is 2027-01-15 08:00 UTC.
const NINE = T0 + HOUR; // 09:00
const at = (hh, mm = 0) => T0 + (hh - 8) * HOUR + mm * MINUTE;
const iso = (ms) => new Date(ms).toISOString();
const moveLine = (ms, pair, from, to) => `${iso(ms)} ${pair} moved from chat ${from} to chat ${to}`;

// The texts of the requirement (exact).
const tookText = (pair, old, since) =>
  `${pair} was held by chat ${old} since ${localTime(since)}. It now belongs to this chat, and chat ${old} receives nothing under it any more.`;
const lostText = (pair, to, when) => `${pair} moved from this chat to chat ${to} at ${localTime(when)}.`;
const NO_INBOX = 'this chat has no name, so it has no inbox.';

// Words that would send the chat to a step to take a name.
function assertNoHint(text, what) {
  assert.doesNotMatch(text, /\bwhoami\b/i, `${what} names whoami: ${text}`);
  assert.doesNotMatch(text, /\b(?:set|take|choose|pick|give)\b[^.\n]*\bname\b/i, `${what} says to take a name: ${text}`);
}

// A's store and its tools; `logs` keeps the lines that log() got, and
// readChatsLog (unless given, or set to undefined) gives them back as chats.log
// would hold them. clock.now is moved by the test.
function home(t, { acquire = false, readChatsLog = 'logs', ...over } = {}) {
  const ctx = setup(t, { prefix: 'name-moves-', acquire });
  const logs = [];
  const clock = { now: T0 + 3 * HOUR };
  const options = {
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    robot: null,
    submitTimeoutMs: 3000,
    pollMs: 10,
    kick: () => {},
    clock: () => clock.now,
    log: (line) => logs.push(line),
    ...over,
  };
  if (readChatsLog === 'logs') options.readChatsLog = () => logs.map((l) => `${l}\n`).join('');
  else if (readChatsLog !== undefined) options.readChatsLog = readChatsLog;
  const tools = createTools(options);
  return { ...ctx, tools, logs, clock };
}

// The chat `chat` takes (bot, name) at `now`, as an earlier whoami did.
function hold(store, chat, bot, name = 'home', now = NINE) {
  assert.equal(chats.setChat(store, { chat, bot, name, now }).status, 'set', `set-up: ${chat} holds ${bot}/${name}`);
}
const setAtOf = (store, chat) => store.db.prepare('SELECT set_at FROM chats WHERE chat_id = ?').get(chat)?.set_at ?? null;

// The `at` of a move line that log() got.
function timeOfLine(line) {
  const m = /^(\S+) /.exec(line ?? '');
  assert.ok(m, `a move line was logged: ${line}`);
  const ms = Date.parse(m[1]);
  assert.ok(Number.isFinite(ms), `the line starts with an ISO time: ${line}`);
  return ms;
}

async function deliver(ctx, messages, now) {
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: `inbox-${idText(A.id)}`,
    identity: A,
    batch: messages.map((m) => m.pulled),
    now,
    certs,
  });
  for (const r of out.results) assert.equal(r.result, 'stored', `set-up: stored (${JSON.stringify(r)})`);
}

// Today's answers, from a store on which no name ever moved.
async function todays(t, calls) {
  const { tools } = home(t, { readChatsLog: undefined });
  const out = {};
  for (const [key, tool, args, chat] of calls) out[key] = await tools[tool](args, { chat });
  return out;
}

const TABLES = ['outbox', 'messages', 'pending', 'sent', 'announced', 'refused'];
const rowsOf = (store) => Object.fromEntries(TABLES.map((name) => [name, store.db.prepare(`SELECT * FROM ${name}`).all().map((r) => ({ ...r }))]));

// ============================================================ setChat

test('setChat gives since, the set_at of the old row, when a pair moves; the log line is written as before', T, (t) => {
  const { store } = setup(t, { prefix: 'name-moves-', acquire: false });
  const lines = [];
  hold(store, C1, 'kq', 'home', NINE);
  const r = chats.setChat(store, { chat: C2, bot: 'kq', now: at(11), log: (l) => lines.push(l) });
  assert.deepEqual(r, { status: 'set', moved: C1, since: NINE });
  assert.deepEqual(lines, [moveLine(at(11), 'kq/home', C1, C2)]);
  // A named pair, back again: since is when C2 took it.
  hold(store, C3, 'kq', 'review', at(10));
  assert.deepEqual(chats.setChat(store, { chat: C1, bot: 'kq', name: 'review', now: at(12) }), { status: 'set', moved: C3, since: at(10) });
});

test('setChat gives moved null and since null for a fresh pair, for the same pair again and for a refusal', T, (t) => {
  const { store } = setup(t, { prefix: 'name-moves-', acquire: false });
  assert.deepEqual(chats.setChat(store, { chat: C1, bot: 'kq', now: NINE }), { status: 'set', moved: null, since: null });
  assert.deepEqual(chats.setChat(store, { chat: C1, bot: 'kq', now: at(10) }), { status: 'same', moved: null, since: null });
  assert.deepEqual(chats.setChat(store, { chat: C1, bot: 'qa', now: at(10) }), { status: 'refused', moved: null, since: null });
});

// ============================================================ lastMoveAway

test('lastMoveAway gives the last line that moves a pair away from the chat, as { at, bot, name, to }', () => {
  const text = [
    moveLine(at(9), 'kq/home', 'a', 'b'),
    moveLine(at(9, 30), 'kq/review', 'ab', 'a'), // to a, not away from a
    'not a move line at all',
    moveLine(at(10), 'qa/home', 'a', 'c'),
    moveLine(at(10, 30), 'kq/x', 'b', 'a'), // to a
    moveLine(at(11), 'kq/home', 'xa', 'd'), // away from xa, not from a
    '',
  ].join('\n');
  assert.deepEqual(chats.lastMoveAway(text, 'a'), { at: at(10), bot: 'qa', name: 'home', to: 'c' });
  assert.deepEqual(chats.lastMoveAway(text, 'ab'), { at: at(9, 30), bot: 'kq', name: 'review', to: 'a' });
  assert.deepEqual(chats.lastMoveAway(text, 'b'), { at: at(10, 30), bot: 'kq', name: 'x', to: 'a' });
  assert.deepEqual(chats.lastMoveAway(text, 'xa'), { at: at(11), bot: 'kq', name: 'home', to: 'd' });
  assert.equal(chats.lastMoveAway(text, 'c'), null, 'only a move to c');
  assert.equal(chats.lastMoveAway(text, 'x'), null, 'no prefix or suffix match');
  // The last line wins, also without a final newline.
  assert.deepEqual(chats.lastMoveAway(`${moveLine(at(9), 'kq/home', 'a', 'b')}\n${moveLine(at(12), 'kq/home', 'a', 'e')}`, 'a'), { at: at(12), bot: 'kq', name: 'home', to: 'e' });
});

test('lastMoveAway gives null for an empty text, a text that is not a string, and lines that are not well formed', () => {
  for (const text of ['', '\n\n', undefined, null, 5, Buffer.from(moveLine(at(9), 'kq/home', 'a', 'b')), { text: 'x' }]) {
    assert.equal(chats.lastMoveAway(text, 'a'), null, JSON.stringify(text));
  }
  const malformed = [
    `yesterday kq/home moved from chat a to chat b`,
    `${iso(at(9))} kq-home moved from chat a to chat b`,
    `${iso(at(9))} kq/home moved from chat a`,
    `${iso(at(9))} kq/home went from chat a to chat b`,
    `kq/home moved from chat a to chat b`,
  ].join('\n');
  assert.equal(chats.lastMoveAway(malformed, 'a'), null);
  // A well formed line among them is found.
  assert.deepEqual(chats.lastMoveAway(`${malformed}\n${moveLine(at(9), 'kq/home', 'a', 'b')}\n${malformed}`, 'a'), { at: at(9), bot: 'kq', name: 'home', to: 'b' });
});

// Review of the change, 2026-12-25: a damaged chats.log never puts junk into an answer.
test('lastMoveAway reads a CRLF chats.log as an LF one: the \\r is not part of the line', () => {
  const lines = [moveLine(at(9), 'kq/home', 'c1', 'c2'), moveLine(at(10), 'qa/home', 'c1', 'c3')];
  const want = { at: at(10), bot: 'qa', name: 'home', to: 'c3' };
  assert.deepEqual(chats.lastMoveAway(`${lines.join('\r\n')}\r\n`, 'c1'), want, 'CRLF with a final CRLF');
  assert.deepEqual(chats.lastMoveAway(lines.join('\r\n'), 'c1'), want, 'CRLF without a final CRLF');
  assert.deepEqual(chats.lastMoveAway(`${lines.join('\r\n')}\r\n`, 'c2'), null, 'a move to c2 is no move away from it');
});

const GOOD = moveLine(at(9), 'kq/home', 'c1', 'c2');
const GOOD_MOVE = { at: at(9), bot: 'kq', name: 'home', to: 'c2' };
const T10 = iso(at(10));
// Lines that move a pair away from c1, each not exactly the form Heyfleet writes.
const DAMAGED = [
  ['a to id of only spaces', `${T10} qa/home moved from chat c1 to chat    `],
  ['a to id followed by NUL', `${T10} qa/home moved from chat c1 to chat c3\x00`],
  ['a to id followed by ESC [31m', `${T10} qa/home moved from chat c1 to chat c3\x1b[31m`],
  ['a to id with a tab', `${T10} qa/home moved from chat c1 to chat c3\tx`],
  ['a to id of 201 characters', `${T10} qa/home moved from chat c1 to chat ${'x'.repeat(201)}`],
  ['an empty to id', `${T10} qa/home moved from chat c1 to chat `],
  ['a half-written line run together with the next move', `${T10} kq/home moved from chat c1 to chat ${iso(at(11))} qa/home moved from chat c4 to chat c3`],
  ['a time of 1', `1 qa/home moved from chat c1 to chat c3`],
  ['a time of 2027', `2027 qa/home moved from chat c1 to chat c3`],
  ['a time without milliseconds', `2027-01-15T10:00:00Z qa/home moved from chat c1 to chat c3`],
  ['a time with an offset', `2027-01-15T10:00:00.000+00:00 qa/home moved from chat c1 to chat c3`],
  ['a bot in capitals', `${T10} QA/home moved from chat c1 to chat c3`],
  ['a name of 33 characters', `${T10} qa/${'n'.repeat(33)} moved from chat c1 to chat c3`],
  ['a space before the line', ` ${T10} qa/home moved from chat c1 to chat c3`],
  ['a space after the line', `${T10} qa/home moved from chat c1 to chat c3 `],
  ['two spaces between parts', `${T10} qa/home moved from chat c1  to chat c3`],
];

test('lastMoveAway skips a line that is not exactly the form Heyfleet writes, and gives the earlier good line for the chat', () => {
  for (const [what, line] of DAMAGED) {
    assert.equal(chats.lastMoveAway(`${line}\n`, 'c1'), null, `${what}: skipped alone`);
    assert.deepEqual(chats.lastMoveAway(`${GOOD}\n${line}\n`, 'c1'), GOOD_MOVE, `${what}: the good line before it is given`);
    assert.deepEqual(chats.lastMoveAway(`${GOOD}\r\n${line}\r\n`, 'c1'), GOOD_MOVE, `${what}, CRLF: the good line before it is given`);
  }
  assert.equal(chats.lastMoveAway(`${DAMAGED[6][1]}\n`, 'c4'), null, 'the run-together line is no move away from c4 either');
  // Contrast: ids at the edges of the shape are read.
  const edge = 'A.b_c:d@e-9';
  const long = 'y'.repeat(200);
  assert.deepEqual(chats.lastMoveAway(`${moveLine(at(10), 'qa/home', edge, long)}\n`, edge), { at: at(10), bot: 'qa', name: 'home', to: long });
  assert.deepEqual(chats.lastMoveAway(`${moveLine(at(10), `${'b'.repeat(32)}/-`, long, edge)}\n`, long), { at: at(10), bot: 'b'.repeat(32), name: '-', to: edge });
});

test('lastMoveAway never matches a chat id passed in that is not of the id shape', () => {
  const long = 'x'.repeat(201);
  const text = [GOOD, `${T10} qa/home moved from chat ${long} to chat c3`, `${T10} qa/home moved from chat c1 to chat c3`].join('\n');
  for (const chat of ['', ' ', 'c1 ', ' c1', 'c1\x00', 'c1\r', 'c\t1', long, undefined, null, 5]) {
    assert.equal(chats.lastMoveAway(text, chat), null, JSON.stringify(chat));
  }
  assert.deepEqual(chats.lastMoveAway(text, 'c1'), { at: at(10), bot: 'qa', name: 'home', to: 'c3' }, 'contrast: c1 itself is matched');
});

test('chatsLog writes and chatsLogReader reads the same chats.log: the move setChat logged is found by lastMoveAway', T, (t) => {
  const { store } = setup(t, { prefix: 'name-moves-', acquire: false });
  const dir = scratch(t, 'name-moves-dir-').dir;
  hold(store, C1, 'kq', 'home', NINE);
  chats.setChat(store, { chat: C2, bot: 'kq', now: at(11), log: toolServer.chatsLog(dir) });
  assert.equal(typeof toolServer.chatsLogReader, 'function', 'core/tool-server.js exports chatsLogReader');
  const text = toolServer.chatsLogReader(dir)();
  assert.equal(text, fs.readFileSync(path.join(dir, 'chats.log'), 'utf8'));
  assert.deepEqual(chats.lastMoveAway(text, C1), { at: at(11), bot: 'kq', name: 'home', to: C2 });
});

// ============================================================ the chat that takes the name

// spec scenario "The name moves".
test('The name moves: chat 2 takes kq/home that chat 1 held since 09:00, and its answer adds the line naming chat 1 and 09:00', T, async (t) => {
  const { store, tools } = home(t);
  hold(store, C1, 'kq', 'home', NINE);
  const out = await tools.whoami({ bot: 'kq' }, { chat: C2 });
  const today = (await todays(t, [['took', 'whoami', { bot: 'kq' }, C2]])).took;
  assert.equal(out.status, 'set');
  assert.equal(out.text, `${today.text}\n${tookText('kq/home', C1, NINE)}`);
  assert.ok(out.text.endsWith(`kq/home was held by chat ${C1} since 2027-01-15 09:00. It now belongs to this chat, and chat ${C1} receives nothing under it any more.`), out.text);
  assert.deepEqual(chats.chatIdentity(store, C2), { bot: 'kq', name: 'home' });
  assert.equal(chats.chatIdentity(store, C1), null);
});

test('a move of a named pair: chat 2 takes kq/review, and both sides name kq/review', T, async (t) => {
  const { store, tools, logs } = home(t);
  hold(store, C1, 'kq', 'review', NINE);
  const out = await tools.whoami({ bot: 'kq', chat: 'review' }, { chat: C2 });
  const today = await todays(t, [['took', 'whoami', { bot: 'kq', chat: 'review' }, C2]]);
  assert.equal(out.text, `${today.took.text}\n${tookText('kq/review', C1, NINE)}`);
  const lost = await tools.inbox({}, { chat: C1 });
  assert.equal(lost.text, `${NO_INBOX} ${lostText('kq/review', C2, timeOfLine(logs[0]))}`);
});

// ============================================================ the chat that lost it

// spec scenario "The chat that lost it asks".
test('The chat that lost it asks: inbox and whoami without a name add where kq/home went and when, on every call, and inbox marks nothing read', T, async (t) => {
  const ctx = home(t, { acquire: true });
  befriendOn(ctx.store, A, B);
  const { tools, store, logs, clock } = ctx;
  hold(store, C1, 'kq', 'home', NINE);
  await tools.whoami({ bot: 'kq' }, { chat: C2 });
  assert.equal(logs.length, 1, `set-up: one move line: ${JSON.stringify(logs)}`);
  const when = timeOfLine(logs[0]);
  await deliver(ctx, [notice({ n: 1, wake: true, created: clock.now, expires: clock.now + HOUR })], clock.now);
  const today = await todays(t, [['whoami', 'whoami', {}, C1]]);
  for (let call = 1; call <= 2; call += 1) {
    const inbox = await tools.inbox({}, { chat: C1 });
    assert.equal(inbox.status, 'no-identity');
    assert.deepEqual(inbox.notices, []);
    assert.equal(inbox.text, `this chat has no name, so it has no inbox. kq/home moved from this chat to chat ${C2} at ${localTime(when)}.`, `inbox, call ${call}`);
    const who = await tools.whoami({}, { chat: C1 });
    assert.equal(who.identity, null);
    assert.equal(who.text, `${today.whoami.text}\n${lostText('kq/home', C2, when)}`, `whoami, call ${call}`);
  }
  assert.equal(listUnread(store, { chat: C2, now: clock.now }).length, 1, 'the notice for kq/home is still unread for chat 2');
});

test('what the lost chat is told comes from the last line of chats.log that moves a pair away from it, with that time and chat', T, async (t) => {
  const log = [
    moveLine(at(10), 'kq/home', C1, C2),
    moveLine(at(10, 30), 'kq/review', C3, C1),
    moveLine(at(12, 15), 'qa/home', C1, C3),
    moveLine(at(12, 45), 'qa/home', C3, C2),
  ].join('\n') + '\n';
  const { tools } = home(t, { readChatsLog: () => log });
  const inbox = await tools.inbox({}, { chat: C1 });
  assert.equal(inbox.text, `${NO_INBOX} qa/home moved from this chat to chat ${C3} at 2027-01-15 12:15.`);
  const today = await todays(t, [['whoami', 'whoami', {}, C1]]);
  assert.equal((await tools.whoami({}, { chat: C1 })).text, `${today.whoami.text}\nqa/home moved from this chat to chat ${C3} at 2027-01-15 12:15.`);
});

// spec scenario "Taken back on the user's word".
test("Taken back on the user's word: chat 1 takes kq/home back, its answer names chat 2 and since when, and chat 2 is then told as chat 1 was", T, async (t) => {
  const { store, tools, logs, clock } = home(t);
  hold(store, C1, 'kq', 'home', NINE);
  clock.now = at(10);
  await tools.whoami({ bot: 'kq' }, { chat: C2 });
  const since = setAtOf(store, C2);
  assert.equal(typeof since, 'number', 'set-up: chat 2 has a set_at');
  clock.now = at(13);
  const back = await tools.whoami({ bot: 'kq' }, { chat: C1 });
  const today = await todays(t, [['took', 'whoami', { bot: 'kq' }, C1], ['whoami', 'whoami', {}, C2]]);
  assert.equal(back.status, 'set');
  assert.equal(back.text, `${today.took.text}\n${tookText('kq/home', C2, since)}`);
  assert.deepEqual(chats.chatIdentity(store, C1), { bot: 'kq', name: 'home' });
  assert.equal(logs.length, 2, `two move lines: ${JSON.stringify(logs)}`);
  const when = timeOfLine(logs[1]);
  const inbox = await tools.inbox({}, { chat: C2 });
  assert.equal(inbox.status, 'no-identity');
  assert.equal(inbox.text, `${NO_INBOX} ${lostText('kq/home', C1, when)}`);
  assert.equal((await tools.whoami({}, { chat: C2 })).text, `${today.whoami.text}\n${lostText('kq/home', C1, when)}`);
  // Chat 1 holds the name again: it is told nothing of the old move.
  const mine = await tools.whoami({}, { chat: C1 });
  assert.ok(!mine.text.includes('moved from this chat'), mine.text);
});

// ============================================================ no line in the log

// spec scenario "No line in the log".
test('No line in the log: with chats.log missing, unreadable, with lines only for other chats, or no readChatsLog, the answers are today\'s', T, async (t) => {
  const missingDir = scratch(t, 'name-moves-missing-').dir;
  const cases = [
    ['chats.log missing', () => toolServer.chatsLogReader(missingDir)()],
    ['readChatsLog throws', () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); }],
    ['lines only for other chats', () => `${moveLine(at(9), 'kq/home', C2, C3)}\n${moveLine(at(9, 30), 'kq/review', C3, C1)}\nnoise\n`],
    ['no readChatsLog', undefined],
  ];
  const today = await todays(t, [['whoami', 'whoami', {}, C1], ['inbox', 'inbox', {}, C1]]);
  for (const [what, readChatsLog] of cases) {
    const { store, tools } = home(t, { readChatsLog });
    hold(store, C1, 'kq', 'home', NINE);
    chats.setChat(store, { chat: C2, bot: 'kq', now: at(10) }); // a move whose line is not there
    for (let call = 1; call <= 2; call += 1) {
      assert.deepEqual(await tools.inbox({}, { chat: C1 }), today.inbox, `${what}: inbox, call ${call}`);
      assert.deepEqual(await tools.whoami({}, { chat: C1 }), today.whoami, `${what}: whoami, call ${call}`);
    }
  }
});

// Review of the change, 2026-12-25: a damaged chats.log never puts junk into an answer.
test('a damaged line in chats.log leaves the lost chat\'s answers as today\'s, and a CRLF chats.log gives the normal move sentence', T, async (t) => {
  const today = await todays(t, [['whoami', 'whoami', {}, C1], ['inbox', 'inbox', {}, C1]]);
  const damaged = [
    ['a to id followed by ESC [31m', `${T10} kq/home moved from chat ${C1} to chat ${C2}\x1b[31m\n`],
    ['a to id followed by NUL', `${T10} kq/home moved from chat ${C1} to chat ${C2}\x00\n`],
    ['a to id of only spaces', `${T10} kq/home moved from chat ${C1} to chat    \n`],
    ['a half-written line run together with the next move', `${T10} kq/home moved from chat ${C1} to chat ${iso(at(11))} qa/home moved from chat ${C3} to chat ${C2}\n`],
    ['a time of 2027', `2027 kq/home moved from chat ${C1} to chat ${C2}\n`],
  ];
  for (const [what, log] of damaged) {
    const { tools } = home(t, { readChatsLog: () => log });
    assert.deepEqual(await tools.inbox({}, { chat: C1 }), today.inbox, `${what}: inbox`);
    assert.deepEqual(await tools.whoami({}, { chat: C1 }), today.whoami, `${what}: whoami`);
  }
  const { tools } = home(t, { readChatsLog: () => `${moveLine(at(10), 'kq/home', C1, C2)}\r\n` });
  const sentence = `kq/home moved from this chat to chat ${C2} at 2027-01-15 10:00.`;
  const inbox = await tools.inbox({}, { chat: C1 });
  assert.equal(inbox.text, `${NO_INBOX} ${sentence}`);
  const who = await tools.whoami({}, { chat: C1 });
  assert.equal(who.text, `${today.whoami.text}\n${sentence}`);
  for (const text of [inbox.text, who.text]) assert.ok(!text.includes('\r'), `no CR in the answer: ${JSON.stringify(text)}`);
});

// ============================================================ no hint, no message

// harness-plugins "An answer fits the chat that asked", for the chat that lost its name.
test('no answer to the chat that lost its name says to take or set a name, or names whoami', T, async (t) => {
  const { store, tools } = home(t);
  hold(store, C1, 'kq', 'review', NINE);
  await tools.whoami({ bot: 'kq', chat: 'review' }, { chat: C2 });
  for (const [tool, args] of [['inbox', {}], ['whoami', {}]]) {
    const out = await tools[tool](args, { chat: C1 });
    assert.ok(out.text.includes(`moved from this chat to chat ${C2}`), `set-up: ${tool} tells the move: ${out.text}`);
    assertNoHint(out.text, tool);
  }
});

// spec scenario "No question and no message".
test('No question and no message: a move and the answers to both chats add no outbox row and no message, and the name moves in one call', T, async (t) => {
  const { store, tools } = home(t);
  hold(store, C1, 'kq', 'home', NINE);
  const before = rowsOf(store);
  const took = await tools.whoami({ bot: 'kq' }, { chat: C2 });
  assert.equal(took.status, 'set', 'one call takes the name: no question first');
  assert.ok(took.text.includes(`was held by chat ${C1}`), `set-up: the move is told: ${took.text}`);
  await tools.inbox({}, { chat: C1 });
  await tools.whoami({}, { chat: C1 });
  assert.deepEqual(rowsOf(store), before);
  assert.deepEqual(chats.chatIdentity(store, C2), { bot: 'kq', name: 'home' });
});
