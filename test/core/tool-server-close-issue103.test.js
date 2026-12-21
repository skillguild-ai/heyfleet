// Tests for issue 103, box 42.4 (review of #105): closing a tool server while
// a tool call is still running (shared by core, Claude Code, Codex and
// Copilot).
//
// Spec (openspec/changes/add-agent-messaging/design.md):
// - Tool server close: when stdin ends, start no new wake, stop the mailroom
//   and release the lease at once, then wait for running tool calls with the
//   store still open; a `send` still pending in the outbox is published by the
//   next mailroom.
// - Wake table normative rules: when a mailroom loses the lease after claiming
//   notices for a chat, the old round writes nothing more: its claims, attempt
//   and hold stay.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { serveMcp } from '../../core/mcp.js';
import { startToolServer } from '../../core/tool-server.js';
import { openStore } from '../../core/store.js';
import { listUnread } from '../../core/notices.js';
import { runToolServer } from '../../plugins/claude-code/lib/plugin.js';
import { startCodexToolServer } from '../../plugins/codex/scripts/server.js';
import { startCopilotToolServer } from '../../plugins/copilot/scripts/server.js';
import { scratch, waitFor, sleep } from './helpers/procs.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { fakeGoogle } from './helpers/google.js';
import { certs, MINUTE, ADDRESS, B } from './helpers/messages.js';
import { befriendOn, clearOutbox } from './helpers/peers.js';
import {
  APP_CODEX,
  FAST,
  TOKENS,
  makeHome,
  within,
  codexStore,
  setIdentity,
  queueRecorder,
} from '../plugins/codex/helpers.js';
import { CHAT_1, CHAT_2, copilotStore } from '../plugins/copilot/helpers.js';
import { pausedSend, sendRecorder, claimedIds } from '../plugins/copilot/waker-helpers.js';

// Fast polling/acquire, huge takeoverMs so a second server can take the lease
// only because the first released it, never by expiry.
const STEADY = { ...FAST, takeoverMs: 600_000, renewMs: 1000 };
const NO_APP = '/nonexistent/github';
const B_ADDRESS = ADDRESS.get(B);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const leaseHolder = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get().holder;

const pendingNoticeOutbox = (store) =>
  store.db
    .prepare(`SELECT request_id, payload, status, result FROM outbox WHERE kind = 'notice' AND status = 'pending' ORDER BY seq`)
    .all();

const allNoticeOutbox = (store) =>
  store.db
    .prepare(`SELECT request_id, payload, status, result FROM outbox WHERE kind = 'notice' ORDER BY seq`)
    .all()
    .map((r) => ({ ...r, payload: JSON.parse(r.payload), result: r.result == null ? null : JSON.parse(r.result) }));

// Wraps a fakeGoogle client so notice publishes pause before opts.guard()
// (simulating a delayed lookup/network wait) until release() is called.
// Directory card publishes proceed immediately.
function pausedNoticePublish(basePubsub) {
  const started = deferred();
  const gate = deferred();
  let entered = false;
  return {
    started: started.promise,
    release: () => gate.resolve(),
    pubsub: {
      ...basePubsub,
      async publish(topic, messages, opts) {
        if (topic === 'messages' && messages.some((m) => m?.attributes?.k === 'notice')) {
          if (!entered) {
            entered = true;
            started.resolve();
          }
          await gate.promise;
        }
        return basePubsub.publish(topic, messages, opts);
      },
    },
  };
}

function googleFor(...homes) {
  const google = fakeGoogle({ emptyWaitMs: 20 });
  for (const { id } of homes) {
    google.addSubscription(`inbox-${id}`);
    google.addSubscription(`dir-${id}`);
  }
  return google;
}

// ============================================================ 1. serveMcp seam

test('serveMcp: onInputEnd fires immediately on input EOF while a tool call is paused; closed waits for the call and writes its reply', { timeout: 20_000 }, async () => {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const callStarted = deferred();
  const callGate = deferred();
  const events = [];
  let inputEndCalls = 0;
  let closedResolved = false;

  const served = serveMcp({
    input,
    output,
    server: { name: 'agent-msg', version: '0.0.0' },
    tools: [
      {
        name: 'slow',
        description: 'waits until released',
        inputSchema: { type: 'object', properties: {} },
        async call() {
          events.push('call-start');
          callStarted.resolve();
          await callGate.promise;
          events.push('call-end');
          return { text: 'done cleanly', isError: false };
        },
      },
    ],
    onInputEnd: () => {
      inputEndCalls += 1;
      events.push('input-end');
    },
  });
  served.closed.then(() => {
    closedResolved = true;
    events.push('closed');
  });

  let callPromise;
  try {
    await client.initialize();
    callPromise = client.call('slow', {});
    await within(callStarted.promise, 2000, 'slow tool call to start');

    client.end();
    await waitFor(() => inputEndCalls > 0, {
      timeoutMs: 1500,
      intervalMs: 10,
      what: 'onInputEnd to fire immediately when input ends',
    });

    await sleep(30);
    assert.equal(inputEndCalls, 1, 'onInputEnd called once');
    assert.equal(closedResolved, false, 'closed does not resolve while the tool call is still running');
    assert.deepEqual(events, ['call-start', 'input-end']);

    callGate.resolve();
    const result = await within(callPromise, 2000, 'slow tool call reply');
    assert.deepEqual(result, {
      content: [{ type: 'text', text: 'done cleanly' }],
      isError: false,
    });
    await within(served.closed, 2000, 'served.closed after tool call finishes');
    assert.equal(closedResolved, true);
    assert.equal(inputEndCalls, 1);
    assert.deepEqual(events, ['call-start', 'input-end', 'call-end', 'closed']);
    assert.deepEqual(client.checkOnlyJsonLines(), [], 'only valid JSON-RPC lines written');
  } finally {
    callGate.resolve();
    callPromise?.catch(() => {});
    client.end();
    await within(served.closed, 5000, 'served.closed cleanup');
  }
});

// ============================================================ 2. Core / Claude Code

test('Claude Code runToolServer: stdin EOF with a pending send releases the lease at once, keeps store open, and a second server publishes so the in-flight send finishes cleanly', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-claude-');
  const self = makeHome(s, 'claude', 'claude-code', { machine: 'mac-a', account: 'a-msg@example.com' });
  const peer = makeHome(s, 'peer', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = googleFor(self, peer);

  const store = openStore(path.join(self.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const now = Date.now() - MINUTE;
  befriendOn(store, self.identity, peer.identity, {
    now,
    cardOpts: { now, address: peer.address, account: peer.account },
  });

  const pausedPub = pausedNoticePublish(google.client('claude-1'));
  const streams1 = mcpStreams();
  const client1 = mcpClient(streams1.input, streams1.output, { timeoutMs: 15_000 });
  const errors = [];
  const server1 = await runToolServer({
    env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
    home: self.home,
    input: streams1.input,
    output: streams1.output,
    pubsub: pausedPub.pubsub,
    tokens: TOKENS,
    certs,
    mailroom: { ...STEADY, onError: (e) => errors.push(e) },
  });
  assert.equal(server1.on, true, 'Claude Code tool server is on');

  let server1Closed = false;
  server1.closed.then(() => { server1Closed = true; });

  let sendPromise;
  let sendSettled = false;
  let server2 = null;
  let client2 = null;

  try {
    await client1.initialize();
    await waitFor(() => leaseHolder(store) !== null, { timeoutMs: 5000, what: 'server 1 to acquire the lease' });

    sendPromise = client1.call('send', {
      from: 'kb',
      to: `${peer.address}/kb`,
      body: 'in-flight notice during Claude Code close',
      reply_to: `${self.address}/kb/home`,
    });
    sendPromise.finally(() => { sendSettled = true; });

    await waitFor(() => pendingNoticeOutbox(store).length === 1, { timeoutMs: 5000, what: 'pending outbox row' });
    await within(pausedPub.started, 5000, 'server 1 notice publish to start');

    client1.end();
    await waitFor(() => leaseHolder(store) === null, {
      timeoutMs: 1500,
      intervalMs: 10,
      what: 'lease to be released immediately on stdin EOF while send is pending',
    });
    assert.equal(sendSettled, false, 'send is still pending when lease is released');
    assert.equal(server1Closed, false, 'server 1 closed has not resolved yet');
    assert.equal(pendingNoticeOutbox(store).length, 1, 'outbox row is still pending');

    // Start a second server with takeoverMs = 600_000: takeover is only
    // possible because server 1 released the lease.
    const streams2 = mcpStreams();
    client2 = mcpClient(streams2.input, streams2.output, { timeoutMs: 15_000 });
    server2 = await runToolServer({
      env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
      home: self.home,
      input: streams2.input,
      output: streams2.output,
      pubsub: google.client('claude-2'),
      tokens: TOKENS,
      certs,
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    assert.equal(server2.on, true);
    await client2.initialize();

    await waitFor(() => leaseHolder(store) !== null, { timeoutMs: 5000, what: 'server 2 to take the released lease' });

    // Server 2 publishes the pending outbox row, and server 1's still-running
    // send call finishes cleanly with published (proving store stayed open).
    const sendResult = await within(sendPromise, 10_000, 'server 1 send to finish with published');
    assert.equal(sendResult.isError, false, sendResult.content[0].text);
    assert.match(sendResult.content[0].text, /^published;/, sendResult.content[0].text);
    assert.equal(pendingNoticeOutbox(store).length, 0, 'outbox row completed');

    const published = google.published.filter((p) => p.topic === 'messages');
    assert.equal(published.length, 1, 'exactly one notice published');
    assert.equal(published[0].client, 'claude-2', 'published by the second server');

    // Unblocking server 1's paused publish must not publish a duplicate and
    // lets server 1's closed resolve cleanly.
    pausedPub.release();
    await within(server1.closed, 5000, 'server 1 closed');
    assert.equal(server1Closed, true);
    assert.equal(google.published.filter((p) => p.topic === 'messages').length, 1, 'server 1 published nothing after releasing the lease');
    assert.deepEqual(client1.checkOnlyJsonLines(), [], 'server 1 wrote only JSON-RPC lines');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    pausedPub.release();
    sendPromise?.catch(() => {});
    client1.end();
    client2?.end();
    await within(server1.closed, 5000, 'server 1 cleanup');
    if (server2) await within(server2.closed, 5000, 'server 2 cleanup');
  }
});

// ============================================================ 3. Core without a second mailroom during close

test('core startToolServer with no second mailroom during close: lease releases at once, send finishes with outcome unknown, outbox stays pending, and a later mailroom delivers the exact notice', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-core-');
  const sender = makeHome(s, 'sender', 'claude-code', { machine: 'mac-a', account: 'a-msg@example.com' });
  const receiver = makeHome(s, 'receiver', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = googleFor(sender, receiver);

  const senderStore = openStore(path.join(sender.dir, 'store.db'));
  const receiverStore = openStore(path.join(receiver.dir, 'store.db'));
  s.onCleanup(() => senderStore.close());
  s.onCleanup(() => receiverStore.close());

  const now = Date.now() - MINUTE;
  befriendOn(senderStore, sender.identity, receiver.identity, {
    now,
    cardOpts: { now, address: receiver.address, account: receiver.account },
  });
  befriendOn(receiverStore, receiver.identity, sender.identity, {
    now,
    cardOpts: { now, address: sender.address, account: sender.account },
  });
  await setIdentity(receiverStore, 'rx-chat-1', 'kb');

  const pausedPub = pausedNoticePublish(google.client('sender-1'));
  const streams1 = mcpStreams();
  const client1 = mcpClient(streams1.input, streams1.output, { timeoutMs: 15_000 });
  const errors = [];
  const server1 = await startToolServer({
    harness: 'claude-code',
    home: sender.home,
    input: streams1.input,
    output: streams1.output,
    pubsub: pausedPub.pubsub,
    tokens: TOKENS,
    certs,
    mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    submitTimeoutMs: 400,
  });

  let sendPromise;
  let leaseAtSendEnd = 'not-checked';
  let server2 = null;
  let client2 = null;
  let rxServer = null;
  let rxClient = null;
  const body = 'notice kept pending across close and delivered by next mailroom';
  const replyTo = `${sender.address}/kb-a/home`;

  try {
    await client1.initialize();
    await waitFor(() => leaseHolder(senderStore) !== null, { timeoutMs: 5000, what: 'server 1 to acquire the lease' });

    sendPromise = client1
      .call('send', { from: 'kb-a', to: `${receiver.address}/kb`, body, reply_to: replyTo })
      .then((res) => {
        leaseAtSendEnd = leaseHolder(senderStore);
        return res;
      });

    await waitFor(() => pendingNoticeOutbox(senderStore).length === 1, { timeoutMs: 5000, what: 'pending outbox row' });
    await within(pausedPub.started, 5000, 'server 1 notice publish to start');

    client1.end();
    await waitFor(() => leaseHolder(senderStore) === null, {
      timeoutMs: 1500,
      intervalMs: 5,
      what: 'lease to be released immediately on stdin EOF',
    });

    // No second mailroom runs yet: send times out cleanly at submitTimeoutMs
    // with store still open (outcome unknown, not a database-closed error).
    const sendResult = await within(sendPromise, 2500, 'send to finish with outcome unknown at submitTimeoutMs');
    assert.equal(leaseAtSendEnd, null, 'lease was already released before send finished');
    assert.equal(sendResult.isError, false, sendResult.content[0].text);
    assert.match(sendResult.content[0].text, /^outcome unknown:/, sendResult.content[0].text);
    assert.equal(pendingNoticeOutbox(senderStore).length, 1, 'outbox row remains pending after timeout');

    // Release the paused publish; server 1 has no lease so it publishes nothing
    // and closes cleanly.
    pausedPub.release();
    await within(server1.closed, 5000, 'server 1 closed');
    assert.equal(google.published.filter((p) => p.topic === 'messages').length, 0, 'server 1 published nothing after releasing the lease');
    assert.equal(pendingNoticeOutbox(senderStore).length, 1, 'outbox row still pending after server 1 closed');
    assert.deepEqual(client1.checkOnlyJsonLines(), [], 'server 1 wrote only JSON-RPC lines');

    // Start a second mailroom on sender and a receiver tool server: the pending
    // outbox row is published and the receiver stores the exact notice.
    const streams2 = mcpStreams();
    client2 = mcpClient(streams2.input, streams2.output, { timeoutMs: 15_000 });
    server2 = await startToolServer({
      harness: 'claude-code',
      home: sender.home,
      input: streams2.input,
      output: streams2.output,
      pubsub: google.client('sender-2'),
      tokens: TOKENS,
      certs,
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    await client2.initialize();

    const rxStreams = mcpStreams();
    rxClient = mcpClient(rxStreams.input, rxStreams.output, { timeoutMs: 15_000 });
    rxServer = await startToolServer({
      harness: 'codex',
      home: receiver.home,
      input: rxStreams.input,
      output: rxStreams.output,
      pubsub: google.client('receiver'),
      tokens: TOKENS,
      certs,
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    await rxClient.initialize();

    await waitFor(() => pendingNoticeOutbox(senderStore).length === 0, {
      timeoutMs: 10_000,
      what: 'second mailroom to publish pending outbox row',
    });
    const [row] = allNoticeOutbox(senderStore);
    assert.equal(row.status, 'done');
    assert.equal(row.result?.status, 'published');

    const unread = await waitFor(
      () => {
        const list = listUnread(receiverStore, { chat: 'rx-chat-1' });
        return list.length === 1 ? list : null;
      },
      { timeoutMs: 10_000, what: 'receiver to store the published notice' },
    );
    assert.equal(unread[0].body, body);
    assert.equal(unread[0].fromBot, 'kb-a');
    assert.equal(unread[0].toBot, 'kb');
    assert.equal(unread[0].replyTo, replyTo);
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    pausedPub.release();
    sendPromise?.catch(() => {});
    client1.end();
    client2?.end();
    rxClient?.end();
    await within(server1.closed, 5000, 'server 1 cleanup');
    if (server2) await within(server2.closed, 5000, 'server 2 cleanup');
    if (rxServer) await within(rxServer.closed, 5000, 'receiver cleanup');
  }
});

// ============================================================ 4. Copilot (#105 repro)

test('Copilot startCopilotToolServer (#105 repro): stdin EOF with wake 1 paused and send pending releases lease at once, dispatches no second wake, and server 2 publishes the send and wakes chat 2', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-copilot-');
  const home = makeHome(s, 'copilot', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = googleFor(home);
  const ctx = copilotStore(s, home.home, { base: Date.now() - MINUTE });
  const { store } = ctx;

  await setIdentity(store, CHAT_1, 'kb');
  await setIdentity(store, CHAT_2, 'ops');
  const [notice1, notice2] = await ctx.seed(
    [
      { n: 1, toBot: 'kb', wake: true, body: 'wake 1 for kb' },
      { n: 2, toBot: 'ops', wake: true, body: 'wake 2 for ops' },
    ],
    { now: Date.now() },
  );
  clearOutbox(store);
  ctx.lease.release();

  const paused = pausedSend();
  const pausedPub = pausedNoticePublish(google.client('copilot-1'));
  const streams1 = mcpStreams();
  const client1 = mcpClient(streams1.input, streams1.output, { timeoutMs: 15_000 });
  const errors = [];
  const server1 = await startCopilotToolServer({
    home: home.home,
    env: {},
    gate: () => true,
    appExecutable: NO_APP,
    input: streams1.input,
    output: streams1.output,
    pubsub: pausedPub.pubsub,
    tokens: TOKENS,
    certs,
    send: paused.send,
    wakeEveryMs: 20,
    log: () => {},
    mailroom: { ...STEADY, onError: (e) => errors.push(e) },
  });
  assert.equal(server1.on, true);

  let server1Closed = false;
  server1.closed.then(() => { server1Closed = true; });

  let sendPromise;
  let sendSettled = false;
  let server2 = null;
  let client2 = null;

  try {
    await client1.initialize();
    await within(paused.started, 10_000, 'wake 1 to start');
    assert.deepEqual(paused.calls.map(([chat]) => chat), [CHAT_1], 'wake 1 started for chat 1');
    assert.ok(leaseHolder(store), 'server 1 holds the lease');

    sendPromise = client1.call('send', {
      from: 'kb',
      to: `${B_ADDRESS}/kb-b`,
      body: 'copilot notice pending at EOF',
      reply_to: `${home.address}/kb/home`,
    });
    sendPromise.finally(() => { sendSettled = true; });

    await waitFor(() => pendingNoticeOutbox(store).length === 1, { timeoutMs: 5000, what: 'pending outbox row' });
    await within(pausedPub.started, 5000, 'server 1 notice publish to start');

    // End stdin while both wake 1 and the MCP send are in flight.
    client1.end();
    await waitFor(() => leaseHolder(store) === null, {
      timeoutMs: 1500,
      intervalMs: 10,
      what: 'lease to be released immediately on stdin EOF while send is pending',
    });
    assert.equal(sendSettled, false, 'send is still pending when lease is released');
    assert.equal(server1Closed, false, 'server 1 closed has not resolved yet');

    // Release wake 1 while send is still pending: no second wake may start.
    paused.release(true);
    await sleep(100);
    assert.equal(paused.calls.length, 1, 'no second wake dispatched after EOF');
    assert.deepEqual(paused.calls.map(([chat]) => chat), [CHAT_1]);
    assert.deepEqual(claimedIds(store, CHAT_2), [], 'chat 2 notice stays unclaimed in announced');
    assert.equal(store.getState(`copilot-wake-chat:${CHAT_2}`), null, 'chat 2 has no wake hold');
    // Normative rule: chat 1's claim and hold stay.
    assert.deepEqual(claimedIds(store, CHAT_1), [notice1.id], 'chat 1 claim stays');
    assert.ok(store.getState(`copilot-wake-chat:${CHAT_1}`), 'chat 1 hold stays');
    assert.equal(sendSettled, false, 'send is still pending until server 2 takes over');

    // Start a second Copilot server (takeoverMs = 600_000): it takes the lease
    // immediately, publishes the pending outbox row, and wakes chat 2 only.
    const rec2 = sendRecorder(true);
    const streams2 = mcpStreams();
    client2 = mcpClient(streams2.input, streams2.output, { timeoutMs: 15_000 });
    server2 = await startCopilotToolServer({
      home: home.home,
      env: {},
      gate: () => true,
      appExecutable: NO_APP,
      input: streams2.input,
      output: streams2.output,
      pubsub: google.client('copilot-2'),
      tokens: TOKENS,
      certs,
      send: rec2.send,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    assert.equal(server2.on, true);
    await client2.initialize();

    const sendResult = await within(sendPromise, 10_000, 'server 1 send to complete via server 2');
    assert.equal(sendResult.isError, false, sendResult.content[0].text);
    assert.match(sendResult.content[0].text, /^published;/, sendResult.content[0].text);

    await waitFor(() => rec2.calls.length >= 1, { timeoutMs: 10_000, what: 'server 2 to wake chat 2' });
    await sleep(100);
    assert.deepEqual(rec2.calls.map(([chat]) => chat), [CHAT_2], 'server 2 wakes chat 2 and does not re-wake chat 1');
    assert.ok(rec2.calls[0][1].startsWith('agent-msg: 1 unread for ops'), rec2.calls[0][1]);
    assert.deepEqual(claimedIds(store, CHAT_2), [notice2.id], 'chat 2 notice claimed by server 2');

    pausedPub.release();
    await within(server1.closed, 5000, 'server 1 closed');
    assert.equal(paused.calls.length, 1, 'server 1 never dispatched a second wake');
    const published = google.published.filter((p) => p.topic === 'messages');
    assert.equal(published.length, 1, 'exactly one notice published');
    assert.equal(published[0].client, 'copilot-2', 'published by server 2');
    assert.deepEqual(client1.checkOnlyJsonLines(), [], 'server 1 wrote only JSON-RPC lines');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    paused.release(true);
    pausedPub.release();
    sendPromise?.catch(() => {});
    client1.end();
    client2?.end();
    await within(server1.closed, 5000, 'server 1 cleanup');
    if (server2) await within(server2.closed, 5000, 'server 2 cleanup');
  }
});

// ============================================================ 5. Codex (#105 repro)

test('Codex startCodexToolServer (#105 repro): stdin EOF with wake 1 paused and send pending releases lease at once, dispatches no second wake, and server 2 publishes the send and wakes chat 2', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-codex-');
  const home = makeHome(s, 'codex', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = googleFor(home);
  const ctx = codexStore(s, home.home, { base: Date.now() - MINUTE });
  const { store } = ctx;

  const CHAT_KB = 'codex-chat-1';
  const CHAT_OPS = 'codex-chat-2';
  await setIdentity(store, CHAT_KB, 'kb');
  await setIdentity(store, CHAT_OPS, 'ops');
  const [notice1, notice2] = await ctx.seed(
    [
      { n: 1, toBot: 'kb', wake: true, body: 'codex wake 1 for kb' },
      { n: 2, toBot: 'ops', wake: true, body: 'codex wake 2 for ops' },
    ],
    { now: Date.now() },
  );
  clearOutbox(store);
  ctx.lease.release();

  const paused = pausedSend();
  const pausedPub = pausedNoticePublish(google.client('codex-1'));
  const streams1 = mcpStreams();
  const client1 = mcpClient(streams1.input, streams1.output, { timeoutMs: 15_000 });
  const errors = [];
  const server1 = await startCodexToolServer({
    home: home.home,
    env: {},
    parentExecutable: APP_CODEX,
    input: streams1.input,
    output: streams1.output,
    pubsub: pausedPub.pubsub,
    tokens: TOKENS,
    certs,
    queue: paused.send,
    wakeEveryMs: 20,
    log: () => {},
    mailroom: { ...STEADY, onError: (e) => errors.push(e) },
  });
  assert.equal(server1.on, true);

  let server1Closed = false;
  server1.closed.then(() => { server1Closed = true; });

  let sendPromise;
  let sendSettled = false;
  let server2 = null;
  let client2 = null;

  try {
    await client1.initialize();
    await within(paused.started, 10_000, 'wake 1 to start');
    assert.deepEqual(paused.calls.map(([chat]) => chat), [CHAT_KB], 'wake 1 started for chat 1');
    assert.ok(leaseHolder(store), 'server 1 holds the lease');

    sendPromise = client1.call('send', {
      from: 'kb',
      to: `${B_ADDRESS}/kb-b`,
      body: 'codex notice pending at EOF',
      reply_to: `${home.address}/kb/home`,
    });
    sendPromise.finally(() => { sendSettled = true; });

    await waitFor(() => pendingNoticeOutbox(store).length === 1, { timeoutMs: 5000, what: 'pending outbox row' });
    await within(pausedPub.started, 5000, 'server 1 notice publish to start');

    // End stdin while both wake 1 and the MCP send are in flight.
    client1.end();
    await waitFor(() => leaseHolder(store) === null, {
      timeoutMs: 1500,
      intervalMs: 10,
      what: 'lease to be released immediately on stdin EOF while send is pending',
    });
    assert.equal(sendSettled, false, 'send is still pending when lease is released');
    assert.equal(server1Closed, false, 'server 1 closed has not resolved yet');

    // Release wake 1 while send is still pending: no second wake may start.
    paused.release(true);
    await sleep(100);
    assert.equal(paused.calls.length, 1, 'no second wake dispatched after EOF');
    assert.deepEqual(paused.calls.map(([chat]) => chat), [CHAT_KB]);
    assert.deepEqual(claimedIds(store, CHAT_OPS), [], 'chat 2 notice stays unclaimed in announced');
    assert.equal(store.getState(`codex-wake-chat:${CHAT_OPS}`), null, 'chat 2 has no wake hold');
    // Normative rule: chat 1's claim and hold stay.
    assert.deepEqual(claimedIds(store, CHAT_KB), [notice1.id], 'chat 1 claim stays');
    assert.ok(store.getState(`codex-wake-chat:${CHAT_KB}`), 'chat 1 hold stays');
    assert.equal(sendSettled, false, 'send is still pending until server 2 takes over');

    // Start a second Codex server (takeoverMs = 600_000): it takes the lease
    // immediately, publishes the pending outbox row, and wakes chat 2 only.
    const q2 = queueRecorder(true);
    const streams2 = mcpStreams();
    client2 = mcpClient(streams2.input, streams2.output, { timeoutMs: 15_000 });
    server2 = await startCodexToolServer({
      home: home.home,
      env: {},
      parentExecutable: APP_CODEX,
      input: streams2.input,
      output: streams2.output,
      pubsub: google.client('codex-2'),
      tokens: TOKENS,
      certs,
      queue: q2.queue,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    assert.equal(server2.on, true);
    await client2.initialize();

    const sendResult = await within(sendPromise, 10_000, 'server 1 send to complete via server 2');
    assert.equal(sendResult.isError, false, sendResult.content[0].text);
    assert.match(sendResult.content[0].text, /^published;/, sendResult.content[0].text);

    await waitFor(() => q2.calls.length >= 1, { timeoutMs: 10_000, what: 'server 2 to wake chat 2' });
    await sleep(100);
    assert.deepEqual(q2.calls.map(([chat]) => chat), [CHAT_OPS], 'server 2 wakes chat 2 and does not re-wake chat 1');
    assert.ok(q2.calls[0][1].startsWith('agent-msg: 1 unread for ops'), q2.calls[0][1]);
    assert.deepEqual(claimedIds(store, CHAT_OPS), [notice2.id], 'chat 2 notice claimed by server 2');

    pausedPub.release();
    await within(server1.closed, 5000, 'server 1 closed');
    assert.equal(paused.calls.length, 1, 'server 1 never dispatched a second wake');
    const published = google.published.filter((p) => p.topic === 'messages');
    assert.equal(published.length, 1, 'exactly one notice published');
    assert.equal(published[0].client, 'codex-2', 'published by server 2');
    assert.deepEqual(client1.checkOnlyJsonLines(), [], 'server 1 wrote only JSON-RPC lines');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    paused.release(true);
    pausedPub.release();
    sendPromise?.catch(() => {});
    client1.end();
    client2?.end();
    await within(server1.closed, 5000, 'server 1 cleanup');
    if (server2) await within(server2.closed, 5000, 'server 2 cleanup');
  }
});

// ============================================================ 6. Store stays open until in-flight wake round ends

test('store closes and server.closed resolves only after an in-flight wake round ends (Copilot and Codex)', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-wake-close-');

  const cases = [
    {
      name: 'copilot',
      setup: async () => {
        const home = makeHome(s, 'copilot', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
        const google = googleFor(home);
        const ctx = copilotStore(s, home.home, { base: Date.now() - MINUTE });
        await setIdentity(ctx.store, CHAT_1, 'kb');
        await ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'wake in flight for copilot' }], { now: Date.now() });
        clearOutbox(ctx.store);
        ctx.lease.release();
        return {
          checkStore: ctx.store,
          start: ({ input, output, paused, errors }) =>
            startCopilotToolServer({
              home: home.home,
              env: {},
              gate: () => true,
              appExecutable: NO_APP,
              input,
              output,
              pubsub: google.client('copilot-wake-close'),
              tokens: TOKENS,
              certs,
              send: paused.send,
              wakeEveryMs: 20,
              log: () => {},
              mailroom: { ...STEADY, onError: (e) => errors.push(e) },
            }),
        };
      },
    },
    {
      name: 'codex',
      setup: async () => {
        const home = makeHome(s, 'codex', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
        const google = googleFor(home);
        const ctx = codexStore(s, home.home, { base: Date.now() - MINUTE });
        await setIdentity(ctx.store, 'codex-chat-1', 'kb');
        await ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'wake in flight for codex' }], { now: Date.now() });
        clearOutbox(ctx.store);
        ctx.lease.release();
        return {
          checkStore: ctx.store,
          start: ({ input, output, paused, errors }) =>
            startCodexToolServer({
              home: home.home,
              env: {},
              parentExecutable: APP_CODEX,
              input,
              output,
              pubsub: google.client('codex-wake-close'),
              tokens: TOKENS,
              certs,
              queue: paused.send,
              wakeEveryMs: 20,
              log: () => {},
              mailroom: { ...STEADY, onError: (e) => errors.push(e) },
            }),
        };
      },
    },
  ];

  for (const { name, setup } of cases) {
    const { checkStore, start } = await setup();
    const paused = pausedSend();
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 15_000 });
    const errors = [];
    const server = await start({ input, output, paused, errors });
    assert.equal(server.on, true, `${name}: server is on`);

    let closedResolved = false;
    server.closed.then(() => { closedResolved = true; });

    try {
      await client.initialize();
      await within(paused.started, 10_000, `${name}: wake round to start`);
      assert.ok(leaseHolder(checkStore), `${name}: server holds the lease`);

      // End stdin with NO pending MCP tool call while the wake round is paused.
      client.end();
      await waitFor(() => leaseHolder(checkStore) === null, {
        timeoutMs: 1500,
        intervalMs: 10,
        what: `${name}: lease to be released on stdin EOF`,
      });
      await waitFor(() => server.mailroom.state === 'stopped', {
        timeoutMs: 5000,
        intervalMs: 10,
        what: `${name}: mailroom to reach stopped while wake round is still in flight`,
      });
      // Let post-mailroom-stop microtasks flush; a server that does not await
      // the in-flight wake round before closing would close store and resolve
      // server.closed right here.
      await sleep(30);
      assert.equal(server.mailroom.lease.store.db.isOpen, true, `${name}: store stays open while wake round is still in flight`);
      assert.equal(closedResolved, false, `${name}: server.closed waits for in-flight wake round`);

      paused.release(true);
      await within(server.closed, 5000, `${name}: server.closed after wake round ends`);
      assert.equal(closedResolved, true, `${name}: server.closed resolved`);
      assert.equal(server.mailroom.lease.store.db.isOpen, false, `${name}: store closed once wake round ended`);
      assert.deepEqual(client.checkOnlyJsonLines(), [], `${name}: only JSON-RPC lines written`);
      assert.deepEqual(errors, [], `${name}: no mailroom errors`);
    } finally {
      paused.release(true);
      client.end();
      await within(server.closed, 5000, `${name}: cleanup`);
    }
  }
});
