// Tests of the Antigravity SessionStart and
// PreInvocation hooks (hooks/session-start.js, hooks/pre-invocation.js, and
// the real commands in hooks.json).
//
// Requirement:
//   - SessionStart returns '{}', never touches `chats`, and writes nothing to
//     `state` (no `antigravity-chat:*` row); creates nothing when off or no store.
//   - PreInvocation injects exact `{"injectSteps":[{"systemMessage":{"systemMessage":"heyfleet: N unread for <name>"}}]}`
//     with no extra keys and no notice body, ONLY at invocationNum === 0, and
//     writes no `antigravity-chat:*` row to `state` (for invocationNum === 0 or
//     any other invocationNum); two turns without calling inbox give one hint;
//     chat with no identity gets '{}' and claims nothing; routes via named chat,
//     home, and dynamic core readFallback; only current unread unexpired
//     from-friend notices; off or missing store creates and claims nothing.
//
// Time (2027-01-01): no real time decides a result here. A hook process is
// waited for with no deadline of its own, and Date and the timers of this
// process are on a clock that only the test moves (fixtures/held-clock.js),
// held before any lease exists. In the test of the write lock a preload hands
// the hook process to the test each time it takes the store's write lock, so
// the test holds that lock, sees that the hook met it held, and lets it go,
// however long the test takes. The only real time left is the safety limit of a
// test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { markRead } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { removeFriend } from '../../../core/friends.js';
import { scratch } from '../../core/helpers/procs.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { C, T0, MINUTE, HOUR } from '../../core/helpers/messages.js';
import {
  pluginDir, hooksDir, APP_TRANSCRIPT, CLI_TRANSCRIPT, IDE_TRANSCRIPT,
  loadSessionStart, loadPreInvocation,
  antigravityStore, antigravityStoreFile, antigravityDir, writeConfig, setIdentity,
  sessionInput, preInvocationInput, hintEnvelope, unreadLine,
  listTree, envWithoutOrca, hookCommands,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

function stateRow(store, conversationId) {
  const row = store.db.prepare('SELECT value FROM state WHERE key = ?').get(`antigravity-chat:${conversationId}`);
  return row ? JSON.parse(row.value) : null;
}

function antigravityChatRows(store) {
  return store.db.prepare("SELECT key, value FROM state WHERE key LIKE 'antigravity-chat:%' ORDER BY key").all();
}

function allStateRows(store) {
  return store.db.prepare('SELECT key, value FROM state ORDER BY key').all();
}

function chatsCount(store) {
  return store.db.prepare('SELECT count(*) AS n FROM chats').get().n;
}

// Holds the clock of test t once, before the first lease of the test exists.
const heldTests = new WeakSet();
function holdClock(t, now = NOW) {
  if (heldTests.has(t)) return;
  heldTests.add(t);
  heldClock(t, now);
}

function hookWorld(t, opts) {
  const s = scratch(t, 'issue31-hooks-');
  holdClock(t);
  const home = path.join(s.dir, 'home');
  const ctx = antigravityStore(s, home, opts);
  const take = (chat, name, chatName = 'home') => setIdentity(ctx.store, chat, name, chatName);
  return { s, home, ctx, take };
}

// Resolves when child has ended and its output is read.
function ending(child) {
  let stdout = '';
  let stderr = '';
  let error;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.once('error', (e) => { error = e; });
  return new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ error, status: code, code, signal, stdout, stderr }));
  });
}

// Kills a child that still runs, and waits until it is gone.
async function stopChild(child, done) {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  child.stdio[3]?.resume();
  await done;
}

// Runs a command of hooks.json through /bin/sh, as the app does. No deadline: a
// hook that hangs is stopped by the limit of the test, and killed then.
async function runPluginHook(t, hookKey, eventName, { home, stdin, env = {} }) {
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
  const cmds = hookCommands(hooks[hookKey]?.[eventName]);
  assert.equal(cmds.length, 1, `one ${hookKey}.${eventName} command`);
  const child = spawn('/bin/sh', ['-c', cmds[0].command], {
    cwd: pluginDir,
    env: envWithoutOrca({
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      ...env,
    }),
  });
  const done = ending(child);
  t.after(() => stopChild(child, done));
  child.stdin.on('error', () => {}); // a hook that ends without reading its input closes the pipe
  child.stdin.end(stdin);
  const res = await done;
  assert.equal(res.error, undefined, `spawn: ${res.error?.message}`);
  return res;
}

// The preload of the hook process in the test of the write lock (written to the
// scratch folder and given with --import). It speaks with the test over two
// extra pipes, one line each way, and waits for the test with a read that has
// no deadline, so no time passes at a point where it waits:
// - 'take': the hook is about to take the store's write lock (the test may
//   take the lock first);
// - 'held': a second connection that does not wait found the lock held, and
//   busyTimeout is how long the hook's own connection would wait for it;
// - 'read': the hook read config.json, and whether the write lock was held then.
function lockGate() {
  const fs = process.getBuiltinModule('node:fs');
  const { syncBuiltinESMExports } = process.getBuiltinModule('node:module');
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const exec = DatabaseSync.prototype.exec;
  const tell = (event) => fs.writeSync(3, `${JSON.stringify(event)}\n`);
  const wait = () => {
    const byte = Buffer.alloc(1);
    while (fs.readSync(4, byte) > 0 && byte[0] !== 10);
  };
  const writeLocked = () => {
    const probe = new DatabaseSync(process.env.LOCK_GATE_STORE, { timeout: 0 });
    try {
      exec.call(probe, 'BEGIN IMMEDIATE');
      exec.call(probe, 'ROLLBACK');
      return false;
    } catch (error) {
      if ((error.errcode & 0xff) !== 5) throw error; // 5: SQLITE_BUSY
      return true;
    } finally {
      probe.close();
    }
  };
  DatabaseSync.prototype.exec = function gatedExec(sql) {
    if (/^\s*BEGIN\s+(IMMEDIATE|EXCLUSIVE)\b/i.test(sql)) {
      tell({ event: 'take' });
      wait();
      if (writeLocked()) {
        tell({ event: 'held', busyTimeout: this.prepare('PRAGMA busy_timeout').get().timeout });
        wait();
      }
    }
    return exec.call(this, sql);
  };
  const read = fs.readFileSync;
  fs.readFileSync = function gatedRead(file, ...rest) {
    if (file === process.env.LOCK_GATE_CONFIG) tell({ event: 'read', writeLocked: writeLocked() });
    return read.call(fs, file, ...rest);
  };
  syncBuiltinESMExports();
}

// ============================================================ SessionStart

test('sessionStartFor returns {} and writes nothing to chats or state (no antigravity-chat:* row)', async (t) => {
  const { sessionStartFor } = await loadSessionStart();
  const w = hookWorld(t);
  const stateBefore = allStateRows(w.ctx.store);
  const out = sessionStartFor({
    input: sessionInput({ conversationId: 'conv-42', transcriptPath: APP_TRANSCRIPT }),
    env: {},
    home: w.home,
    now: NOW,
  });
  assert.equal(out, '{}');
  assert.equal(chatsCount(w.ctx.store), 0, 'never writes to chats table');
  assert.equal(stateRow(w.ctx.store, 'conv-42'), null, 'no antigravity-chat:conv-42 row written');
  assert.deepEqual(antigravityChatRows(w.ctx.store), [], 'no antigravity-chat:* rows in state');
  assert.deepEqual(allStateRows(w.ctx.store), stateBefore, 'writes nothing at all to state');
});

test('sessionStartFor when off, missing conversationId, desktop app, or missing store returns {} and creates/writes nothing', async (t) => {
  const { sessionStartFor } = await loadSessionStart();

  // With existing store: off / invalid inputs write nothing to state or chats.
  const w = hookWorld(t);
  const stateBefore = allStateRows(w.ctx.store);
  const offCases = [
    ['ORCA_PANE_KEY', sessionInput({ conversationId: 'conv-orca1' }), { ORCA_PANE_KEY: 'p1' }],
    ['ORCA_AGENT_PANE', sessionInput({ conversationId: 'conv-orca2' }), { ORCA_AGENT_PANE: '1' }],
    ['ORCA_AGENT_SESSION_ID', sessionInput({ conversationId: 'conv-orca3' }), { ORCA_AGENT_SESSION_ID: 's1' }],
    ['ORCA_TERMINAL_HANDLE', sessionInput({ conversationId: 'conv-orca4' }), { ORCA_TERMINAL_HANDLE: 'term-1' }],
    ['antigravity-cli', sessionInput({ conversationId: 'conv-cli', transcriptPath: CLI_TRANSCRIPT }), {}],
    ['antigravity-ide', sessionInput({ conversationId: 'conv-ide', transcriptPath: IDE_TRANSCRIPT }), {}],
    ['empty conversationId', sessionInput({ conversationId: '' }), {}],
    ['missing conversationId', sessionInput({ conversationId: undefined }), {}],
  ];
  for (const [label, input, env] of offCases) {
    assert.equal(sessionStartFor({ input, env, home: w.home, now: NOW }), '{}', label);
  }
  assert.deepEqual(antigravityChatRows(w.ctx.store), [], 'no antigravity-chat:* rows when off or missing conversationId');
  assert.equal(chatsCount(w.ctx.store), 0);

  // Desktop app input also returns '{}' and writes no antigravity-chat:* row.
  assert.equal(sessionStartFor({ input: sessionInput({ conversationId: 'conv-ok' }), env: {}, home: w.home, now: NOW }), '{}');
  assert.equal(stateRow(w.ctx.store, 'conv-ok'), null, 'desktop app SessionStart writes no antigravity-chat:conv-ok row');
  assert.deepEqual(antigravityChatRows(w.ctx.store), [], 'no antigravity-chat:* rows after desktop app SessionStart');
  assert.deepEqual(allStateRows(w.ctx.store), stateBefore, 'state unchanged after SessionStart');
  assert.equal(chatsCount(w.ctx.store), 0);

  // Missing store: creates nothing under home, even if config.json exists.
  const s2 = scratch(t, 'issue31-ss-nostore-');
  const bareHome = path.join(s2.dir, 'home');
  fs.mkdirSync(bareHome);
  assert.equal(sessionStartFor({ input: sessionInput({ conversationId: 'conv-1' }), env: {}, home: bareHome, now: NOW }), '{}');
  assert.deepEqual(listTree(bareHome), [], 'nothing created under bare home');
  const dir = path.dirname(antigravityStoreFile(bareHome));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}\n');
  assert.equal(sessionStartFor({ input: sessionInput({ conversationId: 'conv-1' }), env: {}, home: bareHome, now: NOW }), '{}');
  assert.deepEqual(listTree(bareHome), ['.heyfleet', '.heyfleet/antigravity', '.heyfleet/antigravity/config.json']);
});

test('real SessionStart hook command prints {}, exits 0, writes no antigravity-chat:* row; safe on bad stdin/off/no store', posixOnly, async (t) => {
  const w = hookWorld(t);
  const stateBefore = allStateRows(w.ctx.store);
  const ok = await runPluginHook(t, 'heyfleet-session', 'SessionStart', {
    home: w.home,
    stdin: JSON.stringify(sessionInput({ conversationId: 'conv-cli-run' })),
  });
  assert.equal(ok.status, 0, `stderr: ${ok.stderr}`);
  assert.deepEqual(JSON.parse(ok.stdout), {});
  assert.equal(stateRow(w.ctx.store, 'conv-cli-run'), null, 'CLI SessionStart writes no antigravity-chat:conv-cli-run row');
  assert.deepEqual(antigravityChatRows(w.ctx.store), [], 'CLI SessionStart writes no antigravity-chat:* rows');
  assert.deepEqual(allStateRows(w.ctx.store), stateBefore, 'CLI SessionStart writes nothing to state');
  assert.equal(chatsCount(w.ctx.store), 0);

  for (const bad of ['{not json', '', 'null', '[]']) {
    const r = await runPluginHook(t, 'heyfleet-session', 'SessionStart', { home: w.home, stdin: bad });
    assert.equal(r.status, 0, `bad stdin ${JSON.stringify(bad)}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), {});
  }

  const orca = await runPluginHook(t, 'heyfleet-session', 'SessionStart', {
    home: w.home,
    stdin: JSON.stringify(sessionInput({ conversationId: 'conv-under-orca' })),
    env: { ORCA_PANE_KEY: 'pane-1' },
  });
  assert.equal(orca.status, 0, orca.stderr);
  assert.deepEqual(JSON.parse(orca.stdout), {});
  assert.equal(stateRow(w.ctx.store, 'conv-under-orca'), null);

  const s2 = scratch(t, 'issue31-ss-cmd-nostore-');
  const bareHome = path.join(s2.dir, 'home');
  fs.mkdirSync(bareHome);
  const noStore = await runPluginHook(t, 'heyfleet-session', 'SessionStart', {
    home: bareHome,
    stdin: JSON.stringify(sessionInput({ conversationId: 'conv-1' })),
  });
  assert.equal(noStore.status, 0, noStore.stderr);
  assert.deepEqual(JSON.parse(noStore.stdout), {});
  assert.deepEqual(listTree(bareHome), []);
});

// ============================================================ PreInvocation

test('preInvocationFor at invocationNum 0 returns exact injectSteps shape with no extra keys and no notice body', async (t) => {
  const { preInvocationFor } = await loadPreInvocation();
  const w = hookWorld(t);
  w.take('conv-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', body: 'SECRET-NOTICE-TEXT see PR #99' }]);

  const out = preInvocationFor({
    input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }),
    env: {},
    home: w.home,
    now: NOW,
  });
  const parsed = JSON.parse(out);
  assert.deepEqual(parsed, hintEnvelope('heyfleet: 1 unread for kq'));
  assert.deepEqual(Object.keys(parsed), ['injectSteps'], 'no extra top-level keys');
  assert.deepEqual(Object.keys(parsed.injectSteps[0]), ['systemMessage'], 'no extra step keys');
  assert.deepEqual(Object.keys(parsed.injectSteps[0].systemMessage), ['systemMessage'], 'no extra systemMessage keys');
  assert.ok(!out.includes('SECRET-NOTICE-TEXT'), 'notice body never enters hook output');
  assert.equal(stateRow(w.ctx.store, 'conv-1'), null, 'writes no antigravity-chat:conv-1 row in state');
  assert.deepEqual(antigravityChatRows(w.ctx.store), [], 'writes no antigravity-chat:* rows in state');
});

test('two turns without calling inbox give one hint; a new notice later hints with total unread count', async (t) => {
  const { preInvocationFor } = await loadPreInvocation();
  const w = hookWorld(t);
  w.take('conv-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', body: 'first notice' }]);

  const turn1 = preInvocationFor({
    input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }),
    env: {},
    home: w.home,
    now: NOW,
  });
  assert.deepEqual(JSON.parse(turn1), hintEnvelope(unreadLine(1, 'kq')));

  const turn2 = preInvocationFor({
    input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }),
    env: {},
    home: w.home,
    now: NOW + 1000,
  });
  assert.equal(turn2, '{}', 'second turn without calling inbox gives no second hint');

  // A second notice arrives while the first is still unread: count is all current unread (2).
  await w.ctx.seed([{ n: 2, toBot: 'kq', body: 'second notice' }], { now: NOW + 1500 });
  const turn3 = preInvocationFor({
    input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }),
    env: {},
    home: w.home,
    now: NOW + 2000,
  });
  assert.deepEqual(JSON.parse(turn3), hintEnvelope(unreadLine(2, 'kq')));
});

test('preInvocationFor only claims and hints at invocationNum === 0 (1, 2, 3, missing, null, "0" return {} and claim nothing)', async (t) => {
  const { preInvocationFor } = await loadPreInvocation();
  const w = hookWorld(t);
  w.take('conv-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);

  for (const inv of [1, 2, 3, undefined, null, '0', -1]) {
    const out = preInvocationFor({
      input: preInvocationInput({ conversationId: 'conv-1', invocationNum: inv }),
      env: {},
      home: w.home,
      now: NOW,
    });
    assert.equal(out, '{}', `invocationNum=${JSON.stringify(inv)} returns {}`);
  }
  assert.deepEqual(antigravityChatRows(w.ctx.store), [], 'invocationNum !== 0 writes no antigravity-chat:* row in state');

  // Contrast: nothing was claimed above, so invocationNum === 0 still gets the hint.
  const zero = preInvocationFor({
    input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }),
    env: {},
    home: w.home,
    now: NOW,
  });
  assert.deepEqual(JSON.parse(zero), hintEnvelope(unreadLine(1, 'kq')));
  assert.deepEqual(antigravityChatRows(w.ctx.store), [], 'invocationNum === 0 writes no antigravity-chat:* row in state');
});

test('preInvocationFor: chat with no identity returns {} and claims nothing', async (t) => {
  const { preInvocationFor } = await loadPreInvocation();
  const w = hookWorld(t);
  w.take('conv-kq', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }, { n: 2, toBot: 'ops' }]);

  assert.equal(
    preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-anon', invocationNum: 0 }), env: {}, home: w.home, now: NOW }),
    '{}',
  );
  // Claimed nothing: taking ops/home later still gets the hint.
  w.take('conv-anon', 'ops');
  const after = preInvocationFor({
    input: preInvocationInput({ conversationId: 'conv-anon', invocationNum: 0 }),
    env: {},
    home: w.home,
    now: NOW,
  });
  assert.deepEqual(JSON.parse(after), hintEnvelope(unreadLine(1, 'ops')));
  assert.deepEqual(
    JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-kq', invocationNum: 0 }), env: {}, home: w.home, now: NOW })),
    hintEnvelope(unreadLine(1, 'kq')),
  );
});

test('preInvocationFor routes named chat, home, default fallback main, and live config fallback changes', async (t) => {
  const { preInvocationFor } = await loadPreInvocation();

  // Named chat vs home
  {
    const w = hookWorld(t);
    w.take('conv-home', 'kq');
    w.take('conv-rev', 'kq', 'review');
    await w.ctx.seed([{ n: 1, toBot: 'kq' }, { n: 2, toBot: 'kq', toChat: 'nobody' }, { n: 3, toBot: 'kq', toChat: 'review' }]);

    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-home' }), env: {}, home: w.home, now: NOW })),
      hintEnvelope(unreadLine(2, 'kq')),
    );
    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-rev' }), env: {}, home: w.home, now: NOW })),
      hintEnvelope(unreadLine(1, 'kq')),
    );
  }

  // Default fallback 'main', then live changes to 'helper' and to 'triage'
  {
    const w = hookWorld(t);
    w.take('conv-main', 'main');
    w.take('conv-helper', 'helper');
    w.take('conv-triage', 'triage');
    w.take('conv-ops', 'ops');
    await w.ctx.seed([{ n: 1, toBot: 'unknown-1' }]);

    assert.equal(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-helper' }), env: {}, home: w.home, now: NOW }), '{}');
    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-main' }), env: {}, home: w.home, now: NOW })),
      hintEnvelope(unreadLine(1, 'main')),
    );

    // fallback 'helper' -> routes to helper, not main
    writeConfig(w.home, { fallback: 'helper' });
    await w.ctx.seed([{ n: 2, toBot: 'unknown-2' }], { now: NOW + 100 });
    assert.equal(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-main' }), env: {}, home: w.home, now: NOW + 200 }), '{}');
    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-helper' }), env: {}, home: w.home, now: NOW + 200 })),
      hintEnvelope(unreadLine(2, 'helper')),
    );

    // Changed to 'triage' -> routes to triage, not ops
    writeConfig(w.home, { fallback: 'triage' });
    await w.ctx.seed([{ n: 3, toBot: 'unknown-3' }], { now: NOW + 300 });
    assert.equal(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-ops' }), env: {}, home: w.home, now: NOW + 400 }), '{}');
    assert.deepEqual(
      JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-triage' }), env: {}, home: w.home, now: NOW + 400 })),
      hintEnvelope(unreadLine(3, 'triage')),
    );
  }
});

test('preInvocationFor reads fallback under SQLite write lock when config.json changes while waiting', posixOnly, async (t) => {
  assert.ok(fs.existsSync(path.join(hooksDir, 'pre-invocation.js')), 'hooks/pre-invocation.js exists');
  const s = scratch(t, 'issue31-preinv-lock-');
  const home = path.join(s.dir, 'home');
  // The hook processes read the real clock: the notice is dated by it.
  const base = Date.now() - MINUTE;
  holdClock(t, Date.now());
  const ctx = antigravityStore(s, home, { base });
  writeConfig(home, { fallback: 'ops' });
  setIdentity(ctx.store, 'conv-ops', 'ops');
  setIdentity(ctx.store, 'conv-triage', 'triage');
  await ctx.seed([{ n: 1, toBot: 'kx', wake: false }], { now: base + 1000 });
  const gate = path.join(s.dir, 'lock-gate.mjs');
  fs.writeFileSync(gate, `(${lockGate})();\n`);

  const locker = new DatabaseSync(ctx.file);
  let locked = false;
  const lock = () => {
    locker.exec('BEGIN IMMEDIATE');
    locked = true;
  };
  const unlock = () => {
    locker.exec('COMMIT');
    locked = false;
  };
  s.onCleanup(() => {
    if (locked) locker.exec('ROLLBACK');
    locker.close();
  });

  const runChild = (conversationId, { gated = false } = {}) => {
    const preload = gated ? ['--import', pathToFileURL(gate).href] : [];
    const child = spawn(process.execPath, [...preload, path.join(hooksDir, 'pre-invocation.js')], {
      env: envWithoutOrca({
        HOME: home,
        USERPROFILE: home,
        LOCK_GATE_STORE: ctx.file,
        LOCK_GATE_CONFIG: path.join(antigravityDir(home), 'config.json'),
      }),
      stdio: ['pipe', 'pipe', 'pipe', ...(gated ? ['pipe', 'pipe'] : [])],
    });
    const done = ending(child);
    s.onCleanup(() => stopChild(child, done));
    child.stdin.end(JSON.stringify(preInvocationInput({ conversationId, invocationNum: 0 })));
    if (!gated) return { child, done };
    child.stdio[4].on('error', () => {}); // a hook that has ended takes no more lines
    return {
      child,
      done,
      events: readline.createInterface({ input: child.stdio[3] }),
      go: () => child.stdio[4].write('\n'),
    };
  };

  // The write lock is held each time conv-ops takes it. At the first such wait
  // config.json changes, and only then is the lock let go.
  lock();
  const opsProc = runChild('conv-ops', { gated: true });
  const waits = []; // the busy timeout at each wait for the held lock
  const reads = []; // whether the write lock was held at each read of config.json
  for await (const line of opsProc.events) {
    const event = JSON.parse(line);
    if (event.event === 'take') {
      if (!locked) lock();
      opsProc.go();
    } else if (event.event === 'held') {
      assert.equal(opsProc.child.exitCode, null, 'set-up: pre-invocation hook is waiting on SQLite write lock');
      assert.ok(event.busyTimeout >= 400, `the hook waits for the write lock, and not only ${event.busyTimeout} ms`);
      waits.push(event.busyTimeout);
      writeConfig(home, { fallback: 'triage' });
      unlock();
      opsProc.go();
    } else {
      reads.push(event.writeLocked);
    }
  }
  assert.ok(waits.length > 0, 'set-up: pre-invocation hook met the held SQLite write lock');

  const opsOut = await opsProc.done;
  assert.equal(opsOut.code, 0, opsOut.stderr);
  assert.deepEqual(JSON.parse(opsOut.stdout), {}, 'conv-ops gets {} after fallback moved to triage');
  assert.ok(reads.length > 0, 'set-up: the hook read config.json');
  assert.deepEqual(reads.filter((held) => !held), [], 'the fallback is read only while the write lock is held');

  const triageOut = await runChild('conv-triage').done;
  assert.equal(triageOut.code, 0, triageOut.stderr);
  assert.deepEqual(JSON.parse(triageOut.stdout), hintEnvelope(unreadLine(1, 'triage')));
});

test('preInvocationFor hints only current unread, unexpired, from-friend notices (one for information too)', async (t) => {
  const { preInvocationFor } = await loadPreInvocation();
  const cases = [
    { name: 'read via markRead', after: (store, made) => assert.equal(markRead(store, [made[1].id]), 1), now: NOW },
    { name: 'read via readInbox', after: (store) => assert.equal(readAll(store, { chat: 'conv-zz', now: NOW }).length, 1), now: NOW },
    { name: 'expired at exact expires', now: T0 + HOUR },
    { name: 'sender removed', from: C, after: (store) => removeFriend(store, { peerId: C.id, now: T0 + 3 * MINUTE }), now: NOW },
  ];
  for (const c of cases) {
    await t.test(c.name, async (st) => {
      const w = hookWorld(st);
      w.take('conv-kq', 'kq');
      w.take('conv-zz', 'zz');
      const made = await w.ctx.seed([
        { n: 1, toBot: 'kq', wake: true, expires: T0 + 2 * HOUR },
        { n: 2, toBot: 'zz', from: c.from, wake: false, expires: T0 + HOUR },
        { n: 3, toBot: 'kq', wake: false, expires: T0 + 2 * HOUR },
      ]);
      c.after?.(w.ctx.store, made);
      assert.equal(
        preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-zz' }), env: {}, home: w.home, now: c.now }),
        '{}',
      );
      assert.deepEqual(
        JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-kq' }), env: {}, home: w.home, now: c.now })),
        hintEnvelope(unreadLine(2, 'kq')),
        'contrast: both current notices for kq are hinted',
      );
    });
  }
});

test('preInvocationFor when off, missing conversationId, or no store returns {}, creates nothing, claims nothing', async (t) => {
  const { preInvocationFor } = await loadPreInvocation();
  const w = hookWorld(t);
  w.take('conv-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);

  const offCases = [
    ['ORCA_PANE_KEY', preInvocationInput({ conversationId: 'conv-1' }), { ORCA_PANE_KEY: 'p1' }],
    ['ORCA_AGENT_PANE', preInvocationInput({ conversationId: 'conv-1' }), { ORCA_AGENT_PANE: '1' }],
    ['ORCA_AGENT_SESSION_ID', preInvocationInput({ conversationId: 'conv-1' }), { ORCA_AGENT_SESSION_ID: 's1' }],
    ['ORCA_STRUCTURED_SESSION', preInvocationInput({ conversationId: 'conv-1' }), { ORCA_STRUCTURED_SESSION: '1' }],
    ['antigravity-cli', preInvocationInput({ conversationId: 'conv-1', transcriptPath: CLI_TRANSCRIPT }), {}],
    ['antigravity-ide', preInvocationInput({ conversationId: 'conv-1', transcriptPath: IDE_TRANSCRIPT }), {}],
    ['empty conversationId', preInvocationInput({ conversationId: '' }), {}],
    ['missing conversationId', preInvocationInput({ conversationId: undefined }), {}],
  ];
  for (const [label, input, env] of offCases) {
    assert.equal(preInvocationFor({ input, env, home: w.home, now: NOW }), '{}', label);
  }
  // Nothing was claimed by any off call:
  assert.deepEqual(
    JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1' }), env: {}, home: w.home, now: NOW })),
    hintEnvelope(unreadLine(1, 'kq')),
  );

  // Missing store: creates nothing under home.
  const s2 = scratch(t, 'issue31-pi-nostore-');
  const bareHome = path.join(s2.dir, 'home');
  fs.mkdirSync(bareHome);
  assert.equal(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1' }), env: {}, home: bareHome, now: NOW }), '{}');
  assert.deepEqual(listTree(bareHome), []);
});

test('real PreInvocation hook command hints once on turn 1 (invocationNum 0), {} on turn 2, invocationNum 1, off, bad stdin, and missing store', posixOnly, async (t) => {
  const s = scratch(t, 'issue31-pi-cmd-');
  const home = path.join(s.dir, 'home');
  // The hook processes read the real clock: the notice is dated by it.
  const base = Date.now() - MINUTE;
  holdClock(t, Date.now());
  const ctx = antigravityStore(s, home, { base });
  setIdentity(ctx.store, 'conv-1', 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq', body: 'PRIVATE-BODY' }], { now: base + 1000 });

  // Off under Orca and antigravity-cli claims nothing.
  for (const [label, stdin, env] of [
    ['Orca', JSON.stringify(preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 })), { ORCA_PANE_KEY: 'p1' }],
    ['agy CLI', JSON.stringify(preInvocationInput({ conversationId: 'conv-1', transcriptPath: CLI_TRANSCRIPT, invocationNum: 0 })), {}],
    ['invocationNum 1', JSON.stringify(preInvocationInput({ conversationId: 'conv-1', invocationNum: 1 })), {}],
    ['bad json', '{not json', {}],
    ['empty stdin', '', {}],
  ]) {
    const r = await runPluginHook(t, 'heyfleet-hint', 'PreInvocation', { home, stdin, env });
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), {}, `${label}: prints {}`);
  }

  // Turn 1 (invocationNum 0): exact hint, no notice body, and no antigravity-chat:* row in state.
  assert.deepEqual(antigravityChatRows(ctx.store), [], 'CLI invocationNum 1 wrote no antigravity-chat:* row');
  const t1 = await runPluginHook(t, 'heyfleet-hint', 'PreInvocation', {
    home,
    stdin: JSON.stringify(preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 })),
  });
  assert.equal(t1.status, 0, t1.stderr);
  assert.deepEqual(JSON.parse(t1.stdout), hintEnvelope(unreadLine(1, 'kq')));
  assert.ok(!t1.stdout.includes('PRIVATE-BODY'));
  assert.deepEqual(antigravityChatRows(ctx.store), [], 'CLI invocationNum 0 turn 1 writes no antigravity-chat:* row');

  // Turn 2 (invocationNum 0) without calling inbox: {}.
  const t2 = await runPluginHook(t, 'heyfleet-hint', 'PreInvocation', {
    home,
    stdin: JSON.stringify(preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 })),
  });
  assert.equal(t2.status, 0, t2.stderr);
  assert.deepEqual(JSON.parse(t2.stdout), {});
  assert.deepEqual(antigravityChatRows(ctx.store), [], 'CLI invocationNum 0 turn 2 writes no antigravity-chat:* row');

  // Missing store: exits 0, prints {}, creates nothing.
  const bareHome = path.join(s.dir, 'bare-home');
  fs.mkdirSync(bareHome);
  const noStore = await runPluginHook(t, 'heyfleet-hint', 'PreInvocation', {
    home: bareHome,
    stdin: JSON.stringify(preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 })),
  });
  assert.equal(noStore.status, 0, noStore.stderr);
  assert.deepEqual(JSON.parse(noStore.stdout), {});
  assert.deepEqual(listTree(bareHome), []);
});
