// Tests of the Codex mailroom's background process, in this process:
// plugins/codex/scripts/mailroom.js (the row, its claim and release, the look
// at the app-server, startCodexMailroom, spawnMailroomProcess) and how
// startCodexToolServer starts the process and stays a standby beside it.
// Requirement: openspec/changes/codex-mailroom-lives-with-the-app
//   (specs/harness-plugins/spec.md "Codex plugin in the Codex app", scenarios
//   "The mailroom outlives the chats", "The first tool server of a run", "The
//   process run by hand", "Two tool servers start at once", "The app quits or
//   its app-server ends", "The background process stops by itself", "A plugin
//   update while the background process runs", "Inside Orca", "Started through
//   Orca computer use", "Queue outcome unknown on signal, output overflow or
//   server close"; specs/message-delivery/spec.md "Codex mailroom process
//   stops"); design.md "How it works" and its decisions (2026-12-27: the app
//   unloads a chat after 3 hours off screen, and its tool server with it;
//   the first review round asked that only a tool server can start the
//   process, that the row keeps only a token and a time, and that the tool
//   servers stay standbys from the first one on).
//
// Written from the requirement and the public interface only, before the code.
// No network, no live app: a fake Google (test/core/helpers/google.js), the
// test tokens, a stand-in queue, no opener, stand-ins for `alive` and
// `lookUp`, and a fake spawn. Every home is a scratch folder under <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import {
  PROCESS_KEY,
  PROCESS_RENEW_MS,
  PROCESS_STALE_MS,
  readMailroomProcess,
  mailroomProcessRunning,
  claimMailroomProcess,
  releaseMailroomProcess,
  lookUpProcess,
  isAppServer,
  startCodexMailroom,
  spawnMailroomProcess,
} from '../../../plugins/codex/scripts/mailroom.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { lines as wakeLines } from './wake-lines.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { attemptCount, listUnread } from '../../../core/notices.js';
import { openStore } from '../../../core/store.js';
import { scratch, requireProcessList } from '../../core/helpers/procs.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch, pullsOut } from '../../core/fixtures/held-watch.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  APP_CODEX, FAST, TOKENS, makeHome, codexStore, setIdentity, queueRecorder, unreadLine,
  listTree, pluginDir, scriptsDir, transcript, hookInput,
} from './helpers.js';

const APP_PID = 4242; // the stand-in app-server's pid (never looked at: `alive` and `lookUp` are stand-ins)
const SOON = 5000;
const TIMEOUT = { timeout: 30_000 };
const STARTED = 'Sun Dec 27 09:00:00 2026';
// What lookUp gives for the app's own app-server.
const APP_LOOK = Object.freeze({ executable: APP_CODEX, args: [APP_CODEX, 'app-server', '--analytics-default-enabled'], startedAt: STARTED });
const HEX = /^[0-9a-f]{16,}$/;

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const rawRow = (store) => store.getState(PROCESS_KEY);
const rowKeys = (store) => Object.keys(JSON.parse(rawRow(store))).sort();
const writeRow = (store, row) => store.setState(PROCESS_KEY, JSON.stringify(row));
const deleteRow = (store) => store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY);
const pulls = (client, sub) => client.calls.filter((c) => c.op === 'pull' && (sub === undefined || c.sub === sub)).length;

// A lookUp stand-in: gives answers[i] for its i-th call (a function is called
// with the pid), then `rest`. Records each pid it was asked about.
function looks(answers = [], rest = APP_LOOK) {
  const calls = [];
  const lookUp = (pid) => {
    calls.push(pid);
    const answer = calls.length <= answers.length ? answers[calls.length - 1] : rest;
    return typeof answer === 'function' ? answer(pid) : answer;
  };
  return { calls, lookUp };
}

// Best-effort SQLite handle cleanup reserved for failed, hung, or unsettled
// shutdowns so scratch removal never hits an open handle.
function closeLeaseQuietly(lease) {
  if (!lease) return;
  try {
    lease.release();
  } catch {
    // already closed or released
  }
  try {
    lease.store?.close();
  } catch {
    // already closed
  }
}

// Tracks a handle or server lease across shutdown: clean shutdowns assert the
// store closed without silently closing it; failed or unsettled shutdowns run
// rescue cleanup so no handle survives teardown.
function trackShutdown(s, lease, label) {
  const entry = { lease, settled: false, failed: false, label };
  if (lease) {
    s.onCleanup(() => {
      if (entry.settled && !entry.failed) {
        assert.equal(entry.lease.store?.db?.isOpen ?? false, false, `${entry.label}: store closed cleanly after shutdown`);
      } else {
        closeLeaseQuietly(entry.lease);
      }
    });
  }
  return entry;
}

// Tracks settlement of a promise without setting any real timer.
function trackSettled(promise) {
  let settled = false;
  const mark = () => { settled = true; };
  Promise.resolve(promise).then(mark, mark);
  return () => settled;
}

// A set-up Codex home with its store (no lease held), chats holding names,
// and notices seeded as if pulled, all on a held clock (installed before any
// store, fake Google client, lease, mailroom, or tool server is created).
// start() runs startCodexMailroom on it with test defaults; its token, unless
// given, is claimed first, as a tool server does. stopAll() stops every handle
// it gave with a tight fake-clock bound.
async function world(t, { chats = [], notices = [] } = {}) {
  const s = scratch(t, 'issue121-mr-');
  const clock = heldClock(t, T0);
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  const outs = [];
  const rawClient = google.client;
  google.client = (label, hooks) => {
    const c = rawClient(label, hooks);
    outs.push(pullsOut(c, 20));
    return c;
  };
  const stopLimitMs = () => Math.min(250, Math.max(50, ...outs.map((out) => out() + 50)));
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  for (const [chat, bot] of chats) await setIdentity(ctx.store, chat, bot);
  const seeded = notices.length > 0 ? await ctx.seed(notices, { now: base + 1000 }) : [];
  ctx.lease.release(); // the process's mailroom can take the lease at once
  const handles = [];
  const trackLease = (lease, label) => trackShutdown(s, lease, label);
  const start = async (options = {}) => {
    const token = 'token' in options ? options.token : claimMailroomProcess(ctx.store);
    const handle = await startCodexMailroom({
      home: b.home,
      env: {},
      appServerPid: APP_PID,
      lookUp: () => APP_LOOK,
      alive: () => true,
      watchEveryMs: 20,
      lookCloserMs: 30,
      renewMs: 50,
      pubsub: google.client('background'),
      tokens: TOKENS,
      certs,
      queue: queueRecorder(true).queue,
      opener: null,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: FAST,
      ...options,
      token,
    });
    const entry = trackLease(handle.mailroom?.lease, 'mailroom');
    handle.ended.then(() => {
      entry.settled = true;
    }, () => {
      entry.failed = true;
    });
    handles.push({ handle, entry });
    return handle;
  };
  const stopAll = async () => {
    const settledNow = new Set();
    try {
      await clock.finish(
        Promise.all(handles.map(async ({ handle, entry }) => {
          await handle.stop();
          settledNow.add(entry);
        })),
        'all handles to stop',
        stopLimitMs(),
      );
      for (const entry of settledNow) entry.settled = true;
    } catch (error) {
      for (const { entry } of handles) {
        if (!settledNow.has(entry)) entry.failed = true;
      }
      throw error;
    }
  };
  return { s, clock, b, google, ctx, seeded, start, stopAll, handles, trackLease, stopLimitMs };
}

// A Codex tool server on the world's home, initialized; end() closes it (once).
async function toolServer(w, options = {}) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startCodexToolServer({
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
    mailroom: FAST,
    ...options,
  });
  const entry = w.trackLease(server.mailroom?.lease, 'tool server');
  let ended = null;
  const end = () => {
    if (!ended) {
      client.end();
      ended = w.clock.finish(server.closed, 'the tool server to close', w.stopLimitMs()).then(
        () => {
          entry.settled = true;
        },
        (error) => {
          entry.failed = true;
          throw error;
        },
      );
    }
    return ended;
  };
  try {
    await w.clock.finish(client.initialize(), 'tool server initialize', 200);
  } catch (error) {
    client.end();
    try {
      await w.clock.finish(server.closed, 'tool server close after failed initialize', w.stopLimitMs());
      entry.settled = true;
    } catch {
      entry.failed = true;
    }
    throw error;
  }
  return { client, server, end };
}

// A fake child process, as spawnMailroomProcess gives one.
function fakeChild(pid = 6100) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

// A startMailroomProcess stand-in: records each call (its arguments, the time,
// and the row as it was during the call) and gives what fn gives, by default a
// fake child that stays up.
function starter(w, fn = () => fakeChild()) {
  const calls = [];
  return {
    calls,
    start: (...args) => {
      calls.push({ args, at: Date.now(), row: rawRow(w.ctx.store) });
      return fn(...args);
    },
  };
}

// A startMailroomProcess that starts the background run in this process with
// the token it is given (startCodexMailroom, as the real script would), and
// gives a fake child that exits when that run has ended.
function backgroundStarter(w, options = {}) {
  const calls = [];
  const runs = [];
  const start = (token) => {
    calls.push({ token, at: Date.now(), row: rawRow(w.ctx.store) });
    const child = fakeChild(6200 + calls.length);
    const run = { token, child, handle: null, error: null };
    run.ready = w.start({ pubsub: w.google.client(`background-${calls.length}`), ...options, token }).then(
      (handle) => {
        run.handle = handle;
        handle.ended.then(() => child.emit('exit', 0, null));
        return handle;
      },
      (error) => {
        run.error = error;
        child.emit('exit', 1, null);
        throw error;
      },
    );
    run.ready.catch(() => {});
    runs.push(run);
    return child;
  };
  return { calls, runs, start };
}

// ============================================================ the row

// The variable that carried the token before 2026-12-28; the token now goes
// over the IPC channel of the launch, never in the environment.
const OLD_TOKEN_VAR = 'HEYFLEET_CODEX_MAILROOM_TOKEN';

test('PROCESS_KEY and the times are those of the design: codex-mailroom-process, 15 s and 45 s', () => {
  assert.equal(PROCESS_KEY, 'codex-mailroom-process');
  assert.equal(PROCESS_RENEW_MS, 15_000);
  assert.equal(PROCESS_STALE_MS, 45_000);
});

test('readMailroomProcess: null with no row or an unreadable one, else { token, at }', TIMEOUT, async (t) => {
  const w = await world(t);
  assert.equal(readMailroomProcess(w.ctx.store), null, 'no row');
  w.ctx.store.setState(PROCESS_KEY, '{not json');
  assert.equal(readMailroomProcess(w.ctx.store), null, 'unreadable');
  writeRow(w.ctx.store, { token: 'ab12', at: 1_000_000 });
  assert.deepEqual(readMailroomProcess(w.ctx.store), { token: 'ab12', at: 1_000_000 });
  // A row of the first build of this change, with more in it: its token and time are read.
  writeRow(w.ctx.store, { pid: 11, token: 'cd34', version: '0.5.2', appServer: 22, at: 2_000_000 });
  const old = readMailroomProcess(w.ctx.store);
  assert.equal(old.token, 'cd34');
  assert.equal(old.at, 2_000_000);
});

test('mailroomProcessRunning: true only for a row whose at is less than staleMs away from now, before or after', TIMEOUT, async (t) => {
  const w = await world(t);
  const store = w.ctx.store;
  const now = 5_000_000;
  const staleMs = 1000;
  assert.equal(mailroomProcessRunning(store, { now, staleMs }), false, 'no row');
  store.setState(PROCESS_KEY, 'garbage');
  assert.equal(mailroomProcessRunning(store, { now, staleMs }), false, 'unreadable row');
  const at = (value) => writeRow(store, { token: 'ef56', at: value });
  for (const [value, expected, what] of [
    [now, true, 'at now'],
    [now - staleMs + 1, true, 'just under staleMs before'],
    [now - staleMs, false, 'staleMs before'],
    [now - 10 * staleMs, false, 'long before'],
    [now + staleMs - 1, true, 'just under staleMs after (a clock set back)'],
    [now + staleMs, false, 'staleMs after'],
  ]) {
    at(value);
    assert.equal(mailroomProcessRunning(store, { now, staleMs }), expected, what);
  }
  at(Date.now());
  assert.equal(mailroomProcessRunning(store), true, 'default: a row of now');
  at(Date.now() - PROCESS_STALE_MS - 1000);
  assert.equal(mailroomProcessRunning(store), false, 'default: a row older than 45 s');
  at(Date.now() - PROCESS_STALE_MS + 10_000);
  assert.equal(mailroomProcessRunning(store), true, 'default: a row 35 s old');
});

test('claimMailroomProcess writes { token, at: now } with a new random hex token when no current row exists, else gives null and writes nothing', TIMEOUT, async (t) => {
  const w = await world(t);
  const store = w.ctx.store;
  const now = 7_000_000;
  const staleMs = 1000;
  const first = claimMailroomProcess(store, { now, staleMs });
  assert.match(first, HEX, 'a hex token');
  assert.deepEqual(JSON.parse(rawRow(store)), { token: first, at: now }, 'the row holds only the token and the time');

  const raw = rawRow(store);
  assert.equal(claimMailroomProcess(store, { now: now + 1, staleMs }), null, 'a current row: null');
  assert.equal(claimMailroomProcess(store, { now: now - staleMs + 1, staleMs }), null, 'current before as well');
  assert.equal(rawRow(store), raw, 'and nothing written');

  const second = claimMailroomProcess(store, { now: now + staleMs, staleMs });
  assert.match(second, HEX, 'a stale row is claimed again');
  assert.notEqual(second, first, 'with a new token');
  assert.deepEqual(JSON.parse(rawRow(store)), { token: second, at: now + staleMs });

  writeRow(store, { token: 'future', at: now + 100 * staleMs });
  const third = claimMailroomProcess(store, { now, staleMs });
  assert.match(third, HEX, 'a row far in the future is stale too');
  assert.deepEqual(JSON.parse(rawRow(store)), { token: third, at: now });

  store.setState(PROCESS_KEY, 'garbage');
  assert.match(claimMailroomProcess(store, { now, staleMs }), HEX, 'an unreadable row is claimed');

  // An older build's current row (with more in it) is a running process: not claimed.
  writeRow(store, { pid: 777, token: 'older-process', version: '0.5.2', appServer: APP_PID, at: Date.now() });
  const older = rawRow(store);
  assert.equal(claimMailroomProcess(store), null, 'defaults: an older build\'s current row');
  assert.equal(rawRow(store), older);

  // Defaults: Date.now() and 45 s.
  deleteRow(store);
  const before = Date.now();
  const fresh = claimMailroomProcess(store);
  const row = JSON.parse(rawRow(store));
  assert.equal(row.token, fresh);
  assert.ok(row.at >= before && row.at <= Date.now(), 'at is now');
});

test('claimMailroomProcess: two connections to the same store, one after the other, give exactly one token', TIMEOUT, async (t) => {
  const w = await world(t);
  const other = openStore(w.ctx.file);
  w.s.onCleanup(() => other.close());
  const tokens = [claimMailroomProcess(w.ctx.store), claimMailroomProcess(other)];
  assert.equal(tokens.filter((x) => x !== null).length, 1, `exactly one claim: ${JSON.stringify(tokens)}`);
});

test('releaseMailroomProcess deletes the row only when it holds this token', TIMEOUT, async (t) => {
  const w = await world(t);
  const store = w.ctx.store;
  assert.equal(releaseMailroomProcess(store, 'abcd'), false, 'no row');
  const token = claimMailroomProcess(store);
  const raw = rawRow(store);
  assert.equal(releaseMailroomProcess(store, 'not-the-token'), false, 'another token');
  assert.equal(rawRow(store), raw, 'the row stays');
  assert.equal(releaseMailroomProcess(store, token), true, 'its token');
  assert.equal(rawRow(store), null, 'the row is gone');
  assert.equal(releaseMailroomProcess(store, token), false, 'a second release');
});

// ============================================================ the look at the app-server

test('isAppServer: only the app\'s bundled codex, with the word app-server, and a start time', () => {
  assert.equal(isAppServer(APP_LOOK), true, 'the app-server');
  assert.equal(isAppServer({ ...APP_LOOK, executable: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex' }), true, 'a codex deeper in codex-cli');
  for (const [what, look] of [
    ['null', null],
    ['a helper in the bundle', { ...APP_LOOK, executable: '/Applications/ChatGPT.app/Contents/Helpers/x', args: ['/Applications/ChatGPT.app/Contents/Helpers/x', 'app-server'] }],
    ['the app itself', { ...APP_LOOK, executable: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' }],
    ['a terminal codex', { ...APP_LOOK, executable: '/opt/homebrew/bin/codex' }],
    ['a relative path', { ...APP_LOOK, executable: 'ChatGPT.app/Contents/Resources/codex-cli/codex' }],
    ['a path with ..', { ...APP_LOOK, executable: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/../codex-cli/codex' }],
    ['the bundled codex as exec-server', { ...APP_LOOK, args: [APP_CODEX, 'exec-server'] }],
    ['the bundled codex as queue', { ...APP_LOOK, args: [APP_CODEX, 'queue', '--thread', 'x'] }],
    ['app-server only inside a word', { ...APP_LOOK, args: [APP_CODEX, '--app-server'] }],
    ['app-server only as the executable name', { ...APP_LOOK, args: ['/x/app-server'] }],
    ['no args', { ...APP_LOOK, args: [] }],
    ['args not an array', { ...APP_LOOK, args: 'codex app-server' }],
    ['an empty start time', { ...APP_LOOK, startedAt: '' }],
    ['no start time', { executable: APP_CODEX, args: [APP_CODEX, 'app-server'] }],
  ]) {
    assert.equal(isAppServer(look), false, what);
  }
});

test('lookUpProcess: this process gives its executable, its words and a start time; a pid that is not running gives null', { skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  requireProcessList({ tool: 'ps', pids: [process.pid] });
  const look = lookUpProcess(process.pid);
  assert.ok(look, 'a look');
  assert.equal(typeof look.executable, 'string');
  assert.ok(look.executable.length > 0);
  assert.ok(Array.isArray(look.args) && look.args.length > 0, 'args is a list of words');
  assert.ok(look.args.every((word) => typeof word === 'string' && !/\s/.test(word)), `words with no white space: ${JSON.stringify(look.args)}`);
  assert.ok(look.args.some((word) => word.endsWith('mailroom-process.test.js')), `the test file is one of its words: ${JSON.stringify(look.args)}`);
  assert.equal(typeof look.startedAt, 'string');
  assert.ok(look.startedAt.length > 0);
  assert.deepEqual(lookUpProcess(process.pid).startedAt, look.startedAt, 'the same start time when looked at again');
  for (const pid of [0, -1, 1.5, 2 ** 31 - 2]) assert.equal(lookUpProcess(pid), null, `pid ${pid}`);
});

// ============================================================ the gate and the claim

test('the gate off: an Orca variable, no app-server pid, no token, a failed look, or a look that is not the app-server, opens nothing; the launch variables of computer use keep it on', TIMEOUT, async (t) => {
  const s = scratch(t, 'issue121-mr-');
  const clock = heldClock(t, T0);
  const google = fakeGoogle({ emptyWaitMs: 20 });
  const outs = [];
  const rawClient = google.client;
  google.client = (label, hooks) => {
    const c = rawClient(label, hooks);
    outs.push(pullsOut(c, 20));
    return c;
  };
  const stopLimitMs = () => Math.min(250, Math.max(50, ...outs.map((out) => out() + 50)));
  const set = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  google.addSubscription(`inbox-${set.id}`);
  google.addSubscription(`dir-${set.id}`);
  const helper = '/Applications/ChatGPT.app/Contents/Helpers/x';
  // [name, env, appServerPid, token, lookUp answer, lookUp must not be asked]
  const off = [
    ['under Orca', { ORCA_AGENT_SESSION_ID: 'x' }, APP_PID, 'ab12', APP_LOOK, true],
    ['an empty Orca variable', { ORCA_X: '' }, APP_PID, 'ab12', APP_LOOK, true],
    ['computer-use variables beside another Orca one', { ORCA_COMPUTER_SESSION: '1', ORCA_TERMINAL_ID: 't' }, APP_PID, 'ab12', APP_LOOK, true],
    ['no app-server pid', {}, undefined, 'ab12', APP_LOOK, true],
    ['app-server pid 0', {}, 0, 'ab12', APP_LOOK, true],
    ['app-server pid negative', {}, -5, 'ab12', APP_LOOK, true],
    ['app-server pid not an integer', {}, 1.5, 'ab12', APP_LOOK, true],
    ['app-server pid a string', {}, '4242', 'ab12', APP_LOOK, true],
    ['no token', {}, APP_PID, undefined, APP_LOOK, false],
    ['a token that is not a string', {}, APP_PID, 1234, APP_LOOK, false],
    ['the look fails at the start', {}, APP_PID, 'ab12', null, false],
    ['a helper in the bundle', {}, APP_PID, 'ab12', { executable: helper, args: [helper, 'app-server'], startedAt: STARTED }, false],
    ['the bundled codex without app-server', {}, APP_PID, 'ab12', { ...APP_LOOK, args: [APP_CODEX, 'exec-server'] }, false],
    ['a terminal codex', {}, APP_PID, 'ab12', { ...APP_LOOK, executable: '/opt/homebrew/bin/codex' }, false],
    ['no start time', {}, APP_PID, 'ab12', { ...APP_LOOK, startedAt: '' }, false],
  ];
  for (const [name, env, appServerPid, token, answer, notAsked] of off) {
    const before = listTree(set.home);
    const pubsub = google.client(name);
    const q = queueRecorder(true);
    const l = looks([], answer);
    const handle = await startCodexMailroom({
      home: set.home, env, appServerPid, token, lookUp: l.lookUp, alive: () => true, watchEveryMs: 20, lookCloserMs: 30, renewMs: 50,
      pubsub, tokens: TOKENS, certs, queue: q.queue, opener: null, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
    });
    const entry = trackShutdown(s, handle.mailroom?.lease, name);
    try {
      assert.equal(handle.on, false, `${name}: on`);
      assert.equal(handle.running, false, `${name}: running`);
      assert.equal(handle.reason, 'off', `${name}: reason`);
      assert.ok(!handle.mailroom, `${name}: no mailroom`);
      assert.equal(await clock.finish(handle.ended, `${name}: ended`, 200), 'off', `${name}: ended at once with its reason`);
      await watch(clock, 60, () => {
        assert.equal(pubsub.calls.length, 0, `${name}: no Google call`);
        assert.deepEqual(q.calls, [], `${name}: no wake`);
      });
    } finally {
      try {
        await clock.finish(handle.stop(), `${name}: stop`, stopLimitMs());
        entry.settled = true;
      } catch (error) {
        entry.failed = true;
        throw error;
      }
    }
    if (notAsked) assert.deepEqual(l.calls, [], `${name}: lookUp not asked`);
    assert.deepEqual(listTree(set.home), before, `${name}: nothing created under home (no store)`);
    assert.equal(pubsub.calls.length, 0, `${name}: no Google call after stop`);
    assert.deepEqual(q.calls, [], `${name}: no wake after stop`);
  }

  // The contrast: the launch variables of Orca's computer use only, the app-server, a claimed token.
  const ctx = codexStore(s, set.home);
  ctx.lease.release();
  const token = claimMailroomProcess(ctx.store);
  const handle = await startCodexMailroom({
    home: set.home,
    env: { ORCA_COMPUTER_SESSION: '1', ORCA_APP_VERSION: '1.4.330', ORCA_USER_DATA_PATH: '/nowhere', ORCA_WSL_HOSTS_GATE_STATE: 'x' },
    appServerPid: APP_PID, token, lookUp: () => APP_LOOK, alive: () => true, watchEveryMs: 20, lookCloserMs: 30, renewMs: 50,
    pubsub: google.client('on'), tokens: TOKENS, certs, queue: queueRecorder(true).queue, opener: null, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
  });
  const entry = trackShutdown(s, handle.mailroom?.lease, 'computer-use contrast');
  try {
    assert.equal(handle.on, true, 'computer-use launch variables: on');
    assert.equal(handle.running, true, 'and running');
  } finally {
    try {
      await clock.finish(handle.stop(), 'stop', stopLimitMs());
      entry.settled = true;
    } catch (error) {
      entry.failed = true;
      throw error;
    }
  }
});

test('not set up: on, not running, reason not-set-up, nothing created, ended at once', TIMEOUT, async (t) => {
  const s = scratch(t, 'issue121-mr-');
  const clock = heldClock(t, T0);
  const home = path.join(s.dir, 'bare');
  fs.mkdirSync(home);
  const pubsub = fakeGoogle({ emptyWaitMs: 20 }).client('bare');
  const q = queueRecorder(true);
  const handle = await startCodexMailroom({
    home, env: {}, appServerPid: APP_PID, token: 'ab12', lookUp: () => APP_LOOK, alive: () => true, watchEveryMs: 20, lookCloserMs: 30, renewMs: 50,
    pubsub, tokens: TOKENS, certs, queue: q.queue, opener: null, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
  });
  const entry = trackShutdown(s, handle.mailroom?.lease, 'not set up');
  try {
    assert.equal(handle.on, true);
    assert.equal(handle.running, false);
    assert.equal(handle.reason, 'not-set-up');
    assert.ok(!handle.mailroom, 'no mailroom');
    assert.equal(await clock.finish(handle.ended, 'ended', 200), 'not-set-up');
  } finally {
    try {
      await clock.finish(handle.stop(), 'stop', 200);
      entry.settled = true;
    } catch (error) {
      entry.failed = true;
      throw error;
    }
  }
  assert.deepEqual(listTree(home), [], 'nothing created under home');
  assert.equal(pubsub.calls.length, 0, 'no Google call');
  assert.deepEqual(q.calls, []);
});

test('a token the tool server did not claim gives not-asked: no row, a stale row, or a stale row with this very token; it writes nothing and starts no mailroom', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    for (const [what, row, token] of [
      ['no row', null, 'ab12cd34ab12cd34'],
      ['a stale row of another token', { token: 'old-token', at: Date.now() - PROCESS_STALE_MS - 5000 }, 'ab12cd34ab12cd34'],
      ['a stale row of this token', { token: 'ab12cd34ab12cd34', at: Date.now() - PROCESS_STALE_MS - 5000 }, 'ab12cd34ab12cd34'],
    ]) {
      if (row) writeRow(w.ctx.store, row);
      else deleteRow(w.ctx.store);
      const raw = rawRow(w.ctx.store);
      const pubsub = w.google.client(what);
      const q = queueRecorder(true);
      const handle = await w.start({ token, pubsub, queue: q.queue });
      assert.equal(handle.on, true, `${what}: on`);
      assert.equal(handle.running, false, `${what}: not running`);
      assert.equal(handle.reason, 'not-asked', `${what}: reason`);
      assert.ok(!handle.mailroom, `${what}: no mailroom`);
      assert.equal(await w.clock.finish(handle.ended, `${what}: ended`, 200), 'not-asked');
      await watch(w.clock, 100, () => {
        assert.equal(rawRow(w.ctx.store), raw, `${what}: the row unchanged (none written)`);
        assert.equal(holderOf(w.ctx.store), null, `${what}: the lease not taken`);
        assert.equal(pubsub.calls.length, 0, `${what}: no Google call`);
        assert.deepEqual(q.calls, [], `${what}: no wake`);
      });
    }
  } finally {
    await w.stopAll();
  }
});

test('a current row of another token gives already-running (an older build\'s process, or another run): no mailroom, the row unchanged', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    for (const [what, row] of [
      ['an older build\'s row', { pid: 777, token: 'older-process', version: '0.5.2', appServer: APP_PID, at: Date.now() }],
      ['a current row', { token: 'another-run', at: Date.now() }],
    ]) {
      writeRow(w.ctx.store, row);
      const raw = rawRow(w.ctx.store);
      const pubsub = w.google.client(what);
      const handle = await w.start({ token: 'ab12cd34ab12cd34', pubsub });
      assert.equal(handle.on, true, `${what}: on`);
      assert.equal(handle.running, false, `${what}: not running`);
      assert.equal(handle.reason, 'already-running', `${what}: reason`);
      assert.ok(!handle.mailroom, `${what}: no mailroom`);
      assert.equal(await w.clock.finish(handle.ended, `${what}: ended`, 200), 'already-running');
      await watch(w.clock, 100, () => {
        assert.equal(rawRow(w.ctx.store), raw, `${what}: the row unchanged`);
        assert.equal(holderOf(w.ctx.store), null, `${what}: the lease not taken`);
        assert.equal(pubsub.calls.length, 0, `${what}: no Google call`);
      });
    }
  } finally {
    await w.stopAll();
  }
});

// ============================================================ running

test('with the claimed token it runs: the row holds only { token, at: clock() }, it holds the lease, pulls, and asks lookUp and alive about the app-server', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    const at = Date.now();
    const token = claimMailroomProcess(w.ctx.store);
    const pubsub = w.google.client('first');
    const alive = [];
    const l = looks();
    const handle = await w.start({ token, clock: () => at, pubsub, lookUp: l.lookUp, alive: (pid) => { alive.push(pid); return true; } });
    assert.equal(handle.on, true);
    assert.equal(handle.running, true);
    assert.ok(handle.mailroom, 'a mailroom');
    assert.deepEqual(JSON.parse(rawRow(w.ctx.store)), { token, at }, 'only the token and the time');
    await w.clock.until(() => handle.mailroom.state === 'active', 'the mailroom to be active', SOON);
    assert.notEqual(holderOf(w.ctx.store), null, 'the lease is held');
    await w.clock.until(() => pulls(pubsub, `inbox-${w.b.id}`) > 0, 'an inbox pull by the process', SOON);
    await w.clock.until(() => alive.includes(APP_PID), 'alive to be asked about the app-server pid', SOON);
    await w.clock.until(() => l.calls.length >= 2, 'a closer look after the first', SOON);
    assert.ok(l.calls.every((pid) => pid === APP_PID), `lookUp asked only about the app-server: ${l.calls}`);
    assert.deepEqual(rowKeys(w.ctx.store), ['at', 'token'], 'still only the token and the time while it runs');
  } finally {
    await w.stopAll();
  }
});

test('it renews at every renewMs while the row is still its own, with the same token and nothing else', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    let now = Date.now();
    const handle = await w.start({ clock: () => now, renewMs: 30 });
    assert.equal(handle.running, true);
    const first = readMailroomProcess(w.ctx.store);
    assert.equal(first.at, now);
    now += 5000;
    await w.clock.until(() => readMailroomProcess(w.ctx.store)?.at === now, 'the row to be renewed', SOON);
    now += 5000;
    await w.clock.until(() => readMailroomProcess(w.ctx.store)?.at === now, 'the row to be renewed again', SOON);
    assert.deepEqual(JSON.parse(rawRow(w.ctx.store)), { token: first.token, at: now }, 'the same token, nothing else');
    assert.equal(handle.running, true);
  } finally {
    await w.stopAll();
  }
});

// ============================================================ the end

test('alive false ends it with app-server-gone: mailroom stopped, lease released (holder NULL), row deleted', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    let up = true;
    const handle = await w.start({ alive: () => up });
    assert.equal(handle.running, true);
    await w.clock.until(() => handle.mailroom.state === 'active', 'the mailroom to be active', SOON);
    assert.notEqual(holderOf(w.ctx.store), null, 'set-up: the lease is held');
    up = false;
    assert.equal(await w.clock.finish(handle.ended, 'ended', w.stopLimitMs()), 'app-server-gone');
    assert.equal(handle.mailroom.state, 'stopped', 'the mailroom stopped');
    assert.equal(holderOf(w.ctx.store), null, 'the lease released');
    assert.equal(rawRow(w.ctx.store), null, 'its row deleted');
    await w.clock.finish(handle.stop(), 'stop after the end is fine', 200);
  } finally {
    await w.stopAll();
  }
});

test('a closer look that finds another process (another start time, another executable, no longer app-server) ends it at once with app-server-gone', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    for (const [what, later] of [
      ['the same executable with another start time (a reused pid)', { ...APP_LOOK, startedAt: 'Sun Dec 27 11:30:00 2026' }],
      ['another bundled codex', { ...APP_LOOK, executable: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex' }],
      ['the same codex, not as app-server', { ...APP_LOOK, args: [APP_CODEX, 'exec-server'] }],
    ]) {
      let replaced = false;
      const l = looks([], () => (replaced ? later : APP_LOOK));
      const handle = await w.start({ lookUp: l.lookUp, lookCloserMs: 30 });
      const ended = trackSettled(handle.ended);
      assert.equal(handle.running, true, `${what}: running`);
      await w.clock.until(() => handle.mailroom.state === 'active', `${what}: active`, SOON);
      await w.clock.until(() => l.calls.length >= 2, `${what}: a closer look`, SOON);
      await watch(w.clock, 100, () => {
        assert.equal(ended(), false, `${what}: still running while the look is the same`);
      });
      replaced = true;
      const looked = l.calls.length;
      assert.equal(await w.clock.finish(handle.ended, `${what}: ended`, w.stopLimitMs()), 'app-server-gone', what);
      assert.ok(l.calls.length <= looked + 2, `${what}: at the first look that differed (${l.calls.length - looked} looks)`);
      assert.equal(holderOf(w.ctx.store), null, `${what}: the lease released`);
      assert.equal(rawRow(w.ctx.store), null, `${what}: its row deleted`);
    }
  } finally {
    await w.stopAll();
  }
});

// ------------------------------------------------ looks that ps cannot answer
//
// Requirement: openspec/specs/harness-plugins/spec.md "Codex plugin in the
// Codex app": the process "lives as long as the app's `codex app-server` that
// it belongs to" and "SHALL end by itself, and release the lease, once that
// `codex app-server` has ended". A look that ps cannot answer says nothing of
// whether it ended, so it never ends the process, however many come in a row
// (2026-12-29: three such looks in a row ended it, and once every tool server
// had unloaded nothing started it again). Signal 0 that says gone, or a look
// that answers with another process, still ends it, also after failed looks.
// Written from the issue and the public interface, before the code.
//
// No real timer decides these: startCodexMailroom's `every` seam is replaced,
// so the test holds the watch (registered with watchEveryMs) and the renewal
// (registered with renewMs) and calls them by hand; lookCloserMs 0 makes each
// watch look up the process. "It has not ended" is checked by what the handle
// does afterwards: a stop() then gives 'stopped', which it cannot once
// something else ended it, and its timers were not cancelled.

const WATCH_MS = 1001; // watchEveryMs, told apart from renewMs by its value
const RENEW_MS = 1002;
const FAILED_LOOKS = [
  ['a look that gives null', () => null],
  ['a look that throws', () => { throw new Error('ps: cannot be run'); }],
];

// An `every` that runs nothing by itself: one(ms) gives the one function
// registered with ms ({ fn, cancelled }).
function handTimers() {
  const timers = [];
  const every = (ms, fn) => {
    const timer = { ms, fn, cancelled: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  const one = (ms) => {
    const found = timers.filter((timer) => timer.ms === ms);
    assert.equal(found.length, 1, `one function registered every ${ms} ms (registered: ${timers.map((timer) => timer.ms)})`);
    return found[0];
  };
  return { every, one };
}

// Starts the process on the world with hand timers; gives the handle, its
// token, the watch and the renewal, once its mailroom is active.
async function startByHand(w, what, options = {}) {
  const h = handTimers();
  const token = claimMailroomProcess(w.ctx.store);
  const handle = await w.start({ every: h.every, watchEveryMs: WATCH_MS, renewMs: RENEW_MS, lookCloserMs: 0, ...options, token });
  assert.equal(handle.running, true, `${what}: running`);
  await w.clock.until(() => handle.mailroom.state === 'active', `${what}: the mailroom to be active`, SOON);
  return { handle, token, watch: h.one(WATCH_MS), renew: h.one(RENEW_MS) };
}

// Calls the watch n times; after each, it has not been cancelled.
function watchTimes(run, n, what) {
  for (let i = 1; i <= n; i += 1) {
    run.watch.fn();
    assert.equal(run.watch.cancelled, false, `${what}: not ended after watch ${i} of ${n} (its watch was cancelled)`);
    assert.equal(run.renew.cancelled, false, `${what}: not ended after watch ${i} of ${n} (its renewal was cancelled)`);
  }
}

// It still runs as before: mailroom active, lease held by it, its own row; and
// a stop() now ends it with 'stopped', which proves that nothing ended it before.
async function stillRunsThenStops(w, run, what) {
  assert.equal(run.handle.mailroom.state, 'active', `${what}: the mailroom is still active`);
  assert.equal(run.handle.mailroom.lease.held, true, `${what}: the lease is still held by its mailroom`);
  assert.notEqual(holderOf(w.ctx.store), null, `${what}: the store names a lease holder`);
  assert.equal(readMailroomProcess(w.ctx.store)?.token, run.token, `${what}: its row is still there, with its token`);
  run.handle.stop();
  assert.equal(await w.clock.finish(run.handle.ended, `${what}: ended after stop()`, w.stopLimitMs()), 'stopped', `${what}: stop() ends it, so nothing ended it before`);
  assert.equal(holderOf(w.ctx.store), null, `${what}: the lease released at the stop`);
  assert.equal(rawRow(w.ctx.store), null, `${what}: its row deleted at the stop`);
}

test('ten failed looks in a row (null, or a look that throws) do not end it: mailroom active, lease and row kept, renewals go on, and stop() then gives stopped', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    for (const [what, failed] of FAILED_LOOKS) {
      let now = Date.now();
      const l = looks([APP_LOOK], failed);
      const run = await startByHand(w, what, { lookUp: l.lookUp, clock: () => now });
      watchTimes(run, 10, what);
      assert.ok(l.calls.length >= 11, `${what}: each of the 10 watches looked (${l.calls.length - 1} looks after the start)`);
      now += 5000;
      run.renew.fn();
      assert.deepEqual(readMailroomProcess(w.ctx.store), { token: run.token, at: now }, `${what}: the renewal still writes its row`);
      await stillRunsThenStops(w, run, what);
    }
  } finally {
    await w.stopAll();
  }
});

test('failed looks, then alive false: it ends with app-server-gone, lease released, row deleted (also while looks still fail)', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    for (const [what, failed] of FAILED_LOOKS) {
      for (const [when, afterwards] of [['a look that answers again', APP_LOOK], ['looks that still fail', failed]]) {
        const name = `${what}, then alive false with ${when}`;
        let up = true;
        let fail = true;
        const run = await startByHand(w, name, {
          lookUp: looks([APP_LOOK], () => (fail ? failed() : typeof afterwards === 'function' ? afterwards() : afterwards)).lookUp,
          alive: () => up,
        });
        watchTimes(run, 5, name);
        up = false;
        fail = false;
        run.watch.fn();
        assert.equal(await w.clock.finish(run.handle.ended, `${name}: ended`, w.stopLimitMs()), 'app-server-gone', name);
        assert.equal(run.handle.mailroom.state, 'stopped', `${name}: the mailroom stopped`);
        assert.equal(holderOf(w.ctx.store), null, `${name}: the lease released`);
        assert.equal(rawRow(w.ctx.store), null, `${name}: its row deleted`);
      }
    }
  } finally {
    await w.stopAll();
  }
});

test('failed looks, then a look that answers with another process (another start time, another executable, no app-server): it ends with app-server-gone', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    for (const [what, later] of [
      ['another start time (a reused pid)', { ...APP_LOOK, startedAt: 'Sun Dec 27 11:30:00 2026' }],
      ['another bundled codex', { ...APP_LOOK, executable: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex' }],
      ['the same codex, not as app-server', { ...APP_LOOK, args: [APP_CODEX, 'exec-server'] }],
    ]) {
      const name = `failed looks, then ${what}`;
      let answers = false;
      const run = await startByHand(w, name, { lookUp: looks([APP_LOOK], () => (answers ? later : null)).lookUp });
      watchTimes(run, 5, name);
      answers = true;
      run.watch.fn();
      assert.equal(await w.clock.finish(run.handle.ended, `${name}: ended`, w.stopLimitMs()), 'app-server-gone', name);
      assert.equal(holderOf(w.ctx.store), null, `${name}: the lease released`);
      assert.equal(rawRow(w.ctx.store), null, `${name}: its row deleted`);
    }
  } finally {
    await w.stopAll();
  }
});

test('failed looks, then good looks, then failed looks again: it keeps running, and stop() then gives stopped', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    for (const [what, failed] of FAILED_LOOKS) {
      let good = false;
      const run = await startByHand(w, what, { lookUp: looks([APP_LOOK], () => (good ? APP_LOOK : failed())).lookUp });
      watchTimes(run, 5, `${what}: 5 failed looks`);
      good = true;
      watchTimes(run, 5, `${what}: 5 good looks after them`);
      good = false;
      watchTimes(run, 5, `${what}: 5 failed looks again`);
      await stillRunsThenStops(w, run, what);
    }
  } finally {
    await w.stopAll();
  }
});

test('stop() ends it with stopped, releases the lease and deletes the row; calling it twice is fine', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    const handle = await w.start({});
    assert.equal(handle.running, true);
    await w.clock.until(() => handle.mailroom.state === 'active', 'the mailroom to be active', SOON);
    await w.clock.finish(Promise.all([handle.stop(), handle.stop()]), 'two stops at once', w.stopLimitMs());
    await w.clock.finish(handle.stop(), 'a third stop', 200);
    assert.equal(await w.clock.finish(handle.ended, 'ended', 200), 'stopped');
    assert.equal(handle.mailroom.state, 'stopped');
    assert.equal(holderOf(w.ctx.store), null, 'the lease released');
    assert.equal(rawRow(w.ctx.store), null, 'its row deleted');
  } finally {
    await w.stopAll();
  }
});

test('a row taken by another token ends it with replaced at a renewal; it leaves that row and releases the lease', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    const handle = await w.start({ renewMs: 30 });
    assert.equal(handle.running, true);
    await w.clock.until(() => handle.mailroom.state === 'active', 'the mailroom to be active', SOON);
    writeRow(w.ctx.store, { token: 'another-process', at: Date.now() });
    const raw = rawRow(w.ctx.store);
    assert.equal(await w.clock.finish(handle.ended, 'ended', w.stopLimitMs()), 'replaced');
    assert.equal(rawRow(w.ctx.store), raw, 'the other process\'s row is left as it was');
    assert.equal(handle.mailroom.state, 'stopped');
    assert.equal(holderOf(w.ctx.store), null, 'the lease released');
  } finally {
    await w.stopAll();
  }
});

// ============================================================ the wake

test('scenario "The mailroom outlives the chats": a notice for a chat holding kq/home is queued by the background process while no tool server runs', TIMEOUT, async (t) => {
  const w = await world(t, { chats: [['chat-kq', 'kq']], notices: [{ n: 1, toBot: 'kq', wake: true, body: 'secret body 121' }] });
  try {
    const q = queueRecorder(true);
    const pubsub = w.google.client('background');
    const handle = await w.start({ queue: q.queue, pubsub });
    assert.equal(handle.running, true);
    await w.clock.until(() => q.calls.length >= 1, 'the wake of kq', SOON);
    assert.equal(q.calls[0][0], 'chat-kq');
    assert.ok(q.calls[0][1].startsWith(unreadLine(1, 'kq')), q.calls[0][1]);
    assert.ok(!q.calls[0][1].includes('secret body 121'), 'no notice text in the wake');
    assert.equal(attemptCount(w.ctx.store, { messageId: w.seeded[0].id, chat: 'chat-kq', channel: 'queue' }), 1);
    await w.clock.until(() => pulls(pubsub, `inbox-${w.b.id}`) > 0, 'the process to pull the inbox', SOON);
    await watch(w.clock, 200, () => {
      assert.equal(q.calls.length, 1, 'one wake only');
    });
  } finally {
    await w.stopAll();
  }
});

test('scenario "The app quits": a codex queue in flight is aborted; its claims, attempt and hold stay, no hint of its own, the notice stays unread', TIMEOUT, async (t) => {
  const w = await world(t, { chats: [['chat-kq', 'kq']], notices: [{ n: 1, toBot: 'kq', wake: true, body: 'secret body 121' }] });
  const desktop = transcript(w.s.dir, 'Codex Desktop');
  try {
    const calls = [];
    // Stays in flight until its signal aborts, then answers as codexQueue does
    // for a run stopped on close: 'unknown'. Without a signal it resolves right
    // away so the assertion below fails fast with no timer.
    const queue = (chat, message, options) => new Promise((resolve) => {
      const signal = options?.signal;
      calls.push({ chat, message, signal });
      if (!signal) {
        resolve('unknown');
        return;
      }
      if (signal.aborted) resolve('unknown');
      else signal.addEventListener('abort', () => resolve('unknown'), { once: true });
    });
    const lines = [];
    let up = true;
    const handle = await w.start({ queue, alive: () => up, log: (...a) => lines.push(a.join(' ')) });
    assert.equal(handle.running, true);
    await w.clock.until(() => calls.length === 1, 'codex queue to be in flight', SOON);
    assert.ok(calls[0].signal, 'the queue got a signal');
    up = false;
    assert.equal(await w.clock.finish(handle.ended, 'ended', w.stopLimitMs()), 'app-server-gone');
    assert.equal(calls[0].signal.aborted, true, 'the queue in flight was aborted');
    assert.equal(calls.length, 1, 'no second queue');

    const store = w.ctx.store;
    const id = w.seeded[0].id;
    assert.equal(attemptCount(store, { messageId: id, chat: 'chat-kq', channel: 'queue' }), 1, 'the attempt stays');
    const announced = store.db.prepare('SELECT message_id FROM announced WHERE chat_id = ?').all('chat-kq').map((r) => r.message_id);
    assert.deepEqual(announced, [id], 'its claim stays');
    // Since 2026-12-28 the line's record stands for the hold: it stays, for
    // the line's start and opening, and an aborted queue earns no retry.
    const records = wakeLines(store, 'chat-kq');
    assert.equal(records.length, 1, `its line's record stays: ${JSON.stringify(records)}`);
    assert.deepEqual(records.filter((l) => l.ids > 0 && l.pending !== true), [], 'and gives no retry');
    assert.equal(listUnread(store, { chat: 'chat-kq' }).length, 1, 'the notice stays unread for inbox');
    assert.equal(hintFor({ input: hookInput({ session: 'chat-kq', transcriptPath: desktop }), env: {}, home: w.b.home }), '', 'no hint of its own');
    const about = lines.filter((line) => line.includes('chat-kq'));
    assert.equal(about.length, 1, `one line logged: ${JSON.stringify(lines)}`);
    assert.ok(!lines.some((line) => line.includes('secret body 121')), 'no notice text in the log');
    assert.equal(holderOf(store), null, 'the lease released');
    assert.equal(rawRow(store), null, 'its row deleted');
  } finally {
    await w.stopAll();
  }
});

// ============================================================ the tool server: the launch order

test('scenario "The first tool server of a run": it claims the row, starts the process with the token before it may take the lease, and stays a standby that never pulls', TIMEOUT, async (t) => {
  const w = await world(t);
  let ts = null;
  try {
    const bg = backgroundStarter(w);
    const tsClient = w.google.client('tool-server');
    ts = await toolServer(w, { pubsub: tsClient, startMailroomProcess: bg.start });
    assert.equal(ts.server.on, true);
    assert.ok(ts.server.mailroom, 'the tool server has its own mailroom runner');
    await w.clock.until(() => bg.calls.length >= 1, 'the process to be started', SOON);
    const [call] = bg.calls;
    assert.match(call.token, HEX, 'started with a claimed token');
    assert.equal(JSON.parse(call.row).token, call.token, 'the row held that token when the process was started');
    const handle = await w.clock.finish(bg.runs[0].ready, 'the background run to start', SOON);
    assert.equal(handle.running, true, 'the background run runs with that token');
    await w.clock.until(() => handle.mailroom.state === 'active', 'the background run to hold the mailroom', SOON);
    // Longer than FAST.takeoverMs: the tool server stays a standby all along.
    await watch(w.clock, FAST.takeoverMs * 3, () => {
      assert.equal(ts.server.mailroom.state, 'standby', 'the tool server stays a standby');
      assert.equal(tsClient.calls.length, 0, 'the tool server never called Google');
      assert.equal(bg.calls.length, 1, 'one process only');
    });
    assert.ok((await w.clock.finish(ts.client.request('tools/list'), 'tools/list', 200)).result.tools.length > 0, 'the tools are served');
  } finally {
    await ts?.end();
    await w.stopAll();
  }
});

test('scenario "Two tool servers start at once": exactly one process is started, and neither tool server pulls', TIMEOUT, async (t) => {
  const w = await world(t);
  const servers = [];
  try {
    const bg = backgroundStarter(w);
    const a = w.google.client('tool-server-a');
    const b = w.google.client('tool-server-b');
    servers.push(...await Promise.all([
      toolServer(w, { pubsub: a, startMailroomProcess: bg.start, mailroomProcessEveryMs: 30 }),
      toolServer(w, { pubsub: b, startMailroomProcess: bg.start, mailroomProcessEveryMs: 30 }),
    ]));
    await w.clock.until(() => bg.calls.length >= 1, 'a process to be started', SOON);
    const handle = await w.clock.finish(bg.runs[0].ready, 'the background run to start', SOON);
    await w.clock.until(() => handle.mailroom.state === 'active', 'the background run to hold the mailroom', SOON);
    await watch(w.clock, FAST.takeoverMs * 2, () => {
      assert.equal(bg.calls.length, 1, 'exactly one process started');
      assert.equal(a.calls.length + b.calls.length, 0, 'neither tool server called Google');
      for (const ts of servers) assert.equal(ts.server.mailroom.state, 'standby');
    });
  } finally {
    for (const ts of servers) await ts.end();
    await w.stopAll();
  }
});

test('a tool server that starts while the process runs stays a standby, and takes over when the process stops (scenario "Codex mailroom process stops")', TIMEOUT, async (t) => {
  const w = await world(t);
  let ts = null;
  try {
    const handle = await w.start({});
    assert.equal(handle.running, true);
    await w.clock.until(() => handle.mailroom.state === 'active', 'the process\'s mailroom to be active', SOON);
    const tsClient = w.google.client('tool-server');
    ts = await toolServer(w, { pubsub: tsClient });
    await watch(w.clock, FAST.takeoverMs * 2, () => {
      assert.equal(ts.server.mailroom.state, 'standby');
      assert.equal(pulls(tsClient, `inbox-${w.b.id}`), 0, 'the tool server does not pull meanwhile');
    });
    await w.clock.finish(handle.stop(), 'the process to stop', w.stopLimitMs());
    await w.clock.until(() => ts.server.mailroom.state === 'active', 'the tool server to take over', SOON);
    await w.clock.until(() => pulls(tsClient, `inbox-${w.b.id}`) > 0, 'the tool server to pull', SOON);
  } finally {
    await ts?.end();
    await w.stopAll();
  }
});

test('scenario "The background process stops by itself": the tool server starts a new process, and gives the lease to it once it runs', TIMEOUT, async (t) => {
  const w = await world(t);
  let ts = null;
  try {
    const bg = backgroundStarter(w);
    ts = await toolServer(w, { startMailroomProcess: bg.start, mailroomProcessEveryMs: 30 });
    await w.clock.until(() => bg.calls.length >= 1, 'the first process', SOON);
    const first = await w.clock.finish(bg.runs[0].ready, 'the first run', SOON);
    await w.clock.until(() => first.mailroom.state === 'active', 'the first run to hold the mailroom', SOON);
    await w.clock.finish(first.stop(), 'the first run to stop', w.stopLimitMs());
    await w.clock.until(() => bg.calls.length >= 2, 'a new process', SOON);
    assert.notEqual(bg.calls[1].token, bg.calls[0].token, 'with a new token');
    const second = await w.clock.finish(bg.runs[1].ready, 'the second run', SOON);
    assert.equal(second.running, true);
    await w.clock.until(() => second.mailroom.state === 'active', 'the new process to hold the mailroom', SOON);
    await w.clock.until(() => ts.server.mailroom.state === 'standby', 'the tool server to be a standby again', SOON);
  } finally {
    await ts?.end();
    await w.stopAll();
  }
});

test('a tool server that holds the lease gives it up once a current row appears, and takes it back when the row is gone', TIMEOUT, async (t) => {
  const w = await world(t);
  let ts = null;
  try {
    ts = await toolServer(w, {}); // no startMailroomProcess: nothing is claimed
    await w.clock.until(() => ts.server.mailroom.state === 'active', 'the tool server to hold the lease with no row', SOON);
    await watch(w.clock, 100, () => {
      assert.equal(rawRow(w.ctx.store), null, 'with no startMailroomProcess nothing is claimed');
    });

    const token = claimMailroomProcess(w.ctx.store);
    await w.clock.until(() => ts.server.mailroom.state === 'standby', 'the tool server to give the lease up', 2000);
    await w.clock.until(() => holderOf(w.ctx.store) === null, 'the lease to be released', 2000);

    const handle = await w.start({ token });
    assert.equal(handle.running, true);
    await w.clock.until(() => handle.mailroom.state === 'active', 'the process to take the lease', SOON);
    await watch(w.clock, FAST.takeoverMs, () => {
      assert.equal(ts.server.mailroom.state, 'standby', 'the tool server stays a standby');
    });

    await w.clock.finish(handle.stop(), 'the process to stop', w.stopLimitMs());
    await w.clock.until(() => ts.server.mailroom.state === 'active', 'the tool server to take the lease back', SOON);
  } finally {
    await ts?.end();
    await w.stopAll();
  }
});

test('a tool server takes the lease when the row goes stale (a crashed process), not before', TIMEOUT, async (t) => {
  const w = await world(t);
  let ts = null;
  try {
    const rowAt = Date.now() - PROCESS_STALE_MS + 800;
    writeRow(w.ctx.store, { token: 'crashed-process', at: rowAt });
    const tsClient = w.google.client('tool-server');
    ts = await toolServer(w, { pubsub: tsClient });
    await watch(w.clock, 300, () => {
      assert.equal(ts.server.mailroom.state, 'standby', 'a standby while the row is current');
      assert.equal(pulls(tsClient), 0, 'no pull while the row is current');
    });
    await w.clock.until(() => ts.server.mailroom.state === 'active', 'the tool server to take the lease once the row is stale', SOON);
    assert.ok(Date.now() >= rowAt + PROCESS_STALE_MS, 'only after the row went stale');
  } finally {
    await ts?.end();
  }
});

test('a startMailroomProcess that gives null or throws has the row released at once, and the tool server takes the lease', TIMEOUT, async (t) => {
  for (const [what, fn] of [
    ['gives null', () => null],
    ['throws', () => { throw new Error('spawn EAGAIN'); }],
  ]) {
    await t.test(what, async (st) => {
      const w = await world(st);
      const s = starter(w, fn);
      const ts = await toolServer(w, { startMailroomProcess: s.start });
      try {
        await w.clock.until(() => s.calls.length >= 1, 'the start', SOON);
        assert.match(s.calls[0].args[0], HEX, 'called with the claimed token');
        assert.equal(JSON.parse(s.calls[0].row).token, s.calls[0].args[0], 'claimed before the start');
        assert.equal(rawRow(w.ctx.store), null, 'the row released at once');
        await w.clock.until(() => ts.server.mailroom.state === 'active', 'the tool server to take the lease', SOON);
        assert.ok((await w.clock.finish(ts.client.request('tools/list'), 'tools/list', 200)).result.tools.length > 0, 'the server still answers');
      } finally {
        await ts.end();
      }
    });
  }
});

test('when the child it started exits, the tool server releases the row if it still holds that token', TIMEOUT, async (t) => {
  await t.test('its own token: released, and the tool server takes the lease', async (st) => {
    const w = await world(st);
    let child = null;
    const s = starter(w, () => (child = fakeChild()));
    const ts = await toolServer(w, { startMailroomProcess: s.start });
    try {
      await w.clock.until(() => child !== null, 'the start', SOON);
      const token = s.calls[0].args[0];
      await watch(w.clock, FAST.takeoverMs, () => {
        assert.equal(readMailroomProcess(w.ctx.store)?.token, token, 'the row stays while the child runs');
        assert.equal(ts.server.mailroom.state, 'standby', 'a standby while the row is current');
      });
      child.emit('exit', 1, null);
      await w.clock.until(() => rawRow(w.ctx.store) === null, 'the row to be released', SOON);
      await w.clock.until(() => ts.server.mailroom.state === 'active', 'the tool server to take the lease', SOON);
    } finally {
      await ts.end();
    }
  });
  await t.test('a row that another token holds by then stays', async (st) => {
    const w = await world(st);
    let child = null;
    const s = starter(w, () => (child = fakeChild()));
    const ts = await toolServer(w, { startMailroomProcess: s.start });
    try {
      await w.clock.until(() => child !== null, 'the start', SOON);
      writeRow(w.ctx.store, { token: 'another-process', at: Date.now() });
      const raw = rawRow(w.ctx.store);
      child.emit('exit', 0, null);
      await watch(w.clock, 200, () => {
        assert.equal(rawRow(w.ctx.store), raw, 'the other row is not released');
      });
    } finally {
      await ts.end();
    }
  });
});

// ============================================================ the tool server: when it starts the process

test('the tool server calls startMailroomProcess(token, { confirm, onRefused }) at its start when there is no row, then not again before mailroomProcessEveryMs', TIMEOUT, async (t) => {
  const w = await world(t);
  const s = starter(w);
  const ts = await toolServer(w, { startMailroomProcess: s.start });
  try {
    await w.clock.until(() => s.calls.length >= 1, 'the call at start', SOON);
    assert.equal(s.calls[0].args.length, 2, 'two arguments: the token, then { confirm }');
    assert.match(s.calls[0].args[0], HEX, 'the token');
    const second = s.calls[0].args[1];
    assert.ok(second !== null && typeof second === 'object', 'the second argument is an object');
    assert.equal(typeof second.confirm, 'function', 'its confirm is a function');
    assert.equal(typeof second.onRefused, 'function', 'its onRefused is a function (2026-12-28: a refusal goes to the tool server\'s log)');
    assert.equal(readMailroomProcess(w.ctx.store)?.token, s.calls[0].args[0], 'the row holds that token');
    await watch(w.clock, 300, () => {
      assert.equal(s.calls.length, 1, 'once only: the default is once a minute');
    });
  } finally {
    await ts.end();
  }
});

test('the tool server tries again every mailroomProcessEveryMs while no process runs, and a throw is swallowed', TIMEOUT, async (t) => {
  const w = await world(t);
  const s = starter(w, () => {
    throw new Error('spawn failed');
  });
  const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 30 });
  try {
    await w.clock.until(() => s.calls.length >= 3, 'three calls', SOON);
    assert.equal(new Set(s.calls.map((c) => c.args[0])).size, s.calls.length, 'a new token each time');
    assert.ok((await w.clock.finish(ts.client.request('tools/list'), 'tools/list', 200)).result.tools.length > 0, 'the server still answers');
  } finally {
    await ts.end();
  }
});

test('the tool server does not start a process while a current row is there (an older build\'s), and starts one once the row goes stale', TIMEOUT, async (t) => {
  const w = await world(t);
  const rowAt = Date.now() - PROCESS_STALE_MS + 700;
  writeRow(w.ctx.store, { pid: 777, token: 'older-process', version: '0.5.2', appServer: APP_PID, at: rowAt });
  const s = starter(w);
  const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 30 });
  try {
    assert.equal(s.calls.length, 0, 'not at start: the row is current');
    await watch(w.clock, 200, () => {
      assert.equal(s.calls.length, 0, 'not while the row is current');
    });
    await w.clock.until(() => s.calls.length >= 1, 'a call once the row went stale', SOON);
    assert.ok(s.calls[0].at >= rowAt + PROCESS_STALE_MS, `called only once stale: ${s.calls[0].at - rowAt} ms after the row's at`);
    assert.deepEqual(rowKeys(w.ctx.store), ['at', 'token'], 'the new row holds only a token and a time');
    assert.equal(readMailroomProcess(w.ctx.store).token, s.calls[0].args[0]);
  } finally {
    await ts.end();
  }
});

test('the tool server never claims or starts when off or not set up', TIMEOUT, async (t) => {
  const w = await world(t);
  const bare = path.join(w.s.dir, 'bare');
  fs.mkdirSync(bare);
  for (const [name, options] of [
    ['under Orca', { env: { ORCA_AGENT_SESSION_ID: 'x' } }],
    ['terminal codex parent', { parentExecutable: '/opt/homebrew/bin/codex' }],
    ['not set up', { home: bare }],
  ]) {
    const s = starter(w);
    const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 20, ...options });
    try {
      if (name === 'not set up') {
        assert.equal(ts.server.on, true, `${name}: on`);
        assert.equal(ts.server.mailroom, null, `${name}: no mailroom`);
      } else {
        assert.equal(ts.server.on, false, `${name}: off`);
      }
      await watch(w.clock, 250, () => {
        assert.equal(s.calls.length, 0, `${name}: never called`);
        assert.equal(rawRow(w.ctx.store), null, `${name}: nothing claimed`);
      });
    } finally {
      await ts.end();
    }
  }
  assert.deepEqual(listTree(bare), [], 'nothing created in the bare home');
  // The contrast: the same options with the set-up home, on.
  const s = starter(w);
  const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 20 });
  try {
    await w.clock.until(() => s.calls.length >= 1, 'the call of a server that is on and set up', SOON);
  } finally {
    await ts.end();
  }
});

test('the tool server starts no process after it has closed', TIMEOUT, async (t) => {
  const w = await world(t);
  const s = starter(w, () => null);
  const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 20 });
  await w.clock.until(() => s.calls.length >= 2, 'two calls while open', SOON);
  // Snapshot before closing so a sync, setImmediate, or 0 ms late call fails.
  const n = s.calls.length;
  await ts.end();
  await watch(w.clock, 300, () => {
    assert.equal(s.calls.length, n, 'no call after close');
  });
});

// A Pub/Sub client whose publishes wait until release() (each one counted when it starts).
function heldPublishes(inner) {
  const started = [];
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const client = Object.create(inner);
  client.publish = async (...args) => {
    started.push(args[0]);
    await gate;
    return inner.publish(...args);
  };
  return { client, started, release: () => open() };
}

test('the tool server starts no process after its input ended, while a card publish still holds its close open', TIMEOUT, async (t) => {
  const w = await world(t);
  const held = heldPublishes(w.google.client('tool-server'));
  let heldReleased = false;
  w.s.onCleanup(() => {
    if (!heldReleased) held.release();
  });
  const s = starter(w, () => null); // no process runs, so the row is released each time
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startCodexToolServer({
    home: w.b.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub: held.client, tokens: TOKENS, certs,
    queue: queueRecorder(true).queue, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
    startMailroomProcess: s.start, mailroomProcessEveryMs: 50,
  });
  const entry = w.trackLease(server.mailroom?.lease, 'tool server');
  const closed = trackSettled(server.closed);
  let primaryError = null;
  try {
    await w.clock.finish(client.initialize(), 'tool server initialize', 200);
    await w.clock.until(() => server.mailroom.state === 'active', 'the tool server to hold the lease', SOON);
    await w.clock.until(() => held.started.length >= 1, 'a publish to be held open', SOON);
    await w.clock.until(() => s.calls.length >= 1, 'a call while open', SOON);
    // Snapshot before ending input so a sync, setImmediate, or 0 ms late call fails.
    const n = s.calls.length;
    client.end();
    await w.clock.runDue();
    assert.equal(closed(), false, 'set-up: the close still waits for the publish');
    assert.equal(s.calls.length, n, 'no call after the input ended');
    await watch(w.clock, 420, () => {
      assert.equal(closed(), false, 'set-up: the close still waits for the publish');
      assert.equal(s.calls.length, n, 'no call after the input ended');
    });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    held.release();
    heldReleased = true;
    client.end();
    try {
      await w.clock.finish(server.closed, 'the tool server to close', w.stopLimitMs());
      entry.settled = true;
    } catch (closeError) {
      entry.failed = true;
      if (!primaryError) throw closeError;
    }
  }
});

// ============================================================ spawnMailroomProcess

function fakeSpawn({ throws = false } = {}) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    if (throws) throw new Error('spawn EAGAIN');
    const child = new EventEmitter();
    child.pid = 5151;
    child.unrefs = 0;
    child.unref = () => { child.unrefs += 1; };
    // The IPC channel of stdio [..., 'ipc']: each send recorded with its
    // callback, which the test runs itself; disconnect() counted; the child's
    // own messages are emitted by the test as 'message' events.
    child.channel = { unrefs: 0, unref() { this.unrefs += 1; } };
    child.connected = true;
    child.sent = [];
    child.disconnects = 0;
    child.send = (message, ...rest) => {
      child.sent.push({ message, callback: rest.find((x) => typeof x === 'function') ?? null });
      return true;
    };
    child.disconnect = () => {
      child.disconnects += 1;
      child.connected = false;
    };
    calls.at(-1).child = child;
    return child;
  };
  return { calls, spawn };
}

// The environment without the old token variable.
const withoutOldToken = (env) => {
  const copy = { ...env };
  delete copy[OLD_TOKEN_VAR];
  return copy;
};

test('spawnMailroomProcess starts <execPath> <mailroom.js> --app-server <pid>, detached, no output, an IPC channel, the env without any token, from the plugin folder; it sends nothing until the child asks { ask: token }, then { token } once, and keeps the channel open after a send that went through (for a later { refused }), closes it after a send that failed or at a second ask, which gets no token; it unrefs the child and the channel', () => {
  const f = fakeSpawn();
  // A token left over in the given env (an older tool server's) is not passed on.
  const env = { HOME: '/nowhere/kq-test', PATH: '/bin', [OLD_TOKEN_VAR]: 'left-over-token' };
  const child = spawnMailroomProcess({ appServerPid: 4242, token: 'ab12cd34', env, execPath: '/opt/test/node', spawn: f.spawn });
  assert.equal(f.calls.length, 1);
  const [{ command, args, options, child: made }] = f.calls;
  assert.equal(child, made, 'returns the child');
  assert.equal(command, '/opt/test/node');
  assert.deepEqual(args, [path.join(scriptsDir, 'mailroom.js'), '--app-server', '4242'], 'no token in argv');
  assert.ok(!args.some((a) => String(a).includes('ab12cd34')), 'the token is not in argv');
  assert.ok(path.isAbsolute(args[0]), 'an absolute script path');
  assert.equal(options.detached, true);
  assert.deepEqual(options.stdio, ['ignore', 'ignore', 'ignore', 'ipc'], 'no output, and an IPC channel for the token');
  assert.deepEqual(options.env, { HOME: '/nowhere/kq-test', PATH: '/bin' }, `the env with no token variable: ${JSON.stringify(options.env)}`);
  assert.ok(!Object.values(options.env).some((v) => String(v).includes('ab12cd34')), 'the token is nowhere in the env');
  assert.deepEqual(env, { HOME: '/nowhere/kq-test', PATH: '/bin', [OLD_TOKEN_VAR]: 'left-over-token' }, 'the given env itself is not changed');
  assert.equal(path.resolve(options.cwd), path.resolve(pluginDir), 'cwd is the plugin folder');
  // Nothing at once: a message sent while the child still loads is lost (seen 2026-12-28).
  assert.deepEqual(made.sent, [], 'nothing is sent before the child asks');
  assert.equal(made.disconnects, 0, 'the channel stays open for the child\'s ask');
  assert.equal(made.unrefs, 1, 'unref() called on the child');
  assert.ok(made.channel.unrefs >= 1, 'the channel is unref\'d, so it does not keep the tool server up');
  made.emit('message', { ask: 'token' });
  assert.equal(made.sent.length, 1, 'exactly one message on the IPC channel, after the ask');
  assert.deepEqual(made.sent[0].message, { token: 'ab12cd34' }, 'the message is { token }');
  assert.equal(typeof made.sent[0].callback, 'function', 'sent with a callback');
  assert.equal(made.disconnects, 0, 'the channel stays open until the send\'s callback ran');
  made.sent[0].callback(null);
  // The fourth review (2026-12-28): the child may still say { refused } after the token.
  assert.equal(made.disconnects, 0, 'the channel stays open after a send that went through');
  made.emit('message', { ask: 'token' });
  assert.equal(made.sent.length, 1, 'a second ask gets nothing: still one message');
  assert.equal(made.disconnects, 1, 'a second ask closes the channel');
  assert.doesNotThrow(() => made.emit('error', new Error('spawn ENOENT')), 'a child error event is caught');

  // A send that fails closes the channel.
  const g = fakeSpawn();
  spawnMailroomProcess({ appServerPid: 4242, token: 'ab12cd34', env: {}, execPath: '/opt/test/node', spawn: g.spawn });
  const [{ child: failed }] = g.calls;
  failed.emit('message', { ask: 'token' });
  assert.equal(failed.sent.length, 1, 'set-up: the token is sent at the ask');
  assert.equal(failed.disconnects, 0, 'set-up: the channel is open until the send\'s callback ran');
  failed.sent[0].callback(new Error('channel closed'));
  assert.equal(failed.disconnects, 1, 'a send whose callback gets an error closes the channel');
});

test('spawnMailroomProcess: a first message of the child that is not { ask: token } closes the channel and sends no token, also not for a later ask', () => {
  for (const [what, first] of [
    ['another ask', { ask: 'name' }],
    ['a message with no ask', { hello: 'kq' }],
    ['a bare string', 'token'],
    ['null', null],
  ]) {
    const f = fakeSpawn();
    spawnMailroomProcess({ appServerPid: 4242, token: 'ab12cd34', env: {}, execPath: '/opt/test/node', spawn: f.spawn });
    const [{ child }] = f.calls;
    assert.deepEqual(child.sent, [], `${what}: nothing sent before the child's first message`);
    child.emit('message', first);
    assert.deepEqual(child.sent, [], `${what}: no token sent`);
    assert.equal(child.disconnects, 1, `${what}: the channel is closed`);
    child.emit('message', { ask: 'token' });
    assert.deepEqual(child.sent, [], `${what}: a later ask gets no token either`);
  }
});

test('spawnMailroomProcess defaults: process.execPath and process.env without the token variable, the token sent over IPC when the child asks', () => {
  const f = fakeSpawn();
  spawnMailroomProcess({ appServerPid: 77, token: 'ef56', spawn: f.spawn });
  assert.equal(f.calls[0].command, process.execPath);
  // Compared without printing: a failure must not put this process's environment in the output.
  const given = f.calls[0].options.env;
  assert.equal(given !== null && typeof given === 'object' && Object.hasOwn(given, OLD_TOKEN_VAR), false, `the env given to the child has no ${OLD_TOKEN_VAR}`);
  assert.ok(isDeepStrictEqual(given, withoutOldToken(process.env)), 'the env given to the child is process.env without the token variable');
  assert.equal(process.env[OLD_TOKEN_VAR], undefined, 'process.env itself is not changed');
  assert.deepEqual(f.calls[0].args.slice(1), ['--app-server', '77']);
  assert.deepEqual(f.calls[0].child.sent, [], 'nothing before the ask');
  f.calls[0].child.emit('message', { ask: 'token' });
  assert.deepEqual(f.calls[0].child.sent.map((s) => s.message), [{ token: 'ef56' }], 'the token goes over IPC, after the ask');
});

test('spawnMailroomProcess gives null and does not throw when spawn throws', () => {
  const f = fakeSpawn({ throws: true });
  let child;
  assert.doesNotThrow(() => {
    child = spawnMailroomProcess({ appServerPid: 4242, token: 'ab12', env: {}, execPath: '/opt/test/node', spawn: f.spawn });
  });
  assert.equal(child, null);
  assert.equal(f.calls.length, 1);
});
