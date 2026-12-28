// cleanText(): the one shared guard against hidden characters (docs/design.md,
// "Guard against poisoning"). It removes C0/C1 controls except "\n" (DEL
// U+007F included), zero-width U+200B-U+200F and U+2060, direction controls
// U+061C, U+202A-U+202E and U+2066-U+2069, U+FEFF, variation selectors
// U+180B-U+180D, U+180F, U+FE00-U+FE0F and U+E0100-U+E01EF, and tags
// U+E0000-U+E007F. Then it counts code points: 500 at most.

import { refusal } from './errors.js';

export const MAX_CODE_POINTS = 500;
export const TOO_LONG = 'too long: put it in an issue and send the link';

const REMOVED =
  /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u180B-\u180D\u180F\u200B-\u200F\u2060\u202A-\u202E\u2066-\u2069\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

export function cleanText(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (!text.isWellFormed()) throw refusal('HEYFLEET_UTF8', 'text has a lone surrogate');
  const cleaned = text.replace(REMOVED, '');
  let count = 0;
  for (const _ of cleaned) {
    if (++count > MAX_CODE_POINTS) throw refusal('HEYFLEET_TEXT', TOO_LONG);
  }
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
