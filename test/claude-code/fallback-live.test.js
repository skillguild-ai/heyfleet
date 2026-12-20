// Tests for issue 57 (task 29.1 & 29.2) in the Claude Code plugin:
// - 29.1: whoami with `name` through chatHook + tool server; disagreeing `name`
//   and `bot` refused.
// - 29.2: promptHook, waiter, and tool server read the fallback from core's
//   readFallback: default 'main', legacy config.json with only botFather
//   ('bot-father'), fallback ('triage') winning over old botFather ('ops'),
//   and live reload when config.json changes while the server and waiters run.
//
// Written from issue-57.md, interface.md and openspec/changes/add-agent-messaging/.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  plugin, makeHome, holdStore, startServer, envOf, childEnv, ON_ENV, storeFile,
  promptInput, stopInput, promptHint, hintText,
  textAs, identityOf, whoamiAs, PREFIX, runBin,
  settlesWithin, within, sleep,
} from './helpers.js';

const P1 = 75001;
const W1 = 76001;
const W2 = 76002;
const W3 = 76003;
const FAST = { pollMs: 20 };
const T = { timeout: 25_000 };

async function world(t, opts = {}) {
  const ctx = makeHome(t, { prefix: 'issue57-cc-', ...opts });
  const db = holdStore(ctx);
  const srv = await startServer(ctx, { parentPid: P1, serverPid: 75101 });
  const env = envOf(ctx.home, ON_ENV);
  const P = await plugin();
  const stop = new AbortController();
  t.after(() => stop.abort());
  const prompt = (session) => P.promptHook({ env, home: ctx.home, input: promptInput(session), parentPid: P1, isAlive: () => true });
  const waiter = (session, selfPid, extra = {}) =>
    P.waiter({ env, home: ctx.home, input: stopInput(session), parentPid: P1, selfPid, isAlive: () => true, signal: stop.signal, ...FAST, ...extra });
  return { ctx, db, srv, env, prompt, waiter };
}

function writeConfig(ctx, patch) {
  const file = path.join(ctx.dir, 'config.json');
  const config = { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...patch };
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete config[k];
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
}

// ============================================================ 29.1

test('29.1 Claude Code: whoami with name "kb" through chatHook sets kb/home; disagreeing name and bot is refused', T, async (t) => {
  const { ctx, srv } = await world(t);
  const set = await textAs(ctx, srv, 'chat-1', 'whoami', { name: 'kb' });
  assert.ok(set.includes(`${PREFIX}/kb/home`), set);
  assert.deepEqual(await identityOf(ctx, 'chat-1'), { bot: 'kb', name: 'home' });

  const refused = await textAs(ctx, srv, 'chat-2', 'whoami', { name: 'ops', bot: 'qa' });
  assert.equal(await identityOf(ctx, 'chat-2'), null);
  assert.ok(!refused.includes(`${PREFIX}/ops/home`) && !refused.includes(`${PREFIX}/qa/home`), refused);
});

// ============================================================ 29.2

test('29.2 Claude Code: unknown name routes to main/home by default (not bot-father/home)', T, async (t) => {
  const { ctx, srv, db, prompt, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-main', 'main');
  await whoamiAs(ctx, srv, 'chat-bf', 'bot-father');

  const body = 'BODY-default-main';
  await db.put({ bot: 'kx', wake: true, body });

  const wMain = waiter('chat-main', W1);
  const wBf = waiter('chat-bf', W2);
  assert.deepEqual(await within(wMain, 5000, 'main/home waiter'), { code: 2, stderr: `${hintText('main', 1)}\n` });
  assert.equal((await settlesWithin(wBf, 250)).settled, false, 'bot-father/home waiter does not wake');
  assert.equal(await prompt('chat-bf'), '', 'bot-father/home gets no hint');

  assert.ok(!(await textAs(ctx, srv, 'chat-bf', 'inbox', {})).includes(body), 'bot-father/home reads nothing');
  assert.ok((await textAs(ctx, srv, 'chat-main', 'inbox', {})).includes(body), 'main/home reads it');
});

test('29.2 Claude Code: old config with only botFather "bot-father" routes unknown name to bot-father/home', T, async (t) => {
  const { ctx, srv, db, prompt, waiter } = await world(t, { config: { botFather: 'bot-father' } });
  await whoamiAs(ctx, srv, 'chat-main', 'main');
  await whoamiAs(ctx, srv, 'chat-bf', 'bot-father');

  const body = 'BODY-old-bot-father';
  await db.put({ bot: 'kx', wake: true, body });

  const wBf = waiter('chat-bf', W1);
  const wMain = waiter('chat-main', W2);
  assert.deepEqual(await within(wBf, 5000, 'bot-father/home waiter'), { code: 2, stderr: `${hintText('bot-father', 1)}\n` });
  assert.equal((await settlesWithin(wMain, 250)).settled, false, 'main/home waiter does not wake');
  assert.equal(await prompt('chat-main'), '', 'main/home gets no hint');

  assert.ok(!(await textAs(ctx, srv, 'chat-main', 'inbox', {})).includes(body));
  assert.ok((await textAs(ctx, srv, 'chat-bf', 'inbox', {})).includes(body));
});

test('29.2 Claude Code: fallback "triage" wins over old botFather "ops" in promptHook, waiter, and inbox — and follows live change to "intake" while running', T, async (t) => {
  const { ctx, srv, db, prompt, waiter } = await world(t, { config: { fallback: 'triage', botFather: 'ops' } });
  await whoamiAs(ctx, srv, 'chat-triage', 'triage');
  await whoamiAs(ctx, srv, 'chat-ops', 'ops');
  await whoamiAs(ctx, srv, 'chat-intake', 'intake');

  // Phase 1: fallback is 'triage', old botFather is 'ops'
  const wTriage = waiter('chat-triage', W1);
  const wOps = waiter('chat-ops', W2);
  const wIntake = waiter('chat-intake', W3);
  assert.equal((await settlesWithin(Promise.race([wTriage, wOps, wIntake]), 200)).settled, false, 'all three waiters armed');

  const body1 = 'BODY-phase-1-triage';
  const id1 = await db.put({ bot: 'kx', wake: true, body: body1 });
  assert.deepEqual(await within(wTriage, 5000, 'triage/home waiter'), { code: 2, stderr: `${hintText('triage', 1)}\n` });
  assert.equal((await settlesWithin(wOps, 250)).settled, false, 'ops/home waiter stays waiting');
  assert.equal((await settlesWithin(wIntake, 200)).settled, false, 'intake/home waiter stays waiting');
  assert.equal(await prompt('chat-ops'), '', 'ops/home gets no hint');
  assert.equal(await prompt('chat-intake'), '', 'intake/home gets no hint');
  assert.ok(!(await textAs(ctx, srv, 'chat-ops', 'inbox', {})).includes(body1), 'ops/home reads nothing');
  assert.equal(db.stateOf(id1), 'unread');
  assert.ok((await textAs(ctx, srv, 'chat-triage', 'inbox', {})).includes(body1), 'triage/home reads it');
  assert.equal(db.stateOf(id1), 'read');

  // Phase 1 wake-off hint also goes only to triage/home
  const id1Off = await db.put({ bot: 'kx', wake: false, body: 'BODY-phase-1-quiet' });
  assert.equal(await prompt('chat-ops'), '', 'ops/home gets no quiet hint');
  assert.equal(await prompt('chat-triage'), promptHint('triage', 1), 'triage/home gets quiet hint');
  assert.ok((await textAs(ctx, srv, 'chat-triage', 'inbox', {})).includes('BODY-phase-1-quiet'));
  assert.equal(db.stateOf(id1Off), 'read');

  // Phase 2: live change of config.json fallback from 'triage' to 'intake' while botFather 'ops' stays
  writeConfig(ctx, { fallback: 'intake', botFather: 'ops' });
  const wTriage2 = waiter('chat-triage', W1);
  assert.equal((await settlesWithin(wTriage2, 200)).settled, false, 'triage/home waiter re-armed');

  const body2 = 'BODY-phase-2-intake';
  const id2 = await db.put({ bot: 'ky', wake: true, body: body2 });
  assert.deepEqual(await within(wIntake, 5000, 'intake/home waiter'), { code: 2, stderr: `${hintText('intake', 1)}\n` });
  assert.equal((await settlesWithin(wTriage2, 250)).settled, false, 'triage/home waiter does not wake');
  assert.equal((await settlesWithin(wOps, 200)).settled, false, 'ops/home waiter does not wake');
  assert.equal(await prompt('chat-triage'), '', 'triage/home gets no hint');
  assert.equal(await prompt('chat-ops'), '', 'ops/home gets no hint');
  assert.ok(!(await textAs(ctx, srv, 'chat-triage', 'inbox', {})).includes(body2));
  assert.ok(!(await textAs(ctx, srv, 'chat-ops', 'inbox', {})).includes(body2));
  assert.equal(db.stateOf(id2), 'unread');
  assert.ok((await textAs(ctx, srv, 'chat-intake', 'inbox', {})).includes(body2), 'intake/home reads it');
  assert.equal(db.stateOf(id2), 'read');

  // Phase 2 wake-off hint goes only to intake/home
  await db.put({ bot: 'kz', wake: false, body: 'BODY-phase-2-quiet' });
  assert.equal(await prompt('chat-triage'), '');
  assert.equal(await prompt('chat-ops'), '');
  assert.equal(await prompt('chat-intake'), promptHint('intake', 1));
});

// ============================================================ PR 58 review fix 2

// Review point 2: Claude Code promptHook reads config.json fallback UNDER the
// SQLite write lock, so a config rewrite while waiting on the lock is observed.
test('PR58-R2 Claude Code prompt hook reads fallback under the SQLite write lock: config change while waiting gives chat-ops no hint and chat-triage the hint', { timeout: 30_000 }, async (t) => {
  const { ctx, srv, db } = await world(t, { config: { fallback: 'ops' } });
  await whoamiAs(ctx, srv, 'chat-ops', 'ops');
  await whoamiAs(ctx, srv, 'chat-triage', 'triage');
  await db.put({ bot: 'kx', wake: false, body: 'BODY-lock-race' });

  const env = childEnv(ctx.home, ON_ENV);
  const locker = new DatabaseSync(storeFile(ctx.home));
  let locked = false;
  t.after(() => {
    if (locked) {
      try { locker.exec('ROLLBACK'); } catch {}
    }
    locker.close();
  });

  locker.exec('BEGIN IMMEDIATE');
  locked = true;
  const opsProc = runBin(t, 'prompt', { env, input: promptInput('chat-ops') });
  await sleep(400);
  assert.equal(opsProc.proc.exitCode, null, 'set-up: chat-ops prompt hook is waiting on the SQLite write lock');

  writeConfig(ctx, { fallback: 'triage' });
  locker.exec('COMMIT');
  locked = false;

  const opsOut = await within(opsProc.done, 10_000, 'chat-ops prompt hook');
  assert.equal(opsOut.code, 0, `stderr: ${opsOut.stderr}`);
  assert.equal(opsOut.stdout, '', `chat-ops must get no hint after fallback moved to triage: ${opsOut.stdout}`);

  const triageOut = await within(runBin(t, 'prompt', { env, input: promptInput('chat-triage') }).done, 10_000, 'chat-triage prompt hook');
  assert.equal(triageOut.code, 0, `stderr: ${triageOut.stderr}`);
  assert.equal(triageOut.stdout.trim(), promptHint('triage', 1));
});
