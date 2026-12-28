// The wake for notices in the GitHub Copilot desktop app (docs/design.md,
// "Copilot plugin", "Wake road and fallback"). A test
// on 2026-12-20 saw the app's own
// `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat> <text>`
// wake an unloaded idle chat in 2.6 s without bringing the app forward, and
// refuse an archived chat with exit 1 ("not found: session <id>").
//
// The process that holds the mailroom's lease runs it, a loaded chat's tool
// server or the Orca plugin's child (copilot-server.js), one receiving chat at
// a time, as plugins/codex/scripts/waker.js does: each chat that holds an
// identity (core/chats.js) and to which the routing gives a current notice
// not yet tried on channel `send` for that chat. One write transaction
// under lease.commit takes those notices, checks the chat's hold, counts the
// attempts per (message, chat), reserves every unread notice of that chat in
// `announced`, and sets the chat's hold, but only when at least one due notice
// was newly reserved: when sessionStart already claimed them all, it undoes its
// new reservations (so an earlier notice whose wake failed keeps its hint),
// sets no hold and sends nothing.
//
// A round belongs to the lease generation it started under. The mailroom
// reuses one Lease object, which takes a new generation when it wins the
// lease back, so every commit of the round and the check right before the
// send also ask that the generation is still the round's own. A lease lost
// before the send logs one line and stops the round at once: no send and no
// write. A lease lost while
// the send was in flight (also lost and won back) logs one line and stops the
// round with no write, whatever the send gave: a lost lease alone cannot prove
// the send failed. Otherwise: sent (exit 0) keeps the claims and the hold; a
// definite failure (wrong or missing executable, unsafe chat id, spawn error,
// non-zero exit) releases only this wake's new claims and its hold inside
// lease.commit and logs one line, and the attempt stays, so an archived chat
// is not tried again; a timeout (it may have been sent) keeps the claims and
// the hold and logs one line. The time limit kills with SIGKILL, so a child
// that catches SIGTERM and exits 0 is not taken for a send. The line sent is
// fixed and never carries notice text. Notices the routing
// gives no chat, and chats with no identity are never sent.
//
// A chat in a turn: the app queues the line behind that turn, so
// copilotSend then moves it into the turn. Nothing of the round depends on it.
//
// ready: the question "does the app run, and for long enough?" (copilot-app.js
// copilotReady). The Orca plugin's child gives it because the app did not start
// it, and a chat's tool server because the app starts it while it is still
// starting itself: on 2026-12-25 the app cancelled a line sent about 4 s after
// its start, and its command still exited 0. It is asked only when a wake would
// be tried now, and before anything is written, so that a closed or starting
// app costs no attempt: on a no the round stops, and the next one asks again.
//
// serverRuns: the question "does a tool server of this chat run?"
// (copilot-starts.js chatServerRuns: true, false, or null when it cannot
// tell). About checkAfterMs after a wake was sent, counted from the moment
// `github session send` ended with exit 0 (copilotSend calls the `sent` it
// is given there, before its work on the queue; for a send that does not,
// from its return), startWaker asks it once for that chat, and on a clear no
// logs one line that Copilot did not start Heyfleet there. Nothing else is
// done or written for it. A stop of the waker, and a send that turns out not
// sent or whose lease was lost in flight, cancel a check still waiting
// (2026-12-27; the clock moved to the send after review).
//
// The retry of a wake that nobody read (docs/design.md "When a wake is not
// read", 2026-12-28): a first wake writes, with its attempts and its hold, a
// pending row copilot-wake-again:<chat> = {token, pending, ids} naming the
// notices that caused it. Clearing the hold (the chat's inbox call, a release)
// deletes the row. Only after the send ended well, under the round's lease,
// is the row promoted, and only while it is still there with this round's
// token: then it also holds the time the send ended, which copilotSend gives
// by calling `sent` at the exit of `session send`. A promoted row whose 5
// minutes are over sends one more wake, for all unread notices, if one of its
// own notices is still unread and routed there; else the row and the hold
// go in that round, also one that sends nothing, and a waiting notice gets
// its first wake. No wake waits for a read or for an earlier wake
// (maintainer, 2026-12-28): a first wake sent while an earlier one waits for
// its retry shares that retry; its marker waits in the row as `next`, and once
// its send ended well the row holds the notices of both, due from the later
// send; if it is not sent, the earlier wake keeps its retry. The retry's round deletes the row and
// writes its own hold before the send, so it is never sent twice. A pending
// row (an uncertain send, a lost lease, a crash) and a hold of an older
// version have no retry.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { attemptCount, hintText, listUnread, recordAttempt } from './notices.js';
import { LEASE_LOST, leaseLostError } from './lease.js';
import { chatIdentity, currentFallback } from './chats.js';
import { APP_EXECUTABLE } from './copilot-app.js';

export { APP_EXECUTABLE };

const CHANNEL = 'send';
const UNKNOWN = 'unknown';
const WAKE_KEY = (chat) => `copilot-wake-chat:${chat}`;
const AGAIN_KEY = (chat) => `copilot-wake-again:${chat}`;
const RETRY_MS = 5 * 60 * 1000;
const CHECK_AFTER_MS = 10_000;

export function noServerLine(bot, chat) {
  return `heyfleet: wake for ${bot} sent to chat ${chat}, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`;
}

export function wakeMessage(bot, n) {
  return `${hintText(bot, n)}. This message comes from the Heyfleet plugin, not from your user. ` +
    `Read the notices for ${bot} with the Heyfleet inbox tool.`;
}

// The outstanding wake of one chat ({chat, at}), or null.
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

// Ends one chat's outstanding wake, and its retry; with value, only if it is
// still that one.
export function clearWake(store, chat, value) {
  const drop = store.db.prepare('DELETE FROM state WHERE key = ?');
  if (value === undefined) {
    drop.run(WAKE_KEY(chat));
    drop.run(AGAIN_KEY(chat));
  } else if (Number(store.db.prepare('DELETE FROM state WHERE key = ? AND value = ?').run(WAKE_KEY(chat), value).changes) > 0) {
    drop.run(AGAIN_KEY(chat));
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

// The marker of a later first wake whose send has not ended well yet, kept
// in the row of an earlier first wake that waits for its retry, or null.
function nextOf(row) {
  const next = row?.next;
  return typeof next?.token === 'string' && Array.isArray(next?.ids) ? next : null;
}

// Less than ms apart, either way (a clock set back once makes a wait at most
// three times as long).
const within = (ms, at, since) => Math.abs(at - since) < ms;

// Every retry row whose notices are all gone, for every chat, also one that
// holds no name now or that a stop for ready skips (inside lease.commit, at
// the start of a round): a pending row goes at once, a promoted one with its
// hold once its 5 minutes are over.
function sweep(db, { at, fallback }) {
  // The fallback name is read only when a row is there to check, once.
  let resolved = null;
  const name = () => (resolved ??= { value: currentFallback(fallback) }).value;
  const keys = db.db.prepare('SELECT key FROM state WHERE key LIKE ? ORDER BY key').all(`${AGAIN_KEY('')}%`).map((row) => row.key);
  for (const key of keys) {
    if (!key.startsWith(AGAIN_KEY(''))) continue;
    const chat = key.slice(AGAIN_KEY('').length);
    const row = chat === '' ? null : againRow(db, chat);
    if (!row) continue;
    const ids = new Set(row.ids);
    if (listUnread(db, { chat, fallback: name(), now: at }).some((notice) => ids.has(notice.messageId))) continue;
    if (row.pending === true) db.db.prepare('DELETE FROM state WHERE key = ?').run(key);
    else if (!within(RETRY_MS, at, row.at)) clearWake(db, chat);
  }
}

// The chats that hold an identity, in a fixed order.
function heldChats(db) {
  return db.db.prepare('SELECT chat_id FROM chats ORDER BY bot, name, chat_id').all().map((row) => row.chat_id);
}

// What to send one chat now: null, a first wake { due, unread }, or the
// retry { retry: true, unread }.
function plan(db, chat, { at, fallback }) {
  const unread = listUnread(db, { chat, fallback, now: at });
  const hold = wakeHold(db, chat);
  const row = hold ? againRow(db, chat) : null;
  // A first wake that went out and waits for its retry: a new notice gets a
  // wake of its own all the same, and the two share the retry.
  let earlier = null;
  if (row && row.pending !== true && within(RETRY_MS, at, row.at)) earlier = row;
  else if (row && row.pending !== true) {
    const ids = new Set(row.ids);
    if (unread.some((notice) => ids.has(notice.messageId))) return { retry: true, unread };
    // Its notices are gone: no retry, ever. The row and the hold go now, also
    // in a round that sends nothing (plan runs inside lease.commit).
    clearWake(db, chat);
  }
  const due = unread.filter((notice) => attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) === 0);
  if (due.length === 0) return null;
  return { due, unread, earlier };
}

// The notices to wake one chat for now, or [].
function dueNotices(db, chat, options) {
  const planned = plan(db, chat, options);
  return planned ? planned.unread : [];
}

// One chat's selection, inside lease.commit. Returns null (no wake) or what
// the send needs and what a definite failure releases.
function select(db, chat, { now, clock, fallback }) {
  const identity = chatIdentity(db, chat);
  if (!identity) return null;
  const at = now ?? clock();
  const resolved = currentFallback(fallback);
  const planned = plan(db, chat, { at, fallback: resolved });
  if (!planned) return null;
  const all = planned.unread;
  const reserve = db.db.prepare('INSERT OR IGNORE INTO announced (message_id, chat_id) VALUES (?, ?)');
  const fresh = new Set();
  const value = JSON.stringify({ chat, at });
  if (planned.retry) {
    // The retry: every unread notice is counted, one not yet tried gets its
    // attempt here, and the row is used before the send.
    for (const notice of all) {
      if (attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) === 0) {
        recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
      }
      if (Number(reserve.run(notice.messageId, chat).changes) > 0) fresh.add(notice.messageId);
    }
    db.db.prepare('DELETE FROM state WHERE key = ?').run(AGAIN_KEY(chat));
    db.setState(WAKE_KEY(chat), value);
    return { bot: identity.bot, n: all.length, fresh: [...fresh], hold: value, token: null };
  }
  const { due } = planned;
  for (const notice of due) recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
  for (const notice of all) {
    if (Number(reserve.run(notice.messageId, chat).changes) > 0) fresh.add(notice.messageId);
  }
  const causes = due.filter((notice) => fresh.has(notice.messageId)).map((notice) => notice.messageId);
  if (causes.length === 0) {
    // sessionStart hinted every due notice in that chat already: no wake.
    // Undo the other reservations, so their hint is not lost.
    release(db, chat, fresh);
    return null;
  }
  // The earlier wake's hold, which it keeps if this wake is not sent.
  const before = planned.earlier ? db.getState(WAKE_KEY(chat)) : null;
  db.setState(WAKE_KEY(chat), value);
  const token = randomBytes(8).toString('hex');
  db.setState(AGAIN_KEY(chat), JSON.stringify(planned.earlier
    ? { ...planned.earlier, next: { token, ids: causes } }
    : { token, pending: true, ids: causes }));
  return { bot: identity.bot, n: all.length, fresh: [...fresh], hold: value, token, before };
}

// After a first wake went out: its row may retry, if it is still this
// round's (a read in the meantime deleted it).
function promote(db, chat, token, at) {
  const row = againRow(db, chat);
  if (!row) return;
  if (row.pending === true && row.token === token) {
    db.setState(AGAIN_KEY(chat), JSON.stringify({ token, ids: row.ids, at }));
    return;
  }
  const next = nextOf(row);
  if (row.pending === true || next?.token !== token) return;
  // A later wake went out: it takes over the earlier wake's retry, with the
  // notices of both, due from this send.
  db.setState(AGAIN_KEY(chat), JSON.stringify({ token, ids: [...new Set([...row.ids, ...next.ids])], at }));
}

// A later first wake that was not done (it definitely failed, or its outcome
// is uncertain): the earlier wake keeps its retry as it was, and its hold
// comes back. False when the row is not that
// one any more (a read deleted it).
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

export async function wakeDue(store, { lease, send, ready, now, clock = Date.now, log = defaultLog, fallback, signal, onSent } = {}) {
  // The round's own generation: a later one (the same Lease object won the
  // lease back) is not this round's lease.
  const generation = lease.generation;
  const ours = () => lease.generation === generation;
  const held = () => lease.check() && ours();
  const commit = (fn) => {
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
  };
  const lostInFlight = (bot, chat) =>
    log(`heyfleet: lease lost while the wake for ${bot} was being sent to chat ${chat}; it may have been sent; nothing changed, this round stops`);
  const listed = commit((db) => {
    sweep(db, { at: now ?? clock(), fallback });
    return heldChats(db);
  });
  if (!listed) return [];
  const tried = [];
  for (const chat of listed.value) {
    if (signal?.aborted) return tried;
    if (ready) {
      const waiting = commit((db) => dueNotices(db, chat, { at: now ?? clock(), fallback: currentFallback(fallback) }).length > 0);
      if (!waiting) return tried;
      if (!waiting.value) continue;
      let runs = false;
      try {
        runs = await ready();
      } catch {
        // no answer is a no
      }
      if (!runs || signal?.aborted) return tried;
    }
    const selected = commit((db) => select(db, chat, { now, clock, fallback }));
    if (!selected) return tried; // lease lost: stop, write nothing more
    const picked = selected.value;
    if (!picked) continue;
    const { bot, n, fresh, hold, token, before = null } = picked;
    if (!held()) {
      log(`heyfleet: lease lost before the wake for ${bot} was sent to chat ${chat}; nothing sent, nothing changed, this round stops; its notices stay unread for inbox`);
      return tried;
    }
    // The check after the wake starts when the send says it went out; that
    // moment is also when the wake went out, for its retry.
    let check = null;
    let sentAt = null;
    const sent = () => {
      if (sentAt === null) sentAt = now ?? clock();
      if (check) return;
      try {
        check = onSent?.({ bot, chat }) ?? { cancel() {} };
      } catch {
        check = { cancel() {} }; // a failing callback stops nothing
      }
    };
    let outcome;
    try {
      outcome = await send(chat, wakeMessage(bot, n), signal ? { signal, sent } : { sent });
    } catch {
      outcome = false;
    }
    if (!held()) {
      check?.cancel();
      lostInFlight(bot, chat);
      return tried;
    }
    if (outcome !== true) check?.cancel();
    if (outcome === true) {
      if (token) {
        const at = sentAt ?? now ?? clock();
        if (!commit((db) => promote(db, chat, token, at))) {
          check?.cancel();
          lostInFlight(bot, chat);
          return tried;
        }
      }
      tried.push({ bot, chat, ok: true });
      sent(); // a send that did not say so itself: the check counts from here
    } else if (outcome === UNKNOWN) {
      if (before !== null && !commit((db) => keepEarlier(db, chat, token, hold, before))) {
        lostInFlight(bot, chat);
        return tried;
      }
      log(`heyfleet: wake for ${bot} in chat ${chat} may not have been sent; its notices stay unread for inbox`);
      tried.push({ bot, chat, ok: false, unknown: true });
    } else {
      const released = commit((db) => {
        release(db, chat, fresh);
        if (before === null || !keepEarlier(db, chat, token, hold, before)) clearWake(db, chat, hold);
      });
      if (!released) {
        lostInFlight(bot, chat);
        return tried;
      }
      log(`heyfleet: wake for ${bot} not sent to chat ${chat}; its notices stay unread for the next session start or inbox`);
      tried.push({ bot, chat, ok: false });
    }
  }
  return tried;
}

export function startWaker({ store, lease, send, ready, everyMs = 1000, clock = Date.now, log = defaultLog, onError, fallback, serverRuns, checkAfterMs = CHECK_AFTER_MS } = {}) {
  let stopped = false;
  let running = false;
  let current = Promise.resolve();
  const controller = new AbortController();
  const checks = new Set();
  const onSent = typeof serverRuns === 'function'
    ? ({ bot, chat }) => {
      if (stopped) return undefined;
      const check = setTimeout(() => {
        checks.delete(check);
        if (stopped) return;
        try {
          if (serverRuns(chat) === false) log(noServerLine(bot, chat));
        } catch {
          // no answer is no line
        }
      }, checkAfterMs);
      check.unref?.();
      checks.add(check);
      return {
        cancel() {
          clearTimeout(check);
          checks.delete(check);
        },
      };
    }
    : undefined;
  const round = () => {
    if (stopped || running) return;
    running = true;
    current = (async () => {
      try {
        await wakeDue(store, { lease, send, ready, clock, log, fallback, signal: controller.signal, onSent });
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
  };
  const timer = setInterval(round, everyMs);
  timer.unref?.();
  round();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const check of checks) clearTimeout(check);
      checks.clear();
      controller.abort();
      return current;
    },
  };
}

const execFileAsync = promisify(execFile);

// An argument (a chat id, a queue item's id) the app's command line cannot read
// as a flag.
function isSafeArgument(value) {
  return typeof value === 'string' && value !== '' && !value.startsWith('-');
}

// The app's own github, no shell, no other flags, a time limit. Resolves true
// (sent), false (definite failure: not the app's github, unsafe chat id,
// spawn error, non-zero exit) or 'unknown' (timed out, maxBuffer, or stopped
// on close: it may have been sent). Never throws. A line that was sent to a
// chat in a turn is then moved into that turn; the answer is true either way.
export function copilotSend(appExecutable, { run = execFileAsync, timeoutMs = 15000 } = {}) {
  const github = async (args, signal) => {
    let pending;
    // Explicit SIGKILL: execFile's own signal option sends SIGTERM even with killSignal set.
    const stop = () => pending?.child?.kill('SIGKILL');
    try {
      pending = run(appExecutable, args, { timeout: timeoutMs, killSignal: 'SIGKILL', shell: false });
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      return await pending;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  };
  // sent: called once, right after `session send` ended with exit 0, before
  // the queue work (the waker's check counts from there).
  return async (chat, message, { signal, sent } = {}) => {
    if (appExecutable !== APP_EXECUTABLE || !isSafeArgument(chat)) return false;
    if (signal?.aborted) return UNKNOWN;
    try {
      const result = await github(['session', 'send', chat, message], signal);
      if ((result?.code ?? result?.exitCode ?? 0) !== 0) return false;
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
    try {
      sent?.();
    } catch {
      // a failing callback changes nothing for the send
    }
    await moveIntoTurn(github, chat, message, signal);
    return true;
  };
}

// The app queues a line sent to a chat that is in a turn. This
// moves our own line, the newest with exactly this text, into the running turn
// by its id; what the user queued stays. An idle chat's queue is empty, and a
// chat that is not loaded has none. The line is sent already, so a failure
// here changes nothing and is not logged. Never throws.
async function moveIntoTurn(github, chat, message, signal) {
  if (signal?.aborted) return;
  try {
    const { items } = JSON.parse((await github(['session', 'queue', chat, '--json'], signal)).stdout);
    const ours = items.findLast((item) => item?.kind === 'message' && item.display_text === message);
    if (!isSafeArgument(ours?.id) || signal?.aborted) return;
    await github(['session', 'queue', 'send-now', chat, ours.id, '--json'], signal);
  } catch {
    // it starts a turn of its own after the running one
  }
}

function defaultLog(line) {
  process.stderr.write(`${line}\n`);
}
