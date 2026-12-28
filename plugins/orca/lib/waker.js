// Delivery of notices to Orca bots as Orca mail (spec
// harness-plugins "Orca plugin is Orca's mailroom" and message-delivery "A
// chat is told by a fixed hint, as the wake table says"; docs/design.md, the Orca row
// of the wake table and the normative rules under it).
//
// The mailroom's process runs it, under the lease, one receiving chat at a
// time: each row of `chats` (a bot's home key, orca-home:<bot>, or a named
// chat's Orca chat id). For that chat, one notice at a time: the routing's
// next current notice not yet tried on channel orca-mail is claimed
// (announced) and counted (attempts) in one write transaction under
// lease.commit, right before its send. It goes as one Orca mail carrying the inbox wrapping of that notice: to the bot's Home
// Chat (no --chat) for a home key, else to the named chat. Outcomes:
// delivered: the notice is read (Orca accepted it); refused or failed (Orca
// said no, or nothing was sent): the claim is released and the notice stays
// unread for the bot's inbox action; uncertain: the claim stays, so that chat
// is told at most once, the notice stays unread, and one line is logged.
//
// After a refusal for a named chat, chatGone asks Orca whether the bot still
// has that chat, because Orca's error code does not say it. When it was
// deleted, its row goes with the claim: only that chat could read the notice,
// and nobody can open it. The routing then picks the bot's Home Chat.
//
// A round belongs to the lease generation it started under. The
// mailroom reuses one Lease object, which takes a new generation when it wins
// the lease back, so every commit and every check of the round also asks that
// the generation is still the round's own. A lease lost after a claim, before
// the send or while it was in flight (also lost and won back), logs one line
// and stops the round with no further send and no write, whatever a send gave:
// the claim stays, so that chat is told at most once, and the notice stays
// unread for the bot's inbox action.
//
// stop() starts nothing new, ends the send that is under way and the lookup
// of the bots, and gives a promise that ends with the round, as in
// Codex. The outcome of a send that was ended is uncertain.
// The mailroom waits for that promise before it gives up the lease, so the
// round writes only while the lease is its own.

import { attemptCount, firstStart, listUnread, markRead, recordAttempt } from '../core/notices.js';
import { chatIdentity, currentFallback } from '../core/chats.js';
import { LEASE_LOST, leaseLostError } from '../core/lease.js';
import { queueWaitNotice, withSenderJobs, wrapNotice } from '../core/tools.js';
import { isHomeKey, syncHomes } from './bots.js';
import { choiceOn } from '../core/views.js';

export const CHANNEL = 'orca-mail';

const lost = (error) => error?.code === LEASE_LOST;

function heldChats(db) {
  return db.db.prepare('SELECT chat_id FROM chats ORDER BY bot, name, chat_id').all().map((row) => row.chat_id);
}

// The next due notice for one chat, claimed and counted, inside
// lease.commit: routing (the fallback included), eligibility and the attempt
// count are read again in that transaction, right before its own send. null
// when none is due. A job's mail says what its first reading records, by the
// sender's setting now: that start goes into the record once Orca took the
// mail (2026-12-25). Whether Heyfleet can tell the sender that a job waits is
// tried here and rolled back, so that the mail says only what holds.
function claimNext(db, chat, { at, fallback, address, choice }) {
  const identity = chatIdentity(db, chat);
  if (!identity) return null;
  const due = listUnread(db, { chat, fallback: currentFallback(fallback), now: at });
  const reserve = db.db.prepare('INSERT OR IGNORE INTO announced (message_id, chat_id) VALUES (?, ?)');
  for (const notice of due) {
    if (attemptCount(db, { messageId: notice.messageId, chat, channel: CHANNEL }) !== 0) continue;
    recordAttempt(db, { messageId: notice.messageId, chat, channel: CHANNEL });
    if (Number(reserve.run(notice.messageId, chat).changes) > 0) {
      if (!notice.job) return { bot: identity.bot, chatName: identity.name, notice: withSenderJobs(db, notice) };
      const first = firstStart(db, notice.from);
      // Where Orca's switch for the choice is on, the mail names show_choice
      // (core/views.js); `choice` overrides the switch, as in the tool servers.
      const mail = { ...notice, firstRead: true, ...first, readAt: at, choice };
      if (first.start === null) mail.senderTold = canTellSender(db, { address, notice, held: identity, now: at });
      return { bot: identity.bot, chatName: identity.name, notice: mail };
    }
  }
  return null;
}

// Whether the notice that a job waits could be written now; nothing stays.
function canTellSender(db, args) {
  db.db.exec('SAVEPOINT tell_sender');
  try {
    return queueWaitNotice(db, args) !== null;
  } finally {
    db.db.exec('ROLLBACK TO tell_sender');
    db.db.exec('RELEASE tell_sender');
  }
}

const dropChat = (db, chat) => db.db.prepare('DELETE FROM chats WHERE chat_id = ?').run(chat);

const releaseIn = (db, chat, messageId) =>
  db.db.prepare('DELETE FROM announced WHERE message_id = ? AND chat_id = ?').run(messageId, chat);

const SETTLED = new Set(['delivered', 'refused', 'failed']);

// The lease as one round sees it: a later generation (the same Lease object
// won the lease back) is not that round's lease.
function roundLease(lease, generation) {
  const ours = () => lease.generation === generation;
  return {
    held: () => lease.check() && ours(),
    commit: (fn) =>
      lease.commit((db) => {
        if (!ours()) throw leaseLostError();
        return fn(db);
      }),
  };
}

// Every write runs in the round's commit, so after a takeover this round
// writes nothing more and stops. generation is the round's own; startWaker
// gives the one its round started under.
export async function wakeDue(store, { lease, generation = lease.generation, bots, deliver, chatGone, fallback, address, kick, now, clock = Date.now, log = defaultLog, signal, choice } = {}) {
  const offersChoice = choiceOn('orca', choice);
  const round = roundLease(lease, generation);
  const done = [];
  if (signal?.aborted) return done;
  let chats;
  try {
    chats = round.commit((db) => heldChats(db));
  } catch (error) {
    if (lost(error)) return done;
    throw error;
  }
  for (const chat of chats) {
    for (;;) {
      if (signal?.aborted) return done;
      let picked;
      try {
        picked = round.commit((db) => claimNext(db, chat, { at: now ?? clock(), fallback, address, choice: offersChoice }));
      } catch (error) {
        if (lost(error)) return done;
        throw error;
      }
      if (!picked) break;
      const { bot, chatName, notice } = picked;
      const target = bots?.get?.(bot) ?? null;
      let result = { outcome: 'failed' };
      if (target) {
        if (!round.held()) { // lost before sending: nothing sent, nothing more written
          log(`heyfleet: notice ${notice.messageId} for ${bot}: not sent (this mailroom lost the lease); its claim stays`);
          return done;
        }
        try {
          result = (await deliver({
            botId: target.id,
            chatId: isHomeKey(chat) ? null : chat,
            text: wrapNotice(notice, bot, null, { orca: true }),
            path: target.path,
            ...(signal ? { signal } : {}),
          })) ?? { outcome: 'uncertain' };
        } catch {
          result = { outcome: 'uncertain' };
        }
      }
      const outcome = SETTLED.has(result.outcome) ? result.outcome : 'uncertain';
      done.push({ bot, chat, messageId: notice.messageId, outcome });
      let gone = false;
      // Not asked once the round is over: the answer could change nothing.
      if (outcome === 'refused' && chatGone && !isHomeKey(chat) && !signal?.aborted && round.held()) {
        try {
          gone = (await chatGone({ botId: target.id, chatId: chat, signal })) === true;
        } catch {
          // no answer: the chat keeps its name
        }
      }
      let waitRequest = null;
      try {
        // Asked before any write, for every outcome: a commit that waits on
        // another writer can fail as busy before it sees the loss.
        if (!round.held()) throw leaseLostError();
        if (outcome === 'delivered') {
          // The record gets what the mail said; for a job that waits, the
          // notice to its sender is written in the same commit.
          waitRequest = round.commit((db) => {
            const at = now ?? clock();
            const start = notice.job ? { start: notice.start, startAt: notice.startAt } : {};
            const changed = markRead(store, [notice.messageId], { now: at, ...start });
            if (changed === 0 || !notice.job || notice.start !== null || notice.senderTold !== true) return null;
            return queueWaitNotice(db, { address, notice, held: { bot, name: chatName }, now: at });
          });
        }
        else if (outcome !== 'uncertain') {
          round.commit((db) => {
            releaseIn(db, chat, notice.messageId);
            if (gone) dropChat(db, chat);
          });
        }
      } catch (error) {
        if (!lost(error)) throw error;
        log(`heyfleet: notice ${notice.messageId} for ${bot}: ${outcome}, not recorded (this mailroom lost the lease); its claim stays`);
        return done;
      }
      if (waitRequest) kick?.(waitRequest);
      if (gone) {
        log(`heyfleet: notice ${notice.messageId} for ${bot} not delivered as Orca mail (${result.errorCode ?? outcome}): its chat was deleted in Orca, so that chat's name is given up and the notice goes the usual way`);
      } else if (outcome === 'refused' || outcome === 'failed') {
        log(`heyfleet: notice ${notice.messageId} for ${bot} not delivered as Orca mail (${result.errorCode ?? outcome}); it stays unread for the bot's inbox action`);
      } else if (outcome === 'uncertain') {
        log(`heyfleet: notice ${notice.messageId} for ${bot} may not have reached Orca; it stays unread for the bot's inbox action`);
      }
    }
  }
  return done;
}

export function startWaker({ store, lease, deliver, chatGone, getBots, everyMs = 1000, fallback, gone, address, kick, log = defaultLog, onError, choice } = {}) {
  let stopped = false;
  let running = false;
  let current = Promise.resolve();
  const controller = new AbortController();
  const { signal } = controller;
  const round = async () => {
    try {
      const generation = lease.generation; // the whole round's, from before getBots
      const bots = await getBots({ signal });
      const own = roundLease(lease, generation);
      if (bots && !signal.aborted && own.held()) {
        own.commit((db) => syncHomes(db, bots, { gone }));
        await wakeDue(store, { lease, generation, bots, deliver, chatGone, fallback, address, kick, log, signal, choice });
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
  const next = () => {
    if (stopped || running) return;
    running = true;
    current = round();
  };
  const timer = setInterval(next, everyMs);
  timer.unref?.();
  next();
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
