// Ending a job: `send` with `ends`, `outcome` and an optional `body` as the
// result, on the side that got the job (step 2 of the change
// hand-over-jobs-with-trust-per-friend; no `send` with `job` yet, so the job
// arrives as a notice whose byte wake is 2, built by hand).
// Spec: message-delivery "The end of a job travels back" (Done, Done while the
//   job waits, Refused by the user, The result is too long, The sender stepped
//   back to an older version, and the refusals), "Both sides keep a record"
//   (the columns on the receiving side); secure-messages "Plain, short text
//   only" (the result has the limit of a body).
//
// A's store, tools and publisher run with a fake Google (helpers/read-report.js
// world()); B sends the jobs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { removeFriend } from '../../core/friends.js';
import { messageIdFor } from '../../core/publisher.js';
import { TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { A, B, C, NOW, SECOND, MINUTE, HOUR, DAY, WEEK, ADDRESS, REPLY_TO, HEX32, hex, notice, mid } from './helpers/messages.js';
import { befriendOn, idText } from './helpers/peers.js';
import { KQ_HOME, KQ_REVIEW, world, NO_CLEAR_ANSWER } from './helpers/read-report.js';
import {
  jobFrom, queueJob, jobsCard, opened, messageRow, outboxOf, outboxCount, snapshot,
} from './helpers/ends.js';

const T = { timeout: 30_000 };
const HOLDS = [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review']];
const ENDED = (id, outcome) => `ended: job ${id} as ${outcome}.`;
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const END_KEYS = ['to', 'notice', 'outcome', 'start', 'startAt', 'result'];

// A's world, with B's newest card saying `jobs` unless older, and no mailroom
// running unless asked: the test drains the outbox itself. The card that
// world() stores says what this version says, `jobs` too since step 5, so an
// older B gets a newer card that says `long` only.
async function receiver(t, { older = false, mailroom = false, friends = [B, C] } = {}) {
  const w = await world(t, { friends, holds: HOLDS });
  jobsCard(w.store, B, older ? { takes: 'long' } : {});
  w.mailroom = mailroom;
  w.end = (args, { chat = KQ_HOME } = {}) => w.tools.send(args, { chat });
  return w;
}

async function arrived(w, opts = {}) {
  const job = jobFrom(opts);
  const [result] = await w.receive([job]);
  assert.equal(result.result, 'stored', `set-up: the job is stored (${result.reason})`);
  const row = messageRow(w.store, job.idHex);
  assert.deepEqual([row.kind, row.wake, row.state], ['notice', 2, 'unread'], 'set-up: a job, unread');
  return job.idHex;
}

// ------------------------------------------------------------ the tool

test('send has the properties ends (string) and outcome (done, refused or failed)', () => {
  const { inputSchema } = TOOL_DEFINITIONS.find((tool) => tool.name === 'send');
  assert.equal(inputSchema.properties.ends.type, 'string');
  assert.equal(inputSchema.properties.outcome.type, 'string');
  assert.deepEqual(inputSchema.properties.outcome.enum, ['done', 'refused', 'failed']);
  assert.ok(inputSchema.properties.ends.description?.length > 0);
});

// ------------------------------------------------------------ Done

test('Done: the job is ended at once in the own record, read now, and one end is queued for its sender', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  w.time.now = NOW + MINUTE;
  const out = await w.end({ ends: id, outcome: 'done', body: 'all checks green, PR #4 merged' });
  assert.equal(out.status, 'ended', out.text);
  assert.ok(out.text.startsWith(ENDED(id, 'done')), out.text);
  assert.match(out.text, /7 days/, 'Heyfleet tries for up to 7 days');
  const row = messageRow(w.store, id);
  assert.deepEqual(pick(row, ['state', 'read_at', 'ended', 'ended_at', 'result', 'start']), {
    state: 'read', read_at: NOW + MINUTE, ended: 'done', ended_at: NOW + MINUTE, result: 'all checks green, PR #4 merged', start: 'none',
  });
  const ends = outboxOf(w.store, 'end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0].status, 'pending');
  assert.deepEqual(pick(ends[0].payload, END_KEYS), {
    to: hex(B.id), notice: id, outcome: 'done', start: 'none', startAt: 0, result: 'all checks green, PR #4 merged',
  });
  assert.deepEqual(outboxOf(w.store, 'read').map((r) => r.payload), [{ to: hex(B.id), notice: id }], 'it was unread: one read for its sender');
  assert.deepEqual(outboxOf(w.store, 'notice'), [], 'no notice goes instead');
});

test('the mailroom publishes the end as the seventh kind, to the sender, with a message id from its outbox row, for 7 days', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  w.time.now = NOW + MINUTE;
  await w.end({ ends: id, outcome: 'done', body: '完成 ✅ all green' });
  await w.drain();
  const sent = w.google.messages.filter((m) => m.attributes.k === 'end');
  assert.equal(sent.length, 1);
  const pkgVersion = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  const { attributes, message } = opened(sent[0], B);
  assert.deepEqual(attributes, { v: '1', k: 'end', to: idText(B.id), heyfleet: pkgVersion });
  assert.equal(message.kind, 'end');
  assert.equal(hex(message.from), hex(A.id));
  assert.equal(hex(message.to), hex(B.id));
  assert.equal(hex(message.id), hex(messageIdFor(outboxOf(w.store, 'end')[0].request_id)));
  assert.equal(message.created, NOW + MINUTE, 'signed at the time of the end');
  assert.equal(message.expires - message.created, WEEK);
  assert.deepEqual(
    { ...message.payload, notice: hex(message.payload.notice) },
    { notice: id, outcome: 'done', start: 'none', startAt: 0, result: '完成 ✅ all green' },
  );
  assert.equal(outboxOf(w.store, 'end')[0].status, 'done');
});

test('a try whose outcome is open is repeated with the same message id', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  await w.end({ ends: id, outcome: 'failed', body: 'the build broke' });
  let open = 1;
  w.google.fail = (k) => (k === 'end' && open-- > 0 ? NO_CLEAR_ANSWER() : null);
  await w.drain();
  assert.equal(outboxOf(w.store, 'end')[0].status, 'pending', 'it waits for another try');
  w.time.now = NOW + HOUR;
  await w.drain();
  const ids = w.google.messages.filter((m) => m.attributes.k === 'end').map((m) => hex(opened(m, B).message.id));
  assert.equal(ids.length, 2);
  assert.deepEqual(ids, Array(2).fill(hex(messageIdFor(outboxOf(w.store, 'end')[0].request_id))));
  assert.equal(outboxOf(w.store, 'end')[0].status, 'done');
});

test('an end that could not go out in 7 days is not published any more', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  await w.end({ ends: id, outcome: 'done' });
  w.google.fail = (k) => (k === 'end' ? NO_CLEAR_ANSWER() : null);
  await w.drain();
  const tries = () => w.google.messages.filter((m) => m.attributes.k === 'end').length;
  const before = tries();
  w.google.fail = null;
  w.time.now = NOW + WEEK + SECOND;
  await w.drain();
  assert.equal(tries(), before, 'no try after 7 days');
  assert.notEqual(outboxOf(w.store, 'end')[0].status, 'pending');
  assert.equal(messageRow(w.store, id).ended, 'done', 'the own record keeps the end');
});

test('Done while the job waits: a job that nobody started can be ended as done; the record says that no start is recorded', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  const read = await w.inbox();
  assert.equal(read.notices[0]?.messageId, id, 'set-up: the chat read the job');
  w.time.now = NOW + 10 * MINUTE;
  const out = await w.end({ ends: id, outcome: 'done', body: 'done anyway' });
  assert.equal(out.status, 'ended', out.text);
  const row = messageRow(w.store, id);
  assert.deepEqual(pick(row, ['read_at', 'ended', 'ended_at', 'start']), { read_at: NOW, ended: 'done', ended_at: NOW + 10 * MINUTE, start: 'none' });
  assert.equal(outboxOf(w.store, 'read').length, 1, 'read once, by inbox: the end queues no second read');
  assert.deepEqual(pick(outboxOf(w.store, 'end')[0].payload, ['start', 'startAt']), { start: 'none', startAt: 0 });
});

test('Refused by the user: ended as refused, with no start recorded, and no body gives an empty result', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  const out = await w.end({ ends: id, outcome: 'refused' });
  assert.equal(out.status, 'ended', out.text);
  assert.ok(out.text.startsWith(ENDED(id, 'refused')), out.text);
  assert.deepEqual(pick(messageRow(w.store, id), ['ended', 'result', 'start']), { ended: 'refused', result: '', start: 'none' });
  assert.deepEqual(pick(outboxOf(w.store, 'end')[0].payload, ['outcome', 'start', 'startAt', 'result']), {
    outcome: 'refused', start: 'none', startAt: 0, result: '',
  });
});

test('Failed: ended as failed with the reason', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  const out = await w.end({ ends: id, outcome: 'failed', body: 'the tests need a key that this side has not' });
  assert.equal(out.status, 'ended', out.text);
  assert.deepEqual(pick(messageRow(w.store, id), ['ended', 'result']), { ended: 'failed', result: 'the tests need a key that this side has not' });
});

test('the result is cleaned as a body: a tab becomes a space, hidden characters go', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  await w.end({ ends: id, outcome: 'done', body: 'two\twords\u200B and a tag\u{E0041}' });
  assert.equal(messageRow(w.store, id).result, 'two words and a tag');
  assert.equal(outboxOf(w.store, 'end')[0].payload.result, 'two words and a tag');
});

test('wake is ignored beside ends, as everywhere', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  const out = await w.end({ ends: id, outcome: 'done', wake: true });
  assert.equal(out.status, 'ended', out.text);
});

test('the chat of a named chat ends its job; the job can be ended after its lifetime too, once read', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w, { toChat: 'review' });
  assert.equal((await w.tools.inbox({}, { chat: KQ_REVIEW })).notices[0]?.messageId, id, 'set-up: read in kq/review');
  w.time.now = NOW + 2 * DAY;
  const out = await w.end({ ends: id, outcome: 'done' }, { chat: KQ_REVIEW });
  assert.equal(out.status, 'ended', out.text);
});

test('the job\'s reply-to in another app: the answer says to send the result there too, for information', T, async (t) => {
  const w = await receiver(t);
  const there = `${ADDRESS.get(C)}/ops/home`;
  const id = await arrived(w, { replyTo: there });
  const out = await w.end({ ends: id, outcome: 'done', body: 'ok' });
  assert.equal(out.status, 'ended', out.text);
  assert.ok(out.text.includes(there), out.text);
  assert.match(out.text, /information/i);
  assert.equal(outboxOf(w.store, 'end').length, 1, 'the end goes to the sender all the same');
  assert.deepEqual(outboxOf(w.store, 'notice'), [], 'Heyfleet sends nothing there itself');
});

test('the job\'s reply-to in the sender\'s own app: no such line', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  const out = await w.end({ ends: id, outcome: 'done', body: 'ok' });
  assert.ok(!out.text.includes(REPLY_TO), out.text);
});

// ------------------------------------------------------------ the result's limit

test('The result is too long: 7,501 bytes are refused with the byte count and what to do, 2,500 Chinese characters are taken', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  const before = snapshot(w.store);
  const long = await w.end({ ends: id, outcome: 'done', body: 'a'.repeat(7501) });
  assert.equal(long.status, 'refused', long.text);
  assert.ok(long.text.startsWith('not ended: '), long.text);
  assert.ok(
    long.text.includes('too long: 7,501 bytes, and a text has at most 7,500 (about 7,500 English letters or 2,500 Chinese characters). Put it where both sides can open it and send the link.'),
    long.text,
  );
  assert.deepEqual(snapshot(w.store), before, 'nothing recorded, nothing queued');
  const chinese = await w.end({ ends: id, outcome: 'done', body: '字'.repeat(2501) });
  assert.equal(chinese.status, 'refused');
  assert.ok(chinese.text.includes('7,503 bytes'), chinese.text);
  const ok = await w.end({ ends: id, outcome: 'done', body: '字'.repeat(2500) });
  assert.equal(ok.status, 'ended', ok.text);
  assert.equal(messageRow(w.store, id).result, '字'.repeat(2500));
  assert.equal(outboxOf(w.store, 'end')[0].payload.result, '字'.repeat(2500));
});

test('the limit counts after cleaning: 7,500 bytes and hidden characters are taken', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  const out = await w.end({ ends: id, outcome: 'done', body: 'a'.repeat(7500) + '\u200B\u200B' });
  assert.equal(out.status, 'ended', out.text);
  assert.equal(messageRow(w.store, id).result.length, 7500);
});

// ------------------------------------------------------------ refusals

async function refusedWith(w, args, phrase, { chat = KQ_HOME } = {}) {
  const before = snapshot(w.store);
  const out = await w.tools.send(args, { chat });
  assert.equal(out.status, 'refused', `${JSON.stringify(args).slice(0, 120)}: ${out.text}`);
  assert.ok(out.text.startsWith('not ended: '), out.text);
  assert.ok(out.text.includes(phrase), `${out.text} should say "${phrase}"`);
  assert.deepEqual(snapshot(w.store), before, `${JSON.stringify(args).slice(0, 120)}: nothing written, nothing queued`);
  return out;
}
const NO_JOB_HERE = 'this chat has no job with that id';

test('an id that this chat cannot end is refused with one text, and a right call counts after it', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  const review = await arrived(w, { toChat: 'review' });
  const own = queueJob(w.store); // a job that this side sent
  for (const ends of [hex(Buffer.alloc(16, 0x7d)), 'not-an-id', id.toUpperCase().slice(0, 31), `end-${id}`, own.messageId, review]) {
    await refusedWith(w, { ends, outcome: 'done' }, NO_JOB_HERE);
  }
  await refusedWith(w, { ends: id, outcome: 'done' }, NO_JOB_HERE, { chat: 'chat-with-no-name' });
  await refusedWith(w, { ends: id, outcome: 'done' }, NO_JOB_HERE, { chat: KQ_REVIEW });
  const out = await w.end({ ends: id, outcome: 'done' });
  assert.equal(out.status, 'ended', out.text);
  assert.equal((await w.end({ ends: review, outcome: 'done' }, { chat: KQ_REVIEW })).status, 'ended');
});

test('a message that is no job is refused: a notice that expects something and one for information', T, async (t) => {
  const w = await receiver(t);
  for (const [n, wake] of [[0x21, true], [0x22, false]]) {
    const [result] = await w.receive([notice({ n, toBot: 'kq', wake, created: NOW - SECOND, expires: NOW + DAY })]);
    assert.equal(result.result, 'stored', 'set-up');
    await refusedWith(w, { ends: hex(mid(n)), outcome: 'done' }, 'that message is no job');
  }
  const [read] = (await w.inbox()).notices;
  assert.ok(read, 'set-up: one is read');
  await refusedWith(w, { ends: read.messageId, outcome: 'done' }, 'that message is no job');
});

test('a second end is refused, whatever its outcome', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  assert.equal((await w.end({ ends: id, outcome: 'done', body: 'first' })).status, 'ended');
  for (const outcome of ['done', 'failed', 'refused']) {
    await refusedWith(w, { ends: id, outcome, body: 'second' }, 'this job already ended as done');
  }
  assert.equal(messageRow(w.store, id).result, 'first');
});

test('no outcome, or an unknown one, is refused', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  for (const outcome of [undefined, null, '', 'cancelled', 'DONE', 'Done', 1, true]) {
    await refusedWith(w, { ends: id, outcome, body: 'ok' }, 'outcome must be done, refused or failed');
  }
  assert.equal((await w.end({ ends: id, outcome: 'done' })).status, 'ended');
});

test('ends together with a parameter of a new message is refused', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  for (const extra of [
    { to: `${ADDRESS.get(B)}/kq-b` },
    { from: 'kq' },
    { fyi: true },
    { lifetime: 60 },
    { reply_to: REPLY_TO },
    { retry: hex(Buffer.alloc(16, 0x7e)) },
    { job: true },
  ]) {
    await refusedWith(w, { ends: id, outcome: 'done', ...extra }, 'ends takes only outcome and body');
  }
  assert.equal((await w.end({ ends: id, outcome: 'done' })).status, 'ended');
});

// ------------------------------------------------------------ The sender stepped back to an older version

test('The sender stepped back to an older version: one notice for information that begins with the outcome goes to the job\'s reply-to, no end', T, async (t) => {
  const w = await receiver(t, { older: true, mailroom: true });
  const id = await arrived(w);
  const out = await w.end({ ends: id, outcome: 'done', body: 'all green' });
  assert.equal(out.status, 'published', out.text);
  assert.match(out.messageId, HEX32);
  assert.ok(out.text.includes(ENDED(id, 'done')), out.text);
  assert.match(out.text, /no end of a job/);
  assert.deepEqual(outboxOf(w.store, 'end'), [], 'no end');
  const notices = outboxOf(w.store, 'notice');
  assert.equal(notices.length, 1);
  assert.deepEqual(pick(notices[0].payload, ['messageId', 'to', 'toBot', 'toChat', 'fyi', 'body']), {
    messageId: out.messageId, to: hex(B.id), toBot: 'kq-b', toChat: 'home', fyi: true, body: 'done: all green',
  });
  assert.equal(notices[0].payload.job, undefined, 'no job');
  const published = w.google.messages.filter((m) => m.attributes.k === 'notice');
  assert.equal(published.length, 1);
  const { message } = opened(published[0], B);
  assert.deepEqual(pick(message.payload, ['toBot', 'toChat', 'wake', 'body']), { toBot: 'kq-b', toChat: 'home', wake: false, body: 'done: all green' });
  assert.deepEqual(pick(messageRow(w.store, id), ['state', 'ended', 'result', 'start']), { state: 'read', ended: 'done', result: 'all green', start: 'none' });
});

test('the same with no result: the notice says only the outcome', T, async (t) => {
  const w = await receiver(t, { older: true, mailroom: true });
  const id = await arrived(w);
  const out = await w.end({ ends: id, outcome: 'refused' });
  assert.equal(out.status, 'published', out.text);
  assert.equal(outboxOf(w.store, 'notice')[0].payload.body, 'refused');
});

test('a retry of that notice sends the same notice again and changes nothing in the record', T, async (t) => {
  const w = await receiver(t, { older: true, mailroom: true });
  const id = await arrived(w);
  let open = 1;
  w.google.fail = (k) => (k === 'notice' && open-- > 0 ? NO_CLEAR_ANSWER() : null);
  const out = await w.end({ ends: id, outcome: 'failed', body: 'no key here' });
  assert.equal(out.status, 'unknown', out.text);
  const record = messageRow(w.store, id);
  const again = await w.tools.send({ retry: out.messageId }, { chat: KQ_HOME });
  assert.equal(again.status, 'published', again.text);
  assert.equal(again.messageId, out.messageId);
  assert.deepEqual(messageRow(w.store, id), record, 'the record as it was');
  assert.deepEqual(outboxOf(w.store, 'end'), []);
  const bodies = w.google.messages.filter((m) => m.attributes.k === 'notice').map((m) => opened(m, B).message);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies.map((m) => [hex(m.id), m.payload.body]), Array(2).fill([out.messageId, 'failed: no key here']));
});

test('a friend whose card says jobs but not long gets an end; one whose card says long only gets the notice', T, async (t) => {
  const w = await receiver(t, { older: true });
  jobsCard(w.store, B, { now: NOW - HOUR, takes: 'jobs' });
  const id = await arrived(w);
  const out = await w.end({ ends: id, outcome: 'done' });
  assert.equal(out.status, 'ended', out.text);
  assert.equal(outboxOf(w.store, 'end').length, 1);
});

test('an unknown word beside jobs counts for nothing', T, async (t) => {
  const w = await receiver(t, { older: true });
  jobsCard(w.store, B, { now: NOW - HOUR, takes: 'long,jobs,later' });
  const id = await arrived(w);
  assert.equal((await w.end({ ends: id, outcome: 'done' })).status, 'ended');
});

test('a newer card of the sender without jobs counts: the friend stepped back', T, async (t) => {
  const w = await receiver(t, { mailroom: true });
  jobsCard(w.store, B, { now: NOW - HOUR, takes: 'long' });
  const id = await arrived(w);
  const out = await w.end({ ends: id, outcome: 'done' });
  assert.equal(out.status, 'published', out.text);
  assert.deepEqual(outboxOf(w.store, 'end'), []);
});

// ------------------------------------------------------------ the sender is no friend any more

test('the job\'s sender is no longer a friend: only the own record has the end, nothing is queued', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  assert.equal((await w.inbox()).notices[0]?.messageId, id, 'set-up: read before the removal');
  removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
  w.time.now = NOW + 2 * MINUTE;
  const count = outboxCount(w.store);
  const out = await w.end({ ends: id, outcome: 'done', body: 'did it anyway' });
  assert.equal(out.status, 'ended', out.text);
  assert.ok(out.text.startsWith(ENDED(id, 'done')), out.text);
  assert.match(out.text, /record here/i);
  assert.equal(outboxCount(w.store), count, 'nothing queued');
  assert.deepEqual(pick(messageRow(w.store, id), ['ended', 'ended_at', 'result']), { ended: 'done', ended_at: NOW + 2 * MINUTE, result: 'did it anyway' });
});

// ------------------------------------------------------------ only a job that was given to the chat

// An end is for a job after it was given to the chat (2026-12-25, review of the
// first build). A job that expired unread, or that was unread when its sender
// was removed, was never given to any chat: it is refused as an unknown id.

test('a job that expired unread is refused as an unknown id, with nothing recorded and nothing queued', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w); // created NOW - 1 s, expires a day later
  w.time.now = NOW + DAY;
  await refusedWith(w, { ends: id, outcome: 'done', body: 'too late' }, NO_JOB_HERE);
  for (const outcome of ['refused', 'failed']) {
    await refusedWith(w, { ends: id, outcome }, NO_JOB_HERE);
  }
  assert.deepEqual(pick(messageRow(w.store, id), ['state', 'read_at', 'ended', 'ended_at', 'result', 'start']), {
    state: 'unread', read_at: null, ended: null, ended_at: null, result: null, start: null,
  });
  assert.deepEqual([outboxOf(w.store, 'read'), outboxOf(w.store, 'end'), outboxOf(w.store, 'notice')], [[], [], []]);
});

test('a job that was unread when its sender was removed is refused as an unknown id, also after the friend is added again', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
  w.time.now = NOW + 2 * MINUTE;
  const record = pick(messageRow(w.store, id), ['state', 'read_at', 'ended', 'ended_at', 'result', 'start']);
  assert.equal(record.read_at, null, 'set-up: never read');
  await refusedWith(w, { ends: id, outcome: 'done', body: 'did it anyway' }, NO_JOB_HERE);
  befriendOn(w.store, A, B, { now: NOW + 3 * MINUTE, card: false });
  jobsCard(w.store, B, { now: NOW + 3 * MINUTE });
  w.time.now = NOW + 4 * MINUTE;
  await refusedWith(w, { ends: id, outcome: 'failed' }, NO_JOB_HERE);
  assert.deepEqual(pick(messageRow(w.store, id), Object.keys(record)), record, 'the record as the removal left it');
  assert.deepEqual([outboxOf(w.store, 'end'), outboxOf(w.store, 'notice')], [[], []]);
});

test('a job that was read and then passed its lifetime is still ended, and its end goes to the sender', T, async (t) => {
  const w = await receiver(t);
  const id = await arrived(w);
  assert.equal((await w.inbox()).notices[0]?.messageId, id, 'set-up: read in kq/home');
  w.time.now = NOW + 3 * DAY;
  const out = await w.end({ ends: id, outcome: 'failed', body: 'could not finish in time' });
  assert.equal(out.status, 'ended', out.text);
  assert.ok(out.text.startsWith(ENDED(id, 'failed')), out.text);
  assert.deepEqual(pick(messageRow(w.store, id), ['read_at', 'ended', 'ended_at', 'result']), {
    read_at: NOW, ended: 'failed', ended_at: NOW + 3 * DAY, result: 'could not finish in time',
  });
  assert.equal(outboxOf(w.store, 'end').length, 1);
});
