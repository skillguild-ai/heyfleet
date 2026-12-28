// The choice of a waiting job, by the tools of core/tools.js (step 7 of the
// change hand-over-jobs-with-trust-per-friend): show_choice, choice_state and
// choice_press, and the line of a waiting job when the app offers show_choice.
// Written from the requirement and the public interface, not from the code:
// spec chat-views "The choice in the chat that got a job" (a press does what
//   the user's word does: Start, Do not, From now on always start; a question
//   and a job from an at-once friend get no choice), "A press is checked
//   against the record" (the first decision counts, by a press or a word; an
//   old page after a restart changes nothing), "The buttons are a convenience,
//   not a lock"; message-delivery "A chat is told by a fixed hint, as the wake
//   table says" (the report after a press reaches only the chat that got the
//   job and wakes it as a notice does);
// design.md of the change, decisions 3, 4, 16, 17 (a press of Start wakes the
//   chat with a report of Heyfleet; Do not ends the job itself, with the fixed
//   result that the user said no), 18, 26, 53, 55.
//
// A's store, tools and publisher run with a fake Google (helpers/read-report.js
// world()); B (and C) send the jobs, built by hand from the wire table
// (helpers/ends.js jobFrom). No mailroom runs unless a test drains the outbox.

process.env.TZ = 'UTC'; // the lines print local times

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { removeFriend, friendJobs } from '../../core/friends.js';
import { claimAnnouncements } from '../../core/notices.js';
import { localTime } from '../../core/sent.js';
import { AT_ONCE_LINE as AT_ONCE_LINE_OF_TOOLS } from '../../core/tools.js';
import { B, C, NOW, SECOND, MINUTE, HOUR, DAY, ADDRESS, ACCOUNT_B, REPLY_TO, hex, notice } from './helpers/messages.js';
import { world, KQ_HOME, KQ_REVIEW, QA_HOME, reportRows } from './helpers/read-report.js';
import { jobFrom, jobsCard, opened, messageRow, outboxOf } from './helpers/ends.js';
import {
  LAST, closeWaits, JOB_WAITS_TOLD, JOB_WAITS, JOB_AT_ONCE, JOB_STARTED_PRESS, JOB_WHEN_OVER,
} from './helpers/answers.js';
import { AT_ONCE_LINE, JOB_CHOICE_TOLD, JOB_CHOICE, tablesOf } from './helpers/choice-page.js';

const T = { timeout: 30_000 };
const HOLDS = [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review'], [QA_HOME, 'qa']];
const FROM_B = `${ADDRESS.get(B)}/kq-b`;
const BODY = 'run the tests and send me the result';
const SAID_NO = 'The user said no.';
const END_KEYS = ['to', 'notice', 'outcome', 'start', 'startAt', 'result'];
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const STATE_KEYS = ['id', 'state', 'from', 'app', 'machine', 'senderVersion', 'senderVersionState', 'text', 'start', 'startAt', 'ended', 'endedAt', 'said', 'line'];

const jobFirst = (id, created = NOW - SECOND) =>
  `[heyfleet notice — job ${id}, from ${FROM_B}, Heyfleet: no valid version received, reply to ${REPLY_TO}, account ${ACCOUNT_B} (label only), sent ${localTime(created)}]`;

// A's world. `choice`: whether these tools offer show_choice (true unless
// given; given as undefined or false, the default of createTools). `kicked` holds
// the request ids that a tool kicked.
async function receiver(t, options = {}) {
  // choice true unless given; given as undefined, createTools gets none.
  const choice = Object.hasOwn(options, 'choice') ? options.choice : true;
  const friends = options.friends ?? [B, C];
  const w = await world(t, { friends, holds: HOLDS });
  jobsCard(w.store, B);
  w.mailroom = false;
  w.kicked = [];
  w.make = (over = {}) => w.toolsWith({ kick: (id) => w.kicked.push(id), ...(choice === undefined ? {} : { choice }), ...over });
  w.tools = w.make();
  w.read = (args = {}, chat = KQ_HOME) => w.tools.inbox(args, { chat });
  w.arrive = async (opts = {}) => {
    const job = jobFrom({ body: BODY, ...opts });
    const [result] = await w.receive([job]);
    assert.equal(result.result, 'stored', `set-up: the job is stored (${result.reason})`);
    assert.equal(messageRow(w.store, job.idHex).wake, 2, 'set-up: a job');
    return job.idHex;
  };
  // A job that arrived and was read by the chat of kq/home: it waits.
  w.waiting = async (opts = {}, at = w.time.now) => {
    const id = await w.arrive(opts);
    const keep = w.time.now;
    w.time.now = at;
    const out = await w.read({ id });
    w.time.now = keep;
    assert.equal(out.status, 'ok', `set-up: ${out.text}`);
    assert.equal(messageRow(w.store, id).start, null, 'set-up: the job waits');
    return id;
  };
  w.message = async (opts) => {
    const m = notice({ expires: NOW + DAY, ...opts });
    const [result] = await w.receive([m]);
    assert.equal(result.result, 'stored', 'set-up: the message is stored');
    return m.idHex;
  };
  w.setJobs = async (who, start, at = w.time.now) => {
    const keep = w.time.now;
    w.time.now = at;
    const out = await w.tools.friends({ action: 'jobs', address: ADDRESS.get(who), start });
    w.time.now = keep;
    assert.equal(out.status, 'ok', `set-up: ${out.text}`);
  };
  w.state = async (id, tools = w.tools) => {
    const out = await tools.choice_state({ id });
    assert.equal(out.status, 'ok', JSON.stringify(out));
    assert.equal(out.text, JSON.stringify(out.choice), 'the text is the state as JSON');
    return out.choice;
  };
  w.press = async (id, choice, tools = w.tools) => {
    const out = await tools.choice_press({ id, choice });
    assert.equal(out.status, 'ok', JSON.stringify(out));
    assert.equal(typeof out.pressed, 'boolean', 'pressed is true or false');
    assert.equal(out.text, JSON.stringify(out.choice), 'the text is the state after the press, as JSON');
    return out;
  };
  w.tables = () => tablesOf(w.store.db);
  w.waitsNotices = (id) => outboxOf(w.store, 'notice').filter((r) => r.payload.waitsFor === id);
  return w;
}

// The state of a job, with `said` checked to be one line of text and left out.
function withoutSaid(choice) {
  assert.deepEqual(Object.keys(choice).sort(), [...STATE_KEYS].sort(), `the keys of the state: ${JSON.stringify(choice)}`);
  assert.equal(typeof choice.said, 'string', 'said is a text');
  assert.ok(choice.said.length > 0, 'said says something');
  assert.ok(!choice.said.includes('\n'), `said is one line: ${choice.said}`);
  const { said, ...rest } = choice;
  return rest;
}

// A press that does not count: pressed false, and nothing in the store changed.
async function pressNotCounted(w, id, choice, tools = w.tools) {
  const before = w.tables();
  const kicks = w.kicked.length;
  const out = await w.press(id, choice, tools);
  assert.equal(out.pressed, false, `${choice} on ${id}: the press does not count`);
  assert.deepEqual(w.tables(), before, `${choice} on ${id}: nothing in the store changed`);
  assert.equal(w.kicked.length, kicks, `${choice} on ${id}: nothing kicked`);
  return out.choice;
}

// ============================================================ the line under the buttons

test('the line under the buttons is AT_ONCE_LINE of core/tools.js, word for word', () => {
  assert.equal(AT_ONCE_LINE_OF_TOOLS, AT_ONCE_LINE);
});

// ============================================================ 1. a job that waits

test('A job from a friend that is not trusted yet: choice_state says it waits, who sent it from which app and computer, its text and the line; show_choice is ok and says to wait', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting({}, NOW + MINUTE);
  const before = w.tables();
  const choice = await w.state(id);
  assert.deepEqual(withoutSaid(choice), {
    id, state: 'waits', from: FROM_B, app: 'Codex', machine: 'mac-b', senderVersion: null, senderVersionState: 'none', text: BODY,
    start: null, startAt: null, ended: null, endedAt: null, line: AT_ONCE_LINE,
  });
  assert.deepEqual(w.tables(), before, 'choice_state changes nothing in the store');

  const shown = await w.tools.show_choice({ id });
  assert.deepEqual(Object.keys(shown).sort(), ['id', 'status', 'text']);
  assert.deepEqual([shown.status, shown.id], ['ok', id]);
  assert.match(shown.text, /wait/i, `it says to wait: ${shown.text}`);
  assert.doesNotMatch(shown.text, /start (it|the job|this job) now|do the job now|go on with it/i, `it does not tell the agent to start: ${shown.text}`);
  assert.equal(messageRow(w.store, id).start, null, 'show_choice starts nothing');
});

test('The sender\'s app is named by its display name: a job from Orca names Orca and its computer', T, async (t) => {
  const w = await receiver(t);
  const fromC = await w.waiting({ from: C, replyTo: `${ADDRESS.get(C)}/ops/home`, fromBot: 'ops' });
  const choice = await w.state(fromC);
  assert.deepEqual(pick(choice, ['state', 'from', 'app', 'machine']), { state: 'waits', from: `${ADDRESS.get(C)}/ops`, app: 'Orca', machine: 'mac-c' });
});

test('A question: no choice, and its state is none', T, async (t) => {
  const w = await receiver(t);
  const id = await w.message({ n: 0x41, wake: true, created: NOW, body: 'which branch holds the fix?' });
  await w.read();
  const shown = await w.tools.show_choice({ id });
  assert.equal(shown.status, 'refused', shown.text);
  assert.equal(shown.id, id);
  assert.ok(shown.text.startsWith('no choice: '), shown.text);
  const choice = await w.state(id);
  assert.deepEqual(pick(choice, ['id', 'state', 'from', 'app', 'machine', 'text']), { id, state: 'none', from: null, app: null, machine: null, text: null });
});

test('A notice for information: no choice either', T, async (t) => {
  const w = await receiver(t);
  const id = await w.message({ n: 0x42, wake: false, created: NOW, body: 'deployed' });
  await w.read();
  const shown = await w.tools.show_choice({ id });
  assert.equal(shown.status, 'refused');
  assert.ok(shown.text.startsWith('no choice: '), shown.text);
  assert.equal((await w.state(id)).state, 'none');
});

test('A job from a friend that is at-once: no choice, and its state is started at once, with the time of the setting', T, async (t) => {
  const w = await receiver(t);
  await w.setJobs(B, 'at-once', NOW - HOUR);
  const id = await w.arrive();
  w.time.now = NOW + MINUTE;
  await w.read();
  assert.equal(messageRow(w.store, id).start, 'at-once', 'set-up');
  const shown = await w.tools.show_choice({ id });
  assert.equal(shown.status, 'refused', shown.text);
  assert.ok(shown.text.startsWith('no choice: '), shown.text);
  const choice = await w.state(id);
  assert.deepEqual(pick(choice, ['state', 'from', 'app', 'machine', 'text', 'start', 'startAt', 'ended', 'endedAt']), {
    state: 'started', from: FROM_B, app: 'Codex', machine: 'mac-b', text: BODY, start: 'at-once', startAt: NOW - HOUR, ended: null, endedAt: null,
  });
});

test('No choice and the state none for an unknown id, a text that is no id, a job not read yet, and a job whose sender is no longer a friend', T, async (t) => {
  const w = await receiver(t);
  const unread = await w.arrive({ body: 'unread' });
  const gone = await w.waiting({ from: C, replyTo: `${ADDRESS.get(C)}/ops/home`, body: 'from C' });
  w.time.now = NOW + MINUTE;
  removeFriend(w.store, { peerId: C.id, now: NOW + MINUTE });
  w.time.now = NOW + 2 * MINUTE;
  for (const id of ['f'.repeat(32), 'not-an-id', unread, gone]) {
    const shown = await w.tools.show_choice({ id });
    assert.equal(shown.status, 'refused', `${id}: ${shown.text}`);
    assert.ok(shown.text.startsWith('no choice: '), `${id}: ${shown.text}`);
    const choice = await w.state(id);
    assert.equal(choice.state, 'none', id);
    assert.deepEqual(pick(choice, ['from', 'app', 'machine', 'text']), { from: null, app: null, machine: null, text: null }, id);
  }
  assert.equal(messageRow(w.store, unread).state, 'unread', 'choice_state reads nothing');
});

test('A job that ended: no choice, and its state is ended, with how and when', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  w.time.now = NOW + MINUTE;
  assert.equal((await w.tools.send({ ends: id, outcome: 'refused' }, { chat: KQ_HOME })).status, 'ended', 'set-up');
  const shown = await w.tools.show_choice({ id });
  assert.equal(shown.status, 'refused');
  assert.ok(shown.text.startsWith('no choice: '), shown.text);
  const choice = await w.state(id);
  assert.deepEqual(pick(choice, ['state', 'ended', 'endedAt']), { state: 'ended', ended: 'refused', endedAt: NOW + MINUTE });
  assert.match(choice.said, /no start/i, `said says that no start is recorded: ${choice.said}`);
});

// ============================================================ 2. Start

test('Start: the record says a press of the user and when; the chat that got the job gets one unread report and one hint, no other chat does; read again, the job says that the user pressed Start', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting({}, NOW + MINUTE);
  const job = messageRow(w.store, id);
  w.time.now = NOW + 5 * MINUTE;
  const out = await w.press(id, 'start');
  assert.equal(out.pressed, true);
  assert.deepEqual(pick(out.choice, ['id', 'state', 'start', 'startAt', 'ended', 'endedAt']), {
    id, state: 'started', start: 'press', startAt: NOW + 5 * MINUTE, ended: null, endedAt: null,
  });
  assert.ok(out.choice.said.includes(localTime(NOW + 5 * MINUTE)), `said says when: ${out.choice.said}`);
  assert.deepEqual(pick(messageRow(w.store, id), ['start', 'start_at', 'ended']), { start: 'press', start_at: NOW + 5 * MINUTE, ended: null });

  const reports = reportRows(w.store);
  assert.equal(reports.length, 1, 'one report');
  assert.equal(reports[0].state, 'unread');
  assert.deepEqual([reports[0].to_bot, reports[0].to_chat], [job.to_bot, job.to_chat], 'routed like the job');

  assert.deepEqual(claimAnnouncements(w.store, { chat: KQ_HOME, now: w.time.now }), { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' });
  assert.deepEqual(claimAnnouncements(w.store, { chat: KQ_HOME, now: w.time.now }), { claimed: 0, unread: 1, hint: null }, 'announced once');
  for (const chat of [KQ_REVIEW, QA_HOME]) {
    assert.deepEqual(claimAnnouncements(w.store, { chat, now: w.time.now }), { claimed: 0, unread: 0, hint: null }, `nothing for ${chat}`);
    assert.deepEqual((await w.read({}, chat)).notices, [], `no report for ${chat}`);
  }

  const report = await w.read();
  assert.equal(report.status, 'ok', report.text);
  const lines = report.text.split('\n');
  assert.ok(lines[0].startsWith('[heyfleet report — '), lines[0]);
  assert.ok(report.text.includes(id), `the report names the job: ${report.text}`);
  assert.match(report.text, /\binbox\b/, `it says to read the job again with inbox: ${report.text}`);
  assert.equal(reportRows(w.store)[0].state, 'read', 'the report is read now');

  const again = await w.read({ id });
  assert.equal(again.text.split('\n')[1], JOB_STARTED_PRESS(localTime(NOW + 5 * MINUTE)), again.text);
});

test('Start of a job sent to a chat name: the report goes to that chat only', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive({ toChat: 'review' });
  assert.equal((await w.read({ id }, KQ_REVIEW)).status, 'ok', 'set-up');
  w.time.now = NOW + 5 * MINUTE;
  assert.equal((await w.press(id, 'start')).pressed, true);
  assert.deepEqual(claimAnnouncements(w.store, { chat: KQ_HOME, now: w.time.now }), { claimed: 0, unread: 0, hint: null });
  assert.deepEqual(claimAnnouncements(w.store, { chat: KQ_REVIEW, now: w.time.now }), { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' }, 'the hint names the name only; KQ_REVIEW claims it');
});

test('Start: the notice that the job waits, still queued, is dropped as cancelled and nothing goes for it', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  assert.equal(w.waitsNotices(id).length, 1, 'set-up: the notice that it waits is queued');
  w.time.now = NOW + MINUTE;
  assert.equal((await w.press(id, 'start')).pressed, true);
  await w.drain();
  assert.equal(w.waitsNotices(id)[0].status, 'done');
  assert.deepEqual(w.waitsNotices(id)[0].result, { status: 'cancelled' });
  assert.deepEqual(w.google.messages.filter((m) => m.attributes.k === 'notice'), [], 'no notice is published');
});

// ============================================================ 3. Do not

test('Do not: the job ends as refused with the fixed result, no start is recorded, the end is queued for the sender and kicked, and the chat gets no report', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting({}, NOW + MINUTE);
  w.time.now = NOW + 5 * MINUTE;
  const out = await w.press(id, 'do-not');
  assert.equal(out.pressed, true);
  assert.deepEqual(pick(out.choice, ['id', 'state', 'ended', 'endedAt']), { id, state: 'ended', ended: 'refused', endedAt: NOW + 5 * MINUTE });
  assert.match(out.choice.said, /no start/i, `said says that no start is recorded: ${out.choice.said}`);
  assert.deepEqual(pick(messageRow(w.store, id), ['ended', 'ended_at', 'start', 'start_at', 'result']), {
    ended: 'refused', ended_at: NOW + 5 * MINUTE, start: 'none', start_at: null, result: SAID_NO,
  });
  const ends = outboxOf(w.store, 'end');
  assert.equal(ends.length, 1, 'one end');
  assert.equal(ends[0].status, 'pending');
  assert.deepEqual(pick(ends[0].payload, END_KEYS), { to: hex(B.id), notice: id, outcome: 'refused', start: 'none', startAt: 0, result: SAID_NO });
  assert.ok(w.kicked.includes(ends[0].request_id), 'the mailroom is kicked for the end');
  assert.deepEqual(reportRows(w.store), [], 'no report');
  assert.deepEqual(claimAnnouncements(w.store, { chat: KQ_HOME, now: w.time.now }), { claimed: 0, unread: 0, hint: null });
});

test('Do not: the end that goes to the sender says refused, no start, and that the user said no', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  w.time.now = NOW + 5 * MINUTE;
  assert.equal((await w.press(id, 'do-not')).pressed, true);
  await w.drain();
  const sent = w.google.messages.filter((m) => m.attributes.k === 'end');
  assert.equal(sent.length, 1, 'the end is published');
  const { message } = opened(sent[0], B);
  assert.equal(hex(message.to), hex(B.id));
  assert.deepEqual(
    { ...message.payload, notice: hex(message.payload.notice) },
    { notice: id, outcome: 'refused', start: 'none', startAt: 0, result: SAID_NO },
  );
  assert.deepEqual(w.waitsNotices(id)[0].result, { status: 'cancelled' }, 'the notice that it waits is dropped');
});

// ============================================================ 4. From now on always start

test('From now on always start: the sender is at-once, in friendJobs and in friends list; the job starts by the press with a report; the next job from that sender starts at once', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting({}, NOW + MINUTE);
  w.time.now = NOW + 5 * MINUTE;
  const out = await w.press(id, 'always');
  assert.equal(out.pressed, true);
  assert.deepEqual(pick(out.choice, ['state', 'start', 'startAt']), { state: 'started', start: 'press', startAt: NOW + 5 * MINUTE });
  assert.deepEqual(pick(messageRow(w.store, id), ['start', 'start_at']), { start: 'press', start_at: NOW + 5 * MINUTE });
  const setting = friendJobs(w.store, hex(B.id));
  assert.equal(setting.jobs, 'at-once');
  assert.equal(friendJobs(w.store, hex(C.id)).jobs, 'ask', 'only that sender');
  const listed = (await w.tools.friends({ action: 'list' })).text.split('\n').find((l) => l.startsWith(`${ADDRESS.get(B)} — friend — `));
  assert.ok(listed?.includes(' — jobs: at-once'), `friends list: ${listed}`);
  assert.equal(reportRows(w.store).length, 1, 'one report, as by Start');
  assert.deepEqual(claimAnnouncements(w.store, { chat: KQ_HOME, now: w.time.now }), { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for kq' });
  await w.read(); // the report

  w.time.now = NOW + 7 * MINUTE;
  const next = await w.arrive({ created: NOW + 6 * MINUTE, body: 'and this one' });
  const read = await w.read();
  assert.deepEqual(read.notices.map((n) => n.messageId), [next]);
  assert.equal(read.text.split('\n')[1], JOB_AT_ONCE(localTime(setting.since)), read.text);
  assert.equal(messageRow(w.store, next).start, 'at-once');
});

// ============================================================ 5. an old page after a restart

test('An old page after a restart: Start, then the app starts again, and Do not on the old choice changes nothing, sends nothing, and says started and when', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting({}, NOW + MINUTE);
  w.time.now = NOW + 5 * MINUTE;
  assert.equal((await w.press(id, 'start')).pressed, true);
  const ends = outboxOf(w.store, 'end').length;

  const restarted = w.make(); // a new createTools on the same store
  w.time.now = NOW + HOUR;
  const choice = await pressNotCounted(w, id, 'do-not', restarted);
  assert.deepEqual(pick(choice, ['state', 'start', 'startAt', 'ended']), { state: 'started', start: 'press', startAt: NOW + 5 * MINUTE, ended: null });
  assert.ok(choice.said.includes(localTime(NOW + 5 * MINUTE)), `said says when: ${choice.said}`);
  assert.equal(outboxOf(w.store, 'end').length, ends, 'no end is queued');
  assert.deepEqual(pick(await w.state(id, restarted), ['state', 'start']), { state: 'started', start: 'press' });
  for (const again of ['start', 'always']) await pressNotCounted(w, id, again, restarted);
  assert.equal(friendJobs(w.store, hex(B.id)).jobs, 'ask', 'a later Always sets nothing');
  assert.equal(reportRows(w.store).length, 1, 'no second report');
});

// ============================================================ 6. decided in words first

test('Decided in words first: the agent ended the job as refused, and a press of Start then changes nothing and shows it refused', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  w.time.now = NOW + MINUTE;
  assert.equal((await w.tools.send({ ends: id, outcome: 'refused' }, { chat: KQ_HOME })).status, 'ended', 'set-up');
  w.time.now = NOW + 2 * MINUTE;
  const choice = await pressNotCounted(w, id, 'start');
  assert.deepEqual(pick(choice, ['state', 'ended', 'endedAt']), { state: 'ended', ended: 'refused', endedAt: NOW + MINUTE });
  assert.deepEqual(reportRows(w.store), []);
});

test('Started in words first: inbox with start, then Always changes nothing, the friend stays ask, and the state says started by the word', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  w.time.now = NOW + MINUTE;
  assert.equal((await w.read({ start: id })).status, 'ok', 'set-up');
  w.time.now = NOW + 2 * MINUTE;
  const choice = await pressNotCounted(w, id, 'always');
  assert.deepEqual(pick(choice, ['state', 'start', 'startAt']), { state: 'started', start: 'word', startAt: NOW + MINUTE });
  assert.equal(friendJobs(w.store, hex(B.id)).jobs, 'ask');
  for (const again of ['start', 'do-not']) await pressNotCounted(w, id, again);
  assert.deepEqual(reportRows(w.store), []);
});

test('The first press counts: after Do not, Start and Always change nothing', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  w.time.now = NOW + MINUTE;
  assert.equal((await w.press(id, 'do-not')).pressed, true);
  w.time.now = NOW + 2 * MINUTE;
  for (const again of ['start', 'always', 'do-not']) {
    const choice = await pressNotCounted(w, id, again);
    assert.deepEqual(pick(choice, ['state', 'ended']), { state: 'ended', ended: 'refused' });
  }
  assert.equal(outboxOf(w.store, 'end').length, 1, 'one end in all');
  assert.equal(friendJobs(w.store, hex(B.id)).jobs, 'ask');
});

test('A press counts for no job that does not wait: a job started at once, a job not read yet, an unknown id, a question, a job whose sender was removed', T, async (t) => {
  const w = await receiver(t);
  const question = await w.message({ n: 0x43, wake: true, created: NOW - 3 * SECOND, body: 'which branch?' });
  await w.read();
  const unread = await w.arrive({ body: 'unread', created: NOW - 2 * SECOND });
  const gone = await w.arrive({ from: C, replyTo: `${ADDRESS.get(C)}/ops/home`, body: 'from C', created: NOW - SECOND });
  assert.equal((await w.read({ id: gone })).status, 'ok', 'set-up');
  removeFriend(w.store, { peerId: C.id, now: NOW });
  await w.setJobs(B, 'at-once', NOW);
  w.time.now = NOW + MINUTE;
  const atOnce = await w.arrive({ created: NOW + SECOND, body: 'at once' });
  await w.read({ id: atOnce });
  assert.equal(messageRow(w.store, atOnce).start, 'at-once', 'set-up');
  for (const choice of ['start', 'do-not', 'always']) {
    assert.equal((await pressNotCounted(w, atOnce, choice)).state, 'started', `${choice}: started at once`);
    for (const id of [unread, 'f'.repeat(32), question, gone]) {
      assert.equal((await pressNotCounted(w, id, choice)).state, 'none', `${choice} on ${id}`);
    }
  }
  assert.equal(messageRow(w.store, unread).state, 'unread', 'a press reads nothing');
});

// ============================================================ 10. the line of a waiting job

test('With show_choice offered, the line of a waiting job says to call show_choice and wait, instead of asking in words; read again, without the sentence that Heyfleet tells the sender', T, async (t) => {
  const w = await receiver(t, { choice: true });
  const id = await w.arrive();
  w.time.now = NOW + MINUTE;
  const first = await w.read();
  assert.equal(first.text, [jobFirst(id), JOB_CHOICE_TOLD, JOB_WHEN_OVER, LAST, BODY, closeWaits(id)].join('\n'));
  const again = await w.read({ id });
  assert.equal(again.text, [jobFirst(id), JOB_CHOICE, JOB_WHEN_OVER, LAST, BODY, closeWaits(id)].join('\n'));
});

test('Without choice (the default), the line of a waiting job asks in words, as today', T, async (t) => {
  for (const choice of [undefined, false]) {
    const w = await receiver(t, { choice });
    const id = await w.arrive();
    w.time.now = NOW + MINUTE;
    const first = await w.read();
    assert.equal(first.text, [jobFirst(id), JOB_WAITS_TOLD, JOB_WHEN_OVER, LAST, BODY, closeWaits(id)].join('\n'), `choice ${choice}`);
    const again = await w.read({ id });
    assert.equal(again.text.split('\n')[1], JOB_WAITS, `choice ${choice}`);
    assert.ok(!first.text.includes('show_choice'), `choice ${choice}: no show_choice`);
  }
});

// ============================================================ the buttons are a convenience

test('No answer of the three tools calls the choice a lock or a protection', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  const texts = [
    (await w.tools.show_choice({ id })).text,
    (await w.state(id)).said,
    (await w.press(id, 'start')).choice.said,
    (await w.tools.show_choice({ id })).text,
  ];
  for (const text of texts) assert.doesNotMatch(text, /\block\b|protect/i, text);
});

test('the tools of the choice do not need a chat: they answer the same with no chat given and with a chat that holds no name', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  const plain = await w.tools.choice_state({ id });
  const nobody = await w.tools.choice_state({ id }, { chat: 'chat-nobody' });
  assert.deepEqual(nobody, plain);
  assert.equal(plain.choice.state, 'waits');
  assert.equal((await w.tools.show_choice({ id }, { chat: 'chat-nobody' })).status, 'ok');
  const out = await w.tools.choice_press({ id, choice: 'start' }, { chat: 'chat-nobody' });
  assert.equal(out.pressed, true, JSON.stringify(out));
});
