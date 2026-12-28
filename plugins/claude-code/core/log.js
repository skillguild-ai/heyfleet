// The record of one app, as the tool `log` shows it (spec message-delivery
// "Both sides keep a record"; change hand-over-jobs-with-trust-per-friend,
// design decision 19). It reads the store of the app that the chat runs in, in
// one read transaction, and changes nothing: no row, no read mark, nothing
// queued. It needs no connection.
//
// Sent messages come from the outbox (their payload keeps the text, and since
// 2026-12-25 both addresses of the time of sending) joined with `sent` (read,
// start and end as the other side reported them). Received ones are the
// notices in `messages`. A store of 0.5.2 has none of the newer columns before
// it is opened by this version; then every value it did not keep is said to
// be not kept.

import { getCard, takesJobs } from './directory.js';
import { idText } from './friends.js';
import { mayBeOut } from './publisher.js';
import { localTime, neverAgain, sentVersion } from './sent.js';
import { countsAsJob } from './notices.js';
import { formatLogSenderVersion, formatLogReceiverVersion } from './version.js';

export const DEFAULT_LIMIT = 50;

const EXCERPT = 60;
const MINUTE_MS = 60 * 1000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/;

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const joinParts = (...parts) => parts.filter((part) => typeof part === 'string' && part !== '').join('/');
const safe = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};
const parseJson = (raw) => (typeof raw === 'string' ? safe(() => JSON.parse(raw), null) : null);

// Local date YYYY-MM-DD with an optional HH:MM. A date alone is the whole day:
// from its first moment, which is not 00:00 where the clock goes forward at
// midnight, to the one before the next day; HH:MM as an end takes its whole
// minute. null for anything else.
export function parseDate(text, edge = 'start') {
  if (typeof text !== 'string') return null;
  const m = DATE.exec(text.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  const timed = m[4] !== undefined;
  const start = new Date(y, mo - 1, d, Number(m[4] ?? 0), Number(m[5] ?? 0)).getTime();
  const found = localTime(start);
  if (timed ? found !== `${day} ${m[4]}:${m[5]}` : !found.startsWith(day)) return null;
  if (edge !== 'end') return start;
  return (timed ? start + MINUTE_MS : new Date(y, mo - 1, d + 1).getTime()) - 1;
}

function matchesAddress(address, filter) {
  if (typeof address !== 'string' || typeof filter !== 'string') return false;
  const clean = filter.replace(/\/+$/, '');
  return clean !== '' && (address === clean || address.startsWith(`${clean}/`));
}

function idFromHex(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/i.test(value)) return null;
  return safe(() => idText(Buffer.from(value, 'hex')), null);
}

const kindOfWake = (wake) => (wake === 2 ? 'job' : wake === 0 ? 'fyi' : 'message');

function received(store, row, { friend, cardAddress, ownAddress }) {
  const created = typeof row.created === 'number' ? row.created : 0;
  const readAt = row.read_at ?? null;
  const neverRead = row.removed != null; // this version marks what was unread at a removal
  // 0.5.2 marked them read at a removal and kept no time, so whether such a
  // one was read before cannot be known.
  const unknown =
    !neverRead && row.state === 'read' && readAt === null && friend?.removed_at != null && created <= friend.removed_at;
  const ended = row.ended ?? null;
  return {
    id: row.message_id,
    direction: 'received',
    time: created,
    from: row.from_address ?? joinParts(friend?.address ?? cardAddress(row.from_id) ?? row.from_id ?? '', row.from_bot),
    to: joinParts(ownAddress, row.to_bot, row.to_chat),
    replyTo: row.reply_to ?? null,
    // A job that an older version read keeps no record and counts as no job (2026-12-25).
    // A job marked read when its friend was removed was never read and stays a job.
    kind: row.wake === 2 && row.removed == null && !countsAsJob(row) ? 'message' : kindOfWake(row.wake),
    body: row.body ?? '',
    account: row.account ?? null,
    accountOutcome: row.outcome ?? null,
    delivery: null,
    readState: neverRead ? 'removed' : unknown ? 'unknown' : row.state === 'read' ? 'read' : 'unread',
    readAt: neverRead ? null : readAt,
    start: row.start ?? null,
    startAt: row.start_at ?? null,
    ended,
    endedAt: row.ended_at ?? null,
    result: ended != null ? row.result ?? '' : null,
    removed: neverRead || unknown,
    peerTakesJobs: null,
    senderVersion: row.sender_version ?? null,
    receiverVersion: null,
  };
}

function sent(store, { messageId, row, payload, firstPayload, anyPublished, anyUnknown, receiverRemoved }, ctx) {
  const { sentById, friendsById, cardAddress, peerTakesJobs, ownAddress, now } = ctx;
  const sentRow = sentById.get(messageId) ?? null;
  const toId = idFromHex(payload.to) ?? sentRow?.to_id ?? null;
  const friend = friendsById.get(toId) ?? null;
  // The addresses of the time of sending; an older version did not keep them,
  // and then those of today stand in.
  const toAddress = payload.toAddress ?? friend?.address ?? cardAddress(toId) ?? toId ?? '';
  const created = typeof payload.created === 'number' ? payload.created : typeof row.created === 'number' ? row.created : 0;
  const fyi = payload.fyi === true || (payload.fyi === undefined && payload.wake === false);
  const kind = fyi ? 'fyi' : payload.job === true ? 'job' : 'message';
  const ended = sentRow?.ended ?? null;
  const readOrEnded = sentRow?.state === 'read' || ended != null;
  const reported = sentRow?.state === 'reported';

  let delivery;
  if (readOrEnded || reported || anyPublished) delivery = 'published';
  else if (mayBeOut(store, messageId) > 0 || anyUnknown) delivery = 'unknown';
  else if (row.status !== 'pending') delivery = 'not-sent';
  // One damaged row makes the query of neverAgain fail; then the mark read here counts.
  else delivery = safe(() => neverAgain(store, payload, now), receiverRemoved) ? 'not-sent' : 'pending';

  let readState = null;
  if (!fyi) {
    if (sentRow) readState = readOrEnded ? 'read' : reported ? 'reported' : delivery === 'published' ? 'unread' : null;
    else if (delivery === 'published') readState = 'unknown'; // 0.5.2 deleted the row at a removal
  }

  return {
    id: messageId,
    direction: 'sent',
    time: created,
    from: joinParts(payload.fromAddress ?? ownAddress, payload.fromBot || sentRow?.tell_bot),
    to: joinParts(toAddress, payload.toBot, payload.toChat),
    replyTo: payload.replyTo ?? null,
    kind,
    body: typeof payload.body === 'string' ? payload.body : '',
    account: null,
    accountOutcome: null,
    delivery,
    readState,
    readAt: sentRow?.read_at ?? null,
    start: sentRow?.start ?? null,
    startAt: sentRow?.start_at ?? null,
    ended,
    endedAt: sentRow?.ended_at ?? null,
    result: ended != null ? sentRow.result ?? '' : null,
    removed: Boolean(sentRow?.removed != null || receiverRemoved || (friend?.removed_at != null && created <= friend.removed_at)),
    peerTakesJobs: kind === 'job' ? peerTakesJobs(toId) : null,
    senderVersion: null,
    receiverVersion: sentVersion(store, { messageId, payload: firstPayload ?? payload }),
  };
}

function allEntries(store, ownAddress, now) {
  const { db } = store;
  const friendsById = new Map(db.prepare('SELECT * FROM friends').all().map((row) => [row.id, row]));
  const cardAddress = (id) => (id ? safe(() => getCard(store, { id }, { now })?.address ?? null, null) : null);
  const peerTakesJobs = (id) => (id ? safe(() => takesJobs(store, id), false) : false);
  const entries = [];

  for (const row of db.prepare(`SELECT * FROM messages WHERE kind = 'notice'`).all()) {
    entries.push(received(store, row, { friend: friendsById.get(row.from_id) ?? null, cardAddress, ownAddress }));
  }

  // One entry for each message id: a retry queues another outbox row.
  const sentById = new Map(db.prepare('SELECT * FROM sent').all().map((row) => [row.message_id, row]));
  const grouped = new Map();
  for (const row of db.prepare(`SELECT * FROM outbox WHERE kind = 'notice' ORDER BY seq ASC`).all()) {
    const payload = parseJson(row.payload);
    if (!payload || typeof payload.messageId !== 'string' || payload.messageId === '') continue;
    const status = parseJson(row.result)?.status;
    const prev = grouped.get(payload.messageId);
    grouped.set(payload.messageId, {
      messageId: payload.messageId,
      row,
      payload,
      firstPayload: prev?.firstPayload ?? payload,
      anyPublished: Boolean(prev?.anyPublished || status === 'published'),
      // A notice that a job waits, dropped before it went out, was not sent (2026-12-25).
      anyUnknown: Boolean(prev?.anyUnknown || (row.status === 'done' && status !== 'published' && status !== 'not-sent' && status !== 'cancelled')),
      receiverRemoved: Boolean(prev?.receiverRemoved || payload.receiverRemoved === 1),
    });
  }
  const ctx = { sentById, friendsById, cardAddress, peerTakesJobs, ownAddress, now };
  for (const group of grouped.values()) entries.push(sent(store, group, ctx));
  return entries;
}

// The entries of this store that match, newest first. Read in one deferred
// transaction, so that it sees one state and takes no write lock.
export function readRecord(store, { address, from, to, since, until, id, now = Date.now() } = {}) {
  const { db } = store;
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN');
  let all;
  try {
    all = allEntries(store, address, now);
  } finally {
    if (own && db.isTransaction) db.exec('COMMIT');
  }
  const filtered = all.filter((entry) => {
    if (id !== undefined) return entry.id === id;
    if (from !== undefined && !matchesAddress(entry.from, from)) return false;
    if (to !== undefined && !matchesAddress(entry.to, to)) return false;
    if (since !== undefined && entry.time < since) return false;
    if (until !== undefined && entry.time > until) return false;
    return true;
  });
  filtered.sort((a, b) => b.time - a.time || cmp(a.id, b.id) || cmp(a.direction, b.direction));
  const entries = id === undefined ? filtered.slice(0, DEFAULT_LIMIT) : filtered;
  return { entries, more: Math.max(0, filtered.length - entries.length) };
}

// ------------------------------------------------------------ the text

const NOT_KEPT = 'time not kept';
const at = (ms) => (ms != null ? localTime(ms) : NOT_KEPT);

function excerptOf(text) {
  const chars = [...String(text ?? '').replace(/\s+/g, ' ').trim()];
  return chars.length > EXCERPT ? `${chars.slice(0, EXCERPT).join('')}…` : chars.join('');
}

const indent = (text) => String(text ?? '').split('\n').map((line) => `  ${line}`).join('\n');

const deliveryText = (delivery) =>
  ({ published: 'sent', unknown: 'outcome unknown', pending: 'not sent yet' })[delivery] ?? 'not sent';

const KIND_TEXT = { fyi: 'for information', message: 'message', job: 'job' };

// How the start of a job was allowed (core/wire.js STARTS), or null.
function startText(entry) {
  if (entry.kind !== 'job') return null;
  if (entry.start === 'at-once') return `started at once by the setting, since ${at(entry.startAt)}`;
  if (entry.start === 'press') return `started by a press of the user, ${at(entry.startAt)}`;
  if (entry.start === 'word') return `started by the user's word, as reported by the receiving chat, ${at(entry.startAt)}`;
  return entry.ended != null ? 'no start recorded' : null;
}

function readText(entry) {
  if (entry.direction === 'received') {
    if (entry.readState === 'removed') return 'never read, the sender was removed';
    if (entry.readState === 'unknown') return 'not known whether it was read; the sender was removed';
    if (entry.readState === 'unread') return 'unread';
    const waits = entry.kind === 'job' && entry.ended == null && (entry.start == null || entry.start === 'none');
    if (waits) return entry.readAt != null ? `read ${localTime(entry.readAt)}, waits for the user` : `read, ${NOT_KEPT}; waits for the user`;
    return entry.readAt != null ? `read ${localTime(entry.readAt)}` : `read, ${NOT_KEPT}`;
  }
  if (entry.kind === 'fyi') return deliveryText(entry.delivery);
  if (entry.readState === 'read') {
    if (entry.readAt != null) return `read ${localTime(entry.readAt)}`;
    return entry.ended != null ? 'read' : `read, ${NOT_KEPT}`; // an end can come before its read
  }
  if (entry.readState === 'reported') return 'reported as not read';
  if (entry.readState === 'unknown') return 'sent; reading and end not known';
  return deliveryText(entry.delivery);
}

function endText(entry) {
  if (entry.kind !== 'job') return null;
  if (entry.ended != null) return `${entry.ended} ${at(entry.endedAt)}`;
  if (entry.direction === 'sent') {
    if (entry.removed) return 'no end reported (the receiver was removed)';
    if (entry.delivery === 'published' && entry.peerTakesJobs === false) {
      return 'no end reported (as far as Heyfleet knows, its version cannot report one)';
    }
  }
  return 'no end reported';
}

function versionSummary(entry) {
  return entry.direction === 'received'
    ? formatLogSenderVersion(entry.senderVersion).summary
    : formatLogReceiverVersion(entry.receiverVersion).summary;
}

function versionDetail(entry) {
  return entry.direction === 'received'
    ? formatLogSenderVersion(entry.senderVersion).detail
    : formatLogReceiverVersion(entry.receiverVersion).detail;
}

export function formatEntryLine(entry) {
  const status = [KIND_TEXT[entry.kind], readText(entry), startText(entry), endText(entry), versionSummary(entry)].filter(Boolean);
  return [
    localTime(entry.time),
    entry.direction,
    entry.id,
    `${entry.from} -> ${entry.to}`,
    '|',
    status.join('; '),
    '|',
    excerptOf(entry.body),
  ].join('  ');
}

export function formatEntryDetail(entry) {
  const lines = [
    `direction: ${entry.direction}`,
    `id: ${entry.id}`,
    `time: ${localTime(entry.time)}`,
    `from: ${entry.from}`,
    `to: ${entry.to}`,
  ];
  if (entry.replyTo) lines.push(`reply-to: ${entry.replyTo}`);
  if (entry.account) lines.push(`account: ${entry.account}${entry.accountOutcome ? ` (${entry.accountOutcome})` : ''}`);
  lines.push(versionDetail(entry));
  lines.push(`kind: ${KIND_TEXT[entry.kind]}`, `read: ${readText(entry)}`);
  if (entry.kind === 'job') {
    const start = startText(entry);
    if (start !== null) lines.push(`start: ${start}`);
    lines.push(`end: ${endText(entry)}`);
  }
  lines.push('', 'Text:', indent(entry.body));
  if (entry.ended != null) lines.push('', 'Result:', indent(entry.result ?? ''));
  return lines.join('\n');
}

export function formatRecord({ entries, more = 0 }) {
  if (!entries || entries.length === 0) return 'no messages';
  const lines = entries.map(formatEntryLine);
  if (more > 0) lines.push(`${more} more ${more === 1 ? 'entry' : 'entries'}; narrow the time with since and until`);
  return lines.join('\n');
}
