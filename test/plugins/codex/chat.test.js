// Tests of chat identity in the Codex plugin: the PreToolUse hook that
// tells the tool server which chat calls (scripts/chat.js chatFor and the
// real hook command), whoami setting a chat's identity only through it, and
// an inbox call ending that chat's wake hold.
// Replaces bind.test.js and bound-chat.test.js (a PostToolUse hook
// bound the chat to any bot a successful whoami, inbox or send named; the
// most recently bound chat of a bot was woken).
//
// Requirement: the Codex plugin
//   (hooks.json PreToolUse, chatFor, hintFor, waker.js wakeRecords/clearWake,
//   onCall clearing the hold on inbox), core/tools.js and
//   core/tool-server.js (chat_ticket redeemed and removed; single use; a
//   move logged in ~/.heyfleet/<harness>/chats.log).
// Spec: openspec/specs/identity-and-friends/spec.md "A chat's identity, set once with
//   whoami"; openspec/specs/message-delivery/spec.md "A temporary chat sends with a
//   reply-to", "Bots are told by a fixed hint" ("Chat with no identity");
//   openspec/specs/harness-plugins/spec.md "Codex plugin in the Codex app" (one queued
//   wake per receiving chat until that chat calls inbox).
//
// The seam: chatFor for a session_id, its updatedInput passed to
// startCodexToolServer through an MCP client; effects read with hintFor,
// wakeDue and wakeRecords. The server's mailroom never takes the lease (the test
// holds it), so its own waker stays idle and the test runs wakeDue itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE, HEX32 } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  APP_CODEX, TOKENS, makeHome, codexStore, codexStoreFile, transcript, listTree, within, pluginDir, scriptsDir,
  hintObject, hookInput, preToolCall, queueRecorder, unreadLine, codexChat,
} from './helpers.js';
import { retrying } from './wake-lines.js';
import { pathToFileURL } from 'node:url';

const waker = () => import(pathToFileURL(path.join(scriptsDir, 'waker.js')).href);
const QUIET = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 60_000, pollMs: 50, retryMs: 1000, minEmptyGapMs: 10 };
const HEX = HEX32;
const T = { timeout: 30_000 };

// ------------------------------------------------------------ chatFor

function hookWorld(t) {
  const s = scratch(t, 'issue43-chat-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  return { s, home, ctx, desktop };
}

function updatedOf(out) {
  assert.notEqual(out, '', 'chatFor printed the PreToolUse JSON');
  const parsed = JSON.parse(out);
  const h = parsed.hookSpecificOutput;
  assert.equal(h.hookEventName, 'PreToolUse');
  assert.equal(h.permissionDecision, 'allow', 'Codex takes updatedInput only with allow');
  assert.match(String(h.updatedInput?.chat_ticket), HEX, 'a ticket of 32 lowercase hex');
  return h.updatedInput;
}

test('chatFor: for whoami, inbox and send it allows the call with updatedInput = tool_input plus a fresh chat_ticket', T, async (t) => {
  const { chatFor } = await codexChat();
  const w = hookWorld(t);
  const calls = [
    ['whoami', { bot: 'kq', chat: 'review' }],
    ['inbox', {}],
    ['send', { to: 'owner/mac-a/claude-code/kq', body: 'tests pass, see PR #4', wake: true, reply_to: 'owner/mac-b/codex/kq/home' }],
    ['mcp__heyfleet__send', { from: 'kq', to: 'owner/mac-a/claude-code/kq', body: 'hi', reply_to: 'owner/mac-b/codex/kq/home' }],
  ];
  const tickets = new Set();
  for (const [tool, args] of calls) {
    const updated = updatedOf(chatFor({ input: preToolCall({ session: 'chat-1', transcriptPath: w.desktop, tool, args }), env: {}, home: w.home }));
    const { chat_ticket, ...rest } = updated;
    assert.deepEqual(rest, args, `${tool}: the caller's fields are kept`);
    tickets.add(chat_ticket);
  }
  assert.equal(tickets.size, calls.length, 'each call gets its own ticket');
});

test('chatFor replaces a chat_ticket the caller passed', T, async (t) => {
  const { chatFor } = await codexChat();
  const w = hookWorld(t);
  const passed = 'ab'.repeat(16);
  const updated = updatedOf(chatFor({ input: preToolCall({ session: 'chat-2', transcriptPath: w.desktop, args: { bot: 'kq', chat_ticket: passed } }), env: {}, home: w.home }));
  assert.notEqual(updated.chat_ticket, passed);
  assert.equal(updated.bot, 'kq');
});

test('chatFor gives "" off (under Orca, not the app, no good record), for another tool, and with no session_id', T, async (t) => {
  const { chatFor } = await codexChat();
  const w = hookWorld(t);
  const none = [
    ['ORCA_ variable', preToolCall({ transcriptPath: w.desktop }), { ORCA_AGENT_SESSION_ID: 'x' }],
    ['orca_desktop', preToolCall({ transcriptPath: transcript(w.s.dir, 'orca_desktop') }), {}],
    ['codex-tui', preToolCall({ transcriptPath: transcript(w.s.dir, 'codex-tui') }), {}],
    ['missing record', preToolCall({ transcriptPath: path.join(w.s.dir, 'missing.jsonl') }), {}],
    ['no transcript_path', preToolCall({}), {}],
    ['friends', preToolCall({ transcriptPath: w.desktop, tool: 'friends', args: { action: 'list' } }), {}],
    ['another server', preToolCall({ transcriptPath: w.desktop, tool: 'mcp__other__send', args: { to: 'x', body: 'hi' } }), {}],
    ['a shell call', preToolCall({ transcriptPath: w.desktop, tool: 'shell', args: { command: ['ls'] } }), {}],
    ['empty session_id', preToolCall({ session: '', transcriptPath: w.desktop }), {}],
  ];
  const noSession = preToolCall({ transcriptPath: w.desktop });
  delete noSession.session_id;
  none.push(['no session_id', noSession, {}]);
  for (const [what, input, env] of none) {
    assert.equal(chatFor({ input, env, home: w.home }), '', what);
  }
  // The contrast: the same call in the app.
  updatedOf(chatFor({ input: preToolCall({ transcriptPath: w.desktop }), env: {}, home: w.home }));
});

test('chatFor with no store, on or off, gives "" and creates nothing', T, async (t) => {
  const { chatFor } = await codexChat();
  const s = scratch(t, 'issue43-chat-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  assert.equal(chatFor({ input: preToolCall({ transcriptPath: desktop }), env: {}, home }), '');
  assert.equal(chatFor({ input: preToolCall({ transcriptPath: desktop }), env: { ORCA_X: '1' }, home }), '', 'off under Orca');
  assert.equal(chatFor({ input: preToolCall({ transcriptPath: transcript(s.dir, 'codex-tui') }), env: {}, home }), '', 'off outside the app');
  assert.deepEqual(listTree(home), []);
  const dir = path.dirname(codexStoreFile(home));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}\n');
  assert.equal(chatFor({ input: preToolCall({ transcriptPath: desktop }), env: {}, home }), '');
  assert.deepEqual(listTree(home), ['.heyfleet', '.heyfleet/codex', '.heyfleet/codex/config.json']);
});

// ------------------------------------------------------------ the real PreToolUse command

function preToolUseCommand() {
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks', 'hooks.json'), 'utf8'));
  const commands = (hooks.hooks.PreToolUse ?? []).flatMap((g) => g.hooks ?? []).filter((h) => h.type === 'command');
  assert.equal(commands.length, 1, 'one PreToolUse command hook');
  return commands[0].command;
}

// Run as Codex runs a hook command: through /bin/sh, PLUGIN_ROOT set, in the
// chat's folder (an unrelated one here), the hook JSON on stdin.
function runChatHook(s, { home, stdin, env = {} }) {
  const cwd = path.join(s.dir, 'some-project');
  fs.mkdirSync(cwd, { recursive: true });
  const result = spawnSync('/bin/sh', ['-c', preToolUseCommand()], {
    cwd,
    env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PLUGIN_ROOT: pluginDir, ...env },
    input: stdin,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.error, undefined, `spawn: ${result.error?.message}`);
  return result;
}

const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

test('the real PreToolUse command prints the allow JSON with the ticket, exit 0; nothing on bad stdin or under Orca', posixOnly, (t) => {
  const w = hookWorld(t);
  const stdin = JSON.stringify(preToolCall({ transcriptPath: w.desktop, tool: 'inbox', args: {} }));
  const on = runChatHook(w.s, { home: w.home, stdin });
  assert.equal(on.status, 0, `stderr: ${on.stderr}`);
  const updated = updatedOf(on.stdout.trim());
  const { chat_ticket, ...rest } = updated;
  assert.deepEqual(rest, {});

  for (const bad of ['{not json', '', 'null', '[]']) {
    const r = runChatHook(w.s, { home: w.home, stdin: bad });
    assert.equal(r.status, 0, `stdin ${JSON.stringify(bad)}: exit 0; stderr: ${r.stderr}`);
    assert.equal(r.stdout, '', `stdin ${JSON.stringify(bad)}: no output`);
  }
  const orca = runChatHook(w.s, { home: w.home, stdin, env: { ORCA_AGENT_SESSION_ID: 'x' } });
  assert.equal(orca.status, 0, `stderr: ${orca.stderr}`);
  assert.equal(orca.stdout, '');
});

// ------------------------------------------------------------ through the tool server

// A Codex home set up as setup leaves it, its store seeded (notices made just
// now, so the server's real clock sees them as current), the seed lease kept
// by the test, and the Codex tool server in this process.
async function serverWorld(t) {
  const s = scratch(t, 'issue43-chat-srv-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  const desktop = transcript(s.dir, 'Codex Desktop');
  const { chatFor } = await codexChat();
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const q = queueRecorder(true);
  const server = await startCodexToolServer({
    home: b.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub: google.client('codex'), tokens: TOKENS, certs,
    queue: q.queue, wakeEveryMs: 20, log: () => {}, mailroom: QUIET,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'the server to close');
  });
  assert.equal(server.on, true);
  await client.initialize();
  const text = (result) => result.content.map((c) => c.text).join('');
  // A call from `chat` as Codex makes it: the PreToolUse hook, then the call
  // with its updatedInput.
  const call = async (chat, tool, args = {}) => {
    const updated = updatedOf(chatFor({ input: preToolCall({ session: chat, transcriptPath: desktop, tool, args }), env: {}, home: b.home }));
    return client.call(tool, updated);
  };
  const callText = async (chat, tool, args) => text(await call(chat, tool, args));
  const hint = (chat) => hintFor({ input: hookInput({ session: chat, transcriptPath: desktop }), env: {}, home: b.home });
  const stateOf = (id) => ctx.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;
  const logLines = () => {
    const file = path.join(b.dir, 'chats.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '') : [];
  };
  return { s, b, ctx, desktop, client, server, q, call, callText, text, hint, stateOf, logLines, chatFor };
}

test('whoami through the hook sets the calling chat\'s identity: its hints come for its notices, and whoami answers its 5-part address', T, async (t) => {
  const w = await serverWorld(t);
  const [forKq, forReview] = await w.ctx.seed([
    { n: 1, toBot: 'kq', body: 'BODY-for kq' },
    { n: 2, toBot: 'kq', toChat: 'review', body: 'BODY-for kq review' },
  ], { now: w.ctx.base + 1000 });
  assert.equal(w.hint('chat-1'), '', 'no identity yet: no hint');
  const said = await w.callText('chat-1', 'whoami', { bot: 'kq' });
  assert.ok(said.includes(`${w.b.address}/kq/home`), said);
  // Nobody holds kq/review yet, so the notice for kq/review routes to kq/home too
  // (spec "Routing on the receiving side").
  assert.deepEqual(JSON.parse(w.hint('chat-1')), hintObject(unreadLine(2, 'kq')));

  // chat-2 takes kq/review: the routing is made again, so the notice for
  // kq/review is chat-2's (its own hint, though chat-1 was told), and chat-1
  // no longer reads it.
  await w.callText('chat-2', 'whoami', { bot: 'kq', chat: 'review' });
  assert.deepEqual(JSON.parse(w.hint('chat-2')), hintObject(unreadLine(1, 'kq')), 'each chat its own notices');
  assert.ok((await w.callText('chat-2', 'whoami', {})).includes(`${w.b.address}/kq/review`));
  const one = await w.callText('chat-1', 'inbox');
  assert.ok(one.includes('BODY-for kq') && !one.includes('BODY-for kq review'), `chat-1 reads only the notice for kq: ${one}`);
  assert.equal(w.stateOf(forKq.id), 'read');
  assert.equal(w.stateOf(forReview.id), 'unread', 'still unread for chat-2');
  assert.ok((await w.callText('chat-2', 'inbox')).includes('BODY-for kq review'));
  assert.equal(w.stateOf(forReview.id), 'read');
});

test('whoami without the hook\'s ticket, or with a forged one, sets nothing and reports no identity', T, async (t) => {
  const w = await serverWorld(t);
  for (const args of [{ bot: 'kq' }, { bot: 'kq', chat_ticket: 'cd'.repeat(16) }, { bot: 'kq', chat_ticket: 'chat-1' }]) {
    const said = w.text(await w.client.call('whoami', args));
    assert.match(said, /no identity/i, `${JSON.stringify(args)}: ${said}`);
  }
  await w.callText('chat-1', 'whoami', { bot: 'kq' });
  assert.deepEqual(w.logLines(), [], 'kq/home was free: no move');
});

test('a ticket is single use, and the hook\'s ticket wins over one the caller passed', T, async (t) => {
  const w = await serverWorld(t);
  await w.ctx.seed([{ n: 1, toBot: 'kq' }], { now: w.ctx.base + 1000 });
  // A ticket for chat-1, used once by a whoami without a bot.
  const first = updatedOf(w.chatFor({ input: preToolCall({ session: 'chat-1', transcriptPath: w.desktop, args: {} }), env: {}, home: w.b.home }));
  assert.match(w.text(await w.client.call('whoami', first)), /no name/i);
  // Used again, with a bot: no chat.
  assert.match(w.text(await w.client.call('whoami', { bot: 'kq', chat_ticket: first.chat_ticket })), /no identity/i);
  assert.equal(w.hint('chat-1'), '', 'chat-1 got no identity from the used ticket');

  // chat-2's hook gets chat-1's unused ticket as input; the call counts for chat-2.
  const unused = updatedOf(w.chatFor({ input: preToolCall({ session: 'chat-1', transcriptPath: w.desktop, args: {} }), env: {}, home: w.b.home })).chat_ticket;
  await w.call('chat-2', 'whoami', { bot: 'kq', chat_ticket: unused });
  assert.deepEqual(JSON.parse(w.hint('chat-2')), hintObject(unreadLine(1, 'kq')), 'chat-2 holds kq/home');
  assert.equal(w.hint('chat-1'), '', 'chat-1 holds nothing');
});

// Spec scenario "Send does not set it".
test('send naming a bot (from) and inbox naming a bot never set an identity', T, async (t) => {
  const w = await serverWorld(t);
  await w.ctx.seed([{ n: 1, toBot: 'kq' }], { now: w.ctx.base + 1000 });
  await w.call('chat-t', 'send', { from: 'kq', to: 'owner/mac-z/claude-code/kq', body: 'hi', reply_to: `${w.b.address}/kq/home` });
  await w.call('chat-t', 'send', { from: 'kq', to: 'owner/mac-z/claude-code/kq', body: 'hi' });
  await w.call('chat-t', 'inbox', { bot: 'kq' });
  assert.equal(w.hint('chat-t'), '', 'no hint: no identity');
  assert.match(await w.callText('chat-t', 'whoami', {}), /no name/i);
});

test('a chat with no identity: send without reply_to is not sent with the reason; inbox is refused with nothing read', T, async (t) => {
  const w = await serverWorld(t);
  await w.callText('chat-1', 'whoami', { bot: 'kq' });
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', body: 'for kq home' }], { now: w.ctx.base + 1000 });
  const sent = await w.callText('chat-t', 'send', { from: 'kq', to: 'owner/mac-a/claude-code/kq', body: 'checked' });
  assert.equal(sent, 'not sent: this chat has no name, so a send needs reply_to, an address that a chat holds');
  for (const args of [{}, { bot: 'kq', chat: 'home' }]) {
    const read = await w.callText('chat-t', 'inbox', args);
    assert.match(read, /no name/i, read);
    assert.ok(!read.includes('for kq home'));
    assert.equal(w.stateOf(made.id), 'unread', JSON.stringify(args));
  }
  assert.ok((await w.callText('chat-1', 'inbox')).includes('for kq home'), 'the contrast: kq/home reads it');
  assert.equal(w.stateOf(made.id), 'read');
});

// Spec scenarios "Set once" and "Set again in another chat".
test('set once, then moved: chat 1 keeps kq/home against another whoami; chat 2 taking kq/home leaves chat 1 with nothing, one line logged', T, async (t) => {
  const w = await serverWorld(t);
  await w.callText('chat-1', 'whoami', { bot: 'kq' });
  await w.callText('chat-1', 'whoami', { bot: 'qa' });
  await w.callText('chat-3', 'whoami', { bot: 'qa' });
  assert.deepEqual(w.logLines(), [], 'chat 1\'s refused whoami took nothing');
  await w.callText('chat-2', 'whoami', { bot: 'kq' });
  const lines = w.logLines();
  assert.equal(lines.length, 1, JSON.stringify(lines));
  for (const part of ['kq', 'chat-1', 'chat-2']) assert.ok(lines[0].includes(part), `${part}: ${lines[0]}`);
  await w.ctx.seed([{ n: 1, toBot: 'kq' }], { now: w.ctx.base + 1000 });
  assert.equal(w.hint('chat-1'), '');
  assert.deepEqual(JSON.parse(w.hint('chat-2')), hintObject(unreadLine(1, 'kq')));
  assert.match(await w.callText('chat-1', 'whoami', {}), /no name/i);
});

// A successful inbox call from a chat ends that chat's hold. No hold keeps a
// new notice back any more, and no notice waits for the retry of an earlier
// line (the maintainer's rule of 2026-12-28, "no reminder waits"). Since
// 2026-12-28 the hold is a line record that keeps a notice, for its retry: the
// chat's own inbox call cancels it, another chat's does not. Since the same
// day at most one line of ours waits in a chat's queue: notice 2 and notice 3
// come while the first line still waits, not started, so that line announces
// them, with no line of their own; notice 3 owes its retry from it again.
test('an inbox call from the woken chat ends its hold; an inbox from another chat does not; a new notice gets no line while the first line waits, either way', T, async (t) => {
  const { wakeDue } = await import('../../../plugins/codex/scripts/waker.js');
  const held = (chat) => retrying(w.ctx.store, chat).length > 0;
  const w = await serverWorld(t);
  await w.callText('chat-1', 'whoami', { bot: 'kq' });
  await w.callText('chat-2', 'whoami', { bot: 'ops' });
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: w.ctx.base + 1000 });
  const q = queueRecorder(true);
  const wake = () => wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, holdMs: 600_000, log: () => {} });
  assert.deepEqual(await wake(), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(held('chat-1'), true, 'held after the wake');

  await w.callText('chat-2', 'inbox');
  assert.equal(held('chat-1'), true, 'another chat\'s inbox leaves the hold');
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: Date.now() });
  assert.deepEqual(await wake(), [], 'notice 2: no line while the first line waits');
  assert.equal(q.calls.length, 1);

  await w.callText('chat-1', 'inbox');
  assert.equal(held('chat-1'), false, 'its own inbox ends it');
  await w.callText('chat-1', 'inbox'); // the second of the two: one in each answer (2026-12-24)
  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: Date.now() });
  assert.deepEqual(await wake(), [], 'notice 3: no line either, the first line still waits');
  assert.equal(q.calls.length, 1);
  assert.equal(held('chat-1'), true, 'notice 3 owes its retry from the waiting line');
});
