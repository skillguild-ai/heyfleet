// Tests for a named Orca chat that was deleted in Orca:
// plugins/orca/lib/bots.js chatGone, plugins/orca/lib/waker.js wakeDue and
// startWaker with chatGone, plugins/orca/bin/mailroom.js startOrcaMailroom.
// Requirement:
//   - when Orca refuses a mail to a named chat, and a good list of that bot's
//     chats has the chat neither open nor closed, the chat's row goes in the
//     commit that releases the claim, one line is logged, and each notice still
//     unread for that name goes to the bot's Home Chat;
//   - a chat on the list, open or closed, keeps its name and its notices;
//   - a list that fails, has no Home Chat (as an empty one) or cannot be read
//     changes nothing;
//   - only a refusal of a mail to a named chat asks for the list, and not once
//     the lease is lost or the round is stopped;
//   - with the lease lost while the list is asked for, nothing is written, and
//     only the row of the chat that is gone may go.
// Spec: harness-plugins "A deleted Orca chat gives up its name" (scenarios
//   "Notice for a deleted chat", "Notice for a closed chat", "The list of chats
//   is no good") and "Orca plugin is Orca's mailroom" (scenario "Orca mail
//   refused").
//
// The refusal itself does not say that the chat is gone: its error code is a
// general one. Without --all the command hides closed chats, as
// `orca bot chats --help` says, and the stand-in here does the same. A bot has
// one Home Chat, so a list without it, such as an empty one, is not the whole
// list and says nothing about the chat that is missing from it.
//
// The store and the Lease are real, and the notices are stored through
// receiveBatch (helpers orcaStore). Which round mails the notice to the Home
// Chat is not said, so these tests run a few rounds and look at all of them.

process.env.TZ = 'UTC'; // the inbox wrapper prints the local time

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
// As a namespace, so that a missing export fails its own tests and not the file.
import * as bots from '../../../plugins/orca/lib/bots.js';
import { wakeDue, startWaker } from '../../../plugins/orca/lib/waker.js';
import { startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { wrapNotice } from '../../../core/tools.js';
import { setChat, chatIdentity } from '../../../core/chats.js';
import { listUnread, attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { idText } from '../../../core/friends.js';
import { openStore } from '../../../core/store.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { LAST_MAIL, split } from '../../core/helpers/answers.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { intruderOn, watchLease, snapshot, logRecorder, assertOneLine } from '../copilot/waker-helpers.js';
import {
  A, HOUR, notice, KB_ID, OPS_ID, HOME_S, OWN_S, OWN2_S, FAST, TOKENS, WRAP,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, terminals, orcaStore, holdHome,
  announcedRows, messageState, within,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE; // after the seeded notices arrived, before they expire
const REVIEW = OWN_S; // the Orca chat id that holds kb/review
const OTHER = OWN2_S; // another Orca chat of kb
const KB_HOME = 'orca-home:kb';
const KB = { name: 'kb', id: KB_ID, path: '/Users/someone/.orca/bots/kb' };
const OPS = { name: 'ops', id: OPS_ID, path: '/Users/someone/.orca/bots/ops' };
const REFUSED = { outcome: 'refused', errorCode: 'runtime_error' };
const DELIVERED = { outcome: 'delivered', messageId: 'orca-msg' };
const limited = { timeout: 20_000 };

// ------------------------------------------------------------ chatGone: what a list says

const HOME_ROW = { id: HOME_S, home: true };
const OTHER_ROW = { id: OTHER, home: false };
const REVIEW_ROW = { id: REVIEW, home: false };
const listOf = (...chats) => ({ ok: true, result: { bot: 'kb', chats } });

const ask = (orca, opts = {}) => bots.chatGone({ orca, botId: KB_ID, chatId: REVIEW, ...opts });

test('chatGone: a good list without the chat says that it is gone', limited, async () => {
  assert.equal(await ask(async () => chatsOf('kb', [HOME_ROW, OTHER_ROW])), true);
});

for (const [name, answer] of [
  ['the chat is on the list and open', () => chatsOf('kb', [HOME_ROW, REVIEW_ROW])],
  ['the chat is on the list and closed', () => chatsOf('kb', [HOME_ROW, { ...REVIEW_ROW, closed: true }])],
  ['Orca answers ok: false', () => ({ ok: false, error: { code: 'runtime_error', message: 'not now' } })],
  // The rest of such an answer is not to be believed either.
  ['Orca answers ok: false with a list', () => ({ ...chatsOf('kb', [HOME_ROW]), ok: false })],
  ['the answer has a list and no ok', () => ({ result: chatsOf('kb', [HOME_ROW]).result })],
  ['the runner rejects', () => Promise.reject(new Error('orca gave no JSON'))],
  // A bot has one Home Chat, so a list without it is not the whole list.
  ['the list is empty', () => listOf()],
  ['the list has other chats and no Home Chat', () => chatsOf('kb', [{ id: HOME_S, home: false }, OTHER_ROW])],
  ['no entry says whether it is the Home Chat', () => listOf({ id: HOME_S, title: 'Home' }, { id: OTHER, title: 'chat' })],
  ['home is the text true', () => listOf({ id: HOME_S, home: 'true' }, OTHER_ROW)],
  ['the answer is null', () => null],
  ['the answer has no result', () => ({ ok: true })],
  ['the result has no list', () => ({ ok: true, result: { bot: 'kb' } })],
  ['the list is an object', () => ({ ok: true, result: { bot: 'kb', chats: { [HOME_S]: HOME_ROW } } })],
  ['the list is a text', () => ({ ok: true, result: { bot: 'kb', chats: HOME_S } })],
  // One entry that cannot be read may be the chat that is asked about.
  ['an entry is null', () => listOf(HOME_ROW, null)],
  ['an entry has no id', () => listOf(HOME_ROW, { title: 'chat', closed: false })],
  ['an entry has an id that is a number', () => listOf(HOME_ROW, { id: 42 })],
  ['an entry has an empty id', () => listOf(HOME_ROW, { id: '' })],
]) {
  test(`chatGone: false when ${name}`, limited, async () => {
    assert.equal(await ask(async () => answer()), false);
  });
}

test('chatGone asks once, for all chats of the bot, the closed ones included, and passes the signal on', limited, async () => {
  const calls = [];
  const { signal } = new AbortController();
  await ask(async (args, options) => {
    calls.push({ args, signal: options?.signal });
    return chatsOf('kb', [HOME_ROW]);
  }, { signal });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['bot', 'chats', '--bot', KB_ID, '--all']);
  assert.equal(calls[0].signal, signal, 'the same signal');
});

// ------------------------------------------------------------ wakeDue

// kb and ops with their Home Chats; REVIEW holds kb/review.
function world(t) {
  const s = scratch(t, 'orca-deleted-chat-');
  const ctx = orcaStore(s, path.join(s.dir, 'home'));
  const { store, lease } = ctx;
  for (const b of [KB, OPS]) holdHome(store, b.name);
  assert.equal(setChat(store, { chat: REVIEW, bot: 'kb', name: 'review' }).status, 'set', 'set-up: kb/review is held');
  const mails = []; // every call of deliver
  const asked = []; // every call of chatGone
  // Orca refuses the mail to the chat REVIEW and takes any other.
  const refuseReview = async (args) => {
    mails.push(args);
    return args.chatId === REVIEW ? REFUSED : DELIVERED;
  };
  const answers = (answer) => async (args) => {
    asked.push(args);
    return typeof answer === 'function' ? answer(args) : answer;
  };
  let rounds = 0;
  const wake = (opts = {}) =>
    wakeDue(store, {
      lease,
      bots: new Map([['kb', KB], ['ops', OPS]]),
      deliver: refuseReview,
      now: NOW + 1000 * rounds++,
      log: () => {},
      ...opts,
    });
  // More rounds than any notice here needs; all their entries together.
  const wakeAgain = async (opts) => [...(await wake(opts)), ...(await wake(opts)), ...(await wake(opts))];
  return {
    s, ctx, store, lease, mails, asked, answers, refuseReview, wake, wakeAgain,
    seed: (list) => ctx.seed(list.map((x) => ({ toBot: 'kb', toChat: 'review', wake: true, ...x }))),
    inboxText: (chat, id) => wrapNotice(listUnread(store, { chat, now: NOW }).find((n) => n.messageId === id), 'kb'),
    unreadFor: (chat) => listUnread(store, { chat, now: NOW }).map((n) => n.messageId),
    claimed: (id, chat = REVIEW) => announcedRows(store).some((r) => r.message_id === id && r.chat_id === chat),
  };
}

const REVIEW_HELD = { bot: 'kb', name: 'review' };
const entry = (chat, id, outcome) => ({ bot: 'kb', chat, messageId: id, outcome });

// Spec scenario "Notice for a deleted chat".
test('a refused notice for a deleted chat: its row goes, and the Home Chat gets the mail with the exact inbox text, once, and it is then read', limited, async (t) => {
  const w = world(t);
  const [made] = await w.seed([{ n: 1, body: 'please review the change' }]);
  const text = w.inboxText(REVIEW, made.id);
  // 2026-12-25: closing line of Heyfleet stands below the sender's text.
  assert.ok(text.startsWith(`[heyfleet notice — job ${made.id}, `) && split(text, LAST_MAIL).text === 'please review the change', 'set-up: the expected text');
  const logged = logRecorder();

  const result = await w.wakeAgain({ chatGone: w.answers(true), log: logged.log });

  assert.equal(chatIdentity(w.store, REVIEW), null, 'the deleted chat holds no name');
  assert.deepEqual(w.mails, [
    { botId: KB_ID, chatId: REVIEW, text, path: KB.path },
    { botId: KB_ID, chatId: null, text, path: KB.path },
  ]);
  assert.deepEqual(result, [entry(REVIEW, made.id, 'refused'), entry(KB_HOME, made.id, 'delivered')]);
  assert.equal(messageState(w.store, made.id), 'read');
  assert.equal(w.claimed(made.id), false, 'the claim for the deleted chat is released');
  assertOneLine(logged.lines, ['please review the change']);
  assert.ok(logged.lines[0].includes(made.id), `the line names the notice: ${logged.lines[0]}`);
});

// The Home Chat's mail may be refused too; its inbox must still show the notice.
test('a refused notice for a deleted chat, refused at the Home Chat too, is in the inbox of the Home Chat', limited, async (t) => {
  const w = world(t);
  const [made] = await w.seed([{ n: 1, body: 'please review the change' }]);
  const refuseAll = async (args) => {
    w.mails.push(args);
    return REFUSED;
  };
  await w.wakeAgain({ deliver: refuseAll, chatGone: w.answers(true) });

  assert.deepEqual(w.mails.map((m) => m.chatId), [REVIEW, null], 'one mail for each chat');
  assert.equal(w.asked.length, 1, 'the refusal at the Home Chat asks for no list');
  assert.deepEqual(chatIdentity(w.store, KB_HOME), { bot: 'kb', name: 'home' }, 'the Home Chat keeps its name');
  const inbox = readAll(w.store, { chat: KB_HOME, now: NOW + MINUTE });
  assert.deepEqual(inbox.map((n) => [n.messageId, n.body]), [[made.id, 'please review the change']]);
});

test('chatGone is asked once, with the Orca id of the bot, the id of the chat and the signal of the round', limited, async (t) => {
  const w = world(t);
  await w.seed([{ n: 1 }]);
  const { signal } = new AbortController();
  await w.wakeAgain({ chatGone: w.answers(true), signal });
  assert.equal(w.asked.length, 1);
  assert.equal(w.asked[0].botId, KB_ID);
  assert.equal(w.asked[0].chatId, REVIEW);
  assert.equal(w.asked[0].signal, signal, 'the same signal');
});

// A crash between two commits would leave a name without its claim, or the
// other way round, so nobody may ever see one gone and the other not.
test('the row of a deleted chat goes in the same commit that releases the claim', limited, async (t) => {
  const w = world(t);
  const [made] = await w.seed([{ n: 1 }]);
  const seen = []; // after each commit since the list was asked for
  const look = () => ({ named: chatIdentity(w.store, REVIEW) !== null, claimed: w.claimed(made.id) });
  const lease = watchLease(w.lease, { afterCommit: () => { if (w.asked.length > 0) seen.push(look()); } });
  let before;
  await w.wake({ lease, chatGone: w.answers(() => { before = look(); return true; }) });
  assert.deepEqual(before, { named: true, claimed: true }, 'both are there while the list is asked for');
  assert.ok(seen.length > 0, 'a commit after that');
  assert.deepEqual(seen[0], { named: false, claimed: false }, 'both are gone after the first commit');
});

test('two notices waiting for a deleted chat both go to the Home Chat, and only that chat loses its name', limited, async (t) => {
  const w = world(t);
  setChat(w.store, { chat: OTHER, bot: 'kb', name: 'notes' });
  const made = await w.seed([{ n: 1, body: 'first body' }, { n: 2, body: 'second body' }]);
  await w.wakeAgain({ chatGone: w.answers(true) });
  const home = w.mails.filter((m) => m.chatId === null);
  // 2026-12-25: closing line of Heyfleet stands below the sender's text.
  assert.deepEqual(home.map((m) => split(m.text, LAST_MAIL).text).sort(), ['first body', 'second body'], 'one mail each');
  for (const m of made) assert.equal(messageState(w.store, m.id), 'read');
  assert.equal(chatIdentity(w.store, REVIEW), null);
  assert.deepEqual(chatIdentity(w.store, OTHER), { bot: 'kb', name: 'notes' }, 'another chat of kb keeps its name');
  assert.deepEqual(chatIdentity(w.store, 'orca-home:ops'), { bot: 'ops', name: 'home' });
});

test('a notice refused earlier, when the list was no good, goes to the Home Chat with the next one that finds the chat deleted', limited, async (t) => {
  const w = world(t);
  const [early] = await w.seed([{ n: 1, body: 'early body' }]);
  await w.wake({ chatGone: w.answers(false) });
  assert.deepEqual(w.unreadFor(REVIEW), [early.id], 'set-up: it waits for kb/review');

  const [late] = await w.seed([{ n: 2, body: 'late body' }]);
  await w.wakeAgain({ chatGone: w.answers(true) });
  // 2026-12-25: closing line of Heyfleet stands below the sender's text.
  assert.deepEqual(w.mails.filter((m) => m.chatId === null).map((m) => split(m.text, LAST_MAIL).text).sort(), ['early body', 'late body']);
  assert.equal(messageState(w.store, early.id), 'read');
  assert.equal(messageState(w.store, late.id), 'read');
});

// Spec scenarios "Notice for a closed chat" and "The list of chats is no good",
// as wakeDue sees them: chatGone does not say true.
for (const [name, option, asks] of [
  ['chatGone says false', (w) => ({ chatGone: w.answers(false) }), 1],
  ['chatGone rejects', (w) => ({ chatGone: w.answers(() => { throw new Error('the list broke'); }) }), 1],
  ['no chatGone is given', () => ({}), 0],
]) {
  test(`a refused notice when ${name}: the chat keeps its name, and the notice stays unread for it, with no second mail`, limited, async (t) => {
    const w = world(t);
    const [made] = await w.seed([{ n: 1 }]);
    const logged = logRecorder();
    const result = await w.wakeAgain({ ...option(w), log: logged.log });
    assert.equal(w.asked.length, asks);
    assert.deepEqual(result, [entry(REVIEW, made.id, 'refused')]);
    assert.deepEqual(w.mails.map((m) => m.chatId), [REVIEW], 'one mail, none to the Home Chat');
    assert.deepEqual(chatIdentity(w.store, REVIEW), REVIEW_HELD);
    assert.equal(w.claimed(made.id), false, 'the claim is released');
    assert.equal(logged.lines.length, 1, `one log line: ${JSON.stringify(logged.lines)}`);
    assert.deepEqual(readAll(w.store, { chat: KB_HOME, now: NOW + MINUTE }), [], 'not in the inbox of the Home Chat');
    assert.deepEqual(readAll(w.store, { chat: REVIEW, now: NOW + MINUTE }).map((n) => n.messageId), [made.id], 'in the inbox of kb/review');
  });
}

// chatGone would say true here, so asking it would cost the chat its name.
for (const [name, outcome, answer] of [
  ['delivered', 'delivered', async () => DELIVERED],
  ['failed', 'failed', async () => ({ outcome: 'failed' })],
  ['uncertain', 'uncertain', async () => ({ outcome: 'uncertain' })],
  ['a send that throws', 'uncertain', async () => { throw new Error('the send broke'); }],
]) {
  test(`no list is asked for after a mail to a named chat that was not refused (${name}), and the chat keeps its name`, limited, async (t) => {
    const w = world(t);
    const [made] = await w.seed([{ n: 1 }]);
    const result = await w.wakeAgain({ deliver: answer, chatGone: w.answers(true) });
    assert.deepEqual(result, [entry(REVIEW, made.id, outcome)]);
    assert.deepEqual(w.asked, []);
    assert.deepEqual(chatIdentity(w.store, REVIEW), REVIEW_HELD);
  });
}

// ------------------------------------------------------------ what happens while the mail is sent, or the list is asked for

const LOSSES = [['lost', false], ['lost and won back by the same Lease', true]];

// Another process takes the lease; with regain it gives it up again, and the same
// Lease object wins it back under a new generation, as the mailroom's one does.
function loseLease(w, intruder, regain) {
  assert.equal(intruder.tryAcquire(), true, 'set-up: another process takes the lease');
  if (!regain) return;
  intruder.release();
  assert.equal(w.lease.check(), false, 'set-up: the Lease sees that it lost');
  assert.equal(w.lease.tryAcquire(), true, 'set-up: the same Lease object wins it back');
}

// The answer could not be used any more: this round may write nothing.
for (const [how, regain] of LOSSES) {
  test(`lease ${how} during a mail that is then refused: no list is asked for, nothing is written, the row and the claim stay`, limited, async (t) => {
    const w = world(t);
    const made = await w.seed([{ n: 1, body: 'first secret' }, { n: 2, body: 'second secret' }]);
    const { intruder } = intruderOn(w.s, w.ctx.file);
    const logged = logRecorder();
    let before = null;
    const deliver = async (args) => {
      w.mails.push(args);
      loseLease(w, intruder, regain);
      before = snapshot(w.store);
      return REFUSED;
    };
    await w.wake({ deliver, chatGone: w.answers(true), log: logged.log });
    assert.ok(before, 'set-up: the lease was lost during the mail');
    assert.deepEqual(w.asked, [], 'no list is asked for');
    assert.deepEqual(snapshot(w.store), before, 'nothing written after the lease was lost');
    assert.deepEqual(chatIdentity(w.store, REVIEW), REVIEW_HELD, 'the row stays');
    assert.equal(w.claimed(made[0].id), true, 'the claim stays');
    assert.equal(w.mails.length, 1, 'no further mail');
    assertOneLine(logged.lines, ['first secret', 'second secret']);
    assert.match(logged.lines[0], /\blease\b/i, 'the line is about the lease');
  });
}

// The mailroom stops: a question now would only hold it up.
test('a round stopped during a mail that is then refused asks for no list: the chat keeps its name, the notice stays unread and its claim is released', limited, async (t) => {
  const w = world(t);
  const [made] = await w.seed([{ n: 1 }]);
  const controller = new AbortController();
  const deliver = async (args) => {
    w.mails.push(args);
    controller.abort();
    return REFUSED;
  };
  const result = await w.wake({ deliver, chatGone: w.answers(true), signal: controller.signal });
  assert.deepEqual(result, [entry(REVIEW, made.id, 'refused')]);
  assert.deepEqual(w.asked, [], 'no list is asked for');
  assert.equal(w.mails.length, 1, 'no further mail');
  assert.deepEqual(chatIdentity(w.store, REVIEW), REVIEW_HELD);
  assert.equal(w.claimed(made.id), false, 'the claim is released');
  assert.deepEqual(readAll(w.store, { chat: REVIEW, now: NOW + MINUTE }).map((n) => n.messageId), [made.id], 'in the inbox of kb/review');
});

for (const [how, regain] of LOSSES) {
  test(`lease ${how} while the list is asked for: nothing is written, the row and the claim stay, and the round stops`, limited, async (t) => {
    const w = world(t);
    const made = await w.seed([{ n: 1, body: 'first secret' }, { n: 2, body: 'second secret' }]);
    const { intruder } = intruderOn(w.s, w.ctx.file);
    const logged = logRecorder();
    let before = null;
    const chatGone = w.answers(() => {
      loseLease(w, intruder, regain);
      before = snapshot(w.store);
      return true;
    });
    await w.wake({ chatGone, log: logged.log });
    assert.ok(before, 'the list was asked for');
    assert.deepEqual(snapshot(w.store), before, 'nothing written after the lease was lost');
    assert.deepEqual(chatIdentity(w.store, REVIEW), REVIEW_HELD, 'the row stays');
    assert.equal(w.claimed(made[0].id), true, 'the claim stays');
    assert.equal(w.mails.length, 1, 'no further mail');
    assertOneLine(logged.lines, ['first secret', 'second secret']);
    assert.match(logged.lines[0], /\blease\b/i, 'the line is about the lease');
  });
}

test('another chat that takes kb/review while the list is asked for keeps it, and gets the notice', limited, async (t) => {
  const w = world(t);
  const [made] = await w.seed([{ n: 1, body: 'please review the change' }]);
  const chatGone = w.answers(() => {
    assert.equal(setChat(w.store, { chat: OTHER, bot: 'kb', name: 'review' }).moved, REVIEW, 'set-up: the name moves');
    return true;
  });
  await w.wakeAgain({ chatGone });
  assert.equal(w.asked.length, 1, 'the list was asked for');
  assert.deepEqual(chatIdentity(w.store, OTHER), REVIEW_HELD, 'the new holder keeps the name');
  assert.deepEqual(w.mails.map((m) => m.chatId), [REVIEW, OTHER], 'the new holder gets the mail, not the Home Chat');
  assert.equal(messageState(w.store, made.id), 'read');
});

// ------------------------------------------------------------ startWaker

// startWaker reads the real clock, so its notice is made now.
async function started(t, chatGone) {
  const s = scratch(t, 'orca-deleted-chat-');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, path.join(s.dir, 'home'), { base });
  setChat(ctx.store, { chat: REVIEW, bot: 'kb', name: 'review' });
  const [made] = await ctx.seed([{ n: 1, toBot: 'kb', toChat: 'review', wake: true }], { now: base + 1000 });
  const mails = [];
  const errors = [];
  const waker = startWaker({
    store: ctx.store,
    lease: ctx.lease,
    deliver: async (args) => {
      mails.push(args.chatId);
      return args.chatId === REVIEW ? REFUSED : DELIVERED;
    },
    getBots: async () => new Map([['kb', KB]]),
    chatGone,
    everyMs: 10,
    log: () => {},
    onError: (error) => errors.push(error.message),
  });
  return { store: ctx.store, made, mails, errors, waker };
}

test('startWaker asks its chatGone: the notice of a deleted chat is mailed to the Home Chat', limited, async (t) => {
  const r = await started(t, async () => true);
  try {
    await waitFor(() => messageState(r.store, r.made.id) === 'read', { timeoutMs: 5000, what: 'the notice to be mailed to the Home Chat' });
    assert.deepEqual(r.mails, [REVIEW, null]);
    assert.equal(chatIdentity(r.store, REVIEW), null);
    assert.deepEqual(r.errors, []);
  } finally {
    await within(r.waker.stop(), 5000, 'stop()');
  }
});

test('stop() of startWaker ends a question for the list that is under way, and the chat keeps its name', limited, async (t) => {
  const asked = [];
  const r = await started(t, ({ signal } = {}) => {
    asked.push(signal);
    // Answers only when it is stopped, as the runner of Orca's command does.
    return new Promise((resolve, reject) => {
      if (signal) signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
      else resolve(false);
    });
  });
  let ended;
  try {
    await waitFor(() => asked.length > 0, { timeoutMs: 5000, what: 'chatGone to be asked' });
    assert.ok(asked[0] instanceof AbortSignal, 'with a signal');
  } finally {
    ended = r.waker.stop();
    await within(ended, 5000, 'stop()');
  }
  assert.deepEqual(chatIdentity(r.store, REVIEW), REVIEW_HELD);
  assert.equal(messageState(r.store, r.made.id), 'unread');
  assert.deepEqual(r.mails, [REVIEW], 'no mail after stop()');
});

// ------------------------------------------------------------ the whole mailroom

// An executable in place of Orca's: it refuses a send with --chat, as the command
// does for a chat that is deleted or closed, and takes any other. Each call gets a
// folder of its own, rec/1, rec/2 and so on, with its arguments and its body.
function pickyOrca(dir) {
  const rec = path.join(dir, 'rec');
  fs.mkdirSync(rec, { recursive: true });
  const bin = path.join(dir, 'orca');
  const refusal = { ok: false, error: { code: 'runtime_error', message: `kb has no chat ${REVIEW}, so pick one that it has` } };
  fs.writeFileSync(path.join(dir, 'refused'), JSON.stringify(refusal) + '\n');
  fs.writeFileSync(path.join(dir, 'accepted'), JSON.stringify({ ok: true, result: { messageId: 'orca-mail-1' } }) + '\n');
  fs.writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `dir='${dir}'`,
      'n=1',
      'until mkdir "$dir/rec/$n" 2>/dev/null; do',
      '  n=$((n+1))',
      '  [ "$n" -gt 50 ] && exit 9', // never an endless loop, also when the folder is gone
      'done',
      'prev=""',
      'answer=accepted',
      'for a in "$@"; do',
      '  printf \'%s\\n\' "$a" >> "$dir/rec/$n/argv"',
      '  [ "$a" = "--chat" ] && answer=refused',
      '  [ "$prev" = "--body-file" ] && cat "$a" > "$dir/rec/$n/body"',
      '  prev="$a"',
      'done',
      'cat "$dir/$answer"',
      '[ "$answer" = accepted ]', // exit 0 or 1
      '',
    ].join('\n'),
  );
  fs.chmodSync(bin, 0o755);
  return {
    bin,
    // Each send in order: the Orca chat id it named (null: the Home Chat), and its text.
    sends: () =>
      fs.readdirSync(rec).sort((a, b) => a - b).map((n) => {
        const argv = fs.readFileSync(path.join(rec, n, 'argv'), 'utf8').split('\n');
        assert.deepEqual(argv.slice(0, 4), ['orchestration', 'send', '--to', `bot:${KB_ID}`]);
        const at = argv.indexOf('--chat');
        return { chat: at < 0 ? null : argv[at + 1], text: fs.readFileSync(path.join(rec, n, 'body'), 'utf8') };
      }),
  };
}

// Runs the mailroom for kb, whose chat REVIEW holds kb/review; `chats` are all
// chats of kb that Orca still has. use() gets what the test looks at.
async function withMailroom(t, chats, use) {
  const s = scratch(t, 'orca-deleted-chat-');
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
  setChat(ctx.store, { chat: REVIEW, bot: 'kb', name: 'review' });
  ctx.lease.release();
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const fake = fakeOrca({
    ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]),
    // Without --all the command hides the closed chats.
    chats: { [KB_ID]: (args) => chatsOf('kb', chats.filter((c) => args.includes('--all') || !c.closed)) },
  });
  const picky = pickyOrca(path.join(s.dir, 'picky-orca'));
  const term = terminals(t);
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const running = await startOrcaMailroom({
    home,
    orcaBin: picky.bin,
    orca: fake.orca,
    openTerminal: term.openTerminal,
    closeTerminal: term.closeTerminal,
    pubsub: google.client('orca'),
    tokens: TOKENS,
    certs,
    mailroom: FAST,
    wakeEveryMs: 20,
    botsEveryMs: 50,
    log: () => {},
  });
  // Not in t.after: the mailroom must end before scratch closes the store.
  try {
    await use({
      check,
      sends: picky.sends,
      listsAsked: () => fake.calls.filter((args) => args[0] === 'bot'),
      async publish({ n, toChat, body }) {
        const now = Date.now();
        const m = notice({ n, toBot: 'kb', toChat, wake: true, body, created: now - 1000, expires: now + HOUR });
        await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
        return m.idHex;
      },
    });
  } finally {
    await within(running.stop(), 10_000, 'stop()');
  }
}

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };
const ALL_CHATS_OF_KB = ['bot', 'chats', '--bot', KB_ID, '--all'];

// Spec scenario "Notice for a deleted chat".
test('the mailroom: a notice for kb/review, whose chat was deleted, reaches the Home Chat of kb as Orca mail', posixOnly, async (t) => {
  await withMailroom(t, [HOME_ROW, OTHER_ROW], async (m) => {
    const id = await m.publish({ n: 1, toChat: 'review', body: 'please review the change' });
    await waitFor(() => messageState(m.check, id) === 'read', { timeoutMs: 15_000, what: 'the notice to be mailed to the Home Chat' });
    const sends = m.sends();
    assert.deepEqual(sends.map((x) => x.chat), [REVIEW, null], 'first to the chat, then to the Home Chat');
    // 2026-12-25: closing line of Heyfleet stands below the sender's text.
    assert.ok(sends[1].text.startsWith(`[heyfleet notice — job ${id}, `) && split(sends[1].text, LAST_MAIL).text === 'please review the change', sends[1].text);
    assert.equal(chatIdentity(m.check, REVIEW), null, 'the deleted chat holds no name');
    assert.deepEqual(m.listsAsked(), [ALL_CHATS_OF_KB]);
  });
});

// Spec scenario "Notice for a closed chat".
test('the mailroom: a notice for kb/review, whose chat is closed, waits for that chat, which keeps its name', posixOnly, async (t) => {
  await withMailroom(t, [HOME_ROW, { ...REVIEW_ROW, closed: true }], async (m) => {
    const id = await m.publish({ n: 1, toChat: 'review', body: 'for the closed chat' });
    const settled = () =>
      attemptCount(m.check, { messageId: id, chat: REVIEW, channel: 'orca-mail' }) === 1 && announcedRows(m.check).length === 0;
    await waitFor(settled, { timeoutMs: 15_000, what: 'the mail to be refused and its claim released' });

    // A later notice for the Home Chat shows that later rounds ran. Had the first
    // one been routed there too, it would have gone before this one: it is older.
    const later = await m.publish({ n: 2, toChat: '', body: 'for home' });
    await waitFor(() => messageState(m.check, later) === 'read', { timeoutMs: 15_000, what: 'the later notice to be mailed' });

    // 2026-12-25: closing line of Heyfleet stands below the sender's text.
    assert.deepEqual(m.sends().map((x) => [x.chat, split(x.text, LAST_MAIL).text]), [[REVIEW, 'for the closed chat'], [null, 'for home']]);
    assert.deepEqual(chatIdentity(m.check, REVIEW), REVIEW_HELD);
    assert.deepEqual(readAll(m.check, { chat: REVIEW }).map((n) => n.messageId), [id], 'in the inbox of kb/review');
    assert.deepEqual(m.listsAsked(), [ALL_CHATS_OF_KB], 'the list was asked for, with the closed chats');
  });
});
