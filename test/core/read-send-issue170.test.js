// What `send` says about being told (2026-12-22): whether heyfleet tells the
// sender when nobody reads the notice, and which chat it tells.
// Spec: openspec message-delivery, "The sender learns what happens to a
//   notice". The real publisher carries the rows out (helpers/read-report.js),
//   so the answer is worked out from what really went out.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { B, C, NOW, MINUTE, ADDRESS } from './helpers/messages.js';
import {
  KQ_HOME, KQ_REVIEW, QA_HOME, QA_REVIEW, world, readOf, sentRow, sentRows, NO_CLEAR_ANSWER, REFUSED_BY_GOOGLE,
} from './helpers/read-report.js';

const T = { timeout: 30_000 };
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const VER_KNOWN = `receiver version: Heyfleet ${PKG_VERSION} (unverified, as far as Heyfleet knows)`;
const VER_NONE = 'receiver version: no valid version received';
const CODEX = "Codex tries to wake the receiving chat now; for a chat in a turn it tries to remind it after its next tool call, or else after that turn. If it cannot be woken, the notice stays unread for that chat's next turn or inbox";
const NOT_TOLD = 'This receiver has not reported reading a notice so far, so you are not told if nobody reads this one; silence says nothing.';
const TOLD = (chat) => `If nobody reads it within 30 minutes, Heyfleet tells ${chat} here.`;
const TOLD_AT_END = (chat) => `If nobody reads it before it expires, Heyfleet tells ${chat} here.`;
const answer = (line, id, ver = VER_NONE) => ['published; ' + CODEX, ...(line ? [line] : []), ver, `id: ${id}`].join('\n');
const HERE = 'owner/mac-a/claude-code';

test('The receiver reports what it reads: send says that heyfleet tells the chat that sends, by name and chat', T, async (t) => {
  const w = await world(t, { holds: [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review']] });
  for (const [chat, name] of [[KQ_HOME, 'kq/home'], [KQ_REVIEW, 'kq/review']]) {
    const out = await w.send({}, { chat });
    assert.equal(out.text, answer(TOLD(name), out.messageId));
  }
});

// 2026-12-22: send names only a chat that is there, so each name of this test is
// held by a chat now. What it says when nobody holds one: sender-truth.test.js.
test('send names the chat of reply_to when that is in this app, else the home of the name that sends', T, async (t) => {
  const w = await world(t, { holds: [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review'], [QA_HOME, 'qa'], [QA_REVIEW, 'qa', 'review']] });
  for (const [reply, name] of [
    [`${HERE}/qa/review`, 'qa/review'],
    [`${HERE}/qa`, 'qa/home'],
    [`${ADDRESS.get(C)}/qa/review`, 'kq/home'],
    [`${HERE}-2/qa/review`, 'kq/home'], // another app whose address only starts like this one
  ]) {
    const out = await w.send({ reply_to: reply }, { chat: KQ_REVIEW });
    assert.equal(out.text, answer(TOLD(name), out.messageId), reply);
  }
});

test('The receiver has reported nothing so far: send says that the sender is not told and that silence says nothing', T, async (t) => {
  const w = await world(t, { reporting: [] });
  const out = await w.send();
  assert.equal(out.text, answer(NOT_TOLD, out.messageId, VER_KNOWN));
});

test('a notice for information has no such line, whether the receiver reports or not', T, async (t) => {
  const w = await world(t, { friends: [B, C], reporting: [B] });
  const known = await w.send({ fyi: true });
  assert.equal(known.text, answer(null, known.messageId));
  const other = await w.send({ fyi: true, to: `${ADDRESS.get(C)}/ops` });
  assert.match(other.text, /^published; [^\n]+\nreceiver version: [^\n]+\nid: [0-9a-f]{32}$/);
});

test('one friend that reports says nothing about another', T, async (t) => {
  const w = await world(t, { friends: [B, C], reporting: [B] });
  const other = await w.send({ to: `${ADDRESS.get(C)}/ops` });
  assert.equal(other.text.split('\n')[1], NOT_TOLD);
  const known = await w.send();
  assert.equal(known.text, answer(TOLD('kq/home'), known.messageId));
});

test('a notice that expires in less than 30 minutes: send speaks of its end', T, async (t) => {
  const w = await world(t);
  const short = await w.send({ lifetime: 1799 });
  assert.equal(short.text, answer(TOLD_AT_END('kq/home'), short.messageId));
  const longer = await w.send({ lifetime: 1801 });
  assert.equal(longer.text, answer(TOLD('kq/home'), longer.messageId));
});

// The notice lives an hour from its writing; only 15 minutes are left when it goes out.
test('a retry that goes out less than 30 minutes before the end: send speaks of its end, too', T, async (t) => {
  const w = await world(t);
  w.google.fail = REFUSED_BY_GOOGLE;
  const { messageId } = await w.send({ lifetime: 3600 }, { status: 'not-sent' });
  w.google.fail = null;
  w.time.now = NOW + 45 * MINUTE;
  const again = await w.send({ retry: messageId });
  assert.equal(sentRow(w.store, messageId).due, NOW + 60 * MINUTE);
  assert.equal(again.text, answer(TOLD_AT_END('kq/home'), messageId));
});

// 2026-12-22: the line was gone once the notice was read, and the sender could
// not know why. Every answer without fyi has the line now.
test('a retry of a published notice says the same again; once it was read, the line says that', T, async (t) => {
  const w = await world(t);
  const first = await w.send();
  assert.equal(first.text, answer(TOLD('kq/home'), first.messageId), 'set-up');
  assert.equal((await w.send({ retry: first.messageId })).text, first.text);
  await w.receive([readOf(first.messageId)]);
  assert.equal((await w.send({ retry: first.messageId })).text, answer('The receiver has reported reading this notice.', first.messageId, VER_NONE));
});

// 2026-12-22: it had no line; now it says that the report came, for the same reason.
test('a retry of a notice that was reported says so, and that no second report comes', T, async (t) => {
  const w = await world(t);
  const { messageId } = await w.send();
  await w.run([{ at: NOW + 20 * MINUTE }, { at: NOW + 31 * MINUTE }]);
  assert.equal(w.reports().length, 1, 'set-up: reported');
  assert.equal((await w.send({ retry: messageId })).text,
    answer('Heyfleet has already reported that nobody read it within 30 minutes; no second report comes.', messageId));
});

test('"outcome unknown" and "not sent" keep their texts, with no line about being told', T, async (t) => {
  const w = await world(t);
  w.google.fail = NO_CLEAR_ANSWER;
  const unknown = await w.send({}, { status: 'unknown' });
  assert.equal(unknown.text, `outcome unknown: Google answered HTTP 503, which leaves it open; send again with retry "${unknown.messageId}" to resend it with the same id\n${VER_NONE}`);
  w.google.fail = REFUSED_BY_GOOGLE;
  const refused = await w.send({}, { status: 'not-sent' });
  assert.equal(refused.text, `not sent: Google refused it (HTTP 403)\n${VER_NONE}\nid: ${refused.messageId}`);
});

test('a send that is refused before it is queued lists nothing', T, async (t) => {
  const w = await world(t);
  await w.send({ to: `${ADDRESS.get(C)}/ops` }, { status: 'not-sent' });
  await w.send({ body: 'x'.repeat(7501) }, { status: 'not-sent' });
  assert.deepEqual(sentRows(w.store), []);
});
