// A start of the mailroom process that fails later releases the row at once
// and wakes the tool server's standby runner (2026-12-28).
//
// Requirement: openspec/specs/harness-plugins/spec.md "Codex plugin in the
// Codex app" (a tool server holds the lease only while no such process runs;
// scenario "The first tool server of a run"); docs/design.md "The Codex
// mailroom process (2026-12-27)", Start: "A start that fails, and a child that
// ends while the tool server runs, give the row back at once." The second
// review round found that a real launch with a missing executable gives
// 'error' (ENOENT) and 'close' with no 'exit': the claim stayed current and the
// tool server stayed a standby with no mailroom, up to the claim's lifetime.
//
// The interface: the child that startMailroomProcess(token) returns may emit
// 'error' and then 'close' with no 'exit', asynchronously, before
// startCodexToolServer has resolved or after. On the first of 'error', 'exit'
// or 'close', the tool server deletes the row codex-mailroom-process only when
// it still holds that child's token, and wakes its standby runner so that it
// takes the lease at once, not at its next try.
//
// Written from the requirement and the interface only, before the code.
// "At once" is shown with no clock: the runner's acquireEveryMs and takeoverMs
// and the tool server's mailroomProcessEveryMs are ten hours, so no wait of the
// runner can end by itself during the test, and the test then lets a few
// setImmediate turns pass. No network: a fake Google and the test tokens.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PROCESS_KEY, readMailroomProcess, spawnMailroomProcess } from '../../../plugins/codex/scripts/mailroom.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { APP_CODEX, FAST, TOKENS, makeHome, codexStore, within, queueRecorder } from './helpers.js';

const T = { timeout: 60_000 };
const LONG = 10 * 60 * 60 * 1000; // ten hours: no wait of this length ends in a test
const SLOW = { ...FAST, takeoverMs: LONG, acquireEveryMs: LONG };
const HEX = /^[0-9a-f]{16,}$/;

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const rawRow = (store) => store.getState(PROCESS_KEY);
const writeRow = (store, row) => store.setState(PROCESS_KEY, JSON.stringify(row));

// A few turns of the event loop, with no timer.
async function turns(n = 25) {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// A set-up Codex home with its store, no lease held, no row.
function world(t) {
  const s = scratch(t, 'issue146-failed-start-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const ctx = codexStore(s, b.home, { base: Date.now() - MINUTE });
  ctx.lease.release();
  return { s, b, google, ctx };
}

// A tool server on the world's home, initialized; status.resolved turns true
// when startCodexToolServer has resolved. end() closes it (once).
async function toolServer(w, options = {}, status = { resolved: false }) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const starting = startCodexToolServer({
    home: w.b.home,
    env: {},
    parentExecutable: APP_CODEX,
    input,
    output,
    pubsub: w.google.client('tool-server'),
    tokens: TOKENS,
    certs,
    queue: queueRecorder(true).queue,
    wakeEveryMs: 20,
    log: () => {},
    mailroom: SLOW,
    mailroomProcessEveryMs: LONG,
    untoldEveryMs: LONG,
    ...options,
  });
  starting.then(() => { status.resolved = true; }, () => {});
  const server = await starting;
  let ended = null;
  const end = () => {
    if (!ended) {
      client.end();
      ended = within(server.closed, 20_000, 'the tool server to close');
    }
    return ended;
  };
  await client.initialize();
  return { client, server, end, status };
}

// A fake child as spawnMailroomProcess gives one: it has its own 'error'
// listener (as the real one does), so an 'error' it emits never throws here.
function fakeChild(pid = 6100) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  child.on('error', () => {});
  return child;
}

const enoent = () => Object.assign(new Error('spawn /nowhere/node ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn /nowhere/node' });

// A startMailroomProcess stand-in: records each token and the child it gave.
function starter(make = () => fakeChild()) {
  const calls = [];
  return {
    calls,
    start: (token) => {
      const child = make(token);
      calls.push({ token, child });
      return child;
    },
  };
}

test('a child that emits error (ENOENT) and then close with no exit, after the tool server started: the row is released at once and the standby takes the lease at once', T, async (t) => {
  const w = world(t);
  const s = starter();
  const ts = await toolServer(w, { startMailroomProcess: s.start });
  try {
    assert.equal(s.calls.length, 1, 'set-up: the process was started once');
    const [{ token, child }] = s.calls;
    assert.match(token, HEX);
    await turns();
    assert.equal(readMailroomProcess(w.ctx.store)?.token, token, 'set-up: the row holds its token while the child runs');
    assert.equal(ts.server.mailroom.state, 'standby', 'set-up: the tool server is a standby, and no wait of its runner ends by itself');
    assert.equal(holderOf(w.ctx.store), null, 'set-up: nobody holds the lease');

    child.emit('error', enoent());
    child.emit('close', -2, null);
    await turns();
    assert.equal(rawRow(w.ctx.store), null, 'the row is released at once on a failed start (error, then close with no exit)');
    assert.equal(ts.server.mailroom.state, 'active', 'the standby is woken and takes the lease at once, not at its next try');
    assert.notEqual(holderOf(w.ctx.store), null, 'the lease is held');
  } finally {
    await ts.end();
  }
});

test('a child that emits error and close before startCodexToolServer has resolved (the lease not yet assigned): the row is released and the runner takes the lease at once', T, async (t) => {
  const w = world(t);
  const status = { resolved: false };
  let emittedBeforeResolved = null;
  const s = starter(() => {
    const child = fakeChild();
    // A microtask queued during the tool server's start runs before the
    // continuations of its own awaits (a nextTick would run only after the
    // microtask queue has drained, too late).
    queueMicrotask(() => {
      emittedBeforeResolved = status.resolved === false;
      child.emit('error', enoent());
      child.emit('close', -2, null);
    });
    return child;
  });
  const ts = await toolServer(w, { startMailroomProcess: s.start }, status);
  try {
    assert.equal(s.calls.length, 1, 'set-up: the process was started once');
    assert.equal(emittedBeforeResolved, true, 'set-up: the child failed before startCodexToolServer resolved');
    await turns();
    assert.equal(rawRow(w.ctx.store), null, 'the row is released, also when the start failed before the lease was assigned');
    assert.equal(ts.server.mailroom.state, 'active', 'the runner takes the lease at once, not at its next try');
    assert.notEqual(holderOf(w.ctx.store), null, 'the lease is held');
  } finally {
    await ts.end();
  }
});

test('the first of error, exit or close alone releases the row and wakes the standby', T, async (t) => {
  for (const [event, args] of [['error', [enoent()]], ['exit', [1, null]], ['close', [1, null]]]) {
    await t.test(`${event} alone`, async (st) => {
      const w = world(st);
      const s = starter();
      const ts = await toolServer(w, { startMailroomProcess: s.start });
      try {
        await turns();
        const [{ token, child }] = s.calls;
        assert.equal(readMailroomProcess(w.ctx.store)?.token, token, 'set-up: the row holds its token');
        assert.equal(ts.server.mailroom.state, 'standby', 'set-up: a standby');
        child.emit(event, ...args);
        await turns();
        assert.equal(rawRow(w.ctx.store), null, `${event}: the row is released at once`);
        assert.equal(ts.server.mailroom.state, 'active', `${event}: the standby is woken and takes the lease at once`);
      } finally {
        await ts.end();
      }
    });
  }
});

test('after the row was released on error, a later close leaves a row that another token holds by then as it was', T, async (t) => {
  const w = world(t);
  const s = starter();
  const ts = await toolServer(w, { startMailroomProcess: s.start });
  try {
    await turns();
    const [{ child }] = s.calls;
    child.emit('error', enoent());
    await turns();
    assert.equal(rawRow(w.ctx.store), null, 'the row is released at once on error');
    // Another process's claim meanwhile.
    writeRow(w.ctx.store, { token: 'another-process', at: Date.now() });
    const raw = rawRow(w.ctx.store);
    child.emit('close', -2, null);
    await turns();
    assert.equal(rawRow(w.ctx.store), raw, 'the other token\'s row stays as it was');
  } finally {
    await ts.end();
  }
});

test('guard: a row that another token holds when the child fails stays as it was, and the tool server stays a standby', T, async (t) => {
  const w = world(t);
  const s = starter();
  const ts = await toolServer(w, { startMailroomProcess: s.start });
  try {
    await turns();
    const [{ child }] = s.calls;
    writeRow(w.ctx.store, { token: 'another-process', at: Date.now() });
    const raw = rawRow(w.ctx.store);
    child.emit('error', enoent());
    child.emit('close', -2, null);
    await turns();
    assert.equal(rawRow(w.ctx.store), raw, 'the other token\'s row stays as it was');
    assert.equal(ts.server.mailroom.state, 'standby', 'a standby while that row is current');
    assert.equal(holderOf(w.ctx.store), null, 'nobody took the lease');
  } finally {
    await ts.end();
  }
});

test('the real spawnMailroomProcess with an execPath that does not exist (ENOENT, close with no exit): the row is released and the standby takes the lease at once', T, async (t) => {
  const w = world(t);
  const missing = path.join(w.s.dir, 'no-such-folder', 'node');
  let first;
  const happened = new Promise((resolve) => { first = resolve; });
  const events = [];
  const startMailroomProcess = (token) => {
    const child = spawnMailroomProcess({ appServerPid: 4242, token, env: { PATH: '/nonexistent' }, execPath: missing });
    if (!child) {
      first('no child');
      return child;
    }
    for (const event of ['error', 'exit', 'close']) {
      child.once(event, () => {
        events.push(event);
        first(event);
      });
    }
    return child;
  };
  const ts = await toolServer(w, { startMailroomProcess });
  try {
    const firstEvent = await within(happened, 20_000, 'set-up: the failed spawn to report');
    await turns();
    assert.equal(rawRow(w.ctx.store), null, `the row is released at once after the failed start (first event: ${firstEvent}; events: ${events.join(', ')})`);
    assert.equal(ts.server.mailroom.state, 'active', 'the standby takes the lease at once, not at its next try');
    assert.notEqual(holderOf(w.ctx.store), null, 'the lease is held');
  } finally {
    await ts.end();
  }
});
