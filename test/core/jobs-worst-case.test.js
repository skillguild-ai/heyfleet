// The worst-case answer of `inbox`, measured again with the lines of a job and
// the closing line of a message that is no job with the sender's setting (step
// 5.6 of the change hand-over-jobs-with-trust-per-friend): every answer stays
// under 10,240 bytes in UTF-8, also for 7,500 bytes made only of the shortest
// lines that get `> `, with the longest addresses and account, for another name
// and chat, while the Google login fails, with 100 more messages that wait and
// 100 other open jobs.
// Spec: message-delivery "One message at a time" (scenarios "Worst-case quoted
// text", "A text at the limit in English", "A text at the limit in Chinese");
// design.md of the change, "How long a text can be" (the step that writes the
// lines of a waiting job measures the worst case again, and shortens the lines
// rather than the limit).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idText } from '../../core/friends.js';
import { signBoth } from '../../core/signature.js';
import { seal } from '../../core/seal.js';
import { A, NOW, MINUTE, DAY, frame, hex, notice, seedsOf, xwingPublic } from './helpers/messages.js';
import { peer } from './helpers/peers.js';
import { world, freshId } from './helpers/read-report.js';
import { rawSigned, messageRow, jobFrom } from './helpers/ends.js';
import { PROBLEM, writeKey } from './helpers/login-issue173.js';
import {
  FYI, LOOKS_FIRST, MAX_ANSWER_BYTES, JOB_WAITS_TOLD, JOB_WAITS, JOB_AT_ONCE, bytes, split, assertOnlyQuoted,
  NO_JOB_CLOSES, CLOSE_ASK, CLOSE_STARTED, closeWaits,
} from './helpers/answers.js';

const T = { timeout: 120_000 };
const long = (c) => c.repeat(32);
const ACCOUNT = `${'a'.repeat(308)}@example.com`;
const TOKEN = 'not.a.token'; // the longest words about an account: "token did not match"
// The shortest lines that get `> `: 440 × 17 + 16 + 4 = 7,500 bytes, 441 quoted lines (+882 bytes).
const WORST_NOTICE = `${'<heyfleet notice\n'.repeat(440)}<heyfleet notice    `;
const WORST_REPORT = `${'<heyfleet report\n'.repeat(440)}<heyfleet report    `;
const BODIES = ['a'.repeat(7500), '字'.repeat(2500), WORST_NOTICE, WORST_REPORT];

// A job (byte wake 2) from `from`, with a token that does not match, so the
// first line has the longest words about its account.
function jobWithToken({ from, id = freshId(), fromBot, toBot, toChat, replyTo, body, created, expires }) {
  const signed = rawSigned({
    kind: 'notice', from: from.id, to: A.id, id, created, expires, account: ACCOUNT,
    payload: { fromBot, toBot, toChat, replyTo, wakeByte: 2, body },
  });
  const sig = signBoth(signed, seedsOf(from));
  const attributes = { v: '1', k: 'notice', to: idText(A.id) };
  const data = seal(xwingPublic(A), attributes, frame(signed, sig.ed25519, sig.mldsa, Buffer.from(TOKEN, 'utf8')));
  const ackId = `ack-${hex(id)}`;
  return { pulled: { ackId, messageId: `pubsub-${ackId}`, data, attributes }, idHex: hex(id) };
}

test('Worst-case quoted text: every answer for a job (waiting, read again, at once, started) and for a message that is no job from a sender that is ask stays under 10,240 bytes', T, async (t) => {
  const sender = peer(0x71, `${long('p')}/${long('m')}/${long('h')}`, ACCOUNT);
  const w = await world(t, { friends: [sender], reporting: [], holds: [['chat-main', 'main']] });
  w.mailroom = false;
  writeKey(w.store);
  const base = {
    from: sender, fromBot: long('b'), toBot: long('t'), toChat: long('c'),
    replyTo: `${long('p')}/${long('m')}/${long('h')}/${long('r')}/${long('k')}`,
    created: NOW, expires: NOW + DAY,
  };
  const read = (args) => w.tools.inbox(args, { chat: 'chat-main' });

  // 100 other open jobs, read here, and 100 messages that wait unread, so both
  // numbers have 3 digits.
  const open = Array.from({ length: 100 }, () => jobWithToken({ ...base, body: 'open' }));
  const others = Array.from({ length: 100 }, (_, i) => notice({ ...base, account: ACCOUNT, n: 100 + i, created: NOW + MINUTE, wake: true, body: 'waits' }));
  const jobs = BODIES.map((body) => ({ body, m: jobWithToken({ ...base, body, created: NOW + 2 * MINUTE }) }));
  const plain = BODIES.flatMap((body, i) => [true, false].map((wake, j) => ({
    body, wake, m: notice({ ...base, account: ACCOUNT, n: 10 + 2 * i + j, body, wake, created: NOW + 2 * MINUTE, token: TOKEN }),
  })));
  const all = [...open, ...others, ...jobs.map((x) => x.m), ...plain.map((x) => x.m)];
  const stored = await w.receive(all, { now: NOW + 3 * MINUTE });
  assert.ok(stored.every((r) => r.result === 'stored'), 'set-up: all stored');
  w.time.now = NOW + 4 * MINUTE;
  for (const job of open) assert.equal((await read({ id: job.idHex })).status, 'ok', 'set-up: an open job is read');

  let largest = 0;
  const measure = (answer, what, { body, close }) => {
    assert.equal(answer.status, 'ok', `${what}: ${answer.text}`);
    assert.ok(answer.text.startsWith(`${PROBLEM}\n\n`), `${what} set-up: the login fails`);
    assert.ok(answer.text.includes(`for ${long('t')}/${long('c')}`), `${what} set-up: for another name and chat`);
    assert.ok(answer.text.includes(`account ${ACCOUNT} (token did not match)`), `${what} set-up: the whole account, the longest words`);
    assert.match(answer.text, /\n\d{3} more unread messages wait: /, `${what} set-up: the line about the others, with 3 digits`);
    assert.match(answer.text, /\n\d{3} other open jobs; /, `${what} set-up: the line about the open jobs, with 3 digits`);
    const size = bytes(answer.text);
    assert.ok(size < MAX_ANSWER_BYTES, `${what}: the answer has ${size} bytes, and must have fewer than ${MAX_ANSWER_BYTES}`);
    const { text } = split(answer.text.slice(PROBLEM.length + 2), undefined, close);
    if (body === WORST_NOTICE || body === WORST_REPORT) {
      assert.equal(bytes(text), 7500 + 441 * 2, `${what}: every one of the 441 lines is quoted`);
      assert.doesNotMatch(text, LOOKS_FIRST);
      assertOnlyQuoted(text, body);
    } else {
      assert.equal(text, body, `${what}: the whole text`);
    }
    largest = Math.max(largest, size);
  };

  // A job that waits: its first reading, with the sentence that Heyfleet tells
  // the sender, and a later reading.
  for (const { body, m } of jobs) {
    const first = await read({ id: m.idHex });
    assert.ok(first.text.split('\n').includes(JOB_WAITS_TOLD), 'set-up: the longest line of a waiting job');
    measure(first, 'a waiting job, first reading', { body, close: closeWaits(m.idHex) });
    const again = await read({ id: m.idHex });
    assert.ok(again.text.split('\n').includes(JOB_WAITS), 'set-up: read again');
    measure(again, 'a waiting job, read again', { body, close: closeWaits(m.idHex) });
  }
  // A message that is no job, from a sender that is ask, with and without the line for information.
  for (const { body, wake, m } of plain) {
    const answer = await read({ id: m.idHex });
    if (!wake) assert.ok(answer.text.includes(FYI), 'set-up: for information');
    assert.equal(answer.text.split('\n').at(-1), CLOSE_ASK, 'set-up: the longer closing line');
    measure(answer, `a message that is no job${wake ? '' : ', for information'}`, { body, close: NO_JOB_CLOSES });
  }
  // A job that starts at once, and one started by the word, read again.
  w.time.now = NOW + 5 * MINUTE;
  const set = await w.tools.friends({ action: 'jobs', address: `${long('p')}/${long('m')}/${long('h')}`, start: 'at-once' });
  assert.equal(set.status, 'ok', `set-up: ${set.text}`);
  const later = BODIES.map((body) => ({ body, m: jobWithToken({ ...base, body, created: NOW + 5 * MINUTE }) }));
  assert.ok((await w.receive(later.map((x) => x.m), { now: NOW + 6 * MINUTE })).every((r) => r.result === 'stored'), 'set-up');
  w.time.now = NOW + 7 * MINUTE;
  for (const { body, m } of later) {
    const answer = await read({ id: m.idHex });
    assert.ok(answer.text.split('\n').includes(JOB_AT_ONCE('2027-01-15 08:06')), `set-up: at once: ${answer.text.slice(0, 1500)}`);
    measure(answer, 'a job at once', { body, close: CLOSE_STARTED });
  }
  const worded = jobs[2].m.idHex;
  assert.equal((await read({ start: worded })).status, 'ok', 'set-up: started by the word');
  measure(await read({ id: worded }), 'a job started by the word', { body: WORST_NOTICE, close: CLOSE_STARTED });
  assert.equal(messageRow(w.store, worded).start, 'word');
  assert.ok(largest > 7500 + 882 + 1000, `set-up: the worst answer holds the quoting and all lines (${largest} bytes)`);
});

test('A text at the limit, in English and in Chinese: a job of 7,500 letters or 2,500 Chinese characters comes whole in one answer under 10,240 bytes', T, async (t) => {
  const w = await world(t, { holds: [['chat-kq', 'kq']] });
  w.mailroom = false;
  for (const body of ['a'.repeat(7500), '字'.repeat(2500)]) {
    const job = jobFrom({ body, created: w.time.now - MINUTE });
    assert.equal((await w.receive([job]))[0].result, 'stored', 'set-up');
    const answer = await w.tools.inbox({}, { chat: 'chat-kq' });
    assert.ok(bytes(answer.text) < MAX_ANSWER_BYTES, `${bytes(answer.text)} bytes`);
    assert.equal(split(answer.text, undefined, closeWaits(job.idHex)).text, body);
  }
});
