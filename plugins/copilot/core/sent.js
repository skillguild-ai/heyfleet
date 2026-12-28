// The notices that expect something, and the report when nobody read one
// (spec message-delivery "The sender is told when nobody read a notice";
// docs/design.md "When nobody reads a notice").
//
// `send` lists each such notice in `sent`, in the transaction that queues it.
// Its time to be read starts when it first goes out (wentOut, the publisher)
// and only when its receiver has sent a `read` before: an older version sends
// none, so its silence says nothing, and neither does a later first `read`
// about the notices before it. A `read` settles its notice (noteRead, the
// receive loop), and so does the `end` of a job (noteEnd). A notice whose time
// is over is reported once (reportUnread, the receive loop, after an empty pull
// that counts). A row whose receiver was removed as a friend stays for the
// record only: nothing here counts it (2026-12-25).
//
// A report is a row in `messages` with a kind of its own. What comes from the
// wire is stored under the kind it was signed with, and no such kind exists
// there (core/wire.js), so no message from outside can be a report.

import { currentFallback, routeChat, HOME } from './chats.js';
import { isFriend, peerVersion, pinnedAddress, idText } from './friends.js';
import { MAX_LIFETIME_MS } from './wire.js';
import { parseVersion } from './version.js';

export const UNREAD_AFTER_MS = 30 * 60 * 1000;
const EXCERPT = 60;

const pad = (n) => String(n).padStart(2, '0');
export function localTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const reportId = (messageId) => `report-${messageId}`;

// payload is the notice's outbox payload, own this identity's address. The
// chat to tell is the one the answer would go to; when that is in another app,
// it is found by the name that sent the notice.
export function listSent(store, { requestId, payload, own }) {
  const reply = payload.replyTo.split('/');
  const here = reply.slice(0, 3).join('/') === own;
  store.db
    .prepare('INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat) VALUES (?, ?, ?, ?, ?)')
    .run(
      payload.messageId,
      requestId,
      idText(Buffer.from(payload.to, 'hex')),
      here ? reply[3] : payload.fromBot,
      here ? (reply[4] ?? '') : '',
    );
}

// The first attempt that may reach Google, in the transaction that records it.
// Counted from now and not from the writing of the notice, because it can have
// waited in the outbox.
export function wentOut(store, { messageId, expires }, now) {
  store.db
    .prepare(
      `UPDATE sent SET due = ? WHERE message_id = ?
         AND EXISTS (SELECT 1 FROM friends f WHERE f.id = sent.to_id AND f.reports_reading = 1)`,
    )
    .run(Math.min(now + UNREAD_AFTER_MS, expires), messageId);
}

// Google refused every attempt so far: the time to be read has not started.
export function neverOut(store, { messageId }) {
  store.db.prepare('UPDATE sent SET due = NULL WHERE message_id = ?').run(messageId);
}

// Whether any outbox notice row with this message id carries the removal mark
// set by removeFriend (core/friends.js).
export function noticeReceiverRemoved(store, messageId) {
  if (typeof messageId !== 'string' || messageId === '') return false;
  return (
    store.db
      .prepare(
        `SELECT 1 FROM outbox WHERE kind = 'notice' AND json_extract(payload, '$.messageId') = ?
           AND json_extract(payload, '$.receiverRemoved') = 1 LIMIT 1`,
      )
      .get(messageId) !== undefined
  );
}

// Why this notice can never go out again, or null. A removal ends the notices
// written before it for good, also after a new add. It marked their rows
// (removeFriend in core/friends.js). Any row with this message id counts, so a
// row that a retry queues while the removal happens is covered by the older one.
export function neverAgain(store, { messageId, expires }, now) {
  if (now >= expires) return 'it has expired, so it does not go out any more';
  return noticeReceiverRemoved(store, messageId)
    ? 'its receiver was removed as a friend after it was written, so it does not go out any more'
    : null;
}

export const wasRead = (store, { messageId }) =>
  store.db.prepare(`SELECT 1 FROM sent WHERE message_id = ? AND state = 'read'`).get(messageId) !== undefined;

const NOT_TOLD = 'so you are not told if nobody reads';

// What `send` says about it, as it stands now: a retry can come long after the
// notice went out. null for a notice for information. The chat named is the
// one that the routing picks now, as it does for the report.
export function toldWhenUnread(store, payload, { fallback, now }) {
  if (payload.fyi === true) return null;
  const row = store.db
    .prepare('SELECT s.*, f.state AS friend, f.reports_reading FROM sent s LEFT JOIN friends f ON f.id = s.to_id WHERE s.message_id = ?')
    .get(payload.messageId);
  if (row?.state === 'read') return 'The receiver has reported reading this notice.';
  const over = row?.state === 'reported' || now >= (row?.due ?? Infinity);
  const when = row?.due !== payload.expires ? 'within 30 minutes' : over ? 'before it expired' : 'before it expires';
  if (row?.state === 'reported') return `Heyfleet has already reported that nobody read it ${when}; no second report comes.`;
  // Not listed: its receiver was removed since, or an older version sent it.
  if (row?.friend !== 'friend' || row.removed !== null) return 'You are not told if nobody reads it; silence says nothing.';
  if (row.due === null) {
    return row.reports_reading === 1
      ? `This receiver first reported reading a notice after the first try of this one, ${NOT_TOLD} it; silence says nothing.`
      : `This receiver has not reported reading a notice so far, ${NOT_TOLD} this one; silence says nothing.`;
  }
  const unread = `nobody ${over ? 'read' : 'reads'} it ${when}`;
  const fallbackName = currentFallback(fallback);
  const pairs = {
    named: `${row.tell_bot}/${row.tell_chat || HOME}`,
    home: `${row.tell_bot}/${HOME}`,
    fallback: `${fallbackName}/${HOME}`,
  };
  // The pair comes from the routing's own answer: the chat may be gone by now.
  const { via } = routeChat(store, { bot: row.tell_bot, chat: row.tell_chat, fallback: fallbackName });
  if (via !== null) return `If ${unread}, Heyfleet tells ${pairs[via]} here.`;
  return `No chat here can be told now if ${unread}: none holds ${[...new Set(Object.values(pairs))].join(' or ')}.`;
}

const dropReport = (store, messageId) =>
  store.db.prepare(`UPDATE messages SET state = 'read' WHERE message_id = ? AND kind = 'report'`).run(reportId(messageId));

const normalizeReportVersion = (version) =>
  version === null || version === undefined ? null : version === '' ? '' : (parseVersion(version) ?? '');

// A verified `read` of the friend `from` for the notice `messageId`, signed at
// `at`. True when it settled a notice that went to that friend; a report still
// unread goes. The first time of reading (and its version) stays.
export function noteRead(store, { from, messageId, at = null, version = null }) {
  store.db.prepare('UPDATE friends SET reports_reading = 1 WHERE id = ?').run(from);
  const rv = normalizeReportVersion(version);
  const { changes } = store.db
    .prepare(
      `UPDATE sent SET state = 'read',
         read_version = CASE WHEN read_at IS NULL AND read_version IS NULL THEN ? ELSE read_version END,
         read_at = COALESCE(read_at, ?)
       WHERE message_id = ? AND to_id = ? AND removed IS NULL`,
    )
    .run(rv, at, messageId, from);
  if (Number(changes) === 0) return false;
  dropReport(store, messageId);
  return true;
}

// The row in `messages` that shows the end of a job to the chat that waits.
// The ids of messages from the wire are hex, so none is like it.
export const endId = (messageId) => `end-${messageId}`;

// A verified `end` of the friend `from`, signed at `at`. Only the first one for
// a job that went to that friend counts, also when its `read` is not here yet.
// Gives the chat to tell and the job's outbox payload, or null when nothing
// changed.
export function noteEnd(store, { from, messageId, at, outcome, start, startAt, result, version = null }) {
  const ev = normalizeReportVersion(version);
  const job = store.db
    .prepare(
      `UPDATE sent SET state = 'read', ended = ?, ended_at = ?, result = ?, start = ?, start_at = ?, end_version = ?
       WHERE message_id = ? AND to_id = ? AND ended IS NULL AND removed IS NULL
         AND (SELECT json_extract(o.payload, '$.job') FROM outbox o WHERE o.request_id = sent.request_id) = 1
       RETURNING tell_bot, tell_chat, request_id`,
    )
    .get(outcome, at, result, start, startAt === 0 ? null : startAt, ev, messageId, from);
  if (!job) return null;
  dropReport(store, messageId);
  const { payload } = store.db.prepare('SELECT payload FROM outbox WHERE request_id = ?').get(job.request_id);
  return { tellBot: job.tell_bot, tellChat: job.tell_chat, payload: JSON.parse(payload) };
}

function firstNoticePayload(store, messageId) {
  if (typeof messageId !== 'string' || messageId === '') return null;
  const row = store.db
    .prepare(
      `SELECT payload FROM outbox WHERE kind = 'notice' AND json_extract(payload, '$.messageId') = ?
       ORDER BY seq ASC LIMIT 1`,
    )
    .get(messageId);
  if (!row?.payload) return null;
  try {
    return JSON.parse(row.payload);
  } catch {
    return null;
  }
}

// Historical version for a sent notice, independent of arrival order:
// end_version (from job end) > read_version (from read report) >
// original outbox payload snapshot (at send) > unrecorded.
export function sentVersion(store, { messageId, payload } = {}) {
  const id = messageId ?? payload?.messageId;
  const sentRow =
    typeof id === 'string' && id !== ''
      ? store.db.prepare('SELECT read_version, end_version FROM sent WHERE message_id = ?').get(id)
      : undefined;
  if (sentRow?.end_version !== null && sentRow?.end_version !== undefined) {
    const v = sentRow.end_version === '' ? null : parseVersion(sentRow.end_version);
    return v ? { state: 'known', version: v, source: 'end' } : { state: 'unknown', version: null, source: 'end' };
  }
  if (sentRow?.read_version !== null && sentRow?.read_version !== undefined) {
    const v = sentRow.read_version === '' ? null : parseVersion(sentRow.read_version);
    return v ? { state: 'known', version: v, source: 'read' } : { state: 'unknown', version: null, source: 'read' };
  }
  const p = payload ?? firstNoticePayload(store, id);
  if (p && (p.toVersionState === 'known' || p.toVersionState === 'unknown' || p.toVersionState === 'unseen')) {
    if (p.toVersionState === 'known') {
      const v = parseVersion(p.toVersion);
      return v ? { state: 'known', version: v, source: 'send' } : { state: 'unknown', version: null, source: 'send' };
    }
    return { state: p.toVersionState, version: null, source: 'send' };
  }
  return { state: 'unrecorded', version: null, source: 'unrecorded' };
}

// Receiver version for a queued notice's send/retry answer: a removal mark on
// any outbox row for this messageId takes priority (even after the identity is
// re-added and confirmed again) and falls back to the notice's historical
// record; unmarked notices to a currently confirmed friend use live peerVersion.
export function effectiveSentReceiverVersion(store, { messageId, payload } = {}) {
  const { db } = store;
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN');
  try {
    const p = payload ?? firstNoticePayload(store, messageId);
    const id = messageId ?? p?.messageId;
    const peerBytes = typeof p?.to === 'string' && /^[0-9a-f]{32}$/.test(p.to) ? Buffer.from(p.to, 'hex') : null;
    if (noticeReceiverRemoved(store, id) || !peerBytes || !isFriend(store, peerBytes)) {
      return { live: false, ...sentVersion(store, { messageId: id, payload: p }) };
    }
    const current = peerVersion(store, peerBytes);
    return { live: true, state: current.state, version: current.version, source: 'live' };
  } finally {
    if (own && db.isTransaction) db.exec('COMMIT');
  }
}

function reportText(store, { to_id: toId, due }, { toBot, toChat, body, created, expires }, now) {
  const address = [pinnedAddress(store, toId, { now }) ?? toId, toBot, ...(toChat ? [toChat] : [])].join('/');
  const words = [...body.trim().replace(/\s+/g, ' ')];
  const excerpt = words.slice(0, EXCERPT).join('') + (words.length > EXCERPT ? '…' : '');
  const when = due === expires ? 'before it expired' : 'within 30 minutes';
  // Two reasons, and nothing here can tell which one holds: a receiver that
  // refuses a notice drops it without a word.
  const closed = 'The app there may be closed or its chat busy';
  const refused = 'that side does not take your notices, for example because it removed you or has not confirmed your new keys';
  const why =
    now < expires
      ? `${closed}: then the notice waits there until ${localTime(expires)}, and sending it again does not help. ` +
        `Or ${refused}: then it was dropped, and a new one arrives only once that is settled.`
      : `${closed}, or ${refused}. The notice has expired and is no longer delivered.`;
  return (
    `Your notice to ${address}, sent ${localTime(created)}, was not read ${when}, as far as Heyfleet knows: "${excerpt}"\n` +
    `${why} Tell your user, or take another way.`
  );
}

// One report for each notice whose time was over at `since`, the start of an
// empty pull. Runs inside lease.commit. The friend is asked for again: a tool
// server of 0.3.0 that removes a friend leaves its rows here.
export function reportUnread(store, { since, now }) {
  const rows = store.db
    .prepare(
      `SELECT s.*, o.payload FROM sent s
       JOIN outbox o ON o.request_id = s.request_id WHERE s.state = 'waiting' AND s.due <= ? AND s.removed IS NULL
         AND EXISTS (SELECT 1 FROM friends f WHERE f.id = s.to_id AND f.state = 'friend')`,
    )
    .all(since);
  for (const row of rows) {
    store.db
      .prepare(
        `INSERT INTO messages (message_id, kind, to_bot, to_chat, body, created, expires, wake, state)
         VALUES (?, 'report', ?, ?, ?, ?, ?, 1, 'unread')`,
      )
      .run(
        reportId(row.message_id),
        row.tell_bot,
        row.tell_chat,
        reportText(store, row, JSON.parse(row.payload), now),
        now,
        now + MAX_LIFETIME_MS,
      );
    store.db.prepare(`UPDATE sent SET state = 'reported' WHERE message_id = ?`).run(row.message_id);
  }
  return rows.length;
}
