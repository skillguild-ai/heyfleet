// Which Orca bots exist, and their home chats (issue 17.1; design.md, the Orca
// row of the wake table and "Each plugin"; decisions of 2026-12-19, D1 and D2
// of the issue's interface note).
//
// An Orca bot's agent-msg name is its folder name under ~/.orca/bots (Orca's
// Bot Father, shown as "Bot Father", is bot-father). It exists only while
// `orca worktree ps` lists that folder as a bot home: ~/.orca/bots keeps the
// folders of bots Orca no longer has. Its Orca id is the id in its bot.json.
//
// Every existing Orca bot holds <bot>/home without whoami: its Home Chat. The
// `chats` table holds that pair under a fixed key per bot, orca-home:<bot>,
// so the core's routing, claims and attempts work unchanged, and a new Home
// Chat (`orca bot new-chat`) takes over the bot's unread home notices.

import fs from 'node:fs';
import path from 'node:path';
import { inTransaction } from '../core/store.js';
import { HOME } from '../core/chats.js';

export const HOME_KEY_PREFIX = 'orca-home:';
const NAME = /^[a-z0-9-]{1,32}$/;

export const homeKey = (bot) => `${HOME_KEY_PREFIX}${bot}`;
export const isHomeKey = (chat) => typeof chat === 'string' && chat.startsWith(HOME_KEY_PREFIX);

function botId(folder) {
  try {
    const id = JSON.parse(fs.readFileSync(path.join(folder, 'bot.json'), 'utf8'))?.id;
    return typeof id === 'string' && id !== '' ? id : null;
  } catch {
    return null;
  }
}

// The bots `orca worktree ps --json` lists as bot homes, by agent-msg name.
export function orcaBots({ ps, home } = {}) {
  const bots = new Map();
  const root = path.join(home, '.orca', 'bots');
  const rows = ps?.result?.worktrees;
  if (!Array.isArray(rows)) return bots;
  for (const row of rows) {
    if (row?.botHome !== true || typeof row.path !== 'string') continue;
    if (path.dirname(row.path) !== root) continue;
    const name = path.basename(row.path);
    if (!NAME.test(name) || row.path !== path.join(root, name) || bots.has(name)) continue;
    const id = botId(row.path);
    if (id) bots.set(name, { name, id, path: row.path });
  }
  return bots;
}

function names(bots) {
  if (bots instanceof Map) return [...bots.keys()];
  return [...bots].map((bot) => (typeof bot === 'string' ? bot : bot.name));
}

// Each bot given holds <bot>/home under its home key; the home keys of bots
// no longer given are removed. Named chats stay as they are.
export function syncHomes(store, bots) {
  const wanted = new Set(names(bots).filter((name) => NAME.test(name)));
  inTransaction(store, () => {
    const rows = store.db.prepare(`SELECT chat_id, bot FROM chats WHERE chat_id LIKE '${HOME_KEY_PREFIX}%'`).all();
    const drop = store.db.prepare('DELETE FROM chats WHERE chat_id = ?');
    for (const row of rows) if (!wanted.has(row.bot) || row.chat_id !== homeKey(row.bot)) drop.run(row.chat_id);
    for (const name of wanted) ensureHome(store, name);
  });
}

// One bot's home key holds <bot>/home (a real chat id that holds it is moved off).
export function ensureHome(store, bot, now = Date.now()) {
  inTransaction(store, () => {
    const held = store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get(bot, HOME);
    if (held?.chat_id === homeKey(bot)) return;
    if (held) store.db.prepare('DELETE FROM chats WHERE chat_id = ?').run(held.chat_id);
    store.db.prepare('DELETE FROM chats WHERE chat_id = ?').run(homeKey(bot));
    store.db.prepare('INSERT INTO chats (chat_id, bot, name, set_at) VALUES (?, ?, ?, ?)').run(homeKey(bot), bot, HOME, now);
  });
}
