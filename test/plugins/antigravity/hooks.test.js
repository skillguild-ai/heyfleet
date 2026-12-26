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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { markRead } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { removeFriend } from '../../../core/friends.js';
import { scratch, sleep } from '../../core/helpers/procs.js';
import { C, T0, MINUTE, HOUR } from '../../core/helpers/messages.js';
import {
  pluginDir, hooksDir, APP_TRANSCRIPT, CLI_TRANSCRIPT, IDE_TRANSCRIPT,
  loadSessionStart, loadPreInvocation,
  antigravityStore, antigravityStoreFile, writeConfig, setIdentity,
  sessionInput, preInvocationInput, hintEnvelope, unreadLine,
  listTree, envWithoutOrca, within, hookCommands,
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

function hookWorld(t, opts) {
  const s = scratch(t, 'issue31-hooks-');
  const home = path.join(s.dir, 'home');
  const ctx = antigravityStore(s, home, opts);
  const take = (chat, name, chatName = 'home') => setIdentity(ctx.store, chat, name, chatName);
  return { s, home, ctx, take };
}

function runPluginHook(hookKey, eventName, { home, stdin, env = {} }) {
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
  const cmds = hookCommands(hooks[hookKey]?.[eventName]);
  assert.equal(cmds.length, 1, `one ${hookKey}.${eventName} command`);
  const res = spawnSync('/bin/sh', ['-c', cmds[0].command], {
    cwd: pluginDir,
    env: envWithoutOrca({
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      ...env,
    }),
    input: stdin,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(res.error, undefined, `spawn: ${res.error?.message}`);
  return res;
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

test('real SessionStart hook command prints {}, exits 0, writes no antigravity-chat:* row; safe on bad stdin/off/no store', posixOnly, (t) => {
  const w = hookWorld(t);
  const stateBefore = allStateRows(w.ctx.store);
  const ok = runPluginHook('heyfleet-session', 'SessionStart', {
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
    const r = runPluginHook('heyfleet-session', 'SessionStart', { home: w.home, stdin: bad });
    assert.equal(r.status, 0, `bad stdin ${JSON.stringify(bad)}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), {});
  }

  const orca = runPluginHook('heyfleet-session', 'SessionStart', {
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
  const noStore = runPluginHook('heyfleet-session', 'SessionStart', {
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
  const base = Date.now() - MINUTE;
  const ctx = antigravityStore(s, home, { base });
  writeConfig(home, { fallback: 'ops' });
  setIdentity(ctx.store, 'conv-ops', 'ops');
  setIdentity(ctx.store, 'conv-triage', 'triage');
  await ctx.seed([{ n: 1, toBot: 'kx', wake: false }], { now: base + 1000 });

  const runChild = (conversationId) => {
    const child = spawn(process.execPath, [path.join(hooksDir, 'pre-invocation.js')], {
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
    child.stdin.end(JSON.stringify(preInvocationInput({ conversationId, invocationNum: 0 })));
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
  const opsProc = runChild('conv-ops');
  await sleep(400);
  assert.equal(opsProc.child.exitCode, null, 'set-up: pre-invocation hook is waiting on SQLite write lock');

  writeConfig(home, { fallback: 'triage' });
  locker.exec('COMMIT');
  locked = false;

  const opsOut = await within(opsProc.done, 10_000, 'conv-ops pre-invocation');
  assert.equal(opsOut.code, 0, opsOut.stderr);
  assert.deepEqual(JSON.parse(opsOut.stdout), {}, 'conv-ops gets {} after fallback moved to triage');

  const triageOut = await within(runChild('conv-triage').done, 10_000, 'conv-triage pre-invocation');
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
  const base = Date.now() - MINUTE;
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
    const r = runPluginHook('heyfleet-hint', 'PreInvocation', { home, stdin, env });
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), {}, `${label}: prints {}`);
  }

  // Turn 1 (invocationNum 0): exact hint, no notice body, and no antigravity-chat:* row in state.
  assert.deepEqual(antigravityChatRows(ctx.store), [], 'CLI invocationNum 1 wrote no antigravity-chat:* row');
  const t1 = runPluginHook('heyfleet-hint', 'PreInvocation', {
    home,
    stdin: JSON.stringify(preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 })),
  });
  assert.equal(t1.status, 0, t1.stderr);
  assert.deepEqual(JSON.parse(t1.stdout), hintEnvelope(unreadLine(1, 'kq')));
  assert.ok(!t1.stdout.includes('PRIVATE-BODY'));
  assert.deepEqual(antigravityChatRows(ctx.store), [], 'CLI invocationNum 0 turn 1 writes no antigravity-chat:* row');

  // Turn 2 (invocationNum 0) without calling inbox: {}.
  const t2 = runPluginHook('heyfleet-hint', 'PreInvocation', {
    home,
    stdin: JSON.stringify(preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 })),
  });
  assert.equal(t2.status, 0, t2.stderr);
  assert.deepEqual(JSON.parse(t2.stdout), {});
  assert.deepEqual(antigravityChatRows(ctx.store), [], 'CLI invocationNum 0 turn 2 writes no antigravity-chat:* row');

  // Missing store: exits 0, prints {}, creates nothing.
  const bareHome = path.join(s.dir, 'bare-home');
  fs.mkdirSync(bareHome);
  const noStore = runPluginHook('heyfleet-hint', 'PreInvocation', {
    home: bareHome,
    stdin: JSON.stringify(preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 })),
  });
  assert.equal(noStore.status, 0, noStore.stderr);
  assert.deepEqual(JSON.parse(noStore.stdout), {});
  assert.deepEqual(listTree(bareHome), []);
});
