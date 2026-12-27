// GitHub Copilot shows neither the choice page nor the panel page
// (2026-12-26). In live checks a Copilot chat that the app brought back after
// its idle unload got no Heyfleet tool server while the plugin offered the page
// tools, and kept its tools when they were left out. So in Copilot:
// - the tool server, as the app starts it (plugins/copilot/scripts/server.js,
//   on its built copy of core) and as core gives it (core/copilot-server.js,
//   servedTools('copilot')), lists only whoami, send, inbox, friends and log,
//   none of them with page data (`_meta.ui`);
// - its initialize names no resources and no UI extension, and answers the
//   protocol version as a server without pages does (as Claude Code's, which
//   serves no page either); resources/list, resources/templates/list and
//   resources/read are unknown methods;
// - inbox for a job that waits asks the agent to ask the user in words, as in
//   an app whose choice switch is off, and does not name show_choice; the
//   texts on setting jobs to start at once point to the agent, not to the
//   panel (inbox, and friends jobs at-once), while the other apps keep the
//   panel in them;
// - the press on a mailbox row is off by default (PANEL_PRESS_ON.copilot);
// - the other apps keep their pages as before: Codex, Orca and Antigravity
//   offer show_choice, Codex and Antigravity open_panel and the panel page,
//   and Claude Code panel_state and panel_change for its mod.
// Written from the requirement and the public interface, not from the code.
//
// The spawn guard of server-helpers.js, loaded first: no program runs. The
// homes are set up as `heyfleet setup` leaves them, with a fake Google; the
// job arrives through core's receive path from a made-up friend.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { STEADY, copilotWorld, googleFor, withServers } from './server-helpers.js';
import { repoRoot, scratch } from '../../core/helpers/procs.js';
import { A, ADDRESS, B, SECOND, SUBSCRIPTION, certs, fakePubSub } from '../../core/helpers/messages.js';
import { jobFrom } from '../../core/helpers/ends.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  JOB_WAITS_TOLD, JOB_WAITS, JOB_WAITS_TOLD_COPILOT, JOB_WAITS_COPILOT, AT_ONCE_ANSWER_LINE, AT_ONCE_ANSWER_LINE_COPILOT,
} from '../../core/helpers/answers.js';
import { receiveBatch } from '../../../core/receive.js';
import { APP_CODEX, FAST, TOKENS, TOOL_NAMES, codexStore, makeHome, setIdentity as setCodexIdentity, within } from '../codex/helpers.js';
import { CHAT_1, setIdentity } from './helpers.js';
import { sendRecorder } from './waker-helpers.js';

const T = { timeout: 60_000 };
const FIVE = [...TOOL_NAMES].sort();
const PAGE_TOOLS = ['show_choice', 'choice_state', 'choice_press', 'open_panel', 'panel_state', 'panel_change'];
const RESOURCE_METHODS = [
  ['resources/list', {}],
  ['resources/templates/list', {}],
  ['resources/read', { uri: 'ui://heyfleet/choice.html' }],
  ['resources/read', { uri: 'ui://heyfleet/panel.html' }],
];
const PAGE_PROTOCOL = '2025-11-25';
const METHOD_NOT_FOUND = -32601;

const load = (...rel) => import(pathToFileURL(path.join(repoRoot, ...rel)).href);
const loadToolServer = () => load('core', 'tool-server.js');
const loadViews = () => load('core', 'views.js');
const loadPanel = () => load('core', 'panel.js');
const loadCoreCopilot = () => load('core', 'copilot-server.js');

const initializeWith = (client, protocolVersion) =>
  client.request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'heyfleet-test', version: '0' } });

// What a tool server shows of pages over MCP: its tools with any page data,
// its capabilities and the version it answers to the page protocol, and the
// error codes of the resource methods.
async function pagesOver(client) {
  const init = await initializeWith(client, PAGE_PROTOCOL);
  assert.equal(init.error, undefined, JSON.stringify(init.error));
  client.notify('notifications/initialized');
  const tools = (await client.request('tools/list')).result.tools;
  const resourceErrors = [];
  for (const [method, params] of RESOURCE_METHODS) {
    const reply = await client.request(method, params);
    resourceErrors.push([method, reply.result === undefined ? reply.error?.code : 'answered']);
  }
  return {
    names: tools.map((x) => x.name).sort(),
    withPageData: tools.filter((x) => x._meta?.ui !== undefined).map((x) => x.name),
    capabilities: init.result.capabilities,
    protocolVersion: init.result.protocolVersion,
    resourceErrors,
  };
}

function assertNoPages(seen, where, noPagesProtocol) {
  assert.deepEqual(seen.names, FIVE, `${where}: only the five tools`);
  for (const name of PAGE_TOOLS) assert.ok(!seen.names.includes(name), `${where}: ${name} is not listed`);
  assert.deepEqual(seen.withPageData, [], `${where}: no tool carries _meta.ui`);
  assert.equal(seen.capabilities.resources, undefined, `${where}: no resources capability`);
  assert.equal(seen.capabilities.extensions, undefined, `${where}: no UI extension`);
  assert.deepEqual(seen.capabilities, { tools: {} }, `${where}: tools is the only capability`);
  assert.notEqual(seen.protocolVersion, PAGE_PROTOCOL, `${where}: the page protocol version is not taken up`);
  assert.equal(seen.protocolVersion, noPagesProtocol, `${where}: the version that a server without pages answers`);
  assert.deepEqual(
    seen.resourceErrors,
    RESOURCE_METHODS.map(([method]) => [method, METHOD_NOT_FOUND]),
    `${where}: every resource method is unknown`,
  );
}

// The version that a tool server without pages answers to the page protocol:
// that of Claude Code's server with its choice switched off explicitly, which
// serves no page (its mod draws its panel, and with the choice off there is
// no choice either).
let noPagesProtocolSeen = null;
async function noPagesProtocol(t) {
  if (noPagesProtocolSeen) return noPagesProtocolSeen;
  const { startToolServer } = await loadToolServer();
  const s = scratch(t, 'no-pages-cc-');
  const bare = path.join(s.dir, 'bare');
  fs.mkdirSync(bare);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const server = await startToolServer({ harness: 'claude-code', home: bare, input, output, tokens: TOKENS, certs, choice: false });
  try {
    const init = await initializeWith(client, PAGE_PROTOCOL);
    assert.equal(init.result.capabilities.resources, undefined, 'set-up: Claude Code serves no page');
    noPagesProtocolSeen = init.result.protocolVersion;
  } finally {
    client.end();
    await within(server.closed, 10_000, 'the claude-code server to close');
  }
  assert.notEqual(noPagesProtocolSeen, PAGE_PROTOCOL, 'set-up: a server without pages does not take up the page protocol');
  return noPagesProtocolSeen;
}

// ============================================================ the built plugin, as the app starts it

test('copilot plugin server, as the app starts it, set up: the five tools without page data, no resources and no UI extension in initialize, the version of a server without pages, every resource method unknown', T, async (t) => {
  const expected = await noPagesProtocol(t);
  const w = copilotWorld(t, 'no-pages-set-');
  w.ctx.lease.release();
  await withServers(async (open) => {
    const { server, client } = await open({ home: w.b.home, google: w.google, label: 'set up' });
    assert.equal(server.on, true, 'set-up: the server is on');
    assertNoPages(await pagesOver(client), 'copilot plugin, set up', expected);
  });
});

test('copilot plugin server, as the app starts it, not set up: the same five tools and no pages', T, async (t) => {
  const expected = await noPagesProtocol(t);
  const s = scratch(t, 'no-pages-bare-');
  const bare = path.join(s.dir, 'bare');
  fs.mkdirSync(bare);
  await withServers(async (open) => {
    const { server, client } = await open({ home: bare, google: googleFor(), label: 'bare' });
    assert.equal(server.on, true, 'set-up: the server is on');
    assert.equal(server.mailroom, null, 'set-up: not set up');
    assertNoPages(await pagesOver(client), 'copilot plugin, not set up', expected);
  });
});

test('copilot plugin server, as the app starts it: a call of a page tool is an unknown tool', T, async (t) => {
  const w = copilotWorld(t, 'no-pages-call-');
  w.ctx.lease.release();
  await withServers(async (open) => {
    const { client } = await open({ home: w.b.home, google: w.google, label: 'calls' });
    await client.initialize();
    for (const name of PAGE_TOOLS) {
      const args = name === 'panel_change' ? { action: 'open', mailbox: 'kq/home' } : name.startsWith('choice') || name === 'show_choice' ? { id: 'a'.repeat(32) } : {};
      const reply = await client.request('tools/call', { name, arguments: args });
      assert.equal(reply.result, undefined, `${name}: no result: ${JSON.stringify(reply)}`);
      assert.equal(reply.error?.code, -32602, `${name}: an unknown tool: ${JSON.stringify(reply)}`);
    }
  });
});

// ============================================================ core's copilot server and the public functions

test('core startCopilotServer: the five tools without page data and no pages', T, async (t) => {
  const expected = await noPagesProtocol(t);
  const { startCopilotServer } = await loadCoreCopilot();
  const w = copilotWorld(t, 'no-pages-core-');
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
    assertNoPages(await pagesOver(client), 'core startCopilotServer', expected);
  });
});

test('servedTools and servedResources for copilot: the five tools, none with page data, and no page', async () => {
  const { servedTools, servedResources, TOOL_DEFINITIONS } = await loadToolServer();
  const tools = servedTools('copilot');
  assert.deepEqual(tools.map((x) => x.name).sort(), FIVE);
  assert.deepEqual(tools.map((x) => x.name).sort(), TOOL_DEFINITIONS.map((x) => x.name).sort(), 'the tools of TOOL_DEFINITIONS');
  for (const tool of tools) assert.equal(tool._meta?.ui, undefined, `${tool.name}: no page data`);
  assert.deepEqual(servedResources('copilot'), []);
});

test('the switches of core: the choice is off in copilot, copilot is no panel app, and its press is off', async () => {
  const { CHOICE_SWITCH, choiceOn } = await loadViews();
  const { PANEL_HARNESSES, PANEL_PRESS_ON, panelToolsFor } = await loadPanel();
  assert.equal(CHOICE_SWITCH.copilot, false, 'CHOICE_SWITCH.copilot');
  assert.equal(choiceOn('copilot'), false, 'choiceOn(copilot) by default');
  assert.ok(!PANEL_HARNESSES.includes('copilot'), `PANEL_HARNESSES has no copilot: ${JSON.stringify(PANEL_HARNESSES)}`);
  assert.deepEqual(panelToolsFor('copilot'), [], 'no panel tool for copilot');
  assert.equal(PANEL_PRESS_ON.copilot, false, 'PANEL_PRESS_ON.copilot');
});

// ============================================================ inbox for a job that waits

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

test('copilot plugin server, as the app starts it: inbox for a job that waits asks the agent to ask the user in words, names no show_choice, and points to the agent, not to the panel, on the first and a later reading', T, async (t) => {
  const w = copilotWorld(t, 'no-pages-job-');
  await setIdentity(w.store, CHAT_1, 'kq');
  const job = await waitingJob(w.ctx.lease);
  w.ctx.lease.release();
  await withServers(async (open) => {
    const { server, client, from } = await open({ home: w.b.home, google: w.google, label: 'jobs' });
    assert.equal(server.on, true, 'set-up: the server is on');
    await client.initialize();
    const first = await from(CHAT_1, 'inbox', { id: job.idHex });
    assert.ok(first.startsWith(`[heyfleet notice — job ${job.idHex}, `), `a job: ${first.split('\n')[0]}`);
    assert.equal(first.split('\n')[1], JOB_WAITS_TOLD_COPILOT, `first read: ${first}`);
    assert.ok(first.includes('Ask your user in words whether to start it; you may add one line that jobs from this friend can be set to start at once by telling you. '), first);
    assert.doesNotMatch(first, /show_choice/, 'the first read names no show_choice');
    assert.doesNotMatch(first, /\bpanel\b/i, 'the first read names no panel');
    const again = await from(CHAT_1, 'inbox', { id: job.idHex });
    assert.equal(again.split('\n')[1], JOB_WAITS_COPILOT, `read again: ${again}`);
    assert.doesNotMatch(again, /show_choice/, 'the second read names no show_choice');
    assert.doesNotMatch(again, /\bpanel\b/i, 'the second read names no panel');
  });
});

test('copilot plugin server, as the app starts it: friends jobs at-once says the setting holds for every chat and can be changed back by telling the agent, with no panel; ask is unchanged', T, async (t) => {
  const w = copilotWorld(t, 'no-pages-friends-');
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
    assert.equal(set, `Jobs from ${address} now start at once.\n${AT_ONCE_ANSWER_LINE_COPILOT}`);
    assert.equal(AT_ONCE_ANSWER_LINE_COPILOT, 'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back at any time by telling the agent.');
    assert.doesNotMatch(set, /\bpanel\b/i, 'no panel');
    const back = await client.text('friends', { action: 'jobs', address, start: 'ask' });
    assert.equal(back, `Jobs from ${address} now wait for your user each time.`);
  });
});

test('codex plugin server with its choice off (an explicit override): the same two replies keep the panel', T, async (t) => {
  const s = scratch(t, 'no-pages-codex-');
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
    assert.ok(first.includes(', in the panel or by telling you. '), first);
    const again = await client.text('inbox', { id: job.idHex, chat_ticket: ticket() });
    assert.equal(again.split('\n')[1], JOB_WAITS, `codex, read again: ${again}`);
    const jobs = await client.text('friends', { action: 'jobs', address, start: 'at-once', chat_ticket: ticket() });
    assert.equal(jobs, `Jobs from ${address} now start at once.\n${AT_ONCE_ANSWER_LINE}`);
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
  for (const harness of ['codex', 'orca', 'antigravity']) {
    assert.equal(CHOICE_SWITCH[harness], true, `${harness}: the choice switch is on`);
    assert.ok(names(harness).includes('show_choice'), `${harness}: show_choice`);
    assert.ok(uris(harness).includes('ui://heyfleet/choice.html'), `${harness}: the choice page`);
  }
  for (const harness of ['codex', 'antigravity']) {
    assert.ok(PANEL_HARNESSES.includes(harness), `${harness}: a panel app`);
    assert.ok(names(harness).includes('open_panel'), `${harness}: open_panel`);
    assert.ok(uris(harness).includes('ui://heyfleet/panel.html'), `${harness}: the panel page`);
  }
  assert.ok(!names('orca').includes('open_panel'), 'orca: no open_panel (Orca draws its panel itself)');
  const cc = names('claude-code');
  for (const name of ['panel_state', 'panel_change']) assert.ok(cc.includes(name), `claude-code: ${name} for its mod`);
  assert.ok(!cc.includes('open_panel'), 'claude-code: no open_panel');
  assert.deepEqual(uris('claude-code'), [], 'claude-code: no page');
  assert.equal(PANEL_PRESS_ON.codex, true, 'codex: the press stays on');
  assert.equal(PANEL_PRESS_ON.orca, true, 'orca: the press stays on');
});
