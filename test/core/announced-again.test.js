// What a chat left unread is announced again, 2026-12-24: `inbox` gives one
// message at a time, and a chat is told of each message once. So a chat that reads
// one and stops would hear nothing more of the others. Five minutes after its
// answer they are taken back, and the app tells of them once more, not a third time.
// Spec: message-delivery "A chat is told by a fixed hint, as the wake table says".
// How each app then tells: test/plugins/announced-again.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as notices from '../../core/notices.js';
import { startMailroom } from '../../core/mailroom.js';
import { openStore } from '../../core/store.js';
import { idText } from '../../core/friends.js';
import { A, NOW, SECOND, MINUTE, HOUR, DAY, ACCOUNT_A, ADDRESS, certs, notice } from './helpers/messages.js';
import { world, HALF_HOUR, KB_HOME, KB_REVIEW } from './helpers/read-report.js';
import { fakeGoogle } from './helpers/google.js';
import { waitFor, sleep } from './helpers/procs.js';

const T = { timeout: 30_000 };
const FIVE = 5 * MINUTE;
const CHANNEL = 'test-channel';

// kb/home and kb/review, with `home` notices for the first and `review` for the second.
async function filled(t, { home = 3, review = 0 } = {}) {
  const w = await world(t, { holds: [[KB_HOME, 'kb'], [KB_REVIEW, 'kb', 'review']] });
  let n = 0;
  w.put = async (count, over = {}) => {
    const made = Array.from({ length: count }, () => {
      n += 1;
      return notice({ n, wake: true, created: w.time.now + n, expires: w.time.now + DAY, ...over });
    });
    assert.deepEqual((await w.receive(made, { now: w.time.now + SECOND })).map((r) => r.result), made.map(() => 'stored'), 'set-up');
    return made.map((m) => m.idHex);
  };
  w.home = await w.put(home);
  w.review = await w.put(review, { toChat: 'review' });
  // What an app does when it tells a chat: it claims the messages and counts the try.
  w.tell = (chat = KB_HOME) => {
    const before = new Set(w.announced(chat));
    const { hint } = notices.claimAnnouncements(w.store, { chat, now: w.time.now });
    for (const id of w.announced(chat)) if (!before.has(id)) notices.recordAttempt(w.store, { messageId: id, chat, channel: CHANNEL });
    return hint;
  };
  w.announced = (chat = KB_HOME) => w.store.db.prepare('SELECT message_id AS id FROM announced WHERE chat_id = ? ORDER BY message_id').all(chat).map((r) => r.id);
  w.tries = (ids, chat = KB_HOME) => ids.map((messageId) => notices.attemptCount(w.store, { messageId, chat, channel: CHANNEL }));
  w.again = (now = w.time.now) => notices.announceAgain(w.store, { now });
  return w;
}

test('five minutes after an answer that left some unread, the chat is told of them again, once', T, async (t) => {
  const w = await filled(t);
  assert.equal(notices.ANNOUNCE_AGAIN_MS, FIVE);
  assert.equal(w.tell(), 'heyfleet: 3 unread for kb');
  assert.equal(w.again(NOW + HOUR), 0, 'told, but it has not called inbox: nothing is taken back');
  await w.inbox();
  assert.equal(w.tell(), null, 'not at once');
  assert.equal(w.again(NOW + FIVE - 1), 0, 'not before the five minutes');
  assert.equal(w.tell(), null);

  w.time.now = NOW + FIVE;
  assert.equal(w.again(), 1, 'one chat');
  assert.deepEqual(w.tries(w.home), [1, 0, 0], 'the tries for the two that wait are taken back, not that of the one it read');
  assert.equal(w.tell(), 'heyfleet: 2 unread for kb');

  for (const after of [FIVE, HOUR, 20 * HOUR]) {
    w.time.now = NOW + FIVE + after;
    assert.equal(w.again(), 0, 'it read nothing since: no third time');
    assert.equal(w.tell(), null);
  }
});

test('each answer begins the five minutes anew', T, async (t) => {
  const w = await filled(t);
  w.tell();
  await w.inbox();
  w.time.now = NOW + 4 * MINUTE;
  await w.inbox();
  assert.equal(w.again(NOW + FIVE), 0);
  assert.equal(w.again(NOW + 9 * MINUTE), 1);
  w.time.now = NOW + 9 * MINUTE;
  assert.equal(w.tell(), 'heyfleet: 1 unread for kb');
});

test('an answer that leaves none ends it: the last message, or an inbox that has nothing', T, async (t) => {
  const w = await filled(t, { home: 2 });
  w.tell();
  await w.inbox();
  await w.inbox();
  assert.equal(w.again(NOW + HOUR), 0, 'all read');

  await w.put(1, { expires: NOW + 10 * MINUTE });
  await w.put(1, { expires: NOW + 10 * MINUTE });
  w.tell();
  await w.inbox(); // leaves one
  w.time.now = NOW + 11 * MINUTE; // and that one has expired
  assert.deepEqual((await w.inbox()).notices, []);
  assert.equal(w.again(NOW + HOUR), 0, 'nothing waits any more');
});

test('a refused answer changes nothing: the five minutes run on', T, async (t) => {
  const w = await filled(t);
  w.tell();
  await w.inbox();
  w.time.now = NOW + 3 * MINUTE;
  for (const args of [{ id: 'ff'.repeat(16) }, { part: 2 }, { id: w.home[0], part: 2 }]) {
    assert.equal((await w.tools.inbox(args, { chat: KB_HOME })).status, 'refused');
  }
  assert.equal(w.again(NOW + FIVE), 1);
  w.time.now = NOW + FIVE;
  assert.equal(w.tell(), 'heyfleet: 2 unread for kb');
});

test('a message read by its id leaves the others noted too', T, async (t) => {
  const w = await filled(t);
  w.tell();
  await w.tools.inbox({ id: w.home[1] }, { chat: KB_HOME });
  assert.equal(w.again(NOW + FIVE), 1);
  assert.deepEqual(w.announced(), [w.home[1]], 'only the one that was read stays announced');
});

test('only this chat, only these messages: other chats, the publisher\'s own counts and later messages stay', T, async (t) => {
  const w = await filled(t, { home: 2, review: 2 });
  w.tell(KB_HOME);
  w.tell(KB_REVIEW);
  for (const messageId of w.home) notices.recordAttempt(w.store, { messageId, channel: 'publish' }); // chat ''
  // The same message was told in another chat before it was routed here.
  w.store.db.prepare('INSERT INTO announced (message_id, chat_id) VALUES (?, ?)').run(w.home[1], 'chat-before');
  await w.inbox();
  w.time.now = NOW + 2 * MINUTE;
  const [late] = await w.put(1);
  assert.equal(w.tell(), 'heyfleet: 2 unread for kb', 'set-up: told of the late one');

  assert.equal(w.again(NOW + FIVE), 1);
  assert.deepEqual(w.announced(), [w.home[0], late].sort(), 'the late one was told once and has its own time');
  assert.deepEqual(w.tries([...w.home, late]), [1, 0, 1]);
  assert.deepEqual(w.announced(KB_REVIEW), [...w.review].sort());
  assert.deepEqual(w.tries(w.review, KB_REVIEW), [1, 1]);
  assert.deepEqual(w.announced('chat-before'), [w.home[1]]);
  assert.deepEqual(w.home.map((messageId) => notices.attemptCount(w.store, { messageId, channel: 'publish' })), [1, 1]);
});

test('each chat has its own note and its own time', T, async (t) => {
  const w = await filled(t, { home: 2, review: 2 });
  w.tell(KB_HOME);
  w.tell(KB_REVIEW);
  await w.inbox(KB_HOME);
  w.time.now = NOW + 2 * MINUTE;
  await w.inbox(KB_REVIEW);
  assert.equal(w.again(NOW + FIVE), 1);
  assert.deepEqual([w.announced(KB_HOME).length, w.announced(KB_REVIEW).length], [1, 2]);
  assert.equal(w.again(NOW + 7 * MINUTE), 1);
  assert.deepEqual(w.announced(KB_REVIEW).length, 1);
});

test('two chats whose time has come together are both counted', T, async (t) => {
  const w = await filled(t, { home: 2, review: 2 });
  w.tell(KB_HOME);
  w.tell(KB_REVIEW);
  await w.inbox(KB_HOME);
  await w.inbox(KB_REVIEW);
  assert.equal(w.again(NOW + HOUR), 2);
});

test('what expired or was read in the meantime brings no second hint', T, async (t) => {
  const w = await filled(t, { home: 0 });
  const [, second] = [...await w.put(1), ...await w.put(1), ...await w.put(1, { expires: NOW + 4 * MINUTE })];
  w.tell();
  await w.inbox();
  notices.markRead(w.store, [second], { now: NOW + MINUTE }); // read another way
  w.time.now = NOW + FIVE;
  w.again();
  assert.equal(w.tell(), null);
});

test('a report that waits is told again like a notice', T, async (t) => {
  const w = await filled(t, { home: 1 });
  await w.send();
  await w.run([{ at: NOW + MINUTE }, { at: NOW + HALF_HOUR + MINUTE }, { at: NOW + HALF_HOUR + 2 * MINUTE }, { at: NOW + HALF_HOUR + 3 * MINUTE }]);
  assert.equal(w.tell(), 'heyfleet: 2 unread for kb');
  const at = w.time.now;
  await w.inbox();
  w.time.now = at + FIVE;
  assert.equal(w.again(), 1);
  assert.equal(w.tell(), 'heyfleet: 1 unread for kb');
});

test('not in Orca: there each message comes as a mail of its own', T, async (t) => {
  const w = await filled(t);
  const tools = w.toolsWith({ address: 'owner/mac-a/orca' });
  w.tell();
  const answer = await tools.inbox({}, { chat: KB_HOME });
  assert.equal(answer.status, 'ok');
  assert.equal(w.again(NOW + DAY), 0);
  assert.deepEqual(w.announced(), [...w.home].sort());
});

// 2026-12-24: the note holds the time of the answer. With a clock set back by
// hours, "five minutes later" would else come only after those hours.
test('a clock set back by more than five minutes does not hold it up; one set back by less changes nothing', T, async (t) => {
  const w = await filled(t);
  w.tell();
  await w.inbox();
  assert.equal(notices.againDue(w.store, NOW - FIVE + 1), false, 'a little back');
  assert.equal(w.again(NOW - FIVE + 1), 0);
  assert.equal(w.announced().length, 3, 'nothing is taken back');
  assert.equal(notices.againDue(w.store, NOW + FIVE), true, 'and the five minutes still end when they did');

  for (const back of [FIVE + 1, HOUR, 400 * DAY]) assert.equal(notices.againDue(w.store, NOW - back), true, `${back} ms back`);
  w.time.now = NOW - 2 * HOUR;
  assert.equal(w.again(), 1);
  assert.equal(w.tell(), 'heyfleet: 2 unread for kb');
  assert.equal(notices.againDue(w.store, w.time.now), false);
  assert.equal(w.again(), 0, 'once');
});

test('a store that never had an answer has nothing to take back', T, async (t) => {
  const w = await filled(t);
  w.tell();
  assert.equal(w.again(NOW + DAY), 0);
  assert.equal(w.announced().length, 3);
});

// ------------------------------------------------------------ the mailroom does it

// A mailroom on its own connection to the store, with fast loops and the test's clock.
async function mailroomOn(t, w) {
  const google = fakeGoogle({ emptyWaitMs: 10 });
  const [inbox, dir] = ['inbox', 'dir'].map((name) => `${name}-${idText(A.id)}`);
  google.addSubscription(inbox);
  google.addSubscription(dir);
  const store = openStore(path.join(w.s.dir, 'store.db'));
  const errors = [];
  const room = startMailroom({
    store, identity: A, project: 'heyfleet-test', address: ADDRESS.get(A), account: ACCOUNT_A,
    pubsub: google.client('room'),
    tokens: {
      async idToken() { throw new Error('no robot in this test'); },
      async accessToken() { throw new Error('no token in this test'); },
    },
    inboxSubscription: inbox, directorySubscription: dir, certs, clock: () => w.time.now, holder: 'room',
    takeoverMs: 600_000, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10,
    onError: (error) => errors.push(error),
  });
  const stop = async () => {
    await room.stop();
    store.close();
  };
  return { room, errors, stop };
}

test('the mailroom takes them back by itself, when the time has come and while it holds the lease', T, async (t) => {
  const w = await filled(t);
  w.tell();
  await w.inbox();
  const { room, errors, stop } = await mailroomOn(t, w);
  try {
    // The test holds the lease: this mailroom stands by.
    w.time.now = NOW + FIVE;
    await sleep(400);
    assert.equal(room.state === 'active', false, 'set-up: it stands by');
    assert.equal(w.announced().length, 3, 'a mailroom that stands by touches nothing');

    w.time.now = NOW + FIVE - 1;
    w.lease.release();
    await waitFor(() => room.state === 'active', { timeoutMs: 5000, what: 'the mailroom to be active' });
    await sleep(400);
    assert.equal(w.announced().length, 3, 'not before the five minutes');

    w.time.now = NOW + FIVE;
    await waitFor(() => w.announced().length === 1, { timeoutMs: 10_000, what: 'the two that wait to be taken back' });
    assert.deepEqual(w.announced(), [w.home[0]]);
    assert.equal(w.tell(), 'heyfleet: 2 unread for kb');
    w.time.now = NOW + 2 * HOUR;
    await sleep(400);
    assert.equal(w.announced().length, 3, 'no third time');
    assert.deepEqual(errors.map((e) => e.message), []);
  } finally {
    await stop();
  }
});
