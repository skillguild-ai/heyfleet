// Tests of a chat's name and of the fallback in the Claude Code plugin:
// - whoami with `name` through chatHook + tool server; disagreeing `name`
//   and `bot` refused.
// - promptHook, waiter, and tool server read the fallback from core's
//   readFallback: default 'main', the name config.json gives instead of
//   'main', and live reload when config.json changes while the server and
//   waiters run.
//
// Written from openspec/specs/ and docs/design.md.
// No real-time waits decide any result (2026-12-31): fixtures, notices, and
// mock timers are anchored to BASE_TIME; waiters are checked via observable
// waiter records and mock-clock advances; write-lock contention is verified
// deterministically against a real second DatabaseSync connection.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readClaudeWaiter } from '../../core/chats.js';
import {
  plugin, makeHome, holdStore, startServer, envOf, childEnv, ON_ENV, storeFile,
  promptInput, stopInput, promptHint, hintText,
  textAs, identityOf, whoamiAs, PREFIX, runBin, within,
  turnsUntil, advance, follow, DAY, MINUTE,
} from './helpers.js';

const P1 = 75001;
const W1 = 76001;
const W2 = 76002;
const W3 = 76003;
const FAST = { pollMs: 20 };
const BASE_TIME = Date.UTC(2026, 11, 30);
const BUSY_TIMEOUT = 5000; // store default PRAGMA busy_timeout (docs/design.md)
const T = { timeout: 25_000 };

// Spawns a scripts/ entry point and registers its kill+reap on the scratch
// folder's LIFO cleanup so children are gone before fs.rmSync runs (2026-12-31).
function startBin(t, s, name, opts) {
  const child = runBin(t, name, opts);
  s.onCleanup(async () => {
    if (child.proc.exitCode === null && child.proc.signalCode === null) child.proc.kill('SIGKILL');
    await child.exited;
  });
  return child;
}

async function world(t, { mockTimers = true, ...opts } = {}) {
  if (mockTimers) t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: BASE_TIME });
  const base = mockTimers ? BASE_TIME : Date.now();
  const ctx = makeHome(t, { prefix: 'issue57-cc-', base, ...opts });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  ctx.s.onCleanup(() => srv.end());
  const env = envOf(ctx.home, ON_ENV);
  const P = await plugin();
  const stop = new AbortController();
  const waiters = [];
  ctx.s.onCleanup(async () => {
    stop.abort();
    await Promise.allSettled(waiters);
  });
  const prompt = (session) => P.promptHook({ env, home: ctx.home, input: promptInput(session), parentPid: P1, isAlive: () => true });
  const waiter = (session, selfPid, extra = {}) => {
    const running = P.waiter({ env, home: ctx.home, input: stopInput(session), parentPid: P1, selfPid, isAlive: () => true, signal: stop.signal, ...FAST, ...extra });
    waiters.push(running);
    return running;
  };
  const put = (fields = {}) => {
    const at = Date.now();
    return db.put({ created: at - MINUTE, expires: at + DAY, now: at, ...fields });
  };
  return { ctx, db, srv, env, prompt, waiter, put };
}

function writeConfig(ctx, patch) {
  const file = path.join(ctx.dir, 'config.json');
  const config = { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...patch };
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete config[k];
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
}

// ============================================================ whoami with a name

test('Claude Code: whoami with name "kq" through chatHook sets kq/home; disagreeing name and bot is refused', T, async (t) => {
  const { ctx, srv } = await world(t);
  const set = await textAs(ctx, srv, 'chat-1', 'whoami', { name: 'kq' });
  assert.ok(set.includes(`${PREFIX}/kq/home`), set);
  assert.deepEqual(await identityOf(ctx, 'chat-1'), { bot: 'kq', name: 'home' });

  const refused = await textAs(ctx, srv, 'chat-2', 'whoami', { name: 'ops', bot: 'qa' });
  assert.equal(await identityOf(ctx, 'chat-2'), null);
  assert.ok(!refused.includes(`${PREFIX}/ops/home`) && !refused.includes(`${PREFIX}/qa/home`), refused);
});

// ============================================================ the fallback

test('Claude Code: unknown name routes to main/home by default (not helper/home)', T, async (t) => {
  const { ctx, srv, db, prompt, waiter, put } = await world(t);
  await whoamiAs(ctx, srv, 'chat-main', 'main');
  await whoamiAs(ctx, srv, 'chat-helper', 'helper');

  const body = 'BODY-default-main';
  await put({ bot: 'kx', wake: true, body });

  const wMain = follow(waiter('chat-main', W1));
  const wHelper = follow(waiter('chat-helper', W2));
  assert.ok(await turnsUntil(() => wMain.settled), 'main/home waiter settled');
  assert.equal(wMain.error, undefined);
  assert.deepEqual(wMain.value, { code: 2, stderr: `${hintText('main', 1)}\n` });
  assert.ok(await turnsUntil(() => readClaudeWaiter(db.store, 'chat-helper')?.pid === W2), 'helper/home waiter armed');
  await advance(t, 260, FAST.pollMs);
  assert.equal(wHelper.settled, false, 'helper/home waiter does not wake');
  assert.equal(await prompt('chat-helper'), '', 'helper/home gets no hint');

  assert.ok(!(await textAs(ctx, srv, 'chat-helper', 'inbox', {})).includes(body), 'helper/home reads nothing');
  assert.ok((await textAs(ctx, srv, 'chat-main', 'inbox', {})).includes(body), 'main/home reads it');
});

test('Claude Code: config.json fallback "helper" routes unknown name to helper/home (not main/home)', T, async (t) => {
  const { ctx, srv, db, prompt, waiter, put } = await world(t, { config: { fallback: 'helper' } });
  await whoamiAs(ctx, srv, 'chat-main', 'main');
  await whoamiAs(ctx, srv, 'chat-helper', 'helper');

  const body = 'BODY-helper';
  await put({ bot: 'kx', wake: true, body });

  const wHelper = follow(waiter('chat-helper', W1));
  const wMain = follow(waiter('chat-main', W2));
  assert.ok(await turnsUntil(() => wHelper.settled), 'helper/home waiter settled');
  assert.equal(wHelper.error, undefined);
  assert.deepEqual(wHelper.value, { code: 2, stderr: `${hintText('helper', 1)}\n` });
  assert.ok(await turnsUntil(() => readClaudeWaiter(db.store, 'chat-main')?.pid === W2), 'main/home waiter armed');
  await advance(t, 260, FAST.pollMs);
  assert.equal(wMain.settled, false, 'main/home waiter does not wake');
  assert.equal(await prompt('chat-main'), '', 'main/home gets no hint');

  assert.ok(!(await textAs(ctx, srv, 'chat-main', 'inbox', {})).includes(body));
  assert.ok((await textAs(ctx, srv, 'chat-helper', 'inbox', {})).includes(body));
});

test('Claude Code: fallback "triage" gets unknown names in promptHook, waiter, and inbox, not "ops" — and follows live change to "intake" while running', T, async (t) => {
  const { ctx, srv, db, prompt, waiter, put } = await world(t, { config: { fallback: 'triage' } });
  await whoamiAs(ctx, srv, 'chat-triage', 'triage');
  await whoamiAs(ctx, srv, 'chat-ops', 'ops');
  await whoamiAs(ctx, srv, 'chat-intake', 'intake');

  // Phase 1: fallback is 'triage'; 'ops' and 'intake' hold chats too
  const wTriage = follow(waiter('chat-triage', W1));
  const wOps = follow(waiter('chat-ops', W2));
  const wIntake = follow(waiter('chat-intake', W3));
  assert.ok(
    await turnsUntil(
      () =>
        readClaudeWaiter(db.store, 'chat-triage')?.pid === W1 &&
        readClaudeWaiter(db.store, 'chat-ops')?.pid === W2 &&
        readClaudeWaiter(db.store, 'chat-intake')?.pid === W3,
    ),
    'all three waiters armed',
  );
  await advance(t, 200, FAST.pollMs);
  assert.equal(wTriage.settled, false, 'triage/home waiter waiting');
  assert.equal(wOps.settled, false, 'ops/home waiter waiting');
  assert.equal(wIntake.settled, false, 'intake/home waiter waiting');

  const body1 = 'BODY-phase-1-triage';
  const id1 = await put({ bot: 'kx', wake: true, body: body1 });
  await advance(t, FAST.pollMs, FAST.pollMs);
  assert.equal(wTriage.settled, true, 'triage/home waiter woke');
  assert.equal(wTriage.error, undefined);
  assert.deepEqual(wTriage.value, { code: 2, stderr: `${hintText('triage', 1)}\n` });
  await advance(t, 260, FAST.pollMs);
  assert.equal(wOps.settled, false, 'ops/home waiter stays waiting');
  await advance(t, 200, FAST.pollMs);
  assert.equal(wOps.settled, false, 'ops/home waiter stays waiting');
  assert.equal(wIntake.settled, false, 'intake/home waiter stays waiting');
  assert.equal(await prompt('chat-ops'), '', 'ops/home gets no hint');
  assert.equal(await prompt('chat-intake'), '', 'intake/home gets no hint');
  assert.ok(!(await textAs(ctx, srv, 'chat-ops', 'inbox', {})).includes(body1), 'ops/home reads nothing');
  assert.equal(db.stateOf(id1), 'unread');
  assert.ok((await textAs(ctx, srv, 'chat-triage', 'inbox', {})).includes(body1), 'triage/home reads it');
  assert.equal(db.stateOf(id1), 'read');

  // The hint at a prompt also goes only to triage/home (its waiter has ended)
  const id1b = await put({ bot: 'kx', wake: false, body: 'BODY-phase-1-prompt' });
  assert.equal(await prompt('chat-ops'), '', 'ops/home gets no hint at its prompt');
  assert.equal(await prompt('chat-triage'), promptHint('triage', 1), 'triage/home gets the hint at its prompt');
  assert.ok((await textAs(ctx, srv, 'chat-triage', 'inbox', {})).includes('BODY-phase-1-prompt'));
  assert.equal(db.stateOf(id1b), 'read');

  // Phase 2: live change of config.json fallback from 'triage' to 'intake'
  writeConfig(ctx, { fallback: 'intake' });
  const wTriage2 = follow(waiter('chat-triage', W1));
  assert.ok(await turnsUntil(() => readClaudeWaiter(db.store, 'chat-triage')?.pid === W1), 'triage/home waiter re-armed');
  await advance(t, 200, FAST.pollMs);
  assert.equal(wTriage2.settled, false, 'triage/home waiter re-armed and waiting');

  const body2 = 'BODY-phase-2-intake';
  const id2 = await put({ bot: 'ky', wake: true, body: body2 });
  await advance(t, FAST.pollMs, FAST.pollMs);
  assert.equal(wIntake.settled, true, 'intake/home waiter woke');
  assert.equal(wIntake.error, undefined);
  assert.deepEqual(wIntake.value, { code: 2, stderr: `${hintText('intake', 1)}\n` });
  await advance(t, 260, FAST.pollMs);
  assert.equal(wTriage2.settled, false, 'triage/home waiter does not wake');
  await advance(t, 200, FAST.pollMs);
  assert.equal(wTriage2.settled, false, 'triage/home waiter does not wake');
  assert.equal(wOps.settled, false, 'ops/home waiter does not wake');
  assert.equal(await prompt('chat-triage'), '', 'triage/home gets no hint');
  assert.equal(await prompt('chat-ops'), '', 'ops/home gets no hint');
  assert.ok(!(await textAs(ctx, srv, 'chat-triage', 'inbox', {})).includes(body2));
  assert.ok(!(await textAs(ctx, srv, 'chat-ops', 'inbox', {})).includes(body2));
  assert.equal(db.stateOf(id2), 'unread');
  assert.ok((await textAs(ctx, srv, 'chat-intake', 'inbox', {})).includes(body2), 'intake/home reads it');
  assert.equal(db.stateOf(id2), 'read');

  // Phase 2: the hint at a prompt goes only to intake/home
  await put({ bot: 'kz', wake: false, body: 'BODY-phase-2-prompt' });
  assert.equal(await prompt('chat-triage'), '');
  assert.equal(await prompt('chat-ops'), '');
  assert.equal(await prompt('chat-intake'), promptHint('intake', 1));
});

// ============================================================ the fallback under the write lock

// Claude Code promptHook reads config.json fallback UNDER the SQLite write
// lock (BEGIN IMMEDIATE), so a config rewrite while another connection holds
// the write lock is observed once promptHook acquires it; also verifies the
// scripts/prompt.js subprocess seam with input.cwd ('/') distinct from HOME
// (2026-12-31).
test('Claude Code prompt hook reads fallback under the SQLite write lock: config change while waiting gives chat-ops no hint and chat-triage the hint', T, async (t) => {
  const { ctx, srv, db, prompt, put } = await world(t, { config: { fallback: 'ops' }, mockTimers: false });
  await whoamiAs(ctx, srv, 'chat-ops', 'ops');
  await whoamiAs(ctx, srv, 'chat-triage', 'triage');
  await put({ bot: 'kx', wake: false, body: 'BODY-lock-race' });

  const locker = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  let locked = false;
  ctx.s.onCleanup(() => {
    if (locked) {
      try { locker.exec('ROLLBACK'); } catch {}
      locked = false;
    }
    if (locker.isOpen) locker.close();
  });

  const ignored = new Set([db.store.db, locker]);
  const opens = [];
  const transactions = [];
  const busy = [];
  let contended = false;
  const { exec } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (ignored.has(this)) return exec.call(this, sql);
    const isOpen = typeof sql === 'string' && sql.startsWith('BEGIN IMMEDIATE;');
    const isTx = sql === 'BEGIN IMMEDIATE';
    if (isOpen) {
      opens.push(this.prepare('PRAGMA busy_timeout').get().timeout);
      return exec.call(this, sql);
    }
    if (!isTx) return exec.call(this, sql);

    const observed = this.prepare('PRAGMA busy_timeout').get().timeout;
    transactions.push(observed);
    if (contended) return exec.call(this, sql);
    contended = true;

    // Hold the real SQLite write lock on `locker`, prove real SQLITE_BUSY
    // contention with timeout=0 (zero real-time wait), rewrite config.json
    // while `locker` still holds the lock, then commit `locker` so promptHook
    // acquires BEGIN IMMEDIATE and proceeds.
    exec.call(locker, 'BEGIN IMMEDIATE');
    locked = true;
    let savedTimeout = false;
    try {
      if (observed > 0) {
        exec.call(this, 'PRAGMA busy_timeout = 0');
        savedTimeout = true;
      }
      try {
        exec.call(this, sql);
      } catch (error) {
        if ((error?.errcode & 0xff) === 5) busy.push(observed);
        else throw error;
      }
      writeConfig(ctx, { fallback: 'triage' });
      exec.call(locker, 'COMMIT');
      locked = false;
    } finally {
      if (savedTimeout) exec.call(this, `PRAGMA busy_timeout = ${observed}`);
      if (locked) {
        try { exec.call(locker, 'ROLLBACK'); } catch {}
        locked = false;
      }
    }
    return exec.call(this, sql);
  });

  const opsOut = await prompt('chat-ops');
  assert.equal(opsOut, '', `chat-ops must get no hint after fallback moved to triage: ${opsOut}`);
  assert.ok(opens.length >= 1, 'observed at least one store open');
  assert.ok(
    opens.every((ms) => ms === BUSY_TIMEOUT),
    `every store open used PRAGMA busy_timeout = ${BUSY_TIMEOUT} (got ${JSON.stringify(opens)})`,
  );
  assert.equal(transactions.length, 1, 'promptHook entered a BEGIN IMMEDIATE transaction');
  assert.deepEqual(transactions, [BUSY_TIMEOUT], `transaction used PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
  assert.deepEqual(busy, [BUSY_TIMEOUT], 'observed real SQLITE_BUSY contention while locker held BEGIN IMMEDIATE');

  const triageOut = await prompt('chat-triage');
  assert.equal(triageOut, promptHint('triage', 1));
  assert.equal(transactions.length, 2, 'chat-triage also entered a BEGIN IMMEDIATE transaction');
  assert.ok(
    transactions.every((ms) => ms === BUSY_TIMEOUT),
    `every BEGIN IMMEDIATE transaction used PRAGMA busy_timeout = ${BUSY_TIMEOUT} (got ${JSON.stringify(transactions)})`,
  );

  // Also verify the real scripts/prompt.js subprocess seam with input.cwd ('/')
  // distinct from scratch HOME while config.json holds { fallback: 'triage' }.
  assert.ok((await textAs(ctx, srv, 'chat-triage', 'inbox', {})).includes('BODY-lock-race'));
  await put({ bot: 'ky', wake: false, body: 'BODY-lock-script' });
  const env = childEnv(ctx.home, ON_ENV);
  const opsProcOut = await within(
    startBin(t, ctx.s, 'prompt', { env, input: promptInput('chat-ops') }).done,
    10_000,
    'chat-ops scripts/prompt.js',
  );
  assert.equal(opsProcOut.code, 0, `stderr: ${opsProcOut.stderr}`);
  assert.equal(opsProcOut.stdout, '', `chat-ops scripts/prompt.js must get no hint: ${opsProcOut.stdout}`);

  const triageProcOut = await within(
    startBin(t, ctx.s, 'prompt', { env, input: promptInput('chat-triage') }).done,
    10_000,
    'chat-triage scripts/prompt.js',
  );
  assert.equal(triageProcOut.code, 0, `stderr: ${triageProcOut.stderr}`);
  assert.equal(triageProcOut.stdout.trim(), promptHint('triage', 1));
});
