// A chat's identity, and which chat a notice is for (design.md "Chat
// identity, routing and reply-to"; spec identity-and-friends "A chat's
// identity, set once with whoami" and message-delivery "Routing on the
// receiving side"; issue 43).
//
// The table `chats` maps a harness's own chat id to one pair (bot, chat
// name). At most one chat holds a pair, and a chat holds one pair at most. It
// stays in the identity's store on this machine: nothing here is published.
//
// Which chat calls a tool comes only from the harness: a hook that sees the
// calling chat issues a one-time ticket for it and puts the ticket into the
// call's input; the tool server redeems it. A call with no ticket that
// redeems counts as from a chat with no identity.

import { randomBytes } from 'node:crypto';
import { inTransaction } from './store.js';

const NAME = /^[a-z0-9-]{1,32}$/;
export const HOME = 'home';
export const BOT_FATHER = 'bot-father';

// Bot Father's name as it is now: a long-lived process is given a function
// that reads the current setting, so its hints, wakes and reads agree with
// the hooks after setup changes it (review of PR 51). A string is used as it is.
export const currentBotFather = (botFather) => (typeof botFather === 'function' ? botFather() : botFather) ?? BOT_FATHER;
export const TICKET_LIFETIME_MS = 60 * 60 * 1000;

const isName = (value) => typeof value === 'string' && NAME.test(value);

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
    if (held) return { status: held.bot === bot && held.name === name ? 'same' : 'refused', moved: null };
    const other = store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get(bot, name);
    if (other) store.db.prepare('DELETE FROM chats WHERE chat_id = ?').run(other.chat_id);
    store.db.prepare('INSERT INTO chats (chat_id, bot, name, set_at) VALUES (?, ?, ?, ?)').run(chat, bot, name, now);
    return { status: 'set', moved: other ? other.chat_id : null };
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

const holder = (store, bot, name) =>
  store.db.prepare('SELECT chat_id FROM chats WHERE bot = ? AND name = ?').get(bot, name)?.chat_id ?? null;

// The chat a notice for (bot, chat name) goes to: the named chat, else the
// bot's home, else Bot Father's home, else none.
export function routeChat(store, { bot, chat = '', botFather = BOT_FATHER } = {}) {
  if (typeof chat === 'string' && chat !== '') {
    const named = holder(store, bot, chat);
    if (named) return { chat: named, via: 'named' };
  }
  const home = holder(store, bot, HOME);
  if (home) return { chat: home, via: 'home' };
  const father = holder(store, botFather, HOME);
  if (father) return { chat: father, via: 'bot-father' };
  return { chat: null, via: null };
}

// The same routing as one SQL expression over a messages row `m`, for the
// queries in notices.js. :botFather is bound by the caller.
export const ROUTE_SQL = `COALESCE(
  (SELECT c.chat_id FROM chats c WHERE c.bot = m.to_bot AND c.name = m.to_chat AND m.to_chat <> ''),
  (SELECT c.chat_id FROM chats c WHERE c.bot = m.to_bot AND c.name = '${HOME}'),
  (SELECT c.chat_id FROM chats c WHERE c.bot = :botFather AND c.name = '${HOME}'))`;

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
