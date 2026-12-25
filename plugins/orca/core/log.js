// Read-only record of sent and received notices across every app set up on
// this computer (spec message-delivery "Both sides keep a record"; design.md
// sections 5, 6 and 8, 2026-12-24).
//
// Each store is opened read-only in one read transaction: missing stores are
// skipped, 0.5.2 stores work with no column added, and no Heyfleet data is
// changed (as for doctor, SQLite can leave store.db-wal and store.db-shm when
// opening a closed WAL database).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HARNESSES, STORE_FILE, readConfig } from './setup.js';
import { heyfleetDir } from './identity.js';
import { getCard, takesJobs } from './directory.js';
import { idText } from './friends.js';
import { mayBeOut } from './publisher.js';
import { localTime, neverAgain } from './sent.js';

export const DEFAULT_LIMIT = 50;

const BUSY_TIMEOUT_MS = 5000;
const EXCERPT = 60;
const MINUTE_MS = 60 * 1000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/;

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const joinParts = (...parts) => parts.filter((part) => typeof part === 'string' && part !== '').join('/');
const safe = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

// Local date YYYY-MM-DD with optional HH:MM (no seconds, no time zones). A date
// alone is the whole day: from its first moment, which is not 00:00 where the
// clock goes forward at midnight, to the one before the next day (2026-12-25).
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

const parseJson = (raw) => (typeof raw === 'string' ? safe(() => JSON.parse(raw), null) : null);

function idFromHex(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/i.test(value)) return null;
  return safe(() => idText(Buffer.from(value, 'hex')), null);
}

function readAppStore(harness, storeFile, ownAddress, now) {
  const db = new DatabaseSync(storeFile, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  try {
    db.exec('BEGIN');
    const store = { db };
    const hasTakes = db.prepare('PRAGMA table_info(cards)').all().some((col) => col.name === 'takes');
    const friendsById = new Map(db.prepare('SELECT * FROM friends').all().map((row) => [row.id, row]));
    const cardAddress = (id) => (id ? safe(() => getCard(store, { id })?.address ?? null, null) : null);
    const peerTakesJobs = (id) => (hasTakes && id ? safe(() => takesJobs(store, id), false) : false);
    const entries = [];

    // Received notices (kind = 'notice' only).
    for (const row of db.prepare(`SELECT * FROM messages WHERE kind = 'notice'`).all()) {
      const friend = friendsById.get(row.from_id) ?? null;
      const peerPrefix = friend?.address ?? cardAddress(row.from_id) ?? row.from_id ?? '';
      const created = typeof row.created === 'number' ? row.created : 0;
      const readAt = row.read_at ?? null;
      const removedUnread = row.removed != null;
      const removedByOld =
        !removedUnread &&
        row.state === 'read' &&
        readAt === null &&
        friend?.removed_at != null &&
        created <= friend.removed_at;
      const readState = removedUnread ? 'removed' : removedByOld ? 'unknown' : row.state === 'read' ? 'read' : 'unread';
      const ended = row.ended ?? null;
      entries.push({
        id: row.message_id,
        direction: 'received',
        app: harness,
        time: created,
        from: row.from_address ?? joinParts(peerPrefix, row.from_bot),
        to: joinParts(ownAddress, row.to_bot, row.to_chat),
        replyTo: row.reply_to ?? null,
        fyi: row.wake === 0,
        body: row.body ?? '',
        account: row.account ?? null,
        accountOutcome: row.outcome ?? null,
        delivery: null,
        readState,
        readAt: removedUnread ? null : readAt,
        start: row.start ?? null,
        startAt: row.start_at ?? null,
        ended,
        endedAt: row.ended_at ?? null,
        result: ended != null ? row.result ?? '' : null,
        removed: removedUnread || removedByOld,
        peerTakesJobs: null,
      });
    }

    // Sent notices: group outbox retries by payload.messageId, joining `sent`.
    const sentById = new Map(db.prepare('SELECT * FROM sent').all().map((row) => [row.message_id, row]));
    const grouped = new Map();
    for (const row of db.prepare(`SELECT * FROM outbox WHERE kind = 'notice' ORDER BY seq ASC`).all()) {
      const payload = parseJson(row.payload);
      if (!payload || typeof payload.messageId !== 'string' || payload.messageId === '') continue;
      const status = parseJson(row.result)?.status;
      const prev = grouped.get(payload.messageId);
      grouped.set(payload.messageId, {
        row,
        payload,
        anyPublished: Boolean(prev?.anyPublished || status === 'published'),
        anyUnknown: Boolean(prev?.anyUnknown || (row.status === 'done' && status !== 'published' && status !== 'not-sent')),
        receiverRemoved: Boolean(prev?.receiverRemoved || payload.receiverRemoved === 1),
      });
    }

    for (const [messageId, { row, payload, anyPublished, anyUnknown, receiverRemoved }] of grouped) {
      const sentRow = sentById.get(messageId) ?? null;
      const toId = idFromHex(payload.to) ?? sentRow?.to_id ?? null;
      const friend = friendsById.get(toId) ?? null;
      // The addresses of the time of sending. An older version did not keep them: then those of today.
      const toAddress = payload.toAddress ?? friend?.address ?? cardAddress(toId) ?? toId ?? '';
      const created = typeof payload.created === 'number' ? payload.created : typeof row.created === 'number' ? row.created : 0;
      const fyi = payload.fyi === true || (payload.fyi === undefined && payload.wake === false);
      const ended = sentRow?.ended ?? null;
      const hasReadOrEnd = sentRow?.state === 'read' || ended != null;
      const isReported = sentRow?.state === 'reported';

      const delivery =
        hasReadOrEnd || isReported || anyPublished
          ? 'published'
          : mayBeOut(store, messageId) > 0 || anyUnknown
            ? 'unknown'
            : row.status === 'pending'
              ? // One damaged row makes the query of neverAgain fail: then the marks read here count.
                safe(() => neverAgain(store, payload, now), receiverRemoved)
                ? 'not-sent'
                : 'pending'
              : 'not-sent';

      const readState = fyi
        ? null
        : sentRow
          ? hasReadOrEnd
            ? 'read'
            : isReported
              ? 'reported'
              : delivery === 'published'
                ? 'unread'
                : null
          : delivery === 'published'
            ? 'unknown'
            : null;

      entries.push({
        id: messageId,
        direction: 'sent',
        app: harness,
        time: created,
        from: joinParts(payload.fromAddress ?? ownAddress, payload.fromBot || sentRow?.tell_bot),
        to: joinParts(toAddress, payload.toBot, payload.toChat),
        replyTo: payload.replyTo ?? null,
        fyi,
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
        peerTakesJobs: fyi ? null : peerTakesJobs(toId),
      });
    }

    db.exec('COMMIT');
    return entries;
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (db.isOpen) db.close();
  }
}

export function readLog({ home = os.homedir(), from, to, since, until, id, now = Date.now() } = {}) {
  const all = [];
  const problems = [];

  for (const harness of HARNESSES) {
    const dir = heyfleetDir(harness, { home });
    const storeFile = path.join(dir, STORE_FILE);
    if (!fs.existsSync(storeFile)) continue;
    const { config } = readConfig(dir);
    const known = [config?.person, config?.machine].every((part) => typeof part === 'string' && part !== '');
    // Without its address a filter can miss entries of this app.
    if (!known) problems.push(`the config.json of ${harness} gives no address; run heyfleet doctor --harness ${harness}`);
    try {
      all.push(...readAppStore(harness, storeFile, known ? `${config.person}/${config.machine}/${harness}` : harness, now));
    } catch {
      problems.push(`the store of ${harness} could not be read; run heyfleet doctor --harness ${harness}`);
    }
  }

  const filtered = all.filter((entry) => {
    if (id !== undefined) return entry.id === id;
    if (from !== undefined && !matchesAddress(entry.from, from)) return false;
    if (to !== undefined && !matchesAddress(entry.to, to)) return false;
    if (since !== undefined && entry.time < since) return false;
    if (until !== undefined && entry.time > until) return false;
    return true;
  });

  filtered.sort((a, b) => b.time - a.time || cmp(a.id, b.id) || cmp(a.direction, b.direction) || cmp(a.app, b.app));
  const entries = id === undefined ? filtered.slice(0, DEFAULT_LIMIT) : filtered;
  return { entries, more: Math.max(0, filtered.length - entries.length), problems };
}

// ------------------------------------------------------------ formatting

function excerptOf(text) {
  const chars = [...String(text ?? '').replace(/\s+/g, ' ').trim()];
  return chars.length > EXCERPT ? `${chars.slice(0, EXCERPT).join('')}…` : chars.join('');
}

const indent = (text) => String(text ?? '').split('\n').map((line) => `  ${line}`).join('\n');

const deliveryText = (delivery) =>
  delivery === 'published'
    ? 'sent'
    : delivery === 'unknown'
      ? 'outcome unknown'
      : delivery === 'pending'
        ? 'not sent yet'
        : 'not sent';

function startText(entry) {
  if (entry.fyi) return null;
  if (entry.start === 'advance') {
    return entry.startAt != null ? `allowed in advance, since ${localTime(entry.startAt)}` : 'allowed in advance';
  }
  if (entry.start === 'yes') {
    return entry.startAt != null
      ? `by a yes (${localTime(entry.startAt)}, reported by receiving chat)`
      : 'by a yes (reported by receiving chat)';
  }
  return entry.ended != null ? 'no yes recorded' : null;
}

function readText(entry) {
  if (entry.direction === 'received') {
    if (entry.readState === 'removed') return 'never read, the sender was removed';
    if (entry.readState === 'unknown') return 'not known whether it was read; the sender was removed';
    if (entry.readState === 'unread') return 'unread';
    // No start: an older version marked it as read. It waits too, as in `inbox`.
    if (!entry.fyi && entry.ended == null && (entry.start ?? 'waits') === 'waits') {
      return entry.readAt != null
        ? `read, waits for a yes (${localTime(entry.readAt)})`
        : 'read, time not kept; waits for a yes';
    }
    return entry.readAt != null ? `read ${localTime(entry.readAt)}` : 'read, time not kept';
  }
  if (entry.fyi) return deliveryText(entry.delivery);
  if (entry.readState === 'read') {
    if (entry.readAt != null) return `read ${localTime(entry.readAt)}`;
    return entry.ended != null ? 'read' : 'read, time not kept'; // an end can come with no report of reading
  }
  if (entry.readState === 'reported') return 'reported as not read';
  if (entry.readState === 'unknown') return 'sent; reading and end not known';
  return entry.readState === 'unread' ? 'sent' : deliveryText(entry.delivery);
}

function endText(entry) {
  if (entry.fyi) return null;
  if (entry.ended != null) return entry.endedAt != null ? `${entry.ended} ${localTime(entry.endedAt)}` : entry.ended;
  if (entry.direction === 'sent') {
    if (entry.removed) return 'no end reported (receiver was removed)';
    if (entry.delivery === 'published' && entry.peerTakesJobs === false) {
      return 'no end reported (as far as Heyfleet knows, its version cannot report one)';
    }
  }
  return 'no end reported';
}

export function formatEntryLine(entry) {
  const status = entry.fyi
    ? ['for information', readText(entry)]
    : [readText(entry), startText(entry), endText(entry)].filter(Boolean);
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
    `app: ${entry.app}`,
    `id: ${entry.id}`,
    `time: ${localTime(entry.time)}`,
    `from: ${entry.from}`,
    `to: ${entry.to}`,
  ];
  if (entry.replyTo) lines.push(`reply-to: ${entry.replyTo}`);
  if (entry.account) {
    lines.push(`account: ${entry.account}${entry.accountOutcome ? ` (${entry.accountOutcome})` : ''}`);
  }
  lines.push(`kind: ${entry.fyi ? 'for information' : 'job'}`, `read: ${readText(entry)}`);
  if (!entry.fyi) {
    const start = startText(entry);
    if (start !== null) lines.push(`start: ${start}`);
    lines.push(`end: ${endText(entry)}`);
  }
  lines.push('', 'Text:', indent(entry.body));
  if (entry.ended != null) lines.push('', 'Result:', indent(entry.result ?? ''));
  return lines.join('\n');
}

export function formatLogList({ entries, more = 0 }) {
  if (!entries || entries.length === 0) return 'no messages';
  const lines = entries.map(formatEntryLine);
  if (more > 0) {
    lines.push(`${more} more ${more === 1 ? 'entry' : 'entries'}; narrow the time with --since and --until`);
  }
  return lines.join('\n');
}
