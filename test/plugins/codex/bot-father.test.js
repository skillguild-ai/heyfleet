// Tests for the review of PR 51, finding 1, in the Codex plugin: the Bot
// Father name is read again while the waker and the tool server run, so the
// hint, the wake and the inbox agree on the current Bot Father's home chat.
// Requirement: work/issue-43-chat-identity/interface-review-fixes.md "1. Bot
//   Father": wakeDue(store, { botFather }) and startWaker({ botFather }) take a
//   string or a function of no arguments, called once per round;
//   startCodexToolServer passes a function that reads
//   ~/.agent-msg/codex/config.json each time; startToolServer reads config.json
//   botFather at each tool call. Observable check there: chats hold boss/home
//   and chief/home, the server starts with botFather boss, config.json is
//   rewritten to chief while it stays open, then a notice for an unknown bot
//   is stored: chief/home's chat is woken and reads it, boss/home's is not and
//   does not.
// Spec: tasks.md 24.2; specs/message-delivery/spec.md "Routing on the
//   receiving side" (Bot Father's fixed name recorded by setup).
//
// Expected chats and texts are written out from the requirement. Notices are
// stored through receiveBatch (helpers codexStore); chats take their identity
// with core setChat (helpers setIdentity).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { wakeDue, startWaker } from '../../../plugins/codex/scripts/waker.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  APP_CODEX, FAST_LONG_LEASE, TOKENS, makeHome, codexStore, transcript, within, setIdentity, codexChat, preToolCall,
  queueRecorder, unreadLine,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;

function world(t) {
  const s = scratch(t, 'issue43-bf-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  return { s, home, ctx };
}

// ------------------------------------------------------------ wakeDue and startWaker

test('wakeDue with botFather as a function uses the name it returns at that round: after it changes, a notice for a bot nobody set up wakes the new Bot Father\'s home', async (t) => {
  const w = world(t);
  await setIdentity(w.ctx.store, 'chat-boss', 'boss');
  await setIdentity(w.ctx.store, 'chat-chief', 'chief');
  let name = 'boss';
  const botFather = () => name;
  await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const q = queueRecorder(true);
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW, botFather, log: () => {} }), [{ bot: 'boss', chat: 'chat-boss', ok: true }]);

  name = 'chief';
  await w.ctx.seed([{ n: 2, toBot: 'ky', wake: true }], { now: NOW });
  assert.deepEqual(await wakeDue(w.ctx.store, { lease: w.ctx.lease, queue: q.queue, now: NOW + 1000, botFather, log: () => {} }), [{ bot: 'chief', chat: 'chat-chief', ok: true }]);
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-boss', 'chat-chief']);
  // Both notices are routed to chief/home now; neither was tried for its chat.
  assert.ok(q.calls[1][1].startsWith(unreadLine(2, 'chief')), q.calls[1][1]);
});

test('startWaker with botFather as a function follows a change of the name while it runs', { timeout: 20_000 }, async (t) => {
  const w = world(t);
  await setIdentity(w.ctx.store, 'chat-boss', 'boss');
  await setIdentity(w.ctx.store, 'chat-chief', 'chief');
  let name = 'boss';
  const q = queueRecorder(true);
  const running = startWaker({ store: w.ctx.store, lease: w.ctx.lease, queue: q.queue, everyMs: 10, clock: () => NOW, botFather: () => name, log: () => {} });
  t.after(() => running.stop());
  await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  await waitFor(() => q.calls.length >= 1, { timeoutMs: 5000, what: 'the wake of boss/home' });
  assert.equal(q.calls[0][0], 'chat-boss');

  name = 'chief';
  await w.ctx.seed([{ n: 2, toBot: 'ky', wake: true }], { now: NOW });
  await waitFor(() => q.calls.length >= 2, { timeoutMs: 5000, what: 'the wake of chief/home' });
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-boss', 'chat-chief']);
  assert.ok(q.calls[1][1].startsWith(unreadLine(2, 'chief')), q.calls[1][1]);
});

// ------------------------------------------------------------ the tool server and config.json

const writeBotFather = (b, name) => {
  const file = path.join(b.dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...config, botFather: name }, null, 2) + '\n');
};

// The interface's observable check, through startCodexToolServer. The server's
// mailroom holds the lease (so its own waker runs); to store the notice the
// test takes the lease over for a moment (an "intruder" Lease with takeoverMs
// 0, as in lease-wake.test.js), then gives it back.
test('the Codex tool server reads botFather again: after config.json changes from boss to chief while it runs, a notice for a bot nobody set up wakes chief/home\'s chat, which reads it; boss/home\'s chat neither', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'issue43-bf-srv-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  writeBotFather(b, 'boss');
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  await setIdentity(ctx.store, 'chat-boss', 'boss');
  await setIdentity(ctx.store, 'chat-chief', 'chief');
  ctx.lease.release();

  const q = queueRecorder(true);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const server = await startCodexToolServer({
    home: b.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub: google.client('codex'), tokens: TOKENS, certs,
    queue: q.queue, wakeEveryMs: 20, log: () => {}, mailroom: FAST_LONG_LEASE,
  });
  const other = openStore(ctx.file);
  s.onCleanup(() => other.close());
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
  try {
    assert.equal(server.on, true);
    await client.initialize();
    await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 10_000, what: 'the mailroom to be active' });

    writeBotFather(b, 'chief');

    await waitFor(() => intruder.tryAcquire() === true, { timeoutMs: 5000, what: 'the test to take the lease' });
    const [made] = await ctx.seed([{ n: 1, toBot: 'kx', wake: true, body: 'BODY-for kx' }], { now: Date.now(), seedLease: intruder });
    intruder.release();

    await waitFor(() => q.calls.length >= 1, { timeoutMs: 10_000, what: 'a wake after the lease came back' });
    assert.equal(q.calls[0][0], 'chat-chief', `woken: ${JSON.stringify(q.calls.map(([c]) => c))}`);
    assert.ok(q.calls[0][1].startsWith(unreadLine(1, 'chief')), q.calls[0][1]);

    const { chatFor } = await codexChat();
    const desktop = transcript(s.dir, 'Codex Desktop');
    const inbox = async (chat) => {
      const updated = JSON.parse(chatFor({ input: preToolCall({ session: chat, transcriptPath: desktop, tool: 'inbox', args: {} }), env: {}, home: b.home })).hookSpecificOutput.updatedInput;
      return (await client.call('inbox', updated)).content.map((c) => c.text).join('');
    };
    assert.ok(!(await inbox('chat-boss')).includes('BODY-for kx'), 'boss/home\'s chat does not read it');
    assert.equal(ctx.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(made.id).state, 'unread');
    assert.ok((await inbox('chat-chief')).includes('BODY-for kx'), 'chief/home\'s chat reads it');
    assert.ok(q.calls.every(([chat]) => chat === 'chat-chief'), `never woken in boss/home's chat: ${JSON.stringify(q.calls.map(([c]) => c))}`);
  } finally {
    intruder.release();
    client.end();
    await within(server.closed, 10_000, 'closed');
  }
});
