// The panel of an app as a page, against a stand-in app: an MCP client in
// this test plays the app that draws the page. The tool servers of Codex and
// GitHub Copilot (core/tool-server.js), of Antigravity
// (plugins/antigravity/scripts/server.js) and the press of Codex
// (plugins/codex/scripts/server.js with a stand-in opener); Claude Code lists
// panel_state and panel_change for the plugin's mod, with no open_panel and no
// page (step 9, 2026-12-25; its own tests are in
// claude-code-views-servers.test.js), and Orca lists no panel tools.
// core/panel.js holds the page and the definitions.
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec chat-views "The panel of an app" (what the panel shows
// and changes; every change does exactly what `friends` does and is recorded
// the same way; the mailboxes and the press that opens a held chat, behind a
// switch per app; the panel takes, gives and moves no name; the state after
// each change and after a change by the agent) and "Where each app shows the
// choice and the panel" (Codex, Copilot, Antigravity: a page the agent draws
// with `open_panel`); harness-plugins "The same tools everywhere" (the tools
// that only the page calls are marked for the page alone; no description tells
// an agent to call a tool on its own; before setup every tool answers "not
// set up"); design.md of the change hand-over-jobs-with-trust-per-friend,
// decisions 18 (a fixed page as an MCP App resource, the same on every read;
// the entry points of Codex and Antigravity; data only from panel_state and
// panel_change, marked visibility app), 26 (the line beside the switch), 40,
// 43 and 44 (the press in Codex by its opener, off until the live checks;
// none in Copilot and Antigravity). After the second round of live checks
// (2026-12-26) the press is on by default in Orca and Copilot too, and the
// choice in Antigravity; a Copilot tool server with no means to open a chat
// still gives no row a press.
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js). core/panel.js is loaded in each test
// that needs it, so that a missing module fails each test by name.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startToolServer, TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { startCodexToolServer } from '../../plugins/codex/scripts/server.js';
import { setChat } from '../../core/chats.js';
import { Lease } from '../../core/lease.js';
import { LOGIN_KEY, LOGIN_PROBLEM } from '../../core/login.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, HOUR } from '../core/helpers/messages.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { assertNotSetUp } from '../core/helpers/not-set-up.js';
import { scratch } from '../core/helpers/procs.js';
import { APP_LS, TOKENS } from './antigravity/helpers.js';
import { APP_CODEX } from './codex/helpers.js';
import { within } from './orca/helpers.js';

const T = { timeout: 120_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const loadPanel = () => import('../../core/panel.js');
const textOf = (result) => result.content.map((c) => c.text).join('');

const ALL = ['claude-code', 'codex', 'copilot', 'orca', 'antigravity'];
const PANEL_APPS = ['codex', 'copilot', 'antigravity'];
const NO_PANEL = ['claude-code', 'orca'];
const PANEL_TOOLS = ['open_panel', 'panel_state', 'panel_change'];
// The apps whose panel the plugin's mod draws: the page-only tools, no
// open_panel and no page (step 9, 2026-12-25).
const MOD_APPS = ['claude-code'];
const MOD_PANEL_TOOLS = ['panel_state', 'panel_change'];
// The apps whose choice switch is on by default after the first round of live
// checks (Codex, Copilot, Orca), the second (Antigravity) and a later round in
// Claude Code's desktop app (its mod drew the choice), all 2026-12-26. Claude
// Code's mod draws the choice, so its server serves no choice page.
const CHOICE_ON_DEFAULT = ['codex', 'copilot', 'orca', 'antigravity', 'claude-code'];
const choicePageByDefault = (harness) => CHOICE_ON_DEFAULT.includes(harness) && !MOD_APPS.includes(harness);
const CHOICE_TOOLS = ['show_choice', 'choice_state', 'choice_press'];
const CHOICE_URI = 'ui://heyfleet/choice.html';
const FIVE = TOOL_DEFINITIONS.map((d) => d.name);
const URI = 'ui://heyfleet/panel.html';
const MIME = 'text/html;profile=mcp-app';
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';

// Chat ids as Codex gives them.
const C1 = '019b2e3a-7c41-7d22-9e10-0000000000c1';
const C2 = '019b2e3a-7c41-7d22-9e10-0000000000c2';

// One tool server of `harness` on `home`, closed when the test ends.
// options: pubsub, tokens, panelPress, openChat (core's server), opener
// (the Codex plugin's server: codexPlugin true), submitTimeoutMs.
async function serve(t, harness, home, { pubsub, tokens = TOKENS, codexPlugin = false, opener, panelPress, openChat, choice, submitTimeoutMs = 300 } = {}) {
  const { input, output } = mcpStreams();
  // No reply deadline: the case's own bound (T) stops a server that hangs,
  // and no timer decides a reply (2027-01-02).
  const client = mcpClient(input, output, { timeoutMs: null });
  let server;
  const press = panelPress === undefined ? {} : { panelPress };
  const choiceOpt = choice === undefined ? {} : { choice };
  if (harness === 'orca') {
    server = await startOrcaToolServer({ home, env: { PATH: '/usr/bin:/bin' }, orca: async () => ({ ok: false }), input, output, submitTimeoutMs, ...choiceOpt });
  } else if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home, env: {}, parentExecutable: APP_LS, input, output, pubsub, tokens, certs,
      submitTimeoutMs, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25, ...choiceOpt,
    });
  } else if (codexPlugin) {
    server = await startCodexToolServer({
      home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub, tokens, certs,
      queue: async () => true, opener, wakeEveryMs: 20, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs, ...press, ...choiceOpt,
    });
  } else {
    server = await startToolServer({
      harness, home, input, output, pubsub, tokens, certs, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs,
      ...press, ...choiceOpt, ...(openChat ? { openChat } : {}),
    });
  }
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, `the ${harness} tool server to close`);
  });
  const init = await client.initialize();
  return { client, init, server };
}

// A stand-in opener of Codex chats: it records each chat it is asked to open.
function standInOpener() {
  const calls = [];
  return {
    calls,
    opener: {
      behind: async () => null,
      open: async (chat) => {
        calls.push(chat);
        return true;
      },
    },
  };
}

const call = async (client, name, args = {}) => client.call(name, args);
async function state(client) {
  const r = await call(client, 'panel_state');
  assert.notEqual(r.isError, true, `panel_state: ${textOf(r)}`);
  assert.ok(r.structuredContent && typeof r.structuredContent === 'object', `panel_state has structuredContent: ${JSON.stringify(r)}`);
  assert.deepEqual(JSON.parse(textOf(r)), r.structuredContent, 'the text is the same state as JSON');
  return r.structuredContent;
}
async function change(client, args) {
  const r = await call(client, 'panel_change', args);
  const sc = r.structuredContent;
  assert.ok(sc && typeof sc === 'object', `panel_change has structuredContent: ${JSON.stringify(r)}`);
  assert.equal(textOf(r), sc.result?.text, 'the text of panel_change is the text of its result');
  return { r, result: sc.result, after: sc.state };
}

// The tables that a panel change could touch, from a read-only connection.
const TABLES = ['chats', 'friends', 'messages', 'outbox', 'audit', 'sent', 'pending'];
const tablesOf = (h, harness) => {
  const d = h.dump(harness);
  return Object.fromEntries(TABLES.map((name) => [name, d[name]]));
};

const hold = (h, harness, chat, bot, name, now) =>
  h.withStore(harness, (store) => assert.equal(setChat(store, { chat, bot, name, now }).status, 'set', `set-up: ${chat} holds ${bot}/${name}`));

// ============================================================ core/panel.js

test('core/panel.js: the uri, the type, the harnesses, the switch on in Codex, Copilot and Orca and off elsewhere, a fixed page and three definitions', async () => {
  const panel = await loadPanel();
  assert.equal(panel.PANEL_URI, URI);
  assert.equal(panel.PANEL_MIME, MIME);
  assert.deepEqual([...panel.PANEL_HARNESSES].sort(), [...PANEL_APPS].sort());
  // Switched on for Codex after the first round of live checks, and for
  // Copilot and Orca after the second (2026-12-26).
  assert.equal(panel.PANEL_PRESS_ON.codex, true, 'the press of Codex is on after the live checks');
  for (const app of ['copilot', 'orca']) assert.equal(panel.PANEL_PRESS_ON[app], true, `${app}: the press is on after the second round of live checks`);
  for (const app of ['antigravity', 'claude-code']) assert.notEqual(panel.PANEL_PRESS_ON[app], true, `${app}: no press`);
  assert.equal(typeof panel.PANEL_HTML, 'string');
  assert.ok(panel.PANEL_HTML.length > 0);
  assert.deepEqual(panel.PANEL_TOOL_DEFINITIONS.map((d) => d.name), PANEL_TOOLS);
});

test('open_panel: no parameters, drawn below with the panel page, the entry points of Codex and Antigravity, read only; its description does not tell the agent to call it on its own', async () => {
  const { PANEL_TOOL_DEFINITIONS } = await loadPanel();
  const d = PANEL_TOOL_DEFINITIONS.find((x) => x.name === 'open_panel');
  assert.deepEqual(Object.keys(d.inputSchema?.properties ?? {}), []);
  assert.deepEqual(d.inputSchema?.required ?? [], []);
  assert.equal(d._meta?.ui?.resourceUri, URI);
  const codexTypes = (d._meta?.['openai/ui']?.entrypoints ?? []).map((e) => e.type);
  assert.ok(codexTypes.includes('global') && codexTypes.includes('thread'), JSON.stringify(d._meta));
  const agyTypes = (d._meta?.['com.google.antigravity/ui']?.entrypoints ?? []).map((e) => e.type);
  assert.ok(agyTypes.includes('aux_pane') && agyTypes.includes('global'), JSON.stringify(d._meta));
  assert.notDeepEqual(d._meta?.ui?.visibility, ['app'], 'the agent can call open_panel');
  assert.equal(d.annotations?.readOnlyHint, true);
  assert.ok(d.description.length > 0);
  assert.doesNotMatch(d.description, /\b(always|proactively|on your own|without being asked|whenever you)\b/i, d.description);
});

test('panel_state: no parameters, for the page alone, read only', async () => {
  const { PANEL_TOOL_DEFINITIONS } = await loadPanel();
  const d = PANEL_TOOL_DEFINITIONS.find((x) => x.name === 'panel_state');
  assert.deepEqual(Object.keys(d.inputSchema?.properties ?? {}), []);
  assert.deepEqual(d._meta?.ui?.visibility, ['app']);
  assert.equal(d.annotations?.readOnlyHint, true);
});

test('panel_change: action add, remove, jobs, open or free, with code, address, start, mailbox and chat; for the page alone; not read only; no action takes, gives or moves a name', async () => {
  const { PANEL_TOOL_DEFINITIONS } = await loadPanel();
  const d = PANEL_TOOL_DEFINITIONS.find((x) => x.name === 'panel_change');
  const p = d.inputSchema.properties;
  assert.deepEqual([...p.action.enum].sort(), ['add', 'free', 'jobs', 'open', 'remove']);
  assert.equal(p.code.type, 'string');
  assert.equal(p.address.type, 'string');
  assert.deepEqual([...p.start.enum].sort(), ['ask', 'at-once']);
  assert.equal(p.mailbox.type, 'string');
  assert.equal(p.chat.type, 'string');
  assert.deepEqual(d._meta?.ui?.visibility, ['app']);
  assert.notEqual(d.annotations?.readOnlyHint, true);
  for (const word of ['whoami', 'take', 'give', 'move', 'name']) assert.ok(!p.action.enum.includes(word), word);
  assert.ok(!Object.hasOwn(p, 'name') && !Object.hasOwn(p, 'bot'), 'no parameter takes, gives or moves a name');
});

// ============================================================ which servers list them, before setup

for (const harness of ALL) {
  const mod = MOD_APPS.includes(harness);
  const panel = PANEL_APPS.includes(harness) || mod;
  const listed = mod ? MOD_PANEL_TOOLS : PANEL_TOOLS;
  const choice = CHOICE_ON_DEFAULT.includes(harness);
  const expectedAfter = [...(choice ? CHOICE_TOOLS : []), ...listed];
  test(`${harness}: ${panel ? `lists ${expectedAfter.join(', ')} in order after the five tools, with their _meta and annotations` : 'lists no panel tool'}`, T, async (t) => {
    const { PANEL_TOOL_DEFINITIONS } = panel ? await loadPanel() : { PANEL_TOOL_DEFINITIONS: [] };
    const s = scratch(t, `panel-bare-${harness}-`);
    const home = path.join(s.dir, 'home');
    fs.mkdirSync(home);
    const google = fakeGoogle({ emptyWaitMs: 20 });
    const { client } = await serve(t, harness, home, { pubsub: google.client(`${harness}-bare`) });
    const tools = (await client.request('tools/list')).result.tools;
    const names = tools.map((x) => x.name);
    if (!panel) {
      for (const name of PANEL_TOOLS) assert.ok(!names.includes(name), `${harness} lists no ${name}`);
      return;
    }
    assert.deepEqual(names.slice(0, FIVE.length), FIVE, 'the five tools first');
    // Exact order (2026-12-26): the five base tools, then choice tools where
    // choice is on by default, then panel tools.
    assert.deepEqual(
      names.slice(FIVE.length),
      expectedAfter,
      choice ? 'then the choice tools, then the panel tools, in order' : 'then the panel tools, in order',
    );
    for (const def of PANEL_TOOL_DEFINITIONS.filter((d) => listed.includes(d.name))) {
      const listed = tools.find((x) => x.name === def.name);
      assert.deepEqual(listed._meta, def._meta, `${def.name}: _meta passed on`);
      assert.deepEqual(listed.annotations, def.annotations, `${def.name}: annotations passed on`);
    }
  });
}

for (const harness of PANEL_APPS) {
  test(`${harness}: not set up, each panel tool answers the not-set-up text as an error`, T, async (t) => {
    const s = scratch(t, `panel-bare-call-${harness}-`);
    const home = path.join(s.dir, 'home');
    fs.mkdirSync(home);
    const google = fakeGoogle({ emptyWaitMs: 20 });
    const { client } = await serve(t, harness, home, { pubsub: google.client(`${harness}-bare`) });
    for (const [name, args] of [['open_panel', {}], ['panel_state', {}], ['panel_change', { action: 'open', mailbox: 'kq/home' }]]) {
      const r = await call(client, name, args);
      assert.equal(r.isError, true, `${name}: isError`);
      assertNotSetUp(textOf(r), harness, name);
    }
  });
}

// ============================================================ the page as a resource

for (const harness of PANEL_APPS) {
  test(`${harness}: initialize advertises resources and the MCP App type; resources/list and resources/read give the fixed page, the same on two reads with a change between`, T, async (t) => {
    const { PANEL_HTML } = await loadPanel();
    const h = connectHome(t);
    const other = harness === 'codex' ? 'claude-code' : 'codex';
    await h.installAll(harness, other);
    h.befriend(harness, other);
    const { client, init } = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens });
    const caps = init.result.capabilities;
    assert.deepEqual(caps.tools, {});
    assert.deepEqual(caps.resources, {});
    assert.deepEqual(caps.extensions?.['io.modelcontextprotocol/ui']?.mimeTypes, [MIME]);

    const listed = await client.request('resources/list');
    if (CHOICE_ON_DEFAULT.includes(harness)) {
      // Choice is on by default for Codex and GitHub Copilot, and for
      // Antigravity after the second round of live checks (2026-12-26), so
      // resources/list carries the choice page first, then the panel page.
      const resources = listed.result?.resources ?? [];
      assert.deepEqual(
        resources.map(({ uri, mimeType }) => ({ uri, mimeType })),
        [{ uri: CHOICE_URI, mimeType: MIME }, { uri: URI, mimeType: MIME }],
        `${harness}: choice page first, then panel page`,
      );
      assert.deepEqual(resources[1], { uri: URI, name: 'panel', mimeType: MIME });
    } else {
      assert.deepEqual(listed.result, { resources: [{ uri: URI, name: 'panel', mimeType: MIME }] });
    }
    const templates = await client.request('resources/templates/list');
    assert.deepEqual(templates.result, { resourceTemplates: [] });

    const read = async () => {
      const r = await client.request('resources/read', { uri: URI });
      assert.ok(r.result, `resources/read answers: ${JSON.stringify(r.error)}`);
      assert.equal(r.result.contents.length, 1);
      const [c] = r.result.contents;
      assert.equal(c.uri, URI);
      assert.equal(c.mimeType, MIME);
      return c.text;
    };
    const first = await read();
    // Each app's own fixed page (2026-12-27): PANEL_HTML in Codex and
    // Antigravity, and GitHub Copilot's own page with the advice of a lost server.
    const panel = await loadPanel();
    assert.equal(typeof panel.panelPageFor, 'function', 'core/panel.js exports panelPageFor');
    assert.equal(first, panel.panelPageFor(harness), `${harness}: the page is panelPageFor(${harness})`);
    if (harness !== 'copilot') assert.equal(first, PANEL_HTML, `${harness}: the page is PANEL_HTML`);
    const set = await change(client, { action: 'jobs', address: h.me(other).address, start: 'at-once', code: h.me(other).code });
    assert.equal(set.result.status, 'ok', set.result.text);
    assert.equal(await read(), first, 'the same page after a change');

    const unknown = await client.request('resources/read', { uri: 'ui://heyfleet/other.html' });
    assert.equal(unknown.error?.code, -32002, JSON.stringify(unknown));

    const opened = await call(client, 'open_panel');
    assert.notEqual(opened.isError, true, textOf(opened));
    assert.ok(textOf(opened).length > 0, 'open_panel says something');
  });
}

for (const harness of NO_PANEL) {
  // A server that serves no page answers resources/list as an unknown method
  // (core/mcp.js since the choice of a job as a page, 2026-12-25). After the
  // first round of live checks (2026-12-26), Orca serves the choice page by
  // default (no panel page), and serves no page when choice is false; Claude
  // Code serves no page by default, also with its choice on since its live
  // check (2026-12-26), as its mod draws the choice.
  test(`${harness}: serves no panel page${choicePageByDefault(harness) ? ' (choice page by default; resources/list unknown with choice false)' : '; resources/list is an unknown method'}`, T, async (t) => {
    const h = connectHome(t);
    await h.install(harness);
    const { client, init } = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens });
    if (choicePageByDefault(harness)) {
      const listed = await client.request('resources/list');
      assert.equal(listed.error, undefined, JSON.stringify(listed));
      assert.deepEqual(listed.result.resources.map(({ uri, mimeType }) => ({ uri, mimeType })), [{ uri: CHOICE_URI, mimeType: MIME }]);
      const panelRead = await client.request('resources/read', { uri: URI });
      assert.equal(panelRead.error?.code, -32002, JSON.stringify(panelRead));
      const { client: offClient, init: offInit } = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server-off`), tokens: h.tokens, choice: false });
      const offListed = await offClient.request('resources/list');
      assert.equal(offListed.result, undefined, JSON.stringify(offListed));
      assert.equal(offListed.error?.code, -32601, JSON.stringify(offListed));
      const offPanelRead = await offClient.request('resources/read', { uri: URI });
      assert.equal(offPanelRead.error?.code, -32601, JSON.stringify(offPanelRead));
      assert.equal(offInit.result.capabilities.resources, undefined, `${harness} (choice false): initialize names no resources`);
      assert.equal(offInit.result.capabilities.extensions, undefined, `${harness} (choice false): initialize names no UI extension`);
      return;
    }
    const listed = await client.request('resources/list');
    assert.equal(listed.result, undefined, JSON.stringify(listed));
    assert.equal(listed.error?.code, -32601, JSON.stringify(listed));
    const panelRead = await client.request('resources/read', { uri: URI });
    assert.equal(panelRead.error?.code, -32601, JSON.stringify(panelRead));
    const caps = init.result.capabilities;
    assert.equal(caps.resources, undefined, `${harness}: initialize names no resources`);
    assert.equal(caps.extensions, undefined, `${harness}: initialize names no UI extension`);
  });
}

test('the page: each app serves its own fixed page (PANEL_HTML in Codex and Antigravity, Copilot\'s own with the advice of a lost server); each calls panel_state when drawn, and has no control that takes or moves a name', T, async (t) => {
  const panel = await loadPanel();
  assert.equal(typeof panel.panelPageFor, 'function', 'core/panel.js exports panelPageFor');
  const pages = [];
  for (const harness of PANEL_APPS) {
    const h = connectHome(t);
    await h.install(harness);
    const { client } = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens });
    const r = await client.request('resources/read', { uri: URI });
    pages.push(r.result?.contents?.[0]?.text);
  }
  assert.deepEqual(pages, PANEL_APPS.map((harness) => panel.panelPageFor(harness)));
  for (const harness of PANEL_APPS.filter((x) => x !== 'copilot')) assert.equal(panel.panelPageFor(harness), panel.PANEL_HTML, `${harness}: PANEL_HTML`);
  assert.notEqual(panel.panelPageFor('copilot'), panel.PANEL_HTML, 'copilot: its own page, with the advice');
  for (const page of new Set(pages)) {
    assert.ok(page.includes('panel_state'), 'the page asks for the state');
    assert.ok(page.includes('panel_change'), 'the page makes its changes by panel_change');
    assert.doesNotMatch(page, /['"`]whoami['"`]/, 'the page calls no whoami');
    assert.doesNotMatch(page, /action\s*:\s*['"`](?:whoami|take|give|move)['"`]/, 'the page sends no action that moves a name');
    assert.doesNotMatch(page, /new chat/i, 'the page never says to open a new chat');
  }
});

// ============================================================ panel_state

// The world of a panel app: it and the four other apps are set up; two are
// friends (f1, f2), two added it and it has not added them yet (a1, a2), with
// their cards here; chat 1 has held kq/home since `since`.
async function panelWorld(t, harness, { submitTimeoutMs = 10_000, ...opts } = {}) {
  const h = connectHome(t);
  const [f1, f2, a1, a2] = ALL.filter((x) => x !== harness);
  await h.installAll(harness, f1, f2, a1, a2);
  h.befriend(harness, f1);
  h.befriend(harness, f2);
  for (const a of [a1, a2]) {
    h.keepHello(harness, h.me(a));
    h.cardArrives(harness, a);
  }
  const since = Date.now() - HOUR;
  hold(h, harness, C1, 'kq', 'home', since);
  const { client } = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens, submitTimeoutMs, ...opts });
  // The tools on the same store, for the list as friends gives it.
  const listNow = () => h.tools(harness, { mailroom: false, home: null }).friends({ action: 'list' });
  return { h, client, f1, f2, a1, a2, since, listNow };
}

for (const harness of PANEL_APPS) {
  test(`${harness}: panel_state shows who it is, connected, its address and code, the friends with their jobs, "added you", the mailboxes and the line beside the switch`, T, async (t) => {
    const w = await panelWorld(t, harness);
    const { h } = w;
    const st = await state(w.client);
    const list = await w.listNow();
    assert.equal(st.app, harness);
    assert.equal(st.address, h.me(harness).address);
    assert.equal(st.connected, true);
    assert.equal(st.problem, null);
    assert.match(st.code, /^[A-Z2-7]{52}$/);
    assert.equal(st.code, h.me(harness).code);
    assert.deepEqual(st.friends, list.friends, 'the friends as friends list gives them');
    assert.deepEqual(st.friends.map((f) => f.address).sort(), [h.me(w.f1).address, h.me(w.f2).address].sort());
    for (const f of st.friends) assert.equal(f.jobs, 'ask', `${f.address}: a new friend asks`);
    assert.deepEqual(st.addedYou, list.addedYou, '"added you, not added by you yet" as friends list gives it');
    assert.deepEqual(st.addedYou.map((a) => a.code).sort(), [h.me(w.a1).code, h.me(w.a2).code].sort());
    // Since 2026-12-28 (change antigravity-rows-show-the-chat-title), a held
    // row in Antigravity carries the chat's title from the app's own file:
    // null here, since this home has no such file. A row that no chat holds
    // has no title key, and Codex and Copilot give no title at all.
    const heldTitle = harness === 'antigravity' ? { title: null } : {};
    assert.deepEqual(st.mailboxes, [
      { bot: 'kq', name: 'home', chat: C1, since: w.since, fallback: false, press: false, ...heldTitle },
      { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    ]);
    if (harness === 'antigravity') assert.ok(!Object.hasOwn(st.mailboxes[1], 'title'), 'no title key on a row that no chat holds');
    else for (const r of st.mailboxes) assert.ok(!Object.hasOwn(r, 'title'), 'no title');
    assert.equal(st.atOnceLine, AT_ONCE_LINE);
    assert.equal(st.pressOn, false);
    assert.doesNotMatch(JSON.stringify(st), /identity\.json|xwingSeed|ed25519Seed|mldsaSeed/, 'no secret of the identity');
  });

  test(`${harness}: panel_state says not connected, with the problem, while the Google login counts as failed`, T, async (t) => {
    const h = connectHome(t);
    await h.install(harness);
    // The test holds the lease, so that no mailroom of the server clears the mark.
    const store = h.openOf(harness);
    const lease = new Lease(store, { holder: 'test', renewMs: 60_000 });
    assert.equal(lease.tryAcquire(), true, 'set-up: the test holds the lease');
    t.after(() => lease.release());
    store.setState(LOGIN_KEY, '0');
    const { client } = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens });
    const st = await state(client);
    assert.equal(st.connected, false);
    assert.equal(st.problem, LOGIN_PROBLEM);
  });
}

// ============================================================ panel_change does what friends does

// The text of an answer with the address and account of `who` put away, so
// that the same change on two friends can be compared.
const plain = (h, who, text) => {
  const { address, account } = h.me(who);
  return text.split(address).join('<address>').split(account).join('<account>');
};
const friendRowOf = (h, harness, who) => h.friendRow(harness, h.me(who).id);
const jobsAudit = (h, harness, who) =>
  h.dump(harness).audit.filter((r) => r.kind === 'jobs' && r.from_id === Buffer.from(h.me(who).idBytes).toString('hex')).map((r) => ({ direction: r.direction, outcome: r.outcome }));

for (const harness of PANEL_APPS) {
  test(`${harness}: each panel change does exactly what friends does, returns the state after it, and moves no name`, T, async (t) => {
    const w = await panelWorld(t, harness);
    const { h, client, f1, f2, a1, a2 } = w;
    const chatsBefore = h.dump(harness).chats;
    const chatsSame = (what) => assert.deepEqual(h.dump(harness).chats, chatsBefore, `${what}: the chats table is unchanged`);

    // jobs at-once: in the panel for f1, by the agent for f2.
    const panelJobs = await change(client, { action: 'jobs', address: h.me(f1).address, start: 'at-once', code: h.me(f1).code });
    assert.deepEqual(panelJobs.after, await state(client), 'the state after the change, as panel_state then gives it');
    assert.deepEqual(panelJobs.after.friends, (await w.listNow()).friends, 'the friends of that state, as friends list then gives them');
    const agentJobs = await call(client, 'friends', { action: 'jobs', address: h.me(f2).address, start: 'at-once' });
    assert.equal(panelJobs.result.status, 'ok', panelJobs.result.text);
    assert.equal(panelJobs.r.isError === true, agentJobs.isError === true);
    assert.equal(plain(h, f1, panelJobs.result.text), plain(h, f2, textOf(agentJobs)));
    assert.equal(panelJobs.result.text, `Jobs from ${h.me(f1).address} now start at once.\n${AT_ONCE_LINE}`);
    assert.deepEqual(jobsAudit(h, harness, f1), jobsAudit(h, harness, f2), 'recorded the same way');
    assert.equal(jobsAudit(h, harness, f1).length, 1);
    let list = await w.listNow();
    assert.equal(list.friends.find((f) => f.address === h.me(f1).address).jobs, 'at-once', 'friends list shows at-once');
    chatsSame('jobs at-once');

    // jobs ask: back again, in the panel for f1, by the agent for f2.
    const panelAsk = await change(client, { action: 'jobs', address: h.me(f1).address, start: 'ask', code: h.me(f1).code });
    const agentAsk = await call(client, 'friends', { action: 'jobs', address: h.me(f2).address, start: 'ask' });
    assert.equal(plain(h, f1, panelAsk.result.text), plain(h, f2, textOf(agentAsk)));
    assert.deepEqual(jobsAudit(h, harness, f1), jobsAudit(h, harness, f2));
    list = await w.listNow();
    assert.equal(list.friends.find((f) => f.address === h.me(f1).address).jobs, 'ask');
    assert.equal(panelAsk.after.friends.find((f) => f.address === h.me(f1).address).jobs, 'ask');
    chatsSame('jobs ask');

    // add: the code of an entry of "added you", in the panel for a1, by the agent for a2.
    const panelAdd = await change(client, { action: 'add', code: h.me(a1).code });
    const agentAdd = await call(client, 'friends', { action: 'add', code: h.me(a2).code });
    assert.equal(panelAdd.r.isError === true, agentAdd.isError === true);
    assert.equal(plain(h, a1, panelAdd.result.text), plain(h, a2, textOf(agentAdd)));
    list = await w.listNow();
    const stateOf = (who) => list.friends.find((f) => f.code === h.me(who).code)?.state;
    assert.equal(stateOf(a1), stateOf(a2), 'the same state after the add');
    assert.ok(stateOf(a1), 'a1 is listed among the friends');
    assert.ok(!list.addedYou.some((a) => a.code === h.me(a1).code), 'a1 is no longer under "added you"');
    assert.deepEqual(panelAdd.after.addedYou.map((a) => a.code), [h.me(a2).code], 'the state after the panel add: a1 has left "added you", a2 not yet');
    assert.ok(panelAdd.after.friends.some((f) => f.code === h.me(a1).code), 'the state after the panel add lists a1 among the friends');
    chatsSame('add');

    // remove: in the panel for f1, by the agent for f2.
    const panelRemove = await change(client, { action: 'remove', code: h.me(f1).code });
    const agentRemove = await call(client, 'friends', { action: 'remove', code: h.me(f2).code });
    assert.equal(panelRemove.result.status, 'removed', panelRemove.result.text);
    assert.equal(panelRemove.r.isError === true, agentRemove.isError === true);
    assert.equal(plain(h, f1, panelRemove.result.text), plain(h, f2, textOf(agentRemove)));
    const kept = (row) => ({ state: row.state, address: row.address, jobs: row.jobs, pinned_keys: row.pinned_keys, owner_added_at: row.owner_added_at, outstanding_request: row.outstanding_request, removed: typeof row.removed_at });
    assert.deepEqual(kept(friendRowOf(h, harness, f1)), kept(friendRowOf(h, harness, f2)), 'the same row after the remove');
    assert.equal(friendRowOf(h, harness, f1).state, 'removed');
    list = await w.listNow();
    assert.ok(!list.friends.some((f) => f.code === h.me(f1).code), 'f1 is no longer a friend');
    assert.ok(!panelRemove.after.friends.some((f) => f.code === h.me(f1).code), 'nor in the state after the change');
    assert.deepEqual(jobsAudit(h, harness, f1), jobsAudit(h, harness, f2), 'recorded the same way');
    chatsSame('remove');

    // A refusal is the same refusal, and changes nothing.
    const before = tablesOf(h, harness);
    const ownPanel = await change(client, { action: 'add', code: h.me(harness).code });
    const ownAgent = await call(client, 'friends', { action: 'add', code: h.me(harness).code });
    assert.equal(ownPanel.result.text, textOf(ownAgent));
    assert.equal(ownPanel.result.status, 'refused');
    assert.equal(ownPanel.r.isError, true, 'a refusal is an error, as for friends');
    assert.equal(ownAgent.isError, true);
    const noCodePanel = await change(client, { action: 'remove' });
    const noCodeAgent = await call(client, 'friends', { action: 'remove' });
    assert.equal(noCodePanel.result.text, textOf(noCodeAgent));
    assert.equal(noCodePanel.r.isError === true, noCodeAgent.isError === true);
    // A switch whose row no longer stands for a friend there changes nothing,
    // and says so in its own words (review of 2026-12-25): the panel sends the
    // code of the row, which the agent does not.
    const nobody = await change(client, { action: 'jobs', address: 'owner/nowhere/codex', start: 'at-once', code: h.me(f1).code });
    assert.equal(nobody.result.status, 'refused');
    assert.ok(nobody.result.text.startsWith('nothing was changed'), nobody.result.text);
    assert.equal(nobody.r.isError, true);
    const agentNobody = await call(client, 'friends', { action: 'jobs', address: 'owner/nowhere/codex', start: 'at-once' });
    assert.equal(textOf(agentNobody), 'no friend at owner/nowhere/codex; nothing was changed');
    assert.deepEqual(tablesOf(h, harness), before, 'refusals change nothing');

    // No action takes, gives or moves a name.
    for (const action of ['whoami', 'move', 'take', 'give']) {
      const r = await client.request('tools/call', { name: 'panel_change', arguments: { action, mailbox: 'kq/home', name: 'qa' } });
      assert.ok(r.error || r.result?.isError === true, `${action} is rejected: ${JSON.stringify(r)}`);
      chatsSame(action);
    }
  });

  test(`${harness}: a change by the agent shows in the next panel_state`, T, async (t) => {
    const w = await panelWorld(t, harness);
    const { h, client, f1 } = w;
    assert.equal((await state(client)).friends.find((f) => f.address === h.me(f1).address).jobs, 'ask');
    await call(client, 'friends', { action: 'jobs', address: h.me(f1).address, start: 'at-once' });
    assert.equal((await state(client)).friends.find((f) => f.address === h.me(f1).address).jobs, 'at-once');
    await call(client, 'friends', { action: 'jobs', address: h.me(f1).address, start: 'ask' });
    assert.equal((await state(client)).friends.find((f) => f.address === h.me(f1).address).jobs, 'ask');
    // A name taken by a chat shows too.
    hold(h, harness, C2, 'qa', 'review', Date.now() - 1000);
    const rows = (await state(client)).mailboxes;
    assert.ok(rows.some((r) => r.bot === 'qa' && r.name === 'review' && r.chat === C2), JSON.stringify(rows));
  });
}

// ============================================================ the press

async function pressWorld(t, harness, opts = {}) {
  const h = connectHome(t);
  await h.install(harness);
  const since = Date.now() - HOUR;
  hold(h, harness, C1, 'kq', 'home', since);
  const { client } = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens, ...opts });
  return { h, client, since };
}

// After the first round of live checks (2026-12-26), the press switch is on by
// default in Codex; explicit panelPress: false still turns it off.
test('codex: with panelPress false overriding the switch, a press on a held row opens nothing and writes nothing; the rows have no press', T, async (t) => {
  const stand = standInOpener();
  const w = await pressWorld(t, 'codex', { codexPlugin: true, opener: stand.opener, panelPress: false });
  const st = await state(w.client);
  assert.equal(st.pressOn, false);
  assert.deepEqual(st.mailboxes.map((r) => [r.bot, r.name, r.chat, r.press]), [['kq', 'home', C1, false], ['main', 'home', null, false]]);
  const before = tablesOf(w.h, 'codex');
  const pressed = await change(w.client, { action: 'open', mailbox: 'kq/home' });
  assert.equal(pressed.result.status, 'not-opened');
  assert.notEqual(pressed.r.isError, true, 'not an error');
  assert.ok(pressed.result.text.length > 0, 'it says why');
  assert.deepEqual(stand.calls, [], 'nothing was opened');
  assert.deepEqual(tablesOf(w.h, 'codex'), before, 'nothing was written');
  assert.deepEqual(pressed.after, await state(w.client));
});

test('codex: with the switch on by default (panelPress omitted), a press on a held row opens that chat by the opener; the chat that holds it at that moment', T, async (t) => {
  const stand = standInOpener();
  const w = await pressWorld(t, 'codex', { codexPlugin: true, opener: stand.opener });
  const st = await state(w.client);
  assert.equal(st.pressOn, true);
  assert.deepEqual(st.mailboxes.map((r) => [r.bot, r.name, r.chat, r.press]), [['kq', 'home', C1, true], ['main', 'home', null, false]]);
  const chatsBefore = w.h.dump('codex').chats;
  const pressed = await change(w.client, { action: 'open', mailbox: 'kq/home' });
  assert.equal(pressed.result.status, 'opened', pressed.result.text);
  assert.notEqual(pressed.r.isError, true);
  assert.deepEqual(stand.calls, [C1], 'chat 1 was opened, once');
  assert.deepEqual(w.h.dump('codex').chats, chatsBefore, 'a press moves no name');
  // kq/home goes to chat 2 (by whoami in that chat); the next press opens chat 2.
  hold(w.h, 'codex', C2, 'kq', 'home', Date.now());
  const again = await change(w.client, { action: 'open', mailbox: 'kq/home' });
  assert.equal(again.result.status, 'opened');
  assert.deepEqual(stand.calls, [C1, C2]);
});

test('codex: with the switch on by default (panelPress omitted), a press on a row that no chat holds does nothing', T, async (t) => {
  const stand = standInOpener();
  const w = await pressWorld(t, 'codex', { codexPlugin: true, opener: stand.opener });
  const before = tablesOf(w.h, 'codex');
  for (const mailbox of ['main/home', 'qa/review']) {
    const pressed = await change(w.client, { action: 'open', mailbox });
    assert.equal(pressed.result.status, 'not-opened', `${mailbox}: ${pressed.result.text}`);
    assert.notEqual(pressed.r.isError, true, `${mailbox}: not an error`);
  }
  assert.deepEqual(stand.calls, [], 'nothing was opened');
  assert.deepEqual(tablesOf(w.h, 'codex'), before, 'nothing was written');
});

test('codex (startToolServer with openChat): panelPress omitted defaults to on and opens the held chat; panelPress false overrides it to off', T, async (t) => {
  const opened = [];
  const openChat = async (chat) => {
    opened.push(chat);
    return true;
  };
  const w = await pressWorld(t, 'codex', { openChat });
  const st = await state(w.client);
  assert.equal(st.pressOn, true);
  assert.deepEqual(st.mailboxes.map((r) => [r.bot, r.name, r.chat, r.press]), [['kq', 'home', C1, true], ['main', 'home', null, false]]);
  const pressed = await change(w.client, { action: 'open', mailbox: 'kq/home' });
  assert.equal(pressed.result.status, 'opened', pressed.result.text);
  assert.deepEqual(opened, [C1]);

  const offOpened = [];
  const off = await serve(t, 'codex', w.h.home, {
    pubsub: w.h.mail.client('codex-openchat-off'),
    tokens: w.h.tokens,
    openChat: async (chat) => {
      offOpened.push(chat);
      return true;
    },
    panelPress: false,
  });
  const offState = await state(off.client);
  assert.equal(offState.pressOn, false);
  for (const r of offState.mailboxes) assert.equal(r.press, false);
  const offPressed = await change(off.client, { action: 'open', mailbox: 'kq/home' });
  assert.equal(offPressed.result.status, 'not-opened');
  assert.deepEqual(offOpened, []);
});

for (const harness of ['copilot', 'antigravity']) {
  test(`${harness}: no row has a press, and a press on a held row opens nothing`, T, async (t) => {
    const w = await pressWorld(t, harness, harness === 'copilot' ? { panelPress: true } : {});
    const st = await state(w.client);
    assert.equal(st.pressOn, false);
    assert.ok(st.mailboxes.length >= 2, JSON.stringify(st.mailboxes));
    for (const r of st.mailboxes) assert.equal(r.press, false, `${r.bot}/${r.name}: no press`);
    assert.equal(st.mailboxes.find((r) => r.bot === 'kq').chat, C1, 'the row still shows the chat by its id');
    assert.equal(st.mailboxes.find((r) => r.bot === 'kq').since, w.since, 'and when it took the name');
    const before = tablesOf(w.h, harness);
    const pressed = await change(w.client, { action: 'open', mailbox: 'kq/home' });
    assert.equal(pressed.result.status, 'not-opened');
    assert.notEqual(pressed.r.isError, true);
    assert.deepEqual(tablesOf(w.h, harness), before, 'nothing was written');
  });
}
