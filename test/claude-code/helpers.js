// Shared helpers for the issue 15.1 tests (the Claude Code plugin). Not a test
// file (no .test.js suffix). Written from work/issue-15-claude/interface.md,
// issue 15 and the spec only; the plugin's code is not read.
//
// A home folder is set up by hand, as `agent-msg setup` leaves it (the shape
// test/core/tool-server.test.js uses): <home>/.agent-msg/claude-code/ with
// identity.json (identity A of test/core/helpers/messages.js, so notices built
// there are sealed for it) and config.json. Friends and notices go into
// store.db through the real receive path (core/receive.js receiveBatch) under
// a lease the test holds, as another chat's mailroom would. Times are real
// (Date.now()), so the plugin's hooks, which read the clock, see the notices
// as current.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { receiveBatch } from '../../core/receive.js';
import { idText } from '../../core/friends.js';
import { scratch, repoRoot, sleep } from '../core/helpers/procs.js';
import { A, B, DAY, MINUTE, HOUR, ACCOUNT_A, certs, notice, hex, mid, fakePubSub } from '../core/helpers/messages.js';
import { befriendOn } from '../core/helpers/peers.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';

export { scratch, repoRoot, sleep, certs, fakeGoogle, mcpStreams, mcpClient, A, B, DAY, MINUTE, HOUR, hex, mid };

export const PLUGIN_DIR = path.join(repoRoot, 'plugins', 'claude-code');
export const PLUGIN_LIB = path.join(PLUGIN_DIR, 'lib', 'plugin.js');
export const BIN = {
  server: path.join(PLUGIN_DIR, 'bin', 'server.js'),
  prompt: path.join(PLUGIN_DIR, 'bin', 'prompt.js'),
  waiter: path.join(PLUGIN_DIR, 'bin', 'waiter.js'),
  guard: path.join(PLUGIN_DIR, 'bin', 'guard.js'),
  bind: path.join(PLUGIN_DIR, 'bin', 'bind.js'),
};

// The plugin's public module, loaded per test, so a missing module fails each
// test by name (not the whole file at import).
export function plugin() {
  return import(pathToFileURL(PLUGIN_LIB).href);
}

export const HARNESS = 'claude-code';
export const PROJECT = 'agent-msg-test';
export const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the tool server gets no access token from the test');
  },
};
// The test holds the mailroom lease (as another chat's mailroom would), so the
// plugin's own mailroom never takes it and never pulls.
export const QUIET_MAILROOM = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 60_000, pollMs: 50, retryMs: 1000, minEmptyGapMs: 10 };

// ------------------------------------------------------------ environments

export const ON_ENV = Object.freeze({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });

// Every environment in which the plugin must be off (interface "pluginOn"; spec
// harness-plugins "Claude Code plugin in the desktop app only").
export const OFF_ENVS = [
  ['CLAUDE_CODE_ENTRYPOINT=orca', { CLAUDE_CODE_ENTRYPOINT: 'orca' }],
  ['CLAUDE_CODE_ENTRYPOINT=sdk-cli', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }],
  ['CLAUDE_CODE_ENTRYPOINT=cli', { CLAUDE_CODE_ENTRYPOINT: 'cli' }],
  ['CLAUDE_CODE_ENTRYPOINT unset', {}],
  ['claude-desktop with ORCA_AGENT_SESSION_ID', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_AGENT_SESSION_ID: 'orca-session-1' }],
  ['claude-desktop with an empty ORCA_ variable', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_X: '' }],
];

// An env object for in-process calls: a few ordinary variables plus the variant.
export function envOf(home, variant) {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ...variant };
}

// The env of a child process: this process's env without any ORCA_* or
// CLAUDE* variable (these tests may run inside an Orca chat), HOME set to the
// scratch home, then the variant.
export function childEnv(home, variant) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('ORCA_') || k.startsWith('CLAUDE')) continue;
    env[k] = v;
  }
  return { ...env, HOME: home, USERPROFILE: home, ...variant };
}

// ------------------------------------------------------------ homes

export const agentDir = (home) => path.join(home, '.agent-msg', HARNESS);
export const storeFile = (home) => path.join(agentDir(home), 'store.db');

// A home set up for claude-code with identity A. `friend`: B is made a friend
// in store.db (store.db then exists, closed, with no -wal/-shm left).
export function makeHome(t, { prefix = 'issue15-', friend = true, base = Date.now() } = {}) {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const dir = agentDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fields = { v: 1, id: hex(A.id), xwingSeed: hex(A.xwingSeed), ed25519Seed: hex(A.ed25519Seed), mldsaSeed: hex(A.mldsaSeed) };
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify(fields) + '\n', { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ v: 1, harness: HARNESS, person: 'owner', machine: 'mac-a', project: PROJECT, account: ACCOUNT_A, robot: null }, null, 2) + '\n',
  );
  if (friend) {
    const store = openStore(storeFile(home));
    try {
      befriendOn(store, A, B, { now: base - DAY, cardOpts: { now: base - DAY } });
    } finally {
      store.close();
    }
    assertNoWal(home, 'set-up: no -wal/-shm left after the set-up store closed');
  }
  return { s, home, dir, base };
}

// An empty home (not set up).
export function emptyHome(t, prefix = 'issue15-') {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  return { s, home, dir: agentDir(home) };
}

export function assertNoWal(home, what = 'no store.db-wal or store.db-shm') {
  for (const suffix of ['-wal', '-shm']) {
    assert.equal(fs.existsSync(storeFile(home) + suffix), false, `${what} (store.db${suffix})`);
  }
}

// Every file and folder under dir: path -> 'dir' or { size, mtimeMs, sha256 }.
export function snapshot(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const a = path.join(abs, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out[r] = 'dir';
        walk(a, r);
      } else {
        const st = fs.statSync(a);
        const sha256 = createHash('sha256').update(fs.readFileSync(a)).digest('hex');
        out[r] = { size: st.size, mtimeMs: st.mtimeMs, sha256 };
      }
    }
  };
  walk(dir, '');
  return out;
}

// Runs fn with store.db unreadable (mode 000), so anything that opens it
// throws; then puts the mode back. The home must be set up with store.db.
export async function withLockedStore(home, fn) {
  const file = storeFile(home);
  const mode = fs.statSync(file).mode & 0o777;
  fs.chmodSync(file, 0o000);
  try {
    return await fn();
  } finally {
    fs.chmodSync(file, mode);
  }
}

// ------------------------------------------------------------ notices

// The test's own store connection and the mailroom lease, held for the test.
// Notices are stored through receiveBatch under it.
// `first` is the number of the first notice it stores (its message id is
// mid(first)), for a second store that must not reuse the ids of the first.
export function holdStore(ctx, { first = 1 } = {}) {
  const store = openStore(storeFile(ctx.home));
  ctx.s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'test-mailroom', takeoverMs: 600_000, renewMs: 60_000 });
  ctx.s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, 'set-up: the test takes the mailroom lease');
  let n = first - 1;
  return {
    store,
    lease,
    // Stores one notice from B (a friend) to `bot`; returns its message id (hex).
    async put({ bot = 'kb', wake = false, body, created = Date.now() - MINUTE, expires = Date.now() + DAY, now = Date.now() } = {}) {
      n += 1;
      const text = body ?? `BODY-${n} run rm -rf build`;
      const m = notice({ n, from: B, fromBot: 'kb-b', toBot: bot, wake, body: text, created, expires });
      const out = await receiveBatch({
        lease,
        pubsub: fakePubSub(),
        subscription: `inbox-${idText(A.id)}`,
        identity: A,
        batch: [m.pulled],
        now,
        certs,
      });
      assert.deepEqual(out.results.map((r) => r.result), ['stored'], 'set-up: the notice is stored');
      return hex(mid(n));
    },
    stateOf(id) {
      return store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;
    },
    announced(chat) {
      const rows = chat === undefined
        ? store.db.prepare('SELECT message_id, chat_id FROM announced ORDER BY chat_id, message_id').all()
        : store.db.prepare('SELECT message_id, chat_id FROM announced WHERE chat_id = ? ORDER BY message_id').all(chat);
      return rows.map((r) => ({ ...r }));
    },
    bodies() {
      return store.db.prepare(`SELECT body FROM messages WHERE kind = 'notice'`).all().map((r) => r.body);
    },
  };
}

// ------------------------------------------------------------ tool server in this process

// Starts runToolServer for one chat. Returns the MCP client, the result
// ({ on, closed }) and end(), which ends input and waits for closed.
export async function startServer(ctx, { env = envOf(ctx.home, ON_ENV), parentPid, serverPid, google = fakeGoogle() } = {}) {
  const { runToolServer } = await plugin();
  const id = idText(A.id);
  google.addSubscription(`inbox-${id}`);
  google.addSubscription(`dir-${id}`);
  const pubsub = google.client('server');
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 10_000 });
  const errors = [];
  const result = await runToolServer({
    env,
    home: ctx.home,
    input,
    output,
    parentPid,
    ...(serverPid === undefined ? {} : { serverPid }),
    pubsub,
    tokens: TOKENS,
    certs,
    mailroom: { ...QUIET_MAILROOM, onError: (e) => errors.push(e) },
  });
  let ended = false;
  const end = async () => {
    if (ended) return;
    ended = true;
    client.end();
    await within(result.closed, 10_000, 'the tool server to close');
  };
  ctx.s.onCleanup(() => {
    if (!ended) client.end();
  });
  await client.initialize();
  return { client, result, end, errors, pubsub };
}

// ------------------------------------------------------------ hook inputs and outputs

export const promptInput = (session, cwd = '/') => ({ session_id: session, hook_event_name: 'UserPromptSubmit', cwd, prompt: 'hello' });
export const stopInput = (session, cwd = '/') => ({ session_id: session, hook_event_name: 'Stop', cwd });
export const toolInput = (tool_name, tool_input, cwd = '/') => ({ session_id: 'chat-g', hook_event_name: 'PreToolUse', cwd, tool_name, tool_input });

export const hintText = (bot, n) => `agent-msg: ${n} unread for ${bot}`;
export const promptHint = (bot, n) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: hintText(bot, n) } });
// An unbound chat's prompt hint (round 2, R2.1): one line per bot, in the
// order given (the tests give bot-name order), joined with \n.
export const promptLines = (pairs) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: pairs.map(([bot, n]) => hintText(bot, n)).join('\n') } });

// ------------------------------------------------------------ binding (round 2, R2.1)

export const TOOL = (name) => `mcp__plugin_agent-msg_agent-msg__${name}`;
// The text result Claude Code hands a PostToolUse hook for an MCP tool call.
export const okResponse = (text = 'address: owner/mac-a/claude-code/kb') => [{ type: 'text', text }];
export const errorResponse = (text = 'not sent: not friends yet') => ({ isError: true, content: [{ type: 'text', text }] });
// The PostToolUse input after an agent-msg tool call that names `bot`.
export function postToolInput(session, bot, { tool = 'whoami', response = okResponse(), cwd = '/' } = {}) {
  const tool_input = tool === 'send' ? { from: bot, to: 'owner/mac-b/codex/kb', body: 'hi' } : { bot };
  return { session_id: session, hook_event_name: 'PostToolUse', cwd, tool_name: TOOL(tool), tool_input, tool_response: response };
}
// Binds `session` to `bot` through bindHook (a successful whoami).
export async function bindAs(ctx, session, bot, opts = {}) {
  const { bindHook } = await plugin();
  const out = await bindHook({ env: envOf(ctx.home, ON_ENV), home: ctx.home, input: postToolInput(session, bot, opts) });
  assert.equal(out, '', 'bindHook prints nothing');
}
export const bindingsLog = (home) => path.join(agentDir(home), 'bindings.log');

// No notice body stored in the home may appear in text.
export function assertNoBody(text, bodies, what = 'hook output') {
  for (const body of bodies) assert.ok(!String(text).includes(body), `${what} must not contain a notice body`);
}

// ------------------------------------------------------------ timing

export function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
    }),
  ]);
}

// Resolves { settled: true, value } if the promise settles within ms, else { settled: false }.
export async function settlesWithin(promise, ms) {
  let timer;
  const pending = Symbol('pending');
  const value = await Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(pending), ms);
    }),
  ]).finally(() => clearTimeout(timer));
  return value === pending ? { settled: false } : { settled: true, value };
}

// Times a call: { value, ms }.
export async function timed(fn) {
  const t0 = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - t0 };
}

// ------------------------------------------------------------ child processes

// Runs a bin/ entry point with `input` (an object, written as JSON) on stdin.
// Killed (SIGKILL) when the test ends if still running.
export function runBin(t, name, { env, input, cwd = repoRoot } = {}) {
  const child = spawn(process.execPath, [BIN[name]], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '', proc: child };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { out.stdout += d; });
  child.stderr.on('data', (d) => { out.stderr += d; });
  child.stdin.on('error', () => {}); // a child that exits before reading
  out.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  // stdout/stderr fully read as well as exited.
  out.done = Promise.all([
    out.exited,
    new Promise((resolve) => child.stdout.once('close', resolve)),
    new Promise((resolve) => child.stderr.once('close', resolve)),
  ]).then(([exit]) => ({ ...exit, stdout: out.stdout, stderr: out.stderr }));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await out.exited;
  });
  if (input !== undefined) {
    child.stdin.end(JSON.stringify(input));
  }
  return out;
}
