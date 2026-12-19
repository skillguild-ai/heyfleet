// Tests for issue 15.1, round 2 (review of PR 40 at a55f94c): which bot a
// chat's hooks speak for.
// Interface: work/issue-15-claude/interface.md, "Round 2 ... R2.1 Binding
//   (REPLACED again, 2026-12-19: one rule for Claude and Codex)" and "R2.2
//   The binding is read inside the claim transaction".
// Review: work/review-pr-40/review.md, "Bind the bot to the chat" and
//   "Recheck the bot inside the claim transaction".
// Spec: specs/message-delivery/spec.md "Claude Code, no waiter, wake on" (the
//   hint comes at the first prompt at which the notice is stored and eligible).
//
// A chat is its session (input.session_id). bindHook, the PostToolUse hook,
// records session -> bot after a successful agent-msg tool call that names a
// bot. Nothing uses a parent pid for binding; the waiter still gets one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  plugin, makeHome, emptyHome, holdStore, startServer, envOf, ON_ENV, storeFile, snapshot,
  promptInput, stopInput, promptHint, promptLines, hintText, assertNoBody,
  postToolInput, okResponse, errorResponse, bindAs, bindingsLog, TOOL,
  settlesWithin, timed, within, sleep, childEnv, runBin, agentDir,
} from './helpers.js';
import path from 'node:path';

const P1 = 70001;
const P2 = 70002;
const S1 = 71001;
const S2 = 71002;
const W1 = 72001;
const W2 = 72002;
const FAST = { pollMs: 20 };
const T = { timeout: 20_000 };

function setup(t) {
  const ctx = makeHome(t, { prefix: 'issue15-bind-' });
  const db = holdStore(ctx);
  return { ctx, db, env: envOf(ctx.home, ON_ENV) };
}

async function atOnce(promise, what) {
  const { value, ms } = await timed(() => within(promise, 3000, what));
  assert.ok(ms < 500, `${what}: at once (${ms} ms)`);
  return value;
}

const logLines = (home) =>
  fs.existsSync(bindingsLog(home)) ? fs.readFileSync(bindingsLog(home), 'utf8').split('\n').filter((l) => l !== '') : [];

// ============================================================ bindHook

test('R2.1 bindHook: a successful whoami, inbox or send that names a bot binds the session to it, and prints nothing', T, async (t) => {
  const { bindHook, boundBot } = await plugin();
  const { ctx, env } = setup(t);
  const bound = (session) => boundBot({ env, home: ctx.home, input: promptInput(session) });
  assert.equal(await bound('s-1'), null, 'unbound before');

  assert.equal(await bindHook({ env, home: ctx.home, input: postToolInput('s-1', 'kb', { tool: 'whoami' }) }), '');
  assert.equal(await bound('s-1'), 'kb');
  assert.equal(await bindHook({ env, home: ctx.home, input: postToolInput('s-2', 'reviewer', { tool: 'inbox', response: okResponse('no unread notices for reviewer') }) }), '');
  assert.equal(await bound('s-2'), 'reviewer');
  assert.equal(await bindHook({ env, home: ctx.home, input: postToolInput('s-3', 'docs-bot', { tool: 'send', response: { content: [{ type: 'text', text: 'published; ...' }] } }) }), '');
  assert.equal(await bound('s-3'), 'docs-bot', 'a response object with content counts as success');
  assert.equal(await bound('s-1'), 'kb', 'each session has its own binding');
});

test('R2.1 bindHook: a failed call (isError: true) binds nothing and changes nothing', T, async (t) => {
  const { bindHook, boundBot } = await plugin();
  const { ctx, env } = setup(t);
  const bound = (session) => boundBot({ env, home: ctx.home, input: promptInput(session) });
  await bindHook({ env, home: ctx.home, input: postToolInput('s-1', 'kb', { tool: 'send', response: errorResponse() }) });
  assert.equal(await bound('s-1'), null, 'a failed call binds nothing');
  await bindAs(ctx, 's-1', 'kb');
  await bindHook({ env, home: ctx.home, input: postToolInput('s-1', 'reviewer', { tool: 'whoami', response: errorResponse('error') }) });
  assert.equal(await bound('s-1'), 'kb', 'a failed call does not replace a binding');
  assert.deepEqual(logLines(ctx.home), [], 'and logs nothing');
});

test('R2.1 bindHook: a bad bot name binds nothing and does not replace a binding', T, async (t) => {
  const { bindHook, boundBot } = await plugin();
  const { ctx, env } = setup(t);
  const bound = () => boundBot({ env, home: ctx.home, input: promptInput('s-1') });
  for (const bad of ['KB', 'kb_1', 'kb/x', 'a'.repeat(33), '', 'k b']) {
    await bindHook({ env, home: ctx.home, input: postToolInput('s-1', bad) });
    assert.equal(await bound(), null, `whoami ${JSON.stringify(bad)}`);
  }
  await bindHook({ env, home: ctx.home, input: { ...postToolInput('s-1', 'x'), tool_input: {} } });
  assert.equal(await bound(), null, 'a call that names no bot');
  await bindAs(ctx, 's-1', 'a'.repeat(32));
  assert.equal(await bound(), 'a'.repeat(32), '32 characters is a name');
  await bindHook({ env, home: ctx.home, input: postToolInput('s-1', 'Bad!') });
  assert.equal(await bound(), 'a'.repeat(32), 'a bad name does not replace it');
  assert.deepEqual(logLines(ctx.home), []);
});

test('R2.1 bindHook: only the agent-msg tools whoami, send and inbox bind', T, async (t) => {
  const { bindHook, boundBot } = await plugin();
  const { ctx, env } = setup(t);
  const base = postToolInput('s-1', 'kb');
  for (const tool_name of [TOOL('friends'), 'mcp__other-server__whoami', 'Bash', 'Read', 'mcp__plugin_agent-msg_agent-msg__whoami_x']) {
    await bindHook({ env, home: ctx.home, input: { ...base, tool_name } });
    assert.equal(await boundBot({ env, home: ctx.home, input: promptInput('s-1') }), null, tool_name);
  }
  // Another name of the same server still matches /^mcp__.*agent-msg.*__(whoami|send|inbox)$/.
  await bindHook({ env, home: ctx.home, input: { ...base, tool_name: 'mcp__agent-msg__whoami' } });
  assert.equal(await boundBot({ env, home: ctx.home, input: promptInput('s-1') }), 'kb', 'mcp__agent-msg__whoami');
});

test('R2.1 bindHook: does nothing with no session_id or on a home that is not set up', T, async (t) => {
  const { bindHook, boundBot } = await plugin();
  const { ctx, env } = setup(t);
  const { session_id, ...noSession } = postToolInput('s-1', 'kb');
  assert.equal(session_id, 's-1');
  assert.equal(await bindHook({ env, home: ctx.home, input: noSession }), '');
  assert.equal(await boundBot({ env, home: ctx.home, input: promptInput('s-1') }), null);
  assert.equal(await boundBot({ env, home: ctx.home, input: { hook_event_name: 'UserPromptSubmit', cwd: '/' } }), null, 'boundBot: no session_id');

  const bare = emptyHome(t, 'issue15-bind-');
  assert.equal(await bindHook({ env: envOf(bare.home, ON_ENV), home: bare.home, input: postToolInput('s-1', 'kb') }), '');
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created');
});

// Interface R2.1, "Replacement".
test('R2.1 replacement: after a successful whoami(reviewer), later notices are hinted for reviewer only, and bindings.log has one line kb -> reviewer', T, async (t) => {
  const { promptHook, boundBot } = await plugin();
  const { ctx, db, env } = setup(t);
  const session = 'S-17';
  await bindAs(ctx, session, 'kb');
  assert.deepEqual(logLines(ctx.home), [], 'the first binding is no replacement');
  await bindAs(ctx, session, 'kb');
  assert.deepEqual(logLines(ctx.home), [], 'naming the same bot again replaces nothing');

  const t0 = Date.now();
  await bindAs(ctx, session, 'reviewer');
  assert.equal(await boundBot({ env, home: ctx.home, input: promptInput(session) }), 'reviewer');
  const lines = logLines(ctx.home);
  assert.equal(lines.length, 1, 'one line');
  const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/.exec(lines[0]);
  assert.ok(iso, `an ISO time: ${lines[0]}`);
  assert.ok(Math.abs(Date.parse(iso[0]) - t0) < 60_000, 'the time of the replacement');
  const at = (x) => lines[0].indexOf(x);
  assert.ok(at(session) >= 0 && at('kb') >= 0 && at('reviewer') >= 0, `session, old and new bot: ${lines[0]}`);
  assert.ok(at('kb') < at('reviewer'), 'old bot before new bot');
  const rest = lines[0].replace(iso[0], '').replace(session, '').replace('reviewer', '').replace('kb', '');
  assert.match(rest, /^[\s,;|>:=\-]*$/, `nothing else on the line: ${JSON.stringify(rest)}`);

  await db.put({ bot: 'kb', wake: true });
  await db.put({ bot: 'reviewer', wake: false });
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput(session) }), promptHint('reviewer', 1));
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput(session) }), '', 'kb\'s notice is not hinted');
});

// ============================================================ bound and unbound chats

test('R2.1 a bound chat gets only its own bot: other bots\' notices are neither hinted nor claimed', T, async (t) => {
  const { promptHook } = await plugin();
  const { ctx, db, env } = setup(t);
  await bindAs(ctx, 'chat-1', 'kb');
  const kb = await db.put({ bot: 'kb' });
  await db.put({ bot: 'reviewer' });
  await db.put({ bot: 'docs-bot' });
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('chat-1') }), promptHint('kb', 1));
  assert.deepEqual(db.announced(), [{ message_id: kb, chat_id: 'chat-1' }]);
});

test('R2.1 an unbound chat gets one line per bot with news at a prompt, in bot-name order, each notice at most once', T, async (t) => {
  const { promptHook } = await plugin();
  const { ctx, db, env } = setup(t);
  const call = () => promptHook({ env, home: ctx.home, input: promptInput('chat-u') });
  await db.put({ bot: 'reviewer', wake: true });
  await db.put({ bot: 'kb', wake: false });
  await db.put({ bot: 'kb', wake: true });
  const first = await call();
  assert.equal(first, promptLines([['kb', 2], ['reviewer', 1]]));
  assert.equal(await call(), '', 'nothing new');
  await db.put({ bot: 'reviewer', wake: false });
  assert.equal(await call(), promptLines([['reviewer', 2]]), 'only the bot with news; N is all its current unread');
  assertNoBody(first, db.bodies());
});

test('R2.1 an unbound chat never gets a wake: its waiter resolves 0 at once and claims nothing', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, env } = setup(t);
  await db.put({ bot: 'kb', wake: true });
  const w = await atOnce(waiter({ env, home: ctx.home, input: stopInput('chat-u'), parentPid: P1, selfPid: W1, isAlive: () => true, ...FAST }), 'the waiter');
  assert.deepEqual(w, { code: 0, stderr: '' });
  assert.deepEqual(db.announced(), []);
});

test('R2.1 a later binding does not hint again what the chat was already told while unbound', T, async (t) => {
  const { promptHook } = await plugin();
  const { ctx, db, env } = setup(t);
  await db.put({ bot: 'kb' });
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('chat-u') }), promptLines([['kb', 1]]));
  await bindAs(ctx, 'chat-u', 'kb');
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('chat-u') }), '');
  await db.put({ bot: 'kb' });
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('chat-u') }), promptHint('kb', 2));
});

// ============================================================ regression tests (a) and (b)

// The review: after whoami(kb) and a restart under a new parent, the session
// got silent prompts and a quiet Stop until whoami was repeated.
test('R2.1 (a) restart: after a successful whoami(kb), a restarted tool server and no second naming call, the session\'s next prompt hints a wake-on notice and its waiter wakes for kb', T, async (t) => {
  const { promptHook, waiter } = await plugin();
  const { ctx, db, env } = setup(t);
  const srv1 = await startServer(ctx, { parentPid: P1, serverPid: S1 });
  await srv1.client.call('whoami', { bot: 'kb' });
  await bindAs(ctx, 'S', 'kb'); // the PostToolUse hook of that call
  await srv1.end();
  await startServer(ctx, { parentPid: P2, serverPid: S2 }); // restarted, no naming call
  await db.put({ wake: true });

  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('S'), parentPid: P2, isAlive: () => true }), promptHint('kb', 1), 'the next prompt');
  const running = waiter({ env, home: ctx.home, input: stopInput('S'), parentPid: P2, selfPid: W1, isAlive: () => true, ...FAST });
  assert.equal((await settlesWithin(running, 200)).settled, false, 'the waiter arms');
  await db.put({ wake: true });
  assert.deepEqual(await within(running, 5000, 'the waiter to wake'), { code: 2, stderr: `${hintText('kb', 2)}\n` });
});

// The review: a session that never named a bot got a hint and woke for kb.
test('R2.1 (b) another session that never named a bot, while S1 is bound to kb: its waiter never wakes, and its prompt gets the unbound line for kb once', T, async (t) => {
  const { promptHook, waiter } = await plugin();
  const { ctx, db, env } = setup(t);
  await bindAs(ctx, 'S1', 'kb');
  const id = await db.put({ wake: true });

  const w = await atOnce(waiter({ env, home: ctx.home, input: stopInput('S2'), parentPid: P1, selfPid: W2, isAlive: () => true, ...FAST }), 'S2\'s waiter');
  assert.deepEqual(w, { code: 0, stderr: '' }, 'S2: no wake');
  assert.deepEqual(db.announced(), [], 'S2\'s waiter claimed nothing');
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('S2'), parentPid: P1, isAlive: () => true }), promptLines([['kb', 1]]), 'S2: the unbound line');
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('S2'), parentPid: P1, isAlive: () => true }), '', 'one hint');

  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('S1'), parentPid: P1, isAlive: () => true }), promptHint('kb', 1), 'S1 has its own claim');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'S1' }, { message_id: id, chat_id: 'S2' }]);
});

// ============================================================ R2.2

// The review: the binding read before the write lock let a rebind slip in
// between lookup and claim. The waiter calls the injected isAlive inside its
// claim transaction: there, a write from another connection with a zero busy
// timeout must get SQLITE_BUSY.
test('R2.2 the waiter reads the binding and claims inside one write transaction (a write from another connection cannot land in between)', T, async (t) => {
  const { waiter } = await plugin();
  const { ctx, db, env } = setup(t);
  await bindAs(ctx, 'chat-1', 'kb');
  const probe = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  ctx.s.onCleanup(() => probe.close());
  const seen = [];
  const tryWrite = () => {
    try {
      probe.exec('BEGIN IMMEDIATE');
      probe.exec('ROLLBACK');
      return 'write-possible';
    } catch (error) {
      const code = error.errcode & 0xff;
      if (code === 5 || code === 6) return 'busy';
      throw error;
    }
  };
  const isAlive = () => {
    seen.push(tryWrite());
    return true;
  };
  const running = waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: P1, selfPid: W1, isAlive, ...FAST });
  assert.equal((await settlesWithin(running, 200)).settled, false);
  await db.put({ wake: true });
  assert.deepEqual(await within(running, 5000, 'the waiter'), { code: 2, stderr: `${hintText('kb', 1)}\n` });
  assert.ok(seen.length > 0, 'the waiter called isAlive');
  assert.deepEqual([...new Set(seen)], ['busy'], 'every isAlive call came inside a write transaction');
});

test('R2.2 a rebind committed before the prompt hook runs makes it hint for the new bot, never the old', T, async (t) => {
  const { promptHook } = await plugin();
  const { ctx, db, env } = setup(t);
  await bindAs(ctx, 'chat-1', 'kb');
  const kb = await db.put({ bot: 'kb', wake: true });
  const rv = await db.put({ bot: 'reviewer', wake: true });
  await bindAs(ctx, 'chat-1', 'reviewer');
  assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('chat-1') }), promptHint('reviewer', 1));
  assert.deepEqual(db.announced(), [{ message_id: rv, chat_id: 'chat-1' }]);
  assert.equal(db.stateOf(kb), 'unread');
});

// ------------------------------------------------------------ R2.2, the waiter's read under the lock

// Rows of every table of a store file, by primary key (or rowid when there is
// none): { table: { cols, pk, rows: Map(key -> row) } }. Generic: no table of
// the plugin is named here.
const keyOf = (values) => JSON.stringify(values.map((v) => (v instanceof Uint8Array ? `hex:${Buffer.from(v).toString('hex')}` : typeof v === 'bigint' ? `big:${v}` : v)));
function dumpStore(file) {
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    const out = {};
    const names = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((r) => r.name);
    for (const name of names) {
      const info = db.prepare(`PRAGMA table_info("${name}")`).all();
      const cols = info.map((c) => c.name);
      const pk = info.filter((c) => c.pk > 0).sort((x, y) => x.pk - y.pk).map((c) => c.name);
      const rows = new Map();
      const select = pk.length > 0 ? `SELECT * FROM "${name}"` : `SELECT rowid AS "__rowid", * FROM "${name}"`;
      for (const row of db.prepare(select).all()) {
        const key = keyOf(pk.length > 0 ? pk.map((c) => row[c]) : [row.__rowid]);
        rows.set(key, { ...row });
      }
      out[name] = { cols, pk, rows };
    }
    return out;
  } finally {
    db.close();
  }
}
// The changes from `before` to `after` (two dumps of one store), as SQL to
// replay on another connection: inserts, updates of changed columns, deletes.
function changesBetween(before, after, { only } = {}) {
  const ops = [];
  for (const [name, a] of Object.entries(after)) {
    if (only && !only.includes(name)) continue;
    const b = before[name] ?? { rows: new Map() };
    const where = (row) =>
      a.pk.length > 0
        ? { sql: a.pk.map((c) => `"${c}" = ?`).join(' AND '), args: a.pk.map((c) => row[c]) }
        : { sql: 'rowid = ?', args: [row.__rowid] };
    for (const [key, row] of a.rows) {
      const old = b.rows.get(key);
      if (!old) {
        ops.push({ sql: `INSERT INTO "${name}" (${a.cols.map((c) => `"${c}"`).join(', ')}) VALUES (${a.cols.map(() => '?').join(', ')})`, args: a.cols.map((c) => row[c]) });
      } else {
        const changed = a.cols.filter((c) => keyOf([row[c]]) !== keyOf([old[c]]));
        if (changed.length > 0) {
          const w = where(row);
          ops.push({ sql: `UPDATE "${name}" SET ${changed.map((c) => `"${c}" = ?`).join(', ')} WHERE ${w.sql}`, args: [...changed.map((c) => row[c]), ...w.args] });
        }
      }
    }
    for (const [key, row] of b.rows) {
      if (!a.rows.has(key)) {
        const w = where(row);
        ops.push({ sql: `DELETE FROM "${name}" WHERE ${w.sql}`, args: w.args });
      }
    }
  }
  return ops;
}

// Hand mutation "waiter-binding-read-outside-lock" (coordinator, round 2): the
// waiter read the session's binding before its BEGIN IMMEDIATE and used that
// value inside. No in-process callback runs between that read and the lock,
// so the waiter runs as bin/waiter.js in a child process, and the test holds
// the write lock on another connection while the child comes to its next look
// (every 1 s). A read before the lock then sees kb; the child blocks on
// BEGIN IMMEDIATE. Inside the held lock the test commits the rebind to
// reviewer, which bindHook made on a twin copy of the store and the test
// replays row by row, together with a wake-on notice for kb. Read under the
// lock, the binding is reviewer, and reviewer's wake-on notice (stored
// earlier) is what wakes the chat; read before it, kb's notice does.
test('R2.2 the waiter reads the binding under its write lock: a rebind committed while it waits for the lock is the bot it wakes for', { timeout: 30_000 }, async (t) => {
  const { boundBot } = await plugin();
  const { ctx, db, env } = setup(t);
  const session = 'chat-lock';
  await bindAs(ctx, session, 'kb');
  const reviewerNotice = await db.put({ bot: 'reviewer', wake: true }); // does not wake a kb chat

  // The twin: the same store, copied now, in a second home.
  const twin = { s: ctx.s, home: path.join(ctx.s.dir, 'home-twin') };
  fs.mkdirSync(agentDir(twin.home), { recursive: true, mode: 0o700 });
  for (const f of ['identity.json', 'config.json']) fs.copyFileSync(path.join(agentDir(ctx.home), f), path.join(agentDir(twin.home), f));
  const twinFile = storeFile(twin.home);
  db.store.db.prepare('VACUUM INTO ?').run(twinFile);
  { // the copy carries this test's held lease (core's lease table): free it there
    const c = new DatabaseSync(twinFile);
    c.exec('UPDATE lease SET holder = NULL, heartbeat = 0');
    c.close();
  }
  const beforeBind = dumpStore(twinFile);
  await bindAs(twin, session, 'reviewer');
  const rebind = changesBetween(beforeBind, dumpStore(twinFile));
  assert.ok(rebind.length > 0, 'set-up: bindHook changed the twin store');
  const beforeNotice = dumpStore(twinFile);
  const twinDb = holdStore(twin, { first: 50 });
  const kbNotice = await twinDb.put({ bot: 'kb', wake: true });
  const noticeRows = changesBetween(beforeNotice, dumpStore(twinFile), { only: ['messages'] });
  assert.equal(noticeRows.length, 1, 'set-up: one notice row');

  // The waiter, armed for kb, polling every second.
  const child = runBin(t, 'waiter', { env: childEnv(ctx.home, ON_ENV), input: stopInput(session, ctx.home) });
  await sleep(1500);
  assert.equal(child.proc.exitCode, null, `set-up: the waiter is armed (stderr: ${child.stderr})`);

  // Hold the write lock past the waiter's next look, then commit the rebind
  // and kb's notice in that same transaction.
  const lock = new DatabaseSync(storeFile(ctx.home), { timeout: 5000 });
  ctx.s.onCleanup(() => lock.close());
  lock.exec('BEGIN IMMEDIATE');
  try {
    await sleep(1500);
    assert.equal(child.proc.exitCode, null, 'the waiter waits for the lock');
    for (const op of [...rebind, ...noticeRows]) lock.prepare(op.sql).run(...op.args);
    lock.exec('COMMIT');
  } finally {
    if (lock.isTransaction) lock.exec('ROLLBACK');
  }

  assert.equal(await boundBot({ env, home: ctx.home, input: promptInput(session) }), 'reviewer', 'set-up: the replayed rebind is what bindHook records');
  const r = await within(child.done, 5000, 'the waiter to wake');
  assert.equal(r.code, 2, `stderr: ${r.stderr}`);
  assert.equal(r.stderr, `${hintText('reviewer', 1)}\n`, 'woken for reviewer, the bot bound when it took the lock');
  assert.deepEqual(db.announced(session).map((x) => x.message_id), [reviewerNotice], 'only reviewer\'s notice is claimed');
  assert.notEqual(kbNotice, reviewerNotice);
});
