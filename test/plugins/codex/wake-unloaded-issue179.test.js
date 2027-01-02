// Tests of the wake of a Codex chat that is not loaded:
// a Codex chat that was not opened since the ChatGPT app
// started is woken too. The waker (plugins/codex/scripts/waker.js: isWakeMessage,
// wakeRecords, wakeDue with `opens`, inboxRead, promptSeen, openWaiting,
// startWaker with `opener`), the prompt hook (hint.js hintFor) and the tool
// server (server.js startCodexToolServer with `opener`).
// Spec: openspec/specs/harness-plugins/spec.md
//   "Codex plugin in the Codex app" (scenarios "A second notice while the line
//   still waits", "The line starts after its notices were read", "The user's
//   own prompt is never stopped") and "A Codex chat that is not loaded is woken
//   too" (all its scenarios).
//
// The limits, written out here and never read from the code under test: a line
// is given 30 s; a chat can be busy for 5 min after its last prompt or inbox
// call, or after it took its name; a line is lost 1 h after its chat was
// opened, or after it was queued when its chat was never opened; at most one
// chat is opened in 30 s. After a clock was set back each of these counts by
// the distance. Until the maintainer's rule of 2026-12-28 ("no reminder
// waits") a hold of 15 min followed a line's start, and a line that waited
// kept a new line back until it started or was lost. Since the maintainer's
// yes of 2026-12-28 to one waiting line per chat, a notice not yet announced
// in a chat gets its line in the next round unless a line of ours still waits
// there (queued, not seen starting, not lost, and less than 5 min past its
// queueing or its chat's opening for it): then that line announces it, and the
// notice owes its retry from it.
//
// Notices are stored through receiveBatch in a real store under <repo>/.tmp.
// The queue and the opener are stand-ins that record their calls: no test runs
// codex, open or lsappinfo. opener.js itself: opener-issue179.test.js. Since
// 2026-12-22 `behind` gives { app, askedAt } for a yes, or null for a no.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import * as waker from '../../../plugins/codex/scripts/waker.js';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { inTransaction, openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { setChat } from '../../../core/chats.js';
import { markRead } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { removeFriend } from '../../../core/friends.js';
import { scratch } from '../../core/helpers/procs.js';
import { B, C, DAY, HOUR, MINUTE, SECOND, T0, certs } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut } from '../../core/fixtures/held-watch.js';
import {
  APP_CODEX, FAST, TOKENS, codexChat, codexStore, hintObject, hookInput, makeHome, pluginDir, preToolCall,
  queueRecorder, transcript, unreadLine,
} from './helpers.js';

const { wakeDue, wakeMessage, startWaker } = waker;

const NOW = T0 + 5 * MINUTE; // when the first line is queued, in most tests
const GIVEN = 30 * SECOND; // what a line is given to start by itself
const BUSY = 5 * MINUTE;
const HOLD = 15 * MINUTE;
const LOST = HOUR;
// A first line that went out and that nobody read is retried 5 min after its
// start, or after it was queued or its chat was opened when no start was seen
// (2026-12-28). A line whose outcome was uncertain is not retried.
const AGAIN = 5 * MINUTE;
const APART = 30 * SECOND; // between two opened chats
const FRONT_APP = { app: 'com.apple.finder', askedAt: NOW }; // what `behind` gives for a yes
const EMPTY_WAIT_MS = 20;
const HOOK_CLOCK_PRELOAD = [
  "const now = Number(process.env.HEY_TEST_NOW);",
  "if (Number.isFinite(now)) Date.now = () => now;",
].join('\n');

const CHAT = '019b3a51-7d10-7c21-9a01-0a1b2c3d4e5f';
const OTHER = '019b3a52-1f00-7abc-8def-112233445566';

// A new export of waker.js, looked up when it is called, so that a missing one
// fails the test that needs it, by name, after its set-up ran.
const added = (name) => (...args) => {
  assert.equal(typeof waker[name], 'function', `waker.js exports ${name}`);
  return waker[name](...args);
};
const isWakeMessage = added('isWakeMessage');
const inboxRead = added('inboxRead');
const promptSeen = added('promptSeen');
const openWaiting = added('openWaiting');
const wakeRecords = added('wakeRecords');

// Since 2026-12-28 each line of a chat keeps its own record, with its own
// retry, in place of one hold per chat. A record seen through wakeRecords, with
// only what these tests judge, so that a field left out and one set to
// undefined count alike: when its queue ended (at), whether the opener may load
// its chat for it (open), when its chat was opened for it, when it started,
// how many notices its retry is for (ids), and whether its round still runs.
function lineView(record) {
  const view = { at: record.at, ids: record.ids.length };
  if (record.open === true) view.open = true;
  if (Number.isFinite(record.opened)) view.opened = record.opened;
  if (Number.isFinite(record.started)) view.started = record.started;
  if (record.pending === true) view.pending = true;
  return view;
}

// An opener that records its calls. `behind` and `open` are the answers, or
// functions that give them; both can be changed while the test runs.
function fakeOpener({ behind = FRONT_APP, open = true } = {}) {
  const say = { behind, open };
  const asked = [];
  const opened = [];
  return {
    say,
    asked,
    opened,
    opener: {
      behind: async (options) => {
        asked.push(options);
        return typeof say.behind === 'function' ? say.behind(options) : say.behind;
      },
      open: async (chat, options) => {
        opened.push(chat);
        return typeof say.open === 'function' ? say.open(chat, options) : say.open;
      },
    },
  };
}

// chat takes bot/name at `now`, as whoami does. The time is always given: a
// chat that took its name a moment ago counts as busy, so the present time of
// the machine must not get into a test that runs on T0.
function takeName(store, chat, bot, name, now) {
  assert.equal(setChat(store, { chat, bot, name, now }).status, 'set', `set-up: ${chat} takes ${bot}/${name}`);
}

function world(t, { opener: answers, holdClock = false } = {}) {
  const s = scratch(t, 'issue179-');
  const clock = holdClock ? heldClock(t, NOW) : null;
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const { store, lease } = ctx;
  const desktop = transcript(s.dir, 'Codex Desktop');
  const q = queueRecorder(true);
  const o = fakeOpener(answers);
  const logged = [];
  const log = (...args) => logged.push(args.join(' '));
  let n = 0;
  return {
    s, clock, home, ctx, store, lease, desktop, q, o, logged, log,
    take: (chat, bot, name = 'home', now = T0 - DAY) => takeName(store, chat, bot, name, now),
    // One notice for kq, current for a day unless told otherwise. seedLease:
    // another held Lease on the store, for a test that gave the seed lease away.
    notice: async (options = {}, now = NOW, { seedLease } = {}) => {
      n += 1;
      const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, expires: T0 + DAY, ...options }], { now, ...(seedLease ? { seedLease } : {}) });
      return made;
    },
    // One round of the waker, as startWaker does it with an opener.
    wake: (now, options = {}) => wakeDue(store, { lease, queue: q.queue, now, log, opens: true, ...options }),
    round: (now, options = {}) => openWaiting(store, { lease, opener: o.opener, now, log, ...options }),
    // The lines kept for that chat, oldest first, as lineView shows them.
    lines: (chat = CHAT) => wakeRecords(store, chat).map(lineView),
    // The prompt hook in that chat. prompt undefined: an older Codex that gives none.
    prompt: (now, prompt, chat = CHAT, env = {}) => {
      const input = hookInput({ session: chat, transcriptPath: desktop, prompt });
      if (prompt === undefined) delete input.prompt;
      return hintFor({ input, env, home, now });
    },
    // A successful inbox call from that chat, as the tool server makes it.
    inbox: (now, chat = CHAT) => inTransaction(store, () => {
      const read = readAll(store, { chat, now });
      inboxRead(store, chat, { now });
      return read.map((x) => x.body);
    }),
    // The text of the last line queued to that chat.
    line: (chat = CHAT) => q.calls.findLast(([to]) => to === chat)[1],
  };
}

// CHAT holds kq/home and one line waits in it since NOW. With outcome
// 'unknown' the queue's outcome was uncertain: such a line gets no retry and
// keeps the hour of a lost line (2026-12-28), which the tests of that hour need.
async function waitingWorld(t, { outcome = true, ...options } = {}) {
  const w = world(t, options);
  await w.take(CHAT, 'kq');
  w.first = await w.notice();
  const queue = async (chat, message) => {
    w.q.calls.push([chat, message]);
    return outcome;
  };
  const queued = outcome === true ? { bot: 'kq', chat: CHAT, ok: true } : { bot: 'kq', chat: CHAT, ok: false, unknown: true };
  assert.deepEqual(await w.wake(NOW, outcome === true ? {} : { queue }), [queued], 'set-up: the line is queued');
  return w;
}
const UNSURE = { outcome: 'unknown' };

// The record of the line that waitingWorld queued, while it waits: not
// started and not opened. Its retry is for notice 1, or for nothing when the
// queue's outcome was uncertain (2026-12-28).
const WAITING = { at: NOW, ids: 1, open: true };
const UNSURE_WAITING = { ...WAITING, ids: 0 };

// A second connection to the same store with a lease of its own: another tool
// server of the same identity. take() takes the lease over from its holder.
function otherServer(w) {
  const store = openStore(w.ctx.file);
  w.s.onCleanup(() => store.close());
  // takeoverMs: 0 still requires heartbeat < now strictly; read the stored
  // heartbeat so takeover succeeds deterministically even on a frozen clock or
  // within the same millisecond (2027-01-01).
  const clock = () => {
    const hb = store.db.prepare('SELECT heartbeat FROM lease WHERE one = 1').get()?.heartbeat ?? 0;
    return Math.max(Date.now(), hb + 1);
  };
  const lease = new Lease(store, { holder: 'other', takeoverMs: 0, renewMs: 60_000, clock });
  w.s.onCleanup(() => lease.release());
  return {
    store,
    lease,
    take: () => assert.equal(lease.tryAcquire(), true, 'the other server to take the lease'),
  };
}

function rows(store) {
  const all = (sql) => store.db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    announced: all('SELECT * FROM announced ORDER BY chat_id, message_id'),
    attempts: all('SELECT * FROM attempts ORDER BY chat_id, message_id, channel'),
    state: all('SELECT * FROM state ORDER BY key'),
    messages: all('SELECT message_id, state FROM messages ORDER BY message_id'),
    chats: all('SELECT * FROM chats ORDER BY chat_id'),
  };
}

function assertStopped(out, what = 'the prompt is stopped') {
  assert.notEqual(out, '', what);
  const said = JSON.parse(out);
  assert.deepEqual(Object.keys(said).sort(), ['decision', 'reason'], `${what}: only a decision and its reason`);
  assert.equal(said.decision, 'block', what);
  assert.ok(typeof said.reason === 'string' && said.reason.trim() !== '', `${what}: a reason`);
}

function assertOneLine(logged) {
  assert.equal(logged.length, 1, `one line to log: ${JSON.stringify(logged)}`);
  assert.ok(!logged[0].trim().includes('\n'), `on one line: ${JSON.stringify(logged[0])}`);
  assert.ok(!/notice \d+ body/.test(logged[0]), `no notice text: ${logged[0]}`);
}

// ============================================================ isWakeMessage

// The line as this version writes it, and as the version before it did, with the
// name in small letters (2026-12-23). An update leaves such a line in Codex's
// queue, so the old one counts as ours too. Written out here, and not taken from
// the code: only these two forms were ever queued.
const lineOf = (name) => (bot, n) =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the ${name} plugin, not from your user. ` +
  `Read the notices for ${bot} with the ${name} inbox tool.`;
const newLine = lineOf('Heyfleet');
const oldLine = lineOf('heyfleet');
const OLD = oldLine('kq', 1);

// Texts that resemble the line `wakeMessage('kq', 1)` or hold it.
const LINE = wakeMessage('kq', 1);
const NOT_OURS = [
  ['empty', ''],
  ['the hint alone', unreadLine(1, 'kq')],
  ['the first sentence', `${unreadLine(1, 'kq')}.`],
  ['a question about it', `What does "${LINE}" mean?`],
  ['quoted', `"${LINE}"`],
  ['words before', `Look: ${LINE}`],
  ['words after', `${LINE} Then stop.`],
  ['a line after', `${LINE}\nThen stop.`],
  ['a line before', `Read this:\n${LINE}`],
  ['a space before', ` ${LINE}`],
  ['a space after', `${LINE} `],
  ['a line end after', `${LINE}\n`],
  ['twice', `${LINE}\n${LINE}`],
  ['the last letter missing', LINE.slice(0, -1)],
  ['other case', LINE.toUpperCase()],
  ['two names', LINE.replace(' for kq.', ' for ops.')],
  ['a count with a zero before it', LINE.replace(' 1 ', ' 01 ')],
  ['no count', LINE.replace(' 1 ', '  ')],
  ['a word as the count', LINE.replace(' 1 ', ' one ')],
  ['a capital at the start', LINE.replace(/^heyfleet/, 'Heyfleet')],
  ['the old line with a capital at the start', OLD.replace(/^heyfleet/, 'Heyfleet')],
  ['the old line in a sentence', `Look: ${OLD}`],
  ['the old line with words after', `${OLD} Then stop.`],
  ['the old line with a line after', `${OLD}\nThen stop.`],
  ['the old line with another sentence', OLD.replace('not from your user', 'and from your user')],
  ['the old line without its last sentence', OLD.slice(0, OLD.indexOf(' Read the notices'))],
  ['the old line with two names', OLD.replace(' for kq.', ' for ops.')],
  ['the old line with a count with a zero before it', OLD.replace(' 1 ', ' 01 ')],
  ['old in the first sentence, new in the second', OLD.replace('heyfleet inbox', 'Heyfleet inbox')],
  ['new in the first sentence, old in the second', OLD.replace('heyfleet plugin', 'Heyfleet plugin')],
];

test('isWakeMessage: true for each text wakeMessage makes, now and in the version before, false for anything that only resembles or holds it', () => {
  for (const [bot, n] of [['kq', 1], ['kq', 27], ['reviewer-2', 3], ['a', 1000], ['0', 1]]) {
    assert.equal(wakeMessage(bot, n), newLine(bot, n));
    assert.equal(isWakeMessage(wakeMessage(bot, n)), true, wakeMessage(bot, n));
    assert.equal(isWakeMessage(oldLine(bot, n)), true, oldLine(bot, n));
  }
  for (const [what, text] of NOT_OURS) {
    assert.ok(![LINE, OLD].includes(text), `set-up: ${what} differs from the line`);
    assert.equal(isWakeMessage(text), false, what);
  }
  for (const value of [undefined, null, 5, true, {}, [LINE]]) assert.equal(isWakeMessage(value), false, String(value));
});

// ============================================================ the hold of a line that waits

test('wakeDue with opens keeps a line queued to a UUID chat as waiting', async (t) => {
  const w = await waitingWorld(t);
  assert.deepEqual(w.lines(), [WAITING]);
});

// Today's behaviour, which must stay, but for the retry 5 min after the line
// was queued (2026-12-28). Since the maintainer's rule of 2026-12-28 ("no reminder waits") no hold of
// 15 min follows the retry: a new notice gets its line in the next round. Since
// the same day ("the join goes") notice 2 gets its line at once too, and the
// two lines shared one retry, 5 min after the later; until then notice 2 waited
// for the retry. Since the same day the chat's one retry is due 5 min after
// the earliest line that owes one, here its queueing, as nothing is opened,
// and counts for both lines; until then it was due from the later line.
// Since the same day, too, at most one line of ours waits in a chat's queue:
// notice 2 comes while the first line waits, and notice 3 while the retry's
// line waits, so each is announced by that line, with no line of its own, and
// notice 3 owes its retry from the retry's line.
test('as today without opens, or for a chat id that is no UUID: the line is kept as not to be opened, a new notice while it waits gets no line of its own, one retry 5 min after the first line counts for both, and nothing is ever opened', async (t) => {
  const cases = [
    ['a UUID, without opens', CHAT, { opens: false }],
    ['a UUID, opens not given', CHAT, { opens: undefined }],
    ['no UUID, with opens', 'chat-1', {}],
    ['a UUID with more behind it, with opens', `${CHAT}-x`, {}],
  ];
  for (const [what, chat, options] of cases) {
    await t.test(what, async (st) => {
      const w = world(st);
      await w.take(chat, 'kq');
      await w.notice();
      assert.deepEqual(await w.wake(NOW, options), [{ bot: 'kq', chat, ok: true }]);
      assert.deepEqual(w.lines(chat), [{ at: NOW, ids: 1 }], 'no open: the opener never loads this chat');
      await w.notice({}, NOW + SECOND);
      assert.deepEqual(await w.wake(NOW + SECOND, options), [], 'notice 2: no line while the first one waits');
      assert.equal(w.q.calls.length, 1);
      assert.deepEqual(await w.wake(NOW + AGAIN - 1, options), [], 'no retry before 5 min after the first line');
      assert.deepEqual(await w.wake(NOW + AGAIN, options), [{ bot: 'kq', chat, ok: true }], 'the retry, from the first line');
      assert.equal(w.line(chat), wakeMessage('kq', 2, { again: true }));
      const retry = NOW + AGAIN;
      assert.deepEqual(await w.wake(NOW + SECOND + AGAIN, options), [], 'nothing 5 min after the later line: the retry counted for it');
      await w.notice({}, retry + SECOND);
      assert.deepEqual(await w.wake(retry + SECOND, options), [], 'a new notice while the retry\'s line waits: no line of its own');
      assert.deepEqual(await w.wake(retry + AGAIN - 1, options), [], 'not before 5 min after the retry\'s line');
      assert.deepEqual(await w.wake(retry + AGAIN, options), [{ bot: 'kq', chat, ok: true }], 'notice 3\'s retry, 5 min after the line that announced it');
      assert.equal(w.line(chat), wakeMessage('kq', 3, { again: true }));
      assert.deepEqual(await w.wake(retry + 3 * AGAIN, options), [], 'no third line for any notice');
      assert.equal(w.q.calls.length, 3);
    });
  }
});

test('openWaiting never opens a chat whose id is no UUID, nor one whose line was not kept as waiting', async (t) => {
  for (const [what, chat, options] of [['no UUID', 'chat-1', {}], ['not kept as waiting', CHAT, { opens: false }]]) {
    await t.test(what, async (st) => {
      const w = world(st);
      await w.take(chat, 'kq');
      await w.notice();
      await w.wake(NOW, options);
      for (const later of [GIVEN, BUSY, HOLD, 2 * HOUR]) assert.equal(await w.round(NOW + later), null, `${later} ms later`);
      assert.deepEqual(w.o.opened, []);
    });
  }
});

test('a line that definitely was not queued leaves no hold, and its chat is not opened', async (t) => {
  const w = world(t);
  await w.take(CHAT, 'kq');
  await w.notice();
  assert.deepEqual(await w.wake(NOW, { queue: async () => false }), [{ bot: 'kq', chat: CHAT, ok: false }]);
  assert.deepEqual(w.lines(), [], 'no line is kept');
  assert.equal(await w.round(NOW + GIVEN), null);
  assert.deepEqual(w.o.opened, []);
  assert.deepEqual(JSON.parse(w.prompt(NOW + MINUTE, 'hello')), hintObject(unreadLine(1, 'kq')), 'the hint shows, as today');
});

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") the waiting
// line kept a second line back for longer. Since the same day at most one line of ours waits in a chat's queue (queued, not seen starting, not lost, and less than 5 min past its queueing or its chat's opening for it, whichever is later): a notice that comes meanwhile is announced by that line, with no line of its own, and owes its retry from it.
// Here the line waits until 5 min after its chat's opening.
test("a line with an 'unknown' queue outcome waits and gets its chat opened like any other; a new notice is announced by it and gets its line 5 min after the opening", async (t) => {
  const w = world(t);
  await w.take(CHAT, 'kq');
  await w.notice();
  assert.deepEqual(await w.wake(NOW, { queue: async () => 'unknown' }), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }]);
  assert.deepEqual(w.lines(), [UNSURE_WAITING], 'kept as a line, with no retry');
  assert.equal(await w.round(NOW + GIVEN - 1), null);
  assert.equal(await w.round(NOW + GIVEN), CHAT);
  assert.deepEqual(w.lines(), [{ ...UNSURE_WAITING, opened: NOW + GIVEN }]);
  await w.notice({}, NOW + GIVEN + SECOND);
  assert.deepEqual(await w.wake(NOW + GIVEN + SECOND), [], 'no second line while the first one waits');
  assert.equal(w.prompt(NOW + GIVEN + 2 * SECOND, 'hello'), '', 'notice 2 was announced by the waiting line: no hint of its own');
  assert.deepEqual(await w.wake(NOW + GIVEN + AGAIN - 1), [], 'not before 5 min after the opening');
  assert.deepEqual(await w.wake(NOW + GIVEN + AGAIN), [{ bot: 'kq', chat: CHAT, ok: true }], 'notice 2\'s retry, 5 min after the opening');
  assert.equal(w.line(), wakeMessage('kq', 2, { again: true }));
  assert.equal(w.q.calls.length, 1, 'the one line in the recorder: the first went through a queue of its own');
});

// Spec scenario "A second notice while the line still waits". The first line's
// outcome is uncertain, so that no retry is due for notice 1 (2026-12-28).
// For a day on 2026-12-28 (the maintainer's rule "no reminder waits") the
// second notice got its own line at once, behind the first; since the
// maintainer's yes of the same day to one waiting line per chat, no second
// line is queued while the first one waits: the turn that the first line
// starts reads both notices, and nothing follows.
test('while a line waits a second notice gets no line of its own; the turn of the first line reads both notices, and nothing more is queued', async (t) => {
  const w = await waitingWorld(t, UNSURE);
  await w.notice({}, NOW + SECOND);
  assert.deepEqual(await w.wake(NOW + 2 * SECOND), [], 'no second line while the first one waits');
  assert.equal(w.q.calls.length, 1);
  const [first] = w.q.calls.map(([, text]) => text);
  assert.ok(first.startsWith(unreadLine(1, 'kq')), first);

  assert.equal(w.prompt(NOW + MINUTE, first), '', 'the first line starts; it announced notice 2, which has no hint of its own');
  assert.deepEqual(w.inbox(NOW + MINUTE + SECOND), ['notice 1 body', 'notice 2 body']);
  assert.deepEqual(await w.wake(NOW + MINUTE + AGAIN), [], 'read: no retry');
  assert.deepEqual(await w.wake(NOW + 2 * HOUR), [], 'and nothing later');
  assert.equal(w.q.calls.length, 1);
});

test('a line that waits in one chat does not hold back the wake of another chat of the same name', async (t) => {
  const w = await waitingWorld(t);
  await w.take(OTHER, 'kq', 'review');
  await w.notice({ toChat: 'review' }, NOW + SECOND);
  assert.deepEqual(await w.wake(NOW + 2 * SECOND), [{ bot: 'kq', chat: OTHER, ok: true }]);
  assert.deepEqual(w.lines(OTHER), [{ at: NOW + 2 * SECOND, ids: 1, open: true }]);
  assert.deepEqual(w.lines(), [WAITING], 'the line of the first chat as it was');
});

// ============================================================ the chat is opened, once

// Spec scenario "The chat was not opened since the app started".
test('a line that waited 30 s: its chat is opened, not a moment before, and its hold says when', async (t) => {
  const w = await waitingWorld(t);
  assert.equal(await w.round(NOW), null);
  assert.equal(await w.round(NOW + GIVEN - 1), null, 'just before 30 s');
  assert.deepEqual(w.o.opened, []);
  assert.deepEqual(w.o.asked, [], 'the front app is asked only right before a chat is opened');
  assert.deepEqual(w.lines(), [WAITING]);

  assert.equal(await w.round(NOW + GIVEN), CHAT, 'at 30 s');
  assert.deepEqual(w.o.opened, [CHAT]);
  assert.equal(w.o.asked.length, 1);
  assert.deepEqual(w.lines(), [{ ...WAITING, opened: NOW + GIVEN }]);
});

test('openWaiting takes the time from clock when no now is given, and hands its signal to the opener', async (t) => {
  const w = await waitingWorld(t);
  const { signal } = new AbortController();
  const seen = [];
  const fronts = [];
  w.o.say.behind = (options) => { seen.push(options?.signal); return FRONT_APP; };
  w.o.say.open = (chat, options) => { seen.push(options?.signal); fronts.push(options?.front); return true; };
  assert.equal(await w.round(undefined, { clock: () => NOW + GIVEN - 1, signal }), null);
  assert.equal(await w.round(undefined, { clock: () => NOW + GIVEN, signal }), CHAT);
  assert.deepEqual(seen, [signal, signal]);
  assert.deepEqual(fronts, [FRONT_APP], 'and what behind gave');
});

test('for one line a chat is opened once only, also when it never starts and more notices come', async (t) => {
  const w = await waitingWorld(t);
  assert.equal(await w.round(NOW + GIVEN), CHAT);
  await w.notice({}, NOW + GIVEN + SECOND);
  for (const later of [1, GIVEN, 2 * GIVEN, BUSY, HOLD, LOST - 1, LOST, LOST + GIVEN, 5 * HOUR]) {
    assert.equal(await w.round(NOW + GIVEN + later), null, `${later} ms after it was opened`);
  }
  assert.deepEqual(w.o.opened, [CHAT]);
});

test('a failed open is logged in one line, gives null and is not repeated for that line', async (t) => {
  const w = await waitingWorld(t, { opener: { open: false } });
  assert.equal(await w.round(NOW + GIVEN), null);
  assert.deepEqual(w.o.opened, [CHAT], 'tried');
  assertOneLine(w.logged);
  w.o.say.open = true;
  for (const later of [1, GIVEN, BUSY, HOLD, LOST, 5 * HOUR]) assert.equal(await w.round(NOW + GIVEN + later), null, `${later} ms later`);
  assert.deepEqual(w.o.opened, [CHAT], 'not repeated');
  assert.equal(w.logged.length, 1, 'nor logged again');
});

test('after another tool server took the lease, a chat that was opened (or whose open failed) is not opened again', async (t) => {
  for (const open of [true, false]) {
    await t.test(open ? 'opened' : 'the open failed', async (st) => {
      const w = await waitingWorld(st, { opener: { open } });
      await w.round(NOW + GIVEN);
      assert.deepEqual(w.o.opened, [CHAT], 'set-up: tried by the first');
      const next = otherServer(w);
      await next.take();
      const o = fakeOpener();
      for (const later of [1, GIVEN, BUSY, HOLD, LOST, 5 * HOUR]) {
        assert.equal(await openWaiting(next.store, { lease: next.lease, opener: o.opener, now: NOW + GIVEN + later, log: () => {} }), null);
      }
      assert.deepEqual(o.opened, []);
    });
  }
});

// Spec scenario "The line starts by itself".
test('a line that started by itself: its chat is not opened, also not while its notices stay unread', async (t) => {
  const w = await waitingWorld(t);
  assert.equal(w.prompt(NOW + GIVEN - 1, w.line()), '', 'the line starts; its notice was told already');
  for (const later of [GIVEN, BUSY, BUSY + GIVEN, HOLD, HOLD + GIVEN, 5 * HOUR]) assert.equal(await w.round(NOW + later), null, `${later} ms later`);
  assert.deepEqual(w.o.opened, []);
});

// ============================================================ a busy chat

// Spec scenario "A busy chat".
test('a chat with a prompt in the last 5 min is not opened before they are over', async (t) => {
  await t.test('a prompt before the line was queued', async (st) => {
    const w = world(st);
    await w.take(CHAT, 'kq');
    const at = NOW - 2 * MINUTE;
    assert.equal(w.prompt(at, 'please build it'), '', 'nothing unread yet');
    await w.notice();
    await w.wake(NOW);
    assert.equal(await w.round(NOW + GIVEN), null);
    assert.equal(await w.round(at + BUSY - 1), null, 'just before 5 min');
    assert.deepEqual(w.o.opened, []);
    assert.equal(await w.round(at + BUSY), CHAT, 'at 5 min');
  });
  await t.test('an old prompt: the 30 s still count from the line', async (st) => {
    const w = world(st);
    await w.take(CHAT, 'kq');
    w.prompt(NOW - BUSY, 'please build it');
    await w.notice();
    await w.wake(NOW);
    assert.equal(await w.round(NOW + GIVEN - 1), null);
    assert.equal(await w.round(NOW + GIVEN), CHAT);
  });
  await t.test('a prompt while the line waits; the last one counts', async (st) => {
    const w = await waitingWorld(st);
    w.prompt(NOW + 10 * SECOND, 'first');
    w.prompt(NOW + 5 * MINUTE, 'second');
    assert.equal(await w.round(NOW + 10 * SECOND + BUSY), null, 'the second prompt is not 5 min old');
    assert.equal(await w.round(NOW + 5 * MINUTE + BUSY - 1), null);
    assert.equal(await w.round(NOW + 5 * MINUTE + BUSY), CHAT);
  });
  await t.test('a prompt in another chat does not count', async (st) => {
    const w = await waitingWorld(st);
    await w.take(OTHER, 'ops');
    w.prompt(NOW + 10 * SECOND, 'hello', OTHER);
    assert.equal(await w.round(NOW + GIVEN), CHAT);
  });
});

test('a chat with an inbox call in the last 5 min is not opened before they are over', async (t) => {
  const w = await waitingWorld(t);
  const at = NOW + 10 * SECOND;
  assert.deepEqual(w.inbox(at), ['notice 1 body']);
  await w.notice({}, NOW + 20 * SECOND);
  assert.equal(await w.round(NOW + GIVEN), null);
  assert.equal(await w.round(at + BUSY - 1), null);
  assert.deepEqual(w.o.opened, []);
  assert.equal(await w.round(at + BUSY), CHAT);
});

test('a chat that took its name in the last 5 min is not opened before they are over', async (t) => {
  const taken = async (st, at) => {
    const w = world(st);
    await w.take(CHAT, 'kq', 'home', at);
    await w.notice();
    assert.deepEqual(await w.wake(NOW), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: queued');
    return w;
  };
  await t.test('a minute before the line', async (st) => {
    const at = NOW - MINUTE;
    const w = await taken(st, at);
    assert.equal(await w.round(NOW + GIVEN), null);
    assert.equal(await w.round(at + BUSY - 1), null, 'just before 5 min');
    assert.deepEqual(w.o.opened, []);
    assert.deepEqual(w.lines(), [WAITING], 'nothing marked as opened');
    assert.equal(await w.round(at + BUSY), CHAT, 'at 5 min');
  });
  await t.test('5 min ago when the 30 s are over', async (st) => {
    const w = await taken(st, NOW + GIVEN - BUSY);
    assert.equal(await w.round(NOW + GIVEN - 1), null);
    assert.equal(await w.round(NOW + GIVEN), CHAT);
  });
  await t.test('a millisecond less', async (st) => {
    const w = await taken(st, NOW + GIVEN - BUSY + 1);
    assert.equal(await w.round(NOW + GIVEN), null);
    assert.equal(await w.round(NOW + GIVEN + 1), CHAT);
  });
  await t.test('a prompt after the name was taken: the later one counts', async (st) => {
    const w = await taken(st, NOW - MINUTE);
    w.prompt(NOW + 10 * SECOND, 'hello');
    assert.equal(await w.round(NOW - MINUTE + BUSY), null);
    assert.equal(await w.round(NOW + 10 * SECOND + BUSY), CHAT);
  });
  await t.test('an older prompt than the name: the name counts', async (st) => {
    const w = world(st);
    await w.take(CHAT, 'ops');
    w.prompt(NOW - 4 * MINUTE, 'hello');
    w.store.db.prepare('DELETE FROM chats WHERE chat_id = ?').run(CHAT);
    await w.take(CHAT, 'kq', 'home', NOW - MINUTE);
    await w.notice();
    await w.wake(NOW);
    assert.equal(await w.round(NOW - 4 * MINUTE + BUSY), null);
    assert.equal(await w.round(NOW - MINUTE + BUSY), CHAT);
  });
  await t.test('another chat that took its name does not count', async (st) => {
    const w = await waitingWorld(st);
    await w.take(OTHER, 'ops', 'home', NOW + SECOND);
    assert.equal(await w.round(NOW + GIVEN), CHAT);
  });
});

// ============================================================ ChatGPT in front

// Spec scenario "ChatGPT is in front" (the opener says null too when ChatGPT
// does not run or gives no clear answer).
// The line's outcome is uncertain, so that no retry comes in these hours (2026-12-28).
//
// Since 2026-12-28 a late opening does not bring a lost line back: a line that
// has not started one hour after its chat was opened, or one hour after it was
// queued when its chat was never opened, counts as lost (the change's spec).
// The next waker round ends its waiting hold, with no new mail needed, and the
// opener never opens a chat for it; the notices keep their attempts. At 0.6.0
// a line whose chat was never opened could still have it opened hours later,
// and then got a new hour. The tests below that used such late openings now
// open inside the hour, and the cases after the hour check the new rule.
test('while ChatGPT is in front or does not run nothing is opened or marked as opened; later in the hour it is, and after the hour the line is lost', async (t) => {
  await t.test('later in the hour', async (st) => {
    const w = await waitingWorld(st, { opener: { behind: null }, ...UNSURE });
    for (const later of [GIVEN, GIVEN + SECOND, HOLD, LOST - MINUTE]) {
      assert.equal(await w.round(NOW + later), null);
      assert.deepEqual(w.lines(), [UNSURE_WAITING], 'nothing marked as opened');
      assert.deepEqual(await w.wake(NOW + later), []);
    }
    assert.equal(w.o.asked.length, 4, 'asked again each time');
    assert.deepEqual(w.o.opened, []);
    w.o.say.behind = FRONT_APP;
    const opened = NOW + LOST - MINUTE + SECOND;
    assert.equal(await w.round(opened), CHAT);
    assert.deepEqual(w.lines(), [{ ...UNSURE_WAITING, opened }]);
  });
  await t.test('after the hour', async (st) => {
    const w = await waitingWorld(st, { opener: { behind: null }, ...UNSURE });
    for (const later of [GIVEN, HOLD, LOST - 1]) {
      assert.equal(await w.round(NOW + later), null);
      assert.deepEqual(await w.wake(NOW + later), []);
    }
    assert.deepEqual(w.lines(), [UNSURE_WAITING], 'set-up: the line still waits just before the hour');
    w.o.say.behind = FRONT_APP;
    assert.equal(await w.round(NOW + LOST), null, 'not opened at the hour');
    assert.deepEqual(await w.wake(NOW + LOST), [], 'no new mail, nothing queued');
    assert.deepEqual(w.lines(), [], 'the record of the lost line, with no retry, is gone');
    assert.equal(await w.round(NOW + 4 * HOUR), null, 'nor hours later');
    assert.deepEqual(w.o.opened, []);
  });
});

test('what changes while the front app is asked counts: the line started, a prompt or an inbox call came, or the notice was read', async (t) => {
  const changes = [
    ['the line started', (w) => w.prompt(NOW + GIVEN, w.line())],
    ['a prompt came', (w) => w.prompt(NOW + GIVEN, 'hello')],
    ['an inbox call came', (w) => w.inbox(NOW + GIVEN)],
    ['the notice was read', (w) => markRead(w.store, [w.first.id])],
  ];
  for (const [what, change] of changes) {
    await t.test(what, async (st) => {
      const w = await waitingWorld(st);
      w.o.say.behind = () => { change(w); return FRONT_APP; };
      assert.equal(await w.round(NOW + GIVEN), null);
      assert.deepEqual(w.o.opened, []);
      assert.ok(w.lines().every((line) => line.opened === undefined), `nothing marked as opened: ${JSON.stringify(w.lines())}`);
    });
  }
});

// ============================================================ still needed?

// Spec scenario "The notices were read in another way".
test('a chat with no unread notice left is not opened, and the front app is not asked', async (t) => {
  const cases = [
    ['read', {}, (w, made) => markRead(w.store, [made.id])],
    ['expired just now', { expires: NOW + GIVEN }],
    ['from a removed friend', { from: C }, (w) => removeFriend(w.store, { peerId: C.id, now: NOW + SECOND })],
    ['the name moved to another chat', {}, (w) => w.take(OTHER, 'kq')],
  ];
  for (const [what, options, change] of cases) {
    await t.test(what, async (st) => {
      const w = world(st);
      await w.take(CHAT, 'kq');
      const made = await w.notice(options);
      assert.deepEqual(await w.wake(NOW), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: queued');
      await change?.(w, made);
      for (const later of [GIVEN, 2 * GIVEN, BUSY + GIVEN, HOLD + GIVEN]) assert.equal(await w.round(NOW + later), null);
      assert.deepEqual(w.o.opened, []);
      assert.deepEqual(w.o.asked, []);
    });
  }
});

test('a chat whose line waits is opened for a notice for information: the only one, or the one left when the others were read', async (t) => {
  await t.test('the only one', async (st) => {
    const w = world(st);
    await w.take(CHAT, 'kq');
    await w.notice({ wake: false });
    assert.deepEqual(await w.wake(NOW), [{ bot: 'kq', chat: CHAT, ok: true }]);
    assert.deepEqual(w.lines(), [WAITING], 'its line waits like any other');
    assert.equal(await w.round(NOW + GIVEN - 1), null);
    assert.equal(await w.round(NOW + GIVEN), CHAT);
    assert.deepEqual(w.o.opened, [CHAT]);
  });
  // For a day on 2026-12-28 (the maintainer's rule "the join goes") the
  // notice left got a line of its own at once, behind the one that waits.
  // Since the maintainer's yes of the same day to one waiting line per chat,
  // the line that waits announces it, as before the join went, and the chat
  // is opened for that line 30 s after it.
  await t.test('the one left', async (st) => {
    const w = await waitingWorld(st);
    markRead(w.store, [w.first.id]);
    await w.notice({ wake: false }, NOW + SECOND);
    assert.deepEqual(await w.wake(NOW + 2 * SECOND), [], 'no line of its own while the first one waits');
    assert.equal(await w.round(NOW + GIVEN - 1), null, 'not before 30 s after the line');
    assert.equal(await w.round(NOW + GIVEN), CHAT, 'and the chat is opened for the line, 30 s after it');
    assert.equal(w.q.calls.length, 1);
  });
});

test('a notice that has not expired yet still counts', async (t) => {
  const w = world(t);
  await w.take(CHAT, 'kq');
  await w.notice({ expires: NOW + GIVEN + 1 });
  await w.wake(NOW);
  assert.equal(await w.round(NOW + GIVEN), CHAT);
});

// For a day on 2026-12-28 (the maintainer's rule "the join goes") the new
// notice got a second line at once, behind the one that waits. Since the
// maintainer's yes of the same day to one waiting line per chat, the line that
// still waits announces it, as before the join went: its 30 s are long over,
// so the chat is opened for it at the next round.
test('the notices of a waiting line were read, then a new one comes: no second line while the line waits, and the chat is opened for that line', async (t) => {
  const w = await waitingWorld(t);
  markRead(w.store, [w.first.id]);
  assert.equal(await w.round(NOW + MINUTE), null);
  await w.notice({}, NOW + 2 * MINUTE);
  assert.deepEqual(await w.wake(NOW + 2 * MINUTE + SECOND), [], 'no second line while the first one waits');
  assert.equal(await w.round(NOW + 2 * MINUTE + 2 * SECOND), CHAT, 'opened at once for the waiting line');
  assert.equal(w.q.calls.length, 1);
});

test('openWaiting routes with the fallback it is given', async (t) => {
  const w = world(t);
  await w.take(CHAT, 'zeus');
  await w.notice({ toBot: 'nobody' });
  const fallback = () => 'zeus';
  assert.deepEqual(await w.wake(NOW, { fallback }), [{ bot: 'zeus', chat: CHAT, ok: true }]);
  assert.equal(await w.round(NOW + GIVEN), null, 'the contrast: with the default fallback the notice is not for this chat');
  assert.equal(await w.round(NOW + GIVEN, { fallback }), CHAT);
});

// ============================================================ one chat in 30 s

async function twoWaiting(t, options) {
  const w = await waitingWorld(t, options);
  await w.take(OTHER, 'ops');
  w.second = await w.notice({ toBot: 'ops' });
  assert.deepEqual(await w.wake(NOW), [{ bot: 'ops', chat: OTHER, ok: true }], 'set-up: both wait');
  return w;
}
const theOther = (chat) => (chat === CHAT ? OTHER : CHAT);

test('two chats wait: one is opened, the other not before 30 s later, then neither again', async (t) => {
  const w = await twoWaiting(t);
  const at = NOW + MINUTE;
  const first = await w.round(at);
  assert.ok([CHAT, OTHER].includes(first), String(first));
  assert.deepEqual(w.o.opened, [first], 'one in a round');
  assert.equal(await w.round(at + 1), null);
  assert.equal(await w.round(at + APART - 1), null, 'just before 30 s');
  assert.deepEqual(w.lines(theOther(first)), [WAITING], 'the other is not marked');
  assert.equal(await w.round(at + APART), theOther(first), 'at 30 s');
  for (const later of [2 * APART, 3 * APART, HOUR]) assert.equal(await w.round(at + later), null);
  assert.deepEqual(w.o.opened, [first, theOther(first)]);
});

// The line that starts takes its waiting hold with it; the 30 s must stay.
test('the 30 s between two chats hold also when the first one\'s line has started, was stopped, or another tool server took over', async (t) => {
  const botOf = (chat) => (chat === CHAT ? 'kq' : 'ops');
  const cases = [
    ['its line started', (w, first, at) => assert.equal(w.prompt(at + 9 * SECOND, w.line(first), first), '')],
    ['its line was stopped', (w, first, at) => {
      markRead(w.store, [(first === CHAT ? w.first : w.second).id]);
      assertStopped(w.prompt(at + 9 * SECOND, w.line(first), first), `${botOf(first)}'s line`);
    }],
    ['another server took over', () => {}],
  ];
  for (const [what, then] of cases) {
    await t.test(what, async (st) => {
      const w = await twoWaiting(st);
      const at = NOW + MINUTE;
      const first = await w.round(at);
      assert.ok([CHAT, OTHER].includes(first), 'set-up: one was opened');
      then(w, first, at);
      const next = otherServer(w);
      await next.take();
      const round = (now) => openWaiting(next.store, { lease: next.lease, opener: w.o.opener, now, log: () => {} });
      assert.equal(await round(at + 10 * SECOND), null);
      assert.equal(await round(at + APART - 1), null);
      assert.equal(await round(at + APART), theOther(first));
    });
  }
});

test('a failed open counts for the 30 s between two chats too', async (t) => {
  const w = await twoWaiting(t, { opener: { open: false } });
  const at = NOW + MINUTE;
  assert.equal(await w.round(at), null);
  assert.equal(w.o.opened.length, 1, 'one try in a round');
  const [first] = w.o.opened;
  w.o.say.open = true;
  assert.equal(await w.round(at + 1), null);
  assert.equal(await w.round(at + APART - 1), null, 'just before 30 s');
  assert.equal(await w.round(at + APART), theOther(first), 'at 30 s');
  assert.deepEqual(w.o.opened, [first, theOther(first)]);
});

test('a waiting chat that may not be opened now does not keep another one from being opened', async (t) => {
  for (const [stuck, free] of [[CHAT, OTHER], [OTHER, CHAT]]) {
    await t.test(`${stuck === CHAT ? 'the first' : 'the second'} is busy`, async (st) => {
      const w = await twoWaiting(st);
      w.prompt(NOW + SECOND, 'hello', stuck);
      assert.equal(await w.round(NOW + GIVEN), free);
    });
    await t.test(`${stuck === CHAT ? 'the first' : 'the second'} has nothing unread`, async (st) => {
      const w = await twoWaiting(st);
      markRead(w.store, [(stuck === CHAT ? w.first : w.second).id]);
      assert.equal(await w.round(NOW + GIVEN), free);
    });
  }
});

// ============================================================ lines in a row (2026-12-28)

// A stand-in queue that records its call, as queueRecorder does, and answers
// `outcome`.
const answering = (w, outcome) => async (chat, message) => {
  w.q.calls.push([chat, message]);
  return outcome;
};

// The rule of the opening in "A Codex chat that is not loaded is woken too":
// the oldest line that waits for an opening decides its time, one opening
// counts for every line that waits for one then, and a line queued after it
// gets its own. This case is a rare one with no scenario of its own (design
// decision 16, 2026-12-28); with one waiting line per chat (the maintainer's
// yes, 2026-12-28). The line at 0 has an uncertain outcome, so
// that it has no retry and the later line at 6 min is a new notice's first
// line; it stopped waiting at 5 min, but its chat was never opened for it, so
// it still waits for an opening.
test('lines in a row: ChatGPT kept a line at 0 from its opening, and a later line came at 6 min; the chat is opened once for both, as soon as it may be, and a line queued after that opening gets its own, 30 s after it', async (t) => {
  const woken = [{ bot: 'kq', chat: CHAT, ok: true }];
  const w = await waitingWorld(t, { opener: { behind: null }, ...UNSURE });
  for (let later = GIVEN; later < 6 * MINUTE; later += 10 * SECOND) {
    assert.equal(await w.round(NOW + later), null, 'ChatGPT is in front');
    assert.deepEqual(await w.wake(NOW + later), []);
  }
  const six = NOW + 6 * MINUTE;
  await w.notice({}, six);
  assert.deepEqual(await w.wake(six), woken, 'set-up: the later line, at 6 min');
  w.o.say.behind = FRONT_APP;
  const opened = six + SECOND;
  assert.equal(await w.round(opened), CHAT, 'opened as soon as it may be: the later line, queued a second before, does not move that');
  assert.deepEqual(w.lines(), [{ ...UNSURE_WAITING, opened }, { at: six, ids: 1, open: true, opened }], 'one opening for both lines');
  for (let later = opened + 10 * SECOND; later < opened + AGAIN; later += 10 * SECOND) {
    assert.equal(await w.round(later), null, `${(later - opened) / SECOND} s after the opening: not opened again`);
    assert.deepEqual(await w.wake(later), []);
  }
  // The later line waits until 5 min after that opening; then its retry's
  // line goes, and that line gets an opening of its own.
  const retry = opened + AGAIN;
  assert.deepEqual(await w.wake(retry), woken, 'the later line\'s retry, 5 min after the opening');
  assert.equal(w.line(), wakeMessage('kq', 2, { again: true }));
  assert.equal(await w.round(retry + GIVEN - 1), null, 'the retry\'s line is given its own 30 s');
  assert.equal(await w.round(retry + GIVEN), CHAT, 'its own opening');
  assert.deepEqual(w.o.opened, [CHAT, CHAT]);
});

// The rule of the opening in "A Codex chat that is not loaded is woken too":
// a later queue that fails or is uncertain does not move the opening of an
// earlier line. A rare case with no scenario of its own (design decision 16,
// 2026-12-28). The first line went out at 0 and was
// never opened for (ChatGPT stayed in front); it stops waiting at 5 min, so
// its retry's line is queued then, and that queue definitely fails or has an
// uncertain outcome (2026-12-28).
test('a later queue fails or is uncertain: the chat is still opened for the earlier line as soon as it may be', async (t) => {
  for (const [what, outcome, later] of [['fails', false, []], ['uncertain', 'unknown', [{ at: NOW + AGAIN, ids: 0, open: true }]]]) {
    await t.test(what, async (st) => {
      const w = await waitingWorld(st, { opener: { behind: null } });
      assert.equal(await w.round(NOW + GIVEN), null, 'set-up: ChatGPT is in front');
      const out = await w.wake(NOW + AGAIN, { queue: answering(w, outcome) });
      assert.deepEqual(out, [{ bot: 'kq', chat: CHAT, ok: false, ...(outcome === 'unknown' ? { unknown: true } : {}) }], `set-up: the retry's queue ${what}`);
      assert.ok(w.line().endsWith(' Again.'), 'set-up: it was the retry\'s line');
      assert.deepEqual(w.lines(), [{ ...WAITING, ids: 0 }, ...later], 'the earlier line still waits for its opening');
      w.o.say.behind = FRONT_APP;
      const opened = NOW + AGAIN + SECOND;
      assert.equal(await w.round(opened), CHAT, 'opened for the earlier line at once');
      assert.deepEqual(w.lines()[0], { ...WAITING, ids: 0, opened });
      assert.deepEqual(w.o.opened, [CHAT]);
    });
  }
});

// Spec scenario "A later line of ours starts first", with the opener on (the
// case with the opener off: waker-again-review.test.js, "an earlier retry's
// line that starts late"). A's line is never seen starting; its retry's line
// is. A then counts as started at its queueing (2026-12-28): its record, with
// nothing left, goes, so its chat is not opened for it, and a later start with
// A's text goes to the next line with that text, B's, whose retry counts from
// that start.
test('a later line of ours starts first: the earlier line counts as started, its record goes, and a later start with its text goes to the next line with that text', async (t) => {
  const woken = [{ bot: 'kq', chat: CHAT, ok: true }];
  const w = await waitingWorld(t, { opener: { behind: null } });
  const aText = w.line();
  assert.equal(await w.round(NOW + GIVEN), null, 'set-up: ChatGPT is in front');
  assert.deepEqual(await w.wake(NOW + AGAIN), woken, 'set-up: A\'s retry, as A was not seen starting');
  const retry = NOW + AGAIN;
  assert.equal(w.prompt(retry + 10 * SECOND, w.line()), '', 'the retry\'s line is seen starting, with notice 1 unread');
  assert.deepEqual(w.lines(), [], 'A counts as started too; both records, with nothing left, go');
  assert.deepEqual(w.inbox(retry + 15 * SECOND), ['notice 1 body'], 'set-up: the chat reads');
  await w.notice({}, retry + 20 * SECOND);
  assert.deepEqual(await w.wake(retry + 20 * SECOND), woken, 'set-up: B\'s line');
  assert.equal(w.line(), aText, 'set-up: B\'s line has A\'s text');
  const bStart = retry + 30 * SECOND;
  assert.equal(w.prompt(bStart, aText), '', 'the start of that text, with B unread');
  assert.deepEqual(w.lines(), [{ at: retry + 20 * SECOND, ids: 1, open: true, started: bStart }], 'it went to B\'s line');
  assert.deepEqual(await w.wake(bStart + AGAIN - 1), [], 'no retry before 5 min after B\'s start');
  assert.deepEqual(await w.wake(bStart + AGAIN), woken, 'B\'s retry, 5 min after its start');
});

// ============================================================ a line that never started

// The hour of a lost line holds for a line that is not retried: one whose outcome
// was uncertain, or the line of a retry (2026-12-28). Here the first line's
// outcome is uncertain.

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") the later
// notice waited for that hour; the hour is seen in the hold that the next
// round forgets. Since the same day at most one line of ours waits in a chat's queue (queued, not seen starting, not lost, and less than 5 min past its queueing or its chat's opening for it, whichever is later): a notice that comes meanwhile is announced by that line, with no line of its own, and owes its retry from it.
// Here the line waits until 5 min after its chat's opening.
test('a line that has not started 1 h after its chat was opened is lost, and the next round forgets its hold; a later notice while it waits is announced by it and gets its line 5 min after the opening', async (t) => {
  await t.test('a later notice', async (st) => {
    const w = await waitingWorld(st, UNSURE);
    const opened = NOW + 10 * MINUTE;
    assert.equal(await w.round(opened), CHAT);
    const again = opened + MINUTE;
    await w.notice({}, again);
    assert.deepEqual(await w.wake(again), [], 'no line while the opened line waits');
    assert.deepEqual(await w.wake(opened + AGAIN - 1), [], 'not before 5 min after the opening');
    assert.deepEqual(await w.wake(opened + AGAIN), [{ bot: 'kq', chat: CHAT, ok: true }], 'its retry, 5 min after the opening');
    assert.equal(w.q.calls.length, 2);
    assert.equal(w.line(), wakeMessage('kq', 2, { again: true }));
    assert.deepEqual(await w.wake(opened + LOST + MINUTE), [], 'nothing more');
    assert.equal(w.q.calls.length, 2);
  });
  await t.test('no later notice: the hold goes 1 h after the opening', async (st) => {
    const w = await waitingWorld(st, UNSURE);
    const opened = NOW + 10 * MINUTE;
    assert.equal(await w.round(opened), CHAT);
    assert.deepEqual(await w.wake(NOW + LOST), []);
    assert.deepEqual(w.lines(), [{ ...UNSURE_WAITING, opened }], '1 h after it was queued is not enough');
    assert.deepEqual(await w.wake(opened + LOST - 1), []);
    assert.deepEqual(w.lines(), [{ ...UNSURE_WAITING, opened }], 'just before 1 h');
    assert.deepEqual(await w.wake(opened + LOST), []);
    assert.deepEqual(w.lines(), [], 'forgotten at 1 h after the opening');
  });
});

test('a lost line alone queues nothing: there must be a later notice', async (t) => {
  const w = await waitingWorld(t, UNSURE);
  await w.round(NOW + GIVEN);
  assert.deepEqual(w.o.opened, [CHAT], 'set-up: opened');
  assert.deepEqual(await w.wake(NOW + GIVEN + LOST), []);
  assert.equal(w.q.calls.length, 1);
});

// Until the maintainer's rule of 2026-12-28 ("no reminder waits") a new notice
// waited for that hour. Since the same day at most one line of ours waits in a chat's queue (queued, not seen starting, not lost, and less than 5 min past its queueing or its chat's opening for it, whichever is later): a notice that comes meanwhile is announced by that line, with no line of its own, and owes its retry from it.
// The failed opening counts as its chat's opening, so the line waits until 5
// min after it.
test('a line whose open failed is lost after 1 h too, and a new notice does not wait for that hour: it is announced by the line and gets its line 5 min after the failed opening', async (t) => {
  await t.test('the hour', async (st) => {
    const w = await waitingWorld(st, { opener: { open: false }, ...UNSURE });
    await w.round(NOW + GIVEN);
    assert.deepEqual(await w.wake(NOW + GIVEN + LOST - 1), []);
    assert.deepEqual(w.lines(), [{ ...UNSURE_WAITING, opened: NOW + GIVEN }], 'just before 1 h: the failed opening counts as its one opening');
    assert.deepEqual(await w.wake(NOW + GIVEN + LOST), []);
    assert.deepEqual(w.lines(), [], 'forgotten at 1 h');
  });
  await t.test('a new notice', async (st) => {
    const w = await waitingWorld(st, { opener: { open: false }, ...UNSURE });
    await w.round(NOW + GIVEN);
    await w.notice({}, NOW + MINUTE);
    assert.deepEqual(await w.wake(NOW + MINUTE), [], 'no line while the line waits');
    assert.deepEqual(await w.wake(NOW + GIVEN + AGAIN - 1), [], 'not before 5 min after the failed opening');
    assert.deepEqual(await w.wake(NOW + GIVEN + AGAIN), [{ bot: 'kq', chat: CHAT, ok: true }], 'its line, 5 min after the failed opening');
    assert.equal(w.line(), wakeMessage('kq', 2, { again: true }));
  });
});

// Spec scenario "The line never starts and its chat is never opened". Without
// this hour the chat could be locked out for ever: the user deleted the line, or
// it was never queued.
// Until the maintainer's rule of 2026-12-28 ("no reminder waits") the next notice waited
// for that hour; now the hour is seen in the hold that the next round forgets,
// and the next notice gets its line at once.
test('a line whose chat was never opened is lost 1 h after it was queued: the next round forgets its hold, the next notice queues a new line, and that one opens the chat', async (t) => {
  const NEXT = NOW + LOST + 30 * SECOND; // when the next notice comes
  // The hour ends with no new mail; then a notice that nobody told or read yet comes.
  // Each line here has no retry left (its outcome was uncertain, or its notice
  // was read), so its record holds no notice (2026-12-28).
  const endsAtTheHour = async (w, wake = w.wake) => {
    assert.deepEqual(await wake(NOW + LOST - 1), [], 'just before 1 h');
    assert.deepEqual(w.lines(), [UNSURE_WAITING]);
    assert.deepEqual(await wake(NOW + LOST), [], 'at 1 h, with no new mail');
    assert.deepEqual(w.lines(), [], 'the record of the lost line is forgotten');
    await w.notice({}, NEXT);
    assert.deepEqual(await wake(NEXT), [{ bot: 'kq', chat: CHAT, ok: true }], 'the next notice at once');
    assert.deepEqual(w.lines(), [{ at: NEXT, ids: 1, open: true }], 'a new line');
    assert.deepEqual(w.o.opened, [], 'never opened until now');
  };

  await t.test('ChatGPT was in front all the time', async (st) => {
    const w = await waitingWorld(st, { opener: { behind: null }, ...UNSURE });
    for (let later = MINUTE; later < LOST; later += MINUTE) {
      assert.equal(await w.round(NOW + later), null);
      assert.deepEqual(await w.wake(NOW + later), []);
    }
    await endsAtTheHour(w);
    w.o.say.behind = FRONT_APP;
    assert.equal(await w.round(NEXT + GIVEN - 1), null, 'the new line is given its own 30 s');
    assert.equal(await w.round(NEXT + GIVEN), CHAT);
  });

  // A user's prompt is no read, so that line gets its retry unless its outcome
  // was uncertain; an inbox call is a read and cancels the retry (2026-12-28).
  for (const [what, use, options] of [
    ['prompts came all the time', (w, now) => w.prompt(now, 'hello'), UNSURE],
    ['inbox calls came all the time', (w, now) => w.inbox(now), {}],
  ]) {
    await t.test(what, async (st) => {
      const w = await waitingWorld(st, options);
      use(w, NOW + SECOND);
      for (let later = MINUTE; later < LOST; later += MINUTE) {
        assert.equal(await w.round(NOW + later), null, 'in use');
        use(w, NOW + later);
        assert.deepEqual(w.lines(), [UNSURE_WAITING], 'the hour does not move');
      }
      await endsAtTheHour(w);
    });
  }

  await t.test("the queue outcome was 'unknown'", async (st) => {
    const w = world(st);
    await w.take(CHAT, 'kq');
    await w.notice();
    await w.wake(NOW, { queue: async () => 'unknown' });
    await endsAtTheHour(w);
  });

  // A round that lost the lease after its selection commit and before its
  // queue began queues nothing and writes nothing more (decision 15, as the
  // spec stood at the reviewed head, brought back 2026-12-28). Its notice keeps
  // its claim, so the next holder gives it no line and no retry of its own; it
  // stays unread, and a later notice's line counts it.
  await t.test('the lease was lost between the claim and the queue: nothing was queued, the next holder gives that notice no line of its own, and a later notice\'s line counts it', async (st) => {
    const w = world(st);
    await w.take(CHAT, 'kq');
    await w.notice();
    const next = otherServer(w);
    let lost = false;
    const lease = new Proxy(w.lease, {
      get(target, prop) {
        if (prop === 'commit') {
          return (fn) => {
            const result = target.commit(fn);
            if (!lost && w.lines().length > 0) lost = next.lease.tryAcquire();
            return result;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    assert.deepEqual(await w.wake(NOW, { lease }), []);
    assert.equal(lost, true, 'set-up: the lease was lost right after the claim');
    assert.deepEqual(w.q.calls, [], 'set-up: nothing was queued');
    const wake = (now) => wakeDue(next.store, { lease: next.lease, queue: w.q.queue, now, log: () => {}, opens: true });
    for (const at of [NOW + MINUTE, NOW + AGAIN, NOW + MINUTE + AGAIN, NOW + 2 * AGAIN, NOW + HOUR + MINUTE]) {
      assert.deepEqual(await wake(at), [], `no line and no retry for that notice from the next holder at +${(at - NOW) / 1000} s`);
    }
    assert.deepEqual(w.q.calls, [], 'nothing queued for it at all');
    const later = NOW + HOUR + 2 * MINUTE;
    // Seeded under the next holder's lease: the test gave the seed lease away
    // above, and receiveBatch refuses a lease that is lost (2026-12-28).
    await w.notice({}, later, { seedLease: next.lease });
    assert.deepEqual(await wake(later), [{ bot: 'kq', chat: CHAT, ok: true }], 'a later notice gets its line at once');
    assert.deepEqual(w.q.calls, [[CHAT, wakeMessage('kq', 2)]], 'and that line counts the earlier notice too');
  });
});

// The rule of 2026-12-28 for a lost line (see the ChatGPT tests above).
test('an old line that nothing replaced and whose chat was never opened is lost 1 h after it was queued: after the hour nothing opens its chat, and the next notice gets a new line', async (t) => {
  const w = await waitingWorld(t, { opener: { behind: null }, ...UNSURE });
  assert.equal(await w.round(NOW + GIVEN), null);
  w.o.say.behind = FRONT_APP;
  assert.equal(await w.round(NOW + LOST), null, 'not opened at the hour');
  assert.equal(await w.round(NOW + 2 * HOUR), null, 'nor later');
  assert.deepEqual(w.o.opened, []);
  const next = NOW + 2 * HOUR + MINUTE;
  await w.notice({}, next);
  assert.deepEqual(await w.wake(next), [{ bot: 'kq', chat: CHAT, ok: true }], 'the next notice gets a new line');
  assert.equal(w.q.calls.length, 2);
  assert.deepEqual(w.lines(), [{ at: next, ids: 1, open: true }], 'the new line waits, not opened yet; the lost one is gone');
  assert.equal(await w.round(next + GIVEN), CHAT, 'and that line opens the chat');
  assert.deepEqual(w.o.opened, [CHAT]);
});

// ============================================================ a clock that was set back

test('a clock set back by less than a limit still waits; by the limit or more it goes on', async (t) => {
  await t.test('the 30 s of a line', async (st) => {
    const w = await waitingWorld(st);
    assert.equal(await w.round(NOW - 1), null);
    assert.equal(await w.round(NOW - GIVEN + 1), null);
    assert.deepEqual(w.o.opened, []);
    assert.equal(await w.round(NOW - GIVEN), CHAT);
  });
  // Far back, but inside the hour of the line, which counts as lost after it
  // (2026-12-28; see the ChatGPT tests above).
  await t.test('the 30 s of a line, half an hour back', async (st) => {
    const w = await waitingWorld(st);
    assert.equal(await w.round(NOW - 30 * MINUTE), CHAT);
  });

  await t.test('the 30 s between two chats', async (st) => {
    const w = await twoWaiting(st);
    const at = NOW + 5 * MINUTE;
    const first = await w.round(at);
    assert.ok([CHAT, OTHER].includes(first), 'set-up: one was opened');
    assert.equal(await w.round(at - 1), null);
    assert.equal(await w.round(at - APART + 1), null);
    assert.equal(await w.round(at - APART), theOther(first));
  });

  const at = NOW + 20 * MINUTE; // the last activity; the clock is set back after it
  const activities = [
    ['a prompt', (w) => w.prompt(at, 'hello')],
    ['an inbox call', async (w) => { w.inbox(at); await w.notice({}, at); }],
    ['a name just taken', () => {}, at],
  ];
  for (const [what, act, taken = T0 - DAY] of activities) {
    await t.test(`the 5 min after ${what}`, async (st) => {
      const w = world(st);
      await w.take(CHAT, 'kq', 'home', taken);
      await w.notice();
      await w.wake(NOW);
      await act(w);
      assert.equal(await w.round(at - 1), null);
      assert.equal(await w.round(at - BUSY + 1), null);
      assert.deepEqual(w.o.opened, []);
      assert.equal(await w.round(at - BUSY), CHAT);
    });
  }

  // Lines with an uncertain outcome, which keep the hour and get no retry
  // (2026-12-28). Until the maintainer's rule of 2026-12-28 ("no reminder waits") a new
  // notice showed the hour here; now the hour shows in the hold, which the
  // round forgets once the line counts as lost, with no new mail.
  await t.test('the hour of a line whose chat was never opened', async (st) => {
    const w = await waitingWorld(st, UNSURE);
    assert.deepEqual(await w.wake(NOW - 1), []);
    assert.deepEqual(await w.wake(NOW - LOST + 1), []);
    assert.deepEqual(w.lines(), [UNSURE_WAITING], 'set back by less than 1 h: it still waits');
    assert.deepEqual(await w.wake(NOW - LOST), []);
    assert.deepEqual(w.lines(), [], 'set back by 1 h: forgotten');
  });
  // Its chat is opened inside the hour of the queueing, since a line is lost
  // after it (2026-12-28); the hour then counts from the opening.
  await t.test('the hour of a line whose chat was opened', async (st) => {
    const w = await waitingWorld(st, UNSURE);
    const opened = NOW + 30 * MINUTE;
    assert.equal(await w.round(opened), CHAT);
    assert.deepEqual(await w.wake(opened - 1), []);
    assert.deepEqual(await w.wake(opened - LOST + 1), []);
    assert.deepEqual(w.lines(), [{ ...UNSURE_WAITING, opened }], 'set back by less than 1 h from the opening: it still waits');
    assert.deepEqual(await w.wake(opened - LOST), []);
    assert.deepEqual(w.lines(), [], 'set back by 1 h from the opening: forgotten');
  });
});

// An ordinary hold in CHAT, from w.at on, in each way it comes about.
// `options` are those of its rounds; w.notice's notice must be given its times.
// Since 2026-12-28 a first line that nobody read is retried 5 min after its
// start (from the queueing without an opener): w.at is the moment of the
// retry, or of the start of the retry's line. Until the maintainer's rule of 2026-12-28 ("no reminder waits")
// a hold of 15 min followed w.at, by the distance either way, also after
// a clock was set back; now no such hold is left. What these tests still check
// is that a new notice gets its line at once at any time, that the hold has its
// new time, and that the retry of new first lines counts by the distance.
// Since the same day ("the join goes") a notice that comes after a new first
// line gets its own line at once too; since the same day each line keeps its
// own retry, where until then the two shared one. The hold is now the record
// of the first line, and then that of the retry's line, which holds no notice.
// Since the maintainer's yes of 2026-12-28 to one waiting line per chat, the
// lines of a chat share one retry again, due from the earliest line that owes
// one, and a line of ours that still waits announces a new notice: in the
// case with no opener the retry's line is never seen starting, so it waits
// while the clock is less than 5 min from w.at, either way (retryLineWaits).
const HELD = [
  ['a line that started by itself', {}, async (w) => {
    assert.equal(w.prompt(w.at, w.line()), '');
  }],
  ['a line that started after its chat was opened', {}, async (w) => {
    assert.equal(await w.round(NOW + GIVEN), CHAT, 'set-up: opened');
    assert.equal(w.prompt(w.at, w.line()), '');
  }],
  ['no opener: from the queueing', { opens: false }, null],
];
async function heldWorld(t, options, start) {
  const w = world(t);
  await w.take(CHAT, 'kq');
  w.at = start ? NOW + 20 * MINUTE : NOW;
  await w.notice();
  assert.deepEqual(await w.wake(NOW, options), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: queued');
  await start?.(w);
  const lines = w.lines();
  assert.equal(lines.length, 1, `set-up: one line: ${JSON.stringify(lines)}`);
  assert.equal(lines[0].ids, 1, 'set-up: its retry is for notice 1');
  assert.equal(lines[0].started ?? lines[0].at, w.at, 'set-up: its retry counts from w.at');
  const retry = w.at + AGAIN;
  assert.deepEqual(await w.wake(retry - 1, options), [], 'set-up: no retry before 5 min');
  assert.deepEqual(await w.wake(retry, options), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: the retry');
  assert.equal(w.line(), wakeMessage('kq', 1, { again: true }), 'set-up: the retry\'s line');
  if (start) assert.equal(w.prompt(retry, w.line()), '', 'set-up: the retry\'s line starts');
  w.at = retry;
  assert.ok(w.lines().every((line) => line.ids === 0), `set-up: nothing is left to retry: ${JSON.stringify(w.lines())}`);
  w.q.calls.length = 0;
  return w;
}
// A notice made at `now` and current for an hour from then.
const noticeAt = (w, now, options = {}) => w.notice({ created: now, expires: now + HOUR, ...options }, now);
const KQ_WOKEN = [{ bot: 'kq', chat: CHAT, ok: true }];

// Whether the retry's line of heldWorld still waits at that distance from
// w.at: only with no start seen, and less than 5 min from it (2026-12-28).
const retryLineWaits = (start, distance) => start === null && distance < AGAIN;

// A notice that came at `at`, while the retry's line of heldWorld still waits:
// that line announces it, with no line of its own, and the notice owes its
// retry from that line, which comes in the first round after the line stopped
// waiting (maintainer, 2026-12-28, one waiting line per chat).
async function announcedByTheRetryLine(w, options, at) {
  assert.deepEqual(await w.wake(at, options), [], 'no line of its own: the retry\'s line still waits, and announces the notice');
  assert.deepEqual(w.lines().filter((line) => line.ids > 0).map((line) => line.at), [w.at], 'the notice owes its retry from that line');
  assert.deepEqual(await w.wake(w.at + AGAIN - 1, options), [], 'no line while that line waits');
  assert.deepEqual(await w.wake(w.at + AGAIN, options), KQ_WOKEN, 'its retry, once that line stopped waiting');
  assert.equal(w.line(), wakeMessage('kq', 2, { again: true }), 'counting both unread notices');
  assert.equal(w.q.calls.length, 1);
}

test('after a clock was set back by less than 15 min, by 15 min or by a day, a new notice queues a line at once, and the hold has the new time, unless a line of ours still waits, which then announces it', async (t) => {
  for (const [what, options, start] of HELD) {
    for (const back of [1, MINUTE, HOLD - 1, HOLD]) {
      await t.test(`${what}: ${back} ms back`, async (st) => {
        const w = await heldWorld(st, options, start);
        await noticeAt(w, w.at - back);
        if (retryLineWaits(start, back)) {
          await announcedByTheRetryLine(w, options, w.at - back);
          return;
        }
        assert.deepEqual(await w.wake(w.at - back, options), KQ_WOKEN, `queued ${back} ms before the hold`);
        assert.equal(w.q.calls.length, 1);
        assert.deepEqual(w.lines().filter((line) => line.ids > 0).map((line) => line.at), [w.at - back], 'the new line has the new time');
      });
    }

    await t.test(`${what}: one day, and the new first line's retry counts from the new time`, async (st) => {
      const w = await heldWorld(st, options, start);
      const back = w.at - DAY;
      await noticeAt(w, back);
      assert.deepEqual(await w.wake(back, options), KQ_WOKEN);
      assert.deepEqual(w.lines().filter((line) => line.ids > 0).map((line) => line.at), [back], 'the new line has the new time');
      if (start) assert.equal(w.prompt(back, w.line()), '', 'set-up: the new line starts too');
      // That new line is a first line. Since the maintainer's yes of
      // 2026-12-28 to one waiting line per chat, the next notice gets its own
      // line at once only once that line started; while it waits (no start
      // seen, with no opener) it announces the next notice. Either way the
      // chat's one retry is due 5 min after the first new line and counts for
      // both; until then each line had its own retry, and before that the two
      // shared one, 5 min after the later.
      await noticeAt(w, back + SECOND);
      if (start) {
        assert.deepEqual(await w.wake(back + SECOND, options), KQ_WOKEN, 'the next notice: its line at once, as the first new line started');
        assert.equal(w.prompt(back + SECOND, w.line()), '', 'set-up: that line starts too');
      } else {
        assert.deepEqual(await w.wake(back + SECOND, options), [], 'the next notice: announced by the first new line, which still waits');
      }
      assert.deepEqual(await w.wake(back + AGAIN - 1, options), [], 'no retry before 5 min after the first new line');
      const retry = back + AGAIN;
      assert.deepEqual(await w.wake(retry, options), KQ_WOKEN, 'the chat\'s one retry, 5 min after the first new line');
      assert.ok(w.line().endsWith(' Again.'), w.line());
      if (start) assert.equal(w.prompt(retry, w.line()), '', 'set-up: the retry\'s line starts');
      assert.deepEqual(await w.wake(back + SECOND + AGAIN, options), [], 'nothing 5 min after the later notice: the one retry counted for it');
      await noticeAt(w, retry + SECOND);
      if (start) {
        assert.deepEqual(await w.wake(retry + SECOND, options), KQ_WOKEN, 'after the retry\'s line started, at once');
        assert.ok(!w.line().endsWith(' Again.'), w.line());
        assert.equal(w.q.calls.length, 4);
      } else {
        assert.deepEqual(await w.wake(retry + SECOND, options), [], 'announced by the retry\'s line, which still waits');
        assert.deepEqual(await w.wake(retry + AGAIN - 1, options), [], 'no line while it waits');
        assert.deepEqual(await w.wake(retry + AGAIN, options), KQ_WOKEN, 'its retry, once the retry\'s line stopped waiting');
        assert.ok(w.line().endsWith(' Again.'), w.line());
        assert.equal(w.q.calls.length, 3);
      }
    });
  }
});

test('with a clock that goes on, a new notice right after the hold\'s time queues a line at once, unless a line of ours still waits, which then announces it', async (t) => {
  for (const [what, options, start] of HELD) {
    for (const later of [0, 1, HOLD - 1]) {
      await t.test(`${what}: ${later} ms after`, async (st) => {
        const w = await heldWorld(st, options, start);
        await noticeAt(w, w.at + later);
        if (retryLineWaits(start, later)) {
          await announcedByTheRetryLine(w, options, w.at + later);
          return;
        }
        assert.deepEqual(await w.wake(w.at + later, options), KQ_WOKEN, `queued ${later} ms after`);
      });
    }
  }
});

// The option holdMs of the versions before brings back no hold. Since the
// maintainer's yes of 2026-12-28 to one waiting line per chat, a line of ours
// that waits announces a new notice, so the retry's line starts here, and no
// line of ours waits: what keeps a notice back would be the hold alone.
test('with holdMs given, a new notice queues a line at once by either distance', async (t) => {
  const holdMs = MINUTE;
  const options = { opens: false, holdMs };
  for (const [what, at] of [['before', (w) => w.at - holdMs + 1], ['after', (w) => w.at + holdMs - 1]]) {
    await t.test(what, async (st) => {
      const w = await heldWorld(st, options, HELD[0][2]);
      await noticeAt(w, at(w));
      assert.deepEqual(await w.wake(at(w), options), KQ_WOKEN);
    });
  }
});

// An inbox call ends the retries of two first lines after the clock was set
// back. Until the maintainer's rule of 2026-12-28 ("the join goes") the next
// notice waited for the retry and the inbox call let it through. Since the
// same day each line has its own retry, so both times are checked, and the
// records too: a quiet round alone would not show that the read emptied them.
// Since the maintainer's yes of the same day to one waiting line per chat, the
// second notice gets a line of its own only once the first new line started;
// with no opener no start is seen, and the first new line announces it.
test('an inbox call after the clock was set back ends the retries of the new lines', async (t) => {
  for (const [what, options, start] of HELD) {
    await t.test(what, async (st) => {
      const w = await heldWorld(st, options, start);
      // Inside the 15 min of the old hold, and more than 5 min from each line
      // of heldWorld: with no opener neither its first line (queued 5 min
      // before w.at) nor its retry's line was seen starting, and a line of ours
      // that waits would announce the notice (2026-12-28). Until then 5 min back.
      const back = w.at - 11 * MINUTE;
      await noticeAt(w, back);
      assert.deepEqual(await w.wake(back, options), KQ_WOKEN, 'a first line at the new time: no hold keeps it back');
      if (start) assert.equal(w.prompt(back, w.line()), '', 'set-up: that line starts');
      await noticeAt(w, back + SECOND);
      if (start) {
        assert.deepEqual(await w.wake(back + SECOND, options), KQ_WOKEN, 'the next notice: its line at once');
      } else {
        assert.deepEqual(await w.wake(back + SECOND, options), [], 'the next notice: announced by the first new line, which still waits');
      }
      assert.deepEqual(w.lines().filter((line) => line.ids > 0).map((line) => line.at), start ? [back, back + SECOND] : [back], 'set-up: the lines that owe a retry');
      w.inbox(back + 2 * SECOND);
      assert.ok(w.lines().every((line) => line.ids === 0), `the read leaves no line a retry: ${JSON.stringify(w.lines())}`);
      assert.deepEqual(await w.wake(back + AGAIN, options), [], 'no retry of the first line after the inbox call');
      assert.deepEqual(await w.wake(back + SECOND + AGAIN, options), [], 'nor of the second');
      // Past 5 min from w.at: with no opener the retry's line of heldWorld,
      // never seen starting, waits again while the clock is nearer to w.at.
      const later = w.at + AGAIN + SECOND;
      await noticeAt(w, later);
      assert.deepEqual(await w.wake(later, options), KQ_WOKEN, 'a new notice: its line at once');
      assert.equal(w.q.calls.length, start ? 3 : 2);
    });
  }
});

// Since the maintainer's rule of 2026-12-28 ("no reminder waits", and "the
// join goes") nothing keeps OTHER back here: neither its hold nor its first
// line, 3 min before. Until then OTHER waited, first for its hold, then for
// its retry. Since the maintainer's yes of the same day to one waiting line
// per chat, each chat goes by its own line: CHAT's retry's line is 15 min away
// and waits no more, while OTHER's first line, 3 min away and never seen
// starting, still waits, and announces OTHER's new notice.
test('the clock set back past the hold of one chat only: that chat gets its new line at once, and another chat, whose first line is nearer and still waits, has the notice announced by that line', async (t) => {
  const options = { opens: false };
  const w = await heldWorld(t, options, null);
  // The first line of OTHER, made after the clock went back a first time; less
  // than 5 min from `back`, so that its line is not due for its retry there (2026-12-28).
  const nearer = w.at - 12 * MINUTE;
  await w.take(OTHER, 'ops');
  await noticeAt(w, nearer, { toBot: 'ops' });
  assert.deepEqual(await w.wake(nearer, options), [{ bot: 'ops', chat: OTHER, ok: true }], 'set-up: OTHER has a first line too');
  const back = w.at - HOLD;
  await noticeAt(w, back);
  await noticeAt(w, back, { toBot: 'ops' });
  assert.deepEqual(await w.wake(back, options), KQ_WOKEN, 'CHAT at once; OTHER\'s line still waits');
  assert.deepEqual(w.lines(OTHER), [{ at: nearer, ids: 2 }], 'OTHER\'s waiting line announced its new notice, which owes its retry from it');
  assert.deepEqual(await w.wake(nearer + AGAIN - 1, options).then((woken) => woken.filter((x) => x.chat === OTHER)), [], 'no line for OTHER while its line waits');
  assert.deepEqual(await w.wake(nearer + AGAIN, options).then((woken) => woken.filter((x) => x.chat === OTHER)), [{ bot: 'ops', chat: OTHER, ok: true }], 'OTHER\'s one retry, 5 min after its line');
  assert.equal(w.line(OTHER), wakeMessage('ops', 2, { again: true }));
});

// ============================================================ the line starts

// Since 2026-12-28 the retry of a first line comes 5 min after its start, and
// an ordinary hold runs from the start of the retry's line. Until
// the maintainer's rule of 2026-12-28 ("no reminder waits") that hold kept a new notice back
// for 15 min; now the new notice gets its line at once.
test('once the line started, its retry comes 5 min later; once the retry\'s line started, an ordinary hold runs from that moment; a new notice then gets its line at once', async (t) => {
  for (const [what, open] of [['by itself', false], ['after its chat was opened', true]]) {
    await t.test(what, async (st) => {
      const w = await waitingWorld(st);
      if (open) assert.equal(await w.round(NOW + GIVEN), CHAT);
      const started = NOW + 20 * MINUTE;
      assert.equal(w.prompt(started, w.line()), '');
      assert.deepEqual(w.lines(), [{ ...WAITING, ...(open && { opened: NOW + GIVEN }), started }], 'the line has started, and its retry counts from then');
      // Since the maintainer's rule of 2026-12-28 ("the join goes") no notice
      // comes before the retry here: it would get a line of its own at once
      // (waker-no-wait.test.js). Until then one came, and the retry counted 2.
      assert.deepEqual(await w.wake(started + AGAIN - 1), [], 'not before 5 min after the start');
      const retry = started + AGAIN;
      assert.deepEqual(await w.wake(retry), [{ bot: 'kq', chat: CHAT, ok: true }], 'the retry');
      assert.equal(w.line(), wakeMessage('kq', 1, { again: true }));
      // Since 2026-12-28 the retry used the first line's record, and the
      // retry's line has one of its own, which holds no notice: no third line.
      assert.deepEqual(w.lines(), [{ at: retry, ids: 0, open: true }]);
      const again = retry + 9 * SECOND;
      assert.equal(w.prompt(again, w.line()), '');
      // A record with no retry left goes once its line started (design
      // decision 4, 2026-12-28): the hook needs it no more.
      assert.deepEqual(w.lines(), [], 'the retry\'s line has started, and its record, with nothing left, goes');
      await w.notice({}, again + SECOND);
      assert.deepEqual(await w.wake(again + SECOND), [{ bot: 'kq', chat: CHAT, ok: true }], 'at once');
      assert.deepEqual(w.lines(), [{ at: again + SECOND, ids: 1, open: true }], 'the new line');
    });
  }
});

test('once the line started, an inbox call ends the hold: the next notice queues a line at once', async (t) => {
  const w = await waitingWorld(t);
  w.prompt(NOW + 9 * SECOND, w.line());
  assert.deepEqual(w.inbox(NOW + 15 * SECOND), ['notice 1 body']);
  assert.deepEqual(w.lines(), [], 'the started line has nothing left, and goes');
  await w.notice({}, NOW + 20 * SECOND);
  assert.deepEqual(await w.wake(NOW + 21 * SECOND), [{ bot: 'kq', chat: CHAT, ok: true }]);
});

test('our line that starts where no line waits leaves an ordinary hold as it was', async (t) => {
  // The line's outcome is uncertain, so that it gets no retry (2026-12-28).
  // Until the maintainer's rule of 2026-12-28 ("no reminder waits") 15 min ran from the queue
  // here; now a new notice gets its line at once.
  // A record with no retry left goes once its line started (design decision
  // 4, 2026-12-28); until then it stayed, with its start.
  await t.test('a chat whose id is no UUID: the line\'s record, with no retry, goes at its start, and a new notice gets its line at once', async (st) => {
    const w = world(st);
    await w.take('chat-1', 'kq');
    await w.notice();
    await w.wake(NOW, { queue: async (chat, message) => { w.q.calls.push([chat, message]); return 'unknown'; } });
    assert.deepEqual(w.lines('chat-1'), [{ at: NOW, ids: 0 }], 'set-up: its record waits, with no retry');
    assert.equal(w.prompt(NOW + 9 * SECOND, w.line('chat-1'), 'chat-1'), '');
    assert.deepEqual(w.lines('chat-1'), [], 'it started, and its record goes');
    await w.notice({}, NOW + 10 * SECOND);
    assert.deepEqual(await w.wake(NOW + 10 * SECOND), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  });
  await t.test('a second line after the first one started', async (st) => {
    const w = await waitingWorld(st);
    assert.equal(w.prompt(NOW + 9 * SECOND, w.line()), '');
    assert.equal(w.prompt(NOW + 5 * MINUTE, w.line()), '', 'its notice is still unread');
    assert.deepEqual(w.lines(), [{ ...WAITING, started: NOW + 9 * SECOND }], 'the first start stays the one recorded');
  });
});

// Spec scenario "A read while a Codex line waits". For a day on 2026-12-28
// (the maintainer's rule "no reminder waits") the new notice got its own line
// at once, behind the waiting one; since the maintainer's yes of the same day
// to one waiting line per chat, the waiting line announces it, and it owes its
// retry from that line.
test('an inbox call while the line still waits does not free it: it cancels that line\'s retry, and a new notice is announced by the waiting line and owes its retry from it', async (t) => {
  const w = await waitingWorld(t);
  assert.deepEqual(w.inbox(NOW + 10 * SECOND), ['notice 1 body']);
  assert.deepEqual(w.lines(), [{ ...WAITING, ids: 0 }], 'it still waits, with no retry left');
  await w.notice({}, NOW + 11 * SECOND);
  assert.deepEqual(await w.wake(NOW + 12 * SECOND), [], 'no line of its own while the line waits');
  assert.equal(w.q.calls.length, 1);
  assert.deepEqual(w.lines(), [WAITING], 'the waiting line announced the new notice, which owes its retry from it');
  assert.deepEqual(await w.wake(NOW + AGAIN - 1), [], 'no retry before 5 min after the line');
  assert.deepEqual(await w.wake(NOW + AGAIN), [{ bot: 'kq', chat: CHAT, ok: true }], 'the new notice\'s retry, from the waiting line');
  assert.equal(w.line(), wakeMessage('kq', 1, { again: true }), 'counting the new notice alone');
  assert.equal(w.q.calls.length, 2);
});

test('inboxRead ends an ordinary hold, of its own chat only, and takes the present time when none is given', async (t) => {
  const w = await twoWaiting(t);
  for (const chat of [CHAT, OTHER]) w.prompt(NOW + SECOND, w.line(chat), chat);
  inTransaction(w.store, () => inboxRead(w.store, CHAT));
  assert.deepEqual(w.lines(CHAT), []);
  assert.deepEqual(w.lines(OTHER), [{ ...WAITING, started: NOW + SECOND }]);
  inTransaction(w.store, () => inboxRead(w.store, CHAT));
  assert.deepEqual(w.lines(CHAT), [], 'no line: nothing to end');
});

test('an older Codex that gives the hook no prompt: any prompt counts as the line having started, and is not stopped', async (t) => {
  const w = await waitingWorld(t);
  assert.equal(w.prompt(NOW + 9 * SECOND, undefined), '');
  assert.deepEqual(w.lines(), [{ ...WAITING, started: NOW + 9 * SECOND }]);

  const read = await waitingWorld(t);
  markRead(read.store, [read.first.id]);
  assert.equal(read.prompt(NOW + 9 * SECOND, undefined), '', 'nothing unread: still not stopped');
  assert.deepEqual(read.lines().map((line) => line.started), [NOW + 9 * SECOND], 'it does not wait any more');
});

test('an older Codex that gives the hook no prompt: where no line waits it makes no hold, and the next notice is queued at once', async (t) => {
  const w = world(t);
  await w.take(CHAT, 'kq');
  assert.equal(w.prompt(NOW - SECOND, undefined), '', 'nothing unread');
  assert.deepEqual(w.lines(), []);
  await w.notice({ wake: false });
  assert.deepEqual(JSON.parse(w.prompt(NOW, undefined)), hintObject(unreadLine(1, 'kq')), 'the hint, as today');
  assert.deepEqual(w.lines(), []);
  await w.notice({}, NOW + SECOND);
  assert.deepEqual(await w.wake(NOW + 2 * SECOND), [{ bot: 'kq', chat: CHAT, ok: true }]);
});

// ============================================================ the hook stops a line with nothing to read

// Since 2026-12-28 each line keeps its own record with the text it was
// queued with, and a prompt with exactly that text is that line's start; the
// hook no longer deletes the row when it stops a line, since other lines of
// the chat keep their records there. A line of ours with another text (another
// count, or the text of the version before) is no line that this record
// waits for: it is stopped or let through as before, and the record stays as
// it was. Until then the hold of the chat took the start of any line of ours.
const STARTED = { ...WAITING, started: NOW + SECOND };
test('promptSeen: true only for our line with nothing unread', async (t) => {
  const cases = [
    ['our line, one unread', LINE, 1, false, [STARTED]],
    ['our line, nothing unread', LINE, 0, true, [STARTED]],
    ['our line with another count, nothing unread', wakeMessage('kq', 9), 0, true, [WAITING]],
    ['the line of the version before, one unread', OLD, 1, false, [WAITING]],
    ['the line of the version before, nothing unread', OLD, 0, true, [WAITING]],
    ['a user\'s prompt, nothing unread', 'hello', 0, false, [WAITING]],
    ['a user\'s prompt, one unread', 'hello', 1, false, [WAITING]],
    ['an empty prompt', '', 0, false, [WAITING]],
  ];
  for (const [what, prompt, unread, stop, lines] of cases) {
    await t.test(what, async (st) => {
      const w = await waitingWorld(st);
      const said = inTransaction(w.store, () => promptSeen(w.store, { chat: CHAT, prompt, unread, now: NOW + SECOND }));
      assert.equal(said, stop);
      assert.deepEqual(w.lines(), lines);
    });
  }
});

// Spec scenario "The line starts after its notices were read".
test('the hook stops our line when nothing is unread any more, and the next notice is queued at once', async (t) => {
  // Since 2026-12-28 a started record stays while it keeps a notice, until a
  // round drops the read one; an inbox call already emptied it, so it goes at
  // its start (design decision 4).
  const changes = [
    ['read with inbox', (w) => w.inbox(NOW + SECOND), []],
    ['read in another way', (w) => markRead(w.store, [w.first.id]), [NOW + MINUTE]],
  ];
  for (const [what, change, starts] of changes) {
    await t.test(what, async (st) => {
      const w = await waitingWorld(st);
      change(w);
      const out = w.prompt(NOW + MINUTE, w.line());
      assertStopped(out);
      assert.ok(!out.includes('notice 1 body'), 'no notice text');
      assert.deepEqual(w.lines().map((line) => line.started), starts, 'the line counts as started, and its record goes once it keeps no notice');
      await w.notice({}, NOW + MINUTE + SECOND);
      assert.deepEqual(await w.wake(NOW + MINUTE + 2 * SECOND), [{ bot: 'kq', chat: CHAT, ok: true }]);
    });
  }
});

// An update of the plugin while a line waits in Codex's queue (2026-12-23).
test('the hook takes a line that the version before this one queued as ours', async (t) => {
  // Since the maintainer's yes of 2026-12-28 to one waiting line per chat,
  // the line of this version, which still waits, announces the next notice;
  // until then that notice was queued at once.
  await t.test('nothing unread any more: it is stopped, and the next notice is announced by the line of this version, which still waits', async (st) => {
    const w = await waitingWorld(st);
    markRead(w.store, [w.first.id]);
    assertStopped(w.prompt(NOW + MINUTE, OLD));
    // Since 2026-12-28 a line is matched by its own text: the line of the
    // version before is no start of the line that this version queued, so the
    // record still waits; it holds no retry once a round drops the read notice.
    assert.deepEqual(w.lines().map((line) => line.started), [undefined], 'the record of this version\'s line still waits');
    await w.notice({}, NOW + MINUTE + SECOND);
    assert.deepEqual(await w.wake(NOW + MINUTE + 2 * SECOND), [], 'no line of its own while that line waits');
    assert.deepEqual(w.lines(), [WAITING], 'the read notice went from its record, the new one owes its retry from it');
    assert.deepEqual(await w.wake(NOW + AGAIN), [{ bot: 'kq', chat: CHAT, ok: true }], 'its retry, 5 min after the line');
    assert.equal(w.line(), wakeMessage('kq', 1, { again: true }));
  });
  // Until 2026-12-28 the line that waited counted as started here.
  await t.test('still unread: it goes through, and the line of this version still waits', async (st) => {
    const w = await waitingWorld(st);
    assert.equal(w.prompt(NOW + MINUTE, OLD), '', 'not stopped');
    assert.deepEqual(w.lines(), [WAITING]);
  });
  // Updated 2026-12-31 for the approved free-chat-name spec: on the nameless
  // prompt path, hint.js retires only the matching started line (or a legacy
  // text === null line) rather than wiping the whole row with clearWake, so an
  // unmatched OLD line is blocked while this version's waiting line stays intact.
  await t.test('the chat holds no identity any more: it is stopped, and the unmatched line of this version still waits', async (st) => {
    const w = await waitingWorld(st);
    await w.take(OTHER, 'kq');
    assertStopped(w.prompt(NOW + MINUTE, OLD));
    assert.deepEqual(w.lines(), [WAITING]);
  });
});

test('the hook stops our line also in a chat whose id is no UUID, and a second line with nothing left', async (t) => {
  await t.test('no UUID', async (st) => {
    const w = world(st);
    await w.take('chat-1', 'kq');
    const made = await w.notice();
    await w.wake(NOW);
    markRead(w.store, [made.id]);
    assertStopped(w.prompt(NOW + SECOND, w.line('chat-1'), 'chat-1'));
    assert.deepEqual(w.lines('chat-1').map((line) => line.started), [NOW + SECOND], 'the line counts as started');
  });
  await t.test('two lines, the first read everything', async (st) => {
    const w = await waitingWorld(st);
    assert.equal(w.prompt(NOW + SECOND, w.line()), '');
    w.inbox(NOW + 2 * SECOND);
    assertStopped(w.prompt(NOW + MINUTE, w.line()));
  });
});

test('our line is not stopped while a notice is unread: one for information is left, or a new one came', async (t) => {
  await t.test('only a notice for information is left; it was not told yet, so the hint shows', async (st) => {
    const w = await waitingWorld(st);
    markRead(w.store, [w.first.id]);
    await w.notice({ wake: false }, NOW + SECOND);
    assert.deepEqual(JSON.parse(w.prompt(NOW + MINUTE, w.line())), hintObject(unreadLine(1, 'kq')));
    assert.deepEqual(w.lines().map((line) => line.started), [NOW + MINUTE], 'the line counts as started');
  });
  await t.test('the line\'s own notice is unread', async (st) => {
    const w = await waitingWorld(st);
    assert.equal(w.prompt(NOW + MINUTE, w.line()), '', 'told by the line already');
  });
  await t.test('its notices expired, a new one came', async (st) => {
    const w = world(st);
    await w.take(CHAT, 'kq');
    await w.notice({ expires: NOW + MINUTE });
    await w.wake(NOW);
    await w.notice({}, NOW + SECOND);
    assert.deepEqual(JSON.parse(w.prompt(NOW + MINUTE, w.line())), hintObject(unreadLine(1, 'kq')));
  });
});

test('our line whose notices all expired is stopped', async (t) => {
  const w = world(t);
  await w.take(CHAT, 'kq');
  await w.notice({ expires: NOW + MINUTE });
  await w.wake(NOW);
  assertStopped(w.prompt(NOW + MINUTE, w.line()));
});

// Spec scenario "The user's own prompt is never stopped". The first half (the
// prompt goes through) holds today; that the line then still waits is new.
test('a user\'s prompt that resembles or holds our line is never stopped, with nothing unread, and the line stays waiting', async (t) => {
  const w = await waitingWorld(t);
  markRead(w.store, [w.first.id]);
  let now = NOW;
  for (const [what, prompt] of [['a plain prompt', 'hello'], ...NOT_OURS]) {
    now += SECOND;
    assert.equal(w.prompt(now, prompt), '', what);
    assert.deepEqual(w.lines().map((line) => line.started), [undefined], `${what}: the line still waits`);
  }
});

test('the hint for a user\'s prompt is as before while a line waits, and the line stays waiting', async (t) => {
  const w = await waitingWorld(t);
  assert.equal(w.prompt(NOW + SECOND, 'hello'), '', 'notice 1 was told by the line');
  await w.notice({}, NOW + 2 * SECOND);
  assert.deepEqual(JSON.parse(w.prompt(NOW + 3 * SECOND, 'hello')), hintObject(unreadLine(2, 'kq')));
  assert.equal(w.prompt(NOW + 4 * SECOND, 'hello'), '', 'hinted once');
  assert.deepEqual(w.lines(), [WAITING]);
});

test('in a chat that holds no identity any more a user\'s prompt writes nothing; our line is stopped and that chat\'s hold is removed, and nothing else is written', async (t) => {
  const w = await waitingWorld(t);
  await w.take(OTHER, 'kq'); // kq/home moves away from CHAT
  await w.notice({}, NOW + SECOND);
  assert.deepEqual(await w.wake(NOW + SECOND), [{ bot: 'kq', chat: OTHER, ok: true }], 'set-up: a line waits in the other chat too');
  const before = rows(w.store);
  assert.equal(w.prompt(NOW + 2 * SECOND, 'hello'), '');
  assert.deepEqual(rows(w.store), before, 'nothing written for a user\'s prompt');

  assertStopped(w.prompt(NOW + 3 * SECOND, w.line()));
  assert.deepEqual(w.lines(), [], 'its lines are gone');
  // Since 2026-12-28 a chat's lines, each with its own retry, are one row,
  // which goes; the other chat's row stays as it was. No retry row is written
  // any more.
  const gone = new Set([`codex-wake-chat:${CHAT}`]);
  const state = before.state.filter((row) => !gone.has(row.key));
  assert.ok(before.state.some((row) => row.key === `codex-wake-chat:${CHAT}`), 'set-up: the lines were a row');
  assert.ok(!before.state.some((row) => row.key.startsWith('codex-wake-again:')), 'set-up: no retry row');
  assert.deepEqual(rows(w.store), { ...before, state }, 'nothing else written');
});

// Spec scenario "The line starts in a chat that lost its name".
test('a chat lost its name, its line was stopped, and it takes a new name: a notice for that is queued at once', async (t) => {
  const w = await waitingWorld(t);
  await w.take(OTHER, 'kq');
  assertStopped(w.prompt(NOW + 2 * SECOND, w.line()));
  await w.take(CHAT, 'ops', 'home', NOW + 3 * SECOND);
  await w.notice({ toBot: 'ops' }, NOW + 4 * SECOND);
  const woken = await w.wake(NOW + 5 * SECOND);
  assert.deepEqual(woken.filter((x) => x.chat === CHAT), [{ bot: 'ops', chat: CHAT, ok: true }]);
  assert.deepEqual(w.lines(), [{ at: NOW + 5 * SECOND, ids: 1, open: true }]);
});

// Today's behaviour, which must stay.
test('with the gate off, no store or no session the hook says nothing to our line either', async (t) => {
  const w = await waitingWorld(t);
  markRead(w.store, [w.first.id]);
  const before = rows(w.store);
  assert.equal(w.prompt(NOW + SECOND, w.line(), CHAT, { ORCA_X: '1' }), '', 'under Orca');
  const terminal = hookInput({ session: CHAT, prompt: w.line(), transcriptPath: transcript(w.s.dir, 'codex-tui') });
  assert.equal(hintFor({ input: terminal, env: {}, home: w.home, now: NOW + SECOND }), '', 'in the terminal');
  assert.equal(w.prompt(NOW + SECOND, w.line(), ''), '', 'no session');
  assert.deepEqual(rows(w.store), before);
  const bare = path.join(w.s.dir, 'bare');
  fs.mkdirSync(bare);
  assert.equal(hintFor({ input: hookInput({ session: CHAT, prompt: w.line(), transcriptPath: w.desktop }), env: {}, home: bare, now: NOW }), '', 'no store');
  assert.deepEqual(fs.readdirSync(bare), []);
});

// The real command of hooks/hooks.json, run as Codex runs it (hint.test.js).
test('the real hook command prints the block JSON for our line with nothing unread, and exits 0', { skip: process.platform === 'win32', timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue179-hook-');
  heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const base = NOW - MINUTE;
  const ctx = codexStore(s, home, { base });
  takeName(ctx.store, CHAT, 'kq', 'home', NOW - DAY);
  const [made] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + SECOND });
  const q = queueRecorder(true);
  await wakeDue(ctx.store, { lease: ctx.lease, queue: q.queue, now: NOW, opens: true, log: () => {} });
  assert.equal(q.calls.length, 1, 'set-up: the line is queued');
  markRead(ctx.store, [made.id]);
  const preload = path.join(s.dir, 'hook-clock.mjs');
  fs.writeFileSync(preload, HOOK_CLOCK_PRELOAD);
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks', 'hooks.json'), 'utf8'));
  const r = spawnSync('/bin/sh', ['-c', hooks.hooks.UserPromptSubmit[0].hooks[0].command], {
    cwd: s.dir,
    env: {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      PLUGIN_ROOT: pluginDir,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      HEY_TEST_NOW: String(NOW),
    },
    input: JSON.stringify(hookInput({ session: CHAT, transcriptPath: transcript(s.dir, 'Codex Desktop'), prompt: q.calls[0][1] })),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `exit 0; stderr: ${r.stderr}`);
  assertStopped(r.stdout);
  // Since 2026-12-28 the stop leaves the line's record, as started.
  const lines = wakeRecords(ctx.store, CHAT);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.ok(Number.isFinite(lines[0].started), 'the line counts as started');
});

// ============================================================ the lease

test('a mailroom that lost the lease opens nothing and writes nothing; the new holder opens the chat', async (t) => {
  const w = await waitingWorld(t);
  const next = otherServer(w);
  await next.take();
  const before = rows(w.store);
  assert.equal(await w.round(NOW + GIVEN), null);
  assert.deepEqual(w.o.opened, []);
  assert.deepEqual(rows(w.store), before);
  const o = fakeOpener();
  assert.equal(await openWaiting(next.store, { lease: next.lease, opener: o.opener, now: NOW + GIVEN, log: () => {} }), CHAT);
  assert.deepEqual(o.opened, [CHAT]);
});

test('the lease is lost while the front app is asked: nothing is opened or written; the new holder opens the chat', async (t) => {
  const w = await waitingWorld(t);
  const next = otherServer(w);
  let before = null;
  w.o.say.behind = async () => {
    await next.take();
    before = rows(w.store);
    return FRONT_APP;
  };
  assert.equal(await w.round(NOW + GIVEN), null);
  assert.ok(before, 'set-up: the front app was asked, and the lease lost meanwhile');
  assert.deepEqual(w.o.opened, []);
  assert.deepEqual(rows(w.store), before, 'nothing written after the takeover');
  const o = fakeOpener();
  assert.equal(await openWaiting(next.store, { lease: next.lease, opener: o.opener, now: NOW + GIVEN, log: () => {} }), CHAT);
});

test('the same Lease loses the lease and wins it back while the front app is asked: nothing is opened or written in that round; the next round opens the chat', async (t) => {
  const w = await waitingWorld(t);
  const next = otherServer(w);
  const generation = w.lease.generation;
  let before = null;
  w.o.say.behind = async () => {
    if (before) return FRONT_APP;
    await next.take();
    next.lease.release();
    assert.equal(w.lease.check(), false, 'set-up: the Lease sees that it lost');
    assert.equal(w.lease.tryAcquire(), true, 'set-up: and wins it back');
    before = rows(w.store);
    return FRONT_APP;
  };
  assert.equal(await w.round(NOW + GIVEN), null);
  assert.ok(before, 'set-up: the front app was asked');
  assert.notEqual(w.lease.generation, generation, 'set-up: a new generation');
  assert.deepEqual(w.o.opened, []);
  assert.deepEqual(rows(w.store), before);
  assert.equal(await w.round(NOW + GIVEN + SECOND), CHAT);
});

// ============================================================ startWaker

function startedWaker(t, w, { now, ...options }) {
  const time = { now };
  const errors = [];
  const running = startWaker({ store: w.store, lease: w.lease, queue: w.q.queue, everyMs: 10, clock: () => time.now, log: w.log, onError: (e) => errors.push(e), ...options });
  let stopPromise = null;
  let done = false;
  const callStop = () => {
    if (!stopPromise) {
      try {
        stopPromise = Promise.resolve(running.stop());
      } catch (error) {
        stopPromise = Promise.reject(error);
      }
      // Observe immediately so a rejection never becomes unhandled while
      // settled() runs or t.after unwinds (2027-01-01).
      stopPromise.catch(() => {});
      const mark = () => { done = true; };
      stopPromise.then(mark, mark);
    }
    return stopPromise;
  };
  const stop = async () => {
    const p = callStop();
    await settled();
    assert.ok(done, 'waker stop settled');
    return p;
  };
  t.after(async () => {
    callStop();
    await settled();
  });
  return { time, errors, running, stop };
}

// Since 2026-12-28 the rounds of this test run on node:test's fake
// setInterval, not on real time: each tick of 10 ms runs one round, and
// settled() lets it end. Every stand-in answers at once, so a round ends
// within a few turns of the event loop; no wait on the clock decides a result.
const settled = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('startWaker with an opener queues the line as waiting, opens the chat once after 30 s, and a new waker does not open it again', { timeout: 30_000 }, async (t) => {
  const realSetInterval = globalThis.setInterval;
  t.mock.timers.enable({ apis: ['setInterval'] });
  assert.notEqual(globalThis.setInterval, realSetInterval, 'set-up: the fake setInterval is in place');
  const w = world(t);
  await w.take(CHAT, 'kq');
  await w.notice();
  const rounds = async (n) => {
    for (let i = 0; i < n; i += 1) {
      t.mock.timers.tick(10);
      await settled();
    }
  };
  const one = startedWaker(t, w, { now: NOW, opener: w.o.opener });
  await settled(); // the first round runs at the start
  assert.equal(w.q.calls.length, 1, 'the line is queued');
  assert.deepEqual(w.lines(), [WAITING], 'and kept as waiting');
  one.time.now = NOW + GIVEN - 1;
  await rounds(15);
  assert.deepEqual(w.o.opened, [], 'not before 30 s');
  one.time.now = NOW + GIVEN;
  await settled();
  assert.deepEqual(w.o.opened, [], 'no round runs before the next tick: the fake timers took over');
  await rounds(1);
  assert.deepEqual(w.o.opened, [CHAT], 'opened in the first round at 30 s');
  one.time.now = NOW + 5 * MINUTE;
  await rounds(15);
  await one.stop();

  // Before the retry of that line is due, 5 min after its chat was opened (2026-12-28).
  const two = startedWaker(t, w, { now: NOW + 5 * MINUTE, opener: w.o.opener });
  await settled();
  await rounds(15);
  await two.stop();
  assert.deepEqual(w.o.opened, [CHAT], 'once');
  assert.equal(w.q.calls.length, 1, 'and one line');
  assert.deepEqual([...one.errors, ...two.errors], []);
});

// Today's behaviour, which must stay, with the rules of 2026-12-28. Until
// then this test moved the clock 15 min on and counted the lines, which could
// not tell the new notice's own line from a retry; each line is now known by
// its text. For a day on 2026-12-28 a new notice got its own line at once,
// and each line its own retry; since the maintainer's yes of the same day to
// one waiting line per chat, the waiting line announces the new notice, and
// the chat's one retry, 5 min after its queueing here, with no opener, counts
// for both. Since the same day the rounds run on node:test's fake
// setInterval, as in the test above, so that no wait on the clock decides.
test('startWaker without an opener is as today: the line is kept as not to be opened, a new notice while it waits gets no line of its own, and one retry counts for both', { timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const w = world(t);
  await w.take(CHAT, 'kq');
  await w.notice();
  const rounds = async (n) => {
    for (let i = 0; i < n; i += 1) {
      t.mock.timers.tick(10);
      await settled();
    }
  };
  const { time, errors, stop } = startedWaker(t, w, { now: NOW });
  await settled(); // the first round runs at the start
  assert.equal(w.q.calls.length, 1, 'the line is queued');
  assert.deepEqual(w.lines(), [{ at: NOW, ids: 1 }], 'and kept as not to be opened');
  await w.notice({}, NOW + SECOND);
  time.now = NOW + SECOND;
  await rounds(15);
  assert.equal(w.q.calls.length, 1, 'no line of its own while the first one waits');
  assert.deepEqual(w.lines(), [{ at: NOW, ids: 2 }], 'the waiting line announced the new notice');
  time.now = NOW + AGAIN - 1;
  await rounds(15);
  assert.equal(w.q.calls.length, 1, 'no retry before 5 min');
  time.now = NOW + AGAIN;
  await rounds(1);
  assert.equal(w.q.calls.length, 2, 'the retry, in the first round at 5 min');
  assert.equal(w.q.calls[1][1], wakeMessage('kq', 2, { again: true }));
  time.now = NOW + SECOND + AGAIN;
  await rounds(15);
  assert.equal(w.q.calls.length, 2, 'nothing more: the one retry counted for both');
  await stop();
  assert.deepEqual(errors, []);
});

test('stop() aborts an opener that asks or opens, and ends; nothing is opened after it', { timeout: 30_000 }, async (t) => {
  // Settles only when its signal aborts, with the answer given. release()
  // unblocks the pending promise on failure cleanup only, so a missing abort
  // fails fast without hanging cleanup (2027-01-01).
  const untilAbort = (answer) => {
    const pending = [];
    const fn = ({ signal }) => new Promise((resolve) => {
      if (signal.aborted) {
        resolve(answer);
        return;
      }
      const finish = () => resolve(answer);
      pending.push(finish);
      signal.addEventListener('abort', finish, { once: true });
    });
    const release = () => {
      for (const finish of pending.splice(0)) finish();
    };
    return { fn, release };
  };
  await t.test('while the front app is asked', async (st) => {
    const w = await waitingWorld(st, { holdClock: true });
    const ask = untilAbort(FRONT_APP); // a yes that comes too late
    w.o.say.behind = ask.fn;
    const running = startWaker({ store: w.store, lease: w.lease, queue: w.q.queue, everyMs: 10, clock: () => NOW + GIVEN, log: w.log, opener: w.o.opener });
    let ok = false;
    let stopPromise = null;
    const callStop = () => {
      if (!stopPromise) {
        try {
          stopPromise = Promise.resolve(running.stop());
        } catch (error) {
          stopPromise = Promise.reject(error);
        }
        // Observe immediately so a rejection never becomes unhandled while
        // clock.finish advances or cleanup unwinds (2027-01-01).
        stopPromise.catch(() => {});
      }
      return stopPromise;
    };
    try {
      await w.clock.until(() => w.o.asked.length === 1, 'the front app to be asked', 1000);
      await w.clock.finish(callStop(), 'the waker to stop', 1000);
      assert.deepEqual(w.o.opened, []);
      assert.deepEqual(w.lines(), [WAITING], 'not marked: the next mailroom opens it');
      ok = true;
    } finally {
      if (!ok) {
        ask.release();
        try { await w.clock.finish(callStop(), 'cleanup stop', 1000); } catch {}
      }
    }
  });
  await t.test('while the chat is opened', async (st) => {
    const w = await waitingWorld(st, { holdClock: true });
    const open = untilAbort(false);
    w.o.say.open = (chat, options) => open.fn(options);
    const running = startWaker({ store: w.store, lease: w.lease, queue: w.q.queue, everyMs: 10, clock: () => NOW + GIVEN, log: w.log, opener: w.o.opener });
    let ok = false;
    let stopPromise = null;
    const callStop = () => {
      if (!stopPromise) {
        try {
          stopPromise = Promise.resolve(running.stop());
        } catch (error) {
          stopPromise = Promise.reject(error);
        }
        stopPromise.catch(() => {});
      }
      return stopPromise;
    };
    try {
      await w.clock.until(() => w.o.opened.length === 1, 'the open to run', 1000);
      await w.clock.finish(callStop(), 'the waker to stop', 1000);
      assert.deepEqual(w.o.opened, [CHAT]);
      ok = true;
    } finally {
      if (!ok) {
        open.release();
        try { await w.clock.finish(callStop(), 'cleanup stop', 1000); } catch {}
      }
    }
  });
});

// ============================================================ the tool server

// The test keeps the lease, so the server's own waker never runs.
const QUIET = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 60_000, pollMs: 50, retryMs: 1000, minEmptyGapMs: 10 };

// A Codex home on a held clock, CHAT holding kq/home and one notice seeded.
// Tracks opened DatabaseSync handles so a failed body or close releases leases
// and closes SQLite handles before scratch removes the folder; clean runs skip
// forced closes so product close bugs stay visible (2027-01-01).
async function withServerWorld(t, body) {
  const s = scratch(t, 'issue179-srv-');
  const clock = heldClock(t, NOW);
  const dbs = new Set();
  const origExec = DatabaseSync.prototype.exec;
  const origPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.exec = function exec(...args) {
    dbs.add(this);
    return origExec.apply(this, args);
  };
  DatabaseSync.prototype.prepare = function prepare(...args) {
    dbs.add(this);
    return origPrepare.apply(this, args);
  };

  const opened = [];
  let done = false;
  try {
    const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
    google.addSubscription(`inbox-${b.id}`);
    google.addSubscription(`dir-${b.id}`);
    const base = Date.now() - 10 * MINUTE;
    const ctx = codexStore(s, b.home, { base });
    takeName(ctx.store, CHAT, 'kq', 'home', Date.now() - DAY);
    const notice = (n) => ctx.seed([{ n, from: B, toBot: 'kq', wake: true, expires: base + DAY }], { now: Date.now() });
    await notice(1);
    const q = queueRecorder(true);
    const wake = (now, queue = q.queue) => wakeDue(ctx.store, { lease: ctx.lease, queue, now, opens: true, log: () => {} });
    const start = async (options) => {
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: null });
      const pubsub = google.client('codex');
      const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
      const server = await startCodexToolServer({
        home: b.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub, tokens: TOKENS, certs,
        queue: q.queue, wakeEveryMs: 20, log: () => {}, mailroom: FAST, ...options,
      });
      const entry = {
        server,
        client,
        outMs,
        closed: false,
        attempted: false,
        settled: false,
        end: null,
      };
      const markClosed = () => { entry.closed = true; };
      Promise.resolve(server.closed).then(markClosed, markClosed);
      let ended = null;
      const end = () => {
        entry.attempted = true;
        ended ??= (async () => {
          client.end();
          await clock.runDue();
          await clock.finish(server.closed, 'the server to close', outMs());
          entry.settled = true;
        })();
        return ended;
      };
      entry.end = end;
      opened.push(entry);
      assert.equal(server.on, true, 'set-up: the server is on');
      const initPromise = client.initialize();
      initPromise.catch(() => {});
      await clock.finish(initPromise, 'server initialize', 2000);
      return { client, end };
    };
    await body({ s, clock, b, ctx, q, wake, notice, start });
    done = true;
  } finally {
    const problems = [];
    try {
      if (done) {
        for (const entry of opened) await entry.end().catch((error) => problems.push(error));
      }
      // On a failed body or failed close, close any server lease and SQLite
      // handle left open by a hung or delayed stop before scratch removes the
      // folder; green runs skip this so the product itself must close them
      // (2027-01-01).
      if (!done || problems.length > 0) {
        for (const entry of opened) {
          if (entry.settled) continue;
          try { entry.client.end(); } catch {}
          if (!entry.attempted && !entry.closed) {
            try {
              await clock.runDue();
              await clock.finish(entry.server.closed, 'the server to close (cleanup)', Math.min(200, Math.max(entry.outMs(), 200)));
            } catch {}
          }
          if (!entry.closed) {
            try { entry.server.mailroom?.lease?.release(); } catch {}
            try { entry.server.mailroom?.lease?.store?.close(); } catch {}
          }
        }
        for (const db of dbs) {
          try { if (db.isOpen) db.close(); } catch {}
        }
      }
    } finally {
      DatabaseSync.prototype.exec = origExec;
      DatabaseSync.prototype.prepare = origPrepare;
    }
    if (done && problems.length > 0) throw problems[0];
  }
}

test('startCodexToolServer passes its opener to the waker: a line that waits since a minute has its chat opened once, and closing aborts a running open', { timeout: 60_000 }, async (t) => {
  await withServerWorld(t, async (w) => {
    const at = Date.now() - MINUTE;
    assert.deepEqual(await w.wake(at), [{ bot: 'kq', chat: CHAT, ok: true }], 'set-up: queued a minute ago');
    w.ctx.lease.release();
    let aborted = false;
    const o = fakeOpener({
      open: (chat, { signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve(false); }, { once: true });
      }),
    });
    const { end } = await w.start({ opener: o.opener });
    await w.clock.until(() => o.opened.length > 0, 'the chat to be opened', 2000);
    assert.equal(aborted, false);
    await end();
    assert.equal(aborted, true, 'closing the server aborted it');
    assert.deepEqual(o.opened, [CHAT]);
    assert.equal(w.q.calls.length, 1, 'no second line');
  });
});

// Today's behaviour, which must stay. Since 2026-12-28 the line is a record
// in a list, with a retry of its own; until then it was a hold { chat, at }.
test('startCodexToolServer without an opener is as today: the line is kept, with its retry, and not as one to be opened', { timeout: 60_000 }, async (t) => {
  await withServerWorld(t, async (w) => {
    w.ctx.lease.release();
    await w.start({});
    await w.clock.until(() => w.q.calls.length === 1, 'the line to be queued', 2000);
    const lines = wakeRecords(w.ctx.store, CHAT).map(lineView);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.ok(Number.isFinite(lines[0].at), 'the time its queue ended');
    assert.deepEqual({ ...lines[0], at: 0 }, { at: 0, ids: 1 }, 'its retry is for notice 1; nothing opens its chat');
  });
});

// Until 2026-12-28 one prompt ended the one hold. For a day on 2026-12-28 a
// second line with the same text came behind the waiting one, and each start
// went to its own line; since the maintainer's yes of the same day to one
// waiting line per chat, the waiting line announces notice 2, and its record
// ends once it started and the chat read. Two lines with the same text:
// waker-own-retry.test.js.
test('startCodexToolServer: an inbox call while the line waits leaves it waiting and counts as activity; a new notice is announced by that line, and once it started and the chat read, its record ends', { timeout: 60_000 }, async (t) => {
  await withServerWorld(t, async (w) => {
    const at = Date.now() - MINUTE;
    await w.wake(at);
    const { client } = await w.start({ mailroom: QUIET, opener: fakeOpener().opener });
    const { chatFor } = await codexChat();
    const desktop = transcript(w.s.dir, 'Codex Desktop');
    const inbox = () => client.text('inbox', JSON.parse(chatFor({
      input: preToolCall({ session: CHAT, transcriptPath: desktop, tool: 'inbox', args: {} }), env: {}, home: w.b.home,
    })).hookSpecificOutput.updatedInput);
    const readInbox = () => {
      const p = inbox();
      p.catch(() => {});
      return w.clock.finish(p, 'inbox reply', 2000);
    };

    assert.ok((await readInbox()).includes('notice 1 body'), 'set-up: read');
    const readAt = Date.now();
    const lines = () => wakeRecords(w.ctx.store, CHAT).map(lineView);
    assert.deepEqual(lines(), [{ at, ids: 0, open: true }], 'it still waits, with no retry left');
    await w.notice(2);
    assert.deepEqual(await w.wake(Date.now()), [], 'no second line while the first one waits');
    assert.equal(w.q.calls.length, 1);
    assert.deepEqual(lines(), [{ at, ids: 1, open: true }], 'the waiting line announced notice 2, which owes its retry from it');
    const o = fakeOpener();
    const round = (now) => openWaiting(w.ctx.store, { lease: w.ctx.lease, opener: o.opener, now, log: () => {} });
    assert.equal(await round(readAt + BUSY - MINUTE), null, 'busy since the inbox call');
    assert.equal(await round(readAt + BUSY), CHAT);

    const start = (prompt) => hintFor({ input: hookInput({ session: CHAT, transcriptPath: desktop, prompt }), env: {}, home: w.b.home });
    assert.equal(start(w.q.calls[0][1]), '', 'not stopped: notice 2 is unread');
    assert.deepEqual(lines().map((line) => Number.isFinite(line.started)), [true], 'the line started, and keeps notice 2\'s retry');
    assert.ok((await readInbox()).includes('notice 2 body'), 'set-up: read again');
    assert.deepEqual(lines(), [], 'the started line has nothing left, and goes');
  });
});
