// Tests of closing a tool server while
// a tool call is still running (shared by core, Claude Code, Codex and
// Copilot).
//
// Spec (docs/design.md):
// - Tool server close: when stdin ends, start no new wake, stop the mailroom
//   and release the lease at once, then wait for running tool calls with the
//   store still open; a `send` still pending in the outbox is published by the
//   next mailroom.
// - Wake table normative rules: when a mailroom loses the lease after claiming
//   notices for a chat, the old round writes nothing more: its claims, attempt
//   and hold stay.
//
// Time (2027-01-01): no real time decides a result here. Date, setTimeout,
// setInterval and performance.now are on a clock that only the test moves
// (fixtures/held-clock.js), held before any lease, store or server exists.
// Everything that is waited for is waited for on that clock, up to the time it
// may take, and one that does not come by then is an assertion. That something
// does not happen is checked after each millisecond of a span of that clock.
// The only real time left is the safety limit of each test.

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
import { scratch } from './helpers/procs.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { fakeGoogle } from './helpers/google.js';
import { certs, NOW, MINUTE, ADDRESS, B } from './helpers/messages.js';
import { befriendOn, clearOutbox } from './helpers/peers.js';
import { heldClock } from './fixtures/held-clock.js';
import { pullsOut, watch } from './fixtures/held-watch.js';
import {
  APP_CODEX,
  FAST,
  TOKENS,
  makeHome,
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
// How long the fake Google holds an empty pull, on the test's clock.
const EMPTY_WAIT_MS = 20;
// A send looks for its result this often (core/outbox.js waitForResult, with
// the pollMs of core/tools.js).
const SEND_POLL_MS = 50;
// How often the wakers of these tests look (wakeEveryMs).
const WAKE_EVERY_MS = 20;
// Watched after a stop, so that a late call or write shows: two of the
// outbox's retries.
const AFTER_STOP_MS = 2 * STEADY.retryMs;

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

// A client of the fake Google, and how long its pulls that are out still take.
function clientOf(google, label) {
  const pubsub = google.client(label);
  return { pubsub, out: pullsOut(pubsub, EMPTY_WAIT_MS) };
}

// Ends a server's input and waits for its close on the test's clock. The close
// waits for the pulls that are out, so it may take as long as they still do and
// no longer: a later close, and one that never ends, is an assertion.
async function closeServer(clock, client, server, out, what) {
  client.end();
  await clock.runDue();
  await clock.finish(server.closed, what, out());
}

function googleFor(...homes) {
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  for (const { id } of homes) {
    google.addSubscription(`inbox-${id}`);
    google.addSubscription(`dir-${id}`);
  }
  return google;
}

// ============================================================ 1. serveMcp seam

test('serveMcp: onInputEnd fires immediately on input EOF while a tool call is paused; closed waits for the call and writes its reply', { timeout: 20_000 }, async (t) => {
  const clock = heldClock(t, NOW);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const callStarted = deferred();
  const callGate = deferred();
  const events = [];
  let inputEndCalls = 0;
  let closedResolved = false;

  const served = serveMcp({
    input,
    output,
    server: { name: 'heyfleet', version: '0.0.0' },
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
    await clock.finish(client.initialize(), 'initialize', 0);
    callPromise = client.call('slow', {});
    await clock.finish(callStarted.promise, 'slow tool call to start', 0);

    client.end();
    await clock.runDue();
    assert.ok(inputEndCalls > 0, 'onInputEnd to fire immediately when input ends');

    await watch(clock, 30, () => {
      assert.equal(inputEndCalls, 1, 'onInputEnd called once');
      assert.equal(closedResolved, false, 'closed does not resolve while the tool call is still running');
      assert.deepEqual(events, ['call-start', 'input-end']);
    });

    callGate.resolve();
    const result = await clock.finish(callPromise, 'slow tool call reply', 0);
    assert.deepEqual(result, {
      content: [{ type: 'text', text: 'done cleanly' }],
      isError: false,
    });
    await clock.finish(served.closed, 'served.closed after tool call finishes', 0);
    assert.equal(closedResolved, true);
    assert.equal(inputEndCalls, 1);
    assert.deepEqual(events, ['call-start', 'input-end', 'call-end', 'closed']);
    assert.deepEqual(client.checkOnlyJsonLines(), [], 'only valid JSON-RPC lines written');
  } finally {
    callGate.resolve();
    callPromise?.catch(() => {});
    client.end();
    await clock.finish(served.closed, 'served.closed cleanup', 0);
  }
});

// ============================================================ 2. Core / Claude Code

test('Claude Code runToolServer: stdin EOF with a pending send releases the lease at once, keeps store open, and a second server publishes so the in-flight send finishes cleanly', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-claude-');
  const clock = heldClock(t, NOW);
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

  const first = clientOf(google, 'claude-1');
  const pausedPub = pausedNoticePublish(first.pubsub);
  const streams1 = mcpStreams();
  const client1 = mcpClient(streams1.input, streams1.output, { timeoutMs: null });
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
  const markSent = () => { sendSettled = true; };
  let server2 = null;
  let client2 = null;
  let second = null;

  try {
    await clock.finish(client1.initialize(), 'server 1 initialize', 0);
    await clock.until(() => leaseHolder(store) !== null, 'server 1 to acquire the lease', STEADY.acquireEveryMs);

    sendPromise = client1.call('send', {
      from: 'kq',
      to: `${peer.address}/kq`,
      body: 'in-flight notice during Claude Code close',
      reply_to: `${self.address}/kq/home`,
    });
    sendPromise.then(markSent, markSent);

    await clock.until(() => pendingNoticeOutbox(store).length === 1, 'pending outbox row', SEND_POLL_MS);
    await clock.finish(pausedPub.started, 'server 1 notice publish to start', STEADY.pollMs);

    client1.end();
    await clock.runDue();
    assert.equal(leaseHolder(store), null, 'lease to be released immediately on stdin EOF while send is pending');
    const callsAtStop = first.pubsub.calls.length;
    await watch(clock, AFTER_STOP_MS, () => {
      assert.equal(sendSettled, false, 'send is still pending when lease is released');
      assert.equal(server1Closed, false, 'server 1 closed has not resolved yet');
      assert.equal(pendingNoticeOutbox(store).length, 1, 'outbox row is still pending');
    });

    // Start a second server with takeoverMs = 600_000: takeover is only
    // possible because server 1 released the lease.
    const streams2 = mcpStreams();
    client2 = mcpClient(streams2.input, streams2.output, { timeoutMs: null });
    second = clientOf(google, 'claude-2');
    server2 = await runToolServer({
      env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
      home: self.home,
      input: streams2.input,
      output: streams2.output,
      pubsub: second.pubsub,
      tokens: TOKENS,
      certs,
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    assert.equal(server2.on, true);
    await clock.finish(client2.initialize(), 'server 2 initialize', 0);

    await clock.until(() => leaseHolder(store) !== null, 'server 2 to take the released lease', STEADY.acquireEveryMs);

    // Server 2 publishes the pending outbox row, and server 1's still-running
    // send call finishes cleanly with published (proving store stayed open).
    const sendResult = await clock.finish(sendPromise, 'server 1 send to finish with published', SEND_POLL_MS);
    assert.equal(sendResult.isError, false, sendResult.content[0].text);
    assert.match(sendResult.content[0].text, /^published;/, sendResult.content[0].text);
    assert.equal(pendingNoticeOutbox(store).length, 0, 'outbox row completed');

    const published = google.published.filter((p) => p.topic === 'messages');
    assert.equal(published.length, 1, 'exactly one notice published');
    assert.equal(published[0].client, 'claude-2', 'published by the second server');

    // Unblocking server 1's paused publish must not publish a duplicate and
    // lets server 1's closed resolve cleanly.
    pausedPub.release();
    await clock.finish(server1.closed, 'server 1 closed', first.out());
    assert.equal(server1Closed, true);
    await watch(clock, AFTER_STOP_MS, (ms) => {
      assert.equal(google.published.filter((p) => p.topic === 'messages').length, 1, 'server 1 published nothing after releasing the lease');
      assert.equal(first.pubsub.calls.length, callsAtStop, `${ms} ms after the close: server 1 calls Google no more`);
    });
    assert.deepEqual(client1.checkOnlyJsonLines(), [], 'server 1 wrote only JSON-RPC lines');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    pausedPub.release();
    sendPromise?.catch(() => {});
    await closeServer(clock, client1, server1, first.out, 'server 1 cleanup');
    if (server2) await closeServer(clock, client2, server2, second.out, 'server 2 cleanup');
  }
});

// ============================================================ 3. Core without a second mailroom during close

test('core startToolServer with no second mailroom during close: lease releases at once, send finishes with outcome unknown, outbox stays pending, and a later mailroom delivers the exact notice', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-core-');
  const clock = heldClock(t, NOW);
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
  await setIdentity(receiverStore, 'rx-chat-1', 'kq');

  const first = clientOf(google, 'sender-1');
  const pausedPub = pausedNoticePublish(first.pubsub);
  const streams1 = mcpStreams();
  const client1 = mcpClient(streams1.input, streams1.output, { timeoutMs: null });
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
  let second = null;
  let receiving = null;
  const body = 'notice kept pending across close and delivered by next mailroom';
  const replyTo = `${sender.address}/kq-a/home`;

  try {
    await clock.finish(client1.initialize(), 'server 1 initialize', 0);
    await clock.until(() => leaseHolder(senderStore) !== null, 'server 1 to acquire the lease', STEADY.acquireEveryMs);

    let sendSettled = false;
    sendPromise = client1
      .call('send', { from: 'kq-a', to: `${receiver.address}/kq`, body, reply_to: replyTo })
      .then((res) => {
        leaseAtSendEnd = leaseHolder(senderStore);
        sendSettled = true;
        return res;
      });

    await clock.until(() => pendingNoticeOutbox(senderStore).length === 1, 'pending outbox row', SEND_POLL_MS);
    const queuedAt = Date.now();
    await clock.finish(pausedPub.started, 'server 1 notice publish to start', STEADY.pollMs);

    client1.end();
    await clock.runDue();
    assert.equal(leaseHolder(senderStore), null, 'lease to be released immediately on stdin EOF');
    const callsAtStop = first.pubsub.calls.length;

    // No second mailroom runs yet: send times out cleanly at submitTimeoutMs
    // (400 ms after its row was queued) with store still open (outcome unknown,
    // not a database-closed error).
    let server1Closed = false;
    server1.closed.then(() => { server1Closed = true; });
    await watch(clock, queuedAt + 400 - 1 - Date.now(), () => {
      assert.equal(sendSettled, false, 'the send waits until submitTimeoutMs');
      assert.equal(server1Closed, false, 'server 1 closed waits for the send');
    });
    const sendResult = await clock.finish(sendPromise, 'send to finish with outcome unknown at submitTimeoutMs', 1);
    assert.equal(leaseAtSendEnd, null, 'lease was already released before send finished');
    assert.equal(sendResult.isError, false, sendResult.content[0].text);
    assert.match(sendResult.content[0].text, /^outcome unknown:/, sendResult.content[0].text);
    assert.equal(pendingNoticeOutbox(senderStore).length, 1, 'outbox row remains pending after timeout');

    // Release the paused publish; server 1 has no lease so it publishes nothing
    // and closes cleanly.
    pausedPub.release();
    await clock.finish(server1.closed, 'server 1 closed', first.out());
    await watch(clock, AFTER_STOP_MS, (ms) => {
      assert.equal(google.published.filter((p) => p.topic === 'messages').length, 0, 'server 1 published nothing after releasing the lease');
      assert.equal(pendingNoticeOutbox(senderStore).length, 1, 'outbox row still pending after server 1 closed');
      assert.equal(first.pubsub.calls.length, callsAtStop, `${ms} ms after the close: server 1 calls Google no more`);
    });
    assert.deepEqual(client1.checkOnlyJsonLines(), [], 'server 1 wrote only JSON-RPC lines');

    // Start a second mailroom on sender and a receiver tool server: the pending
    // outbox row is published and the receiver stores the exact notice.
    const streams2 = mcpStreams();
    client2 = mcpClient(streams2.input, streams2.output, { timeoutMs: null });
    second = clientOf(google, 'sender-2');
    server2 = await startToolServer({
      harness: 'claude-code',
      home: sender.home,
      input: streams2.input,
      output: streams2.output,
      pubsub: second.pubsub,
      tokens: TOKENS,
      certs,
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    await clock.finish(client2.initialize(), 'server 2 initialize', 0);

    const rxStreams = mcpStreams();
    rxClient = mcpClient(rxStreams.input, rxStreams.output, { timeoutMs: null });
    receiving = clientOf(google, 'receiver');
    rxServer = await startToolServer({
      harness: 'codex',
      home: receiver.home,
      input: rxStreams.input,
      output: rxStreams.output,
      pubsub: receiving.pubsub,
      tokens: TOKENS,
      certs,
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    await clock.finish(rxClient.initialize(), 'receiver initialize', 0);

    await clock.until(() => pendingNoticeOutbox(senderStore).length === 0, 'second mailroom to publish pending outbox row', 10_000);
    const [row] = allNoticeOutbox(senderStore);
    assert.equal(row.status, 'done');
    assert.equal(row.result?.status, 'published');

    await clock.until(() => listUnread(receiverStore, { chat: 'rx-chat-1' }).length === 1, 'receiver to store the published notice', 10_000);
    const unread = listUnread(receiverStore, { chat: 'rx-chat-1' });
    assert.equal(unread[0].body, body);
    assert.equal(unread[0].fromBot, 'kq-a');
    assert.equal(unread[0].toBot, 'kq');
    assert.equal(unread[0].replyTo, replyTo);
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    pausedPub.release();
    sendPromise?.catch(() => {});
    await closeServer(clock, client1, server1, first.out, 'server 1 cleanup');
    if (server2) await closeServer(clock, client2, server2, second.out, 'server 2 cleanup');
    if (rxServer) await closeServer(clock, rxClient, rxServer, receiving.out, 'receiver cleanup');
  }
});

// ============================================================ 4. Copilot

test('Copilot startCopilotToolServer: stdin EOF with wake 1 paused and send pending releases lease at once, dispatches no second wake, and server 2 publishes the send and wakes chat 2', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-copilot-');
  const clock = heldClock(t, NOW);
  const home = makeHome(s, 'copilot', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = googleFor(home);
  const ctx = copilotStore(s, home.home, { base: Date.now() - MINUTE });
  const { store } = ctx;

  await setIdentity(store, CHAT_1, 'kq');
  await setIdentity(store, CHAT_2, 'ops');
  const [notice1, notice2] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: 'wake 1 for kq' },
      { n: 2, toBot: 'ops', wake: true, body: 'wake 2 for ops' },
    ],
    { now: Date.now() },
  );
  clearOutbox(store);
  ctx.lease.release();

  const paused = pausedSend();
  const first = clientOf(google, 'copilot-1');
  const pausedPub = pausedNoticePublish(first.pubsub);
  const streams1 = mcpStreams();
  const client1 = mcpClient(streams1.input, streams1.output, { timeoutMs: null });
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
    ready: async () => true,
    wakeEveryMs: 20,
    log: () => {},
    mailroom: { ...STEADY, onError: (e) => errors.push(e) },
  });
  assert.equal(server1.on, true);

  let server1Closed = false;
  server1.closed.then(() => { server1Closed = true; });

  let sendPromise;
  let sendSettled = false;
  const markSent = () => { sendSettled = true; };
  let server2 = null;
  let client2 = null;
  let second = null;

  try {
    await clock.finish(client1.initialize(), 'server 1 initialize', 0);
    await clock.finish(paused.started, 'wake 1 to start', WAKE_EVERY_MS);
    assert.deepEqual(paused.calls.map(([chat]) => chat), [CHAT_1], 'wake 1 started for chat 1');
    assert.ok(leaseHolder(store), 'server 1 holds the lease');

    sendPromise = client1.call('send', {
      from: 'kq',
      to: `${B_ADDRESS}/kq-b`,
      body: 'copilot notice pending at EOF',
      reply_to: `${home.address}/kq/home`,
    });
    sendPromise.then(markSent, markSent);

    await clock.until(() => pendingNoticeOutbox(store).length === 1, 'pending outbox row', SEND_POLL_MS);
    await clock.finish(pausedPub.started, 'server 1 notice publish to start', STEADY.pollMs);

    // End stdin while both wake 1 and the MCP send are in flight.
    client1.end();
    await clock.runDue();
    assert.equal(leaseHolder(store), null, 'lease to be released immediately on stdin EOF while send is pending');
    const callsAtStop = first.pubsub.calls.length;
    await watch(clock, STEADY.retryMs, () => {
      assert.equal(sendSettled, false, 'send is still pending when lease is released');
      assert.equal(server1Closed, false, 'server 1 closed has not resolved yet');
    });

    // Release wake 1 while send is still pending: no second wake may start.
    paused.release(true);
    await watch(clock, 100, () => {
      assert.equal(paused.calls.length, 1, 'no second wake dispatched after EOF');
      assert.deepEqual(paused.calls.map(([chat]) => chat), [CHAT_1]);
      assert.deepEqual(claimedIds(store, CHAT_2), [], 'chat 2 notice stays unclaimed in announced');
      assert.equal(store.getState(`copilot-wake-chat:${CHAT_2}`), null, 'chat 2 has no wake hold');
      // Normative rule: chat 1's claim and hold stay.
      assert.deepEqual(claimedIds(store, CHAT_1), [notice1.id], 'chat 1 claim stays');
      assert.ok(store.getState(`copilot-wake-chat:${CHAT_1}`), 'chat 1 hold stays');
      assert.equal(sendSettled, false, 'send is still pending until server 2 takes over');
      assert.equal(server1Closed, false, 'server 1 closed waits for the send');
    });

    // Start a second Copilot server (takeoverMs = 600_000): it takes the lease
    // immediately, publishes the pending outbox row, and wakes chat 2 only.
    const rec2 = sendRecorder(true);
    const streams2 = mcpStreams();
    client2 = mcpClient(streams2.input, streams2.output, { timeoutMs: null });
    second = clientOf(google, 'copilot-2');
    server2 = await startCopilotToolServer({
      home: home.home,
      env: {},
      gate: () => true,
      appExecutable: NO_APP,
      input: streams2.input,
      output: streams2.output,
      pubsub: second.pubsub,
      tokens: TOKENS,
      certs,
      send: rec2.send,
      ready: async () => true,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    assert.equal(server2.on, true);
    await clock.finish(client2.initialize(), 'server 2 initialize', 0);

    const sendResult = await clock.finish(sendPromise, 'server 1 send to complete via server 2', SEND_POLL_MS);
    assert.equal(sendResult.isError, false, sendResult.content[0].text);
    assert.match(sendResult.content[0].text, /^published;/, sendResult.content[0].text);

    await clock.until(() => rec2.calls.length >= 1, 'server 2 to wake chat 2', WAKE_EVERY_MS);
    await watch(clock, 100, () => {
      assert.deepEqual(rec2.calls.map(([chat]) => chat), [CHAT_2], 'server 2 wakes chat 2 and does not re-wake chat 1');
    });
    assert.ok(rec2.calls[0][1].startsWith('heyfleet: 1 unread for ops'), rec2.calls[0][1]);
    assert.deepEqual(claimedIds(store, CHAT_2), [notice2.id], 'chat 2 notice claimed by server 2');

    pausedPub.release();
    await clock.finish(server1.closed, 'server 1 closed', first.out());
    await watch(clock, AFTER_STOP_MS, (ms) => {
      assert.equal(paused.calls.length, 1, 'server 1 never dispatched a second wake');
      const published = google.published.filter((p) => p.topic === 'messages');
      assert.equal(published.length, 1, 'exactly one notice published');
      assert.equal(published[0].client, 'copilot-2', 'published by server 2');
      assert.equal(first.pubsub.calls.length, callsAtStop, `${ms} ms after the close: server 1 calls Google no more`);
    });
    assert.deepEqual(client1.checkOnlyJsonLines(), [], 'server 1 wrote only JSON-RPC lines');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    paused.release(true);
    pausedPub.release();
    sendPromise?.catch(() => {});
    await closeServer(clock, client1, server1, first.out, 'server 1 cleanup');
    if (server2) await closeServer(clock, client2, server2, second.out, 'server 2 cleanup');
  }
});

// ============================================================ 5. Codex

test('Codex startCodexToolServer: stdin EOF with wake 1 paused and send pending releases lease at once, dispatches no second wake, and server 2 publishes the send and wakes chat 2', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-codex-');
  const clock = heldClock(t, NOW);
  const home = makeHome(s, 'codex', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = googleFor(home);
  const ctx = codexStore(s, home.home, { base: Date.now() - MINUTE });
  const { store } = ctx;

  const CHAT_KQ = 'codex-chat-1';
  const CHAT_OPS = 'codex-chat-2';
  await setIdentity(store, CHAT_KQ, 'kq');
  await setIdentity(store, CHAT_OPS, 'ops');
  const [notice1, notice2] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: 'codex wake 1 for kq' },
      { n: 2, toBot: 'ops', wake: true, body: 'codex wake 2 for ops' },
    ],
    { now: Date.now() },
  );
  clearOutbox(store);
  ctx.lease.release();

  const paused = pausedSend();
  const first = clientOf(google, 'codex-1');
  const pausedPub = pausedNoticePublish(first.pubsub);
  const streams1 = mcpStreams();
  const client1 = mcpClient(streams1.input, streams1.output, { timeoutMs: null });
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
  const markSent = () => { sendSettled = true; };
  let server2 = null;
  let client2 = null;
  let second = null;

  try {
    await clock.finish(client1.initialize(), 'server 1 initialize', 0);
    await clock.finish(paused.started, 'wake 1 to start', WAKE_EVERY_MS);
    assert.deepEqual(paused.calls.map(([chat]) => chat), [CHAT_KQ], 'wake 1 started for chat 1');
    assert.ok(leaseHolder(store), 'server 1 holds the lease');

    sendPromise = client1.call('send', {
      from: 'kq',
      to: `${B_ADDRESS}/kq-b`,
      body: 'codex notice pending at EOF',
      reply_to: `${home.address}/kq/home`,
    });
    sendPromise.then(markSent, markSent);

    await clock.until(() => pendingNoticeOutbox(store).length === 1, 'pending outbox row', SEND_POLL_MS);
    await clock.finish(pausedPub.started, 'server 1 notice publish to start', STEADY.pollMs);

    // End stdin while both wake 1 and the MCP send are in flight.
    client1.end();
    await clock.runDue();
    assert.equal(leaseHolder(store), null, 'lease to be released immediately on stdin EOF while send is pending');
    const callsAtStop = first.pubsub.calls.length;
    await watch(clock, STEADY.retryMs, () => {
      assert.equal(sendSettled, false, 'send is still pending when lease is released');
      assert.equal(server1Closed, false, 'server 1 closed has not resolved yet');
    });

    // Release wake 1 while send is still pending: no second wake may start.
    paused.release(true);
    await watch(clock, 100, () => {
      assert.equal(paused.calls.length, 1, 'no second wake dispatched after EOF');
      assert.deepEqual(paused.calls.map(([chat]) => chat), [CHAT_KQ]);
      assert.deepEqual(claimedIds(store, CHAT_OPS), [], 'chat 2 notice stays unclaimed in announced');
      assert.equal(store.getState(`codex-wake-chat:${CHAT_OPS}`), null, 'chat 2 has no wake hold');
      // Normative rule: chat 1's claim and hold stay.
      assert.deepEqual(claimedIds(store, CHAT_KQ), [notice1.id], 'chat 1 claim stays');
      assert.ok(store.getState(`codex-wake-chat:${CHAT_KQ}`), 'chat 1 hold stays');
      assert.equal(sendSettled, false, 'send is still pending until server 2 takes over');
      assert.equal(server1Closed, false, 'server 1 closed waits for the send');
    });

    // Start a second Codex server (takeoverMs = 600_000): it takes the lease
    // immediately, publishes the pending outbox row, and wakes chat 2 only.
    const q2 = queueRecorder(true);
    const streams2 = mcpStreams();
    client2 = mcpClient(streams2.input, streams2.output, { timeoutMs: null });
    second = clientOf(google, 'codex-2');
    server2 = await startCodexToolServer({
      home: home.home,
      env: {},
      parentExecutable: APP_CODEX,
      input: streams2.input,
      output: streams2.output,
      pubsub: second.pubsub,
      tokens: TOKENS,
      certs,
      queue: q2.queue,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    assert.equal(server2.on, true);
    await clock.finish(client2.initialize(), 'server 2 initialize', 0);

    const sendResult = await clock.finish(sendPromise, 'server 1 send to complete via server 2', SEND_POLL_MS);
    assert.equal(sendResult.isError, false, sendResult.content[0].text);
    assert.match(sendResult.content[0].text, /^published;/, sendResult.content[0].text);

    await clock.until(() => q2.calls.length >= 1, 'server 2 to wake chat 2', WAKE_EVERY_MS);
    await watch(clock, 100, () => {
      assert.deepEqual(q2.calls.map(([chat]) => chat), [CHAT_OPS], 'server 2 wakes chat 2 and does not re-wake chat 1');
    });
    assert.ok(q2.calls[0][1].startsWith('heyfleet: 1 unread for ops'), q2.calls[0][1]);
    assert.deepEqual(claimedIds(store, CHAT_OPS), [notice2.id], 'chat 2 notice claimed by server 2');

    pausedPub.release();
    await clock.finish(server1.closed, 'server 1 closed', first.out());
    await watch(clock, AFTER_STOP_MS, (ms) => {
      assert.equal(paused.calls.length, 1, 'server 1 never dispatched a second wake');
      const published = google.published.filter((p) => p.topic === 'messages');
      assert.equal(published.length, 1, 'exactly one notice published');
      assert.equal(published[0].client, 'codex-2', 'published by server 2');
      assert.equal(first.pubsub.calls.length, callsAtStop, `${ms} ms after the close: server 1 calls Google no more`);
    });
    assert.deepEqual(client1.checkOnlyJsonLines(), [], 'server 1 wrote only JSON-RPC lines');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    paused.release(true);
    pausedPub.release();
    sendPromise?.catch(() => {});
    await closeServer(clock, client1, server1, first.out, 'server 1 cleanup');
    if (server2) await closeServer(clock, client2, server2, second.out, 'server 2 cleanup');
  }
});

// ============================================================ 6. Store stays open until in-flight wake round ends

test('store closes and server.closed resolves only after an in-flight wake round ends (Copilot and Codex)', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-wake-close-');
  const clock = heldClock(t, NOW);

  const cases = [
    {
      name: 'copilot',
      setup: async () => {
        const home = makeHome(s, 'copilot', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
        const google = googleFor(home);
        const ctx = copilotStore(s, home.home, { base: Date.now() - MINUTE });
        await setIdentity(ctx.store, CHAT_1, 'kq');
        await ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'wake in flight for copilot' }], { now: Date.now() });
        clearOutbox(ctx.store);
        ctx.lease.release();
        const { pubsub, out } = clientOf(google, 'copilot-wake-close');
        return {
          checkStore: ctx.store,
          out,
          start: ({ input, output, paused, errors }) =>
            startCopilotToolServer({
              home: home.home,
              env: {},
              gate: () => true,
              appExecutable: NO_APP,
              input,
              output,
              pubsub,
              tokens: TOKENS,
              certs,
              send: paused.send,
              ready: async () => true,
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
        await setIdentity(ctx.store, 'codex-chat-1', 'kq');
        await ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'wake in flight for codex' }], { now: Date.now() });
        clearOutbox(ctx.store);
        ctx.lease.release();
        const { pubsub, out } = clientOf(google, 'codex-wake-close');
        return {
          checkStore: ctx.store,
          out,
          start: ({ input, output, paused, errors }) =>
            startCodexToolServer({
              home: home.home,
              env: {},
              parentExecutable: APP_CODEX,
              input,
              output,
              pubsub,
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
    const { checkStore, out, start } = await setup();
    const paused = pausedSend();
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: null });
    const errors = [];
    const server = await start({ input, output, paused, errors });
    assert.equal(server.on, true, `${name}: server is on`);

    let closedResolved = false;
    server.closed.then(() => { closedResolved = true; });

    try {
      await clock.finish(client.initialize(), `${name}: initialize`, 0);
      await clock.finish(paused.started, `${name}: wake round to start`, WAKE_EVERY_MS);
      assert.ok(leaseHolder(checkStore), `${name}: server holds the lease`);

      // End stdin with NO pending MCP tool call while the wake round is paused.
      client.end();
      await clock.runDue();
      assert.equal(leaseHolder(checkStore), null, `${name}: lease to be released on stdin EOF`);
      await clock.until(() => server.mailroom.state === 'stopped', `${name}: mailroom to reach stopped while wake round is still in flight`, out());
      // A server that does not await the in-flight wake round before closing
      // would close store and resolve server.closed here, at once or later.
      await watch(clock, AFTER_STOP_MS, () => {
        assert.equal(server.mailroom.lease.store.db.isOpen, true, `${name}: store stays open while wake round is still in flight`);
        assert.equal(closedResolved, false, `${name}: server.closed waits for in-flight wake round`);
      });

      paused.release(true);
      await clock.finish(server.closed, `${name}: server.closed after wake round ends`, 0);
      assert.equal(closedResolved, true, `${name}: server.closed resolved`);
      assert.equal(server.mailroom.lease.store.db.isOpen, false, `${name}: store closed once wake round ended`);
      assert.deepEqual(client.checkOnlyJsonLines(), [], `${name}: only JSON-RPC lines written`);
      assert.deepEqual(errors, [], `${name}: no mailroom errors`);
    } finally {
      paused.release(true);
      await closeServer(clock, client, server, out, `${name}: cleanup`);
    }
  }
});
