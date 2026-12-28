// The title of a held chat in the panel: createTools' option `chatTitles` and
// panel_state / panel_change (core/tools.js), the tool servers of Antigravity
// (plugins/antigravity/scripts/server.js, whose default reads the app's own
// file in its home), of Codex and GitHub Copilot (core/tool-server.js), and the
// page (PANEL_HTML of core/panel.js).
// Written from the requirement and the public interface, not from the code
// (2026-12-28): spec chat-views "The panel of an app" (only the panels of Orca
// and Antigravity show a chat's title; Antigravity's from the app's own file,
// each time the panel is drawn, only for the chats that hold a name; where it
// cannot be found the row says so and still shows the chat's id and when it
// took the name, and the rest of the panel works as before; a row in
// Antigravity has no press) with its scenarios "Antigravity shows the title",
// "Antigravity has no title for the chat" and "The agent's list has no
// title"; design.md of the change antigravity-rows-show-the-chat-title, "How
// it works" ("Where": only in panel_state, not in `friends` `mailboxes`; "No
// press") and decision 4.
//
// The homes of the tool servers are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js); the titles file there is a real SQLite
// file made with node:sqlite. The page's one script runs in node:vm with a
// small fake DOM and a fake app, as in panel-page.test.js; its timers are
// recorded and never fire, so that no timer decides a result (owner's rule of
// 2026-12-28).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { startToolServer } from '../../core/tool-server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { PANEL_HTML } from '../../core/panel.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { A, ACCOUNT_A, HOUR, DAY, certs, setup } from '../core/helpers/messages.js';
import { APP_LS, TOKENS } from './antigravity/helpers.js';

// No per-test time limit, and none in the MCP client or at the close: each
// wait is for its event itself, and the outer process limit catches a stall
// (review of 2026-12-28).
const T = {};
const TS = { skip: SKIP };
const textOf = (result) => result.content.map((c) => c.text).join('');

// Made-up chat ids.
const C1 = '5b1e0c2a-2222-4a2b-9c3d-00000000b001';
const C2 = '5b1e0c2a-2222-4a2b-9c3d-00000000b002';
const C3 = '5b1e0c2a-2222-4a2b-9c3d-00000000b003';
const TITLE_1 = 'Release notes';
const TITLE_2 = 'Plan the trip';
const MARKER = 'MARKER-not-a-title-9e4c';

// ============================================================ a titles file

// <home>/.gemini/antigravity/conversation_summaries.db as design.md "How it
// works" describes it, in rollback-journal mode; the other columns hold
// MARKER.
function titlesFile(home, rows) {
  const file = path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title, summary TEXT, workspace TEXT)');
    const put = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, summary, workspace) VALUES (?, ?, ?, ?)');
    for (const [id, title] of rows) put.run(id, title, `${MARKER} summary`, `${MARKER} workspace`);
  } finally {
    db.close();
  }
  return file;
}

// ============================================================ createTools

const NOW = Date.now();
const SINCE1 = NOW - 3 * HOUR;
const SINCE2 = NOW - 2 * HOUR;

// A recording stand-in for chatTitles: each call's ids, answered by `answer`.
function titlesRecorder(answer) {
  const calls = [];
  return {
    calls,
    chatTitles: (ids) => {
      calls.push(Array.isArray(ids) ? [...ids] : ids);
      return answer(ids);
    },
  };
}

// The tools of Antigravity on a real store, where chat 1 holds kq/home and
// chat 2 kq/review, and no chat holds the fallback main/home.
function toolsHome(t, over = {}) {
  const ctx = setup(t, { prefix: 'panel-titles-tools-', acquire: false, storeNow: () => NOW });
  assert.equal(setChat(ctx.store, { chat: C1, bot: 'kq', now: SINCE1 }).status, 'set');
  assert.equal(setChat(ctx.store, { chat: C2, bot: 'kq', name: 'review', now: SINCE2 }).status, 'set');
  const make = (extra = {}) =>
    createTools({
      store: ctx.store,
      identity: A,
      address: 'owner/mac-a/antigravity',
      account: ACCOUNT_A,
      robot: null,
      submitTimeoutMs: 200,
      pollMs: 10,
      kick: () => {},
      clock: () => NOW,
      fallback: 'main',
      ...extra,
    });
  return { ...ctx, tools: make(over), make };
}

async function stateOf(tools) {
  const r = await tools.panel_state();
  assert.equal(r.status, 'ok', r.text);
  assert.ok(r.structuredContent && typeof r.structuredContent === 'object', JSON.stringify(r));
  return r.structuredContent;
}
const rowOf = (st, bot, name) => {
  const row = st.mailboxes.find((r) => r.bot === bot && r.name === name);
  assert.ok(row, `a row of ${bot}/${name}: ${JSON.stringify(st.mailboxes)}`);
  return row;
};
const withoutTitle = (rows) =>
  rows.map((r) => {
    const { title, ...rest } = r;
    return rest;
  });

test('createTools with chatTitles: panel_state gives each held row the title from the map; a row that no chat holds has no title key', T, async (t) => {
  const rec = titlesRecorder(() => new Map([[C1, TITLE_1], [C2, TITLE_2]]));
  const { tools } = toolsHome(t, { chatTitles: rec.chatTitles });
  const st = await stateOf(tools);
  assert.equal(rowOf(st, 'kq', 'home').title, TITLE_1);
  assert.equal(rowOf(st, 'kq', 'review').title, TITLE_2);
  const free = rowOf(st, 'main', 'home');
  assert.equal(free.chat, null);
  assert.ok(!Object.hasOwn(free, 'title'), `a row with chat null has no title key: ${JSON.stringify(free)}`);
});

test('createTools with chatTitles: it is called once per read of panel_state, with the ids of the held rows', T, async (t) => {
  const rec = titlesRecorder(() => new Map([[C1, TITLE_1]]));
  const { tools } = toolsHome(t, { chatTitles: rec.chatTitles });
  await stateOf(tools);
  assert.equal(rec.calls.length, 1, `once for one read: ${JSON.stringify(rec.calls)}`);
  assert.deepEqual([...rec.calls[0]].sort(), [C1, C2].sort(), 'the ids of the held rows');
  await stateOf(tools);
  assert.equal(rec.calls.length, 2, 'once more for the next read: a title is read each time the panel is drawn');
});

test('createTools with chatTitles: a held row that the map has no title for, or null for, gets title null', T, async (t) => {
  const rec = titlesRecorder(() => new Map([[C2, null]]));
  const { tools } = toolsHome(t, { chatTitles: rec.chatTitles });
  const st = await stateOf(tools);
  for (const name of ['home', 'review']) {
    const row = rowOf(st, 'kq', name);
    assert.ok(Object.hasOwn(row, 'title'), `kq/${name} has the key title`);
    assert.equal(row.title, null, `kq/${name}`);
  }
  assert.ok(!Object.hasOwn(rowOf(st, 'main', 'home'), 'title'));
});

test('createTools with chatTitles: a function that answers with a promise of a Map works too', T, async (t) => {
  const rec = titlesRecorder(async () => new Map([[C1, TITLE_1], [C2, TITLE_2]]));
  const { tools } = toolsHome(t, { chatTitles: rec.chatTitles });
  const st = await stateOf(tools);
  assert.equal(rowOf(st, 'kq', 'home').title, TITLE_1);
  assert.equal(rowOf(st, 'kq', 'review').title, TITLE_2);
});

for (const [what, chatTitles] of [
  ['throws', () => {
    throw new Error('the titles file is gone');
  }],
  ['rejects', async () => {
    throw new Error('the titles file is gone');
  }],
]) {
  test(`createTools with chatTitles that ${what}: panel_state still answers ok, the held rows have title null, and the rest is as without titles`, T, async (t) => {
    const { tools, make } = toolsHome(t, { chatTitles });
    const st = await stateOf(tools);
    for (const name of ['home', 'review']) {
      const row = rowOf(st, 'kq', name);
      assert.ok(Object.hasOwn(row, 'title'), `kq/${name} has the key title`);
      assert.equal(row.title, null);
    }
    assert.ok(!Object.hasOwn(rowOf(st, 'main', 'home'), 'title'));
    const plain = await stateOf(make());
    assert.deepEqual(withoutTitle(st.mailboxes), plain.mailboxes, 'the rows are as without titles, but for the title');
    assert.deepEqual({ ...st, mailboxes: null }, { ...plain, mailboxes: null }, 'the rest of the panel is as before');
  });
}

test('createTools with chatTitles: nothing else of a row changes, press included; the rest of the state is the same as without it', T, async (t) => {
  const rec = titlesRecorder(() => new Map([[C1, TITLE_1], [C2, TITLE_2]]));
  const { tools, make } = toolsHome(t, { chatTitles: rec.chatTitles });
  const st = await stateOf(tools);
  const plain = await stateOf(make());
  for (const r of plain.mailboxes) assert.ok(!Object.hasOwn(r, 'title'), `without chatTitles no title: ${JSON.stringify(r)}`);
  assert.deepEqual(withoutTitle(st.mailboxes), plain.mailboxes);
  for (const r of st.mailboxes) assert.equal(r.press, false, `${r.bot}/${r.name}: no press`);
  assert.deepEqual({ ...st, mailboxes: null }, { ...plain, mailboxes: null });
});

test('createTools with chatTitles: the state after panel_change carries the titles too, read again for it', T, async (t) => {
  const rec = titlesRecorder(() => new Map([[C1, TITLE_1]]));
  const { tools } = toolsHome(t, { chatTitles: rec.chatTitles });
  const r = await tools.panel_change({ action: 'open', mailbox: 'kq/home' });
  const after = r.structuredContent?.state;
  assert.ok(after && Array.isArray(after.mailboxes), `the state after the change: ${JSON.stringify(r)}`);
  assert.equal(rowOf(after, 'kq', 'home').title, TITLE_1);
  assert.equal(rowOf(after, 'kq', 'review').title, null);
  assert.ok(!Object.hasOwn(rowOf(after, 'main', 'home'), 'title'));
  assert.equal(rec.calls.length, 1, 'read once for that state');
  assert.deepEqual(after, await stateOf(tools), 'the same state as the next panel_state');
});

test('createTools without chatTitles: no row has a title key, as today', T, async (t) => {
  const { tools } = toolsHome(t);
  const st = await stateOf(tools);
  assert.ok(st.mailboxes.length >= 3, JSON.stringify(st.mailboxes));
  for (const r of st.mailboxes) assert.ok(!Object.hasOwn(r, 'title'), JSON.stringify(r));
  const r = await tools.panel_change({ action: 'open', mailbox: 'kq/home' });
  for (const row of r.structuredContent.state.mailboxes) assert.ok(!Object.hasOwn(row, 'title'), JSON.stringify(row));
});

test('createTools with chatTitles: friends mailboxes carries no title, in its rows or its text, and does not call chatTitles', T, async (t) => {
  const rec = titlesRecorder(() => new Map([[C1, TITLE_1], [C2, TITLE_2]]));
  const { tools, make } = toolsHome(t, { chatTitles: rec.chatTitles });
  const out = await tools.friends({ action: 'mailboxes' });
  assert.equal(out.status, 'ok', out.text);
  assert.deepEqual(rec.calls, [], 'chatTitles was not called');
  for (const r of out.mailboxes) assert.ok(!Object.hasOwn(r, 'title'), JSON.stringify(r));
  const all = JSON.stringify(out);
  for (const title of [TITLE_1, TITLE_2]) assert.ok(!all.includes(title), `no title in the answer: ${all}`);
  assert.deepEqual(out, await make().friends({ action: 'mailboxes' }), 'the same answer as without chatTitles');
});

// ============================================================ the tool servers

// One tool server of `harness` on `home`, closed when the test ends, set up
// as the panel tests of the servers do (panel-servers.test.js).
async function serve(t, harness, home, { pubsub, tokens = TOKENS, chatTitles } = {}) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const titles = chatTitles === undefined ? {} : { chatTitles };
  let server;
  if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home, env: {}, parentExecutable: APP_LS, input, output, pubsub, tokens, certs,
      submitTimeoutMs: 300, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25, ...titles,
    });
  } else {
    server = await startToolServer({
      harness, home, input, output, pubsub, tokens, certs, submitTimeoutMs: 300,
      mailroom: { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10, onError: () => {} },
    });
  }
  t.after(async () => {
    client.end();
    await server.closed;
  });
  await client.initialize();
  return { client, server };
}

async function serverState(client) {
  const r = await client.call('panel_state');
  assert.notEqual(r.isError, true, `panel_state: ${textOf(r)}`);
  assert.ok(r.structuredContent && typeof r.structuredContent === 'object', `panel_state has structuredContent: ${JSON.stringify(r)}`);
  assert.deepEqual(JSON.parse(textOf(r)), r.structuredContent, 'the text is the same state as JSON');
  return r.structuredContent;
}

// A set-up home of `harness` where chat 1 holds kq/home and chat 2 qa/review;
// `rows`, when given, go into the titles file of that home.
async function world(t, harness, { rows, ...opts } = {}) {
  const h = connectHome(t);
  await h.install(harness);
  const since1 = Date.now() - HOUR;
  const since2 = Date.now() - DAY;
  h.withStore(harness, (store) => {
    assert.equal(setChat(store, { chat: C1, bot: 'kq', name: 'home', now: since1 }).status, 'set');
    assert.equal(setChat(store, { chat: C2, bot: 'qa', name: 'review', now: since2 }).status, 'set');
  });
  const file = rows ? titlesFile(h.home, rows) : null;
  const { client } = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens, ...opts });
  return { h, client, file, since1, since2 };
}

test('antigravity: panel_state gives a held row the title from the app\'s file in its home, null where it has none, and no title key on a row that no chat holds; no row has a press', TS, async (t) => {
  const w = await world(t, 'antigravity', { rows: [[C1, TITLE_1], [C3, 'A chat that holds no name']] });
  const st = await serverState(w.client);
  const kq = rowOf(st, 'kq', 'home');
  assert.equal(kq.title, TITLE_1);
  assert.equal(kq.chat, C1, 'the row still shows the chat by its id');
  assert.equal(kq.since, w.since1, 'and when it took the name');
  const qa = rowOf(st, 'qa', 'review');
  assert.ok(Object.hasOwn(qa, 'title'), 'a held row with no title in the file has the key title');
  assert.equal(qa.title, null);
  const free = rowOf(st, 'main', 'home');
  assert.equal(free.chat, null);
  assert.ok(!Object.hasOwn(free, 'title'), JSON.stringify(free));
  for (const r of st.mailboxes) assert.equal(r.press, false, `${r.bot}/${r.name}: no press`);
  assert.equal(st.pressOn, false);
  const all = JSON.stringify(st);
  assert.ok(!all.includes(MARKER), `nothing else of the file: ${all}`);
  assert.ok(!all.includes('A chat that holds no name'), 'no title of a chat that holds no name');
});

test('antigravity: the state after panel_change carries the titles too, and a press opens nothing', TS, async (t) => {
  const w = await world(t, 'antigravity', { rows: [[C1, TITLE_1]] });
  const r = await w.client.call('panel_change', { action: 'open', mailbox: 'kq/home' });
  const sc = r.structuredContent;
  assert.ok(sc && sc.state && Array.isArray(sc.state.mailboxes), JSON.stringify(r));
  assert.equal(sc.result.status, 'not-opened', sc.result.text);
  assert.equal(rowOf(sc.state, 'kq', 'home').title, TITLE_1);
  assert.equal(rowOf(sc.state, 'qa', 'review').title, null);
  assert.ok(!Object.hasOwn(rowOf(sc.state, 'main', 'home'), 'title'));
});

test('antigravity: a title renamed in the app shows at the next read of the panel', TS, async (t) => {
  const w = await world(t, 'antigravity', { rows: [[C1, TITLE_1]] });
  assert.equal(rowOf(await serverState(w.client), 'kq', 'home').title, TITLE_1);
  const db = new DatabaseSync(w.file);
  db.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('Release notes, final', C1);
  db.close();
  assert.equal(rowOf(await serverState(w.client), 'kq', 'home').title, 'Release notes, final');
});

test('antigravity: with no titles file in its home, the held rows have title null and the rest of the panel is shown', TS, async (t) => {
  const w = await world(t, 'antigravity');
  const st = await serverState(w.client);
  assert.equal(st.app, 'antigravity');
  assert.equal(st.connected, true);
  assert.equal(st.code, w.h.me('antigravity').code);
  for (const [bot, name, chat] of [['kq', 'home', C1], ['qa', 'review', C2]]) {
    const row = rowOf(st, bot, name);
    assert.equal(row.chat, chat);
    assert.ok(Object.hasOwn(row, 'title'), `${bot}/${name} has the key title`);
    assert.equal(row.title, null);
  }
  assert.ok(!Object.hasOwn(rowOf(st, 'main', 'home'), 'title'));
});

for (const [what, make] of [
  ['throws', () => () => {
    throw new Error('the titles file cannot be read');
  }],
  ['rejects', () => async () => {
    throw new Error('the titles file cannot be read');
  }],
]) {
  test(`antigravity: a chatTitles option that ${what} gives title null, and the panel still answers`, TS, async (t) => {
    const w = await world(t, 'antigravity', { rows: [[C1, TITLE_1]], chatTitles: make() });
    const st = await serverState(w.client);
    assert.equal(st.app, 'antigravity');
    for (const [bot, name] of [['kq', 'home'], ['qa', 'review']]) {
      const row = rowOf(st, bot, name);
      assert.ok(Object.hasOwn(row, 'title'), `${bot}/${name} has the key title`);
      assert.equal(row.title, null);
    }
    assert.ok(!Object.hasOwn(rowOf(st, 'main', 'home'), 'title'));
  });
}

test('antigravity: a chatTitles option replaces the file; it is called with the ids of the held rows', TS, async (t) => {
  const rec = titlesRecorder(() => new Map([[C1, 'From the option'], [C2, 'Also from the option']]));
  const w = await world(t, 'antigravity', { rows: [[C1, TITLE_1]], chatTitles: rec.chatTitles });
  const st = await serverState(w.client);
  assert.equal(rowOf(st, 'kq', 'home').title, 'From the option');
  assert.equal(rowOf(st, 'qa', 'review').title, 'Also from the option');
  assert.equal(rec.calls.length, 1);
  assert.deepEqual([...rec.calls[0]].sort(), [C1, C2].sort());
});

test('antigravity: friends mailboxes, the agent\'s list, names each chat by its id with no title, and does not call chatTitles', TS, async (t) => {
  const rec = titlesRecorder(() => new Map([[C1, TITLE_1], [C2, TITLE_2]]));
  const w = await world(t, 'antigravity', { rows: [[C1, TITLE_1], [C2, TITLE_2]], chatTitles: rec.chatTitles });
  const r = await w.client.call('friends', { action: 'mailboxes' });
  assert.notEqual(r.isError, true, textOf(r));
  const all = JSON.stringify(r);
  assert.ok(all.includes(C1) && all.includes(C2), `each chat by its id: ${textOf(r)}`);
  for (const title of [TITLE_1, TITLE_2]) assert.ok(!all.includes(title), `no title: ${all}`);
  assert.doesNotMatch(textOf(r), /title/i);
  assert.deepEqual(rec.calls, [], 'chatTitles was not called');
});

test('antigravity: friends mailboxes with the default reader carries no title of the file either', TS, async (t) => {
  const w = await world(t, 'antigravity', { rows: [[C1, TITLE_1], [C2, TITLE_2]] });
  const r = await w.client.call('friends', { action: 'mailboxes' });
  assert.notEqual(r.isError, true, textOf(r));
  const all = JSON.stringify(r);
  assert.ok(all.includes(C1), textOf(r));
  for (const title of [TITLE_1, TITLE_2]) assert.ok(!all.includes(title), `no title: ${all}`);
});

for (const harness of ['codex', 'copilot']) {
  test(`${harness} (startToolServer): no row has a title key, also when an Antigravity titles file with those chats is in its home`, TS, async (t) => {
    const w = await world(t, harness, { rows: [[C1, TITLE_1], [C2, TITLE_2]] });
    const st = await serverState(w.client);
    assert.equal(rowOf(st, 'kq', 'home').chat, C1);
    for (const r of st.mailboxes) assert.ok(!Object.hasOwn(r, 'title'), `${harness}: ${JSON.stringify(r)}`);
    const all = JSON.stringify(st);
    for (const title of [TITLE_1, TITLE_2]) assert.ok(!all.includes(title), `${harness}: no title: ${all}`);
    const r = await w.client.call('panel_change', { action: 'open', mailbox: 'qa/review' });
    for (const row of r.structuredContent?.state?.mailboxes ?? []) assert.ok(!Object.hasOwn(row, 'title'), `${harness} after a change: ${JSON.stringify(row)}`);
  });
}

// ============================================================ the page

// Made-up friend code, 52 characters.
const CODE_A = 'A'.repeat(52);
const RECEIVED = Date.UTC(2027, 0, 15, 9, 0);
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';

function pageState(mailboxes) {
  return {
    app: 'antigravity',
    address: 'someone/mac-x/antigravity',
    connected: true,
    problem: null,
    code: CODE_A,
    codeProblem: null,
    friends: [],
    addedYou: [],
    mailboxes,
    atOnceLine: AT_ONCE_LINE,
    pressOn: false,
  };
}

// The text of the page's one script, between the exact strings <script> and
// </script> of our own fixed page; each occurs exactly once.
function scriptOf(page) {
  const OPEN = '<script>';
  const CLOSE = '</script>';
  const count = (text) => page.split(text).length - 1;
  assert.equal(count(OPEN), 1, 'the page has one script: one <script>');
  assert.equal(count(CLOSE), 1, 'the page has one script: one </script>');
  const start = page.indexOf(OPEN) + OPEN.length;
  const end = page.indexOf(CLOSE);
  assert.ok(end > start, 'the script closes after it opens');
  return page.slice(start, end);
}

// A small fake DOM, as in panel-page.test.js, with a classList over className
// and an innerHTML that is recorded and never parsed: a title that went in
// as HTML shows as no text and no element here.
const htmlWrites = [];
class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this._text = '';
    this._value = '';
    this.className = '';
    this.type = '';
    this.disabled = false;
    this.dataset = {};
    this.onclick = null;
    this.onsubmit = null;
    this.id = '';
    this.attributes = {};
    const node = this;
    this.classList = {
      add: (...names) => {
        const set = new Set(node.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        node.className = [...set].join(' ');
      },
      remove: (...names) => {
        node.className = node.className.split(/\s+/).filter((n) => n && !names.includes(n)).join(' ');
      },
      contains: (name) => node.className.split(/\s+/).includes(name),
      toggle: (name, force) => {
        const has = node.classList.contains(name);
        const want = force === undefined ? !has : Boolean(force);
        if (want && !has) node.classList.add(name);
        if (!want && has) node.classList.remove(name);
        return want;
      },
    };
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = v === null || v === undefined ? '' : String(v);
    this.children = [];
  }
  get innerText() {
    return this.textContent;
  }
  set innerText(v) {
    this.textContent = v;
  }
  get innerHTML() {
    return this._html ?? '';
  }
  set innerHTML(v) {
    htmlWrites.push(String(v));
    this._html = String(v);
    this._text = '';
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
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  append(...xs) {
    for (const x of xs) {
      if (x instanceof Node) this.children.push(x);
      else {
        const t = new Node('#text');
        t._text = String(x);
        this.children.push(t);
      }
    }
  }
  appendChild(x) {
    this.append(x);
    return x;
  }
  replaceChildren(...xs) {
    this.children = [];
    this.append(...xs);
  }
  addEventListener() {}
  select() {
    this.selected = true;
  }
}
const all = (node) => [node, ...node.children.flatMap(all)];
const classesOf = (n) => (typeof n.className === 'string' ? n.className.split(/\s+/).filter(Boolean) : []);
const titleElements = (node) => all(node).filter((n) => classesOf(n).includes('title'));

const IDS = { who: 'h1', connected: 'div', address: 'div', code: 'input', copy: 'button', add: 'form', 'add-code': 'input', friends: 'ul', added: 'ul', mailboxes: 'ul', refresh: 'button', status: 'div' };

// The page, booted: answers ui/initialize with {} and the first panel_state
// with `first`. Its timers are recorded and never fire.
async function boot(first) {
  const sent = [];
  const listeners = {};
  const body = new Node('body');
  const byId = {};
  for (const [id, tag] of Object.entries(IDS)) {
    const n = new Node(tag);
    n.id = id;
    if (tag === 'button') n.textContent = id === 'copy' ? 'Copy' : 'Refresh';
    byId[id] = n;
    body.append(n);
  }
  const document = {
    visibilityState: 'visible',
    documentElement: { scrollWidth: 600, scrollHeight: 800 },
    getElementById: (id) => byId[id] ?? null,
    createElement: (tag) => new Node(tag),
    createTextNode: (text) => {
      const n = new Node('#text');
      n._text = String(text);
      return n;
    },
    addEventListener: () => {},
    execCommand: () => true,
  };
  const parent = { postMessage: (m) => sent.push(JSON.parse(JSON.stringify(m))) };
  let timer = 0;
  const context = vm.createContext({
    parent,
    document,
    navigator: {},
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    setTimeout: () => (timer += 1),
    clearTimeout: () => {},
    console,
  });
  vm.runInContext(scriptOf(PANEL_HTML), context);
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
  };
  const reply = async (id, result) => {
    for (const fn of listeners.message ?? []) fn({ source: parent, data: { jsonrpc: '2.0', id, result } });
    await flush();
  };
  await flush();
  const init = sent.find((m) => m.method === 'ui/initialize');
  assert.ok(init, `the page sends ui/initialize first: ${JSON.stringify(sent)}`);
  await reply(init.id, {});
  const st = sent.find((m) => m.method === 'tools/call' && m.params?.name === 'panel_state');
  assert.ok(st, `then panel_state: ${JSON.stringify(sent)}`);
  await reply(st.id, { content: [{ type: 'text', text: JSON.stringify(first) }], structuredContent: first });
  return { byId, body, sent };
}

// The row of the page for the mailbox bot/name: the one item of the list of
// mailboxes whose text names it.
function pageRow(page, bot, name) {
  const items = page.byId.mailboxes.children.filter((li) => li.textContent.includes(`${bot}/${name}`));
  assert.equal(items.length, 1, `one row of ${bot}/${name}: ${page.byId.mailboxes.textContent}`);
  return items[0];
}

const HELD = (over = {}) => ({ bot: 'kq', name: 'home', chat: C1, since: RECEIVED, fallback: false, press: false, ...over });
const FREE = (over = {}) => ({ bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false, ...over });

test('the page: a held row with a title shows it in an element of class title, and still shows chat <id> and since', T, async () => {
  const page = await boot(pageState([HELD({ title: TITLE_1 }), FREE()]));
  const row = pageRow(page, 'kq', 'home');
  const titles = titleElements(row);
  assert.equal(titles.length, 1, `one title element: ${row.textContent}`);
  assert.equal(titles[0].textContent, TITLE_1);
  assert.ok(!classesOf(titles[0]).includes('none'), 'a found title is not marked none');
  assert.ok(row.textContent.includes(`chat ${C1}`), row.textContent);
  assert.ok(row.textContent.includes(' since '), row.textContent);
  assert.ok(!row.textContent.includes('no title found'), row.textContent);
});

test('the page: a held row with title null says "no title found" in an element of class title none, and still shows chat <id> and since', T, async () => {
  const page = await boot(pageState([HELD({ title: null }), FREE()]));
  const row = pageRow(page, 'kq', 'home');
  const titles = titleElements(row);
  assert.equal(titles.length, 1, `one title element: ${row.textContent}`);
  assert.equal(titles[0].textContent, 'no title found');
  assert.ok(classesOf(titles[0]).includes('none'), `class title none: ${titles[0].className}`);
  assert.ok(row.textContent.includes(`chat ${C1}`), row.textContent);
  assert.ok(row.textContent.includes(' since '), row.textContent);
});

test('the page: a held row with no title key is drawn as before, with no title element', T, async () => {
  const page = await boot(pageState([HELD(), FREE()]));
  const row = pageRow(page, 'kq', 'home');
  assert.deepEqual(titleElements(row), [], `no title element: ${row.textContent}`);
  assert.ok(row.textContent.includes(`chat ${C1}`), row.textContent);
  assert.ok(row.textContent.includes(' since '), row.textContent);
  assert.ok(!row.textContent.includes('no title found'), row.textContent);
});

test('the page: a row with a title is the row with no title key, with the title added', T, async () => {
  const plain = pageRow(await boot(pageState([HELD(), FREE()])), 'kq', 'home');
  const titled = pageRow(await boot(pageState([HELD({ title: TITLE_2 }), FREE()])), 'kq', 'home');
  const [title] = titleElements(titled);
  assert.ok(title, 'a title element');
  // Compared by the texts of the leaves (nodes with no children), not by the
  // row's whole text: textContent joins its parts with no space, and the
  // interface does not fix where the title stands (2026-12-28). The titled
  // row has every leaf text of the plain row, and the title besides.
  const leaves = (node) => all(node).filter((n) => n.children.length === 0 && n.textContent !== '').map((n) => n.textContent);
  const titledLeaves = leaves(titled);
  const at = titledLeaves.indexOf(TITLE_2);
  assert.ok(at >= 0, `the title is a leaf of its own: ${JSON.stringify(titledLeaves)}`);
  titledLeaves.splice(at, 1);
  assert.deepEqual(titledLeaves.sort(), leaves(plain).sort(), 'the rest is the plain row, nothing lost and nothing else added');
});

test('the page: a row that no chat holds is drawn as before, whatever title says', T, async () => {
  const before = pageRow(await boot(pageState([HELD(), FREE()])), 'main', 'home').textContent;
  for (const title of ['A stray title', null]) {
    const page = await boot(pageState([HELD(), FREE({ title })]));
    const row = pageRow(page, 'main', 'home');
    assert.ok(row.textContent.includes('held by no chat'), row.textContent);
    assert.deepEqual(titleElements(row), [], `no title element for title ${title}: ${row.textContent}`);
    assert.ok(!row.textContent.includes('A stray title'), row.textContent);
    assert.ok(!row.textContent.includes('no title found'), row.textContent);
    assert.equal(row.textContent, before, 'the same text as before');
  }
});

test('the page: a title that looks like HTML is shown as text, not as an element', T, async () => {
  htmlWrites.length = 0;
  const page = await boot(pageState([HELD({ title: '<b>x</b><img src=y onerror=z>' }), FREE()]));
  const row = pageRow(page, 'kq', 'home');
  const [title] = titleElements(row);
  assert.ok(title, `a title element: ${row.textContent}`);
  assert.equal(title.textContent, '<b>x</b><img src=y onerror=z>');
  assert.ok(!all(page.body).some((n) => n.tagName === 'B' || n.tagName === 'IMG'), 'no element was made of the title');
  assert.ok(!htmlWrites.some((h) => h.includes('<b>x</b>')), `the title was not set as HTML: ${JSON.stringify(htmlWrites)}`);
});
