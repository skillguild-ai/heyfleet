// How long a text may be. The limit comes from the documents of the apps
// (2026-12-23) and was not tried in a live app yet: the smallest limit found
// for one tool answer is 10,240 bytes, in Antigravity. One text fits one
// answer, with Heyfleet's own lines and any `> ` quotes on top.

// One text, in UTF-8 bytes after cleaning (sending and receiving).
export const MAX_TEXT_BYTES = 7500;
// Unicode code points for a version whose card does not say `long` (core/directory.js).
export const OLD_MAX_CODE_POINTS = 500;
// One answer of `inbox`, in UTF-8 bytes: the smallest limit found in an app.
export const MAX_ANSWER_BYTES = 10240;

// What an app counts: UTF-8 bytes. If one turns out to count the answer as it
// travels, in JSON, this becomes Buffer.byteLength(JSON.stringify(text)) - 2.
export const countBytes = (text) => Buffer.byteLength(text);

// Refusal reason when a text over OLD_MAX_CODE_POINTS goes to a friend whose
// newest matching card does not say `long` (shared by fresh send and outbox
// retries; 2026-12-31).
export const tooLongForFriendReason = (address) =>
  `too long for ${address}: as far as Heyfleet knows, its version takes ${OLD_MAX_CODE_POINTS} characters. ` +
  'Update Heyfleet there and open the app, or put the text where both sides can open it and send the link.';
