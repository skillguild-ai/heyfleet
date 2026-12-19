// Tests for issue 15.1: the bin/ entry points, on, in child processes.
// Interface: work/issue-15-claude/interface.md "Entry points": each reads
//   stdin / env / process.ppid and writes stdout / stderr / exit code;
//   os.homedir() is the home, so HOME is a scratch folder here; the waiter's
//   parentPid is process.ppid, which is this test process. Round 2 (R2.1): a
//   chat (session) is bound through bindHook, here in this process or through
//   bin/bind.js.
// Off is in off-switch.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  plugin, makeHome, emptyHome, holdStore, childEnv, envOf, ON_ENV,
  promptInput, stopInput, toolInput, promptHint, promptLines, hintText, assertNoBody,
  postToolInput, bindAs,
  mcpClient, within, sleep, snapshot, runBin,
} from './helpers.js';

const T = { timeout: 30_000 };
const ARM_MS = 1000; // time for a waiter child to start and record itself

// A set-up home, the test's store, and `session` bound to `bot` (bindHook).
async function boundHere(t, session, bot = 'kb') {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  const db = holdStore(ctx);
  await bindAs(ctx, session, bot);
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

// Round 2 (R2.1): an unbound chat gets one line per bot with news (round 1:
// it printed nothing).
test('bin/prompt.js on: a chat with no binding prints the per-bot lines once and exits 0', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  const db = holdStore(ctx);
  await db.put({ bot: 'kb' });
  await db.put({ bot: 'reviewer' });
  const r = await within(runBin(t, 'prompt', { env: childEnv(ctx.home, ON_ENV), input: promptInput('chat-p', ctx.home) }).done, 10_000, 'bin/prompt.js');
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  assert.equal(r.stdout.trimEnd(), promptLines([['kb', 1], ['reviewer', 1]]));
  const again = await within(runBin(t, 'prompt', { env: childEnv(ctx.home, ON_ENV), input: promptInput('chat-p', ctx.home) }).done, 10_000, 'bin/prompt.js');
  assert.deepEqual({ code: again.code, stdout: again.stdout }, { code: 0, stdout: '' }, `stderr: ${again.stderr}`);
  assertNoBody(r.stdout + r.stderr, db.bodies());
});

// Round 2 (R2.1): the PostToolUse entry point.
test('bin/bind.js on: binds the session after a successful whoami, prints nothing, exits 0; a failed call binds nothing', T, async (t) => {
  const { boundBot } = await plugin();
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  holdStore(ctx);
  const env = childEnv(ctx.home, ON_ENV);
  const bound = (session) => boundBot({ env: envOf(ctx.home, ON_ENV), home: ctx.home, input: promptInput(session) });
  const ok = await within(runBin(t, 'bind', { env, input: postToolInput('chat-b', 'kb', { cwd: ctx.home }) }).done, 10_000, 'bin/bind.js');
  assert.deepEqual({ code: ok.code, stdout: ok.stdout }, { code: 0, stdout: '' }, `stderr: ${ok.stderr}`);
  assert.equal(await bound('chat-b'), 'kb');
  const failed = await within(
    runBin(t, 'bind', { env, input: postToolInput('chat-f', 'kb', { tool: 'send', cwd: ctx.home, response: { isError: true, content: [{ type: 'text', text: 'not sent: not friends yet' }] } }) }).done,
    10_000,
    'bin/bind.js',
  );
  assert.deepEqual({ code: failed.code, stdout: failed.stdout }, { code: 0, stdout: '' }, `stderr: ${failed.stderr}`);
  assert.equal(await bound('chat-f'), null);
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
    // One session for all three: under R2.1 only a bound session gets a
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

test('bin/waiter.js on: with no binding for its chat it exits 0 at once', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'issue15-bin-' });
  const db = holdStore(ctx);
  await db.put({ wake: true });
  const r = await within(runBin(t, 'waiter', { env: childEnv(ctx.home, ON_ENV), input: stopInput('chat-u', ctx.home) }).done, 3000, 'bin/waiter.js');
  assert.deepEqual({ code: r.code, stderr: r.stderr }, { code: 0, stderr: '' });
  assert.deepEqual(db.announced(), []);
});
