// How long a text may be, and how much of it one answer of `inbox` shows. The
// numbers come from the documents of the apps (2026-12-23) and were not tried in a
// live app yet: the smallest limit found for one tool answer is 10,240 bytes,
// in Antigravity.

// One text, in Unicode code points after cleaning.
export const MAX_CODE_POINTS = 20000;
// The same for a version whose card does not say `long` (core/directory.js).
export const OLD_MAX_CODE_POINTS = 500;
// One answer of `inbox` with Heyfleet's own lines, and one part of a text in it.
export const MAX_ANSWER_BYTES = 9500;
export const MAX_PART_BYTES = 7500;

// What an app counts: UTF-8 bytes. If one turns out to count the answer as it
// travels, in JSON, this becomes Buffer.byteLength(JSON.stringify(text)) - 2.
export const countBytes = (text) => Buffer.byteLength(text);
