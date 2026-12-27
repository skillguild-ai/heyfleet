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
//   an app whose choice switch is off, and does not name show_choice;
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
import { A, B, SECOND, SUBSCRIPTION, certs, fakePubSub } from '../../core/helpers/messages.js';
import { jobFrom } from '../../core/helpers/ends.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { JOB_WAITS_TOLD, JOB_WAITS } from '../../core/helpers/answers.js';
import { receiveBatch } from '../../../core/receive.js';
import { TOKENS, TOOL_NAMES, within } from '../codex/helpers.js';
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

test('copilot plugin server, as the app starts it: inbox for a job that waits asks the agent to ask the user in words, and names no show_choice', T, async (t) => {
  const w = copilotWorld(t, 'no-pages-job-');
  await setIdentity(w.store, CHAT_1, 'kq');
  // A job from friend B to kq, received through the real path while the seed
  // lease is held; its friend's jobs ask first, so it waits for the user.
  const job = jobFrom({ from: B, to: A, toBot: 'kq', body: 'please run the checks', created: Date.now() - SECOND });
  const out = await receiveBatch({
    lease: w.ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [job.pulled], now: Date.now(), certs,
  });
  assert.deepEqual(out.results.map((r) => r.result), ['stored'], `set-up: the job is stored: ${JSON.stringify(out.results)}`);
  w.ctx.lease.release();
  await withServers(async (open) => {
    const { server, client, from } = await open({ home: w.b.home, google: w.google, label: 'jobs' });
    assert.equal(server.on, true, 'set-up: the server is on');
    await client.initialize();
    const first = await from(CHAT_1, 'inbox', { id: job.idHex });
    assert.ok(first.startsWith(`[heyfleet notice — job ${job.idHex}, `), `a job: ${first.split('\n')[0]}`);
    assert.equal(first.split('\n')[1], JOB_WAITS_TOLD, `first read: ${first}`);
    assert.doesNotMatch(first, /show_choice/, 'the first read names no show_choice');
    const again = await from(CHAT_1, 'inbox', { id: job.idHex });
    assert.equal(again.split('\n')[1], JOB_WAITS, `read again: ${again}`);
    assert.doesNotMatch(again, /show_choice/, 'the second read names no show_choice');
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
