// Tests that the plugin is off in the CLI and in Orca chats.
// Under test: pluginOn (every entry point checks it first; when off it creates or opens nothing under home, takes no
//   lease, starts no timer or mailroom) and the entry points.
// Spec: openspec/specs/harness-plugins/spec.md "Claude Code plugin in the desktop app
//   only" (scenarios "Inside Orca", "Command line"); docs/design.md "Each plugin",
//   Claude Code (off unless CLAUDE_CODE_ENTRYPOINT is claude-desktop; off when
//   Orca's variables are present; the check comes before the database is
//   opened; when off the tool server lists no tools and the hooks print
//   nothing). The PreToolUse hook chatHook (scripts/chat.js),
//   chatIdentity and the PostToolUse hook toolHook (scripts/tool.js) are off
//   in the same cases.
//
// Each off case runs on a home that IS set up, with store.db holding a friend
// and a current notice, and no -wal/-shm. store.db is made unreadable
// during the call, so anything that opens it fails; afterwards every file under
// home is compared with before.
// A waiter that is off ends "at once": with the clock held (helpers
// holdClock), it settles with no clock advance at all (2027-01-01: this
// replaced a check of the real time it took).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  plugin, makeHome, holdStore, startServer, envOf, childEnv, ON_ENV, OFF_ENVS,
  promptInput, stopInput, toolInput, snapshot, assertNoWal, withLockedStore,
  fakeGoogle, mcpStreams, mcpClient, certs, TOKENS, QUIET_MAILROOM,
  within, runBin, storeFile, preToolInput, postToolInput, failedToolInput, whoamiAs,
  holdClock, atOnce,
} from './helpers.js';

const T = { timeout: 20_000 };
const PARENT = 80001;

// A set-up home with a current notice; every store connection closed.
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

const denyWorthy = (home) => toolInput('Read', { file_path: path.join(home, '.heyfleet', 'claude-code', 'identity.json') }, home);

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
        env: envOf(ctx.home, variant), home: ctx.home, input, output,
        pubsub, tokens: TOKENS, certs, mailroom: QUIET_MAILROOM,
      });
      try {
        assert.equal(result.on, false);
        const init = await client.initialize();
        assert.equal(init.result.serverInfo.name, 'heyfleet');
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
    holdClock(t);
    // Its own pollMs is 60000: with no clock advance it settles only if it
    // does not wait at all.
    const value = await untouched(ctx, () =>
      atOnce(
        waiter({ env: envOf(ctx.home, variant), home: ctx.home, input: stopInput('chat-1'), parentPid: PARENT, selfPid: 82001, isAlive: () => true, pollMs: 60_000 }),
        'the waiter',
      ),
    );
    assert.deepEqual(value, { code: 0, stderr: '' });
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

  // The PreToolUse hook that gives a call its chat's ticket.
  test(`off (${name}): chatHook prints nothing (no ticket) and creates nothing under home`, T, async (t) => {
    const { chatHook } = await plugin();
    const ctx = await offHome(t);
    const out = await untouched(ctx, () => chatHook({ env: envOf(ctx.home, variant), home: ctx.home, input: preToolInput('chat-1', 'whoami', { bot: 'kq' }) }));
    assert.equal(out, '');
  });

  // The PostToolUse hook after each tool call (2026-12-29).
  test(`off (${name}): toolHook prints nothing and creates nothing under home`, T, async (t) => {
    const { toolHook } = await plugin();
    assert.equal(typeof toolHook, 'function', 'plugin.js exports toolHook');
    const ctx = await offHome(t);
    const out = await untouched(ctx, () => toolHook({ env: envOf(ctx.home, variant), home: ctx.home, input: postToolInput('chat-1') }));
    assert.equal(out, '');
  });

  // The same hook after a tool that failed (PostToolUseFailure, 2026-12-29).
  test(`off (${name}): toolHook after a failed tool prints nothing and creates nothing under home`, T, async (t) => {
    const { toolHook } = await plugin();
    assert.equal(typeof toolHook, 'function', 'plugin.js exports toolHook');
    const ctx = await offHome(t);
    const out = await untouched(ctx, () => toolHook({ env: envOf(ctx.home, variant), home: ctx.home, input: failedToolInput('chat-1') }));
    assert.equal(out, '');
  });
}

// ============================================================ off, with a chat that holds an identity

// The chat holds kq/home, set with whoami through the hook while on.
test('off: with a chat holding kq/home and a notice stored, no entry point hints, wakes, issues a ticket or claims', T, async (t) => {
  const { promptHook, waiter, guardHook, chatIdentity, chatHook } = await plugin();
  const ctx = makeHome(t, { prefix: 'issue15-off-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await db.put({ wake: true });
  await srv.end();
  holdClock(t);

  for (const [name, variant] of OFF_ENVS) {
    const env = envOf(ctx.home, variant);
    assert.equal(await chatIdentity({ env, home: ctx.home, input: promptInput('chat-1') }), null, `${name}: chatIdentity`);
    assert.equal(await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: PARENT, isAlive: () => true }), '', `${name}: promptHook`);
    // Its own pollMs is 60000: with no clock advance it settles only if it
    // does not wait at all.
    const value = await atOnce(
      waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: PARENT, selfPid: 82001, isAlive: () => true, pollMs: 60_000 }),
      `${name}: waiter`,
    );
    assert.deepEqual(value, { code: 0, stderr: '' }, `${name}: waiter`);
    assert.equal(await guardHook({ env, home: ctx.home, input: denyWorthy(ctx.home) }), '', `${name}: guardHook`);
    assert.equal(await chatHook({ env, home: ctx.home, input: preToolInput('chat-2', 'whoami', { bot: 'kq' }) }), '', `${name}: chatHook`);
  }
  assert.deepEqual(db.announced(), [], 'nothing claimed');
  assert.deepEqual(await chatIdentity({ env: envOf(ctx.home, ON_ENV), home: ctx.home, input: promptInput('chat-1') }), { bot: 'kq', name: 'home' }, 'chat-1 still holds kq/home');
});

// ============================================================ the scripts/ entry points, in child processes

for (const [name, variant] of OFF_ENVS) {
  test(`off (${name}): scripts/server.js lists no tools, exits 0 when stdin ends, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    await untouched(ctx, async () => {
      const child = runBin(t, 'server', { env: childEnv(ctx.home, variant) });
      const client = mcpClient(child.proc.stdin, child.proc.stdout, { timeoutMs: 5000 });
      try {
        const init = await client.initialize();
        assert.equal(init.result.serverInfo.name, 'heyfleet');
        assert.deepEqual((await client.request('tools/list')).result.tools, []);
      } catch (error) {
        error.message += `\nstderr: ${child.stderr}`;
        throw error;
      }
      child.proc.stdin.end();
      const { code, signal } = await within(child.exited, 5000, 'scripts/server.js to exit');
      assert.equal(signal, null);
      assert.equal(code, 0, `exit code; stderr: ${child.stderr}`);
      assert.deepEqual(client.checkOnlyJsonLines(), [], 'only MCP on stdout');
    });
  });

  test(`off (${name}): scripts/prompt.js prints nothing, exits 0, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'prompt', { env: childEnv(ctx.home, variant), input: promptInput('chat-1', ctx.home) }).done, 5000, 'scripts/prompt.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  });

  test(`off (${name}): scripts/waiter.js exits 0 at once with nothing on stderr, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'waiter', { env: childEnv(ctx.home, variant), input: stopInput('chat-1', ctx.home) }).done, 5000, 'scripts/waiter.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stderr: r.stderr, stdout: r.stdout }, { code: 0, signal: null, stderr: '', stdout: '' });
  });

  test(`off (${name}): scripts/guard.js prints nothing for a call into ~/.heyfleet, exits 0, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'guard', { env: childEnv(ctx.home, variant), input: denyWorthy(ctx.home) }).done, 5000, 'scripts/guard.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  });

  test(`off (${name}): scripts/chat.js prints nothing, exits 0, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'chat', { env: childEnv(ctx.home, variant), input: preToolInput('chat-1', 'whoami', { bot: 'kq' }, ctx.home) }).done, 5000, 'scripts/chat.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  });

  test(`off (${name}): scripts/tool.js prints nothing, exits 0, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'tool', { env: childEnv(ctx.home, variant), input: postToolInput('chat-1', { cwd: ctx.home }) }).done, 5000, 'scripts/tool.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  });

  test(`off (${name}): scripts/tool.js after a failed tool prints nothing, exits 0, and creates nothing under home`, T, async (t) => {
    const ctx = await offHome(t);
    const r = await untouched(ctx, () =>
      within(runBin(t, 'tool', { env: childEnv(ctx.home, variant), input: failedToolInput('chat-1', { cwd: ctx.home }) }).done, 5000, 'scripts/tool.js'),
    );
    assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout }, { code: 0, signal: null, stdout: '' }, `stderr: ${r.stderr}`);
  });
}

// The off check also covers a home where store.db does not exist yet: nothing
// is made there either.
test('off: no entry point creates .heyfleet in a home that has none', T, async (t) => {
  const { runToolServer, promptHook, waiter, guardHook, chatIdentity, chatHook } = await plugin();
  const ctx = makeHome(t, { prefix: 'issue15-off-', friend: false });
  fs.rmSync(path.join(ctx.home, '.heyfleet'), { recursive: true });
  const env = envOf(ctx.home, { CLAUDE_CODE_ENTRYPOINT: 'orca', ORCA_AGENT_SESSION_ID: 'x' });
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 5000 });
  const result = await runToolServer({ env, home: ctx.home, input, output, pubsub: fakeGoogle().client('x'), tokens: TOKENS, certs, mailroom: QUIET_MAILROOM });
  await client.initialize();
  client.end();
  await within(result.closed, 5000, 'closed');
  await promptHook({ env, home: ctx.home, input: promptInput('chat-1'), parentPid: PARENT, isAlive: () => true });
  await within(waiter({ env, home: ctx.home, input: stopInput('chat-1'), parentPid: PARENT, selfPid: 82001, isAlive: () => true }), 3000, 'waiter');
  await guardHook({ env, home: ctx.home, input: denyWorthy(ctx.home) });
  await chatIdentity({ env, home: ctx.home, input: promptInput('chat-1') });
  await chatHook({ env, home: ctx.home, input: preToolInput('chat-1', 'whoami', { bot: 'kq' }) });
  assert.deepEqual(fs.readdirSync(ctx.home), [], 'home is still empty');
  assert.equal(fs.existsSync(storeFile(ctx.home)), false);
});

// The same for the PostToolUse hook (2026-12-29), on and off: a home with no
// .heyfleet gets none.
test('toolHook creates no .heyfleet in a home that has none, off or on', T, async (t) => {
  const { toolHook } = await plugin();
  assert.equal(typeof toolHook, 'function', 'plugin.js exports toolHook');
  const ctx = makeHome(t, { prefix: 'issue15-off-', friend: false });
  fs.rmSync(path.join(ctx.home, '.heyfleet'), { recursive: true });
  for (const env of [envOf(ctx.home, { CLAUDE_CODE_ENTRYPOINT: 'orca', ORCA_AGENT_SESSION_ID: 'x' }), envOf(ctx.home, ON_ENV)]) {
    assert.equal(await toolHook({ env, home: ctx.home, input: postToolInput('chat-1') }), '');
  }
  assert.deepEqual(fs.readdirSync(ctx.home), [], 'home is still empty');
});

// ============================================================ the switch before stdin

// The switch is checked before the input is read:
// off, each hook exits 0 at once, printing nothing, while its stdin stays
// open (no EOF is ever sent here).
for (const [name, variant] of OFF_ENVS) {
  for (const bin of ['prompt', 'guard', 'waiter', 'chat', 'tool']) {
    test(`off (${name}): scripts/${bin}.js exits 0 at once with stdin still open, printing nothing`, T, async (t) => {
      const ctx = await offHome(t);
      const r = await untouched(ctx, async () => {
        const child = runBin(t, bin, { env: childEnv(ctx.home, variant) }); // stdin is never written or ended
        return within(child.done, 3000, `scripts/${bin}.js to exit with stdin open`);
      });
      assert.deepEqual({ code: r.code, signal: r.signal, stdout: r.stdout, stderr: r.stderr }, { code: 0, signal: null, stdout: '', stderr: '' });
    });
  }
}
