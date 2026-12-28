// The line records the Codex waker keeps for a chat, read through its public
// wakeRecords (2026-12-28). Since then each line keeps its own record, and
// the chat's one retry is due from the earliest record that owes one; the one
// hold per chat (wakeHold) is gone.
//
// The waker is loaded as a namespace and wakeRecords is looked up when it is
// called, so that a waker without it fails the test that reads it, by name,
// and not the whole file.
//
// view() keeps only what a test compares: when the line was queued (at), the
// notices its retry is for (ids, as a count), whether the opener may load its
// chat for it (open), when its chat was opened for it (opened), when it was
// seen starting (started), and whether its round is still under way
// (pending). A `launched` mark, which a launch step set for a while on
// 2026-12-28 and which went with decision 15, still shows, so that a check
// of a whole view finds it. A field that is missing and one that is undefined
// read the same.
import assert from 'node:assert/strict';
import * as waker from '../../../plugins/codex/scripts/waker.js';

export function wakeRecords(store, chat) {
  assert.equal(typeof waker.wakeRecords, 'function', 'waker.js exports wakeRecords');
  const records = waker.wakeRecords(store, chat);
  assert.ok(Array.isArray(records), 'wakeRecords gives an array');
  return records;
}

export function view(record) {
  const v = { at: record.at, ids: (record.ids ?? []).length };
  if (record.open === true) v.open = true;
  if (record.opened != null) v.opened = record.opened;
  if (record.started != null) v.started = record.started;
  if (record.pending === true) v.pending = true;
  if (record.launched === true) v.launched = true;
  return v;
}

// Every record of the chat, oldest first, as view() gives it.
export const lines = (store, chat) => wakeRecords(store, chat).map(view);

// The records that can still give a retry: those that keep a notice.
export const retrying = (store, chat) => lines(store, chat).filter((l) => l.ids > 0);

// A line of the chat that waits: queued, and not seen starting.
export const waiting = (store, chat) => lines(store, chat).some((l) => l.pending !== true && l.started === undefined);

// The records of the lines queued with exactly that text, as view() gives them.
export const linesWithText = (store, chat, text) => wakeRecords(store, chat).filter((r) => r.text === text).map(view);

// The fields a record may have, as the waker's interface names them
// (2026-12-28, decision 4); a test that pins a record's whole shape checks
// against these. No `launched` since decision 15.
export const RECORD_FIELDS = ['token', 'text', 'ids', 'fresh', 'pending', 'open', 'at', 'opened', 'started'];
