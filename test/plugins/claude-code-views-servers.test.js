// The tool server of Claude Code (core/tool-server.js, harness claude-code)
// in step 9 of the change hand-over-jobs-with-trust-per-friend: the page-only
// tools that the plugin's mod calls, and no page.
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec chat-views "Where each app shows the choice and the
// panel" (Claude Code: the choice and the panel drawn by the plugin's mod),
// "The panel of an app" (the mailboxes, the press on a held row behind a
// switch per app, by the app's own means: in Claude Code a link that the app
// itself opens; a row that no chat holds does nothing), "A press is checked
// against the record", "No card, no window and no web page" (no web page in an
// app that draws by its own means); harness-plugins "The same tools
// everywhere" (the page-only tools are marked for the app alone; before setup
// every tool answers "not set up"); design.md of the change, decisions 18,
// 40, 42, 43, 44 (Claude Code: claude://code/continue?session=<local id>, the
// local id recorded under claude-code/chat/<session_id>), 64 to 69.
// The plugin starts no program (2026-12-25): Claude Code gives no openChat,
// and panel_change open opens nothing there; the row's link is the press.
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js). core/panel.js is loaded in each test
// that needs it, so that a missing export fails each test by name.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startToolServer, TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { setChat, writeClaudeChat, issueTicket } from '../../core/chats.js';
import { openStore } from '../../core/store.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, MINUTE, HOUR, DAY } from '../core/helpers/messages.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { notSetUp } from '../core/helpers/not-set-up.js';
import { scratch } from '../core/helpers/procs.js';
import { CHOICE_TOOL_NAMES, JOB_CHOICE_TOLD, JOB_CHOICE } from '../core/helpers/choice-page.js';
import { TOKENS } from './antigravity/helpers.js';
import { jobHome, waitingJobs, jobRow, reportsOf, within } from './choice-home.js';

const T = { timeout: 120_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const HARNESS = 'claude-code';
const loadPanel = () => import('../../core/panel.js');
const textOf = (r) => r.content.map((c) => c.text).join('');
const FIVE = TOOL_DEFINITIONS.map((d) => d.name);
const MOD_PANEL_TOOLS = ['panel_state', 'panel_change'];

// Chat ids as Claude Code gives them (session_id), and the local ids that the
// plugin records for them.
const C1 = '5f0c2a1e-0000-4000-8000-0000000000c1';
const C2 = '5f0c2a1e-0000-4000-8000-0000000000c2';
const C3 = '5f0c2a1e-0000-4000-8000-0000000000c3';
const L1 = 'local_ab12-cd';
const L2 = 'local_ef34-gh';
const link = (local) => `claude://code/continue?session=${local}`;

// One tool server of Claude Code on `home`, closed when the test ends. Only
// the options given are passed on.
async function serve(t, home, { pubsub, tokens = TOKENS, ...given } = {}) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 30_000 });
  const server = await startToolServer({
    harness: HARNESS, home, input, output, pubsub, tokens, certs, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300, ...given,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'the claude-code tool server to close');
  });
  const init = await client.initialize();
  return { client, init, server };
}

const TABLES = ['chats', 'friends', 'messages', 'outbox', 'audit', 'sent', 'pending'];
const tablesOf = (h) => {
  const d = h.dump(HARNESS);
  return Object.fromEntries(TABLES.map((name) => [name, d[name]]));
};
const hold = (h, chat, bot, name, now) =>
  h.withStore(HARNESS, (store) => assert.equal(setChat(store, { chat, bot, name, now }).status, 'set', `set-up: ${chat} holds ${bot}/${name}`));

async function state(client) {
  const r = await client.call('panel_state');
  assert.notEqual(r.isError, true, `panel_state: ${textOf(r)}`);
  assert.ok(r.structuredContent && typeof r.structuredContent === 'object', JSON.stringify(r));
  return r.structuredContent;
}
async function change(client, args) {
  const r = await client.call('panel_change', args);
  assert.ok(r.structuredContent && typeof r.structuredContent === 'object', JSON.stringify(r));
  return { r, result: r.structuredContent.result, after: r.structuredContent.state };
}

// The record of a chat's Claude Code process, as the prompt hook writes it.
const record = (h, chat, local) => h.withStore(HARNESS, (store) => writeClaudeChat(store, chat, { pid: 4242, local }));

// A mailbox row with a link that is null left out, so that "no link key" and
// "link: null" read the same.
const plainRow = ({ link: l, ...row }) => (l === null || l === undefined ? row : { ...row, link: l });

// The world of Claude Code: Codex is a friend, Copilot added it and it has
// not added Copilot yet; chat 1 has held kq/home since `since`, with a local
// id recorded; chat 3 has held kq/review since `since3`, with a local id that
// is no local id; chat 2 holds nothing and has a local id recorded; a current
// unread message from Codex waits for qa/review, which no chat holds.
async function world(t, opts = {}) {
  const h = connectHome(t);
  await h.installAll(HARNESS, 'codex', 'copilot');
  h.befriend(HARNESS, 'codex');
  h.keepHello(HARNESS, h.me('copilot'));
  h.cardArrives(HARNESS, 'copilot');
  const since = Date.now() - HOUR;
  hold(h, C1, 'kq', 'home', since);
  const since3 = since + MINUTE;
  hold(h, C3, 'kq', 'review', since3);
  record(h, C1, L1);
  record(h, C2, L2);
  record(h, C3, 'local_x; rm -rf ~');
  const there = h.me('codex');
  h.withStore(HARNESS, (store) => {
    store.db.prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state)
       VALUES (?, 'notice', ?, 'alpha', ?, 'qa', 'review', ?, 'a message', ?, ?, ?, 'none', 1, 'unread')`,
    ).run('b'.repeat(32), there.id, `${there.address}/alpha`, `${there.address}/alpha`, Date.now() - MINUTE, Date.now() + DAY, there.account);
  });
  const { client, init } = await serve(t, h.home, { pubsub: h.mail.client('claude-code-server'), tokens: h.tokens, ...opts });
  return { h, client, init, since, since3 };
}

const byPair = (a, b) => `${a.bot}/${a.name}`.localeCompare(`${b.bot}/${b.name}`);

// ============================================================ core/panel.js

// After the first round of live checks (2026-12-26), the press is on in Codex.
// In Claude Code it stays off: its live check (2026-12-26) found the mailbox
// rows of the mod's pane drawn as plain text, and a press did nothing. GitHub
// Copilot draws no panel since 2026-12-26 (a Copilot chat that the app brought
// back after its idle unload got no Heyfleet tool server while page tools were
// offered).
test('core/panel.js: PANEL_MOD_HARNESSES is Claude Code; PANEL_HARNESSES is Codex and Antigravity; the press is off in Claude Code and on in Codex', async () => {
  const panel = await loadPanel();
  assert.deepEqual([...panel.PANEL_MOD_HARNESSES], ['claude-code']);
  assert.deepEqual([...panel.PANEL_HARNESSES].sort(), ['antigravity', 'codex']);
  assert.equal(panel.PANEL_PRESS_ON['claude-code'], false, 'stays off after the live check found the rows drawn as plain text (2026-12-26)');
  assert.equal(panel.PANEL_PRESS_ON.codex, true, 'on after the first round of live checks (2026-12-26)');
});

// ============================================================ what is listed and served

// With the choice on by default since its live check (2026-12-26), the three
// tools of the choice come between the five tools and the panel's two.
test('claude-code: lists the three tools of the choice and then panel_state and panel_change after the five tools, as core/panel.js defines them, and no open_panel; serves no page, also before setup', T, async (t) => {
  const { PANEL_TOOL_DEFINITIONS } = await loadPanel();
  const s = scratch(t, 'cc-panel-bare-');
  const bare = path.join(s.dir, 'home');
  fs.mkdirSync(bare);
  const h = connectHome(t);
  await h.install(HARNESS);
  for (const [where, home, pubsub, tokens] of [
    ['not set up', bare, fakeGoogle({ emptyWaitMs: 20 }).client('cc-bare'), TOKENS],
    ['set up', h.home, h.mail.client('cc-set-up'), h.tokens],
  ]) {
    const { client, init } = await serve(t, home, { pubsub, tokens });
    const tools = (await client.request('tools/list')).result.tools;
    const names = tools.map((x) => x.name);
    assert.deepEqual(names.slice(0, FIVE.length), FIVE, `${where}: the five tools first`);
    assert.deepEqual([...names.slice(FIVE.length, FIVE.length + CHOICE_TOOL_NAMES.length)].sort(), [...CHOICE_TOOL_NAMES].sort(), `${where}: then the three tools of the choice (on by default since 2026-12-26)`);
    assert.deepEqual(names.slice(FIVE.length + CHOICE_TOOL_NAMES.length), MOD_PANEL_TOOLS, `${where}: then panel_state and panel_change, and nothing else`);
    assert.ok(!names.includes('open_panel'), `${where}: no open_panel`);
    for (const name of MOD_PANEL_TOOLS) {
      const def = PANEL_TOOL_DEFINITIONS.find((d) => d.name === name);
      const listed = tools.find((x) => x.name === name);
      assert.deepEqual(listed._meta, def._meta, `${where}: ${name} _meta as defined`);
      assert.deepEqual(listed._meta?.ui?.visibility, ['app'], `${where}: ${name} for the app alone`);
      assert.deepEqual(listed.annotations, def.annotations, `${where}: ${name} annotations as defined`);
      assert.deepEqual(listed.inputSchema, def.inputSchema, `${where}: ${name} input schema as defined`);
    }
    assert.equal(init.result.capabilities.resources, undefined, `${where}: initialize names no resources`);
    for (const method of ['resources/list', 'resources/read']) {
      const reply = await client.request(method, method === 'resources/read' ? { uri: 'ui://heyfleet/panel.html' } : {});
      assert.equal(reply.result, undefined, `${where}: ${method}: ${JSON.stringify(reply)}`);
      assert.equal(reply.error?.code, -32601, `${where}: ${method} is an unknown method`);
    }
  }
});

test('claude-code: not set up, panel_state and panel_change answer the not-set-up text as an error', T, async (t) => {
  const s = scratch(t, 'cc-panel-bare-call-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const { client } = await serve(t, home, { pubsub: fakeGoogle({ emptyWaitMs: 20 }).client('cc-bare') });
  for (const [name, args] of [['panel_state', {}], ['panel_change', { action: 'open', mailbox: 'kq/home' }]]) {
    const r = await client.call(name, args);
    assert.equal(r.isError, true, `${name}: isError`);
    assert.equal(textOf(r), notSetUp(HARNESS), name);
  }
});

// ============================================================ panel_state

test('claude-code: panel_state gives the same state as in the other apps: who, connected, the code, friends, "added you", the mailboxes with chat ids and since, no title, no press while the switch is off', T, async (t) => {
  const w = await world(t);
  const { h, client } = w;
  const st = await state(client);
  const list = await h.tools(HARNESS, { mailroom: false, home: null }).friends({ action: 'list' });
  assert.equal(st.app, 'claude-code');
  assert.equal(st.address, h.me(HARNESS).address);
  assert.equal(st.connected, true);
  assert.equal(st.problem, null);
  assert.equal(st.code, h.me(HARNESS).code);
  assert.deepEqual(st.friends, list.friends, 'the friends as friends list gives them');
  assert.deepEqual(st.addedYou, list.addedYou, '"added you" as friends list gives it');
  assert.deepEqual(st.addedYou.map((a) => a.code), [h.me('copilot').code]);
  assert.deepEqual([...st.mailboxes].sort(byPair).map(plainRow), [
    { bot: 'kq', name: 'home', chat: C1, since: w.since, fallback: false, press: false },
    { bot: 'kq', name: 'review', chat: C3, since: w.since3, fallback: false, press: false },
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    { bot: 'qa', name: 'review', chat: null, since: null, fallback: false, press: false },
  ], 'no press and no link while the switch is off');
  for (const r of st.mailboxes) assert.ok(!Object.hasOwn(r, 'title'), 'no title');
  assert.equal(st.pressOn, false);
});

// ============================================================ the link of a held row

test('core/panel.js: CLAUDE_CHAT_LINK is claude://code/continue?session=<local id>', async () => {
  const { CLAUDE_CHAT_LINK } = await loadPanel();
  assert.equal(CLAUDE_CHAT_LINK('local_ab12-cd'), 'claude://code/continue?session=local_ab12-cd');
});

test('core/panel.js: claudeChatLink gives the link of a chat whose recorded local id is local_ followed by letters, digits and dashes, else null, and never throws', T, async (t) => {
  const { claudeChatLink } = await loadPanel();
  const h = connectHome(t);
  await h.install(HARNESS);
  const store = openStore(h.file(HARNESS));
  t.after(() => store.close());
  writeClaudeChat(store, 'chat-ok', { pid: 4242, local: L1 });
  writeClaudeChat(store, 'chat-null', { pid: 4242, local: null });
  const bad = ['local_x; rm -rf ~', '../x', 'local_', 'local_ab/../x', 'local_ab cd', '-n', 'claude://code/continue?session=local_x', 'local_ab\ncd'];
  bad.forEach((local, i) => writeClaudeChat(store, `chat-bad-${i}`, { pid: 4242, local }));
  assert.equal(claudeChatLink(store, 'chat-ok'), link(L1));
  assert.equal(claudeChatLink(store, 'chat-none'), null, 'no record');
  assert.equal(claudeChatLink(store, 'chat-null'), null, 'local null');
  for (let i = 0; i < bad.length; i += 1) assert.equal(claudeChatLink(store, `chat-bad-${i}`), null, JSON.stringify(bad[i]));
  store.setState('claude-code/chat/chat-broken', '{not json');
  assert.equal(claudeChatLink(store, 'chat-broken'), null, 'a damaged record');
});

test('claude-code: with the switch off (the default), no row has a press or a link, and panel_change open opens nothing and writes nothing', T, async (t) => {
  const w = await world(t);
  const st = await state(w.client);
  assert.equal(st.pressOn, false);
  for (const r of st.mailboxes) {
    assert.equal(r.press, false, `${r.bot}/${r.name}: no press`);
    assert.ok(r.link === undefined || r.link === null, `${r.bot}/${r.name}: no link`);
  }
  const before = tablesOf(w.h);
  const pressed = await change(w.client, { action: 'open', mailbox: 'kq/home' });
  assert.notEqual(pressed.result.status, 'opened', pressed.result.text);
  for (const r of pressed.after.mailboxes) assert.ok(r.link === undefined || r.link === null, 'no link in the state after the change');
  assert.deepEqual(tablesOf(w.h), before, 'nothing was written');
});

test('claude-code: with the switch on, a held row whose chat has a local id has press and its link; a held row without a valid local id and the rows that no chat holds have none', T, async (t) => {
  const w = await world(t, { panelPress: true });
  const st = await state(w.client);
  const rows = Object.fromEntries(st.mailboxes.map((r) => [`${r.bot}/${r.name}`, r]));
  assert.equal(rows['kq/home'].chat, C1);
  assert.equal(rows['kq/home'].press, true);
  assert.equal(rows['kq/home'].link, link(L1));
  assert.equal(rows['kq/review'].chat, C3);
  assert.equal(rows['kq/review'].press, false, 'a local id that is no local id: no press');
  assert.ok(rows['kq/review'].link === undefined || rows['kq/review'].link === null, 'and no link');
  for (const pair of ['main/home', 'qa/review']) {
    assert.equal(rows[pair].press, false, `${pair}: no press`);
    assert.ok(rows[pair].link === undefined || rows[pair].link === null, `${pair}: no link`);
  }
  for (const r of st.mailboxes) assert.ok(!Object.hasOwn(r, 'title'), 'no title');
  // The state that panel_change answers carries the same rows.
  const after = await change(w.client, { action: 'open', mailbox: 'qa/review' });
  assert.deepEqual(after.after.mailboxes, st.mailboxes, 'the state after a change has the same rows and links');
});

test('claude-code: the link follows the chat that holds the pair when panel_state is asked', T, async (t) => {
  const w = await world(t, { panelPress: true });
  const first = (await state(w.client)).mailboxes.find((r) => r.bot === 'kq' && r.name === 'home');
  assert.equal(first.link, link(L1));
  // kq/home goes to chat 2 (by whoami there).
  hold(w.h, C2, 'kq', 'home', Date.now());
  const again = (await state(w.client)).mailboxes.find((r) => r.bot === 'kq' && r.name === 'home');
  assert.equal(again.chat, C2);
  assert.equal(again.press, true);
  assert.equal(again.link, link(L2), 'the new chat\'s link');
});

test('claude-code: panel_change open opens nothing and writes nothing, also with the switch on, on a held row or on one that no chat holds', T, async (t) => {
  const w = await world(t, { panelPress: true });
  const before = tablesOf(w.h);
  for (const mailbox of ['kq/home', 'qa/review', 'main/home']) {
    const pressed = await change(w.client, { action: 'open', mailbox });
    assert.notEqual(pressed.result.status, 'opened', `${mailbox}: ${pressed.result.text}`);
  }
  assert.deepEqual(tablesOf(w.h), before, 'nothing was written');
});

// ============================================================ the choice

test('claude-code: with choice true, show_choice (for the agent, with no page), choice_state and choice_press (for the app) are listed; no page is served; Start records the press and writes the report, and a later press changes nothing', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const { ids: [id] } = await waitingJobs(h, HARNESS, 'codex', ['please run the tests']);
  const { client, init } = await serve(t, h.home, { pubsub: h.mail.client('cc-choice'), tokens: h.tokens, choice: true });
  const tools = (await client.request('tools/list')).result.tools;
  const byName = Object.fromEntries(tools.map((x) => [x.name, x]));
  for (const name of CHOICE_TOOL_NAMES) assert.ok(byName[name], `${name} is listed`);
  for (const name of [...FIVE, ...MOD_PANEL_TOOLS]) assert.ok(byName[name], `${name} stays`);
  assert.ok(!byName.open_panel, 'no open_panel');
  assert.equal(byName.show_choice._meta?.ui, undefined, 'show_choice: no ui in its _meta, so no page and no resourceUri');
  assert.deepEqual(byName.choice_state._meta?.ui?.visibility, ['app']);
  assert.deepEqual(byName.choice_press._meta?.ui?.visibility, ['app']);
  assert.equal(init.result.capabilities.resources, undefined, 'initialize names no resources');
  for (const method of ['resources/list', 'resources/read']) {
    const reply = await client.request(method, method === 'resources/read' ? { uri: 'ui://heyfleet/choice.html' } : {});
    assert.equal(reply.error?.code, -32601, `${method} is an unknown method: ${JSON.stringify(reply)}`);
  }

  const st = await client.call('choice_state', { id });
  assert.notEqual(st.isError, true, textOf(st));
  assert.equal(st.structuredContent.state, 'waits');
  const pressed = await client.call('choice_press', { id, choice: 'start' });
  assert.deepEqual([pressed.structuredContent.state, pressed.structuredContent.start], ['started', 'press'], textOf(pressed));
  assert.equal(jobRow(h, HARNESS, id).start, 'press');
  assert.equal(reportsOf(h, HARNESS).length, 1, 'Heyfleet\'s report');
  const again = await client.call('choice_press', { id, choice: 'do-not' });
  assert.deepEqual([again.structuredContent.state, again.structuredContent.start], ['started', 'press'], 'a later press changes nothing');
  assert.equal(jobRow(h, HARNESS, id).ended, null);
  assert.equal(reportsOf(h, HARNESS).length, 1);
});

// The live check in Claude Code's desktop app (2026-12-26) saw the mod draw the
// choice and its Start start the job, so the plugin offers the choice there by
// default: no override is given here.
test('claude-code: with no choice given (on by default since its live check), show_choice (for the agent, with no page), choice_state and choice_press (for the app) are listed; no page is served; inbox tells the agent to call show_choice for a waiting job', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const here = h.me(HARNESS).address;
  const there = h.me('codex').address;
  h.tick();
  const sent = await h.tools('codex').send({ from: 'alpha', reply_to: `${there}/alpha`, to: `${here}/main`, body: 'please run the tests', job: true });
  assert.equal(sent.status, 'published', sent.text);
  const delivered = await h.deliver(HARNESS);
  assert.ok(delivered.some((r) => r.kind === 'notice' && r.result === 'stored'), JSON.stringify(delivered));
  const id = sent.messageId;

  const { client, init } = await serve(t, h.home, { pubsub: h.mail.client('cc-choice-default'), tokens: h.tokens });
  const tools = (await client.request('tools/list')).result.tools;
  const byName = Object.fromEntries(tools.map((x) => [x.name, x]));
  for (const name of CHOICE_TOOL_NAMES) assert.ok(byName[name], `${name} is listed by default (claude-code choice is on)`);
  for (const name of [...FIVE, ...MOD_PANEL_TOOLS]) assert.ok(byName[name], `${name} stays`);
  assert.ok(!byName.open_panel, 'no open_panel');
  assert.equal(byName.show_choice._meta?.ui, undefined, 'show_choice: no ui in its _meta, so no page and no resourceUri');
  assert.equal(byName.show_choice._meta?.ui?.resourceUri, undefined, 'show_choice: no resourceUri');
  assert.deepEqual(byName.choice_state._meta?.ui?.visibility, ['app'], 'choice_state is for the app alone');
  assert.deepEqual(byName.choice_press._meta?.ui?.visibility, ['app'], 'choice_press is for the app alone');
  assert.equal(init.result.capabilities.resources, undefined, 'initialize names no resources');
  for (const method of ['resources/list', 'resources/read']) {
    const reply = await client.request(method, method === 'resources/read' ? { uri: 'ui://heyfleet/choice.html' } : {});
    assert.equal(reply.error?.code, -32601, `${method} is an unknown method: ${JSON.stringify(reply)}`);
  }

  const chat = 'chat-cc-default';
  const ticket = () => h.withStore(HARNESS, (store) => issueTicket(store, { chat }));
  const named = await client.call('whoami', { name: 'main', chat_ticket: ticket() });
  assert.notEqual(named.isError, true, textOf(named));
  const first = textOf(await client.call('inbox', { id, chat_ticket: ticket() }));
  assert.equal(first.split('\n')[1], JOB_CHOICE_TOLD, `first read names show_choice (claude-code choice is on): ${first}`);
  const again = textOf(await client.call('inbox', { id, chat_ticket: ticket() }));
  assert.equal(again.split('\n')[1], JOB_CHOICE, `read again names show_choice: ${again}`);
});
