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
// under lease.commit takes those notices, counts the attempts per (message,
// chat), reserves every unread notice of that chat in `announced`, and adds
// the wake's record (below), but only when at least one due notice was newly
// reserved or a retry is due: when sessionStart already claimed them all and
// no retry is due, it undoes its new reservations (so an earlier notice whose
// wake failed keeps its hint), adds nothing and sends nothing.
//
// A round belongs to the lease generation it started under. The mailroom
// reuses one Lease object, which takes a new generation when it wins the
// lease back, so every commit of the round, and the check right before the
// send, also ask that the generation is still the round's own. A lease lost
// before the send logs one line and stops the round at once: no send and no
// write; its claims and attempts stay, so those notices stay unread for
// inbox and later hints count them. A lease lost while
// the send was in flight (also lost and won back) logs one line and stops the
// round with no write, whatever the send gave: a lost lease alone cannot prove
// the send failed. Otherwise: sent (exit 0) keeps the claims; a
// definite failure (wrong or missing executable, unsafe chat id, spawn error,
// non-zero exit) releases only this wake's new claims and its record inside
// lease.commit and logs one line, and the attempt stays, so an archived chat
// is not tried again; a timeout (it may have been sent) keeps the claims,
// drops the record (no retry) and logs one line. The time limit kills with SIGKILL, so a child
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
// read", 2026-12-28): each wake keeps a record of its own in the chat's one
// row, copilot-wake-chat:<chat> = {chat, wakes}. A first wake adds, with its
// attempts and claims, a pending record {token, ids, fresh, pending} naming
// the notices that it announces first (ids) and the claims that are new in
// it (fresh); the retries that it carries are used up in the same commit.
// Only after the send ended well, under
// the round's lease, is the record promoted to {token, ids, at}, with the
// time the send ended (copilotSend calls `sent` at the exit of `session
// send`). A new notice gets its own wake in the next round. The chat has one
// shared retry (maintainer, 2026-12-28): it is due 5 minutes after the earliest
// wake whose notices are still unread, and it carries every record that went
// out by then, so a later notice never moves it later and no notice is woken
// more than twice. A notice is first announced in the round whose selection
// finds it, also when that send is a retry, and the next shared retry then
// follows 5 minutes later at the latest. The chat's inbox call deletes the
// row. Every round starts with a sweep: ids that are no longer unread and
// routed there go, a record with none left goes, and a record that a stopped
// round left pending goes with no retry; its claims and attempts stay, so
// its notices stay unread for inbox. A row of 0.7.0, {chat, at}, holds
// nothing to retry and goes.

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
const OLD_AGAIN_KEY = (chat) => `copilot-wake-again:${chat}`; // test builds before 2026-12-28's fifth review
const RETRY_MS = 5 * 60 * 1000;
const CHECK_AFTER_MS = 10_000;

export function noServerLine(bot, chat) {
  return `heyfleet: wake for ${bot} sent to chat ${chat}, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`;
}

export function wakeMessage(bot, n) {
  return `${hintText(bot, n)}. This message comes from the Heyfleet plugin, not from your user. ` +
    `Read the notices for ${bot} with the Heyfleet inbox tool.`;
}

// One wake record, as the row keeps it, or null.
function asWake(wake) {
  if (typeof wake?.token !== 'string' || !Array.isArray(wake?.ids) || !wake.ids.every((id) => typeof id === 'string')) return null;
  if (wake.pending !== true && !Number.isFinite(wake.at)) return null;
  if (!Array.isArray(wake.fresh)) {
    const { fresh, ...rest } = wake;
    return rest;
  }
  return { ...wake, fresh: wake.fresh.filter((id) => typeof id === 'string') };
}

// The wake records of one chat, oldest first; [] for none, also for a row of
// 0.7.0 ({chat, at}), which holds nothing to retry.
function readWakes(store, chat) {
  const raw = store.getState(WAKE_KEY(chat));
  if (!raw) return [];
  try {
    const row = JSON.parse(raw);
    return Array.isArray(row?.wakes) ? row.wakes.map(asWake).filter(Boolean) : [];
  } catch {
    return [];
  }
}

// The wake records of one chat, as copies.
export function wakeRecords(store, chat) {
  return readWakes(store, chat).map((wake) => ({ ...wake, ids: [...wake.ids], ...(wake.fresh ? { fresh: [...wake.fresh] } : {}) }));
}

// Writes one chat's records; with none, the row goes. A record with no ids
// left, no claims of its own to undo and no send under way is kept only while
// it is still a waiting (waits: true) line inside its 5-minute waiting window,
// so immediate same-chat reuse after a free or move never sends a duplicate
// second line (2026-12-31). A row that would not change is not written.
function writeWakes(store, chat, wakes, at) {
  const kept = wakes.filter((wake) => wake.pending === true || wake.ids.length > 0 || (at !== undefined && isWaiting(wake, at)));
  const raw = store.getState(WAKE_KEY(chat));
  if (kept.length === 0) {
    if (raw != null) store.db.prepare('DELETE FROM state WHERE key = ?').run(WAKE_KEY(chat));
    return;
  }
  const value = JSON.stringify({ chat, wakes: kept });
  if (value !== raw) store.setState(WAKE_KEY(chat), value);
}

// Ends every outstanding wake of one chat: the chat read its inbox.
export function clearWake(store, chat) {
  const drop = store.db.prepare('DELETE FROM state WHERE key = ?');
  drop.run(WAKE_KEY(chat));
  drop.run(OLD_AGAIN_KEY(chat));
}

// Less than ms apart, either way (a clock set back once makes a wait at most
// three times as long).
const within = (ms, at, since) => Math.abs(at - since) < ms;

// Whether a line left waiting in the chat's queue is still inside its 5-minute
// waiting window (2026-12-31).
const isWaiting = (wake, at) => wake.pending !== true && wake.waits === true && within(RETRY_MS, at, wake.at);

// Whether a record's retry is due now: it went out, still has notices of its
// own, no send carries it yet, and its 5 minutes are over.
const isDue = (wake, at) => wake.pending !== true && wake.ids.length > 0 && !within(RETRY_MS, at, wake.at);

const keysLike = (db, prefix) =>
  db.db.prepare('SELECT key FROM state WHERE key LIKE ? ORDER BY key').all(`${prefix}%`).map((row) => row.key).filter((key) => key.startsWith(prefix) && key.length > prefix.length);

// At the start of a round, inside lease.commit, for every chat, also one that
// holds no name now or that a stop for ready skips. A record that a stopped
// round left pending goes: it may have been sent, so it gives no retry, and
// its claims and attempts stay. Then each record keeps only the ids that are still
// eligible and routed to that chat; a record with none left goes unless it is
// still a waiting line inside its 5-minute waiting window. Rows of
// test builds before the fifth review (copilot-wake-again) go.
function sweep(db, { at, fallback }) {
  for (const key of keysLike(db, OLD_AGAIN_KEY(''))) db.db.prepare('DELETE FROM state WHERE key = ?').run(key);
  // The fallback name is read only when a row is there to check, once.
  let resolved = null;
  const name = () => (resolved ??= { value: currentFallback(fallback) }).value;
  for (const key of keysLike(db, WAKE_KEY(''))) {
    const chat = key.slice(WAKE_KEY('').length);
    let wakes = readWakes(db, chat);
    wakes = wakes.filter((wake) => wake.pending !== true);
    if (wakes.length > 0) {
      const unread = new Set(listUnread(db, { chat, fallback: name(), now: at }).map((notice) => notice.messageId));
      wakes = wakes.map((wake) => ({ ...wake, ids: wake.ids.filter((id) => unread.has(id)) }));
    }
    writeWakes(db, chat, wakes, at);
  }
}

// The chats that hold an identity, in a fixed order.
function heldChats(db) {
  return db.db.prepare('SELECT chat_id FROM chats ORDER BY bot, name, chat_id').all().map((row) => row.chat_id);
}

// What one chat needs now: null, or the unread notices, those not yet tried
// (due), and the records that the retry carries (retries). A chat has one
// shared retry: it is due once the earliest record that still owes one is 5
// minutes old, and then it carries every record that went out, so a later
// notice never moves it later (maintainer, 2026-12-28).
function plan(db, chat, { at, fallback }) {
  const unread = listUnread(db, { chat, fallback, now: at });
  const ids = new Set(unread.map((notice) => notice.messageId));
  const wakes = readWakes(db, chat);
  const owing = wakes.filter((wake) => wake.pending !== true && wake.ids.some((id) => ids.has(id)));
  const dueNow = owing.some((wake) => isDue(wake, at));
  const retries = dueNow ? owing : [];
  // A line of ours that may still wait in the chat's queue (its move into
  // the running turn was not confirmed) counts for every unread notice until
  // the chat reads or its 5-minute waiting window ends / the shared retry is
  // due (maintainer, 2026-12-28; window check added 2026-12-31).
  const waiting = dueNow ? [] : wakes.filter((wake) => isWaiting(wake, at));
  const due = unread.filter((notice) => attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) === 0);
  if (retries.length === 0 && due.length === 0) return null;
  return { unread, due, retries, waiting };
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
  const planned = plan(db, chat, { at, fallback: currentFallback(fallback) });
  if (!planned) return null;
  const { unread: all, due, retries, waiting } = planned;
  const reserve = db.db.prepare('INSERT OR IGNORE INTO announced (message_id, chat_id) VALUES (?, ?)');
  for (const notice of due) recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
  const fresh = new Set();
  for (const notice of all) {
    if (Number(reserve.run(notice.messageId, chat).changes) > 0) fresh.add(notice.messageId);
  }
  const causes = due.filter((notice) => fresh.has(notice.messageId)).map((notice) => notice.messageId);
  if (retries.length === 0 && causes.length === 0) {
    // sessionStart hinted every due notice in that chat already: no wake.
    // Undo the other reservations, so their hint is not lost.
    release(db, chat, fresh);
    return null;
  }
  if (waiting.length > 0) {
    // The waiting line announces the new notices too, and they owe their
    // retry from it. Nothing is sent.
    const host = waiting.at(-1).token;
    writeWakes(db, chat, readWakes(db, chat).map((wake) => (wake.token === host ? { ...wake, ids: [...wake.ids, ...causes] } : wake)), at);
    return null;
  }
  const token = randomBytes(8).toString('hex');
  const carried = new Set(retries.map((wake) => wake.token));
  const wakes = readWakes(db, chat).map((wake) => {
    if (!carried.has(wake.token)) return wake;
    const { waits: _waits, ...rest } = wake;
    return { ...rest, ids: [] };
  });
  wakes.push({ token, ids: causes, fresh: [...fresh], pending: true });
  writeWakes(db, chat, wakes, at);
  return { bot: identity.bot, n: all.length, fresh: [...fresh], token };
}

// After the send ended well: the record may retry, if it is still there (a
// read in the meantime deleted it) and still has notices of its own or waits.
function promote(db, chat, token, at, waits) {
  writeWakes(db, chat, readWakes(db, chat).map((wake) => (wake.token === token && wake.pending === true ? { token, ids: wake.ids, at, ...(waits ? { waits: true } : {}) } : wake)), at);
}

// The record of a send that did not go out, or may not have: it goes, and
// gives no retry.
function drop(db, chat, token, at) {
  writeWakes(db, chat, readWakes(db, chat).filter((wake) => wake.token !== token), at);
}

function release(db, chat, ids) {
  const remove = db.db.prepare('DELETE FROM announced WHERE message_id = ? AND chat_id = ?');
  for (const id of ids) remove.run(id, chat);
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
    const { bot, n, fresh, token } = picked;
    // A round that lost the lease sends nothing.
    if (!held()) {
      log(`heyfleet: lease lost before the wake for ${bot} was sent to chat ${chat}; nothing sent, nothing changed, this round stops; its notices stay unread for inbox`);
      return tried;
    }
    // The check after the wake starts when the send says it went out; that
    // moment is also when the wake went out, for its retry.
    let check = null;
    let sentAt = null;
    // Whether the app's answers left the line possibly waiting in the queue.
    let leftWaiting = false;
    const waits = () => {
      leftWaiting = true;
    };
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
      outcome = await send(chat, wakeMessage(bot, n), signal ? { signal, sent, waits } : { sent, waits });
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
      const at = sentAt ?? now ?? clock();
      if (!commit((db) => promote(db, chat, token, at, leftWaiting))) {
        check?.cancel();
        lostInFlight(bot, chat);
        return tried;
      }
      tried.push({ bot, chat, ok: true });
      sent(); // a send that did not say so itself: the check counts from here
    } else if (outcome === UNKNOWN) {
      if (!commit((db) => drop(db, chat, token, now ?? clock()))) {
        lostInFlight(bot, chat);
        return tried;
      }
      log(`heyfleet: wake for ${bot} in chat ${chat} may not have been sent; its notices stay unread for inbox`);
      tried.push({ bot, chat, ok: false, unknown: true });
    } else {
      const released = commit((db) => {
        release(db, chat, fresh);
        drop(db, chat, token, now ?? clock());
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
  // the queue work (the waker's check counts from there). waits: called when
  // the app's answers do not confirm that the line left the queue.
  return async (chat, message, { signal, sent, waits } = {}) => {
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
    if (!(await moveIntoTurn(github, chat, message, signal))) {
      try {
        waits?.();
      } catch {
        // a failing callback changes nothing for the send
      }
    }
    return true;
  };
}

// The app queues a line sent to a chat that is in a turn. This
// moves our own line, the newest with exactly this text, into the running turn
// by its id; what the user queued stays. An idle chat's queue is empty, and a
// chat that is not loaded has none. The line is sent already, so a failure
// here is not logged. True when the app's answers show that the line does not
// wait in the queue: nothing of ours there, no live session (the send loads
// the chat and starts a turn), or send-now ended with exit 0. False otherwise:
// the line may still wait (maintainer, 2026-12-28). Never throws.
async function moveIntoTurn(github, chat, message, signal) {
  if (signal?.aborted) return false;
  let items;
  try {
    ({ items } = JSON.parse((await github(['session', 'queue', chat, '--json'], signal)).stdout));
  } catch (error) {
    return /not found: live session/.test(String(error?.stderr ?? ''));
  }
  if (!Array.isArray(items)) return false;
  const ours = items.findLast((item) => item?.kind === 'message' && item.display_text === message);
  if (!ours) return true;
  if (!isSafeArgument(ours.id) || signal?.aborted) return false;
  try {
    await github(['session', 'queue', 'send-now', chat, ours.id, '--json'], signal);
    return true;
  } catch {
    return false; // it starts a turn of its own after the running one
  }
}

function defaultLog(line) {
  process.stderr.write(`${line}\n`);
}
