// Tests of the fallback in the Codex plugin:
// - scripts/config.js exports fallbackOf(home) using core readFallback.
// - hintFor, wakeDue, startWaker, and startCodexToolServer route unknown names
//   to 'main' by default and to the fallback that config.json names instead
//   — including after config.json changes while running.
//
// Written from openspec/specs/ and docs/design.md.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { wakeDue, startWaker } from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { openStore } from '../../../core/store.js';
import { readAll } from '../../core/helpers/read-all.js';
import { Lease } from '../../../core/lease.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch, pullsOut } from '../../core/fixtures/held-watch.js';
import {
  APP_CODEX, FAST_LONG_LEASE, TOKENS, makeHome, codexStore, transcript, setIdentity,
  codexChat, preToolCall, hookInput, hintObject, queueRecorder, unreadLine, scriptsDir, envWithoutOrca,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const codexConfig = () => import(pathToFileURL(path.join(scriptsDir, 'config.js')).href);

// Release and close a server's mailroom lease/store on failed shutdown before
// scratch removes the temp directory; clean closes are left untouched (2027-01-01).
function closeServerOnFailure(s, server, isClosedCleanly) {
  s.onCleanup(() => {
    if (isClosedCleanly()) return;
    try { server.mailroom?.lease?.release?.(); } catch {}
    try { server.mailroom?.lease?.store?.close?.(); } catch {}
  });
}

function writeConfig(home, patch) {
  const dir = path.join(home, '.heyfleet', 'codex');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const next = { ...prev, ...patch };
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
}

// ============================================================ scripts/config.js

test('Codex scripts/config.js exports fallbackOf(home) resolving fallback, else main', async (t) => {
  const mod = await codexConfig();
  assert.equal(typeof mod.fallbackOf, 'function', 'fallbackOf is exported from plugins/codex/scripts/config.js');
  const { fallbackOf } = mod;

  const s = scratch(t, 'issue57-codex-cfg-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);

  assert.equal(fallbackOf(home), 'main', 'missing config.json');
  writeConfig(home, { machine: 'mac-a' });
  assert.equal(fallbackOf(home), 'main', 'config.json with no fallback');
  writeConfig(home, { fallback: 'triage' });
  assert.equal(fallbackOf(home), 'triage', 'fallback read from config.json');
  for (const bad of ['', 'Not A Name', 42, null]) {
    writeConfig(home, { fallback: bad });
    assert.equal(fallbackOf(home), 'main', `invalid fallback ${JSON.stringify(bad)} defaults to main`);
  }
  fs.writeFileSync(path.join(home, '.heyfleet', 'codex', 'config.json'), '{ damaged');
  assert.equal(fallbackOf(home), 'main', 'damaged JSON defaults to main');
});

// ============================================================ hintFor, wakeDue, startWaker

test('Codex hintFor and wakeDue route unknown names to main/home by default, and hintFor to helper/home with fallback "helper" in config.json', async (t) => {
  const s1 = scratch(t, 'issue57-codex-def-');
  const s2 = scratch(t, 'issue57-codex-named-');
  heldClock(t, NOW);

  // Default -> main/home (not helper/home)
  {
    const home = path.join(s1.dir, 'home');
    const ctx = codexStore(s1, home);
    const desktop = transcript(s1.dir, 'Codex Desktop');
    await setIdentity(ctx.store, 'chat-main', 'main');
    await setIdentity(ctx.store, 'chat-helper', 'helper');
    await ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);

    const q = queueRecorder(true);
    assert.deepEqual(
      await wakeDue(ctx.store, { lease: ctx.lease, queue: q.queue, now: NOW, log: () => {} }),
      [{ bot: 'main', chat: 'chat-main', ok: true }],
    );
    assert.deepEqual(q.calls.map(([c]) => c), ['chat-main']);

    // A notice after the wake -> hintFor routes to main/home only
    await ctx.seed([{ n: 2, toBot: 'ky', wake: false }], { now: NOW });
    assert.equal(hintFor({ input: hookInput({ session: 'chat-helper', transcriptPath: desktop }), env: {}, home, now: NOW }), '');
    assert.deepEqual(
      JSON.parse(hintFor({ input: hookInput({ session: 'chat-main', transcriptPath: desktop }), env: {}, home, now: NOW })),
      hintObject(unreadLine(2, 'main')),
    );
  }

  // config.json fallback 'helper' -> helper/home (not main/home)
  {
    const home = path.join(s2.dir, 'home');
    const ctx = codexStore(s2, home);
    const desktop = transcript(s2.dir, 'Codex Desktop');
    writeConfig(home, { fallback: 'helper' });
    await setIdentity(ctx.store, 'chat-main', 'main');
    await setIdentity(ctx.store, 'chat-helper', 'helper');
    await ctx.seed([{ n: 1, toBot: 'kx', wake: false }]);

    assert.equal(hintFor({ input: hookInput({ session: 'chat-main', transcriptPath: desktop }), env: {}, home, now: NOW }), '');
    assert.deepEqual(
      JSON.parse(hintFor({ input: hookInput({ session: 'chat-helper', transcriptPath: desktop }), env: {}, home, now: NOW })),
      hintObject(unreadLine(1, 'helper')),
    );
  }
});

test('Codex wakeDue and startWaker accept fallback as a string or a function', { timeout: 20_000 }, async (t) => {
  const s = scratch(t, 'issue57-codex-waker-');
  const clock = heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  await setIdentity(ctx.store, 'chat-triage', 'triage');
  await setIdentity(ctx.store, 'chat-ops', 'ops');
  await setIdentity(ctx.store, 'chat-intake', 'intake');

  // wakeDue: fallback as a string
  await ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const q1 = queueRecorder(true);
  assert.deepEqual(
    await wakeDue(ctx.store, { lease: ctx.lease, queue: q1.queue, now: NOW, fallback: 'triage', log: () => {} }),
    [{ bot: 'triage', chat: 'chat-triage', ok: true }],
  );
  assert.deepEqual(q1.calls.map(([c]) => c), ['chat-triage']);

  // startWaker: fallback as a function, following a live change
  let current = 'triage';
  const q2 = queueRecorder(true);
  const running = startWaker({
    store: ctx.store,
    lease: ctx.lease,
    queue: q2.queue,
    everyMs: 10,
    clock: () => NOW + 1000,
    fallback: () => current,
    log: () => {},
  });
  let stopPromise = null;
  s.onCleanup(async () => {
    if (!stopPromise) stopPromise = running.stop();
    await clock.finish(stopPromise, 'waker stop', 200);
  });

  current = 'intake';
  await ctx.seed([{ n: 2, toBot: 'ky', wake: true }], { now: NOW + 1000 });
  await clock.until(() => q2.calls.length >= 1, 'intake/home wake', 200);
  assert.deepEqual(q2.calls.map(([c]) => c), ['chat-intake']);
  assert.ok(q2.calls[0][1].startsWith(unreadLine(2, 'intake')), q2.calls[0][1]);

  const callsBeforeStop = q2.calls.length;
  stopPromise = running.stop();
  await clock.finish(stopPromise, 'waker stop', 200);
  await clock.runDue();
  assert.equal(q2.calls.length, callsBeforeStop, 'no late wake immediately after stop');
  await watch(clock, 50, (passed) => {
    assert.equal(q2.calls.length, callsBeforeStop, `no late wake ${passed} ms after stop`);
  });
});

// ============================================================ end-to-end live reload through startCodexToolServer

test('Codex: fallback "triage" in config.json routes hint, wake, and inbox to triage/home only, and follows live change to "intake"', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'issue57-codex-live-');
  const clock = heldClock(t, NOW);
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  writeConfig(b.home, { fallback: 'triage' });

  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const pubsub = google.client('codex');
  const pulls = pullsOut(pubsub, 20);
  const base = NOW - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  await setIdentity(ctx.store, 'chat-triage', 'triage');
  await setIdentity(ctx.store, 'chat-ops', 'ops');
  await setIdentity(ctx.store, 'chat-intake', 'intake');
  ctx.lease.release();

  const q = queueRecorder(true);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startCodexToolServer({
    home: b.home,
    env: {},
    parentExecutable: APP_CODEX,
    input,
    output,
    pubsub,
    tokens: TOKENS,
    certs,
    queue: q.queue,
    wakeEveryMs: 20,
    log: () => {},
    mailroom: FAST_LONG_LEASE,
  });
  let closedCleanly = false;
  closeServerOnFailure(s, server, () => closedCleanly);
  const other = openStore(ctx.file);
  s.onCleanup(() => other.close());
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
  const desktop = transcript(s.dir, 'Codex Desktop');
  const { chatFor } = await codexChat();

  const inbox = async (chat) => {
    const updated = JSON.parse(
      chatFor({ input: preToolCall({ session: chat, transcriptPath: desktop, tool: 'inbox', args: {} }), env: {}, home: b.home }),
    ).hookSpecificOutput.updatedInput;
    return (await clock.finish(client.call('inbox', updated), `inbox call for ${chat}`, 200)).content.map((c) => c.text).join('');
  };
  const hint = (chat) => hintFor({ input: hookInput({ session: chat, transcriptPath: desktop }), env: {}, home: b.home });
  const seedNow = async (list) => {
    // takeoverMs: 0 requires heartbeat < now, so until() advances by 1 ms when needed.
    await clock.until(() => intruder.tryAcquire() === true, 'test to take lease', 500);
    try {
      return await ctx.seed(list, { now: Date.now(), seedLease: intruder });
    } finally {
      intruder.release();
    }
  };

  let wakeBeforeStop = 0;
  let pullsBeforeStop = 0;
  try {
    assert.equal(server.on, true);
    await clock.finish(client.initialize(), 'initialize', 200);
    await clock.until(() => server.mailroom.state === 'active', 'mailroom active');

    // Phase 1: fallback 'triage'; 'ops' and 'intake' hold chats too
    const [m1] = await seedNow([{ n: 1, toBot: 'kx', wake: true, body: 'BODY-triage-wake' }]);
    await clock.until(() => q.calls.length >= 1, 'triage/home wake');
    assert.equal(q.calls[0][0], 'chat-triage', `woken: ${JSON.stringify(q.calls.map(([c]) => c))}`);
    assert.ok(q.calls[0][1].startsWith(unreadLine(1, 'triage')), q.calls[0][1]);

    assert.ok(!(await inbox('chat-ops')).includes('BODY-triage-wake'), 'ops/home reads nothing');
    assert.ok(!(await inbox('chat-intake')).includes('BODY-triage-wake'), 'intake/home reads nothing');
    assert.equal(ctx.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(m1.id).state, 'unread');
    assert.ok((await inbox('chat-triage')).includes('BODY-triage-wake'), 'triage/home reads it');

    // A notice for information goes the same way, to triage/home. Since
    // 2026-12-28 at most one line of ours waits in a chat's queue, and
    // triage/home's line has not started (no hook runs here): the waiting line
    // announces the notice, which takes a claim, so it gets no line and no
    // hint of its own. Until then it got a second line. The wait is for the
    // claim: until a round takes it, triage/home's hint names the notice.
    await seedNow([{ n: 2, toBot: 'kz', wake: false, body: 'BODY-triage-info' }]);
    await clock.until(() => hint('chat-triage') === '', 'the waiting line of triage/home to announce the information');
    assert.equal(q.calls.length, 1, `no second line: ${JSON.stringify(q.calls.map(([c]) => c))}`);
    for (const chat of ['chat-ops', 'chat-intake', 'chat-triage']) assert.equal(hint(chat), '', chat);
    assert.ok((await inbox('chat-triage')).includes('BODY-triage-info'));

    // Phase 2: live change config.json fallback from 'triage' to 'intake'
    writeConfig(b.home, { fallback: 'intake' });

    const [m3] = await seedNow([{ n: 3, toBot: 'ky', wake: true, body: 'BODY-intake-wake' }]);
    await clock.until(() => q.calls.length >= 2, 'intake/home wake after live reload');
    assert.equal(q.calls[1][0], 'chat-intake', `woken: ${JSON.stringify(q.calls.map(([c]) => c))}`);
    assert.ok(q.calls[1][1].startsWith(unreadLine(1, 'intake')), q.calls[1][1]);

    assert.ok(!(await inbox('chat-triage')).includes('BODY-intake-wake'), 'triage/home no longer fallback');
    assert.ok(!(await inbox('chat-ops')).includes('BODY-intake-wake'), 'ops/home still reads nothing');
    assert.equal(ctx.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(m3.id).state, 'unread');

    // Its line still waits, so the next notice brings no second one: the
    // waiting line announces it (2026-12-28), and no chat gets a hint for it.
    await seedNow([{ n: 4, toBot: 'kw', wake: false, body: 'BODY-intake-info' }]);
    await clock.until(() => hint('chat-intake') === '', 'the waiting line of intake/home to announce the information');
    assert.equal(hint('chat-triage'), '');
    assert.equal(hint('chat-ops'), '');
    // One in each answer since 2026-12-24, the oldest first.
    for (const body of ['BODY-intake-wake', 'BODY-intake-info']) assert.ok((await inbox('chat-intake')).includes(body), 'intake/home reads it');
    assert.equal(q.calls.length, 2);

    wakeBeforeStop = q.calls.length;
    pullsBeforeStop = pubsub.calls.length;
  } finally {
    intruder.release();
    client.end();
    await clock.finish(server.closed, 'closed', Math.max(200, pulls() + 200));
    closedCleanly = true;
  }
  await clock.runDue();
  assert.equal(q.calls.length, wakeBeforeStop, 'no late wake immediately after close');
  assert.equal(pubsub.calls.length, pullsBeforeStop, 'no late pull immediately after close');
  await watch(clock, 50, (passed) => {
    assert.equal(q.calls.length, wakeBeforeStop, `no late wake ${passed} ms after close`);
    assert.equal(pubsub.calls.length, pullsBeforeStop, `no late pull ${passed} ms after close`);
  });
});

// ============================================================ when the fallback is read

// wakeDue resolves fallback inside each chat's own lease
// transaction right before each queue, not once before looping over all chats.
test('wakeDue mid-round fallback change during chat-alpha queue: wakes chat-alpha and chat-triage, never chat-ops', async (t) => {
  const s = scratch(t, 'issue57-r1-mid-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  await setIdentity(ctx.store, 'chat-alpha', 'alpha');
  await setIdentity(ctx.store, 'chat-ops', 'ops');
  await setIdentity(ctx.store, 'chat-triage', 'triage');
  await ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'for alpha' },
    { n: 2, toBot: 'kx', wake: true, body: 'for unknown kx' },
  ]);

  let current = 'ops';
  const calls = [];
  const queue = async (chat, message) => {
    calls.push([chat, message]);
    if (chat === 'chat-alpha') current = 'triage';
    return true;
  };

  const result = await wakeDue(ctx.store, {
    lease: ctx.lease,
    queue,
    now: NOW,
    fallback: () => current,
    log: () => {},
  });

  assert.deepEqual(calls.map(([c]) => c), ['chat-alpha', 'chat-triage'], `calls: ${JSON.stringify(calls)}`);
  assert.deepEqual(result, [
    { bot: 'alpha', chat: 'chat-alpha', ok: true },
    { bot: 'triage', chat: 'chat-triage', ok: true },
  ]);
  assert.ok(calls[1][1].startsWith(unreadLine(1, 'triage')), calls[1][1]);
  assert.deepEqual(readAll(ctx.store, { chat: 'chat-ops', fallback: 'triage', now: NOW }), []);
  assert.deepEqual(readAll(ctx.store, { chat: 'chat-triage', fallback: 'triage', now: NOW }).map((n) => n.body), ['for unknown kx']);
});

// Within one chat's selection transaction, the fallback
// function is read ONCE and reused for both the untried and all unread notices.
test('wakeDue resolves fallback once per chat transaction and reuses it for both unread counts', async (t) => {
  const s = scratch(t, 'issue57-r1-once-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  await setIdentity(ctx.store, 'chat-alpha', 'alpha');
  await setIdentity(ctx.store, 'chat-ops', 'ops');
  await ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'for alpha' },
    { n: 2, toBot: 'kx', wake: true, body: 'unknown one' },
    { n: 3, toBot: 'ky', wake: false, body: 'unknown for information' },
  ]);

  let reads = 0;
  // First read is for chat-alpha's transaction, second read is for chat-ops's
  // transaction. A third read (e.g., reading a second time inside chat-ops for
  // the total unread count) would flip to 'triage' and produce 0 unread for ops.
  const fallback = () => {
    reads += 1;
    return reads <= 2 ? 'ops' : 'triage';
  };
  const q = queueRecorder(true);
  const result = await wakeDue(ctx.store, {
    lease: ctx.lease,
    queue: q.queue,
    now: NOW,
    fallback,
    log: () => {},
  });

  assert.equal(reads, 2, `fallback read once per chat transaction (got ${reads})`);
  assert.deepEqual(result, [
    { bot: 'alpha', chat: 'chat-alpha', ok: true },
    { bot: 'ops', chat: 'chat-ops', ok: true },
  ]);
  const opsMsg = q.calls.find(([c]) => c === 'chat-ops')?.[1] ?? '';
  assert.ok(opsMsg.startsWith(unreadLine(2, 'ops')), `both counts used the single resolved fallback: ${opsMsg}`);
});

// Preload for the hook child process in the write-lock test (written to the
// scratch folder and passed with --import). Communicates over fds 3 and 4
// with blocking reads that have no deadline, so timing never decides a verdict:
// - 'take': about to acquire the store's write lock;
// - 'held': a second connection with timeout 0 hit SQLITE_BUSY, and reports
//   the hook connection's PRAGMA busy_timeout;
// - 'read': config.json was read, and whether the write lock was held then.
function lockGate() {
  const fs = process.getBuiltinModule('node:fs');
  const path = process.getBuiltinModule('node:path');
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
  const targetConfig = path.resolve(process.env.LOCK_GATE_CONFIG);
  fs.readFileSync = function gatedRead(file, ...rest) {
    if (typeof file === 'string' && path.resolve(file) === targetConfig) {
      tell({ event: 'read', writeLocked: writeLocked() });
    }
    return read.call(fs, file, ...rest);
  };
  syncBuiltinESMExports();
}

// The Codex hint hook reads config.json fallback UNDER the SQLite
// write lock, so a config rewrite while waiting on the lock is observed.
test('Codex hint hook reads fallback under the SQLite write lock: config change while waiting gives chat-ops no hint and chat-triage the hint', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue57-r2-codex-');
  const home = path.join(s.dir, 'home');
  // The hook child processes read the real clock: the notice is dated by it.
  const base = Date.now() - MINUTE;
  heldClock(t, Date.now());
  const ctx = codexStore(s, home, { base });
  writeConfig(home, { fallback: 'ops' });
  await setIdentity(ctx.store, 'chat-ops', 'ops');
  await setIdentity(ctx.store, 'chat-triage', 'triage');
  await ctx.seed([{ n: 1, toBot: 'kx', wake: false, body: 'for unknown kx' }], { now: base + 1000 });
  const desktop = transcript(s.dir, 'Codex Desktop');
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
    if (locked) {
      try { locker.exec('ROLLBACK'); } catch {}
    }
    locker.close();
  });

  const runHintChild = (session, { gated = false } = {}) => {
    const preload = gated ? ['--import', pathToFileURL(gate).href] : [];
    const child = spawn(process.execPath, [...preload, path.join(scriptsDir, 'hint.js')], {
      env: envWithoutOrca({
        HOME: home,
        USERPROFILE: home,
        LOCK_GATE_STORE: ctx.file,
        LOCK_GATE_CONFIG: path.join(home, '.heyfleet', 'codex', 'config.json'),
      }),
      stdio: ['pipe', 'pipe', 'pipe', ...(gated ? ['pipe', 'pipe'] : [])],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    const done = Promise.all([
      exited,
      new Promise((resolve) => child.stdout.once('close', resolve)),
      new Promise((resolve) => child.stderr.once('close', resolve)),
    ]).then(([exit]) => ({ ...exit, stdout, stderr }));
    s.onCleanup(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await done;
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(hookInput({ session, transcriptPath: desktop })));
    if (!gated) return { child, done };
    child.stdio[4].on('error', () => {}); // a hook that ended accepts no more lines
    return {
      child,
      done,
      events: readline.createInterface({ input: child.stdio[3] }),
      go: () => child.stdio[4].write('\n'),
    };
  };

  // Hold the write lock whenever chat-ops tries to take it; on the first wait,
  // rewrite config.json to 'triage' and only then release the lock (2027-01-01).
  lock();
  const opsProc = runHintChild('chat-ops', { gated: true });
  const waits = [];
  const reads = [];
  for await (const line of opsProc.events) {
    const event = JSON.parse(line);
    if (event.event === 'take') {
      if (!locked) lock();
      opsProc.go();
    } else if (event.event === 'held') {
      assert.equal(opsProc.child.exitCode, null, 'set-up: chat-ops hook is waiting on the SQLite write lock');
      assert.ok(event.busyTimeout >= 400, `the hook waits for the write lock, not only ${event.busyTimeout} ms`);
      waits.push(event.busyTimeout);
      writeConfig(home, { fallback: 'triage' });
      unlock();
      opsProc.go();
    } else {
      reads.push(event.writeLocked);
    }
  }
  assert.ok(waits.length > 0, 'set-up: chat-ops hook met the held SQLite write lock');

  const opsOut = await opsProc.done;
  assert.equal(opsOut.code, 0, `stderr: ${opsOut.stderr}`);
  assert.equal(opsOut.stdout, '', `chat-ops must get no hint after fallback moved to triage: ${opsOut.stdout}`);
  assert.ok(reads.length > 0, 'set-up: the hook read config.json');
  assert.deepEqual(reads.filter((held) => !held), [], 'the fallback is read only while the write lock is held');

  const triageOut = await runHintChild('chat-triage').done;
  assert.equal(triageOut.code, 0, `stderr: ${triageOut.stderr}`);
  assert.deepEqual(JSON.parse(triageOut.stdout), hintObject(unreadLine(1, 'triage')));
});
