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
// `announced`, and sets the chat's hold. So a prompt during the queue does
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
// more and stops: its claims, attempt and hold stay; those notices
// get no wake and no hint of their own, stay unread for that chat's inbox, and
// a later hint for that chat counts them.
// The final check before the queue and the launch of `codex queue` are two
// steps, so a takeover between the check and the launch can still queue once
// and is then logged as lost in flight with no further writes.
//
// A notice not yet announced in a chat gets a line in the next round, also
// while an earlier line of ours waits there or has started a turn: no wake
// waits for a read or for an earlier line (maintainer, 2026-12-28).
// `codex queue` adds a line at the end of the chat's queue, and Codex starts
// queued messages one by one, in order, once the chat is idle, so a line
// never stops a running turn or goes ahead of an earlier one. Codex starts a
// queued line only in a chat that the app has loaded, so with an opener
// (opener.js) the hold marks the newest line as waiting until the prompt
// hook sees it start (promptSeen). When it has waited LINE_WAIT_MS,
// openWaiting loads the chat once.
// It waits longer after a prompt or an inbox call in that chat (BUSY_MS): a
// turn can still be running, and then the line starts by itself. A line that
// has not started LINE_LOST_MS after its chat was opened, or after the
// queueing if it never was, counts as lost: it may never have been queued, or
// the user deleted it: its chat is not opened for it any more, and the next
// round forgets its hold and its retry row.
// Outcomes: queued keeps everything; a definite failure (no
// bundled codex, spawn error, non-zero exit) releases only this attempt's new
// pairs and its hold inside lease.commit, logs one line, and the hint shows
// at the chat's next prompt; an unknown outcome (a timeout: the queue may
// have happened) keeps the pairs and hold, as the shared rule says for
// uncertain delivery, and logs one line. The time limit kills with SIGKILL,
// so a child that catches SIGTERM and exits 0 is not taken for a queued wake.
// Notices the routing gives no chat, and chats with no
// identity are never queued. A chat that sets its identity later gets its own
// attempt: attempts are counted per chat.
//
// The retry of a line that nobody read (docs/design.md "When a wake is not
// read", 2026-12-28), as in core/copilot-waker.js: a first line writes a
// pending row codex-wake-again:<chat> = {token, pending, ids} with its
// attempts and hold; an inbox call deletes it (inboxRead, also while the line
// still waits), and so does clearing the hold. After the queue ended well the
// row is promoted, if it is still this round's, with the time the queue ended.
// It is due 5 minutes after the line started (the hold's time, which the
// prompt hook writes), or, while no start was seen, after the queueing or the
// opening of its chat, whichever is later. The retry's round deletes the row
// before its queue; its own line follows the rules of any line. A first line
// queued while an earlier one waits for its retry shares that retry: its
// marker waits in the row as `next`, and once its queue ended well the row
// holds the notices of both, due from the later line; if it does not go out,
// the earlier line keeps its retry and its hold (maintainer, 2026-12-28). When the
// first line had not been seen starting, two lines of ours wait, in that
// order, and the hold is the retry's (`again: true` while it waits): the
// retry's line ends with "Again." (decisions 8 and 12 of the change), so the
// start of a line without it leaves the hold waiting. A start that the hook saw counts for the 5 minutes also
// when it came before the queue returned. A row whose notices are gone is
// removed with the hold in the round that finds it. A failed retry ends the
// hold, and its one line says whether the hint shows its notices.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { attemptCount, hintText, listUnread, recordAttempt } from '../core/notices.js';
import { untoldLine } from './untold.js';
import { LEASE_LOST, leaseLostError } from '../core/lease.js';
import { chatIdentity, currentFallback, isName } from '../core/chats.js';
import { isChatId, runKillable } from './opener.js';

const CHANNEL = 'queue';
const LINE_WAIT_MS = 30 * 1000;
const BUSY_MS = 5 * 60 * 1000;
const LINE_LOST_MS = 60 * 60 * 1000;
const UNKNOWN = 'unknown';
const WAKE_KEY = (chat) => `codex-wake-chat:${chat}`;
const AGAIN_KEY = (chat) => `codex-wake-again:${chat}`;
const RETRY_MS = 5 * 60 * 1000;
const ACTIVE_KEY = (chat) => `codex-active:${chat}`; // the chat's last prompt or inbox call
const OPENED_KEY = 'codex-last-open'; // when a chat was last opened, whichever it was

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

// Whether text is the line of a retry.
const isAgainLine = (text) => isWakeMessage(text) && text.endsWith(' Again.');

// The count of unread notices in a line of ours, or null.
const countOf = (text) => (isWakeMessage(text) ? Number(/^heyfleet: ([1-9]\d*) /.exec(text)[1]) : null);

// The name that a line of ours is for, or null.
const nameOf = (text) => (isWakeMessage(text) ? /^heyfleet: [1-9]\d* unread for ([a-z0-9-]+)\. /.exec(text)[1] : null);

// A line of ours that is not the one the hold waits for. While a hold waits,
// a line of the other kind: a retry's line ("Again.") for the hold of a first
// line, a line without it for the hold of a retry, also with no row (fourth
// code review, 2026-12-28). While a first line's row is there, a retry's
// line, or a line whose count or name is not the one that the first line
// named (another wake's line, for example of one whose notices expired; third
// and fourth code reviews). Its start is not that line's start.
const otherLine = (row, hold, prompt) => isWakeMessage(prompt) && (
  (isWaiting(hold) && (hold.again === true) !== isAgainLine(prompt)) ||
  (row !== null && (isAgainLine(prompt) ||
    (Number.isInteger(row.n) && countOf(prompt) !== row.n) ||
    (isName(row.bot) && nameOf(prompt) !== row.bot))));

// The outstanding wake of one chat, or null: {chat, at}, with waiting: true
// while its line has not started, and opened once its chat was opened for it.
export function wakeHold(store, chat) {
  const raw = store.getState(WAKE_KEY(chat));
  if (!raw) return null;
  try {
    const hold = JSON.parse(raw);
    return typeof hold?.chat === 'string' && Number.isFinite(hold?.at) ? hold : null;
  } catch {
    return null;
  }
}

// The marker of a later first wake whose send has not ended well yet, kept
// in the row of an earlier first wake that waits for its retry, or null.
function nextOf(row) {
  const next = row?.next;
  return typeof next?.token === 'string' && Array.isArray(next?.ids) ? next : null;
}

const dropAgain = (store, chat) => store.db.prepare('DELETE FROM state WHERE key = ?').run(AGAIN_KEY(chat));

// Ends one chat's outstanding wake, and its retry; with value, only if it is
// still that one.
export function clearWake(store, chat, value) {
  if (value === undefined) {
    store.db.prepare('DELETE FROM state WHERE key = ?').run(WAKE_KEY(chat));
    dropAgain(store, chat);
  } else if (Number(store.db.prepare('DELETE FROM state WHERE key = ? AND value = ?').run(WAKE_KEY(chat), value).changes) > 0) {
    dropAgain(store, chat);
  }
}

// The retry row of one chat, or null.
function againRow(store, chat) {
  const raw = store.getState(AGAIN_KEY(chat));
  if (!raw) return null;
  try {
    const row = JSON.parse(raw);
    if (typeof row?.token !== 'string' || !Array.isArray(row?.ids)) return null;
    if (row.pending !== true && !Number.isFinite(row.at)) return null;
    return row;
  } catch {
    return null;
  }
}

// Less than ms apart, either way: a clock that was set back by a day does not
// make a wait a day longer. One such change makes it at most three times as long.
const within = (ms, at, since) => Math.abs(at - since) < ms;
const isWaiting = (hold) => hold?.waiting === true;
const setActive = (store, chat, now) => store.setState(ACTIVE_KEY(chat), String(now));

// A successful inbox call of a chat, inside its read's own transaction. It
// ends the hold, but not that of a line that still waits in Codex's queue;
// either way it cancels the retry.
export function inboxRead(store, chat, { now = Date.now() } = {}) {
  setActive(store, chat, now);
  if (!isWaiting(wakeHold(store, chat))) clearWake(store, chat);
  else dropAgain(store, chat);
}

// A prompt starts in a chat (hint.js, in the claim's transaction); unread is
// the chat's count of current notices. True: the prompt is a line of ours
// that nobody needs any more, and the hook stops it. A Codex that gives no
// prompt text cannot say whose prompt it is: a waiting line counts as started.
export function promptSeen(store, { chat, prompt, unread, now }) {
  setActive(store, chat, now);
  const ours = isWakeMessage(prompt);
  const hold = wakeHold(store, chat);
  const row = againRow(store, chat);
  // The line of a later first wake whose queue has not ended yet is its own.
  const pending = nextOf(row);
  const next = pending && ours && !isAgainLine(prompt) && countOf(prompt) === pending.n && nameOf(prompt) === pending.bot ? pending : null;
  // Another wake's line changes nothing here; the hook stops it when nothing
  // is unread, as any line of ours.
  if (next === null && otherLine(row, hold, prompt)) return unread === 0;
  if (ours && unread === 0) {
    clearWake(store, chat);
    return true;
  }
  // The first start of a first line that the hook sees counts for its retry,
  // in any chat (the row exists only until the retry is queued).
  if (next !== null) {
    if (!Number.isFinite(next.started)) store.setState(AGAIN_KEY(chat), JSON.stringify({ ...row, next: { ...next, started: now } }));
  } else if (ours || (typeof prompt !== 'string' && isWaiting(hold))) {
    if (row && !Number.isFinite(row.started)) store.setState(AGAIN_KEY(chat), JSON.stringify({ ...row, started: now }));
  }
  if ((ours || typeof prompt !== 'string') && isWaiting(hold)) store.setState(WAKE_KEY(chat), JSON.stringify({ chat, at: now }));
  return false;
}

// Whether a waiting hold's line counts as lost: an hour after its chat was
// opened for it, or after the queueing if it never was.
const lineLost = (hold, at) => !within(LINE_LOST_MS, at, hold.opened ?? hold.at);

// When a first line's retry is due: 5 minutes after the first start of that
// line that the prompt hook saw, in any chat; with none seen, after the end
// of the queue or the opening of its chat, whichever is later.
function dueSince(row, hold) {
  if (Number.isFinite(row.started)) return row.started;
  if (isWaiting(hold)) return Math.max(row.at, hold.opened ?? -Infinity);
  return Math.max(row.at, hold?.at ?? -Infinity);
}

const keysLike = (db, prefix) =>
  db.db.prepare('SELECT key FROM state WHERE key LIKE ? ORDER BY key').all(`${prefix}%`).map((row) => row.key).filter((key) => key.startsWith(prefix) && key.length > prefix.length);

// At the start of a round, inside lease.commit, for every chat, also one that
// holds no name now: a retry row none of whose notices is left goes (a
// pending one at once, a promoted one with its hold once it is due), and a
// waiting hold whose line counts as lost goes with its row; the notices keep
// their attempts (fourth code review, 2026-12-28).
function sweep(db, { at, fallback }) {
  // The fallback name is read only when a row is there to check, once.
  let resolved = null;
  const name = () => (resolved ??= { value: currentFallback(fallback) }).value;
  for (const key of keysLike(db, AGAIN_KEY(''))) {
    const chat = key.slice(AGAIN_KEY('').length);
    const row = againRow(db, chat);
    if (!row) continue;
    const ids = new Set(row.ids);
    if (listUnread(db, { chat, fallback: name(), now: at }).some((notice) => ids.has(notice.messageId))) continue;
    if (row.pending === true) dropAgain(db, chat);
    else if (!within(RETRY_MS, at, dueSince(row, wakeHold(db, chat)))) clearWake(db, chat);
  }
  for (const key of keysLike(db, WAKE_KEY(''))) {
    const chat = key.slice(WAKE_KEY('').length);
    const hold = wakeHold(db, chat);
    if (isWaiting(hold) && lineLost(hold, at)) clearWake(db, chat);
  }
}

// The chats that hold an identity, in a fixed order.
function heldChats(db) {
  return db.db.prepare('SELECT chat_id FROM chats ORDER BY bot, name, chat_id').all().map((row) => row.chat_id);
}

// One chat's selection, inside lease.commit. Returns null (no wake) or what
// the queue needs and what a definite failure releases.
function select(db, chat, { now, clock, fallback, opens }) {
  const identity = chatIdentity(db, chat);
  if (!identity) return null;
  const at = now ?? clock();
  const all = listUnread(db, { chat, fallback: currentFallback(fallback), now: at });
  const hold = wakeHold(db, chat);
  const row = hold ? againRow(db, chat) : null;
  const reserve = db.db.prepare('INSERT OR IGNORE INTO announced (message_id, chat_id) VALUES (?, ?)');
  const value = JSON.stringify({ chat, at, ...(opens && isChatId(chat) ? { waiting: true } : {}) });
  // A first line that went out and waits for its retry: a new notice gets a
  // line of its own all the same, and the two share the retry.
  let earlier = null;
  if (row && row.pending !== true && within(RETRY_MS, at, dueSince(row, hold))) earlier = row;
  else if (row && row.pending !== true) {
    // A first line that went out: its retry is due 5 minutes after the line
    // started, or, while no start was seen, after the queueing or the opening.
    const ids = new Set(row.ids);
    if (all.some((notice) => ids.has(notice.messageId))) {
      const fresh = new Set();
      for (const notice of all) {
        if (attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) === 0) {
          recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
        }
        if (Number(reserve.run(notice.messageId, chat).changes) > 0) fresh.add(notice.messageId);
      }
      dropAgain(db, chat);
      // The hold is the retry's: while it waits, only a line that ends with
      // "Again." is its line.
      const retryHold = isWaiting(JSON.parse(value)) ? JSON.stringify({ ...JSON.parse(value), again: true }) : value;
      db.setState(WAKE_KEY(chat), retryHold);
      const messages = all.map((notice) => notice.messageId);
      return { bot: identity.bot, n: all.length, fresh: [...fresh], hold: retryHold, token: null, messages, retry: true };
    }
    // Its notices are gone: no retry, ever. The row and the hold go now, also
    // in a round that sends nothing.
    clearWake(db, chat);
  }
  const due = all.filter((notice) => attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) === 0);
  if (due.length === 0) return null;
  for (const notice of due) recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
  const fresh = new Set();
  for (const notice of all) {
    if (Number(reserve.run(notice.messageId, chat).changes) > 0) fresh.add(notice.messageId);
  }
  const causes = due.filter((notice) => fresh.has(notice.messageId)).map((notice) => notice.messageId);
  if (causes.length === 0) {
    // Every due notice was hinted in that chat already: no wake. Undo the
    // reservations of the others (an earlier wake for them failed), so their
    // hint is not lost.
    release(db, chat, fresh);
    return null;
  }
  // The earlier line's hold, which it keeps if this line does not go out.
  const before = earlier ? db.getState(WAKE_KEY(chat)) : null;
  db.setState(WAKE_KEY(chat), value);
  const token = randomBytes(8).toString('hex');
  db.setState(AGAIN_KEY(chat), JSON.stringify(earlier
    ? { ...earlier, next: { token, ids: causes, n: all.length, bot: identity.bot } }
    : { token, pending: true, ids: causes, n: all.length, bot: identity.bot }));
  return { bot: identity.bot, n: all.length, fresh: [...fresh], hold: value, token, messages: [...fresh], before };
}

// After a first line went out: its row may retry, if it is still this
// round's (an inbox call in the meantime deleted it).
function promote(db, chat, token, at) {
  const row = againRow(db, chat);
  if (!row) return;
  if (row.pending === true && row.token === token) {
    const { pending, ...kept } = row;
    db.setState(AGAIN_KEY(chat), JSON.stringify({ ...kept, at }));
    return;
  }
  const next = nextOf(row);
  if (row.pending === true || next?.token !== token) return;
  // A later line went out: it takes over the earlier line's retry, with the
  // notices of both, due from this line.
  const ids = [...new Set([...row.ids, ...next.ids])];
  db.setState(AGAIN_KEY(chat), JSON.stringify({ token, ids, n: next.n, bot: next.bot, ...(Number.isFinite(next.started) ? { started: next.started } : {}), at }));
}

// A later first line whose queue was not done (it definitely failed, or its
// outcome is uncertain): the earlier line keeps its retry as it was, and its
// hold comes back. False when the row is not
// that one any more (a read deleted it).
function keepEarlier(db, chat, token, hold, before) {
  const row = againRow(db, chat);
  if (!row || row.pending === true || nextOf(row)?.token !== token) return false;
  const { next, ...earlier } = row;
  db.setState(AGAIN_KEY(chat), JSON.stringify(earlier));
  if (db.getState(WAKE_KEY(chat)) === hold) db.setState(WAKE_KEY(chat), before);
  return true;
}

function release(db, chat, ids) {
  const drop = db.db.prepare('DELETE FROM announced WHERE message_id = ? AND chat_id = ?');
  for (const id of ids) drop.run(id, chat);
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

export async function wakeDue(store, { lease, queue, now, clock = Date.now, log = defaultLog, fallback, signal, opens = false } = {}) {
  const { held, commit } = roundOf(lease);
  // Each line of a wake that did not work comes with what it is about, so
  // that the background process can keep it for a tool server (untold.js).
  const told = (kind, bot, chat, messages) => log(untoldLine(kind, { bot, chat }), { kind, chat, messages });
  const lostInFlight = (bot, chat, fresh) => told('lost-in-flight', bot, chat, fresh);
  const listed = commit((db) => {
    sweep(db, { at: now ?? clock(), fallback });
    return heldChats(db);
  });
  if (!listed) return [];
  const tried = [];
  for (const chat of listed.value) {
    if (signal?.aborted) return tried;
    const selected = commit((db) => select(db, chat, { now, clock, fallback, opens }));
    if (!selected) return tried; // lease lost: stop, write nothing more
    const picked = selected.value;
    if (!picked) continue;
    const { bot, n, fresh, hold, token, messages, retry, before = null } = picked;
    if (!held()) {
      told('lost-before', bot, chat, messages);
      return tried;
    }
    let outcome;
    try {
      outcome = await queue(chat, wakeMessage(bot, n, { again: retry === true }), signal ? { signal } : undefined);
    } catch {
      outcome = false;
    }
    if (!held()) {
      lostInFlight(bot, chat, messages);
      return tried;
    }
    if (outcome === true) {
      if (token) {
        const queuedAt = now ?? clock();
        if (!commit((db) => promote(db, chat, token, queuedAt))) {
          lostInFlight(bot, chat, messages);
          return tried;
        }
      }
      tried.push({ bot, chat, ok: true });
    } else if (outcome === UNKNOWN) {
      if (before !== null && !commit((db) => keepEarlier(db, chat, token, hold, before))) {
        lostInFlight(bot, chat, messages);
        return tried;
      }
      told('unknown', bot, chat, messages);
      tried.push({ bot, chat, ok: false, unknown: true });
    } else {
      const released = commit((db) => {
        release(db, chat, fresh);
        // A failed retry ends the hold, also one that a start of the first
        // line rewrote meanwhile.
        if (retry) clearWake(db, chat);
        else if (before === null || !keepEarlier(db, chat, token, hold, before)) clearWake(db, chat, hold);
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
}

const chatSetAt = (db, chat) => db.db.prepare('SELECT set_at FROM chats WHERE chat_id = ?').get(chat)?.set_at ?? -Infinity;

// The chat to open now, or null, inside lease.commit.
function chatToOpen(db, { at, fallback }) {
  if (within(LINE_WAIT_MS, at, Number(db.getState(OPENED_KEY) ?? -Infinity))) return null; // let the last one load
  const resolved = currentFallback(fallback);
  // The chat's last prompt or inbox call; or the call that gave it its name,
  // in a turn whose prompt came before the chat had one.
  const activeAt = (chat) =>
    Math.max(Number(db.getState(ACTIVE_KEY(chat)) ?? -Infinity), chatSetAt(db, chat));
  return heldChats(db).find((chat) => {
    const hold = wakeHold(db, chat);
    if (!isWaiting(hold) || hold.opened !== undefined || !isChatId(chat) || lineLost(hold, at)) return false;
    if (within(LINE_WAIT_MS, at, hold.at) || within(BUSY_MS, at, activeAt(chat))) return false;
    return listUnread(db, { chat, fallback: resolved, now: at }).length > 0;
  }) ?? null;
}

// Loads one chat whose line has waited too long: Codex starts a queued line
// only in a loaded chat. Once per line, and only while ChatGPT is behind
// another app and the user pauses; else asked again in a later round. Everything is read again
// after the question, in the transaction that marks the chat as opened.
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
      db.setState(WAKE_KEY(picked), JSON.stringify({ ...wakeHold(db, picked), opened }));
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

export function startWaker({ store, lease, queue, opener = null, everyMs = 1000, clock = Date.now, log = defaultLog, onError, fallback } = {}) {
  let stopped = false;
  const controller = new AbortController();
  const options = { lease, clock, log, fallback, signal: controller.signal };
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
  const wake = single(() => wakeDue(store, { ...options, queue, opens: opener !== null }));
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

// The app's own codex, no shell, no other flags, a time limit. Resolves true
// (queued), false (definite failure: not the bundled codex, spawn error,
// non-zero exit) or 'unknown' (timed out, maxBuffer, or stopped on close: it
// may have queued). Never throws.
export function codexQueue(codexPath, { run = execFileAsync, timeoutMs = 15000 } = {}) {
  return async (chat, message, { signal } = {}) => {
    if (!isBundledCodex(codexPath)) return false;
    if (signal?.aborted) return UNKNOWN;
    try {
      const result = await runKillable(run, codexPath, ['queue', '--thread', chat, '--message', message], { signal, timeoutMs });
      return (result?.code ?? result?.exitCode ?? 0) === 0;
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

function defaultLog(line) {
  process.stderr.write(`${line}\n`);
}
