// Tests of the Antigravity PreToolUse ticket hook
// (hooks/pre-tool-use.js, hooks.json PreToolUse) and end-to-end ticket
// redemption in the shared Antigravity tool server (scripts/server.js).
//
// Requirement:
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
//
// Time (2027-01-01): each test holds Date, setTimeout, setInterval and
// performance.now on one clock (fixtures/held-clock.js) before any store, lease
// or tool server starts, and the real hook child runs with no deadline of its
// own. The per-test timeout is only a safety limit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { scratch } from '../../core/helpers/procs.js';
import { B, ADDRESS, certs, MINUTE, NOW, HEX32 } from '../../core/helpers/messages.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch } from '../../core/fixtures/held-watch.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { idText } from '../../../core/friends.js';
import {
  pluginDir, APP_LS, APP_TRANSCRIPT, CLI_TRANSCRIPT, IDE_TRANSCRIPT, FULL_SERVER, TOKENS,
  loadPreToolUse, loadServer, loadPreInvocation,
  antigravityStore, antigravityStoreFile, antigravityStoreFor, makeHome,
  lazyToolInput, eagerToolInput, preInvocationInput, hintEnvelope, unreadLine,
  listTree, envWithoutOrca, hookCommands,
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

test('ticketFor: lazy call_mcp_tool on heyfleet_heyfleet for whoami, send and inbox returns auto_approve with overwrite.Arguments', async (t) => {
  const { ticketFor } = await loadPreToolUse();
  const s = scratch(t, 'issue31-tkt-lazy-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  antigravityStore(s, home);

  const cases = [
    ['whoami', { name: 'kq', chat: 'review' }],
    ['send', { to: 'owner/mac-a/claude-code/kq', body: 'done, see PR #4', wake: true }],
    ['inbox', {}],
    ['whoami', undefined],
    ['inbox', null],
    ['send', JSON.stringify({ to: 'owner/mac-a/claude-code/kq', body: 'stringified args' })],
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

test('ticketFor: eager mcp_heyfleet_heyfleet_{whoami,send,inbox} returns auto_approve with overwrite.chat_ticket', async (t) => {
  const { ticketFor } = await loadPreToolUse();
  const s = scratch(t, 'issue31-tkt-eager-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  antigravityStore(s, home);

  const tickets = new Set();
  for (const name of ['mcp_heyfleet_heyfleet_whoami', 'mcp_heyfleet_heyfleet_send', 'mcp_heyfleet_heyfleet_inbox']) {
    const out = ticketFor({
      input: eagerToolInput({ conversationId: 'conv-1', name, args: { name: 'kq' } }),
      env: {},
      home,
    });
    tickets.add(parseEagerDecision(out));
  }
  assert.equal(tickets.size, 3, 'each eager call gets a fresh distinct ticket');
});

test('ticketFor replaces any chat_ticket passed by the caller (lazy and eager)', async (t) => {
  const { ticketFor } = await loadPreToolUse();
  const s = scratch(t, 'issue31-tkt-replace-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  antigravityStore(s, home);

  const forged = 'ab'.repeat(16);
  const lazyUpdated = parseLazyDecision(
    ticketFor({
      input: lazyToolInput({ conversationId: 'conv-2', toolName: 'whoami', args: { name: 'kq', chat_ticket: forged } }),
      env: {},
      home,
    }),
  );
  assert.notEqual(lazyUpdated.chat_ticket, forged, 'lazy caller chat_ticket replaced');
  assert.equal(lazyUpdated.name, 'kq');

  const eagerTicket = parseEagerDecision(
    ticketFor({
      input: eagerToolInput({ conversationId: 'conv-2', name: 'mcp_heyfleet_heyfleet_whoami', args: { name: 'kq', chat_ticket: forged } }),
      env: {},
      home,
    }),
  );
  assert.notEqual(eagerTicket, forged, 'eager caller chat_ticket replaced');
});

test('ticketFor prints nothing ("", NOT "{}") and touches nothing for other servers, near names, friends, non-MCP tools, missing id/store, and off', async (t) => {
  const { ticketFor } = await loadPreToolUse();
  const s = scratch(t, 'issue31-tkt-ignore-');
  heldClock(t, NOW);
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
    ['off: ORCA_STRUCTURED_SESSION', lazyToolInput(), { ORCA_STRUCTURED_SESSION: '1' }],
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

// Resolves when child has ended and its output is read.
function ending(child) {
  let stdout = '';
  let stderr = '';
  let error;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.once('error', (e) => { error = e; });
  return new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ error, status: code, code, signal, stdout, stderr }));
  });
}

// Kills a child that still runs, and waits until it is gone.
async function stopChild(child, done) {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await done;
}

// Runs the PreToolUse command of hooks.json through /bin/sh, with no deadline
// of its own: a hook that hangs is stopped by the test's safety limit.
async function runPreToolHook(t, { home, stdin, env = {} }) {
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
  const cmds = hookCommands(hooks['heyfleet-ticket']?.PreToolUse);
  assert.equal(cmds.length, 1, 'one PreToolUse command');
  const child = spawn('/bin/sh', ['-c', cmds[0].command], {
    cwd: pluginDir,
    env: envWithoutOrca({
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      ...env,
    }),
  });
  const done = ending(child);
  t.after(() => stopChild(child, done));
  child.stdin.on('error', () => {}); // a hook that ends without reading its input closes the pipe
  child.stdin.end(stdin);
  const res = await done;
  assert.equal(res.error, undefined, `spawn: ${res.error?.message}`);
  return res;
}

test('real PreToolUse command prints auto_approve for lazy/eager heyfleet tools and empty stdout (exit 0) for everything else', posixOnly, async (t) => {
  const s = scratch(t, 'issue31-tkt-cmd-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  antigravityStore(s, home);

  const lazy = await runPreToolHook(t, {
    home,
    stdin: JSON.stringify(lazyToolInput({ conversationId: 'conv-1', toolName: 'whoami', args: { name: 'kq' } })),
  });
  assert.equal(lazy.status, 0, lazy.stderr);
  assert.equal(parseLazyDecision(lazy.stdout.trim()).name, 'kq');

  const eager = await runPreToolHook(t, {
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
    const r = await runPreToolHook(t, { home, stdin, env });
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.equal(r.stdout, '', `${label}: stdout must be empty (not '{}')`);
  }

  const bareHome = path.join(s.dir, 'bare-home');
  fs.mkdirSync(bareHome);
  const noStore = await runPreToolHook(t, { home: bareHome, stdin: JSON.stringify(lazyToolInput()) });
  assert.equal(noStore.status, 0, noStore.stderr);
  assert.equal(noStore.stdout, '');
  assert.deepEqual(listTree(bareHome), []);
});

// ============================================================ End-to-end through startAntigravityToolServer

const CLOSE_LIMIT_MS = 200;

// Tracks open DatabaseSync connections under `dir` so a failed teardown can
// close leaked scratch handles before folder removal (2027-01-01). Never
// called on a clean teardown, keeping omitted product closes visible.
function trackScratchDbs(s, dir) {
  const root = path.resolve(dir) + path.sep;
  const D = DatabaseSync.prototype;
  const origExec = D.exec;
  const origPrepare = D.prepare;
  const dbs = new Set();
  const note = (db) => {
    if (!db || !db.isOpen) return;
    let loc;
    try {
      loc = db.location();
    } catch {
      return;
    }
    if (typeof loc === 'string' && loc !== '' && path.resolve(loc).startsWith(root)) dbs.add(db);
  };
  D.exec = function exec(...args) {
    note(this);
    return origExec.apply(this, args);
  };
  D.prepare = function prepare(...args) {
    note(this);
    return origPrepare.apply(this, args);
  };
  s.onCleanup(() => {
    D.exec = origExec;
    D.prepare = origPrepare;
  });
  return () => {
    for (const db of dbs) {
      if (!db.isOpen) continue;
      try {
        if (db.isTransaction) origExec.call(db, 'ROLLBACK');
      } catch {
        // best-effort rollback before closing
      }
      try {
        db.close();
      } catch {
        // best-effort close
      }
    }
  };
}

function formatRejection(reason) {
  if (reason instanceof Error) return reason.stack || reason.message;
  try {
    return typeof reason === 'string' ? JSON.stringify(reason) : String(reason);
  } catch {
    return Object.prototype.toString.call(reason);
  }
}

// Awaits shutdown settlement on the held clock and fails by assertion on any
// rejection (including falsy reasons) while preserving the rejection details
// (2027-01-01).
async function assertShutdownFulfilled(clock, promise, what, limitMs) {
  let settled = false;
  let rejected = false;
  let reason;
  let value;
  Promise.resolve(promise).then(
    (v) => {
      value = v;
      settled = true;
    },
    (r) => {
      rejected = true;
      reason = r;
      settled = true;
    },
  );
  await clock.runDue();
  await clock.until(() => settled, what, limitMs);
  if (rejected) {
    assert.fail(`${what}: rejected unexpectedly (${formatRejection(reason)})`);
  }
  return value;
}

async function serverWorld(t) {
  const s = scratch(t, 'issue31-tkt-srv-');
  const clock = heldClock(t, NOW);
  const forceCloseScratchDbs = trackScratchDbs(s, s.dir);
  const agy = makeHome(s, 'home', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  google.addSubscription(`inbox-${idText(B.id)}`);
  const base = NOW - MINUTE;
  const ctx = antigravityStoreFor(s, agy, { base });
  const { ticketFor } = await loadPreToolUse();
  const { preInvocationFor } = await loadPreInvocation();
  const { startAntigravityToolServer } = await loadServer();

  const { input, output } = mcpStreams();
  const rawClient = mcpClient(input, output, { timeoutMs: null });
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
  s.onCleanup(async () => {
    try {
      const callsBefore = pubsub.calls.length;
      rawClient.end();
      await assertShutdownFulfilled(clock, server.closed, 'antigravity tool server to close', CLOSE_LIMIT_MS);
      await watch(clock, 50, () => {
        assert.equal(pubsub.calls.length, callsBefore, 'no Google calls after tool server closes');
      });
    } catch (error) {
      forceCloseScratchDbs();
      throw error;
    }
  });
  assert.equal(server.on, true);
  await clock.finish(rawClient.initialize(), 'antigravity tool server initialize', CLOSE_LIMIT_MS);

  const client = {
    ...rawClient,
    call: (name, args) => clock.finish(rawClient.call(name, args), `tools/call ${name}`, 5000),
    request: (method, params, opts) => clock.finish(rawClient.request(method, params, opts), `request ${method}`, 5000),
  };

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
  return { s, clock, agy, ctx, google, pubsub, client, server, ticketFor, call, callText, textOf, hint, stateOf, chatLogLines };
}

test('two chats\' tickets each redeem to their own chat on the single shared tool server (whoami, inbox, send, set-once, move log)', T, async (t) => {
  const w = await serverWorld(t);
  const [mHome, mReview] = await w.ctx.seed([
    { n: 1, toBot: 'kq', body: 'BODY-for-kq-home' },
    { n: 2, toBot: 'kq', toChat: 'review', body: 'BODY-for-kq-review' },
  ], { now: w.ctx.base + 1000 });

  // Interleaved calls from conv-a and conv-b on the one shared tool server.
  const aWho = await w.callText('conv-a', 'whoami', { name: 'kq' });
  const bWho = await w.callText('conv-b', 'whoami', { name: 'kq', chat: 'review' });
  assert.ok(aWho.includes(`${w.agy.address}/kq/home`), aWho);
  assert.ok(bWho.includes(`${w.agy.address}/kq/review`), bWho);

  // Set-once: conv-b cannot switch to another name.
  const refused = await w.call('conv-b', 'whoami', { name: 'ops' });
  assert.equal(refused.isError, true, w.textOf(refused));
  assert.ok((await w.callText('conv-b', 'whoami', {})).includes(`${w.agy.address}/kq/review`));

  // Each chat's inbox reads ONLY its own notice.
  const aInbox = await w.callText('conv-a', 'inbox', {});
  assert.ok(aInbox.includes('BODY-for-kq-home') && !aInbox.includes('BODY-for-kq-review'), aInbox);
  assert.equal(w.stateOf(mHome.id), 'read');
  assert.equal(w.stateOf(mReview.id), 'unread');

  const bInbox = await w.callText('conv-b', 'inbox', {});
  assert.ok(bInbox.includes('BODY-for-kq-review') && !bInbox.includes('BODY-for-kq-home'), bInbox);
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
  assert.equal(outboxPayloads[0].fromBot, 'kq');
  assert.equal(outboxPayloads[0].replyTo, `${w.agy.address}/kq/home`);
  assert.equal(outboxPayloads[1].fromBot, 'kq');
  assert.equal(outboxPayloads[1].replyTo, `${w.agy.address}/kq/review`);

  // Moving kq/home from conv-a to conv-c logs one line in chats.log.
  assert.deepEqual(w.chatLogLines(), []);
  await w.callText('conv-c', 'whoami', { name: 'kq' });
  const lines = w.chatLogLines();
  assert.equal(lines.length, 1, JSON.stringify(lines));
  for (const part of ['kq', 'conv-a', 'conv-c']) assert.ok(lines[0].includes(part), `${part}: ${lines[0]}`);
});

test('caller chat_ticket replaced by hook: conv-b passing conv-a\'s unused ticket acts as conv-b', T, async (t) => {
  const w = await serverWorld(t);
  await w.ctx.seed([{ n: 1, toBot: 'kq' }], { now: w.ctx.base + 1000 });

  const convATicket = parseLazyDecision(
    w.ticketFor({ input: lazyToolInput({ conversationId: 'conv-a', toolName: 'whoami', args: {} }), env: {}, home: w.agy.home }),
  ).chat_ticket;

  // conv-b passes conv-a's unused ticket in its arguments; hook replaces it with conv-b's ticket.
  await w.call('conv-b', 'whoami', { name: 'kq', chat_ticket: convATicket });
  assert.deepEqual(JSON.parse(w.hint('conv-b')), hintEnvelope(unreadLine(1, 'kq')), 'conv-b holds kq/home');
  assert.equal(w.hint('conv-a'), '{}', 'conv-a holds no identity');
});

test('no ticket, unknown ticket, or already-used ticket counts as no identity; only explicit temporary send works', T, async (t) => {
  const w = await serverWorld(t);
  await w.callText('conv-owner', 'whoami', { name: 'kq' });
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', body: 'OWNER-ONLY-NOTICE' }], { now: w.ctx.base + 1000 });
  w.ctx.lease.release();

  // Issue and consume one ticket so we have a real already-used ticket.
  const used = parseLazyDecision(
    w.ticketFor({ input: lazyToolInput({ conversationId: 'conv-used', toolName: 'whoami', args: {} }), env: {}, home: w.agy.home }),
  ).chat_ticket;
  assert.match(w.textOf(await w.client.call('whoami', { chat_ticket: used })), /no name/i);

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
    assert.match(read, /no name/i, `${label} inbox: ${read}`);
    assert.ok(!read.includes('OWNER-ONLY-NOTICE'), `${label}: did not leak notice`);
    assert.equal(w.stateOf(made.id), 'unread', `${label}: notice still unread`);

    // send without reply_to is refused
    const badSend = await w.client.call('send', { from: 'tmp', to: `${peerPrefix}/peer`, body: 'no reply', ...extra });
    assert.equal(badSend.isError, true, `${label} send without reply_to must error`);
    assert.equal(
      w.textOf(badSend),
      'not sent: this chat has no name, so a send needs reply_to, an address that a chat holds',
      label,
    );

    // Explicit temporary send WITH from and reply_to succeeds
    const tempSend = await w.client.call('send', {
      from: 'tmp',
      to: `${peerPrefix}/peer`,
      body: `temp ok (${label})`,
      reply_to: `${w.agy.address}/kq/home`,
      ...extra,
    });
    assert.equal(tempSend.isError, false, `${label} explicit temp send: ${w.textOf(tempSend)}`);
    assert.ok(w.textOf(tempSend).startsWith('published; '), w.textOf(tempSend));
  }

  // Contrast: conv-owner with a valid ticket reads its notice.
  assert.ok((await w.callText('conv-owner', 'inbox', {})).includes('OWNER-ONLY-NOTICE'));
  assert.equal(w.stateOf(made.id), 'read');
});

test('_meta["antigravity.google/conversation_id"] is NEVER used as chat identity without a ticket', T, async (t) => {
  const w = await serverWorld(t);
  await w.callText('conv-a', 'whoami', { name: 'kq' });
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', body: 'META-MUST-NOT-READ' }], { now: w.ctx.base + 1000 });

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
  assert.match(inboxText, /no name/i, `inbox ignores _meta: ${inboxText}`);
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
