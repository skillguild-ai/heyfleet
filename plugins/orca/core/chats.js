// A chat's identity, and which chat a notice is for (docs/design.md "Chat
// identity, routing and reply-to"; spec identity-and-friends "A chat's
// identity, set once with whoami" and message-delivery "Routing on the
// receiving side").
//
// The table `chats` maps a harness's own chat id to one pair (bot, chat
// name). At most one chat holds a pair, and a chat holds one pair at most. It
// stays in the identity's store on this machine: nothing here is published.
//
// Which chat calls a tool comes only from the harness: a hook that sees the
// calling chat issues a one-time ticket for it and puts the ticket into the
// call's input; the tool server redeems it. A call with no ticket that
// redeems counts as from a chat with no identity.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { inTransaction } from './store.js';

const NAME = /^[a-z0-9-]{1,32}$/;
export const HOME = 'home';
export const DEFAULT_FALLBACK = 'main';
export const TICKET_LIFETIME_MS = 60 * 60 * 1000;

export const isName = (value) => typeof value === 'string' && NAME.test(value);

// The fallback name recorded in a parsed config object: `fallback`, else null.
export function fallbackFromConfig(config) {
  if (!config || typeof config !== 'object') return null;
  return isName(config.fallback) ? config.fallback : null;
}

// The fallback name for an identity folder: `fallback` in config.json, else
// `main`. Every reader in core and the plugins uses this function.
export function readFallback(dir) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    return fallbackFromConfig(config) ?? DEFAULT_FALLBACK;
  } catch {
    return DEFAULT_FALLBACK;
  }
}

// The fallback name as it is now: a long-lived process is given a function
// that reads the current setting, so its hints, wakes and reads agree with
// the hooks after setup changes it. A string is used as it is.
export function currentFallback(fallback) {
  const resolved = typeof fallback === 'function' ? fallback() : fallback;
  return typeof resolved === 'string' && resolved !== '' ? resolved : DEFAULT_FALLBACK;
}

function needChat(chat) {
  if (typeof chat !== 'string' || chat === '') throw new TypeError('chat must be a non-empty string');
}

export function chatIdentity(store, chat) {
  if (typeof chat !== 'string' || chat === '') return null;
  const row = store.db.prepare('SELECT bot, name FROM chats WHERE chat_id = ?').get(chat);
  return row ? { bot: row.bot, name: row.name } : null;
}

// Sets the calling chat's pair, once. A pair another chat holds moves here,
// and the move is logged in one line.
export function setChat(store, { chat, bot, name = HOME, now = Date.now(), log = () => {} } = {}) {
  needChat(chat);
  if (!isName(bot)) throw new TypeError('bot must match [a-z0-9-]{1,32}');
  if (!isName(name)) throw new TypeError('chat name must match [a-z0-9-]{1,32}');
  const outcome = inTransaction(store, () => {
    const held = chatIdentity(store, chat);
    if (held) return { status: held.bot === bot && held.name === name ? 'same' : 'refused', moved: null, since: null };
    // The row of the chat that held the pair is read in the transaction that
    // deletes it: its set_at is since when that chat held it (2026-12-25).
    const other = store.db.prepare('SELECT chat_id, set_at FROM chats WHERE bot = ? AND name = ?').get(bot, name);
    if (other) store.db.prepare('DELETE FROM chats WHERE chat_id = ?').run(other.chat_id);
    store.db.prepare('INSERT INTO chats (chat_id, bot, name, set_at) VALUES (?, ?, ?, ?)').run(chat, bot, name, now);
    return { status: 'set', moved: other ? other.chat_id : null, since: other ? Number(other.set_at) : null };
  });
  if (outcome.moved !== null) {
    try {
      log(`${new Date(now).toISOString()} ${bot}/${name} moved from chat ${outcome.moved} to chat ${chat}`);
    } catch {
      // the log is a record only; the move is stored
    }
  }
  return outcome;
}

// Frees a held (bot, name) binding in one transaction, clearing stale Claude
// Code process metadata while preserving pending wake/waiter rows, friends,
// keys, config, and message records (2026-12-31). When not nested in an outer
// transaction, logs the free line after commit; an outer caller logs logLine
// only after its own transaction commits.
export function freeChat(
  store,
  { bot, name = HOME, expectedChat = null, rejectHomeKey = false, now = Date.now(), log = () => {} } = {},
) {
  if (!isName(bot)) throw new TypeError('bot must match [a-z0-9-]{1,32}');
  if (!isName(name)) throw new TypeError('chat name must match [a-z0-9-]{1,32}');
  const nested = store.db.isTransaction;
  const outcome = inTransaction(store, () => {
    const row = store.db.prepare('SELECT chat_id, set_at FROM chats WHERE bot = ? AND name = ?').get(bot, name);
    if (!row) return { status: 'not-held', chat: null, since: null };
    const since = Number(row.set_at);
    if (rejectHomeKey && row.chat_id.startsWith('orca-home:')) {
      return { status: 'home-chat', chat: row.chat_id, since };
    }
    if (expectedChat !== null && row.chat_id !== expectedChat) {
      return { status: 'changed', chat: row.chat_id, since };
    }
    store.db.prepare('DELETE FROM chats WHERE chat_id = ?').run(row.chat_id);
    store.db.prepare('DELETE FROM state WHERE key = ?').run(CLAUDE_CHAT_KEY(row.chat_id));
    return {
      status: 'freed',
      chat: row.chat_id,
      since,
      logLine: `${new Date(now).toISOString()} ${bot}/${name} freed from chat ${row.chat_id}`,
    };
  });
  if (!nested && outcome.status === 'freed') {
    try {
      log(outcome.logLine);
    } catch {
      // the log is a record only; the free is stored
    }
  }
  return outcome;
}

// The last line of chats.log that moves or frees a pair from `chat`, as
// { kind: 'moved', at, bot, name, to } or { kind: 'freed', at, bot, name },
// or null. A line counts only when it is exactly the form setChat or freeChat
// writes: the ISO time, the pair, the words, and chat ids of the shape below;
// a CR before the line's end is dropped. Any other line, such as a damaged or
// half-written one, is skipped, so that nothing of it reaches an answer
// (2026-12-25, extended for freed lines 2026-12-31).
const CHAT_ID = '[A-Za-z0-9._:@-]{1,200}';
const MOVE_LINE = new RegExp(
  `^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z) ([a-z0-9-]{1,32})/([a-z0-9-]{1,32}) moved from chat (${CHAT_ID}) to chat (${CHAT_ID})$`,
);
const FREE_LINE = new RegExp(
  `^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z) ([a-z0-9-]{1,32})/([a-z0-9-]{1,32}) freed from chat (${CHAT_ID})$`,
);
export function lastChatLoss(text, chat) {
  if (typeof text !== 'string' || typeof chat !== 'string' || chat === '') return null;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    const moved = MOVE_LINE.exec(line);
    if (moved && moved[4] === chat) {
      const at = Date.parse(moved[1]);
      if (!Number.isFinite(at) || new Date(at).toISOString() !== moved[1]) continue;
      return { kind: 'moved', at, bot: moved[2], name: moved[3], to: moved[5] };
    }
    const freed = FREE_LINE.exec(line);
    if (freed && freed[4] === chat) {
      const at = Date.parse(freed[1]);
      if (!Number.isFinite(at) || new Date(at).toISOString() !== freed[1]) continue;
      return { kind: 'freed', at, bot: freed[2], name: freed[3] };
    }
  }
  return null;
}

export function lastMoveAway(text, chat) {
  const loss = lastChatLoss(text, chat);
  if (loss?.kind !== 'moved') return null;
  return { at: loss.at, bot: loss.bot, name: loss.name, to: loss.to };
}

const holder = (store, bot, name) =>
  store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get(bot, name)?.chat_id ?? null;

// The chat a notice for (name, chat name) goes to: the named chat, else the
// name's home, else the fallback's home, else none.
export function routeChat(store, { bot, chat = '', fallback } = {}) {
  if (typeof chat === 'string' && chat !== '') {
    const named = holder(store, bot, chat);
    if (named) return { chat: named, via: 'named' };
  }
  const home = holder(store, bot, HOME);
  if (home) return { chat: home, via: 'home' };
  const fb = holder(store, currentFallback(fallback), HOME);
  if (fb) return { chat: fb, via: 'fallback' };
  return { chat: null, via: null };
}

// The same routing as one SQL expression over a messages row `m`, for the
// queries in notices.js. :fallback is bound by the caller.
export const ROUTE_SQL = `COALESCE(
  (SELECT c.chat_id FROM chats c WHERE c.bot = m.to_bot AND c.name = m.to_chat AND m.to_chat <> ''),
  (SELECT c.chat_id FROM chats c WHERE c.bot = m.to_bot AND c.name = '${HOME}'),
  (SELECT c.chat_id FROM chats c WHERE c.bot = :fallback AND c.name = '${HOME}'))`;

export function issueTicket(store, { chat, now = Date.now() } = {}) {
  needChat(chat);
  const ticket = randomBytes(16).toString('hex');
  inTransaction(store, () => {
    store.db.prepare('DELETE FROM tickets WHERE created <= ?').run(now - TICKET_LIFETIME_MS);
    store.db.prepare('INSERT INTO tickets (ticket, chat_id, created) VALUES (?, ?, ?)').run(ticket, chat, now);
  });
  return ticket;
}

// The chat of a ticket issued in the last hour, used once.
export function redeemTicket(store, ticket, { now = Date.now() } = {}) {
  if (typeof ticket !== 'string' || ticket === '') return null;
  return inTransaction(store, () => {
    const row = store.db.prepare('DELETE FROM tickets WHERE ticket = ? RETURNING chat_id, created').get(ticket);
    if (!row || now - row.created >= TICKET_LIFETIME_MS) return null;
    return row.chat_id;
  });
}

// State keys and records written by the Claude Code plugin and read by the
// Orca plugin's reopener (docs/design.md "Reopening a stopped Claude Code home
// chat when the Mac is idle"). Stored format is unchanged:
// - claude-code/waiter/<chat>: { pid, until }
// - claude-code/chat/<chat>:   { pid, local }
export const CLAUDE_WAITER_KEY = (chat) => `claude-code/waiter/${chat}`;
export const CLAUDE_CHAT_KEY = (chat) => `claude-code/chat/${chat}`;

function readStateObject(store, key) {
  const raw = store.getState(key);
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function readClaudeWaiter(store, chat) {
  const record = readStateObject(store, CLAUDE_WAITER_KEY(chat));
  if (!record || !Number.isInteger(record.pid)) return null;
  return { pid: record.pid, until: Number.isFinite(record.until) ? record.until : null };
}

// A waiter's process is gone by a minute after its `until` at the latest: the
// hook's time limit ends it. So a process that still has that number then is
// another program (2026-12-23). A record with no `until` tells nothing.
export const WAITER_ENDING_MS = 60_000;
export const claudeWaiterOver = ({ until }, now = Date.now()) => until !== null && now - until > WAITER_ENDING_MS;

export function writeClaudeWaiter(store, chat, { pid, until }) {
  store.setState(CLAUDE_WAITER_KEY(chat), JSON.stringify({ pid, until }));
}

export function clearClaudeWaiter(store, chat, pid) {
  const record = readClaudeWaiter(store, chat);
  if (record?.pid === pid) store.db.prepare('DELETE FROM state WHERE key = ?').run(CLAUDE_WAITER_KEY(chat));
}

export function readClaudeChat(store, chat) {
  const record = readStateObject(store, CLAUDE_CHAT_KEY(chat));
  if (!record || !Number.isInteger(record.pid)) return null;
  return { pid: record.pid, local: typeof record.local === 'string' ? record.local : null };
}

export function writeClaudeChat(store, chat, { pid, local = null }) {
  store.setState(
    CLAUDE_CHAT_KEY(chat),
    JSON.stringify({ pid, local: typeof local === 'string' && local !== '' ? local : null }),
  );
}
