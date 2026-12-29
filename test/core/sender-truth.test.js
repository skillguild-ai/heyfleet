// What `send` and the report tell the sender is true (2026-12-22: an audit
// found answers that were not):
// - a notice past its end, or written before its receiver was removed, does not
//   go out any more, and the answer says why and advises no useless retry;
// - `send` names the chat that the report really goes to, or says that no chat
//   can be told;
// - a retry of a settled notice says what became of it;
// - the report gives both possible reasons and states neither as a fact.
// Spec: openspec message-delivery, "The sender learns what happens to a notice"
//   and "The sender is told when nobody read a notice"; identity-and-friends,
//   "Remove a friend".
//
// The real tools, publisher and receive loop run on A's store; Google is a fake
// and every time is the test's clock (helpers/read-report.js).

process.env.TZ = 'UTC'; // the report prints local times

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setChat } from '../../core/chats.js';
import { removeFriend } from '../../core/friends.js';
import { attemptCount } from '../../core/notices.js';
import { enqueue, runOutbox } from '../../core/outbox.js';
import { createPublisher } from '../../core/publisher.js';
import { open } from '../../core/seal.js';
import { captureProcessVersion } from '../../core/version.js';
import { A, B, B2, C, NOW, MINUTE, HOUR, DAY, WEEK, ACCOUNT_A, ADDRESS, hex, mid, otherConnection } from './helpers/messages.js';
import { befriendOn, codeOf, idText, notices, putCard } from './helpers/peers.js';
import {
  HALF_HOUR, KQ_HOME, KQ_REVIEW, QA_HOME, QA_REVIEW, MAIN_HOME,
  world, readOf, freshId, sentRow, sentRows, NO_CLEAR_ANSWER, REFUSED_BY_GOOGLE,
} from './helpers/read-report.js';

const T = { timeout: 30_000 };
const HERE = ADDRESS.get(A);
const ELSEWHERE = `${ADDRESS.get(C)}/ops/home`; // a reply_to in another app
const TEMPORARY = 'chat-temporary';
const BOSS_HOME = 'chat-boss-home';
const SHORT = 600; // seconds
const END = NOW + 10 * MINUTE; // of a notice of SHORT, written at NOW

// ------------------------------------------------------------ the texts

const CODEX = "published; Codex tries to wake the receiving chat now; for a chat in a turn it tries to remind it after its next tool call, or else after that turn. If it cannot be woken, the notice stays unread for that chat's next turn or inbox";
const OVER = 'published; it has expired since then and is no longer delivered';
const TOLD = (chat) => `If nobody reads it within 30 minutes, Heyfleet tells ${chat} here.`;
const TOLD_AT_END = (chat) => `If nobody reads it before it expires, Heyfleet tells ${chat} here.`;
const NO_CHAT = (names) => `No chat here can be told now if nobody reads it within 30 minutes: none holds ${names}.`;
const NO_CHAT_AT_END = (names) => `No chat here can be told now if nobody reads it before it expires: none holds ${names}.`;
// Once the time is over and no report has come yet.
const TOLD_PAST = (chat) => `If nobody read it within 30 minutes, Heyfleet tells ${chat} here.`;
const TOLD_AT_END_PAST = (chat) => `If nobody read it before it expired, Heyfleet tells ${chat} here.`;
const NO_CHAT_PAST = (names) => `No chat here can be told now if nobody read it within 30 minutes: none holds ${names}.`;
const NO_CHAT_AT_END_PAST = (names) => `No chat here can be told now if nobody read it before it expired: none holds ${names}.`;
const NO_READ_YET = 'This receiver has not reported reading a notice so far, so you are not told if nobody reads this one; silence says nothing.';
const READ_LATER = 'This receiver first reported reading a notice after the first try of this one, so you are not told if nobody reads it; silence says nothing.';
const WAS_READ = 'The receiver has reported reading this notice.';
const REPORTED = 'Heyfleet has already reported that nobody read it within 30 minutes; no second report comes.';
const REPORTED_AT_END = 'Heyfleet has already reported that nobody read it before it expired; no second report comes.';
const NOT_LISTED = 'You are not told if nobody reads it; silence says nothing.';

const RX_NONE = 'receiver version: no valid version received';
const RX_NONE_AT_SEND = 'receiver version: no valid version received (at send)';
const RX_KNOWN = `receiver version: Heyfleet ${captureProcessVersion()} (unverified, as far as Heyfleet knows)`;
const RX_KNOWN_AT_SEND = `receiver version: Heyfleet ${captureProcessVersion()} (unverified, at send)`;

const published = (first, line, id, ver = RX_NONE) => [first, ...(line ? [line] : []), ver, `id: ${id}`].join('\n');

const EXPIRED = 'it has expired, so it does not go out any more';
const REMOVED = 'its receiver was removed as a friend after it was written, so it does not go out any more';
const EARLIER = 'an earlier attempt may have reached Google';
const UNCLEAR = 'Google answered HTTP 503, which leaves it open'; // what NO_CLEAR_ANSWER gives
const notSent = (reason, id, ver = RX_NONE) => `not sent: ${reason}\n${ver}\nid: ${id}`;
const leftOpen = (reason, id, why = EARLIER, ver = RX_NONE) => `outcome unknown: ${why}; ${reason}\n${ver}\nid: ${id}`;

// ------------------------------------------------------------ helpers

// Every try of a notice that reached the fake Google, refused ones too.
const tries = (w) => w.google.messages.filter((m) => m.attributes.k === 'notice').length;
const attemptsOf = (w, id) => attemptCount(w.store, { messageId: id, channel: 'publish' });
const outLines = (w, id) => w.store.auditLog().filter((l) => l.direction === 'out' && l.id === id);
const countedAt = (at) => [{ at: at - 5 * MINUTE }, { at }];
const lineOf = (out) => out.text.split('\n')[1];
const retry = (w, id, status = 'published', tools = w.tools) => w.send({ retry: id }, { status, tools });

// A notice that is queued while no mailroom runs.
async function queued(w, over = {}, opts = {}) {
  w.mailroom = false;
  const { messageId } = await w.send(over, { status: 'unknown', tools: w.toolsWith({ submitTimeoutMs: 20 }), ...opts });
  w.mailroom = true;
  assert.equal(notices(w.store).at(-1).status, 'pending', 'set-up: it waits in the outbox');
  return messageId;
}

// A notice whose one try had this outcome.
async function tried(w, fail, status, over = {}) {
  w.google.fail = fail;
  const { messageId } = await w.send(over, { status });
  w.google.fail = null;
  assert.equal(tries(w), 1, 'set-up: it was tried once');
  return messageId;
}

// Any friend's first `read`, for a notice this side does not know.
async function firstRead(w, from = B) {
  const [result] = await w.receive([readOf(hex(freshId()), { from, created: w.time.now })]);
  assert.equal(result.result, 'applied', 'set-up: its read is taken');
}

const remove = (w, at, who = B) => {
  assert.equal(removeFriend(w.store, { peerId: who.id, now: at }).outcome, 'removed', 'set-up');
};

// The owner adds the removed friend again and its hello arrives. What waits in
// the outbox stays there, except the hello and the acceptance of this add.
function addAgain(w, at, who = B) {
  befriendOn(w.store, A, who, { now: at, card: false, keepRows: true });
  w.store.db.prepare(`UPDATE outbox SET status = 'done', result = '{"status":"set-up"}' WHERE status = 'pending' AND kind <> 'notice'`).run();
}

// Removed a minute after NOW, a friend again two minutes after it, and the
// clock stands three minutes after it.
function removeAndAddAgain(w, who = B) {
  remove(w, NOW + MINUTE, who);
  addAgain(w, NOW + 2 * MINUTE, who);
  w.time.now = NOW + 3 * MINUTE;
}

// The clock is set back five minutes, and then the owner does the same: by the
// clock, the notices written at NOW are younger than the removal.
function removeAndAddAgainWithTheClockSetBack(w, who = B) {
  remove(w, NOW - 5 * MINUTE, who);
  addAgain(w, NOW - 4 * MINUTE, who);
  w.time.now = NOW - 3 * MINUTE;
}

// Tools with no mailroom behind them; `kicks` counts how often they asked one.
// A send that asks none also waits for none.
function alone(w) {
  const kicks = [];
  return { tools: w.toolsWith({ submitTimeoutMs: 20, kick: () => kicks.push('kick') }), kicks };
}

// A copy of the notice that `retry` queued and that no mailroom has taken yet.
async function copyWaits(w, id) {
  const rows = notices(w.store).length;
  await retry(w, id, 'unknown', alone(w).tools);
  assert.equal(notices(w.store).length, rows + 1, 'set-up: a second row');
  assert.equal(notices(w.store).at(-1).status, 'pending', 'set-up: it waits');
}

// A mailroom that signs in with a robot account. `whileIdToken` runs during the
// lookup of the ID token, `whileAccessToken` during the later one inside the
// publish; both are over before the request goes out. `sent` = what went out.
function robotMailroom(w, { whileIdToken, whileAccessToken, topic }) {
  const sent = [];
  const ran = [];
  const publish = createPublisher({
    lease: w.lease,
    identity: A,
    account: 'owner@example.com',
    robot: ACCOUNT_A,
    clock: w.clock,
    ...(topic ? { topic } : {}),
    tokens: {
      async idToken() {
        if (whileIdToken) ran.push('id token');
        whileIdToken?.();
        return 'an-id-token';
      },
    },
    pubsub: {
      async publish(topic, messages, opts) {
        if (whileAccessToken) ran.push('access token');
        whileAccessToken?.();
        opts?.guard?.();
        sent.push(...messages);
        return ['p-1'];
      },
    },
  });
  const drain = () => runOutbox(w.lease, publish);
  const tools = w.toolsWith({ kick: () => drain().catch((error) => w.errors.push(error)) });
  return { tools, drain, sent, ran };
}

// The same mailroom; `happens` runs once, when the publisher is about to record
// its attempt and waits for the write lock of the store.
function mailroomAtTheLock(w, happens, opts = {}) {
  let armed = false;
  let done = false;
  const room = robotMailroom(w, { ...opts, whileAccessToken: () => { armed = !done; } });
  const { commit } = w.lease;
  w.lease.commit = function (fn) {
    if (armed) {
      armed = false;
      done = true;
      happens();
    }
    return commit.call(this, fn);
  };
  return { ...room, get happened() { return done; } };
}

// ------------------------------------------------------------ past its end

test('A retry after the end of the notice: nothing is published, and send says that it has expired', T, async (t) => {
  for (const at of [END, END + 1, END + 3 * DAY]) {
    const w = await world(t);
    const id = await tried(w, REFUSED_BY_GOOGLE, 'not-sent', { lifetime: SHORT });
    w.time.now = at;
    const again = await retry(w, id, 'not-sent');
    assert.equal(again.text, notSent(EXPIRED, id), `${at - END} ms after the end`);
    assert.equal(again.messageId, id);
    assert.equal(tries(w), 1, 'only the first try reached Google');
    assert.equal((await retry(w, id, 'not-sent')).text, again.text, 'the next retry says the same');
    assert.equal(tries(w), 1);
  }
});

test('a retry one millisecond before the end still goes out', T, async (t) => {
  const w = await world(t);
  const id = await tried(w, REFUSED_BY_GOOGLE, 'not-sent', { lifetime: SHORT });
  w.time.now = END - 1;
  assert.equal((await retry(w, id)).text, published(CODEX, TOLD_AT_END('kq/home'), id));
  assert.equal(tries(w), 2);
});

for (const fyi of [false, true]) {
  test(`A notice that waited in the outbox past its end is not published (fyi ${fyi})`, T, async (t) => {
    for (const at of [END, END + 5 * HOUR]) {
      const w = await world(t);
      const id = await queued(w, { lifetime: SHORT, fyi });
      w.time.now = at;
      await w.drain();
      assert.equal(tries(w), 0, `${at - END} ms after the end`);
      const [row] = notices(w.store);
      assert.deepEqual([row.status, row.result.status, row.result.reason, row.result.messageId], ['done', 'not-sent', EXPIRED, id]);
    }
  });
}

test('a mailroom that starts one millisecond before the end, or six days after the writing of a notice that lives seven, publishes it', T, async (t) => {
  for (const [lifetime, at] of [[SHORT, END - 1], [undefined, NOW + 6 * DAY], [undefined, NOW + WEEK - 1]]) {
    const w = await world(t);
    await queued(w, { lifetime });
    w.time.now = at;
    await w.drain();
    assert.equal(tries(w), 1, `${at - NOW} ms after the writing`);
  }
});

test('a retry of a notice that still waits in the outbox after its end is not sent either', T, async (t) => {
  const w = await world(t);
  const id = await queued(w, { lifetime: SHORT });
  w.time.now = END;
  assert.equal((await retry(w, id, 'not-sent')).text, notSent(EXPIRED, id));
  assert.equal(tries(w), 0);
});

test('an expired notice in the outbox does not hold up the one behind it', T, async (t) => {
  const w = await world(t);
  await queued(w, { lifetime: SHORT });
  const next = await queued(w, { body: 'the next one' });
  w.time.now = END + HOUR;
  await w.drain();
  assert.equal(tries(w), 1);
  assert.deepEqual(notices(w.store).map((r) => r.result?.status), ['not-sent', 'published']);
  assert.equal(notices(w.store)[1].payload.messageId, next);
});

test('an expired notice that never went out counts no attempt, never starts its 30 minutes, has one line in the log and is not reported', T, async (t) => {
  const w = await world(t);
  const id = await queued(w, { lifetime: SHORT });
  w.time.now = END;
  await w.drain();
  assert.equal(attemptsOf(w, id), 0);
  assert.equal(sentRow(w.store, id).due, null);
  const lines = outLines(w, id);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'notice');
  assert.equal(lines[0].to, idText(B.id));
  assert.match(lines[0].result, /^not sent: .*expired/);
  await w.run([...countedAt(END + HOUR), { at: END + 5 * HOUR }]);
  assert.deepEqual(w.reports(), []);
});

for (const [what, during] of [['ID token', 'whileIdToken'], ['access token', 'whileAccessToken']]) {
  test(`the end passes while the publisher waits for its ${what}: nothing goes out and no attempt is counted`, T, async (t) => {
    const w = await world(t);
    const room = robotMailroom(w, { [during]: () => { w.time.now = END; } });
    w.time.now = NOW;
    const out = await w.send({ lifetime: SHORT }, { status: 'not-sent', tools: room.tools });
    assert.equal(room.ran.length, 1, 'set-up: the token was asked for once');
    assert.equal(out.text, notSent(EXPIRED, out.messageId));
    assert.deepEqual(room.sent, []);
    assert.equal(attemptsOf(w, out.messageId), 0, 'a later retry must not think that it may be out');
    assert.equal(sentRow(w.store, out.messageId).due, null);
    assert.equal((await retry(w, out.messageId, 'not-sent')).text, out.text);
    assert.equal(tries(w), 0);
  });

  test(`the end is one millisecond away when the publisher has its ${what}: the notice goes out`, T, async (t) => {
    const w = await world(t);
    const room = robotMailroom(w, { [during]: () => { w.time.now = END - 1; } });
    const out = await w.send({ lifetime: SHORT }, { tools: room.tools });
    assert.equal(room.sent.length, 1);
    assert.equal(out.text, published(CODEX, TOLD_AT_END('kq/home'), out.messageId));
  });
}

// 2026-12-22: the retry of a finished attempt is answered at once, so the reason
// is that of the attempt itself and no longer "an earlier attempt …".
test('a retry after the end when an earlier attempt may have reached Google: the outcome stays unknown, the answer says why nothing more goes out and advises no retry', T, async (t) => {
  const w = await world(t);
  const id = await tried(w, NO_CLEAR_ANSWER, 'unknown', { lifetime: SHORT });
  w.time.now = END;
  const again = await retry(w, id, 'unknown');
  assert.equal(again.text, leftOpen(EXPIRED, id, UNCLEAR));
  assert.equal(again.messageId, id);
  assert.doesNotMatch(again.text, /send again|\bretry\b/);
  assert.equal((await retry(w, id, 'unknown')).text, again.text, 'the next retry says the same');
  assert.equal(tries(w), 1);

  // The first copy may be out, so its report still comes, once.
  assert.equal(sentRow(w.store, id).due, END, 'the first time stays');
  await w.run([...countedAt(END + 6 * MINUTE), { at: END + HOUR }]);
  assert.deepEqual(w.reports().map((r) => r.message_id), [`report-${id}`]);
});

for (const [what, change, why, ver] of [
  ['its end passes', (w) => { w.time.now = END; }, EXPIRED, RX_NONE],
  ['its receiver is removed and added again', (w) => removeAndAddAgain(w), REMOVED, RX_NONE_AT_SEND],
]) {
  test(`a copy that a retry queued after an unknown attempt waits, and ${what}: the publisher gives its own reason, and send adds why nothing more goes out`, T, async (t) => {
    const w = await world(t);
    const id = await tried(w, NO_CLEAR_ANSWER, 'unknown', { lifetime: SHORT });
    await copyWaits(w, id);
    change(w);
    const again = await retry(w, id, 'unknown'); // it waits on the row that is there
    assert.equal(again.text, leftOpen(why, id, EARLIER, ver));
    assert.equal(notices(w.store).length, 2);
    assert.equal(notices(w.store).at(-1).result.reason, EARLIER);
    assert.equal(outLines(w, id).at(-1).result, `outcome unknown: ${EARLIER}`);
    assert.equal((await retry(w, id, 'unknown')).text, again.text, 'and so says the next one, from the finished row');
    assert.equal(notices(w.store).length, 2);
    assert.equal(tries(w), 1);
  });
}

test('before the end an unknown outcome still advises the retry, with the text as it was', T, async (t) => {
  const w = await world(t);
  const id = await tried(w, NO_CLEAR_ANSWER, 'unknown', { lifetime: SHORT });
  w.google.fail = REFUSED_BY_GOOGLE;
  w.time.now = END - 1;
  assert.equal((await retry(w, id, 'unknown')).text, `outcome unknown: ${EARLIER}; send again with retry "${id}" to resend it with the same id\n${RX_NONE}`);
});

test('no mailroom runs: "still waiting" advises the retry until the end; from the end on it says that the notice has expired', T, async (t) => {
  const w = await world(t);
  const id = await queued(w, { lifetime: SHORT });
  w.mailroom = false;
  const tools = w.toolsWith({ submitTimeoutMs: 20 });
  w.time.now = END - 1;
  assert.equal((await retry(w, id, 'unknown', tools)).text, `outcome unknown: still waiting for the mailroom; send again with retry "${id}" to resend it with the same id\n${RX_NONE}`);
  for (const at of [END, END + DAY]) {
    w.time.now = at;
    const out = await retry(w, id, 'unknown', tools);
    assert.equal(out.text, leftOpen(EXPIRED, id, 'still waiting for the mailroom'));
    assert.equal(out.messageId, id);
  }
  assert.equal(tries(w), 0);
});

test('the end passes during an attempt that gets no clear answer: the reason stays, and no retry is advised; a millisecond before the end it is', T, async (t) => {
  for (const [at, text] of [
    [END - 1, (id) => `outcome unknown: ${UNCLEAR}; send again with retry "${id}" to resend it with the same id\n${RX_NONE}`],
    [END, (id) => leftOpen(EXPIRED, id, UNCLEAR)],
  ]) {
    const w = await world(t);
    w.google.fail = NO_CLEAR_ANSWER;
    w.google.during = () => { w.time.now = at; };
    const out = await w.send({ lifetime: SHORT }, { status: 'unknown' });
    assert.equal(tries(w), 1, 'set-up: it was tried once');
    assert.equal(out.text, text(out.messageId), `${END - at} ms before the end`);
  }
});

test('expired comes before the other reasons: the receiver is still removed, or was removed and added again', T, async (t) => {
  for (const change of [(w) => remove(w, NOW + MINUTE), (w) => removeAndAddAgain(w)]) {
    const w = await world(t);
    const id = await queued(w, { lifetime: SHORT });
    change(w);
    w.time.now = END;
    assert.equal((await retry(w, id, 'not-sent')).text, notSent(EXPIRED, id, RX_NONE_AT_SEND));
    assert.equal(tries(w), 0);

    const other = await world(t);
    const open = await tried(other, NO_CLEAR_ANSWER, 'unknown', { lifetime: SHORT });
    change(other);
    other.time.now = END;
    assert.equal((await retry(other, open, 'unknown')).text, leftOpen(EXPIRED, open, UNCLEAR, RX_NONE_AT_SEND));
    assert.equal(tries(other), 1);
  }
});

// ------------------------------------------------------------ published, and over since then

test('a retry of a published notice after its end says that it has expired and promises no wake; a millisecond before, it is as at first', T, async (t) => {
  const w = await world(t);
  const first = await w.send({ lifetime: SHORT, fyi: true });
  w.time.now = END - 1;
  assert.equal((await retry(w, first.messageId)).text, published(CODEX, null, first.messageId));
  for (const at of [END, END + DAY]) {
    w.time.now = at;
    assert.equal((await retry(w, first.messageId)).text, published(OVER, null, first.messageId));
  }
  assert.equal(tries(w), 1, 'a retry of a published notice sends nothing');
});

test('the end passes while Google has the notice: published, and expired by the time of the answer', T, async (t) => {
  const w = await world(t);
  w.google.during = () => { w.time.now = END; };
  const out = await w.send({ lifetime: SHORT, fyi: true });
  assert.equal(out.text, published(OVER, null, out.messageId));
});

test('after the end the second line still says what became of the notice', T, async (t) => {
  const w = await world(t);
  const one = await w.send({ lifetime: SHORT });
  const two = await w.send({ lifetime: SHORT });
  await w.receive([readOf(one.messageId)]);
  w.time.now = END;
  // Its time is over and the report has not come yet.
  assert.equal((await retry(w, two.messageId)).text, published(OVER, TOLD_AT_END_PAST('kq/home'), two.messageId));
  await w.run(countedAt(END + 6 * MINUTE));
  assert.equal(w.reports().length, 1, 'set-up: one of the two is reported');
  assert.equal((await retry(w, one.messageId)).text, published(OVER, WAS_READ, one.messageId));
  assert.equal((await retry(w, two.messageId)).text, published(OVER, REPORTED_AT_END, two.messageId));
});

// ------------------------------------------------------------ the chat that is told

// Who holds what, who sends, what the second line says, and with which fallback.
// `chat` = the pair that the line names; no `chat`: the names that nobody holds.
const temporary = { from: 'helper', reply_to: ELSEWHERE };
const WHO_IS_TOLD = [
  { what: 'the chat that sends', holds: [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review'], [MAIN_HOME, 'main']], from: KQ_REVIEW, chat: 'kq/review' },
  { what: 'the chat of reply_to', holds: [[KQ_HOME, 'kq'], [QA_HOME, 'qa'], [QA_REVIEW, 'qa', 'review']], over: { reply_to: `${HERE}/qa/review` }, chat: 'qa/review' },
  { what: 'reply_to names a chat that is gone, its name has a home', holds: [[KQ_HOME, 'kq'], [QA_HOME, 'qa'], [MAIN_HOME, 'main']], over: { reply_to: `${HERE}/qa/review` }, chat: 'qa/home' },
  { what: 'reply_to names a chat that is gone and its name has no home', holds: [[KQ_HOME, 'kq'], [MAIN_HOME, 'main']], over: { reply_to: `${HERE}/qa/review` }, chat: 'main/home' },
  { what: 'reply_to in another app, the name that sends has no home', holds: [[KQ_REVIEW, 'kq', 'review'], [MAIN_HOME, 'main']], from: KQ_REVIEW, over: { reply_to: ELSEWHERE }, chat: 'main/home' },
  { what: 'Nobody holds the name to tell', holds: [[KQ_HOME, 'kq'], [MAIN_HOME, 'main']], from: TEMPORARY, over: temporary, chat: 'main/home' },
  { what: 'a fallback with another name', holds: [[MAIN_HOME, 'main'], [BOSS_HOME, 'boss']], from: TEMPORARY, over: temporary, fallback: 'boss', chat: 'boss/home' },
  { what: 'a fallback given as a function', holds: [[MAIN_HOME, 'main'], [BOSS_HOME, 'boss']], from: TEMPORARY, over: temporary, fallback: () => 'boss', chat: 'boss/home' },
  { what: 'a fallback function that gives no name', holds: [[MAIN_HOME, 'main'], [BOSS_HOME, 'boss']], from: TEMPORARY, over: temporary, fallback: () => '', chat: 'main/home' },
  { what: 'a chat of the fallback that is not its home does not count', holds: [['chat-main-review', 'main', 'review']], from: TEMPORARY, over: temporary, names: 'helper/home or main/home' },
  { what: 'No chat can be told: a chat, its name and the fallback', holds: [[KQ_HOME, 'kq']], over: { reply_to: `${HERE}/qa/review` }, names: 'qa/review or qa/home or main/home' },
  { what: 'none, and reply_to names a home', holds: [[KQ_HOME, 'kq']], over: { reply_to: `${HERE}/qa/home` }, names: 'qa/home or main/home' },
  { what: 'none, and reply_to names no chat', holds: [[KQ_HOME, 'kq']], over: { reply_to: `${HERE}/qa` }, names: 'qa/home or main/home' },
  { what: 'none, for the name that sends', holds: [[KQ_REVIEW, 'kq', 'review']], from: KQ_REVIEW, over: { reply_to: ELSEWHERE }, names: 'kq/home or main/home' },
  { what: 'none, and the fallback is the name itself', holds: [[KQ_HOME, 'kq']], over: { reply_to: `${HERE}/main` }, names: 'main/home' },
  { what: 'none, for a chat of the fallback', holds: [[KQ_HOME, 'kq']], over: { reply_to: `${HERE}/main/review` }, names: 'main/review or main/home' },
  { what: 'none, with a fallback of another name', holds: [[MAIN_HOME, 'main']], from: TEMPORARY, over: temporary, fallback: () => 'boss', names: 'helper/home or boss/home' },
];

// The pairs of the chats that have the report in their inbox.
async function whoGotIt(w, holds, tools) {
  const got = [];
  for (const [chat, bot, name = 'home'] of holds) {
    if ((await tools.inbox({}, { chat })).notices.length > 0) got.push(`${bot}/${name}`);
  }
  return got;
}

for (const { what, holds, from = KQ_HOME, over = {}, fallback, chat, names } of WHO_IS_TOLD) {
  test(`send names the chat that then gets the report: ${what}: ${chat ?? 'none'}`, T, async (t) => {
    const w = await world(t, { holds });
    const tools = fallback === undefined ? w.tools : w.toolsWith({ fallback });
    const out = await w.send(over, { chat: from, tools });
    assert.equal(out.text, published(CODEX, chat ? TOLD(chat) : NO_CHAT(names), out.messageId));
    await w.run(countedAt(NOW + HALF_HOUR + MINUTE));
    assert.equal(w.reports().length, 1, 'set-up: nobody read it, so there is one report');
    assert.deepEqual(await whoGotIt(w, holds, tools), chat ? [chat] : []);
  });
}

test('no chat can be told about a notice that ends before the 30 minutes are over: the line speaks of its end', T, async (t) => {
  const w = await world(t);
  const out = await w.send({ lifetime: SHORT, reply_to: `${HERE}/qa/review` });
  assert.equal(out.text, published(CODEX, NO_CHAT_AT_END('qa/review or qa/home or main/home'), out.messageId));
});

test('the line speaks of the 30 minutes as past from the moment they are over until the report comes', T, async (t) => {
  for (const [over, before, after] of [
    [{}, TOLD('kq/home'), TOLD_PAST('kq/home')],
    [{ reply_to: `${HERE}/qa/home` }, NO_CHAT('qa/home or main/home'), NO_CHAT_PAST('qa/home or main/home')],
  ]) {
    const w = await world(t);
    const { messageId } = await w.send(over);
    w.time.now = NOW + HALF_HOUR - 1;
    assert.equal((await retry(w, messageId)).text, published(CODEX, before, messageId), 'a millisecond before');
    for (const at of [NOW + HALF_HOUR, NOW + 5 * HOUR]) {
      w.time.now = at;
      assert.equal((await retry(w, messageId)).text, published(CODEX, after, messageId));
    }
  }
});

test('the same for a notice that ends before the 30 minutes are over', T, async (t) => {
  for (const [over, before, after] of [
    [{}, TOLD_AT_END('kq/home'), TOLD_AT_END_PAST('kq/home')],
    [{ reply_to: `${HERE}/qa/home` }, NO_CHAT_AT_END('qa/home or main/home'), NO_CHAT_AT_END_PAST('qa/home or main/home')],
  ]) {
    const w = await world(t);
    const { messageId } = await w.send({ lifetime: SHORT, ...over });
    w.time.now = END - 1;
    assert.equal((await retry(w, messageId)).text, published(CODEX, before, messageId), 'a millisecond before');
    w.time.now = END;
    assert.equal((await retry(w, messageId)).text, published(OVER, after, messageId));
  }
});

test('a retry names the chat as it is then: a chat has taken the name since the first answer', T, async (t) => {
  const holds = [[KQ_HOME, 'kq'], [MAIN_HOME, 'main']];
  const w = await world(t, { holds });
  const { messageId, text } = await w.send(temporary, { chat: TEMPORARY });
  assert.equal(text, published(CODEX, TOLD('main/home'), messageId));
  assert.equal(setChat(w.store, { chat: 'chat-helper-home', bot: 'helper', now: NOW }).status, 'set');
  assert.equal((await retry(w, messageId)).text, published(CODEX, TOLD('helper/home'), messageId));
  await w.run(countedAt(NOW + HALF_HOUR + MINUTE));
  assert.deepEqual(await whoGotIt(w, [...holds, ['chat-helper-home', 'helper']], w.tools), ['helper/home']);
});

test('a retry names the chat as it is then: the chats that held the name are gone', T, async (t) => {
  const w = await world(t, { holds: [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review']] });
  const { messageId, text } = await w.send({}, { chat: KQ_REVIEW });
  assert.equal(text, published(CODEX, TOLD('kq/review'), messageId));
  const lose = (chat) => w.store.db.prepare('DELETE FROM chats WHERE chat_id = ?').run(chat);
  lose(KQ_REVIEW);
  assert.equal(lineOf(await retry(w, messageId)), TOLD('kq/home'));
  lose(KQ_HOME);
  assert.equal(lineOf(await retry(w, messageId)), NO_CHAT('kq/review or kq/home or main/home'));
});

test('a retry follows a fallback that was changed since the first answer', T, async (t) => {
  const holds = [[MAIN_HOME, 'main'], [BOSS_HOME, 'boss']];
  const w = await world(t, { holds });
  let name = 'main';
  const tools = w.toolsWith({ fallback: () => name });
  const { messageId, text } = await w.send(temporary, { chat: TEMPORARY, tools });
  assert.equal(text, published(CODEX, TOLD('main/home'), messageId));
  name = 'boss';
  assert.equal(lineOf(await retry(w, messageId, 'published', tools)), TOLD('boss/home'));
  await w.run(countedAt(NOW + HALF_HOUR + MINUTE));
  assert.deepEqual(await whoGotIt(w, holds, tools), ['boss/home']);
});

// From now on, the chat that a query on `chats` finds is gone right after that
// query: another process deletes it. When the query holds the store, the other
// process cannot, and the chat stays.
function chatsGoRightAfterTheirQuery(w) {
  const other = new DatabaseSync(w.file, { timeout: 0 });
  w.s.onCleanup(() => other.close());
  const found = [];
  const chats = other.prepare('SELECT chat_id, bot, name FROM chats').all();
  const after = (row) => {
    const values = Object.values(row ?? {});
    const id = chats.find((c) => values.includes(c.chat_id) || (values.includes(c.bot) && values.includes(c.name)))?.chat_id;
    if (id !== undefined) {
      found.push(id);
      try {
        other.prepare('DELETE FROM chats WHERE chat_id = ?').run(id);
      } catch (error) {
        assert.match(error.message, /locked|busy/);
      }
    }
    return row;
  };
  const { db } = w.store;
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const statement = prepare.call(db, sql);
    if (!/^\s*SELECT\b[^;]*\b(FROM|JOIN)\s+chats\b/i.test(sql)) return statement;
    return {
      get: (...args) => after(statement.get(...args)),
      all: (...args) => statement.all(...args).map(after),
    };
  };
  return found;
}

for (const [what, holds, from, over, told] of [
  ['the named chat', [[KQ_REVIEW, 'kq', 'review']], KQ_REVIEW, {}, 'kq/review'],
  ["the name's home", [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review']], KQ_REVIEW, { reply_to: ELSEWHERE }, 'kq/home'],
  ["the fallback's home", [[BOSS_HOME, 'boss']], TEMPORARY, temporary, 'boss/home'],
]) {
  test(`the chat that the routing picked goes away right after it: send still answers, and names it (${what})`, T, async (t) => {
    const w = await world(t, { holds });
    let found;
    w.google.during = () => { found = chatsGoRightAfterTheirQuery(w); };
    const out = await w.send(over, { chat: from, tools: w.toolsWith({ fallback: 'boss' }) })
      .catch((error) => ({ text: `send threw: ${error.message}` }));
    assert.equal(tries(w), 1, 'set-up: it is published');
    assert.ok(found.length > 0, 'set-up: the routing found its chat');
    assert.equal(out.text, published(CODEX, TOLD(told), out.messageId));
  });
}

// A fallback function reads the setting, which can change between two calls.
test('the fallback is asked for once for each line, so that one line speaks of one fallback', T, async (t) => {
  for (const [holds, line] of [
    [[], NO_CHAT('helper/home or main/home')],
    [[[MAIN_HOME, 'main'], [BOSS_HOME, 'boss']], TOLD('main/home')],
  ]) {
    const w = await world(t, { holds });
    let calls = 0;
    const fallback = () => {
      calls += 1;
      return calls === 1 ? 'main' : 'boss';
    };
    const out = await w.send(temporary, { chat: TEMPORARY, tools: w.toolsWith({ fallback }) });
    assert.equal(lineOf(out), line);
    assert.equal(calls, 1);
  }
});

// ------------------------------------------------------------ a retry of a settled notice

test('Retry of a settled notice: it was read', T, async (t) => {
  const w = await world(t);
  const { messageId } = await w.send();
  await w.receive([readOf(messageId)]);
  assert.equal((await retry(w, messageId)).text, published(CODEX, WAS_READ, messageId));
});

test('Retry of a settled notice: heyfleet reported it, also after the report was read; when the notice is read after all, the answer says that', T, async (t) => {
  const w = await world(t);
  const { messageId } = await w.send();
  await w.run(countedAt(NOW + HALF_HOUR + MINUTE));
  assert.equal(w.reports().length, 1, 'set-up: reported');
  assert.equal((await retry(w, messageId)).text, published(CODEX, REPORTED, messageId));
  assert.equal((await w.inbox()).notices.length, 1, 'set-up: the chat reads the report');
  assert.equal((await retry(w, messageId)).text, published(CODEX, REPORTED, messageId));
  await w.receive([readOf(messageId, { created: w.time.now })]);
  assert.equal((await retry(w, messageId)).text, published(CODEX, WAS_READ, messageId));
});

test('a notice that lives an hour and was reported after 30 minutes: after its end the answer still says 30 minutes', T, async (t) => {
  const w = await world(t);
  const { messageId } = await w.send({ lifetime: 3600 });
  await w.run(countedAt(NOW + HALF_HOUR + MINUTE));
  w.time.now = NOW + HOUR;
  assert.equal((await retry(w, messageId)).text, published(OVER, REPORTED, messageId));
});

// 2026-12-22: the retry published it once more; what was read needs no copy.
test('the read comes after an unknown first attempt: the retry says that it was read and sends nothing', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const id = await tried(w, NO_CLEAR_ANSWER, 'unknown');
  await w.receive([readOf(id)]); // the first read ever of this friend, and for this notice
  assert.equal((await retry(w, id)).text, published(CODEX, WAS_READ, id));
  assert.equal(tries(w), 1);
});

// The `read` is signed by the receiver: the notice did arrive, whatever Google said.
for (const [what, fail, status] of [
  ['an unclear answer', NO_CLEAR_ANSWER, 'unknown'],
  ['a refusal', REFUSED_BY_GOOGLE, 'not-sent'],
  ['a published attempt', null, 'published'],
]) {
  for (const [when, at, first] of [['before its end', END - 1, CODEX], ['after its end', END, OVER]]) {
    test(`Retry of a notice that was read, after ${what}, ${when}: published and read, and nothing is queued, asked or sent`, T, async (t) => {
      const w = await world(t);
      const id = await tried(w, fail, status, { lifetime: SHORT });
      await w.receive([readOf(id)]);
      w.time.now = at;
      const { tools, kicks } = alone(w);
      const out = await retry(w, id, 'published', tools);
      assert.equal(out.text, published(first, WAS_READ, id), 'with no mailroom');
      assert.equal(out.messageId, id);
      assert.deepEqual(kicks, []);
      assert.equal((await retry(w, id)).text, out.text, 'with a mailroom');
      assert.equal(notices(w.store).length, 1, 'no new row');
      assert.equal(tries(w), 1);
    });
  }
}

test('the `read` comes during an attempt that then gets no clear answer: published and read, also when the end passes meanwhile', T, async (t) => {
  for (const [at, first] of [[NOW + MINUTE, CODEX], [END, OVER]]) {
    const w = await world(t);
    w.google.fail = NO_CLEAR_ANSWER;
    w.google.during = async () => {
      const [{ message_id: id }] = sentRows(w.store);
      const [result] = await w.receive([readOf(id)]);
      assert.equal(result.result, 'applied', 'set-up: its read is taken');
      w.time.now = at;
    };
    const out = await w.send({ lifetime: SHORT });
    assert.equal(out.text, published(first, WAS_READ, out.messageId));
    assert.equal((await retry(w, out.messageId)).text, out.text);
    assert.equal(notices(w.store).length, 1);
    assert.equal(tries(w), 1);
  }
});

// ------------------------------------------------------------ a retry that can never work

for (const [what, change, why, ver] of [
  ['its end has passed', (w) => { w.time.now = END; }, EXPIRED, RX_NONE],
  ['its receiver was removed', (w) => { remove(w, NOW + MINUTE); w.time.now = NOW + 2 * MINUTE; }, REMOVED, RX_NONE_AT_SEND],
  ['its receiver was removed and added again', (w) => removeAndAddAgain(w), REMOVED, RX_NONE_AT_SEND],
]) {
  test(`A retry that cannot work while no mailroom runs: ${what}: the answer comes at once from the earlier outcome, and nothing is queued`, T, async (t) => {
    for (const [fail, status, text] of [
      [REFUSED_BY_GOOGLE, 'not-sent', (id) => notSent(why, id, ver)],
      [NO_CLEAR_ANSWER, 'unknown', (id) => leftOpen(why, id, UNCLEAR, ver)],
    ]) {
      const w = await world(t);
      const id = await tried(w, fail, status, { lifetime: SHORT });
      change(w);
      const { tools, kicks } = alone(w);
      for (let n = 0; n < 2; n += 1) {
        const out = await retry(w, id, status, tools);
        assert.equal(out.text, text(id));
        assert.equal(out.messageId, id);
      }
      assert.deepEqual(kicks, [], 'no mailroom is asked, so there is nothing to wait for');
      assert.equal(notices(w.store).length, 1, 'no new row');
      assert.equal(outLines(w, id).length, 1, 'no further attempt in the log');
    }
  });
}

test('a refusal after an unknown attempt left the outcome unknown: the retry after the end gives that reason', T, async (t) => {
  const w = await world(t);
  const id = await tried(w, NO_CLEAR_ANSWER, 'unknown', { lifetime: SHORT });
  w.google.fail = REFUSED_BY_GOOGLE;
  await retry(w, id, 'unknown');
  w.time.now = END;
  const { tools, kicks } = alone(w);
  assert.equal((await retry(w, id, 'unknown', tools)).text, leftOpen(EXPIRED, id));
  assert.deepEqual(kicks, []);
  assert.equal(notices(w.store).length, 2, 'only the retry from before the end queued a row');
});

// ------------------------------------------------------------ the first read of a receiver

test('The first `read` came after the first attempt: a retry that publishes says so, not that the receiver has reported nothing', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const id = await tried(w, NO_CLEAR_ANSWER, 'unknown');
  await firstRead(w);
  const again = await retry(w, id);
  assert.equal(again.text, published(CODEX, READ_LATER, id));
  await w.run([...countedAt(NOW + 2 * HOUR), { at: NOW + 5 * HOUR }]);
  assert.deepEqual(w.reports(), [], 'and it is true: no report comes');
});

test('the first `read` came after a notice was published: its retry says so, too', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const first = await w.send();
  assert.equal(first.text, published(CODEX, NO_READ_YET, first.messageId, RX_KNOWN));
  await firstRead(w);
  assert.equal((await retry(w, first.messageId)).text, published(CODEX, READ_LATER, first.messageId));
});

test('a first `read` of another friend changes nothing for this one', T, async (t) => {
  const w = await world(t, { friends: [B, C], reporting: [] });
  const { messageId } = await w.send();
  await firstRead(w, C);
  assert.equal((await retry(w, messageId)).text, published(CODEX, NO_READ_YET, messageId, RX_KNOWN));
});

test('Google refused the only attempt before the first `read`: the retry after it is the first that is out, and the sender is told', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const id = await tried(w, REFUSED_BY_GOOGLE, 'not-sent');
  await firstRead(w);
  assert.equal((await retry(w, id)).text, published(CODEX, TOLD('kq/home'), id));
});

// ------------------------------------------------------------ a notice for information

test('a notice for information has no second line in any of these cases', T, async (t) => {
  const plain = async (w, id, first = CODEX, ver = RX_NONE) => assert.equal((await retry(w, id)).text, published(first, null, id, ver));

  const gone = await world(t); // its receiver was removed since
  const one = await gone.send({ fyi: true });
  removeAndAddAgain(gone);
  await plain(gone, one.messageId, CODEX, RX_NONE_AT_SEND);

  const later = await world(t, { reporting: [] }); // the first read came after it
  const two = await later.send({ fyi: true });
  await firstRead(later);
  await plain(later, two.messageId);

  const read = await world(t); // a read for it, which nobody asked for
  const three = await read.send({ fyi: true });
  await read.receive([readOf(three.messageId)]);
  await plain(read, three.messageId);

  const nobody = await world(t, { holds: [] }); // no chat can be told
  const four = await nobody.send({ fyi: true, ...temporary }, { chat: TEMPORARY });
  assert.equal(four.text, published(CODEX, null, four.messageId));

  const over = await world(t); // past its end and past the 30 minutes
  const five = await over.send({ fyi: true, lifetime: 3600 });
  await over.run(countedAt(NOW + 2 * HOUR));
  await plain(over, five.messageId, OVER);
});

// ------------------------------------------------------------ a friend that was removed

for (const fyi of [false, true]) {
  test(`Our own waiting notice after a new add: it is not published, and a retry says that the receiver was removed (fyi ${fyi})`, T, async (t) => {
    const w = await world(t);
    const id = await queued(w, { fyi });
    removeAndAddAgain(w);
    await w.drain();
    assert.equal(tries(w), 0, 'it would go out with nobody told about it');
    assert.equal((await retry(w, id, 'not-sent')).text, notSent(REMOVED, id, RX_NONE_AT_SEND));
    assert.equal(tries(w), 0);
    assert.equal(attemptsOf(w, id), 0);
  });
}

test('the retry that meets the notice still in the outbox gives the same answer', T, async (t) => {
  const w = await world(t);
  const id = await queued(w);
  removeAndAddAgain(w);
  assert.equal((await retry(w, id, 'not-sent')).text, notSent(REMOVED, id, RX_NONE_AT_SEND));
  assert.equal(tries(w), 0);
  const [line, ...more] = outLines(w, id);
  assert.equal(more.length, 0, 'one line in the log');
  assert.match(line.result, /^not sent: .*removed/);
});

test('a notice that Google refused before the removal does not go out on a retry after the new add', T, async (t) => {
  const w = await world(t);
  const id = await tried(w, REFUSED_BY_GOOGLE, 'not-sent');
  removeAndAddAgain(w);
  assert.equal((await retry(w, id, 'not-sent')).text, notSent(REMOVED, id, RX_NONE_AT_SEND));
  assert.equal(tries(w), 1);
});

// 2026-12-22: with the reason of the attempt itself, as after the end.
test('the same after an unknown attempt: the outcome stays unknown, with the reason and no advice to retry', T, async (t) => {
  const w = await world(t);
  const id = await tried(w, NO_CLEAR_ANSWER, 'unknown');
  removeAndAddAgain(w);
  const again = await retry(w, id, 'unknown');
  assert.equal(again.text, leftOpen(REMOVED, id, UNCLEAR, RX_NONE_AT_SEND));
  assert.doesNotMatch(again.text, /send again|\bretry\b/);
  assert.equal(tries(w), 1);
});

// 2026-12-22: this compared milliseconds. A clock can be set back, and all of it
// can happen in one millisecond; the order in our own store is what counts.
// (The new hello carries the time of the friend's own computer, which is ahead.)
test('removal, new add and new notice in one millisecond: the older notice does not go out, the new one does, and a second removal ends that kind of notice, too', T, async (t) => {
  const w = await world(t);
  const before = await queued(w);
  remove(w, NOW);
  addAgain(w, NOW + 1);
  const after = await queued(w, { body: 'after the new add' });
  await w.drain();
  assert.deepEqual(notices(w.store).map((r) => [r.payload.messageId, r.result.status]), [[before, 'not-sent'], [after, 'published']]);
  assert.equal(tries(w), 1);
  // Since 2026-12-25 a removal deletes no row of the record: the older one stays, marked.
  assert.deepEqual(sentRows(w.store).filter((r) => r.removed === null).map((r) => r.message_id), [after], 'the new one is listed');
  assert.deepEqual(sentRows(w.store).filter((r) => r.removed !== null).map((r) => r.message_id), [before], 'the older one is marked');

  const third = await queued(w, { body: 'before the second removal' });
  remove(w, NOW + 1);
  addAgain(w, NOW + 2);
  const fourth = await queued(w, { body: 'after the second new add' });
  await w.drain();
  assert.deepEqual(notices(w.store).slice(2).map((r) => [r.payload.messageId, r.result.status]), [[third, 'not-sent'], [fourth, 'published']]);
  assert.equal(tries(w), 2);
});

test('The clock is set back after the removal: a new notice goes out as any other, and is listed and reported', T, async (t) => {
  const w = await world(t);
  remove(w, NOW + 10 * MINUTE);
  addAgain(w, NOW + 11 * MINUTE);
  w.time.now = NOW;
  const out = await w.send();
  assert.equal(out.text, published(CODEX, TOLD('kq/home'), out.messageId, RX_KNOWN));
  assert.equal(tries(w), 1);
  await w.run(countedAt(NOW + HALF_HOUR + MINUTE));
  assert.deepEqual(w.reports().map((r) => r.message_id), [`report-${out.messageId}`]);
});

for (const fyi of [false, true]) {
  test(`The clock is set back before the removal: a notice that waited does not go out (fyi ${fyi})`, T, async (t) => {
    const w = await world(t);
    const id = await queued(w, { fyi });
    removeAndAddAgainWithTheClockSetBack(w);
    await w.drain();
    assert.equal(tries(w), 0);
    assert.equal((await retry(w, id, 'not-sent')).text, notSent(REMOVED, id, RX_NONE_AT_SEND));
    assert.equal(tries(w), 0);
  });
}

for (const [what, fail, status, text] of [
  ['refused', REFUSED_BY_GOOGLE, 'not-sent', (id) => notSent(REMOVED, id, RX_NONE_AT_SEND)],
  ['left open', NO_CLEAR_ANSWER, 'unknown', (id) => leftOpen(REMOVED, id, UNCLEAR, RX_NONE_AT_SEND)],
]) {
  test(`the clock is set back before the removal: a notice that Google had ${what} does not go out on a retry`, T, async (t) => {
    const w = await world(t);
    const id = await tried(w, fail, status);
    removeAndAddAgainWithTheClockSetBack(w);
    assert.equal((await retry(w, id, status)).text, text(id));
    assert.equal(tries(w), 1);
  });
}

test('the clock is set back and the receiver is still removed: the reason is the removal', T, async (t) => {
  const w = await world(t);
  const id = await queued(w);
  remove(w, NOW - 5 * MINUTE);
  w.time.now = NOW - 4 * MINUTE;
  assert.equal((await retry(w, id, 'not-sent')).text, notSent(REMOVED, id, RX_NONE_AT_SEND));
});

test('a copy that a retry queued before the removal does not go out, whatever the clock says', T, async (t) => {
  for (const change of [removeAndAddAgain, removeAndAddAgainWithTheClockSetBack]) {
    const w = await world(t);
    const id = await tried(w, REFUSED_BY_GOOGLE, 'not-sent');
    await copyWaits(w, id);
    change(w);
    await w.drain();
    assert.equal(tries(w), 1);
    assert.equal(notices(w.store).at(-1).result.reason, REMOVED);
  }
});

// A retry in another process can have read the finished row before the removal
// and queue its copy after it.
test('a copy that is queued after the removal and the new add does not go out either', T, async (t) => {
  for (const change of [removeAndAddAgain, removeAndAddAgainWithTheClockSetBack]) {
    const w = await world(t);
    const id = await tried(w, REFUSED_BY_GOOGLE, 'not-sent');
    const [{ payload }] = notices(w.store);
    change(w);
    enqueue(w.store, { kind: 'notice', payload });
    await w.drain();
    assert.equal(tries(w), 1);
    assert.equal(notices(w.store).at(-1).result.reason, REMOVED);
    assert.equal((await retry(w, id, 'not-sent')).text, notSent(REMOVED, id, RX_NONE_AT_SEND));
  }
});

test('a removal changes no row of another kind that is finished, and no row to another friend', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  await queued(w, { to: `${ADDRESS.get(C)}/ops` });
  const row = (who, over = {}) => enqueue(w.store, { kind: 'read', payload: { to: hex(who.id), notice: hex(mid(0x31)) }, now: NOW, ...over });
  const finished = row(B);
  w.store.db.prepare(`UPDATE outbox SET status = 'done', result = '{"status":"published"}' WHERE request_id = ?`).run(finished);
  row(C);
  row(C, { kind: 'accept' });
  row(C, { kind: 'rotate' });
  enqueue(w.store, { kind: 'add', payload: { code: codeOf(B) }, now: NOW });
  const all = () => w.store.db.prepare('SELECT * FROM outbox ORDER BY seq').all().map((r) => ({ ...r }));
  const before = all();
  remove(w, NOW + MINUTE);
  assert.deepEqual(all(), before);
});

test('a removal that fails as a whole ends no notice', T, async (t) => {
  const w = await world(t);
  await queued(w);
  // A removal marks the rows of `sent` since 2026-12-25 (the column removed), and deletes none.
  w.store.db.exec(`CREATE TRIGGER no_removal BEFORE UPDATE OF removed ON sent BEGIN SELECT RAISE(ABORT, 'the test lets no removal through'); END`);
  assert.throws(() => removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE }));
  await w.drain();
  assert.equal(tries(w), 1);
});

test('a notice written after the new add goes out as any other, and is listed and reported', T, async (t) => {
  const w = await world(t);
  removeAndAddAgain(w);
  const out = await w.send();
  assert.equal(out.text, published(CODEX, TOLD('kq/home'), out.messageId, RX_KNOWN));
  assert.deepEqual(sentRows(w.store).map((r) => r.message_id), [out.messageId]);
  await w.run(countedAt(w.time.now + HALF_HOUR + MINUTE));
  assert.deepEqual(w.reports().map((r) => r.message_id), [`report-${out.messageId}`]);
});

test('a notice to another friend that waits in the outbox is untouched by the removal', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  const toB = await queued(w);
  const toC = await queued(w, { to: `${ADDRESS.get(C)}/ops` });
  removeAndAddAgain(w);
  await w.drain();
  assert.deepEqual(notices(w.store).map((r) => [r.payload.messageId, r.result.status]), [[toB, 'not-sent'], [toC, 'published']]);
  assert.deepEqual(w.google.messages.map((m) => m.attributes.to), [idText(C.id)]);
  assert.equal(lineOf(await retry(w, toC)), TOLD('kq/home'));
});

for (const [what, during] of [['ID token', 'whileIdToken'], ['access token', 'whileAccessToken']]) {
  test(`the removal and the new add come while the publisher waits for its ${what}: nothing goes out and no attempt is counted`, T, async (t) => {
    // The publisher holds the row since before the removal, so it has to ask the store.
    for (const change of [removeAndAddAgain, removeAndAddAgainWithTheClockSetBack]) {
      const w = await world(t);
      const room = robotMailroom(w, {
        [during]: () => {
          if (w.time.now === NOW) change(w);
        },
      });
      const out = await w.send({}, { status: 'not-sent', tools: room.tools });
      assert.notEqual(w.time.now, NOW, 'set-up: it was removed and added again');
      assert.equal(out.text, notSent(REMOVED, out.messageId, RX_NONE_AT_SEND), change.name);
      assert.deepEqual(room.sent, []);
      assert.equal(attemptsOf(w, out.messageId), 0);
    }
  });
}

// "not friends yet" would let the sender wait for a friendship that does not
// bring this notice back (publisher.test.js has the cases where it is right).
test('while the receiver is still removed, the answers are the same: the notice does not go out any more', T, async (t) => {
  const w = await world(t);
  const waiting = await queued(w);
  remove(w, NOW + MINUTE);
  w.time.now = NOW + 2 * MINUTE;
  assert.equal((await retry(w, waiting, 'not-sent')).text, notSent(REMOVED, waiting, RX_NONE_AT_SEND));

  const other = await world(t);
  const open = await tried(other, NO_CLEAR_ANSWER, 'unknown');
  remove(other, NOW + MINUTE);
  other.time.now = NOW + 2 * MINUTE;
  assert.equal((await retry(other, open, 'unknown')).text, leftOpen(REMOVED, open, UNCLEAR, RX_NONE_AT_SEND));
  assert.equal(tries(w) + tries(other), 1);
});

for (const [what, change] of [
  ['removed', (w) => { remove(w, NOW + MINUTE); w.time.now = NOW + MINUTE; }],
  ['removed and added again', (w) => removeAndAddAgain(w)],
]) {
  test(`no mailroom runs, and the receiver was ${what}: "still waiting" advises no retry`, T, async (t) => {
    const w = await world(t);
    const id = await queued(w);
    w.mailroom = false;
    change(w);
    const out = await retry(w, id, 'unknown', w.toolsWith({ submitTimeoutMs: 20 }));
    assert.equal(out.text, leftOpen(REMOVED, id, 'still waiting for the mailroom', RX_NONE_AT_SEND));
    assert.equal(tries(w), 0);
  });

  test(`the receiver is ${what} during an attempt that gets no clear answer: the reason stays, and no retry is advised`, T, async (t) => {
    const w = await world(t);
    w.google.fail = NO_CLEAR_ANSWER;
    w.google.during = () => {
      w.google.during = null;
      change(w);
    };
    const out = await w.send({}, { status: 'unknown' });
    assert.equal(tries(w), 1, 'set-up: it was tried once');
    assert.equal(out.text, leftOpen(REMOVED, out.messageId, UNCLEAR, RX_NONE_AT_SEND));
  });
}

test('a notice written after the new add keeps the advice to retry, with no mailroom and after an unclear answer', T, async (t) => {
  const w = await world(t);
  removeAndAddAgain(w);
  const advice = (why, id) => `outcome unknown: ${why}; send again with retry "${id}" to resend it with the same id\n${RX_KNOWN}`;
  w.mailroom = false;
  const waiting = await w.send({}, { status: 'unknown', tools: w.toolsWith({ submitTimeoutMs: 20 }) });
  assert.equal(waiting.text, advice('still waiting for the mailroom', waiting.messageId));
  w.mailroom = true;
  w.google.fail = NO_CLEAR_ANSWER;
  const open = await w.send({}, { status: 'unknown' });
  assert.equal(open.text, advice(UNCLEAR, open.messageId));
});

test('a retry of a notice that was published before the removal and the new add: published as before, and the sender is not told', T, async (t) => {
  const w = await world(t);
  const { messageId } = await w.send();
  removeAndAddAgain(w);
  assert.equal((await retry(w, messageId)).text, published(CODEX, NOT_LISTED, messageId, RX_NONE_AT_SEND));
  assert.equal(tries(w), 1, 'nothing more goes out');
  await w.run([...countedAt(NOW + 2 * HOUR), { at: NOW + 5 * HOUR }]);
  assert.deepEqual(w.reports(), [], 'and it is true: no report comes');
});

test('a notice that is in no list any more, to a receiver that never reported reading: the answer is that of the list', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const { messageId } = await w.send();
  removeAndAddAgain(w);
  assert.equal((await retry(w, messageId)).text, published(CODEX, NOT_LISTED, messageId, RX_KNOWN_AT_SEND));
});

// An older version kept no list, and its rows have no fyi.
test('a retry of a notice that an older version sent, which is in no list: the sender is not told', T, async (t) => {
  const w = await world(t);
  const { messageId } = await w.send();
  w.store.db.prepare('DELETE FROM sent').run();
  w.store.db.prepare(`UPDATE outbox SET payload = json_remove(payload, '$.fyi') WHERE kind = 'notice'`).run();
  assert.equal((await retry(w, messageId)).text, published(CODEX, NOT_LISTED, messageId));
});

// A program of 0.3.0 that still runs after an update removes a friend and leaves
// the list alone (2026-12-22). No report comes for a removed friend.
const removeByOlderProgram = (w) =>
  w.store.db.prepare(`UPDATE friends SET state = 'removed', pinned_keys = NULL, address = NULL, removed_at = ? WHERE id = ?`).run(w.time.now, idText(B.id));

test('a notice that was read or reported before an older program removed its receiver: the answer still says that', T, async (t) => {
  const w = await world(t);
  const read = await w.send();
  const silent = await w.send();
  await w.receive([readOf(read.messageId)]);
  await w.run(countedAt(NOW + HALF_HOUR + MINUTE));
  removeByOlderProgram(w);
  assert.equal(sentRows(w.store).length, 2, 'set-up: both are still in the list');
  assert.equal(lineOf(await retry(w, read.messageId)), WAS_READ);
  assert.equal(lineOf(await retry(w, silent.messageId)), REPORTED);
});

test('the receiver was removed by an older program that leaves the list alone: send promises no report', T, async (t) => {
  const w = await world(t);
  const { messageId } = await w.send();
  removeByOlderProgram(w);
  w.time.now = NOW + 2 * MINUTE;
  assert.equal(sentRow(w.store, messageId).state, 'waiting', 'set-up: still in the list');
  assert.equal((await retry(w, messageId)).text, published(CODEX, NOT_LISTED, messageId, RX_NONE_AT_SEND));
});

// ------------------------------------------------------------ while the publisher waits for the store

// Another process, on its own connection, writes while the publisher waits for
// the write lock with the sealed notice in its hands.
for (const [what, change, why, ver] of [
  ['the end passes', (w) => { w.time.now = END; }, EXPIRED, RX_NONE],
  ['another process removes the friend', (w) => remove(w, NOW + MINUTE), REMOVED, RX_NONE_AT_SEND],
  ['another process removes the friend and adds it again', (w) => { remove(w, NOW + MINUTE); addAgain(w, NOW + 2 * MINUTE); }, REMOVED, RX_NONE_AT_SEND],
]) {
  test(`A removal or the end while the publisher waits for the store: ${what}: nothing is published and no attempt is counted`, T, async (t) => {
    const w = await world(t);
    const elsewhere = { store: otherConnection(w.s, w.file), time: w.time };
    const room = mailroomAtTheLock(w, () => change(elsewhere));
    const out = await w.send({ lifetime: SHORT }, { status: 'not-sent', tools: room.tools });
    assert.equal(room.happened, true, 'set-up: it came at the lock');
    assert.equal(out.text, notSent(why, out.messageId, ver));
    assert.deepEqual(room.sent, []);
    assert.equal(attemptsOf(w, out.messageId), 0);
    assert.equal(sentRow(w.store, out.messageId)?.due ?? null, null);
    assert.equal(outLines(w, out.messageId).length, 1);
  });
}

test('the end is one millisecond away when the publisher has the lock: the notice goes out', T, async (t) => {
  const w = await world(t);
  const room = mailroomAtTheLock(w, () => { w.time.now = END - 1; });
  const out = await w.send({ lifetime: SHORT }, { tools: room.tools });
  assert.equal(room.happened, true, 'set-up');
  assert.equal(room.sent.length, 1);
  assert.equal(attemptsOf(w, out.messageId), 1);
});

test("the friend's new keys are confirmed while the publisher waits for the store: the notice is sealed again, to the new key, and goes out once", T, async (t) => {
  const w = await world(t);
  const other = otherConnection(w.s, w.file);
  const room = mailroomAtTheLock(w, () => {
    putCard(other, B2, { now: NOW - HOUR });
    other.db.prepare('UPDATE friends SET code = ?, pinned_keys = NULL WHERE id = ?').run(codeOf(B2), idText(B.id));
  });
  const out = await w.send({}, { tools: room.tools });
  assert.equal(room.happened, true, 'set-up');
  assert.equal(room.sent.length, 1);
  const [{ attributes, data }] = room.sent;
  assert.doesNotThrow(() => open(B2.xwingSeed, attributes, data), 'the new key opens it');
  assert.throws(() => open(B.xwingSeed, attributes, data), 'the old one does not');
  assert.equal(attemptsOf(w, out.messageId), 1);
});

for (const [what, change, why] of [
  ['the end passes', (w) => { w.time.now = END; }, EXPIRED],
  ['the friend is removed', (w) => remove(w, NOW + MINUTE), REMOVED],
]) {
  for (const [when, mailroom] of [
    ['waits for the store', (w, happens, opts) => mailroomAtTheLock(w, happens, opts)],
    ['waits for its access token', (w, happens, opts) => robotMailroom(w, { ...opts, whileAccessToken: happens })],
  ]) {
    test(`${what} and the topic changes while the publisher ${when}: the refusal counts, and the notice does not wait for the next round`, T, async (t) => {
      const w = await world(t);
      let topic = 'm-one';
      const room = mailroom(w, () => {
        topic = 'm-two';
        change(w);
      }, { topic: () => topic });
      const id = await queued(w, { lifetime: SHORT });
      await room.drain();
      assert.equal(topic, 'm-two', 'set-up: the topic changed');
      const [row] = notices(w.store);
      assert.deepEqual([row.status, row.result?.status, row.result?.reason], ['done', 'not-sent', why]);
      assert.deepEqual(room.sent, []);
      assert.equal(attemptsOf(w, id), 0);
    });
  }
}

// ------------------------------------------------------------ the report

const WAITS = (until) =>
  `The app there may be closed or its chat busy: then the notice waits there until ${until}, and sending it again does not help. ` +
  'Or that side does not take your notices, for example because it removed you or has not confirmed your new keys: then it was dropped, ' +
  'and a new one arrives only once that is settled. Tell your user, or take another way.';
const ENDED =
  'The app there may be closed or its chat busy, or that side does not take your notices, for example because it removed you or has not confirmed your new keys. ' +
  'The notice has expired and is no longer delivered. Tell your user, or take another way.';

// NOW is 2027-01-15 08:01.
for (const [what, lifetime, at, last] of [
  ['before the end', 3600, NOW + HOUR - 1, WAITS('2027-01-15 09:01')],
  ['exactly at the end', 3600, NOW + HOUR, ENDED],
  ['long after the end', SHORT, NOW + 5 * HOUR, ENDED],
]) {
  test(`The receiver refuses the notice: the report gives both reasons and claims neither, ${what}`, T, async (t) => {
    const w = await world(t);
    await w.send({ lifetime });
    await w.run(countedAt(at));
    const { notices: got, text } = await w.inbox();
    assert.equal(got.length, 1, 'set-up: reported');
    assert.equal(text.split('\n').at(-1), last);
  });
}
