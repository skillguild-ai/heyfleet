// Tests for issue 31 (task 22.1, 22.2): Antigravity PreToolUse ticket hook
// (hooks/pre-tool-use.js, hooks.json PreToolUse) and end-to-end ticket
// redemption in the shared Antigravity tool server (scripts/server.js).
//
// Requirement: issue-31.md (22.1, 22.2, 22.3) & interface.md sections 3 & 4.
//   - Lazy call_mcp_tool (ServerName === 'heyfleet_heyfleet', ToolName in
//     whoami/send/inbox) -> {"decision":"auto_approve","overwrite":{"Arguments":{...callerArgs,"chat_ticket":"<32hex>"}}}
//   - Eager mcp_heyfleet_heyfleet_{whoami,send,inbox} -> {"decision":"auto_approve","overwrite":{"chat_ticket":"<32hex>"}}
//   - Caller chat_ticket is replaced.
//   - Nothing printed ('', NOT '{}') and nothing opened/created for: another
//     server, near names, friends (lazy & eager), non-MCP tools, missing
//     conversationId, missing store.db, and when plugin is off.
//   - End-to-end on the single shared tool server:
//     * two chats' tickets each redeem to their own chat;
//     * caller chat_ticket replaced by hook;
//     * no ticket, unknown ticket, or already-used ticket counts as no identity
//       (only explicit temporary send with from + reply_to works);
//     * _meta["antigravity.google/conversation_id"] is NOT used.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scratch } from '../../core/helpers/procs.js';
import { B, ADDRESS, certs, MINUTE, HEX32 } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { idText } from '../../../core/friends.js';
import {
  pluginDir, APP_LS, APP_TRANSCRIPT, CLI_TRANSCRIPT, IDE_TRANSCRIPT, FULL_SERVER, TOKENS,
  loadPreToolUse, loadServer, loadPreInvocation,
  antigravityStore, antigravityStoreFile, antigravityStoreFor, makeHome,
  lazyToolInput, eagerToolInput, preInvocationInput, hintEnvelope, unreadLine,
  listTree, envWithoutOrca, within, hookCommands,
} from './helpers.js';

const T = { timeout: 30_000 };
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

function parseLazyDecision(out) {
  assert.notEqual(out, '', 'expected PreToolUse auto_approve JSON');
  const parsed = JSON.parse(out);
  assert.deepEqual(Object.keys(parsed).sort(), ['decision', 'overwrite']);
  assert.equal(parsed.decision, 'auto_approve');
  assert.deepEqual(Object.keys(parsed.overwrite), ['Arguments']);
  const args = parsed.overwrite.Arguments;
  assert.equal(typeof args, 'object');
  assert.match(String(args.chat_ticket), HEX32, '32 lowercase hex chat_ticket');
  return args;
}

function parseEagerDecision(out) {
  assert.notEqual(out, '', 'expected PreToolUse auto_approve JSON');
  const parsed = JSON.parse(out);
  assert.deepEqual(Object.keys(parsed).sort(), ['decision', 'overwrite']);
  assert.equal(parsed.decision, 'auto_approve');
  assert.deepEqual(Object.keys(parsed.overwrite), ['chat_ticket']);
  assert.match(String(parsed.overwrite.chat_ticket), HEX32, '32 lowercase hex chat_ticket');
  return parsed.overwrite.chat_ticket;
}

function ticketCount(store) {
  return store.db.prepare('SELECT count(*) AS n FROM tickets').get().n;
}

// ============================================================ PreToolUse: ticketFor

test('22.2 ticketFor: lazy call_mcp_tool on heyfleet_heyfleet for whoami, send and inbox returns auto_approve with overwrite.Arguments', async (t) => {
  const { ticketFor } = await loadPreToolUse();
  const s = scratch(t, 'issue31-tkt-lazy-');
  const home = path.join(s.dir, 'home');
  antigravityStore(s, home);

  const cases = [
    ['whoami', { name: 'kb', chat: 'review' }],
    ['send', { to: 'owner/mac-a/claude-code/kb', body: 'done, see PR #4', wake: true }],
    ['inbox', {}],
    ['whoami', undefined],
    ['inbox', null],
    ['send', JSON.stringify({ to: 'owner/mac-a/claude-code/kb', body: 'stringified args' })],
  ];
  const tickets = new Set();
  for (const [toolName, args] of cases) {
    const out = ticketFor({
      input: lazyToolInput({ conversationId: 'conv-1', toolName, args }),
      env: {},
      home,
    });
    const updated = parseLazyDecision(out);
    const { chat_ticket, ...rest } = updated;
    const expectedRest =
      typeof args === 'string' ? JSON.parse(args) : args && typeof args === 'object' ? args : {};
    assert.deepEqual(rest, expectedRest, `${toolName}: caller arguments preserved`);
    tickets.add(chat_ticket);
  }
  assert.equal(tickets.size, cases.length, 'each call gets a fresh distinct ticket');
});

test('22.2 ticketFor: eager mcp_heyfleet_heyfleet_{whoami,send,inbox} returns auto_approve with overwrite.chat_ticket', async (t) => {
  const { ticketFor } = await loadPreToolUse();
  const s = scratch(t, 'issue31-tkt-eager-');
  const home = path.join(s.dir, 'home');
  antigravityStore(s, home);

  const tickets = new Set();
  for (const name of ['mcp_heyfleet_heyfleet_whoami', 'mcp_heyfleet_heyfleet_send', 'mcp_heyfleet_heyfleet_inbox']) {
    const out = ticketFor({
      input: eagerToolInput({ conversationId: 'conv-1', name, args: { name: 'kb' } }),
      env: {},
      home,
    });
    tickets.add(parseEagerDecision(out));
  }
  assert.equal(tickets.size, 3, 'each eager call gets a fresh distinct ticket');
});

test('22.2 ticketFor replaces any chat_ticket passed by the caller (lazy and eager)', async (t) => {
  const { ticketFor } = await loadPreToolUse();
  const s = scratch(t, 'issue31-tkt-replace-');
  const home = path.join(s.dir, 'home');
  antigravityStore(s, home);

  const forged = 'ab'.repeat(16);
  const lazyUpdated = parseLazyDecision(
    ticketFor({
      input: lazyToolInput({ conversationId: 'conv-2', toolName: 'whoami', args: { name: 'kb', chat_ticket: forged } }),
      env: {},
      home,
    }),
  );
  assert.notEqual(lazyUpdated.chat_ticket, forged, 'lazy caller chat_ticket replaced');
  assert.equal(lazyUpdated.name, 'kb');

  const eagerTicket = parseEagerDecision(
    ticketFor({
      input: eagerToolInput({ conversationId: 'conv-2', name: 'mcp_heyfleet_heyfleet_whoami', args: { name: 'kb', chat_ticket: forged } }),
      env: {},
      home,
    }),
  );
  assert.notEqual(eagerTicket, forged, 'eager caller chat_ticket replaced');
});

test('22.2 ticketFor prints nothing ("", NOT "{}") and touches nothing for other servers, near names, friends, non-MCP tools, missing id/store, and off', async (t) => {
  const { ticketFor } = await loadPreToolUse();
  const s = scratch(t, 'issue31-tkt-ignore-');
  const home = path.join(s.dir, 'home');
  const ctx = antigravityStore(s, home);

  const ignored = [
    ['another server (lazy)', lazyToolInput({ serverName: 'other_srv', toolName: 'send' }), {}],
    ['near server name suffix (lazy)', lazyToolInput({ serverName: 'heyfleet_heyfleet_extra', toolName: 'whoami' }), {}],
    ['near server name prefix (lazy)', lazyToolInput({ serverName: 'x_heyfleet_heyfleet', toolName: 'whoami' }), {}],
    ['near server name heyfleet_extra (lazy)', lazyToolInput({ serverName: 'heyfleet_extra', toolName: 'inbox' }), {}],
    ['stale server name heyfleet_msg (lazy)', lazyToolInput({ serverName: 'heyfleet_msg', toolName: 'whoami' }), {}],
    ['stale eager name mcp_heyfleet_msg_whoami', eagerToolInput({ name: 'mcp_heyfleet_msg_whoami' }), {}],
    ['stale eager name mcp_heyfleet_msg_send', eagerToolInput({ name: 'mcp_heyfleet_msg_send' }), {}],
    ['stale eager name mcp_heyfleet_msg_inbox', eagerToolInput({ name: 'mcp_heyfleet_msg_inbox' }), {}],
    ['near eager name mcp_heyfleet_extra_inbox', eagerToolInput({ name: 'mcp_heyfleet_extra_inbox' }), {}],
    ['near eager name mcp_heyfleet_heyfleet_whoami_extra', eagerToolInput({ name: 'mcp_heyfleet_heyfleet_whoami_extra' }), {}],
    ['near eager name missing mcp_ prefix', eagerToolInput({ name: 'heyfleet_heyfleet_send' }), {}],
    ['friends (lazy)', lazyToolInput({ serverName: FULL_SERVER, toolName: 'friends', args: { action: 'list' } }), {}],
    ['friends (eager)', eagerToolInput({ name: 'mcp_heyfleet_heyfleet_friends', args: { action: 'list' } }), {}],
    ['unknown tool on own server (lazy)', lazyToolInput({ serverName: FULL_SERVER, toolName: 'ping' }), {}],
    ['non-MCP tool run_command', eagerToolInput({ name: 'run_command', args: { CommandLine: 'ls' } }), {}],
    ['non-MCP tool read_file', eagerToolInput({ name: 'read_file', args: { Path: '/tmp/a' } }), {}],
    ['empty conversationId', lazyToolInput({ conversationId: '' }), {}],
    ['missing conversationId', lazyToolInput({ conversationId: undefined }), {}],
    ['off: ORCA_PANE_KEY', lazyToolInput(), { ORCA_PANE_KEY: 'pane-1' }],
    ['off: ORCA_AGENT_PANE', lazyToolInput(), { ORCA_AGENT_PANE: '1' }],
    ['off: ORCA_AGENT_SESSION_ID', lazyToolInput(), { ORCA_AGENT_SESSION_ID: 'sess-1' }],
    ['off: ORCA_APP_VERSION', lazyToolInput(), { ORCA_APP_VERSION: '1.4' }],
    ['off: antigravity-cli', lazyToolInput({ transcriptPath: CLI_TRANSCRIPT }), {}],
    ['off: antigravity-ide', lazyToolInput({ transcriptPath: IDE_TRANSCRIPT }), {}],
    ['off: eager under Orca', eagerToolInput(), { ORCA_PANE_KEY: 'pane-1' }],
  ];
  for (const [label, input, env] of ignored) {
    assert.equal(ticketFor({ input, env, home }), '', `${label}: must return empty string`);
  }
  assert.equal(ticketCount(ctx.store), 0, 'no tickets written for any ignored/off call');

  // Positive contrast: valid desktop app call issues one ticket.
  parseLazyDecision(ticketFor({ input: lazyToolInput({ conversationId: 'conv-1', toolName: 'inbox', args: {} }), env: {}, home }));
  assert.equal(ticketCount(ctx.store), 1);

  // Missing store: returns '' and creates nothing (even with config.json present).
  const bareHome = path.join(s.dir, 'bare-home');
  fs.mkdirSync(bareHome);
  assert.equal(ticketFor({ input: lazyToolInput(), env: {}, home: bareHome }), '');
  assert.deepEqual(listTree(bareHome), []);
  const dir = path.dirname(antigravityStoreFile(bareHome));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}\n');
  assert.equal(ticketFor({ input: lazyToolInput(), env: {}, home: bareHome }), '');
  assert.deepEqual(listTree(bareHome), ['.heyfleet', '.heyfleet/antigravity', '.heyfleet/antigravity/config.json']);
});

// ============================================================ Real PreToolUse CLI command

function runPreToolHook({ home, stdin, env = {} }) {
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
  const cmds = hookCommands(hooks['heyfleet-ticket']?.PreToolUse);
  assert.equal(cmds.length, 1, 'one PreToolUse command');
  const res = spawnSync('/bin/sh', ['-c', cmds[0].command], {
    cwd: pluginDir,
    env: envWithoutOrca({
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      ...env,
    }),
    input: stdin,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(res.error, undefined, `spawn: ${res.error?.message}`);
  return res;
}

test('22.2 real PreToolUse command prints auto_approve for lazy/eager heyfleet tools and empty stdout (exit 0) for everything else', posixOnly, (t) => {
  const s = scratch(t, 'issue31-tkt-cmd-');
  const home = path.join(s.dir, 'home');
  antigravityStore(s, home);

  const lazy = runPreToolHook({
    home,
    stdin: JSON.stringify(lazyToolInput({ conversationId: 'conv-1', toolName: 'whoami', args: { name: 'kb' } })),
  });
  assert.equal(lazy.status, 0, lazy.stderr);
  assert.equal(parseLazyDecision(lazy.stdout.trim()).name, 'kb');

  const eager = runPreToolHook({
    home,
    stdin: JSON.stringify(eagerToolInput({ conversationId: 'conv-1', name: 'mcp_heyfleet_heyfleet_inbox', args: {} })),
  });
  assert.equal(eager.status, 0, eager.stderr);
  parseEagerDecision(eager.stdout.trim());

  for (const [label, stdin, env] of [
    ['friends lazy', JSON.stringify(lazyToolInput({ toolName: 'friends', args: { action: 'list' } })), {}],
    ['friends eager', JSON.stringify(eagerToolInput({ name: 'mcp_heyfleet_heyfleet_friends' })), {}],
    ['stale server lazy', JSON.stringify(lazyToolInput({ serverName: 'heyfleet_msg', toolName: 'whoami' })), {}],
    ['stale eager', JSON.stringify(eagerToolInput({ name: 'mcp_heyfleet_msg_whoami' })), {}],
    ['other server', JSON.stringify(lazyToolInput({ serverName: 'other_srv', toolName: 'whoami' })), {}],
    ['near name', JSON.stringify(eagerToolInput({ name: 'mcp_heyfleet_extra_inbox' })), {}],
    ['Orca', JSON.stringify(lazyToolInput()), { ORCA_PANE_KEY: 'pane-1' }],
    ['antigravity-cli', JSON.stringify(lazyToolInput({ transcriptPath: CLI_TRANSCRIPT })), {}],
    ['bad json', '{not json', {}],
    ['empty stdin', '', {}],
  ]) {
    const r = runPreToolHook({ home, stdin, env });
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.equal(r.stdout, '', `${label}: stdout must be empty (not '{}')`);
  }

  const bareHome = path.join(s.dir, 'bare-home');
  fs.mkdirSync(bareHome);
  const noStore = runPreToolHook({ home: bareHome, stdin: JSON.stringify(lazyToolInput()) });
  assert.equal(noStore.status, 0, noStore.stderr);
  assert.equal(noStore.stdout, '');
  assert.deepEqual(listTree(bareHome), []);
});

// ============================================================ End-to-end through startAntigravityToolServer

async function serverWorld(t) {
  const s = scratch(t, 'issue31-tkt-srv-');
  const agy = makeHome(s, 'home', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  google.addSubscription(`inbox-${idText(B.id)}`);
  const base = Date.now() - MINUTE;
  const ctx = antigravityStoreFor(s, agy, { base });
  const { ticketFor } = await loadPreToolUse();
  const { preInvocationFor } = await loadPreInvocation();
  const { startAntigravityToolServer } = await loadServer();

  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const pubsub = google.client('tool-server');
  const server = await startAntigravityToolServer({
    home: agy.home,
    env: {},
    parentExecutable: APP_LS,
    input,
    output,
    pubsub,
    tokens: TOKENS,
    certs,
    submitTimeoutMs: 5000,
    pollMs: 20,
    takeoverMs: 300,
    renewMs: 50,
    leaseRetryMs: 20,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'antigravity tool server to close');
  });
  assert.equal(server.on, true);
  await client.initialize();

  const textOf = (res) => res.content.map((c) => c.text).join('');
  // Simulates Antigravity's PreToolUse hook + lazy MCP call for conversationId.
  const call = async (conversationId, toolName, args = {}) => {
    const out = ticketFor({ input: lazyToolInput({ conversationId, toolName, args }), env: {}, home: agy.home });
    const rewritten = parseLazyDecision(out);
    return client.call(toolName, rewritten);
  };
  const callText = async (conversationId, toolName, args = {}) => textOf(await call(conversationId, toolName, args));
  const hint = (conversationId) =>
    preInvocationFor({ input: preInvocationInput({ conversationId, invocationNum: 0 }), env: {}, home: agy.home });
  const stateOf = (id) => ctx.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;
  const chatLogLines = () => {
    const file = path.join(agy.dir, 'chats.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '') : [];
  };
  return { s, agy, ctx, google, pubsub, client, server, ticketFor, call, callText, textOf, hint, stateOf, chatLogLines };
}

test('22.2 two chats\' tickets each redeem to their own chat on the single shared tool server (whoami, inbox, send, set-once, move log)', T, async (t) => {
  const w = await serverWorld(t);
  const [mHome, mReview] = await w.ctx.seed([
    { n: 1, toBot: 'kb', body: 'BODY-for-kb-home' },
    { n: 2, toBot: 'kb', toChat: 'review', body: 'BODY-for-kb-review' },
  ], { now: w.ctx.base + 1000 });

  // Interleaved calls from conv-a and conv-b on the one shared tool server.
  const aWho = await w.callText('conv-a', 'whoami', { name: 'kb' });
  const bWho = await w.callText('conv-b', 'whoami', { name: 'kb', chat: 'review' });
  assert.ok(aWho.includes(`${w.agy.address}/kb/home`), aWho);
  assert.ok(bWho.includes(`${w.agy.address}/kb/review`), bWho);

  // Set-once: conv-b cannot switch to another name.
  const refused = await w.call('conv-b', 'whoami', { name: 'ops' });
  assert.equal(refused.isError, true, w.textOf(refused));
  assert.ok((await w.callText('conv-b', 'whoami', {})).includes(`${w.agy.address}/kb/review`));

  // Each chat's inbox reads ONLY its own notice.
  const aInbox = await w.callText('conv-a', 'inbox', {});
  assert.ok(aInbox.includes('BODY-for-kb-home') && !aInbox.includes('BODY-for-kb-review'), aInbox);
  assert.equal(w.stateOf(mHome.id), 'read');
  assert.equal(w.stateOf(mReview.id), 'unread');

  const bInbox = await w.callText('conv-b', 'inbox', {});
  assert.ok(bInbox.includes('BODY-for-kb-review') && !bInbox.includes('BODY-for-kb-home'), bInbox);
  assert.equal(w.stateOf(mReview.id), 'read');

  // Release seed lease so tool server can publish sends for each chat.
  w.ctx.lease.release();
  const peerPrefix = ADDRESS.get(B);
  const aSend = await w.call('conv-a', 'send', { to: `${peerPrefix}/peer`, body: 'from conv-a' });
  const bSend = await w.call('conv-b', 'send', { to: `${peerPrefix}/peer`, body: 'from conv-b' });
  assert.equal(aSend.isError, false, w.textOf(aSend));
  assert.equal(bSend.isError, false, w.textOf(bSend));

  const outboxPayloads = w.ctx.store.db
    .prepare("SELECT payload FROM outbox WHERE kind = 'notice' ORDER BY seq")
    .all()
    .map((r) => JSON.parse(r.payload));
  assert.equal(outboxPayloads.length, 2);
  assert.equal(outboxPayloads[0].fromBot, 'kb');
  assert.equal(outboxPayloads[0].replyTo, `${w.agy.address}/kb/home`);
  assert.equal(outboxPayloads[1].fromBot, 'kb');
  assert.equal(outboxPayloads[1].replyTo, `${w.agy.address}/kb/review`);

  // Moving kb/home from conv-a to conv-c logs one line in chats.log.
  assert.deepEqual(w.chatLogLines(), []);
  await w.callText('conv-c', 'whoami', { name: 'kb' });
  const lines = w.chatLogLines();
  assert.equal(lines.length, 1, JSON.stringify(lines));
  for (const part of ['kb', 'conv-a', 'conv-c']) assert.ok(lines[0].includes(part), `${part}: ${lines[0]}`);
});

test('22.2 caller chat_ticket replaced by hook: conv-b passing conv-a\'s unused ticket acts as conv-b', T, async (t) => {
  const w = await serverWorld(t);
  await w.ctx.seed([{ n: 1, toBot: 'kb' }], { now: w.ctx.base + 1000 });

  const convATicket = parseLazyDecision(
    w.ticketFor({ input: lazyToolInput({ conversationId: 'conv-a', toolName: 'whoami', args: {} }), env: {}, home: w.agy.home }),
  ).chat_ticket;

  // conv-b passes conv-a's unused ticket in its arguments; hook replaces it with conv-b's ticket.
  await w.call('conv-b', 'whoami', { name: 'kb', chat_ticket: convATicket });
  assert.deepEqual(JSON.parse(w.hint('conv-b')), hintEnvelope(unreadLine(1, 'kb')), 'conv-b holds kb/home');
  assert.equal(w.hint('conv-a'), '{}', 'conv-a holds no identity');
});

test('22.2 no ticket, unknown ticket, or already-used ticket counts as no identity; only explicit temporary send works', T, async (t) => {
  const w = await serverWorld(t);
  await w.callText('conv-owner', 'whoami', { name: 'kb' });
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kb', body: 'OWNER-ONLY-NOTICE' }], { now: w.ctx.base + 1000 });
  w.ctx.lease.release();

  // Issue and consume one ticket so we have a real already-used ticket.
  const used = parseLazyDecision(
    w.ticketFor({ input: lazyToolInput({ conversationId: 'conv-used', toolName: 'whoami', args: {} }), env: {}, home: w.agy.home }),
  ).chat_ticket;
  assert.match(w.textOf(await w.client.call('whoami', { chat_ticket: used })), /no identity/i);

  const peerPrefix = ADDRESS.get(B);
  const badTickets = [
    ['no ticket', {}],
    ['unknown hex ticket', { chat_ticket: 'ef'.repeat(16) }],
    ['non-hex forged id', { chat_ticket: 'conv-owner' }],
    ['already-used ticket', { chat_ticket: used }],
  ];

  for (const [label, extra] of badTickets) {
    // whoami sets nothing and reports no identity
    const who = w.textOf(await w.client.call('whoami', { name: 'qa', ...extra }));
    assert.match(who, /no identity/i, `${label} whoami: ${who}`);

    // inbox refused without marking any notice read
    const read = w.textOf(await w.client.call('inbox', { ...extra }));
    assert.match(read, /no identity/i, `${label} inbox: ${read}`);
    assert.ok(!read.includes('OWNER-ONLY-NOTICE'), `${label}: did not leak notice`);
    assert.equal(w.stateOf(made.id), 'unread', `${label}: notice still unread`);

    // send without reply_to is refused
    const badSend = await w.client.call('send', { from: 'tmp', to: `${peerPrefix}/peer`, body: 'no reply', ...extra });
    assert.equal(badSend.isError, true, `${label} send without reply_to must error`);
    assert.equal(
      w.textOf(badSend),
      "not sent: this chat has no name; give reply_to, or set this chat's name with whoami",
      label,
    );

    // Explicit temporary send WITH from and reply_to succeeds
    const tempSend = await w.client.call('send', {
      from: 'tmp',
      to: `${peerPrefix}/peer`,
      body: `temp ok (${label})`,
      reply_to: `${w.agy.address}/kb/home`,
      ...extra,
    });
    assert.equal(tempSend.isError, false, `${label} explicit temp send: ${w.textOf(tempSend)}`);
    assert.ok(w.textOf(tempSend).startsWith('published; '), w.textOf(tempSend));
  }

  // Contrast: conv-owner with a valid ticket reads its notice.
  assert.ok((await w.callText('conv-owner', 'inbox', {})).includes('OWNER-ONLY-NOTICE'));
  assert.equal(w.stateOf(made.id), 'read');
});

test('22.1/22.2 _meta["antigravity.google/conversation_id"] is NEVER used as chat identity without a ticket', T, async (t) => {
  const w = await serverWorld(t);
  await w.callText('conv-a', 'whoami', { name: 'kb' });
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kb', body: 'META-MUST-NOT-READ' }], { now: w.ctx.base + 1000 });

  const meta = {
    'antigravity.google/conversation_id': 'conv-a',
    'antigravity.google/root_conversation_id': 'conv-a',
  };

  // Raw JSON-RPC tools/call carrying _meta with conv-a, but NO chat_ticket.
  const whoReply = await w.client.request('tools/call', {
    name: 'whoami',
    arguments: { name: 'qa' },
    _meta: { ...meta, 'antigravity.google/conversation_id': 'conv-new' },
  });
  assert.equal(whoReply.error, undefined);
  assert.match(w.textOf(whoReply.result), /no identity/i, 'whoami ignores _meta');

  const inboxReply = await w.client.request('tools/call', {
    name: 'inbox',
    arguments: {},
    _meta: meta,
  });
  assert.equal(inboxReply.error, undefined);
  const inboxText = w.textOf(inboxReply.result);
  assert.match(inboxText, /no identity/i, `inbox ignores _meta: ${inboxText}`);
  assert.ok(!inboxText.includes('META-MUST-NOT-READ'));
  assert.equal(w.stateOf(made.id), 'unread', 'notice stays unread');

  const sendReply = await w.client.request('tools/call', {
    name: 'send',
    arguments: { to: `${ADDRESS.get(B)}/peer`, body: 'via meta only' },
    _meta: meta,
  });
  assert.equal(sendReply.error, undefined);
  assert.equal(sendReply.result.isError, true, 'send without reply_to ignores _meta');
  assert.match(w.textOf(sendReply.result), /no name/i);

  // Positive contrast: conv-a with a real ticket reads its inbox.
  assert.ok((await w.callText('conv-a', 'inbox', {})).includes('META-MUST-NOT-READ'));
  assert.equal(w.stateOf(made.id), 'read');
});
