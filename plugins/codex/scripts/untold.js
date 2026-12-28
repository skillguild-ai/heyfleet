// The lines that the Codex mailroom's background process owes the app's log
// (spec harness-plugins "Codex plugin in the Codex app", the scenario "A wake
// fails while no chat with the plugin is loaded"; maintainer, 2026-12-27).
//
// The background process cannot write to the app's log: only a tool server's
// standard error reaches it. So for a wake that failed, may have failed or
// lost the lease, and for a chat that could not be opened, the process keeps
// one state row per notice and chat, UNTOLD_PREFIX + `<message>:<chat>`, with
// only { kind, at }. The next Codex tool server that runs writes the line,
// with the waker's text, to its standard error, once, and deletes the rows
// right after the write. A row UNTOLD_MAX_AGE_MS old is deleted with no line,
// by a tool server or by the background process.

import { inTransaction } from '../core/store.js';
import { chatIdentity } from '../core/chats.js';

export const UNTOLD_PREFIX = 'codex-untold:';
export const UNTOLD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // the longest lifetime of a notice
export const UNTOLD_KINDS = ['not-queued', 'unknown', 'lost-before', 'lost-in-flight', 'not-opened'];

const NO_NAME = 'a name it no longer holds';

const LINES = {
  'not-queued': (bot, chat) => `heyfleet: wake for ${bot} not queued to chat ${chat}; the hint shows at its next prompt`,
  unknown: (bot, chat) => `heyfleet: wake for ${bot} in chat ${chat} may not have been queued; its notices stay unread for inbox`,
  'lost-before': (bot, chat) =>
    `heyfleet: lease lost before the wake for ${bot} was queued to chat ${chat}; nothing queued, nothing changed, this round stops; its notices stay unread for inbox`,
  'lost-in-flight': (bot, chat) =>
    `heyfleet: lease lost while the wake for ${bot} was being queued to chat ${chat}; it may have been queued; nothing changed, this round stops`,
  'not-opened': (bot, chat) => `heyfleet: chat ${chat} could not be opened; its queued wake starts once the chat is open`,
};

export function untoldLine(kind, { bot, chat } = {}) {
  const line = Object.hasOwn(LINES, kind) ? LINES[kind] : null;
  if (!line) throw new TypeError(`unknown kind of wake outcome: ${kind}`);
  return line(bot, chat);
}

const isText = (value) => typeof value === 'string' && value !== '';
const old = (at, now, maxAgeMs) => Math.abs(now - at) >= maxAgeMs;

function rows(store) {
  // `_` and `%` are LIKE wildcards; the prefix holds neither, and the key is
  // checked again below.
  const found = store.db.prepare('SELECT key, value FROM state WHERE key LIKE ? ORDER BY key').all(`${UNTOLD_PREFIX}%`);
  const list = [];
  for (const { key, value } of found) {
    if (!key.startsWith(UNTOLD_PREFIX)) continue;
    const rest = key.slice(UNTOLD_PREFIX.length);
    const cut = rest.lastIndexOf(':');
    let row = null;
    try {
      row = JSON.parse(value);
    } catch {}
    const message = cut > 0 ? rest.slice(0, cut) : '';
    const chat = cut > 0 ? rest.slice(cut + 1) : '';
    const valid = row && UNTOLD_KINDS.includes(row.kind) && Number.isFinite(row.at) && isText(message) && isText(chat);
    list.push(valid ? { key, message, chat, kind: row.kind, at: row.at } : { key, bad: true });
  }
  return list;
}

const remove = (store, key) => store.db.prepare('DELETE FROM state WHERE key = ?').run(key);

function dropOld(store, now, maxAgeMs) {
  for (const row of rows(store)) if (!row.bad && old(row.at, now, maxAgeMs)) remove(store, row.key);
}

export function recordUntold(store, { kind, chat, messages, now = Date.now() } = {}) {
  if (!UNTOLD_KINDS.includes(kind) || !isText(chat) || !Array.isArray(messages)) return;
  const ids = [...new Set(messages.filter(isText))];
  if (ids.length === 0 || !Number.isFinite(now)) return;
  inTransaction(store, () => {
    dropOld(store, now, UNTOLD_MAX_AGE_MS);
    const value = JSON.stringify({ kind, at: now });
    for (const message of ids) store.setState(`${UNTOLD_PREFIX}${message}:${chat}`, value);
  });
}

// Deletes, with no line, what is maxAgeMs old; gives the number of rows that
// went. The background process calls it at its start and at each renewal, so
// that nothing outlives 7 days while only it runs (2026-12-28).
export function expireUntold(store, { now = Date.now(), maxAgeMs = UNTOLD_MAX_AGE_MS } = {}) {
  if (!Number.isFinite(now)) return 0;
  return inTransaction(store, () => {
    const before = rows(store).length;
    dropOld(store, now, maxAgeMs);
    return before - rows(store).length;
  });
}

const byAt = (a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export function readUntold(store) {
  return rows(store)
    .filter((row) => !row.bad)
    .sort(byAt)
    .map(({ message, chat, kind, at }) => ({ message, chat, kind, at }));
}

export function tellUntold(store, { write, now = Date.now(), maxAgeMs = UNTOLD_MAX_AGE_MS } = {}) {
  if (typeof write !== 'function') return 0;
  let written = 0;
  try {
    inTransaction(store, () => {
      const groups = new Map();
      for (const row of rows(store).filter((r) => !r.bad).sort(byAt)) {
        if (old(row.at, now, maxAgeMs)) {
          remove(store, row.key);
          continue;
        }
        const id = JSON.stringify([row.chat, row.kind, row.at]);
        if (!groups.has(id)) groups.set(id, { chat: row.chat, kind: row.kind, keys: [] });
        groups.get(id).keys.push(row.key);
      }
      for (const { chat, kind, keys } of groups.values()) {
        const bot = chatIdentity(store, chat)?.bot ?? NO_NAME;
        try {
          write(`${untoldLine(kind, { bot, chat })}\n`);
        } catch {
          return; // this group and the later ones stay for the next write
        }
        for (const key of keys) remove(store, key);
        written += 1;
      }
    });
  } catch {
    // A busy or broken store: the rows stay; the next call tries again.
  }
  return written;
}
