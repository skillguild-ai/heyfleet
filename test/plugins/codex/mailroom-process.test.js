// Tests of the Codex mailroom's background process, in this process:
// plugins/codex/scripts/mailroom.js (readMailroomProcess,
// mailroomProcessRunning, startCodexMailroom, spawnMailroomProcess) and the
// two new options of startCodexToolServer (startMailroomProcess,
// mailroomProcessEveryMs).
// Requirement: openspec/changes/codex-mailroom-lives-with-the-app
//   (specs/harness-plugins/spec.md "Codex plugin in the Codex app", scenarios
//   "The mailroom outlives the chats", "Two tool servers start at once",
//   "The app quits or its app-server ends", "The background process stops by
//   itself", "A plugin update while the background process runs", "Inside
//   Orca", "Started through Orca computer use", "Queue outcome unknown on
//   signal, output overflow or server close"); design.md "How it works" and
//   decisions 3 to 6 (2026-12-27: the app unloads a chat after 3 hours off
//   screen, and its tool server with it).
//
// Written from the requirement and the public interface only, before the code.
// No network, no live app: a fake Google (test/core/helpers/google.js), the
// test tokens, a stand-in queue, no opener, a stand-in `alive`, and a fake
// spawn. Every home is a scratch folder under <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  PROCESS_KEY,
  PROCESS_RENEW_MS,
  PROCESS_STALE_MS,
  readMailroomProcess,
  mailroomProcessRunning,
  startCodexMailroom,
  spawnMailroomProcess,
} from '../../../plugins/codex/scripts/mailroom.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { wakeHold } from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { attemptCount, listUnread } from '../../../core/notices.js';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  APP_CODEX, FAST, TOKENS, makeHome, codexStore, within, setIdentity, queueRecorder, unreadLine,
  listTree, pluginDir, scriptsDir, transcript, hookInput,
} from './helpers.js';

const APP_PID = 4242; // the stand-in app-server's pid (never looked at: `alive` is a stand-in)
const OWN_PID = 4343; // the pid recorded in the row
const SOON = 5000;
const TIMEOUT = { timeout: 30_000 };
const PLUGIN_VERSION = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8')).version;

const holderOf = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
const rawRow = (store) => store.getState(PROCESS_KEY);
const writeRow = (store, row) => store.setState(PROCESS_KEY, JSON.stringify(row));
const pulls = (client, sub) => client.calls.filter((c) => c.op === 'pull' && (sub === undefined || c.sub === sub)).length;

// A set-up Codex home with its store (no lease held), chats holding names,
// and notices seeded as if pulled. start() runs startCodexMailroom on it
// with test defaults; stopAll() stops every handle it gave.
async function world(t, { chats = [], notices = [] } = {}) {
  const s = scratch(t, 'issue121-mr-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const base = Date.now() - MINUTE; // the waker runs on the real clock
  const ctx = codexStore(s, b.home, { base });
  for (const [chat, bot] of chats) await setIdentity(ctx.store, chat, bot);
  const seeded = notices.length > 0 ? await ctx.seed(notices, { now: base + 1000 }) : [];
  ctx.lease.release(); // the process's mailroom can take the lease at once
  const handles = [];
  const start = async (options = {}) => {
    const handle = await startCodexMailroom({
      home: b.home,
      env: {},
      appServerPid: APP_PID,
      parentExecutable: APP_CODEX,
      alive: () => true,
      watchEveryMs: 20,
      renewMs: 50,
      pid: OWN_PID,
      pubsub: google.client('background'),
      tokens: TOKENS,
      certs,
      queue: queueRecorder(true).queue,
      opener: null,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: FAST,
      ...options,
    });
    handles.push(handle);
    return handle;
  };
  const stopAll = () => Promise.all(handles.map((h) => within(h.stop(), 10_000, 'a handle to stop')));
  return { s, b, google, ctx, seeded, start, stopAll };
}

// A Codex tool server on the world's home, initialized; end() closes it (once).
async function toolServer(w, options = {}) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startCodexToolServer({
    home: w.b?.home ?? w.home,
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
  let ended = null;
  const end = () => {
    if (!ended) {
      client.end();
      ended = within(server.closed, 10_000, 'the tool server to close');
    }
    return ended;
  };
  await client.initialize();
  return { client, server, end };
}

// A startMailroomProcess stand-in: records the time of each call.
function starter(fn = () => {}) {
  const calls = [];
  return {
    calls,
    start: (...args) => {
      calls.push({ at: Date.now(), args });
      return fn();
    },
  };
}

// ============================================================ the row

test('PROCESS_KEY and the times are those of the design: the state key codex-mailroom-process, 15 s and 45 s', () => {
  assert.equal(PROCESS_KEY, 'codex-mailroom-process');
  assert.equal(PROCESS_RENEW_MS, 15_000);
  assert.equal(PROCESS_STALE_MS, 45_000);
});

test('readMailroomProcess: null with no row or an unreadable one, else the row parsed', TIMEOUT, async (t) => {
  const w = await world(t);
  assert.equal(readMailroomProcess(w.ctx.store), null, 'no row');
  w.ctx.store.setState(PROCESS_KEY, '{not json');
  assert.equal(readMailroomProcess(w.ctx.store), null, 'unreadable');
  const row = { pid: 11, token: 'tok-a', version: '0.5.2', appServer: 22, at: 1_000_000 };
  writeRow(w.ctx.store, row);
  assert.deepEqual(readMailroomProcess(w.ctx.store), row);
});

test('mailroomProcessRunning: true only for a row whose at is less than staleMs away from now, before or after', TIMEOUT, async (t) => {
  const w = await world(t);
  const store = w.ctx.store;
  const now = 5_000_000;
  const staleMs = 1000;
  assert.equal(mailroomProcessRunning(store, { now, staleMs }), false, 'no row');
  store.setState(PROCESS_KEY, 'garbage');
  assert.equal(mailroomProcessRunning(store, { now, staleMs }), false, 'unreadable row');
  const at = (value) => writeRow(store, { pid: 1, token: 't', version: '0.5.2', appServer: 2, at: value });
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
  // The defaults: Date.now() and PROCESS_STALE_MS.
  at(Date.now());
  assert.equal(mailroomProcessRunning(store), true, 'default: a row of now');
  at(Date.now() - PROCESS_STALE_MS - 1000);
  assert.equal(mailroomProcessRunning(store), false, 'default: a row older than 45 s');
  at(Date.now() - PROCESS_STALE_MS + 10_000);
  assert.equal(mailroomProcessRunning(store), true, 'default: a row 35 s old');
});

// ============================================================ the gate

test('the gate off (an Orca variable, a parent outside ChatGPT.app, no app-server pid) creates nothing and opens nothing; the launch variables of computer use keep it on', TIMEOUT, async (t) => {
  const s = scratch(t, 'issue121-mr-');
  const google = fakeGoogle({ emptyWaitMs: 20 });
  const set = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  google.addSubscription(`inbox-${set.id}`);
  google.addSubscription(`dir-${set.id}`);
  const off = [
    ['under Orca', { ORCA_AGENT_SESSION_ID: 'x' }, APP_CODEX, APP_PID],
    ['an empty Orca variable', { ORCA_X: '' }, APP_CODEX, APP_PID],
    ['computer-use variables beside another Orca one', { ORCA_COMPUTER_SESSION: '1', ORCA_TERMINAL_ID: 't' }, APP_CODEX, APP_PID],
    ['terminal codex parent', {}, '/opt/homebrew/bin/codex', APP_PID],
    ['parent unknown', {}, null, APP_PID],
    ['no app-server pid', {}, APP_CODEX, undefined],
    ['app-server pid 0', {}, APP_CODEX, 0],
    ['app-server pid negative', {}, APP_CODEX, -5],
    ['app-server pid not an integer', {}, APP_CODEX, 1.5],
    ['app-server pid a string', {}, APP_CODEX, '4242'],
  ];
  for (const [name, env, parentExecutable, appServerPid] of off) {
    const before = listTree(set.home);
    const pubsub = google.client(name);
    const q = queueRecorder(true);
    const handle = await startCodexMailroom({
      home: set.home, env, appServerPid, parentExecutable, alive: () => true, watchEveryMs: 20, renewMs: 50, pid: OWN_PID,
      pubsub, tokens: TOKENS, certs, queue: q.queue, opener: null, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
    });
    try {
      assert.equal(handle.on, false, `${name}: on`);
      assert.equal(handle.running, false, `${name}: running`);
      assert.equal(handle.reason, 'off', `${name}: reason`);
      assert.ok(!handle.mailroom, `${name}: no mailroom`);
      assert.equal(await within(handle.ended, 1000, `${name}: ended`), 'off', `${name}: ended at once with its reason`);
      await sleep(60);
    } finally {
      await within(handle.stop(), 2000, `${name}: stop`);
    }
    assert.deepEqual(listTree(set.home), before, `${name}: nothing created under home (no store)`);
    assert.equal(pubsub.calls.length, 0, `${name}: no Google call`);
    assert.deepEqual(q.calls, [], `${name}: no wake`);
  }

  // The contrast: the launch variables of Orca's computer use only, the app as parent.
  const handle = await startCodexMailroom({
    home: set.home,
    env: { ORCA_COMPUTER_SESSION: '1', ORCA_APP_VERSION: '1.4.330', ORCA_USER_DATA_PATH: '/nowhere', ORCA_WSL_HOSTS_GATE_STATE: 'x' },
    appServerPid: APP_PID, parentExecutable: APP_CODEX, alive: () => true, watchEveryMs: 20, renewMs: 50, pid: OWN_PID,
    pubsub: google.client('on'), tokens: TOKENS, certs, queue: queueRecorder(true).queue, opener: null, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
  });
  try {
    assert.equal(handle.on, true, 'computer-use launch variables: on');
    assert.equal(handle.running, true, 'and running');
  } finally {
    await within(handle.stop(), 10_000, 'stop');
  }
});

test('not set up: on, not running, reason not-set-up, nothing created, ended at once', TIMEOUT, async (t) => {
  const s = scratch(t, 'issue121-mr-');
  const home = path.join(s.dir, 'bare');
  fs.mkdirSync(home);
  const pubsub = fakeGoogle({ emptyWaitMs: 20 }).client('bare');
  const q = queueRecorder(true);
  const handle = await startCodexMailroom({
    home, env: {}, appServerPid: APP_PID, parentExecutable: APP_CODEX, alive: () => true, watchEveryMs: 20, renewMs: 50, pid: OWN_PID,
    pubsub, tokens: TOKENS, certs, queue: q.queue, opener: null, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
  });
  try {
    assert.equal(handle.on, true);
    assert.equal(handle.running, false);
    assert.equal(handle.reason, 'not-set-up');
    assert.ok(!handle.mailroom, 'no mailroom');
    assert.equal(await within(handle.ended, 1000, 'ended'), 'not-set-up');
  } finally {
    await within(handle.stop(), 2000, 'stop');
  }
  assert.deepEqual(listTree(home), [], 'nothing created under home');
  assert.equal(pubsub.calls.length, 0, 'no Google call');
  assert.deepEqual(q.calls, []);
});

// ============================================================ one process per identity

test('a running process claims the row (pid, a random token, the version, appServer, at = clock()), holds the lease and pulls; the default version is the plugin\'s', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    const at = Date.now();
    const pubsub = w.google.client('first');
    const seen = [];
    const handle = await w.start({ clock: () => at, version: '9.9.9-test.1', pubsub, alive: (pid) => { seen.push(pid); return true; } });
    assert.equal(handle.on, true);
    assert.equal(handle.running, true);
    assert.ok(handle.mailroom, 'a mailroom');
    const row = readMailroomProcess(w.ctx.store);
    assert.deepEqual(Object.keys(row).sort(), ['appServer', 'at', 'pid', 'token', 'version']);
    assert.equal(row.pid, OWN_PID);
    assert.equal(row.appServer, APP_PID);
    assert.equal(row.version, '9.9.9-test.1');
    assert.equal(row.at, at);
    assert.equal(typeof row.token, 'string');
    assert.ok(row.token.length >= 8, `a token of some length: ${row.token}`);
    await waitFor(() => handle.mailroom.state === 'active', { timeoutMs: SOON, what: 'the mailroom to be active' });
    assert.notEqual(holderOf(w.ctx.store), null, 'the lease is held');
    await waitFor(() => pulls(pubsub, `inbox-${w.b.id}`) > 0, { timeoutMs: SOON, what: 'an inbox pull by the process' });
    await waitFor(() => seen.includes(APP_PID), { timeoutMs: SOON, what: 'alive to be asked about the app-server pid' });
    await within(handle.stop(), 10_000, 'stop');

    // A second run: another token; and the version defaults to the plugin's.
    const again = await w.start({});
    assert.equal(again.running, true);
    const next = readMailroomProcess(w.ctx.store);
    assert.notEqual(next.token, row.token, 'a new random token');
    assert.equal(next.version, PLUGIN_VERSION, 'the plugin version from plugin.json');
  } finally {
    await w.stopAll();
  }
});

test('it renews at every renewMs while the row is still its own, with the same token', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    let now = Date.now();
    const handle = await w.start({ clock: () => now, renewMs: 30 });
    assert.equal(handle.running, true);
    const first = readMailroomProcess(w.ctx.store);
    assert.equal(first.at, now);
    now += 5000;
    await waitFor(() => readMailroomProcess(w.ctx.store)?.at === now, { timeoutMs: SOON, what: 'the row to be renewed' });
    now += 5000;
    await waitFor(() => readMailroomProcess(w.ctx.store)?.at === now, { timeoutMs: SOON, what: 'the row to be renewed again' });
    assert.equal(readMailroomProcess(w.ctx.store).token, first.token, 'the same token');
    assert.equal(handle.running, true);
  } finally {
    await w.stopAll();
  }
});

test('a second process finds a current row: already-running, no mailroom, writes nothing, the row unchanged', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    // An older version's process holds the row (scenario "A plugin update while the background process runs").
    const row = { pid: 777, token: 'older-process', version: '0.5.1', appServer: APP_PID, at: Date.now() };
    writeRow(w.ctx.store, row);
    const raw = rawRow(w.ctx.store);
    const pubsub = w.google.client('second');
    const q = queueRecorder(true);
    const handle = await w.start({ pubsub, queue: q.queue });
    assert.equal(handle.on, true);
    assert.equal(handle.running, false);
    assert.equal(handle.reason, 'already-running');
    assert.ok(!handle.mailroom, 'no mailroom');
    assert.equal(await within(handle.ended, 1000, 'ended'), 'already-running');
    await sleep(200);
    assert.equal(rawRow(w.ctx.store), raw, 'the row unchanged');
    assert.equal(holderOf(w.ctx.store), null, 'the lease not taken');
    assert.equal(pubsub.calls.length, 0, 'no Google call');
    assert.deepEqual(q.calls, []);

    // The same with a process of this test: one claims, the next gets already-running.
    w.ctx.store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY);
    const one = await w.start({ pid: 1001 });
    assert.equal(one.running, true);
    const claimed = rawRow(w.ctx.store);
    const two = await w.start({ pid: 1002, pubsub: w.google.client('two') });
    assert.equal(two.running, false);
    assert.equal(two.reason, 'already-running');
    assert.equal(rawRow(w.ctx.store), claimed, 'the first one\'s row unchanged by the second');
    assert.equal(readMailroomProcess(w.ctx.store).pid, 1001);
  } finally {
    await w.stopAll();
  }
});

test('two started at once give exactly one running process and one mailroom', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    const a = w.google.client('a');
    const b = w.google.client('b');
    const [x, y] = await Promise.all([w.start({ pid: 2001, pubsub: a }), w.start({ pid: 2002, pubsub: b })]);
    const running = [x, y].filter((h) => h.running);
    const other = [x, y].filter((h) => !h.running);
    assert.equal(running.length, 1, 'exactly one running');
    assert.equal(other.length, 1);
    assert.equal(other[0].reason, 'already-running');
    assert.ok(!other[0].mailroom, 'the other has no mailroom');
    const winner = running[0] === x ? { pid: 2001, client: a, loser: b } : { pid: 2002, client: b, loser: a };
    assert.equal(readMailroomProcess(w.ctx.store).pid, winner.pid, 'the row is the running one\'s');
    await waitFor(() => pulls(winner.client) > 0, { timeoutMs: SOON, what: 'the running one to pull' });
    await sleep(200);
    assert.equal(winner.loser.calls.length, 0, 'the other never called Google');
  } finally {
    await w.stopAll();
  }
});

test('a stale row is taken over, whether its at is long before or long after now', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    for (const [what, at] of [
      ['before', Date.now() - PROCESS_STALE_MS - 5000],
      ['after', Date.now() + PROCESS_STALE_MS + 5000],
    ]) {
      writeRow(w.ctx.store, { pid: 99, token: 'crashed-process', version: '0.5.1', appServer: 77, at });
      const handle = await w.start({ pid: 3001 });
      assert.equal(handle.running, true, `${what}: running`);
      const row = readMailroomProcess(w.ctx.store);
      assert.notEqual(row.token, 'crashed-process', `${what}: its own token`);
      assert.equal(row.pid, 3001, `${what}: its pid`);
      assert.equal(row.appServer, APP_PID, `${what}: its app-server`);
      await within(handle.stop(), 10_000, `${what}: stop`);
    }
  } finally {
    await w.stopAll();
  }
});

// ============================================================ the end

test('alive false ends it with app-server-gone: mailroom stopped, lease released (holder NULL), row deleted', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    let up = true;
    const handle = await w.start({ alive: () => up, watchEveryMs: 20 });
    assert.equal(handle.running, true);
    await waitFor(() => handle.mailroom.state === 'active', { timeoutMs: SOON, what: 'the mailroom to be active' });
    assert.notEqual(holderOf(w.ctx.store), null, 'set-up: the lease is held');
    assert.notEqual(rawRow(w.ctx.store), null, 'set-up: the row is there');
    up = false;
    assert.equal(await within(handle.ended, SOON, 'ended'), 'app-server-gone');
    assert.equal(handle.mailroom.state, 'stopped', 'the mailroom stopped');
    assert.equal(holderOf(w.ctx.store), null, 'the lease released');
    assert.equal(rawRow(w.ctx.store), null, 'its row deleted');
    await within(handle.stop(), 2000, 'stop after the end is fine');
  } finally {
    await w.stopAll();
  }
});

test('stop() ends it with stopped, releases the lease and deletes the row; calling it twice is fine', TIMEOUT, async (t) => {
  const w = await world(t);
  try {
    const handle = await w.start({});
    assert.equal(handle.running, true);
    await waitFor(() => handle.mailroom.state === 'active', { timeoutMs: SOON, what: 'the mailroom to be active' });
    await within(Promise.all([handle.stop(), handle.stop()]), 10_000, 'two stops at once');
    await within(handle.stop(), 2000, 'a third stop');
    assert.equal(await within(handle.ended, 1000, 'ended'), 'stopped');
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
    await waitFor(() => handle.mailroom.state === 'active', { timeoutMs: SOON, what: 'the mailroom to be active' });
    const theirs = { pid: 888, token: 'another-process', version: '0.5.2', appServer: 999, at: Date.now() };
    writeRow(w.ctx.store, theirs);
    const raw = rawRow(w.ctx.store);
    assert.equal(await within(handle.ended, SOON, 'ended'), 'replaced');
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
    await waitFor(() => q.calls.length >= 1, { timeoutMs: SOON, what: 'the wake of kq' });
    assert.equal(q.calls[0][0], 'chat-kq');
    assert.ok(q.calls[0][1].startsWith(unreadLine(1, 'kq')), q.calls[0][1]);
    assert.ok(!q.calls[0][1].includes('secret body 121'), 'no notice text in the wake');
    assert.equal(attemptCount(w.ctx.store, { messageId: w.seeded[0].id, chat: 'chat-kq', channel: 'queue' }), 1);
    await waitFor(() => pulls(pubsub, `inbox-${w.b.id}`) > 0, { timeoutMs: SOON, what: 'the process to pull the inbox' });
    await sleep(200);
    assert.equal(q.calls.length, 1, 'one wake only');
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
    // for a run stopped on close: 'unknown'. Without a signal it gives up after 3 s.
    const queue = (chat, message, options) => new Promise((resolve) => {
      const signal = options?.signal;
      calls.push({ chat, message, signal });
      if (!signal) {
        setTimeout(() => resolve('unknown'), 3000);
        return;
      }
      if (signal.aborted) resolve('unknown');
      else signal.addEventListener('abort', () => resolve('unknown'), { once: true });
    });
    const lines = [];
    let up = true;
    const handle = await w.start({ queue, alive: () => up, log: (...a) => lines.push(a.join(' ')) });
    assert.equal(handle.running, true);
    await waitFor(() => calls.length === 1, { timeoutMs: SOON, what: 'codex queue to be in flight' });
    up = false;
    assert.equal(await within(handle.ended, SOON, 'ended'), 'app-server-gone');
    assert.ok(calls[0].signal, 'the queue got a signal');
    assert.equal(calls[0].signal.aborted, true, 'the queue in flight was aborted');
    assert.equal(calls.length, 1, 'no second queue');

    const store = w.ctx.store;
    const id = w.seeded[0].id;
    assert.equal(attemptCount(store, { messageId: id, chat: 'chat-kq', channel: 'queue' }), 1, 'the attempt stays');
    const announced = store.db.prepare('SELECT message_id FROM announced WHERE chat_id = ?').all('chat-kq').map((r) => r.message_id);
    assert.deepEqual(announced, [id], 'its claim stays');
    assert.ok(wakeHold(store, 'chat-kq'), 'the hold stays');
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

// ============================================================ the tool server beside it

test('scenario "The background process stops by itself": a tool server stays standby while the process holds the lease, takes over after it stops, and starts a new process', TIMEOUT, async (t) => {
  const w = await world(t);
  let ts = null;
  try {
    const bg = w.google.client('background');
    const handle = await w.start({ pubsub: bg });
    assert.equal(handle.running, true);
    await waitFor(() => handle.mailroom.state === 'active', { timeoutMs: SOON, what: 'the process\'s mailroom to be active' });

    const tsClient = w.google.client('tool-server');
    const s = starter();
    ts = await toolServer(w, { pubsub: tsClient, startMailroomProcess: s.start, mailroomProcessEveryMs: 30 });
    assert.equal(ts.server.on, true);
    assert.ok(ts.server.mailroom, 'the tool server has its own mailroom runner');
    // More than FAST.takeoverMs: the process renews, so the tool server stays a standby.
    await sleep(FAST.takeoverMs * 2);
    assert.equal(ts.server.mailroom.state, 'standby', 'standby while the process holds the lease');
    assert.equal(pulls(tsClient, `inbox-${w.b.id}`), 0, 'the tool server does not pull meanwhile');
    assert.equal(s.calls.length, 0, 'no new process while the row is current');
    assert.deepEqual((await ts.client.request('tools/list')).result.tools.length > 0, true, 'the tools are served');

    await within(handle.stop(), 10_000, 'the process to stop');
    await waitFor(() => ts.server.mailroom.state === 'active', { timeoutMs: SOON, what: 'the tool server to take over' });
    await waitFor(() => pulls(tsClient, `inbox-${w.b.id}`) > 0, { timeoutMs: SOON, what: 'the tool server to pull' });
    await waitFor(() => s.calls.length >= 1, { timeoutMs: SOON, what: 'the tool server to start a new process' });
  } finally {
    await ts?.end();
    await w.stopAll();
  }
});

test('the tool server calls startMailroomProcess at its start when there is no row, then not again before mailroomProcessEveryMs', TIMEOUT, async (t) => {
  const w = await world(t);
  const s = starter();
  const ts = await toolServer(w, { startMailroomProcess: s.start });
  try {
    await waitFor(() => s.calls.length >= 1, { timeoutMs: SOON, what: 'the call at start' });
    assert.deepEqual(s.calls[0].args, [], 'called with no arguments');
    await sleep(300);
    assert.equal(s.calls.length, 1, 'once only: the default is once a minute');
  } finally {
    await ts.end();
  }
});

test('the tool server calls it again every mailroomProcessEveryMs while no process runs, and a throw is swallowed', TIMEOUT, async (t) => {
  const w = await world(t);
  const s = starter(() => {
    throw new Error('spawn failed');
  });
  const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 30 });
  try {
    await waitFor(() => s.calls.length >= 3, { timeoutMs: SOON, what: 'three calls' });
    assert.ok((await ts.client.request('tools/list')).result.tools.length > 0, 'the server still answers');
  } finally {
    await ts.end();
  }
});

test('the tool server does not call it while a current row is there (an older version\'s), and calls it once the row goes stale', TIMEOUT, async (t) => {
  const w = await world(t);
  const rowAt = Date.now() - PROCESS_STALE_MS + 700;
  writeRow(w.ctx.store, { pid: 777, token: 'older-process', version: '0.5.1', appServer: APP_PID, at: rowAt });
  const s = starter();
  const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 30 });
  try {
    assert.equal(s.calls.length, 0, 'not at start: the row is current');
    await sleep(200);
    assert.equal(s.calls.length, 0, 'not while the row is current');
    await waitFor(() => s.calls.length >= 1, { timeoutMs: SOON, what: 'a call once the row went stale' });
    assert.ok(s.calls[0].at >= rowAt + PROCESS_STALE_MS - 5, `called only once stale: ${s.calls[0].at - rowAt} ms after the row's at`);
  } finally {
    await ts.end();
  }
});

test('the tool server never calls it when off or not set up', TIMEOUT, async (t) => {
  const w = await world(t);
  const bare = path.join(w.s.dir, 'bare');
  fs.mkdirSync(bare);
  for (const [name, options] of [
    ['under Orca', { env: { ORCA_AGENT_SESSION_ID: 'x' } }],
    ['terminal codex parent', { parentExecutable: '/opt/homebrew/bin/codex' }],
    ['not set up', { home: bare }],
  ]) {
    const s = starter();
    const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 20, ...options });
    try {
      if (name === 'not set up') {
        assert.equal(ts.server.on, true, `${name}: on`);
        assert.equal(ts.server.mailroom, null, `${name}: no mailroom`);
      } else {
        assert.equal(ts.server.on, false, `${name}: off`);
      }
      await sleep(250);
      assert.equal(s.calls.length, 0, `${name}: never called`);
    } finally {
      await ts.end();
    }
  }
  // The contrast: the same options with the set-up home, on.
  const s = starter();
  const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 20 });
  try {
    await waitFor(() => s.calls.length >= 1, { timeoutMs: SOON, what: 'the call of a server that is on and set up' });
  } finally {
    await ts.end();
  }
});

test('the tool server calls it no more after it has closed', TIMEOUT, async (t) => {
  const w = await world(t);
  const s = starter();
  const ts = await toolServer(w, { startMailroomProcess: s.start, mailroomProcessEveryMs: 20 });
  await waitFor(() => s.calls.length >= 2, { timeoutMs: SOON, what: 'two calls while open' });
  await ts.end();
  const n = s.calls.length;
  await sleep(300);
  assert.equal(s.calls.length, n, 'no call after close');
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
    calls.at(-1).child = child;
    return child;
  };
  return { calls, spawn };
}

test('spawnMailroomProcess starts <execPath> <mailroom.js> --app-server <pid>, detached, no output, the env, from the plugin folder, and unrefs it', () => {
  const f = fakeSpawn();
  const env = { HOME: '/nowhere/kq-test', PATH: '/bin' };
  const child = spawnMailroomProcess({ appServerPid: 4242, env, execPath: '/opt/test/node', spawn: f.spawn });
  assert.equal(f.calls.length, 1);
  const [{ command, args, options, child: made }] = f.calls;
  assert.equal(child, made, 'returns the child');
  assert.equal(command, '/opt/test/node');
  assert.deepEqual(args, [path.join(scriptsDir, 'mailroom.js'), '--app-server', '4242']);
  assert.ok(path.isAbsolute(args[0]), 'an absolute script path');
  assert.equal(options.detached, true);
  assert.equal(options.stdio, 'ignore');
  assert.deepEqual(options.env, env);
  assert.equal(path.resolve(options.cwd), path.resolve(pluginDir), 'cwd is the plugin folder');
  assert.equal(made.unrefs, 1, 'unref() called');
  assert.doesNotThrow(() => made.emit('error', new Error('spawn ENOENT')), 'a child error event is caught');
});

test('spawnMailroomProcess defaults: process.execPath and process.env', () => {
  const f = fakeSpawn();
  spawnMailroomProcess({ appServerPid: 77, spawn: f.spawn });
  assert.equal(f.calls[0].command, process.execPath);
  assert.deepEqual(f.calls[0].options.env, process.env);
  assert.deepEqual(f.calls[0].args.slice(1), ['--app-server', '77']);
});

test('spawnMailroomProcess gives null and does not throw when spawn throws', () => {
  const f = fakeSpawn({ throws: true });
  let child;
  assert.doesNotThrow(() => {
    child = spawnMailroomProcess({ appServerPid: 4242, env: {}, execPath: '/opt/test/node', spawn: f.spawn });
  });
  assert.equal(child, null);
  assert.equal(f.calls.length, 1);
});
