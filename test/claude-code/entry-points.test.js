// Tests of the scripts/ entry points, on, in child processes.
// Each reads stdin / env / process.ppid and writes stdout / stderr / exit code;
//   os.homedir() is the home, so HOME is a scratch folder here; the waiter's
//   parentPid is process.ppid, which is this test process. A chat (session)
//   holds an identity after whoami through the PreToolUse hook, here chatHook
//   in this process or scripts/chat.js, with the tool server in this process.
// Off is in off-switch.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readClaudeWaiter } from '../../core/chats.js';
import { assertNotSetUpResult } from '../core/helpers/not-set-up.js';
import {
  makeHome, emptyHome, holdStore, startServer, childEnv, ON_ENV,
  promptInput, stopInput, toolInput, promptHint, hintText, assertNoBody,
  preToolInput, whoamiAs, identityOf, HEX32,
  mcpClient, within, snapshot, runBin, waitFor,
} from './helpers.js';

const T = { timeout: 30_000 };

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

// Waits until `child` writes a new waiter record for `chat`, stopping
// immediately if the child exits early OR records a wrong PID instead of
// polling until timeout (2026-12-31).
async function waitForArmed(db, chat, child, what, { previous = null } = {}) {
  await waitFor(
    () => {
      if (child.proc.exitCode !== null || child.proc.signalCode !== null) return true;
      const record = readClaudeWaiter(db.store, chat);
      if (!record) return false;
      return previous === null || record.pid !== previous.pid || record.until !== previous.until;
    },
    { timeoutMs: 10_000, what },
  );
  assert.equal(child.proc.exitCode, null, `${what}: waiter exited early with code ${child.proc.exitCode} (stderr: ${child.stderr})`);
  assert.equal(child.proc.signalCode, null, `${what}: waiter died early with signal ${child.proc.signalCode} (stderr: ${child.stderr})`);
  assert.equal(readClaudeWaiter(db.store, chat)?.pid, child.proc.pid, `${what}: waiter pid recorded`);
}

// A set-up home, the test's store, and `session` holding `bot`/home (whoami
// through the hook and a tool server in this process).
async function boundHere(t, session, bot = 'kq') {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  ctx.s.onCleanup(() => srv.end());
  await whoamiAs(ctx, srv, session, bot);
  await srv.end();
  return { ctx, db, env: childEnv(ctx.home, ON_ENV) };
}

test('scripts/server.js on, not set up: five tools, each call says to run setup, exits 0 when stdin ends, nothing created', T, async (t) => {
  const bare = emptyHome(t, 'issue15-bin-');
  const child = startBin(t, bare.s, 'server', { env: childEnv(bare.home, ON_ENV) });
  const client = mcpClient(child.proc.stdin, child.proc.stdout, { timeoutMs: 5000 });
  try {
    const init = await client.initialize();
    assert.equal(init.result.serverInfo.name, 'heyfleet');
    const tools = (await client.request('tools/list')).result.tools;
    // The five tools, the three tools of the choice (on in Claude Code since its
    // live check saw the mod draw it, 2026-12-26) and the panel's two page-only
    // tools for the plugin's mod (step 9, 2026-12-25).
    assert.deepEqual(tools.map((x) => x.name).sort(), ['choice_press', 'choice_state', 'friends', 'inbox', 'log', 'panel_change', 'panel_state', 'send', 'show_choice', 'whoami']);
    const result = await client.call('whoami', { bot: 'kq' });
    assertNotSetUpResult(result, 'claude-code');
  } catch (error) {
    error.message += `\nstderr: ${child.stderr}`;
    throw error;
  }
  child.proc.stdin.end();
  const { code, signal } = await within(child.exited, 10_000, 'scripts/server.js to exit');
  assert.equal(signal, null);
  assert.equal(code, 0, `stderr: ${child.stderr}`);
  assert.deepEqual(client.checkOnlyJsonLines(), [], 'only MCP on stdout');
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created');
});

test('scripts/prompt.js on: prints the hint JSON once for a bound chat with a new notice, then nothing; exits 0', T, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-p');
  await db.put({ wake: false });
  const first = await within(startBin(t, ctx.s, 'prompt', { env, input: promptInput('chat-p', ctx.home) }).done, 10_000, 'scripts/prompt.js');
  assert.equal(first.code, 0, `stderr: ${first.stderr}`);
  assert.equal(first.stdout.trimEnd(), promptHint('kq', 1));
  const second = await within(startBin(t, ctx.s, 'prompt', { env, input: promptInput('chat-p', ctx.home) }).done, 10_000, 'scripts/prompt.js');
  assert.equal(second.code, 0, `stderr: ${second.stderr}`);
  assert.equal(second.stdout, '');
  assertNoBody(first.stdout + first.stderr + second.stdout + second.stderr, db.bodies());
});

// A chat with no identity gets no hint.
test('scripts/prompt.js on: a chat with no identity prints nothing and exits 0, while notices are unread', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  const db = holdStore(ctx);
  await db.put({ bot: 'kq' });
  await db.put({ bot: 'reviewer' });
  const r = await within(startBin(t, ctx.s, 'prompt', { env: childEnv(ctx.home, ON_ENV), input: promptInput('chat-p', ctx.home) }).done, 10_000, 'scripts/prompt.js');
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: '' }, `stderr: ${r.stderr}`);
  assert.deepEqual(db.announced(), [], 'nothing claimed');
});

// The PreToolUse entry point (scripts/chat.js).
test('scripts/chat.js on: prints the PreToolUse JSON with updatedInput = tool_input plus a chat_ticket; that ticket sets the identity of its session; exits 0', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  holdStore(ctx);
  const srv = await startServer(ctx);
  ctx.s.onCleanup(() => srv.end());
  const env = childEnv(ctx.home, ON_ENV);
  const args = { bot: 'kq', chat: 'review' };
  const r = await within(startBin(t, ctx.s, 'chat', { env, input: preToolInput('chat-b', 'whoami', args, ctx.home) }).done, 10_000, 'scripts/chat.js');
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  const { chat_ticket, ...rest } = out.hookSpecificOutput.updatedInput;
  assert.match(chat_ticket, HEX32);
  assert.deepEqual(rest, args);
  await srv.client.call('whoami', out.hookSpecificOutput.updatedInput);
  assert.deepEqual(await identityOf(ctx, 'chat-b'), { bot: 'kq', name: 'review' }, 'the child\'s ticket names its session');
});

test('scripts/chat.js on: prints nothing and exits 0 for another tool, with no session_id, and on bad stdin', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  holdStore(ctx);
  const env = childEnv(ctx.home, ON_ENV);
  for (const [what, input] of [
    ['friends', preToolInput('chat-b', 'friends', { action: 'list' }, ctx.home)],
    ['no session_id', preToolInput(undefined, 'whoami', { bot: 'kq' }, ctx.home)],
  ]) {
    const r = await within(startBin(t, ctx.s, 'chat', { env, input }).done, 10_000, `scripts/chat.js (${what})`);
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: '' }, `${what}; stderr: ${r.stderr}`);
  }
  const child = startBin(t, ctx.s, 'chat', { env });
  child.proc.stdin.end('{not json');
  const bad = await within(child.done, 10_000, 'scripts/chat.js (bad stdin)');
  assert.deepEqual({ code: bad.code, stdout: bad.stdout }, { code: 0, stdout: '' }, `stderr: ${bad.stderr}`);
});

test('scripts/guard.js on: prints the deny JSON for a call into ~/.heyfleet, nothing for another call; exits 0', T, async (t) => {
  const bare = emptyHome(t, 'issue15-bin-');
  const env = childEnv(bare.home, ON_ENV);
  const deny = await within(
    startBin(t, bare.s, 'guard', { env, input: toolInput('Read', { file_path: path.join(bare.home, '.heyfleet', 'claude-code', 'identity.json') }, bare.home) }).done,
    10_000,
    'scripts/guard.js',
  );
  assert.equal(deny.code, 0, `stderr: ${deny.stderr}`);
  const out = JSON.parse(deny.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(typeof out.hookSpecificOutput.permissionDecisionReason, 'string');

  const tilde = await within(startBin(t, bare.s, 'guard', { env, input: toolInput('Bash', { command: 'cat ~/.heyfleet/claude-code/identity.json' }, bare.home) }).done, 10_000, 'scripts/guard.js');
  assert.equal(JSON.parse(tilde.stdout).hookSpecificOutput.permissionDecision, 'deny', 'its home is os.homedir(), from HOME');

  const allow = await within(startBin(t, bare.s, 'guard', { env, input: toolInput('Read', { file_path: '/etc/hosts' }, bare.home) }).done, 10_000, 'scripts/guard.js');
  assert.deepEqual({ code: allow.code, stdout: allow.stdout }, { code: 0, stdout: '' }, `stderr: ${allow.stderr}`);
});

test('scripts/waiter.js on: a notice makes it write the hint to stderr and exit 2', T, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-w');
  const id = await db.put({ wake: true });
  const r = await within(startBin(t, ctx.s, 'waiter', { env, input: stopInput('chat-w', ctx.home) }).done, 10_000, 'scripts/waiter.js to exit');
  assert.equal(r.code, 2, `stderr: ${r.stderr}`);
  assert.equal(r.stderr, `${hintText('kq', 1)}\n`);
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-w' }]);
  assertNoBody(r.stdout + r.stderr, db.bodies());
});

// Windows ends a process hard on child.kill, so the waiter's signal handler
// never runs there (2027-01-01).
const SIGNALS = { ...T, skip: process.platform === 'win32' ? 'POSIX SIGTERM/SIGKILL signal trapping' : false };

test('scripts/waiter.js on: SIGTERM, SIGINT and SIGHUP each stop it with exit 0 and nothing claimed', SIGNALS, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-sig');
  await db.put({ bot: 'reviewer' }); // for no chat here: every notice for this one would wake it
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    // One session for all three: only a session with an identity gets a
    // waiter.
    const previous = readClaudeWaiter(db.store, 'chat-sig');
    const child = startBin(t, ctx.s, 'waiter', { env, input: stopInput('chat-sig', ctx.home) });
    await waitForArmed(db, 'chat-sig', child, `${signal}: the waiter to arm`, { previous });
    child.proc.kill(signal);
    const r = await within(child.done, 5000, `scripts/waiter.js to exit on ${signal}`);
    assert.deepEqual({ code: r.code, signal: r.signal }, { code: 0, signal: null }, `${signal}; stderr: ${r.stderr}`);
  }
  assert.deepEqual(db.announced(), []);
});

test('scripts/waiter.js on: no pile-up: a second waiter for the same chat exits 0 at once while the first lives, and the first still wakes', T, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-pile');
  const previous = readClaudeWaiter(db.store, 'chat-pile');
  const first = startBin(t, ctx.s, 'waiter', { env, input: stopInput('chat-pile', ctx.home) });
  await waitForArmed(db, 'chat-pile', first, 'the first waiter to arm', { previous });
  const second = await within(startBin(t, ctx.s, 'waiter', { env, input: stopInput('chat-pile', ctx.home) }).done, 10_000, 'the second waiter to exit at once');
  assert.deepEqual({ code: second.code, stderr: second.stderr }, { code: 0, stderr: '' });
  assert.equal(first.proc.exitCode, null, 'the first waiter still waits');
  assert.equal(readClaudeWaiter(db.store, 'chat-pile')?.pid, first.proc.pid, 'the first waiter keeps its record');
  await db.put({ wake: true });
  const r = await within(first.done, 10_000, 'the first waiter to wake');
  assert.equal(r.code, 2, `stderr: ${r.stderr}`);
  assert.equal(r.stderr, `${hintText('kq', 1)}\n`);
});

test('scripts/waiter.js on: a waiter that was killed (SIGKILL) does not block the next one', T, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-kill');
  const beforeFirst = readClaudeWaiter(db.store, 'chat-kill');
  const first = startBin(t, ctx.s, 'waiter', { env, input: stopInput('chat-kill', ctx.home) });
  await waitForArmed(db, 'chat-kill', first, 'the first waiter to arm', { previous: beforeFirst });
  first.proc.kill('SIGKILL');
  await within(first.exited, 5000, 'the first waiter to die');
  const deadRecord = readClaudeWaiter(db.store, 'chat-kill');
  assert.equal(deadRecord?.pid, first.proc.pid, 'the dead waiter left its record behind');
  const second = startBin(t, ctx.s, 'waiter', { env, input: stopInput('chat-kill', ctx.home) });
  await waitForArmed(db, 'chat-kill', second, 'the second waiter to arm', { previous: deadRecord });
  await db.put({ wake: true });
  const r = await within(second.done, 10_000, 'the second waiter to wake');
  assert.equal(r.code, 2, `stderr: ${r.stderr}`);
});

test('scripts/waiter.js on: with no identity for its chat it exits 0 at once', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  const db = holdStore(ctx);
  await db.put({ wake: true });
  const r = await within(startBin(t, ctx.s, 'waiter', { env: childEnv(ctx.home, ON_ENV), input: stopInput('chat-u', ctx.home) }).done, 10_000, 'scripts/waiter.js');
  assert.deepEqual({ code: r.code, stderr: r.stderr }, { code: 0, stderr: '' });
  assert.deepEqual(db.announced(), []);
});
