// Tests for Codex background wake withdrawal: ID capture on `codex-wake-chat:*`,
// per-dispatch lease-guarded withdrawal in `wakeDue`, `startWaker`,
// `startCodexMailroom`, and `startCodexToolServer`, silent fallback to
// `UserPromptSubmit`, and zero new hooks in `plugins/codex/hooks/hooks.json`.
//
// Spec: openspec/changes/codex-withdraws-read-wake/specs/harness-plugins/spec.md
//   - "Codex records the opaque submission ID of a queued wake line"
//   - "Codex mailroom withdraws read wake lines in the background"
//   - "Codex wake withdrawal calls only bundled app-server safely"
//   - "Codex wake withdrawal falls back silently to the prompt hook"
//
// Written by a separate test author against the specification and public
// interface only, before implementation. Zero real-time verdicts: every clock
// step is injected, every async race is ordered via explicit deferred gates
// and file markers, and paused gates race against round completion so a
// missing call fails immediately instead of hanging.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as realSpawn } from 'node:child_process';
import * as waker from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { toolHintFor } from '../../../plugins/codex/scripts/tool-hint.js';
import { claimMailroomProcess, startCodexMailroom } from '../../../plugins/codex/scripts/mailroom.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { UNTOLD_PREFIX, recordUntold } from '../../../plugins/codex/scripts/untold.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { createTools } from '../../../core/tools.js';
import { listUnread, markRead } from '../../../core/notices.js';
import { removeFriend } from '../../../core/friends.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { A, C, T0, SECOND, MINUTE, HOUR, certs } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  FAST, TOKENS, pluginDir, codexStore, makeHome, transcript, hookInput,
  setIdentity, within,
} from './helpers.js';

const NOW = T0 + 10 * MINUTE;
const AGAIN = 5 * MINUTE;
const EXPIRES = NOW + 2 * HOUR;
const CHAT1 = '019b3a51-0001-7000-8000-000000000001';
const CHAT2 = '019b3a51-0002-7000-8000-000000000002';
const CHAT3 = '019b3a51-0003-7000-8000-000000000003';
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };
const shQuote = (str) => `'${str.replace(/'/g, `'\\''`)}'`;

function defer() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function untoldRows(store) {
  return store.db
    .prepare('SELECT key, value FROM state WHERE key LIKE ? ORDER BY key')
    .all(`${UNTOLD_PREFIX}%`)
    .map((r) => ({ ...r }));
}

function rawWakeRow(store, chat) {
  return store.getState(`codex-wake-chat:${chat}`);
}

function parsedWakeRow(store, chat) {
  const raw = rawWakeRow(store, chat);
  return raw ? JSON.parse(raw) : null;
}

function snapshot(store) {
  const all = (sql) => store.db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    announced: all('SELECT message_id, chat_id FROM announced ORDER BY chat_id, message_id'),
    attempts: all('SELECT message_id, chat_id, channel, count FROM attempts ORDER BY chat_id, message_id, channel'),
    state: all('SELECT key, value FROM state ORDER BY key'),
    messages: all('SELECT message_id, state FROM messages ORDER BY message_id'),
    chats: all('SELECT chat_id, bot, name FROM chats ORDER BY chat_id'),
    totalChanges: Number(store.db.prepare('SELECT total_changes() AS n').get().n),
  };
}

function controlledLater() {
  const scheduled = [];
  const later = (ms, fn) => {
    const entry = { ms, fn, cancelled: false, fired: false };
    scheduled.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return {
    scheduled,
    later,
    fire(index = 0) {
      const entry = scheduled[index];
      assert.ok(entry, `expected timer #${index} to be scheduled (have ${scheduled.length})`);
      assert.equal(entry.cancelled, false, `timer #${index} was already cancelled`);
      entry.fired = true;
      entry.fn();
    },
  };
}

function intruderOn(s, file) {
  const other = openStore(file);
  s.onCleanup(() => other.close());
  const readHeartbeat = other.db.prepare('SELECT heartbeat FROM lease WHERE one = 1');
  let clockNow = 0;
  const intruder = new Lease(other, {
    holder: 'intruder',
    takeoverMs: 0,
    renewMs: 60_000,
    clock: () => {
      const hb = Number(readHeartbeat.get()?.heartbeat ?? 0);
      clockNow = Math.max(clockNow + 1, hb + 1000);
      return clockNow;
    },
  });
  s.onCleanup(() => intruder.release());
  return { other, intruder };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function readPid(pidFile) {
  if (!fs.existsSync(pidFile)) return null;
  const n = Number(fs.readFileSync(pidFile, 'utf8').trim());
  return Number.isInteger(n) && n > 1 ? n : null;
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function assertBlocked(out, what = 'prompt hook must block the stale wake') {
  assert.notEqual(out, '', what);
  assert.equal(JSON.parse(out).decision, 'block', what);
}

// Creates a scratch Codex store world with real tools (`inbox`), real hooks
// (`hintFor`, `toolHintFor`), and a wake log wired to `recordUntold` (just as
// mailroom.js does) so every test can assert zero wake logs AND zero
// `codex-untold:*` rows.
function world(t, prefix = 'codex-withdraw-') {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const { store, lease, file } = ctx;
  const desktop = transcript(s.dir, 'Codex Desktop');
  let now = NOW;
  let seq = 0;
  const logs = [];
  const log = (text, detail) => {
    logs.push({ text, detail });
    if (detail) recordUntold(store, { ...detail, now });
  };

  const tools = createTools({
    store,
    identity: A,
    address: 'owner/mac-a/codex',
    account: 'a-msg@example.com',
    clock: () => now,
    onInboxRead: (db, chat) => waker.inboxRead(db, chat, { now }),
  });

  const w = {
    s,
    home,
    ctx,
    store,
    lease,
    file,
    desktop,
    logs,
    log,
    get now() { return now; },
    set now(v) { now = v; },
    clock: () => now,
    take: (chat, bot, name = 'home') => setIdentity(store, chat, bot, name),
    async seedOne({ toBot = 'kq', toChat = '', from, wake = true, body, expires = EXPIRES, created } = {}) {
      seq += 1;
      const [made] = await ctx.seed(
        [{
          n: seq,
          ...(from ? { from } : {}),
          toBot,
          toChat,
          wake,
          body: body ?? `secret-body-${seq}`,
          created: created ?? now,
          expires,
        }],
        { now },
      );
      return made;
    },
    inbox: (chat, args = {}) => tools.inbox(args, { chat }),
    prompt: (chat, prompt, at = now) =>
      hintFor({ input: hookInput({ session: chat, transcriptPath: desktop, prompt }), env: {}, home, now: at }),
    toolHint: (chat, at = now) =>
      toolHintFor({
        input: {
          session_id: chat,
          transcript_path: desktop,
          hook_event_name: 'PostToolUse',
          cwd: '/Users/someone/project',
          turn_id: 'turn-1',
          tool_name: 'shell',
        },
        env: {},
        home,
        now: at,
      }),
    records: (chat) => waker.wakeRecords(store, chat),
  };
  return w;
}

// Creates a fake bundled `codex` executable implementing stdio `app-server`
// modes for withdrawal integration tests.
function fakeAppServer(s, name, { mode = 'hang-on-initialize', deleted = true } = {}) {
  const dir = path.join(s.dir, name);
  const binDir = path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'codex');
  const script = path.join(dir, 'app-server.mjs');
  const pidFile = path.join(dir, 'pid');
  const spawnedFile = path.join(dir, 'spawned');
  const readyFile = path.join(dir, 'ready');
  const sigtermFile = path.join(dir, 'sigterm');
  const receivedFile = path.join(dir, 'received.jsonl');

  s.onCleanup(() => {
    const pid = readPid(pidFile);
    if (pid && pidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already dead
      }
    }
  });

  const body = `
import fs from 'node:fs';
import readline from 'node:readline';

const MODE = ${JSON.stringify(mode)};
const DELETED = ${JSON.stringify(deleted)};
const PID_FILE = ${JSON.stringify(pidFile)};
const SPAWNED_FILE = ${JSON.stringify(spawnedFile)};
const READY_FILE = ${JSON.stringify(readyFile)};
const SIGTERM_FILE = ${JSON.stringify(sigtermFile)};
const RECEIVED_FILE = ${JSON.stringify(receivedFile)};

function atomicWrite(target, text) {
  const part = target + '.part.' + process.pid;
  fs.writeFileSync(part, text);
  fs.renameSync(part, target);
}

atomicWrite(PID_FILE, String(process.pid));
atomicWrite(SPAWNED_FILE, '1');
process.on('SIGTERM', () => { fs.appendFileSync(SIGTERM_FILE, 'SIGTERM\\n'); });

if (MODE === 'exit-immediately') process.exit(0);

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let keepAlive = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  fs.appendFileSync(RECEIVED_FILE, line + '\\n');
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === 'initialize') {
    atomicWrite(READY_FILE, 'initialize');
    if (MODE === 'hang-on-initialize') {
      keepAlive = setInterval(() => {}, 60_000);
      return;
    }
    if (MODE === 'malformed') {
      process.stdout.write('not-json\\n');
      process.exit(0);
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { experimentalApi: true } } });
    if (MODE === 'exit-after-init') process.exit(0);
    return;
  }
  if (msg.method === 'thread/queue/delete') {
    atomicWrite(READY_FILE, 'delete');
    if (MODE === 'hang-on-delete') {
      keepAlive = setInterval(() => {}, 60_000);
      return;
    }
    if (MODE === 'unsupported-rpc') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'unsupported' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { deleted: DELETED } });
  }
});

rl.on('close', () => { if (!keepAlive) process.exit(0); });
`;
  fs.writeFileSync(script, body);
  fs.writeFileSync(file, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`);
  fs.chmodSync(file, 0o755);
  return { file, dir, pidFile, spawnedFile, readyFile, sigtermFile, receivedFile };
}

function spyRealSpawn() {
  const spawns = [];
  const spawn = (file, args, opts) => {
    const child = realSpawn(file, args, opts);
    const entry = { file, args, opts, child, exit: null };
    entry.exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        entry.exit = { code, signal };
        resolve(entry.exit);
      });
    });
    spawns.push(entry);
    return child;
  };
  return { spawns, spawn };
}

// Kills and reaps any spawned fake child immediately; register AFTER stop()
// cleanups (LIFO) so a failed stop/abort assertion never stalls teardown.
async function killAndReapFake(srv, spy) {
  for (const entry of spy.spawns) {
    if (entry.child.exitCode === null && entry.child.signalCode === null) {
      try {
        entry.child.kill('SIGKILL');
      } catch {
        // already dead
      }
    }
  }
  const pid = readPid(srv.pidFile);
  if (pid && pidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already dead
    }
  }
  await Promise.allSettled(spy.spawns.map((entry) => entry.exited));
}

// ============================================================ 1. ID capture & unmatched fallback

// Spec: "Codex records the opaque submission ID of a queued wake line"
//   - scenario "Queued wake records its opaque submission ID"
//   - scenario "Queued wake without a parseable matching ID still succeeds"
test('wakeDue stores only the opaque queueId with zero notice text, keeps unmatched true without an ID, and clearWake clears it', async (t) => {
  const w = world(t);
  await w.take(CHAT1, 'alpha');
  await w.take(CHAT2, 'zeta');
  const secret1 = 'TOP-SECRET-ALPHA-BODY';
  const secret2 = 'TOP-SECRET-ZETA-BODY';
  const n1 = await w.seedOne({ toBot: 'alpha', body: secret1 });
  const n2 = await w.seedOne({ toBot: 'zeta', body: secret2 });

  const queuedTexts = new Map();
  const queue = async (chat, text) => {
    queuedTexts.set(chat, text);
    return chat === CHAT1 ? { ok: true, queueId: 'sub-alpha-01' } : true;
  };

  const out = await waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
  assert.deepEqual(
    out.sort((a, b) => a.chat.localeCompare(b.chat)),
    [
      { bot: 'alpha', chat: CHAT1, ok: true },
      { bot: 'zeta', chat: CHAT2, ok: true },
    ],
  );
  assert.deepEqual(w.logs, [], 'zero wake errors');
  assert.deepEqual(untoldRows(w.store), [], 'zero untold rows');

  // CHAT1 captured queueId with zero notice text in raw state row.
  const rec1 = w.records(CHAT1);
  assert.equal(rec1.length, 1);
  assert.equal(rec1[0].queueId, 'sub-alpha-01');
  const raw1 = rawWakeRow(w.store, CHAT1);
  assert.ok(raw1.includes('sub-alpha-01'), 'raw row carries opaque queueId');
  assert.ok(!raw1.includes(secret1), 'raw row never stores notice text');

  // CHAT2 fell back cleanly without queueId; prompt hook still blocks if started after read.
  const rec2 = w.records(CHAT2);
  assert.equal(rec2.length, 1);
  assert.equal(rec2[0].queueId, undefined, 'unmatched stdout stores no queueId');
  assert.ok(!rawWakeRow(w.store, CHAT2).includes(secret2), 'no notice text');
  markRead(w.store, [n2.id]);
  waker.inboxRead(w.store, CHAT2, { now: w.now + SECOND });
  assertBlocked(w.prompt(CHAT2, queuedTexts.get(CHAT2), w.now + 2 * SECOND));

  // clearWake removes CHAT1's record and queueId completely.
  waker.clearWake(w.store, CHAT1);
  assert.deepEqual(w.records(CHAT1), []);
  markRead(w.store, [n1.id]);
});

// ============================================================ 2. Lease takeover during codex queue

// Spec: "Codex records the opaque submission ID of a queued wake line"
//   - scenario "Lease change or early start suppresses ID capture"
test('lease takeover during codex queue writes nothing (no queueId stored, base no-write rule intact), contrasted with held lease', async (t) => {
  const w = world(t);
  // Positive control: under a held lease, { ok: true, queueId } IS stored.
  await w.take(CHAT2, 'zeta');
  await w.seedOne({ toBot: 'zeta' });
  await waker.wakeDue(w.store, {
    lease: w.lease,
    queue: async () => ({ ok: true, queueId: 'sub-control-ok' }),
    now: w.now,
    log: w.log,
  });
  assert.equal(w.records(CHAT2)[0]?.queueId, 'sub-control-ok', 'control: held lease stores queueId');

  // Takeover case: pause queue in flight, intruder steals lease, release with { ok: true, queueId }.
  await w.take(CHAT1, 'alpha');
  await w.seedOne({ toBot: 'alpha' });
  const entered = defer();
  const release = defer();
  const queue = async () => {
    entered.resolve();
    return release.promise;
  };

  const takeoverLogs = [];
  const round = waker.wakeDue(w.store, {
    lease: w.lease,
    queue,
    now: w.now + SECOND,
    log: (text, detail) => takeoverLogs.push({ text, detail }),
  });
  const race = await Promise.race([entered.promise.then(() => 'entered'), round.then(() => 'ended')]);
  assert.equal(race, 'entered', 'queue must be called');

  const { other, intruder } = intruderOn(w.s, w.file);
  assert.equal(intruder.tryAcquire(), true, 'set-up: intruder steals lease');
  const snap = snapshot(w.store);

  release.resolve({ ok: true, queueId: 'sub-lost-lease' });
  await round;

  assert.deepEqual(snapshot(w.store), snap, 'zero writes after lease takeover (no queueId stored)');
  assert.equal(w.records(CHAT1)[0]?.queueId, undefined, 'pending line has no queueId');
  assert.equal(takeoverLogs.length, 1, 'logs one lost-in-flight line');
  assert.equal(takeoverLogs[0].detail?.kind, 'lost-in-flight');

  // Next round under intruder sweeps pending line and triggers zero dequeue.
  const dequeued = [];
  await waker.wakeDue(other, {
    lease: intruder,
    queue: async () => true,
    dequeue: async (...args) => { dequeued.push(args); return true; },
    now: w.now + 2 * SECOND,
    log: () => {},
  });
  assert.deepEqual(dequeued, [], 'no withdrawal for line that lost lease during queue');
});

// ============================================================ 3. promptSeen early start & settled start

// Spec: "Codex records the opaque submission ID of a queued wake line"
//   - scenario "Lease change or early start suppresses ID capture"
test('promptSeen marking a pending line started before queue stdout returns (empty IDs and unread IDs still present) stores no queueId and triggers no withdrawal; settled line start strips queueId', async (t) => {
  // Subtest A: early start with empty IDs (notice already read before prompt)
  await t.test('early start with empty IDs', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'alpha');
    await w.take(CHAT2, 'zeta');
    const n1 = await w.seedOne({ toBot: 'alpha' });
    await w.seedOne({ toBot: 'zeta' });

    const entered = defer();
    const release = defer();
    let promptText = null;
    const queue = async (chat, text) => {
      if (chat === CHAT1) {
        promptText = text;
        entered.resolve();
        return release.promise;
      }
      return { ok: true, queueId: 'sub-control-zeta' };
    };

    const round = waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
    const race = await Promise.race([entered.promise.then(() => 'entered'), round.then(() => 'ended')]);
    assert.equal(race, 'entered', 'queue started for CHAT1');

    // Read n1 (unread=0) and run promptSeen via hintFor while queue is still pending.
    markRead(w.store, [n1.id]);
    waker.inboxRead(w.store, CHAT1, { now: w.now + 100 });
    assertBlocked(w.prompt(CHAT1, promptText, w.now + 200), 'promptSeen marks pending line started and blocks');

    release.resolve({ ok: true, queueId: 'sub-early-empty' });
    await round;

    assert.equal(w.records(CHAT2)[0]?.queueId, 'sub-control-zeta', 'control chat captured queueId');
    for (const rec of w.records(CHAT1)) {
      assert.equal(rec.queueId, undefined, 'early-started pending line (empty IDs) must not store queueId');
    }

    const dequeued = [];
    await waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async () => true,
      dequeue: async (...args) => { dequeued.push(args); return true; },
      now: w.now + SECOND,
      log: w.log,
    });
    assert.deepEqual(dequeued, [], 'no later withdrawal for early-started line (empty IDs)');
  });

  // Subtest B: early start while unread IDs are STILL present on the pending line
  await t.test('early start with unread IDs still present', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'alpha');
    await w.take(CHAT2, 'zeta');
    const n1 = await w.seedOne({ toBot: 'alpha' });
    await w.seedOne({ toBot: 'zeta' });

    const entered = defer();
    const release = defer();
    let promptText = null;
    const queue = async (chat, text) => {
      if (chat === CHAT1) {
        promptText = text;
        entered.resolve();
        return release.promise;
      }
      return { ok: true, queueId: 'sub-control-zeta-2' };
    };

    const round = waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
    const race = await Promise.race([entered.promise.then(() => 'entered'), round.then(() => 'ended')]);
    assert.equal(race, 'entered', 'queue started for CHAT1');

    // Do NOT read n1: promptSeen marks the pending line started while unread IDs stay on it.
    assert.equal(w.prompt(CHAT1, promptText, w.now + 200), '', 'starts normally while notice is unread');

    release.resolve({ ok: true, queueId: 'sub-early-unread' });
    await round;

    assert.equal(w.records(CHAT2)[0]?.queueId, 'sub-control-zeta-2', 'control chat captured queueId');
    const recs = w.records(CHAT1);
    assert.equal(recs.length, 1, 'started line stays for retry tracking');
    assert.notEqual(recs[0].started, undefined, 'line is marked started');
    assert.equal(recs[0].queueId, undefined, 'early-started pending line (unread IDs present) must NOT store queueId');

    // Now read n1 so unread hits 0: must still trigger ZERO dequeue calls.
    markRead(w.store, [n1.id]);
    waker.inboxRead(w.store, CHAT1, { now: w.now + 500 });
    const dequeued = [];
    await waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async () => true,
      dequeue: async (...args) => { dequeued.push(args); return true; },
      now: w.now + SECOND,
      log: w.log,
    });
    assert.deepEqual(dequeued, [], 'no later withdrawal after early start with unread IDs');
  });

  // Subtest C: promptSeen strips queueId when starting an already-settled line
  await t.test('promptSeen strips queueId on an already-settled line', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'alpha');
    const n1 = await w.seedOne({ toBot: 'alpha' });
    let promptText = null;
    await waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async (_chat, text) => { promptText = text; return { ok: true, queueId: 'sub-settled-1' }; },
      now: w.now,
      log: w.log,
    });
    assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-settled-1', 'set-up: queueId recorded');

    assert.equal(w.prompt(CHAT1, promptText, w.now + 500), '', 'starts while unread');
    assert.notEqual(w.records(CHAT1)[0]?.started, undefined, 'marked started');
    assert.equal(w.records(CHAT1)[0]?.queueId, undefined, 'queueId stripped on start');

    markRead(w.store, [n1.id]);
    waker.inboxRead(w.store, CHAT1, { now: w.now + 600 });
    const dequeued = [];
    await waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async () => true,
      dequeue: async (...args) => { dequeued.push(args); return true; },
      now: w.now + SECOND,
      log: w.log,
    });
    assert.deepEqual(dequeued, [], 'no withdrawal for started line');
  });
});

// ============================================================ 4. Mid-turn withdrawal, user items untouched, inbox non-blocking

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Notice read mid-turn withdraws only Heyfleet's queued wake"
test('mid-turn read: inbox returns without waiting for withdrawal, user item untouched, committed { deleted: true } removes line so next notice queues immediately', async (t) => {
  const w = world(t);
  await w.take(CHAT1, 'kq');
  const n1 = await w.seedOne({ toBot: 'kq', body: 'mid-turn-notice-1' });

  // Fake Codex thread queue containing a user-queued message alongside Heyfleet's wake.
  const codexQueueItems = new Map([['sub-user-1', { owner: 'user', text: 'please also check tests' }]]);
  const queued = [];
  const queue = async (chat, text) => {
    const id = `sub-hf-${queued.length + 1}`;
    queued.push({ chat, text, id });
    codexQueueItems.set(id, { owner: 'heyfleet', chat, text });
    return { ok: true, queueId: id };
  };
  const dequeued = [];
  const dequeue = async (chat, queueId) => {
    dequeued.push([chat, queueId]);
    return codexQueueItems.delete(queueId);
  };

  await waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
  assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-hf-1');

  // Call real inbox tool: must return immediately with notice 1 and zero dequeue calls.
  w.now += SECOND;
  const inboxRes = await w.inbox(CHAT1);
  assert.equal(inboxRes.status, 'ok');
  assert.ok(inboxRes.text.includes('mid-turn-notice-1'), 'inbox returned notice 1');
  assert.equal(listUnread(w.store, { chat: CHAT1, now: w.now }).length, 0);
  assert.deepEqual(dequeued, [], 'inbox itself never runs or waits for withdrawal');

  // Next waker round withdraws only Heyfleet's submission ID and removes the line.
  w.now += SECOND;
  await waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
  assert.deepEqual(dequeued, [[CHAT1, 'sub-hf-1']], 'only Heyfleet ID withdrawn');
  assert.equal(codexQueueItems.has('sub-hf-1'), false, 'Heyfleet item deleted');
  assert.equal(codexQueueItems.has('sub-user-1'), true, 'user-queued item untouched');
  assert.deepEqual(w.records(CHAT1), [], 'withdrawn line removed from wakeRecords');
  assert.deepEqual(w.logs, [], 'zero wake errors');
  assert.deepEqual(untoldRows(w.store), [], 'zero untold rows');

  // Notice 2 arrives 1 s later (well inside 5 min window): queues immediately!
  w.now += SECOND;
  await w.seedOne({ toBot: 'kq', body: 'second-notice-after-withdraw' });
  const out2 = await waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
  assert.deepEqual(out2, [{ bot: 'kq', chat: CHAT1, ok: true }], 'notice 2 queues immediately on next round');
  assert.equal(queued.length, 2);
  assert.equal(dequeued.length, 1, 'no repeat delete');
});

// ============================================================ 5. Same-lease ordering when notice B arrives during deletion of A

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Notice read mid-turn withdraws only Heyfleet's queued wake"
test('same-lease ordering when notice B arrives during deletion of A: rereads row, removes only A token preserving other lines and shown, queues B unless announced or another line waits', async (t) => {
  // (a) B arrives during A's delete, no hook announced B, no other line waits -> B queues in same round's select.
  await t.test('B arrives during A delete -> A removed and B queued immediately', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq', body: 'notice-A' });
    const queued = [];
    const queue = async (chat, text) => {
      const id = `sub-${queued.length + 1}`;
      queued.push({ chat, text, id });
      return { ok: true, queueId: id };
    };
    await waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
    w.inbox(CHAT1);

    const entered = defer();
    const release = defer();
    const dequeued = [];
    const dequeue = async (chat, queueId) => {
      dequeued.push([chat, queueId]);
      entered.resolve();
      return release.promise;
    };

    w.now += SECOND;
    const round = waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
    const race = await Promise.race([entered.promise.then(() => 'entered'), round.then(() => 'ended')]);
    assert.equal(race, 'entered', 'dequeue called for A');

    // Claim transaction already cleared queueId before dequeue resolved.
    assert.equal(w.records(CHAT1)[0]?.queueId, undefined, 'queueId cleared at claim time');

    // Seed notice B while A's delete is in flight.
    await w.seedOne({ toBot: 'kq', body: 'notice-B' });
    release.resolve(true);
    const out = await round;

    assert.deepEqual(dequeued, [[CHAT1, 'sub-1']], 'only A deleted');
    assert.deepEqual(out, [{ bot: 'kq', chat: CHAT1, ok: true }], 'B queued in following selection');
    assert.equal(queued.length, 2);
    assert.equal(w.records(CHAT1).length, 1, 'A removed, only B remains');
    assert.equal(w.records(CHAT1)[0].queueId, 'sub-2');
    assert.deepEqual(w.logs, []);
  });

  // (b) Hook (PostToolUse / toolHintFor) announces B during A's delete -> A removed, shown preserved, B NOT queued.
  await t.test('hook announces B during A delete -> A removed, shown preserved, B not queued', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq', body: 'notice-A' });
    const queued = [];
    const queue = async (chat, text) => {
      const id = `sub-${queued.length + 1}`;
      queued.push({ chat, text, id });
      return { ok: true, queueId: id };
    };
    await waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
    const tokenA = w.records(CHAT1)[0]?.token;
    assert.ok(tokenA, 'set-up: line A recorded');
    await w.inbox(CHAT1);

    const entered = defer();
    const release = defer();
    const dequeue = async () => {
      entered.resolve();
      return release.promise;
    };

    w.now += SECOND;
    const round = waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
    const race = await Promise.race([entered.promise.then(() => 'entered'), round.then(() => 'ended')]);
    assert.equal(race, 'entered', 'dequeue called for A');

    // B arrives AND PostToolUse announces B while A's delete is in flight.
    const nb = await w.seedOne({ toBot: 'kq', body: 'notice-B-shown' });
    const toolOut = w.toolHint(CHAT1, w.now);
    assert.notEqual(toolOut, '', 'set-up: PostToolUse announced B');
    assert.ok(parsedWakeRow(w.store, CHAT1)?.shown?.includes(nb.id), 'set-up: shown recorded B');

    release.resolve(true);
    const out = await round;

    assert.deepEqual(out, [], 'B was already announced by hook, so not queued');
    assert.equal(queued.length, 1, 'no second queue call');
    const afterRecords = w.records(CHAT1);
    assert.equal(afterRecords.some((r) => r.token === tokenA), false, 'line A token removed');
    assert.deepEqual(afterRecords.filter((r) => r.text !== null), [], 'no queued wake line remains');
    assert.equal(afterRecords.length, 1, 'toolSeen started no-text line for B preserved');
    assert.equal(afterRecords[0].text, null);
    assert.deepEqual(afterRecords[0].ids, [nb.id]);
    assert.notEqual(afterRecords[0].started, undefined);
    assert.ok(parsedWakeRow(w.store, CHAT1)?.shown?.includes(nb.id), 'removal commit preserved shown hook state');
    assert.equal(w.toolHint(CHAT1, w.now + SECOND), '', 'hook does not re-announce B');
  });

  // (c) Another line waits alongside A (initial A + retry R): B arrives during A's delete ->
  // only A's token is removed, R stays intact with its queueId, R is NOT withdrawn (unread > 0), and B is NOT queued.
  await t.test('another waiting line R stays intact when B arrives during A delete', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq', body: 'notice-A' });
    const queued = [];
    const queue = async (chat, text) => {
      const id = `sub-${queued.length + 1}`;
      queued.push({ chat, text, id });
      return { ok: true, queueId: id };
    };
    await waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
    w.now += AGAIN;
    await waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
    assert.deepEqual(w.records(CHAT1).map((r) => r.queueId), ['sub-1', 'sub-2'], 'set-up: initial A and retry R');

    // Clear unread so withdrawal starts with line A.
    w.inbox(CHAT1);
    w.now += SECOND;
    const entered = defer();
    const release = defer();
    const dequeued = [];
    const dequeue = async (chat, queueId) => {
      dequeued.push([chat, queueId]);
      if (dequeued.length === 1) {
        entered.resolve();
        return release.promise;
      }
      return true;
    };

    const round = waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
    const race = await Promise.race([entered.promise.then(() => 'entered'), round.then(() => 'ended')]);
    assert.equal(race, 'entered', 'dequeue called for first line');

    // Notice B arrives while A's delete is in flight.
    await w.seedOne({ toBot: 'kq', body: 'notice-B-while-R-waits' });
    release.resolve(true);
    const out = await round;

    assert.equal(dequeued.length, 1, 'second line R is NOT withdrawn after B arrived');
    assert.deepEqual(out, [], 'B is not queued because waiting line R still waits');
    const remaining = w.records(CHAT1);
    assert.equal(remaining.length, 1, 'only A was removed; R remains');
    assert.notEqual(remaining[0].queueId, undefined, 'waiting line R kept its queueId');
  });
});

// ============================================================ 6. Expiry between initial sweep and later per-dispatch claim

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Sweep withdraws when unread reaches zero without inbox"
test('expiry between initial sweep and later per-dispatch claim clears both queueId and stale line.ids while preserving other lines and shown, then removes A and queues B with no further delete', async (t) => {
  const w = world(t);
  await w.take(CHAT1, 'alpha');
  await w.take(CHAT2, 'zeta');

  // Seed chat X (CHAT1) and chat Y (CHAT2).
  // Give CHAT2 an earlier notice ny0 shown via PostToolUse so CHAT2 has BOTH
  // another line (the started toolSeen line) AND `shown` hook state, then a
  // second expiring notice ny1 queued as unstarted line A with stale line.ids.
  const EXP_Y = NOW + 10 * SECOND;
  const ny0 = await w.seedOne({ toBot: 'zeta', body: 'y-shown-expiring', expires: EXP_Y });
  const shownOut = w.toolHint(CHAT2, w.now);
  assert.notEqual(shownOut, '', 'set-up: toolHint recorded shown and another line on CHAT2');
  const otherToken = w.records(CHAT2)[0]?.token;
  assert.ok(otherToken, 'set-up: CHAT2 has another line beside A');
  const shownBefore = parsedWakeRow(w.store, CHAT2)?.shown ?? [];
  assert.ok(shownBefore.includes(ny0.id), 'set-up: CHAT2 row has shown entry');

  w.now = NOW + SECOND;
  await w.seedOne({ toBot: 'alpha', body: 'x-notice' });
  const ny1 = await w.seedOne({ toBot: 'zeta', body: 'y-queued-expiring', expires: EXP_Y });

  const queued = [];
  const queue = async (chat, text) => {
    const id = `sub-${chat === CHAT1 ? 'X' : 'Y'}-${queued.length + 1}`;
    queued.push({ chat, text, id });
    return { ok: true, queueId: id };
  };

  w.now = NOW + 2 * SECOND;
  await waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
  const lineABefore = w.records(CHAT2).find((r) => r.token !== otherToken);
  assert.ok(lineABefore?.queueId?.startsWith('sub-Y-'), 'set-up: line A recorded queueId');
  assert.deepEqual(lineABefore.ids, [ny1.id], 'set-up: line A holds ny1 in line.ids before expiry');

  // Read CHAT1 so CHAT1 has 0 unread while CHAT2 still has unread notices expiring at EXP_Y.
  w.inbox(CHAT1);

  // Start round at NOW + 5s (before EXP_Y: initial sweep sees CHAT2 still has unread notices!).
  w.now = NOW + 5 * SECOND;
  const xEntered = defer();
  const xRelease = defer();
  const yEntered = defer();
  const yRelease = defer();
  const dequeued = [];
  const dequeue = async (chat, queueId) => {
    dequeued.push([chat, queueId]);
    if (chat === CHAT1) {
      xEntered.resolve();
      return xRelease.promise;
    }
    if (chat === CHAT2) {
      yEntered.resolve();
      return yRelease.promise;
    }
    return true;
  };

  const round = waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, clock: w.clock, log: w.log });
  const r1 = await Promise.race([xEntered.promise.then(() => 'x'), round.then(() => 'ended')]);
  assert.equal(r1, 'x', 'CHAT1 withdrawal starts first');

  // Advance injected clock to EXP_Y while CHAT1's withdrawal is running: CHAT2's notices expire!
  w.now = EXP_Y;
  xRelease.resolve(true);

  const r2 = await Promise.race([yEntered.promise.then(() => 'y'), round.then(() => 'ended')]);
  assert.equal(r2, 'y', 'CHAT2 per-dispatch claim sees 0 unread after expiry and dispatches withdrawal');

  // Inspect CHAT2 right after its claim transaction, while its dequeue is still paused:
  // BOTH queueId AND stale line.ids on A MUST be cleared, while the other line and shown stay intact!
  const claimedY = w.records(CHAT2);
  const claimedA = claimedY.find((r) => r.token === lineABefore.token);
  const claimedOther = claimedY.find((r) => r.token === otherToken);
  assert.ok(claimedA, 'line A stays during its in-flight delete');
  assert.equal(claimedA.queueId, undefined, 'CHAT2 claim cleared queueId on A');
  assert.deepEqual(claimedA.ids, [], 'CHAT2 claim cleared stale line.ids on A');
  assert.ok(claimedOther, 'CHAT2 claim preserved other line');
  assert.deepEqual(parsedWakeRow(w.store, CHAT2)?.shown, shownBefore, 'CHAT2 claim preserved shown');

  // Seed notice B for CHAT2 while Y's A delete is in flight.
  await w.seedOne({ toBot: 'zeta', body: 'y-notice-B', expires: EXP_Y + HOUR });
  yRelease.resolve(true);

  const out = await round;
  assert.equal(dequeued.length, 2, 'exactly one delete for X and one for Y (no further delete)');
  assert.deepEqual(out, [{ bot: 'zeta', chat: CHAT2, ok: true }], 'B queued in following selection');
  const finalY = w.records(CHAT2);
  assert.equal(finalY.some((r) => r.token === lineABefore.token), false, 'expired line A removed locally');
  const lineB = finalY.find((r) => r.token !== otherToken);
  assert.ok(lineB?.queueId?.startsWith('sub-Y-'), 'B recorded its own queueId');
  assert.deepEqual(w.logs, []);
});

// ============================================================ 7. Per-dispatch eligibility recheck

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Multiple Heyfleet wake lines withdraw cleanly without touching user items"
test('per-dispatch eligibility recheck: new mail for chat 2 skips it keeping queueId; starting line 2 skips it losing queueId', async (t) => {
  // (a) New mail arrives for chat 2 during chat 1's withdrawal -> chat 2 skipped and KEEPS queueId.
  await t.test('new mail arrives for second chat during first withdrawal', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'alpha');
    await w.take(CHAT2, 'zeta');
    await w.seedOne({ toBot: 'alpha' });
    await w.seedOne({ toBot: 'zeta' });

    const queue = async (chat) => ({ ok: true, queueId: chat === CHAT1 ? 'sub-1' : 'sub-2' });
    await waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
    w.inbox(CHAT1);
    w.inbox(CHAT2);

    const entered = defer();
    const release = defer();
    const dequeued = [];
    let firstChat = null;
    const dequeue = async (chat, queueId) => {
      dequeued.push([chat, queueId]);
      if (dequeued.length === 1) {
        firstChat = chat;
        entered.resolve();
        return release.promise;
      }
      return true;
    };

    w.now += SECOND;
    const round = waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
    const race = await Promise.race([entered.promise.then(() => 'entered'), round.then(() => 'ended')]);
    assert.equal(race, 'entered', 'first withdrawal started');

    const secondChat = firstChat === CHAT1 ? CHAT2 : CHAT1;
    const secondBot = secondChat === CHAT1 ? 'alpha' : 'zeta';
    const secondId = secondChat === CHAT1 ? 'sub-1' : 'sub-2';

    // New mail arrives for secondChat while firstChat is withdrawing.
    await w.seedOne({ toBot: secondBot });
    release.resolve(true);
    await round;

    assert.equal(dequeued.length, 1, 'secondChat was NOT withdrawn');
    assert.equal(w.records(secondChat)[0]?.queueId, secondId, 'unstarted secondChat KEPT its queueId');

    // Once secondChat reads the new mail, it withdraws cleanly.
    w.inbox(secondChat);
    w.now += SECOND;
    await waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
    assert.deepEqual(dequeued.slice(1), [[secondChat, secondId]], 'secondChat withdraws once unread returns to 0');
  });

  // (b) Second line starts via promptSeen during first withdrawal -> skipped and LOST queueId.
  await t.test('second line starts during first withdrawal', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'alpha');
    await w.take(CHAT2, 'zeta');
    await w.seedOne({ toBot: 'alpha' });
    await w.seedOne({ toBot: 'zeta' });

    const texts = new Map();
    const queue = async (chat, text) => {
      texts.set(chat, text);
      return { ok: true, queueId: chat === CHAT1 ? 'sub-1' : 'sub-2' };
    };
    await waker.wakeDue(w.store, { lease: w.lease, queue, now: w.now, log: w.log });
    w.inbox(CHAT1);
    w.inbox(CHAT2);

    const entered = defer();
    const release = defer();
    const dequeued = [];
    let firstChat = null;
    const dequeue = async (chat, queueId) => {
      dequeued.push([chat, queueId]);
      if (dequeued.length === 1) {
        firstChat = chat;
        entered.resolve();
        return release.promise;
      }
      return true;
    };

    w.now += SECOND;
    const round = waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
    const race = await Promise.race([entered.promise.then(() => 'entered'), round.then(() => 'ended')]);
    assert.equal(race, 'entered', 'first withdrawal started');

    const secondChat = firstChat === CHAT1 ? CHAT2 : CHAT1;
    // Second chat's queued line starts while firstChat is withdrawing.
    assertBlocked(w.prompt(secondChat, texts.get(secondChat), w.now), 'secondChat wake blocked as stale');
    release.resolve(true);
    await round;

    assert.equal(dequeued.length, 1, 'started secondChat line was NOT withdrawn');
    for (const rec of w.records(secondChat)) {
      assert.equal(rec.queueId, undefined, 'started secondChat line LOST its queueId');
    }
  });
});

// ============================================================ 8. Initial + 5-minute retry both withdraw

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Multiple Heyfleet wake lines withdraw cleanly without touching user items"
test('initial plus 5-minute retry (Again.) both withdraw once without touching user items and both lines are removed', async (t) => {
  const w = world(t);
  await w.take(CHAT1, 'kq');
  await w.seedOne({ toBot: 'kq', body: 'unread-for-5-min' });

  const codexQueueItems = new Map([['sub-user-9', 'user prompt']]);
  let n = 0;
  const queue = async (_chat, text) => {
    n += 1;
    const id = `sub-line-${n}`;
    codexQueueItems.set(id, text);
    return { ok: true, queueId: id };
  };
  const dequeued = [];
  const dequeue = async (chat, queueId) => {
    dequeued.push([chat, queueId]);
    return codexQueueItems.delete(queueId);
  };

  await waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
  w.now += AGAIN;
  await waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
  assert.deepEqual(w.records(CHAT1).map((r) => r.queueId), ['sub-line-1', 'sub-line-2']);
  assert.match(w.records(CHAT1)[1].text, /Again\.$/, 'second line is the 5-minute retry');

  w.inbox(CHAT1);
  w.now += SECOND;
  await waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });

  assert.deepEqual(dequeued, [[CHAT1, 'sub-line-1'], [CHAT1, 'sub-line-2']], 'both Heyfleet IDs withdrawn once');
  assert.equal(codexQueueItems.has('sub-user-9'), true, 'user item untouched');
  assert.deepEqual([...codexQueueItems.keys()], ['sub-user-9']);
  assert.deepEqual(w.records(CHAT1), [], 'both lines removed');
  assert.deepEqual(w.logs, []);

  // Subsequent round makes zero additional dequeue calls.
  w.now += SECOND;
  await waker.wakeDue(w.store, { lease: w.lease, queue, dequeue, now: w.now, log: w.log });
  assert.equal(dequeued.length, 2, 'no retry loop');
});

// ============================================================ 9. Partial read defers withdrawal

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Partial read does not withdraw the waiting wake line"
test('partial read (1 of 2 notices left unread) defers withdrawal and keeps queueId until unread reaches 0', async (t) => {
  const w = world(t);
  await w.take(CHAT1, 'kq');
  await w.seedOne({ toBot: 'kq', body: 'first-notice' });
  await w.seedOne({ toBot: 'kq', body: 'second-notice' });

  const dequeued = [];
  const dequeue = async (chat, queueId) => { dequeued.push([chat, queueId]); return true; };

  await waker.wakeDue(w.store, {
    lease: w.lease,
    queue: async () => ({ ok: true, queueId: 'sub-partial-1' }),
    dequeue,
    now: w.now,
    log: w.log,
  });
  assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-partial-1');

  // Read once -> leaves 1 unread notice.
  w.now += SECOND;
  const firstRead = await w.inbox(CHAT1);
  assert.equal(firstRead.status, 'ok');
  assert.equal(listUnread(w.store, { chat: CHAT1, now: w.now }).length, 1, 'set-up: 1 notice remains unread');

  await waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now, log: w.log });
  assert.deepEqual(dequeued, [], 'no withdrawal while 1 notice remains unread');
  assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-partial-1', 'queueId retained while unread > 0');

  // Read second notice -> unread reaches 0 -> withdraws once.
  w.now += SECOND;
  const secondRead = await w.inbox(CHAT1);
  assert.equal(secondRead.status, 'ok');
  assert.equal(listUnread(w.store, { chat: CHAT1, now: w.now }).length, 0);

  await waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now, log: w.log });
  assert.deepEqual(dequeued, [[CHAT1, 'sub-partial-1']], 'withdrawn once unread hits 0');
  assert.deepEqual(w.records(CHAT1), []);
  assert.deepEqual(w.logs, []);
});

// ============================================================ 10. Sweep withdrawal without inbox

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Sweep withdraws when unread reaches zero without inbox"
test('sweep withdraws without inbox when unread reaches 0 via expiry, removed friend, or lost chat name', async (t) => {
  const cases = [
    [
      'expired notice',
      async (w) => {
        await w.take(CHAT1, 'kq');
        await w.seedOne({ toBot: 'kq', expires: NOW + 30 * SECOND });
        return () => { w.now = NOW + 30 * SECOND; };
      },
    ],
    [
      'removed friend',
      async (w) => {
        await w.take(CHAT1, 'kq');
        await w.seedOne({ toBot: 'kq', from: C });
        return () => { removeFriend(w.store, { peerId: C.id, now: w.now + SECOND }); w.now += 2 * SECOND; };
      },
    ],
    [
      'chat lost its name',
      async (w) => {
        await w.take(CHAT1, 'kq');
        await w.seedOne({ toBot: 'kq' });
        return async () => { await w.take(CHAT2, 'kq'); w.now += SECOND; };
      },
    ],
  ];

  for (const [label, setup] of cases) {
    await t.test(label, async (st) => {
      const w = world(st);
      const triggerZero = await setup(w);
      await waker.wakeDue(w.store, {
        lease: w.lease,
        queue: async () => ({ ok: true, queueId: 'sub-sweep-1' }),
        now: w.now,
        log: w.log,
      });
      assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-sweep-1', 'set-up: queueId recorded');

      await triggerZero();
      const dequeued = [];
      await waker.wakeDue(w.store, {
        lease: w.lease,
        queue: async () => true,
        dequeue: async (chat, queueId) => { dequeued.push([chat, queueId]); return true; },
        now: w.now,
        log: w.log,
      });
      assert.deepEqual(dequeued, [[CHAT1, 'sub-sweep-1']], `${label}: withdrawn without inbox`);
      assert.deepEqual(w.records(CHAT1), [], `${label}: line removed on { deleted: true }`);
      assert.deepEqual(w.logs, [], `${label}: zero wake errors`);
      assert.deepEqual(untoldRows(w.store), [], `${label}: zero untold rows`);
    });
  }
});

// ============================================================ 11. Already-started line skips withdrawal

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Already-started wake line triggers no withdrawal"
test('already-started wake line triggers zero dequeue calls when inbox clears unread to 0', async (t) => {
  const w = world(t);
  await w.take(CHAT1, 'kq');
  await w.seedOne({ toBot: 'kq' });
  let wakePrompt = null;
  await waker.wakeDue(w.store, {
    lease: w.lease,
    queue: async (_chat, text) => { wakePrompt = text; return { ok: true, queueId: 'sub-started-1' }; },
    now: w.now,
    log: w.log,
  });
  assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-started-1', 'set-up: queueId recorded before start');

  // Idle chat starts the queued wake line; prompt hook marks it started and strips queueId.
  w.now += SECOND;
  assert.equal(w.prompt(CHAT1, wakePrompt, w.now), '', 'starts normally while unread');
  w.inbox(CHAT1);
  w.now += SECOND;

  const dequeued = [];
  await waker.wakeDue(w.store, {
    lease: w.lease,
    queue: async () => true,
    dequeue: async (...args) => { dequeued.push(args); return true; },
    now: w.now,
    log: w.log,
  });
  assert.deepEqual(dequeued, [], 'no dequeue call for already-started line');
});

// ============================================================ 12. { deleted: false } race

// Spec: "Codex wake withdrawal falls back silently to the prompt hook"
//   - scenario "Delete racing with turn-end pop completes cleanly"
test('{ deleted: false } race preserves queue-order line record without queueId, logs zero errors, does not retry, and prompt hook blocks stale wake', async (t) => {
  const w = world(t);
  await w.take(CHAT1, 'kq');
  await w.seedOne({ toBot: 'kq' });
  let wakePrompt = null;
  await waker.wakeDue(w.store, {
    lease: w.lease,
    queue: async (_chat, text) => { wakePrompt = text; return { ok: true, queueId: 'sub-race-1' }; },
    now: w.now,
    log: w.log,
  });
  assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-race-1');
  w.inbox(CHAT1);

  const dequeued = [];
  const dequeue = async (chat, queueId) => {
    dequeued.push([chat, queueId]);
    return false; // simulates { deleted: false }
  };

  w.now += SECOND;
  await waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now, log: w.log });
  assert.deepEqual(dequeued, [[CHAT1, 'sub-race-1']], 'attempted once');
  const recs = w.records(CHAT1);
  assert.equal(recs.length, 1, 'line record preserved for queue-order matching');
  assert.equal(recs[0].queueId, undefined, 'queueId cleared');
  assert.deepEqual(w.logs, [], 'zero wake errors');
  assert.deepEqual(untoldRows(w.store), [], 'zero untold rows');

  // No retry loop on next round.
  w.now += SECOND;
  await waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now, log: w.log });
  assert.equal(dequeued.length, 1, 'no repeat delete');

  // If the already-popped stale wake line starts at UserPromptSubmit, hintFor blocks it.
  assertBlocked(w.prompt(CHAT1, wakePrompt, w.now + SECOND));
});

// ============================================================ 13. Unrecorded deletion (takeover AND lost reply)

// Spec: "Codex wake withdrawal falls back silently to the prompt hook"
//   - scenario "Unrecorded deletion after takeover or lost reply does not repeat delete"
test('unrecorded deletion (takeover blocking local removal commit AND lost reply) never repeats delete, logs zero errors, keeps B unread, and wakes B on 5-minute retry', async (t) => {
  // Path A: Codex deleted A, then lease takeover prevents local removal commit.
  await t.test('lease takeover prevents local removal commit', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq', body: 'notice-A' });
    await waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async () => ({ ok: true, queueId: 'sub-unrec-A' }),
      now: w.now,
      log: w.log,
    });
    assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-unrec-A');
    w.inbox(CHAT1);

    const entered = defer();
    const release = defer();
    const dequeued = [];
    const dequeue = async (chat, queueId) => {
      dequeued.push([chat, queueId]);
      entered.resolve();
      return release.promise;
    };

    const round = waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now + SECOND, log: w.log });
    const race = await Promise.race([entered.promise.then(() => 'entered'), round.then(() => 'ended')]);
    assert.equal(race, 'entered', 'dequeue called for A');

    // Intruder steals lease while A's delete finishes on Codex.
    const { other, intruder } = intruderOn(w.s, w.file);
    assert.equal(intruder.tryAcquire(), true, 'set-up: intruder steals lease');
    const snap = snapshot(w.store);

    release.resolve(true); // Codex deleted A, reply arrived after takeover
    await round;

    assert.deepEqual(snapshot(w.store), snap, 'old round wrote nothing after takeover');
    assert.deepEqual(w.logs, [], 'zero wake errors');
    assert.deepEqual(untoldRows(w.store), [], 'zero untold rows');
    assert.equal(w.records(CHAT1).length, 1, 'A record retained without queueId');
    assert.equal(w.records(CHAT1)[0].queueId, undefined);

    // Notice B arrives with no tool call and no chat opening.
    w.now = NOW + 10 * SECOND;
    const nb = await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true, body: 'notice-B', created: w.now, expires: EXPIRES }], { now: w.now, seedLease: intruder });
    const intruderQueues = [];
    const intruderDequeues = [];
    const intruderLogs = [];

    for (const at of [NOW + 20 * SECOND, NOW + AGAIN - 1]) {
      const out = await waker.wakeDue(other, {
        lease: intruder,
        queue: async (c, m) => { intruderQueues.push([c, m]); return true; },
        dequeue: async (...a) => { intruderDequeues.push(a); return true; },
        now: at,
        log: (...a) => intruderLogs.push(a),
      });
      assert.deepEqual(out, [], `before 5-min retry (${at - NOW} ms): B attached to retained A`);
    }
    assert.deepEqual(intruderDequeues, [], 'zero repeat delete');
    assert.deepEqual(intruderLogs, [], 'zero wake errors');
    assert.deepEqual(listUnread(other, { chat: CHAT1, now: NOW + AGAIN - 1 }).map((m) => m.messageId), [nb[0].id], 'B stays unread');

    // At 5-minute retry under injected clock, B wakes!
    const retryOut = await waker.wakeDue(other, {
      lease: intruder,
      queue: async (c, m) => { intruderQueues.push([c, m]); return true; },
      dequeue: async (...a) => { intruderDequeues.push(a); return true; },
      now: NOW + AGAIN,
      log: (...a) => intruderLogs.push(a),
    });
    assert.deepEqual(retryOut, [{ bot: 'kq', chat: CHAT1, ok: true }], 'B wakes on 5-minute retry');
    assert.equal(intruderQueues.length, 1);
    assert.deepEqual(intruderDequeues, [], 'still zero repeat delete');
    assert.deepEqual(intruderLogs, [], 'zero wake errors');
  });

  // Path B: Codex deleted A, then reply is lost (dequeue resolves false).
  await t.test('lost reply after Codex deleted A', async (st) => {
    const w = world(st);
    await w.take(CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq', body: 'notice-A' });
    await waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async () => ({ ok: true, queueId: 'sub-unrec-B' }),
      now: w.now,
      log: w.log,
    });
    assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-unrec-B');
    w.inbox(CHAT1);

    const dequeued = [];
    const dequeue = async (chat, queueId) => {
      dequeued.push([chat, queueId]);
      return false; // Codex deleted A, reply lost
    };
    await waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now + SECOND, log: w.log });
    assert.deepEqual(dequeued, [[CHAT1, 'sub-unrec-B']]);
    assert.deepEqual(w.logs, [], 'zero wake errors');
    assert.deepEqual(untoldRows(w.store), [], 'zero untold rows');
    assert.equal(w.records(CHAT1).length, 1);
    assert.equal(w.records(CHAT1)[0].queueId, undefined);

    // Notice B arrives with no tool call and no chat opening.
    w.now = NOW + 10 * SECOND;
    const nb = await w.seedOne({ toBot: 'kq', body: 'notice-B' });
    const queued = [];
    for (const at of [NOW + 20 * SECOND, NOW + AGAIN - 1]) {
      const out = await waker.wakeDue(w.store, {
        lease: w.lease,
        queue: async (c, m) => { queued.push([c, m]); return true; },
        dequeue,
        now: at,
        log: w.log,
      });
      assert.deepEqual(out, [], 'before 5-min retry: B waits on retained A');
    }
    assert.equal(dequeued.length, 1, 'zero repeat delete');
    assert.deepEqual(w.logs, [], 'zero wake errors');
    assert.deepEqual(listUnread(w.store, { chat: CHAT1, now: NOW + AGAIN - 1 }).map((m) => m.messageId), [nb.id], 'B stays unread');

    // At 5-minute retry under injected clock, B wakes!
    const retryOut = await waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async (c, m) => { queued.push([c, m]); return true; },
      dequeue,
      now: NOW + AGAIN,
      log: w.log,
    });
    assert.deepEqual(retryOut, [{ bot: 'kq', chat: CHAT1, ok: true }], 'B wakes on 5-minute retry');
    assert.equal(queued.length, 1);
    assert.equal(dequeued.length, 1, 'zero repeat delete');
    assert.deepEqual(w.logs, [], 'zero wake errors');
  });
});

// ============================================================ 14. Lease takeover during initialize vs shutdown (stop()), plus mailroom & tool server wiring

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Lease loss or mailroom stop halts withdrawal cleanly"
test('lease takeover during initialize is tested separately from stop(): SIGKILL kill & reap, zero thread/queue/delete, zero writes after takeover', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');

  // (a) Lease takeover during initialize in wakeDue (via leaseSignal + intruder takeover, NO stop())
  await t.test('wakeDue lease takeover during initialize kills with SIGKILL, reaps, cancels timer before advancing time, sends zero delete, writes nothing', async (st) => {
    const w = world(st);
    const codexHome = path.join(w.s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    await w.take(CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq' });
    await waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async () => ({ ok: true, queueId: 'sub-takeover-init' }),
      now: w.now,
      log: w.log,
    });
    assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-takeover-init');
    await w.inbox(CHAT1);

    const srv = fakeAppServer(w.s, 'hang-init-takeover', { mode: 'hang-on-initialize' });
    const spy = spyRealSpawn();
    const timers = controlledLater();
    const rawDequeue = waker.codexDequeue(srv.file, {
      spawn: spy.spawn,
      env: { CODEX_HOME: codexHome },
      later: timers.later,
    });
    let receivedSignal = null;
    const dequeue = (chat, queueId, opts) => {
      receivedSignal = opts?.signal ?? null;
      return rawDequeue(chat, queueId, opts);
    };
    const leaseAbort = new AbortController();

    const round = waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async () => true,
      dequeue,
      leaseSignal: leaseAbort.signal,
      now: w.now + SECOND,
      log: w.log,
    });
    // LIFO cleanup: kill & reap child first so an assertion failure never stalls teardown.
    w.s.onCleanup(() => round.catch(() => {}));
    w.s.onCleanup(() => killAndReapFake(srv, spy));

    await waitFor(() => fs.existsSync(srv.readyFile), { timeoutMs: 5000, what: 'fake app-server to receive initialize' });
    assert.equal(timers.scheduled.length, 1, 'codexDequeue scheduled deadline via later');
    assert.equal(timers.scheduled[0].ms, 5000, 'default timeoutMs is 5000');
    assert.equal(timers.scheduled[0].cancelled, false, 'timer active before abort');
    assert.ok(receivedSignal, 'wakeDue must pass a round AbortSignal to dequeue');
    assert.equal(receivedSignal.aborted, false, 'round signal is not aborted before lease loss');

    const { intruder } = intruderOn(w.s, w.file);
    assert.equal(intruder.tryAcquire(), true, 'set-up: intruder takes over lease');
    const snap = snapshot(w.store);
    leaseAbort.abort();
    assert.equal(receivedSignal.aborted, true, 'leaseSignal abort must immediately abort round signal passed to dequeue');

    await within(round, 5000, 'wakeDue to finish via leaseSignal abort');

    assert.equal(timers.scheduled[0].fired, false, 'cancelled before advancing time');
    assert.equal(timers.scheduled[0].cancelled, true, 'timer cancelled cleanly');
    assert.equal(spy.spawns.length, 1);
    assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', 'killed with SIGKILL (trapped SIGTERM)');
    assert.equal(pidAlive(readPid(srv.pidFile)), false, 'child reaped');
    assert.deepEqual(readJsonLines(srv.receivedFile).map((m) => m.method), ['initialize'], 'zero thread/queue/delete sent');
    assert.deepEqual(snapshot(w.store), snap, 'zero store writes after lease takeover');
    assert.deepEqual(w.logs, [], 'zero wake errors');
    assert.deepEqual(untoldRows(w.store), [], 'zero untold rows');
  });

  // (b) Shutdown via startWaker().stop() separately (lease stays held throughout)
  await t.test('startWaker stop() during initialize kills with SIGKILL, reaps, cancels timer before advancing time, sends zero delete', async (st) => {
    const w = world(st);
    const codexHome = path.join(w.s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    await w.take(CHAT1, 'kq');
    await w.seedOne({ toBot: 'kq' });
    await waker.wakeDue(w.store, {
      lease: w.lease,
      queue: async () => ({ ok: true, queueId: 'sub-stop-init' }),
      now: w.now,
      log: w.log,
    });
    assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-stop-init');
    await w.inbox(CHAT1);

    const srv = fakeAppServer(w.s, 'hang-init-stop', { mode: 'hang-on-initialize' });
    const spy = spyRealSpawn();
    const timers = controlledLater();
    const rawDequeue = waker.codexDequeue(srv.file, {
      spawn: spy.spawn,
      env: { CODEX_HOME: codexHome },
      later: timers.later,
    });
    let receivedSignal = null;
    const dequeue = (chat, queueId, opts) => {
      receivedSignal = opts?.signal ?? null;
      return rawDequeue(chat, queueId, opts);
    };

    const running = waker.startWaker({
      store: w.store,
      lease: w.lease,
      queue: async () => true,
      dequeue,
      everyMs: 60_000,
      clock: () => w.now + SECOND,
      log: w.log,
    });
    // LIFO cleanup: kill & reap fake child BEFORE awaiting running.stop() so a
    // failed stop assertion can never stall teardown.
    w.s.onCleanup(() => running.stop());
    w.s.onCleanup(() => killAndReapFake(srv, spy));

    await waitFor(() => fs.existsSync(srv.readyFile), { timeoutMs: 5000, what: 'fake app-server to receive initialize' });
    assert.equal(timers.scheduled.length, 1, 'codexDequeue scheduled deadline via later');
    assert.equal(timers.scheduled[0].ms, 5000, 'default timeoutMs is 5000');
    assert.ok(receivedSignal && !receivedSignal.aborted, 'round signal active before stop()');
    const stopping = running.stop();
    assert.equal(receivedSignal.aborted, true, 'stop() must immediately abort round signal passed to dequeue');
    await within(stopping, 3000, 'startWaker.stop() to finish');

    assert.equal(timers.scheduled[0].fired, false, 'cancelled before advancing time');
    assert.equal(timers.scheduled[0].cancelled, true, 'timer cancelled cleanly');
    assert.equal(spy.spawns.length, 1);
    assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', 'stop() killed child with SIGKILL');
    assert.equal(pidAlive(readPid(srv.pidFile)), false, 'child reaped');
    assert.deepEqual(readJsonLines(srv.receivedFile).map((m) => m.method), ['initialize'], 'zero thread/queue/delete sent');
    assert.deepEqual(w.logs, [], 'zero wake errors');
  });

  // (c1) startCodexMailroom wires default codexDequeue when dequeue option is omitted
  await t.test('startCodexMailroom wires default codexDequeue and withdraws read wake line cleanly', async (st) => {
    const s = scratch(st, 'codex-mr-default-');
    const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const codexHome = path.join(s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const google = fakeGoogle({ emptyWaitMs: 20 });
    google.addSubscription(`inbox-${b.id}`);
    google.addSubscription(`dir-${b.id}`);
    const base = Date.now() - MINUTE;
    const ctx = codexStore(s, b.home, { base });
    await setIdentity(ctx.store, CHAT1, 'kq');
    const [n1] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + 1000 });
    await waker.wakeDue(ctx.store, {
      lease: ctx.lease,
      queue: async () => ({ ok: true, queueId: 'sub-mr-default' }),
      now: base + 2000,
      log: () => {},
    });
    assert.equal(waker.wakeRecords(ctx.store, CHAT1)[0]?.queueId, 'sub-mr-default');
    markRead(ctx.store, [n1.id]);
    waker.inboxRead(ctx.store, CHAT1, { now: base + 3000 });
    ctx.lease.release();

    const srv = fakeAppServer(s, 'mr-ok', { mode: 'ok', deleted: true });
    const appLook = { executable: srv.file, args: [srv.file, 'app-server'], startedAt: 'Wed Dec 31 09:00:00 2026' };
    const token = claimMailroomProcess(ctx.store);
    const handle = await startCodexMailroom({
      home: b.home,
      env: { CODEX_HOME: codexHome },
      appServerPid: 4242,
      token,
      lookUp: () => appLook,
      alive: () => true,
      watchEveryMs: 1000,
      lookCloserMs: 5000,
      renewMs: 5000,
      pubsub: google.client('mr-default'),
      tokens: TOKENS,
      certs,
      queue: async () => true,
      opener: null,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...FAST, renewMs: 20, takeoverMs: 600_000, leaseClock: () => 1_000_000 },
    });
    s.onCleanup(() => within(handle.stop(), 10_000, 'mailroom stop'));

    await waitFor(() => waker.wakeRecords(ctx.store, CHAT1).length === 0, { timeoutMs: 5000, what: 'mailroom default dequeue to withdraw line' });
    const received = readJsonLines(srv.receivedFile);
    const del = received.find((m) => m.method === 'thread/queue/delete');
    assert.deepEqual(del?.params, { threadId: CHAT1, queuedSubmissionId: 'sub-mr-default' });
    assert.deepEqual(untoldRows(ctx.store), [], 'zero untold rows');
  });

  // (c2) startCodexMailroom onState lease-loss abort kills real child with controlled timer (never auto-fires)
  await t.test('startCodexMailroom onState lease-loss aborts in-flight real app-server child with SIGKILL before advancing time', async (st) => {
    const s = scratch(st, 'codex-mr-withdraw-');
    const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const codexHome = path.join(s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const google = fakeGoogle({ emptyWaitMs: 20 });
    google.addSubscription(`inbox-${b.id}`);
    google.addSubscription(`dir-${b.id}`);
    const base = Date.now() - MINUTE;
    const ctx = codexStore(s, b.home, { base });
    await setIdentity(ctx.store, CHAT1, 'kq');
    const [n1] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + 1000 });
    await waker.wakeDue(ctx.store, {
      lease: ctx.lease,
      queue: async () => ({ ok: true, queueId: 'sub-mr-loss' }),
      now: base + 2000,
      log: () => {},
    });
    assert.equal(waker.wakeRecords(ctx.store, CHAT1)[0]?.queueId, 'sub-mr-loss');
    markRead(ctx.store, [n1.id]);
    waker.inboxRead(ctx.store, CHAT1, { now: base + 3000 });
    ctx.lease.release();

    const srv = fakeAppServer(s, 'mr-hang-init', { mode: 'hang-on-initialize' });
    const spy = spyRealSpawn();
    const timers = controlledLater();
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome }, later: timers.later });
    const appLook = { executable: srv.file, args: [srv.file, 'app-server'], startedAt: 'Wed Dec 31 09:00:00 2026' };
    const token = claimMailroomProcess(ctx.store);
    const handle = await startCodexMailroom({
      home: b.home,
      env: { CODEX_HOME: codexHome },
      appServerPid: 4242,
      token,
      lookUp: () => appLook,
      alive: () => true,
      watchEveryMs: 1000,
      lookCloserMs: 5000,
      renewMs: 5000,
      pubsub: google.client('mr'),
      tokens: TOKENS,
      certs,
      queue: async () => true,
      dequeue,
      opener: null,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...FAST, renewMs: 20, takeoverMs: 600_000, leaseClock: () => 1_000_000 },
    });
    // LIFO cleanup: kill & reap child BEFORE handle.stop() so failure never stalls teardown.
    s.onCleanup(() => within(handle.stop(), 10_000, 'mailroom stop'));
    s.onCleanup(() => killAndReapFake(srv, spy));

    await waitFor(() => fs.existsSync(srv.readyFile), { timeoutMs: 5000, what: 'mailroom dequeue to spawn fake app-server' });
    assert.equal(timers.scheduled.length, 1, 'codexDequeue scheduled deadline via later');
    assert.equal(timers.scheduled[0].ms, 5000, 'default timeoutMs is 5000');
    const pid = readPid(srv.pidFile);
    assert.ok(pid && pidAlive(pid), 'fake app-server is running');

    // Intruder takes over the lease WITHOUT calling handle.stop() and WITHOUT firing timers.
    const { intruder } = intruderOn(s, ctx.file);
    assert.equal(intruder.tryAcquire(), true, 'intruder takes over lease');
    await waitFor(() => !pidAlive(pid), { timeoutMs: 5000, what: 'onState lease-loss abort to SIGKILL fake app-server' });
    await within(spy.spawns[0].exited, 5000, 'child exit recorded');

    assert.equal(timers.scheduled[0].fired, false, 'cancelled before advancing time');
    assert.equal(timers.scheduled[0].cancelled, true, 'timer cancelled cleanly');
    assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', 'child killed with SIGKILL');
    assert.equal(fs.existsSync(srv.sigtermFile), false, 'child was SIGKILLed directly, not SIGTERMed');
    assert.deepEqual(readJsonLines(srv.receivedFile).map((m) => m.method), ['initialize'], 'zero thread/queue/delete sent');
    assert.deepEqual(untoldRows(ctx.store), [], 'zero untold rows written');
  });

  // (c3) Deterministic onState lease-loss signal check for startCodexMailroom (no 5 s timeout fallback)
  await t.test('startCodexMailroom onState lease loss deterministically aborts dequeue signal without waiting for any timeout', async (st) => {
    const s = scratch(st, 'codex-mr-signal-');
    const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = fakeGoogle({ emptyWaitMs: 20 });
    google.addSubscription(`inbox-${b.id}`);
    google.addSubscription(`dir-${b.id}`);
    const base = Date.now() - MINUTE;
    const ctx = codexStore(s, b.home, { base });
    await setIdentity(ctx.store, CHAT1, 'kq');
    const [n1] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + 1000 });
    await waker.wakeDue(ctx.store, {
      lease: ctx.lease,
      queue: async () => ({ ok: true, queueId: 'sub-mr-signal' }),
      now: base + 2000,
      log: () => {},
    });
    markRead(ctx.store, [n1.id]);
    waker.inboxRead(ctx.store, CHAT1, { now: base + 3000 });
    ctx.lease.release();

    const entered = defer();
    const release = defer();
    let receivedSignal = null;
    let receivedStillHeld = null;
    const dequeue = async (_chat, _queueId, opts) => {
      receivedSignal = opts?.signal ?? null;
      receivedStillHeld = opts?.stillHeld ?? null;
      receivedSignal?.addEventListener('abort', () => release.resolve(false), { once: true });
      entered.resolve();
      return release.promise;
    };

    const appLook = {
      executable: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex',
      args: ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex', 'app-server'],
      startedAt: 'Wed Dec 31 09:00:00 2026',
    };
    const token = claimMailroomProcess(ctx.store);
    const handle = await startCodexMailroom({
      home: b.home,
      env: {},
      appServerPid: 4242,
      token,
      lookUp: () => appLook,
      alive: () => true,
      watchEveryMs: 1000,
      lookCloserMs: 5000,
      renewMs: 5000,
      pubsub: google.client('mr-sig'),
      tokens: TOKENS,
      certs,
      queue: async () => true,
      dequeue,
      opener: null,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...FAST, renewMs: 20, takeoverMs: 600_000, leaseClock: () => 1_000_000 },
    });
    // LIFO cleanup: release dequeue BEFORE handle.stop() so a failed assertion never hangs.
    s.onCleanup(() => within(handle.stop(), 10_000, 'mailroom stop'));
    s.onCleanup(() => release.resolve(false));

    await within(entered.promise, 5000, 'mailroom to invoke dequeue');
    assert.ok(receivedSignal, 'dequeue received an AbortSignal');
    assert.equal(receivedSignal.aborted, false, 'signal not aborted while lease is active');

    const { intruder } = intruderOn(s, ctx.file);
    assert.equal(intruder.tryAcquire(), true, 'intruder takes over lease');
    await waitFor(() => handle.mailroom.state !== 'active', { timeoutMs: 5000, what: 'mailroom to leave active state on lease loss' });
    assert.equal(receivedSignal.aborted, true, 'leaving active state on lease loss must abort dequeue signal');
    assert.equal(receivedStillHeld?.(), false, 'stillHeld reports lease lost');
  });

  // (d1) startCodexToolServer wires default codexDequeue when dequeue option is omitted
  await t.test('startCodexToolServer wires default codexDequeue and withdraws read wake line cleanly', async (st) => {
    const s = scratch(st, 'codex-srv-default-');
    const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const codexHome = path.join(s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const google = fakeGoogle({ emptyWaitMs: 20 });
    google.addSubscription(`inbox-${b.id}`);
    google.addSubscription(`dir-${b.id}`);
    const base = Date.now() - MINUTE;
    const ctx = codexStore(s, b.home, { base });
    await setIdentity(ctx.store, CHAT1, 'kq');
    const [n1] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + 1000 });
    await waker.wakeDue(ctx.store, {
      lease: ctx.lease,
      queue: async () => ({ ok: true, queueId: 'sub-srv-default' }),
      now: base + 2000,
      log: () => {},
    });
    assert.equal(waker.wakeRecords(ctx.store, CHAT1)[0]?.queueId, 'sub-srv-default');
    markRead(ctx.store, [n1.id]);
    waker.inboxRead(ctx.store, CHAT1, { now: base + 3000 });
    ctx.lease.release();

    const srv = fakeAppServer(s, 'srv-ok', { mode: 'ok', deleted: true });
    const logged = [];
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const server = await startCodexToolServer({
      home: b.home,
      env: { CODEX_HOME: codexHome },
      parentExecutable: srv.file,
      input,
      output,
      pubsub: google.client('tool-server-default'),
      tokens: TOKENS,
      certs,
      queue: async () => true,
      wakeEveryMs: 20,
      log: (...a) => logged.push(a),
      mailroom: { ...FAST, takeoverMs: 600_000, leaseClock: () => 1_000_000 },
    });
    s.onCleanup(async () => {
      client.end();
      await within(server.closed, 10_000, 'tool server closed');
    });
    await client.initialize();

    await waitFor(() => waker.wakeRecords(ctx.store, CHAT1).length === 0, { timeoutMs: 5000, what: 'tool server default dequeue to withdraw line' });
    const received = readJsonLines(srv.receivedFile);
    const del = received.find((m) => m.method === 'thread/queue/delete');
    assert.deepEqual(del?.params, { threadId: CHAT1, queuedSubmissionId: 'sub-srv-default' });
    assert.deepEqual(logged, [], 'zero wake errors logged');
  });

  // (d2) startCodexToolServer onState standby-yield abort kills real child with controlled timer (never auto-fires)
  await t.test('startCodexToolServer onState standby-yield aborts in-flight real app-server child with SIGKILL before advancing time', async (st) => {
    const s = scratch(st, 'codex-srv-withdraw-');
    const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const codexHome = path.join(s.dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const google = fakeGoogle({ emptyWaitMs: 20 });
    google.addSubscription(`inbox-${b.id}`);
    google.addSubscription(`dir-${b.id}`);
    const base = Date.now() - MINUTE;
    const ctx = codexStore(s, b.home, { base });
    await setIdentity(ctx.store, CHAT1, 'kq');
    const [n1] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + 1000 });
    await waker.wakeDue(ctx.store, {
      lease: ctx.lease,
      queue: async () => ({ ok: true, queueId: 'sub-srv-standby' }),
      now: base + 2000,
      log: () => {},
    });
    assert.equal(waker.wakeRecords(ctx.store, CHAT1)[0]?.queueId, 'sub-srv-standby');
    markRead(ctx.store, [n1.id]);
    waker.inboxRead(ctx.store, CHAT1, { now: base + 3000 });
    ctx.lease.release();

    const srv = fakeAppServer(s, 'srv-hang-init', { mode: 'hang-on-initialize' });
    const spy = spyRealSpawn();
    const timers = controlledLater();
    const dequeue = waker.codexDequeue(srv.file, { spawn: spy.spawn, env: { CODEX_HOME: codexHome }, later: timers.later });
    const logged = [];
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const server = await startCodexToolServer({
      home: b.home,
      env: { CODEX_HOME: codexHome },
      parentExecutable: srv.file,
      input,
      output,
      pubsub: google.client('tool-server'),
      tokens: TOKENS,
      certs,
      queue: async () => true,
      dequeue,
      wakeEveryMs: 20,
      log: (...a) => logged.push(a),
      mailroom: { ...FAST, takeoverMs: 600_000, leaseClock: () => 1_000_000 },
    });
    // LIFO cleanup: kill & reap child BEFORE closing server so failure never stalls teardown.
    s.onCleanup(async () => {
      client.end();
      await within(server.closed, 10_000, 'tool server closed');
    });
    s.onCleanup(() => killAndReapFake(srv, spy));
    await client.initialize();

    await waitFor(() => fs.existsSync(srv.readyFile), { timeoutMs: 5000, what: 'tool server dequeue to spawn fake app-server' });
    assert.equal(timers.scheduled.length, 1, 'codexDequeue scheduled deadline via later');
    assert.equal(timers.scheduled[0].ms, 5000, 'default timeoutMs is 5000');
    const pid = readPid(srv.pidFile);
    assert.ok(pid && pidAlive(pid), 'fake app-server is running');

    // Claim a current mailroom-process row and kick server's mailroom so it yields to standby (without closing server or firing timers!).
    assert.ok(claimMailroomProcess(ctx.store), 'set-up: claimed mailroom-process row');
    server.mailroom.kick();
    await waitFor(() => server.mailroom.state === 'standby', { timeoutMs: 5000, what: 'tool server mailroom to yield to standby' });
    await waitFor(() => !pidAlive(pid), { timeoutMs: 5000, what: 'onState standby abort to SIGKILL fake app-server' });
    await within(spy.spawns[0].exited, 5000, 'child exit recorded');

    assert.equal(timers.scheduled[0].fired, false, 'cancelled before advancing time');
    assert.equal(timers.scheduled[0].cancelled, true, 'timer cancelled cleanly');
    assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', 'child killed with SIGKILL');
    assert.equal(fs.existsSync(srv.sigtermFile), false, 'child was SIGKILLed directly');
    assert.deepEqual(readJsonLines(srv.receivedFile).map((m) => m.method), ['initialize'], 'zero thread/queue/delete sent');
    assert.deepEqual(logged, [], 'zero wake errors logged');
  });

  // (d3) Deterministic onState standby-yield signal check for startCodexToolServer (no 5 s timeout fallback)
  await t.test('startCodexToolServer onState standby yield deterministically aborts dequeue signal without waiting for any timeout', async (st) => {
    const s = scratch(st, 'codex-srv-signal-');
    const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = fakeGoogle({ emptyWaitMs: 20 });
    google.addSubscription(`inbox-${b.id}`);
    google.addSubscription(`dir-${b.id}`);
    const base = Date.now() - MINUTE;
    const ctx = codexStore(s, b.home, { base });
    await setIdentity(ctx.store, CHAT1, 'kq');
    const [n1] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + 1000 });
    await waker.wakeDue(ctx.store, {
      lease: ctx.lease,
      queue: async () => ({ ok: true, queueId: 'sub-srv-signal' }),
      now: base + 2000,
      log: () => {},
    });
    markRead(ctx.store, [n1.id]);
    waker.inboxRead(ctx.store, CHAT1, { now: base + 3000 });
    ctx.lease.release();

    const entered = defer();
    const release = defer();
    let receivedSignal = null;
    const dequeue = async (_chat, _queueId, opts) => {
      receivedSignal = opts?.signal ?? null;
      receivedSignal?.addEventListener('abort', () => release.resolve(false), { once: true });
      entered.resolve();
      return release.promise;
    };

    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const server = await startCodexToolServer({
      home: b.home,
      env: {},
      parentExecutable: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex',
      input,
      output,
      pubsub: google.client('tool-server-sig'),
      tokens: TOKENS,
      certs,
      queue: async () => true,
      dequeue,
      wakeEveryMs: 20,
      log: () => {},
      mailroom: { ...FAST, takeoverMs: 600_000, leaseClock: () => 1_000_000 },
    });
    // LIFO cleanup: release dequeue BEFORE closing server so a failed assertion never hangs.
    s.onCleanup(async () => {
      client.end();
      await within(server.closed, 10_000, 'tool server closed');
    });
    s.onCleanup(() => release.resolve(false));
    await client.initialize();

    await within(entered.promise, 5000, 'tool server to invoke dequeue');
    assert.ok(receivedSignal, 'dequeue received an AbortSignal');
    assert.equal(receivedSignal.aborted, false, 'signal not aborted while active');

    assert.ok(claimMailroomProcess(ctx.store), 'set-up: claimed mailroom-process row');
    server.mailroom.kick();
    await waitFor(() => server.mailroom.state === 'standby', { timeoutMs: 5000, what: 'tool server mailroom to yield to standby' });
    assert.equal(receivedSignal.aborted, true, 'yielding to standby must abort dequeue signal');
  });
});

// ============================================================ 15. End-to-end silent fallback through wakeDue

// Spec: "Codex wake withdrawal falls back silently to the prompt hook"
//   - scenario "Unsupported, failing, or timed-out delete falls back silently"
test('unsupported RPC (-32600), spawn failure, malformed stdout, stdin EPIPE, and controlled timeout fall back silently through wakeDue with zero log, zero untold rows, no retry, and prompt hook block', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');

  const cases = [
    ['unsupported RPC -32600', (s) => fakeAppServer(s, 'rpc', { mode: 'unsupported-rpc' })],
    ['spawn failure', (s) => ({ file: path.join(s.dir, 'missing', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'codex') })],
    ['malformed stdout', (s) => fakeAppServer(s, 'bad', { mode: 'malformed' })],
    ['stdin EPIPE / early exit', (s) => fakeAppServer(s, 'epipe', { mode: 'exit-after-init' })],
    ['hard timeout SIGKILL (controlled later, default 5000 ms)', (s) => fakeAppServer(s, 'to', { mode: 'hang-on-delete' }), { controlledTimeout: true }],
  ];

  for (const [label, makeSrv, opts = {}] of cases) {
    await t.test(label, async (st) => {
      const w = world(st);
      const codexHome = path.join(w.s.dir, 'codex-home');
      fs.mkdirSync(codexHome, { recursive: true });
      await w.take(CHAT1, 'kq');
      await w.seedOne({ toBot: 'kq' });

      let wakePrompt = null;
      await waker.wakeDue(w.store, {
        lease: w.lease,
        queue: async (_chat, text) => { wakePrompt = text; return { ok: true, queueId: 'sub-fallback-1' }; },
        now: w.now,
        log: w.log,
      });
      assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-fallback-1');
      await w.inbox(CHAT1);

      const srv = makeSrv(w.s);
      const spy = spyRealSpawn();
      const timers = opts.controlledTimeout ? controlledLater() : null;
      const dequeue = waker.codexDequeue(srv.file, {
        spawn: spy.spawn,
        env: { CODEX_HOME: codexHome },
        ...(timers ? { later: timers.later } : { timeoutMs: 5000 }),
      });

      w.now += SECOND;
      if (timers) {
        let finished = false;
        const round = waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now, log: w.log })
          .then((res) => { finished = true; return res; });
        w.s.onCleanup(() => round.catch(() => {}));
        w.s.onCleanup(() => killAndReapFake(srv, spy));

        await waitFor(
          () => fs.existsSync(srv.readyFile) && fs.readFileSync(srv.readyFile, 'utf8') === 'delete',
          { timeoutMs: 5000, what: 'fake app-server to receive thread/queue/delete' },
        );
        assert.equal(timers.scheduled.length, 1, `${label}: scheduled deadline via later`);
        assert.equal(timers.scheduled[0].ms, 5000, `${label}: default timeoutMs is 5000 ms`);
        assert.equal(finished, false, `${label}: round waiting before deadline fires`);
        timers.fire(0);
        await within(round, 5000, `${label}: round finishes after deadline`);
        assert.equal(spy.spawns[0].exit?.signal, 'SIGKILL', `${label}: killed with SIGKILL`);
        assert.equal(pidAlive(readPid(srv.pidFile)), false, `${label}: reaped`);
      } else {
        await waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now, log: w.log });
      }

      assert.equal(w.records(CHAT1).length, 1, `${label}: line record retained for prompt hook`);
      assert.equal(w.records(CHAT1)[0].queueId, undefined, `${label}: queueId cleared`);
      assert.deepEqual(w.logs, [], `${label}: zero wake logs`);
      assert.deepEqual(untoldRows(w.store), [], `${label}: zero codex-untold:* rows`);

      // Next round does NOT retry withdrawal.
      const beforeSpawns = spy.spawns.length;
      w.now += SECOND;
      await waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now, log: w.log });
      assert.equal(spy.spawns.length, beforeSpawns, `${label}: no retry loop`);

      // Prompt hook blocks the stale wake if it later starts.
      assertBlocked(w.prompt(CHAT1, wakePrompt, w.now + SECOND), `${label}: prompt hook blocks stale wake`);
    });
  }
});

// ============================================================ 16. Local daemon socket guard end-to-end through wakeDue

// Spec: "Codex wake withdrawal calls only bundled app-server safely"
//   - scenario "Local app-server daemon socket skips stdio withdrawal"
test('local daemon socket guard end-to-end through wakeDue skips stdio spawn, clears queueId, logs zero errors, and prompt hook blocks stale wake', posixOnly, async (t) => {
  assert.equal(typeof waker.codexDequeue, 'function', 'waker.js must export codexDequeue');
  const w = world(t);
  await w.take(CHAT1, 'kq');
  await w.seedOne({ toBot: 'kq' });

  let wakePrompt = null;
  await waker.wakeDue(w.store, {
    lease: w.lease,
    queue: async (_chat, text) => { wakePrompt = text; return { ok: true, queueId: 'sub-sock-1' }; },
    now: w.now,
    log: w.log,
  });
  assert.equal(w.records(CHAT1)[0]?.queueId, 'sub-sock-1');
  w.inbox(CHAT1);

  const workDir = path.join(w.s.dir, 'wd');
  const relHome = 'my-codex-home';
  const sockDir = path.join(workDir, relHome, 'app-server-control');
  fs.mkdirSync(sockDir, { recursive: true });
  fs.writeFileSync(path.join(sockDir, 'app-server-control.sock'), '');

  const srv = fakeAppServer(w.s, 'sock-guard', { mode: 'ok' });
  const dequeue = waker.codexDequeue(srv.file, { env: { CODEX_HOME: relHome }, cwd: workDir });

  w.now += SECOND;
  await waker.wakeDue(w.store, { lease: w.lease, queue: async () => true, dequeue, now: w.now, log: w.log });

  assert.equal(fs.existsSync(srv.spawnedFile), false, 'stdio app-server was never spawned');
  assert.equal(w.records(CHAT1).length, 1, 'line record retained');
  assert.equal(w.records(CHAT1)[0].queueId, undefined, 'queueId cleared so no loop');
  assert.deepEqual(w.logs, [], 'zero wake errors');
  assert.deepEqual(untoldRows(w.store), [], 'zero untold rows');
  assertBlocked(w.prompt(CHAT1, wakePrompt, w.now + SECOND), 'UserPromptSubmit blocks stale wake');
});

// ============================================================ 17. hooks.json remains at 3 hooks

// Spec: "Codex mailroom withdraws read wake lines in the background"
//   - scenario "Zero new Codex hooks"
test('plugins/codex/hooks/hooks.json remains unchanged with only UserPromptSubmit, PreToolUse, and PostToolUse', () => {
  const hooksFile = path.join(pluginDir, 'hooks', 'hooks.json');
  const parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  const events = Object.keys(parsed.hooks).sort();
  assert.deepEqual(events, ['PostToolUse', 'PreToolUse', 'UserPromptSubmit'], 'exactly three hooks');
  assert.equal(parsed.hooks.UserPromptSubmit.length, 1);
  assert.equal(parsed.hooks.PreToolUse.length, 1);
  assert.equal(parsed.hooks.PostToolUse.length, 1);
  assert.match(parsed.hooks.UserPromptSubmit[0].hooks[0].command, /hint\.js/);
  assert.match(parsed.hooks.PreToolUse[0].hooks[0].command, /chat\.js/);
  assert.match(parsed.hooks.PostToolUse[0].hooks[0].command, /tool-hint\.js/);
});
