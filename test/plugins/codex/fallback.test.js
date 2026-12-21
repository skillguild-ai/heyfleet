// Tests for issue 57 (task 29.2) in the Codex plugin:
// - scripts/config.js exports fallbackOf(home) using core readFallback.
// - hintFor, wakeDue, startWaker, and startCodexToolServer route unknown names
//   to 'main' by default, to 'bot-father' for an old config with only
//   botFather: 'bot-father', and prefer fallback ('triage') over old botFather
//   ('ops') — including after config.json changes while running.
//
// Written from issue-57.md, interface.md and openspec/changes/add-agent-messaging/.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { wakeDue, startWaker } from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { openStore } from '../../../core/store.js';
import { readInbox } from '../../../core/notices.js';
import { Lease } from '../../../core/lease.js';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  APP_CODEX, FAST_LONG_LEASE, TOKENS, makeHome, codexStore, transcript, within, setIdentity,
  codexChat, preToolCall, hookInput, hintObject, queueRecorder, unreadLine, scriptsDir, envWithoutOrca,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const codexConfig = () => import(pathToFileURL(path.join(scriptsDir, 'config.js')).href);

function writeConfig(home, patch) {
  const dir = path.join(home, '.agent-msg', 'codex');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const next = { ...prev, ...patch };
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
}

// ============================================================ scripts/config.js

test('29.2 Codex scripts/config.js exports fallbackOf(home) resolving fallback, else botFather, else main', async (t) => {
  const mod = await codexConfig();
  assert.equal(typeof mod.fallbackOf, 'function', 'fallbackOf is exported from plugins/codex/scripts/config.js');
  const { fallbackOf } = mod;

  const s = scratch(t, 'issue57-codex-cfg-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);

  assert.equal(fallbackOf(home), 'main', 'missing config.json');
  writeConfig(home, { botFather: 'bot-father' });
  assert.equal(fallbackOf(home), 'bot-father', 'old config with only botFather');
  writeConfig(home, { fallback: 'triage', botFather: 'ops' });
  assert.equal(fallbackOf(home), 'triage', 'fallback wins over botFather');
  writeConfig(home, { fallback: '', botFather: 'ops' });
  assert.equal(fallbackOf(home), 'ops', 'empty fallback falls back to botFather');
  fs.writeFileSync(path.join(home, '.agent-msg', 'codex', 'config.json'), '{ damaged');
  assert.equal(fallbackOf(home), 'main', 'damaged JSON defaults to main');
});

// ============================================================ hintFor, wakeDue, startWaker

test('29.2 Codex hintFor and wakeDue route unknown names to main/home by default and bot-father/home for old config', async (t) => {
  // Default -> main/home (not bot-father/home)
  {
    const s = scratch(t, 'issue57-codex-def-');
    const home = path.join(s.dir, 'home');
    const ctx = codexStore(s, home);
    const desktop = transcript(s.dir, 'Codex Desktop');
    await setIdentity(ctx.store, 'chat-main', 'main');
    await setIdentity(ctx.store, 'chat-bf', 'bot-father');
    await ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);

    const q = queueRecorder(true);
    assert.deepEqual(
      await wakeDue(ctx.store, { lease: ctx.lease, queue: q.queue, now: NOW, log: () => {} }),
      [{ bot: 'main', chat: 'chat-main', ok: true }],
    );
    assert.deepEqual(q.calls.map(([c]) => c), ['chat-main']);

    // Wake-off notice -> hintFor routes to main/home only
    await ctx.seed([{ n: 2, toBot: 'ky', wake: false }], { now: NOW });
    assert.equal(hintFor({ input: hookInput({ session: 'chat-bf', transcriptPath: desktop }), env: {}, home, now: NOW }), '');
    assert.deepEqual(
      JSON.parse(hintFor({ input: hookInput({ session: 'chat-main', transcriptPath: desktop }), env: {}, home, now: NOW })),
      hintObject(unreadLine(2, 'main')),
    );
  }

  // Old config with only botFather: 'bot-father' -> bot-father/home (not main/home)
  {
    const s = scratch(t, 'issue57-codex-old-');
    const home = path.join(s.dir, 'home');
    const ctx = codexStore(s, home);
    const desktop = transcript(s.dir, 'Codex Desktop');
    writeConfig(home, { botFather: 'bot-father' });
    await setIdentity(ctx.store, 'chat-main', 'main');
    await setIdentity(ctx.store, 'chat-bf', 'bot-father');
    await ctx.seed([{ n: 1, toBot: 'kx', wake: false }]);

    assert.equal(hintFor({ input: hookInput({ session: 'chat-main', transcriptPath: desktop }), env: {}, home, now: NOW }), '');
    assert.deepEqual(
      JSON.parse(hintFor({ input: hookInput({ session: 'chat-bf', transcriptPath: desktop }), env: {}, home, now: NOW })),
      hintObject(unreadLine(1, 'bot-father')),
    );
  }
});

test('29.2 Codex wakeDue and startWaker accept fallback (string or function) and prefer fallback over botFather', { timeout: 20_000 }, async (t) => {
  const s = scratch(t, 'issue57-codex-waker-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  await setIdentity(ctx.store, 'chat-triage', 'triage');
  await setIdentity(ctx.store, 'chat-ops', 'ops');
  await setIdentity(ctx.store, 'chat-intake', 'intake');

  // wakeDue: fallback wins over botFather
  await ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const q1 = queueRecorder(true);
  assert.deepEqual(
    await wakeDue(ctx.store, { lease: ctx.lease, queue: q1.queue, now: NOW, fallback: 'triage', botFather: 'ops', log: () => {} }),
    [{ bot: 'triage', chat: 'chat-triage', ok: true }],
  );
  assert.deepEqual(q1.calls.map(([c]) => c), ['chat-triage']);

  // startWaker: fallback function wins over botFather and follows live change
  let current = 'triage';
  const q2 = queueRecorder(true);
  const running = startWaker({
    store: ctx.store,
    lease: ctx.lease,
    queue: q2.queue,
    everyMs: 10,
    clock: () => NOW + 1000,
    fallback: () => current,
    botFather: 'ops',
    log: () => {},
  });
  t.after(() => running.stop());

  current = 'intake';
  await ctx.seed([{ n: 2, toBot: 'ky', wake: true }], { now: NOW + 1000 });
  await waitFor(() => q2.calls.length >= 1, { timeoutMs: 5000, what: 'intake/home wake' });
  assert.deepEqual(q2.calls.map(([c]) => c), ['chat-intake']);
  assert.ok(q2.calls[0][1].startsWith(unreadLine(2, 'intake')), q2.calls[0][1]);
});

// ============================================================ end-to-end live reload through startCodexToolServer

test('29.2 Codex: fallback "triage" with old botFather "ops" routes hint, wake, and inbox to triage/home only, and follows live change to "intake"', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'issue57-codex-live-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  writeConfig(b.home, { fallback: 'triage', botFather: 'ops' });

  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  await setIdentity(ctx.store, 'chat-triage', 'triage');
  await setIdentity(ctx.store, 'chat-ops', 'ops');
  await setIdentity(ctx.store, 'chat-intake', 'intake');
  ctx.lease.release();

  const q = queueRecorder(true);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const server = await startCodexToolServer({
    home: b.home,
    env: {},
    parentExecutable: APP_CODEX,
    input,
    output,
    pubsub: google.client('codex'),
    tokens: TOKENS,
    certs,
    queue: q.queue,
    wakeEveryMs: 20,
    log: () => {},
    mailroom: FAST_LONG_LEASE,
  });
  const other = openStore(ctx.file);
  s.onCleanup(() => other.close());
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
  const desktop = transcript(s.dir, 'Codex Desktop');
  const { chatFor } = await codexChat();

  const inbox = async (chat) => {
    const updated = JSON.parse(
      chatFor({ input: preToolCall({ session: chat, transcriptPath: desktop, tool: 'inbox', args: {} }), env: {}, home: b.home }),
    ).hookSpecificOutput.updatedInput;
    return (await client.call('inbox', updated)).content.map((c) => c.text).join('');
  };
  const hint = (chat) => hintFor({ input: hookInput({ session: chat, transcriptPath: desktop }), env: {}, home: b.home });
  const seedNow = async (list) => {
    await waitFor(() => intruder.tryAcquire() === true, { timeoutMs: 5000, what: 'test to take lease' });
    try {
      return await ctx.seed(list, { now: Date.now(), seedLease: intruder });
    } finally {
      intruder.release();
    }
  };

  try {
    assert.equal(server.on, true);
    await client.initialize();
    await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 10_000, what: 'mailroom active' });

    // Phase 1: fallback 'triage', old botFather 'ops'
    const [m1] = await seedNow([{ n: 1, toBot: 'kx', wake: true, body: 'BODY-triage-wake' }]);
    await waitFor(() => q.calls.length >= 1, { timeoutMs: 10_000, what: 'triage/home wake' });
    assert.equal(q.calls[0][0], 'chat-triage', `woken: ${JSON.stringify(q.calls.map(([c]) => c))}`);
    assert.ok(q.calls[0][1].startsWith(unreadLine(1, 'triage')), q.calls[0][1]);

    assert.ok(!(await inbox('chat-ops')).includes('BODY-triage-wake'), 'ops/home reads nothing');
    assert.ok(!(await inbox('chat-intake')).includes('BODY-triage-wake'), 'intake/home reads nothing');
    assert.equal(ctx.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(m1.id).state, 'unread');
    assert.ok((await inbox('chat-triage')).includes('BODY-triage-wake'), 'triage/home reads it');

    // Wake-off hint goes to triage/home only
    await seedNow([{ n: 2, toBot: 'kz', wake: false, body: 'BODY-triage-quiet' }]);
    assert.equal(hint('chat-ops'), '');
    assert.equal(hint('chat-intake'), '');
    assert.deepEqual(JSON.parse(hint('chat-triage')), hintObject(unreadLine(1, 'triage')));
    assert.ok((await inbox('chat-triage')).includes('BODY-triage-quiet'));

    // Phase 2: live change config.json fallback from 'triage' to 'intake' while botFather 'ops' stays
    writeConfig(b.home, { fallback: 'intake', botFather: 'ops' });

    const [m3] = await seedNow([{ n: 3, toBot: 'ky', wake: true, body: 'BODY-intake-wake' }]);
    await waitFor(() => q.calls.length >= 2, { timeoutMs: 10_000, what: 'intake/home wake after live reload' });
    assert.equal(q.calls[1][0], 'chat-intake', `woken: ${JSON.stringify(q.calls.map(([c]) => c))}`);
    assert.ok(q.calls[1][1].startsWith(unreadLine(1, 'intake')), q.calls[1][1]);

    assert.ok(!(await inbox('chat-triage')).includes('BODY-intake-wake'), 'triage/home no longer fallback');
    assert.ok(!(await inbox('chat-ops')).includes('BODY-intake-wake'), 'ops/home still ignored');
    assert.equal(ctx.store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(m3.id).state, 'unread');
    assert.ok((await inbox('chat-intake')).includes('BODY-intake-wake'), 'intake/home reads it');

    // Wake-off hint after live reload goes to intake/home only
    await seedNow([{ n: 4, toBot: 'kw', wake: false, body: 'BODY-intake-quiet' }]);
    assert.equal(hint('chat-triage'), '');
    assert.equal(hint('chat-ops'), '');
    assert.deepEqual(JSON.parse(hint('chat-intake')), hintObject(unreadLine(1, 'intake')));
  } finally {
    intruder.release();
    client.end();
    await within(server.closed, 10_000, 'closed');
  }
});

// ============================================================ PR 58 review fixes

// Review point 1: wakeDue resolves fallback inside each chat's own lease
// transaction right before each queue, not once before looping over all chats.
test('PR58-R1 wakeDue mid-round fallback change during chat-alpha queue: wakes chat-alpha and chat-triage, never chat-ops', async (t) => {
  const s = scratch(t, 'issue57-r1-mid-');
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
  assert.deepEqual(readInbox(ctx.store, { chat: 'chat-ops', fallback: 'triage', now: NOW }), []);
  assert.deepEqual(readInbox(ctx.store, { chat: 'chat-triage', fallback: 'triage', now: NOW }).map((n) => n.body), ['for unknown kx']);
});

// Review point 1: within one chat's selection transaction, the fallback
// function is read ONCE and reused for both due (wake-on) and all unread counts.
test('PR58-R1 wakeDue resolves fallback once per chat transaction and reuses it for both unread counts', async (t) => {
  const s = scratch(t, 'issue57-r1-once-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  await setIdentity(ctx.store, 'chat-alpha', 'alpha');
  await setIdentity(ctx.store, 'chat-ops', 'ops');
  await ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'for alpha' },
    { n: 2, toBot: 'kx', wake: true, body: 'unknown wake-on' },
    { n: 3, toBot: 'ky', wake: false, body: 'unknown wake-off' },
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

// Review point 2: Codex hint hook reads config.json fallback UNDER the SQLite
// write lock, so a config rewrite while waiting on the lock is observed.
test('PR58-R2 Codex hint hook reads fallback under the SQLite write lock: config change while waiting gives chat-ops no hint and chat-triage the hint', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue57-r2-codex-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  writeConfig(home, { fallback: 'ops' });
  await setIdentity(ctx.store, 'chat-ops', 'ops');
  await setIdentity(ctx.store, 'chat-triage', 'triage');
  await ctx.seed([{ n: 1, toBot: 'kx', wake: false, body: 'for unknown kx' }], { now: base + 1000 });
  const desktop = transcript(s.dir, 'Codex Desktop');

  const runHintChild = (session) => {
    const child = spawn(process.execPath, [path.join(scriptsDir, 'hint.js')], {
      env: envWithoutOrca({ HOME: home, USERPROFILE: home }),
      stdio: ['pipe', 'pipe', 'pipe'],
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
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    child.stdin.end(JSON.stringify(hookInput({ session, transcriptPath: desktop })));
    return { child, done };
  };

  const locker = new DatabaseSync(ctx.file);
  let locked = false;
  t.after(() => {
    if (locked) {
      try { locker.exec('ROLLBACK'); } catch {}
    }
    locker.close();
  });

  locker.exec('BEGIN IMMEDIATE');
  locked = true;
  const opsProc = runHintChild('chat-ops');
  await sleep(400);
  assert.equal(opsProc.child.exitCode, null, 'set-up: chat-ops hook is waiting on the SQLite write lock');

  writeConfig(home, { fallback: 'triage' });
  locker.exec('COMMIT');
  locked = false;

  const opsOut = await within(opsProc.done, 10_000, 'chat-ops hint hook');
  assert.equal(opsOut.code, 0, `stderr: ${opsOut.stderr}`);
  assert.equal(opsOut.stdout, '', `chat-ops must get no hint after fallback moved to triage: ${opsOut.stdout}`);

  const triageOut = await within(runHintChild('chat-triage').done, 10_000, 'chat-triage hint hook');
  assert.equal(triageOut.code, 0, `stderr: ${triageOut.stderr}`);
  assert.deepEqual(JSON.parse(triageOut.stdout), hintObject(unreadLine(1, 'triage')));
});
