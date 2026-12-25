// Tests that a row of the outbox that cannot be put into the form in which it
// travels does not hold up the rows behind it (2026-12-23: one such notice kept
// everything behind it from going out, for up to 7 days).
//
// Written by another author than the code, from the requirement (spec
// message-delivery "The sender learns what happens to a notice", scenarios "A
// notice that cannot be encoded" and "Another message that cannot be encoded")
// and the interface of createPublisher and runOutbox.
//
// The store, the lease, the publisher and the tools are real; Google is a fake
// that keeps what was published. A row is made bad in the store, as a tool
// server of an older version would have left it.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublisher } from '../../core/publisher.js';
import { runOutbox } from '../../core/outbox.js';
import { attemptCount } from '../../core/notices.js';
import { decodeSigned } from '../../core/wire.js';
import { open } from '../../core/seal.js';
import { A, B, C, NOW, DAY, ACCOUNT_A } from './helpers/messages.js';
import { addOn, befriendOn, notices, putCard, rowsOfKind } from './helpers/peers.js';
import { NO_CLEAR_ANSWER, REFUSED_BY_GOOGLE, sentRow, world } from './helpers/read-report.js';

const T = { timeout: 30_000 };
const BODY = 'zebra 41 is green';
const NEXT = 'the next one';

// The body of each published notice, opened with B's keys.
const received = (w) =>
  w.google.messages
    .filter((m) => m.attributes.k === 'notice')
    .map(({ data, attributes }) => {
      const plain = open(B.xwingSeed, attributes, data);
      return decodeSigned(plain.subarray(4, 4 + plain.readUInt32BE(0))).payload.body;
    });
const out = (w, id) => w.store.auditLog().filter((l) => l.direction === 'out' && (id === undefined || l.id === id));

function change(store, requestId, over) {
  const { payload } = store.db.prepare('SELECT payload FROM outbox WHERE request_id = ?').get(requestId);
  store.db.prepare('UPDATE outbox SET payload = ? WHERE request_id = ?').run(JSON.stringify({ ...JSON.parse(payload), ...over }), requestId);
}

// A notice that waits because no mailroom looks, changed by `over`.
async function queued(w, body, over = {}) {
  w.mailroom = false;
  const { messageId } = await w.send({ body }, { status: 'unknown', tools: w.toolsWith({ submitTimeoutMs: 20 }) });
  w.mailroom = true;
  change(w.store, notices(w.store).at(-1).request_id, over);
  return messageId;
}

// ------------------------------------------------------------ a notice

const BAD = [
  // What the text guard of 0.3.0 and 0.4.0 let through, and this one takes out.
  ...['\u061C', '\u180B', '\u180C', '\u180D', '\u180F'].map((c) => [`a text with U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`, { body: `${BODY}${c}` }]),
  ['a text that is too long', { body: `${BODY} ${'x'.repeat(20_000)}` }],
  ['a text with half a character', { body: `${BODY}\uD800` }],
  ['a reply-to that is no address', { replyTo: BODY }],
  ['a receiver that is no name', { toBot: BODY }],
  ['a lifetime of 8 days', { body: BODY, expires: NOW + 8 * DAY }],
];

for (const [what, over] of BAD) {
  test(`${what}: the notice is not sent, with the reason and one line in the log, and the next one goes out in the same round`, T, async (t) => {
    const w = await world(t);
    const bad = await queued(w, BODY, over);
    const next = await queued(w, NEXT);

    await w.drain();

    const [first, second] = notices(w.store);
    assert.equal(first.status, 'done');
    assert.deepEqual([first.result.status, first.result.messageId], ['not-sent', bad]);
    assert.ok(typeof first.result.reason === 'string' && first.result.reason.trim() !== '', 'a reason');
    assert.ok(!/zebra|xxx|owner\/|[^\x20-\x7e]/.test(first.result.reason), `nothing of the notice in ${JSON.stringify(first.result.reason)}`);
    assert.deepEqual(second.result, { status: 'published', messageId: next });
    assert.deepEqual(received(w), [NEXT]);
    assert.deepEqual(out(w, bad).map((l) => [l.kind, l.result]), [['notice', `not sent: ${first.result.reason}`]]);
    assert.equal(attemptCount(w.store, { messageId: bad, channel: 'publish' }), 0, 'nothing went to Google');

    await w.drain();
    assert.equal(out(w).length, 2, 'a later round does not come back to it');
  });
}

test('send answers "not sent" for it, also on a retry, and nobody is told later that it was not read', T, async (t) => {
  const w = await world(t);
  const id = await queued(w, BODY, { body: `${BODY}\u061C` });
  for (const what of ['the row that waits', 'a new try']) {
    const { text } = await w.send({ retry: id }, { status: 'not-sent' });
    assert.match(text, /^not sent: \S/, what);
    assert.ok(text.endsWith(`\nid: ${id}`), what);
  }
  assert.deepEqual(received(w), []);
  assert.equal(sentRow(w.store, id).due, null, 'the time to be read never started');
});

test('an earlier attempt decides: "outcome unknown" when Google may have it, "not sent" when Google refused it', T, async (t) => {
  for (const [fail, earlier, now] of [[NO_CLEAR_ANSWER, 'unknown', 'unknown'], [REFUSED_BY_GOOGLE, 'not-sent', 'not-sent']]) {
    const w = await world(t);
    w.google.fail = fail;
    const { messageId } = await w.send({ body: BODY }, { status: earlier });
    w.google.fail = null;
    change(w.store, notices(w.store)[0].request_id, { body: `${BODY}\u061C` });
    await queued(w, NEXT);
    // The retry queues the same payload again, behind that one.
    const answer = await w.send({ retry: messageId }, { status: now });
    assert.equal(answer.messageId, messageId);
    const row = notices(w.store).at(-1);
    assert.deepEqual([row.status, row.result.status, row.result.messageId], ['done', now, messageId]);
    assert.equal(out(w, messageId).length, 2, 'one line for each try');
    assert.deepEqual(received(w), [BODY, NEXT], 'the bad text never went out');
  }
});

// ------------------------------------------------------------ the other kinds

const short = 'ab'.repeat(5); // 5 bytes, where an id or a code belongs
const OTHER = [
  ['hello', { request: short }, (store) => {
    putCard(store, C);
    addOn(store, A, C, { keepRows: true });
  }],
  ['accept', { senderCode: short }, (store) => befriendOn(store, A, C, { keepRows: true })],
  ['read', { notice: short }, (store) =>
    store.db
      .prepare(`INSERT INTO outbox (request_id, kind, payload, status, created) VALUES ('read-1', 'read', ?, 'pending', ?)`)
      .run(JSON.stringify({ to: B.id.toString('hex'), notice: '0c'.repeat(16) }), NOW)],
  ['end', { notice: short }, (store) =>
    store.db
      .prepare(`INSERT INTO outbox (request_id, kind, payload, status, created) VALUES ('end-1', 'end', ?, 'pending', ?)`)
      .run(JSON.stringify({ to: B.id.toString('hex'), notice: '0c'.repeat(16), outcome: 'done', start: 'waits', startAt: 0, result: 'all done' }), NOW)],
];

for (const [kind, over, queue] of OTHER) {
  test(`${kind}: a row that cannot be encoded waits with no line in the log, what is behind it goes out, and it goes too once it can`, T, async (t) => {
    const w = await world(t, { start: NOW });
    queue(w.store);
    const [row] = rowsOfKind(w.store, kind).filter((r) => r.status === 'pending');
    assert.ok(row, 'set-up: the row waits');
    change(w.store, row.request_id, over);
    await queued(w, NEXT);
    const state = () => rowsOfKind(w.store, kind).find((r) => r.request_id === row.request_id);

    for (const round of [1, 2, 3]) {
      await w.drain();
      assert.deepEqual([state().status, state().result], ['pending', null], `round ${round}`);
      assert.deepEqual(received(w), [NEXT], `round ${round}`);
      assert.deepEqual(out(w).filter((l) => l.kind === kind), [], `round ${round}`);
    }

    change(w.store, row.request_id, row.payload);
    await w.drain();
    assert.equal(state().result?.status, 'published');
  });
}

// ------------------------------------------------------------ what is no refusal of the text

// Only a refusal of the encoding counts, and not each error on the way: here
// the round still fails, as before.
test('a damaged identity.json is no fault of the notice: the round fails, and both notices wait and go out later', T, async (t) => {
  const w = await world(t);
  await queued(w, BODY, { body: `${BODY}\u061C` });
  await queued(w, NEXT);
  for (const error of [Object.assign(new Error('identity.json is not valid JSON'), { code: 'HEYFLEET_IDENTITY' }), new TypeError('no such thing')]) {
    const handler = createPublisher({
      lease: w.lease, pubsub: { publish: async () => assert.fail('nothing goes out') }, account: ACCOUNT_A, clock: w.clock,
      identity: () => { throw error; },
    });
    await assert.rejects(runOutbox(w.lease, handler), (e) => e === error);
    assert.deepEqual(notices(w.store).map((r) => r.status), ['pending', 'pending']);
    assert.deepEqual(out(w), []);
  }
  await w.drain();
  assert.deepEqual(received(w), [NEXT]);
});

// The file may be in the middle of a change: one read fails, the next one works.
test('an identity that cannot be read once, at any read of a round, makes no notice "not sent"; it goes out later', T, async (t) => {
  let fails = 0;
  for (let nth = 1; ; nth += 1) {
    const w = await world(t);
    await queued(w, BODY);
    let reads = 0;
    const handler = createPublisher({
      lease: w.lease, pubsub: { publish: async () => 'google-1' }, account: ACCOUNT_A, clock: w.clock,
      identity: () => {
        reads += 1;
        if (reads === nth) throw Object.assign(new Error('identity.json is not valid JSON'), { code: 'HEYFLEET_IDENTITY' });
        return A;
      },
    });
    await runOutbox(w.lease, handler).catch((e) => assert.equal(e.code, 'HEYFLEET_IDENTITY'));
    if (reads < nth) break; // a round reads it less often than that
    fails += 1;
    assert.ok(['pending', 'published'].includes(notices(w.store)[0].result?.status ?? notices(w.store)[0].status), `read ${nth}: ${JSON.stringify(notices(w.store)[0])}`);
    assert.deepEqual(out(w).filter((l) => /^not sent/.test(l.result)), [], `read ${nth}`);
    await w.drain();
    assert.equal(notices(w.store)[0].result?.status, 'published', `read ${nth}: it goes out in a later round`);
  }
  assert.ok(fails > 0, 'set-up: a round reads the identity');
});

test('a mailroom that lost the lease writes no answer for it; the one that took over does', T, async (t) => {
  const w = await world(t);
  const bad = await queued(w, BODY, { body: `${BODY}\u061C` });
  const next = await w.takeOver();
  await assert.rejects(w.drain(), { code: 'HEYFLEET_LEASE_LOST' });
  assert.deepEqual([notices(w.store)[0].status, out(w).length], ['pending', 0]);
  await next.drain();
  assert.equal(notices(w.store)[0].result.status, 'not-sent');
  assert.equal(out(w, bad).length, 1);
});
