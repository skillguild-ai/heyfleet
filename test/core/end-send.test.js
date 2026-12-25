// The side that did a job ends it (2026-12-24): what `send` with `ends` records,
// what it queues for the sender of the job, and what it refuses.
// Spec: openspec message-delivery "The end of a job travels back".
//
// A's store has the job; the real tool and publisher run on it, on the clock of
// the test (helpers/ends.js). A refused call is checked against every table.

process.env.TZ = 'UTC'; // the answer can have a local time

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allow } from '../../core/allow.js';
import { cleanText } from '../../core/clean-text.js';
import { removeFriend } from '../../core/friends.js';
import { A, B, C, NOW, MINUTE, HOUR, DAY, HEX32, ADDRESS, REPLY_TO, hex } from './helpers/messages.js';
import { befriendOn, idText } from './helpers/peers.js';
import {
  HALF_HOUR, KB_HOME, KB_REVIEW, QA_HOME, MAIN_HOME, world, readRequests, sentRows, NO_CLEAR_ANSWER, REFUSED_BY_GOOGLE,
} from './helpers/read-report.js';
import {
  ALLOWED_AT, JOBS, LONG, OLD, NOTHING, arrives, cardSays, endRows, forbid, handOver, messageRow, noticeRows, readIt, received, recordOf, settled, tables,
} from './helpers/ends.js';

const T = { timeout: 30_000 };
const LATER = NOW + HOUR; // when the chat ends the job
const TEMPORARY = 'chat-temporary'; // holds no name
const ELSEWHERE = `${ADDRESS.get(C)}/ops/home`; // a reply_to in another app

const end = (w, args, caller = { chat: KB_HOME }, tools = w.tools) => tools.send(args, caller);
const jobRecord = (w, id) => recordOf(messageRow(w.store, id));
// 2026-12-25: received() allows B in advance at ALLOWED_AT so outcome 'done' succeeds without yes.
const ended = (over = {}) => ({ ...NOTHING, state: 'read', read_at: NOW, start: 'advance', start_at: ALLOWED_AT, ended: 'done', ended_at: LATER, result: '', ...over });
const nothingWasSent = (text) => assert.match(text, /\bnothing\b.*\bsent\b|\bnot sent\b/i, text);

// The chat read the job at NOW; LATER it ends it.
async function done(t, options) {
  const r = await received(t, options);
  r.w.time.now = LATER;
  return r;
}

// ------------------------------------------------------------ the sender takes ends

test('Done: the record has the end at once, and one end for the sender of the job waits in the outbox', T, async (t) => {
  const { w, id } = await done(t);
  w.mailroom = false; // no app of this computer runs its mailroom
  // The tool does not wait for the mailroom: this one would wait longer than the test runs.
  const out = await end(w, { ends: id, outcome: 'done', body: 'see the pull request' }, undefined, w.toolsWith({ submitTimeoutMs: 600_000 }));
  assert.equal(out.status, 'ended', out.text);
  assert.equal(typeof out.text, 'string');
  assert.deepEqual(jobRecord(w, id), ended({ result: 'see the pull request' }));
  assert.deepEqual(endRows(w.store).map(({ payload, status, created }) => ({ payload, status, created })), [{
    payload: { to: hex(B.id), notice: id, outcome: 'done', start: 'advance', startAt: ALLOWED_AT, result: 'see the pull request' },
    status: 'pending',
    created: LATER,
  }]);
  assert.deepEqual([noticeRows(w.store), sentRows(w.store)], [[], []], 'no notice');
  assert.equal(readRequests(w.store).length, 1, 'the one from the reading, no second');
  assert.equal(messageRow(w.store, id).body, 'please check the numbers', 'the job stays as it came');
});

for (const outcome of ['done', 'refused', 'failed']) {
  test(`an end as ${outcome}, with no result`, T, async (t) => {
    const { w, id } = await done(t);
    assert.equal((await end(w, { ends: id, outcome })).status, 'ended');
    const record = jobRecord(w, id);
    assert.deepEqual({ ...record, result: record.result ?? '' }, ended({ ended: outcome }), 'with an empty result or none');
    assert.deepEqual(endRows(w.store).map(({ payload }) => [payload.outcome, payload.result]), [[outcome, '']]);
  });
}

// `inbox` records a start when it gives a job: `advance` or `waits`, and `yes` once the user said yes
// (2026-12-25: `done` requires `advance` or `yes`, while `refused`/`failed` carry `waits` / 0).
for (const [start, startAt, outcome] of [['advance', NOW - 3 * DAY, 'done'], ['yes', NOW + 5 * MINUTE, 'done'], ['waits', null, 'refused']]) {
  test(`a start that is recorded as "${start}" stays, and goes with the end`, T, async (t) => {
    const { w, id } = await done(t);
    w.store.db.prepare('UPDATE messages SET start = ?, start_at = ? WHERE message_id = ?').run(start, startAt, id);
    assert.equal((await end(w, { ends: id, outcome })).status, 'ended');
    const [{ payload }] = endRows(w.store);
    assert.deepEqual([payload.start, payload.startAt], [start, startAt ?? 0]);
    const record = jobRecord(w, id);
    assert.deepEqual([record.start, record.start_at], [start, startAt]);
  });
}

test('the result is cleaned as every text; a long Chinese one is recorded and sent whole', T, async (t) => {
  for (const [body, clean] of [['two\u200B files\u0007 changed', 'two files changed'], ['字'.repeat(2300), '字'.repeat(2300)]]) {
    const { w, id } = await done(t);
    assert.equal((await end(w, { ends: id, outcome: 'done', body })).status, 'ended');
    assert.equal(jobRecord(w, id).result, clean);
    assert.equal(endRows(w.store)[0].payload.result, clean);
  }
});

test('ending a job that is still unread marks it read, and its sender hears that too', T, async (t) => {
  const { w, id } = await done(t, { read: false });
  assert.equal((await end(w, { ends: id, outcome: 'done' })).status, 'ended');
  assert.deepEqual([jobRecord(w, id).state, jobRecord(w, id).read_at], ['read', LATER]);
  assert.deepEqual(readRequests(w.store).map((r) => [r.payload, r.created]), [[{ to: hex(B.id), notice: id }, LATER]]);
  assert.equal(endRows(w.store).length, 1);
  assert.equal((await w.inbox()).notices.length, 0, 'it waits for nobody any more');
});

test('a job can be ended long after its lifetime: only the reading has a time limit', T, async (t) => {
  const { w, id } = await received(t);
  w.time.now = NOW + 20 * DAY;
  assert.equal((await end(w, { ends: id, outcome: 'done' })).status, 'ended');
  assert.equal(jobRecord(w, id).ended_at, NOW + 20 * DAY);
  assert.equal(endRows(w.store).length, 1);
});

test('the chat that the routing picks ends the job, also for a name that nobody holds', T, async (t) => {
  const holds = [[KB_HOME, 'kb'], [KB_REVIEW, 'kb', 'review'], [MAIN_HOME, 'main']];
  const { w, id } = await done(t, { holds, read: false, over: { toChat: 'review' } });
  const other = await arrives(w, { toBot: 'nobody' });
  assert.equal((await end(w, { ends: id, outcome: 'done' }, { chat: KB_REVIEW })).status, 'ended');
  assert.equal((await end(w, { ends: other, outcome: 'done' }, { chat: MAIN_HOME })).status, 'ended');
  assert.deepEqual(endRows(w.store).map(({ payload }) => payload.notice), [id, other]);
});

test('the reply_to is in another app than the sender: the answer names it and says to send the result there too', T, async (t) => {
  const { w, id } = await done(t, { over: { replyTo: ELSEWHERE } });
  const out = await end(w, { ends: id, outcome: 'done', body: 'all done' });
  assert.equal(out.status, 'ended');
  assert.ok(out.text.includes(ELSEWHERE), out.text);
  assert.match(out.text, /information/i);
  assert.deepEqual(endRows(w.store).map(({ payload }) => payload.to), [hex(B.id)], 'the end goes to the one that sent the job');
  assert.deepEqual(noticeRows(w.store), [], 'the chat sends the rest itself');

  const same = await done(t);
  assert.ok(!(await end(same.w, { ends: same.id, outcome: 'done' })).text.includes(ELSEWHERE));
});

// The contrast is the test above: there the answer does name the other app.
test('a job from before chat names has no reply_to: its end goes to its sender, and the answer names nobody else', T, async (t) => {
  const { w, id } = await done(t);
  w.store.db.prepare('UPDATE messages SET to_chat = NULL, reply_to = NULL WHERE message_id = ?').run(id);
  const from = messageRow(w.store, id).from_address;
  assert.equal(from, `${ADDRESS.get(B)}/kb-b`, 'set-up');
  const { status, text } = await end(w, { ends: id, outcome: 'done', body: 'all done' });
  assert.equal(status, 'ended', text);
  assert.deepEqual(endRows(w.store).map(({ payload }) => [payload.to, payload.notice]), [[hex(B.id), id]]);
  assert.deepEqual(noticeRows(w.store), []);
  assert.doesNotMatch(text, /\bnull\b|undefined|another app/i);
  const others = [...text.matchAll(/[a-z0-9-]+(?:\/[a-z0-9-]+){2,4}/g)].map(([address]) => address).filter((address) => address !== from);
  assert.deepEqual(others, [], text);
});

// ------------------------------------------------------------ the sender has an older version

test('The other side has an older version: one notice for information goes to the reply_to, no end, and the record has the end', T, async (t) => {
  for (const takes of [LONG, OLD]) {
    const { w, id } = await done(t, { takes });
    const out = await end(w, { ends: id, outcome: 'done', body: 'see the pull request' });
    assert.equal(out.status, 'published', out.text);
    assert.match(out.messageId, HEX32);
    assert.ok(out.text.startsWith('published; ') && out.text.includes(out.messageId), out.text);
    assert.deepEqual(endRows(w.store), []);
    const [{ payload }, ...more] = noticeRows(w.store);
    assert.equal(more.length, 0);
    const { messageId, to, fromBot, toBot, toChat, replyTo, fyi, wake, body } = payload;
    assert.deepEqual({ messageId, to, fromBot, address: [toBot, toChat], replyTo, fyi, wake, body }, {
      messageId: out.messageId, to: hex(B.id), fromBot: 'kb', address: REPLY_TO.split('/').slice(3),
      replyTo: `${ADDRESS.get(A)}/kb/home`, fyi: true, wake: false, body: 'done: see the pull request',
    });
    assert.deepEqual(sentRows(w.store), [], 'it expects nothing back');
    assert.deepEqual(jobRecord(w, id), ended({ result: 'see the pull request' }));
    assert.deepEqual(w.google.messages.map((m) => m.attributes.k).sort(), ['notice', 'read']);
  }
});

test('to an older version, each outcome goes as its word, alone when there is no result', T, async (t) => {
  for (const [args, body] of [
    [{ outcome: 'done' }, 'done'], [{ outcome: 'refused' }, 'refused'], [{ outcome: 'failed', body: 'no access' }, 'failed: no access'],
  ]) {
    const { w, id } = await done(t, { takes: LONG });
    assert.equal((await end(w, { ends: id, ...args })).status, 'published');
    assert.deepEqual(noticeRows(w.store).map((r) => r.payload.body), [body]);
    assert.equal(jobRecord(w, id).ended, args.outcome);
  }
});

test('Too long for an older version: 600 characters are refused and nothing is recorded; a short result then ends the job', T, async (t) => {
  const { w, id } = await done(t, { takes: OLD });
  await settled(w);
  const before = tables(w.store);
  const out = await end(w, { ends: id, outcome: 'done', body: '字'.repeat(600) });
  assert.equal(out.status, 'refused');
  assert.match(out.text, /^not ended: .*too long/s);
  assert.deepEqual(tables(w.store), before);
  assert.equal((await end(w, { ends: id, outcome: 'done', body: 'short' })).status, 'published');
  assert.equal(jobRecord(w, id).result, 'short');
});

test('the 500 characters of an older version count the word of the outcome too; a side that takes long texts gets more', T, async (t) => {
  const most = 500 - 'done: '.length;
  const over = await done(t, { takes: OLD });
  assert.equal((await end(over.w, { ends: over.id, outcome: 'done', body: 'x'.repeat(most + 1) })).status, 'refused');
  assert.equal((await end(over.w, { ends: over.id, outcome: 'done', body: 'x'.repeat(most) })).status, 'published');
  assert.equal([...noticeRows(over.w.store)[0].payload.body].length, 500);
  const long = await done(t, { takes: LONG });
  assert.equal((await end(long.w, { ends: long.id, outcome: 'done', body: '字'.repeat(2300) })).status, 'published');
  assert.equal(noticeRows(long.w.store)[0].payload.body, `done: ${'字'.repeat(2300)}`);
});

for (const [what, fail, status] of [['had an unknown outcome', NO_CLEAR_ANSWER, 'unknown'], ['was refused by Google', REFUSED_BY_GOOGLE, 'not-sent']]) {
  test(`\`retry\` of an end that went as a notice and ${what}: the same notice goes out again, and the record stays`, T, async (t) => {
    const { w, id } = await done(t, { takes: LONG });
    await w.drain();
    const earlier = w.google.messages.length;
    w.google.fail = fail;
    const first = await end(w, { ends: id, outcome: 'done', body: 'all done' });
    assert.equal(first.status, status, first.text);
    assert.match(first.messageId, HEX32);
    // 2026-12-25: retry is advised once (not repeated on an unknown outcome) with the notice id.
    assert.equal((first.text.match(/\bretry\b/gi) ?? []).length, 1, `must advise retry once: ${first.text}`);
    assert.ok(first.text.includes(first.messageId), `must name messageId ${first.messageId}: ${first.text}`);
    const record = messageRow(w.store, id);
    assert.deepEqual(recordOf(record), ended({ result: 'all done' }), 'the end is recorded all the same');

    w.google.fail = null;
    w.time.now = LATER + MINUTE;
    const second = await end(w, { retry: first.messageId });
    assert.deepEqual([second.status, second.messageId], ['published', first.messageId], second.text);
    assert.equal(w.google.messages.length - earlier, 2, 'two attempts');
    assert.deepEqual([...new Set(noticeRows(w.store).map(({ payload }) => `${payload.messageId} ${payload.body}`))], [`${first.messageId} done: all done`]);
    assert.deepEqual(messageRow(w.store, id), record);
    assert.deepEqual(endRows(w.store), []);
  });
}

// 2026-12-25: an end sent as a notice to an older version that Google refuses
// (not-sent) must name `retry` with the notice's messageId because the job is
// already recorded as ended locally and a second `ends` call is refused.
test('an end sent as a notice to an older version that Google refuses (not-sent) names retry with its messageId; published does not advise retry', T, async (t) => {
  const { w, id } = await done(t, { takes: LONG });
  await w.drain();
  w.google.fail = REFUSED_BY_GOOGLE;
  const first = await end(w, { ends: id, outcome: 'done', body: 'all done' });
  assert.equal(first.status, 'not-sent', first.text);
  assert.match(first.messageId, HEX32);
  assert.match(first.text, /\bretry\b/i, `must advise retry: ${first.text}`);
  assert.ok(first.text.includes(first.messageId), `must name messageId ${first.messageId}: ${first.text}`);

  // A second `ends` call is refused because the job is already recorded as ended;
  // `retry` with that messageId is the only way to resend.
  const secondEnd = await end(w, { ends: id, outcome: 'done', body: 'all done' });
  assert.equal(secondEnd.status, 'refused', secondEnd.text);
  w.google.fail = null;
  const retried = await end(w, { retry: first.messageId });
  assert.deepEqual([retried.status, retried.messageId], ['published', first.messageId], retried.text);

  // Contrast: when the notice is published, the answer must not advise retry.
  const ok = await done(t, { takes: LONG });
  await ok.w.drain();
  const published = await end(ok.w, { ends: ok.id, outcome: 'done', body: 'all done' });
  assert.equal(published.status, 'published', published.text);
  assert.doesNotMatch(published.text, /\bretry\b/i, `published must not advise retry: ${published.text}`);
});

test('an end sent as a notice to an older version that can never go out again (receiver removed or expired) does not advise retry', T, async (t) => {
  for (const [what, beforeDrain] of [
    ['receiver removed after writing', (w) => removeFriend(w.store, { peerId: B.id, now: LATER + 1 })],
    ['notice expired before publish', (w) => { w.time.now = LATER + 8 * DAY; }],
  ]) {
    const { w, id } = await done(t, { takes: LONG });
    await settled(w);
    const tools = w.toolsWith({
      kick: () => {
        beforeDrain(w);
        w.drain().catch((error) => w.errors.push(error));
      },
    });
    const out = await end(w, { ends: id, outcome: 'done', body: 'all done' }, undefined, tools);
    assert.deepEqual(w.errors, [], what);
    assert.equal(out.status, 'not-sent', `${what}: ${out.text}`);
    assert.doesNotMatch(out.text, /\bretry\b/i, `${what}: must not advise retry: ${out.text}`);
    assert.equal(jobRecord(w, id).ended, 'done', what);
  }
});

test('an older version, and the reply_to is at no friend here: only the record gets the end, and the answer says that nothing was sent', T, async (t) => {
  const { w, id } = await done(t, { takes: LONG, over: { replyTo: ELSEWHERE } });
  const out = await end(w, { ends: id, outcome: 'done', body: 'all done' });
  assert.equal(out.status, 'ended', out.text);
  nothingWasSent(out.text);
  assert.deepEqual([endRows(w.store), noticeRows(w.store)], [[], []]);
  assert.deepEqual(jobRecord(w, id), ended({ result: 'all done' }));
});

test('an older version, and the reply_to is at another friend: the notice goes there, within the limit of that friend', T, async (t) => {
  const { w, id } = await done(t, { friends: [B, C], takes: LONG, over: { replyTo: ELSEWHERE } });
  cardSays(w.store, C, OLD);
  await settled(w);
  const before = tables(w.store);
  assert.equal((await end(w, { ends: id, outcome: 'done', body: 'x'.repeat(600) })).status, 'refused', 'that side would drop it without a word');
  assert.deepEqual(tables(w.store), before);
  assert.equal((await end(w, { ends: id, outcome: 'done' })).status, 'published');
  assert.deepEqual(noticeRows(w.store).map(({ payload }) => [payload.to, payload.toBot, payload.toChat]), [[hex(C.id), 'ops', 'home']]);
});

// ------------------------------------------------------------ the sender is no friend any more

for (const takes of [JOBS, LONG]) {
  for (const [what, again] of [['was removed', false], ['was removed and added again', true]]) {
    test(`the sender of the job ${what} since (its card says ${takes}): only the record gets the end, and the answer says so`, T, async (t) => {
      const { w, id } = await done(t, { takes });
      removeFriend(w.store, { peerId: B.id, now: NOW + MINUTE });
      if (again) befriendOn(w.store, A, B, { now: NOW + 2 * MINUTE, card: false });
      await settled(w);
      const queued = tables(w.store).outbox;
      const out = await end(w, { ends: id, outcome: 'done', body: 'all done' });
      assert.equal(out.status, 'ended', out.text);
      assert.match(out.text, /friend/i);
      assert.deepEqual(tables(w.store).outbox, queued, 'nothing is queued');
      assert.deepEqual(jobRecord(w, id), ended({ result: 'all done' }));

      if (!again) return;
      // 2026-12-25: allow B again after re-add so outcome 'done' succeeds on the fresh job.
      allow(w.store, { from: idText(B.id), name: '', now: NOW + 3 * MINUTE });
      w.time.now = LATER + MINUTE;
      const fresh = await arrives(w, { created: LATER });
      const next = await end(w, { ends: fresh, outcome: 'done' });
      assert.equal(next.status, takes === JOBS ? 'ended' : 'published', next.text);
      assert.equal(endRows(w.store).length + noticeRows(w.store).length, 1, 'contrast: the end of a job from after the new add goes out');
    });
  }
}

// ------------------------------------------------------------ refused

async function refusedAndUnchanged(w, args, caller, tools) {
  await settled(w);
  const before = tables(w.store);
  const out = await end(w, args, caller, tools);
  const what = JSON.stringify(args).slice(0, 200);
  assert.equal(out.status, 'refused', `${what}: ${out.text}`);
  assert.ok(out.text.startsWith('not ended: '), `${what}: ${out.text}`);
  assert.deepEqual(tables(w.store), before, `${what}: no table changes`);
  return out;
}

const TOO_LONG = 'x'.repeat(20_001);
for (const [what, over] of [
  ['no outcome', { outcome: undefined }],
  ['an outcome that is none', { outcome: 'ended' }],
  ['an outcome in capitals', { outcome: 'Done' }],
  ['an outcome that is no text', { outcome: 1 }],
  ['a result that is no text', { body: 42 }],
  ['a result that is an object', { body: { text: 'all done' } }],
  ['`from`', { from: 'kb' }],
  ['`to`', { to: REPLY_TO }],
  ['`fyi`', { fyi: true }],
  ['`lifetime`', { lifetime: 3600 }],
  ['`reply_to`', { reply_to: `${ADDRESS.get(A)}/kb/home` }],
  ['`retry`', { retry: 'ab'.repeat(16) }],
]) {
  for (const takes of [JOBS, LONG]) {
    test(`an end with ${what} is refused and records nothing; the right call after it counts (card: ${takes})`, T, async (t) => {
      const { w, id } = await done(t, { takes });
      await refusedAndUnchanged(w, { ends: id, outcome: 'done', body: 'all done', ...over });
      const out = await end(w, { ends: id, outcome: 'done', body: 'all done' });
      assert.equal(out.status, takes === JOBS ? 'ended' : 'published', out.text);
      assert.equal(jobRecord(w, id).ended, 'done');
    });
  }
}

test('The result is too long: refused, says so and records nothing; a shorter one then ends the job', T, async (t) => {
  for (const takes of [JOBS, LONG, OLD]) {
    const { w, id } = await done(t, { takes });
    assert.match((await refusedAndUnchanged(w, { ends: id, outcome: 'done', body: TOO_LONG })).text, /too long/);
    assert.notEqual((await end(w, { ends: id, outcome: 'done', body: 'short' })).status, 'refused');
    assert.equal(jobRecord(w, id).result, 'short');
  }
});

// The limit of that friend is known late, when the notice is made (2026-12-24).
test('a job that is still unread stays unread when its end is too long for an older version, and its sender hears nothing', T, async (t) => {
  const { w, id } = await done(t, { takes: OLD, read: false });
  assert.match((await refusedAndUnchanged(w, { ends: id, outcome: 'done', body: 'x'.repeat(600) })).text, /too long/);
  assert.deepEqual(jobRecord(w, id), { ...NOTHING, state: 'unread' });
  assert.deepEqual(readRequests(w.store), []);
  assert.equal((await end(w, { ends: id, outcome: 'done', body: 'short' })).status, 'published', 'contrast: a short result');
  assert.deepEqual([jobRecord(w, id).state, readRequests(w.store).length], ['read', 1]);
});

// The most letters that one text can have, by the rule of the code, which can change.
function longestText() {
  const fits = (n) => {
    try {
      return cleanText('x'.repeat(n)).length === n;
    } catch {
      return false;
    }
  };
  let [low, high] = [1, 1_000_000];
  assert.ok(fits(low) && !fits(high), 'set-up: the limit is between them');
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle;
  }
  return low;
}

test('to a side that takes long texts and no end, the word of the outcome counts for the limit: a result that fits only without it is refused', T, async (t) => {
  const { w, id } = await done(t, { takes: LONG });
  const most = longestText() - 'done: '.length;
  for (const n of [longestText(), most + 1]) {
    assert.match((await refusedAndUnchanged(w, { ends: id, outcome: 'done', body: 'x'.repeat(n) })).text, /too long/, `${n} letters`);
  }
  assert.equal((await end(w, { ends: id, outcome: 'done', body: 'x'.repeat(most) })).status, 'published');
  assert.equal(noticeRows(w.store).length, 1);
  assert.equal(noticeRows(w.store)[0].payload.body.length, longestText());
  assert.equal(jobRecord(w, id).result.length, most);
});

// 2026-12-24: a text has at most 7,500 bytes in UTF-8. What counts is the whole
// notice, so a number for the result alone would look as if it fits.
for (const [what, outcome, most, tooLong, size] of [
  ['done, in letters', 'done', 'x'.repeat(7494), 'x'.repeat(7495), '7,501'],
  ['refused, in letters', 'refused', 'x'.repeat(7491), 'x'.repeat(7492), '7,501'],
  ['done, in Chinese', 'done', '字'.repeat(2498), '字'.repeat(2499), '7,503'],
]) {
  test(`too long only with the word of the outcome (${what}): the refusal names the bytes of the whole notice, ${size}`, T, async (t) => {
    const { w, id } = await done(t, { takes: LONG });
    const { text } = await refusedAndUnchanged(w, { ends: id, outcome, body: tooLong });
    assert.match(text, /too long/);
    assert.match(text, new RegExp(`(?<![\\d,])${size}(?![\\d,])`));
    assert.equal((await end(w, { ends: id, outcome, body: most })).status, 'published');
    const [{ payload }] = noticeRows(w.store);
    assert.equal(payload.body, `${outcome}: ${most}`);
    assert.equal(Buffer.byteLength(payload.body), 7500, 'the last one that fits');
    assert.equal(jobRecord(w, id).result, most);
  });
}

test('a report of Heyfleet is no job: the chat that got it cannot end it, unread or read', T, async (t) => {
  const w = await world(t);
  const { messageId } = await w.send();
  await w.run([{ at: NOW + 20 * MINUTE }, { at: NOW + HALF_HOUR + MINUTE }]);
  const report = `report-${messageId}`;
  const row = messageRow(w.store, report);
  assert.deepEqual([row?.kind, row?.wake, row?.state], ['report', 1, 'unread'], 'set-up: the report is there, and looks as if it expects something');
  await refusedAndUnchanged(w, { ends: report, outcome: 'done' });
  await readIt(w, report);
  await refusedAndUnchanged(w, { ends: report, outcome: 'done' });
});

test('an id that is not a job of this chat is refused: unknown, none at all, a notice for information, one that this side sent', T, async (t) => {
  const { w } = await done(t);
  const quiet = await arrives(w, { wake: false });
  const { messageId: own } = await w.send();
  for (const ends of ['ff'.repeat(16), '', 'the job', 42, quiet, own, `end-${own}`]) {
    await refusedAndUnchanged(w, { ends, outcome: 'done' });
  }
});

test('a job that the routing picks for another chat is refused, and nothing of it is shown', T, async (t) => {
  const holds = [[KB_HOME, 'kb'], [KB_REVIEW, 'kb', 'review'], [QA_HOME, 'qa']];
  const { w, id } = await done(t, { holds, read: false, over: { toChat: 'review', body: 'the secret plan' } });
  for (const chat of [KB_HOME, QA_HOME]) {
    const { text } = await refusedAndUnchanged(w, { ends: id, outcome: 'done' }, { chat });
    for (const secret of ['the secret plan', 'kb-b', ADDRESS.get(B), 'review']) assert.ok(!text.includes(secret), text);
  }
  await readIt(w, id, KB_REVIEW);
  await refusedAndUnchanged(w, { ends: id, outcome: 'done' }); // also once it was read there
  assert.equal((await end(w, { ends: id, outcome: 'done' }, { chat: KB_REVIEW })).status, 'ended');
});

test('a chat with no name and a worker can end nothing', T, async (t) => {
  const { w, id } = await done(t);
  await settled(w);
  for (const caller of [{ chat: null }, {}, undefined, { chat: TEMPORARY }, { chat: null, worker: true }]) {
    const before = tables(w.store);
    const out = await w.tools.send({ ends: id, outcome: 'done' }, caller);
    assert.equal(out.status, 'refused', `${JSON.stringify(caller)}: ${out.text}`);
    assert.ok(out.text.startsWith('not ended: '), out.text);
    assert.deepEqual(tables(w.store), before);
  }
});

test('a second end is refused, and the answer says how and when the job ended', T, async (t) => {
  for (const takes of [JOBS, LONG]) {
    const { w, id } = await done(t, { takes });
    assert.notEqual((await end(w, { ends: id, outcome: 'failed', body: 'no access' })).status, 'refused');
    await w.drain();
    w.time.now = LATER + DAY;
    const { text } = await refusedAndUnchanged(w, { ends: id, outcome: 'done', body: 'it works now' });
    assert.match(text, /failed/);
    assert.ok(text.includes('2027-01-15 09:01'), text); // LATER
  }
});

test('two calls at once: one ends the job, the other is refused', T, async (t) => {
  const { w, id } = await done(t);
  const all = await Promise.all(['done', 'failed'].map((outcome) => end(w, { ends: id, outcome }, undefined, w.toolsWith())));
  assert.deepEqual(all.map((out) => out.status).sort(), ['ended', 'refused']);
  assert.equal(endRows(w.store).length, 1);
  assert.equal(jobRecord(w, id).ended, endRows(w.store)[0].payload.outcome);
});

// ------------------------------------------------------------ one transaction

const failsAsAWhole = async (w, args) => {
  await settled(w);
  const before = tables(w.store);
  const out = await end(w, args).catch((error) => ({ status: 'threw', text: error.message }));
  assert.ok(!['ended', 'published', 'unknown'].includes(out.status), `it cannot say that the job ended: ${out.text}`);
  assert.deepEqual(tables(w.store), before);
};

for (const [takes, kind] of [[JOBS, 'end'], [LONG, 'notice']]) {
  for (const read of [true, false]) {
    test(`when the ${kind} cannot be queued, nothing is recorded, and the next call ends the ${read ? 'read' : 'unread'} job`, T, async (t) => {
      const { w, id } = await done(t, { takes, read });
      const allow = forbid(w.store, `INSERT ON outbox WHEN NEW.kind = '${kind}'`);
      await failsAsAWhole(w, { ends: id, outcome: 'done', body: 'all done' });
      allow();
      assert.notEqual((await end(w, { ends: id, outcome: 'done' })).status, 'refused');
      assert.equal(jobRecord(w, id).ended, 'done');
    });
  }

  test(`when the record cannot be written, no ${kind} is queued`, T, async (t) => {
    const { w, id } = await done(t, { takes });
    const allow = forbid(w.store, `UPDATE ON messages WHEN NEW.message_id = '${id}'`);
    await failsAsAWhole(w, { ends: id, outcome: 'done' });
    allow();
    assert.notEqual((await end(w, { ends: id, outcome: 'done' })).status, 'refused');
    assert.equal(endRows(w.store).length + noticeRows(w.store).length, 1);
  });
}

// ------------------------------------------------------------ the sender of the job

test('the side that handed the job over cannot end it', T, async (t) => {
  const w = await world(t);
  const id = await handOver(w.tools, { chat: KB_HOME });
  await refusedAndUnchanged(w, { ends: id, outcome: 'done' });
});
