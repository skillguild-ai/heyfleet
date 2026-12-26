// The mailboxes of this app on this computer (spec chat-views "The panel of an
// app"; design decision 43 of the change hand-over-jobs-with-trust-per-friend).
//
// Each pair (bot, chat name) once: every pair a chat holds, the fallback name
// with home, and every pair that a current unread message waits for. A message
// counts by the rule with which a chat reads it (FOR_CHAT in notices.js, without
// the routing): unread, not expired, and a report of Heyfleet, or a notice or an
// end from a friend who was not removed since it came. A message for a name with
// no chat name counts as one for its home. Read only: nothing is kept.

import { HOME, currentFallback } from './chats.js';
import { localTime } from './sent.js';

const WAITING = `
  SELECT DISTINCT m.to_bot AS bot, CASE WHEN COALESCE(m.to_chat, '') = '' THEN '${HOME}' ELSE m.to_chat END AS name
    FROM messages m
   WHERE m.state = 'unread' AND m.expires > :now
     AND (m.kind = 'report' OR (m.kind IN ('notice', 'end') AND m.removed IS NULL
          AND EXISTS (SELECT 1 FROM friends f WHERE f.id = m.from_id AND f.state = 'friend'
                      AND (f.removed_at IS NULL OR m.created > f.removed_at))))`;

const key = (bot, name) => `${bot}/${name}`;

export function listMailboxes(store, { fallback, now = Date.now() } = {}) {
  const boxes = new Map();
  const put = (bot, name, chat = null, since = null) => {
    if (typeof bot !== 'string' || bot === '' || typeof name !== 'string' || name === '') return;
    if (!boxes.has(key(bot, name))) boxes.set(key(bot, name), { bot, name, chat, since, fallback: false });
  };
  for (const row of store.db.prepare('SELECT chat_id, bot, name, set_at FROM chats').all()) {
    put(row.bot, row.name, row.chat_id, Number(row.set_at));
  }
  const fb = currentFallback(fallback);
  put(fb, HOME);
  boxes.get(key(fb, HOME)).fallback = true;
  for (const row of store.db.prepare(WAITING).all({ now })) put(row.bot, row.name);
  return [...boxes.values()].sort((x, y) => (x.bot !== y.bot ? (x.bot < y.bot ? -1 : 1) : x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}

// The list as text, for `friends` `mailboxes` (design.md decision 45): one
// line for each row, each chat by its id, no title. A row with homeChat is the
// home of an Orca bot, held by its Home Chat: shown as that chat, with no
// time (decision 43).
export function mailboxLine(row) {
  let where;
  if (row.homeChat) where = row.chat !== null ? `the Home Chat, chat ${row.chat}` : `the Home Chat of the Orca bot ${row.bot}`;
  else where = row.chat !== null ? `chat ${row.chat} since ${localTime(row.since)}` : 'held by no chat';
  return `${row.bot}/${row.name} — ${where}${row.fallback ? ' — the fallback name' : ''}`;
}

export function mailboxesText(rows) {
  return ['mailboxes of this app on this computer:', ...rows.map(mailboxLine)].join('\n');
}
