// The tool `log`: the record of this app, shown to the user by the agent (step 6
// of the change hand-over-jobs-with-trust-per-friend).
// Written from the requirement and the public interface, not from the code:
// - spec message-delivery "Both sides keep a record": every scenario (Search by
//   sender and time, No end reported, The friend was removed, Who allowed the
//   start, A store from before the update) and the rest of its text (newest
//   first, the newest 50 and the line for more, filters by sender, receiver and
//   time, the whole record by id, it changes nothing and works without a
//   connection, "no end reported" with what is known, "as far as Heyfleet
//   knows, its version cannot report one", a received job read and waiting for
//   the user, never read because the sender was removed, a start by the user's
//   word as reported by the receiving chat, a time an older version did not
//   keep, no key and no token in the output);
// - spec message-delivery "The end of a job travels back", for how the ends
//   and starts that the record shows get there;
// - spec harness-plugins "The same tools everywhere" (`log` shows the record
//   of this app);
// - design.md of the change, decisions 8, 19, 23, 47, 48 and the table "Wire
//   format v1 additions" (the start values).
//
// The receiving side gets its messages through the real receive loop, the
// sending side sends with the real `send` and publisher, and the other side's
// `read` and `end` arrive through the receive loop. No tool records a start on
// the receiving side yet (that comes with steps 5 and 7), so those starts are
// written into the columns `start` and `start_at` of `messages`, with the
// values that core/store.js names: none, at-once, press, word.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync, constants } from 'node:sqlite';
import { openStore } from '../../core/store.js';
import { createTools } from '../../core/tools.js';
import { reportUnread } from '../../core/sent.js';
import { idText } from '../../core/friends.js';
import {
  A, B, C, NOW, SECOND, MINUTE, HOUR, DAY, WEEK, ACCOUNT_A, ACCOUNT_B, ADDRESS, hex, makeMessage, makeToken,
} from './helpers/messages.js';
import { ACCOUNT, peer, codeOf, secretsOf } from './helpers/peers.js';
import { scratch } from './helpers/procs.js';
import { SCHEMA_052 } from './helpers/schema-0.5.2.js';
import { KQ_HOME, world, readOf, freshId, REFUSED_BY_GOOGLE, NO_CLEAR_ANSWER } from './helpers/read-report.js';
import { jobFrom, endFrom, queueJob, jobsCard, outboxOf, sentRowOf, messageRow } from './helpers/ends.js';

const T = { timeout: 60_000 };
const RX_NONE = 'sender: no valid version received';
const RX_UNREC = 'sender version not recorded';
const TX_NONE_SEND = 'receiver: no valid version received (at send)';
const TX_NONE_READ = 'receiver: no valid version received (from read report)';
const TX_NONE_END = 'receiver: no valid version received (from job end)';
const TX_UNREC = 'receiver version not recorded';
const OWN = ADDRESS.get(A); // owner/mac-a/claude-code
const BA = ADDRESS.get(B); // owner/mac-b/codex
const CA = ADDRESS.get(C); // owner/mac-c/orca
const MORE = (n) => `${n} more ${n === 1 ? 'entry' : 'entries'}; narrow the time with since and until`;

// 'YYYY-MM-DD HH:MM[:SS]' in UTC, as ms; and back, as log writes a time.
const at = (text) => Date.parse(`${text.replace(' ', 'T')}${text.length === 16 ? ':00' : ''}Z`);
const pad = (n) => String(n).padStart(2, '0');
const hm = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};
assert.equal(hm(NOW), '2027-01-15 08:01', 'the clock of the helpers');

// ------------------------------------------------------------ calling log

async function logOf(tools, args = {}, ctx = {}) {
  assert.equal(typeof tools.log, 'function', 'createTools must give the tool log');
  const out = await tools.log(args, ctx);
  assert.equal(typeof out?.text, 'string', `log answers with a text: ${JSON.stringify(out)}`);
  return out;
}

async function okLog(tools, args = {}, ctx = {}) {
  const out = await logOf(tools, args, ctx);
  assert.equal(out.status, 'ok', out.text);
  assert.ok(Array.isArray(out.entries), 'entries is a list');
  return out;
}

const lines = (out) => out.text.split('\n');
// The one line of the list that names `id`.
function lineOf(out, id) {
  const found = lines(out).filter((l) => l.split('  ')[2] === id);
  assert.equal(found.length, 1, `one line names ${id}:\n${out.text}`);
  return found[0];
}
const statusOf = (out, id) => lineOf(out, id).split('  |  ')[1];
const partsOf = (out, id) => statusOf(out, id).split('; ');
const idsOf = (out) => out.entries.map((e) => e.id);
const listLine = ({ time, direction, id, from, to, status, excerpt }) =>
  `${hm(time)}  ${direction}  ${id}  ${from} -> ${to}  |  ${status}  |  ${excerpt}`;

function neverDoneOrFailed(text, what) {
  assert.doesNotMatch(text, /\bdone\b/, `${what}: never says done`);
  assert.doesNotMatch(text, /\bfailed\b/, `${what}: never says failed`);
}

// The value of `name:` in the detail form.
function field(out, name) {
  const found = lines(out).filter((l) => l.startsWith(`${name}: `));
  assert.equal(found.length, 1, `one line ${name}:\n${out.text}`);
  return found[0].slice(name.length + 2);
}

// ------------------------------------------------------------ the receiving side

// A message from `from` to A that arrives through the real receive loop.
// kind: 'fyi' (byte wake 0), 'message' (1) or 'job' (2).
async function arrive(w, {
  from = B, fromBot = 'kq-b', toBot = 'kq', toChat = '', kind = 'message', body = 'please look at PR #4',
  created = NOW - MINUTE, id = freshId(), token = null, replyTo = `${ADDRESS.get(from)}/${fromBot}/home`,
} = {}) {
  const expires = created + WEEK - MINUTE;
  const m =
    kind === 'job'
      ? jobFrom({ from, id, fromBot, toBot, toChat, replyTo, body, created, expires })
      : makeMessage({
        kind: 'notice', from, id, created, expires, account: ACCOUNT.get(from), ackId: `ack-${hex(id)}`, token,
        payload: { fromBot, toBot, toChat, replyTo, wake: kind === 'message', body },
      });
  const [r] = await w.receive([m]);
  assert.equal(r.result, 'stored', `set-up: the ${kind} from ${ADDRESS.get(from)}/${fromBot} is stored (${r.reason})`);
  return m.idHex;
}

// What the receiving side's chat or page writes when a job starts (steps 5 and 7).
function recordStart(w, id, start, startAt) {
  w.store.db.prepare('UPDATE messages SET start = ?, start_at = ? WHERE message_id = ?').run(start, startAt, id);
}

// ------------------------------------------------------------ the sending side

// A notice sent with the real send tool from the chat that holds kq/home.
async function sent(w, { to = `${BA}/kq-b`, body = 'please look at PR #4', fyi = false, when = w.time.now, status = 'published' } = {}) {
  w.time.now = when;
  return (await w.send({ to, body, fyi }, { status })).messageId;
}

// A job sent to B from kq/home and published by the real publisher.
async function sentJob(w, { body = 'please run the checks on PR #4', when = w.time.now, publish = true, toBot = 'kq-b' } = {}) {
  w.time.now = when;
  const job = queueJob(w.store, { body, created: when, toBot });
  if (publish) await w.drain();
  return job.messageId;
}

async function readThere(w, id, when) {
  const [r] = await w.receive([readOf(id, { created: when })], { now: Math.max(w.time.now, when) });
  assert.equal(r.result, 'applied', `set-up: the read of ${id} is taken`);
}

async function endThere(w, id, { outcome = 'done', start = 'none', startAt = 0, result = '', when } = {}) {
  const [r] = await w.receive([endFrom(id, { outcome, start, startAt, result, created: when })], { now: Math.max(w.time.now, when) });
  assert.equal(r.result, 'applied', `set-up: the end of ${id} is taken (${r.reason})`);
}

// Every row of every table.
function dump(store) {
  const tables = store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all();
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      store.db.prepare(`SELECT * FROM "${name}"`).all().map((row) =>
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v])),
      ),
    ]),
  );
}

// ============================================================ the scenarios

test('Search by sender and time: every message from any name of an app since a day, and nothing else', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  const before = await arrive(w, { body: 'the day before', created: at('2027-01-13 23:59:59') });
  const first = await arrive(w, { body: 'at the first moment', created: at('2027-01-14 00:00') });
  const otherName = await arrive(w, { fromBot: 'qa', body: 'from another name', created: at('2027-01-14 12:00') });
  const job = await arrive(w, { kind: 'job', fromBot: 'ops', body: 'a job of that app', created: at('2027-01-15 07:00') });
  await arrive(w, { from: C, fromBot: 'ops', body: 'from another app', created: at('2027-01-14 13:00') });
  w.time.now = at('2027-01-14 14:00');
  await sent(w, { body: 'sent from here' });
  w.time.now = NOW;

  const out = await okLog(w.tools, { from: BA, since: '2027-01-14' });
  assert.deepEqual(idsOf(out), [job, otherName, first], 'every message from any name of that app since that day, newest first');
  assert.equal(out.more, 0);
  for (const e of out.entries) {
    assert.equal(e.direction, 'received');
    assert.ok(e.from.startsWith(`${BA}/`), e.from);
  }
  assert.deepEqual(out.entries.map((e) => e.from), [`${BA}/ops`, `${BA}/qa`, `${BA}/kq-b`]);
  assert.equal(lines(out).length, 3, `one line each, and no line for more:\n${out.text}`);
  assert.ok(!out.text.includes(before), 'not the one of the day before');

  const all = await okLog(w.tools, { from: BA });
  assert.deepEqual(idsOf(all), [job, otherName, first, before], 'without a time, all of them');
});

test('the sender filter takes whole parts only, a trailing slash counts for nothing, and a name narrows it', T, async (t) => {
  const D = peer(0xd1, 'owner/mac-bb/codex');
  const w = await world(t, { friends: [B, D] });
  const b1 = await arrive(w, { fromBot: 'kq-b', created: NOW - 3 * MINUTE });
  const b2 = await arrive(w, { fromBot: 'kq-bb', created: NOW - 2 * MINUTE });
  const d1 = await arrive(w, { from: D, fromBot: 'kq-b', created: NOW - MINUTE });

  assert.deepEqual(idsOf(await okLog(w.tools, { from: 'owner/mac-b' })), [b2, b1], 'owner/mac-b is not owner/mac-bb');
  assert.deepEqual(idsOf(await okLog(w.tools, { from: 'owner/mac-b/' })), [b2, b1], 'a trailing slash counts for nothing');
  assert.deepEqual(idsOf(await okLog(w.tools, { from: `${BA}/kq-b` })), [b1], 'the name kq-b is not kq-bb');
  assert.deepEqual(idsOf(await okLog(w.tools, { from: 'owner' })), [d1, b2, b1], 'a person');
  assert.deepEqual(idsOf(await okLog(w.tools, { from: 'owner/mac-bb/codex/kq-b' })), [d1]);
});

test('since and until: a date alone is the whole day, until HH:MM includes that whole minute, since HH:MM starts at it', T, async (t) => {
  const w = await world(t);
  const ids = {};
  for (const time of ['2027-01-13 23:59:59', '2027-01-14 00:00:00', '2027-01-14 11:59:59', '2027-01-14 12:00:00', '2027-01-14 12:00:59', '2027-01-14 12:01:00', '2027-01-14 23:59:59', '2027-01-15 00:00:00']) {
    ids[time] = await arrive(w, { created: at(time), body: `at ${time}` });
  }
  const of = (...times) => times.map((x) => ids[x]);
  assert.deepEqual(
    idsOf(await okLog(w.tools, { since: '2027-01-14', until: '2027-01-14' })),
    of('2027-01-14 23:59:59', '2027-01-14 12:01:00', '2027-01-14 12:00:59', '2027-01-14 12:00:00', '2027-01-14 11:59:59', '2027-01-14 00:00:00'),
    'that one day, to its last millisecond',
  );
  assert.deepEqual(
    idsOf(await okLog(w.tools, { until: '2027-01-14 12:00' })),
    of('2027-01-14 12:00:59', '2027-01-14 12:00:00', '2027-01-14 11:59:59', '2027-01-14 00:00:00', '2027-01-13 23:59:59'),
    'until 12:00 includes the whole minute',
  );
  assert.deepEqual(
    idsOf(await okLog(w.tools, { since: '2027-01-14 12:00', until: '2027-01-14 12:00' })),
    of('2027-01-14 12:00:59', '2027-01-14 12:00:00'),
    'one minute',
  );
  assert.deepEqual(idsOf(await okLog(w.tools, { since: '2027-01-15' })), of('2027-01-15 00:00:00'));
  assert.deepEqual(idsOf(await okLog(w.tools, { until: '2027-01-13' })), of('2027-01-13 23:59:59'));
});

test('to filters by the receiver: on the sending side the friend\'s name and chat, on the receiving side this app\'s name and chat', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  w.time.now = NOW;
  const toName = await sent(w, { to: `${BA}/kq-b`, when: NOW + 1 * MINUTE });
  const toChat = await sent(w, { to: `${BA}/kq-b/review`, when: NOW + 2 * MINUTE });
  const toLonger = await sent(w, { to: `${BA}/kq-bb`, when: NOW + 3 * MINUTE });
  const toC = await sent(w, { to: `${CA}/ops`, when: NOW + 4 * MINUTE });
  const inKq = await arrive(w, { toBot: 'kq', created: NOW - 3 * MINUTE });
  const inReview = await arrive(w, { toBot: 'kq', toChat: 'review', created: NOW - 2 * MINUTE });
  const inQa = await arrive(w, { toBot: 'qa', created: NOW - MINUTE });

  assert.deepEqual(idsOf(await okLog(w.tools, { to: `${BA}/kq-b` })), [toChat, toName], 'the name and its chats, not kq-bb');
  assert.deepEqual(idsOf(await okLog(w.tools, { to: `${BA}/kq-b/review/` })), [toChat]);
  assert.deepEqual(idsOf(await okLog(w.tools, { to: BA })), [toLonger, toChat, toName]);
  assert.deepEqual(idsOf(await okLog(w.tools, { to: CA })), [toC]);
  assert.deepEqual(idsOf(await okLog(w.tools, { to: `${OWN}/kq` })), [inReview, inKq], 'this app\'s name kq and its chats');
  assert.deepEqual(idsOf(await okLog(w.tools, { to: `${OWN}/kq/review` })), [inReview]);
  assert.deepEqual(idsOf(await okLog(w.tools, { to: OWN })), [inQa, inReview, inKq]);
  assert.deepEqual(idsOf(await okLog(w.tools, { from: `${OWN}/kq` })), [toC, toLonger, toChat, toName], 'from this app\'s own name: what it sent');
  assert.deepEqual(idsOf(await okLog(w.tools, { from: OWN, to: `${BA}/kq-b` })), [toChat, toName], 'both filters at once');
});

test('No end reported: a sent job that was read says when it was read and "no end reported", and never done or failed', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  const job = await sentJob(w, { when: NOW });
  await readThere(w, job, NOW + 2 * MINUTE);
  const out = await okLog(w.tools);
  assert.equal(statusOf(out, job), `job; read ${hm(NOW + 2 * MINUTE)}; no end reported; ${TX_NONE_READ}`);
  neverDoneOrFailed(out.text, 'the list');
  const detail = await okLog(w.tools, { id: job });
  assert.equal(field(detail, 'read'), `read ${hm(NOW + 2 * MINUTE)}`);
  assert.equal(field(detail, 'end'), 'no end reported');
  neverDoneOrFailed(detail.text, 'the detail');
});

test('a received job that was read, with no start recorded and no end, waits for the user', T, async (t) => {
  const w = await world(t);
  const job = await arrive(w, { kind: 'job', created: NOW - MINUTE });
  w.time.now = NOW + 5 * MINUTE;
  await w.inbox();
  assert.equal(messageRow(w.store, job).read_at, NOW + 5 * MINUTE, 'set-up: read by inbox');
  const out = await okLog(w.tools);
  assert.equal(statusOf(out, job), `job; read ${hm(NOW + 5 * MINUTE)}, waits for the user; no end reported; ${RX_NONE}`);
  neverDoneOrFailed(out.text, 'the list');
  const detail = await okLog(w.tools, { id: job });
  assert.equal(field(detail, 'read'), `read ${hm(NOW + 5 * MINUTE)}, waits for the user`);
  assert.equal(field(detail, 'end'), 'no end reported');
});

test('The friend was removed: jobs in both directions are still shown, the unread ones as never read, and inbox shows nothing of that friend', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  const out1 = await sentJob(w, { body: 'our job to them', when: NOW });
  const readBefore = await arrive(w, { kind: 'job', body: 'their job, read before', created: NOW - 2 * MINUTE });
  w.time.now = NOW + MINUTE;
  await w.inbox();
  const unread = await arrive(w, { kind: 'job', body: 'their job, never read', created: NOW });
  const unreadMessage = await arrive(w, { kind: 'message', body: 'their question, never read', created: NOW });
  w.time.now = NOW + 2 * MINUTE;
  const removed = await w.tools.friends({ action: 'remove', code: codeOf(B) });
  assert.equal(removed.status, 'removed', `set-up: ${removed.text}`);

  // B is set to ask, so reading B's job queued one notice that it waits to B
  // (step 5, 2026-12-25): a notice for information that this side sent.
  const waits = outboxOf(w.store, 'notice').filter((r) => r.payload.waitsFor === readBefore);
  assert.equal(waits.length, 1, 'set-up: one notice that the job waits');
  const waitsId = waits[0].payload.messageId;

  const out = await okLog(w.tools);
  assert.deepEqual(new Set(idsOf(out)), new Set([out1, readBefore, unread, unreadMessage, waitsId]), 'all four are still shown, and the notice that the job waits');
  assert.equal(partsOf(out, waitsId)[0], 'for information', 'the notice that the job waits is a notice for information sent from here');
  assert.equal(statusOf(out, out1), `job; sent; no end reported (the receiver was removed); ${TX_UNREC}`);
  const neverRead = partsOf(out, unread);
  assert.equal(neverRead[0], 'job');
  assert.equal(neverRead[1], 'never read, the sender was removed');
  assert.equal(neverRead[2], 'no end reported');
  assert.equal(neverRead.at(-1), RX_NONE);
  assert.equal(statusOf(out, unreadMessage), `message; never read, the sender was removed; ${RX_NONE}`);
  assert.equal(partsOf(out, readBefore)[1], `read ${hm(NOW + MINUTE)}, waits for the user`, 'one read before the removal keeps its time');
  for (const body of ['our job to them', 'their job, read before', 'their job, never read', 'their question, never read']) {
    assert.ok(out.text.includes(body), `its text is shown: ${body}`);
  }
  neverDoneOrFailed(out.text, 'the list');
  assert.equal((await w.inbox()).notices.length, 0, 'inbox shows nothing of that friend');
});

test('Who allowed the start, on the sending side: at once by the setting, a press, the user\'s word as reported by the receiving chat, and ended with no start, each with its time', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  const atOnce = await sentJob(w, { body: 'job one', when: NOW });
  const press = await sentJob(w, { body: 'job two', when: NOW + 1 * SECOND });
  const word = await sentJob(w, { body: 'job three', when: NOW + 2 * SECOND });
  const none = await sentJob(w, { body: 'job four', when: NOW + 3 * SECOND });
  for (const id of [atOnce, press, word, none]) await readThere(w, id, NOW + MINUTE);
  const since = NOW - DAY - HOUR;
  await endThere(w, atOnce, { outcome: 'done', start: 'at-once', startAt: since, result: 'green', when: NOW + 10 * MINUTE });
  await endThere(w, press, { outcome: 'failed', start: 'press', startAt: NOW + 2 * MINUTE, result: 'red', when: NOW + 11 * MINUTE });
  await endThere(w, word, { outcome: 'done', start: 'word', startAt: NOW + 3 * MINUTE, result: 'ok', when: NOW + 12 * MINUTE });
  await endThere(w, none, { outcome: 'refused', start: 'none', startAt: 0, result: 'the user said no', when: NOW + 13 * MINUTE });

  const out = await okLog(w.tools);
  const read = `read ${hm(NOW + MINUTE)}`;
  assert.equal(statusOf(out, atOnce), `job; ${read}; started at once by the setting, since ${hm(since)}; done ${hm(NOW + 10 * MINUTE)}; ${TX_NONE_END}`);
  assert.equal(statusOf(out, press), `job; ${read}; started by a press of the user, ${hm(NOW + 2 * MINUTE)}; failed ${hm(NOW + 11 * MINUTE)}; ${TX_NONE_END}`);
  assert.equal(statusOf(out, word), `job; ${read}; started by the user's word, as reported by the receiving chat, ${hm(NOW + 3 * MINUTE)}; done ${hm(NOW + 12 * MINUTE)}; ${TX_NONE_END}`);
  assert.equal(statusOf(out, none), `job; ${read}; no start recorded; refused ${hm(NOW + 13 * MINUTE)}; ${TX_NONE_END}`);
  assert.equal(out.entries.length, 4, 'the ends are no entries of their own');

  const detail = await okLog(w.tools, { id: word });
  assert.equal(field(detail, 'start'), `started by the user's word, as reported by the receiving chat, ${hm(NOW + 3 * MINUTE)}`);
  assert.equal(field(detail, 'end'), `done ${hm(NOW + 12 * MINUTE)}`);
});

test('Who allowed the start, on the receiving side: as the record holds it, with its time; an end with no start says so', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  w.mailroom = false;
  const atOnce = await arrive(w, { kind: 'job', body: 'job one', created: NOW - 4 * SECOND });
  const press = await arrive(w, { kind: 'job', body: 'job two', created: NOW - 3 * SECOND });
  const word = await arrive(w, { kind: 'job', body: 'job three', created: NOW - 2 * SECOND });
  const none = await arrive(w, { kind: 'job', body: 'job four', created: NOW - 1 * SECOND });
  const noTime = await arrive(w, { kind: 'job', body: 'job five', created: NOW });
  const since = NOW - DAY;
  w.time.now = NOW + MINUTE;
  for (let i = 0; i < 5; i += 1) await w.inbox(); // one message for each call
  for (const id of [atOnce, press, word, none, noTime]) assert.equal(messageRow(w.store, id).read_at, NOW + MINUTE, 'set-up: read');
  recordStart(w, atOnce, 'at-once', since);
  recordStart(w, press, 'press', NOW + 2 * MINUTE);
  recordStart(w, word, 'word', NOW + 3 * MINUTE);
  recordStart(w, noTime, 'press', null);
  w.time.now = NOW + 20 * MINUTE;
  const ended = await w.tools.send({ ends: none, outcome: 'refused', body: 'the user said no' }, { chat: KQ_HOME });
  assert.equal(ended.status, 'ended', `set-up: ${ended.text}`);
  w.time.now = NOW + 21 * MINUTE;
  assert.equal((await w.tools.send({ ends: press, outcome: 'done', body: 'all green' }, { chat: KQ_HOME })).status, 'ended', 'set-up: the job ends');

  const out = await okLog(w.tools);
  assert.equal(statusOf(out, atOnce), `job; read ${hm(NOW + MINUTE)}; started at once by the setting, since ${hm(since)}; no end reported; ${RX_NONE}`);
  assert.equal(statusOf(out, press), `job; read ${hm(NOW + MINUTE)}; started by a press of the user, ${hm(NOW + 2 * MINUTE)}; done ${hm(NOW + 21 * MINUTE)}; ${RX_NONE}`);
  assert.equal(statusOf(out, word), `job; read ${hm(NOW + MINUTE)}; started by the user's word, as reported by the receiving chat, ${hm(NOW + 3 * MINUTE)}; no end reported; ${RX_NONE}`);
  assert.equal(statusOf(out, none), `job; read ${hm(NOW + MINUTE)}; no start recorded; refused ${hm(NOW + 20 * MINUTE)}; ${RX_NONE}`);
  assert.equal(statusOf(out, noTime), `job; read ${hm(NOW + MINUTE)}; started by a press of the user, time not kept; no end reported; ${RX_NONE}`, 'a missing time is said to be unknown');
});

test('A store from before the update: 0.5.2\'s rows are shown with their texts, a read one says that the time was not kept', T, async (t) => {
  const s = scratch(t, 'log-052-');
  const file = path.join(s.dir, 'store.db');
  const old = new DatabaseSync(file);
  old.exec(SCHEMA_052);
  const idB = idText(B.id);
  const idC = idText(C.id);
  const removedAt = NOW - HOUR;
  old.prepare(`INSERT INTO friends (id, state, address, account_last_seen, owner_added_at, reports_reading) VALUES (?, 'friend', ?, ?, ?, 1)`).run(idB, BA, ACCOUNT_B, NOW - 9 * DAY);
  old.prepare(`INSERT INTO friends (id, state, owner_added_at, removed_at) VALUES (?, 'removed', NULL, ?)`).run(idC, removedAt);
  const id = (c) => c.repeat(32);
  const ins = old.prepare(`INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state)
    VALUES (?, 'notice', ?, ?, ?, 'kq', '', ?, ?, ?, ?, ?, 'none', ?, ?)`);
  ins.run(id('a'), idB, 'kq-b', `${BA}/kq-b`, `${BA}/kq-b`, 'a question read under 0.5.2', NOW - 5 * HOUR, NOW + DAY, ACCOUNT_B, 1, 'read');
  ins.run(id('b'), idB, 'kq-b', `${BA}/kq-b`, `${BA}/kq-b`, 'information not read yet', NOW - 4 * HOUR, NOW + DAY, ACCOUNT_B, 0, 'unread');
  ins.run(id('c'), idC, 'ops', `${CA}/ops`, `${CA}/ops`, 'from a friend that 0.5.2 removed', NOW - 3 * HOUR, NOW + DAY, 'c@example.com', 1, 'read');
  // from_address holds the sender's address with its name, as 0.5.2 writes it (its core/receive.js).
  // Rows of `send` under 0.5.2: the outbox payload and, for a notice that expects something, a row in sent.
  const payload = (messageId, to, toBot, body, created, fyi) =>
    JSON.stringify({ messageId, to: hex(to.id), fromBot: 'kq', toBot, toChat: '', replyTo: `${OWN}/kq`, fyi, wake: !fyi, body, created, expires: created + DAY });
  const out = old.prepare(`INSERT INTO outbox (request_id, kind, payload, status, result, created) VALUES (?, 'notice', ?, 'done', ?, ?)`);
  const published = (messageId) => JSON.stringify({ status: 'published', messageId });
  out.run('r1', payload(id('d'), B, 'kq-b', 'our question, read there', NOW - 2 * HOUR, false), published(id('d')), NOW - 2 * HOUR);
  out.run('r2', payload(id('e'), B, 'kq-b', 'our question, not read yet', NOW - 90 * MINUTE, false), published(id('e')), NOW - 90 * MINUTE);
  out.run('r3', payload(id('f'), C, 'ops', 'our question to the removed friend', NOW - 80 * MINUTE, false), published(id('f')), NOW - 80 * MINUTE);
  out.run('r4', payload(id('9'), B, 'kq-b', 'our information', NOW - 70 * MINUTE, true), published(id('9')), NOW - 70 * MINUTE);
  old.prepare(`INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat, due, state) VALUES (?, 'r1', ?, 'kq', '', NULL, 'read'), (?, 'r2', ?, 'kq', '', ?, 'waiting')`)
    .run(id('d'), idB, id('e'), idB, NOW + DAY);
  old.close();

  const store = openStore(file, { now: () => NOW });
  s.onCleanup(() => store.close());
  const tools = createTools({ store, identity: A, address: OWN, account: ACCOUNT_A, submitTimeoutMs: 200, pollMs: 10, clock: () => NOW, kick: () => {} });
  const log = await okLog(tools);
  assert.equal(log.entries.length, 7, log.text);
  for (const body of ['a question read under 0.5.2', 'information not read yet', 'from a friend that 0.5.2 removed', 'our question, read there', 'our question, not read yet', 'our question to the removed friend', 'our information']) {
    assert.ok(log.text.includes(body), `its text is shown: ${body}`);
  }
  assert.equal(statusOf(log, id('a')), `message; read, time not kept; ${RX_UNREC}`);
  assert.equal(statusOf(log, id('b')), `for information; unread; ${RX_UNREC}`);
  assert.equal(statusOf(log, id('c')), `message; not known whether it was read; the sender was removed; ${RX_UNREC}`);
  assert.equal(statusOf(log, id('d')), `message; read, time not kept; ${TX_UNREC}`);
  assert.equal(statusOf(log, id('e')), `message; sent; ${TX_UNREC}`);
  assert.equal(statusOf(log, id('f')), `message; sent; reading and end not known; ${TX_UNREC}`);
  assert.equal(statusOf(log, id('9')), `for information; sent; ${TX_UNREC}`);
  const a = log.entries.find((e) => e.id === id('a'));
  assert.deepEqual([a.direction, a.from, a.to, a.kind, a.time, a.body], ['received', `${BA}/kq-b`, `${OWN}/kq`, 'message', NOW - 5 * HOUR, 'a question read under 0.5.2']);
  const detail = await okLog(tools, { id: id('a') });
  assert.equal(field(detail, 'read'), 'read, time not kept');
  assert.ok(detail.text.includes('\n\nText:\n  a question read under 0.5.2'), detail.text);
});

// ============================================================ the rest of the requirement

test('newest first, the newest 50, and a line on how many more there are', T, async (t) => {
  const w = await world(t);
  const ids = [];
  for (let i = 0; i < 51; i += 1) ids.push(await arrive(w, { created: NOW - (60 - i) * MINUTE, body: `number ${i}` }));
  const newestFirst = [...ids].reverse();
  let out = await okLog(w.tools);
  assert.deepEqual(idsOf(out), newestFirst.slice(0, 50), 'the newest 50, newest first');
  assert.equal(out.more, 1);
  assert.equal(lines(out).length, 51, out.text);
  assert.equal(lines(out).at(-1), MORE(1));
  assert.equal(lines(out).at(-1), '1 more entry; narrow the time with since and until');

  ids.push(await arrive(w, { created: NOW - 5 * MINUTE, body: 'number 51' }));
  ids.push(await arrive(w, { created: NOW - 4 * MINUTE, body: 'number 52' }));
  out = await okLog(w.tools);
  assert.deepEqual(idsOf(out), [...ids].reverse().slice(0, 50));
  assert.equal(out.more, 3);
  assert.equal(lines(out).at(-1), '3 more entries; narrow the time with since and until');
  assert.equal(lines(out).filter((l) => l.includes('  received  ')).length, 50);

  const narrowed = await okLog(w.tools, { since: hm(NOW - 9 * MINUTE) }); // number 50 came at NOW - 10 minutes
  assert.equal(narrowed.more, 0);
  assert.deepEqual(idsOf(narrowed), [ids.at(-1), ids.at(-2)]);
  assert.equal(lines(narrowed).length, 2, 'no line for more when nothing more matched');
});

test('newest first holds across both sides, by the time each was sent', T, async (t) => {
  const w = await world(t);
  const r1 = await arrive(w, { created: NOW - 3 * MINUTE });
  w.time.now = NOW;
  const s1 = await sent(w, { when: NOW + MINUTE });
  w.time.now = NOW + 2 * MINUTE;
  const r2 = await arrive(w, { created: NOW + MINUTE + SECOND });
  const s2 = await sent(w, { when: NOW + 3 * MINUTE });
  w.time.now = NOW + 3 * MINUTE;
  assert.deepEqual(idsOf(await okLog(w.tools)), [s2, r2, s1, r1]);
});

test('nothing matched: the text is "no messages", with status ok', T, async (t) => {
  const w = await world(t);
  const empty = await okLog(w.tools);
  assert.deepEqual([empty.text, empty.entries, empty.more], ['no messages', [], 0]);
  await arrive(w);
  const none = await okLog(w.tools, { from: CA });
  assert.deepEqual([none.text, none.entries, none.more], ['no messages', [], 0]);
  const later = await okLog(w.tools, { since: '2027-02-01' });
  assert.equal(later.text, 'no messages');
});

test('the line of an entry: local time, direction, id, both addresses, the status, and the first 60 characters with whitespace folded', T, async (t) => {
  const w = await world(t);
  const long = `  first line\nsecond    line ${'x'.repeat(70)}\n`;
  const folded = `first line second line ${'x'.repeat(70)}`;
  const exactly60 = 'y'.repeat(60);
  const cut = await arrive(w, { body: long, created: at('2027-01-15 07:30:45') });
  const fits = await arrive(w, { kind: 'fyi', body: exactly60, fromBot: 'qa', toBot: 'kq', toChat: 'review', created: at('2027-01-15 07:40') });
  w.time.now = at('2027-01-15 07:50');
  const out1 = await sent(w, { to: `${BA}/kq-b/review`, body: 'tests pass, see the pull request' });
  w.time.now = NOW;
  const out = await okLog(w.tools);
  assert.equal(lineOf(out, cut), listLine({ time: at('2027-01-15 07:30'), direction: 'received', id: cut, from: `${BA}/kq-b`, to: `${OWN}/kq`, status: `message; unread; ${RX_NONE}`, excerpt: `${folded.slice(0, 60)}…` }));
  assert.equal(lineOf(out, fits), listLine({ time: at('2027-01-15 07:40'), direction: 'received', id: fits, from: `${BA}/qa`, to: `${OWN}/kq/review`, status: `for information; unread; ${RX_NONE}`, excerpt: exactly60 }));
  assert.equal(lineOf(out, out1), listLine({ time: at('2027-01-15 07:50'), direction: 'sent', id: out1, from: `${OWN}/kq`, to: `${BA}/kq-b/review`, status: `message; sent; ${TX_NONE_SEND}`, excerpt: 'tests pass, see the pull request' }));
  assert.equal(lines(out).length, 3);
});

test('each entry has id, direction, time, from, to, kind and body', T, async (t) => {
  const w = await world(t);
  const fyi = await arrive(w, { kind: 'fyi', body: 'for your information', created: NOW - 3 * MINUTE });
  const question = await arrive(w, { kind: 'message', body: 'a question', created: NOW - 2 * MINUTE });
  const job = await arrive(w, { kind: 'job', body: 'a job', created: NOW - MINUTE });
  w.time.now = NOW;
  const sentFyi = await sent(w, { body: 'our information', fyi: true, when: NOW + MINUTE });
  const sentQuestion = await sent(w, { body: 'our question', when: NOW + 2 * MINUTE });
  const sentJobId = await sentJob(w, { body: 'our job', when: NOW + 3 * MINUTE });
  const out = await okLog(w.tools);
  const pick = (e) => ({ id: e.id, direction: e.direction, time: e.time, from: e.from, to: e.to, kind: e.kind, body: e.body });
  assert.deepEqual(out.entries.map(pick), [
    { id: sentJobId, direction: 'sent', time: NOW + 3 * MINUTE, from: `${OWN}/kq`, to: `${BA}/kq-b`, kind: 'job', body: 'our job' },
    { id: sentQuestion, direction: 'sent', time: NOW + 2 * MINUTE, from: `${OWN}/kq`, to: `${BA}/kq-b`, kind: 'message', body: 'our question' },
    { id: sentFyi, direction: 'sent', time: NOW + MINUTE, from: `${OWN}/kq`, to: `${BA}/kq-b`, kind: 'fyi', body: 'our information' },
    { id: job, direction: 'received', time: NOW - MINUTE, from: `${BA}/kq-b`, to: `${OWN}/kq`, kind: 'job', body: 'a job' },
    { id: question, direction: 'received', time: NOW - 2 * MINUTE, from: `${BA}/kq-b`, to: `${OWN}/kq`, kind: 'message', body: 'a question' },
    { id: fyi, direction: 'received', time: NOW - 3 * MINUTE, from: `${BA}/kq-b`, to: `${OWN}/kq`, kind: 'fyi', body: 'for your information' },
  ]);
});

test('received messages: for information and expecting something, unread and read with the time', T, async (t) => {
  const w = await world(t);
  const fyi = await arrive(w, { kind: 'fyi', created: NOW - 4 * MINUTE });
  const question = await arrive(w, { kind: 'message', created: NOW - 3 * MINUTE });
  let out = await okLog(w.tools);
  assert.equal(statusOf(out, fyi), `for information; unread; ${RX_NONE}`);
  assert.equal(statusOf(out, question), `message; unread; ${RX_NONE}`);
  w.time.now = NOW + MINUTE;
  await w.inbox();
  w.time.now = NOW + 2 * MINUTE;
  await w.inbox();
  out = await okLog(w.tools);
  assert.equal(statusOf(out, fyi), `for information; read ${hm(NOW + MINUTE)}; ${RX_NONE}`);
  assert.equal(statusOf(out, question), `message; read ${hm(NOW + 2 * MINUTE)}; ${RX_NONE}`);
  const unreadJob = await arrive(w, { kind: 'job', created: NOW + MINUTE });
  out = await okLog(w.tools);
  assert.equal(statusOf(out, unreadJob), `job; unread; no end reported; ${RX_NONE}`);
});

test('the states of a sent job: not sent yet, not sent, outcome unknown, sent, read and when, reported as not read', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  w.mailroom = false;
  // The first one out is the only one whose time is over when the report is made.
  const reported = await sentJob(w, { body: 'nobody read it', when: NOW });
  const due = sentRowOf(w.store, reported).due;
  assert.equal(due, NOW + 30 * MINUTE, 'set-up: a due time for the report');
  const waiting = await sentJob(w, { body: 'not out yet', when: NOW + 1 * SECOND, publish: false });
  assert.equal(outboxOf(w.store, 'notice').find((r) => r.payload.messageId === waiting).status, 'pending', 'set-up: still in the outbox');
  let out = await okLog(w.tools);
  assert.equal(statusOf(out, waiting), `job; not sent yet; no end reported; ${TX_UNREC}`);
  await w.drain();

  w.google.fail = () => REFUSED_BY_GOOGLE();
  const refused = await sentJob(w, { body: 'refused by Google', when: NOW + 2 * SECOND });
  w.google.fail = () => NO_CLEAR_ANSWER();
  const unknown = await sentJob(w, { body: 'no clear answer', when: NOW + 3 * SECOND });
  w.google.fail = null;
  const resultOf = (id) => outboxOf(w.store, 'notice').find((r) => r.payload.messageId === id).result?.status;
  assert.equal(resultOf(refused), 'not-sent', 'set-up: Google refused it');
  assert.equal(resultOf(unknown), 'unknown', 'set-up: its outcome is not known');
  const out2 = await sentJob(w, { body: 'out, nothing heard', when: NOW + 4 * SECOND });
  const read = await sentJob(w, { body: 'read there', when: NOW + 5 * SECOND });
  await readThere(w, read, NOW + 2 * MINUTE);
  assert.equal(reportUnread(w.store, { since: due, now: due }), 1, 'set-up: one report');
  assert.equal(sentRowOf(w.store, reported).state, 'reported', 'set-up');

  out = await okLog(w.tools);
  assert.equal(statusOf(out, waiting), `job; sent; no end reported; ${TX_UNREC}`);
  assert.equal(statusOf(out, refused), `job; not sent; no end reported; ${TX_UNREC}`);
  assert.equal(statusOf(out, unknown), `job; outcome unknown; no end reported; ${TX_UNREC}`);
  assert.equal(statusOf(out, out2), `job; sent; no end reported; ${TX_UNREC}`);
  assert.equal(statusOf(out, read), `job; read ${hm(NOW + 2 * MINUTE)}; no end reported; ${TX_NONE_READ}`);
  assert.equal(statusOf(out, reported), `job; reported as not read; no end reported; ${TX_UNREC}`);
  neverDoneOrFailed(out.text, 'the list');
  assert.equal(out.entries.length, 6, 'the report is no entry of its own');
});

test('a sent message and a sent notice for information: their status parts', T, async (t) => {
  const w = await world(t);
  const fyi = await sent(w, { fyi: true, body: 'for information', when: NOW });
  const question = await sent(w, { body: 'a question', when: NOW + SECOND });
  const read = await sent(w, { body: 'a question read there', when: NOW + 2 * SECOND });
  await readThere(w, read, NOW + 3 * MINUTE);
  w.google.fail = () => REFUSED_BY_GOOGLE();
  const notOut = await sent(w, { body: 'refused', when: NOW + 3 * SECOND, status: 'not-sent' });
  const notOutFyi = await sent(w, { body: 'refused too', fyi: true, when: NOW + 4 * SECOND, status: 'not-sent' });
  w.google.fail = () => NO_CLEAR_ANSWER();
  const unknownFyi = await sent(w, { body: 'not known', fyi: true, when: NOW + 5 * SECOND, status: 'unknown' });
  w.google.fail = null;
  w.mailroom = false;
  const waitingFyi = await queueFyi(w, NOW + 6 * SECOND);
  const out = await okLog(w.tools);
  assert.equal(statusOf(out, fyi), `for information; sent; ${TX_NONE_SEND}`);
  assert.equal(statusOf(out, question), `message; sent; ${TX_NONE_SEND}`);
  assert.equal(statusOf(out, read), `message; read ${hm(NOW + 3 * MINUTE)}; ${TX_NONE_READ}`);
  assert.equal(statusOf(out, notOut), `message; not sent; ${TX_NONE_SEND}`);
  assert.equal(statusOf(out, notOutFyi), `for information; not sent; ${TX_NONE_SEND}`);
  assert.equal(statusOf(out, unknownFyi), `for information; outcome unknown; ${TX_NONE_SEND}`);
  assert.equal(statusOf(out, waitingFyi), `for information; not sent yet; ${TX_NONE_SEND}`);
});

// A notice for information that `send` wrote and no mailroom took yet.
function queueFyi(w, when) {
  w.time.now = when;
  const tools = w.toolsWith({ submitTimeoutMs: 0, kick: () => {} }); // no mailroom: answer queued, no wait
  return tools.send({ to: `${BA}/kq-b`, body: 'waits in the outbox', fyi: true }, { chat: KQ_HOME }).then((r) => r.messageId);
}

test('a job to a friend whose current card does not say jobs: as far as Heyfleet knows, its version cannot report one', T, async (t) => {
  const w = await world(t);
  // The card that world() stores says what this version says, jobs too since
  // step 5 (2026-12-25), so B gets a newer card that says long only.
  jobsCard(w.store, B, { now: NOW - HOUR, takes: 'long' });
  const job = await sentJob(w, { when: NOW });
  await readThere(w, job, NOW + MINUTE);
  const out = await okLog(w.tools);
  assert.equal(statusOf(out, job), `job; read ${hm(NOW + MINUTE)}; no end reported (as far as Heyfleet knows, its version cannot report one); ${TX_NONE_READ}`);
  jobsCard(w.store, B, { now: NOW });
  assert.equal(statusOf(await okLog(w.tools), job), `job; read ${hm(NOW + MINUTE)}; no end reported; ${TX_NONE_READ}`, 'once its card says jobs');
});

test('the end that arrives and the reports are no entries of their own, and nor is a read', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  const job = await sentJob(w, { when: NOW });
  await readThere(w, job, NOW + MINUTE);
  await endThere(w, job, { outcome: 'done', result: 'all green', when: NOW + 2 * MINUTE });
  assert.ok(messageRow(w.store, `end-${job}`), 'set-up: the end is a row in messages');
  const question = await sent(w, { body: 'unread there', when: NOW + 3 * MINUTE });
  const due = sentRowOf(w.store, question).due;
  reportUnread(w.store, { since: due, now: due });
  assert.ok(messageRow(w.store, `report-${question}`), 'set-up: the report is a row in messages');
  const out = await okLog(w.tools);
  assert.deepEqual(idsOf(out), [question, job]);
  assert.equal(statusOf(out, job), `job; read ${hm(NOW + MINUTE)}; no start recorded; done ${hm(NOW + 2 * MINUTE)}; ${TX_NONE_END}`);
  assert.equal(statusOf(out, question), `message; reported as not read; ${TX_NONE_SEND}`);
});

test('with an id: the whole record of that message, its text and result in full; the filters count for nothing', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  w.mailroom = false;
  const body = `line one of a long job ${'a'.repeat(100)}\nline two\n\nline four`;
  const job = await arrive(w, { kind: 'job', body, created: at('2027-01-15 07:00') });
  w.time.now = NOW + MINUTE;
  await w.inbox();
  recordStart(w, job, 'press', NOW + 2 * MINUTE);
  const result = `done, see the pull request\n${'b'.repeat(90)}`;
  w.time.now = NOW + 30 * MINUTE;
  assert.equal((await w.tools.send({ ends: job, outcome: 'done', body: result }, { chat: KQ_HOME })).status, 'ended', 'set-up: the job ends');

  const out = await okLog(w.tools, { id: job, from: 'nobody/nowhere/codex', since: '2030-01-01' });
  assert.equal(out.status, 'ok', out.text);
  assert.equal(out.entries.length, 1);
  assert.equal(out.entries[0].id, job);
  assert.equal(out.entries[0].body, body);
  assert.equal(field(out, 'direction'), 'received');
  assert.equal(field(out, 'id'), job);
  assert.equal(field(out, 'time'), '2027-01-15 07:00');
  assert.equal(field(out, 'from'), `${BA}/kq-b`);
  assert.equal(field(out, 'to'), `${OWN}/kq`);
  assert.equal(field(out, 'reply-to'), `${BA}/kq-b/home`);
  // The account with the outcome of its check, as inbox shows it (no token here: label only).
  assert.equal(field(out, 'account'), `${ACCOUNT_B} (label only)`);
  assert.equal(field(out, 'kind'), 'job');
  assert.equal(field(out, 'read'), `read ${hm(NOW + MINUTE)}`);
  assert.equal(field(out, 'start'), `started by a press of the user, ${hm(NOW + 2 * MINUTE)}`);
  assert.equal(field(out, 'end'), `done ${hm(NOW + 30 * MINUTE)}`);
  const indent = (text) => text.split('\n').map((l) => `  ${l}`).join('\n');
  assert.ok(out.text.includes(`\n\nText:\n${indent(body)}`), `the whole text, indented:\n${out.text}`);
  assert.ok(out.text.includes(`\n\nResult:\n${indent(result)}`), `the whole result, indented:\n${out.text}`);
  const order = ['direction:', 'id:', 'time:', 'from:', 'to:', 'reply-to:', 'account:', 'kind:', 'read:', 'start:', 'end:'].map((k) => lines(out).findIndex((l) => l.startsWith(k)));
  assert.deepEqual([...order].sort((x, y) => x - y), order, 'the fields in their order');
  assert.ok(lines(out).indexOf('Text:') > order.at(-1) && lines(out).indexOf('Result:') > lines(out).indexOf('Text:'));
});

test('with the id of a sent message: its detail, with the addresses of that time', T, async (t) => {
  const w = await world(t);
  const id = await sent(w, { to: `${BA}/kq-b/review`, body: 'tests pass\nsee the pull request', when: at('2027-01-15 08:30') });
  const out = await okLog(w.tools, { id });
  assert.equal(field(out, 'direction'), 'sent');
  assert.equal(field(out, 'id'), id);
  assert.equal(field(out, 'time'), '2027-01-15 08:30');
  assert.equal(field(out, 'from'), `${OWN}/kq`);
  assert.equal(field(out, 'to'), `${BA}/kq-b/review`);
  assert.equal(field(out, 'reply-to'), `${OWN}/kq/home`);
  assert.equal(field(out, 'kind'), 'message');
  assert.equal(field(out, 'read'), 'sent');
  assert.ok(out.text.endsWith('\n\nText:\n  tests pass\n  see the pull request') || out.text.includes('\n\nText:\n  tests pass\n  see the pull request\n'), out.text);
  assert.equal(lines(out).filter((l) => l.startsWith('start:') || l.startsWith('end:')).length, 0, 'start and end only for a job');
});

test('the addresses of a sent message stay as they were at sending time, when this app or the friend moves later', T, async (t) => {
  const w = await world(t);
  const id = await sent(w, { when: NOW });
  w.store.db.prepare('UPDATE friends SET address = ? WHERE id = ?').run('owner/mac-b2/codex', idText(B.id));
  const moved = w.toolsWith({ address: 'owner/mac-a2/claude-code' });
  const out = await okLog(moved);
  const [entry] = out.entries;
  assert.equal(entry.from, `${OWN}/kq`);
  assert.equal(entry.to, `${BA}/kq-b`);
  assert.equal(lineOf(out, id).split('  ')[3], `${OWN}/kq -> ${BA}/kq-b`);
});

test('log changes nothing in the store: no row, no column, no read mark, no read queued', T, async (t) => {
  const w = await world(t);
  jobsCard(w.store, B);
  const job = await sentJob(w, { when: NOW });
  await readThere(w, job, NOW + MINUTE);
  await endThere(w, job, { outcome: 'done', result: 'green', when: NOW + 2 * MINUTE });
  await sent(w, { when: NOW + 3 * MINUTE });
  const unread = await arrive(w, { kind: 'message', created: NOW });
  const unreadJob = await arrive(w, { kind: 'job', created: NOW });
  w.mailroom = false;
  const before = dump(w.store);
  const outboxBefore = w.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n;
  w.time.now = NOW + HOUR;
  await okLog(w.tools);
  await okLog(w.tools, {}, { chat: KQ_HOME });
  await okLog(w.tools, { id: unread }, { chat: KQ_HOME });
  await okLog(w.tools, { id: unreadJob }, { chat: KQ_HOME });
  await okLog(w.tools, { id: job });
  await okLog(w.tools, { from: BA, since: '2027-01-01', until: '2027-12-31' });
  await logOf(w.tools, { since: 'yesterday' });
  await logOf(w.tools, { id: 'f'.repeat(32) });
  assert.deepEqual(dump(w.store), before, 'every table, whole, as it was');
  assert.equal(w.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n, outboxBefore, 'no outbox row');
  assert.equal(messageRow(w.store, unread).state, 'unread');
  assert.equal(messageRow(w.store, unreadJob).read_at, null);
});

test('log works with no mailroom and no Google, and for any caller: a named chat, a chat with no name, a worker', T, async (t) => {
  const w = await world(t);
  await sent(w, { when: NOW });
  await arrive(w, { toBot: 'qa', created: NOW - MINUTE });
  await arrive(w, { toBot: 'kq', toChat: 'review', created: NOW - 2 * MINUTE });
  let kicks = 0;
  const offline = createTools({
    store: w.store, identity: A, address: OWN, account: ACCOUNT_A, submitTimeoutMs: 50, pollMs: 5, clock: () => NOW + MINUTE,
    kick: () => {
      kicks += 1;
      throw new Error('no mailroom here');
    },
  });
  const named = await okLog(offline, {}, { chat: KQ_HOME });
  assert.equal(named.entries.length, 3);
  for (const ctx of [{}, { chat: 'chat-with-no-name' }, { chat: KQ_HOME, worker: true }, { worker: true }]) {
    const out = await okLog(offline, {}, ctx);
    assert.deepEqual([out.text, out.entries, out.more], [named.text, named.entries, named.more], JSON.stringify(ctx));
  }
  const noArgs = await offline.log();
  assert.equal(noArgs.text, named.text, 'with no arguments at all');
  assert.equal(kicks, 0, 'no mailroom is asked');
  assert.equal(w.google.messages.filter((m) => m.attributes.k !== 'notice').length, 0, 'nothing more went to Google');
});

test('the text of log holds no key, no token and no friend code', T, async (t) => {
  const w = await world(t, { friends: [B, C] });
  jobsCard(w.store, B);
  const created = NOW - MINUTE;
  let token = null;
  const id = freshId();
  const m = makeMessage({
    kind: 'notice', from: B, id, created, expires: created + DAY, account: ACCOUNT_B, ackId: `ack-${hex(id)}`,
    payload: { fromBot: 'kq-b', toBot: 'kq', toChat: '', replyTo: `${BA}/kq-b/home`, wake: true, body: 'signed with a token' },
    token: (signed) => (token = makeToken({ signed, email: ACCOUNT_B, iatMs: created })),
  });
  const [r] = await w.receive([m]);
  assert.equal(r.result, 'stored', `set-up: ${r.reason}`);
  assert.ok(token, 'set-up: the notice carried a token');
  const job = await sentJob(w, { when: NOW });
  await endThere(w, job, { outcome: 'done', result: 'ok', when: NOW + MINUTE });
  await sent(w, { to: `${CA}/ops`, when: NOW + 2 * MINUTE });
  const texts = [(await okLog(w.tools)).text, (await okLog(w.tools, { id: m.idHex })).text, (await okLog(w.tools, { id: job })).text];
  const secrets = [
    ...secretsOf(A), ...secretsOf(B), ...secretsOf(C),
    codeOf(A), codeOf(B), codeOf(C), codeOf(A).toLowerCase(), codeOf(B).toLowerCase(),
    token, ...token.split('.').filter((p) => p.length > 20),
  ];
  for (const text of texts) {
    for (const secret of secrets) assert.ok(!text.includes(secret), 'log shows no key, no token and no friend code');
  }
});

test('refused: since and until in another form, and an id that is not in the record', T, async (t) => {
  const w = await world(t);
  const id = await arrive(w);
  for (const since of ['yesterday', '2027-1-14', '2027-01-14T10:00', '2027-01-14 10', '2027-13-01', '14.01.2027', '2027-01-14 10:00:00']) {
    const out = await logOf(w.tools, { since });
    assert.equal(out.status, 'refused', `since ${JSON.stringify(since)}: ${out.text}`);
    assert.ok(out.text.startsWith('refused: since must be'), out.text);
  }
  for (const until of ['tomorrow', '2027/01/14', '2027-01-14 25:00']) {
    const out = await logOf(w.tools, { until });
    assert.equal(out.status, 'refused', `until ${JSON.stringify(until)}: ${out.text}`);
    assert.ok(out.text.startsWith('refused: until must be'), out.text);
  }
  for (const unknown of ['f'.repeat(32), id.replace(/^./, (c) => (c === '0' ? '1' : '0'))]) {
    const out = await logOf(w.tools, { id: unknown });
    assert.equal(out.status, 'refused', out.text);
    assert.ok(out.text.startsWith('refused: no message with that id'), out.text);
  }
  assert.equal((await logOf(w.tools, { id })).status, 'ok', 'the id that is in the record');
});

// ============================================================ after the review (2026-12-25)
// design.md decisions 51 and 52: log reads in one read transaction and takes
// no write lock; a retried notice is one entry, and an attempt whose outcome is
// unknown keeps it "outcome unknown".

test('log takes no write lock: while another connection holds BEGIN IMMEDIATE on store.db, log and log with an id answer at once, and the other connection commits', T, async (t) => {
  const w = await world(t);
  const id = await arrive(w, { body: 'while the store is locked' });
  await sent(w, { when: NOW });
  w.mailroom = false;
  const other = new DatabaseSync(w.file, { timeout: 100 });
  t.after(() => {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  });
  other.exec('BEGIN IMMEDIATE');
  other.prepare(`INSERT INTO state (key, value) VALUES ('log-test-lock', 'held')`).run();
  // "At once" is checked without a clock: after the call only promise steps run,
  // so an answer that needs a timer, I/O or another turn of the event loop is not
  // there yet; a wait that blocks the thread goes through Atomics.wait. A write
  // fails while the lock is held, so the reader is set not to wait for it, and
  // SQLite is asked to report each operation that is not a read: a write that is
  // tried and given up, its error caught, is seen as well. A report does not
  // tell what kind a transaction is, so that is read in the statements.
  w.store.db.exec('PRAGMA busy_timeout = 0');
  const statements = [];
  for (const name of ['exec', 'prepare']) {
    const run = w.store.db[name].bind(w.store.db);
    t.mock.method(w.store.db, name, (sql) => {
      statements.push(sql);
      return run(sql);
    });
  }
  const readOnly = new Set(['SELECT', 'READ', 'FUNCTION', 'RECURSIVE', 'TRANSACTION', 'SAVEPOINT']
    .map((name) => constants[`SQLITE_${name}`]));
  const operations = [];
  w.store.db.setAuthorizer((action, on) => {
    operations.push({ action, on });
    return constants.SQLITE_OK;
  });
  const blocking = t.mock.method(Atomics, 'wait');
  for (const args of [{}, { id }]) {
    let out = null;
    let failure = null;
    okLog(w.tools, args).then((value) => { out = value; }, (error) => { failure = error; });
    for (let i = 0; i < 100; i += 1) await null;
    assert.ifError(failure);
    assert.ok(out, `log ${JSON.stringify(args)} answers at once while another connection writes`);
    assert.ok(out.text.includes('while the store is locked'), out.text);
  }
  w.store.db.setAuthorizer(null);
  assert.equal(blocking.mock.callCount(), 0, 'log does not block the thread to wait');
  assert.ok(statements.length > 0, 'set-up: the statements of log are seen');
  const writes = /\bBEGIN\s+(IMMEDIATE|EXCLUSIVE)\b|^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;
  assert.deepEqual(statements.filter((sql) => writes.test(sql)), [], 'log asks for no write lock');
  assert.ok(operations.some(({ action }) => action === constants.SQLITE_READ), 'set-up: the operations of log are reported');
  assert.deepEqual(operations.filter(({ action }) => !readOnly.has(action)), [], 'log tries no write');
  other.exec('COMMIT');
  assert.equal(w.store.db.prepare(`SELECT value FROM state WHERE key = 'log-test-lock'`).get()?.value, 'held', 'the other connection committed');
});

// A notice that send writes, then one retry of it with the same id; Google
// answers each publish as `first` and `then` say (null: published).
async function retried(w, { fyi = false, first, then, before = () => {}, secondRow = null }) {
  const statusOf = (fail) => (fail === REFUSED_BY_GOOGLE ? 'not-sent' : fail === NO_CLEAR_ANSWER ? 'unknown' : 'published');
  w.google.fail = first;
  const out = await w.tools.send({ to: `${BA}/kq-b`, body: `retried, ${fyi ? 'fyi' : 'message'}`, fyi }, { chat: KQ_HOME });
  assert.equal(out.status, statusOf(first), `set-up: the first attempt (${out.text})`);
  before(out.messageId);
  w.google.fail = then;
  const again = await w.tools.send({ retry: out.messageId }, { chat: KQ_HOME });
  if (!secondRow) assert.equal(again.status, statusOf(then), `set-up: the retry (${again.text})`);
  w.google.fail = null;
  const rows = outboxOf(w.store, 'notice').filter((r) => r.payload.messageId === out.messageId);
  assert.equal(rows.length, 2, 'set-up: the retry queued a second outbox row with the same id');
  if (secondRow) {
    // After an attempt that may have reached Google the publisher itself says
    // unknown again; the second row gets the result of a refusal by hand, as
    // the publisher writes one.
    w.store.db.prepare('UPDATE outbox SET result = ? WHERE request_id = ?').run(JSON.stringify(secondRow), rows[1].request_id);
    assert.equal(outboxOf(w.store, 'notice').find((r) => r.request_id === rows[1].request_id).status, 'done', 'set-up: the second row is done');
  }
  return out.messageId;
}

test('a retried notice is one entry: not sent then published says sent, unknown then not sent says outcome unknown, both not sent says not sent', T, async (t) => {
  const w = await world(t);
  const cases = [
    { fyi: true, first: REFUSED_BY_GOOGLE, then: null, want: 'for information; sent' },
    { fyi: false, first: REFUSED_BY_GOOGLE, then: null, want: 'message; sent' },
    { fyi: true, first: NO_CLEAR_ANSWER, then: REFUSED_BY_GOOGLE, secondRow: { status: 'not-sent', reason: 'Google refused it (HTTP 403)' }, want: 'for information; outcome unknown' },
    { fyi: false, first: NO_CLEAR_ANSWER, then: REFUSED_BY_GOOGLE, secondRow: { status: 'not-sent', reason: 'Google refused it (HTTP 403)' }, want: 'message; outcome unknown' },
    { fyi: true, first: REFUSED_BY_GOOGLE, then: REFUSED_BY_GOOGLE, want: 'for information; not sent' },
    { fyi: false, first: REFUSED_BY_GOOGLE, then: REFUSED_BY_GOOGLE, want: 'message; not sent' },
    // A first row that holds no result at all, as an older build could leave it: its outcome is not known.
    {
      fyi: true, first: REFUSED_BY_GOOGLE, then: REFUSED_BY_GOOGLE, want: 'for information; outcome unknown',
      before: (id) => w.store.db.prepare(`UPDATE outbox SET result = NULL WHERE kind = 'notice' AND json_extract(payload, '$.messageId') = ?`).run(id),
    },
  ];
  const ids = [];
  for (const c of cases) {
    w.time.now += SECOND;
    ids.push(await retried(w, c));
  }
  const out = await okLog(w.tools);
  assert.equal(out.entries.length, cases.length, `one entry for each message id:\n${out.text}`);
  assert.equal(lines(out).length, cases.length, out.text);
  cases.forEach((c, i) => assert.equal(statusOf(out, ids[i]), `${c.want}; ${TX_NONE_SEND}`, `case ${i + 1}`));
  for (const [i, c] of cases.entries()) {
    const detail = await okLog(w.tools, { id: ids[i] });
    assert.equal(detail.entries.length, 1);
    assert.equal(field(detail, 'read'), c.want.split('; ')[1], `case ${i + 1}, by its id`);
  }
});
