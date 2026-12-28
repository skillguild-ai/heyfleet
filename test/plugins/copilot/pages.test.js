// GitHub Copilot shows the choice page and the panel page again (maintainer,
// 2026-12-27), as Codex and Antigravity do. They were taken away on
// 2026-12-26, after a Copilot chat that the app brought back after its idle
// unload got no Heyfleet tools; a later look found that gap in Copilot itself,
// not in the pages. So in Copilot:
// - the tool server, as the app starts it (plugins/copilot/scripts/server.js,
//   on its built copy of core) and as core gives it (core/copilot-server.js),
//   lists the five tools and the six page tools, with the same page data
//   (`_meta.ui`) as Codex's server;
// - its initialize names resources and the UI extension and answers the page
//   protocol version, as Codex's does, set up or not; resources/list gives the
//   choice page and the panel page, and resources/read gives Copilot's own
//   fixed pages (choicePageFor and panelPageFor of copilot), which alone give
//   the advice of a lost server (2026-12-27), while Codex's are CHOICE_PAGE
//   and PANEL_HTML;
// - inbox for a job that waits tells the agent to call show_choice, as in
//   every app whose choice is on; the answer of `friends` `jobs` `at-once`
//   names the panel, as in the other apps, and no text says "by telling the
//   agent";
// - the switches of core: the choice on, Copilot a panel app, its press on;
// - the other apps keep their pages as before.
// Written from the requirement and the public interface, not from the code.
//
// The spawn guard of server-helpers.js, loaded first: no program runs. The
// homes are set up as `heyfleet setup` leaves them, with a fake Google; the
// job arrives through core's receive path from a made-up friend.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { STEADY, copilotWorld, googleFor, withServers } from './server-helpers.js';
import { repoRoot, scratch } from '../../core/helpers/procs.js';
import { A, ADDRESS, B, SECOND, SUBSCRIPTION, certs, fakePubSub } from '../../core/helpers/messages.js';
import { jobFrom } from '../../core/helpers/ends.js';
import { JOB_CHOICE_TOLD, JOB_CHOICE } from '../../core/helpers/choice-page.js';
import { JOB_WAITS_TOLD, JOB_WAITS } from '../../core/helpers/answers.js';
import { receiveBatch } from '../../../core/receive.js';
import { APP_CODEX, FAST, TOKENS, TOOL_NAMES, codexStore, makeHome, setIdentity as setCodexIdentity } from '../codex/helpers.js';
import { CHAT_1, setIdentity } from './helpers.js';
import { sendRecorder } from './waker-helpers.js';

const T = { timeout: 60_000 };
const PAGE_TOOLS = ['show_choice', 'choice_state', 'choice_press', 'open_panel', 'panel_state', 'panel_change'];
const ALL_TOOLS = [...TOOL_NAMES, ...PAGE_TOOLS].sort();
const CHOICE_URI = 'ui://heyfleet/choice.html';
const PANEL_URI = 'ui://heyfleet/panel.html';
const PAGE_PROTOCOL = '2025-11-25';
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';

const load = (...rel) => import(pathToFileURL(path.join(repoRoot, ...rel)).href);
const loadToolServer = () => load('core', 'tool-server.js');
const loadViews = () => load('core', 'views.js');
const loadPanel = () => load('core', 'panel.js');
const loadCoreCopilot = () => load('core', 'copilot-server.js');

const initializeWith = (client, protocolVersion) =>
  client.request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'heyfleet-test', version: '0' } });

// What a tool server shows of pages over MCP: its tools and their page data,
// its capabilities and the version it answers to the page protocol, the pages
// it lists and the text of each.
async function pagesOver(client) {
  const init = await initializeWith(client, PAGE_PROTOCOL);
  assert.equal(init.error, undefined, JSON.stringify(init.error));
  client.notify('notifications/initialized');
  const tools = (await client.request('tools/list')).result.tools;
  const listed = await client.request('resources/list', {});
  assert.equal(listed.error, undefined, `resources/list: ${JSON.stringify(listed.error)}`);
  const resources = listed.result.resources.map((r) => ({ uri: r.uri, mimeType: r.mimeType }));
  const texts = {};
  for (const uri of [CHOICE_URI, PANEL_URI]) {
    const read = await client.request('resources/read', { uri });
    assert.equal(read.error, undefined, `resources/read ${uri}: ${JSON.stringify(read.error)}`);
    texts[uri] = read.result.contents[0].text;
  }
  return {
    names: tools.map((x) => x.name).sort(),
    pageData: Object.fromEntries(tools.filter((x) => x._meta?.ui !== undefined).map((x) => [x.name, x._meta.ui])),
    capabilities: init.result.capabilities,
    protocolVersion: init.result.protocolVersion,
    resources,
    texts,
  };
}

// What Codex's tool server shows, with its switches as they are: the model
// that Copilot's server is held to.
let codexSeen = null;
async function codexPages(t) {
  if (codexSeen) return codexSeen;
  const s = scratch(t, 'pages-codex-');
  const set = makeHome(s, 'home', 'codex', { machine: 'mac-c', account: 'c-msg@example.com' });
  const ctx = codexStore(s, set.home, { base: Date.now() - 60_000 });
  ctx.lease.release();
  const { startCodexToolServer } = await load('plugins', 'codex', 'scripts', 'server.js');
  const google = googleFor(set);
  await withServers(async (_open, openWith) => {
    const { client } = await openWith(
      ({ input, output }) =>
        startCodexToolServer({
          home: set.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub: google.client('codex'), tokens: TOKENS, certs,
          queue: async () => true, wakeEveryMs: 20, mailroom: FAST,
        }),
      'codex server',
    );
    codexSeen = await pagesOver(client);
  });
  assert.deepEqual(codexSeen.names, ALL_TOOLS, 'set-up: Codex lists the five tools and the six page tools');
  const { CHOICE_PAGE } = await loadViews();
  const { PANEL_HTML } = await loadPanel();
  assert.equal(codexSeen.texts[CHOICE_URI], CHOICE_PAGE, 'set-up: Codex serves CHOICE_PAGE');
  assert.equal(codexSeen.texts[PANEL_URI], PANEL_HTML, 'set-up: Codex serves PANEL_HTML');
  return codexSeen;
}

async function assertPagesAsCodex(seen, codex, where) {
  assert.deepEqual(seen.names, ALL_TOOLS, `${where}: the five tools and the six page tools`);
  for (const name of PAGE_TOOLS) assert.ok(seen.names.includes(name), `${where}: ${name} is listed`);
  assert.deepEqual(seen.pageData, codex.pageData, `${where}: the page data of each tool, as in Codex`);
  assert.equal(seen.pageData.show_choice?.resourceUri, CHOICE_URI, `${where}: show_choice draws the choice page`);
  assert.equal(seen.pageData.open_panel?.resourceUri, PANEL_URI, `${where}: open_panel draws the panel page`);
  assert.equal(typeof seen.capabilities.resources, 'object', `${where}: a resources capability`);
  assert.equal(typeof seen.capabilities.extensions, 'object', `${where}: the UI extension`);
  assert.deepEqual(seen.capabilities, codex.capabilities, `${where}: the capabilities of Codex's server`);
  assert.equal(seen.protocolVersion, PAGE_PROTOCOL, `${where}: the page protocol version is taken up`);
  assert.deepEqual(seen.resources, codex.resources, `${where}: the pages of Codex, in its order`);
  assert.deepEqual(seen.resources.map((r) => r.uri).sort(), [CHOICE_URI, PANEL_URI].sort(), `${where}: the choice page and the panel page`);
  const views = await loadViews();
  const panel = await loadPanel();
  assert.equal(typeof views.choicePageFor, 'function', 'core/views.js exports choicePageFor');
  assert.equal(typeof panel.panelPageFor, 'function', 'core/panel.js exports panelPageFor');
  assert.equal(seen.texts[CHOICE_URI], views.choicePageFor('copilot'), `${where}: the choice page is Copilot's own fixed text`);
  assert.equal(seen.texts[PANEL_URI], panel.panelPageFor('copilot'), `${where}: the panel page is Copilot's own fixed text`);
  assert.notEqual(seen.texts[CHOICE_URI], codex.texts[CHOICE_URI], `${where}: not Codex's choice page, which gives no advice of a lost server`);
  assert.notEqual(seen.texts[PANEL_URI], codex.texts[PANEL_URI], `${where}: not Codex's panel page, which gives no advice of a lost server`);
}

// ============================================================ the built plugin, as the app starts it

test('copilot plugin server, as the app starts it, set up: the five tools and the six page tools, resources and the UI extension in initialize, the page protocol, the choice page and the panel page, all as in Codex', T, async (t) => {
  const codex = await codexPages(t);
  const w = copilotWorld(t, 'pages-set-');
  w.ctx.lease.release();
  await withServers(async (open) => {
    const { server, client } = await open({ home: w.b.home, google: w.google, label: 'set up' });
    assert.equal(server.on, true, 'set-up: the server is on');
    await assertPagesAsCodex(await pagesOver(client), codex, 'copilot plugin, set up');
  });
});

// Not set up, the server offers its resources and pages all the same, with
// the same handshake (the unconfigured plugin's resource handshake, kept
// from the earlier test of 2026-12-26 and turned round).
test('copilot plugin server, as the app starts it, not set up: the same tools, resources, UI extension, page protocol and pages as when set up', T, async (t) => {
  const codex = await codexPages(t);
  const s = scratch(t, 'pages-bare-');
  const bare = path.join(s.dir, 'bare');
  fs.mkdirSync(bare);
  await withServers(async (open) => {
    const { server, client } = await open({ home: bare, google: googleFor(), label: 'bare' });
    assert.equal(server.on, true, 'set-up: the server is on');
    assert.equal(server.mailroom, null, 'set-up: not set up');
    await assertPagesAsCodex(await pagesOver(client), codex, 'copilot plugin, not set up');
  });
});

// ============================================================ core's copilot server and the public functions

test('core startCopilotServer: the page tools and both pages, as in Codex', T, async (t) => {
  const codex = await codexPages(t);
  const { startCopilotServer } = await loadCoreCopilot();
  const w = copilotWorld(t, 'pages-core-');
  w.ctx.lease.release();
  await withServers(async (_open, openWith) => {
    const recorder = sendRecorder(true);
    const { client } = await openWith(
      ({ input, output }) =>
        startCopilotServer({
          home: w.b.home, input, output, pubsub: w.google.client('core'), tokens: TOKENS, certs,
          send: recorder.send, ready: async () => true, wakeEveryMs: 20, log: () => {}, mailroom: STEADY,
        }),
      'core copilot server',
    );
    await assertPagesAsCodex(await pagesOver(client), codex, 'core startCopilotServer');
  });
});

test('servedTools and servedResources for copilot: the same tools and pages as for codex', async () => {
  const { servedTools, servedResources } = await loadToolServer();
  const names = (harness) => servedTools(harness).map((x) => x.name).sort();
  const uris = (harness) => servedResources(harness).map((x) => x.uri).sort();
  assert.deepEqual(names('copilot'), ALL_TOOLS);
  assert.deepEqual(names('copilot'), names('codex'), 'the tools of codex');
  assert.deepEqual(uris('copilot'), [CHOICE_URI, PANEL_URI].sort());
  assert.deepEqual(uris('copilot'), uris('codex'), 'the pages of codex');
});

test('the switches of core: the choice is on in copilot, copilot is a panel app, its press is on, and the list of apps without a panel is gone', async () => {
  const { CHOICE_SWITCH, choiceOn } = await loadViews();
  const panel = await loadPanel();
  assert.equal(CHOICE_SWITCH.copilot, true, 'CHOICE_SWITCH.copilot');
  assert.equal(choiceOn('copilot'), true, 'choiceOn(copilot) by default');
  assert.equal(choiceOn('copilot', false), false, 'choiceOn(copilot, false): the override still holds');
  assert.ok(panel.PANEL_HARNESSES.includes('copilot'), `PANEL_HARNESSES has copilot: ${JSON.stringify(panel.PANEL_HARNESSES)}`);
  assert.deepEqual(
    panel.panelToolsFor('copilot').map((x) => x.name ?? x).sort(),
    panel.panelToolsFor('codex').map((x) => x.name ?? x).sort(),
    'the panel tools of codex',
  );
  assert.equal(panel.PANEL_PRESS_ON.copilot, true, 'PANEL_PRESS_ON.copilot');
  assert.equal('NO_PANEL_HARNESSES' in panel, false, 'core/panel.js no longer exports NO_PANEL_HARNESSES');
});

// ============================================================ inbox for a job that waits, and friends jobs at-once

// A job from friend B to kq in `store`, received through the real path while
// `lease` is held; its friend's jobs ask first, so it waits for the user.
async function waitingJob(lease) {
  const job = jobFrom({ from: B, to: A, toBot: 'kq', body: 'please run the checks', created: Date.now() - SECOND });
  const out = await receiveBatch({
    lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [job.pulled], now: Date.now(), certs,
  });
  assert.deepEqual(out.results.map((r) => r.result), ['stored'], `set-up: the job is stored: ${JSON.stringify(out.results)}`);
  return job;
}

test('copilot plugin server, as the app starts it: inbox for a job that waits tells the agent to call show_choice, on the first and a later reading, and never says "by telling the agent"', T, async (t) => {
  const w = copilotWorld(t, 'pages-job-');
  await setIdentity(w.store, CHAT_1, 'kq');
  const job = await waitingJob(w.ctx.lease);
  w.ctx.lease.release();
  await withServers(async (open) => {
    const { server, client, from } = await open({ home: w.b.home, google: w.google, label: 'jobs' });
    assert.equal(server.on, true, 'set-up: the server is on');
    await client.initialize();
    const first = await from(CHAT_1, 'inbox', { id: job.idHex });
    assert.ok(first.startsWith(`[heyfleet notice — job ${job.idHex}, `), `a job: ${first.split('\n')[0]}`);
    assert.equal(first.split('\n')[1], JOB_CHOICE_TOLD, `first read: ${first}`);
    assert.match(first, /Call show_choice with this id/, first);
    assert.doesNotMatch(first, /by telling the agent/, first);
    const again = await from(CHAT_1, 'inbox', { id: job.idHex });
    assert.equal(again.split('\n')[1], JOB_CHOICE, `read again: ${again}`);
    assert.doesNotMatch(again, /by telling the agent/, again);
  });
});

test('copilot plugin server, as the app starts it: friends jobs at-once gives the shared line that names the panel, not "by telling the agent"; ask is unchanged', T, async (t) => {
  const w = copilotWorld(t, 'pages-friends-');
  await setIdentity(w.store, CHAT_1, 'kq');
  w.ctx.lease.release();
  const address = ADDRESS.get(B);
  await withServers(async (open) => {
    const { server, client } = await open({ home: w.b.home, google: w.google, label: 'friends' });
    assert.equal(server.on, true, 'set-up: the server is on');
    await client.initialize();
    // The app's hook gives a ticket only to whoami, send and inbox; friends
    // goes without one, as the app calls it.
    const set = await client.text('friends', { action: 'jobs', address, start: 'at-once' });
    assert.equal(set, `Jobs from ${address} now start at once.\n${AT_ONCE_LINE}`);
    assert.match(set, /This can be changed back in the panel at any time\.$/);
    assert.doesNotMatch(set, /by telling the agent/);
    const back = await client.text('friends', { action: 'jobs', address, start: 'ask' });
    assert.equal(back, `Jobs from ${address} now wait for your user each time.`);
  });
});

// The real Codex wrapper with its choice off (kept from the earlier test of
// 2026-12-26): it asks in words and names the panel, in inbox and in
// friends jobs at-once.
test('codex plugin server with its choice off (an explicit override): inbox asks in words and names the panel; friends jobs at-once keeps the panel', T, async (t) => {
  const s = scratch(t, 'pages-codex-off-');
  const set = makeHome(s, 'home', 'codex', { machine: 'mac-c', account: 'c-msg@example.com' });
  const ctx = codexStore(s, set.home, { base: Date.now() - 60_000 });
  const chat = 'codex-chat-1';
  await setCodexIdentity(ctx.store, chat, 'kq');
  const job = await waitingJob(ctx.lease);
  ctx.lease.release();
  const { issueTicket } = await load('core', 'chats.js');
  const ticket = () => issueTicket(ctx.store, { chat });
  const { startCodexToolServer } = await load('plugins', 'codex', 'scripts', 'server.js');
  const google = googleFor(set);
  const address = ADDRESS.get(B);
  await withServers(async (_open, openWith) => {
    const { server, client } = await openWith(
      ({ input, output }) =>
        startCodexToolServer({
          home: set.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub: google.client('codex'), tokens: TOKENS, certs,
          queue: async () => true, wakeEveryMs: 20, mailroom: FAST, choice: false,
        }),
      'codex server',
    );
    assert.equal(server.on, true, 'set-up: the server is on');
    await client.initialize();
    const first = await client.text('inbox', { id: job.idHex, chat_ticket: ticket() });
    assert.equal(first.split('\n')[1], JOB_WAITS_TOLD, `codex, first read: ${first}`);
    assert.ok(first.includes('one line on using the panel or this chat to set jobs from this friend to start at once'), first);
    const again = await client.text('inbox', { id: job.idHex, chat_ticket: ticket() });
    assert.equal(again.split('\n')[1], JOB_WAITS, `codex, read again: ${again}`);
    const jobs = await client.text('friends', { action: 'jobs', address, start: 'at-once', chat_ticket: ticket() });
    assert.equal(jobs, `Jobs from ${address} now start at once.\n${AT_ONCE_LINE}`);
    assert.match(jobs, /This can be changed back in the panel at any time\.$/);
  });
});

// ============================================================ the other apps keep their pages

test('the other apps keep their pages: show_choice in Codex, Orca and Antigravity; open_panel and the panel page in Codex and Antigravity; panel_state and panel_change without open_panel in Claude Code', async () => {
  const { servedTools, servedResources } = await loadToolServer();
  const { CHOICE_SWITCH } = await loadViews();
  const { PANEL_HARNESSES, PANEL_PRESS_ON } = await loadPanel();
  const names = (harness) => servedTools(harness).map((x) => x.name);
  const uris = (harness) => servedResources(harness).map((x) => x.uri);
  for (const harness of ['codex', 'orca', 'antigravity', 'copilot']) {
    assert.equal(CHOICE_SWITCH[harness], true, `${harness}: the choice switch is on`);
    assert.ok(names(harness).includes('show_choice'), `${harness}: show_choice`);
    assert.ok(uris(harness).includes(CHOICE_URI), `${harness}: the choice page`);
  }
  assert.equal(CHOICE_SWITCH['claude-code'], true, 'claude-code: the choice switch is on');
  for (const harness of ['codex', 'antigravity', 'copilot']) {
    assert.ok(PANEL_HARNESSES.includes(harness), `${harness}: a panel app`);
    assert.ok(names(harness).includes('open_panel'), `${harness}: open_panel`);
    assert.ok(uris(harness).includes(PANEL_URI), `${harness}: the panel page`);
  }
  assert.deepEqual([...PANEL_HARNESSES].sort(), ['antigravity', 'codex', 'copilot'], 'no other panel app');
  assert.ok(!names('orca').includes('open_panel'), 'orca: no open_panel (Orca draws its panel itself)');
  const cc = names('claude-code');
  for (const name of ['panel_state', 'panel_change']) assert.ok(cc.includes(name), `claude-code: ${name} for its mod`);
  assert.ok(!cc.includes('open_panel'), 'claude-code: no open_panel');
  assert.deepEqual(uris('claude-code'), [], 'claude-code: no page');
  assert.equal(PANEL_PRESS_ON.codex, true, 'codex: the press stays on');
  assert.equal(PANEL_PRESS_ON.orca, true, 'orca: the press stays on');
  assert.equal(PANEL_PRESS_ON['claude-code'], false, 'claude-code: the press stays off');
  assert.notEqual(PANEL_PRESS_ON.antigravity, true, 'antigravity: no press');
});
