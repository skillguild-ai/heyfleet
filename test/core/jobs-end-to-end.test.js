// Two real stores that talk through a fake Google (helpers/google.js), each with
// its own mailroom: a chat sends a job with `send` and `job: true`, the other
// side reads it and it waits for the user there, the sending chat is told once
// that it waits and reads that as a notice for information, the user there says
// to start in words, the job is ended as done, and the end comes back with how
// the start was allowed (step 5 of the change hand-over-jobs-with-trust-per-friend).
// Spec: message-delivery "A job travels in the message", "A job starts at once
//   only when its sender is set to start at once" (Set to ask, The user says to
//   start in words), "The sender is told once that a job waits" (The sender
//   hears that the job waits, Two chats do not go back and forth), "The end of a
//   job travels back".

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setChat } from '../../core/chats.js';
import { startMailroom } from '../../core/mailroom.js';
import { listUnread } from '../../core/notices.js';
import { openStore } from '../../core/store.js';
import { createTools } from '../../core/tools.js';
import { A, B, NOW, MINUTE, HOUR, ACCOUNT_A, ACCOUNT_B, ADDRESS, certs } from './helpers/messages.js';
import { befriendOn, idText } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { scratch, waitFor } from './helpers/procs.js';
import { FYI, WRAP, LAST, JOB_WAITS_TOLD, JOB_WAITS, closeWaits } from './helpers/answers.js';
import { jobsCard, messageRow, sentRowOf } from './helpers/ends.js';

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
  const m = { store, chat, bot, room: null, errors: [] };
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
  m.inbox = (args = {}) => m.tools.inbox(args, { chat });
  return m;
}

test('two machines: a job sent with job true waits for the user there; the sender is told once and answers nothing; a start in words travels back with the end', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'jobs-two-');
  const time = { now: NOW };
  const google = fakeGoogle({ emptyWaitMs: 10 });
  const a = machine(s, google, time, A, ACCOUNT_A, 'asker');
  const b = machine(s, google, time, B, ACCOUNT_B, 'helper');
  befriendOn(a.store, A, B);
  befriendOn(b.store, B, A);
  // Each side's card of the other says that it takes jobs, newer than any card
  // that a mailroom publishes during the test.
  jobsCard(a.store, B, { now: NOW + HOUR });
  jobsCard(b.store, A, { now: NOW + HOUR });
  for (const m of [a, b]) setChat(m.store, { chat: m.chat, bot: m.bot, now: NOW });
  const kinds = () => google.published.filter((p) => p.topic === 'messages').map((p) => p.message.attributes.k).sort();

  try {
    a.open();
    b.open();
    const sent = await a.tools.send({ to: `${ADDRESS.get(B)}/helper`, body: 'please run the checks on PR #4 and send me the result', job: true }, { chat: a.chat });
    assert.equal(sent.status, 'published', sent.text);
    const id = sent.messageId;
    await waitFor(() => b.unread().length === 1, { timeoutMs: 10_000, what: 'the job on the other machine' });
    assert.equal(messageRow(b.store, id).wake, 2, 'it arrived as a job');

    // The helper reads it: it waits for the user there.
    time.now = NOW + MINUTE;
    const read = await b.inbox();
    const lines = read.text.split('\n');
    assert.ok(lines[0].startsWith(`[heyfleet notice — job ${id}, from ${ADDRESS.get(A)}/asker, `), lines[0]);
    assert.equal(lines[1], JOB_WAITS_TOLD);
    assert.equal(lines.at(-1), closeWaits(id));

    // The asker's chat is told once, by a notice for information.
    await waitFor(() => a.unread().length === 1, { timeoutMs: 10_000, what: 'the notice that the job waits' });
    const told = await a.inbox();
    const toldLines = told.text.split('\n');
    assert.ok(toldLines[0].startsWith(`[heyfleet notice — for information, id `), toldLines[0]);
    assert.ok(toldLines[0].includes(`from ${ADDRESS.get(B)}/helper, `), toldLines[0]);
    assert.deepEqual(toldLines.slice(1, 4), [FYI, WRAP, LAST]);
    assert.equal(toldLines[4], `Your job ${id} waits for the user's answer there, in Codex, in the chat ${ADDRESS.get(B)}/helper/home.`);

    // Reading it again on the other side tells nobody again.
    time.now = NOW + 2 * MINUTE;
    assert.equal((await b.inbox({ id })).text.split('\n')[1], JOB_WAITS);

    // The user there says to start, in words; the job is ended as done.
    time.now = NOW + 3 * MINUTE;
    assert.equal((await b.inbox({ start: id })).status, 'ok');
    time.now = NOW + 10 * MINUTE;
    const out = await b.tools.send({ ends: id, outcome: 'done', body: 'all checks green' }, { chat: b.chat });
    assert.equal(out.status, 'ended', out.text);
    await waitFor(() => a.unread().length === 1, { timeoutMs: 10_000, what: 'the end back' });
    const end = await a.inbox();
    assert.equal(end.notices[0]?.messageId, `end-${id}`);
    const here = sentRowOf(a.store, id);
    assert.deepEqual([here.ended, here.result, here.start, here.start_at], ['done', 'all checks green', 'word', NOW + 3 * MINUTE]);

    // Two chats do not go back and forth: the notice that it waits caused no read and no notice.
    await waitFor(() => kinds().length >= 4, { timeoutMs: 10_000, what: 'everything published' });
    assert.deepEqual(kinds(), ['end', 'notice', 'notice', 'read']);
    assert.deepEqual([a.unread(), b.unread()], [[], []]);
    assert.deepEqual([a.errors, b.errors], [[], []], 'no mailroom errors');
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});
