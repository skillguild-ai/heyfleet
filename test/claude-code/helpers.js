// Shared helpers for the tests of the Claude Code plugin. Not a test
// file (no .test.js suffix). Written from the spec only; the plugin's code is
// not read.
//
// A home folder is set up by hand, as `heyfleet setup` leaves it (the shape
// test/core/tool-server.test.js uses): <home>/.heyfleet/claude-code/ with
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
import { scratch, repoRoot, sleep, waitFor } from '../core/helpers/procs.js';
import { A, B, DAY, MINUTE, HOUR, ACCOUNT_A, certs, notice, hex, mid, fakePubSub } from '../core/helpers/messages.js';
import { befriendOn } from '../core/helpers/peers.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';

export { scratch, repoRoot, sleep, waitFor, certs, fakeGoogle, mcpStreams, mcpClient, A, B, DAY, MINUTE, HOUR, hex, mid };

export const PLUGIN_DIR = path.join(repoRoot, 'plugins', 'claude-code');
export const PLUGIN_LIB = path.join(PLUGIN_DIR, 'lib', 'plugin.js');
export const BIN = {
  server: path.join(PLUGIN_DIR, 'scripts', 'server.js'),
  prompt: path.join(PLUGIN_DIR, 'scripts', 'prompt.js'),
  waiter: path.join(PLUGIN_DIR, 'scripts', 'waiter.js'),
  guard: path.join(PLUGIN_DIR, 'scripts', 'guard.js'),
  chat: path.join(PLUGIN_DIR, 'scripts', 'chat.js'),
  tool: path.join(PLUGIN_DIR, 'scripts', 'tool.js'),
};

// The plugin's public module, loaded per test, so a missing module fails each
// test by name (not the whole file at import).
export function plugin() {
  return import(pathToFileURL(PLUGIN_LIB).href);
}

export const HARNESS = 'claude-code';
export const PROJECT = 'heyfleet-test';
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

// Every environment in which the plugin must be off (pluginOn; spec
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

export const agentDir = (home) => path.join(home, '.heyfleet', HARNESS);
export const storeFile = (home) => path.join(agentDir(home), 'store.db');

// A home set up for claude-code with identity A. `friend`: B is made a friend
// in store.db (store.db then exists, closed, with no -wal/-shm left).
// `config`: extra config.json fields (such as `fallback`).
export function makeHome(t, { prefix = 'issue15-', friend = true, base = Date.now(), config = {} } = {}) {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const dir = agentDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fields = { v: 1, id: hex(A.id), xwingSeed: hex(A.xwingSeed), ed25519Seed: hex(A.ed25519Seed), mldsaSeed: hex(A.mldsaSeed) };
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify(fields) + '\n', { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ v: 1, harness: HARNESS, person: 'owner', machine: 'mac-a', project: PROJECT, account: ACCOUNT_A, robot: null, ...config }, null, 2) + '\n',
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
    // Stores one notice from B (a friend) to `bot` (and chat name `chat`,
    // '' = none); returns its message id (hex). `replyTo`: the
    // notice's reply-to address (the helper's default when not given).
    async put({ bot = 'kq', chat = '', replyTo, wake = false, body, created = Date.now() - MINUTE, expires = Date.now() + DAY, now = Date.now() } = {}) {
      n += 1;
      const text = body ?? `BODY-${n} run rm -rf build`;
      const m = notice({ n, from: B, fromBot: 'kq-b', toBot: bot, toChat: chat, ...(replyTo === undefined ? {} : { replyTo }), wake, body: text, created, expires });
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
export async function startServer(ctx, { env = envOf(ctx.home, ON_ENV), google = fakeGoogle() } = {}) {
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
    pubsub,
    tokens: TOKENS,
    certs,
    mailroom: { ...QUIET_MAILROOM, onError: (e) => errors.push(e) },
  });
  let ended = false;
  const close = (timers) => {
    if (!ended) {
      ended = true;
      client.end();
    }
    return within(result.closed, 10_000, 'the tool server to close', timers);
  };
  const end = () => close(globalThis);
  // The scratch folder goes only once the tool server has closed its store:
  // Windows refuses to remove a file that is still open (2027-01-01). The
  // limit is on the real timer, since a test that holds the clock still holds
  // it while its after-hooks run.
  ctx.s.onCleanup(() => close(REAL_TIMERS));
  await client.initialize();
  return { client, result, end, errors, pubsub };
}

// ------------------------------------------------------------ hook inputs and outputs

export const promptInput = (session, cwd = '/') => ({ session_id: session, hook_event_name: 'UserPromptSubmit', cwd, prompt: 'hello' });
export const stopInput = (session, cwd = '/') => ({ session_id: session, hook_event_name: 'Stop', cwd });
export const toolInput = (tool_name, tool_input, cwd = '/') => ({ session_id: 'chat-g', hook_event_name: 'PreToolUse', cwd, tool_name, tool_input });

export const hintText = (bot, n) => `heyfleet: ${n} unread for ${bot}`;
export const promptHint = (bot, n) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: hintText(bot, n) } });

// The PostToolUse input Claude Code gives a hook after a tool call. No
// session_id when `session` is undefined.
export function postToolInput(session, { cwd = '/', tool_name = 'Bash', tool_input = { command: 'ls' }, tool_response = { stdout: 'a\nb\n', stderr: '', interrupted: false } } = {}) {
  const input = { hook_event_name: 'PostToolUse', cwd, tool_name, tool_input, tool_response, transcript_path: '/nowhere/transcript.jsonl' };
  if (session !== undefined) input.session_id = session;
  return input;
}
// What the PostToolUse hook prints when it tells: the fixed hint as
// additionalContext, and nothing else.
export const toolHint = (bot, n) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: hintText(bot, n) } });

// The PostToolUseFailure input Claude Code gives a hook after a tool that
// started and failed: tool_name and tool_input as for PostToolUse, `error`
// instead of tool_response (Claude Code's hook documentation, read
// 2026-12-29). No session_id when `session` is undefined.
export function failedToolInput(session, { cwd = '/', tool_name = 'Bash', tool_input = { command: 'npm test' }, error = 'Command failed with exit code 1', is_interrupt = false } = {}) {
  const input = { hook_event_name: 'PostToolUseFailure', cwd, tool_name, tool_input, error, is_interrupt, duration_ms: 1200, transcript_path: '/nowhere/transcript.jsonl' };
  if (session !== undefined) input.session_id = session;
  return input;
}
// What the hook prints after a failed tool when it tells.
export const failureHint = (bot, n) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: hintText(bot, n) } });

// A subagent's tool call: the parent's session_id, with agent_id and
// agent_type (Claude Code's hook documentation, read 2026-12-29).
export const inSubagent = (input, agent_id = 'agent-7f3a', agent_type = 'Explore') => ({ ...input, agent_id, agent_type });

// ------------------------------------------------------------ chat identity

// Only whoami with a bot sets a chat's identity; the tool
// server learns the calling chat from a ticket that the PreToolUse hook
// chatHook puts into the call's input as chat_ticket.

export const TOOL = (name) => `mcp__plugin_heyfleet_heyfleet__${name}`;
export const HEX32 = /^[0-9a-f]{32}$/;
export const PREFIX = 'owner/mac-a/claude-code'; // makeHome's person/machine/harness
export const chatsLog = (home) => path.join(agentDir(home), 'chats.log');

// The PreToolUse input Claude Code gives a hook for a tool call. A bare
// lowercase `tool` (whoami, send, inbox, friends) is the plugin's tool;
// anything else is taken as the full tool name. No session_id when
// `session` is undefined.
export function preToolInput(session, tool, toolInput = {}, cwd = '/') {
  const tool_name = /^[a-z]+$/.test(tool) ? TOOL(tool) : tool;
  const input = { hook_event_name: 'PreToolUse', cwd, tool_name, tool_input: toolInput, tool_use_id: 'toolu_01' };
  if (session !== undefined) input.session_id = session;
  return input;
}

// Runs chatHook for a call of `tool` with `args` in `session`; checks the
// shape of its output and returns updatedInput.
export async function hooked(ctx, session, tool, args = {}, { env = envOf(ctx.home, ON_ENV) } = {}) {
  const { chatHook } = await plugin();
  const out = await chatHook({ env, home: ctx.home, input: preToolInput(session, tool, args) });
  assert.equal(typeof out, 'string', 'chatHook gives a string');
  assert.notEqual(out, '', `chatHook prints the PreToolUse JSON for ${tool} in ${session}`);
  const parsed = JSON.parse(out);
  assert.equal(parsed.hookSpecificOutput?.hookEventName, 'PreToolUse');
  const updated = parsed.hookSpecificOutput.updatedInput;
  assert.equal(typeof updated, 'object');
  assert.match(String(updated.chat_ticket), HEX32, 'a ticket of 32 lowercase hex');
  return updated;
}

// A tool call from `session` as Claude Code makes it: the PreToolUse hook,
// then the call with the hook's updatedInput. Resolves the tools/call result.
export async function callAs(ctx, srv, session, tool, args = {}) {
  return srv.client.call(tool, await hooked(ctx, session, tool, args));
}
export const textOf = (result) => result.content.map((c) => c.text).join('');
export async function textAs(ctx, srv, session, tool, args = {}) {
  return textOf(await callAs(ctx, srv, session, tool, args));
}

// The identity of `session` as chatIdentity reports it ({ bot, name } | null).
export async function identityOf(ctx, session) {
  const { chatIdentity } = await plugin();
  return chatIdentity({ env: envOf(ctx.home, ON_ENV), home: ctx.home, input: promptInput(session) });
}

// Sets `session`'s identity with whoami through the hook and the tool server,
// and checks it took.
export async function whoamiAs(ctx, srv, session, bot, name) {
  const args = name === undefined ? { bot } : { bot, chat: name };
  const text = await textAs(ctx, srv, session, 'whoami', args);
  assert.deepEqual(await identityOf(ctx, session), { bot, name: name ?? 'home' }, `set-up: ${session} holds ${bot}/${name ?? 'home'} (whoami said: ${text})`);
  return text;
}

// No notice body stored in the home may appear in text.
export function assertNoBody(text, bodies, what = 'hook output') {
  for (const body of bodies) assert.ok(!String(text).includes(body), `${what} must not contain a notice body`);
}

// ------------------------------------------------------------ timing

// The real setTimeout and clearTimeout, kept before any test puts the timers on
// its own clock (holdClock).
const REAL_TIMERS = { setTimeout, clearTimeout };

// `timers`: whose setTimeout limits the wait; by default this process's, which
// a held clock holds too.
export function within(promise, ms, what, timers = globalThis) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => timers.clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = timers.setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
    }),
  ]);
}

// Times a call: { value, ms }. Under the test's clock (holdClock) it reads
// that clock, as home-listening.test.js does; on the real clock no result may
// depend on it.
export async function timed(fn) {
  const t0 = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - t0 };
}

// ------------------------------------------------------------ the test's clock

// Turns of the event loop: setImmediate stays real under Node's mock timers.
export const turn = () => new Promise((resolve) => setImmediate(resolve));
export async function turnsUntil(cond, max = 5000) {
  for (let i = 0; i < max && !cond(); i += 1) await turn();
  return cond();
}

// Puts Date and setTimeout of this process on a clock that only the test moves
// (Node's mock timers; put back when the test ends), so nothing a waiter does
// depends on how long the process stands still. End the tool server first, so
// that only the waiters' timers are on it. within() gets no timeout from this
// clock; look at follow() and atOnce() instead.
export function holdClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
}

// Moves that clock by ms, in steps of at most `step` with turns of the event
// loop after each, so that a waiter polling every `step` ms makes every look.
export async function advance(t, ms, step = ms) {
  for (let left = ms; left > 0; left -= step) {
    t.mock.timers.tick(Math.min(step, left));
    for (let i = 0; i < 20; i += 1) await turn();
  }
}

// What a promise gave so far, without waiting for it.
export function follow(promise) {
  const seen = { settled: false };
  promise.then(
    (value) => Object.assign(seen, { settled: true, value }),
    (error) => Object.assign(seen, { settled: true, error }),
  );
  return seen;
}

// What a promise gives "at once", with the clock held: it must settle with no
// clock advance at all, only turns of the event loop. A waiter that waited
// for even one of its polls would not settle, whatever its pollMs
// (2027-01-01: this replaced a check of the real time it took).
export async function atOnce(promise, what) {
  const seen = follow(promise);
  assert.ok(await turnsUntil(() => seen.settled), `${what}: at once, with no clock advance`);
  if (seen.error) throw seen.error;
  return seen.value;
}

// What a followed promise gives when it ends with no clock advance, only turns
// of the event loop (as after an abort): it must end with `expected`, not with
// another value and not with an error (2027-01-01: a check of `settled` alone
// let a promise that rejected pass, since follow() marks that settled too).
export async function settlesTo(seen, expected, what) {
  assert.ok(await turnsUntil(() => seen.settled), what);
  assert.deepEqual(seen, { settled: true, value: expected }, what);
}

// Moves the clock over the last `ms` that a followed waiter should wait: it must
// still wait 1 ms before the end of them, and end with the last. Returns what
// it gave.
export async function endsIn(t, seen, ms, step) {
  await advance(t, ms - 1, step);
  assert.deepEqual(seen, { settled: false }, 'the waiter still waits 1 ms before it should end');
  await advance(t, 1);
  assert.ok(seen.settled, 'the waiter ended when it should');
  if (seen.error) throw seen.error;
  return seen.value;
}

// ------------------------------------------------------------ child processes

// Runs a scripts/ entry point with `input` (an object, written as JSON) on stdin.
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
