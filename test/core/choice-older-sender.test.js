// "Do not" on a job whose sender stepped back to an older version (step 7 of
// the change hand-over-jobs-with-trust-per-friend, after the review of
// 2026-12-25): its card has no `jobs`, so the press queues a notice for
// information that begins with the outcome instead of an `end`, as `send` with
// `ends` does. Nobody waits for that notice with its id, so it is tried again
// after a transient failure until it expires, as the notice that a job waits
// is; a notice sent by `send` finishes as today.
// Written from the requirement and the interface, not from the code: spec
// chat-views "The choice in the chat that got a job" ("Do not" ends the job as
// refused as `send` with `ends` would; the end goes to the sender);
// message-delivery "The end of a job travels back" (the sender stepped back to
// an older version); design.md decisions 17, 22, 49.
//
// A's store, tools and publisher run with a fake Google (helpers/read-report.js
// world()); B's newest card says `long` only.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PubSubError } from '../../core/pubsub.js';
import { B, C, NOW, MINUTE, HOUR, hex } from './helpers/messages.js';
import { world, KQ_HOME, KQ_REVIEW } from './helpers/read-report.js';
import { jobFrom, jobsCard, opened, messageRow, outboxOf } from './helpers/ends.js';

const T = { timeout: 30_000 };
const HOLDS = [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review']];
const SAID_NO_NOTICE = 'refused: The user said no.';
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

function networkError(code) {
  const e = new PubSubError('NETWORK', `publish messages: request failed (${code})`);
  e.networkCode = code;
  return e;
}
// Transient failures: the publish may work at a later try.
const TRANSIENT = [
  ['Google offline', () => networkError('ENOTFOUND')],
  ['a timeout', () => new PubSubError('TIMEOUT', 'publish messages: no answer within 30000 ms')],
  ['HTTP 503', () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 503 UNAVAILABLE', 503)],
];

// A's world with no mailroom unless asked; B's newest card says `long` only.
async function receiver(t, { mailroom = false } = {}) {
  const w = await world(t, { friends: [B, C], holds: HOLDS });
  jobsCard(w.store, B, { takes: 'long' });
  w.mailroom = mailroom;
  w.kicked = [];
  w.tools = w.toolsWith({
    choice: true,
    kick: (id) => {
      w.kicked.push(id);
      if (w.mailroom) w.drain().catch((error) => w.errors.push(error));
    },
  });
  w.read = (args = {}, chat = KQ_HOME) => w.tools.inbox(args, { chat });
  // A job from B that the chat of kq/home read: it waits.
  w.waiting = async (opts = {}) => {
    const job = jobFrom(opts);
    const [result] = await w.receive([job]);
    assert.equal(result.result, 'stored', `set-up: the job is stored (${result.reason})`);
    assert.equal((await w.read({ id: job.idHex })).status, 'ok', 'set-up: read');
    assert.equal(messageRow(w.store, job.idHex).start, null, 'set-up: it waits');
    return job.idHex;
  };
  w.saidNo = () => outboxOf(w.store, 'notice').filter((r) => r.payload.body === SAID_NO_NOTICE);
  w.publishedSaidNo = () =>
    w.google.messages.filter((m) => m.attributes.k === 'notice').map((m) => opened(m, B)).filter((o) => o.message.payload.body === SAID_NO_NOTICE);
  return w;
}

test('Do not, the sender on an older version: no end, one notice for information to the job\'s reply-to that says refused and that the user said no, marked to be tried until it expires', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  w.time.now = NOW + MINUTE;
  const out = await w.tools.choice_press({ id, choice: 'do-not' });
  assert.equal(out.pressed, true, JSON.stringify(out));
  assert.deepEqual(pick(messageRow(w.store, id), ['ended', 'start', 'result']), { ended: 'refused', start: 'none', result: 'The user said no.' });
  assert.deepEqual(outboxOf(w.store, 'end'), [], 'no end');
  const rows = w.saidNo();
  assert.equal(rows.length, 1, 'one notice');
  assert.equal(rows[0].status, 'pending');
  assert.deepEqual(pick(rows[0].payload, ['to', 'toBot', 'toChat', 'fyi', 'body', 'untilExpires']), {
    to: hex(B.id), toBot: 'kq-b', toChat: 'home', fyi: true, body: SAID_NO_NOTICE, untilExpires: true,
  });
  assert.equal(rows[0].payload.job, undefined, 'no job');
  assert.ok(typeof rows[0].payload.expires === 'number' && rows[0].payload.expires > NOW + MINUTE, 'it expires later');
  assert.ok(w.kicked.includes(rows[0].request_id), 'the mailroom is kicked for it');
});

for (const [what, failure] of TRANSIENT) {
  test(`the notice of Do not to an older sender stays after a failed publish (${what}) and goes at a later drain, with the same message id`, T, async (t) => {
    const w = await receiver(t);
    const id = await w.waiting();
    w.time.now = NOW + MINUTE;
    assert.equal((await w.tools.choice_press({ id, choice: 'do-not' })).pressed, true);
    const [row] = w.saidNo();
    w.google.fail = (k) => (k === 'notice' ? failure() : null);
    await w.drain();
    assert.equal(w.saidNo()[0].status, 'pending', 'it stays for another try');
    w.google.fail = null;
    w.time.now = NOW + 10 * MINUTE;
    await w.drain();
    const [after] = w.saidNo();
    assert.equal(after.status, 'done');
    assert.equal(after.result.status, 'published');
    const published = w.publishedSaidNo();
    assert.ok(published.length >= 1, 'published');
    for (const p of published) assert.equal(hex(p.message.id), row.payload.messageId, 'the same message id on each try');
  });
}

test('the notice of Do not to an older sender that could not go out before it expired is no longer tried', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  w.time.now = NOW + MINUTE;
  assert.equal((await w.tools.choice_press({ id, choice: 'do-not' })).pressed, true);
  const [row] = w.saidNo();
  w.google.fail = (k) => (k === 'notice' ? networkError('ENOTFOUND') : null);
  await w.drain();
  assert.equal(w.saidNo()[0].status, 'pending', 'set-up: it waits for another try');
  const tries = w.google.messages.length;
  w.google.fail = null;
  w.time.now = row.payload.expires + MINUTE;
  await w.drain();
  assert.notEqual(w.saidNo()[0].status, 'pending', 'it is finished');
  assert.notEqual(w.saidNo()[0].result?.status, 'published', 'not published');
  assert.equal(w.google.messages.length, tries, 'nothing more is tried');
  await w.drain();
  assert.equal(w.google.messages.length, tries);
});

test('the mark untilExpires stays in the outbox: the published notice carries none of it', T, async (t) => {
  const w = await receiver(t);
  const id = await w.waiting();
  w.time.now = NOW + MINUTE;
  assert.equal((await w.tools.choice_press({ id, choice: 'do-not' })).pressed, true);
  await w.drain();
  const raw = w.google.messages.filter((m) => m.attributes.k === 'notice');
  const [seen] = w.publishedSaidNo();
  assert.ok(seen, 'published');
  assert.deepEqual(Object.keys(seen.attributes).sort(), ['heyfleet', 'k', 'to', 'v'], 'no attribute of its own');
  assert.deepEqual(Object.keys(seen.message.payload).sort(), ['body', 'fromBot', 'replyTo', 'toBot', 'toChat', 'wake'], 'the fields of a notice only');
  assert.equal(seen.message.payload.wake, false, 'for information');
  assert.ok(!seen.signed.includes(Buffer.from('untilExpires')), 'not in the signed bytes');
  for (const m of raw) assert.ok(!JSON.stringify(m.attributes).includes('untilExpires'), 'not in the attributes');
});

for (const [what, failure, status] of [
  ['Google offline', () => networkError('ENOTFOUND'), 'not-sent'],
  ['HTTP 503', () => new PubSubError('UNAVAILABLE', 'publish messages: HTTP 503 UNAVAILABLE', 503), 'unknown'],
]) {
  test(`a notice sent by send is unchanged: on a failed publish (${what}) its row finishes, carries no untilExpires, and is not tried again`, T, async (t) => {
    const w = await receiver(t, { mailroom: true });
    w.google.fail = (k) => (k === 'notice' ? failure() : null);
    const out = await w.send({ body: 'which branch holds the fix?' }, { status });
    const row = outboxOf(w.store, 'notice').find((r) => r.payload.messageId === out.messageId);
    assert.ok(row, 'its row');
    assert.equal(row.payload.untilExpires, undefined, 'no mark');
    assert.notEqual(row.status, 'pending', 'it finished, as today');
    assert.equal(row.result.status, status);
    const tries = w.google.messages.length;
    w.google.fail = null;
    w.time.now = NOW + HOUR;
    await w.drain();
    assert.equal(w.google.messages.length, tries, 'not tried again by the mailroom');
  });
}

test('the notice of send with ends to an older sender is unchanged too: on Google offline it finishes as not sent, with no untilExpires', T, async (t) => {
  const w = await receiver(t, { mailroom: true });
  const id = await w.waiting();
  w.google.fail = (k) => (k === 'notice' ? networkError('ENOTFOUND') : null);
  w.time.now = NOW + MINUTE;
  const out = await w.tools.send({ ends: id, outcome: 'done', body: 'all green' }, { chat: KQ_HOME });
  assert.equal(out.status, 'not-sent', out.text);
  const row = outboxOf(w.store, 'notice').find((r) => r.payload.body === 'done: all green');
  assert.ok(row, 'its row');
  assert.equal(row.payload.untilExpires, undefined, 'no mark');
  assert.notEqual(row.status, 'pending');
});
