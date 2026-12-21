// Tests for issue 87 (task 36.3): the Copilot plugin's three command hooks,
// plugins/copilot/scripts/permission-request.js (permissionRequestFor),
// pre-tool-use.js (preToolUseFor) and session-start.js (sessionStartFor), and
// the real scripts run with JSON on stdin.
//
// Requirement: issue 87; work/issue-87-copilot-hooks/interface.md ("The three
//   hooks").
// Spec: design.md "Copilot plugin": "How a tool call names its chat"
//   (permissionRequest allows ONLY agent-msg/whoami, agent-msg/send,
//   agent-msg/inbox; preToolUse matches ONLY agent-msg-whoami, -send, -inbox,
//   issues a one-time ticket for sessionId and answers
//   {"permissionDecision":"allow","modifiedArgs":{...args,"chat_ticket":"<ticket>"}},
//   replacing a caller's chat_ticket, toolArgs as object or JSON string; {}
//   for friends, other servers and near names), "Off-switch (desktop app
//   only)" (when off every hook prints {} and nothing opens store.db), and
//   "Wake road and fallback" (sessionStart claims and answers
//   {"additionalContext":"agent-msg: N unread for <name>"} only when at least
//   one notice was newly claimed, else {}).
//   specs/harness-plugins/spec.md "Copilot plugin in the desktop app only".
// Expected answers are written out here, never computed by the code under
// test. Process ancestry is injected (helpers appAncestry / cliAncestry).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { redeemTicket } from '../../../core/chats.js';
import { readInbox } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE } from '../../core/helpers/messages.js';
import {
  CHAT_1, CHAT_2, CHAT_3, HEX32, EMPTY, ALLOW, unreadLine, scriptsDir,
  loadPermissionRequest, loadPreToolUse, loadSessionStart,
  appAncestry, cliAncestry, lookups, workspace,
  sessionStartInput, preToolUseInput, permissionInput,
  copilotStore, writeConfig, setIdentity, listTree, snapshot,
  ticketCount, announcedCount, envWithoutOrca,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const T = { timeout: 20_000 };

// A home with a seeded Copilot store (B and C are friends of A).
function world(t) {
  const s = scratch(t, 'issue87-hooks-');
  const home = path.join(s.dir, 'home');
  const ctx = copilotStore(s, home);
  const take = (chat, name, chatName = 'home') => setIdentity(ctx.store, chat, name, chatName);
  return { s, home, ctx, take };
}

// A home with nothing under .agent-msg.
function bareHome(t) {
  const s = scratch(t, 'issue87-bare-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  return home;
}

// The gate-off variants of one call: under Orca (an empty and a set ORCA_
// variable), in the copilot command line, under a spoofed app path, and in a
// chat whose record says github/cli. Each gives the options to spread into a
// hook call; `prepare(home, sessionId)` writes what the case needs first.
const OFF_CASES = [
  { name: 'empty ORCA_PANE_KEY', env: { ORCA_PANE_KEY: '' }, ancestry: appAncestry },
  { name: 'ORCA_AGENT_SESSION_ID', env: { ORCA_AGENT_SESSION_ID: 'sess-1' }, ancestry: appAncestry },
  { name: 'copilot command line', env: {}, ancestry: cliAncestry },
  { name: 'spoofed app path', env: {}, ancestry: () => appAncestry({ parentExe: '/tmp/Applications/GitHub Copilot.app/Contents/MacOS/github' }) },
  { name: 'folder-only app path', env: {}, ancestry: () => appAncestry({ parentExe: '/Applications/GitHub Copilot.app/Contents/MacOS/' }) },
  { name: 'client_name github/cli', env: {}, ancestry: appAncestry, client: 'github/cli' },
];

const on = () => ({ env: {}, ...lookups(appAncestry()) });

// ============================================================ permissionRequest

test('36.3 permissionRequest allows exactly agent-msg/whoami, agent-msg/send and agent-msg/inbox', T, async (t) => {
  const { permissionRequestFor } = await loadPermissionRequest();
  const w = world(t);
  for (const toolName of ['agent-msg/whoami', 'agent-msg/send', 'agent-msg/inbox']) {
    const out = permissionRequestFor({ input: permissionInput({ toolName }), home: w.home, ...on() });
    assert.equal(out, ALLOW, toolName);
    assert.deepEqual(JSON.parse(out), { behavior: 'allow' });
  }
});

test('36.3 permissionRequest answers {} for friends, other servers, the preToolUse spelling and near names', T, async (t) => {
  const { permissionRequestFor } = await loadPermissionRequest();
  const w = world(t);
  const others = [
    'agent-msg/friends',
    'other/whoami', 'other/send', 'spike/ping',
    'agent-msg-whoami', 'agent-msg-send', 'agent-msg-inbox', 'agent-msg-friends',
    'agent-msg/whoami2', 'Agent-msg/whoami', 'agent-msg/Whoami', 'agent-msg/whoami ', ' agent-msg/whoami',
    'agent_msg/whoami', 'xagent-msg/whoami', 'agent-msg/xwhoami', 'agent-msg/', 'agent-msg', 'whoami', 'send', 'inbox',
    'agent-msg/whoami/x', 'agent-msg//whoami', 'mcp__agent-msg__whoami', 'agent-msg/*', '*',
    '', null, 42, ['agent-msg/whoami'],
  ];
  for (const toolName of others) {
    assert.equal(permissionRequestFor({ input: permissionInput({ toolName }), home: w.home, ...on() }), EMPTY, JSON.stringify(toolName));
  }
  const noTool = permissionInput();
  delete noTool.toolName;
  assert.equal(permissionRequestFor({ input: noTool, home: w.home, ...on() }), EMPTY, 'no toolName');
});

test('36.3 permissionRequest answers {} when the gate is off, and allows again when on', T, async (t) => {
  const { permissionRequestFor } = await loadPermissionRequest();
  const home = bareHome(t);
  for (const c of OFF_CASES) {
    if (c.client) workspace(home, CHAT_2, c.client);
    const sessionId = c.client ? CHAT_2 : CHAT_1;
    const out = permissionRequestFor({ input: permissionInput({ sessionId, toolName: 'agent-msg/send' }), home, env: c.env, ...lookups(c.ancestry()) });
    assert.equal(out, EMPTY, c.name);
  }
  workspace(home, CHAT_1, 'github/autopilot');
  assert.equal(permissionRequestFor({ input: permissionInput({ sessionId: CHAT_1, toolName: 'agent-msg/send' }), home, ...on() }), ALLOW, 'the contrast');
});

test('36.3 permissionRequest needs no store: it allows with none and creates nothing, and leaves a store untouched', T, async (t) => {
  const { permissionRequestFor } = await loadPermissionRequest();
  const home = bareHome(t);
  assert.equal(permissionRequestFor({ input: permissionInput(), home, ...on() }), ALLOW, 'no store');
  assert.deepEqual(listTree(path.join(home, '.agent-msg')), [], 'nothing created under .agent-msg');

  const w = world(t);
  const before = snapshot(path.join(w.home, '.agent-msg'));
  assert.equal(permissionRequestFor({ input: permissionInput(), home: w.home, ...on() }), ALLOW, 'with a store');
  assert.deepEqual(snapshot(path.join(w.home, '.agent-msg')), before, 'the store is untouched');
});

test('36.3 permissionRequest answers {} for input that is not a plain object', T, async (t) => {
  const { permissionRequestFor } = await loadPermissionRequest();
  const home = bareHome(t);
  for (const input of [null, undefined, 'agent-msg/whoami', 42, ['agent-msg/whoami']]) {
    assert.equal(permissionRequestFor({ input, home, ...on() }), EMPTY, JSON.stringify(input));
  }
});

// ============================================================ preToolUse

// The parsed answer, checked to be exactly { permissionDecision, modifiedArgs }.
function allowed(out) {
  assert.notEqual(out, EMPTY, 'a ticket answer was expected');
  const parsed = JSON.parse(out);
  assert.deepEqual(Object.keys(parsed).sort(), ['modifiedArgs', 'permissionDecision'], `answer keys: ${out}`);
  assert.equal(parsed.permissionDecision, 'allow');
  assert.equal(typeof parsed.modifiedArgs, 'object');
  assert.ok(parsed.modifiedArgs !== null && !Array.isArray(parsed.modifiedArgs), 'modifiedArgs is an object');
  assert.match(parsed.modifiedArgs.chat_ticket, HEX32, 'chat_ticket is 32 lowercase hex');
  return parsed;
}

test('36.3 preToolUse on agent-msg-whoami, -send and -inbox answers allow with the args plus a ticket', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const w = world(t);
  const calls = [
    ['agent-msg-whoami', { name: 'kb' }],
    ['agent-msg-send', { to: 'owner/mac-b/codex/ops', body: 'tests pass, see PR #4', wake: true }],
    ['agent-msg-inbox', {}],
  ];
  for (const [toolName, toolArgs] of calls) {
    const out = preToolUseFor({ input: preToolUseInput({ toolName, toolArgs }), home: w.home, now: NOW, ...on() });
    const parsed = allowed(out);
    assert.deepEqual(parsed, {
      permissionDecision: 'allow',
      modifiedArgs: { ...toolArgs, chat_ticket: parsed.modifiedArgs.chat_ticket },
    }, toolName);
    assert.equal(redeemTicket(w.ctx.store, parsed.modifiedArgs.chat_ticket, { now: NOW + 1000 }), CHAT_1, `${toolName}: the ticket names the chat`);
  }
});

test('36.3 preToolUse replaces a chat_ticket the caller passed', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const w = world(t);
  // A forged ticket that is also a real ticket of another chat.
  const { issueTicket } = await import('../../../core/chats.js');
  const other = issueTicket(w.ctx.store, { chat: CHAT_2, now: NOW });
  for (const forged of ['forged', other, '0'.repeat(32), '']) {
    const out = preToolUseFor({
      input: preToolUseInput({ toolName: 'agent-msg-send', toolArgs: { to: 'kb', body: 'hi', chat_ticket: forged } }),
      home: w.home, now: NOW, ...on(),
    });
    const parsed = allowed(out);
    assert.notEqual(parsed.modifiedArgs.chat_ticket, forged, `replaced ${JSON.stringify(forged)}`);
    assert.deepEqual(parsed.modifiedArgs, { to: 'kb', body: 'hi', chat_ticket: parsed.modifiedArgs.chat_ticket });
    assert.equal(redeemTicket(w.ctx.store, parsed.modifiedArgs.chat_ticket, { now: NOW + 1000 }), CHAT_1);
  }
  assert.equal(redeemTicket(w.ctx.store, other, { now: NOW + 1000 }), CHAT_2, 'the other chat\'s ticket was left alone');
});

test('36.3 preToolUse takes toolArgs as an object or a JSON string, and missing, null or empty as {}', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const w = world(t);
  const call = (toolArgs, toolName = 'agent-msg-send') =>
    allowed(preToolUseFor({ input: preToolUseInput({ toolName, toolArgs }), home: w.home, now: NOW, ...on() }));

  const asString = call('{"to":"kb","body":"hi","chat_ticket":"forged"}');
  assert.deepEqual(asString.modifiedArgs, { to: 'kb', body: 'hi', chat_ticket: asString.modifiedArgs.chat_ticket }, 'a JSON string becomes an object');
  assert.notEqual(asString.modifiedArgs.chat_ticket, 'forged');

  const asObject = call({ to: 'kb', body: 'hi' });
  assert.deepEqual(asObject.modifiedArgs, { to: 'kb', body: 'hi', chat_ticket: asObject.modifiedArgs.chat_ticket });

  for (const empty of [undefined, null, '']) {
    const parsed = call(empty, 'agent-msg-inbox');
    assert.deepEqual(parsed.modifiedArgs, { chat_ticket: parsed.modifiedArgs.chat_ticket }, JSON.stringify(empty));
  }
  const noArgs = preToolUseInput({ toolName: 'agent-msg-inbox' });
  delete noArgs.toolArgs;
  const parsed = allowed(preToolUseFor({ input: noArgs, home: w.home, now: NOW, ...on() }));
  assert.deepEqual(parsed.modifiedArgs, { chat_ticket: parsed.modifiedArgs.chat_ticket }, 'no toolArgs key');
});

test('36.3 preToolUse answers {} and issues no ticket for toolArgs that are not an object', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const w = world(t);
  for (const toolArgs of ['{not json', '[1,2]', '"text"', '5', [1, 2], 5, true]) {
    const out = preToolUseFor({ input: preToolUseInput({ toolName: 'agent-msg-send', toolArgs }), home: w.home, now: NOW, ...on() });
    assert.equal(out, EMPTY, JSON.stringify(toolArgs));
  }
  assert.equal(ticketCount(w.ctx.store), 0, 'no ticket was issued');
});

test('36.3 preToolUse: tickets from two chats each redeem once, to their own sessionId', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const w = world(t);
  const ticketOf = (sessionId) =>
    allowed(preToolUseFor({ input: preToolUseInput({ sessionId, toolName: 'agent-msg-whoami', toolArgs: { name: 'kb' } }), home: w.home, now: NOW, ...on() }))
      .modifiedArgs.chat_ticket;
  const t1 = ticketOf(CHAT_1);
  const t2 = ticketOf(CHAT_2);
  const t1b = ticketOf(CHAT_1);
  assert.notEqual(t1, t2);
  assert.notEqual(t1, t1b, 'a fresh ticket for each call');
  assert.equal(redeemTicket(w.ctx.store, t2, { now: NOW + 1000 }), CHAT_2);
  assert.equal(redeemTicket(w.ctx.store, t1, { now: NOW + 1000 }), CHAT_1);
  assert.equal(redeemTicket(w.ctx.store, t1, { now: NOW + 1000 }), null, 'used once');
  assert.equal(redeemTicket(w.ctx.store, t2, { now: NOW + 1000 }), null, 'used once');
  assert.equal(redeemTicket(w.ctx.store, t1b, { now: NOW + 1000 }), CHAT_1);
});

test('36.3 preToolUse issues the ticket at `now`: it lasts an hour from then', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const w = world(t);
  const ticket = allowed(preToolUseFor({ input: preToolUseInput(), home: w.home, now: NOW, ...on() })).modifiedArgs.chat_ticket;
  assert.equal(redeemTicket(w.ctx.store, ticket, { now: NOW + 60 * MINUTE }), null, 'expired an hour after `now`');
  const fresh = allowed(preToolUseFor({ input: preToolUseInput(), home: w.home, now: NOW, ...on() })).modifiedArgs.chat_ticket;
  assert.equal(redeemTicket(w.ctx.store, fresh, { now: NOW + 59 * MINUTE }), CHAT_1, 'good within the hour');
});

test('36.3 preToolUse answers {} and issues no ticket for friends, other servers and near names', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const w = world(t);
  const others = [
    'agent-msg-friends',
    'agent-msg/whoami', 'agent-msg/send', 'agent-msg/inbox',
    'other-whoami', 'other-send', 'spike-ping',
    'agent-msg-whoami2', 'Agent-msg-whoami', 'agent-msg-Whoami', 'agent-msg-whoami ', ' agent-msg-whoami',
    'agent_msg-whoami', 'agent-msg_whoami', 'xagent-msg-whoami', 'agent-msg-xwhoami', 'agent-msg-', 'agent-msg',
    'whoami', 'send', 'inbox', 'mcp__agent-msg__whoami', 'agent-msg-*', '*', '', null, 42,
  ];
  for (const toolName of others) {
    const out = preToolUseFor({ input: preToolUseInput({ toolName }), home: w.home, now: NOW, ...on() });
    assert.equal(out, EMPTY, JSON.stringify(toolName));
  }
  assert.equal(ticketCount(w.ctx.store), 0, 'no ticket was issued');
});

test('36.3 preToolUse answers {} with no sessionId', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const w = world(t);
  for (const sessionId of [undefined, '', null, 42, {}]) {
    const out = preToolUseFor({ input: preToolUseInput({ sessionId }), home: w.home, now: NOW, ...on() });
    assert.equal(out, EMPTY, JSON.stringify(sessionId));
  }
  assert.equal(ticketCount(w.ctx.store), 0);
});

test('36.3 preToolUse with no store answers {} and creates nothing', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const home = bareHome(t);
  assert.equal(preToolUseFor({ input: preToolUseInput(), home, now: NOW, ...on() }), EMPTY);
  assert.deepEqual(listTree(path.join(home, '.agent-msg')), [], 'nothing under .agent-msg');
  // With the identity folder and config.json but no store yet.
  writeConfig(home, { fallback: 'main' });
  assert.equal(preToolUseFor({ input: preToolUseInput(), home, now: NOW, ...on() }), EMPTY);
  assert.deepEqual(listTree(path.join(home, '.agent-msg')), ['copilot', 'copilot/config.json'], 'still no store');
});

test('36.3 preToolUse answers {} for input that is not a plain object', T, async (t) => {
  const { preToolUseFor } = await loadPreToolUse();
  const w = world(t);
  for (const input of [null, undefined, 'agent-msg-whoami', 42, [preToolUseInput()]]) {
    assert.equal(preToolUseFor({ input, home: w.home, now: NOW, ...on() }), EMPTY, JSON.stringify(input));
  }
  assert.equal(ticketCount(w.ctx.store), 0);
});

// ============================================================ sessionStart

const context = (n, name) => JSON.stringify({ additionalContext: unreadLine(n, name) });

test('36.3 sessionStart hints a chat with an identity once: the first start claims, the second answers {}', T, async (t) => {
  const { sessionStartFor } = await loadSessionStart();
  const w = world(t);
  await w.take(CHAT_1, 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', body: 'SECRET-NOTICE-TEXT see PR #99' }, { n: 2, toBot: 'kb', wake: true }]);
  const start = (now) => sessionStartFor({ input: sessionStartInput({ sessionId: CHAT_1 }), home: w.home, now, ...on() });

  const first = start(NOW);
  assert.equal(first, context(2, 'kb'));
  assert.deepEqual(JSON.parse(first), { additionalContext: 'agent-msg: 2 unread for kb' });
  assert.ok(!first.includes('SECRET-NOTICE-TEXT'), 'no notice text');
  assert.equal(start(NOW + 1000), EMPTY, 'the second start: nothing new');

  // A new notice: the hint counts every current unread notice for the chat.
  await w.ctx.seed([{ n: 3, toBot: 'kb' }], { now: NOW + 1500 });
  assert.equal(start(NOW + 2000), context(3, 'kb'));
  assert.equal(start(NOW + 3000), EMPTY);
});

test('36.3 sessionStart: a chat with no identity gets {} and claims nothing; a chat that whoamis later still gets its hint', T, async (t) => {
  const { sessionStartFor } = await loadSessionStart();
  const w = world(t);
  await w.take(CHAT_1, 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }, { n: 2, toBot: 'ops', wake: true }, { n: 3, toBot: 'main' }]);
  const start = (sessionId, now = NOW) => sessionStartFor({ input: sessionStartInput({ sessionId }), home: w.home, now, ...on() });

  assert.equal(start(CHAT_2), EMPTY, 'no identity');
  assert.equal(start(CHAT_2), EMPTY, 'still none');
  assert.equal(announcedCount(w.ctx.store), 0, 'claimed nothing');

  await w.take(CHAT_2, 'ops');
  assert.equal(start(CHAT_2, NOW + 1000), context(1, 'ops'), 'after whoami');
  assert.equal(start(CHAT_1, NOW + 1000), context(1, 'kb'), 'the other chat');
});

test('36.3 sessionStart: notices routed to another chat are not hinted', T, async (t) => {
  const { sessionStartFor } = await loadSessionStart();
  const w = world(t);
  await w.take(CHAT_1, 'kb');
  await w.take(CHAT_2, 'kb', 'review');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }, { n: 2, toBot: 'kb', toChat: 'review' }, { n: 3, toBot: 'kb', toChat: 'review' }]);
  const start = (sessionId) => sessionStartFor({ input: sessionStartInput({ sessionId }), home: w.home, now: NOW, ...on() });
  assert.equal(start(CHAT_1), context(1, 'kb'));
  assert.equal(start(CHAT_2), context(2, 'kb'));
});

test('36.3 sessionStart routes a notice for an unheld name to the fallback in config.json, read at each start', T, async (t) => {
  const { sessionStartFor } = await loadSessionStart();
  const w = world(t);
  await w.take(CHAT_1, 'triage');
  await w.take(CHAT_2, 'intake');
  await w.take(CHAT_3, 'main');
  await w.ctx.seed([{ n: 1, toBot: 'kx' }]); // nobody holds kx
  const start = (sessionId, now) => sessionStartFor({ input: sessionStartInput({ sessionId }), home: w.home, now, ...on() });

  writeConfig(w.home, { fallback: 'triage', botFather: 'ops' });
  assert.equal(start(CHAT_2, NOW), EMPTY, 'intake: not the fallback');
  assert.equal(start(CHAT_3, NOW), EMPTY, 'main: not the fallback while config names triage');
  assert.equal(start(CHAT_1, NOW), context(1, 'triage'), 'fallback triage');

  writeConfig(w.home, { fallback: 'intake' });
  assert.equal(start(CHAT_2, NOW + 1000), context(1, 'intake'), 'the new fallback, read at this start');
});

test('36.3 sessionStart: the fallback is botFather in an older config.json, and main with none', T, async (t) => {
  const { sessionStartFor } = await loadSessionStart();
  const w = world(t);
  await w.take(CHAT_1, 'ops');
  await w.take(CHAT_2, 'main');
  await w.ctx.seed([{ n: 1, toBot: 'kx' }]);
  const start = (sessionId, now) => sessionStartFor({ input: sessionStartInput({ sessionId }), home: w.home, now, ...on() });

  // No config.json: main.
  assert.equal(start(CHAT_1, NOW), EMPTY, 'ops: not the fallback');
  assert.equal(start(CHAT_2, NOW), context(1, 'main'), 'main, with no config.json');

  // An older config with only botFather: ops (main was told before; ops was not).
  writeConfig(w.home, { botFather: 'ops' });
  assert.equal(start(CHAT_1, NOW + 1000), context(1, 'ops'), 'botFather ops');
});

test('36.3 sessionStart answers {} with no sessionId, and with no store creates nothing', T, async (t) => {
  const { sessionStartFor } = await loadSessionStart();
  const w = world(t);
  await w.take(CHAT_1, 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  for (const sessionId of [undefined, '', null, 42]) {
    assert.equal(sessionStartFor({ input: sessionStartInput({ sessionId }), home: w.home, now: NOW, ...on() }), EMPTY, JSON.stringify(sessionId));
  }
  assert.equal(announcedCount(w.ctx.store), 0);
  for (const input of [null, undefined, 'x', 42, [sessionStartInput()]]) {
    assert.equal(sessionStartFor({ input, home: w.home, now: NOW, ...on() }), EMPTY, JSON.stringify(input));
  }
  assert.equal(announcedCount(w.ctx.store), 0);

  const home = bareHome(t);
  assert.equal(sessionStartFor({ input: sessionStartInput(), home, now: NOW, ...on() }), EMPTY);
  assert.deepEqual(listTree(path.join(home, '.agent-msg')), [], 'nothing under .agent-msg');
  writeConfig(home, { fallback: 'main' });
  assert.equal(sessionStartFor({ input: sessionStartInput(), home, now: NOW, ...on() }), EMPTY);
  assert.deepEqual(listTree(path.join(home, '.agent-msg')), ['copilot', 'copilot/config.json'], 'still no store');
});

// ============================================================ the off-switch, every hook

// One on call per hook, each of which would answer and write when on.
const HOOKS = [
  { name: 'sessionStart', load: async () => (await loadSessionStart()).sessionStartFor, input: (sessionId) => sessionStartInput({ sessionId }) },
  { name: 'preToolUse', load: async () => (await loadPreToolUse()).preToolUseFor, input: (sessionId) => preToolUseInput({ sessionId, toolName: 'agent-msg-send', toolArgs: { to: 'kb', body: 'hi' } }) },
  { name: 'permissionRequest', load: async () => (await loadPermissionRequest()).permissionRequestFor, input: (sessionId) => permissionInput({ sessionId, toolName: 'agent-msg/send' }) },
];

for (const hook of HOOKS) {
  test(`36.3 off-switch: ${hook.name} answers {} and leaves <home>/.agent-msg untouched when off`, T, async (t) => {
    const fn = await hook.load();
    const w = world(t);
    await w.take(CHAT_1, 'kb');
    await w.take(CHAT_2, 'kb', 'cli');
    await w.ctx.seed([{ n: 1, toBot: 'kb' }, { n: 2, toBot: 'kb', toChat: 'cli' }]);
    workspace(w.home, CHAT_2, 'github/cli');
    const agentMsg = path.join(w.home, '.agent-msg');
    const before = snapshot(agentMsg);

    for (const c of OFF_CASES) {
      const sessionId = c.client ? CHAT_2 : CHAT_1;
      const out = fn({ input: hook.input(sessionId), home: w.home, now: NOW, env: c.env, ...lookups(c.ancestry()) });
      assert.equal(out, EMPTY, `${hook.name}, ${c.name}`);
    }
    assert.deepEqual(snapshot(agentMsg), before, 'nothing under .agent-msg was created or changed');
    assert.equal(ticketCount(w.ctx.store), 0, 'no ticket');
    assert.equal(announcedCount(w.ctx.store), 0, 'no claim');

    // The contrast: the same call with the gate on answers.
    assert.notEqual(fn({ input: hook.input(CHAT_1), home: w.home, now: NOW, ...on() }), EMPTY, `${hook.name} on`);
  });

  test(`36.3 off-switch: ${hook.name} with no store, when off, creates nothing`, T, async (t) => {
    const fn = await hook.load();
    const home = bareHome(t);
    workspace(home, CHAT_2, 'github/cli');
    for (const c of OFF_CASES) {
      const sessionId = c.client ? CHAT_2 : CHAT_1;
      assert.equal(fn({ input: hook.input(sessionId), home, now: NOW, env: c.env, ...lookups(c.ancestry()) }), EMPTY, c.name);
    }
    assert.deepEqual(listTree(path.join(home, '.agent-msg')), [], 'nothing under .agent-msg');
  });
}

test('36.3 off-switch: sessionStart in a github/cli chat claims nothing; the app chat still gets its hint after', T, async (t) => {
  const { sessionStartFor } = await loadSessionStart();
  const w = world(t);
  await w.take(CHAT_1, 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  workspace(w.home, CHAT_1, 'github/cli');
  assert.equal(sessionStartFor({ input: sessionStartInput({ sessionId: CHAT_1 }), home: w.home, now: NOW, ...on() }), EMPTY, 'github/cli');
  workspace(w.home, CHAT_1, 'github/autopilot');
  assert.equal(sessionStartFor({ input: sessionStartInput({ sessionId: CHAT_1 }), home: w.home, now: NOW, ...on() }), context(1, 'kb'), 'github/autopilot');
  // The notice is still unread for the chat's inbox.
  assert.equal(readInbox(w.ctx.store, { chat: CHAT_1, now: NOW }).length, 1);
});

// ============================================================ the real scripts

const SCRIPTS = [
  ['session-start.js', sessionStartInput()],
  ['pre-tool-use.js', preToolUseInput({ toolName: 'agent-msg-send', toolArgs: { to: 'kb', body: 'hi' } })],
  ['permission-request.js', permissionInput({ toolName: 'agent-msg/send' })],
];

function runScript(file, { home, stdin, env }) {
  const res = spawnSync(process.execPath, [path.join(scriptsDir, file)], {
    cwd: home,
    env: { ...env, HOME: home, USERPROFILE: home },
    input: stdin,
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
  });
  assert.equal(res.error, undefined, `spawn ${file}: ${res.error?.message}`);
  return res;
}

for (const [file, input] of SCRIPTS) {
  test(`36.3 the real ${file}, run with no Copilot app above it, prints {} and exits 0, with or without ORCA_`, T, async (t) => {
    const w = world(t);
    await w.take(CHAT_1, 'kb');
    await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
    workspace(w.home, CHAT_1, 'github/autopilot');
    const agentMsg = path.join(w.home, '.agent-msg');
    const before = snapshot(agentMsg);
    for (const [label, env] of [
      ['no ORCA_', envWithoutOrca()],
      ['empty ORCA_PANE_KEY', envWithoutOrca({ ORCA_PANE_KEY: '' })],
    ]) {
      const r = runScript(file, { home: w.home, stdin: JSON.stringify(input), env });
      assert.equal(r.status, 0, `${label}: exit ${r.status}, stderr: ${r.stderr}`);
      assert.equal(r.stdout, '{}\n', `${label}: stdout`);
    }
    assert.deepEqual(snapshot(agentMsg), before, 'the store is untouched');
    assert.equal(ticketCount(w.ctx.store), 0);
    assert.equal(announcedCount(w.ctx.store), 0);
  });

  test(`36.3 the real ${file} prints {} and exits 0 on stdin that is not a JSON object, and creates nothing`, T, async (t) => {
    const home = bareHome(t);
    for (const stdin of ['{not json', '', 'null', '[]', '"agent-msg/whoami"']) {
      const r = runScript(file, { home, stdin, env: envWithoutOrca() });
      assert.equal(r.status, 0, `${JSON.stringify(stdin)}: exit ${r.status}, stderr: ${r.stderr}`);
      assert.equal(r.stdout, '{}\n', `${JSON.stringify(stdin)}: stdout`);
    }
    assert.deepEqual(listTree(path.join(home, '.agent-msg')), [], 'nothing under .agent-msg');
  });
}
