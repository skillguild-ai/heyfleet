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
// An answer of `inbox` gives one message (2026-12-25). The others stay unread
// and are not announced again: the answer says how many wait.
//
// A job (the byte wake 2) gets its start looked up once, at its first reading:
// the setting of its sender then is recorded with the time, and every later
// reading says what is recorded (spec message-delivery "A job starts at once
// only when its sender is set to start at once", 2026-12-25).

import { inTransaction } from './store.js';
import { chatIdentity, ROUTE_SQL, currentFallback } from './chats.js';
import { idFromText, friendJobs } from './friends.js';
import { enqueue } from './outbox.js';
import { endId } from './sent.js';

// Current notices routed to the chat :chat (docs/design.md "Chat identity,
// routing and reply-to"): the routing is worked out again in each query, so a
// chat that sets its identity later gets the notices still unread for it, and
// the chat they were routed to before no longer does. A row from before chat
// names (to_chat NULL) routes as if no chat was named. One that was unread when
// its friend was removed is for no chat: the times alone do not say so, because
// the sender's clock can run ahead (2026-12-25).
const ROUTED_CHAT = ROUTE_SQL.replaceAll("m.to_chat <> ''", "COALESCE(m.to_chat, '') <> ''");
const FOR_CHAT = `(m.kind = 'report' OR (m.kind IN ('notice', 'end') AND m.removed IS NULL
    AND EXISTS (SELECT 1 FROM friends f WHERE f.id = m.from_id AND f.state = 'friend'
                AND (f.removed_at IS NULL OR m.created > f.removed_at))))
  AND ${ROUTED_CHAT} = :chat`;
const CURRENT = `m.state = 'unread' AND m.expires > :now AND ${FOR_CHAT}`;

const OPEN_JOBS_MS = 7 * 24 * 60 * 60 * 1000;

// Whether a row of `messages` is a job. One that an older version marked read
// keeps no record of its reading, and counts as no job (2026-12-25).
export function countsAsJob(row) {
  if (row?.kind !== 'notice' || row.wake !== 2) return false;
  return !(row.state === 'read' && row.read_at == null && row.start == null && row.ended == null);
}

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
  ...(countsAsJob(row)
    ? {
        job: true,
        firstRead: false,
        start: row.start ?? null,
        startAt: row.start_at ?? null,
        readAt: row.read_at ?? null,
        ended: row.ended ?? null,
        endedAt: row.ended_at ?? null,
      }
    : {}),
  from: row.from_id,
  fromBot: row.from_bot,
  fromAddress: row.from_address ?? null,
  senderVersion: row.sender_version ?? null,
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

function currentRows(store, { chat, fallback, now }) {
  return store.db.prepare(`${ROWS} WHERE ${CURRENT} ORDER BY m.created, m.message_id`).all({ chat, fallback, now });
}

const current = (store, at) => currentRows(store, at).map(noticeOf);

// One message by its id, for the chat that the routing picks now: unread, or
// read before, then also after its lifetime. Not one that expired unread. The
// id of a job that this side sent gives its end, whose first line names it.
function byId(store, { chat, fallback, now, id }) {
  if (typeof id !== 'string') return null;
  return (
    store.db
      .prepare(
        `${ROWS} WHERE m.message_id IN (:id, :end) AND (m.state = 'read' OR m.expires > :now) AND ${FOR_CHAT}
         ORDER BY m.message_id = :id DESC LIMIT 1`,
      )
      .get({ chat, fallback, now, id, end: endId(id) }) ?? null
  );
}

// The row of a job, for `inbox` with `start`: routed to this chat as for a
// reading by id, unread and unexpired or read before. null for any other id.
export function jobRow(store, { chat, fallback, now, id }) {
  const row = byId(store, { chat, fallback: currentFallback(fallback), now, id });
  return row && row.message_id === id ? row : null;
}

// The jobs read under this chat's routing in the last 7 days that have not
// ended, newest first, at most `limit`, and how many there are in all
// (spec message-delivery "One message at a time"). Holds no text of a sender.
export function listOpenJobs(store, { chat, fallback, now = Date.now(), limit = 5, exclude = null } = {}) {
  needText(chat, 'chat');
  if (!chatIdentity(store, chat)) return { jobs: [], total: 0 };
  const rows = store.db
    .prepare(
      `SELECT m.* FROM messages m
       WHERE m.kind = 'notice' AND m.wake = 2 AND m.state = 'read' AND m.ended IS NULL
         AND m.read_at IS NOT NULL AND m.read_at >= :since
         AND (:exclude IS NULL OR m.message_id <> :exclude)
         AND ${FOR_CHAT}
       ORDER BY m.read_at DESC, m.message_id DESC`,
    )
    .all({ chat, fallback: currentFallback(fallback), since: now - OPEN_JOBS_MS, exclude });
  const jobs = rows.slice(0, limit).map((row) => ({
    messageId: row.message_id,
    fromAddress: row.from_address ?? `${row.from_id}/${row.from_bot}`,
    readAt: row.read_at,
    start: row.start ?? null,
  }));
  return { jobs, total: rows.length };
}

// All unfinished read jobs currently routed to `chat`, regardless of age
// (matching endJob / countsAsJob eligibility without listOpenJobs()'s 7-day
// inbox list cap; 2026-12-31). Unread jobs stay in listUnread.
export function countOpenJobs(store, { chat, fallback } = {}) {
  needText(chat, 'chat');
  if (!chatIdentity(store, chat)) return 0;
  const { n } = store.db
    .prepare(
      `SELECT count(*) AS n FROM messages m
       WHERE m.kind = 'notice' AND m.wake = 2 AND m.state = 'read'
         AND m.ended IS NULL AND m.removed IS NULL
         AND NOT (m.read_at IS NULL AND m.start IS NULL)
         AND ${ROUTED_CHAT} = :chat`,
    )
    .get({ chat, fallback: currentFallback(fallback) });
  return Number(n);
}

// The current notices routed to chat, oldest first; [] for a chat with no identity.
export function listUnread(store, { chat, fallback, now = Date.now() } = {}) {
  needText(chat, 'chat');
  if (!chatIdentity(store, chat)) return [];
  return current(store, { chat, fallback: currentFallback(fallback), now });
}

// The claim is one statement: each (message, chat) pair is inserted once, so
// a notice is announced at most once per chat. A chat with no identity
// claims nothing.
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
// outbox is written; the mailroom publishes it. The first time of reading is
// kept; the end of a job queues nothing. With `start`, a job read now gets
// that start and `startAt` in the same write.
export function markRead(store, messageIds, { now = Date.now(), start = null, startAt = null } = {}) {
  if (!Array.isArray(messageIds)) throw new TypeError('markRead needs an array of message ids');
  return inTransaction(store, () => {
    const update = store.db.prepare(
      `UPDATE messages SET state = 'read', read_at = :now,
         start = CASE WHEN kind = 'notice' AND wake = 2 AND :start IS NOT NULL THEN :start ELSE start END,
         start_at = CASE WHEN kind = 'notice' AND wake = 2 AND :start IS NOT NULL THEN :startAt ELSE start_at END
       WHERE message_id = :id AND kind IN ('notice', 'report', 'end') AND state = 'unread'
       RETURNING kind, from_id, wake`,
    );
    let changed = 0;
    for (const id of messageIds) {
      const row = update.get({ now, id, start, startAt: start === null ? null : startAt });
      if (!row) continue;
      changed += 1;
      if (row.kind === 'notice' && row.wake !== 0) {
        enqueue(store, { kind: 'read', payload: { to: idFromText(row.from_id).toString('hex'), notice: id }, now });
      }
    }
    return changed;
  });
}

// How a job given for the first time now starts, by the setting of its
// sender at this moment: at once since that time, or none recorded (it waits).
export function firstStart(store, fromId) {
  const { jobs, since } = friendJobs(store, idFromText(fromId).toString('hex'));
  return jobs === 'at-once' ? { start: 'at-once', startAt: since } : { start: null, startAt: null };
}

// The oldest unread message, or the one with this id, and the ids of those
// still unread after it. Read and marked in one transaction (BEGIN IMMEDIATE),
// so two chats reading at once never both get the same message, and the
// routing is the one at the time of the read. null, with nothing read, for a
// chat with no identity. A message read again changes nothing. A job read for
// the first time gets its start here.
export function readInbox(store, { chat, fallback, now, clock = Date.now, id } = {}) {
  needText(chat, 'chat');
  return inTransaction(store, () => {
    if (!chatIdentity(store, chat)) return null;
    now ??= clock();
    const at = { chat, fallback: currentFallback(fallback), now };
    const row = id === undefined || id === null ? (currentRows(store, at)[0] ?? null) : byId(store, { ...at, id });
    let notice = null;
    if (row) {
      notice = noticeOf(row);
      if (row.state === 'unread') {
        const first = notice.job ? firstStart(store, row.from_id) : { start: null, startAt: null };
        markRead(store, [notice.messageId], { now, ...first });
        if (notice.job) Object.assign(notice, { firstRead: true, ...first, readAt: now });
      }
    }
    return { notice, left: current(store, at).map((other) => other.messageId) };
  });
}
