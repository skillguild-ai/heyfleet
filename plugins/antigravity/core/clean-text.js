// cleanText(): the one shared guard against hidden characters (docs/design.md,
// "Guard against poisoning"). It turns each tab into one space, then removes
// other C0/C1 controls except "\n" (DEL U+007F included), zero-width
// U+200B-U+200F and U+2060, direction controls U+061C, U+202A-U+202E and
// U+2066-U+2069, U+FEFF, variation selectors U+180B-U+180D, U+180F,
// U+FE00-U+FE0F and U+E0100-U+E01EF, and tags U+E0000-U+E007F. Then it counts
// UTF-8 bytes: MAX_TEXT_BYTES at most (core/limits.js). Nothing is cut or split
// (2026-12-25).

import { refusal } from './errors.js';
import { countBytes, MAX_TEXT_BYTES } from './limits.js';

const fmt = (n) => n.toLocaleString('en-US');
const MAX_CHINESE = Math.floor(MAX_TEXT_BYTES / 3);

export function tooLong(bytes) {
  return (
    `too long: ${fmt(bytes)} bytes, and a text has at most ${fmt(MAX_TEXT_BYTES)} ` +
    `(about ${fmt(MAX_TEXT_BYTES)} English letters or ${fmt(MAX_CHINESE)} Chinese characters). ` +
    'Put it where both sides can open it and send the link.'
  );
}

const REMOVED =
  /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u180B-\u180D\u180F\u200B-\u200F\u2060\u202A-\u202E\u2066-\u2069\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

// Each tab becomes one space and the other hidden characters above go; a
// well-formed text is assumed. Shared with Antigravity's titles (2026-12-28).
export function removeHidden(text) {
  return text.replaceAll('\t', ' ').replace(REMOVED, '');
}

export function cleanText(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (!text.isWellFormed()) throw refusal('HEYFLEET_UTF8', 'text has a lone surrogate');
  const cleaned = removeHidden(text);
  const bytes = countBytes(cleaned);
  if (bytes > MAX_TEXT_BYTES) throw refusal('HEYFLEET_TEXT', tooLong(bytes));
  return cleaned;
}

// True when cleanText(text) would return text unchanged; never throws.
export function isCleanText(text) {
  try {
    return cleanText(text) === text;
  } catch {
    return false;
  }
}
