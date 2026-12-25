// A whole job between two real stores that talk through a fake Google
// (helpers/google.js), each with its own mailroom: it goes out, is read, is ended,
// and the end comes back (2026-12-24). Then what version 0.5.2, from before the
// kind `end`, does with one.
// Spec: openspec message-delivery "The end of a job travels back"; secure-messages
//   "A version from before the seventh kind".
//
// Both mailrooms take the message times from one clock that the test moves by
// hand; their loops and leases run on real time, with short intervals.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { allow } from '../../core/allow.js';
import { setChat } from '../../core/chats.js';
import { startMailroom } from '../../core/mailroom.js';
import { listUnread } from '../../core/notices.js';
import { openStore } from '../../core/store.js';
import { createTools } from '../../core/tools.js';
import { A, B, NOW, MINUTE, HOUR, ACCOUNT_A, ACCOUNT_B, ADDRESS, certs, hex } from './helpers/messages.js';
import { befriendOn, idText } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { scratch, waitFor } from './helpers/procs.js';
import { KB_HOME, readRequests, sentRow } from './helpers/read-report.js';
import { JOBS, LONG, cardSays, endRows, messageRow, noticeRows, received, recordOf } from './helpers/ends.js';
import { split } from './helpers/answers.js';

const FAST = { takeoverMs: 5000, renewMs: 500, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the mailroom gets no access token from the test');
  },
};

// One identity on its own machine: a store, its tools and its running mailroom.
function machine(s, google, time, who, account, bot) {
  const store = openStore(path.join(s.dir, `${idText(who.id)}.db`));
  s.onCleanup(() => store.close());
  const inboxSubscription = `inbox-${idText(who.id)}`;
  const directorySubscription = `dir-${idText(who.id)}`;
  google.addSubscription(inboxSubscription);
  google.addSubscription(directorySubscription);
  const m = { store, bot, chat: `chat-${bot}`, room: null, errors: [] };
  setChat(store, { chat: m.chat, bot, now: NOW });
  m.open = () => {
    m.room = startMailroom({
      store, identity: who, project: 'heyfleet-test', address: ADDRESS.get(who), account, pubsub: google.client(bot), tokens: TOKENS,
      inboxSubscription, directorySubscription, certs, clock: () => time.now, ...FAST,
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
  m.send = (args) => m.tools.send(args, { chat: m.chat });
  m.unread = () => listUnread(store, { chat: m.chat, now: time.now });
  m.reads = async (what) => {
    await waitFor(() => m.unread().length === 1, { timeoutMs: 10_000, what });
    return (await m.tools.inbox({}, { chat: m.chat })).text;
  };
  return m;
}

async function twoMachines(t, takes) {
  const s = scratch(t, 'job-two-');
  const time = { now: NOW };
  const google = fakeGoogle({ emptyWaitMs: 10 });
  const a = machine(s, google, time, A, ACCOUNT_A, 'asker');
  const b = machine(s, google, time, B, ACCOUNT_B, 'helper');
  befriendOn(a.store, A, B);
  befriendOn(b.store, B, A);
  // Ends go to a friend whose card has the word `jobs`. A card of this version has it (2026-12-25);
  // here the test says what stands on the card of the asker.
  cardSays(b.store, A, takes, { now: NOW + 2 * MINUTE });
  const kinds = () => google.published.map((p) => p.message.attributes.k).filter((k) => k !== 'card');
  return { time, google, a, b, kinds };
}

test('a job goes out, is read and is ended: the asker reads the end, and both records have the same outcome, result and start', { timeout: 60_000 }, async (t) => {
  const { time, google, a, b, kinds } = await twoMachines(t, JOBS);
  // 2026-12-25: allow A in advance so outcome 'done' succeeds without waiting notice / yes.
  const allowedAt = NOW - HOUR;
  allow(b.store, { from: idText(A.id), name: '', now: allowedAt });
  try {
    a.open();
    b.open();
    const job = await a.send({ to: `${ADDRESS.get(B)}/helper`, body: 'please check the numbers' });
    assert.equal(job.status, 'published', job.text);
    time.now += 5 * MINUTE;
    const read = time.now;
    assert.equal(split(await b.reads('the job on the other machine')).text, 'please check the numbers');
    time.now += HOUR;
    const ended = time.now;
    const out = await b.send({ ends: job.messageId, outcome: 'done', body: '做完了: all numbers are right' });
    assert.equal(out.status, 'ended', out.text);
    const text = await a.reads('the end');
    assert.ok(text.startsWith(`[heyfleet notice — end of job ${job.messageId}: done, `), text);
    assert.equal(split(text).text, '做完了: all numbers are right', text);
    await waitFor(() => sentRow(a.store, job.messageId).read_at !== null, { timeoutMs: 10_000, what: 'the read' });

    const record = { state: 'read', read_at: read, start: 'advance', start_at: allowedAt, ended: 'done', ended_at: ended, result: '做完了: all numbers are right', removed: null };
    assert.deepEqual(recordOf(sentRow(a.store, job.messageId)), record);
    assert.deepEqual(recordOf(messageRow(b.store, job.messageId)), record);
    await waitFor(() => endRows(b.store)[0].status === 'done', { timeoutMs: 10_000, what: 'the end to be sent' });
    assert.deepEqual(kinds().sort(), ['end', 'notice', 'read'], 'one of each, and nothing that answers the end');
    assert.deepEqual([readRequests(a.store), endRows(a.store), b.unread()], [[], [], []]);
    assert.ok(google.published.every((p) => !Buffer.from(p.message.data).includes('numbers')), 'Google sees no text');
    assert.deepEqual([a.errors, b.errors], [[], []], 'no mailroom errors');
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

test('the asker has an older version: it gets the same words as a notice for information', { timeout: 60_000 }, async (t) => {
  const { a, b, kinds } = await twoMachines(t, LONG);
  // 2026-12-25: allow A in advance so reading does not queue a separate waiting notice.
  allow(b.store, { from: idText(A.id), name: '', now: NOW - HOUR });
  try {
    a.open();
    b.open();
    const job = await a.send({ to: `${ADDRESS.get(B)}/helper`, body: 'please check the numbers' });
    await b.reads('the job on the other machine');
    const out = await b.send({ ends: job.messageId, outcome: 'failed', body: 'no access' });
    assert.equal(out.status, 'published', out.text);
    const text = await a.reads('the notice');
    assert.ok(text.startsWith(`[heyfleet notice — for information, id ${out.messageId}, `), text);
    assert.equal(split(text).text, 'failed: no access', text);
    assert.deepEqual(kinds().sort(), ['notice', 'notice', 'read']);
    assert.equal(messageRow(b.store, job.messageId).ended, 'failed');
    assert.equal(sentRow(a.store, job.messageId).ended ?? null, null, 'a notice ends nothing in the record of the asker');
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

// ------------------------------------------------------------ version 0.5.2

// The two checks with which 0.5.2 begins on each pulled message, as they stand in
// that version. A message they refuse is acknowledged with one log line.
function refusalOf052({ attributes: a }) {
  if (a.v !== '1') return 'version';
  if (!new Set(['hello', 'accept', 'rotate', 'notice', 'read']).has(a.k)) return 'kind';
  return null;
}

test('A version from before the seventh kind: the end says its kind outside the seal, so 0.5.2 refuses it as an unknown kind', { timeout: 30_000 }, async (t) => {
  const { w, id } = await received(t);
  await w.drain();
  assert.equal(refusalOf052(w.google.messages.at(-1)), null, 'contrast: it takes the read');
  assert.equal((await w.tools.send({ ends: id, outcome: 'done' }, { chat: KB_HOME })).status, 'ended');
  await w.drain();
  await waitFor(() => endRows(w.store)[0].status === 'done', { what: 'the end to be sent' });
  assert.equal(refusalOf052(w.google.messages.at(-1)), 'kind', 'not "version": nothing else about the message changed');
  assert.deepEqual([noticeRows(w.store).length, w.google.messages.at(-1).attributes.to], [0, idText(B.id)]);
  assert.equal(hex(B.id), endRows(w.store)[0].payload.to);
});
