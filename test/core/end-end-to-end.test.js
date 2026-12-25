// Two real stores that talk through a fake Google (helpers/google.js), each with
// its own mailroom (core/mailroom.js): a job goes out, the other side reads it
// and ends it as done with a result, the end comes back, and the chat that
// sent the job is woken and reads the outcome and the result. Both records then
// say the same (step 2 of the change hand-over-jobs-with-trust-per-friend).
// Spec: message-delivery "The end of a job travels back" (Done), "Both sides
//   keep a record"; secure-messages "One exact wire format".
//
// Both mailrooms take the message times from one clock that the test moves by
// hand; their loops and leases run on real time, with short intervals.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setChat } from '../../core/chats.js';
import { startMailroom } from '../../core/mailroom.js';
import { claimAnnouncements, listUnread } from '../../core/notices.js';
import { openStore } from '../../core/store.js';
import { createTools } from '../../core/tools.js';
import { A, B, NOW, MINUTE, HOUR, ACCOUNT_A, ACCOUNT_B, ADDRESS, certs } from './helpers/messages.js';
import { befriendOn, idText } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { scratch, waitFor } from './helpers/procs.js';
import { LAST } from './helpers/answers.js';
import { CLOSE_END, queueJob, jobsCard, messageRow, sentRowOf } from './helpers/ends.js';

const FAST = { takeoverMs: 5000, renewMs: 500, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the mailroom gets no access token from the test');
  },
};

function machine(s, google, time, who, account, bot) {
  const store = openStore(path.join(s.dir, `${idText(who.id)}.db`));
  s.onCleanup(() => store.close());
  const inbox = `inbox-${idText(who.id)}`;
  const directory = `dir-${idText(who.id)}`;
  google.addSubscription(inbox);
  google.addSubscription(directory);
  const chat = `chat-${bot}`;
  const m = { store, chat, bot, inbox, room: null, errors: [] };
  m.open = () => {
    m.room = startMailroom({
      store, identity: who, project: 'heyfleet-test', address: ADDRESS.get(who), account, pubsub: google.client(bot), tokens: TOKENS,
      inboxSubscription: inbox, directorySubscription: directory, certs, clock: () => time.now, ...FAST,
      onError: (error) => m.errors.push(error.message),
    });
  };
  m.close = async () => {
    await m.room?.stop();
    m.room = null;
  };
  m.tools = createTools({
    store, identity: who, address: ADDRESS.get(who), account, submitTimeoutMs: 5000, pollMs: 10, clock: () => time.now,
    kick: () => m.room?.kick(),
  });
  m.unread = () => listUnread(store, { chat, now: time.now });
  return m;
}

test('two machines: a job is read and ended as done; the sending chat is woken and reads the outcome and the result; both records agree', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'end-two-');
  const time = { now: NOW };
  const google = fakeGoogle({ emptyWaitMs: 10 });
  const a = machine(s, google, time, A, ACCOUNT_A, 'asker');
  const b = machine(s, google, time, B, ACCOUNT_B, 'helper');
  befriendOn(a.store, A, B);
  befriendOn(b.store, B, A);
  // A's side says that it takes jobs; this card is newer than any card that
  // A's mailroom publishes during the test.
  jobsCard(b.store, A, { now: NOW + HOUR });
  for (const m of [a, b]) setChat(m.store, { chat: m.chat, bot: m.bot, now: NOW });

  try {
    a.open();
    b.open();
    // The asker's chat hands a job to the helper.
    const job = queueJob(a.store, { fromBot: 'asker', toBot: 'helper', body: 'please run the checks on PR #4' });
    a.room.kick();
    await waitFor(() => b.unread().length === 1, { timeoutMs: 10_000, what: 'the job on the other machine' });
    const stored = messageRow(b.store, job.messageId);
    assert.deepEqual([stored.kind, stored.wake, stored.body], ['notice', 2, 'please run the checks on PR #4'], 'a job arrived');

    // The helper reads it, and later ends it.
    time.now = NOW + MINUTE;
    const read = await b.tools.inbox({}, { chat: b.chat });
    assert.equal(read.notices[0]?.messageId, job.messageId);
    await waitFor(() => sentRowOf(a.store, job.messageId).state === 'read', { timeoutMs: 10_000, what: 'the read back' });
    assert.equal(sentRowOf(a.store, job.messageId).read_at, NOW + MINUTE, 'read_at is the signed time of the read');

    // The helper's user has not set jobs from the asker to start at once, so the
    // job waits for that user, and the asker's chat is told so once, by a
    // notice for information (step 5).
    await waitFor(() => a.unread().length === 1, { timeoutMs: 10_000, what: 'the notice that the job waits' });
    const told = await a.tools.inbox({}, { chat: a.chat });
    assert.equal(told.notices[0]?.fyi, true, 'a notice for information');
    assert.ok(told.text.includes(`Your job ${job.messageId} waits for the user's answer there, `), told.text);

    time.now = NOW + 10 * MINUTE;
    const out = await b.tools.send({ ends: job.messageId, outcome: 'done', body: 'all checks green\nPR #4 can merge' }, { chat: b.chat });
    assert.equal(out.status, 'ended', out.text);
    assert.ok(out.text.startsWith(`ended: job ${job.messageId} as done.`), out.text);

    // The asker's chat is woken once, and reads the end.
    await waitFor(() => a.unread().length === 1, { timeoutMs: 10_000, what: 'the end back' });
    assert.deepEqual(claimAnnouncements(a.store, { chat: a.chat, now: time.now }), { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for asker' });
    const answer = await a.tools.inbox({}, { chat: a.chat });
    const [end] = answer.notices;
    assert.equal(end.messageId, `end-${job.messageId}`);
    assert.deepEqual([end.end.job, end.end.outcome], [job.messageId, 'done']);
    const lines = answer.text.split('\n');
    assert.ok(lines[0].startsWith(`[heyfleet notice — end of job ${job.messageId}: done, from ${ADDRESS.get(B)}/helper`), lines[0]);
    const at = lines.indexOf(LAST);
    assert.equal(lines.slice(at + 1, -1).join('\n'), 'all checks green\nPR #4 can merge');
    assert.equal(lines.at(-1), CLOSE_END);

    // Both records: the same outcome, result and start.
    const there = messageRow(b.store, job.messageId);
    const here = sentRowOf(a.store, job.messageId);
    assert.deepEqual(
      [here.ended, here.result, here.start],
      [there.ended, there.result, there.start],
    );
    assert.deepEqual([here.ended, here.result, here.start, here.start_at], ['done', 'all checks green\nPR #4 can merge', 'none', null]);
    assert.equal(here.ended_at, there.ended_at, 'the signed time of the end');
    assert.equal(there.ended_at, NOW + 10 * MINUTE);
    assert.equal(there.read_at, NOW + MINUTE);

    // No loop: nothing more travels because of the end.
    const kinds = () => google.published.filter((p) => p.topic === 'messages').map((p) => p.message.attributes.k);
    // The notice that the job waits is the second notice; it caused no read.
    assert.deepEqual(kinds().sort(), ['end', 'notice', 'notice', 'read']);
    assert.deepEqual(a.unread(), []);
    assert.deepEqual(b.unread(), []);
    assert.deepEqual([a.errors, b.errors], [[], []], 'no mailroom errors');
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});
