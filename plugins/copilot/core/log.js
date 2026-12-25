// Read-only record of sent and received notices across every app set up on
// this computer (spec message-delivery "Both sides keep a record"; design.md
// sections 5, 6 and 8, 2026-12-24).
//
// Every store is opened strictly read-only: missing stores, locked stores, and
// stores from 0.5.2 (without the new columns) are no error, and no file or
// column is created or altered.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HARNESSES, STORE_FILE, readConfig } from './setup.js';
import { heyfleetDir, readIdentity } from './identity.js';
import { readCard } from './directory.js';
import { idText } from './friends.js';
import { localTime } from './sent.js';

export const DEFAULT_LIMIT = 50;

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const EXCERPT = 60;
const CARD_ATTRS = Object.freeze({ v: '1', k: 'card' });

const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const ONE_LINE_BAD =
  /[\u0000-\u001F\u007F-\u009F\u061C\u180B-\u180D\u180F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const DETAIL_BAD =
  /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u180B-\u180D\u180F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

function isLockedError(error) {
  if (typeof error?.errcode !== 'number') return false;
  const code = error.errcode & 0xff;
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

export function sanitizeOneLine(text) {
  return String(text ?? '')
    .replace(ANSI_ESCAPE, '')
    .replace(/[\r\n\t\u0085\u2028\u2029]+/g, ' ')
    .replace(ONE_LINE_BAD, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeDetailText(text) {
  return String(text ?? '')
    .replace(ANSI_ESCAPE, '')
    .replace(/\r\n|\r|\u2028|\u2029/g, '\n')
    .replace(DETAIL_BAD, '');
}

function excerptOf(text) {
  const clean = sanitizeOneLine(text);
  const chars = [...clean];
  return chars.length > EXCERPT ? `${chars.slice(0, EXCERPT).join('')}…` : clean;
}

// ------------------------------------------------------------ date parsing

function validCalendarDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_HM = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/;
const LOCAL_HMS = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;
const ISO_TZ = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/i;

export function parseDate(text, edge = 'start') {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const end = edge === 'end';

  let m = DATE_ONLY.exec(trimmed);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!validCalendarDate(y, mo, d)) return null;
    return end ? new Date(y, mo - 1, d, 23, 59, 59, 999).getTime() : new Date(y, mo - 1, d, 0, 0, 0, 0).getTime();
  }

  m = LOCAL_HM.exec(trimmed);
  if (m) {
    const [y, mo, d, h, min] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
    if (!validCalendarDate(y, mo, d) || h > 23 || min > 59) return null;
    return end ? new Date(y, mo - 1, d, h, min, 59, 999).getTime() : new Date(y, mo - 1, d, h, min, 0, 0).getTime();
  }

  m = LOCAL_HMS.exec(trimmed);
  if (m) {
    const [y, mo, d, h, min, sec] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
    if (!validCalendarDate(y, mo, d) || h > 23 || min > 59 || sec > 59) return null;
    const ms = m[7] !== undefined ? Number(m[7].padEnd(3, '0')) : end ? 999 : 0;
    return new Date(y, mo - 1, d, h, min, sec, ms).getTime();
  }

  m = ISO_TZ.exec(trimmed);
  if (m) {
    const [y, mo, d, h, min] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
    const hasSec = m[6] !== undefined;
    const sec = hasSec ? Number(m[6]) : end ? 59 : 0;
    const ms = m[7] !== undefined ? Number(m[7].padEnd(3, '0')) : !hasSec && end ? 999 : 0;
    if (!validCalendarDate(y, mo, d) || h > 23 || min > 59 || sec > 59) return null;
    let offsetMs = 0;
    const tz = m[8].toUpperCase();
    if (tz !== 'Z') {
      const sign = tz[0] === '+' ? 1 : -1;
      const digits = tz.slice(1).replace(':', '');
      const oh = Number(digits.slice(0, 2));
      const om = Number(digits.slice(2, 4));
      if (oh > 23 || om > 59) return null;
      offsetMs = sign * (oh * 60 + om) * 60_000;
    }
    return Date.UTC(y, mo - 1, d, h, min, sec, ms) - offsetMs;
  }

  return null;
}

// ------------------------------------------------------------ address filter

function matchesAddress(address, filter) {
  if (typeof address !== 'string' || typeof filter !== 'string') return false;
  const clean = filter.replace(/\/+$/, '');
  if (clean === '') return false;
  return address === clean || address.startsWith(`${clean}/`);
}

// ------------------------------------------------------------ store reading

function parseJson(raw) {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function tableColumns(db, tables, name) {
  if (!tables.has(name)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name));
}

function selectCols(have, wanted) {
  return wanted.map((col) => (have.has(col) ? col : `NULL AS ${col}`)).join(', ');
}

function joinParts(...parts) {
  return parts.filter((p) => typeof p === 'string' && p !== '').join('/');
}

function idFromHex(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/i.test(value)) return null;
  try {
    return idText(Buffer.from(value, 'hex'));
  } catch {
    return null;
  }
}

function readAppMeta(harness, home) {
  const dir = heyfleetDir(harness, { home });
  const { config } = readConfig(dir);
  const person = typeof config?.person === 'string' && config.person ? config.person : null;
  const machine = typeof config?.machine === 'string' && config.machine ? config.machine : null;
  const ownAddress = person && machine ? `${person}/${machine}/${harness}` : null;
  let ownId = null;
  try {
    const id = readIdentity(dir)?.id;
    if (id) ownId = idText(id);
  } catch {
    // Missing or unreadable identity does not stop log reading.
  }
  return { harness, dir, storeFile: path.join(dir, STORE_FILE), ownAddress, ownId };
}

function readAppStore(meta, localAddressesById, busyTimeoutMs) {
  const db = new DatabaseSync(meta.storeFile, { readOnly: true, timeout: busyTimeoutMs });
  try {
    const tables = new Set(
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((r) => r.name),
    );

    // Friends lookup (handles 0.5.2 and current schemas).
    const friendsById = new Map();
    const friendCols = tableColumns(db, tables, 'friends');
    if (friendCols.size > 0) {
      const sql = `SELECT ${selectCols(friendCols, ['id', 'code', 'address', 'state', 'removed_at'])} FROM friends`;
      for (const row of db.prepare(sql).all()) {
        if (row.id) friendsById.set(row.id, row);
      }
    }

    // Cards lookup (address, code, messageId, and `takes` when present).
    const cardsById = new Map();
    const cardCols = tableColumns(db, tables, 'cards');
    if (cardCols.size > 0) {
      const sql = `SELECT ${selectCols(cardCols, ['id', 'data', 'takes'])} FROM cards`;
      for (const row of db.prepare(sql).all()) {
        if (!row.id) continue;
        let card = null;
        if (row.data instanceof Uint8Array) {
          try {
            card = readCard({ data: Buffer.from(row.data), attributes: CARD_ATTRS });
          } catch {
            card = null;
          }
        }
        cardsById.set(row.id, {
          address: card?.address ?? null,
          code: card?.code ?? null,
          messageId: card?.messageId ?? null,
          takes: typeof row.takes === 'string' ? row.takes : null,
        });
      }
    }

    const peerTakesJobs = (toId) => {
      const friend = toId ? friendsById.get(toId) : null;
      const card = toId ? cardsById.get(toId) : null;
      if (!friend || friend.state !== 'friend' || !card?.takes) return false;
      const [messageId, words = ''] = card.takes.split(' ');
      return card.code === friend.code && card.messageId === messageId && words.split(',').includes('jobs');
    };

    const ownAddress =
      meta.ownAddress ??
      (meta.ownId ? cardsById.get(meta.ownId)?.address : null) ??
      meta.harness;

    const entries = [];
    const msgPrefixByFromId = new Map();

    // Received notices (kind = 'notice' only; excludes report, end, hello, accept, rotate, read).
    const msgCols = tableColumns(db, tables, 'messages');
    if (msgCols.size > 0) {
      const sql = `SELECT ${selectCols(msgCols, [
        'message_id', 'kind', 'from_id', 'from_bot', 'from_address', 'to_bot', 'to_chat', 'reply_to',
        'body', 'created', 'account', 'outcome', 'wake', 'state',
        'read_at', 'start', 'start_at', 'ended', 'ended_at', 'result', 'removed',
      ])} FROM messages WHERE kind = 'notice'`;
      for (const row of db.prepare(sql).all()) {
        if (row.from_id && typeof row.from_address === 'string') {
          const parts = row.from_address.split('/');
          if (parts.length >= 3 && !msgPrefixByFromId.has(row.from_id)) {
            msgPrefixByFromId.set(row.from_id, parts.slice(0, 3).join('/'));
          }
        }
        const friend = row.from_id ? friendsById.get(row.from_id) : null;
        const senderPrefix =
          friend?.address ??
          (row.from_id ? cardsById.get(row.from_id)?.address : null) ??
          (row.from_id ? localAddressesById.get(row.from_id) : null) ??
          row.from_id ??
          '';
        const from = row.from_address ?? joinParts(senderPrefix, row.from_bot);
        const to = joinParts(ownAddress, row.to_bot, row.to_chat);
        const fyi = row.wake === 0;
        const created = typeof row.created === 'number' ? row.created : 0;
        const removedUnread =
          row.removed != null ||
          (row.state === 'unread' &&
            friend != null &&
            (friend.state === 'removed' || (friend.removed_at != null && created <= friend.removed_at)));
        const readState = removedUnread ? 'removed' : row.state === 'read' ? 'read' : 'unread';
        const ended = row.ended ?? null;
        entries.push({
          id: row.message_id,
          direction: 'received',
          app: meta.harness,
          time: created,
          from,
          to,
          replyTo: row.reply_to ?? null,
          fyi,
          body: row.body ?? '',
          account: row.account ?? null,
          accountOutcome: row.outcome ?? null,
          delivery: null,
          readState,
          readAt: removedUnread ? null : row.read_at ?? null,
          start: row.start ?? null,
          startAt: row.start_at ?? null,
          ended,
          endedAt: row.ended_at ?? null,
          result: ended != null ? row.result ?? '' : null,
          removed: Boolean(removedUnread),
          peerTakesJobs: null,
        });
      }
    }

    // Sent table lookup (if present; missing rows occur after 0.5.2 friend removal).
    const sentById = new Map();
    const sentCols = tableColumns(db, tables, 'sent');
    if (sentCols.size > 0) {
      const sql = `SELECT ${selectCols(sentCols, [
        'message_id', 'request_id', 'to_id', 'tell_bot', 'tell_chat', 'due', 'state',
        'read_at', 'start', 'start_at', 'ended', 'ended_at', 'result', 'removed',
      ])} FROM sent`;
      for (const row of db.prepare(sql).all()) {
        if (row.message_id) sentById.set(row.message_id, row);
      }
    }

    // Outbox notices: deduplicate retries by payload.messageId, keeping latest seq.
    const outboxCols = tableColumns(db, tables, 'outbox');
    if (outboxCols.size > 0) {
      const latestByMsgId = new Map();
      const sql = `SELECT ${selectCols(outboxCols, ['seq', 'request_id', 'kind', 'payload', 'status', 'result', 'created'])}
                   FROM outbox WHERE kind = 'notice' ORDER BY seq ASC`;
      for (const row of db.prepare(sql).all()) {
        const payload = parseJson(row.payload);
        if (!payload || typeof payload.messageId !== 'string' || payload.messageId === '') continue;
        const prev = latestByMsgId.get(payload.messageId);
        const receiverRemoved = Boolean(prev?.receiverRemoved || payload.receiverRemoved === 1);
        latestByMsgId.set(payload.messageId, { row, payload, receiverRemoved });
      }

      for (const [messageId, { row, payload, receiverRemoved }] of latestByMsgId) {
        const sentRow = sentById.get(messageId) ?? null;
        const toId = idFromHex(payload.to) ?? sentRow?.to_id ?? null;
        const friend = toId ? friendsById.get(toId) : null;
        const peerPrefix =
          friend?.address ??
          (toId ? cardsById.get(toId)?.address : null) ??
          (toId ? msgPrefixByFromId.get(toId) : null) ??
          (toId ? localAddressesById.get(toId) : null) ??
          toId ??
          '';
        const fromBot = payload.fromBot || sentRow?.tell_bot || '';
        const from = joinParts(ownAddress, fromBot);
        const to = joinParts(peerPrefix, payload.toBot, payload.toChat);
        const created = typeof payload.created === 'number' ? payload.created : typeof row.created === 'number' ? row.created : 0;
        const fyi = payload.fyi === true || (payload.fyi === undefined && payload.wake === false);
        const outboxResult = parseJson(row.result);
        const ended = sentRow?.ended ?? null;
        const hasReadOrEnd = sentRow?.state === 'read' || ended != null;

        let delivery;
        if (hasReadOrEnd) delivery = 'published';
        else if (row.status === 'pending') delivery = 'pending';
        else if (outboxResult?.status === 'published') delivery = 'published';
        else if (outboxResult?.status === 'not-sent') delivery = 'not-sent';
        else delivery = 'unknown';

        let readState;
        if (fyi) {
          readState = null;
        } else if (sentRow) {
          if (hasReadOrEnd) readState = 'read';
          else if (delivery !== 'published') readState = null;
          else if (sentRow.state === 'reported') readState = 'reported';
          else readState = 'unread';
        } else {
          readState = delivery === 'published' ? 'unknown' : null;
        }

        const removed = Boolean(
          sentRow?.removed != null ||
            receiverRemoved ||
            (friend?.state === 'removed' && (friend.removed_at == null || created <= friend.removed_at)),
        );

        entries.push({
          id: messageId,
          direction: 'sent',
          app: meta.harness,
          time: created,
          from,
          to,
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
          removed,
          peerTakesJobs: fyi ? null : peerTakesJobs(toId),
        });
      }
    }

    return entries;
  } finally {
    if (db.isOpen) db.close();
  }
}

export function readLog({
  home = os.homedir(),
  from,
  to,
  since,
  until,
  id,
  limit = DEFAULT_LIMIT,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
} = {}) {
  const metas = HARNESSES.map((harness) => readAppMeta(harness, home));
  const localAddressesById = new Map();
  for (const meta of metas) {
    if (meta.ownId && meta.ownAddress) localAddressesById.set(meta.ownId, meta.ownAddress);
  }

  const all = [];
  const locked = [];
  const problems = [];

  for (const meta of metas) {
    if (!fs.existsSync(meta.storeFile)) continue;
    try {
      all.push(...readAppStore(meta, localAddressesById, busyTimeoutMs));
    } catch (error) {
      if (isLockedError(error)) locked.push(meta.harness);
      else problems.push(`the store of ${meta.harness} could not be read; run heyfleet doctor --harness ${meta.harness}`);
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

  filtered.sort(
    (a, b) =>
      b.time - a.time ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
      (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0) ||
      (a.app < b.app ? -1 : a.app > b.app ? 1 : 0),
  );

  const total = filtered.length;
  const entries = id === undefined ? filtered.slice(0, Math.max(0, limit)) : filtered;
  const more = Math.max(0, total - entries.length);
  return { entries, total, more, locked, problems };
}

// ------------------------------------------------------------ formatting

function startText(entry) {
  if (entry.fyi) return null;
  if (entry.start === 'advance') {
    return entry.startAt != null ? `allowed in advance (${localTime(entry.startAt)})` : 'allowed in advance';
  }
  if (entry.start === 'yes') {
    return entry.startAt != null
      ? `by a yes (${localTime(entry.startAt)}, reported by receiving chat)`
      : 'by a yes (reported by receiving chat)';
  }
  if (entry.ended != null) return 'no yes recorded';
  if (entry.direction === 'received' && entry.readState === 'read') return 'waits for a yes';
  return null;
}

function readText(entry) {
  if (entry.direction === 'received') {
    if (entry.readState === 'removed') return 'never read, the sender was removed';
    if (entry.readState === 'unread') return 'unread';
    if (!entry.fyi && entry.ended == null && (entry.start == null || entry.start === 'waits')) {
      return entry.readAt != null
        ? `read, waits for a yes (${localTime(entry.readAt)})`
        : 'read, time not kept; read, waits for a yes';
    }
    return entry.readAt != null ? `read ${localTime(entry.readAt)}` : 'read, time not kept';
  }

  if (entry.fyi) {
    if (entry.delivery === 'published') return 'sent';
    if (entry.delivery === 'unknown') return 'outcome unknown';
    return 'not sent';
  }

  if (entry.readState === 'read') {
    return entry.readAt != null ? `read ${localTime(entry.readAt)}` : 'read, time not kept';
  }
  if (entry.readState === 'reported') return 'reported as not read';
  if (entry.readState === 'unknown') return 'sent; reading and end not known';
  if (entry.readState === 'unread') return 'sent';
  if (entry.delivery === 'unknown') return 'outcome unknown';
  return 'not sent';
}

function endText(entry) {
  if (entry.fyi) return null;
  if (entry.ended != null) {
    return entry.endedAt != null ? `${entry.ended} ${localTime(entry.endedAt)}` : entry.ended;
  }
  if (entry.direction === 'sent') {
    if (entry.removed) return 'no end reported (receiver was removed)';
    if (entry.delivery === 'published' && entry.peerTakesJobs === false) {
      return 'no end reported (its version cannot report one)';
    }
  }
  return 'no end reported';
}

function statusParts(entry) {
  const read = readText(entry);
  if (entry.fyi) return ['for information', read];
  const parts = [read];
  const start = startText(entry);
  // On received open jobs with no recorded start, readText already says "read, waits for a yes".
  if (start !== null && start !== 'waits for a yes') parts.push(start);
  const end = endText(entry);
  if (end !== null) parts.push(end);
  return parts;
}

export function formatEntryLine(entry) {
  return [
    localTime(entry.time),
    entry.direction,
    sanitizeOneLine(entry.id),
    `${sanitizeOneLine(entry.from)} -> ${sanitizeOneLine(entry.to)}`,
    '|',
    statusParts(entry).join('; '),
    '|',
    excerptOf(entry.body),
  ].join('  ');
}

export function formatEntryDetail(entry) {
  const lines = [
    `direction: ${sanitizeOneLine(entry.direction)}`,
    `app: ${sanitizeOneLine(entry.app)}`,
    `id: ${sanitizeOneLine(entry.id)}`,
    `time: ${localTime(entry.time)}`,
    `from: ${sanitizeOneLine(entry.from)}`,
    `to: ${sanitizeOneLine(entry.to)}`,
  ];
  if (entry.replyTo) lines.push(`reply-to: ${sanitizeOneLine(entry.replyTo)}`);
  if (entry.account) {
    lines.push(
      `account: ${sanitizeOneLine(entry.account)}${entry.accountOutcome ? ` (${sanitizeOneLine(entry.accountOutcome)})` : ''}`,
    );
  }
  lines.push(`kind: ${entry.fyi ? 'for information' : 'job'}`);
  lines.push(`read: ${readText(entry)}`);
  if (!entry.fyi) {
    const start = startText(entry);
    if (start !== null) lines.push(`start: ${start}`);
    lines.push(`end: ${endText(entry)}`);
  }
  lines.push('', 'Text:', sanitizeDetailText(entry.body));
  if (entry.ended != null) {
    lines.push('', 'Result:', sanitizeDetailText(entry.result ?? ''));
  }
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
