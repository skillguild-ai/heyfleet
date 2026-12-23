// Which Orca bots exist, and their home chats (docs/design.md, the Orca
// row of the wake table and "Each plugin").
//
// An Orca bot's heyfleet name is its folder name under ~/.orca/bots (a bot
// shown as "Shop Helper" is shop-helper). It exists only while
// `orca worktree ps` lists that folder as a bot home: ~/.orca/bots keeps the
// folders of bots Orca no longer has. Its Orca id is the id in its bot.json.
//
// Every existing Orca bot holds <bot>/home without whoami: its Home Chat. The
// `chats` table holds that pair under a fixed key per bot, orca-home:<bot>,
// so the core's routing, claims and attempts work unchanged, and a new Home
// Chat (`orca bot new-chat`) takes over the bot's unread home notices.
//
// A named chat holds its name only while its bot exists: once the
// bot is gone, the row goes, and a notice for that name reaches the fallback.
// A home row comes back by itself; a named chat's row does not, so it goes
// only after the bot was missing from many good lists in a row (botWatch), or
// once Orca refused a mail to the chat and no longer lists it (chatGone).

import fs from 'node:fs';
import path from 'node:path';
import { inTransaction } from '../core/store.js';
import { HOME } from '../core/chats.js';

export const HOME_KEY_PREFIX = 'orca-home:';
const NAME = /^[a-z0-9-]{1,32}$/;
// The mailroom reads a new list 30 s after the last good one, so 21 good
// lists in a row span at least 10 minutes. Lists are counted, not time: a
// sleeping Mac or a clock that jumps deletes nothing.
export const GONE_AFTER_LISTS = 21;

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

// The bot homes `orca worktree ps --json` lists: heyfleet name to folder.
function listedHomes({ ps, home }) {
  const homes = new Map();
  const root = path.join(home, '.orca', 'bots');
  const rows = ps?.result?.worktrees;
  if (!Array.isArray(rows)) return homes;
  for (const row of rows) {
    if (row?.botHome !== true || typeof row.path !== 'string') continue;
    if (path.dirname(row.path) !== root) continue;
    const name = path.basename(row.path);
    if (NAME.test(name) && row.path === path.join(root, name)) homes.set(name, row.path);
  }
  return homes;
}

// The bots of those homes whose bot.json gives an id, by heyfleet name.
export function orcaBots({ ps, home } = {}) {
  const bots = new Map();
  for (const [name, folder] of listedHomes({ ps, home })) {
    const id = botId(folder);
    if (id) bots.set(name, { name, id, path: folder });
  }
  return bots;
}

// Which bots are really gone, in the memory of the running mailroom. saw()
// takes one good list and the time just before it was asked for. gone() is
// true for a bot in none of the last goneAfterLists good lists, and only when
// all of those were asked for after the row was set: one short list never
// takes the name of a new bot's chat. A bot home whose bot.json cannot be read
// at that moment is listed all the same.
export function botWatch({ goneAfterLists = GONE_AFTER_LISTS } = {}) {
  const lastSeen = new Map(); // bot name -> number of the last list that had it
  const askedAt = []; // of the last goneAfterLists lists, oldest first
  let lists = 0;
  return {
    saw({ ps, home, at }) {
      lists += 1;
      askedAt.push(at);
      if (askedAt.length > goneAfterLists) askedAt.shift();
      for (const name of listedHomes({ ps, home }).keys()) lastSeen.set(name, lists);
    },
    gone: (bot, setAt) => setAt < askedAt[0] && lists - (lastSeen.get(bot) ?? 0) >= goneAfterLists,
  };
}

// Whether a bot no longer has a chat, neither open nor closed. True only from
// a good list: ok, each chat with an id, and the bot's Home Chat among them. A
// bot has one, so a list without it, such as an empty one, is not the whole
// list. Without --all the command hides closed chats (orca bot chats --help).
export async function chatGone({ orca, botId, chatId, signal } = {}) {
  try {
    const answer = await orca(['bot', 'chats', '--bot', botId, '--all'], { signal });
    const chats = answer?.ok === true ? answer.result?.chats : null;
    if (!Array.isArray(chats) || !chats.some((chat) => chat?.home === true)) return false;
    if (!chats.every((chat) => typeof chat?.id === 'string' && chat.id !== '')) return false;
    return !chats.some((chat) => chat.id === chatId);
  } catch {
    return false;
  }
}

function names(bots) {
  if (bots instanceof Map) return [...bots.keys()];
  return [...bots].map((bot) => (typeof bot === 'string' ? bot : bot.name));
}

// Each bot given holds <bot>/home under its home key; the home keys of bots
// no longer given are removed. A named chat stays, unless gone(bot, set_at)
// says its bot is really gone.
export function syncHomes(store, bots, { gone = () => false } = {}) {
  const wanted = new Set(names(bots).filter((name) => NAME.test(name)));
  inTransaction(store, () => {
    const rows = store.db.prepare('SELECT chat_id, bot, set_at FROM chats').all();
    const drop = store.db.prepare('DELETE FROM chats WHERE chat_id = ?');
    for (const row of rows) {
      const stale = isHomeKey(row.chat_id) ? !wanted.has(row.bot) || row.chat_id !== homeKey(row.bot) : gone(row.bot, row.set_at);
      if (stale) drop.run(row.chat_id);
    }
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
