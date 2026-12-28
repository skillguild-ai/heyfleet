// Tests of the one waiting line in Copilot (core/copilot-waker.js: copilotSend
// and wakeDue).
//
// Requirement: openspec/changes/announce-an-unread-wake-again, harness-plugins
// "A wake that nobody read is retried once": at most one line of the plugin
// waits in a chat's queue at a time, and it counts for every unread notice; in
// GitHub Copilot a line is sent at once when none of ours waits, and not while
// one waits. Decision 13 of that change (2026-12-28) says how the waker knows:
// after `session send` ended well, it reads the app's answers to the move into
// the running turn (`session queue <chat> --json`, then `session queue
// send-now <chat> <id> --json`), which it already runs. When those answers do
// not show that the line left the queue, the send calls `waits()`, and the
// line counts as waiting until the chat reads or the chat's shared retry is
// due. The send's own answer (true, false or 'unknown') does not change.
// Accepted limit (maintainer, 2026-12-28): when the queue or the answer of the
// move cannot be read, a new notice's reminder can wait for that line or for
// the retry.
//
// Written from the requirement and the public interface only, before the code
// (2026-12-28). No test waits on real time: every round is one wakeDue call at
// a `now` the test gives, and the 5 minutes are written out here. run is a
// stand-in: no test runs the GitHub Copilot app or its `github`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as waker from '../../core/copilot-waker.js';
import { claimAnnouncements, attemptCount } from '../../core/notices.js';
import { createTools } from '../../core/tools.js';
import { scratch } from './helpers/procs.js';
import { A, T0, SECOND, MINUTE } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { APP, runRecorder, exitError, spawnError, timeoutError, claimedIds } from '../plugins/copilot/waker-helpers.js';

const { copilotSend, wakeDue, clearWake } = waker;

const line = (n, bot = 'kq') =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;

// ============================================================ copilotSend calls waits()

const CHAT_ID = '1a2b3c4d-1111-4222-8333-944445555666';
const OURS = line(1);
const item = (id, text, more = {}) => ({ id, display_text: text, kind: 'message', source: 'user', ...more });
const out = (stdout) => ({ stdout, stderr: '' });
const json = (value) => out(`${JSON.stringify(value, null, 2)}\n`);
const listing = (...items) => json({ items, steering: [] });
const MOVED = json({ outcome: { changed: true, steered: true }, items: [] });

// A stand-in for the app's program: `session send` ends with exit 0 unless the
// test says otherwise; the queue and the move answer as the test says.
function app({ send = async () => out(''), queue = async () => listing(), move = async () => MOVED } = {}) {
  const { runs, run } = runRecorder((file, args, options) => {
    if (args[0] === 'session' && args[1] === 'send') return send(file, args, options);
    if (args[0] === 'session' && args[1] === 'queue' && args[2] === 'send-now') return move(file, args, options);
    if (args[0] === 'session' && args[1] === 'queue') return queue(file, args, options);
    return Promise.reject(exitError(2, `unknown command: ${args.join(' ')}`));
  });
  return { runs, run };
}

// One send with a waits() that counts its calls: [answer, calls].
async function sendOnce(a) {
  let calls = 0;
  const answer = await copilotSend(APP, { run: a.run })(CHAT_ID, OURS, { waits: () => { calls += 1; } });
  return [answer, calls];
}

test('our line is still in the queue after the send: waits() is called when the move fails or our item\'s id is unsafe, and the send still gives true', async (t) => {
  const cases = [
    ['send-now exits 1', { queue: async () => listing(item('2', OURS)), move: async () => { throw exitError(1, 'error\n'); } }],
    ['send-now times out', { queue: async () => listing(item('2', OURS)), move: async () => { throw timeoutError(); } }],
    ['send-now cannot start', { queue: async () => listing(item('2', OURS)), move: async () => { throw spawnError(); } }],
    ['our item\'s id is empty', { queue: async () => listing(item('', OURS)) }],
    ['our item\'s id starts with -', { queue: async () => listing(item('--help', OURS)) }],
    ['our item\'s id is a number', { queue: async () => listing(item(2, OURS)) }],
  ];
  for (const [what, given] of cases) {
    await t.test(what, async () => {
      const [answer, calls] = await sendOnce(app(given));
      assert.equal(answer, true, 'the send\'s answer stays true');
      assert.ok(calls > 0, 'waits() was called: the line did not leave the queue');
    });
  }
});

test('the queue\'s answer cannot be read: waits() is called, and the send still gives true', async (t) => {
  const ours = item('2', OURS);
  const cases = [
    ['no JSON', async () => out('No queued messages.\n')],
    ['JSON cut off', async () => out(listing(ours).stdout.slice(0, -5))],
    ['no answer at all', async () => undefined],
    ['no items', async () => json({ queue: [ours] })],
    ['items null', async () => json({ items: null })],
    ['items one item', async () => json({ items: ours })],
    ['the queue call exits 2', async () => { throw exitError(2, 'unknown command\n'); }],
    ['the queue call exits 1 with other text', async () => { throw exitError(1, 'error: something else\n'); }],
    ['the queue call times out', async () => { throw timeoutError(); }],
    ['the queue call cannot start', async () => { throw spawnError(); }],
  ];
  for (const [what, queue] of cases) {
    await t.test(what, async () => {
      const [answer, calls] = await sendOnce(app({ queue }));
      assert.equal(answer, true, 'the send\'s answer stays true');
      assert.ok(calls > 0, 'waits() was called');
    });
  }
});

test('the answers show that our line left the queue: waits() is not called', async (t) => {
  const cases = [
    ['send-now exits 0', { queue: async () => listing(item('2', OURS)) }],
    ['send-now exits 0 with another answer', { queue: async () => listing(item('2', OURS)), move: async () => json({ outcome: { changed: false, steered: false } }) }],
    ['an empty queue (an idle chat took the line)', { queue: async () => listing() }],
    ['only the user\'s messages in the queue', { queue: async () => listing(item('1', 'hello'), item('2', `${OURS} Thanks.`)) }],
    ['our line with another count only', { queue: async () => listing(item('1', line(2))) }],
    ['the queue call: not found: live session', { queue: async () => { throw exitError(1, `not found: live session ${CHAT_ID}\n`); } }],
  ];
  for (const [what, given] of cases) {
    await t.test(what, async () => {
      const [answer, calls] = await sendOnce(app(given));
      assert.equal(answer, true);
      assert.equal(calls, 0, 'waits() was not called');
    });
  }
});

test('the send\'s answer is as before when waits is given: false for a failed send, \'unknown\' for an uncertain one', async (t) => {
  const cases = [
    ['exit 1', async () => { throw exitError(1, 'not found: session\n'); }, false],
    ['a time-out', async () => { throw timeoutError(); }, 'unknown'],
  ];
  for (const [what, send, expected] of cases) {
    await t.test(what, async () => {
      const [answer] = await sendOnce(app({ send, queue: async () => listing(item('2', OURS)) }));
      assert.equal(answer, expected);
    });
  }
});

// ============================================================ wakeDue: a line that waits

const CHAT = 'chat-1';
const START = T0 + 10 * MINUTE; // minute 0 of each timeline
const at = (minutes) => START + minutes * MINUTE;
const EXPIRES = at(120);

// CHAT holds kq/home. The send is a stand-in that records { at, line } and
// answers true; w.waits(line) says whether it calls waits() for that send.
async function world(t) {
  const s = scratch(t, 'wake-waits-copilot-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  const { store } = ctx;
  const w = { s, ctx, store, sends: [], now: START, waitsFor: () => false };
  w.send = async (chat, text, options = {}) => {
    w.sends.push({ at: w.now, chat, line: text });
    if (w.waitsFor(w.sends.length) && typeof options.waits === 'function') options.waits();
    return true;
  };
  w.round = (when) => {
    w.now = when;
    return wakeDue(store, { lease: ctx.lease, send: w.send, now: when, log: () => {} });
  };
  w.rounds = async (from, to) => {
    for (let m = from; m <= to; m += 1) await w.round(at(m));
  };
  let n = 0;
  // over: fields of the notice to change, such as an earlier `expires`.
  w.notice = async (when, over = {}) => {
    n += 1;
    const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when });
    return made;
  };
  const tools = createTools({
    store,
    identity: A,
    address: 'owner/mac-a/copilot',
    account: 'a-msg@example.com',
    clock: () => w.now,
    onInboxRead: (db, chat) => clearWake(db, chat),
  });
  w.read = (when) => {
    w.now = when;
    return tools.inbox({}, { chat: CHAT });
  };
  w.attempts = (made) => attemptCount(store, { messageId: made.id, chat: CHAT, channel: 'send' });
  w.timeline = () => w.sends.map((x) => [(x.at - START) / MINUTE, x.chat, x.line]);
  await setIdentity(store, CHAT, 'kq');
  return w;
}

const sent = (minute, n) => [minute, CHAT, line(n)];

test('a line whose send called waits() still waits: B at 2 gets no send of its own, is announced by that line, and the shared retry at 5 counts both; nothing more', async (t) => {
  const w = await world(t);
  w.waitsFor = (k) => k === 1; // only A's send finds its line still queued
  const a = await w.notice(at(0));
  await w.round(at(0));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'set-up: A\'s line');
  await w.round(at(1));
  const b = await w.notice(at(2));
  await w.round(at(2));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no send for B while A\'s line waits');
  assert.deepEqual(claimedIds(w.store, CHAT), [a.id, b.id].sort(), 'B is claimed: the waiting line announces it');
  assert.equal(w.attempts(b), 1, 'and B has its attempt');
  assert.equal(claimAnnouncements(w.store, { chat: CHAT, now: at(2) + SECOND }).claimed, 0, 'so a session start does not hint B again');
  await w.rounds(3, 4);
  assert.deepEqual(await w.round(at(5) - 1), [], 'none before 5');
  await w.round(at(5));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 2)], 'the shared retry at 5, counting both');
  await w.rounds(6, 119);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 2)], 'no third wake of A, and no line of B\'s own');
});

test('a line whose send called waits() stops waiting once the chat reads: a later notice is sent at once, and has its own retry 5 minutes after', async (t) => {
  const w = await world(t);
  w.waitsFor = (k) => k === 1;
  await w.notice(at(0));
  await w.round(at(0));
  await w.read(at(1));
  await w.notice(at(2));
  await w.round(at(2));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 1)], 'B is sent at once after the read');
  await w.rounds(3, 6);
  await w.round(at(7));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 1), sent(7, 1)], 'B\'s retry at 7, none for A');
});

test('a line whose send called waits() stops waiting when the shared retry is due: a notice after the retry is sent at once', async (t) => {
  const w = await world(t);
  w.waitsFor = (k) => k === 1; // the retry's send finds its line gone
  await w.notice(at(0));
  await w.round(at(0));
  await w.rounds(1, 5);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)], 'set-up: the retry at 5');
  await w.notice(at(6));
  await w.round(at(6));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1), sent(6, 2)], 'C is sent at once');
});

// A send that never calls waits() is as before: B is sent at once (the test "a
// notice that came in the 5 minutes is sent at once ..." in
// copilot-waker-again.test.js, unchanged).
test('a send that never calls waits(): B at 2 is sent at once, as before', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.round(at(0));
  await w.notice(at(2));
  await w.round(at(2));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2)]);
});

// ============================================================ wakeDue with copilotSend

// The same rounds with the real copilotSend and a stand-in run. A line counts
// as waiting from its send until the queue shows nothing of ours, the move is
// confirmed, the chat reads, or the shared retry is due. In an idle chat the
// send starts a turn at once, so the queue holds nothing of ours and the line
// does not wait. stuck: the queue holds our line just sent and send-now fails.
function withApp(w, { stuck }) {
  let last;
  const a = app({
    send: async (file, args) => { last = args[3]; return out(''); },
    queue: async () => (stuck ? listing(item('7', last)) : listing(item('1', 'the user\'s own message'))),
    move: async () => { throw exitError(1, 'error: could not move\n'); },
  });
  const real = copilotSend(APP, { run: a.run });
  w.send = async (chat, text, options = {}) => {
    w.sends.push({ at: w.now, chat, line: text });
    return real(chat, text, options);
  };
  return a;
}

test('copilotSend in an idle chat: the queue holds nothing of ours, so A\'s line does not wait; B at 2 is sent at once, and one retry at 5 counts both', async (t) => {
  const w = await world(t);
  withApp(w, { stuck: false });
  await w.notice(at(0));
  await w.round(at(0));
  await w.round(at(1));
  await w.notice(at(2));
  await w.round(at(2));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2)], 'B is sent at once');
  await w.rounds(3, 4);
  await w.round(at(5));
  await w.rounds(6, 30);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(5, 2)], 'one retry at 5, for both; nothing more');
});

test('copilotSend while our line stays queued and send-now fails: A\'s line waits; B at 2 is not sent, and the retry at 5 counts 2; nothing more', async (t) => {
  const w = await world(t);
  withApp(w, { stuck: true });
  await w.notice(at(0));
  await w.round(at(0));
  await w.round(at(1));
  const b = await w.notice(at(2));
  await w.round(at(2));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no send for B while A\'s line waits');
  assert.equal(w.attempts(b), 1, 'B is announced by the waiting line');
  await w.rounds(3, 4);
  await w.round(at(5));
  await w.rounds(6, 30);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 2)], 'the retry at 5, counting 2; nothing more');
});

// The notice that the waiting line announces owes its retry from that line,
// also when the line's own first notice is gone before the retry is due (spec
// "A wake that nobody read is retried once": a notice that comes while a line
// of ours waits "is announced by it and owes its retry from it"; 2026-12-28).
// Codex has the same case: waker-no-wait.test.js, "the conflict case". The
// case where A routes to another chat instead is not tested here.
test('copilotSend while our line stays queued and send-now fails: B at 2 is announced by A\'s waiting line, A expires at 4, B stays unread: the shared retry still comes at 5, for B, counting 1; nothing more', async (t) => {
  const w = await world(t);
  withApp(w, { stuck: true });
  await w.notice(at(0), { expires: at(4) });
  await w.round(at(0));
  await w.round(at(1));
  const b = await w.notice(at(2));
  await w.round(at(2));
  assert.deepEqual(w.timeline(), [sent(0, 1)], 'no send for B while A\'s line waits');
  assert.equal(w.attempts(b), 1, 'set-up: B is announced by the waiting line');
  await w.rounds(3, 4);
  assert.deepEqual(await w.round(at(5) - 1), [], 'none before 5');
  await w.round(at(5));
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)], 'the retry at 5, for B alone');
  await w.rounds(6, 30);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)], 'nothing more');
});
