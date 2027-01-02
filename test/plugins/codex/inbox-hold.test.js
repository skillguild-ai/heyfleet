// Tests of the wake hold at an inbox call: a Codex chat's inbox call ends
// the wake hold that it answers, in the read's own transaction, and only that
// one; a hold recorded after the read committed survives the call.
// Requirement: createTools/startToolServer({ onInboxRead }) call
//   onInboxRead(store, chat) inside the write transaction of a successful
//   inbox read, after its notices are marked read; startCodexToolServer passes
//   onInboxRead: (store, chat) => clearWake(store, chat) and no longer clears
//   in onCall. Observable: a hold recorded after the read committed (but
//   before the call returns) survives that call; a hold present when the read
//   runs is cleared by it. No hold keeps a new notice back (the maintainer's
//   rule of 2026-12-28, "no reminder waits"; until then it queued nothing),
//   but since the same day at most one line of ours waits in a chat's queue:
//   a notice that comes while a line still waits is announced by that line,
//   with no line of its own, and owes its retry from it.
// Spec: openspec/specs/harness-plugins/spec.md "Codex plugin in the Codex app" (at most
//   one queued wake per receiving chat until that chat calls inbox).
//
// The seams: onCall, which runs after the read has committed and before the
// call's result reaches the client, is where a wake for a notice that arrived
// after the read records its hold (wakeDue, as the waker of another chat's
// tool server would). Test 1 uses core startToolServer with the Codex wiring
// (onInboxRead = waker.js clearWake) and also looks inside
// onInboxRead: a write transaction is open there and the read's notices are
// already marked read. Test 2 uses startCodexToolServer itself, through its
// optional onCall (a test seam: called after each tool call with
// { tool, chat, result }, no product caller passes it). What test 2 cannot
// tell: a server that clears the hold in its own onCall before calling the
// caller's onCall looks the same from outside as one that clears in the read.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startToolServer } from '../../../core/tool-server.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { wakeDue, clearWake } from '../../../plugins/codex/scripts/waker.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch, pullsOut } from '../../core/fixtures/held-watch.js';
import { TOKENS, APP_CODEX, makeHome, codexStore, transcript, setIdentity, codexChat, preToolCall, queueRecorder, unreadLine } from './helpers.js';
import { retrying } from './wake-lines.js';

// Since 2026-12-28 each line keeps its own record, and what was the hold here
// is a record that keeps a notice, so that a retry follows: the read cancels
// the one present at it, and the record of a wake after the read keeps its
// notice. (clearWake deletes the chat's records; the Codex server's read
// empties their notices and keeps a line that still waits, for its start.)
const held = (store) => retrying(store, 'chat-1');

// The test holds the lease, so the server's mailroom (and waker) never takes it.
const QUIET = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 60_000, pollMs: 50, retryMs: 1000, minEmptyGapMs: 10 };
const HOLD = 600_000;

const NOW = T0 + 5 * MINUTE;

// Release and close a server's mailroom lease/store on failed shutdown before
// scratch removes the temp directory; clean closes are left untouched (2027-01-01).
function closeServerOnFailure(s, server, isClosedCleanly) {
  s.onCleanup(() => {
    if (isClosedCleanly()) return;
    try { server.mailroom?.lease?.release?.(); } catch {}
    try { server.mailroom?.lease?.store?.close?.(); } catch {}
  });
}

// A Codex home, its store seeded under the test's lease, chat-1 holding
// kq/home and a wake already queued for it (notice 1: hold present).
async function heldWorld(t, prefix) {
  const s = scratch(t, prefix);
  const clock = heldClock(t, NOW);
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const pubsub = google.client('codex');
  const pulls = pullsOut(pubsub, 20);
  const ctx = codexStore(s, b.home, { base: NOW - MINUTE });
  await setIdentity(ctx.store, 'chat-1', 'kq');
  const q = queueRecorder(true);
  const wake = () => wakeDue(ctx.store, { lease: ctx.lease, queue: q.queue, holdMs: HOLD, log: () => {} });
  const [first] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'BODY-1' }], { now: Date.now() });
  assert.deepEqual(await wake(), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'set-up: the first wake');
  assert.equal(held(ctx.store).length, 1, 'set-up: held');
  const { chatFor } = await codexChat();
  const desktop = transcript(s.dir, 'Codex Desktop');
  // The inbox call from chat-1 as Codex makes it: the PreToolUse hook, then
  // the call with its updatedInput.
  const inboxArgs = () =>
    JSON.parse(chatFor({ input: preToolCall({ session: 'chat-1', transcriptPath: desktop, tool: 'inbox', args: {} }), env: {}, home: b.home })).hookSpecificOutput.updatedInput;
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  return { s, clock, b, google, pubsub, pulls, ctx, q, wake, first, inboxArgs, input, output, client };
}

// onCall for chat-1's inbox: notes the hold at entry, then (notice 2 arrives
// after the read committed) wakes chat-1 again, before the call returns.
function lateWake(w) {
  const seen = { atOnCall: undefined, afterRead: Promise.resolve(null), calls: 0 };
  seen.onCall = ({ tool, chat }) => {
    if (tool !== 'inbox' || chat !== 'chat-1') return undefined;
    seen.calls += 1;
    seen.atOnCall = held(w.ctx.store);
    seen.afterRead = (async () => {
      await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: Date.now() });
      return w.wake();
    })();
    return seen.afterRead;
  };
  return seen;
}

// lineKept: the read kept notice 1's line, which still waits (the Codex
// server's read), so notice 2 is announced by it; else (clearWake alone) the
// read deleted that line's record, and notice 2 gets a line of its own.
async function assertLateWakeHolds(w, seen, { lineKept, checkExtra = () => {} }) {
  const second = await seen.afterRead;
  const callsAfterRead = w.q.calls.length;
  const checkHold = () => {
    assert.equal(seen.calls, 1, 'onCall saw chat-1\'s inbox once');
    assert.equal(held(w.ctx.store).length, 1, 'notice 2 owes a retry, after the inbox call too');
    assert.equal(w.q.calls.length, callsAfterRead, 'no late wake after onCall');
    checkExtra();
  };
  await w.clock.runDue();
  checkHold();
  await watch(w.clock, 200, checkHold);
  assert.deepEqual(seen.atOnCall, [], 'the hold present at the read is gone by onCall');
  if (lineKept) {
    assert.deepEqual(second, [], 'notice 2: no line while notice 1\'s line still waits');
    assert.equal(w.q.calls.length, 1);
  } else {
    assert.deepEqual(second, [{ bot: 'kq', chat: 'chat-1', ok: true }], 'the wake for notice 2 was queued');
    assert.ok(w.q.calls[1][1].startsWith(unreadLine(1, 'kq')), w.q.calls[1][1]);
  }

  // While a line still waits, a further notice gets no line of its own: the
  // waiting line announces it (2026-12-28).
  const calls = w.q.calls.length;
  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: Date.now() });
  assert.deepEqual(await w.wake(), [], 'a further notice: no line while a line waits');
  assert.equal(w.q.calls.length, calls);
}

test('core with the Codex wiring: onInboxRead runs inside the read\'s write transaction with the notices already read and clears the hold there; a wake recorded after the read keeps its hold, and a further notice gets no line while that line waits', { timeout: 30_000 }, async (t) => {
  const w = await heldWorld(t, 'issue43-hold-');
  const reads = [];
  const seen = lateWake(w);
  const server = await startToolServer({
    harness: 'codex', home: w.b.home, input: w.input, output: w.output, pubsub: w.pubsub, tokens: TOKENS, certs, mailroom: QUIET,
    onInboxRead: (store, chat) => {
      reads.push({
        chat,
        inTransaction: store.db.isTransaction,
        state: store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(w.first.id)?.state,
      });
      clearWake(store, chat);
    },
    onCall: seen.onCall,
  });
  let closedCleanly = false;
  closeServerOnFailure(w.s, server, () => closedCleanly);
  let wakeBeforeStop = 0;
  let pullsBeforeStop = 0;
  try {
    await w.clock.finish(w.client.initialize(), 'initialize', 200);
    const read = (await w.clock.finish(w.client.call('inbox', w.inboxArgs()), 'inbox call', 200)).content.map((c) => c.text).join('');
    assert.ok(read.includes('BODY-1'), 'set-up: the read returned notice 1');
    assert.deepEqual(reads, [{ chat: 'chat-1', inTransaction: true, state: 'read' }], 'onInboxRead: once, for the reading chat, inside a write transaction, after notice 1 was marked read');
    await assertLateWakeHolds(w, seen, { lineKept: false });
    wakeBeforeStop = w.q.calls.length;
    pullsBeforeStop = w.pubsub.calls.length;
  } finally {
    w.client.end();
    await w.clock.finish(server.closed, 'the server to close', Math.max(200, w.pulls() + 200));
    closedCleanly = true;
  }
  await w.clock.runDue();
  assert.equal(w.q.calls.length, wakeBeforeStop, 'no late wake immediately after close');
  assert.equal(w.pubsub.calls.length, pullsBeforeStop, 'no late pull immediately after close');
  await watch(w.clock, 100, (passed) => {
    assert.equal(w.q.calls.length, wakeBeforeStop, `no late wake ${passed} ms after close`);
    assert.equal(w.pubsub.calls.length, pullsBeforeStop, `no late pull ${passed} ms after close`);
  });
});

test('startCodexToolServer: an inbox call ends the hold present at its read; a notice after the read (in onCall, before the call returns) is announced by the line that still waits and keeps a hold; a further notice gets no line either', { timeout: 30_000 }, async (t) => {
  const w = await heldWorld(t, 'issue43-hold-codex-');
  const seen = lateWake(w);
  const serverQueue = queueRecorder(true);
  const server = await startCodexToolServer({
    home: w.b.home, env: {}, parentExecutable: APP_CODEX, input: w.input, output: w.output, pubsub: w.pubsub, tokens: TOKENS, certs,
    queue: serverQueue.queue, wakeEveryMs: 20, log: () => {}, mailroom: QUIET,
    onCall: seen.onCall,
  });
  let closedCleanly = false;
  closeServerOnFailure(w.s, server, () => closedCleanly);
  let wakeBeforeStop = 0;
  let serverWakeBeforeStop = 0;
  let pullsBeforeStop = 0;
  try {
    assert.equal(server.on, true, 'set-up: the server is on');
    await w.clock.finish(w.client.initialize(), 'initialize', 200);
    const read = (await w.clock.finish(w.client.call('inbox', w.inboxArgs()), 'inbox call', 200)).content.map((c) => c.text).join('');
    assert.ok(read.includes('BODY-1'), 'set-up: the read returned notice 1');
    await assertLateWakeHolds(w, seen, {
      lineKept: true,
      checkExtra: () => assert.deepEqual(serverQueue.calls, [], 'set-up: the server\'s own waker (no lease) queued nothing'),
    });
    assert.deepEqual(serverQueue.calls, [], 'set-up: the server\'s own waker (no lease) queued nothing');
    wakeBeforeStop = w.q.calls.length;
    serverWakeBeforeStop = serverQueue.calls.length;
    pullsBeforeStop = w.pubsub.calls.length;
  } finally {
    w.client.end();
    await w.clock.finish(server.closed, 'the server to close', Math.max(200, w.pulls() + 200));
    closedCleanly = true;
  }
  await w.clock.runDue();
  assert.equal(w.q.calls.length, wakeBeforeStop, 'no late wake immediately after close');
  assert.equal(serverQueue.calls.length, serverWakeBeforeStop, 'no late server wake immediately after close');
  assert.equal(w.pubsub.calls.length, pullsBeforeStop, 'no late pull immediately after close');
  await watch(w.clock, 100, (passed) => {
    assert.equal(w.q.calls.length, wakeBeforeStop, `no late wake ${passed} ms after close`);
    assert.equal(serverQueue.calls.length, serverWakeBeforeStop, `no late server wake ${passed} ms after close`);
    assert.equal(w.pubsub.calls.length, pullsBeforeStop, `no late pull ${passed} ms after close`);
  });
});
