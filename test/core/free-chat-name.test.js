// Tests for freeing a held chat name in core:
//   - core/chats.js: freeChat, lastChatLoss, updated lastMoveAway
//   - core/notices.js: countOpenJobs (independent of listOpenJobs 7-day cap)
//   - core/tools.js: friends action 'free', pre-delete snapshot counts,
//     routing-tier wording, Orca <bot>/home refusal, freed-chat whoami/inbox
//     answers, immediate reuse with zero remote impact
//   - core/tool-server.js: friends schema and description for 'free'
//
// Spec: openspec/changes/free-chat-name/specs/identity-and-friends/spec.md,
//   openspec/changes/free-chat-name/specs/harness-plugins/spec.md,
//   openspec/changes/free-chat-name/design.md (2026-12-31).
//
// Written by a separate test author against the specification and public
// interface before implementation. Namespace imports are used for modules
// gaining new exports so missing exports fail cleanly on assertions rather
// than crashing module load. Zero real-time timers: fixed timestamps and
// injected clocks only.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as chats from '../../core/chats.js';
import * as notices from '../../core/notices.js';
import * as toolServer from '../../core/tool-server.js';
import * as receive from '../../core/receive.js';
import { createTools } from '../../core/tools.js';
import { inTransaction } from '../../core/store.js';
import { localTime } from '../../core/sent.js';
import { removeFriend, pinnedKeys, pinnedAddress } from '../../core/friends.js';
import { getCard } from '../../core/directory.js';
import { scratch } from './helpers/procs.js';
import { A, B, C, T0, SECOND, MINUTE, HOUR, DAY, certs, notice, setup, fakePubSub } from './helpers/messages.js';
import { idText, befriendOn } from './helpers/peers.js';
import { jobFrom } from './helpers/ends.js';

const T = { timeout: 30_000 };
const ADDRESS_A = 'owner/mac-a/claude-code';
const ADDRESS_ORCA = 'owner/mac-a/orca';
const ACCOUNT_A = 'a-msg@my-gcp-project.iam.gserviceaccount.com';

const C1 = '0b7f9a52-6c1e-4d0b-8f3e-000000000f01';
const C2 = '0b7f9a52-6c1e-4d0b-8f3e-000000000f02';
const C3 = '0b7f9a52-6c1e-4d0b-8f3e-000000000f03';

// T0 is 2027-01-15 08:00 UTC.
const NINE = T0 + HOUR; // 09:00
const at = (hh, mm = 0) => T0 + (hh - 8) * HOUR + mm * MINUTE;
const iso = (ms) => new Date(ms).toISOString();
const moveLine = (ms, pair, from, to) => `${iso(ms)} ${pair} moved from chat ${from} to chat ${to}`;
const freeLine = (ms, pair, chat) => `${iso(ms)} ${pair} freed from chat ${chat}`;
const NO_INBOX = 'this chat has no name, so it has no inbox.';

function requireExport(mod, name, modLabel) {
  assert.equal(typeof mod[name], 'function', `${modLabel} must export ${name}()`);
  return mod[name];
}

function assertNoHint(text, what) {
  assert.doesNotMatch(text, /\bwhoami\b/i, `${what} names whoami: ${text}`);
  assert.doesNotMatch(text, /\b(?:set|take|choose|pick|give)\b[^.\n]*\bname\b/i, `${what} says to take a name: ${text}`);
}

function hold(store, chat, bot, name = 'home', now = NINE) {
  assert.equal(chats.setChat(store, { chat, bot, name, now }).status, 'set', `set-up: ${chat} holds ${bot}/${name}`);
}

function home(t, { acquire = true, address = ADDRESS_A, readChatsLog = 'logs', ...over } = {}) {
  const ctx = setup(t, { prefix: 'free-chat-', acquire });
  const logs = [];
  const clock = { now: T0 + 3 * HOUR };
  const options = {
    store: ctx.store,
    identity: A,
    address,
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

async function todays(t, calls, extra = {}) {
  const { tools } = home(t, { acquire: false, readChatsLog: undefined, ...extra });
  const out = {};
  for (const [key, tool, args, chat] of calls) out[key] = await tools[tool](args, { chat });
  return out;
}

const PRESERVED_TABLES = ['friends', 'cards', 'messages', 'sent', 'outbox', 'audit', 'announced', 'attempts', 'tickets'];
const tableSnapshot = (store) =>
  Object.fromEntries(
    PRESERVED_TABLES.map((name) => [name, store.db.prepare(`SELECT * FROM ${name}`).all().map((r) => ({ ...r }))]),
  );

// ============================================================ freeChat

test('freeChat validates bot and name and throws TypeError on invalid names without touching store or log', T, (t) => {
  const freeChat = requireExport(chats, 'freeChat', 'core/chats.js');
  const { store } = setup(t, { prefix: 'free-chat-', acquire: false });
  hold(store, C1, 'kq', 'home', NINE);
  const logged = [];
  for (const bad of [
    { bot: '' },
    { bot: 'KQ' },
    { bot: 'kq/home' },
    { bot: 'a'.repeat(33) },
    { bot: null },
    { bot: 42 },
    { bot: 'kq', name: '' },
    { bot: 'kq', name: 'HOME' },
    { bot: 'kq', name: 'bad/name' },
    { bot: 'kq', name: 'b'.repeat(33) },
    { bot: 'kq', name: 7 },
  ]) {
    assert.throws(
      () => freeChat(store, { ...bad, now: at(11), log: (l) => logged.push(l) }),
      TypeError,
      `bad args ${JSON.stringify(bad)} must throw TypeError`,
    );
  }
  assert.deepEqual(chats.chatIdentity(store, C1), { bot: 'kq', name: 'home' }, 'row untouched');
  assert.deepEqual(logged, [], 'nothing logged');
});

test('freeChat atomically deletes chats row and claude-code/chat/<id> while preserving wake/waiter rows, tables, and config.json', T, async (t) => {
  const freeChat = requireExport(chats, 'freeChat', 'core/chats.js');
  const ctx = setup(t, { prefix: 'free-chat-', acquire: true });
  const { store, s } = ctx;
  befriendOn(store, A, B);
  hold(store, C1, 'kq', 'home', NINE);
  hold(store, C2, 'qa', 'home', NINE);

  // Seed notice, announcement, attempt, ticket, sent, outbox, audit, and config.json.
  const n1 = notice({ n: 1, toBot: 'kq', wake: true, created: at(9, 30), expires: at(15), body: 'secret-body-for-freeChat' });
  await deliver(ctx, [n1], at(9, 30));
  notices.claimAnnouncements(store, { chat: C1, now: at(9, 31) });
  notices.recordAttempt(store, { messageId: n1.idHex, chat: C1, channel: 'queue' });
  chats.issueTicket(store, { chat: C1, now: at(9, 32) });
  store.audit({ direction: 'in', id: n1.idHex, kind: 'notice', outcome: 'stored' });
  store.db
    .prepare(`INSERT INTO outbox (request_id, kind, payload, status, created) VALUES ('req-1', 'notice', '{}', 'pending', ?)`)
    .run(at(9, 33));
  store.db
    .prepare(`INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat, due, state) VALUES ('sent-1', 'req-1', ?, 'kq', '', ?, 'waiting')`)
    .run(idText(B.id), at(10));

  const configPath = path.join(s.dir, 'config.json');
  const configText = JSON.stringify({ fallback: 'kq', person: 'owner', machine: 'mac-a' }, null, 2) + '\n';
  fs.writeFileSync(configPath, configText);

  // Seed stale Claude process metadata (must be deleted) and all preserved per-chat state keys.
  chats.writeClaudeChat(store, C1, { pid: 41001, local: 'local_c1' });
  chats.writeClaudeChat(store, C2, { pid: 41002, local: 'local_c2' });
  const preservedState = {
    [`codex-wake-chat:${C1}`]: JSON.stringify({ chat: C1, lines: [{ token: 't1', text: 'x', ids: [n1.idHex], at: at(10), queueId: 'sub-1' }] }),
    [`codex-wake-again:${C1}`]: JSON.stringify({ at: at(10) }),
    [`codex-active:${C1}`]: String(at(10)),
    [`copilot-wake-chat:${C1}`]: JSON.stringify({ chat: C1, wakes: [{ token: 'w1', ids: [n1.idHex], at: at(10), waits: true }] }),
    [`copilot-wake-again:${C1}`]: JSON.stringify({ at: at(10) }),
    [`claude-code/waiter/${C1}`]: JSON.stringify({ pid: 42001, until: at(20) }),
    'claude-code/reopen/local_c1': JSON.stringify({ at: at(9) }),
    [`codex-untold:${n1.idHex}:${C1}`]: JSON.stringify({ kind: 'not-queued', at: at(10) }),
    [`claude-code/chat/${C2}`]: store.getState(`claude-code/chat/${C2}`),
  };
  for (const [key, value] of Object.entries(preservedState)) store.setState(key, value);

  const tablesBefore = tableSnapshot(store);
  const logged = [];
  const res = freeChat(store, { bot: 'kq', now: at(11), log: (line) => logged.push(line) });

  const wantLog = freeLine(at(11), 'kq/home', C1);
  assert.deepEqual(res, { status: 'freed', chat: C1, since: NINE, logLine: wantLog });
  assert.deepEqual(logged, [wantLog], 'log callback invoked once with freed line');
  assert.equal(chats.chatIdentity(store, C1), null, 'freed chat row deleted');
  assert.deepEqual(chats.chatIdentity(store, C2), { bot: 'qa', name: 'home' }, 'other chat row untouched');
  assert.equal(store.getState(`claude-code/chat/${C1}`), null, 'stale claude-code/chat/<id> deleted');
  for (const [key, value] of Object.entries(preservedState)) {
    assert.equal(store.getState(key), value, `preserved state key ${key}`);
  }
  assert.deepEqual(tableSnapshot(store), tablesBefore, 'all other tables untouched');
  assert.equal(fs.readFileSync(configPath, 'utf8'), configText, 'config.json untouched');
});

test('freeChat handles not-held, rejectHomeKey (home-chat), and expectedChat (changed) without modifying anything or logging', T, (t) => {
  const freeChat = requireExport(chats, 'freeChat', 'core/chats.js');
  const { store } = setup(t, { prefix: 'free-chat-', acquire: false });
  const logged = [];
  const log = (line) => logged.push(line);

  // Missing row -> not-held.
  assert.deepEqual(freeChat(store, { bot: 'kq', name: 'home', now: at(10), log }), { status: 'not-held', chat: null, since: null });
  assert.deepEqual(logged, []);

  // Orca home key with rejectHomeKey: true -> home-chat, untouched.
  hold(store, 'orca-home:kq', 'kq', 'home', NINE);
  chats.writeClaudeChat(store, 'orca-home:kq', { pid: 50001, local: 'local_h' });
  assert.deepEqual(
    freeChat(store, { bot: 'kq', rejectHomeKey: true, now: at(10), log }),
    { status: 'home-chat', chat: 'orca-home:kq', since: NINE },
  );
  assert.deepEqual(chats.chatIdentity(store, 'orca-home:kq'), { bot: 'kq', name: 'home' }, 'orca-home row stays');
  assert.notEqual(store.getState('claude-code/chat/orca-home:kq'), null, 'state row stays on home-chat refusal');
  assert.deepEqual(logged, []);

  // expectedChat mismatch -> changed, untouched.
  hold(store, C1, 'kq', 'review', NINE);
  chats.writeClaudeChat(store, C1, { pid: 50002, local: 'local_r' });
  assert.deepEqual(
    freeChat(store, { bot: 'kq', name: 'review', expectedChat: C2, rejectHomeKey: true, now: at(10), log }),
    { status: 'changed', chat: C1, since: NINE },
  );
  assert.deepEqual(chats.chatIdentity(store, C1), { bot: 'kq', name: 'review' }, 'row stays on expectedChat mismatch');
  assert.notEqual(store.getState(`claude-code/chat/${C1}`), null, 'state row stays on changed');
  assert.deepEqual(logged, []);

  // expectedChat matching a non-orca-home row with rejectHomeKey: true -> freed.
  const freed = freeChat(store, { bot: 'kq', name: 'review', expectedChat: C1, rejectHomeKey: true, now: at(11), log });
  assert.deepEqual(freed, { status: 'freed', chat: C1, since: NINE, logLine: freeLine(at(11), 'kq/review', C1) });
  assert.equal(chats.chatIdentity(store, C1), null);
  assert.equal(store.getState(`claude-code/chat/${C1}`), null);
  assert.deepEqual(logged, [freeLine(at(11), 'kq/review', C1)]);
});

test('freeChat appends chats.log with mode 0600 after commit and writes zero line when an outer transaction rolls back', T, (t) => {
  const freeChat = requireExport(chats, 'freeChat', 'core/chats.js');
  const { store } = setup(t, { prefix: 'free-chat-', acquire: false });
  const dir = scratch(t, 'free-chat-log-').dir;
  hold(store, C1, 'kq', 'home', NINE);

  // Rolled-back outer transaction: neither the DB delete nor chats.log persists.
  assert.throws(() => {
    inTransaction(store, () => {
      const r = freeChat(store, { bot: 'kq', now: at(10), log: toolServer.chatsLog(dir) });
      assert.equal(r.status, 'freed');
      throw new Error('forced rollback');
    });
  }, /forced rollback/);
  assert.deepEqual(chats.chatIdentity(store, C1), { bot: 'kq', name: 'home' }, 'delete rolled back');
  assert.equal(fs.existsSync(path.join(dir, 'chats.log')), false, 'zero chats.log written on rolled-back transaction');

  // Standalone commit: appends chats.log with mode 0600.
  const res = freeChat(store, { bot: 'kq', now: at(11), log: toolServer.chatsLog(dir) });
  assert.equal(res.status, 'freed');
  const logFile = path.join(dir, 'chats.log');
  assert.equal(fs.readFileSync(logFile, 'utf8'), `${freeLine(at(11), 'kq/home', C1)}\n`);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(logFile).mode & 0o777, 0o600, 'chats.log has mode 0600');
  }
  assert.equal(toolServer.chatsLogReader(dir)(), `${freeLine(at(11), 'kq/home', C1)}\n`);
});

// ============================================================ lastChatLoss & lastMoveAway

test('lastChatLoss parses both moved and freed lines; a later freed supersedes an earlier move in both lastChatLoss and lastMoveAway', () => {
  const lastChatLoss = requireExport(chats, 'lastChatLoss', 'core/chats.js');

  // First-ever free, no prior move.
  const onlyFree = `${freeLine(at(10), 'kq/home', 'c1')}\n`;
  assert.deepEqual(lastChatLoss(onlyFree, 'c1'), { kind: 'freed', at: at(10), bot: 'kq', name: 'home' });
  assert.equal(chats.lastMoveAway(onlyFree, 'c1'), null, 'a free is not a move');

  // Move followed by later free for the same chat: free wins and hides the earlier move.
  const movedThenFreed = [
    moveLine(at(9), 'kq/home', 'c1', 'c2'),
    moveLine(at(9, 30), 'qa/home', 'c3', 'c1'), // moved TO c1, not away
    freeLine(at(11), 'qa/review', 'c1'),
    moveLine(at(11, 30), 'kq/home', 'c2', 'c3'), // other chats
  ].join('\n');
  assert.deepEqual(lastChatLoss(movedThenFreed, 'c1'), { kind: 'freed', at: at(11), bot: 'qa', name: 'review' });
  assert.equal(chats.lastMoveAway(movedThenFreed, 'c1'), null, 'later freed hides earlier move in lastMoveAway');

  // Free followed by later move for the same chat: move wins.
  const freedThenMoved = `${freeLine(at(9), 'kq/home', 'c1')}\n${moveLine(at(12), 'qa/home', 'c1', 'c3')}\n`;
  assert.deepEqual(lastChatLoss(freedThenMoved, 'c1'), { kind: 'moved', at: at(12), bot: 'qa', name: 'home', to: 'c3' });
  assert.deepEqual(chats.lastMoveAway(freedThenMoved, 'c1'), { at: at(12), bot: 'qa', name: 'home', to: 'c3' });

  // CRLF handling, with and without trailing CRLF.
  const crlf = `${moveLine(at(9), 'kq/home', 'c1', 'c2')}\r\n${freeLine(at(10), 'qa/home', 'c1')}`;
  assert.deepEqual(lastChatLoss(`${crlf}\r\n`, 'c1'), { kind: 'freed', at: at(10), bot: 'qa', name: 'home' });
  assert.deepEqual(lastChatLoss(crlf, 'c1'), { kind: 'freed', at: at(10), bot: 'qa', name: 'home' });
  assert.equal(chats.lastMoveAway(`${crlf}\r\n`, 'c1'), null);
});

test('lastChatLoss skips malformed freed/moved lines, rejects bad inputs, and falls back to earlier valid line', () => {
  const lastChatLoss = requireExport(chats, 'lastChatLoss', 'core/chats.js');
  const goodFree = freeLine(at(9), 'kq/home', 'c1');
  const goodWant = { kind: 'freed', at: at(9), bot: 'kq', name: 'home' };
  const T10 = iso(at(10));

  for (const badText of ['', '\n\n', undefined, null, 42, Buffer.from(goodFree), {}]) {
    assert.equal(lastChatLoss(badText, 'c1'), null, `non-string/empty text: ${String(badText)}`);
  }
  const tooLong = 'x'.repeat(201);
  for (const badChat of ['', ' ', 'c1 ', ' c1', 'c1\x00', 'c1\r', 'c\t1', tooLong, undefined, null, 5]) {
    assert.equal(lastChatLoss(`${goodFree}\n${T10} qa/home freed from chat ${tooLong}\n`, badChat), null, `bad chat: ${String(badChat)}`);
  }

  const damaged = [
    ['non-ISO timestamp', `yesterday qa/home freed from chat c1`],
    ['timestamp without ms', `2027-01-15T10:00:00Z qa/home freed from chat c1`],
    ['timestamp with offset', `2027-01-15T10:00:00.000+00:00 qa/home freed from chat c1`],
    ['impossible calendar date', `2027-02-30T10:00:00.000Z qa/home freed from chat c1`],
    ['uppercase bot', `${T10} QA/home freed from chat c1`],
    ['33-char name', `${T10} qa/${'n'.repeat(33)} freed from chat c1`],
    ['trailing space', `${T10} qa/home freed from chat c1 `],
    ['leading space', ` ${T10} qa/home freed from chat c1`],
    ['extra suffix', `${T10} qa/home freed from chat c1 to chat c2`],
    ['NUL after chat', `${T10} qa/home freed from chat c1\x00`],
    ['ESC after chat', `${T10} qa/home freed from chat c1\x1b[31m`],
    ['two spaces', `${T10} qa/home freed from  chat c1`],
  ];
  for (const [what, line] of damaged) {
    assert.equal(lastChatLoss(`${line}\n`, 'c1'), null, `${what}: skipped alone`);
    assert.deepEqual(lastChatLoss(`${goodFree}\n${line}\n`, 'c1'), goodWant, `${what}: falls back to earlier valid free`);
    assert.deepEqual(lastChatLoss(`${goodFree}\r\n${line}\r\n`, 'c1'), goodWant, `${what} (CRLF): falls back`);
  }

  // Edge valid ids (200 chars, allowed punctuation, 32-char bot).
  const edge = 'A.b_c:d@e-9';
  const maxChat = 'y'.repeat(200);
  assert.deepEqual(lastChatLoss(`${freeLine(at(10), `${'b'.repeat(32)}/-`, edge)}\n`, edge), {
    kind: 'freed',
    at: at(10),
    bot: 'b'.repeat(32),
    name: '-',
  });
  assert.deepEqual(lastChatLoss(`${freeLine(at(10), 'qa/home', maxChat)}\n`, maxChat), {
    kind: 'freed',
    at: at(10),
    bot: 'qa',
    name: 'home',
  });
});

// ============================================================ countOpenJobs

test('countOpenJobs counts all routed unfinished read jobs regardless of age (including >7 days old) and excludes unread, ended, removed, non-job, and legacy recordless rows', T, async (t) => {
  const countOpenJobs = requireExport(notices, 'countOpenJobs', 'core/notices.js');
  const ctx = setup(t, { prefix: 'free-chat-jobs-', acquire: true });
  const { store } = ctx;
  befriendOn(store, A, B, { now: T0 - 30 * DAY });
  befriendOn(store, A, C, { now: T0 - 30 * DAY });
  hold(store, C1, 'kq', 'review', T0 - 20 * DAY);
  hold(store, C2, 'kq', 'home', T0 - 20 * DAY);

  // Nameless chat always returns 0.
  assert.equal(countOpenJobs(store, { chat: C3 }), 0);

  const now = T0 + 10 * DAY;
  // 1. Recent unfinished read job (read 1 hour ago) routed to kq/review -> COUNTED.
  const recentJob = jobFrom({ toBot: 'kq', toChat: 'review', created: now - 2 * HOUR, expires: now + DAY });
  // 2. 8-day-old unfinished read job (outside listOpenJobs 7-day window!) routed to kq/review -> COUNTED.
  const oldJob = jobFrom({ toBot: 'kq', toChat: 'review', created: now - 9 * DAY, expires: now - 2 * DAY });
  // 3. Unread job routed to kq/review -> NOT counted (belongs in listUnread).
  const unreadJob = jobFrom({ toBot: 'kq', toChat: 'review', created: now - HOUR, expires: now + DAY });
  // 4. Ended read job routed to kq/review -> NOT counted.
  const endedJob = jobFrom({ toBot: 'kq', toChat: 'review', created: now - 2 * HOUR, expires: now + DAY });
  // 5. Non-job read notice (wake=1) routed to kq/review -> NOT counted.
  const plainRead = notice({ n: 21, toBot: 'kq', toChat: 'review', wake: true, created: now - 2 * HOUR, expires: now + DAY });
  // 6. Legacy recordless read job (state='read', read_at=NULL, start=NULL, ended=NULL) -> NOT counted.
  const legacyJob = jobFrom({ toBot: 'kq', toChat: 'review', created: now - 2 * HOUR, expires: now + DAY });
  // 7. Job from C left unread when C is removed (removeFriend sets state='read', removed=now) -> NOT counted.
  const removedUnreadJob = jobFrom({ from: C, toBot: 'kq', toChat: 'review', created: now - 2 * HOUR, expires: now + DAY });
  // 8. Job from C read BEFORE C is removed (keeps removed IS NULL, still endable via endJob) -> COUNTED.
  const readBeforeRemoveJob = jobFrom({ from: C, toBot: 'kq', toChat: 'review', created: now - 2 * HOUR, expires: now + DAY });
  // 9. Job routed to kq/home (different chat) -> NOT counted on C1, counted on C2.
  const homeJob = jobFrom({ toBot: 'kq', toChat: '', created: now - 10 * DAY, expires: now - 3 * DAY });

  await deliver(ctx, [oldJob, homeJob], now - 8 * DAY - HOUR);
  notices.markRead(store, [oldJob.idHex, homeJob.idHex], { now: now - 8 * DAY });

  await deliver(ctx, [recentJob, unreadJob, endedJob, plainRead, legacyJob, removedUnreadJob, readBeforeRemoveJob], now - HOUR);
  notices.markRead(store, [recentJob.idHex, endedJob.idHex, plainRead.idHex, readBeforeRemoveJob.idHex], { now: now - 30 * MINUTE });
  store.db.prepare(`UPDATE messages SET ended = 'done', ended_at = ? WHERE message_id = ?`).run(now - 10 * MINUTE, endedJob.idHex);
  store.db.prepare(`UPDATE messages SET state = 'read', read_at = NULL, start = NULL, ended = NULL WHERE message_id = ?`).run(legacyJob.idHex);
  removeFriend(store, { peerId: C.id, now: now - 5 * MINUTE });

  // Verify contrast with listOpenJobs (7-day cap misses oldJob, and FOR_CHAT filters removed friend C).
  assert.equal(notices.listOpenJobs(store, { chat: C1, now }).total, 1, 'set-up: listOpenJobs 7-day cap sees only recentJob');
  assert.equal(notices.listOpenJobs(store, { chat: C2, now }).total, 0, 'set-up: listOpenJobs 7-day cap misses 8-day-old homeJob');

  // countOpenJobs matches endJob eligibility with NO 7-day cutoff: counts recentJob, 8-day-old oldJob, and readBeforeRemoveJob (removed IS NULL), while excluding removedUnreadJob (removed IS NOT NULL).
  assert.equal(countOpenJobs(store, { chat: C1 }), 3, 'C1 counts recentJob + 8-day-old oldJob + already-read job before friend removal');
  assert.equal(countOpenJobs(store, { chat: C2 }), 1, 'C2 counts 8-day-old homeJob');

  // After freeing C1, dynamic routing moves C1's 3 open jobs to C2 (kq/home).
  const freeChat = requireExport(chats, 'freeChat', 'core/chats.js');
  freeChat(store, { bot: 'kq', name: 'review', now });
  assert.equal(countOpenJobs(store, { chat: C1 }), 0, 'freed C1 has 0 open jobs');
  assert.equal(countOpenJobs(store, { chat: C2 }), 4, 'C2 now routes all 4 open jobs including both >7-day jobs');
});

// ============================================================ friends action: 'free' via createTools

test('friends free validates mailbox, handles idempotent not-held, and frees self or another/archived chat without blocking on configProblem', T, async (t) => {
  const { store, tools, logs, clock } = home(t, {
    acquire: false,
    checkConfig: () => { throw new Error('unreadable config.json'); },
  });
  hold(store, C1, 'test-1', 'home', NINE);
  hold(store, C2, 'kq', 'review', NINE);

  // Invalid mailbox arguments -> refused, nothing changed, zero log lines.
  for (const mailbox of [undefined, null, '', 'KQ', 'kq/REVIEW', 'a/b/c', 'kq/', '/home', 'a'.repeat(33), 'kq/bad space', 123]) {
    const r = await tools.friends({ action: 'free', mailbox }, { chat: C1 });
    assert.equal(r.status, 'refused', `invalid ${JSON.stringify(mailbox)} refused`);
    assert.equal(r.text, 'give the mailbox as name or name/chat');
  }
  assert.deepEqual(logs, [], 'no log on invalid mailbox');

  // Unheld valid mailbox -> idempotent not-held, zero log lines.
  const miss = await tools.friends({ action: 'free', mailbox: 'nobody' }, { chat: C1 });
  assert.equal(miss.status, 'not-held');
  assert.equal(miss.text, 'Nothing was freed: no chat holds nobody/home.');
  const missNamed = await tools.friends({ action: 'free', mailbox: 'kq/other' }, { chat: C1 });
  assert.equal(missNamed.status, 'not-held');
  assert.equal(missNamed.text, 'Nothing was freed: no chat holds kq/other.');
  assert.deepEqual(logs, [], 'no log on not-held');

  // Freeing self using <name> (defaulting /home).
  clock.now = at(11);
  const selfRes = await tools.friends({ action: 'free', mailbox: 'test-1' }, { chat: C1 });
  assert.equal(selfRes.status, 'freed');
  assert.equal(selfRes.text, `Freed test-1/home from chat ${C1}.`);
  assert.equal(chats.chatIdentity(store, C1), null, 'calling chat is now nameless');
  assert.deepEqual(logs, [freeLine(at(11), 'test-1/home', C1)]);

  // Idempotent repeat -> not-held, zero extra log line.
  const again = await tools.friends({ action: 'free', mailbox: 'test-1' }, { chat: C1 });
  assert.equal(again.status, 'not-held');
  assert.equal(again.text, 'Nothing was freed: no chat holds test-1/home.');
  assert.equal(logs.length, 1);

  // Freeing another (e.g. archived/closed) chat from a nameless calling chat.
  clock.now = at(11, 30);
  const otherRes = await tools.friends({ action: 'free', mailbox: 'kq/review' }, { chat: C1 });
  assert.equal(otherRes.status, 'freed');
  assert.equal(otherRes.text, `Freed kq/review from chat ${C2}.`);
  assert.equal(chats.chatIdentity(store, C2), null, 'other chat is now nameless');
  assert.deepEqual(logs, [freeLine(at(11), 'test-1/home', C1), freeLine(at(11, 30), 'kq/review', C2)]);
});

test('friends free takes pre-delete snapshot counts (unread + unread job + 8-day-old read job), preserves records, re-routes across all three tiers with accurate expiry vs open-job wording, and leaks no body or title', T, async (t) => {
  const ctx = home(t, { acquire: true, fallback: 'main' });
  const { store, tools, clock } = ctx;
  befriendOn(store, A, B, { now: T0 - 20 * DAY });
  hold(store, C1, 'kq', 'review', T0 - 15 * DAY);
  hold(store, C2, 'kq', 'home', T0 - 15 * DAY);
  hold(store, C3, 'main', 'home', T0 - 15 * DAY);

  const now = T0 + 10 * DAY;
  clock.now = now;
  const SECRET_BODY = 'CONFIDENTIAL-NOTICE-TEXT-98765';
  const SECRET_JOB_BODY = 'CONFIDENTIAL-JOB-TEXT-54321';

  // Seed 1 unread notice, 1 unread job, 1 recent read job, and 1 8-day-old read job for kq/review.
  const oldJob = jobFrom({ toBot: 'kq', toChat: 'review', body: SECRET_JOB_BODY, created: now - 9 * DAY, expires: now - 2 * DAY });
  await deliver(ctx, [oldJob], now - 8 * DAY - HOUR);
  notices.markRead(store, [oldJob.idHex], { now: now - 8 * DAY });

  const recentJob = jobFrom({ toBot: 'kq', toChat: 'review', body: 'recent-job-body', created: now - 2 * HOUR, expires: now + DAY });
  const unreadJob = jobFrom({ toBot: 'kq', toChat: 'review', body: 'unread-job-body', created: now - HOUR, expires: now + DAY });
  const unreadNotice = notice({ n: 31, toBot: 'kq', toChat: 'review', wake: true, body: SECRET_BODY, created: now - HOUR, expires: now + DAY });
  await deliver(ctx, [recentJob, unreadJob, unreadNotice], now - 30 * MINUTE);
  notices.markRead(store, [recentJob.idHex], { now: now - 20 * MINUTE });

  const tablesBefore = tableSnapshot(store);

  // Tier 1: free kq/review -> routes to kq/home.
  // Snapshot MUST be taken BEFORE deleting the chats row: 2 unread (unreadNotice + unreadJob) and 2 open jobs (recentJob + 8-day-old oldJob).
  const tier1 = await tools.friends({ action: 'free', mailbox: 'kq/review' }, { chat: C2 });
  assert.equal(tier1.status, 'freed');
  assert.ok(tier1.text.includes(`Freed kq/review from chat ${C1}.`), tier1.text);
  assert.match(tier1.text, /\b2 unread\b/i, `reports 2 unread (notice + unread job): ${tier1.text}`);
  assert.match(tier1.text, /\b2 open jobs?\b/i, `reports 2 open jobs including 8-day-old job: ${tier1.text}`);
  assert.ok(tier1.text.includes('kq/home'), `names new destination kq/home: ${tier1.text}`);
  assert.ok(!tier1.text.includes(SECRET_BODY) && !tier1.text.includes(SECRET_JOB_BODY), `no notice or job body leaked: ${tier1.text}`);
  assert.deepEqual(tableSnapshot(store), tablesBefore, 'zero mutations to messages/sent/outbox/friends/cards/announced/attempts/audit');

  // Dynamic routing immediately hands all 2 unread + 2 open jobs to C2 (kq/home), and C2 can end the 8-day-old job.
  assert.equal(notices.listUnread(store, { chat: C2, fallback: 'main', now }).length, 2, 'C2 sees 2 unread');
  assert.equal(notices.countOpenJobs(store, { chat: C2, fallback: 'main' }), 2, 'C2 sees both open jobs');

  // Tier 2: free kq/home -> routes to main/home (fallback).
  const tier2 = await tools.friends({ action: 'free', mailbox: 'kq' }, { chat: C3 });
  assert.equal(tier2.status, 'freed');
  assert.ok(tier2.text.includes(`Freed kq/home from chat ${C2}.`), tier2.text);
  assert.match(tier2.text, /\b2 unread\b/i, tier2.text);
  assert.match(tier2.text, /\b2 open jobs?\b/i, tier2.text);
  assert.ok(tier2.text.includes('main/home'), `names fallback destination main/home: ${tier2.text}`);
  assert.equal(notices.listUnread(store, { chat: C3, fallback: 'main', now }).length, 2, 'C3 (fallback) sees 2 unread');
  assert.equal(notices.countOpenJobs(store, { chat: C3, fallback: 'main' }), 2, 'C3 (fallback) sees both open jobs');

  // Tier 3 (both unread AND open jobs): free main/home -> no destination held; distinguishes unread expiry from open-job persistence.
  const tier3Both = await tools.friends({ action: 'free', mailbox: 'main/home' }, { chat: C3 });
  assert.equal(tier3Both.status, 'freed');
  assert.ok(tier3Both.text.includes(`Freed main/home from chat ${C3}.`), tier3Both.text);
  assert.match(tier3Both.text, /\b2 unread\b/i, tier3Both.text);
  assert.match(tier3Both.text, /\b2 open jobs?\b/i, tier3Both.text);
  assert.match(tier3Both.text, /no chat holds/i, tier3Both.text);
  assert.match(tier3Both.text, /\bexpire\b/i, `unread can expire: ${tier3Both.text}`);
  assert.match(tier3Both.text, /\bstay open\b/i, `open jobs stay open until ended: ${tier3Both.text}`);
  assert.match(tier3Both.text, /\bends?\s+them\b/i, `open jobs stay open until ended: ${tier3Both.text}`);

  // A chat taking kq/home again can end the 8-day-old job cleanly.
  hold(store, C2, 'kq', 'home', now + MINUTE);
  const ended = await tools.send({ ends: oldJob.idHex, outcome: 'done', body: 'finished after re-route' }, { chat: C2 });
  assert.equal(ended.status, 'ended', `8-day-old job can still be ended after re-route: ${ended.text}`);
});

test('friends free with no destination held distinguishes unread-only (can expire) from open-jobs-only (stay open, do not expire)', T, async (t) => {
  // Subcase A: unread only, no fallback held.
  await t.test('unread only -> mentions waiting/expiry and not open jobs', async (st) => {
    const ctx = home(st, { acquire: true, fallback: 'main' });
    befriendOn(ctx.store, A, B);
    hold(ctx.store, C1, 'main', 'home', NINE);
    await deliver(ctx, [notice({ n: 41, toBot: 'main', wake: true, created: ctx.clock.now - MINUTE, expires: ctx.clock.now + HOUR })], ctx.clock.now - MINUTE);
    const res = await ctx.tools.friends({ action: 'free', mailbox: 'main' }, { chat: C1 });
    assert.equal(res.status, 'freed');
    assert.match(res.text, /\b1 unread\b/i, res.text);
    assert.doesNotMatch(res.text, /\bopen job/i, `no open jobs mentioned: ${res.text}`);
    assert.match(res.text, /\bexpires?\b/i, res.text);
    assert.doesNotMatch(res.text, /\bstays? open\b/i, res.text);
  });

  // Subcase B: open jobs only (8-day-old job), no fallback held -> MUST NOT say open jobs expire!
  await t.test('open jobs only (8-day-old) -> says stay open until ended, not expire', async (st) => {
    const ctx = home(st, { acquire: true, fallback: 'main' });
    befriendOn(ctx.store, A, B, { now: T0 - 20 * DAY });
    const now = T0 + 10 * DAY;
    ctx.clock.now = now;
    hold(ctx.store, C1, 'main', 'home', T0 - 15 * DAY);
    const oldJob = jobFrom({ toBot: 'main', created: now - 9 * DAY, expires: now - 2 * DAY });
    await deliver(ctx, [oldJob], now - 8 * DAY - HOUR);
    notices.markRead(ctx.store, [oldJob.idHex], { now: now - 8 * DAY });
    const res = await ctx.tools.friends({ action: 'free', mailbox: 'main' }, { chat: C1 });
    assert.equal(res.status, 'freed');
    assert.match(res.text, /\b1 open job\b/i, res.text);
    assert.doesNotMatch(res.text, /\bunread\b/i, `no unread mentioned: ${res.text}`);
    assert.match(res.text, /\bstays? open\b/i, res.text);
    assert.doesNotMatch(res.text, /\bexpires?\b/i, `open jobs do NOT expire: ${res.text}`);
  });
});

test('friends mailboxes visibility after free: fallback stays listed with 0 unread, non-fallback disappears at 0 unread and stays unheld while unread waits', T, async (t) => {
  const ctx = home(t, { acquire: true, fallback: 'main' });
  const { store, tools, clock } = ctx;
  befriendOn(store, A, B);
  hold(store, C1, 'main', 'home', NINE);
  hold(store, C2, 'kq', 'review', NINE);
  hold(store, C3, 'qa', 'home', NINE);
  await deliver(ctx, [notice({ n: 51, toBot: 'kq', toChat: 'review', wake: true, created: clock.now - MINUTE, expires: clock.now + HOUR })], clock.now - MINUTE);

  assert.equal((await tools.friends({ action: 'free', mailbox: 'main' })).status, 'freed');
  assert.equal((await tools.friends({ action: 'free', mailbox: 'kq/review' })).status, 'freed');
  assert.equal((await tools.friends({ action: 'free', mailbox: 'qa' })).status, 'freed');

  const listed = await tools.friends({ action: 'mailboxes' });
  const names = listed.mailboxes.map((m) => `${m.bot}/${m.name}:${m.chat}`);
  assert.ok(names.includes('main/home:null'), `fallback stays listed unheld: ${JSON.stringify(names)}`);
  assert.ok(names.includes('kq/review:null'), `unheld mailbox with unread stays listed: ${JSON.stringify(names)}`);
  assert.ok(!names.some((n) => n.startsWith('qa/home:')), `freed non-fallback with 0 unread disappears: ${JSON.stringify(names)}`);
});

// ============================================================ freed chat whoami & inbox

test('freed chat calling whoami (no args) or inbox hears freed line with no step to take a name, and a later free hides an earlier move', T, async (t) => {
  const ctx = home(t, { acquire: true });
  const { store, tools, logs, clock } = ctx;
  befriendOn(store, A, B);

  // 1. Chat 1 loses kq/home by move to Chat 2 at 10:00.
  hold(store, C1, 'kq', 'home', NINE);
  clock.now = at(10);
  await tools.whoami({ name: 'kq' }, { chat: C2 });
  assert.equal(logs.length, 1);

  // 2. Chat 1 takes qa/home at 11:00, then qa/home is freed at 12:00.
  clock.now = at(11);
  await tools.whoami({ name: 'qa' }, { chat: C1 });
  clock.now = at(12);
  await tools.friends({ action: 'free', mailbox: 'qa' }, { chat: C2 });
  assert.equal(logs.length, 2);
  assert.equal(logs[1], freeLine(at(12), 'qa/home', C1));

  // Unread notice for qa waits; inbox from freed C1 must mark nothing read.
  await deliver(ctx, [notice({ n: 61, toBot: 'qa', wake: true, created: at(12, 1), expires: at(16) })], at(12, 1));
  clock.now = at(12, 5);
  const today = await todays(t, [['whoami', 'whoami', {}, C1]]);
  const wantLoss = `qa/home was freed from this chat at ${localTime(at(12))}.`;

  for (let call = 1; call <= 2; call += 1) {
    const inbox = await tools.inbox({}, { chat: C1 });
    assert.equal(inbox.status, 'no-identity');
    assert.deepEqual(inbox.notices, []);
    assert.equal(inbox.text, `${NO_INBOX} ${wantLoss}`, `inbox call ${call}`);
    assert.ok(!inbox.text.includes('kq/home') && !inbox.text.includes(C2), 'earlier move hidden');
    assertNoHint(inbox.text, 'freed inbox');

    const who = await tools.whoami({}, { chat: C1 });
    assert.equal(who.identity, null);
    assert.equal(who.text, `${today.whoami.text}\n${wantLoss}`, `whoami call ${call}`);
    assert.ok(!who.text.includes('kq/home') && !who.text.includes(C2), 'earlier move hidden');
    assertNoHint(who.text, 'freed whoami');
  }

  // Missing / unreadable chats.log -> standard nameless answer unchanged.
  const todayBoth = await todays(t, [['whoami', 'whoami', {}, C1], ['inbox', 'inbox', {}, C1]]);
  const unreadable = home(t, {
    acquire: false,
    readChatsLog: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  });
  assert.deepEqual(await unreadable.tools.whoami({}, { chat: C1 }), todayBoth.whoami);
  assert.deepEqual(await unreadable.tools.inbox({}, { chat: C1 }), todayBoth.inbox);

  // Taking a name again clears the freed message from whoami.
  clock.now = at(12, 10);
  const retake = await tools.whoami({ name: 'qa' }, { chat: C1 });
  assert.equal(retake.status, 'set');
  assert.ok(!retake.text.includes('was held by'), 'freed name is not reported as moved');
  const namedWho = await tools.whoami({}, { chat: C1 });
  assert.ok(!namedWho.text.includes('was freed from this chat'), namedWho.text);
});

// ============================================================ Orca <bot>/home guard in createTools

test('createTools in Orca refuses freeing <bot>/home (orca-home:<bot>) while allowing <bot>/<chat>', T, async (t) => {
  const { store, tools, logs, clock } = home(t, { acquire: false, address: ADDRESS_ORCA });
  hold(store, 'orca-home:kq', 'kq', 'home', NINE);
  hold(store, C1, 'kq', 'review', NINE);
  clock.now = at(11);

  for (const mailbox of ['kq', 'kq/home']) {
    const refused = await tools.friends({ action: 'free', mailbox }, { chat: C1 });
    assert.equal(refused.status, 'refused', `${mailbox} refused in Orca`);
    assert.equal(
      refused.text,
      "refused: in Orca, kq/home belongs to the bot's Home Chat while the bot exists and cannot be freed",
    );
  }
  assert.deepEqual(chats.chatIdentity(store, 'orca-home:kq'), { bot: 'kq', name: 'home' }, 'orca-home:kq stays');
  assert.deepEqual(logs, [], 'nothing logged on Orca home refusal');

  const ok = await tools.friends({ action: 'free', mailbox: 'kq/review' }, { chat: C2 });
  assert.equal(ok.status, 'freed');
  assert.equal(ok.text, `Freed kq/review from chat ${C1}.`);
  assert.equal(chats.chatIdentity(store, C1), null);
  assert.deepEqual(logs, [freeLine(at(11), 'kq/review', C1)]);
});

// ============================================================ immediate reuse with zero remote impact

test('freed name can be reused immediately via whoami with zero key-pin, card, friend, or outbox change', T, async (t) => {
  const ctx = home(t, { acquire: true });
  const { store, tools, clock } = ctx;
  befriendOn(store, A, B);
  hold(store, C1, 'kq', 'home', NINE);
  await deliver(ctx, [notice({ n: 71, toBot: 'kq', wake: true, body: 'waiting-for-reuse', created: clock.now - MINUTE, expires: clock.now + HOUR })], clock.now - MINUTE);

  const keysBefore = pinnedKeys(store, idText(B.id), { now: clock.now });
  const addrBefore = pinnedAddress(store, idText(B.id), { now: clock.now });
  const cardBefore = getCard(store, { id: idText(B.id) }, { now: clock.now });
  const outboxBefore = store.db.prepare('SELECT * FROM outbox').all().map((r) => ({ ...r }));

  const freed = await tools.friends({ action: 'free', mailbox: 'kq' }, { chat: C1 });
  assert.equal(freed.status, 'freed');

  // Immediate reuse by C2.
  const took = await tools.whoami({ name: 'kq' }, { chat: C2 });
  assert.equal(took.status, 'set');
  assert.deepEqual(chats.chatIdentity(store, C2), { bot: 'kq', name: 'home' });
  assert.ok(!took.text.includes('was held by'), 'freed name takes cleanly without move notice');

  // Zero remote / key / card / outbox impact.
  assert.deepEqual(pinnedKeys(store, idText(B.id), { now: clock.now }), keysBefore);
  assert.equal(pinnedAddress(store, idText(B.id), { now: clock.now }), addrBefore);
  assert.deepEqual(getCard(store, { id: idText(B.id) }, { now: clock.now }), cardBefore);
  assert.deepEqual(store.db.prepare('SELECT * FROM outbox').all().map((r) => ({ ...r })), outboxBefore);

  // C2 reads the waiting notice.
  const read = await tools.inbox({}, { chat: C2 });
  assert.equal(read.status, 'ok');
  assert.ok(read.text.includes('waiting-for-reuse'), read.text);
});

// ============================================================ TOOL_DEFINITIONS schema

test('TOOL_DEFINITIONS friends schema includes action free and mailbox without pushing unprompted calls', () => {
  const friends = toolServer.TOOL_DEFINITIONS.find((d) => d.name === 'friends');
  assert.ok(friends, 'friends tool exists');
  assert.ok(friends.inputSchema.properties.action.enum.includes('free'), 'action enum includes free');
  assert.equal(friends.inputSchema.properties.mailbox?.type, 'string', 'mailbox property is a string');
  assert.ok(friends.inputSchema.properties.mailbox?.description?.length > 0, 'mailbox has a description');
  assert.match(friends.description, /\bfree\b/i, 'friends description explains free');
  assert.doesNotMatch(friends.description, /\bcall\s+free\s+(?:at|when\s+you|automatically)\b/i, 'does not tell agent to call unprompted');
});
