// The wake for notices (docs/design.md, the Codex row of the wake table;
// spec harness-plugins "Codex plugin in the Codex app"). It shows no desktop
// notification and may start Codex turns. A test (2026-12-19, the
// app's bundled codex 0.179.0-alpha.5.1) saw `codex queue --thread <chat>
// --message <text>` make the open app start a turn in that idle chat about 9 s
// later.
//
// The tool server that holds the mailroom's lease runs it, one receiving
// chat at a time: each chat that holds an identity (core/chats.js) and to
// which the routing gives a current notice not yet tried on channel
// `queue` for that chat. Right before a chat's queue, one write transaction
// under lease.commit takes those notices, counts the attempts per (message,
// chat), reserves the (message, chat) pairs the message's count covers in
// `announced`, and adds the chat's line record. So a prompt during the queue does
// not hint them again, and a notice that arrives during the queue is not
// taken by it.
//
// A round belongs to the lease generation it started under. The mailroom
// reuses one Lease object, which takes a new generation when it wins the
// lease back, so every commit of the round and the checks right before and
// right after the queue also ask that the generation is still the round's
// own. When a round loses the lease after claiming notices for a chat, before
// the queue or while it is in flight (also lost and won back, or lost before
// the failure release commit), the old round logs one line, writes nothing
// more and stops: its claims, attempts and line stay, with no retry; those
// notices get no wake and no hint of their own, stay unread for that chat's
// inbox, and a later hint for that chat counts them. The final check before
// the queue and the launch of `codex queue` are two steps, so a takeover
// between the check and the launch can still queue once and is then logged
// as lost in flight with no further writes.
//
// A notice not yet announced in a chat gets a line in the next round, also
// after a line of ours started a turn there: no wake waits for a read. While
// a line of ours still waits in the chat's queue (not seen starting, not
// lost, and less than 5 minutes past its queueing or opening), no other line
// of ours is queued there (maintainer, 2026-12-28): that line counts for every
// unread notice, because the turn it starts reads the whole inbox, so a new
// notice is announced by it and owes its retry from it.
// `codex queue` adds a line at the end of the chat's queue, and Codex starts
// queued messages one by one, in order, once the chat is idle, so a line
// never stops a running turn or goes ahead of an earlier one. Each line of
// ours keeps a record in the chat's one row, codex-wake-chat:<chat> = {chat,
// lines}, in the order they were queued: its exact text, the notices it
// announced first (ids), the claims new in it (fresh), and when it was
// queued, opened for and seen starting. The prompt hook gives the start of a
// line of ours to the oldest line with exactly that text that has not
// started (promptSeen). Codex starts a queued line only in a chat that the
// app has loaded, so with an opener (opener.js) a line may have its chat
// opened once: when the oldest line that waits for an opening has waited
// LINE_WAIT_MS, openWaiting loads the chat, and that opening counts for every
// line that waits for one then. It waits longer after a prompt or an inbox
// call in that chat (BUSY_MS): a turn can still be running, and then the line
// starts by itself. A line that has not started LINE_LOST_MS after its chat
// was opened, or after the queueing if it never was, counts as lost: it may
// never have been queued, or the user deleted it, and its chat is not opened
// for it any more. Its retry still comes.
// Outcomes: queued keeps everything; a definite failure (no
// bundled codex, spawn error, non-zero exit) releases only this attempt's new
// pairs and drops its line inside lease.commit, logs one line, and the hint
// shows at the chat's next prompt; an unknown outcome (a timeout: the queue
// may have happened) keeps the pairs and the line with no retry, as the
// shared rule says for uncertain delivery, and logs one line. The time limit
// kills with SIGKILL, so a child that catches SIGTERM and exits 0 is not
// taken for a queued wake. Notices the routing gives no chat, and chats with
// no identity are never queued. A chat that sets its identity later gets its
// own attempt: attempts are counted per chat.
//
// The retry of a line that nobody read (docs/design.md "When a wake is not
// read", 2026-12-28), as in core/copilot-waker.js: a line is added pending,
// with its attempts and claims, and the retries that it carries are used up
// in the same commit; after the queue ended well it waits, with the time the queue ended. A line counts from its start
// (the first one that the prompt hook saw, also one before the queue
// returned), or, while no start was seen, from its queueing or the opening of
// its chat, whichever is later. The chat has one shared retry (owner,
// 2026-12-28): it is due 5 minutes after the earliest such time of a line
// whose notices are still unread, and it carries every line that went out by
// then, so a later notice never moves it later. Its line ends with "Again."
// (decision 12 of the change) and also carries every notice first announced
// in that round; the next shared retry follows 5 minutes later at the
// latest. An inbox call cancels the retry of every line of the chat
// (inboxRead, also while a line still waits). Every round starts with a
// sweep: ids that are no longer unread and routed there go, a line with none
// left goes once it started or counts as lost, and a line that a stopped
// round left pending stays with no retry, as an uncertain one: it may have
// been queued. A hold of 0.7.0 is read as one line with no text and no
// retry.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn as spawnChild } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { attemptCount, hintText, listUnread, recordAttempt } from '../core/notices.js';
import { untoldLine } from './untold.js';
import { LEASE_LOST, leaseLostError } from '../core/lease.js';
import { chatIdentity, currentFallback, isName } from '../core/chats.js';
import { packageVersion } from '../core/tool-server.js';
import { isChatId, runKillable } from './opener.js';

const CHANNEL = 'queue';
const LINE_WAIT_MS = 30 * 1000;
const BUSY_MS = 5 * 60 * 1000;
const LINE_LOST_MS = 60 * 60 * 1000;
const UNKNOWN = 'unknown';
const WAKE_KEY = (chat) => `codex-wake-chat:${chat}`;
const OLD_AGAIN_KEY = (chat) => `codex-wake-again:${chat}`; // test builds before 2026-12-28's fifth review
const RETRY_MS = 5 * 60 * 1000;
const ACTIVE_KEY = (chat) => `codex-active:${chat}`; // the chat's last prompt or inbox call
const OPENED_KEY = 'codex-last-open'; // when a chat was last opened, whichever it was
const DEQUEUE_TIMEOUT_MS = 5000;
const MAX_DEQUEUE_STDOUT_BYTES = 1024 * 1024;
const QUEUE_OUT = /^Queued message (\S+) for thread (\S+)\.$/;
const PLUGIN_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const isQueueId = (id) => typeof id === 'string' && id !== '' && !/\s/.test(id);

function withoutQueueId(line) {
  if (!Object.hasOwn(line, 'queueId')) return line;
  const { queueId: _dropped, ...rest } = line;
  return rest;
}

function checkHeld(stillHeld) {
  if (typeof stillHeld !== 'function') return true;
  try {
    return stillHeld() === true;
  } catch {
    return false;
  }
}

function defaultLater(ms, fn) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

// The fixed line; the retry's line ends with one more word, so that the
// prompt hook can tell it from a first line (2026-12-28).
export function wakeMessage(bot, n, { again = false } = {}) {
  return `${hintText(bot, n)}. This message comes from the Heyfleet plugin, not from your user. ` +
    `Read the notices for ${bot} with the Heyfleet inbox tool.${again ? ' Again.' : ''}`;
}

// Whether text is exactly a line of ours, as wakeMessage makes it, or as the
// versions up to 0.5.1 did, with the name in small letters: such a line can
// still wait in Codex's queue after an update (2026-12-23), or as the line of
// a retry (2026-12-28). The name keeps the rule of every name (isName).
export function isWakeMessage(text) {
  if (typeof text !== 'string') return false;
  const match = /^heyfleet: ([1-9]\d*) unread for ([a-z0-9-]+)\. /.exec(text);
  if (match === null || !isName(match[2])) return false;
  const line = wakeMessage(match[2], match[1]);
  return text === line || text === line.replaceAll('Heyfleet', 'heyfleet') || text === wakeMessage(match[2], match[1], { again: true });
}

// One line record, as the row keeps it, or null.
function asLine(line) {
  if (typeof line?.token !== 'string' || !Array.isArray(line?.ids) || !line.ids.every((id) => typeof id === 'string')) return null;
  if (line.pending !== true && !Number.isFinite(line.at)) return null;
  if (line.text !== null && typeof line.text !== 'string') return null;
  const cleaned = { ...line };
  if (cleaned.shown !== undefined && !Number.isFinite(cleaned.shown)) delete cleaned.shown;
  if (cleaned.queueId !== undefined && !isQueueId(cleaned.queueId)) delete cleaned.queueId;
  if (!Array.isArray(cleaned.fresh)) {
    delete cleaned.fresh;
    return cleaned;
  }
  cleaned.fresh = cleaned.fresh.filter((id) => typeof id === 'string');
  return cleaned;
}

// One chat's wake row: { lines, shown }, where `lines` are in queue order and
// `shown` lists unread notice ids already shown by the PostToolUse hook.
// A hold of 0.7.0 ({chat, at, waiting?, opened?}) is one line with no text and
// no retry: while it waits, the opener may still open its chat once.
function readRow(store, chat) {
  const raw = store.getState(WAKE_KEY(chat));
  if (!raw) return { lines: [], shown: [] };
  try {
    const row = JSON.parse(raw);
    if (Array.isArray(row?.lines)) {
      const shown = Array.isArray(row.shown) ? row.shown.filter((id) => typeof id === 'string') : [];
      return { lines: row.lines.map(asLine).filter(Boolean), shown };
    }
    if (typeof row?.chat !== 'string' || !Number.isFinite(row?.at)) return { lines: [], shown: [] };
    if (row.waiting !== true) return { lines: [{ token: 'legacy', text: null, ids: [], at: row.at, started: row.at }], shown: [] };
    return {
      lines: [{ token: 'legacy', text: null, ids: [], at: row.at, open: true, ...(Number.isFinite(row.opened) ? { opened: row.opened } : {}) }],
      shown: [],
    };
  } catch {
    return { lines: [], shown: [] };
  }
}

const readLines = (store, chat) => readRow(store, chat).lines;

// The line records of one chat, as copies.
export function wakeRecords(store, chat) {
  return readLines(store, chat).map((line) => ({ ...line, ids: [...line.ids], ...(line.fresh ? { fresh: [...line.fresh] } : {}) }));
}

// Less than ms apart, either way: a clock that was set back by a day does not
// make a wait a day longer. One such change makes it at most three times as long.
const within = (ms, at, since) => Math.abs(at - since) < ms;
const started = (line) => Number.isFinite(line.started);
const isRetryLine = (line) => typeof line?.text === 'string' && line.text.endsWith(' Again.');
const setActive = (store, chat, now) => store.setState(ACTIVE_KEY(chat), String(now));

// Whether a line that has not started counts as lost: an hour after its chat
// was opened for it, or after the queueing if it never was. Its chat is not
// opened for it any more; its retry, if it has one, still comes.
const lineLost = (line, at) => !started(line) && line.pending !== true && !within(LINE_LOST_MS, at, line.opened ?? line.at);

// A queued retry line ("Again.") whose retry has not yet been shown by the
// PostToolUse hook, started, lost, or cancelled.
const unshownRetry = (line, at) => isRetryLine(line) && !started(line) && !lineLost(line, at) && !Number.isFinite(line.shown);

// Writes one chat's lines and hook-shown notice ids; with no lines left, the
// row goes. A line with no notices of its own left goes once it started or
// counts as lost; until then it is kept, so that the hook can tell its start
// from that of a later line with the same text, and so that the opener can
// open its chat. A row that would not change is not written.
function writeRow(store, chat, { lines, shown = [] }, at) {
  const kept = lines
    .filter((line) => line.pending === true || line.ids.length > 0 || !(started(line) || lineLost(line, at)))
    .map((line) => (started(line) || lineLost(line, at) ? withoutQueueId(line) : line));
  const raw = store.getState(WAKE_KEY(chat));
  if (kept.length === 0) {
    if (raw != null) store.db.prepare('DELETE FROM state WHERE key = ?').run(WAKE_KEY(chat));
    return;
  }
  const row = { chat, lines: kept };
  if (shown.length > 0) row.shown = shown;
  const value = JSON.stringify(row);
  if (value !== raw) store.setState(WAKE_KEY(chat), value);
}

// Ends every outstanding line of one chat.
export function clearWake(store, chat) {
  const drop = store.db.prepare('DELETE FROM state WHERE key = ?');
  drop.run(WAKE_KEY(chat));
  drop.run(OLD_AGAIN_KEY(chat));
}

// A wake line of ours starts while this chat holds no identity (hint.js,
// 2026-12-31): retire only the oldest unstarted line matching `prompt` (and
// any earlier unstarted non-pending lines before it in FIFO queue order, or a
// legacy `text === null` line if no exact text matched) by marking it started
// with no ids, clearing hook-shown ids, and letting writeRow drop the row only
// when no unstarted or pending lines remain. Later waiting lines and their
// queueIds survive for immediate reuse and background withdrawal.
export function retireNamelessWake(store, { chat, prompt, now = Date.now() } = {}) {
  const { lines } = readRow(store, chat);
  let index = typeof prompt === 'string'
    ? lines.findIndex((line) => !started(line) && line.text === prompt)
    : -1;
  if (index < 0) index = lines.findIndex((line) => !started(line) && line.text === null);
  const nextLines = lines.map((line, i) => {
    if (started(line)) return withoutQueueId({ ...line, ids: [] });
    if (index >= 0 && (i === index || (i < index && line.pending !== true))) {
      return withoutQueueId({ ...line, started: now, ids: [] });
    }
    return line;
  });
  writeRow(store, chat, { lines: nextLines, shown: [] }, now);
}

// A successful inbox call of a chat, inside its read's own transaction: it
// cancels the retry of every line of that chat. Lines that still wait stay,
// for the hook and the opener.
export function inboxRead(store, chat, { now = Date.now() } = {}) {
  setActive(store, chat, now);
  const { lines, shown } = readRow(store, chat);
  const next = lines.map((line) => ({
    ...line,
    ids: [],
    ...(unshownRetry(line, now) ? { shown: now } : {}),
  }));
  writeRow(store, chat, { lines: next, shown }, now);
}

// A prompt starts in a chat (hint.js, in the claim's transaction); unread is
// the chat's count of current notices, and unreadIds (when given) their ids.
// The start of a line of ours belongs to the oldest line with exactly that
// text that has not started: Codex starts queued messages one by one, in order
// (also a start that comes before the queue returned). A Codex that gives no
// prompt text cannot say whose prompt it is: the oldest queued line that has
// not started counts as started. The lines queued before the one that starts
// have started too, unseen: each counts as started at its queueing or opening,
// which leaves its retry's time as it was. True: the prompt is a line of ours
// with nothing left to show (nothing unread, or the PostToolUse hook already
// showed every unread notice and no retry is due), and the hook stops it.
export function promptSeen(store, { chat, prompt, unread, unreadIds, now }) {
  setActive(store, chat, now);
  const ours = isWakeMessage(prompt);
  const { lines, shown } = readRow(store, chat);
  const index = typeof prompt === 'string'
    ? (ours ? lines.findIndex((line) => !started(line) && line.text === prompt) : -1)
    : lines.findIndex((line) => !started(line) && line.pending !== true);
  const unreadSet = Array.isArray(unreadIds) ? new Set(unreadIds) : null;
  const shownSet = new Set(shown);
  const allShown = ours && unreadSet !== null && unreadSet.size > 0 && shown.length > 0 && unreadIds.every((id) => shownSet.has(id));
  const retryFromStarted = allShown && lines.some((line) => started(line) && line.ids.some((id) => unreadSet.has(id)) && isDue(line, now));
  const retryFromQueue = allShown && lines.some((line) => unshownRetry(line, now));
  const retryDue = retryFromStarted || retryFromQueue;

  let nextLines = lines;
  let changed = false;
  if (index >= 0) {
    nextLines = [...lines];
    for (let i = 0; i < index; i += 1) {
      if (!started(nextLines[i]) && nextLines[i].pending !== true) {
        nextLines[i] = withoutQueueId({ ...nextLines[i], started: dueSince(nextLines[i]) });
      }
    }
    nextLines[index] = withoutQueueId({ ...nextLines[index], started: now });
    changed = true;
  }

  let stop = ours && unread === 0;
  if (!stop && allShown) {
    if (!retryDue) {
      stop = true;
    } else {
      // This line runs as the due retry: consume the retry so neither waker
      // nor a waiting retry line repeats it.
      nextLines = nextLines.map((line, i) => {
        let updated = line;
        if (started(updated) && updated.ids.length > 0 && i !== index) updated = { ...updated, ids: [] };
        if (unshownRetry(updated, now)) updated = { ...updated, shown: now };
        return updated;
      });
      changed = true;
    }
  }

  if (changed) {
    const nextShown = unreadSet ? shown.filter((id) => unreadSet.has(id)) : shown;
    writeRow(store, chat, { lines: nextLines, shown: nextShown }, now);
  }
  return stop;
}

// A tool call ended in a running turn (tool-hint.js, inside a write
// transaction). Returns the fixed hint when a reminder is due (an unread
// notice no reminder showed yet, also when its line still waits in the queue,
// or the chat's 5-minute retry once due), else null. What it shows counts as
// shown in the chat's wake row, with ids and times only.
export function toolSeen(store, { chat, fallback, now }) {
  const identity = chatIdentity(store, chat);
  if (!identity) return null;
  const all = listUnread(store, { chat, fallback: currentFallback(fallback), now });
  if (all.length === 0) return null;
  const unread = new Set(all.map((notice) => notice.messageId));
  const { lines, shown } = readRow(store, chat);
  const announced = new Set(
    store.db.prepare('SELECT message_id FROM announced WHERE chat_id = ?').all(chat).map((row) => row.message_id),
  );
  const fresh = all.filter((notice) => !announced.has(notice.messageId)).map((notice) => notice.messageId);
  const unshownFromLines = [];
  for (const line of lines) {
    if (started(line)) continue;
    for (const id of line.ids) {
      if (unread.has(id)) unshownFromLines.push(id);
    }
  }
  const firstShownIds = [...new Set([...fresh, ...unshownFromLines])];
  const retryFromStarted = lines.some((line) => started(line) && line.ids.some((id) => unread.has(id)) && isDue(line, now));
  const retryFromQueue = lines.some((line) => unshownRetry(line, now));
  const retryDue = retryFromStarted || retryFromQueue;
  if (firstShownIds.length === 0 && !retryDue) return null;

  const reserve = store.db.prepare('INSERT OR IGNORE INTO announced (message_id, chat_id) VALUES (?, ?)');
  for (const id of fresh) reserve.run(id, chat);

  const firstSet = new Set(firstShownIds);
  const nextLines = lines.map((line) => {
    let nextIds = line.ids.filter((id) => unread.has(id));
    let nextFresh = line.fresh;
    if (!started(line)) {
      nextIds = nextIds.filter((id) => !firstSet.has(id));
      if (line.pending === true && Array.isArray(nextFresh)) {
        nextFresh = nextFresh.filter((id) => !firstSet.has(id));
      }
    } else if (retryDue) {
      nextIds = [];
    }
    const markShown = retryDue && unshownRetry(line, now);
    return {
      ...line,
      ids: nextIds,
      ...(nextFresh !== undefined ? { fresh: nextFresh } : {}),
      ...(markShown ? { shown: now } : {}),
    };
  });
  if (firstShownIds.length > 0) {
    nextLines.push({ token: randomBytes(8).toString('hex'), text: null, ids: firstShownIds, at: now, started: now });
  }
  const nextShown = [...new Set([...shown.filter((id) => unread.has(id)), ...all.map((notice) => notice.messageId)])];
  writeRow(store, chat, { lines: nextLines, shown: nextShown }, now);
  return hintText(identity.bot, all.length);
}

// When a line's retry counts from: the first start of that line that the
// prompt hook saw; with none seen, the end of the queue or the opening of its
// chat, whichever is later.
const dueSince = (line) => (started(line) ? line.started : Math.max(line.at, line.opened ?? -Infinity));

// Whether a line's retry is due now: it went out, still has notices of its
// own, no line carries it yet, and its 5 minutes are over.
const isDue = (line, at) => line.pending !== true && line.ids.length > 0 && !within(RETRY_MS, at, dueSince(line));

// Whether a line of ours still waits in its chat's queue: queued, not seen
// starting, not lost, and less than 5 minutes past its queueing or opening
// (after that it may have started without the hooks, and its retry is due).
// While one waits, no other line of ours is queued there (maintainer, 2026-12-28):
// it counts for every unread notice, because the turn it starts reads the
// whole inbox, and a notice that comes meanwhile is announced by it.
const waits = (line, at) => line.pending !== true && !started(line) && !lineLost(line, at) && within(RETRY_MS, at, dueSince(line));

const keysLike = (db, prefix) =>
  db.db.prepare('SELECT key FROM state WHERE key LIKE ? ORDER BY key').all(`${prefix}%`).map((row) => row.key).filter((key) => key.startsWith(prefix) && key.length > prefix.length);

// At the start of a round, inside lease.commit, for every chat, also one that
// holds no name now. A line that a stopped round left pending may have been
// queued, so it stays as a line with no retry, and its claims and attempts
// stay. Then each line keeps only the ids that are still eligible and routed
// to that chat, and a line with none left goes once it started or counts as
// lost. Rows of test builds before the fifth review (codex-wake-again) go.
function sweep(db, { at, fallback }) {
  for (const key of keysLike(db, OLD_AGAIN_KEY(''))) db.db.prepare('DELETE FROM state WHERE key = ?').run(key);
  // The fallback name is read only when a row is there to check, once.
  let resolved = null;
  const name = () => (resolved ??= { value: currentFallback(fallback) }).value;
  for (const key of keysLike(db, WAKE_KEY(''))) {
    const chat = key.slice(WAKE_KEY('').length);
    let { lines, shown } = readRow(db, chat);
    lines = lines.map((line) => (line.pending === true ? settled(line, { ids: [], at, markRetryShown: true }) : line));
    if (lines.some((line) => line.ids.length > 0) || shown.length > 0) {
      const unread = new Set(listUnread(db, { chat, fallback: name(), now: at }).map((notice) => notice.messageId));
      lines = lines.map((line) => ({ ...line, ids: line.ids.filter((id) => unread.has(id)) }));
      shown = shown.filter((id) => unread.has(id));
    }
    writeRow(db, chat, { lines, shown }, at);
  }
}

// A line whose queue is over: no longer pending, with the given ids and time.
// An opaque submission id is attached only when the line has not already
// started (2026-12-31).
function settled(line, { ids, at, markRetryShown = false, queueId = null }) {
  const { pending, fresh, queueId: _dropped, ...rest } = line;
  const tracked = !started(line) && isQueueId(queueId) ? { queueId } : {};
  return {
    ...rest,
    ...tracked,
    ids,
    at,
    ...(markRetryShown && isRetryLine(line) && !Number.isFinite(line.shown) ? { shown: at } : {}),
  };
}

// The chats that hold an identity, in a fixed order.
function heldChats(db) {
  return db.db.prepare('SELECT chat_id FROM chats ORDER BY bot, name, chat_id').all().map((row) => row.chat_id);
}

// One chat's selection, inside lease.commit. Returns null (no wake) or what
// the queue needs and what a definite failure releases. A chat has one shared
// retry: it is due once the earliest line that still owes one is 5 minutes
// past its start (or its queue), and then it carries every line that went
// out, so a later notice never moves it later (maintainer, 2026-12-28). One line
// carries that retry and every notice not yet announced: a notice is first
// announced in the round whose selection finds it, also in a retry's line,
// and the next shared retry follows 5 minutes after that line at the latest.
function select(db, chat, { now, clock, fallback, opens }) {
  const identity = chatIdentity(db, chat);
  if (!identity) return null;
  const at = now ?? clock();
  const all = listUnread(db, { chat, fallback: currentFallback(fallback), now: at });
  const unread = new Set(all.map((notice) => notice.messageId));
  const { lines, shown } = readRow(db, chat);
  const nextShown = shown.filter((id) => unread.has(id));
  const waiting = lines.filter((line) => waits(line, at));
  const owing = lines.filter((line) => line.pending !== true && line.ids.some((id) => unread.has(id)));
  const retries = waiting.length === 0 && owing.some((line) => isDue(line, at)) ? owing : [];
  const due = all.filter((notice) => attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) === 0);
  if (retries.length === 0 && due.length === 0) return null;
  const reserve = db.db.prepare('INSERT OR IGNORE INTO announced (message_id, chat_id) VALUES (?, ?)');
  for (const notice of due) recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
  const fresh = new Set();
  for (const notice of all) {
    if (Number(reserve.run(notice.messageId, chat).changes) > 0) fresh.add(notice.messageId);
  }
  const causes = due.filter((notice) => fresh.has(notice.messageId)).map((notice) => notice.messageId);
  if (retries.length === 0 && causes.length === 0) {
    // Every due notice was hinted in that chat already: no wake. Undo the
    // reservations of the others (an earlier wake for them failed), so their
    // hint is not lost.
    release(db, chat, fresh);
    return null;
  }
  if (waiting.length > 0) {
    // A line of ours still waits there: the newest such line announces the
    // new notices too, and they owe their retry from it. No line is queued.
    const host = waiting.at(-1).token;
    writeRow(db, chat, { lines: lines.map((line) => (line.token === host ? { ...line, ids: [...line.ids, ...causes] } : line)), shown: nextShown }, at);
    return null;
  }
  const retry = retries.length > 0;
  const text = wakeMessage(identity.bot, all.length, { again: retry });
  const token = randomBytes(8).toString('hex');
  const carried = new Set(retries.map((line) => line.token));
  const next = lines.map((line) => (carried.has(line.token) ? { ...line, ids: [] } : line));
  next.push({ token, text, ids: causes, fresh: [...fresh], pending: true, ...(opens && isChatId(chat) ? { open: true } : {}) });
  writeRow(db, chat, { lines: next, shown: nextShown }, at);
  const messages = retry ? all.map((notice) => notice.messageId) : [...fresh];
  return { bot: identity.bot, text, fresh: [...fresh], token, messages };
}

// After a queue that ended well, or whose outcome is uncertain: the line
// waits in the chat's queue, from the given time. Queued, it may retry if a
// read did not cancel it; uncertain, it never does.
function settle(db, chat, token, { at, retry, queueId = null }) {
  const { lines, shown } = readRow(db, chat);
  writeRow(
    db,
    chat,
    {
      lines: lines.map((line) => (
        line.token === token && line.pending === true
          ? settled(line, { ids: retry ? line.ids : [], at, markRetryShown: !retry, queueId: retry ? queueId : null })
          : line
      )),
      shown,
    },
    at,
  );
}

// Claims at most one eligible wake line for background withdrawal inside
// lease.commit: unstarted, non-pending, non-lost, carrying a tracked queueId,
// whose chat currently has 0 unread notices. Strips queueId and clears stale
// ids in the same transaction while preserving other lines and hook state
// (2026-12-31).
function claimWithdrawal(db, { at, fallback }) {
  let resolved = null;
  const name = () => (resolved ??= { value: currentFallback(fallback) }).value;
  for (const key of keysLike(db, WAKE_KEY(''))) {
    const chat = key.slice(WAKE_KEY('').length);
    const { lines, shown } = readRow(db, chat);
    const index = lines.findIndex((line) => (
      !started(line) &&
      line.pending !== true &&
      !lineLost(line, at) &&
      isQueueId(line.queueId)
    ));
    if (index < 0) continue;
    if (listUnread(db, { chat, fallback: name(), now: at }).length > 0) continue;
    const target = lines[index];
    const nextLines = lines.map((line, i) => (
      i === index ? { ...withoutQueueId(line), ids: [] } : line
    ));
    writeRow(db, chat, { lines: nextLines, shown }, at);
    return { chat, token: target.token, queueId: target.queueId };
  }
  return null;
}

// Removes only the withdrawn line token after { deleted: true } under the
// same lease generation, preserving all other lines and hook state (2026-12-31).
function removeWithdrawn(db, chat, token, at) {
  const { lines, shown } = readRow(db, chat);
  const nextLines = lines.filter((line) => !(
    line.token === token &&
    !started(line) &&
    line.pending !== true &&
    line.ids.length === 0
  ));
  writeRow(db, chat, { lines: nextLines, shown }, at);
}

// The line of a queue that definitely failed: it is not in the chat's queue.
function drop(db, chat, token, fallbackFresh, at) {
  const { lines, shown } = readRow(db, chat);
  const pending = lines.find((line) => line.token === token);
  release(db, chat, pending?.fresh ?? fallbackFresh);
  writeRow(db, chat, { lines: lines.filter((line) => line.token !== token), shown }, at);
}

function release(db, chat, ids) {
  const remove = db.db.prepare('DELETE FROM announced WHERE message_id = ? AND chat_id = ?');
  for (const id of ids) remove.run(id, chat);
}

// One round's own lease generation: a later one (the same Lease object won the
// lease back) is not this round's lease. commit gives { value }, or null when
// the lease is lost.
function roundOf(lease) {
  const generation = lease.generation;
  const ours = () => lease.generation === generation;
  return {
    held: () => lease.check() && ours(),
    commit(fn) {
      try {
        return {
          value: lease.commit((db) => {
            if (!ours()) throw leaseLostError();
            return fn(db);
          }),
        };
      } catch (error) {
        if (error?.code === LEASE_LOST) return null;
        throw error;
      }
    },
  };
}

export async function wakeDue(store, { lease, queue, dequeue = null, now, clock = Date.now, log = defaultLog, fallback, signal, leaseSignal = null, opens = false } = {}) {
  const { held, commit } = roundOf(lease);
  const roundAbort = new AbortController();
  const abortRound = () => roundAbort.abort();
  if (signal?.aborted || leaseSignal?.aborted) roundAbort.abort();
  signal?.addEventListener('abort', abortRound, { once: true });
  leaseSignal?.addEventListener('abort', abortRound, { once: true });
  const stillHeld = () => {
    if (roundAbort.signal.aborted) return false;
    if (held()) return true;
    roundAbort.abort();
    return false;
  };
  try {
    // Each line of a wake that did not work comes with what it is about, so
    // that the background process can keep it for a tool server (untold.js).
    const told = (kind, bot, chat, messages) => log(untoldLine(kind, { bot, chat }), { kind, chat, messages });
    const lostInFlight = (bot, chat, fresh) => told('lost-in-flight', bot, chat, fresh);
    const listed = commit((db) => {
      sweep(db, { at: now ?? clock(), fallback });
      return heldChats(db);
    });
    if (!listed) return [];

    // Withdraw tracked wake lines whose chat now has 0 unread notices, one
    // per-dispatch claim commit at a time, before selecting new wakes
    // (2026-12-31). Silent fallback on every skip, failure, or takeover.
    if (typeof dequeue === 'function') {
      const attempted = new Set();
      while (!roundAbort.signal.aborted) {
        const claimed = commit((db) => claimWithdrawal(db, { at: now ?? clock(), fallback }));
        if (!claimed) {
          roundAbort.abort();
          return [];
        }
        const target = claimed.value;
        if (!target || attempted.has(target.token)) break;
        attempted.add(target.token);
        if (!stillHeld()) return [];
        let deleted = false;
        try {
          deleted = (await dequeue(target.chat, target.queueId, { signal: roundAbort.signal, stillHeld })) === true;
        } catch {
          deleted = false;
        }
        if (!stillHeld()) return [];
        if (deleted) {
          const removed = commit((db) => removeWithdrawn(db, target.chat, target.token, now ?? clock()));
          if (!removed) {
            roundAbort.abort();
            return [];
          }
        }
      }
    }

    const tried = [];
    for (const chat of listed.value) {
      if (signal?.aborted || roundAbort.signal.aborted) return tried;
      const selected = commit((db) => select(db, chat, { now, clock, fallback, opens }));
      if (!selected) return tried; // lease lost: stop, write nothing more
      const picked = selected.value;
      if (!picked) continue;
      const { bot, text, fresh, token, messages } = picked;
      // A round that lost the lease queues nothing.
      if (!held()) {
        told('lost-before', bot, chat, messages);
        return tried;
      }
      let outcome;
      try {
        outcome = await queue(chat, text, signal ? { signal } : undefined);
      } catch {
        outcome = false;
      }
      if (!held()) {
        lostInFlight(bot, chat, messages);
        return tried;
      }
      const at = now ?? clock();
      const queuedOk = outcome === true || outcome?.ok === true;
      const queueId = queuedOk && isQueueId(outcome?.queueId) ? outcome.queueId : null;
      if (queuedOk) {
        if (!commit((db) => settle(db, chat, token, { at, retry: true, queueId }))) {
          lostInFlight(bot, chat, messages);
          return tried;
        }
        tried.push({ bot, chat, ok: true });
      } else if (outcome === UNKNOWN) {
        if (!commit((db) => settle(db, chat, token, { at, retry: false }))) {
          lostInFlight(bot, chat, messages);
          return tried;
        }
        told('unknown', bot, chat, messages);
        tried.push({ bot, chat, ok: false, unknown: true });
      } else {
        const released = commit((db) => {
          drop(db, chat, token, fresh, at);
        });
        if (!released) {
          lostInFlight(bot, chat, messages);
          return tried;
        }
        // Its one line says which of its notices the hint shows.
        const kind = fresh.length === messages.length ? 'not-queued' : fresh.length === 0 ? 'not-queued-held' : 'not-queued-some';
        told(kind, bot, chat, messages);
        tried.push({ bot, chat, ok: false });
      }
    }
    return tried;
  } finally {
    signal?.removeEventListener('abort', abortRound);
    leaseSignal?.removeEventListener('abort', abortRound);
  }
}

const chatSetAt = (db, chat) => db.db.prepare('SELECT set_at FROM chats WHERE chat_id = ?').get(chat)?.set_at ?? -Infinity;

// Whether the opener may open a line's chat for it now: the line went out,
// may be opened for, has not started, was not opened for, is not lost, and
// has waited LINE_WAIT_MS. The oldest such line of a chat decides; a newer
// line does not move its time.
const toOpen = (line, at) => line.open === true && line.pending !== true && !started(line) && line.opened === undefined && !lineLost(line, at) && !within(LINE_WAIT_MS, at, line.at);

// The chat to open now, or null, inside lease.commit.
function chatToOpen(db, { at, fallback }) {
  if (within(LINE_WAIT_MS, at, Number(db.getState(OPENED_KEY) ?? -Infinity))) return null; // let the last one load
  const resolved = currentFallback(fallback);
  // The chat's last prompt or inbox call; or the call that gave it its name,
  // in a turn whose prompt came before the chat had one.
  const activeAt = (chat) =>
    Math.max(Number(db.getState(ACTIVE_KEY(chat)) ?? -Infinity), chatSetAt(db, chat));
  return heldChats(db).find((chat) => {
    if (!isChatId(chat) || !readLines(db, chat).some((line) => toOpen(line, at))) return false;
    if (within(BUSY_MS, at, activeAt(chat))) return false;
    return listUnread(db, { chat, fallback: resolved, now: at }).length > 0;
  }) ?? null;
}

// Loads one chat whose line has waited too long: Codex starts a queued line
// only in a loaded chat. Once per line, and only while ChatGPT is behind
// another app and the user pauses; else asked again in a later round. Everything is read again
// after the question, in the transaction that marks the chat as opened. The
// opening counts for every line of that chat that waits for one then, also a
// line queued less than LINE_WAIT_MS ago; a line queued later gets its own.
// Resolves the chat that was opened, or null.
export async function openWaiting(store, { lease, opener, now, clock = Date.now, log = defaultLog, fallback, signal } = {}) {
  const { commit } = roundOf(lease);
  const pick = (db) => chatToOpen(db, { at: now ?? clock(), fallback });
  if (!commit(pick)?.value) return null;
  const front = await opener.behind({ signal });
  if (!front || signal?.aborted) return null;
  const chat = commit((db) => {
    const picked = pick(db);
    if (picked) {
      const opened = now ?? clock();
      const { lines, shown } = readRow(db, picked);
      writeRow(
        db,
        picked,
        {
          lines: lines.map((line) => (
            line.open === true && line.pending !== true && !started(line) && line.opened === undefined && !lineLost(line, opened) ? { ...line, opened } : line
          )),
          shown,
        },
        opened,
      );
      db.setState(OPENED_KEY, String(opened));
    }
    return picked;
  })?.value;
  if (!chat) return null;
  if (await opener.open(chat, { front, signal })) return chat;
  let unread = [];
  try {
    unread = listUnread(store, { chat, fallback: currentFallback(fallback), now: now ?? clock() }).map((notice) => notice.messageId);
  } catch {
    // the line still comes; with no notices the background process keeps nothing
  }
  log(untoldLine('not-opened', { chat }), { kind: 'not-opened', chat, messages: unread });
  return null;
}

export function startWaker({ store, lease, queue, dequeue = null, opener = null, everyMs = 1000, clock = Date.now, log = defaultLog, onError, fallback, leaseSignal = null } = {}) {
  let stopped = false;
  const controller = new AbortController();
  const options = { lease, clock, log, fallback, signal: controller.signal };
  const currentLeaseSignal = typeof leaseSignal === 'function' ? leaseSignal : () => leaseSignal;
  // One run of work at a time; the promise it gives is the last run's.
  const single = (work) => {
    let running = false;
    let current = Promise.resolve();
    return () => {
      if (stopped || running) return current;
      running = true;
      current = (async () => {
        try {
          await work();
        } catch (error) {
          try {
            onError?.(error);
          } catch {
            // a failing callback stops nothing
          }
        } finally {
          running = false;
        }
      })();
      return current;
    };
  };
  const wake = single(() => wakeDue(store, { ...options, queue, dequeue, leaseSignal: currentLeaseSignal(), opens: opener !== null }));
  // Beside the wakes: an opening looks after the front app for some seconds,
  // and other chats do not wait for that.
  const load = single(() => (opener ? openWaiting(store, { ...options, opener }) : null));
  const round = () => {
    wake();
    load();
  };
  const timer = setInterval(round, everyMs);
  timer.unref?.();
  round();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      controller.abort();
      return Promise.all([wake(), load()]).then(() => {});
    },
  };
}

const execFileAsync = promisify(execFile);
const BUNDLED = /\/ChatGPT\.app\/Contents\/Resources\/codex-cli\/(?:[^/]+\/)*codex$/;

// The Codex CLI bundled in the ChatGPT app, and nothing else in the app.
export function isBundledCodex(path) {
  return typeof path === 'string' && path.startsWith('/') && !/\/\.{1,2}\//.test(path) && BUNDLED.test(path);
}

function parseQueueId(stdout, chat) {
  if (typeof stdout !== 'string' || typeof chat !== 'string' || chat === '') return null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = QUEUE_OUT.exec(rawLine.trim());
    if (match && match[2] === chat && isQueueId(match[1])) return match[1];
  }
  return null;
}

// The app's own codex, no shell, no other flags, a time limit. Resolves
// { ok: true, queueId } when stdout names a matching opaque submission id,
// true (queued without a parseable matching id), false (definite failure:
// not the bundled codex, spawn error, non-zero exit) or 'unknown' (timed out,
// maxBuffer, or stopped on close: it may have queued). Never throws.
export function codexQueue(codexPath, { run = execFileAsync, timeoutMs = 15000 } = {}) {
  return async (chat, message, { signal } = {}) => {
    if (!isBundledCodex(codexPath)) return false;
    if (signal?.aborted) return UNKNOWN;
    try {
      const result = await runKillable(run, codexPath, ['queue', '--thread', chat, '--message', message], { signal, timeoutMs });
      if ((result?.code ?? result?.exitCode ?? 0) !== 0) return false;
      const queueId = parseQueueId(result?.stdout, chat);
      return queueId ? { ok: true, queueId } : true;
    } catch (error) {
      if (
        error?.killed === true ||
        (typeof error?.signal === 'string' && error.signal !== '') ||
        error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      ) {
        return UNKNOWN;
      }
      return false;
    }
  };
}

// Best-effort withdrawal of one tracked wake line via the bundled Codex CLI's
// stdio `app-server` (`thread/queue/delete`), with no shell, a strict
// fail-closed local daemon socket guard under consistently resolved
// CODEX_HOME, a hard SIGKILL timeout, and lease/abort cancellation before
// spawning and again synchronously after `initialize` before sending
// `thread/queue/delete` (2026-12-31). Resolves true only on `{ deleted: true }`,
// else false. Never throws.
export function codexDequeue(
  codexPath,
  {
    spawn = spawnChild,
    timeoutMs = DEQUEUE_TIMEOUT_MS,
    env = process.env,
    home = os.homedir(),
    cwd = process.cwd(),
    lstat = fs.lstatSync,
    // Test seam: schedules the hard timeout callback and returns a cancel
    // function; defaults to setTimeout/clearTimeout (2026-12-31).
    later = defaultLater,
  } = {},
) {
  return async (chat, queuedSubmissionId, { signal, stillHeld } = {}) => {
    if (!isBundledCodex(codexPath)) return false;
    if (typeof chat !== 'string' || chat === '' || !isQueueId(queuedSubmissionId)) return false;
    if (signal?.aborted) return false;
    if (!checkHeld(stillHeld)) return false;

    const hasCodexHome = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME !== '';
    const codexHome = hasCodexHome ? path.resolve(cwd, env.CODEX_HOME) : path.join(home, '.codex');
    const controlSock = path.join(codexHome, 'app-server-control', 'app-server-control.sock');
    try {
      lstat(controlSock);
      return false;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return false;
    }

    const childEnv = { ...env };
    if (hasCodexHome) childEnv.CODEX_HOME = codexHome;

    let child;
    try {
      child = spawn(codexPath, ['app-server'], {
        shell: false,
        cwd: PLUGIN_DIR,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      return false;
    }
    if (!child) return false;

    if (!child.stdin || !child.stdout) {
      return new Promise((resolve) => {
        let settled = false;
        let cancelTimer = null;
        const done = () => {
          if (settled) return;
          settled = true;
          try { cancelTimer?.(); } catch {}
          resolve(false);
        };
        // Register error handlers before inspecting/killing so a late spawn
        // error (e.g. EMFILE on missing pipes) never crashes the host process.
        child.on?.('error', done);
        child.stdin?.on?.('error', () => {});
        child.stdout?.on?.('error', () => {});
        child.once?.('exit', done);
        child.once?.('close', done);
        try { child.stdin?.destroy?.(); } catch {}
        try { child.stdout?.destroy?.(); } catch {}
        const alreadyGone =
          (child.exitCode !== null && child.exitCode !== undefined) ||
          (child.signalCode !== null && child.signalCode !== undefined);
        if (alreadyGone || typeof child.on !== 'function') {
          done();
          return;
        }
        try {
          cancelTimer = later(timeoutMs, done);
        } catch {
          done();
          return;
        }
        try {
          child.kill?.('SIGKILL');
        } catch {
          // error/exit/close or timeout will settle
        }
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      let exited = false;
      let spawnErrored = false;
      let killing = false;
      let resultValue = false;
      let phase = 'init';
      let buffer = '';
      let bufferedBytes = 0;
      let cancelTimer = null;

      const finish = (value) => {
        if (settled) return;
        settled = true;
        try { cancelTimer?.(); } catch {}
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };

      const killAndFail = () => {
        resultValue = false;
        if (exited || spawnErrored) {
          finish(false);
          return;
        }
        if (!killing) {
          killing = true;
          try { child.stdout.destroy(); } catch {}
          try { child.stdin.destroy(); } catch {}
          try { child.kill('SIGKILL'); } catch {}
          if (child.exitCode !== null || child.signalCode !== null) {
            exited = true;
            finish(false);
          }
        }
      };

      // Attach error listeners first so child or pipe errors never go uncaught.
      child.on('error', () => {
        spawnErrored = true;
        finish(false);
      });

      child.stdin.on('error', () => {
        if (phase !== 'closing') killAndFail();
      });

      child.stdout.on('error', () => {
        killAndFail();
      });

      const onAbort = () => killAndFail();
      try {
        cancelTimer = later(timeoutMs, () => killAndFail());
      } catch {
        killAndFail();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      const safeWrite = (payload) => {
        try {
          child.stdin.write(payload);
          return true;
        } catch {
          killAndFail();
          return false;
        }
      };

      child.once('exit', () => {
        exited = true;
        if (killing) finish(false);
      });

      child.once('close', () => {
        exited = true;
        finish(resultValue);
      });

      const handleLine = (rawLine) => {
        if (settled || killing || phase === 'closing') return;
        const trimmed = rawLine.trim();
        if (trimmed === '') return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          killAndFail();
          return;
        }
        if (!msg || typeof msg !== 'object') {
          killAndFail();
          return;
        }
        if (phase === 'init') {
          if (msg.id !== 1) return;
          if (msg.error !== undefined || msg.result === undefined) {
            killAndFail();
            return;
          }
          if (signal?.aborted || !checkHeld(stillHeld)) {
            killAndFail();
            return;
          }
          phase = 'delete';
          if (!safeWrite(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`)) return;
          safeWrite(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'thread/queue/delete',
              params: { threadId: chat, queuedSubmissionId },
            })}\n`,
          );
          return;
        }
        if (phase === 'delete') {
          if (msg.id !== 2) return;
          if (msg.error !== undefined || typeof msg.result?.deleted !== 'boolean') {
            killAndFail();
            return;
          }
          phase = 'closing';
          resultValue = msg.result.deleted === true;
          try {
            child.stdin.end();
          } catch {
            // close/exit will settle
          }
        }
      };

      child.stdout.on('data', (chunk) => {
        if (settled || killing || phase === 'closing') return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        bufferedBytes += buf.length;
        if (bufferedBytes > MAX_DEQUEUE_STDOUT_BYTES) {
          killAndFail();
          return;
        }
        buffer += buf.toString('utf8');
        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          handleLine(line);
          if (settled || killing || phase === 'closing') return;
        }
      });

      if (signal?.aborted) {
        killAndFail();
        return;
      }

      safeWrite(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'heyfleet', version: packageVersion() },
            capabilities: { experimentalApi: true },
          },
        })}\n`,
      );
    });
  };
}

function defaultLog(line) {
  process.stderr.write(`${line}\n`);
}
