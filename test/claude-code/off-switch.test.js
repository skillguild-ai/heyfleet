// Tests for issue 15.1: the plugin is off in the CLI and in Orca chats.
// Interface: work/issue-15-claude/interface.md "pluginOn" (every entry point
//   checks it first; when off it creates or opens nothing under home, takes no
//   lease, starts no timer or mailroom) and "Entry points".
// Spec: specs/harness-plugins/spec.md "Claude Code plugin in the desktop app
//   only" (scenarios "Inside Orca", "Command line"); design.md "Each plugin",
//   Claude Code (off unless CLAUDE_CODE_ENTRYPOINT is claude-desktop; off when
//   Orca's variables are present; the check comes before the database is
//   opened; when off the tool server lists no tools and the hooks print
//   nothing). Issue 43 (work/issue-43-chat-identity/interface.md "Claude
//   Code plugin"): the PreToolUse hook chatHook (bin/chat.js) replaces the
//   PostToolUse bindHook (bin/bind.js), and chatIdentity replaces boundBot;
//   both are off in the same cases.
//
// Each off case runs on a home that IS set up, with store.db holding a friend
// and a current wake-on notice, and no -wal/-shm. store.db is made unreadable
// during the call, so anything that opens it fails; afterwards every file under
// home is compared with before.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  plugin, makeHome, holdStore, startServer, envOf, childEnv, ON_ENV, OFF_ENVS,
  promptInput, stopInput, toolInput, snapshot, assertNoWal, withLockedStore,
  fakeGoogle, mcpStreams, mcpClient, certs, TOKENS, QUIET_MAILROOM,
  within, timed, runBin, storeFile, preToolInput, whoamiAs,
} from './helpers.js';

const T = { timeout: 20_000 };
const PARENT = 80001;
const SERVER = 81001;

// A set-up home with a current wake-on notice; every store connection closed.
async function offHome(t) {
  const ctx = makeHome(t, { prefix: 'issue15-off-' });
  const db = holdStore(ctx);
  await db.put({ wake: true });
  db.lease.release();
  db.store.close();
  assertNoWal(ctx.home, 'set-up: no -wal/-shm before the call');
  return ctx;
}

// Runs fn with the store locked; then checks that nothing under home changed.
async function untouched(ctx, fn) {
  const before = snapshot(ctx.home);
  const value = await withLockedStore(ctx.home, fn);
  assertNoWal(ctx.home, 'no store.db-wal / store.db-shm appeared');
  assert.deepEqual(snapshot(ctx.home), before, 'nothing under home was created or changed');
  return value;
}

const denyWorthy = (home) => toolInput('Read', { file_path: path.join(home, '.agent-msg', 'claude-code', 'identity.json') }, home);

// ============================================================ pluginOn

test('pluginOn is true only for CLAUDE_CODE_ENTRYPOINT=claude-desktop with no ORCA_* variable', T, async () => {
  const { pluginOn } = await plugin();
  assert.equal(pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }), true);
  assert.equal(pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', HOME: '/x', CLAUDE_AGENT_SDK_VERSION: '0.3.345', CLAUDECODE: '1' }), true);
  assert.equal(pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', NOT_ORCA_X: '1', MY_ORCA_AGENT: 'y' }), true, 'only names that start with ORCA_');
  for (const [name, variant] of OFF_ENVS) {
    assert.equal(pluginOn({ PATH: '/usr/bin', ...variant }), false, name);
  }
  assert.equal(pluginOn({}), false, 'empty env');
  assert.equal(pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'Claude-Desktop' }), false, 'exact value only');
  assert.equal(pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop ' }), false, 'exact value only');
  assert.equal(pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }), false, 'any other value');
  assert.equal(pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_AGENT_SESSION_ID: 'abc' }), false);
  assert.equal(pluginOn({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_: '' }), false);
});

// ============================================================ each entry point, in this process

for (const [name, variant] of OFF_ENVS) {
  test(`off (${name}): runToolServer serves MCP with no tools and creates nothing under home`, T, async (t) => {
    const { runToolServer } = await plugin();
    const ctx = await offHome(t);
    const google = fakeGoogle();
    const pubsub = google.client('server');
    await untouched(ctx, async () => {
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: 5000 });
      const result = await runToolServer({
        env: envOf(ctx.home, variant), home: ctx.home, input, output, parentPid: PARENT, serverPid: SERVER,
        pubsub, tokens: TOKENS, certs, mailroom: QUIET_MAILROOM,
      });
      try {
        assert.equal(result.on, false);
        const init = await client.initialize();
        assert.equal(init.result.serverInfo.name, 'agent-msg');
        assert.deepEqual((await client.request('tools/list')).result.tools, []);
      } finally {
        client.end();
        await within(result.closed, 5000, 'closed after input ends');
      }
      assert.deepEqual(client.checkOnlyJsonLines(), []);
    });
    assert.equal(pubsub.calls.length, 0, 'no Google call');
  });

  test(`off (${name}): promptHook prints nothing and creates nothing under home`, T, async (t) => {
    const { promptHook } = await plugin();
    const ctx = await offHome(t);
    const out = await untouched(ctx, () =>
      promptHook({ env: envOf(ctx.home, variant), home: ctx.home, input: promptInput('chat-1'), parentPid: PARENT, isAlive: () => true }),
    );
    assert.equal(out, '');
  });

  test(`off (${name}): waiter resolves { code: 0, stderr: "" } at once and creates nothing under home`, T, async (t) => {
    const { waiter } = await plugin();
    const ctx = await offHome(t);
    const { value, ms } = await untouched(ctx, () =>
      timed(() =>
        within(
          waiter({ env: envOf(ctx.home, variant), home: ctx.home, input: stopInput('chat-1'), parentPid: PARENT, selfPid: 82001, isAlive: () => true }),
          3000,
          'the waiter',
        ),
      ),
    );
    assert.deepEqual(value, { code: 0, stderr: '' });
    assert.ok(ms < 500, `at once (${ms} ms)`);
  });

  test(`off (${name}): guardHook allows (prints nothing) and creates nothing under home`, T, async (t) => {
    const { guardHook } = await plugin();
    const ctx = await offHome(t);
    const out = await untouched(ctx, () => guardHook({ env: envOf(ctx.home, variant), home: ctx.home, input: denyWorthy(ctx.home) }));
    assert.equal(out, '');
  });

  test(`off (${name}): chatIdentity is null and creates nothing under home`, T, async (t) => {
    const { chatIdentity } = await plugin();
    const ctx = await offHome(t);
    const out = await untouched(ctx, () => chatIdentity({ env: envOf(ctx.home, variant), home: ctx.home, input: promptInput('chat-1') }));
    assert.equal(out, null);
  });

  // Issue 43: the PreToolUse hook that gives a call its chat's ticket.
  test(`off (${name}): chatHook prints nothing (no ticket) and creates nothing under home`, T, async (t) => {
    const { chatHook } = await plugin();
    const ctx = await offHome(t);
    const out = await untouched(ctx, () => chatHook({ env: envOf(ctx.home, variant), home: ctx.home, input: preToolInput('chat-1', 'whoami', { bot: 'kb' }) }));
    assert.equal(out, '');
  });
}

// ============================================================ off, with a chat that holds an identity

// Issue 43: the chat holds kb/home, set with whoami through the hook while on.
test('off: with a chat holding kb/home and a wake-on notice stored, no entry point hints, wakes, issues a ticket or claims', T, async (t) => {
  const { promptHook, waiter, guardHook, chatIdentity, chatHook } = await plugin();
  const ctx = makeHome(t, { prefix: 'issue15-off-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx, { parentPid: PARENT, serverPid: SERVER });
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  await db.put({ wake: true });

  for (const [name, variant] of OFF_ENVS) {
    const env = envOf(ctx.home, variant);
    assert.equal(await chatIdentity({ env, home: ctx.home, input: promptInput('chat-1') }), null, `${name}: chatIdentity`);
    assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: PARENT, isAlive: () => true }), '', `${name}: promptHook`);
    const { value, ms } = await timed(() =>
      within(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: PARENT, selfPid: 82001, isAlive: () => true, pollMs: 20 }), 3000, 'waiter'),
    );
    assert.deepEqual(value, { code: 0, stderr: '' }, `${name}: waiter`);
    assert.ok(ms < 500, `${name}: waiter at once (${ms} ms)`);
    assert.equal(await guardHook({ env, home: ctx.home, input: denyWorthy(ctx.home) }), '', `${name}: guardHook`);
    assert.equal(await chatHook({ env, home: ctx.home, input: preToolInput('chat-2', 'whoami', { bot: 'kb' }) }), '', `${name}: chatHook`);
  }
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assert.deepEqual(await chatIdentity({ env: envOf(ctx.home, ON_ENV), home: ctx.home, input: promptInput('chat-1') }), { bot: 'kb', name: 'home' }, 'chat-1 still holds kb/home');
});

// ============================================================ the bin/ entry points, in child processes

for (const [name, variant] of OFF_ENVS) {
  test(`off (${name}): bin/server.js lists no tools, exits 0 when stdin ends, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    await untouched(ctx, async () => {
      const child = runBin(t, 'server', { env: childEnv(ctx.home, variant) });
      const client = mcpClient(child.proc.stdin, child.proc.stdout, { timeoutMs: 5000 });
      try {
        const init = await client.initialize();
        assert.equal(init.result.serverInfo.name, 'agent-msg');
        assert.deepEqual((await client.request('tools/list')).result.tools, []);
      } catch (error) {
        error.message += `\nstderr: ${child.stderr}`;
        throw error;
      }
      child.proc.stdin.end();
      const { code, signal } = await within(child.exited, 5000, 'bin/server.js to exit');
      assert.equal(signal, null);
      assert.equal(code, 0, `exit code; stderr: ${child.stderr}`);
      assert.deepEqual(client.checkOnlyJsonLines(), [], 'only MCP on stdout');
    });
  });

  test(`off (${name}): bin/prompt.js prints nothing, exits 0, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'prompt', { env: childEnv(ctx.home, variant), input: promptInput('chat-1', ctx.home) }).done, 5000, 'bin/prompt.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  });

  test(`off (${name}): bin/waiter.js exits 0 at once with nothing on stderr, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'waiter', { env: childEnv(ctx.home, variant), input: stopInput('chat-1', ctx.home) }).done, 5000, 'bin/waiter.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stderr: r.stderr, stdout: r.stdout }, { code: 0, signal: null, stderr: '', stdout: '' });
  });

  test(`off (${name}): bin/guard.js prints nothing for a call into ~/.agent-msg, exits 0, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'guard', { env: childEnv(ctx.home, variant), input: denyWorthy(ctx.home) }).done, 5000, 'bin/guard.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  });

  test(`off (${name}): bin/chat.js prints nothing, exits 0, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'chat', { env: childEnv(ctx.home, variant), input: preToolInput('chat-1', 'whoami', { bot: 'kb' }, ctx.home) }).done, 5000, 'bin/chat.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  });
}

// The off check also covers a home where store.db does not exist yet: nothing
// is made there either.
test('off: no entry point creates .agent-msg in a home that has none', T, async (t) => {
  const { runToolServer, promptHook, waiter, guardHook, chatIdentity, chatHook } = await plugin();
  const ctx = makeHome(t, { prefix: 'issue15-off-', friend: false });
  fs.rmSync(path.join(ctx.home, '.agent-msg'), { recursive: true });
  const env = envOf(ctx.home, { CLAUDE_CODE_ENTRYPOINT: 'orca', ORCA_AGENT_SESSION_ID: 'x' });
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 5000 });
  const result = await runToolServer({ env, home: ctx.home, input, output, parentPid: PARENT, serverPid: SERVER, pubsub: fakeGoogle().client('x'), tokens: TOKENS, certs, mailroom: QUIET_MAILROOM });
  await client.initialize();
  client.end();
  await within(result.closed, 5000, 'closed');
  await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: PARENT, isAlive: () => true });
  await within(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: PARENT, selfPid: 82001, isAlive: () => true }), 3000, 'waiter');
  await guardHook({ env, home: ctx.home, input: denyWorthy(ctx.home) });
  await chatIdentity({ env, home: ctx.home, input: promptInput('chat-1') });
  await chatHook({ env, home: ctx.home, input: preToolInput('chat-1', 'whoami', { bot: 'kb' }) });
  assert.deepEqual(fs.readdirSync(ctx.home), [], 'home is still empty');
  assert.equal(fs.existsSync(storeFile(ctx.home)), false);
});

// ============================================================ round 2: R2.4, the switch before stdin

// Review of PR 40, "Check the switch before reading input"; interface "R2.4":
// off, each hook exits 0 at once, printing nothing, while its stdin stays
// open (no EOF is ever sent here).
for (const [name, variant] of OFF_ENVS) {
  for (const bin of ['prompt', 'guard', 'waiter', 'chat']) {
    test(`R2.4 off (${name}): bin/${bin}.js exits 0 at once with stdin still open, printing nothing`, T, async (t) => {
      const ctx = await offHome(t);
      const r = await untouched(ctx, async () => {
        const child = runBin(t, bin, { env: childEnv(ctx.home, variant) }); // stdin is never written or ended
        return within(child.done, 3000, `bin/${bin}.js to exit with stdin open`);
      });
      assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout, stderr: r.stderr }, { code: 0, signal: null, stdout: '', stderr: '' });
    });
  }
}
