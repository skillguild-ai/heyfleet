// The notices that expect something, and the report when nobody read one
// (spec message-delivery "The sender is told when nobody read a notice";
// docs/design.md "When nobody reads a notice").
//
// `send` lists each such notice in `sent`, in the transaction that queues it.
// Its time to be read starts when it first goes out (wentOut, the publisher)
// and only when its receiver has sent a `read` before: an older version sends
// none, so its silence says nothing, and neither does a later first `read`
// about the notices before it. A `read` settles its notice (noteRead, the
// receive loop). A notice whose time is over is reported once (reportUnread,
// the receive loop, after an empty pull that counts).
//
// A report is a row in `messages` with a kind of its own. What comes from the
// wire is stored under the kind it was signed with, and no such kind exists
// there (core/wire.js), so no message from outside can be a report.

import { pinnedAddress, idText } from './friends.js';
import { MAX_LIFETIME_MS } from './wire.js';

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

// What `send` says about it, or null: not listed, or settled already.
export function toldWhenUnread(store, payload) {
  const row = store.db.prepare('SELECT * FROM sent WHERE message_id = ?').get(payload.messageId);
  if (row?.state !== 'waiting') return null;
  if (row.due === null) {
    return 'This receiver has not reported reading a notice so far, so you are not told if nobody reads this one; silence says nothing.';
  }
  const when = row.due === payload.expires ? 'before it expires' : 'within 30 minutes';
  return `If nobody reads it ${when}, heyfleet tells ${row.tell_bot}/${row.tell_chat || 'home'} here.`;
}

// A verified `read` of the friend `from` for the notice `messageId`. True when
// it settled a notice that went to that friend; a report still unread goes.
export function noteRead(store, { from, messageId }) {
  store.db.prepare('UPDATE friends SET reports_reading = 1 WHERE id = ?').run(from);
  const { changes } = store.db
    .prepare(`UPDATE sent SET state = 'read' WHERE message_id = ? AND to_id = ?`)
    .run(messageId, from);
  if (Number(changes) === 0) return false;
  store.db.prepare(`UPDATE messages SET state = 'read' WHERE message_id = ? AND kind = 'report'`).run(reportId(messageId));
  return true;
}

function reportText(store, { to_id: toId, due }, { toBot, toChat, body, created, expires }, now) {
  const address = [pinnedAddress(store, toId, { now }) ?? toId, toBot, ...(toChat ? [toChat] : [])].join('/');
  const words = [...body.trim().replace(/\s+/g, ' ')];
  const excerpt = words.slice(0, EXCERPT).join('') + (words.length > EXCERPT ? '…' : '');
  const when = due === expires ? 'before it expired' : 'within 30 minutes';
  const next =
    now < expires
      ? `The notice still waits there until ${localTime(expires)}, so sending it again does not help.`
      : 'The notice has expired and is no longer delivered.';
  return (
    `Your notice to ${address}, sent ${localTime(created)}, was not read ${when}, as far as heyfleet knows: "${excerpt}"\n` +
    `The app there may be closed, or its chat may be busy. ${next} Tell your user, or take another way.`
  );
}

// One report for each notice whose time was over at `since`, the start of an
// empty pull. Runs inside lease.commit. The friend is asked for again: a tool
// server of 0.3.0 that removes a friend leaves its rows here.
export function reportUnread(store, { since, now }) {
  const rows = store.db
    .prepare(
      `SELECT s.*, o.payload FROM sent s
       JOIN outbox o ON o.request_id = s.request_id WHERE s.state = 'waiting' AND s.due <= ?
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
