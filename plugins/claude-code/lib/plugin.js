// The Claude Code plugin of agent-msg (issue 15; design.md "Each plugin":
// Claude Code, and the Claude Code row of the wake table with the normative
// rules under it).
//
// On only in the Claude desktop app: CLAUDE_CODE_ENTRYPOINT is claude-desktop
// and no ORCA_ variable is set. Orca copies the owner's enabled plugins into
// its own Claude profiles, so this check is what keeps the plugin out of Orca
// chats (spike, task 2). Every entry point checks it first, before it opens
// the store or writes anything.
//
// Which chat is which bot: a PostToolUse hook records the chat's session id
// to the bot named by a successful agent-msg tool call (whoami, inbox, send).
// A later successful call naming another bot replaces it, and the change is
// logged. A bound chat is hinted and woken only for its own bot. An unbound
// chat is never woken; at a prompt it gets one line per bot with news.
//
// The hint hook and the waiter share one per-chat claim (core/notices.js
// claimAnnouncements, chat = the hook's session_id), so a notice is hinted at
// most once per chat, however it was announced.

import fs from 'node:fs';
import path from 'node:path';
import { agentMsgDir, IDENTITY_FILE } from '../core/identity.js';
import { openStore, inTransaction } from '../core/store.js';
import { claimAnnouncements } from '../core/notices.js';
import { startToolServer } from '../core/tool-server.js';
import { serveMcp } from '../core/mcp.js';

export const HARNESS = 'claude-code';
const BOT = /^[a-z0-9-]{1,32}$/;
const WAITER_KEY = (chat) => `claude-code/waiter/${chat}`;
const SESSION_KEY = (chat) => `claude-code/session/${chat}`;
const DENY_REASON =
  '~/.agent-msg holds the agent-msg keys and store; do not read or change it. Use the agent-msg tools (whoami, send, inbox, friends) instead.';

export function pluginOn(env = {}) {
  if (env.CLAUDE_CODE_ENTRYPOINT !== 'claude-desktop') return false;
  return !Object.keys(env).some((name) => name.startsWith('ORCA_'));
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// The store, only when setup has made the identity, its config and the store.
function openIfSetUp(home) {
  const dir = agentMsgDir(HARNESS, { home });
  for (const file of [IDENTITY_FILE, 'config.json', 'store.db']) {
    if (!fs.existsSync(path.join(dir, file))) return null;
  }
  return openStore(path.join(dir, 'store.db'));
}

function withStore(home, fn) {
  const store = openIfSetUp(home);
  if (!store) return null;
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function readJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function chatOf(input) {
  const chat = input?.session_id;
  return typeof chat === 'string' && chat !== '' ? chat : null;
}

const clockOf = (now) => (typeof now === 'function' ? now : typeof now === 'number' ? () => now : Date.now);

// The bot this session is bound to, or null. Read it inside the claim
// transaction, so a rebind cannot land between the read and the claim.
function sessionBot(store, chat) {
  const bot = store.getState(SESSION_KEY(chat));
  return bot && BOT.test(bot) ? bot : null;
}

// Bots with an unread notice, for an unbound chat's hint; claimAnnouncements
// checks each one again (unexpired, from a friend).
function botsWithUnread(store) {
  return store.db
    .prepare(`SELECT DISTINCT to_bot AS bot FROM messages WHERE kind = 'notice' AND state = 'unread' ORDER BY to_bot`)
    .all()
    .map((row) => row.bot)
    .filter((bot) => typeof bot === 'string' && BOT.test(bot));
}

function namedBot(name, args) {
  const bot = name === 'send' ? args.from : name === 'whoami' || name === 'inbox' ? args.bot : undefined;
  return typeof bot === 'string' && BOT.test(bot) ? bot : null;
}

export async function runToolServer({ env, home, input, output, parentPid, serverPid, ...rest } = {}) {
  if (!pluginOn(env)) {
    const served = serveMcp({ input, output, server: { name: 'agent-msg', version: '0.0.0' }, tools: [] });
    return { on: false, closed: served.closed };
  }
  const server = await startToolServer({ ...rest, harness: HARNESS, home, input, output });
  return { on: true, closed: server.closed };
}

const TOOL = /^mcp__.*agent-msg.*__(whoami|send|inbox)$/;

// A tool result that marks an error: `isError`, or an error item in its content.
function failed(response) {
  if (response == null) return false;
  if (typeof response !== 'object') return false;
  if (response.isError === true) return true;
  const items = Array.isArray(response) ? response : Array.isArray(response.content) ? response.content : [];
  return items.some((item) => item && typeof item === 'object' && item.isError === true);
}

export function bindHook({ env, home, input } = {}) {
  if (!pluginOn(env)) return '';
  const chat = chatOf(input);
  const match = typeof input?.tool_name === 'string' ? TOOL.exec(input.tool_name) : null;
  if (!chat || !match || failed(input.tool_response)) return '';
  const bot = namedBot(match[1], input.tool_input ?? {});
  if (!bot) return '';
  const old = withStore(home, (store) =>
    inTransaction(store, () => {
      const before = sessionBot(store, chat);
      if (before !== bot) store.setState(SESSION_KEY(chat), bot);
      return before;
    }),
  );
  if (old && old !== bot) {
    const line = `${new Date().toISOString()} ${chat} ${old} -> ${bot}`;
    try {
      fs.appendFileSync(path.join(agentMsgDir(HARNESS, { home }), 'bindings.log'), `${line}\n`, { mode: 0o600 });
    } catch {
      // the log is a record only; the binding is already stored
    }
  }
  return '';
}

export function boundBot({ env, home, input } = {}) {
  if (!pluginOn(env)) return null;
  const chat = chatOf(input);
  if (!chat) return null;
  return withStore(home, (store) => sessionBot(store, chat));
}

export function promptHook({ env, home, input, now } = {}) {
  if (!pluginOn(env)) return '';
  const chat = chatOf(input);
  if (!chat) return '';
  // The bot is read under the same write lock as the claim.
  const hint = withStore(home, (store) =>
    inTransaction(store, () => {
      const clock = clockOf(now);
      const bot = sessionBot(store, chat);
      if (bot) return claimAnnouncements(store, { bot, chat, clock }).hint;
      // Unbound: one line per bot with news, each claimed for this chat.
      const lines = botsWithUnread(store)
        .map((each) => claimAnnouncements(store, { bot: each, chat, clock }).hint)
        .filter(Boolean);
      return lines.length ? lines.join('\n') : null;
    }),
  );
  if (!hint) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: hint } });
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

export async function waiter({
  env,
  home,
  input,
  parentPid,
  selfPid = process.pid,
  isAlive = pidAlive,
  pollMs = 1000,
  lifetimeMs = 86_340_000,
  signal,
  now,
} = {}) {
  const quiet = { code: 0, stderr: '' };
  if (!pluginOn(env)) return quiet;
  const chat = chatOf(input);
  if (!chat) return quiet;
  const store = openIfSetUp(home);
  if (!store) return quiet;
  const key = WAITER_KEY(chat);
  const clock = clockOf(now);
  try {
    // One waiter per chat: arm only when no live waiter is recorded.
    const armed = inTransaction(store, () => {
      if (!sessionBot(store, chat)) return false;
      const record = readJson(store.getState(key));
      if (record && record.pid !== selfPid && isAlive(record.pid)) return false;
      store.setState(key, JSON.stringify({ pid: selfPid }));
      return true;
    });
    if (!armed) return quiet;
    try {
      const deadline = Date.now() + lifetimeMs;
      while (!signal?.aborted && Date.now() < deadline) {
        // One short transaction per look: the chat's process, the bot and the
        // claim, all under the same write lock. A wake-on claim also claims
        // the bot's other current notices for this chat: the hint counts
        // them, so none is hinted again at a later prompt.
        const look = inTransaction(store, () => {
          if (!isAlive(parentPid)) return { gone: true };
          const bot = sessionBot(store, chat);
          if (!bot) return { gone: true };
          const woke = claimAnnouncements(store, { bot, chat, clock, wakeOnly: true });
          if (!woke.hint) return {};
          claimAnnouncements(store, { bot, chat, clock });
          return { hint: woke.hint };
        });
        if (look.gone) break;
        if (look.hint) return { code: 2, stderr: `${look.hint}\n` };
        await sleep(Math.max(0, Math.min(pollMs, deadline - Date.now())), signal);
      }
      return quiet;
    } finally {
      try {
        inTransaction(store, () => {
          const record = readJson(store.getState(key));
          if (record?.pid === selfPid) store.db.prepare('DELETE FROM state WHERE key = ?').run(key);
        });
      } catch {
        // the next waiter checks whether this one is alive anyway
      }
    }
  } finally {
    store.close();
  }
}

// ------------------------------------------------------------ the deny rule

const FILE_FIELDS = {
  Read: ['file_path'],
  Write: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
};

// A path as the tool would use it: `~` is home, a relative path is read from `base`.
function resolvePath(home, base, value) {
  if (value === '~' || value.startsWith('~/')) return path.resolve(path.join(home, value.slice(1)));
  return path.resolve(base, value);
}

function insideStore(home, resolved) {
  const root = path.join(home, '.agent-msg');
  return resolved === root || resolved.startsWith(root + path.sep);
}

const given = (value) => typeof value === 'string' && value !== '';

function touchesStore(home, tool, args, cwd) {
  const base = given(cwd) ? cwd : home;
  if (tool === 'Grep' || tool === 'Glob') {
    // The search folder is `path`, else the working folder.
    const dir = resolvePath(home, base, given(args.path) ? args.path : base);
    if (insideStore(home, dir)) return true;
    return tool === 'Glob' && given(args.pattern) && insideStore(home, resolvePath(home, dir, args.pattern));
  }
  return (FILE_FIELDS[tool] ?? []).some((field) => given(args[field]) && insideStore(home, resolvePath(home, base, args[field])));
}

// `.agent-msg` as a whole path segment: after a slash, a quote or ~, and
// followed by the end, a slash, a quote or a space; not `.agent-msg-spike`,
// not the command word `agent-msg`.
const SHELL_SEGMENT = /(^|[\/"'~\s=:])\.agent-msg(?![A-Za-z0-9._-])/;

export function guardHook({ env, home, input } = {}) {
  if (!pluginOn(env)) return '';
  const tool = input?.tool_name;
  const args = input?.tool_input ?? {};
  let touches = false;
  if (tool === 'Bash') touches = typeof args.command === 'string' && SHELL_SEGMENT.test(args.command);
  else touches = touchesStore(home, tool, args, input?.cwd);
  if (!touches) return '';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_REASON },
  });
}
