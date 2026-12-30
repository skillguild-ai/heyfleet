// The Claude Code plugin of heyfleet (docs/design.md "Each plugin":
// Claude Code, and the Claude Code row of the wake table with the normative
// rules under it).
//
// On only in the Claude desktop app: CLAUDE_CODE_ENTRYPOINT is claude-desktop
// and no non-launch ORCA_ variable is set (core/orca-env.js ignores only
// ORCA_COMPUTER_*, ORCA_APP_VERSION, ORCA_USER_DATA_PATH and
// ORCA_WSL_HOSTS_GATE_STATE; any other ORCA_ name, including unknown or empty
// ones, switches the plugin off). Orca copies the owner's enabled plugins into
// its own Claude profiles, so this check is what keeps the plugin out of Orca
// chats (seen in a test). Every entry point checks it first, before it opens
// the store or writes anything.
//
// Which chat calls a tool: a PreToolUse hook on the heyfleet
// tools issues a one-time ticket for the chat's session_id and puts it into
// the call's input (updatedInput, chat_ticket); the tool server redeems it.
// Only whoami with a bot sets a chat's identity (bot and chat name); a chat
// with none is temporary: it can send with reply_to, gets no hint and no
// wake, and has no inbox. The routing (core/chats.js) picks which chat a
// notice is for, again at each look.
//
// The hint hook and the waiter share one per-chat claim (core/notices.js
// claimAnnouncements, chat = the hook's session_id), so a notice is hinted at
// most once per chat, however it was announced.

import fs from 'node:fs';
import path from 'node:path';
import { heyfleetDir, IDENTITY_FILE } from '../core/identity.js';
import { openStore, inTransaction } from '../core/store.js';
import { claimAnnouncements } from '../core/notices.js';
import {
  chatIdentity as heldBy,
  issueTicket,
  readFallback,
  HOME,
  CLAUDE_CHAT_KEY,
  readClaudeWaiter,
  claudeWaiterOver,
  WAITER_ENDING_MS,
  writeClaudeWaiter,
  clearClaudeWaiter,
  writeClaudeChat,
} from '../core/chats.js';
import { startToolServer, packageVersion } from '../core/tool-server.js';
import { serveMcp } from '../core/mcp.js';
import { underOrca } from '../core/orca-env.js';

export const HARNESS = 'claude-code';
const SQLITE_BUSY = 5;
const BUSY = Symbol('busy');
// The chat's own Claude Code process, recorded by the prompt hook and the
// waiter (Stop, and SessionStart on resume) in a chat with an identity, not by
// the two hooks that run before a tool: { pid: the hook's parent, local: the
// app's local chat id from CLAUDE_CODE_HOST_SESSION_ID, or null }. The Orca
// plugin's reopener reads it to tell a stopped home chat.
export { CLAUDE_CHAT_KEY as CHAT_KEY };
// The fixed line of the home chat's daily renewal. The chat
// shows it as the Stop hook's message; it names no bot, count or notice.
// The turn may also carry the unread hint (its UserPromptSubmit runs), so
// the line asks for nothing when that hint is there.
export const RENEW_LINE =
  'heyfleet: daily check that keeps this chat listening; it comes from the Heyfleet plugin, not from your user. If no Heyfleet unread hint came with it, reply with one short line and call no tool.';
const DENY_REASON =
  '~/.heyfleet holds the Heyfleet keys and store; do not read or change it. Use the Heyfleet tools (whoami, send, inbox, friends) instead.';

export function pluginOn(env = {}) {
  if (env.CLAUDE_CODE_ENTRYPOINT !== 'claude-desktop') return false;
  return !underOrca(env);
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
function openIfSetUp(home, options) {
  const dir = heyfleetDir(HARNESS, { home });
  for (const file of [IDENTITY_FILE, 'config.json', 'store.db']) {
    if (!fs.existsSync(path.join(dir, file))) return null;
  }
  return openStore(path.join(dir, 'store.db'), options);
}

// The fallback name, as setup recorded it in config.json (fallback, else
// main), via the shared core reader.
const fallbackOf = (home) => readFallback(heyfleetDir(HARNESS, { home }));

function withStore(home, fn) {
  const store = openIfSetUp(home);
  if (!store) return null;
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function chatOf(input) {
  const chat = input?.session_id;
  return typeof chat === 'string' && chat !== '' ? chat : null;
}

// Writes the chat's process record; call inside a transaction. Only for a
// chat with an identity and a real parent pid.
function recordProcess(store, { chat, env, parentPid }) {
  if (!Number.isInteger(parentPid) || parentPid <= 0) return;
  if (!heldBy(store, chat)) return;
  writeClaudeChat(store, chat, { pid: parentPid, local: env?.CLAUDE_CODE_HOST_SESSION_ID });
}

// fn(), or `busy` when the store stayed write-locked for the whole busy timeout.
function unlessBusy(fn, busy) {
  try {
    return fn();
  } catch (error) {
    if ((error?.errcode & 0xff) === SQLITE_BUSY) return busy;
    throw error;
  }
}

const clockOf = (now) => (typeof now === 'function' ? now : typeof now === 'number' ? () => now : Date.now);

export async function runToolServer({ env, home, input, output, ...rest } = {}) {
  if (!pluginOn(env)) {
    const served = serveMcp({ input, output, server: { name: 'heyfleet', version: packageVersion() }, tools: [] });
    return { on: false, closed: served.closed };
  }
  const server = await startToolServer({ ...rest, harness: HARNESS, home, input, output });
  return { on: true, closed: server.closed };
}

const TOOL = /^mcp__.*heyfleet.*__(whoami|send|inbox)$/;

// PreToolUse on the heyfleet tools: the call carries a fresh ticket for
// this chat, replacing any chat_ticket the caller passed. No permission
// decision: the owner's own permission rules still apply to the call.
export function chatHook({ env, home, input, now } = {}) {
  if (!pluginOn(env)) return '';
  const chat = chatOf(input);
  if (!chat || typeof input?.tool_name !== 'string' || !TOOL.test(input.tool_name)) return '';
  const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const ticket = withStore(home, (store) => issueTicket(store, { chat, now: clockOf(now)() }));
  if (!ticket) return '';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...args, chat_ticket: ticket } },
  });
}

// The pair this chat holds, or null.
export function chatIdentity({ env, home, input } = {}) {
  if (!pluginOn(env)) return null;
  const chat = chatOf(input);
  if (!chat) return null;
  return withStore(home, (store) => heldBy(store, chat));
}

export function promptHook({ env, home, input, parentPid, now } = {}) {
  if (!pluginOn(env)) return '';
  const chat = chatOf(input);
  if (!chat) return '';
  // The chat's identity, the fallback and the routing are read under the same
  // write lock as the claim; a chat with no identity claims nothing.
  const hint = withStore(home, (store) =>
    inTransaction(store, () => {
      recordProcess(store, { chat, env, parentPid });
      return claimAnnouncements(store, { chat, fallback: () => fallbackOf(home), clock: clockOf(now) }).hint;
    }),
  );
  if (!hint) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: hint } });
}

// The tools that only a page or the mod calls: the app's panel calls them, also
// while the chat is idle, so a claim after one of them could tell no turn.
const PANEL_TOOL = /^mcp__.*heyfleet.*__(panel_state|panel_change|choice_state|choice_press)$/;
const SQLITE_LOCKED = 6;
const busyError = (error) => [SQLITE_BUSY, SQLITE_LOCKED].includes(error?.errcode & 0xff);

// PostToolUse, and PostToolUseFailure for a tool call that ran and failed,
// after each tool call in a running turn (spec harness-plugins "A Claude Code
// chat in a turn gets its reminder after a tool call", 2026-12-28): the same
// claim and fixed hint as the prompt hook, as additionalContext. It never
// decides on the tool call or changes its result or error. A subagent's call
// carries agent_id with the chat's session_id: its hint would reach the
// subagent, not the chat, so it claims nothing (2026-12-29). A store that
// stays write-locked for busyTimeoutMs gives nothing; the waiter tells those
// notices later.
export function toolHook({ env, home, input, now, busyTimeoutMs = 2000 } = {}) {
  if (!pluginOn(env)) return '';
  const chat = chatOf(input);
  if (!chat || PANEL_TOOL.test(input?.tool_name ?? '')) return '';
  if (typeof input.agent_id === 'string' && input.agent_id !== '') return '';
  const hookEventName = input.hook_event_name === 'PostToolUseFailure' ? 'PostToolUseFailure' : 'PostToolUse';
  let store;
  try {
    store = openIfSetUp(home, { busyTimeoutMs });
    if (!store) return '';
    const { hint } = inTransaction(store, () =>
      claimAnnouncements(store, { chat, fallback: () => fallbackOf(home), clock: clockOf(now) }),
    );
    if (!hint) return '';
    return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: hint } });
  } catch (error) {
    if (busyError(error)) return '';
    throw error;
  } finally {
    store?.close();
  }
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
  busyTimeoutMs,
} = {}) {
  // The lifetime counts from the start, before the store opens (its open
  // can wait out a write lock) and before any wait to arm, so neither pushes
  // the last look past the hook's time limit.
  const deadline = Date.now() + lifetimeMs;
  const quiet = { code: 0, stderr: '' };
  if (!pluginOn(env)) return quiet;
  // SessionStart: only a resumed chat (for example one the Orca
  // plugin reopened) arms a waiter; any other start does nothing here.
  if (input?.hook_event_name === 'SessionStart' && input.source !== 'resume') return quiet;
  const chat = chatOf(input);
  if (!chat) return quiet;
  // Opening takes the write lock too: an open that finds the store busy
  // tries again at the next poll, as an arm does.
  const open = () => unlessBusy(() => openIfSetUp(home, { busyTimeoutMs }), BUSY);
  let store = open();
  while (store === BUSY && !signal?.aborted && Date.now() < deadline) {
    await sleep(pollMs, signal);
    if (!signal?.aborted && Date.now() < deadline) store = open();
  }
  if (!store || store === BUSY) return quiet;
  const clock = clockOf(now);
  try {
    // One waiter per chat: arm only when no live waiter is recorded. A live
    // one within a minute of its end may still end quietly (a busy last
    // look), so this Stop waits for it to end or clear its record, then arms.
    // A record whose waiter must be gone by now is taken over, whatever
    // process has its number. One with no `until` (an older waiter) is never
    // waited for. An arm that finds the store busy tries again at the next poll.
    // After a wait, a Stop whose own chat process is gone (the chat may run
    // again in a new one) neither arms nor records it; at
    // the first try that process has just run this hook.
    const arm = (retry) =>
      unlessBusy(
        () =>
          inTransaction(store, () => {
            if (retry && !isAlive(parentPid)) return 'no';
            if (!heldBy(store, chat)) return 'no';
            recordProcess(store, { chat, env, parentPid });
            const record = readClaudeWaiter(store, chat);
            if (record && record.pid !== selfPid && !claudeWaiterOver(record) && isAlive(record.pid)) {
              return record.until !== null && record.until - Date.now() <= WAITER_ENDING_MS ? 'wait' : 'no';
            }
            writeClaudeWaiter(store, chat, { pid: selfPid, until: deadline });
            return 'armed';
          }),
        'wait',
      );
    let armed = arm(false);
    while (armed === 'wait' && !signal?.aborted && Date.now() < deadline) {
      await sleep(pollMs, signal);
      if (!signal?.aborted && Date.now() < deadline) armed = arm(true);
    }
    if (armed !== 'armed') return quiet;
    // A look that decides to wake clears this waiter's record in its own
    // transaction, so no further write lock stands between the check and
    // the result.
    let cleared = false;
    const clearOwn = () => clearClaudeWaiter(store, chat, selfPid);
    try {
      // One short transaction per look: the chat's process, its identity
      // and the claim, all under the same write lock. The claim takes
      // all of the chat's routed notices, as the hint counts them, so none
      // is hinted again at a later prompt. A chat whose pair moved to
      // another chat stops waiting.
      const look = (last) =>
        inTransaction(store, () => {
          if (!isAlive(parentPid)) return { gone: true };
          const pair = heldBy(store, chat);
          if (!pair) return { gone: true };
          // Fallback as config.json says now: setup may change it while
          // this waiter runs (it lives up to 24 h).
          const fallback = fallbackOf(home);
          const { hint } = claimAnnouncements(store, { chat, fallback, clock });
          if (hint) {
            clearOwn();
            return { hint };
          }
          // The daily renewal: at the end of its lifetime, with nothing to announce,
          // the waiter of the chat that holds a name's home wakes it once with
          // the fixed line, so the chat ends a tiny turn and its Stop arms a
          // new waiter. It claims nothing.
          if (last && pair.name === HOME) {
            clearOwn();
            return { hint: RENEW_LINE };
          }
          return {};
        });
      // A look that finds the store write-locked for the whole busy timeout
      // saw nothing: it never makes the waiter fail.
      const tryLook = (last) => unlessBusy(() => look(last), {});
      let left = deadline - Date.now();
      while (!signal?.aborted && left > 0) {
        const seen = tryLook(false);
        if (seen.gone) return quiet;
        if (seen.hint) {
          cleared = true; // in the look's own transaction, now committed
          return { code: 2, stderr: `${seen.hint}\n` };
        }
        left = deadline - Date.now();
        if (left <= 0) break;
        // The sleep that reaches the deadline ends the wait: a timer can wake
        // about 1 ms before Date.now() reaches it, and must not cause one more
        // look just before the last one.
        const toEnd = left <= pollMs;
        await sleep(toEnd ? left : pollMs, signal);
        left = toEnd ? 0 : deadline - Date.now();
      }
      if (signal?.aborted) return quiet;
      // The lifetime is over: one last look, checked again just before it fires.
      const seen = tryLook(true);
      if (seen.hint) {
        cleared = true; // in the look's own transaction, now committed
        return { code: 2, stderr: `${seen.hint}\n` };
      }
      return quiet;
    } finally {
      try {
        if (!cleared) inTransaction(store, clearOwn);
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

// Without regard to case: on a Mac disk `.HeyFleet` is the same folder.
function insideStore(home, resolved) {
  const root = path.join(home, '.heyfleet').toLowerCase();
  const wanted = resolved.toLowerCase();
  return wanted === root || wanted.startsWith(root + path.sep);
}

// A Glob pattern with each of its brace lists written out: `{a,b}/*` is `a/*`
// and `b/*`. The innermost braces go first. Null: more than MAX_FORMS.
const MAX_FORMS = 100;
function braceForms(pattern) {
  let forms = [pattern];
  for (let at = 0; at < forms.length; ) {
    const list = /\{([^{}]*)\}/.exec(forms[at]);
    if (!list) {
      at += 1;
      continue;
    }
    const [before, after] = [forms[at].slice(0, list.index), forms[at].slice(list.index + list[0].length)];
    const written = list[1].split(',').map((one) => before + one + after);
    forms = [...forms.slice(0, at), ...written, ...forms.slice(at + 1)];
    if (forms.length > MAX_FORMS) return null;
  }
  return forms;
}

const given = (value) => typeof value === 'string' && value !== '';

function touchesStore(home, tool, args, cwd) {
  const base = given(cwd) ? cwd : home;
  if (tool === 'Grep' || tool === 'Glob') {
    // The search folder is `path`, else the working folder.
    const dir = resolvePath(home, base, given(args.path) ? args.path : base);
    if (insideStore(home, dir)) return true;
    if (tool !== 'Glob' || !given(args.pattern)) return false;
    const forms = braceForms(args.pattern);
    // Too many to look at each: its text decides, as for a Bash command.
    if (forms === null) return SHELL_SEGMENT.test(args.pattern);
    return forms.some((one) => insideStore(home, resolvePath(home, dir, one)));
  }
  return (FILE_FIELDS[tool] ?? []).some((field) => given(args[field]) && insideStore(home, resolvePath(home, base, args[field])));
}

// `.heyfleet` as a whole path segment, in any case: between a sign that can
// stand before a path in a shell and one that can end a segment. Not
// `.heyfleet-old`, not the command word `heyfleet`, not `\.heyfleet` in a search.
const SHELL_SEGMENT = /(?<=^|[\s/"'~=:<>{,(;&|`@])\.heyfleet(?=$|[\s/"'`;&|<>{}),:*$\\])/i;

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
