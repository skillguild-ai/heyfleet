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
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../../core/store.js';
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

// ============================================================ a failed start under a busy store
//
// The second review of the change (2026-12-28) found that the row is given
// back only on the first of the child's events: when that one try meets a busy
// store, the row stays until it runs out, and the standby waits that long. The
// interface these tests are written against: startCodexToolServer takes
// later(ms, fn), which runs fn once after ms and gives a function that cancels
// it (left out: an unref'd setTimeout), releaseRetryMs (left out 1000) and
// releaseTries (left out 30). On each of the child's 'error', 'exit' and
// 'close', until the clean-up is done, the tool server tries to give the row
// back, deleting it only when it holds that child's token. The clean-up is done
// when a try did not throw (the row is gone, or another token holds it). A try
// that throws (a busy store) schedules one retry with later(releaseRetryMs, ...),
// up to releaseTries tries in all; the next event tries again too. Once done,
// it wakes the standby once and cancels a retry still pending.
//
// The busy store is a second connection that holds BEGIN IMMEDIATE, and the
// tool server's own connection waits for no lock (PRAGMA busy_timeout = 0), so
// a try meets the lock and throws at once. No retry runs by itself: the test
// runs the function that later() was given.

const RETRY_MS = 1234;
const TRIES = 4;

// A later() stand-in: records each call; nothing runs unless the test runs it.
function laterRecorder() {
  const calls = [];
  const later = (ms, fn) => {
    const call = { ms, fn, cancelled: false, ran: false };
    calls.push(call);
    return () => { call.cancelled = true; };
  };
  const run = (call) => {
    call.ran = true;
    call.fn();
  };
  return { calls, later, run, pending: () => calls.filter((c) => !c.ran && !c.cancelled) };
}

// A second connection to the store that holds the write lock until commit().
function lockStore(w) {
  const db = new DatabaseSync(w.ctx.file);
  const commit = () => {
    if (db.isTransaction) db.exec('COMMIT');
  };
  w.s.onCleanup(() => {
    try {
      commit();
    } finally {
      db.close();
    }
  });
  return {
    db,
    take: () => db.exec('BEGIN IMMEDIATE'),
    commit,
  };
}

// The tool server's own connection meets the lock at once instead of waiting.
function noWait(ts) {
  ts.server.mailroom.lease.store.db.exec('PRAGMA busy_timeout = 0');
}

const RETRY_OPTIONS = (l, s) => ({ startMailroomProcess: s.start, later: l.later, releaseRetryMs: RETRY_MS, releaseTries: TRIES });

test('the reviewer\'s case: the child\'s error meets a busy store; once the lock is gone, its close gives the row back and the standby takes the lease at once', T, async (t) => {
  const w = world(t);
  const s = starter();
  const l = laterRecorder();
  const ts = await toolServer(w, RETRY_OPTIONS(l, s));
  const lock = lockStore(w);
  try {
    await turns();
    const [{ token, child }] = s.calls;
    assert.equal(readMailroomProcess(w.ctx.store)?.token, token, 'set-up: the row holds its token');
    assert.equal(ts.server.mailroom.state, 'standby', 'set-up: a standby');
    noWait(ts);
    lock.take();
    child.emit('error', enoent());
    await turns();
    assert.equal(readMailroomProcess(w.ctx.store)?.token, token, 'set-up: the busy store kept the row at the error');
    lock.commit();
    child.emit('close', -2, null);
    await turns();
    assert.equal(rawRow(w.ctx.store), null, 'the close after the error tries again and gives the row back (the error\'s try met a busy store)');
    assert.equal(ts.server.mailroom.state, 'active', 'the standby is woken and takes the lease at once');
    assert.notEqual(holderOf(w.ctx.store), null, 'the lease is held');
    assert.deepEqual(l.pending(), [], 'no retry is left pending once the row is given back (the error\'s retry is cancelled)');
  } finally {
    lock.commit();
    await ts.end();
  }
});

test('with no close after the busy error, the retry that later() was given, run once the lock is gone, gives the row back and wakes the standby; it was asked for releaseRetryMs', T, async (t) => {
  const w = world(t);
  const s = starter();
  const l = laterRecorder();
  const ts = await toolServer(w, RETRY_OPTIONS(l, s));
  const lock = lockStore(w);
  try {
    await turns();
    const [{ token, child }] = s.calls;
    assert.equal(ts.server.mailroom.state, 'standby', 'set-up: a standby');
    noWait(ts);
    lock.take();
    child.emit('error', enoent());
    await turns();
    lock.commit();
    await turns();
    assert.equal(readMailroomProcess(w.ctx.store)?.token, token, 'the row stays until the retry runs (no retry runs by itself here)');
    assert.equal(l.calls.length, 1, `one retry is scheduled with later() after the try that met a busy store (got ${l.calls.length})`);
    assert.equal(l.calls[0].ms, RETRY_MS, 'the retry is asked for releaseRetryMs');
    assert.equal(ts.server.mailroom.state, 'standby', 'still a standby before the retry');
    l.run(l.calls[0]);
    await turns();
    assert.equal(rawRow(w.ctx.store), null, 'the retry gives the row back');
    assert.equal(ts.server.mailroom.state, 'active', 'the retry wakes the standby, which takes the lease at once');
    assert.equal(l.calls.length, 1, 'no further retry once the row is given back');
  } finally {
    lock.commit();
    await ts.end();
  }
});

test('the retries are bounded: with the lock never gone, they stop after releaseTries tries in all, and the row is left to run out', T, async (t) => {
  const w = world(t);
  const s = starter();
  const l = laterRecorder();
  const ts = await toolServer(w, RETRY_OPTIONS(l, s));
  const lock = lockStore(w);
  try {
    await turns();
    const [{ token, child }] = s.calls;
    noWait(ts);
    lock.take();
    child.emit('error', enoent()); // the first try
    await turns();
    // Each retry that runs and meets the lock again schedules the next one,
    // until the tries in all reach releaseTries. 3 * TRIES stops a loop that
    // never ends.
    for (let i = 0; i < 3 * TRIES; i += 1) {
      const [next] = l.pending();
      if (!next) break;
      l.run(next);
      await turns();
    }
    assert.equal(l.calls.length, TRIES - 1, `the event's try and ${TRIES - 1} retries make ${TRIES} tries in all, then no more is scheduled (got ${l.calls.length} retries)`);
    assert.ok(l.calls.every((c) => c.ms === RETRY_MS), 'each retry asked for releaseRetryMs');
    assert.deepEqual(l.pending(), [], 'nothing left pending after the last try');
    lock.commit();
    await turns();
    assert.equal(readMailroomProcess(w.ctx.store)?.token, token, 'the row is left to run out');
    assert.equal(ts.server.mailroom.state, 'standby', 'still a standby while the row is current');
  } finally {
    lock.commit();
    await ts.end();
  }
});

test('every try checks the token: a row that another token holds by the time of the retry stays as it was, and the clean-up is done (no further retry)', T, async (t) => {
  const w = world(t);
  const s = starter();
  const l = laterRecorder();
  const ts = await toolServer(w, RETRY_OPTIONS(l, s));
  const lock = lockStore(w);
  try {
    await turns();
    const [{ child }] = s.calls;
    noWait(ts);
    lock.take();
    child.emit('error', enoent());
    await turns();
    assert.equal(l.calls.length, 1, `set-up: a retry is scheduled after the busy try (got ${l.calls.length})`);
    // Another process's claim, written under the lock that the tool server met.
    lock.db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(PROCESS_KEY, JSON.stringify({ token: 'another-process', at: Date.now() }));
    lock.commit();
    const raw = rawRow(w.ctx.store);
    assert.equal(JSON.parse(raw).token, 'another-process', 'set-up: another token holds the row');
    l.run(l.calls[0]);
    await turns();
    assert.equal(rawRow(w.ctx.store), raw, 'the retry leaves the other token\'s row as it was');
    assert.equal(l.calls.length, 1, 'the clean-up is done: no further retry');
    child.emit('close', -2, null);
    await turns();
    assert.equal(rawRow(w.ctx.store), raw, 'a later close leaves it as it was too');
    assert.equal(l.calls.length, 1, 'and schedules nothing');
    assert.equal(ts.server.mailroom.state, 'standby', 'a standby while that row is current');
  } finally {
    lock.commit();
    await ts.end();
  }
});

test('a child that fails before the lease is assigned, while the store is busy, is retried too: the retry gives the row back and the runner takes the lease; the store of that try is opened through openStoreFile, which waits for no lock here', T, async (t) => {
  const w = world(t);
  const l = laterRecorder();
  const lock = lockStore(w);
  const open = wrappedOpen();
  let emitted = false;
  let atError = null;
  let laterAtError = null;
  const s = starter(() => {
    const child = fakeChild();
    // In a microtask of the tool server's start, before the lease exists
    // (see the test above that emits before startCodexToolServer resolved).
    // The try on a store opened for it through openStoreFile meets the lock at
    // its open, which waits for no lock here (busyTimeoutMs 0) and throws.
    queueMicrotask(() => {
      lock.take();
      const before = open.calls.length;
      try {
        child.emit('error', enoent());
      } finally {
        lock.commit();
      }
      atError = open.calls.slice(before);
      laterAtError = l.calls.length;
      emitted = true;
    });
    return child;
  });
  const ts = await toolServer(w, { ...RETRY_OPTIONS(l, s), openStoreFile: open.openStoreFile });
  try {
    assert.equal(emitted, true, 'set-up: the child failed during the start');
    assert.ok(atError.length >= 1, `the try at the error, before the lease, calls openStoreFile (calls at the error: ${atError.length})`);
    assert.ok(atError.some((call) => call.error !== null), `that open meets the held lock and throws (errors: ${JSON.stringify(atError.map((call) => call.error?.message ?? null))})`);
    assert.equal(laterAtError, 1, `the try threw at once and scheduled one retry while the lock was still held (got ${laterAtError})`);
    await turns();
    const [{ token }] = s.calls;
    assert.equal(readMailroomProcess(w.ctx.store)?.token, token, 'set-up: the busy store kept the row at the error');
    assert.equal(l.calls.length, 1, `one retry is scheduled after the busy try before the lease was assigned (got ${l.calls.length})`);
    assert.equal(l.calls[0].ms, RETRY_MS, 'asked for releaseRetryMs');
    l.run(l.calls[0]);
    await turns();
    assert.equal(rawRow(w.ctx.store), null, 'the retry gives the row back');
    assert.equal(ts.server.mailroom.state, 'active', 'the runner is woken and takes the lease at once');
  } finally {
    lock.commit();
    await ts.end();
  }
});

// ============================================================ a start that fails at once, and the cap
//
// The second review (2026-12-28): a startMailroomProcess that returns null or
// throws gave the row back with one try only, so a busy store left the claim
// current and the standby waiting; and the cap of releaseTries stopped only
// the scheduling, so a late event still tried. The interface: such a start
// goes through the same clean-up as an 'error', 'exit' or 'close' (retried
// with later when the store is busy, the standby woken when it is done), and
// releaseTries caps all tries, those of events included: once reached,
// nothing more is tried. The tool server's own stores (the one at its start,
// and one for a clean-up or a confirm before the lease) are opened through
// openStoreFile(file, options).

// An openStoreFile that opens with core's openStore and waits for no lock,
// also at the open itself, which takes the write lock for its schema
// (busyTimeoutMs 0). It records each call (with its options and the error of
// an open that threw), each store opened, and calls onClose(store) once each
// closes.
function wrappedOpen(onClose = () => {}) {
  const opened = [];
  const calls = [];
  const openStoreFile = (file, options) => {
    const call = { file, options, error: null };
    calls.push(call);
    let store;
    try {
      store = openStore(file, { ...options, busyTimeoutMs: 0 });
    } catch (error) {
      call.error = error;
      throw error;
    }
    opened.push(store);
    const close = store.close.bind(store);
    store.close = () => {
      try {
        return close();
      } finally {
        onClose(store);
      }
    };
    return store;
  };
  return { opened, calls, openStoreFile };
}

for (const [how, fail] of [
  ['returns null', () => null],
  ['throws', () => {
    throw enoent();
  }],
]) {
  test(`a startMailroomProcess that ${how} while the store is busy: the row is given back through the clean-up, retried with later() once the lock is gone, and the standby is woken`, T, async (t) => {
    const w = world(t);
    const l = laterRecorder();
    const lock = lockStore(w);
    let locked = false;
    // The lock is let go once the tool server closes a store of its own after
    // the failed start (the try at the failed start has met it by then), and
    // at the latest before the next turn, so that core's own store opens.
    const open = wrappedOpen(() => {
      if (locked) {
        lock.commit();
        locked = false;
      }
    });
    const calls = [];
    const startMailroomProcess = (token) => {
      calls.push(token);
      lock.take();
      locked = true;
      queueMicrotask(() => {
        if (locked) {
          lock.commit();
          locked = false;
        }
      });
      return fail();
    };
    const ts = await toolServer(w, {
      startMailroomProcess, later: l.later, releaseRetryMs: RETRY_MS, releaseTries: TRIES, openStoreFile: open.openStoreFile,
    });
    try {
      assert.equal(calls.length, 1, 'set-up: the process was started once');
      await turns();
      assert.equal(readMailroomProcess(w.ctx.store)?.token, calls[0], 'set-up: the busy store kept the row at the failed start');
      assert.equal(l.calls.length, 1, `a retry is scheduled with later() after the busy try (got ${l.calls.length})`);
      assert.equal(l.calls[0].ms, RETRY_MS, 'asked for releaseRetryMs');
      assert.equal(ts.server.mailroom.state, 'standby', 'a standby while the row stands');
      l.run(l.calls[0]);
      await turns();
      assert.equal(rawRow(w.ctx.store), null, 'the retry gives the row back');
      assert.equal(ts.server.mailroom.state, 'active', 'the standby is woken and takes the lease at once');
    } finally {
      lock.commit();
      await ts.end();
    }
  });
}

test('the cap counts the tries of events too: after releaseTries tries in all (events and retries), a late close tries nothing, nothing is scheduled, and the row stays', T, async (t) => {
  const w = world(t);
  const s = starter();
  const l = laterRecorder();
  const ts = await toolServer(w, RETRY_OPTIONS(l, s));
  const lock = lockStore(w);
  try {
    await turns();
    const [{ token, child }] = s.calls;
    noWait(ts);
    lock.take();
    child.emit('error', enoent()); // try 1
    await turns();
    child.emit('exit', 1, null); // try 2
    await turns();
    // Tries 3 and 4: the retries pending now.
    for (let i = 0; i < 3 * TRIES; i += 1) {
      const [next] = l.pending();
      if (!next) break;
      l.run(next);
      await turns();
    }
    assert.deepEqual(l.pending(), [], 'set-up: nothing pending once the tries ran out');
    const scheduled = l.calls.length;
    assert.equal(scheduled, TRIES - 1, `each try but the last scheduled one retry: ${TRIES} tries in all, two of them at events (got ${scheduled} scheduled)`);
    lock.commit();
    child.emit('close', 1, null); // after the cap
    await turns();
    assert.equal(readMailroomProcess(w.ctx.store)?.token, token, 'a late close tries nothing: the row is left to run out');
    assert.equal(l.calls.length, scheduled, 'and schedules nothing');
    assert.equal(ts.server.mailroom.state, 'standby', 'still a standby while the row is current');
  } finally {
    lock.commit();
    await ts.end();
  }
});
