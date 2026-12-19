// Unread notices, announcements, delivery attempts and reading (design.md,
// the normative rules under the wake table; spec message-delivery "Bots are
// told by a fixed hint" and "Reading a notice"; issue 13.2).
//
// A notice is current while it is unread, unexpired (now < expires) and from
// a friend now, created after that friend's last removal. Every function here
// checks that again at the time of the call, so a notice that expired or
// whose sender was removed after it was stored is neither announced nor read.
//
// These work on the store only, with no lease: the hooks and tool servers of
// the identity's chats call them from their own processes.
//
// claimAnnouncements and readInbox read the time inside their transaction,
// after the write lock is taken, unless the caller gives `now`: a notice that
// expired while the call waited for the lock is neither claimed nor read.
//
// The sender's address is the one stored at receipt, from the card that
// verified the notice; a later card cannot change it.

import { inTransaction } from './store.js';

const CURRENT = `m.kind = 'notice' AND m.state = 'unread' AND m.to_bot = :bot AND m.expires > :now
  AND EXISTS (SELECT 1 FROM friends f WHERE f.id = m.from_id AND f.state = 'friend'
              AND (f.removed_at IS NULL OR m.created > f.removed_at))`;
const WAKE_ONLY = ' AND m.wake = 1';

function needText(value, name) {
  if (typeof value !== 'string' || value === '') throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

export function hintText(bot, n) {
  return `agent-msg: ${n} unread for ${bot}`;
}

function current(store, { bot, now, wakeOnly }) {
  needText(bot, 'bot');
  const rows = store.db
    .prepare(`SELECT * FROM messages m WHERE ${CURRENT}${wakeOnly ? WAKE_ONLY : ''} ORDER BY m.created, m.message_id`)
    .all({ bot, now });
  return rows.map((row) => ({
    messageId: row.message_id,
    from: row.from_id,
    fromBot: row.from_bot,
    fromAddress: row.from_address ?? null,
    toBot: row.to_bot,
    wake: row.wake === 1,
    body: row.body,
    created: row.created,
    expires: row.expires,
    account: row.account,
    accountOutcome: row.outcome,
  }));
}

export function listUnread(store, { bot, now = Date.now(), wakeOnly = false } = {}) {
  return current(store, { bot, now, wakeOnly });
}

// The claim is one statement: each (message, chat) pair is inserted once, so
// a notice is announced at most once per chat.
export function claimAnnouncements(store, { bot, chat, now, clock = Date.now, wakeOnly = false } = {}) {
  needText(bot, 'bot');
  needText(chat, 'chat');
  return inTransaction(store, () => {
    now ??= clock();
    const { changes } = store.db
      .prepare(
        `INSERT OR IGNORE INTO announced (message_id, chat_id)
         SELECT m.message_id, :chat FROM messages m WHERE ${CURRENT}${wakeOnly ? WAKE_ONLY : ''}`,
      )
      .run({ chat, bot, now });
    const { n } = store.db.prepare(`SELECT count(*) AS n FROM messages m WHERE ${CURRENT}`).get({ bot, now });
    const claimed = Number(changes);
    return { claimed, unread: n, hint: claimed > 0 ? hintText(bot, n) : null };
  });
}

// Counted before the caller tries, so a crash between the attempt and the
// record repeats it at most once.
export function recordAttempt(store, { messageId, channel } = {}) {
  needText(messageId, 'messageId');
  needText(channel, 'channel');
  return store.db
    .prepare(
      `INSERT INTO attempts (message_id, channel, count) VALUES (?, ?, 1)
       ON CONFLICT (message_id, channel) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
    .get(messageId, channel).count;
}

export function attemptCount(store, { messageId, channel } = {}) {
  needText(messageId, 'messageId');
  needText(channel, 'channel');
  return store.db.prepare('SELECT count FROM attempts WHERE message_id = ? AND channel = ?').get(messageId, channel)?.count ?? 0;
}

export function markRead(store, messageIds) {
  if (!Array.isArray(messageIds)) throw new TypeError('markRead needs an array of message ids');
  return inTransaction(store, () => {
    const update = store.db.prepare(
      `UPDATE messages SET state = 'read' WHERE message_id = ? AND kind = 'notice' AND state = 'unread'`,
    );
    let changed = 0;
    for (const id of messageIds) changed += Number(update.run(id).changes);
    return changed;
  });
}

// Read and marked in one transaction (BEGIN IMMEDIATE), so two chats reading
// at once never both get the same notice.
export function readInbox(store, { bot, now, clock = Date.now } = {}) {
  needText(bot, 'bot');
  return inTransaction(store, () => {
    now ??= clock();
    const notices = current(store, { bot, now, wakeOnly: false });
    markRead(store, notices.map((notice) => notice.messageId));
    return notices;
  });
}
