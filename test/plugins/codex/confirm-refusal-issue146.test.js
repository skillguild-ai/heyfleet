// The tool server's side of a launch of the Codex mailroom process: it gives
// the token only for a claim that still holds, checked on one read, and it
// says in its own log why a process it started was refused (2026-12-28, the
// reviews of the change).
//
// Requirement: openspec/specs/harness-plugins/spec.md "Codex plugin in the
// Codex app" (the process runs only when the tool server that started it asked
// for it; scenario "The process run by hand"). The second review found that
// the tool server's confirmation read the token and the freshness in two
// reads, so that an expired row with the token, replaced between the reads by
// a fresh row with another token, was confirmed; and that a refusal left no
// trace anywhere (the process's output goes nowhere), so a lookup that the
// system denies left no mailroom and no word.
//
// The interface these tests are written against:
// - claimHolds(store, token, { now, staleMs }) (mailroom.js) reads the row
//   once, and is true only when that one row holds token and is current at now.
// - startCodexToolServer takes processClock (left out: Date.now), for its
//   claim, its confirm and its standby check of the row, and openStoreFile(file,
//   options) (left out: openStore), for every store that it opens itself
//   besides core's own. It calls startMailroomProcess(token, { confirm,
//   onRefused }).
// - spawnMailroomProcess({ ..., confirm, onRefused }) answers the child's ask
//   with { token } only when confirm() is true at the ask, else it closes the
//   channel and sends nothing (confirm left out: true). When the child's first
//   message is { refused: <string> }, it calls onRefused(reason), sends nothing
//   and closes the channel. After it sent the token it keeps listening on the
//   channel, which stays unref'd: a later { refused: <reason> } calls
//   onRefused(reason) and closes it; a second ask gets no token and closes it
//   (the fourth review, 2026-12-28).
// - The tool server writes, through writeLine, one line for each reason, at
//   most once for each reason in its life: `heyfleet: codex mailroom process
//   not started: <text>`, with the texts below.
//
// Written from the requirement and the interface only, before the code. No
// clock decides a result: the claim clock is frozen, and the events of a
// child are emitted by the test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import * as mailroomModule from '../../../plugins/codex/scripts/mailroom.js';
import { PROCESS_KEY, readMailroomProcess, spawnMailroomProcess } from '../../../plugins/codex/scripts/mailroom.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { openStore } from '../../../core/store.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { APP_CODEX, FAST, TOKENS, makeHome, codexStore, within, queueRecorder } from './helpers.js';

const T = { timeout: 60_000 };
const LONG = 10 * 60 * 60 * 1000; // ten hours: no wait of this length ends in a test
const STALE_MS = 45_000;
const APP_PID = 4242;
const UNCLAIMED = 'ab12cd34ab12cd34ab12cd34ab12cd34';
// The claim clock of the tool server in these tests: far from the real time,
// so that a tool server that used the real clock for its claim or its confirm
// fails, whatever the real time.
const NOW = 1_800_000_000_000;
const PREFIX = 'heyfleet: codex mailroom process not started: ';
const TEXTS = {
  'lookup-failed': 'the app\'s processes could not be looked up',
  launcher: 'it was not started by this plugin\'s tool server',
  'app-server': 'its app-server is not the app\'s own codex app-server',
  // The fourth review (2026-12-28): the app-server ended during the handoff.
  'app-server-gone': 'its app-server ended before it started',
};

const rawRow = (store) => store.getState(PROCESS_KEY);
const writeRow = (store, row) => store.setState(PROCESS_KEY, JSON.stringify(row));
const UPSERT = 'INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value';

// A fake child as spawn() gives one, with an IPC channel: records what is sent
// and each disconnect. The test plays the script with emit('message', ...).
function ipcChild(pid = 6200) {
  const child = new EventEmitter();
  child.pid = pid;
  child.sent = [];
  child.disconnects = 0;
  child.connected = true;
  child.channel = { unref: () => {} };
  child.unref = () => {};
  child.send = (message, cb) => {
    child.sent.push(message);
    if (cb) queueMicrotask(() => cb(null));
    return true;
  };
  child.disconnect = () => {
    child.disconnects += 1;
    child.connected = false;
  };
  child.ask = () => child.emit('message', { ask: 'token' });
  return child;
}

function fakeSpawn() {
  const children = [];
  const spawnStub = () => {
    const child = ipcChild(6200 + children.length);
    child.on('error', () => {});
    children.push(child);
    return child;
  };
  return { children, spawn: spawnStub };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

// Arms a store (an instance of core's Store) so that, after its first read of
// the state table once armed, a second connection writes row. Gives
// { arm(row), fired, blocked }: blocked when the second connection could not
// write (the reader held the write lock: then no transition can happen).
function transitionOn(file) {
  const other = new DatabaseSync(file);
  const t = { file, armed: null, fired: false, blocked: false, reads: 0 };
  const fire = () => {
    if (!t.armed) return;
    const row = t.armed;
    t.armed = null;
    try {
      other.prepare(UPSERT).run(PROCESS_KEY, JSON.stringify(row));
      t.fired = true;
    } catch {
      t.blocked = true;
    }
  };
  t.arm = (row) => { t.armed = row; };
  t.hook = (store) => {
    const getState = store.getState.bind(store);
    store.getState = (key) => {
      const value = getState(key);
      if (key === PROCESS_KEY) {
        t.reads += 1;
        fire();
      }
      return value;
    };
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = (sql) => {
      const stmt = prepare(sql);
      if (/\bstate\b/i.test(sql) && /^\s*select/i.test(sql)) {
        const get = stmt.get.bind(stmt);
        stmt.get = (...args) => {
          const value = get(...args);
          t.reads += 1;
          fire();
          return value;
        };
      }
      return stmt;
    };
    return store;
  };
  t.close = () => other.close();
  return t;
}

// ============================================================ C: one read

test('claimHolds(store, token, { now, staleMs }) is true only for a row that holds the token and is current at now', T, (t) => {
  assert.equal(typeof mailroomModule.claimHolds, 'function', 'mailroom.js exports claimHolds');
  const { claimHolds } = mailroomModule;
  const s = scratch(t, 'issue146-claimholds-');
  const store = openStore(`${s.dir}/store.db`);
  s.onCleanup(() => store.close());
  const at = NOW;
  const cases = [
    ['its own row, just written', { token: 'mine', at }, at, true],
    ['its own row, one ms short of stale', { token: 'mine', at }, at + STALE_MS - 1, true],
    ['its own row, stale', { token: 'mine', at }, at + STALE_MS, false],
    ['its own row, the clock set back by staleMs', { token: 'mine', at }, at - STALE_MS, false],
    ['a row of another token, current', { token: 'other', at }, at, false],
    ['a row that is not JSON', 'not json', at, false],
    ['no row', null, at, false],
  ];
  for (const [what, row, now, expected] of cases) {
    store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY);
    if (row !== null) store.setState(PROCESS_KEY, typeof row === 'string' ? row : JSON.stringify(row));
    assert.equal(claimHolds(store, 'mine', { now, staleMs: STALE_MS }), expected, what);
  }
});

test('the reviewer\'s transition: the first read sees an expired row with the token; before any second read, another connection writes a fresh row with another token; claimHolds is false', T, (t) => {
  assert.equal(typeof mailroomModule.claimHolds, 'function', 'mailroom.js exports claimHolds');
  const s = scratch(t, 'issue146-transition-');
  const file = `${s.dir}/store.db`;
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const tr = transitionOn(file);
  s.onCleanup(() => tr.close());
  tr.hook(store);
  writeRow(store, { token: 'mine', at: NOW - 60_000 }); // expired at NOW
  tr.arm({ token: 'another-process', at: NOW });
  const holds = mailroomModule.claimHolds(store, 'mine', { now: NOW, staleMs: STALE_MS });
  assert.ok(tr.reads >= 1, 'set-up: the row was read');
  assert.equal(holds, false, `neither row qualifies, so the claim does not hold (the fresh row was ${tr.fired ? 'written after the first read' : tr.blocked ? 'held off by a write lock' : 'not written'})`);
});

// ============================================================ the tool server

// A set-up Codex home with its store and no lease held, and a tool server on
// it: its claim clock is NOW, its own stores are opened through a wrapper
// (busy timeout 0, recorded, hooked when hook is given), and its
// startMailroomProcess is start(token, second).
async function toolServerWith(t, start, { options = {}, hook = null, base = NOW - MINUTE } = {}) {
  const s = scratch(t, 'issue146-confirm-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const ctx = codexStore(s, b.home, { base });
  ctx.lease.release();
  const opened = [];
  const lines = [];
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startCodexToolServer({
    home: b.home, env: {}, parentExecutable: APP_CODEX, input, output,
    pubsub: google.client('tool-server'), tokens: TOKENS, certs, queue: queueRecorder(true).queue,
    wakeEveryMs: 20, log: () => {}, mailroom: { ...FAST, takeoverMs: LONG, acquireEveryMs: LONG },
    mailroomProcessEveryMs: LONG, untoldEveryMs: LONG, startMailroomProcess: start,
    processClock: () => NOW,
    openStoreFile: (file, opts) => {
      const store = openStore(file, opts);
      store.db.exec('PRAGMA busy_timeout = 0');
      opened.push(store);
      return hook ? hook(store, file) : store;
    },
    writeLine: (text) => { lines.push(text); },
    ...options,
  });
  await client.initialize();
  let ended = null;
  const end = () => {
    if (!ended) {
      client.end();
      ended = within(server.closed, 20_000, 'the tool server to close');
    }
    return ended;
  };
  return { s, ctx, server, end, opened, lines };
}

const refusalLines = (lines) => lines.join('').split('\n').filter((line) => line.startsWith(PREFIX));

test('the tool server\'s confirm, handed to startMailroomProcess as { confirm }, with its claim clock frozen: the claim is written at that time; true while the row is current and holds the token; false once the row is replaced, deleted or stale', T, async (t) => {
  const calls = [];
  const ts = await toolServerWith(t, (token, second) => {
    calls.push({ token, second });
    const child = ipcChild();
    child.on('error', () => {});
    return child;
  });
  try {
    assert.equal(calls.length, 1, 'set-up: the process was started once');
    const [{ token, second }] = calls;
    assert.deepEqual(readMailroomProcess(ts.ctx.store), { token, at: NOW }, 'the claim is written at the time of processClock');
    const confirm = second?.confirm;
    assert.equal(typeof confirm, 'function', 'the tool server hands { confirm } to startMailroomProcess');
    assert.equal(confirm(), true, 'true while the row is current and holds the token');
    writeRow(ts.ctx.store, { token: 'another-process', at: NOW });
    assert.equal(confirm(), false, 'false once another token holds the row');
    ts.ctx.store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY);
    assert.equal(confirm(), false, 'false once the row is deleted');
    writeRow(ts.ctx.store, { token, at: NOW - 10 * MINUTE });
    assert.equal(confirm(), false, 'false once the row is stale at processClock');
    writeRow(ts.ctx.store, { token, at: NOW - 1000 });
    assert.equal(confirm(), true, 'true again for a row with the token that is current at processClock');
  } finally {
    await ts.end();
  }
});

test('the reviewer\'s transition through the tool server\'s confirm, before the lease: an expired row with the token, replaced by a fresh row of another token after the confirm\'s first read, is not confirmed', T, async (t) => {
  let tr = null;
  let result = null;
  let reads = 0;
  const ts = await toolServerWith(t, (token, second) => {
    // Before the lease: the confirm reads a store that the tool server opens
    // through openStoreFile.
    if (!tr) {
      result = 'no store was opened through openStoreFile';
      return null;
    }
    const other = new DatabaseSync(tr.file);
    try {
      other.prepare(UPSERT).run(PROCESS_KEY, JSON.stringify({ token, at: NOW - 60_000 })); // expired at NOW
    } finally {
      other.close();
    }
    const readsBefore = tr.reads;
    tr.arm({ token: 'another-process', at: NOW });
    result = second?.confirm?.() ?? 'no confirm';
    reads = tr.reads - readsBefore;
    const child = ipcChild();
    child.on('error', () => {});
    return child;
  }, {
    hook: (store, file) => {
      if (!tr) tr = transitionOn(file);
      return tr.hook(store);
    },
  });
  t.after(() => tr?.close());
  try {
    assert.ok(reads >= 1, `set-up: the confirm read the row on a store that the tool server opened through openStoreFile (reads seen: ${reads})`);
    assert.equal(result, false, `the claim is not confirmed: neither row qualifies (got ${JSON.stringify(result)}; the fresh row was ${tr?.fired ? 'written after the first read' : tr?.blocked ? 'held off by a write lock' : 'not written'})`);
  } finally {
    await ts.end();
  }
});

test('through the real spawnMailroomProcess with an injected spawn and the frozen claim clock: a row replaced or deleted before the child asks gets no token; a row that stands gets one', T, async (t) => {
  const cases = [
    ['the row stands', () => {}, true],
    ['the row is replaced before the ask', (store) => writeRow(store, { token: 'another-process', at: NOW }), false],
    ['the row is deleted before the ask', (store) => store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY), false],
  ];
  for (const [what, change, sends] of cases) {
    await t.test(what, async (st) => {
      const f = fakeSpawn();
      const tokens = [];
      const ts = await toolServerWith(st, (token, second) => {
        tokens.push(token);
        return spawnMailroomProcess({ appServerPid: APP_PID, token, env: {}, execPath: '/nowhere/node', spawn: f.spawn, confirm: second?.confirm, onRefused: second?.onRefused });
      });
      try {
        assert.equal(f.children.length, 1, `${what}: set-up: one child`);
        const [child] = f.children;
        change(ts.ctx.store);
        child.ask();
        await turn();
        if (sends) {
          assert.deepEqual(child.sent, [{ token: tokens[0] }], `${what}: the token is sent`);
        } else {
          assert.deepEqual(child.sent, [], `${what}: no token is sent`);
          assert.ok(child.disconnects >= 1, `${what}: the channel is closed`);
        }
      } finally {
        await ts.end();
      }
    });
  }
});

// ============================================================ spawnMailroomProcess at the child's first message

test('spawnMailroomProcess with confirm: it asks confirm at the child\'s ask, not before; false sends no token and closes the channel; true sends one { token }', T, async () => {
  for (const [what, answer] of [['confirm false', false], ['confirm true', true]]) {
    const f = fakeSpawn();
    let confirms = 0;
    const child = spawnMailroomProcess({
      appServerPid: APP_PID, token: UNCLAIMED, env: {}, execPath: '/nowhere/node', spawn: f.spawn,
      confirm: () => {
        confirms += 1;
        return answer;
      },
    });
    assert.ok(child, `${what}: set-up: a child`);
    assert.equal(confirms, 0, `${what}: confirm is not called before the ask`);
    assert.deepEqual(child.sent, [], `${what}: nothing is sent before the ask`);
    child.ask();
    await turn();
    assert.equal(confirms, 1, `${what}: confirm is called once, at the ask`);
    if (answer) {
      assert.deepEqual(child.sent, [{ token: UNCLAIMED }], `${what}: one { token } is sent`);
    } else {
      assert.deepEqual(child.sent, [], `${what}: no token is sent when the claim is not confirmed at the ask`);
      assert.ok(child.disconnects >= 1, `${what}: the channel is closed`);
    }
  }
});

test('spawnMailroomProcess with onRefused: a first message { refused: <string> } calls onRefused(reason) once, sends nothing and closes the channel; another first message calls nothing', T, async () => {
  for (const reason of ['launcher', 'app-server', 'lookup-failed']) {
    const f = fakeSpawn();
    const refused = [];
    let confirms = 0;
    const child = spawnMailroomProcess({
      appServerPid: APP_PID, token: UNCLAIMED, env: {}, execPath: '/nowhere/node', spawn: f.spawn,
      confirm: () => { confirms += 1; return true; },
      onRefused: (r) => refused.push(r),
    });
    child.emit('message', { refused: reason });
    await turn();
    assert.deepEqual(refused, [reason], `${reason}: onRefused('${reason}') once`);
    assert.deepEqual(child.sent, [], `${reason}: nothing is sent`);
    assert.ok(child.disconnects >= 1, `${reason}: the channel is closed`);
    assert.equal(confirms, 0, `${reason}: no confirm for a refusal`);
  }
  for (const [what, message] of [['a refusal that is not a string', { refused: 3 }], ['another message', { hello: 'kq' }]]) {
    const f = fakeSpawn();
    const refused = [];
    const child = spawnMailroomProcess({
      appServerPid: APP_PID, token: UNCLAIMED, env: {}, execPath: '/nowhere/node', spawn: f.spawn, onRefused: (r) => refused.push(r),
    });
    child.emit('message', message);
    await turn();
    assert.deepEqual(refused, [], `${what}: no onRefused`);
    assert.deepEqual(child.sent, [], `${what}: nothing is sent`);
    assert.ok(child.disconnects >= 1, `${what}: the channel is closed`);
  }
  {
    const f = fakeSpawn();
    const child = spawnMailroomProcess({ appServerPid: APP_PID, token: UNCLAIMED, env: {}, execPath: '/nowhere/node', spawn: f.spawn });
    assert.doesNotThrow(() => child.emit('message', { refused: 'launcher' }), 'onRefused left out: a refusal is fine');
  }
});

// ============================================================ B: the refusal in the tool server's log

// The tool server's periodic start, held by the test: while it starts, a
// setInterval of exactly every ms is recorded and gets a timer that never
// calls it; any other setInterval is the real one. fire() runs the recorded
// start once.
function heldInterval(t, every) {
  const real = globalThis.setInterval;
  const held = [];
  globalThis.setInterval = function setInterval(fn, ms, ...args) {
    if (ms !== every) return real.call(this, fn, ms, ...args);
    held.push(fn);
    return real.call(this, () => {}, LONG);
  };
  const restore = () => {
    globalThis.setInterval = real;
  };
  t.after(restore);
  return {
    restore,
    fire: () => {
      assert.equal(held.length, 1, `the tool server set one periodic start of ${every} ms (got ${held.length})`);
      held[0]();
    },
  };
}

test('a refusal reaches the tool server\'s writeLine once for each reason, also when the start is tried again and refused again', T, async (t) => {
  const reasons = ['launcher', 'launcher', 'app-server', 'lookup-failed', 'app-server', 'launcher', 'lookup-failed'];
  const starts = [];
  const EVERY = 987_654; // a length that no other timer of the tool server has
  const periodic = heldInterval(t, EVERY);
  const ts = await toolServerWith(t, (token, second) => {
    const n = starts.length;
    starts.push({ token, onRefused: typeof second?.onRefused });
    const child = ipcChild(6300 + n);
    child.on('error', () => {});
    if (n < reasons.length) {
      // As the process does: its refusal, then its exit.
      queueMicrotask(() => {
        second?.onRefused?.(reasons[n]);
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
    }
    return child;
  }, { options: { mailroomProcessEveryMs: EVERY } });
  periodic.restore();
  try {
    // The first start comes at the tool server's start; each later one only
    // when the test runs the periodic start, once the row is given back.
    assert.equal(starts.length, 1, `one start at the tool server's start (got ${starts.length})`);
    assert.equal(starts[0].onRefused, 'function', 'the tool server hands { onRefused } to startMailroomProcess');
    for (let n = 1; n <= reasons.length; n += 1) {
      await waitFor(() => readMailroomProcess(ts.ctx.store) === null, { timeoutMs: 20_000, what: `the row to be given back after refusal ${n}` });
      periodic.fire();
      assert.equal(starts.length, n + 1, `the periodic start ${n} starts the process again (starts: ${starts.length})`);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(refusalLines(ts.lines), [
      `${PREFIX}${TEXTS.launcher}`,
      `${PREFIX}${TEXTS['app-server']}`,
      `${PREFIX}${TEXTS['lookup-failed']}`,
    ], `one line for each reason, in the order first seen (lines: ${JSON.stringify(ts.lines)})`);
  } finally {
    await ts.end();
  }
});

test('through the real spawnMailroomProcess with an injected spawn: a child that says { refused: app-server } gets no token, and the tool server writes its line', T, async (t) => {
  const f = fakeSpawn();
  const ts = await toolServerWith(t, (token, second) => spawnMailroomProcess({
    appServerPid: APP_PID, token, env: {}, execPath: '/nowhere/node', spawn: f.spawn, confirm: second?.confirm, onRefused: second?.onRefused,
  }));
  try {
    assert.equal(f.children.length, 1, 'set-up: one child');
    const [child] = f.children;
    child.emit('message', { refused: 'app-server' });
    await turn();
    assert.deepEqual(child.sent, [], 'no token is sent');
    assert.ok(child.disconnects >= 1, 'the channel is closed');
    assert.deepEqual(refusalLines(ts.lines), [`${PREFIX}${TEXTS['app-server']}`], `the tool server writes the line (lines: ${JSON.stringify(ts.lines)})`);
  } finally {
    await ts.end();
  }
});

// ============================================================ after the token: a refusal at the handoff

test('spawnMailroomProcess after it sent the token keeps listening on the unref\'d channel: a later { refused: <reason> } calls onRefused(reason) and closes the channel; a second ask gets no token and closes it', T, async () => {
  for (const reason of ['app-server-gone', 'lookup-failed']) {
    const f = fakeSpawn();
    const refused = [];
    let unrefs = 0;
    const child = spawnMailroomProcess({
      appServerPid: APP_PID, token: UNCLAIMED, env: {}, execPath: '/nowhere/node',
      spawn: (...args) => {
        const c = f.spawn(...args);
        c.channel.unref = () => { unrefs += 1; };
        return c;
      },
      confirm: () => true,
      onRefused: (r) => refused.push(r),
    });
    child.ask();
    await turn();
    assert.deepEqual(child.sent, [{ token: UNCLAIMED }], `${reason}: set-up: one { token } at the ask`);
    assert.equal(child.disconnects, 0, `${reason}: the channel stays open after the token, for a refusal at the handoff`);
    assert.ok(unrefs >= 1, `${reason}: the channel is unref'd, so it keeps the tool server up no longer than its input`);
    child.emit('message', { refused: reason });
    await turn();
    assert.deepEqual(refused, [reason], `${reason}: onRefused('${reason}') once, after the token`);
    assert.ok(child.disconnects >= 1, `${reason}: the channel is closed after the refusal`);
    assert.deepEqual(child.sent, [{ token: UNCLAIMED }], `${reason}: nothing more is sent`);
  }
  {
    const f = fakeSpawn();
    let confirms = 0;
    const child = spawnMailroomProcess({
      appServerPid: APP_PID, token: UNCLAIMED, env: {}, execPath: '/nowhere/node', spawn: f.spawn,
      confirm: () => { confirms += 1; return true; },
    });
    child.ask();
    await turn();
    assert.deepEqual(child.sent, [{ token: UNCLAIMED }], 'set-up: one { token } at the first ask');
    child.ask();
    await turn();
    assert.deepEqual(child.sent, [{ token: UNCLAIMED }], 'a second ask gets no second token');
    assert.ok(child.disconnects >= 1, 'a second ask closes the channel');
  }
});

test('through the real spawnMailroomProcess with an injected spawn: a child that took its token and then says { refused: app-server-gone } makes the tool server write its line, once', T, async (t) => {
  const f = fakeSpawn();
  const ts = await toolServerWith(t, (token, second) => spawnMailroomProcess({
    appServerPid: APP_PID, token, env: {}, execPath: '/nowhere/node', spawn: f.spawn, confirm: second?.confirm, onRefused: second?.onRefused,
  }));
  try {
    assert.equal(f.children.length, 1, 'set-up: one child');
    const [child] = f.children;
    child.ask();
    await turn();
    assert.equal(child.sent.length, 1, `set-up: the token is sent at the ask (sent: ${child.sent.length})`);
    child.emit('message', { refused: 'app-server-gone' });
    await turn();
    child.emit('message', { refused: 'app-server-gone' });
    await turn();
    assert.ok(child.disconnects >= 1, 'the channel is closed');
    assert.deepEqual(refusalLines(ts.lines), [`${PREFIX}${TEXTS['app-server-gone']}`], `the tool server writes the line once (lines: ${JSON.stringify(ts.lines)})`);
  } finally {
    await ts.end();
  }
});
