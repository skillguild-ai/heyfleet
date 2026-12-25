// The list of open jobs (step 5 of the change hand-over-jobs-with-trust-per-friend):
// an answer of `inbox` with no message to give lists the jobs read under the
// calling chat's name that have not ended, and an answer with a message says how
// many there are besides it.
// Written from the requirement and the public interface, not from the code:
// spec message-delivery "One message at a time" (the last paragraph, and the
// scenarios "A new chat takes the name" and "Old open jobs"), "Heyfleet's lines
// stand above the text" (a list of open jobs is a report of Heyfleet).

process.env.TZ = 'UTC'; // the lines print local times

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setChat } from '../../core/chats.js';
import { removeFriend } from '../../core/friends.js';
import { localTime } from '../../core/sent.js';
import { B, C, NOW, SECOND, MINUTE, HOUR, DAY, ADDRESS, notice } from './helpers/messages.js';
import { world, KQ_HOME, KQ_REVIEW, HALF_HOUR } from './helpers/read-report.js';
import { jobFrom, jobsCard, messageRow } from './helpers/ends.js';
import { WRAP, LAST, REPORT, JOB_WAITS_TOLD, JOB_WHEN_OVER, waitingLine, openJobsLine } from './helpers/answers.js';

const T = { timeout: 60_000 };
const HOLDS = [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review']];
const FROM_B = `${ADDRESS.get(B)}/kq-b`;
const FROM_C = `${ADDRESS.get(C)}/ops`;
const HEAD = (pair) => [
  '[heyfleet report — open jobs]',
  `No unread messages for ${pair}. Jobs read here in the last 7 days that have not ended, newest first (inbox with id reads one again):`,
];
const entry = (id, from, readAt, state) => `- ${id}, from ${from}, read ${localTime(readAt)}, ${state}`;

async function receiver(t) {
  const w = await world(t, { friends: [B, C], holds: HOLDS });
  w.mailroom = false;
  w.read = (args = {}, chat = KQ_HOME) => w.tools.inbox(args, { chat });
  // A job that arrives at `at` and is read at once by `chat` (by its id).
  w.readJob = async ({ at = w.time.now, chat = KQ_HOME, ...opts } = {}) => {
    w.time.now = at;
    const job = jobFrom({ created: at - SECOND, ...opts });
    const [result] = await w.receive([job]);
    assert.equal(result.result, 'stored', `set-up: the job is stored (${result.reason})`);
    const out = await w.read({ id: job.idHex }, chat);
    assert.equal(out.status, 'ok', `set-up: ${out.text}`);
    return job.idHex;
  };
  w.setJobs = async (who, start) => {
    const out = await w.tools.friends({ action: 'jobs', address: ADDRESS.get(who), start });
    assert.equal(out.status, 'ok', `set-up: ${out.text}`);
  };
  return w;
}

test('with nothing unread, inbox lists the open jobs read here, newest first, with id, sender, time of reading and state, and no closing line', T, async (t) => {
  const w = await receiver(t);
  jobsCard(w.store, B);
  const waits = await w.readJob({ at: NOW });
  const worded = await w.readJob({ at: NOW + MINUTE });
  await w.read({ start: worded });
  await w.setJobs(C, 'at-once');
  const atOnce = await w.readJob({ at: NOW + 2 * MINUTE, from: C, replyTo: `${ADDRESS.get(C)}/ops/home`, fromBot: 'ops' });
  const pressed = await w.readJob({ at: NOW + 3 * MINUTE });
  w.store.db.prepare(`UPDATE messages SET start = 'press', start_at = ? WHERE message_id = ?`).run(NOW + 4 * MINUTE, pressed);
  const ended = await w.readJob({ at: NOW + 5 * MINUTE });
  await w.tools.send({ ends: ended, outcome: 'done' }, { chat: KQ_HOME });
  w.time.now = NOW + HOUR;
  const out = await w.read();
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.notices, []);
  assert.equal(out.text, [
    ...HEAD('kq/home'),
    entry(pressed, FROM_B, NOW + 3 * MINUTE, 'started by a press'),
    entry(atOnce, FROM_C, NOW + 2 * MINUTE, 'started at once'),
    entry(worded, FROM_B, NOW + MINUTE, "started by your user's word"),
    entry(waits, FROM_B, NOW, 'waits for your user'),
  ].join('\n'));
  assert.ok(!out.text.includes('[heyfleet notice'), 'a report has no closing line');
});

test('with no open jobs, inbox says as today that nothing is unread', T, async (t) => {
  const w = await receiver(t);
  jobsCard(w.store, B);
  const ended = await w.readJob({ at: NOW });
  await w.tools.send({ ends: ended, outcome: 'failed', body: 'no key' }, { chat: KQ_HOME });
  const plain = notice({ n: 0x61, wake: true, created: NOW, expires: NOW + DAY });
  await w.receive([plain]);
  await w.read();
  assert.deepEqual(await w.read(), { status: 'ok', notices: [], text: 'no unread notices for kq/home' });
});

test('Old open jobs: of seven read in the last 7 days and three before that, the list holds the newest five and says how many there are', T, async (t) => {
  const w = await receiver(t);
  const old = [];
  for (let i = 0; i < 3; i += 1) old.push(await w.readJob({ at: NOW + i * MINUTE }));
  const recent = [];
  const base = NOW + 8 * DAY;
  for (let i = 0; i < 7; i += 1) recent.push(await w.readJob({ at: base + i * MINUTE }));
  w.time.now = base + HOUR;
  const out = await w.read();
  const newest = recent.slice(2).reverse();
  assert.equal(out.text, [
    ...HEAD('kq/home'),
    ...newest.map((id, i) => entry(id, FROM_B, base + (6 - i) * MINUTE, 'waits for your user')),
    'Showing the newest 5 of 7.',
  ].join('\n'));
  for (const id of old) assert.ok(!out.text.includes(id), 'not one read more than 7 days ago');
});

test('a job read exactly 7 days ago is listed, one read a moment before is not', T, async (t) => {
  const w = await receiver(t);
  const before = await w.readJob({ at: NOW });
  const edge = await w.readJob({ at: NOW + SECOND });
  w.time.now = NOW + SECOND + 7 * DAY;
  const { text } = await w.read();
  assert.ok(text.includes(edge), text);
  assert.ok(!text.includes(before), text);
});

test('the list leaves out jobs of another name, unread jobs, jobs of a removed friend, and messages that are no job', T, async (t) => {
  const w = await receiver(t);
  const mine = await w.readJob({ at: NOW });
  const review = await w.readJob({ at: NOW + MINUTE, toChat: 'review', chat: KQ_REVIEW });
  const fromC = await w.readJob({ at: NOW + 2 * MINUTE, from: C, replyTo: `${ADDRESS.get(C)}/ops/home`, fromBot: 'ops' });
  const asks = notice({ n: 0x62, wake: true, created: NOW + 2 * MINUTE, expires: NOW + DAY });
  await w.receive([asks]);
  await w.read({ id: asks.idHex });
  removeFriend(w.store, { peerId: C.id, now: NOW + 3 * MINUTE });
  w.time.now = NOW + 4 * MINUTE;
  const out = await w.read();
  assert.equal(out.text, [...HEAD('kq/home'), entry(mine, FROM_B, NOW, 'waits for your user')].join('\n'));
  for (const id of [review, fromC, asks.idHex]) assert.ok(!out.text.includes(id), id);
  assert.equal((await w.read({}, KQ_REVIEW)).text, [...HEAD('kq/review'), entry(review, FROM_B, NOW + MINUTE, 'waits for your user')].join('\n'));
});

test('A new chat takes the name: it lists the job that the chat before read, and inbox with its id gives it', T, async (t) => {
  const w = await receiver(t);
  const id = await w.readJob({ at: NOW });
  assert.equal(setChat(w.store, { chat: 'chat-kq-home-2', bot: 'kq', name: 'home', now: NOW + HOUR }).status, 'set', 'set-up: a new chat takes kq/home');
  w.time.now = NOW + 2 * HOUR;
  const list = await w.read({}, 'chat-kq-home-2');
  assert.equal(list.text, [...HEAD('kq/home'), entry(id, FROM_B, NOW, 'waits for your user')].join('\n'));
  const again = await w.read({ id }, 'chat-kq-home-2');
  assert.equal(again.status, 'ok', again.text);
  assert.deepEqual(again.notices.map((n) => n.messageId), [id]);
  assert.equal(messageRow(w.store, id).read_at, NOW, 'the first time of reading stays');
});

test('above a message, a line says how many open jobs there are besides it: one, several, and not the job that is given', T, async (t) => {
  const w = await receiver(t);
  const first = await w.readJob({ at: NOW });
  w.time.now = NOW + MINUTE;
  const two = [notice({ n: 0x63, wake: true, created: NOW + MINUTE, expires: NOW + DAY, body: 'one' }), notice({ n: 0x64, wake: true, created: NOW + MINUTE + 1, expires: NOW + DAY, body: 'two' })];
  await w.receive(two);
  const one = await w.read();
  assert.deepEqual(one.text.split('\n').slice(1, 5), [WRAP, waitingLine(1), openJobsLine(1), LAST]);
  assert.equal(openJobsLine(1), '1 other open job; inbox lists it once no message waits.');
  const second = await w.readJob({ at: NOW + 2 * MINUTE });
  const again = await w.read({ id: first });
  assert.deepEqual(again.text.split('\n').slice(1, 5), [JOB_WAITS_TOLD.replace('Heyfleet tells the sender that it waits. ', ''), JOB_WHEN_OVER, waitingLine(1), openJobsLine(1)], 'the job given is not counted');
  await w.readJob({ at: NOW + 3 * MINUTE });
  const last = await w.read();
  assert.deepEqual(last.notices.map((n) => n.body), ['two']);
  assert.deepEqual(last.text.split('\n').slice(1, 4), [WRAP, openJobsLine(3), LAST]);
  assert.equal(openJobsLine(3), '3 other open jobs; inbox lists them once no message waits.');
  assert.ok(second);
});

test('a job given for the first time shows the count of the others below its own lines', T, async (t) => {
  const w = await receiver(t);
  await w.readJob({ at: NOW });
  await w.readJob({ at: NOW + MINUTE });
  w.time.now = NOW + 2 * MINUTE;
  const job = jobFrom({ created: NOW + MINUTE });
  await w.receive([job]);
  const out = await w.read();
  assert.deepEqual(out.text.split('\n').slice(1, 5), [JOB_WAITS_TOLD, JOB_WHEN_OVER, openJobsLine(2), LAST]);
});

test('a report of Heyfleet shows the count of the open jobs too, below its own lines', T, async (t) => {
  const w = await receiver(t);
  await w.readJob({ at: NOW });
  w.mailroom = true;
  w.time.now = NOW + MINUTE;
  await w.send({ body: 'please look at PR #4' });
  await w.run([{ at: NOW + 2 * MINUTE }, { at: NOW + HALF_HOUR + 2 * MINUTE }, { at: NOW + HALF_HOUR + 3 * MINUTE }]);
  assert.equal(w.reports().length, 1, 'set-up: a report that nobody read the notice');
  const lines = (await w.read()).text.split('\n');
  assert.match(lines[0], /^\[heyfleet report — sent /);
  assert.deepEqual(lines.slice(1, 3), [REPORT, openJobsLine(1)]);
});
