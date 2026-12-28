// The unreported wake outcomes of the Codex mailroom's background process:
// deleted at 7 days by the background process itself, and not lost when the
// store is busy (2026-12-28).
//
// Requirement: openspec/specs/harness-plugins/spec.md "Codex plugin in the
// Codex app" (Heyfleet SHALL keep, for each notice and chat, only the kind of
// the outcome and its time, "deleted when the line is written, and without a
// line after 7 days"), scenario "A wake fails while no chat with the plugin is
// loaded" ("rows that no tool server wrote SHALL be deleted after 7 days");
// PRIVACY.md, the Codex row "A failed wake that the app was not told about
// yet"; docs/design.md "The Codex mailroom process (2026-12-27)". The second
// review round found that with only the background process running past day
// seven the expired row stayed (only another failure or a tool server removed
// it), and, by reading, that a busy store dropped the outcome.
//
// The interface: startCodexMailroom takes every(ms, fn) for its periodic work
// instead of setInterval, and every returns a function that cancels it; there
// are two callbacks, the watch (watchEveryMs) and the renewal (renewMs). Once
// its claim holds, at its start, the process deletes every codex-untold: row
// whose time is 7 days or more from clock(), with no line, and keeps younger
// ones; at each renewal callback it does the same with clock() at that moment
// (a resume after sleep). An outcome whose row could not be written because
// the store was busy is written, with its original time, at the next renewal
// callback once the store is free, exactly once.
//
// Written from the requirement and the interface only, before the code.
// watchEveryMs and renewMs are an hour and two hours, distinct, so that only
// the test calls them; the test calls the callbacks it was given itself. No
// tool server runs. No network: a fake Google, the test tokens, stand-ins for
// the queue, `alive` and `lookUp`, no opener.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { claimMailroomProcess, startCodexMailroom } from '../../../plugins/codex/scripts/mailroom.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE, HOUR, DAY } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { APP_CODEX, FAST, TOKENS, makeHome, codexStore, within, setIdentity } from './helpers.js';

const APP_PID = 4242;
const APP_LOOK = Object.freeze({ executable: APP_CODEX, args: [APP_CODEX, 'app-server'], startedAt: 'Sun Dec 27 09:00:00 2026' });
const T = { timeout: 60_000 };
const WATCH_MS = 60 * 60 * 1000; // an hour: never runs by itself in a test
const RENEW_MS = 2 * 60 * 60 * 1000; // two hours, distinct from the watch
const MAX_AGE = 7 * DAY;
const PREFIX = 'codex-untold:';
const CHAT = 'chat-kq';
const NOT_QUEUED = (bot, chat) => `heyfleet: wake for ${bot} not queued to chat ${chat}; the hint shows at its next prompt`;

const untoldRows = (store) => store.db
  .prepare(`SELECT key, value FROM state WHERE key LIKE '${PREFIX}%' ORDER BY key`)
  .all()
  .map((row) => ({ key: row.key, value: JSON.parse(row.value) }));
const putRow = (store, message, chat, value) => store.setState(`${PREFIX}${message}:${chat}`, JSON.stringify(value));
const announced = (store, chat) => store.db.prepare('SELECT COUNT(*) AS n FROM announced WHERE chat_id = ?').get(chat).n;

async function turns(n = 25) {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// The every option: records each (ms, fn) and gives a cancel that is counted.
function everyRecorder() {
  const calls = [];
  const every = (ms, fn) => {
    const call = { ms, fn, cancelled: 0 };
    calls.push(call);
    return () => { call.cancelled += 1; };
  };
  const find = (ms, what, why) => {
    const found = calls.filter((c) => c.ms === ms);
    assert.equal(found.length, 1, `${why}: startCodexMailroom must schedule its ${what} through every(${ms}, fn), once (calls of every: ${JSON.stringify(calls.map((c) => c.ms))})`);
    return found[0];
  };
  return {
    calls,
    every,
    renewal: (why) => find(RENEW_MS, 'renewal', why),
    watch: (why) => find(WATCH_MS, 'watch', why),
  };
}

// A set-up Codex home with its store (no lease held), CHAT holding kq/home.
async function world(t, { notices = [] } = {}) {
  const s = scratch(t, 'issue146-untold-');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-test', account: 'kq-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);
  const base = Date.now() - MINUTE; // the waker runs on the real clock
  const ctx = codexStore(s, b.home, { base });
  await setIdentity(ctx.store, CHAT, 'kq');
  const seeded = notices.length > 0 ? await ctx.seed(notices, { now: base + 1000 }) : [];
  ctx.lease.release();
  const handles = [];
  // The background run in this process; its token claimed at clockAt, as a tool server does, unless given.
  const start = async (options = {}, { clockAt } = {}) => {
    const token = 'token' in options ? options.token : claimMailroomProcess(ctx.store, { now: clockAt });
    const handle = await startCodexMailroom({
      home: b.home, env: {}, appServerPid: APP_PID, lookUp: () => APP_LOOK, alive: () => true,
      watchEveryMs: WATCH_MS, lookCloserMs: WATCH_MS, renewMs: RENEW_MS,
      pubsub: google.client(`background-${handles.length}`), tokens: TOKENS, certs,
      queue: async () => true, opener: null, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
      ...options,
      token,
    });
    handles.push(handle);
    return handle;
  };
  const stopAll = () => Promise.all(handles.map((h) => within(h.stop(), 20_000, 'a handle to stop')));
  return { s, b, google, ctx, store: ctx.store, seeded, start, stopAll };
}

const id = (n) => n.toString(16).padStart(2, '0').repeat(16);

// ============================================================ point 2: expiry by the background process

test('at its start, once its claim holds, the background process deletes every untold row 7 days old or older, with no line, and keeps younger ones; a launch whose claim does not hold deletes nothing', T, async (t) => {
  const w = await world(t);
  const now = Date.now();
  const clock = () => now;
  putRow(w.store, id(1), CHAT, { kind: 'not-queued', at: now - MAX_AGE }); // exactly 7 days: deleted
  putRow(w.store, id(2), CHAT, { kind: 'unknown', at: now - MAX_AGE + 1 }); // 1 ms short of 7 days: kept
  putRow(w.store, id(3), 'chat-other', { kind: 'not-opened', at: now - 30 * DAY }); // deleted
  putRow(w.store, id(4), CHAT, { kind: 'lost-before', at: now - HOUR }); // kept
  const kept = untoldRows(w.store).filter((r) => r.key.includes(id(2)) || r.key.includes(id(4)));
  assert.equal(kept.length, 2, 'set-up: four rows');
  try {
    // The contrast: a token the tool server did not claim (no row): nothing is opened for it, nothing deleted.
    const unasked = await w.start({ token: 'ab12cd34ab12cd34', clock, log: () => {} });
    assert.equal(unasked.running, false, 'set-up: an unclaimed token does not run');
    await turns();
    assert.equal(untoldRows(w.store).length, 4, 'a launch whose claim does not hold deletes nothing');

    const logged = [];
    const ev = everyRecorder();
    const handle = await w.start({ clock, every: ev.every, log: (line) => logged.push(String(line)) }, { clockAt: now });
    assert.equal(handle.running, true, 'set-up: the claimed run runs');
    await turns();
    assert.deepEqual(untoldRows(w.store), kept, 'at its start the rows 7 days old or older are deleted, the younger ones kept as they were');
    assert.deepEqual(logged.filter((line) => line.startsWith('heyfleet: ')), [], 'with no line for the deleted rows');
  } finally {
    await w.stopAll();
  }
});

test('at each renewal callback the background process deletes the untold rows that are 7 days old by clock() at that moment (a resume after sleep), with no tool server and no further failure; stop() cancels its every', T, async (t) => {
  const w = await world(t);
  const start = Date.now();
  let now = start;
  putRow(w.store, id(5), CHAT, { kind: 'not-queued', at: start - 6 * DAY });
  putRow(w.store, id(6), CHAT, { kind: 'unknown', at: start - DAY });
  const logged = [];
  const ev = everyRecorder();
  let stopped = false;
  try {
    const handle = await w.start({ clock: () => now, every: ev.every, log: (line) => logged.push(String(line)) }, { clockAt: start });
    assert.equal(handle.running, true, 'set-up: the process runs');
    await turns();
    assert.equal(untoldRows(w.store).length, 2, 'set-up: both rows are younger than 7 days at the start');
    const renewal = ev.renewal('untold rows that reach 7 days while the background process runs are deleted at each renewal');
    ev.watch('its watch of the app-server runs through every too');

    now = start + 2 * DAY; // the Mac slept for two days
    await renewal.fn();
    await turns();
    assert.deepEqual(untoldRows(w.store).map((r) => r.key), [`${PREFIX}${id(6)}:${CHAT}`], 'the row now 8 days old is deleted at the renewal; the one 3 days old is kept');

    now = start + 6 * DAY; // exactly 7 days after the second row
    await renewal.fn();
    await turns();
    assert.deepEqual(untoldRows(w.store), [], 'the row that reached 7 days is deleted at the next renewal');
    assert.deepEqual(logged.filter((line) => line.startsWith('heyfleet: ')), [], 'with no line');
    assert.equal(handle.running, true, 'the process still runs');

    await within(handle.stop(), 20_000, 'the process to stop');
    stopped = true;
    for (const call of ev.calls) assert.ok(call.cancelled >= 1, `stop() cancels the work it scheduled every ${call.ms} ms`);
  } finally {
    if (!stopped) await w.stopAll();
  }
});

test('untold.js expireUntold(store, { now, maxAgeMs }) deletes the rows maxAgeMs old or older and gives their number', T, async (t) => {
  const w = await world(t);
  const untold = await import('../../../plugins/codex/scripts/untold.js');
  assert.equal(typeof untold.expireUntold, 'function', 'untold.js exports expireUntold(store, { now, maxAgeMs })');
  const now = Date.now();
  putRow(w.store, id(7), CHAT, { kind: 'not-queued', at: now - MAX_AGE });
  putRow(w.store, id(8), CHAT, { kind: 'unknown', at: now - MAX_AGE + 1 });
  putRow(w.store, id(9), CHAT, { kind: 'not-opened', at: now - 9 * DAY });
  assert.equal(untold.expireUntold(w.store, { now, maxAgeMs: MAX_AGE }), 2, 'two rows deleted');
  assert.deepEqual(untoldRows(w.store).map((r) => r.key), [`${PREFIX}${id(8)}:${CHAT}`]);
  assert.equal(untold.expireUntold(w.store, { now, maxAgeMs: MAX_AGE }), 0, 'nothing more to delete');
});

// ============================================================ the busy-store retry

test('a definite queue failure whose untold row cannot be written because the store is busy is written with its original time at the next renewal once the store is free, exactly once', T, async (t) => {
  const w = await world(t, { notices: [{ n: 1, toBot: 'kq', wake: true, body: 'secret body 146' }] });
  const [notice] = w.seeded;
  const at = Date.now(); // the process's clock stands here while the wake fails
  let now = at;
  // The first queue waits for the test, then fails for certain; later ones work.
  let queueCalls = 0;
  let queued;
  const queueCalled = new Promise((resolve) => { queued = resolve; });
  let answer;
  const gate = new Promise((resolve) => { answer = resolve; });
  const queue = async () => {
    queueCalls += 1;
    if (queueCalls > 1) return true;
    queued();
    return gate;
  };
  // A second connection to the same file, which takes the write lock right
  // after the waker's release commit and gives it back when the line is logged.
  const other = new DatabaseSync(w.ctx.file);
  w.s.onCleanup(() => {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  });
  let failed = false;
  let lockedAtRecord = false;
  let logged;
  const lineLogged = new Promise((resolve) => { logged = resolve; });
  const log = (line) => {
    if (String(line) !== NOT_QUEUED('kq', CHAT)) return;
    if (other.isTransaction) {
      lockedAtRecord = true;
      other.exec('COMMIT');
    }
    logged();
  };
  const ev = everyRecorder();
  try {
    const handle = await w.start({ clock: () => now, every: ev.every, queue, log }, { clockAt: at });
    assert.equal(handle.running, true, 'set-up: the process runs');
    handle.mailroom.lease.store.db.exec('PRAGMA busy_timeout = 0');
    const lease = handle.mailroom.lease;
    const commit = lease.commit.bind(lease);
    lease.commit = (fn) => {
      const result = commit(fn);
      if (failed && !other.isTransaction && !lockedAtRecord && announced(w.store, CHAT) === 0) other.exec('BEGIN IMMEDIATE');
      return result;
    };
    await within(queueCalled, 20_000, 'set-up: the wake to be queued');
    failed = true;
    answer(false); // a definite failure
    await within(lineLogged, 20_000, 'set-up: the line of the failed wake');
    assert.equal(lockedAtRecord, true, 'set-up: the store was busy when the outcome was to be kept');
    assert.deepEqual(untoldRows(w.store), [], 'set-up: the row could not be written while the store was busy');

    now = at + 15_000; // the next renewal, 15 s later
    const renewal = ev.renewal('an outcome that the busy store could not keep is not lost: it is written at the next renewal');
    await renewal.fn();
    await turns();
    const rows = untoldRows(w.store);
    assert.equal(rows.length, 1, `the outcome is not lost: one row once the store is free (${JSON.stringify(rows)})`);
    assert.ok(rows[0].key.includes(notice.id) && rows[0].key.includes(CHAT), `the row is about that notice and chat: ${rows[0].key}`);
    assert.equal(rows[0].value.kind, 'not-queued');
    assert.equal(rows[0].value.at, at, 'with its original time, not the time of the renewal');
    assert.ok(!JSON.stringify(rows).includes('secret body'), 'no notice text');

    now = at + 30_000;
    await renewal.fn();
    await turns();
    assert.deepEqual(untoldRows(w.store), rows, 'a second renewal adds nothing: written exactly once');
  } finally {
    if (other.isTransaction) other.exec('COMMIT');
    await w.stopAll();
  }
});
