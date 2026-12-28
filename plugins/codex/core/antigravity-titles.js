// Antigravity's own titles of its chats, for the rows of its panel
// (2026-12-28; docs/design.md, "Chat views"). The app keeps them in an SQLite
// file in its folder. Heyfleet opens that file read-only, with no wait for a
// lock, reads only the title of each chat that holds a name, and closes it.
// Nothing of it is kept, logged or sent. Whatever goes wrong, the answer is
// "no title found" for that chat: the panel works as before.
//
// Only the title is read (review of 2026-12-28): in one read transaction the
// table is first checked to be an ordinary table whose id and title are
// ordinary stored columns, so that a view or a generated column of that name
// cannot hand over other text; and integers are read as BigInt, so that a
// value that is not text affects only its own row.

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeHidden } from './clean-text.js';

export const TITLE_MAX = 200;

const ELLIPSIS = '\u2026';
const TABLE = 'conversation_summaries';
const COLUMNS = ['conversation_id', 'title'];
// "AS title": node:sqlite names a value as its column was declared (Title,
// TITLE); the alias gives the one key that is read below (2026-12-28).
const QUERY = `SELECT title AS title FROM main.${TABLE} WHERE conversation_id = ?`;

export function antigravityTitlesFile(home) {
  return path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
}

function shapeTitle(value) {
  if (typeof value !== 'string' || !value.isWellFormed()) return null;
  // Line breaks first: removeHidden would drop a "\r" instead of a space.
  const text = removeHidden(value.replace(/\r\n|\r|\n/g, ' ')).trim();
  if (text === '') return null;
  const points = Array.from(text);
  if (points.length <= TITLE_MAX) return text;
  return points.slice(0, TITLE_MAX - 1).join('') + ELLIPSIS;
}

// An ordinary table (not a view, not a virtual table) with ordinary stored
// columns conversation_id and title (not generated). SQLite matches column
// names without regard to case, and so does this check.
function ordinaryTable(db) {
  const entry = db.prepare('SELECT type, sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE').get(TABLE);
  if (entry?.type !== 'table' || typeof entry.sql !== 'string' || /^\s*CREATE\s+VIRTUAL\b/i.test(entry.sql)) return false;
  const columns = db.prepare(`PRAGMA main.table_xinfo(${TABLE})`).all();
  return COLUMNS.every((name) =>
    columns.some((column) => String(column.name).toLowerCase() === name && Number(column.hidden) === 0),
  );
}

export function readAntigravityTitles(file, chatIds) {
  const ids = [...new Set((Array.isArray(chatIds) ? chatIds : []).filter((id) => typeof id === 'string'))];
  const titles = new Map(ids.map((id) => [id, null]));
  if (ids.length === 0) return titles;
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 0 });
    // One read transaction: the check of the table and the titles see the
    // same state of the file.
    db.exec('BEGIN');
    if (!ordinaryTable(db)) return titles;
    const select = db.prepare(QUERY);
    select.setReadBigInts(true);
    for (const id of ids) {
      const row = select.get(id);
      titles.set(id, row === undefined ? null : shapeTitle(row.title));
    }
  } catch {
    for (const id of ids) titles.set(id, null);
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed or never opened: nothing to do.
    }
  }
  return titles;
}

export function antigravityChatTitles({ home }) {
  const file = antigravityTitlesFile(home);
  return (chatIds) => readAntigravityTitles(file, chatIds);
}
