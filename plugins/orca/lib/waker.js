// Delivery of wake-on notices to Orca bots as Orca mail (issue 17.1; spec
// harness-plugins "Orca plugin is Orca's mailroom" and message-delivery "Bots
// are told by a fixed hint, as the wake table says"; design.md, the Orca row
// of the wake table and the normative rules under it).
//
// The mailroom's process runs it, under the lease, one receiving chat at a
// time: each row of `chats` (a bot's home key, orca-home:<bot>, or a named
// chat's Orca chat id). For that chat, one notice at a time: the routing's
// next current wake-on notice not yet tried on channel orca-mail is claimed
// (announced) and counted (attempts) in one write transaction under
// lease.commit, right before its send. It goes as one Orca mail carrying the inbox wrapping of that notice: to the bot's Home
// Chat (no --chat) for a home key, else to the named chat. Outcomes:
// delivered: the notice is read (Orca accepted it); refused or failed (Orca
// said no, or nothing was sent): the claim is released and the notice stays
// unread for the bot's inbox action; uncertain: the claim stays, so that chat
// is told at most once, the notice stays unread, and one line is logged.
// Wake-off notices are never sent: they wait for the inbox action.

import { attemptCount, listUnread, markRead, recordAttempt } from '../core/notices.js';
import { chatIdentity, currentFallback } from '../core/chats.js';
import { LEASE_LOST } from '../core/lease.js';
import { wrapNotice } from '../core/tools.js';
import { isHomeKey, syncHomes } from './bots.js';

export const CHANNEL = 'orca-mail';

const lost = (error) => error?.code === LEASE_LOST;

function heldChats(db) {
  return db.db.prepare('SELECT chat_id FROM chats ORDER BY bot, name, chat_id').all().map((row) => row.chat_id);
}

// The next due notice for one chat, claimed and counted, inside
// lease.commit: routing (the fallback included), eligibility and the attempt
// count are read again in that transaction, right before its own send. null
// when none is due.
function claimNext(db, chat, { at, fallback, botFather }) {
  const identity = chatIdentity(db, chat);
  if (!identity) return null;
  const due = listUnread(db, { chat, fallback: currentFallback(fallback, botFather), now: at, wakeOnly: true });
  const reserve = db.db.prepare('INSERT OR IGNORE INTO announced (message_id, chat_id) VALUES (?, ?)');
  for (const notice of due) {
    if (attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) !== 0) continue;
    recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
    if (Number(reserve.run(notice.messageId, chat).changes) > 0) return { bot: identity.bot, notice };
  }
  return null;
}

const releaseIn = (db, chat, messageId) =>
  db.db.prepare('DELETE FROM announced WHERE message_id = ? AND chat_id = ?').run(messageId, chat);

const SETTLED = new Set(['delivered', 'refused', 'failed']);

// Every write runs in lease.commit, so after a takeover this holder writes
// nothing more and the round stops.
export async function wakeDue(store, { lease, bots, deliver, fallback, botFather, now, clock = Date.now, log = defaultLog } = {}) {
  const done = [];
  let chats;
  try {
    chats = lease.commit((db) => heldChats(db));
  } catch (error) {
    if (lost(error)) return done;
    throw error;
  }
  for (const chat of chats) {
    for (;;) {
      let picked;
      try {
        picked = lease.commit((db) => claimNext(db, chat, { at: now ?? clock(), fallback, botFather }));
      } catch (error) {
        if (lost(error)) return done;
        throw error;
      }
      if (!picked) break;
      const { bot, notice } = picked;
      const target = bots?.get?.(bot) ?? null;
      let result = { outcome: 'failed' };
      if (target) {
        if (!lease.check()) return done; // lost before sending: nothing sent, nothing more written
        try {
          result = (await deliver({
            botId: target.id,
            chatId: isHomeKey(chat) ? null : chat,
            text: wrapNotice(notice, bot),
            path: target.path,
          })) ?? { outcome: 'uncertain' };
        } catch {
          result = { outcome: 'uncertain' };
        }
      }
      const outcome = SETTLED.has(result.outcome) ? result.outcome : 'uncertain';
      done.push({ bot, chat, messageId: notice.messageId, outcome });
      try {
        if (outcome === 'delivered') lease.commit(() => markRead(store, [notice.messageId]));
        else if (outcome !== 'uncertain') lease.commit((db) => releaseIn(db, chat, notice.messageId));
      } catch (error) {
        if (!lost(error)) throw error;
        log(`agent-msg: notice ${notice.messageId} for ${bot}: ${outcome}, not recorded (this mailroom lost the lease); its claim stays`);
        return done;
      }
      if (outcome === 'refused' || outcome === 'failed') {
        log(`agent-msg: notice ${notice.messageId} for ${bot} not delivered as Orca mail (${result.errorCode ?? outcome}); it stays unread for the bot's inbox action`);
      } else if (outcome === 'uncertain') {
        log(`agent-msg: notice ${notice.messageId} for ${bot} may not have reached Orca; it stays unread for the bot's inbox action`);
      }
    }
  }
  return done;
}

export function startWaker({ store, lease, deliver, getBots, everyMs = 1000, fallback, botFather, log = defaultLog, onError } = {}) {
  let stopped = false;
  let running = false;
  const round = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const bots = await getBots();
      if (bots && lease.check()) {
        lease.commit((db) => syncHomes(db, bots));
        await wakeDue(store, { lease, bots, deliver, fallback, botFather, log });
      }
    } catch (error) {
      if (!lost(error)) {
        try {
          onError?.(error);
        } catch {
          // a failing callback stops nothing
        }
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

function defaultLog(line) {
  process.stderr.write(`${line}\n`);
}
