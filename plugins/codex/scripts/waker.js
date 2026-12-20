// The wake for wake-on notices (design.md, the Codex row of the wake table;
// spec harness-plugins "Codex plugin in the Codex app"; issue 16.1 as changed
// on 2026-12-19, and issue 43). The owner wants no desktop notifications;
// Codex turns are allowed. The joint trial (2026-12-19, the app's bundled
// codex 0.179.0-alpha.5.1) saw `codex queue --thread <chat> --message <text>`
// make the open app start a turn in that idle chat about 9 s later.
//
// The tool server that holds the mailroom's lease runs it, one receiving
// chat at a time: each chat that holds an identity (core/chats.js) and to
// which the routing gives a current wake-on notice not yet tried on channel
// `queue` for that chat. Right before a chat's queue, one write transaction
// under lease.commit takes those notices, counts the attempts per (message,
// chat), reserves the (message, chat) pairs the message's count covers in
// `announced`, and sets the chat's hold. So a prompt during the queue does
// not hint them again, and a notice that arrives during the queue is not
// taken by it. lease.check() runs again right before the queue.
//
// At most one queued wake per receiving chat is outstanding: none again for
// that chat until it calls inbox (the tool server's onCall clears it) or
// holdMs have passed; a wake for another chat, also of the same bot, does not
// wait for it. Outcomes: queued keeps everything; a definite failure (no
// bundled codex, spawn error, non-zero exit, lease lost) releases only this
// attempt's new pairs and its hold, logs one line, and the hint shows at the
// chat's next prompt; an unknown outcome (a timeout: the queue may have
// happened) keeps the pairs, as the shared rule says for uncertain delivery,
// and logs one line. Wake-off notices, notices the routing gives no chat,
// and chats with no identity are never queued. A chat that sets its identity
// later gets its own attempt: attempts are counted per chat.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { attemptCount, hintText, listUnread, recordAttempt } from '../core/notices.js';
import { inTransaction } from '../core/store.js';
import { LEASE_LOST } from '../core/lease.js';
import { chatIdentity, currentBotFather, BOT_FATHER } from '../core/chats.js';

const CHANNEL = 'queue';
const HOLD_MS = 15 * 60 * 1000;
const UNKNOWN = 'unknown';
const WAKE_KEY = (chat) => `codex-wake-chat:${chat}`;

export function wakeMessage(bot, n) {
  return `${hintText(bot, n)}. This message comes from the agent-msg plugin, not from your user. ` +
    `Read the notices for ${bot} with the agent-msg inbox tool.`;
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

// Ends one chat's outstanding wake; with value, only if it is still that one.
export function clearWake(store, chat, value) {
  if (value === undefined) store.db.prepare('DELETE FROM state WHERE key = ?').run(WAKE_KEY(chat));
  else store.db.prepare('DELETE FROM state WHERE key = ? AND value = ?').run(WAKE_KEY(chat), value);
}

// The chats that hold an identity, in a fixed order.
function heldChats(db) {
  return db.db.prepare('SELECT chat_id FROM chats ORDER BY bot, name, chat_id').all().map((row) => row.chat_id);
}

// One chat's selection, inside lease.commit. Returns null (no wake) or what
// the queue needs and what a definite failure releases.
function select(db, chat, { now, clock, holdMs, botFather }) {
  const identity = chatIdentity(db, chat);
  if (!identity) return null;
  const at = now ?? clock();
  const due = listUnread(db, { chat, botFather, now: at, wakeOnly: true })
    .filter((notice) => attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) === 0);
  if (due.length === 0) return null;
  const hold = wakeHold(db, chat);
  if (hold && at - hold.at < holdMs) return null; // one wake outstanding; tried again once it ends
  for (const notice of due) recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
  const all = listUnread(db, { chat, botFather, now: at });
  const reserve = db.db.prepare('INSERT OR IGNORE INTO announced (message_id, chat_id) VALUES (?, ?)');
  const fresh = new Set();
  for (const notice of all) {
    if (Number(reserve.run(notice.messageId, chat).changes) > 0) fresh.add(notice.messageId);
  }
  if (!due.some((notice) => fresh.has(notice.messageId))) {
    // Every due notice was hinted in that chat already: no wake. Undo the
    // reservations of the others, so their hint is not lost.
    release(db, chat, fresh);
    return null;
  }
  const value = JSON.stringify({ chat, at });
  db.setState(WAKE_KEY(chat), value);
  return { bot: identity.bot, n: all.length, fresh: [...fresh], hold: value };
}

function release(db, chat, ids) {
  const drop = db.db.prepare('DELETE FROM announced WHERE message_id = ? AND chat_id = ?');
  for (const id of ids) drop.run(id, chat);
}

export async function wakeDue(store, { lease, queue, now, clock = Date.now, holdMs = HOLD_MS, log = defaultLog, botFather = BOT_FATHER } = {}) {
  let chats;
  try {
    chats = lease.commit((db) => heldChats(db));
  } catch (error) {
    if (error?.code === LEASE_LOST) return [];
    throw error;
  }
  const tried = [];
  // Bot Father as the setting says now (a function is read once per round).
  const father = currentBotFather(botFather);
  for (const chat of chats) {
    let picked;
    try {
      picked = lease.commit((db) => select(db, chat, { now, clock, holdMs, botFather: father }));
    } catch (error) {
      if (error?.code === LEASE_LOST) return tried;
      throw error;
    }
    if (!picked) continue;
    const { bot, n, fresh, hold } = picked;
    let outcome = false;
    if (lease.check()) {
      try {
        outcome = await queue(chat, wakeMessage(bot, n));
      } catch {
        outcome = false;
      }
    }
    if (outcome === true) {
      tried.push({ bot, chat, ok: true });
    } else if (outcome === UNKNOWN) {
      log(`agent-msg: wake for ${bot} in chat ${chat} may not have been queued (timed out); its notices stay unread for inbox`);
      tried.push({ bot, chat, ok: false, unknown: true });
    } else {
      inTransaction(store, () => {
        release(store, chat, fresh);
        clearWake(store, chat, hold);
      });
      log(`agent-msg: wake for ${bot} not queued to chat ${chat}; the hint shows at its next prompt`);
      tried.push({ bot, chat, ok: false });
    }
  }
  return tried;
}

export function startWaker({ store, lease, queue, everyMs = 1000, clock = Date.now, holdMs = HOLD_MS, log = defaultLog, onError, botFather = BOT_FATHER } = {}) {
  let stopped = false;
  let running = false;
  const round = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await wakeDue(store, { lease, queue, clock, holdMs, log, botFather });
    } catch (error) {
      try {
        onError?.(error);
      } catch {
        // a failing callback stops nothing
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(round, everyMs);
  timer.unref?.();
  round();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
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
// non-zero exit) or 'unknown' (timed out: it may have queued). Never throws.
export function codexQueue(codexPath, { run = execFileAsync, timeoutMs = 15000 } = {}) {
  return async (chat, message) => {
    if (!isBundledCodex(codexPath)) return false;
    try {
      const result = await run(codexPath, ['queue', '--thread', chat, '--message', message], { timeout: timeoutMs, shell: false });
      return (result?.code ?? result?.exitCode ?? 0) === 0;
    } catch (error) {
      return error?.killed === true ? UNKNOWN : false;
    }
  };
}

function defaultLog(line) {
  process.stderr.write(`${line}\n`);
}
