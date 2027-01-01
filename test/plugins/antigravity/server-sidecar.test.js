// Tests of the Antigravity tool server
// (scripts/server.js), sidecar mailroom (sidecars/mailroom/main.js), lease
// handoff across a sidecar restart, and Antigravity setup CLI output (core/cli.js).
//
// Requirement:
//   - Tool server off (Orca / agy parent): initialize ok, tools/list empty,
//     nothing created, no lease, no Google calls.
//   - Tool server on, not set up: 4 tools listed, calls return
//     the setup line of test/core/helpers/not-set-up.js, nothing created.
//   - Sidecar off (Orca): nothing opened/created, no lease, no mailroom.
//   - Sidecar on, not set up: logs one line, creates nothing, waits cleanly,
//     stops cleanly.
//   - One puller and one hint across a sidecar restart (the tool server takes
//     and gives up the lease meanwhile).
//   - Setup CLI output (`core/cli.js`): auto-approves whoami/send/inbox,
//     asks once to allow friends, explains how to take it back
//     (`mcp(heyfleet_heyfleet/friends)` in `~/.gemini/config/config.json`), and
//     does not contain "bot".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startToolServer } from '../../../core/tool-server.js';
import { openStore } from '../../../core/store.js';
import { getCard } from '../../../core/directory.js';
import { keptHellos } from '../../../core/friends.js';
import { listUnread } from '../../../core/notices.js';
import { main as cliMain } from '../../../core/cli.js';
import { CLOSE } from '../../core/helpers/answers.js';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { assertNotSetUp, FORBIDDEN_CLI } from '../../core/helpers/not-set-up.js';
import { certs } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { SKIP as SETUP_SKIP, world as setupWorld, sink } from '../../core/helpers/setup-fakes.js';
import {
  APP_LS, FAST, TOKENS, TOOL_NAMES,
  loadServer, loadMailroom, loadPreToolUse, loadPreInvocation,
  makeHome, listTree, within, lazyToolInput, preInvocationInput,
  unreadLine, sendRecorder, checkRecorder,
} from './helpers.js';
// Since the panel of an app (2026-12-25), Codex, GitHub Copilot and Antigravity
// list the three panel tools beside the five, once the app turns the server on.
// Since the second round of live checks (2026-12-26), Antigravity lists the
// three tools of the choice by default too.
const ON_TOOLS = [...TOOL_NAMES, 'show_choice', 'choice_state', 'choice_press', 'open_panel', 'panel_change', 'panel_state'].sort();

const T = { timeout: 60_000 };

// ============================================================ Tool server off / not set up

test('tool server off (Orca or agy parent): initialize ok, empty tools/list, nothing created, no lease, no Google calls', T, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const s = scratch(t, 'issue31-srv-off-');
  const google = fakeGoogle({ emptyWaitMs: 20 });
  const set = makeHome(s, 'home-set', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  google.addSubscription(`inbox-${set.id}`);
  google.addSubscription(`dir-${set.id}`);
  const bare = path.join(s.dir, 'home-bare');
  fs.mkdirSync(bare);

  const offCases = [
    ['set up, ORCA_PANE_KEY, app LS parent', set.home, { ORCA_PANE_KEY: 'pane-1' }, APP_LS],
    ['set up, ORCA_AGENT_SESSION_ID, app LS parent', set.home, { ORCA_AGENT_SESSION_ID: 's1' }, APP_LS],
    ['set up, agy CLI parent', set.home, {}, '/Users/someone/.local/bin/agy'],
    ['set up, null parent', set.home, {}, null],
    ['bare home, ORCA_STRUCTURED_SESSION', bare, { ORCA_STRUCTURED_SESSION: '1' }, APP_LS],
  ];
  for (const [label, home, env, parentExecutable] of offCases) {
    const before = listTree(home);
    const pubsub = google.client(label);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const server = await startAntigravityToolServer({
      home, env, parentExecutable, input, output, pubsub, tokens: TOKENS, certs,
    });
    try {
      assert.equal(server.on, false, `${label}: on is false`);
      assert.equal(server.tools, null, `${label}: tools is null`);
      const init = await client.initialize();
      assert.ok(init.result, `${label}: initialize ok`);
      assert.deepEqual((await client.request('tools/list')).result.tools, [], `${label}: tools/list empty`);
    } finally {
      client.end();
      await within(server.closed, 5000, `${label}: closed`);
    }
    assert.deepEqual(listTree(home), before, `${label}: nothing created`);
    assert.equal(pubsub.calls.length, 0, `${label}: no Google calls`);
    assert.deepEqual(client.checkOnlyJsonLines(), [], `${label}: only MCP JSON lines`);
  }

  // Contrast: same set-up home with APP_LS parent and clean env turns on and lists its 5 tools, the 3 tools of the choice and the 3 panel tools.
  const pubsubOn = google.client('on');
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startAntigravityToolServer({
    home: set.home, env: {}, parentExecutable: APP_LS, input, output, pubsub: pubsubOn, tokens: TOKENS, certs,
  });
  try {
    assert.equal(server.on, true);
    await client.initialize();
    assert.deepEqual((await client.request('tools/list')).result.tools.map((x) => x.name).sort(), ON_TOOLS);
    assert.equal(pubsubOn.pulls, 0, 'tool server never pulls in the background');
  } finally {
    client.end();
    await within(server.closed, 5000, 'on: closed');
  }
});

test('tool server on, not set up: lists 5 tools, the 3 tools of the choice and the 3 panel tools, every call returns setup error, nothing created', T, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const s = scratch(t, 'issue31-srv-nosetup-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const google = fakeGoogle({ emptyWaitMs: 20 });
  const pubsub = google.client('nosetup');
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startAntigravityToolServer({
    home, env: {}, parentExecutable: APP_LS, input, output, pubsub, tokens: TOKENS, certs,
  });
  try {
    assert.equal(server.on, true);
    await client.initialize();
    assert.deepEqual((await client.request('tools/list')).result.tools.map((x) => x.name).sort(), ON_TOOLS);
    // Every listed tool, the page-only ones of the choice and the panel too,
    // answers the setup line. The MCP layer checks the required arguments
    // first (core/mcp.js), so the tools that require some get valid ones; the
    // five keep an empty input, as before.
    const args = {
      show_choice: { id: 'a'.repeat(32) },
      choice_state: { id: 'a'.repeat(32) },
      choice_press: { id: 'a'.repeat(32), choice: 'start' },
      open_panel: {},
      panel_state: {},
      panel_change: { action: 'open', mailbox: 'kq/home' },
    };
    for (const tool of ON_TOOLS) {
      const res = await client.call(tool, args[tool] ?? {});
      assert.equal(res.isError, true, `${tool}: isError true`);
      assertNotSetUp(res.content.map((c) => c.text).join(''), 'antigravity', `${tool}: setup prompt`);
    }
  } finally {
    client.end();
    await within(server.closed, 5000, 'nosetup: closed');
  }
  assert.deepEqual(listTree(home), [], 'nothing created under home');
  assert.equal(pubsub.calls.length, 0, 'no Google calls');
});

// ============================================================ Sidecar off / not set up

test('sidecar off under ORCA_*: opens nothing, creates nothing, takes no lease, makes no Google calls', T, async (t) => {
  const { startAntigravityMailroom } = await loadMailroom();
  const s = scratch(t, 'issue31-sc-off-');
  const set = makeHome(s, 'home-set', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const bare = path.join(s.dir, 'home-bare');
  fs.mkdirSync(bare);
  const google = fakeGoogle({ emptyWaitMs: 20 });

  for (const [label, home, env] of [
    ['set up, ORCA_PANE_KEY', set.home, { ORCA_PANE_KEY: 'pane-1' }],
    ['set up, ORCA_AGENT_PANE', set.home, { ORCA_AGENT_PANE: '1' }],
    ['bare, ORCA_AGENT_SESSION_ID', bare, { ORCA_AGENT_SESSION_ID: 's1' }],
  ]) {
    const before = listTree(home);
    const pubsub = google.client(label);
    const sc = await startAntigravityMailroom({
      home,
      env,
      pubsub,
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ status: 'open' }),
      sendMessage: async () => true,
      mailroom: FAST,
    });
    assert.equal(sc.on, false, label);
    assert.equal(sc.ready, false, label);
    assert.equal(sc.mailroom, null, label);
    await sc.stop();
    assert.deepEqual(listTree(home), before, `${label}: nothing created`);
    assert.equal(pubsub.calls.length, 0, `${label}: no Google calls`);
  }
});

test('sidecar on, not set up: logs one line, creates nothing, waits cleanly, stops cleanly', T, async (t) => {
  const { startAntigravityMailroom } = await loadMailroom();
  const s = scratch(t, 'issue31-sc-nosetup-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const google = fakeGoogle({ emptyWaitMs: 20 });
  const pubsub = google.client('sc-nosetup');
  const logged = [];

  const sc = await startAntigravityMailroom({
    home,
    env: {},
    pubsub,
    tokens: TOKENS,
    certs,
    checkChat: async () => ({ status: 'open' }),
    sendMessage: async () => true,
    setupPollMs: 50,
    log: (...a) => logged.push(a.join(' ')),
    mailroom: FAST,
  });
  t.after(async () => { await sc.stop().catch(() => {}); });

  assert.equal(sc.on, true);
  assert.equal(sc.ready, false);
  assert.equal(sc.mailroom, null);
  await sleep(180); // spans multiple setupPollMs ticks without log spam
  assert.equal(logged.length, 1, `logged exactly one line while waiting: ${JSON.stringify(logged)}`);
  assert.ok(logged[0].startsWith('heyfleet antigravity mailroom: '), logged[0]);
  assert.match(logged[0], /\bnot set up\b/i, logged[0]);
  assert.doesNotMatch(logged[0], FORBIDDEN_CLI, `daemon not-set-up log must not order a CLI command: ${logged[0]}`);
  assert.deepEqual(listTree(home), [], 'nothing created while waiting for setup');
  assert.equal(pubsub.calls.length, 0, 'no Google calls');
  await within(sc.stop(), 5000, 'sidecar stop');
});

// ============================================================ One puller & one hint across sidecar restart

// The sidecars and the tool server share one lease. The time for a take-over is
// far longer than a busy machine stands still, so a living holder keeps the
// lease, and only its release gives it to the next one.
const STEADY = { ...FAST, takeoverMs: 600_000 };

test('one puller and one hint across a sidecar restart (tool server takes and gives up the lease meanwhile)', { timeout: 120_000 }, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const { startAntigravityMailroom } = await loadMailroom();
  const { ticketFor } = await loadPreToolUse();
  const { preInvocationFor } = await loadPreInvocation();

  const s = scratch(t, 'issue31-restart-');
  const peer = makeHome(s, 'home-peer', 'claude-code', { machine: 'mac-a', account: 'a-msg@example.com' });
  const agy = makeHome(s, 'home-agy', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  for (const x of [peer, agy]) {
    google.addSubscription(`inbox-${x.id}`);
    google.addSubscription(`dir-${x.id}`);
  }

  const checkPeer = openStore(path.join(peer.dir, 'store.db'));
  const checkAgy = openStore(path.join(agy.dir, 'store.db'));
  s.onCleanup(() => checkPeer.close());
  s.onCleanup(() => checkAgy.close());
  const leaseHolder = () => checkAgy.db.prepare('SELECT holder FROM lease WHERE one = 1').get().holder;

  const peerPubSub = google.client('peer-claude');
  const toolPubSub = google.client('agy-tool-server');
  const sc1PubSub = google.client('agy-sidecar-1');
  const sc2PubSub = google.client('agy-sidecar-2');

  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const send = sendRecorder(true);
  const errors = [];
  const cleanups = [];

  try {
    // 1) Start Peer (Claude Code) tool server + mailroom.
    const peerStreams = mcpStreams();
    const peerClient = mcpClient(peerStreams.input, peerStreams.output, { timeoutMs: 20_000 });
    const peerServer = await startToolServer({
      harness: 'claude-code',
      home: peer.home,
      input: peerStreams.input,
      output: peerStreams.output,
      pubsub: peerPubSub,
      tokens: TOKENS,
      certs,
      mailroom: { ...FAST, onError: (e) => errors.push(e) },
    });
    cleanups.push(async () => {
      peerClient.end();
      await within(peerServer.closed, 10_000, 'peer closed');
    });
    await peerClient.initialize();

    // 2) Start Antigravity Sidecar 1 (holds lease & pulls) and Antigravity Tool Server (no puller).
    let sc1 = await startAntigravityMailroom({
      home: agy.home,
      env: {},
      pubsub: sc1PubSub,
      tokens: TOKENS,
      certs,
      checkChat: check.checkChat,
      sendMessage: send.sendMessage,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    cleanups.push(async () => { if (sc1) await sc1.stop(); });
    assert.equal(sc1.on, true);
    assert.equal(sc1.ready, true);
    await waitFor(() => sc1.mailroom.state === 'active', { timeoutMs: 10_000, what: 'sidecar 1 active' });

    const agyStreams = mcpStreams();
    const agyClient = mcpClient(agyStreams.input, agyStreams.output, { timeoutMs: 20_000 });
    const agyServer = await startAntigravityToolServer({
      home: agy.home,
      env: {},
      parentExecutable: APP_LS,
      input: agyStreams.input,
      output: agyStreams.output,
      pubsub: toolPubSub,
      tokens: TOKENS,
      certs,
      submitTimeoutMs: 10_000,
      pollMs: 20,
      takeoverMs: STEADY.takeoverMs,
      renewMs: 50,
      leaseRetryMs: 20,
    });
    cleanups.push(async () => {
      agyClient.end();
      await within(agyServer.closed, 10_000, 'agy tool server closed');
    });
    await agyClient.initialize();

    const agyCall = async (conversationId, toolName, args = {}) => {
      const decision = JSON.parse(
        ticketFor({ input: lazyToolInput({ conversationId, toolName, args }), env: {}, home: agy.home }),
      );
      return agyClient.call(toolName, decision.overwrite.Arguments);
    };
    const agyText = async (conversationId, toolName, args = {}) =>
      (await agyCall(conversationId, toolName, args)).content.map((c) => c.text).join('');

    // Register conv-kq as kq/home, and befriend Peer <-> Antigravity.
    const who = await agyText('conv-kq', 'whoami', { name: 'kq' });
    assert.ok(who.includes(`${agy.address}/kq/home`), who);

    await waitFor(() => getCard(checkPeer, { code: agy.code }) !== null, { timeoutMs: 20_000, what: 'agy card on peer' });
    await waitFor(() => getCard(checkAgy, { code: peer.code }) !== null, { timeoutMs: 20_000, what: 'peer card on agy' });
    await peerClient.text('friends', { action: 'add', code: agy.code });
    await waitFor(() => keptHellos(checkAgy, peer.identity.id).length === 1, { timeoutMs: 20_000, what: 'peer hello kept on agy' });
    await agyClient.text('friends', { action: 'add', code: peer.code });
    await waitFor(async () => (await peerClient.text('friends', { action: 'list' })).includes(' — friend — '), {
      timeoutMs: 20_000,
      intervalMs: 50,
      what: 'peer lists agy as friend',
    });

    assert.ok(sc1PubSub.pulls > 0, 'sidecar 1 pulled from Google');
    assert.equal(toolPubSub.pulls, 0, 'tool server never pulls from Google');

    // 3) Notice N1 arrives while Sidecar 1 holds the lease: 1 wake, 0 PreInvocation duplicate hints.
    const replyToPeer = `${peer.address}/alpha/home`;
    const send1 = await peerClient.call('send', {
      from: 'alpha',
      to: `${agy.address}/kq`,
      body: 'notice-1 before restart',
      reply_to: replyToPeer,
    });
    assert.equal(send1.isError, false, send1.content[0].text);
    await waitFor(() => send.calls.length >= 1, { timeoutMs: 15_000, what: 'sidecar 1 wakes conv-kq for N1' });
    assert.equal(send.calls.length, 1);
    assert.equal(send.calls[0][0], 'conv-kq');
    assert.ok(send.calls[0][1].startsWith(unreadLine(1, 'kq')), send.calls[0][1]);
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-kq', invocationNum: 0 }), env: {}, home: agy.home }),
      '{}',
      'no duplicate PreInvocation hint for N1',
    );

    // 4) Stop Sidecar 1 (releases lease). While NO sidecar runs, tool server handles a `send` call:
    //    it takes the lease, drains its outbox row (publishes to Google), and releases the lease AT ONCE.
    await sc1.stop();
    sc1 = null;
    assert.equal(leaseHolder(), null, 'sidecar 1 released the lease on stop');

    const publishesBefore = toolPubSub.publishes.length;
    const midSend = await agyCall('conv-kq', 'send', {
      to: `${peer.address}/alpha`,
      body: 'sent while sidecar down',
    });
    assert.equal(midSend.isError, false, midSend.content[0].text);
    assert.ok(midSend.content[0].text.startsWith('published; '), midSend.content[0].text);
    assert.equal(leaseHolder(), null, 'tool server released the lease AT ONCE after draining outbox');
    assert.ok(toolPubSub.publishes.length > publishesBefore, 'tool server published its outbox row directly');
    assert.equal(toolPubSub.pulls, 0, 'tool server still performed 0 pulls');

    // Verify Peer actually received the notice published by the Antigravity tool server.
    await waitFor(
      () => checkPeer.db.prepare("SELECT count(*) AS n FROM messages WHERE body = 'sent while sidecar down'").get().n === 1,
      { timeoutMs: 15_000, what: 'peer to receive notice sent while sidecar was down' },
    );

    // 5) Start Sidecar 2: takes lease promptly, pulls again, does NOT double-wake or double-hint N1.
    const sc2 = await startAntigravityMailroom({
      home: agy.home,
      env: {},
      pubsub: sc2PubSub,
      tokens: TOKENS,
      certs,
      checkChat: check.checkChat,
      sendMessage: send.sendMessage,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...STEADY, onError: (e) => errors.push(e) },
    });
    cleanups.push(async () => { await sc2.stop(); });
    await waitFor(() => sc2.mailroom.state === 'active', { timeoutMs: 10_000, what: 'sidecar 2 active' });
    await waitFor(() => sc2PubSub.pulls > 0, { timeoutMs: 10_000, what: 'sidecar 2 pulling' });

    // Confirm sidecar 2 did NOT double-wake N1, and PreInvocation still gives '{}'.
    await sleep(150);
    assert.equal(send.calls.length, 1, 'no second wake for N1 after sidecar restart');
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-kq', invocationNum: 0 }), env: {}, home: agy.home }),
      '{}',
      'no second PreInvocation hint for N1 after sidecar restart',
    );

    // 6) A brand-new notice N2, for information, arrives -> pulled by sidecar 2, woken ONCE (count 2).
    const send2 = await peerClient.call('send', {
      from: 'alpha',
      to: `${agy.address}/kq`,
      body: 'notice-2 for information after restart',
      fyi: true,
      reply_to: replyToPeer,
    });
    assert.equal(send2.isError, false, send2.content[0].text);
    await waitFor(() => send.calls.length >= 2, { timeoutMs: 15_000, what: 'sidecar 2 wakes conv-kq for N2' });
    assert.ok(send.calls[1][1].startsWith(unreadLine(2, 'kq')), send.calls[1][1]);
    assert.equal(listUnread(checkAgy, { chat: 'conv-kq' }).length, 2, 'a wake reads nothing');
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-kq', invocationNum: 0 }), env: {}, home: agy.home }),
      '{}',
      'N2 already claimed by wake, no duplicate hint',
    );

    // 7) A brand-new notice N3 arrives -> pulled by sidecar 2, woken ONCE (count 3).
    const send3 = await peerClient.call('send', {
      from: 'alpha',
      to: `${agy.address}/kq`,
      body: 'notice-3 after restart',
      reply_to: replyToPeer,
    });
    assert.equal(send3.isError, false, send3.content[0].text);
    await waitFor(() => send.calls.length >= 3, { timeoutMs: 15_000, what: 'sidecar 2 wakes conv-kq for N3' });
    assert.equal(send.calls.length, 3);
    assert.ok(send.calls[2][1].startsWith(unreadLine(3, 'kq')), send.calls[2][1]);
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-kq', invocationNum: 0 }), env: {}, home: agy.home }),
      '{}',
      'N3 already claimed by wake, no duplicate hint',
    );

    // 8) While Sidecar 2 holds the lease, tool server `send` delegates to Sidecar 2 without stealing the lease.
    const toolPublishesWhileSc2 = toolPubSub.publishes.length;
    const sendWhileSc2 = await agyCall('conv-kq', 'send', {
      to: `${peer.address}/alpha`,
      body: 'sent while sidecar 2 holds lease',
    });
    assert.equal(sendWhileSc2.isError, false, sendWhileSc2.content[0].text);
    assert.equal(toolPubSub.publishes.length, toolPublishesWhileSc2, 'sidecar 2 drained outbox; tool server did not steal lease');
    assert.equal(sc2.mailroom.state, 'active', 'sidecar 2 kept its lease');

    // 9) Read all 3 notices in inbox, one in each answer (2026-12-24), oldest first, and verify tool server NEVER pulled across the whole test.
    for (const body of ['notice-1 before restart', 'notice-2 for information after restart', 'notice-3 after restart']) {
      const inboxOut = await agyText('conv-kq', 'inbox', {});
      assert.ok(inboxOut.endsWith(`\n${body}\n${CLOSE}`), `inbox contains "${body}", then the closing line: ${inboxOut}`);
    }
    assert.equal(toolPubSub.pulls, 0, 'only the sidecar ever pulled (0 tool-server pulls)');
    assert.deepEqual(errors.map((e) => e.message), [], 'no mailroom errors');
  } finally {
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
  }
  assert.equal(leaseHolder(), null, 'lease released after sidecar 2 stops');
});

// ============================================================ Setup CLI output (core/cli.js)

test('heyfleet setup --harness antigravity prints auto-approve & friends grant/undo notice with no bot wording', { skip: SETUP_SKIP }, async (t) => {
  const w = setupWorld(t);
  const n26 = w.fakeNode('node26', 'v26.11.1');
  const env = { ...w.env, PATH: [n26, w.bin].join(path.delimiter) };

  const stdout = sink();
  const stderr = sink();
  const code = await cliMain(['setup', '--harness', 'antigravity'], { stdout, stderr, ...w.deps({ env }) });
  assert.equal(code, 0, `setup failed: ${stderr.text}`);

  const out = stdout.text;
  assert.match(out, /auto[- ]approv/i, `mentions auto-approving the 3 tools:\n${out}`);
  for (const tool of ['whoami', 'send', 'inbox', 'friends']) {
    assert.ok(out.includes(tool), `mentions ${tool}:\n${out}`);
  }
  assert.ok(out.includes('mcp(heyfleet_heyfleet/friends)'), `names friends grant to remove:\n${out}`);
  assert.ok(out.includes('~/.gemini/config/config.json'), `names ~/.gemini/config/config.json:\n${out}`);
  assert.ok(!/\bbot\b/i.test(out), `contains no "bot":\n${out}`);

  // Contrast: another harness (codex) does not print the Antigravity friends grant note.
  const codexOut = sink();
  const codexErr = sink();
  const codexCode = await cliMain(['setup', '--harness', 'codex'], { stdout: codexOut, stderr: codexErr, ...w.deps({ env }) });
  assert.equal(codexCode, 0, codexErr.text);
  assert.ok(!codexOut.text.includes('mcp(heyfleet_heyfleet/friends)'), 'codex setup does not print Antigravity note');
});
