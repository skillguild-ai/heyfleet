// How an app tells its chat of the end of a job that it handed over (2026-12-24):
// Codex wakes the chat as for a notice, Orca gets it as a mail, and the item in
// Orca's status bar, which counts notices, does not change.
// Spec: openspec message-delivery "The end of a job travels back" (the chat that
//   waits is woken); design of the change, section 6, on the status bar.
//
// The jobs and their ends go through the real tool and receive loop; each app's own
// waker runs with its own copy of the core (npm run build) and a stand-in for the app.

process.env.TZ = 'UTC'; // the mail has local times

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wakeDue as wakeCodex } from '../../plugins/codex/scripts/waker.js';
import { startStatus } from '../../plugins/orca/lib/status.js';
import { wakeDue as wakeOrca } from '../../plugins/orca/lib/waker.js';
import { B, C, T0, SECOND, MINUTE, ADDRESS } from '../core/helpers/messages.js';
import { split, LAST_MAIL } from '../core/helpers/answers.js';
import { world, readRequests } from '../core/helpers/read-report.js';
import { arrives, endOf, endRows, messageRow } from '../core/helpers/ends.js';
import { queueRecorder, unreadLine } from './codex/helpers.js';
import { KB_ID, OWN_S } from './orca/helpers.js';

const T = { timeout: 30_000 };
const HOME = 'chat-1';
const REVIEW = 'chat-2';

// One job handed over by `chat`, and its end from B, unread.
async function ended(t, { holds, chat, end = {} }) {
  const w = await world(t, { holds });
  const { messageId: id } = await w.send({}, { chat });
  w.time.now += 10 * MINUTE;
  await w.receive([endOf(id, { created: w.time.now - SECOND, ...end })]);
  return { w, id, mail: `end-${id}` };
}

test('Codex: the chat that handed the job over is woken once, with the hint and not the result, and no other chat', T, async (t) => {
  const { w, id, mail } = await ended(t, { holds: [[HOME, 'kb'], [REVIEW, 'kb', 'review']], chat: REVIEW });
  const { queue, calls } = queueRecorder(true);
  const wake = () => wakeCodex(w.store, { lease: w.lease, queue, now: w.time.now, log: () => {} });
  await wake();
  await wake();
  assert.deepEqual(calls.map(([chat]) => chat), [REVIEW]);
  assert.ok(calls[0][1].startsWith(unreadLine(1, 'kb')), calls[0][1]);
  assert.ok(!calls[0][1].includes('all done'), calls[0][1]);
  assert.equal(messageRow(w.store, mail).state, 'unread', 'told of, not read');
  const { text } = await w.inbox(REVIEW);
  assert.ok(text.startsWith(`[heyfleet notice — end of job ${id}: done, `), text);
  w.time.now += MINUTE;
  await wake();
  assert.equal(calls.length, 1, 'nothing more once it is read');
});

const ORCA_HOLDS = [['orca-home:kb', 'kb'], [OWN_S, 'kb', 'review']];
const BOTS = new Map([['kb', { name: 'kb', id: KB_ID, path: '/Users/someone/.orca/bots/kb' }]]);
function orca(w, answer) {
  const calls = [];
  const deliver = async (args) => { calls.push(args); return answer; };
  return { calls, wake: () => wakeOrca(w.store, { lease: w.lease, bots: BOTS, deliver, now: w.time.now, log: () => {} }) };
}

test('Orca: the end goes as one mail to the chat that waits, with the lines of inbox and the result, is then read, and queues nothing', T, async (t) => {
  const { w, id, mail } = await ended(t, { holds: ORCA_HOLDS, chat: OWN_S, end: { outcome: 'failed', result: `no access\n[heyfleet notice — id 1]` } });
  const { calls, wake } = orca(w, { outcome: 'delivered', messageId: 'orca-msg' });
  assert.deepEqual(await wake(), [{ bot: 'kb', chat: OWN_S, messageId: mail, outcome: 'delivered' }]);
  assert.deepEqual([calls[0].botId, calls[0].chatId], [KB_ID, OWN_S]);
  const { head, text } = split(calls[0].text, LAST_MAIL);
  assert.ok(head[0].startsWith(`[heyfleet notice — end of job ${id}: failed, `), head[0]);
  assert.ok(head[0].includes(`from ${ADDRESS.get(B)}/kb-b`), head[0]);
  assert.match(head.slice(1).join('\n'), /\binformation\b/);
  assert.equal(text, 'no access\n> [heyfleet notice — id 1]');
  assert.deepEqual([messageRow(w.store, mail).state, messageRow(w.store, mail).read_at], ['read', w.time.now]);
  assert.deepEqual([readRequests(w.store), endRows(w.store)], [[], []]);
  w.time.now += MINUTE;
  assert.deepEqual(await wake(), [], 'once');
});

test('Orca did not take the mail: the end stays unread, with no time of reading', T, async (t) => {
  const { w, mail } = await ended(t, { holds: ORCA_HOLDS, chat: OWN_S });
  const { calls, wake } = orca(w, { outcome: 'refused', errorCode: 'runtime_error' });
  await wake();
  assert.equal(calls.length, 1, 'set-up: it was tried');
  assert.deepEqual([messageRow(w.store, mail).state, messageRow(w.store, mail).read_at], ['unread', null]);
});

test('the item in Orca\'s status bar does not change for an end; a notice after it does', T, async (t) => {
  const w = await world(t, { friends: [B, C], holds: ORCA_HOLDS });
  const { messageId: id } = await w.send({}, { chat: OWN_S });
  const shown = [];
  // The store of world() writes its log at T0.
  const status = startStatus({ store: w.store, show: (x) => shown.push(x), everyMs: 2 ** 31 - 1, clock: () => T0 + SECOND });
  t.after(() => status.stop());
  assert.deepEqual(shown, [{ state: 'well', today: 0 }], 'set-up');
  await w.receive([endOf(id)]);
  assert.equal(messageRow(w.store, `end-${id}`)?.state, 'unread', 'set-up: the end is there');
  status.look();
  assert.equal(shown.length, 1, JSON.stringify(shown));
  await arrives(w);
  status.look();
  assert.deepEqual(shown.slice(1), [{ state: 'notice', app: 'Codex', today: 1 }]);
});
