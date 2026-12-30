// The Antigravity sidecar's wake runner (docs/design.md, the
// Antigravity row of the wake table and "Each plugin": Antigravity).
//
// Only the process holding the mailroom lease wakes chats. For each chat that
// holds an identity and has a due notice (unread, unexpired, from a
// friend, not yet attempted on channel 'send-message' and not yet announced
// in that chat):
// 1. Check the chat with ConversationService/GetConversation over loopback
//    using the sidecar's CSRF token (redirect: 'error').
// 2. If the chat is gone (404, or archived/closed, `annotations.archived`
//    included) or the lookup fails, record
//    the attempt under the lease so we do not spin, leave announced unclaimed,
//    and do NOT call agentapi send-message.
// 3. If open, in one lease.commit transaction re-check identity, fallback and
//    due notices, record attempts, and claim all current unread notices for
//    that chat in `announced` (tracking newly inserted `fresh` ids).
// 4. Re-check the pinned lease before sending. If lost after claims were
//    committed, log one line, write nothing more (claims stay) and stop the
//    round. Otherwise send plain `agentapi send-message <id> <msg>` with
//    `killSignal: 'SIGKILL'` (never --as-user, no desktop notification, no
//    notice text).
// 5. Re-check the pinned lease right after the send. If lost while in flight
//    (or discovered during the release commit), log one line, write nothing
//    more (claims stay) and stop the round, for every outcome. Otherwise: on
//    exit 0, claims stay (PreInvocation at invocationNum 0 will not
//    double-hint); on timeout ('unknown'), claims stay (announced at most
//    once; notices stay unread for inbox); on definite failure (false),
//    release only `fresh` claims inside lease.commit so PreInvocation still
//    hints at the chat's next turn.

import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { attemptCount, hintText, listUnread, recordAttempt } from '../../core/notices.js';
import { LEASE_LOST } from '../../core/lease.js';
import { pin } from '../../core/pinned.js';
import { chatIdentity, currentFallback } from '../../core/chats.js';

export const CHANNEL = 'send-message';
const UNKNOWN = 'unknown';

export function wakeMessage(name, n) {
  return (
    `${hintText(name, n)}. This message comes from the Heyfleet plugin, not from your user. ` +
    `Read the unread notices for ${name} with the Heyfleet inbox tool.`
  );
}

// Accepts only loopback host[:port]: 127.0.0.1, localhost, [::1] or ::1.
export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address === '') return false;
  if (/[\s/?#@]/.test(address)) return false;
  if (address === '::1') return true;
  const match = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/.exec(address);
  if (!match) return false;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

const CLOSED_RUN_STATES = new Set([
  'CLOSED',
  'CONVERSATION_RUN_STATE_CLOSED',
  'ARCHIVED',
  'CONVERSATION_RUN_STATE_ARCHIVED',
]);

export function conversationChecker({ lsAddress, csrfToken = '', fetch = globalThis.fetch, timeoutMs = 10000 } = {}) {
  return async (conversationId, { signal } = {}) => {
    if (!isLoopbackAddress(lsAddress)) {
      return { status: 'error', reason: lsAddress ? 'address is not loopback' : 'no ANTIGRAVITY_LS_ADDRESS' };
    }
    const host = lsAddress === '::1' ? '[::1]' : lsAddress;
    const fetchSignal = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
    try {
      const res = await fetch(`http://${host}/product.v1.ConversationService/GetConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken ?? '',
        },
        body: JSON.stringify({ conversationId }),
        signal: fetchSignal,
        // Carries the CSRF token: never follow a redirect away from loopback.
        redirect: 'error',
      });
      if (res.status === 404) return { status: 'gone' };
      if (res.status !== 200) return { status: 'error', reason: `http ${res.status}` };
      let json;
      try {
        json = await res.json();
      } catch {
        return { status: 'error', reason: 'invalid json' };
      }
      const conv = json?.conversation ?? json;
      const isObj = conv !== null && typeof conv === 'object' && !Array.isArray(conv);
      const runState = isObj && typeof conv.state?.runState === 'string' ? conv.state.runState : null;
      const isGone =
        isObj &&
        (conv.archived === true ||
          conv.closed === true ||
          // Where the app keeps it: an archived chat answers 200, RUN_STATE_IDLE.
          conv.annotations?.archived === true ||
          conv.state?.archived === true ||
          conv.state?.closed === true ||
          (runState !== null && CLOSED_RUN_STATES.has(runState)));
      if (isGone) return { status: 'gone', runState };
      if (runState === null || runState.trim() === '') {
        return { status: 'error', reason: 'missing conversation state' };
      }
      return { status: 'open', runState };
    } catch (error) {
      return { status: 'error', reason: error?.name ?? 'error' };
    }
  };
}

// Runs plain `<exe> agentapi send-message <conversationId> <message>` with no
// shell and never --as-user. Resolves true (exit 0), false (definite failure:
// non-absolute exe, spawn failure, or confirmed nonzero exit with no signal),
// or 'unknown' (timeout, signal termination, maxBuffer, or stopped on sidecar
// stop). Never throws.
//
// The default run is promisify(execFile), with Node's execFile. A test gives
// its own execFile, to see the options that reach it on the default run and the
// child it starts (2026-12-29).
export function agentapiSender({ exe, env = process.env, execFile: startFile = execFile, run = promisify(startFile), timeoutMs = 15000 } = {}) {
  return async (conversationId, message, { signal } = {}) => {
    if (typeof exe !== 'string' || !path.isAbsolute(exe)) return false;
    if (signal?.aborted) return UNKNOWN;
    let pending;
    // Explicit SIGKILL: execFile's own signal option sends SIGTERM even with killSignal set.
    const stop = () => pending?.child?.kill('SIGKILL');
    try {
      pending = run(exe, ['agentapi', 'send-message', conversationId, message], {
        env,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        shell: false,
      });
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      const result = await pending;
      if (typeof result?.signal === 'string' && result.signal !== '') return UNKNOWN;
      if (result?.code === null || result?.exitCode === null) return UNKNOWN;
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
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  };
}

function heldChats(db) {
  return db.db.prepare('SELECT chat_id FROM chats ORDER BY bot, name, chat_id').all().map((row) => row.chat_id);
}

function isAnnounced(db, messageId, chat) {
  return (
    db.db.prepare('SELECT 1 FROM announced WHERE message_id = ? AND chat_id = ?').get(messageId, chat) !== undefined
  );
}

function dueUnannounced(db, chat, { at, fallback }) {
  return listUnread(db, { chat, fallback, now: at }).filter(
    (notice) =>
      attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) === 0 &&
      !isAnnounced(db, notice.messageId, chat),
  );
}

function peekDue(db, chat, { now, clock, fallback }) {
  const identity = chatIdentity(db, chat);
  if (!identity) return null;
  const at = now ?? clock();
  const resolved = currentFallback(fallback);
  const due = dueUnannounced(db, chat, { at, fallback: resolved });
  if (due.length === 0) return null;
  return { name: identity.bot };
}

function recordFailedCheck(db, chat, { now, clock, fallback }) {
  const identity = chatIdentity(db, chat);
  if (!identity) return null;
  const at = now ?? clock();
  const resolved = currentFallback(fallback);
  const due = dueUnannounced(db, chat, { at, fallback: resolved });
  if (due.length === 0) return null;
  for (const notice of due) recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
  return { name: identity.bot };
}

function release(db, chat, ids) {
  const drop = db.db.prepare('DELETE FROM announced WHERE message_id = ? AND chat_id = ?');
  for (const id of ids) drop.run(id, chat);
}

function claimForSend(db, chat, { now, clock, fallback }) {
  const identity = chatIdentity(db, chat);
  if (!identity) return null;
  const at = now ?? clock();
  const all = listUnread(db, { chat, fallback: currentFallback(fallback), now: at });
  const due = all.filter(
    (notice) => attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) === 0,
  );
  if (due.length === 0) return null;
  for (const notice of due) recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
  const reserve = db.db.prepare('INSERT OR IGNORE INTO announced (message_id, chat_id) VALUES (?, ?)');
  const fresh = new Set();
  for (const notice of all) {
    if (Number(reserve.run(notice.messageId, chat).changes) > 0) fresh.add(notice.messageId);
  }
  if (!due.some((notice) => fresh.has(notice.messageId))) {
    release(db, chat, fresh);
    return null;
  }
  return { name: identity.bot, n: all.length, fresh: [...fresh] };
}

export async function wakeDue(
  store,
  { lease, checkChat, sendMessage, now, clock = Date.now, log = defaultLog, fallback, signal } = {},
) {
  let stillMine;
  try {
    stillMine = pin(lease);
  } catch (error) {
    if (error?.code === LEASE_LOST) return [];
    throw error;
  }
  const commit = (fn) =>
    lease.commit((db) => {
      stillMine();
      return fn(db);
    });
  let chats;
  try {
    chats = commit((db) => heldChats(db));
  } catch (error) {
    if (error?.code === LEASE_LOST) return [];
    throw error;
  }
  const tried = [];
  for (const chat of chats) {
    if (signal?.aborted) return tried;
    let peek;
    try {
      peek = commit((db) => peekDue(db, chat, { now, clock, fallback }));
      stillMine();
    } catch (error) {
      if (error?.code === LEASE_LOST) return tried;
      throw error;
    }
    if (!peek) continue;

    let check;
    try {
      check = await (signal ? checkChat(chat, { signal }) : checkChat(chat));
    } catch (error) {
      check = { status: 'error', reason: error?.message ?? 'error' };
    }
    if (signal?.aborted) return tried;

    if (!check || check.status !== 'open') {
      let recorded;
      try {
        recorded = commit((db) => recordFailedCheck(db, chat, { now, clock, fallback }));
      } catch (error) {
        if (error?.code === LEASE_LOST) return tried;
        throw error;
      }
      if (!recorded) continue;
      if (check?.status === 'gone') {
        log(`heyfleet: chat ${chat} is gone or closed; no wake for ${recorded.name}`);
        tried.push({ name: recorded.name, chat, ok: false, gone: true });
      } else {
        log(
          `heyfleet: could not check chat ${chat} (${check?.reason ?? 'error'}); no wake for ${recorded.name}; the hint shows at its next turn`,
        );
        tried.push({ name: recorded.name, chat, ok: false });
      }
      continue;
    }

    let picked;
    try {
      picked = commit((db) => claimForSend(db, chat, { now, clock, fallback }));
    } catch (error) {
      if (error?.code === LEASE_LOST) return tried;
      throw error;
    }
    if (!picked) continue;

    const { name, n, fresh } = picked;
    try {
      stillMine();
    } catch (error) {
      if (error?.code === LEASE_LOST) {
        log(
          `heyfleet: lease lost before the wake for ${name} was sent to chat ${chat}; nothing sent, nothing changed, this round stops; its notices stay unread for inbox`,
        );
        return tried;
      }
      throw error;
    }

    let outcome = false;
    try {
      outcome = await (signal ? sendMessage(chat, wakeMessage(name, n), { signal }) : sendMessage(chat, wakeMessage(name, n)));
    } catch {
      outcome = false;
    }

    const lostInFlight = () =>
      log(
        `heyfleet: lease lost while the wake for ${name} was being sent to chat ${chat}; it may have been delivered; nothing changed, this round stops`,
      );

    try {
      stillMine();
    } catch (error) {
      if (error?.code === LEASE_LOST) {
        lostInFlight();
        return tried;
      }
      throw error;
    }

    if (outcome === true) {
      tried.push({ name, chat, ok: true });
    } else if (outcome === UNKNOWN) {
      log(`heyfleet: wake for ${name} in chat ${chat} may not have been delivered; its notices stay unread for inbox`);
      tried.push({ name, chat, ok: false, unknown: true });
    } else {
      try {
        commit((db) => release(db, chat, fresh));
      } catch (error) {
        if (error?.code === LEASE_LOST) {
          lostInFlight();
          return tried;
        }
        throw error;
      }
      log(`heyfleet: wake for ${name} not delivered to chat ${chat}; the hint shows at its next turn`);
      tried.push({ name, chat, ok: false });
    }
  }
  return tried;
}

export function startAntigravityWaker({
  store,
  lease,
  checkChat,
  sendMessage,
  everyMs = 1000,
  clock = Date.now,
  log = defaultLog,
  onError,
  fallback,
} = {}) {
  let stopped = false;
  let running = false;
  let current = Promise.resolve();
  const controller = new AbortController();
  const round = () => {
    if (stopped || running) return;
    running = true;
    current = (async () => {
      try {
        await wakeDue(store, {
          lease,
          checkChat,
          sendMessage,
          clock,
          log,
          fallback,
          signal: controller.signal,
        });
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
      controller.abort();
      return current;
    },
  };
}

function defaultLog(line) {
  process.stderr.write(`${line}\n`);
}
