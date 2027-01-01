// Red-first tests for Group 2 of OpenSpec change `free-chat-name`
// (skillguild-ai/heyfleet#249, Refs #148):
//   - core/panel.js: PANEL_TOOL_DEFINITIONS (`panel_change` `free` + `chat`),
//     PANEL_HTML and panelPageFor('copilot') quiet sibling `Free` button
//   - core/tools.js: `panel_change` `action: 'free'` (matching `chat`,
//     snapshot counts + routing, idempotent `not-held`, stale-holder refusal,
//     missing/empty `chat`, malformed `mailbox`, Orca `<bot>/home` refusal)
//   - MCP tool servers: core/tool-server.js (copilot),
//     plugins/codex/scripts/server.js, plugins/antigravity/scripts/server.js
//   - plugins/orca/lib/panel.js: `panelChange` `action: 'free'`
//
// Spec: openspec/changes/free-chat-name/specs/chat-views/spec.md,
//   openspec/changes/free-chat-name/specs/identity-and-friends/spec.md,
//   openspec/changes/free-chat-name/design.md (2026-12-31).
//
// Written by a separate test author against the specification and public
// interface before implementation. Zero real-time sleeps or deadlines: fixed
// timestamps, injected clocks, non-firing VM timers, and `timeoutMs: null` on
// MCP clients.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import * as panel from '../../core/panel.js';
import { createTools } from '../../core/tools.js';
import { setChat, writeClaudeChat, readClaudeChat } from '../../core/chats.js';
import * as receive from '../../core/receive.js';
import { startToolServer } from '../../core/tool-server.js';
const CHATS_LOG = 'chats.log';
import { startCodexToolServer } from '../../plugins/codex/scripts/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { panelChange as orcaPanelChange, panelState as orcaPanelState } from '../../plugins/orca/lib/panel.js';
import { heyfleetDir } from '../../core/identity.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { A, B, C, T0, MINUTE, HOUR, DAY, certs, notice, setup, fakePubSub } from '../core/helpers/messages.js';
import { idText, befriendOn } from '../core/helpers/peers.js';
import { jobFrom } from '../core/helpers/ends.js';
import { scratch } from '../core/helpers/procs.js';
import { APP_LS, TOKENS } from './antigravity/helpers.js';
import { APP_CODEX } from './codex/helpers.js';
import {
  KQ_ID, HELPER_ID, HOME_S, OWN_S, OWN2_S, HELPER_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome,
} from './orca/helpers.js';

const T = {};
const TS = { skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };

const ADDRESS_CODEX = 'owner/mac-a/codex';
const ADDRESS_ORCA = 'owner/mac-a/orca';
const ACCOUNT_A = 'a-msg@my-gcp-project.iam.gserviceaccount.com';
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';

const C1 = '019b2e3a-7c41-7d22-9e10-0000000000c1';
const C2 = '019b2e3a-7c41-7d22-9e10-0000000000c2';
const C3 = '019b2e3a-7c41-7d22-9e10-0000000000c3';
const DESK_S = 'c0ffee00-0000-4000-8000-00000000000a';
const CODE_A = 'A'.repeat(52);
const CODE_B = 'B'.repeat(52);

const NINE = T0 + HOUR;
const TEN = T0 + 2 * HOUR;
const ELEVEN = T0 + 3 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const textOf = (result) => (result?.content ?? []).map((c) => c.text ?? '').join('');

const PRESERVED_TABLES = ['friends', 'cards', 'messages', 'sent', 'outbox', 'audit', 'announced', 'attempts', 'tickets'];
const tableSnapshot = (store) =>
  Object.fromEntries(
    PRESERVED_TABLES.map((name) => [name, store.db.prepare(`SELECT * FROM "${name}"`).all().map((r) => ({ ...r }))]),
  );

function hold(store, chat, bot, name = 'home', now = NINE) {
  assert.equal(setChat(store, { chat, bot, name, now }).status, 'set', `set-up: ${chat} holds ${bot}/${name}`);
}

function toolsHome(t, { address = ADDRESS_CODEX, acquire = true, ...over } = {}) {
  const ctx = setup(t, { prefix: 'panel-free-tools-', acquire, storeNow: () => TEN });
  const logs = [];
  const clock = { now: ELEVEN };
  const tools = createTools({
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
    readChatsLog: () => logs.map((l) => `${l}\n`).join(''),
    fallback: 'main',
    ...over,
  });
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

// ============================================================ Section A: PANEL_TOOL_DEFINITIONS

test('PANEL_TOOL_DEFINITIONS: panel_change adds free to action.enum and chat string, while still forbidding take/give/move/whoami and name/bot', () => {
  const d = panel.PANEL_TOOL_DEFINITIONS.find((x) => x.name === 'panel_change');
  assert.ok(d, 'panel_change definition exists');
  const p = d.inputSchema.properties;
  assert.deepEqual([...p.action.enum].sort(), ['add', 'free', 'jobs', 'open', 'remove']);
  assert.equal(p.mailbox?.type, 'string', 'mailbox is a string');
  assert.equal(p.chat?.type, 'string', 'chat is a string');
  assert.deepEqual(d._meta?.ui?.visibility, ['app']);
  assert.notEqual(d.annotations?.readOnlyHint, true);
  for (const word of ['whoami', 'take', 'give', 'move', 'name']) {
    assert.ok(!p.action.enum.includes(word), `action.enum must not include ${word}`);
  }
  assert.ok(!Object.hasOwn(p, 'name') && !Object.hasOwn(p, 'bot'), 'no name or bot parameter');
});

// ============================================================ Section B: core/tools.js panel_change action: 'free'

test('panel_change free: frees held <name>/<chat> and <name> (default /home) with matching chat, cleans claude-code/chat, preserves wake rows & records, logs after commit, reports snapshot counts & routing, returns refreshed state', T, async (t) => {
  const { store, lease, tools, logs, clock } = toolsHome(t);
  befriendOn(store, A, B, { now: T0 });
  hold(store, C1, 'kq', 'review', NINE);
  hold(store, C2, 'kq', 'home', NINE);
  hold(store, C3, 'qa', 'home', NINE);

  // Stale Claude process metadata (must be deleted) vs preserved wake/waiter keys (must stay).
  writeClaudeChat(store, C1, { local: 'local_abc1', pid: 12345 });
  store.setState(`codex-wake-chat:${C1}`, JSON.stringify({ lines: [{ text: 'hey', at: TEN }] }));
  store.setState(`copilot-wake-chat:${C1}`, JSON.stringify({ waits: true, at: TEN }));
  store.setState(`claude-code/waiter/${C1}`, JSON.stringify({ pid: 99999, at: TEN }));

  // Seed 1 unread notice (with body that must NEVER leak into the answer) and
  // 1 unfinished read job older than 7 days (outside listOpenJobs 7-day cap) routed to kq/review.
  clock.now = T0 + 10 * DAY;
  const secretBody = 'TOP-SECRET-BODY-DO-NOT-LEAK';
  const unread = notice({ n: 1, toBot: 'kq', toChat: 'review', body: secretBody, created: clock.now - HOUR, expires: clock.now + DAY });
  const oldJob = jobFrom({ toBot: 'kq', toChat: 'review', body: 'SECRET-JOB-BODY', created: clock.now - 9 * DAY, expires: clock.now - 2 * DAY });
  await deliver({ store, lease }, [unread, oldJob], clock.now - 8 * DAY);
  // Mark oldJob as read 8 days ago (still unfinished, outside 7-day inbox list window).
  const markedOld = store.db
    .prepare(`UPDATE messages SET state = 'read', read_at = ?, start = 'at-once', start_at = ? WHERE message_id = ?`)
    .run(clock.now - 8 * DAY, clock.now - 8 * DAY, oldJob.idHex);
  assert.equal(Number(markedOld.changes), 1, 'set-up: oldJob marked read');

  const tablesBefore = tableSnapshot(store);
  const res = await tools.panel_change({ action: 'free', mailbox: 'kq/review', chat: C1 });
  assert.equal(res.status, 'freed', res.text);
  assert.ok(res.text.includes('kq/review'), res.text);
  assert.ok(res.text.includes(C1), res.text);
  assert.match(res.text, /1 unread message/, res.text);
  assert.match(res.text, /1 open job/, res.text);
  assert.ok(res.text.includes('kq/home'), `routes to kq/home: ${res.text}`);
  assert.ok(!res.text.includes(secretBody), 'notice body must not leak');
  assert.ok(!res.text.includes('SECRET-JOB-BODY'), 'job body must not leak');

  // chats row and claude-code/chat/<id> removed; wake/waiter rows and all other tables preserved.
  assert.equal(store.db.prepare('SELECT 1 FROM chats WHERE chat_id = ?').get(C1), undefined);
  assert.equal(readClaudeChat(store, C1), null, 'claude-code/chat/<id> deleted');
  assert.ok(store.getState(`codex-wake-chat:${C1}`), 'codex-wake-chat preserved');
  assert.ok(store.getState(`copilot-wake-chat:${C1}`), 'copilot-wake-chat preserved');
  assert.ok(store.getState(`claude-code/waiter/${C1}`), 'claude-code/waiter preserved');
  assert.deepEqual(tableSnapshot(store), tablesBefore, 'messages/friends/audit/etc. preserved');

  // chats.log line appended after commit.
  assert.deepEqual(logs, [`${iso(clock.now)} kq/review freed from chat ${C1}`]);

  // structuredContent carries result and refreshed state (kq/review now unheld because unread notice still waits for it).
  assert.deepEqual(res.structuredContent?.result, { status: 'freed', text: res.text });
  const mailboxes = res.structuredContent?.state?.mailboxes;
  assert.ok(Array.isArray(mailboxes), 'refreshed state has mailboxes');
  const reviewRow = mailboxes.find((m) => m.bot === 'kq' && m.name === 'review');
  assert.ok(reviewRow, `kq/review still listed while unread notice waits: ${JSON.stringify(mailboxes)}`);
  assert.equal(reviewRow.chat, null, 'kq/review is now unheld in refreshed state');
  assert.equal(mailboxes.find((m) => m.bot === 'kq' && m.name === 'home')?.chat, C2, 'kq/home untouched');

  // Also test <name> defaulting to /home (with zero unread -> row disappears from refreshed state).
  const resHome = await tools.panel_change({ action: 'free', mailbox: 'qa', chat: C3 });
  assert.equal(resHome.status, 'freed', resHome.text);
  assert.ok(resHome.text.includes('qa/home') && resHome.text.includes(C3), resHome.text);
  assert.equal(store.db.prepare('SELECT 1 FROM chats WHERE chat_id = ?').get(C3), undefined);
  assert.equal(resHome.structuredContent?.state?.mailboxes.find((m) => m.bot === 'qa' && m.name === 'home'), undefined);
  assert.equal(logs.at(-1), `${iso(clock.now)} qa/home freed from chat ${C3}`);
});

test('panel_change free: stale click on already-unheld mailbox returns not-held, writes no chats.log, and returns refreshed state', T, async (t) => {
  const { tools, logs } = toolsHome(t);
  const res = await tools.panel_change({ action: 'free', mailbox: 'kq/home', chat: C1 });
  assert.equal(res.status, 'not-held', res.text);
  assert.match(res.text, /no chat holds kq\/home/i, res.text);
  assert.deepEqual(logs, [], 'no chats.log written');
  assert.deepEqual(res.structuredContent?.result, { status: 'not-held', text: res.text });
  assert.ok(Array.isArray(res.structuredContent?.state?.mailboxes), 'refreshed state returned');
});

test('panel_change free: stale click when another chat now holds the mailbox refuses without freeing the new holder and returns refreshed state showing the new holder', T, async (t) => {
  const { store, tools, logs } = toolsHome(t);
  hold(store, C2, 'kq', 'home', TEN);
  writeClaudeChat(store, C2, { local: 'local_keep2', pid: 22222 });

  const res = await tools.panel_change({ action: 'free', mailbox: 'kq/home', chat: C1 });
  assert.equal(res.status, 'refused', res.text);
  assert.match(res.text, /another chat now holds kq\/home/i, res.text);
  assert.equal(store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get('kq', 'home')?.chat_id, C2, 'new holder C2 must NOT be freed');
  assert.deepEqual(readClaudeChat(store, C2), { local: 'local_keep2', pid: 22222 }, 'new holder metadata untouched');
  assert.deepEqual(logs, [], 'no chats.log written on refusal');
  assert.deepEqual(res.structuredContent?.result, { status: 'refused', text: res.text });
  const row = res.structuredContent?.state?.mailboxes?.find((m) => m.bot === 'kq' && m.name === 'home');
  assert.equal(row?.chat, C2, `refreshed state shows new holder C2: ${JSON.stringify(row)}`);
});

test('panel_change free: missing, empty, whitespace, or non-string chat is refused without freeing the holder and returns refreshed state', T, async (t) => {
  const { store, tools, logs } = toolsHome(t);
  hold(store, C1, 'kq', 'home', NINE);

  for (const badChat of [undefined, null, '', '   ', 123, {}]) {
    const res = await tools.panel_change({ action: 'free', mailbox: 'kq/home', chat: badChat });
    assert.equal(res.status, 'refused', `bad chat ${JSON.stringify(badChat)}: ${res.text}`);
    assert.doesNotMatch(res.text, /action must be/i, `refused for missing/empty chat, not unknown action: ${res.text}`);
    assert.equal(store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get('kq', 'home')?.chat_id, C1, `holder kept for ${JSON.stringify(badChat)}`);
    assert.equal(res.structuredContent?.state?.mailboxes?.find((m) => m.bot === 'kq' && m.name === 'home')?.chat, C1);
  }
  assert.deepEqual(logs, [], 'no chats.log written');
});

test('panel_change free: invalid or malformed mailbox is refused without modifying anything and returns refreshed state', T, async (t) => {
  const { store, tools, logs } = toolsHome(t);
  hold(store, C1, 'kq', 'home', NINE);

  for (const badMailbox of [undefined, null, '', 'kq/home/extra', 'KQ/home', 'bad name/home', '/home', 'kq/']) {
    const res = await tools.panel_change({ action: 'free', mailbox: badMailbox, chat: C1 });
    assert.equal(res.status, 'refused', `bad mailbox ${JSON.stringify(badMailbox)}: ${res.text}`);
    assert.doesNotMatch(res.text, /action must be/i, `refused for malformed mailbox, not unknown action: ${res.text}`);
    assert.match(res.text, /mailbox/i, res.text);
    assert.equal(store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get('kq', 'home')?.chat_id, C1);
    assert.ok(Array.isArray(res.structuredContent?.state?.mailboxes));
  }
  assert.deepEqual(logs, [], 'no chats.log written');
});

test('panel_change free (Orca harness): refuses orca-home:<bot> without deleting it, while allowing <bot>/<chat> with matching chat', T, async (t) => {
  const { store, tools, logs } = toolsHome(t, { address: ADDRESS_ORCA });
  hold(store, 'orca-home:kq', 'kq', 'home', NINE);
  hold(store, OWN_S, 'kq', 'review', NINE);

  // Attempt with synthetic key or with a real UUID must both be refused and keep orca-home:kq.
  for (const [mailbox, chat] of [['kq/home', 'orca-home:kq'], ['kq/home', HOME_S], ['kq', 'orca-home:kq']]) {
    const res = await tools.panel_change({ action: 'free', mailbox, chat });
    assert.equal(res.status, 'refused', `${mailbox} (${chat}): ${res.text}`);
    assert.match(res.text, /home chat|cannot be freed/i, res.text);
    assert.equal(store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get('kq', 'home')?.chat_id, 'orca-home:kq');
  }
  assert.deepEqual(logs, [], 'no chats.log on Orca home refusal');

  // Named chat with matching chat UUID is freed.
  const freed = await tools.panel_change({ action: 'free', mailbox: 'kq/review', chat: OWN_S });
  assert.equal(freed.status, 'freed', freed.text);
  assert.equal(store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get('kq', 'review'), undefined);
  assert.equal(logs.length, 1);
});

// ============================================================ Section B2: MCP tool servers end-to-end

async function servePanelServer(t, harness, h) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  let server;
  if (harness === 'codex') {
    server = await startCodexToolServer({
      home: h.home, env: {}, parentExecutable: APP_CODEX, input, output,
      pubsub: h.mail.client('codex-free'), tokens: h.tokens, certs,
      queue: async () => true, wakeEveryMs: 60_000, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300,
    });
  } else if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home: h.home, env: {}, parentExecutable: APP_LS, input, output,
      pubsub: h.mail.client('agy-free'), tokens: h.tokens, certs,
      submitTimeoutMs: 300, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25,
    });
  } else {
    server = await startToolServer({
      harness, home: h.home, input, output,
      pubsub: h.mail.client(`${harness}-free`), tokens: h.tokens, certs,
      mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300,
    });
  }
  t.after(async () => {
    client.end();
    await server.closed;
  });
  await client.initialize();
  return client;
}

async function callTool(client, name, args) {
  const res = await client.request('tools/call', { name, arguments: args });
  assert.equal(res.error, undefined, `tools/call ${name} unexpected JSON-RPC error: ${JSON.stringify(res.error)}`);
  return res.result;
}

for (const harness of ['codex', 'copilot', 'antigravity']) {
  test(`${harness} MCP server: panel_change free frees held mailbox, treats not-held as non-error, and returns isError true with refreshed state on stale-holder or missing chat`, TS, async (t) => {
    const h = connectHome(t);
    await h.install(harness);
    h.withStore(harness, (store) => hold(store, C1, 'kq', 'home', NINE));
    const client = await servePanelServer(t, harness, h);

    // 1. Happy path free.
    const freed = await callTool(client, 'panel_change', { action: 'free', mailbox: 'kq/home', chat: C1 });
    assert.notEqual(freed.isError, true, `freed is not isError: ${textOf(freed)}`);
    assert.equal(freed.structuredContent?.result?.status, 'freed', JSON.stringify(freed));
    assert.equal(textOf(freed), freed.structuredContent?.result?.text);
    assert.equal(freed.structuredContent?.state?.mailboxes?.find((m) => m.bot === 'kq' && m.name === 'home'), undefined);
    const logPath = path.join(heyfleetDir(harness, { home: h.home }), CHATS_LOG);
    const logBefore = fs.readFileSync(logPath, 'utf8');
    assert.match(logBefore, new RegExp(`kq/home freed from chat ${C1}`), logBefore);

    // 2. Stale click when already unheld -> not-held, NOT an MCP error, no new log line.
    const already = await callTool(client, 'panel_change', { action: 'free', mailbox: 'kq/home', chat: C1 });
    assert.notEqual(already.isError, true, `not-held is not isError: ${textOf(already)}`);
    assert.equal(already.structuredContent?.result?.status, 'not-held', JSON.stringify(already));
    assert.equal(fs.readFileSync(logPath, 'utf8'), logBefore, 'no chats.log appended for not-held');

    // 3. Another chat (C2) takes kq/home; stale click with C1 -> isError true, C2 kept, refreshed state shows C2.
    h.withStore(harness, (store) => hold(store, C2, 'kq', 'home', TEN));
    const stale = await callTool(client, 'panel_change', { action: 'free', mailbox: 'kq/home', chat: C1 });
    assert.equal(stale.isError, true, `stale-holder refusal is isError: ${JSON.stringify(stale)}`);
    assert.equal(stale.structuredContent?.result?.status, 'refused', JSON.stringify(stale));
    assert.equal(stale.structuredContent?.state?.mailboxes?.find((m) => m.bot === 'kq' && m.name === 'home')?.chat, C2);
    assert.equal(h.dump(harness).chats.find((r) => r.bot === 'kq' && r.name === 'home')?.chat_id, C2, 'C2 still holds kq/home in store');
    assert.equal(fs.readFileSync(logPath, 'utf8'), logBefore, 'no chats.log appended for refusal');

    // 4. Missing chat -> isError true, C2 kept.
    const missing = await callTool(client, 'panel_change', { action: 'free', mailbox: 'kq/home' });
    assert.equal(missing.isError, true, `missing chat is isError: ${JSON.stringify(missing)}`);
    assert.equal(missing.structuredContent?.result?.status, 'refused');
    assert.equal(h.dump(harness).chats.find((r) => r.bot === 'kq' && r.name === 'home')?.chat_id, C2);
  });
}

// ============================================================ Section C: Shared MCP App panel (core/panel.js) in node:vm

class FakeNode {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this._text = '';
    this._value = '';
    this.className = '';
    this.type = '';
    this.disabled = false;
    this.attributes = {};
    this.onclick = null;
    this.onsubmit = null;
    this.id = '';
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = v === null || v === undefined ? '' : String(v);
    this.children = [];
  }
  get value() {
    return this._value;
  }
  set value(v) {
    this._value = v === null || v === undefined ? '' : String(v);
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  append(...xs) {
    for (const x of xs) {
      if (x instanceof FakeNode) this.children.push(x);
      else {
        const t = new FakeNode('#text');
        t._text = String(x);
        this.children.push(t);
      }
    }
  }
  replaceChildren(...xs) {
    this.children = [];
    this.append(...xs);
  }
  select() {
    this.selected = true;
  }
}

const allNodes = (node) => [node, ...node.children.flatMap(allNodes)];
const buttonsIn = (node) => allNodes(node).filter((n) => n.tagName === 'BUTTON');
const classesOf = (node) => (typeof node.className === 'string' ? node.className.split(/\s+/).filter(Boolean) : []);

function scriptOf(page) {
  const OPEN = '<script>';
  const CLOSE = '</script>';
  assert.equal(page.split(OPEN).length - 1, 1);
  assert.equal(page.split(CLOSE).length - 1, 1);
  return page.slice(page.indexOf(OPEN) + OPEN.length, page.indexOf(CLOSE));
}

const PAGE_IDS = {
  who: 'h1', connected: 'div', address: 'div', code: 'input', copy: 'button',
  add: 'form', 'add-code': 'input', friends: 'ul', added: 'ul', mailboxes: 'ul',
  refresh: 'button', status: 'div',
};

function pageState(mailboxes, over = {}) {
  return {
    app: 'codex',
    address: ADDRESS_CODEX,
    connected: true,
    problem: null,
    code: CODE_A,
    codeProblem: null,
    friends: [{ address: 'owner/mac-b/codex', account: 'b-msg@example.com', code: CODE_B, state: 'friend', jobs: 'ask' }],
    addedYou: [],
    mailboxes,
    atOnceLine: AT_ONCE_LINE,
    pressOn: true,
    ...over,
  };
}

async function bootPage({ html = panel.PANEL_HTML, first } = {}) {
  const sent = [];
  const listeners = { message: [], focus: [] };
  const body = new FakeNode('body');
  const byId = {};
  for (const [id, tag] of Object.entries(PAGE_IDS)) {
    const n = new FakeNode(tag);
    n.id = id;
    if (tag === 'button') n.textContent = id === 'copy' ? 'Copy' : 'Refresh';
    byId[id] = n;
    body.append(n);
  }
  const document = {
    visibilityState: 'visible',
    documentElement: { scrollWidth: 600, scrollHeight: 800 },
    getElementById: (id) => byId[id] ?? null,
    createElement: (tag) => new FakeNode(tag),
    addEventListener: () => {},
    execCommand: () => true,
  };
  const parent = { postMessage: (m) => sent.push(JSON.parse(JSON.stringify(m))) };
  let timerId = 0;
  // Timers are recorded and never fire so no real clock decides any verdict.
  const context = vm.createContext({
    parent,
    document,
    navigator: {},
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    setTimeout: () => (timerId += 1),
    clearTimeout: () => {},
    console,
  });
  vm.runInContext(scriptOf(html), context);

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  };
  const answered = new Set();
  const requests = () => sent.filter((m) => m.method && m.id !== undefined && m.method !== 'ui/notifications/size-changed');
  const open = () => requests().filter((m) => !answered.has(m.id));
  const reply = async (id, result) => {
    answered.add(id);
    for (const fn of listeners.message) fn({ source: parent, data: { jsonrpc: '2.0', id, result } });
    await flush();
  };
  const toolAnswer = (structuredContent, { text = JSON.stringify(structuredContent), isError = false } = {}) => ({
    content: [{ type: 'text', text }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  });
  const calls = (name) => requests().filter((m) => m.method === 'tools/call' && m.params?.name === name);
  const openCalls = (name) => open().filter((m) => m.method === 'tools/call' && m.params?.name === name);

  await flush();
  const init = open().find((m) => m.method === 'ui/initialize');
  assert.ok(init, 'ui/initialize sent');
  await reply(init.id, {});
  const st = openCalls('panel_state')[0];
  assert.ok(st, 'panel_state sent');
  await reply(st.id, toolAnswer(first));

  return {
    byId,
    body,
    reply,
    toolAnswer,
    requests,
    calls,
    openCalls,
    async click(btn) {
      if (!btn.disabled && typeof btn.onclick === 'function') btn.onclick({ preventDefault() {} });
      await flush();
    },
    mailboxRow(label) {
      const rows = byId.mailboxes.children.filter((li) => li.textContent.includes(label));
      assert.equal(rows.length, 1, `one mailbox row for ${label}: ${byId.mailboxes.children.map((c) => c.textContent).join(' | ')}`);
      return rows[0];
    },
    freeButtons(row) {
      return buttonsIn(row).filter((b) => b.textContent.trim() === 'Free');
    },
  };
}

for (const [label, html] of [['PANEL_HTML', panel.PANEL_HTML], ["panelPageFor('copilot')", panel.panelPageFor('copilot')]]) {
  test(`${label}: held non-Orca-home row renders quiet sibling Free button (never nested inside open-chat button); unheld and homeChat rows render no Free button`, T, async () => {
    const first = pageState([
      { bot: 'kq', name: 'home', chat: C1, since: NINE, fallback: false, press: true },
      { bot: 'kq', name: 'review', chat: C2, since: TEN, fallback: false, press: false, title: 'Release notes' },
      { bot: 'orca-bot', name: 'home', chat: HOME_S, since: null, fallback: false, press: true, homeChat: true },
      { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    ]);
    const page = await bootPage({ html, first });

    // 1. Held row with press: true -> open-chat <button class="mb"> AND sibling quiet <button>Free</button> (never nested).
    const pressRow = page.mailboxRow('kq/home');
    const openBtns = buttonsIn(pressRow).filter((b) => classesOf(b).includes('mb'));
    const freeBtns = page.freeButtons(pressRow);
    assert.equal(openBtns.length, 1, `one open-chat button on kq/home: ${pressRow.textContent}`);
    assert.equal(freeBtns.length, 1, `one Free button on kq/home: ${pressRow.textContent}`);
    assert.equal(freeBtns[0].type, 'button', 'Free button has type="button"');
    assert.ok(classesOf(freeBtns[0]).includes('quiet'), `Free button is quiet: className="${freeBtns[0].className}"`);
    assert.deepEqual(buttonsIn(openBtns[0]), [openBtns[0]], 'Free button MUST NOT be nested inside the open-chat <button>');
    assert.deepEqual(buttonsIn(freeBtns[0]), [freeBtns[0]], 'open-chat button MUST NOT be nested inside Free');

    // 2. Held row with press: false (Antigravity with title) -> <div class="mb"> and sibling quiet Free button.
    const agyRow = page.mailboxRow('kq/review');
    assert.equal(buttonsIn(agyRow).filter((b) => classesOf(b).includes('mb')).length, 0, 'no open-chat button when press is false');
    const agyFree = page.freeButtons(agyRow);
    assert.equal(agyFree.length, 1, `one Free button on press:false held row: ${agyRow.textContent}`);
    assert.equal(agyFree[0].type, 'button');
    assert.ok(classesOf(agyFree[0]).includes('quiet'), `Free button is quiet: className="${agyFree[0].className}"`);
    const mbDiv = allNodes(agyRow).find((n) => n.tagName === 'DIV' && classesOf(n).includes('mb'));
    assert.ok(mbDiv, 'non-press row uses <div class="mb">');
    assert.deepEqual(buttonsIn(mbDiv), [], 'Free button is a sibling of <div class="mb">, not inside it');

    // 3. homeChat: true row -> NO Free button.
    const homeRow = page.mailboxRow('orca-bot/home');
    assert.deepEqual(page.freeButtons(homeRow), [], 'homeChat: true row must not render Free button');

    // 4. Unheld row -> NO Free button.
    const unheldRow = page.mailboxRow('main/home');
    assert.deepEqual(page.freeButtons(unheldRow), [], 'unheld row must not render Free button');
  });

  test(`${label}: clicking Free on press:true and press:false rows sends panel_change free (never open), refreshes mailboxes, and updates #status`, T, async () => {
    const first = pageState([
      { bot: 'kq', name: 'home', chat: C1, since: NINE, fallback: false, press: true },
      { bot: 'kq', name: 'review', chat: C2, since: TEN, fallback: false, press: false, title: 'Release notes' },
      { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    ]);
    const page = await bootPage({ html, first });

    // Click Free on press: true row (kq/home).
    const before1 = page.requests().length;
    const [free1] = page.freeButtons(page.mailboxRow('kq/home'));
    assert.ok(free1, 'Free button exists on kq/home');
    await page.click(free1);
    const sent1 = page.requests().slice(before1);
    assert.equal(sent1.length, 1, `exactly one request on Free click: ${JSON.stringify(sent1)}`);
    assert.equal(sent1[0].method, 'tools/call');
    assert.equal(sent1[0].params.name, 'panel_change');
    assert.deepEqual(sent1[0].params.arguments, { action: 'free', mailbox: 'kq/home', chat: C1 });

    const after1 = pageState([
      { bot: 'kq', name: 'review', chat: C2, since: TEN, fallback: false, press: false, title: 'Release notes' },
      { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    ]);
    const msg1 = `Freed kq/home from chat ${C1}.`;
    await page.reply(sent1[0].id, page.toolAnswer({ result: { status: 'freed', text: msg1 }, state: after1 }, { text: msg1 }));
    assert.equal(page.byId.status.textContent, msg1);
    assert.ok(!page.byId.mailboxes.textContent.includes('kq/home'), 'kq/home removed from refreshed mailbox list');

    // Click Free on press: false row (kq/review, Antigravity with title).
    const before2 = page.requests().length;
    const [free2] = page.freeButtons(page.mailboxRow('kq/review'));
    assert.ok(free2, 'Free button exists on kq/review');
    await page.click(free2);
    const sent2 = page.requests().slice(before2);
    assert.equal(sent2.length, 1, JSON.stringify(sent2));
    assert.deepEqual(sent2[0].params.arguments, { action: 'free', mailbox: 'kq/review', chat: C2 });

    // Answer with a stale-holder refusal (isError: true + structuredContent) -> repaints new holder and shows refusal in #status.
    const after2 = pageState([
      { bot: 'kq', name: 'review', chat: C3, since: ELEVEN, fallback: false, press: false, title: 'New review' },
      { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    ]);
    const msg2 = 'nothing was changed: another chat now holds kq/review; the panel now shows who holds it';
    await page.reply(sent2[0].id, page.toolAnswer({ result: { status: 'refused', text: msg2 }, state: after2 }, { text: msg2, isError: true }));
    assert.equal(page.byId.status.textContent, msg2);
    const updatedRow = page.mailboxRow('kq/review');
    assert.ok(updatedRow.textContent.includes(C3), `refreshed row shows new holder C3: ${updatedRow.textContent}`);
    assert.ok(!updatedRow.textContent.includes(C2), `stale holder C2 replaced: ${updatedRow.textContent}`);
  });
}

test('PANEL_HTML: Free button is disabled while another panel_change is busy and re-enabled once settled', T, async () => {
  const first = pageState([
    { bot: 'kq', name: 'home', chat: C1, since: NINE, fallback: false, press: true },
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
  ]);
  const page = await bootPage({ first });
  const removeBtn = buttonsIn(page.byId.friends).find((b) => b.textContent.trim() === 'Remove');
  assert.ok(removeBtn, 'set-up: friend Remove button exists');
  const [freeBtn] = page.freeButtons(page.mailboxRow('kq/home'));
  assert.ok(freeBtn, 'Free button exists');
  assert.equal(freeBtn.disabled, false, 'Free enabled while idle');

  // Start Remove without answering yet.
  await page.click(removeBtn);
  const [pending] = page.openCalls('panel_change');
  assert.ok(pending, 'Remove in flight');
  assert.equal(freeBtn.disabled, true, 'Free button disabled while busy');

  const countBefore = page.calls('panel_change').length;
  await page.click(freeBtn);
  assert.equal(page.calls('panel_change').length, countBefore, 'clicking disabled Free sends nothing');

  await page.reply(pending.id, page.toolAnswer({ result: { status: 'removed', text: 'removed' }, state: first }, { text: 'removed' }));
  const [freeAfter] = page.freeButtons(page.mailboxRow('kq/home'));
  assert.equal(freeAfter.disabled, false, 'Free re-enabled after change settles');
});

// ============================================================ Section D: plugins/orca/lib/panel.js (panelChange)

const ORCA_NOW = T0 + 10 * DAY;

async function orcaPanelWorld(t, { withReview = true, withWaiting = false } = {}) {
  const s = scratch(t, 'orca-panel-free-');
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: T0, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const helper = makeBotFolder(home, 'shop-helper', HELPER_ID);
  holdHome(ctx.store, 'kq');
  holdHome(ctx.store, 'shop-helper');
  if (withReview) hold(ctx.store, OWN_S, 'kq', 'review', NINE);
  hold(ctx.store, DESK_S, 'shop-helper', 'desk', NINE);
  if (withWaiting) {
    // 1 unexpired unread notice routed to kq/review at ORCA_NOW.
    await ctx.seed(
      [{ n: 1, from: C, toBot: 'kq', toChat: 'review', body: 'ORCA-SECRET-NOTICE-BODY', created: ORCA_NOW - HOUR, expires: ORCA_NOW + DAY }],
      { now: ORCA_NOW - 30 * MINUTE },
    );
    // 1 unfinished read job read 8 days before ORCA_NOW (outside listOpenJobs 7-day window).
    const oldJob = jobFrom({ from: B, toBot: 'kq', toChat: 'review', body: 'ORCA-SECRET-JOB-BODY', created: T0 + MINUTE, expires: T0 + 3 * DAY });
    await deliver(ctx, [oldJob], T0 + 2 * DAY);
    const markedOld = ctx.store.db
      .prepare(`UPDATE messages SET state = 'read', read_at = ?, start = 'at-once', start_at = ? WHERE message_id = ?`)
      .run(T0 + 2 * DAY, T0 + 2 * DAY, oldJob.idHex);
    assert.equal(Number(markedOld.changes), 1, 'set-up: oldJob marked read');
  }
  ctx.lease.release();
  const fake = fakeOrca({
    ps: psOf([
      botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S), ownChat(OWN2_S)]),
      botHome(helper.path, 'Shop Helper', [ownChat(HELPER_S), ownChat(DESK_S)]),
    ]),
    chats: {
      [KQ_ID]: chatsOf('kq', [
        { id: HOME_S, home: true, title: 'Daily work' },
        { id: OWN_S, home: false, title: 'Code review' },
        { id: OWN2_S, home: false, title: 'Second review' },
      ]),
      [HELPER_ID]: chatsOf('Shop Helper', [
        { id: HELPER_S, home: true, title: 'Shop' },
        { id: DESK_S, home: false, title: 'Desk' },
      ]),
    },
  });
  const clock = () => ORCA_NOW;
  const opts = { home, orca: fake.orca, clock, pressOn: true };
  const logPath = path.join(heyfleetDir('orca', { home }), CHATS_LOG);
  const readLog = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '');
  return { s, home, store: ctx.store, opts, readLog };
}

test('orca panelChange free: frees held named chat kq/review with matching chat, logs to chats.log, preserves unread & open jobs, reports snapshot counts & routing to kq/home, returns refreshed Orca state', T, async (t) => {
  const { store, opts, readLog } = await orcaPanelWorld(t, { withReview: true, withWaiting: true });
  const tablesBefore = tableSnapshot(store);

  const out = await orcaPanelChange({ action: 'free', mailbox: 'kq/review', chat: OWN_S }, opts);
  assert.equal(out.status, 'freed', out.text);
  assert.ok(out.text.includes('kq/review') && out.text.includes(OWN_S), out.text);
  assert.match(out.text, /1 unread message/, out.text);
  assert.match(out.text, /1 open job/, out.text);
  assert.ok(out.text.includes('kq/home'), `routes to kq/home: ${out.text}`);
  assert.ok(!out.text.includes('ORCA-SECRET-NOTICE-BODY'), 'no notice body in answer');
  assert.ok(!out.text.includes('ORCA-SECRET-JOB-BODY'), 'no job body in answer');
  assert.ok(!out.text.includes('Code review'), 'no chat title in answer');

  assert.equal(store.db.prepare('SELECT 1 FROM chats WHERE bot = ? AND name = ?').get('kq', 'review'), undefined);
  assert.equal(store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get('kq', 'home')?.chat_id, 'orca-home:kq');
  assert.deepEqual(tableSnapshot(store), tablesBefore, 'messages/friends/audit preserved');
  assert.equal(readLog(), `${iso(ORCA_NOW)} kq/review freed from chat ${OWN_S}\n`);

  // Refreshed state: kq/review now unheld (unread still waits for it), kq/home stays held by HOME_S.
  const reviewRow = out.state?.mailboxes?.find((m) => m.bot === 'kq' && m.name === 'review');
  assert.ok(reviewRow, JSON.stringify(out.state?.mailboxes));
  assert.equal(reviewRow.chat, null);
  assert.equal(reviewRow.press, false);
  const homeRow = out.state?.mailboxes?.find((m) => m.bot === 'kq' && m.name === 'home');
  assert.equal(homeRow?.chat, HOME_S);
  assert.equal(homeRow?.homeChat, true);
  assert.deepEqual(out.state, await orcaPanelState(opts));
});

test('orca panelChange free: stale click on already-unheld mailbox returns not-held, writes no chats.log, and returns refreshed state', T, async (t) => {
  const { opts, readLog } = await orcaPanelWorld(t, { withReview: false });
  const out = await orcaPanelChange({ action: 'free', mailbox: 'kq/review', chat: OWN_S }, opts);
  assert.equal(out.status, 'not-held', out.text);
  assert.match(out.text, /no chat holds kq\/review/i, out.text);
  assert.equal(readLog(), '', 'no chats.log written');
  assert.equal(out.state?.setup, true);
  assert.equal(out.state?.mailboxes?.find((m) => m.bot === 'kq' && m.name === 'review'), undefined);
});

test('orca panelChange free: stale click when another chat (OWN2_S) now holds kq/review refuses without freeing OWN2_S and returns refreshed state showing OWN2_S', T, async (t) => {
  const { store, opts, readLog } = await orcaPanelWorld(t, { withReview: false });
  hold(store, OWN2_S, 'kq', 'review', TEN);

  const out = await orcaPanelChange({ action: 'free', mailbox: 'kq/review', chat: OWN_S }, opts);
  assert.equal(out.status, 'refused', out.text);
  assert.match(out.text, /another chat now holds kq\/review/i, out.text);
  assert.equal(store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get('kq', 'review')?.chat_id, OWN2_S, 'OWN2_S must NOT be freed');
  assert.equal(readLog(), '', 'no chats.log written');
  const row = out.state?.mailboxes?.find((m) => m.bot === 'kq' && m.name === 'review');
  assert.equal(row?.chat, OWN2_S, `state shows new holder OWN2_S: ${JSON.stringify(row)}`);
});

test('orca panelChange free: missing/empty chat or invalid mailbox is refused without modifying store or chats.log', T, async (t) => {
  const { store, opts, readLog } = await orcaPanelWorld(t, { withReview: true });
  const chatsBefore = store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all();

  for (const input of [
    { action: 'free', mailbox: 'kq/review' },
    { action: 'free', mailbox: 'kq/review', chat: '' },
    { action: 'free', mailbox: 'kq/review', chat: null },
    { action: 'free', mailbox: 'kq/review', chat: '   ' },
    { action: 'free', mailbox: '', chat: OWN_S },
    { action: 'free', mailbox: 'kq/review/extra', chat: OWN_S },
    { action: 'free', mailbox: 'BAD/review', chat: OWN_S },
  ]) {
    const out = await orcaPanelChange(input, opts);
    assert.equal(out.status, 'refused', `${JSON.stringify(input)}: ${out.text}`);
    assert.doesNotMatch(out.text, /action must be/i, `refused for invalid chat/mailbox, not unknown action: ${out.text}`);
    assert.deepEqual(store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all(), chatsBefore);
    assert.equal(out.state?.setup, true);
  }
  assert.equal(readLog(), '');
});

test('orca panelChange free: refuses kq/home (orca-home:kq) whether passed HOME_S or orca-home:kq without modifying store.db or chats.log', T, async (t) => {
  const { store, opts, readLog } = await orcaPanelWorld(t, { withReview: true });

  for (const input of [
    { action: 'free', mailbox: 'kq/home', chat: HOME_S },
    { action: 'free', mailbox: 'kq/home', chat: 'orca-home:kq' },
    { action: 'free', mailbox: 'kq', chat: HOME_S },
  ]) {
    const out = await orcaPanelChange(input, opts);
    assert.equal(out.status, 'refused', `${JSON.stringify(input)}: ${out.text}`);
    assert.match(out.text, /home chat|cannot be freed/i, out.text);
    assert.equal(store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get('kq', 'home')?.chat_id, 'orca-home:kq');
    const homeRow = out.state?.mailboxes?.find((m) => m.bot === 'kq' && m.name === 'home');
    assert.equal(homeRow?.chat, HOME_S);
    assert.equal(homeRow?.homeChat, true);
  }
  assert.equal(readLog(), '');
});
