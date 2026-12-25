// Heyfleet tells the sender once that a job waits (step 5 of the change
// hand-over-jobs-with-trust-per-friend): at the first reading of a job that
// waits for the user, one notice for information is queued to the job's
// reply-to in the same transaction, and the mailroom publishes it, tries again
// with the same message id after a failure, and drops it when the job started or
// ended before it went out.
// Written from the requirement and the public interface, not from the code:
// spec message-delivery "The sender is told once that a job waits" (all its
// scenarios), "A job starts at once only when its sender is set to start at
// once" (the sentence that is left out); design.md of the change, decision 22.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { removeFriend } from '../../core/friends.js';
import { A, B, C, NOW, SECOND, MINUTE, HOUR, DAY, WEEK, ADDRESS, hex } from './helpers/messages.js';
import { peer, putCard, addOn } from './helpers/peers.js';
import { world, KQ_HOME, KQ_REVIEW, NO_CLEAR_ANSWER, REFUSED_BY_GOOGLE } from './helpers/read-report.js';
import { enqueue } from '../../core/outbox.js';
import { jobFrom, jobsCard, opened, messageRow, outboxOf } from './helpers/ends.js';
import { JOB_WAITS_TOLD, JOB_WAITS } from './helpers/answers.js';

const T = { timeout: 30_000 };
const HOLDS = [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review']];
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const waitsBody = (id, app, chat) => `Your job ${id} waits for the user's answer there, in ${app}, in the chat ${chat}.`;

// A's world with no mailroom; `address` is the own address of the tools (its
// third part names the app).
async function receiver(t, { friends = [B, C], address = ADDRESS.get(A) } = {}) {
  const w = await world(t, { friends, holds: HOLDS });
  w.mailroom = false;
  w.kicked = [];
  w.tools = w.toolsWith({ address, kick: (id) => w.kicked.push(id) });
  w.read = (args = {}, chat = KQ_HOME) => w.tools.inbox(args, { chat });
  w.arrive = async (opts = {}) => {
    const job = jobFrom(opts);
    const [result] = await w.receive([job]);
    assert.equal(result.result, 'stored', `set-up: the job is stored (${result.reason})`);
    return job.idHex;
  };
  w.waits = (id) => outboxOf(w.store, 'notice').filter((r) => r.payload.waitsFor === id);
  w.published = () => w.google.messages.filter((m) => m.attributes.k === 'notice');
  return w;
}

test('The sender hears that the job waits: one notice for information to the job\'s reply-to, from the chat that read it, naming the job, the app and the chat', T, async (t) => {
  const w = await receiver(t, { address: 'owner/mac-a/codex' });
  const id = await w.arrive();
  w.time.now = NOW + MINUTE;
  const out = await w.read();
  assert.equal(out.text.split('\n')[1], JOB_WAITS_TOLD);
  const [row] = w.waits(id);
  assert.ok(row, 'one notice is queued');
  assert.equal(row.kind, 'notice');
  assert.equal(row.status, 'pending');
  assert.deepEqual(pick(row.payload, ['to', 'toBot', 'toChat', 'fromBot', 'replyTo', 'fyi', 'wake', 'body', 'waitsFor']), {
    to: hex(B.id),
    toBot: 'kq-b',
    toChat: 'home',
    fromBot: 'kq',
    replyTo: 'owner/mac-a/codex/kq/home',
    fyi: true,
    wake: false,
    body: waitsBody(id, 'Codex', 'owner/mac-a/codex/kq/home'),
    waitsFor: id,
  });
  assert.equal(row.payload.job, undefined, 'it is no job');
  assert.ok(w.kicked.includes(row.request_id), 'inbox kicks the mailroom for it');
  assert.equal(outboxOf(w.store, 'notice').length, 1, 'nothing else');
});

test('the notice names the app by its display name, and the chat by its full address, also for a named chat', T, async (t) => {
  for (const [harness, app] of [['codex', 'Codex'], ['orca', 'Orca'], ['antigravity', 'Antigravity'], ['copilot', 'GitHub Copilot']]) {
    const w = await receiver(t, { address: `owner/mac-a/${harness}` });
    const id = await w.arrive({ toChat: 'review' });
    await w.read({}, KQ_REVIEW);
    assert.equal(w.waits(id)[0]?.payload.body, waitsBody(id, app, `owner/mac-a/${harness}/kq/review`), harness);
    assert.equal(w.waits(id)[0]?.payload.replyTo, `owner/mac-a/${harness}/kq/review`, harness);
  }
});

// The interface names the app "Claude Code"; the existing display names of
// core/pubsub.js call the desktop app "Claude". Either names the app.
test('in Claude Code the notice names Claude Code', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive();
  await w.read();
  const body = w.waits(id)[0]?.payload.body;
  assert.ok(
    [waitsBody(id, 'Claude Code', 'owner/mac-a/claude-code/kq/home'), waitsBody(id, 'Claude', 'owner/mac-a/claude-code/kq/home')].includes(body),
    body,
  );
});

test('a reading again queues no second notice, and Heyfleet does not repeat that it tells the sender', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive();
  await w.read();
  w.time.now = NOW + MINUTE;
  const again = await w.read({ id });
  assert.equal(again.text.split('\n')[1], JOB_WAITS);
  assert.equal(w.waits(id).length, 1);
});

test('the reply-to in another app of a friend: the notice goes there', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive({ replyTo: `${ADDRESS.get(C)}/ops/review` });
  const out = await w.read();
  assert.equal(out.text.split('\n')[1], JOB_WAITS_TOLD);
  assert.deepEqual(pick(w.waits(id)[0].payload, ['to', 'toBot', 'toChat']), { to: hex(C.id), toBot: 'ops', toChat: 'review' });
});

test('Reply-to is no friend: the reading works, no notice is queued, and the answer leaves out the sentence that Heyfleet tells the sender', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive({ replyTo: 'owner/mac-z/codex/kq-b/home' });
  const out = await w.read();
  assert.equal(out.status, 'ok');
  assert.equal(out.text.split('\n')[1], JOB_WAITS);
  assert.deepEqual(w.waits(id), []);
  assert.deepEqual(outboxOf(w.store, 'notice'), []);
  assert.equal(messageRow(w.store, id).read_at, NOW, 'read all the same');
});

test('a reply-to that cannot be told (a peer added but not confirmed): no notice, and no sentence', T, async (t) => {
  const half = peer(0x74, 'owner/mac-h/codex');
  const w = await receiver(t);
  putCard(w.store, half);
  addOn(w.store, A, half);
  const id = await w.arrive({ replyTo: 'owner/mac-h/codex/x/home' });
  const out = await w.read();
  assert.equal(out.text.split('\n')[1], JOB_WAITS);
  assert.deepEqual(w.waits(id), []);
});

test('No notice for a job that starts at once', T, async (t) => {
  const w = await receiver(t);
  await w.tools.friends({ action: 'jobs', address: ADDRESS.get(C), start: 'at-once' });
  await w.arrive({ from: C, replyTo: `${ADDRESS.get(C)}/ops/home`, created: NOW - 2 * SECOND });
  await w.read();
  assert.deepEqual(outboxOf(w.store, 'notice'), []);
});

// ------------------------------------------------------------ the mailroom

test('the mailroom publishes it as a notice for information, byte wake 0, from the reading chat to the job\'s reply-to', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive();
  await w.read();
  await w.drain();
  const [published] = w.published();
  assert.ok(published, 'published');
  const { message } = opened(published, B);
  assert.deepEqual(pick(message.payload, ['fromBot', 'toBot', 'toChat', 'replyTo', 'wake']), {
    fromBot: 'kq', toBot: 'kq-b', toChat: 'home', replyTo: `${ADDRESS.get(A)}/kq/home`, wake: false,
  });
  assert.notEqual(message.payload.job, true);
  assert.equal(hex(message.id), w.waits(id)[0].payload.messageId);
  assert.equal(w.waits(id)[0].status, 'done');
  assert.equal(w.waits(id)[0].result.status, 'published');
});

for (const [what, failure] of [['outcome unknown', NO_CLEAR_ANSWER], ['refused by Google', REFUSED_BY_GOOGLE]]) {
  test(`when publishing fails (${what}), the row stays and the next try uses the same message id`, T, async (t) => {
    const w = await receiver(t);
    const id = await w.arrive();
    await w.read();
    let fails = 1;
    w.google.fail = (k) => (k === 'notice' && fails-- > 0 ? failure() : null);
    await w.drain();
    assert.equal(w.waits(id)[0].status, 'pending', 'tried again later');
    w.time.now = NOW + 10 * MINUTE;
    await w.drain();
    const ids = w.published().map((m) => hex(opened(m, B).message.id));
    assert.deepEqual(ids, [w.waits(id)[0].payload.messageId, w.waits(id)[0].payload.messageId]);
    assert.equal(w.waits(id)[0].status, 'done');
    assert.equal(w.waits(id)[0].result.status, 'published');
  });
}

test('Started before the notice went out: the first try fails, the user starts the job, and the notice is dropped with nothing sent', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive();
  await w.read();
  w.google.fail = (k) => (k === 'notice' ? NO_CLEAR_ANSWER() : null);
  await w.drain();
  assert.equal(w.published().length, 1, 'set-up: one try');
  w.google.fail = null;
  w.time.now = NOW + MINUTE;
  assert.equal((await w.read({ start: id })).status, 'ok', 'set-up: started by the word');
  w.time.now = NOW + 10 * MINUTE;
  await w.drain();
  assert.equal(w.published().length, 1, 'nothing more is sent');
  assert.equal(w.waits(id)[0].status, 'done');
  assert.deepEqual(w.waits(id)[0].result, { status: 'cancelled' });
});

test('a job that ended before the notice went out: the notice is dropped, and only the end goes', T, async (t) => {
  const w = await receiver(t);
  jobsCard(w.store, B);
  const id = await w.arrive();
  await w.read();
  w.time.now = NOW + MINUTE;
  assert.equal((await w.tools.send({ ends: id, outcome: 'refused' }, { chat: KQ_HOME })).status, 'ended');
  await w.drain();
  assert.deepEqual(w.published(), [], 'no notice is sent');
  assert.deepEqual(w.waits(id)[0].result, { status: 'cancelled' });
  assert.equal(w.google.messages.filter((m) => m.attributes.k === 'end').length, 1);
});

test('the receiver is no longer a friend: the notice is not tried again, and nothing is sent', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive();
  await w.read();
  w.google.fail = (k) => (k === 'notice' ? NO_CLEAR_ANSWER() : null);
  await w.drain();
  w.google.fail = null;
  removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
  w.time.now = NOW + 2 * MINUTE;
  await w.drain();
  assert.equal(w.published().length, 1, 'only the first try');
  assert.notEqual(w.waits(id)[0].status, 'pending');
});

test('a notice that could not go out before it expired is not sent any more', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive();
  await w.read();
  w.google.fail = (k) => (k === 'notice' ? NO_CLEAR_ANSWER() : null);
  await w.drain();
  w.google.fail = null;
  w.time.now = NOW + WEEK + DAY;
  await w.drain();
  assert.equal(w.published().length, 1, 'only the first try');
  assert.notEqual(w.waits(id)[0].status, 'pending');
});

test('a notice that a job waits is published once, whatever the mailroom does later', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive();
  await w.read();
  await w.drain();
  w.time.now = NOW + HOUR;
  await w.read({ id });
  await w.drain();
  assert.equal(w.published().length, 1);
  assert.equal(w.waits(id).length, 1);
});

// ------------------------------------------------------------ the publisher alone

// A notice that a job waits, written into the outbox by hand as the interface
// names it (a notice for information with `waitsFor`), for a job that this side
// read and that has no start: the publisher alone, apart from inbox.
function waitsRow(w, id, { created = w.time.now } = {}) {
  w.store.db.prepare(`UPDATE messages SET state = 'read', read_at = ? WHERE message_id = ?`).run(created, id);
  const payload = {
    messageId: 'ab'.repeat(16),
    to: hex(B.id),
    fromBot: 'kq',
    toBot: 'kq-b',
    toChat: 'home',
    replyTo: `${ADDRESS.get(A)}/kq/home`,
    fyi: true,
    wake: false,
    body: waitsBody(id, 'Claude Code', `${ADDRESS.get(A)}/kq/home`),
    created,
    expires: created + WEEK,
    waitsFor: id,
  };
  return enqueue(w.store, { kind: 'notice', payload, now: created });
}
const rowOf = (w, requestId) => outboxOf(w.store, 'notice').find((r) => r.request_id === requestId);

test('the publisher keeps a notice that a job waits after a failed try, and sends it again with the same message id', T, async (t) => {
  const w = await receiver(t);
  const id = await w.arrive();
  const requestId = waitsRow(w, id);
  w.google.fail = (k) => (k === 'notice' ? REFUSED_BY_GOOGLE() : null);
  await w.drain();
  assert.equal(rowOf(w, requestId).status, 'pending', 'it stays for another try');
  w.google.fail = null;
  w.time.now = NOW + MINUTE;
  await w.drain();
  assert.deepEqual(w.published().map((m) => hex(opened(m, B).message.id)), ['ab'.repeat(16), 'ab'.repeat(16)]);
  assert.equal(rowOf(w, requestId).result.status, 'published');
});

test('the publisher drops a notice that a job waits, with nothing sent, when its job has a start or has ended', T, async (t) => {
  const w = await receiver(t);
  for (const [column, value] of [['start', 'word'], ['ended', 'done']]) {
    const id = await w.arrive();
    const requestId = waitsRow(w, id);
    w.store.db.prepare(`UPDATE messages SET ${column} = ?, ${column}_at = ? WHERE message_id = ?`).run(value, NOW, id);
    const before = w.published().length;
    await w.drain();
    assert.equal(w.published().length, before, `${column}: nothing sent`);
    assert.deepEqual([rowOf(w, requestId).status, rowOf(w, requestId).result], ['done', { status: 'cancelled' }], column);
  }
});
