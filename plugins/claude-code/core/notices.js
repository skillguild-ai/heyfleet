// Unread notices, announcements, delivery attempts and reading (docs/design.md,
// the normative rules under the wake table; spec message-delivery "A chat is
// told by a fixed hint, as the wake table says" and "Reading a notice").
//
// A notice is current while it is unread, unexpired (now < expires) and from
// a friend now, created after that friend's last removal. Every function
// works per receiving chat: the chat the routing picks for the notice. Every function here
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
//
// The end of a job (core/receive.js, commitEnd) is current as a notice is.
//
// A report of heyfleet itself (core/sent.js) is current while it is unread and
// unexpired; it has no friend behind it.
//
// An answer of `inbox` gives one notice (2026-12-24). A chat that reads it and
// starts to work would never hear of the others, because one hint claimed them
// all. So noteLeft keeps what an answer left unread, and announceAgain gives
// their claims back ANNOUNCE_AGAIN_MS later: then the app's own hint or wake
// tells of them as of new ones. Not at once, because the wakers look every
// second and would wake a chat that is about to call `inbox` again. The note
// goes with the claims, and only another answer of `inbox` writes a new one, so
// a chat that reads nothing more is told once more and not again and again.

import { inTransaction } from './store.js';
import { chatIdentity, ROUTE_SQL, currentFallback } from './chats.js';
import { idFromText } from './friends.js';
import { enqueue } from './outbox.js';
import { endId } from './sent.js';

export const ANNOUNCE_AGAIN_MS = 5 * 60 * 1000;
const LEFT = 'left-unread:'; // + the chat's id, in `state`
const LEFT_END = 'left-unread;'; // the first key after all of them

// Current notices routed to the chat :chat (docs/design.md "Chat identity,
// routing and reply-to"): the routing is worked out again in each query, so a
// chat that sets its identity later gets the notices still unread for it, and
// the chat they were routed to before no longer does. A row from before chat
// names (to_chat NULL) routes as if no chat was named. One that was unread when
// its friend was removed is for no chat: the times alone do not say so, because
// the sender's clock can run ahead (2026-12-24).
const FOR_CHAT = `(m.kind = 'report' OR (m.kind IN ('notice', 'end') AND m.removed IS NULL
    AND EXISTS (SELECT 1 FROM friends f WHERE f.id = m.from_id AND f.state = 'friend'
                AND (f.removed_at IS NULL OR m.created > f.removed_at))))
  AND ${ROUTE_SQL.replaceAll("m.to_chat <> ''", "COALESCE(m.to_chat, '') <> ''")} = :chat`;
const CURRENT = `m.state = 'unread' AND m.expires > :now AND ${FOR_CHAT}`;

function needText(value, name) {
  if (typeof value !== 'string' || value === '') throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

export function hintText(bot, n) {
  return `heyfleet: ${n} unread for ${bot}`;
}

// With each end, when its job was sent.
const ROWS = `SELECT m.*, (SELECT json_extract(o.payload, '$.created') FROM sent s JOIN outbox o ON o.request_id = s.request_id
    WHERE m.kind = 'end' AND s.message_id = substr(m.message_id, ${endId('').length + 1})) AS job_sent
  FROM messages m`;

const noticeOf = (row) => ({
  messageId: row.message_id,
  ...(row.kind === 'report' ? { report: true } : {}),
  ...(row.kind === 'end' ? { end: { job: row.message_id.slice(endId('').length), outcome: row.ended, sent: row.job_sent } } : {}),
  from: row.from_id,
  fromBot: row.from_bot,
  fromAddress: row.from_address ?? null,
  toBot: row.to_bot,
  toChat: row.to_chat ?? '',
  replyTo: row.reply_to ?? null,
  fyi: row.wake === 0, // the column has the wire's byte (wire.js, "notice")
  body: row.body,
  created: row.created,
  expires: row.expires,
  account: row.account,
  accountOutcome: row.outcome,
});

function current(store, { chat, fallback, now }) {
  return store.db
    .prepare(`${ROWS} WHERE ${CURRENT} ORDER BY m.created, m.message_id`)
    .all({ chat, fallback, now })
    .map(noticeOf);
}

// One notice by its id, for the chat that the routing picks now: unread, or read
// before, then also after its lifetime. Not one that expired unread. The id of a
// job that this side sent gives its end.
function byId(store, { chat, fallback, now, id }) {
  const row = store.db
    .prepare(
      `${ROWS} WHERE m.message_id IN (:id, :end) AND (m.state = 'read' OR m.expires > :now) AND ${FOR_CHAT}
       ORDER BY m.message_id = :id DESC LIMIT 1`,
    )
    .get({ chat, fallback, now, id, end: endId(id) });
  return row ? noticeOf(row) : null;
}

// The current notices routed to chat, oldest first; [] for a chat with no identity.
export function listUnread(store, { chat, fallback, now = Date.now() } = {}) {
  needText(chat, 'chat');
  if (!chatIdentity(store, chat)) return [];
  return current(store, { chat, fallback: currentFallback(fallback), now });
}

// The claim is one statement: each (message, chat) pair is inserted once, so
// a notice is announced at most once per chat, until announceAgain gives the
// claim back. A chat with no identity claims nothing.
export function claimAnnouncements(store, { chat, fallback, now, clock = Date.now } = {}) {
  needText(chat, 'chat');
  return inTransaction(store, () => {
    const identity = chatIdentity(store, chat);
    if (!identity) return { claimed: 0, unread: 0, hint: null };
    now ??= clock();
    const resolved = currentFallback(fallback);
    const { changes } = store.db
      .prepare(
        `INSERT OR IGNORE INTO announced (message_id, chat_id)
         SELECT m.message_id, :chat FROM messages m WHERE ${CURRENT}`,
      )
      .run({ chat, fallback: resolved, now });
    const { n } = store.db.prepare(`SELECT count(*) AS n FROM messages m WHERE ${CURRENT}`).get({ chat, fallback: resolved, now });
    const claimed = Number(changes);
    return { claimed, unread: n, hint: claimed > 0 ? hintText(identity.bot, n) : null };
  });
}

// Counted before the caller tries (in the same transaction as the claim for
// wakes), so a crash after the send never causes a repeat. Per (message,
// receiving chat, channel); '' when there is no receiving chat (the
// publisher's own counts).
export function recordAttempt(store, { messageId, chat = '', channel } = {}) {
  needText(messageId, 'messageId');
  needText(channel, 'channel');
  return store.db
    .prepare(
      `INSERT INTO attempts (message_id, chat_id, channel, count) VALUES (?, ?, ?, 1)
       ON CONFLICT (message_id, chat_id, channel) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
    .get(messageId, chat ?? '', channel).count;
}

export function attemptCount(store, { messageId, chat = '', channel } = {}) {
  needText(messageId, 'messageId');
  needText(channel, 'channel');
  return (
    store.db
      .prepare('SELECT count FROM attempts WHERE message_id = ? AND chat_id = ? AND channel = ?')
      .get(messageId, chat ?? '', channel)?.count ?? 0
  );
}

// Each notice that expects something also queues one `read` for its sender, in
// this transaction: the notice is read and reported, or neither. Only the
// outbox is written; the mailroom publishes it.
export function markRead(store, messageIds, { now = Date.now() } = {}) {
  if (!Array.isArray(messageIds)) throw new TypeError('markRead needs an array of message ids');
  return inTransaction(store, () => {
    const update = store.db.prepare(
      `UPDATE messages SET state = 'read', read_at = ? WHERE message_id = ? AND kind IN ('notice', 'report', 'end') AND state = 'unread'
       RETURNING kind, from_id, wake`,
    );
    let changed = 0;
    for (const id of messageIds) {
      const row = update.get(now, id);
      if (!row) continue;
      changed += 1;
      if (row.kind === 'notice' && row.wake !== 0) {
        enqueue(store, { kind: 'read', payload: { to: idFromText(row.from_id).toString('hex'), notice: id }, now });
      }
    }
    return changed;
  });
}

// The oldest unread notice, or the one with this id, and the ids of those still
// unread after it. Read and marked in one transaction (BEGIN IMMEDIATE), so two
// chats reading at once never both get the same notice, and the routing is the
// one at the time of the read. null, with nothing read, for a chat with no
// identity.
export function readInbox(store, { chat, fallback, now, clock = Date.now, id } = {}) {
  needText(chat, 'chat');
  return inTransaction(store, () => {
    if (!chatIdentity(store, chat)) return null;
    now ??= clock();
    const at = { chat, fallback: currentFallback(fallback), now };
    const notice = id === undefined ? (current(store, at)[0] ?? null) : byId(store, { ...at, id });
    if (notice) markRead(store, [notice.messageId], { now });
    return { notice, left: current(store, at).map((other) => other.messageId) };
  });
}

// What an answer of `inbox` left unread, in the transaction of that answer.
export function noteLeft(store, { chat, left, now = Date.now() }) {
  if (left.length > 0) store.setState(LEFT + chat, JSON.stringify({ at: now, left }));
  else store.db.prepare('DELETE FROM state WHERE key = ?').run(LEFT + chat);
}

// The notes that are old enough. A clock that was set back does not hold one up.
function dueNotes(store, now) {
  return store.db
    .prepare('SELECT key, value FROM state WHERE key >= ? AND key < ?')
    .all(LEFT, LEFT_END)
    .map(({ key, value }) => ({ key, ...JSON.parse(value) }))
    .filter(({ at }) => Math.abs(now - at) >= ANNOUNCE_AGAIN_MS);
}

export const againDue = (store, now) => dueNotes(store, now).length > 0;

// Gives back the claims of what each due note names: the rows in `announced`,
// and the chat's own in `attempts`, without which no app tries a wake again.
export function announceAgain(store, { now = Date.now() } = {}) {
  return inTransaction(store, () => {
    const notes = dueNotes(store, now);
    for (const { key, left } of notes) {
      const chat = key.slice(LEFT.length);
      for (const table of ['announced', 'attempts']) {
        const drop = store.db.prepare(`DELETE FROM ${table} WHERE message_id = ? AND chat_id = ?`);
        for (const id of left) drop.run(id, chat);
      }
      store.db.prepare('DELETE FROM state WHERE key = ?').run(key);
    }
    return notes.length;
  });
}
