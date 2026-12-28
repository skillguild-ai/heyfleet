// What the review of step 5 of the change hand-over-jobs-with-trust-per-friend
// found (2026-12-25), each from the requirement and the public interface:
// - `log` on a notice that a job waits which was dropped before it went out:
//   it was never sent, so log says "not sent", unless an earlier try may have
//   reached Google;
// - `log` on a job that an older version marked read with no record: it counts
//   as no job, so log shows a message that expects something;
// - `send` with job true to a friend whose card does not say jobs: a retry that
//   publishes, or that is answered from the earlier result, says the same line
//   as the first send;
// - the publisher drops a notice that a job waits when the job gets a start
//   while the publish is under way (here, during the token lookup).
// Spec: message-delivery "Both sides keep a record", "The sender is told once
// that a job waits", "A job starts at once only when its sender is set to start
// at once" (a message that an older version marked read counts as no job), "A
// job travels in the message" (the answer of send adds the line).

process.env.TZ = 'UTC'; // log prints local times

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublisher } from '../../core/publisher.js';
import { runOutbox } from '../../core/outbox.js';
import { localTime } from '../../core/sent.js';
import { A, B, NOW, MINUTE, HOUR, ADDRESS, ACCOUNT_A } from './helpers/messages.js';
import { world, KQ_HOME, NO_CLEAR_ANSWER, REFUSED_BY_GOOGLE } from './helpers/read-report.js';
import { jobFrom, jobsCard, outboxOf } from './helpers/ends.js';

const T = { timeout: 30_000 };
const TO_B = `${ADDRESS.get(B)}/kq-b`;
const NO_LONGER_JOBS = 'As far as Heyfleet knows, the version there takes no jobs, shows no choice and reports no end, so it got this as a plain message.';

// ------------------------------------------------------------ log, read as a user reads it

async function okLog(tools, args = {}) {
  const out = await tools.log(args, {});
  assert.equal(out.status, 'ok', out.text);
  return out;
}
const lines = (out) => out.text.split('\n');
function lineOf(out, id) {
  const found = lines(out).filter((l) => l.split('  ')[2] === id);
  assert.equal(found.length, 1, `one line names ${id}:\n${out.text}`);
  return found[0];
}
const statusOf = (out, id) => lineOf(out, id).split('  |  ')[1];
function field(out, name) {
  const found = lines(out).filter((l) => l.startsWith(`${name}: `));
  assert.equal(found.length, 1, `one line ${name}:\n${out.text}`);
  return found[0].slice(name.length + 2);
}
const hasField = (out, name) => lines(out).some((l) => l.startsWith(`${name}: `));

// A's world with no mailroom: the test drains the outbox. B is set to ask, as
// every friend starts.
async function receiver(t) {
  const w = await world(t);
  w.mailroom = false;
  w.tools = w.toolsWith({ kick: () => {} });
  w.read = (args = {}) => w.tools.inbox(args, { chat: KQ_HOME });
  w.arrive = async (opts = {}) => {
    const job = jobFrom(opts);
    const [result] = await w.receive([job]);
    assert.equal(result.result, 'stored', `set-up: the job is stored (${result.reason})`);
    return job.idHex;
  };
  w.waits = (id) => outboxOf(w.store, 'notice').filter((r) => r.payload.waitsFor === id);
  return w;
}

// A job of B, read here: it waits for the user, and the notice that it waits is queued.
async function waitingJob(w) {
  const id = await w.arrive();
  w.time.now = NOW + MINUTE;
  await w.read();
  const [row] = w.waits(id);
  assert.ok(row, 'set-up: one notice that the job waits');
  return { id, waitsId: row.payload.messageId };
}

// ------------------------------------------------------------ 1. a dropped notice that a job waits

test('log: a notice that a job waits, dropped because the user started the job before it went out, shows as not sent, in the list and with its id', T, async (t) => {
  const w = await receiver(t);
  const { id, waitsId } = await waitingJob(w);
  w.time.now = NOW + 2 * MINUTE;
  assert.equal((await w.read({ start: id })).status, 'ok', 'set-up: started by the word');
  await w.drain();
  assert.deepEqual([w.waits(id)[0].status, w.waits(id)[0].result], ['done', { status: 'cancelled' }], 'set-up: dropped');
  assert.deepEqual(w.google.messages.filter((m) => m.attributes.k === 'notice'), [], 'set-up: no notice went to Google');

  assert.equal(statusOf(await okLog(w.tools), waitsId), 'for information; not sent; receiver: no valid version received (at send)');
  const detail = await okLog(w.tools, { id: waitsId });
  assert.equal(field(detail, 'kind'), 'for information');
  assert.equal(field(detail, 'read'), 'not sent');
});

test('log: a notice that a job waits, dropped because the job ended before it went out, shows as not sent', T, async (t) => {
  const w = await receiver(t);
  jobsCard(w.store, B);
  const { id, waitsId } = await waitingJob(w);
  w.time.now = NOW + 2 * MINUTE;
  assert.equal((await w.tools.send({ ends: id, outcome: 'refused' }, { chat: KQ_HOME })).status, 'ended', 'set-up: ended');
  await w.drain();
  assert.deepEqual(w.waits(id)[0].result, { status: 'cancelled' }, 'set-up: dropped');
  assert.equal(statusOf(await okLog(w.tools), waitsId), 'for information; not sent; receiver: no valid version received (at send)');
});

test('log: a notice that a job waits, refused by Google at its first try and dropped before the next, shows as not sent', T, async (t) => {
  const w = await receiver(t);
  const { id, waitsId } = await waitingJob(w);
  w.google.fail = (k) => (k === 'notice' ? REFUSED_BY_GOOGLE() : null);
  await w.drain();
  assert.equal(w.waits(id)[0].status, 'pending', 'set-up: kept for another try');
  w.google.fail = null;
  w.time.now = NOW + 2 * MINUTE;
  assert.equal((await w.read({ start: id })).status, 'ok', 'set-up: started by the word');
  w.time.now = NOW + 10 * MINUTE;
  await w.drain();
  assert.deepEqual(w.waits(id)[0].result, { status: 'cancelled' }, 'set-up: dropped');
  assert.equal(statusOf(await okLog(w.tools), waitsId), 'for information; not sent; receiver: no valid version received (at send)');
});

test('log: a notice that a job waits whose first try may have reached Google, dropped before the next, still shows outcome unknown', T, async (t) => {
  const w = await receiver(t);
  const { id, waitsId } = await waitingJob(w);
  w.google.fail = (k) => (k === 'notice' ? NO_CLEAR_ANSWER() : null);
  await w.drain();
  assert.equal(w.waits(id)[0].status, 'pending', 'set-up: kept for another try');
  w.google.fail = null;
  w.time.now = NOW + 2 * MINUTE;
  assert.equal((await w.read({ start: id })).status, 'ok', 'set-up: started by the word');
  w.time.now = NOW + 10 * MINUTE;
  await w.drain();
  assert.deepEqual(w.waits(id)[0].result, { status: 'cancelled' }, 'set-up: dropped');
  assert.equal(statusOf(await okLog(w.tools), waitsId), 'for information; outcome unknown; receiver: no valid version received (at send)');
  assert.equal(field(await okLog(w.tools, { id: waitsId }), 'read'), 'outcome unknown');
});

// ------------------------------------------------------------ 2. a job that an older version read

test('log: a job that an older version marked read with no record counts as no job: a message, read, time not kept, nothing about a start or an end', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive({ body: 'a job read under an older version' });
  // What an older version leaves: read, with no time and no record.
  w.store.db.prepare(`UPDATE messages SET state = 'read', read_at = NULL, start = NULL, start_at = NULL, ended = NULL WHERE message_id = ?`).run(id);

  const out = await okLog(w.tools);
  assert.equal(statusOf(await okLog(w.tools), id), 'message; read, time not kept; sender: no valid version received');
  assert.equal(out.entries.find((e) => e.id === id)?.kind, 'message');
  const detail = await okLog(w.tools, { id });
  assert.equal(field(detail, 'kind'), 'message');
  assert.equal(field(detail, 'read'), 'read, time not kept');
  assert.ok(!hasField(detail, 'start'), `no start:\n${detail.text}`);
  assert.ok(!hasField(detail, 'end'), `no end:\n${detail.text}`);
  assert.doesNotMatch(detail.text, /waits for the user|no end reported/, detail.text);
  assert.ok(detail.text.includes('a job read under an older version'), 'its text is shown');
});

test('log: a job of this version that was read keeps showing as a job that waits (the guard of the case above)', T, async (t) => {
  const w = await receiver(t);
  const { id } = await waitingJob(w);
  assert.equal(statusOf(await okLog(w.tools), id), `job; read ${localTime(NOW + MINUTE)}, waits for the user; no end reported; sender: no valid version received`);
});

// ------------------------------------------------------------ 3. a retry of a job that went as a plain message

// A's world with the mailroom on, and B's newest card saying long only.
async function sender(t) {
  const w = await world(t);
  jobsCard(w.store, B, { now: NOW - HOUR, takes: 'long' });
  return w;
}
const endsWithLine = (out) => {
  const all = out.text.split('\n');
  assert.equal(all.at(-1), `id: ${out.messageId}`, out.text);
  assert.equal(all.at(-2), 'receiver version: no valid version received', out.text);
  assert.equal(all.at(-3), NO_LONGER_JOBS, out.text);
};

test('send: a job to a friend whose card does not say jobs, first "outcome unknown", then a retry that publishes: the retry says the line right before the id', T, async (t) => {
  const w = await sender(t);
  w.google.fail = NO_CLEAR_ANSWER;
  const first = await w.send({ to: TO_B, body: 'please run the tests', job: true }, { status: 'unknown' });
  w.google.fail = null;
  w.time.now = NOW + MINUTE;
  const again = await w.send({ retry: first.messageId });
  assert.equal(again.messageId, first.messageId);
  assert.ok(again.text.startsWith('published; '), again.text);
  endsWithLine(again);
});

test('send: a retry of such a job that is answered from the earlier result (published) says the line too', T, async (t) => {
  const w = await sender(t);
  const first = await w.send({ to: TO_B, body: 'please run the tests', job: true });
  endsWithLine(first);
  w.time.now = NOW + MINUTE;
  const again = await w.send({ retry: first.messageId });
  assert.equal(again.messageId, first.messageId);
  endsWithLine(again);
  assert.equal(w.google.messages.filter((m) => m.attributes.k === 'notice').length, 1, 'set-up: answered from the earlier result, nothing sent again');
});

test('send: a retry of an ordinary message to that friend says no such line', T, async (t) => {
  const w = await sender(t);
  w.google.fail = NO_CLEAR_ANSWER;
  const first = await w.send({ to: TO_B, body: 'which branch holds the fix?' }, { status: 'unknown' });
  w.google.fail = null;
  const again = await w.send({ retry: first.messageId });
  assert.ok(!again.text.includes(NO_LONGER_JOBS), again.text);
  const answered = await w.send({ retry: first.messageId });
  assert.ok(!answered.text.includes(NO_LONGER_JOBS), answered.text);
});

// ------------------------------------------------------------ 4. a start during the publish

test('the publisher drops a notice that a job waits when the job gets a start during the token lookup, after the first check: nothing is published', T, async (t) => {
  const w = await receiver(t);
  const { id } = await waitingJob(w);
  // The read of the job goes out first and needs a token too; the job is started
  // during the lookup of the next token, the one of the notice that it waits.
  const reads = () => outboxOf(w.store, 'read');
  assert.equal(reads().length, 1, 'set-up: one read queued');
  let lookups = 0;
  const tokens = {
    async idToken() {
      lookups += 1;
      if (reads()[0].status !== 'done') return 'header.payload.signature';
      // The user starts the job while the publisher waits for the notice's token.
      w.store.db.prepare(`UPDATE messages SET start = 'word', start_at = ? WHERE message_id = ?`).run(NOW + 2 * MINUTE, id);
      return 'header.payload.signature';
    },
    async accessToken() {
      throw new Error('the publisher needs no access token here');
    },
  };
  const publisher = createPublisher({
    lease: w.lease, identity: A, pubsub: { publish: async (topic, messages, opts) => { opts?.guard?.(); w.google.messages.push(...messages); return ['p-1']; } },
    account: ACCOUNT_A, robot: 'heyfleet-robot@example-project.iam.gserviceaccount.com', tokens, clock: w.clock,
  });
  await runOutbox(w.lease, publisher);
  assert.equal(reads()[0].status, 'done', 'set-up: the read went first');
  assert.equal(lookups, 2, 'set-up: a token was looked up for the notice too, so its first check let it through');
  const start = w.store.db.prepare('SELECT start FROM messages WHERE message_id = ?').get(id)?.start;
  assert.equal(start, 'word', 'set-up: started during that lookup');
  assert.deepEqual(w.google.messages.filter((m) => m.attributes.k === 'notice'), [], 'nothing is published');
  assert.deepEqual([w.waits(id)[0].status, w.waits(id)[0].result], ['done', { status: 'cancelled' }]);
});
