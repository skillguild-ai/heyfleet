// Antigravity's own titles of its chats, for the rows of its panel
// (2026-12-28; docs/design.md, "Chat views"). The app keeps them in an SQLite
// file in its folder. Heyfleet opens that file read-only, with no wait for a
// lock, reads only the title of each chat that holds a name, and closes it.
// Nothing of it is kept, logged or sent. Whatever goes wrong, the answer is
// "no title found" for that chat: the panel works as before.

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeHidden } from './clean-text.js';

export const TITLE_MAX = 200;

const ELLIPSIS = '\u2026';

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

export function readAntigravityTitles(file, chatIds) {
  const ids = [...new Set((Array.isArray(chatIds) ? chatIds : []).filter((id) => typeof id === 'string'))];
  const titles = new Map(ids.map((id) => [id, null]));
  if (ids.length === 0) return titles;
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 0 });
    const select = db.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?');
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
