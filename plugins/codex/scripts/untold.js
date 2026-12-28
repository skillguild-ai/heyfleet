// The lines that the Codex mailroom's background process owes the app's log
// (spec harness-plugins "Codex plugin in the Codex app", the scenario "A wake
// fails while no chat with the plugin is loaded"; maintainer, 2026-12-27).
//
// The background process cannot write to the app's log: only a tool server's
// standard error reaches it. So for a wake that failed, may have failed or
// lost the lease, and for a chat that could not be opened, the process keeps
// one state row per notice and chat, UNTOLD_PREFIX + `<message>:<chat>`, with
// only { kind, at }, or, when more than one outcome is owed for that notice
// and chat (since 2026-12-28: a retry can follow a failed opening), with
// { owed: [{ kind, at }, ...] }, so that a later outcome does not replace an
// earlier one. The next Codex tool server that runs writes each line, with
// the waker's text, to its standard error, once, and deletes each outcome
// right after its write; the row goes with its last outcome. An outcome
// UNTOLD_MAX_AGE_MS old is deleted with no line, by a tool server or by the
// background process.

import { inTransaction } from '../core/store.js';
import { chatIdentity } from '../core/chats.js';

export const UNTOLD_PREFIX = 'codex-untold:';
export const UNTOLD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // the longest lifetime of a notice
export const UNTOLD_KINDS = ['not-queued', 'not-queued-held', 'not-queued-some', 'unknown', 'lost-before', 'lost-in-flight', 'not-opened'];

const NO_NAME = 'a name it no longer holds';

const LINES = {
  'not-queued': (bot, chat) => `heyfleet: wake for ${bot} not queued to chat ${chat}; the hint shows at its next prompt`,
  'not-queued-held': (bot, chat) => `heyfleet: wake for ${bot} not queued to chat ${chat}; its notices stay unread for inbox`,
  'not-queued-some': (bot, chat) =>
    `heyfleet: wake for ${bot} not queued to chat ${chat}; the hint shows its new notices at its next prompt, the others stay unread for inbox`,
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

// One row's outcomes, or null: a row as 0.6.0 wrote it, { kind, at }, is a
// list of one; since 2026-12-28 a row that owes more keeps { owed: [...] }.
function outcomesOf(value) {
  let parsed = null;
  try {
    parsed = JSON.parse(value);
  } catch {}
  const list = Array.isArray(parsed?.owed) ? parsed.owed : parsed && typeof parsed === 'object' ? [parsed] : null;
  if (!list || list.length === 0) return null;
  const valid = list.every((owed) => owed && UNTOLD_KINDS.includes(owed.kind) && Number.isFinite(owed.at));
  return valid ? list.map(({ kind, at }) => ({ kind, at })) : null;
}

function rows(store) {
  // `_` and `%` are LIKE wildcards; the prefix holds neither, and the key is
  // checked again below.
  const found = store.db.prepare('SELECT key, value FROM state WHERE key LIKE ? ORDER BY key').all(`${UNTOLD_PREFIX}%`);
  const list = [];
  for (const { key, value } of found) {
    if (!key.startsWith(UNTOLD_PREFIX)) continue;
    const rest = key.slice(UNTOLD_PREFIX.length);
    const cut = rest.lastIndexOf(':');
    const message = cut > 0 ? rest.slice(0, cut) : '';
    const chat = cut > 0 ? rest.slice(cut + 1) : '';
    const owed = outcomesOf(value);
    const valid = owed && isText(message) && isText(chat);
    list.push(valid ? { key, message, chat, owed } : { key, bad: true });
  }
  return list;
}

const remove = (store, key) => store.db.prepare('DELETE FROM state WHERE key = ?').run(key);
const encode = (owed) => JSON.stringify(owed.length === 1 ? owed[0] : { owed });
// The outcomes still owed in a row; the row goes with its last one.
const keep = (store, key, owed) => (owed.length === 0 ? remove(store, key) : store.setState(key, encode(owed)));
const same = (a, b) => a.kind === b.kind && a.at === b.at;

function dropOld(store, now, maxAgeMs) {
  for (const row of rows(store)) {
    if (row.bad) continue;
    const young = row.owed.filter((owed) => !old(owed.at, now, maxAgeMs));
    if (young.length !== row.owed.length) keep(store, row.key, young);
  }
}

export function recordUntold(store, { kind, chat, messages, now = Date.now() } = {}) {
  if (!UNTOLD_KINDS.includes(kind) || !isText(chat) || !Array.isArray(messages)) return;
  const ids = [...new Set(messages.filter(isText))];
  if (ids.length === 0 || !Number.isFinite(now)) return;
  inTransaction(store, () => {
    dropOld(store, now, UNTOLD_MAX_AGE_MS);
    const outcome = { kind, at: now };
    for (const message of ids) {
      const key = `${UNTOLD_PREFIX}${message}:${chat}`;
      const raw = store.getState(key);
      // An outcome owed already for this notice and chat stays beside it.
      const owed = (raw ? outcomesOf(raw) : null) ?? [];
      if (!owed.some((earlier) => same(earlier, outcome))) owed.push(outcome);
      store.setState(key, encode(owed));
    }
  });
}

// Deletes, with no line, each outcome that is maxAgeMs old; gives the
// number of outcomes that went (a row can hold several, 2026-12-28). The
// background process calls it at its start and at each renewal, so that
// nothing outlives 7 days while only it runs (2026-12-28).
export function expireUntold(store, { now = Date.now(), maxAgeMs = UNTOLD_MAX_AGE_MS } = {}) {
  if (!Number.isFinite(now)) return 0;
  const count = () => rows(store).reduce((n, row) => n + (row.bad ? 0 : row.owed.length), 0);
  return inTransaction(store, () => {
    const before = count();
    dropOld(store, now, maxAgeMs);
    return before - count();
  });
}

const byAt = (a, b) =>
  a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);

// Each owed outcome on its own, oldest first.
function entries(list) {
  return list.flatMap((row) => row.owed.map(({ kind, at }) => ({ key: row.key, message: row.message, chat: row.chat, kind, at }))).sort(byAt);
}

export function readUntold(store) {
  return entries(rows(store).filter((row) => !row.bad)).map(({ message, chat, kind, at }) => ({ message, chat, kind, at }));
}

export function tellUntold(store, { write, now = Date.now(), maxAgeMs = UNTOLD_MAX_AGE_MS } = {}) {
  if (typeof write !== 'function') return 0;
  let written = 0;
  try {
    inTransaction(store, () => {
      const list = rows(store).filter((row) => !row.bad);
      const left = new Map(list.map((row) => [row.key, row.owed]));
      const changed = new Set();
      const drop = (key, outcome) => {
        left.set(key, left.get(key).filter((owed) => !same(owed, outcome)));
        changed.add(key);
      };
      const save = () => {
        for (const key of changed) keep(store, key, left.get(key));
      };
      const groups = new Map();
      for (const entry of entries(list)) {
        if (old(entry.at, now, maxAgeMs)) {
          drop(entry.key, entry);
          continue;
        }
        const id = JSON.stringify([entry.chat, entry.kind, entry.at]);
        if (!groups.has(id)) groups.set(id, { chat: entry.chat, kind: entry.kind, at: entry.at, keys: [] });
        groups.get(id).keys.push(entry.key);
      }
      for (const { chat, kind, at, keys } of groups.values()) {
        const bot = chatIdentity(store, chat)?.bot ?? NO_NAME;
        try {
          write(`${untoldLine(kind, { bot, chat })}\n`);
        } catch {
          save();
          return; // this group and the later ones stay for the next write
        }
        for (const key of keys) drop(key, { kind, at });
        written += 1;
      }
      save();
    });
  } catch {
    // A busy or broken store: the rows stay; the next call tries again.
  }
  return written;
}
