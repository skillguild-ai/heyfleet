// Tests for issue 15.1: the bin/ entry points, on, in child processes.
// Interface: work/issue-15-claude/interface.md "Entry points": each reads
//   stdin / env / process.ppid and writes stdout / stderr / exit code;
//   os.homedir() is the home, so HOME is a scratch folder here; the waiter's
//   parentPid is process.ppid, which is this test process. Issue 43
//   (work/issue-43-chat-identity/interface.md): a chat (session) holds an
//   identity after whoami through the PreToolUse hook, here chatHook in this
//   process or bin/chat.js, with the tool server in this process.
// Off is in off-switch.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  plugin, makeHome, emptyHome, holdStore, startServer, childEnv, envOf, ON_ENV,
  promptInput, stopInput, toolInput, promptHint, hintText, assertNoBody,
  preToolInput, whoamiAs, identityOf, HEX32,
  mcpClient, within, sleep, snapshot, runBin,
} from './helpers.js';

const T = { timeout: 30_000 };
const ARM_MS = 1000; // time for a waiter child to start and record itself

// A set-up home, the test's store, and `session` holding `bot`/home (whoami
// through the hook and a tool server in this process).
async function boundHere(t, session, bot = 'kb') {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx, { parentPid: 70001, serverPid: 71001 });
  await whoamiAs(ctx, srv, session, bot);
  return { ctx, db, env: childEnv(ctx.home, ON_ENV) };
}

test('bin/server.js on, not set up: four tools, each call says to run setup, exits 0 when stdin ends, nothing created', T, async (t) => {
  const bare = emptyHome(t, 'issue15-bin-');
  const child = runBin(t, 'server', { env: childEnv(bare.home, ON_ENV) });
  const client = mcpClient(child.proc.stdin, child.proc.stdout, { timeoutMs: 5000 });
  try {
    const init = await client.initialize();
    assert.equal(init.result.serverInfo.name, 'agent-msg');
    const tools = (await client.request('tools/list')).result.tools;
    assert.deepEqual(tools.map((x) => x.name).sort(), ['friends', 'inbox', 'send', 'whoami']);
    const result = await client.call('whoami', { bot: 'kb' });
    assert.deepEqual(result, { content: [{ type: 'text', text: 'not set up: run agent-msg setup --harness claude-code' }], isError: true });
  } catch (error) {
    error.message += `\nstderr: ${child.stderr}`;
    throw error;
  }
  child.proc.stdin.end();
  const { code, signal } = await within(child.exited, 10_000, 'bin/server.js to exit');
  assert.equal(signal, null);
  assert.equal(code, 0, `stderr: ${child.stderr}`);
  assert.deepEqual(client.checkOnlyJsonLines(), [], 'only MCP on stdout');
  assert.deepEqual(snapshot(bare.home), {}, 'nothing created');
});

test('bin/prompt.js on: prints the hint JSON once for a bound chat with a new notice, then nothing; exits 0', T, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-p');
  await db.put({ wake: false });
  const first = await within(runBin(t, 'prompt', { env, input: promptInput('chat-p', ctx.home) }).done, 10_000, 'bin/prompt.js');
  assert.equal(first.code, 0, `stderr: ${first.stderr}`);
  assert.equal(first.stdout.trimEnd(), promptHint('kb', 1));
  const second = await within(runBin(t, 'prompt', { env, input: promptInput('chat-p', ctx.home) }).done, 10_000, 'bin/prompt.js');
  assert.equal(second.code, 0, `stderr: ${second.stderr}`);
  assert.equal(second.stdout, '');
  assertNoBody(first.stdout + first.stderr + second.stdout + second.stderr, db.bodies());
});

// Issue 43: a chat with no identity gets no hint (round 2 gave it one line
// per bot with news).
test('bin/prompt.js on: a chat with no identity prints nothing and exits 0, while notices are unread', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  const db = holdStore(ctx);
  await db.put({ bot: 'kb' });
  await db.put({ bot: 'reviewer' });
  const r = await within(runBin(t, 'prompt', { env: childEnv(ctx.home, ON_ENV), input: promptInput('chat-p', ctx.home) }).done, 10_000, 'bin/prompt.js');
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: '' }, `stderr: ${r.stderr}`);
  assert.deepEqual(db.announced(), [], 'nothing claimed');
});

// Issue 43: the PreToolUse entry point (bin/chat.js replaces bin/bind.js).
test('bin/chat.js on: prints the PreToolUse JSON with updatedInput = tool_input plus a chat_ticket; that ticket sets the identity of its session; exits 0', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  holdStore(ctx);
  const srv = await startServer(ctx, { parentPid: 70001, serverPid: 71001 });
  const env = childEnv(ctx.home, ON_ENV);
  const args = { bot: 'kb', chat: 'review' };
  const r = await within(runBin(t, 'chat', { env, input: preToolInput('chat-b', 'whoami', args, ctx.home) }).done, 10_000, 'bin/chat.js');
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  const { chat_ticket, ...rest } = out.hookSpecificOutput.updatedInput;
  assert.match(chat_ticket, HEX32);
  assert.deepEqual(rest, args);
  await srv.client.call('whoami', out.hookSpecificOutput.updatedInput);
  assert.deepEqual(await identityOf(ctx, 'chat-b'), { bot: 'kb', name: 'review' }, 'the child\'s ticket names its session');
});

test('bin/chat.js on: prints nothing and exits 0 for another tool, with no session_id, and on bad stdin', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  holdStore(ctx);
  const env = childEnv(ctx.home, ON_ENV);
  for (const [what, input] of [
    ['friends', preToolInput('chat-b', 'friends', { action: 'list' }, ctx.home)],
    ['no session_id', preToolInput(undefined, 'whoami', { bot: 'kb' }, ctx.home)],
  ]) {
    const r = await within(runBin(t, 'chat', { env, input }).done, 10_000, `bin/chat.js (${what})`);
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: '' }, `${what}; stderr: ${r.stderr}`);
  }
  const child = runBin(t, 'chat', { env });
  child.proc.stdin.end('{not json');
  const bad = await within(child.done, 10_000, 'bin/chat.js (bad stdin)');
  assert.deepEqual({ code: bad.code, stdout: bad.stdout }, { code: 0, stdout: '' }, `stderr: ${bad.stderr}`);
});

test('bin/guard.js on: prints the deny JSON for a call into ~/.agent-msg, nothing for another call; exits 0', T, async (t) => {
  const bare = emptyHome(t, 'issue15-bin-');
  const env = childEnv(bare.home, ON_ENV);
  const deny = await within(
    runBin(t, 'guard', { env, input: toolInput('Read', { file_path: path.join(bare.home, '.agent-msg', 'claude-code', 'identity.json') }, bare.home) }).done,
    10_000,
    'bin/guard.js',
  );
  assert.equal(deny.code, 0, `stderr: ${deny.stderr}`);
  const out = JSON.parse(deny.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(typeof out.hookSpecificOutput.permissionDecisionReason, 'string');

  const tilde = await within(runBin(t, 'guard', { env, input: toolInput('Bash', { command: 'cat ~/.agent-msg/claude-code/identity.json' }, bare.home) }).done, 10_000, 'bin/guard.js');
  assert.equal(JSON.parse(tilde.stdout).hookSpecificOutput.permissionDecision, 'deny', 'its home is os.homedir(), from HOME');

  const allow = await within(runBin(t, 'guard', { env, input: toolInput('Read', { file_path: '/etc/hosts' }, bare.home) }).done, 10_000, 'bin/guard.js');
  assert.deepEqual({ code: allow.code, stdout: allow.stdout }, { code: 0, stdout: '' }, `stderr: ${allow.stderr}`);
});

test('bin/waiter.js on: a wake-on notice makes it write the hint to stderr and exit 2', T, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-w');
  const id = await db.put({ wake: true });
  const r = await within(runBin(t, 'waiter', { env, input: stopInput('chat-w', ctx.home) }).done, 10_000, 'bin/waiter.js to exit');
  assert.equal(r.code, 2, `stderr: ${r.stderr}`);
  assert.equal(r.stderr, `${hintText('kb', 1)}\n`);
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-w' }]);
  assertNoBody(r.stdout + r.stderr, db.bodies());
});

test('bin/waiter.js on: SIGTERM, SIGINT and SIGHUP each stop it with exit 0 and nothing claimed', T, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-sig');
  await db.put({ wake: false });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    // One session for all three: only a session with an identity gets a
    // waiter (round 1 used one session per signal).
    const child = runBin(t, 'waiter', { env, input: stopInput('chat-sig', ctx.home) });
    await sleep(ARM_MS);
    assert.equal(child.proc.exitCode, null, `${signal}: the waiter is still waiting (stderr: ${child.stderr})`);
    child.proc.kill(signal);
    const r = await within(child.done, 5000, `bin/waiter.js to exit on ${signal}`);
    assert.deepEqual({ code: r.code, signal: r.signal }, { code: 0, signal: null }, `${signal}; stderr: ${r.stderr}`);
  }
  assert.deepEqual(db.announced(), []);
});

test('bin/waiter.js on: no pile-up: a second waiter for the same chat exits 0 at once while the first lives, and the first still wakes', T, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-pile');
  const first = runBin(t, 'waiter', { env, input: stopInput('chat-pile', ctx.home) });
  await sleep(ARM_MS);
  assert.equal(first.proc.exitCode, null, `the first waiter waits (stderr: ${first.stderr})`);
  const second = await within(runBin(t, 'waiter', { env, input: stopInput('chat-pile', ctx.home) }).done, 3000, 'the second waiter to exit at once');
  assert.deepEqual({ code: second.code, stderr: second.stderr }, { code: 0, stderr: '' });
  assert.equal(first.proc.exitCode, null, 'the first waiter still waits');
  await db.put({ wake: true });
  const r = await within(first.done, 10_000, 'the first waiter to wake');
  assert.equal(r.code, 2, `stderr: ${r.stderr}`);
  assert.equal(r.stderr, `${hintText('kb', 1)}\n`);
});

test('bin/waiter.js on: a waiter that was killed (SIGKILL) does not block the next one', T, async (t) => {
  const { ctx, db, env } = await boundHere(t, 'chat-kill');
  const first = runBin(t, 'waiter', { env, input: stopInput('chat-kill', ctx.home) });
  await sleep(ARM_MS);
  first.proc.kill('SIGKILL');
  await within(first.exited, 5000, 'the first waiter to die');
  const second = runBin(t, 'waiter', { env, input: stopInput('chat-kill', ctx.home) });
  await sleep(ARM_MS);
  assert.equal(second.proc.exitCode, null, `the second waiter arms (stderr: ${second.stderr})`);
  await db.put({ wake: true });
  const r = await within(second.done, 10_000, 'the second waiter to wake');
  assert.equal(r.code, 2, `stderr: ${r.stderr}`);
});

test('bin/waiter.js on: with no identity for its chat it exits 0 at once', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  const db = holdStore(ctx);
  await db.put({ wake: true });
  const r = await within(runBin(t, 'waiter', { env: childEnv(ctx.home, ON_ENV), input: stopInput('chat-u', ctx.home) }).done, 3000, 'bin/waiter.js');
  assert.deepEqual({ code: r.code, stderr: r.stderr }, { code: 0, stderr: '' });
  assert.deepEqual(db.announced(), []);
});
