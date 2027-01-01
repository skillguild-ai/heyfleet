// Tests of the Copilot child of the Orca plugin, in process:
// plugins/orca/bin/copilot.js startCopilotMailroom.
//
// Requirement: every notice wakes its named chat with no chat loaded; the
// app closed and opened again; Copilot not set up, or removed later. The
// program itself has its tests in
// copilot-program-issue177.test.js, the change of hands with a loaded chat in
// copilot-handover-issue177.test.js, the worker that starts it in
// copilot-worker-issue177.test.js.
//
// Real stores, Google in memory, `send` and `ready` stand-ins. No program can
// start in this process (guardPrograms), so neither /bin/ps nor the app's
// github ever runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { attemptCount } from '../../../core/notices.js';
import * as waker from '../../../core/copilot-waker.js';
import { idText } from '../../../core/friends.js';
import { Lease } from '../../../core/lease.js';
import { openStore } from '../../../core/store.js';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { A, certs } from '../../core/helpers/messages.js';
import { FORBIDDEN_CLI } from '../../core/helpers/not-set-up.js';
import { CHAT_1, CHAT_2, copilotDir, listTree, snapshot as treeOf, writeConfig } from '../copilot/helpers.js';
import { sendRecorder, claimedIds, logRecorder, assertOneLine } from '../copilot/waker-helpers.js';
import { TOKENS, FAST, messageState, leaseHolder, pluginDir, within } from './helpers.js';
import { APP, STEADY, wakeLine, writeCopilotIdentity, copilotSetUp, googleForA, guardPrograms, storedCount } from './copilot-helpers.js';

const programs = guardPrograms();
const load = () => import(pathToFileURL(path.join(pluginDir, 'bin', 'copilot.js')).href);
const T = { timeout: 60_000 };
const LONG = 20_000;

// The raw row of the chat's wake state, or null (since 2026-12-28 it holds the
// chat's wake records, not a hold).
const holdOf = (store, chat) => store.getState(`copilot-wake-chat:${chat}`);
const attempts = (store, id, chat = CHAT_1) => attemptCount(store, { messageId: id, chat, channel: 'send' });

// Starts the child on this home and always stops it before scratch cleanup.
// `send` and `ready` say yes unless given; pass undefined to get the module's own.
async function start(s, home, google, options = {}) {
  const { startCopilotMailroom } = await load();
  const q = sendRecorder(true);
  const log = logRecorder();
  const given = { send: q.send, ready: async () => true, ...options };
  for (const key of ['send', 'ready', 'mailroom']) if (key in options && options[key] === undefined) delete given[key];
  const pubsub = google.client('child');
  const child = await startCopilotMailroom({
    home, pubsub, tokens: TOKENS, certs, wakeEveryMs: 20, log: log.log,
    ...('mailroom' in options ? {} : { mailroom: STEADY }), ...given,
  });
  let isClosed = false;
  Promise.resolve(child.closed).then(() => { isClosed = true; });
  s.onCleanup(() => child.stop());
  return { ...child, stop: () => child.stop(), sent: q.calls, lines: log.lines, pubsub, isClosed: () => isClosed };
}

const active = (child) => waitFor(() => child.mailroom.state === 'active', { timeoutMs: LONG, what: 'the child to take the lease' });

// ============================================================ the wake

test('with no chat loaded, each notice from Google, one for information too, is stored and wakes its named chat once', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq', [CHAT_2]: 'ops' } });
  const chats = w.store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all();
  const child = await start(w.s, w.home, w.google);
  await active(child);
  const [info] = await w.publish([{ n: 1, toBot: 'ops', wake: false, body: 'a secret body' }]);
  await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake for the notice for information' });
  const [other] = await w.publish([{ n: 2, toBot: 'kq', wake: true, body: 'a secret body' }]);
  await waitFor(() => child.sent.length > 1, { timeoutMs: LONG, what: 'the wake for the other one' });
  await sleep(200); // an absence: about ten more rounds
  assert.deepEqual(child.sent, [[CHAT_2, wakeLine('ops', 1)], [CHAT_1, wakeLine('kq', 1)]], 'one wake each, with no notice text');
  for (const [id, chat] of [[info, CHAT_2], [other, CHAT_1]]) {
    assert.equal(messageState(w.store, id), 'unread', 'its chat reads it');
    assert.equal(attempts(w.store, id, chat), 1);
    assert.deepEqual(claimedIds(w.store, chat), [id]);
  }
  assert.deepEqual(w.store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all(), chats, 'the child is no chat of its own');
  assert.deepEqual(child.lines, []);
  assert.deepEqual(programs.runs, []);
});

test('the fallback name of config.json is read at each round, and changing it does not end the child', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'main', [CHAT_2]: 'ops' } });
  const child = await start(w.s, w.home, w.google);
  await active(child);
  await w.publish([{ n: 1, toBot: 'nobody', wake: true }]);
  await waitFor(() => child.sent.length === 1, { timeoutMs: LONG, what: 'the wake of the default fallback' });
  writeConfig(w.home, { fallback: 'ops' });
  // The unread notice is now one for the chat ops, which was not woken yet.
  await waitFor(() => child.sent.length === 2, { timeoutMs: LONG, what: 'the wake of the new fallback' });
  assert.deepEqual(child.sent.map(([chat]) => chat), [CHAT_1, CHAT_2]);
  assert.equal(child.isClosed(), false);
});

test('the child asks Google for the inbox of Copilot\'s own identity, through makePubSub with Copilot\'s project and account when no pubsub is given', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const asked = [];
  const pubsub = w.google.client('made');
  const child = await start(w.s, w.home, w.google, {
    pubsub: undefined,
    makePubSub: (options) => {
      asked.push(options);
      return pubsub;
    },
  });
  await active(child);
  await waitFor(() => pubsub.pulls >= 2, { timeoutMs: LONG, what: 'pulls' });
  const config = JSON.parse(fs.readFileSync(path.join(w.dir, 'config.json'), 'utf8'));
  assert.equal(asked.length, 1);
  assert.equal(asked[0].project, config.project);
  assert.equal(asked[0].account, config.account);
  assert.equal(asked[0].tokens, TOKENS);
  const subs = new Set(pubsub.calls.filter((c) => c.op === 'pull').map((c) => c.sub));
  assert.deepEqual([...subs].sort(), [`dir-${idText(A.id)}`, `inbox-${idText(A.id)}`]);
});

// ============================================================ the app closed

test('the app closed: notices are stored, nothing is sent, no attempt, no claim, no wake record; opened again: one wake that counts them all', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  let open = false;
  let asked = 0;
  const child = await start(w.s, w.home, w.google, { ready: async () => { asked += 1; return open; } });
  await active(child);
  const ids = await w.publish([{ n: 1, toBot: 'kq', wake: true }, { n: 2, toBot: 'kq', wake: false }]); // the second for information
  await waitFor(() => ids.every((id) => messageState(w.store, id) === 'unread'), { timeoutMs: LONG, what: 'both notices stored' });
  const from = asked;
  await waitFor(() => asked >= from + 5, { timeoutMs: LONG, what: 'five more rounds that ask whether the app runs' });
  assert.deepEqual(child.sent, []);
  assert.deepEqual(ids.map((id) => attempts(w.store, id)), [0, 0]);
  assert.deepEqual(claimedIds(w.store, CHAT_1), []);
  assert.equal(holdOf(w.store, CHAT_1), null);
  assert.ok(child.lines.length <= 1, `no line per round: ${JSON.stringify(child.lines)}`);

  open = true;
  await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake after the app is open' });
  await sleep(200); // an absence: about ten more rounds
  assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kq', 2)]]);
  assert.deepEqual(ids.map((id) => attempts(w.store, id)), [1, 1]);
});

test('with its own ready and send: while ps shows no app, only ps runs, never the app\'s github, and no attempt is used', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  programs.runs.length = 0;
  programs.answer = async (file) => {
    if (file === '/bin/ps') return { stdout: `   10:00 /sbin/launchd\n   10:00 ${APP} session send x y\n`, stderr: '' };
    throw new Error(`must not run ${file}`);
  };
  w.s.onCleanup(() => { programs.answer = null; programs.runs.length = 0; });
  const child = await start(w.s, w.home, w.google, { send: undefined, ready: undefined });
  await active(child);
  const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
  await waitFor(() => programs.runs.length > 0, { timeoutMs: LONG, what: 'the question to ps' });
  await sleep(300); // an absence: about 15 rounds
  assert.deepEqual(programs.runs.map(([, file]) => file), ['/bin/ps'], 'ps once (a no is kept for 10 s), nothing else');
  assert.equal(attempts(w.store, id), 0);
  assert.equal(messageState(w.store, id), 'unread');
});

test('with its own ready and send: when ps shows the app, the wake is the app\'s own github session send, once', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  programs.runs.length = 0;
  programs.answer = async (file) => ({ stdout: file === '/bin/ps' ? `   10:00 ${APP}\n` : '', stderr: '' });
  w.s.onCleanup(() => { programs.answer = null; programs.runs.length = 0; });
  const child = await start(w.s, w.home, w.google, { send: undefined, ready: undefined });
  await active(child);
  const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
  await waitFor(() => programs.runs.some(([, file]) => file === APP), { timeoutMs: LONG, what: 'the send' });
  await sleep(200); // an absence: about ten more rounds
  const sends = programs.runs.filter(([, file]) => file !== '/bin/ps');
  assert.deepEqual(sends.map(([, file, args]) => [file, args]), [
    [APP, ['session', 'send', CHAT_1, wakeLine('kq', 1)]],
    [APP, ['session', 'queue', CHAT_1, '--json']], // one read of the chat's queue
  ]);
  assert.equal(attempts(w.store, id), 1);
});

// ============================================================ the log

test('log gets one string per line: a wake that fails, and an error of the mailroom', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const calls = [];
  const log = (...args) => calls.push(args);
  const child = await start(w.s, w.home, w.google, { send: async () => false, log });
  await active(child);
  await w.publish([{ n: 1, toBot: 'kq', wake: true, body: 'a secret body' }]);
  await waitFor(() => calls.length > 0, { timeoutMs: LONG, what: 'the line of the failed wake' });
  await sleep(200); // an absence: a failed wake is not tried again
  assert.ok(calls.every((args) => args.length === 1 && typeof args[0] === 'string'), JSON.stringify(calls));
  assertOneLine(calls.map(([line]) => line), ['a secret body']);
  await within(child.stop(), 10_000, 'stop()');

  calls.length = 0;
  let fail = true;
  const broken = w.google.client('broken', { pull: () => (fail ? new Error('the network is down') : null) });
  const second = await start(w.s, w.home, w.google, { pubsub: broken, log });
  await waitFor(() => calls.length > 0, { timeoutMs: LONG, what: 'the error in the log' });
  // Its kind only: the text of an unknown error can hold a secret.
  await waitFor(() => broken.pulls > 3, { timeoutMs: LONG, what: 'more pulls that fail' });
  assert.equal(calls.length, 1, `one line, however often it fails: ${JSON.stringify(calls)}`);
  assert.equal(calls[0].length, 1);
  const [errLine] = calls[0];
  assert.ok(errLine.startsWith('heyfleet Copilot mailroom: the mailroom has a problem: Error.'), errLine);
  assert.ok(errLine.includes('GitHub Copilot'), errLine);
  assert.match(errLine, /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, errLine);
  assert.doesNotMatch(errLine, FORBIDDEN_CLI, errLine);
  assert.equal(second.isClosed(), false, 'an error of Google ends nothing');
  fail = false;
  const pulls = broken.pulls;
  await waitFor(() => broken.pulls > pulls + 2, { timeoutMs: LONG, what: 'the mailroom to go on' });
});

// ============================================================ stop

test('stop() releases the lease, resolves and resolves closed; a second stop() is fine and nothing runs on', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const child = await start(w.s, w.home, w.google);
  await active(child);
  assert.notEqual(leaseHolder(w.store), null);
  assert.equal(child.isClosed(), false, 'closed is still open while it runs');
  await within(child.stop(), 10_000, 'stop()');
  await within(child.closed, 1000, 'closed');
  assert.equal(leaseHolder(w.store), null, 'the lease is free');
  await within(child.stop(), 1000, 'a second stop()');
  const calls = child.pubsub.calls.length;
  await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
  await sleep(200); // an absence: ten rounds
  assert.equal(child.pubsub.calls.length, calls, 'no more calls to Google');
  assert.deepEqual(child.sent, []);
});

// Since 2026-12-28 Copilot keeps no hold: what keeps the notice from a second
// wake is its attempt, and the send under way, whose outcome is uncertain,
// leaves nothing that could give a retry: a record of it has no notices, or is
// still pending, which the next mailroom's sweep drops with no retry (the
// change's decisions 4 and 15). Until then the hold stayed.
test('stop() ends a send under way: it does not wait for the send\'s own end; the claim and the attempt stay, and nothing that could retry', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  let begun = 0;
  let aborted = 0;
  // As copilotSend: it ends early, 'unknown', only when its signal says so.
  const send = (chat, message, { signal } = {}) =>
    new Promise((resolve) => {
      begun += 1;
      signal?.addEventListener('abort', () => { aborted += 1; resolve('unknown'); }, { once: true });
    });
  const child = await start(w.s, w.home, w.google, { send });
  await active(child);
  const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
  await waitFor(() => begun === 1, { timeoutMs: LONG, what: 'the send to begin' });
  await within(child.stop(), 5000, 'stop() with a send under way');
  assert.equal(aborted, 1);
  assert.equal(leaseHolder(w.store), null);
  assert.equal(attempts(w.store, id), 1);
  assert.deepEqual(claimedIds(w.store, CHAT_1), [id]);
  assert.equal(typeof waker.wakeRecords, 'function', 'copilot-waker.js exports wakeRecords');
  const left = waker.wakeRecords(w.store, CHAT_1);
  assert.ok(left.every((r) => r.ids.length === 0 || r.pending === true), `nothing that could retry: ${JSON.stringify(left)}`);
});

test('stop() while it asks whether the app runs: nothing sent, no attempt', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  let answer;
  const gate = new Promise((resolve) => { answer = resolve; });
  let asked = 0;
  const child = await start(w.s, w.home, w.google, { ready: () => { asked += 1; return gate; } });
  w.s.onCleanup(() => answer(false));
  await active(child);
  const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
  await waitFor(() => asked > 0, { timeoutMs: LONG, what: 'the question' });
  const stopped = child.stop();
  answer(true);
  await within(stopped, 10_000, 'stop()');
  assert.deepEqual(child.sent, []);
  assert.equal(attempts(w.store, id), 0);
  assert.equal(leaseHolder(w.store), null);
});

// ============================================================ not set up, or no longer

test('not set up (nothing there, or only one of the two files): mailroom null, nothing created, no call to Google; stop() and closed resolve', T, async (t) => {
  const s = scratch(t, 'issue177-bare-');
  const homes = {};
  for (const name of ['bare', 'no config.json', 'no identity.json']) {
    homes[name] = path.join(s.dir, name.replaceAll(' ', '-'));
    fs.mkdirSync(homes[name]);
  }
  writeCopilotIdentity(homes['no config.json']);
  fs.rmSync(path.join(copilotDir(homes['no config.json']), 'config.json'));
  writeCopilotIdentity(homes['no identity.json']);
  fs.rmSync(path.join(copilotDir(homes['no identity.json']), 'identity.json'));
  for (const [name, home] of Object.entries(homes)) {
    const before = treeOf(home);
    const child = await start(s, home, googleForA());
    assert.equal(child.mailroom, null, name);
    await sleep(60); // an absence: three rounds
    await within(child.stop(), 1000, `${name}: stop()`);
    await within(child.closed, 1000, `${name}: closed`);
    assert.deepEqual(treeOf(home), before, `${name}: home unchanged`);
    assert.deepEqual(child.pubsub.calls, [], name);
    assert.deepEqual(child.sent, [], name);
  }
});

test('when config.json changes its account, project or address, or a set-up file goes away, the child stops by itself: closed resolves, the lease is free, no file is made', T, async (t) => {
  const changes = [
    ['the account', (w) => writeConfig(w.home, { account: 'other@example.com' })],
    ['the project', (w) => writeConfig(w.home, { project: 'another-project' })],
    ['the machine name', (w) => writeConfig(w.home, { machine: 'mac-new' })],
    ['the person', (w) => writeConfig(w.home, { person: 'someone' })],
    ['config.json removed', (w) => fs.rmSync(path.join(w.dir, 'config.json'))],
    ['identity.json removed', (w) => fs.rmSync(path.join(w.dir, 'identity.json'))],
    ['the whole folder removed', (w) => fs.rmSync(w.dir, { recursive: true }),
      { skip: process.platform === 'win32' ? 'Windows forbids removing a folder while an open store.db is inside it' : false }],
  ];
  for (const [what, change, opts] of changes) {
    await t.test(what, opts ?? {}, async (st) => {
      const w = await copilotSetUp(st, 'issue177-gone-', { chats: { [CHAT_1]: 'kq' } });
      const child = await start(w.s, w.home, w.google);
      await active(child);
      change(w);
      const files = listTree(w.home);
      await within(child.closed, 30_000, `closed after: ${what}`);
      // The store of this test is open too, so its -wal and -shm stay as they are.
      const made = listTree(w.home).filter((file) => !files.includes(file) && !/store\.db-(wal|shm)$/.test(file));
      assert.deepEqual(made, [], 'no file made');
      if (fs.existsSync(w.file)) assert.equal(leaseHolder(w.store), null, 'the lease is free');
      const calls = child.pubsub.calls.length;
      await sleep(100); // an absence: several rounds
      assert.equal(child.pubsub.calls.length, calls, 'no more calls to Google');
      assert.deepEqual(listTree(w.home).filter((file) => !files.includes(file) && !/store\.db-(wal|shm)$/.test(file)), [], 'also not later');
    });
  }
});

test('a child on standby, whose lease a chat holds, stops by itself too when Copilot is removed or its account changes', T, async (t) => {
  for (const [what, change] of [
    ['config.json removed', (w) => fs.rmSync(path.join(w.dir, 'config.json'))],
    ['the account', (w) => writeConfig(w.home, { account: 'other@example.com' })],
  ]) {
    await t.test(what, async (st) => {
      const w = await copilotSetUp(st, 'issue177-gone-');
      const chat = new Lease(w.store, { holder: 'a chat', renewMs: 1000 });
      w.s.onCleanup(() => chat.release());
      assert.equal(chat.tryAcquire(), true, 'set-up: a chat holds the lease');
      const child = await start(w.s, w.home, w.google);
      assert.equal(child.mailroom.state, 'standby');
      change(w);
      await within(child.closed, 30_000, `closed after: ${what}`);
      assert.equal(leaseHolder(w.store), 'a chat', 'the chat keeps the lease');
    });
  }
});

test('started again after a change of address, the child works with the new settings', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const first = await start(w.s, w.home, w.google);
  await active(first);
  writeConfig(w.home, { machine: 'mac-new' });
  await within(first.closed, 30_000, 'closed');
  const second = await start(w.s, w.home, w.google);
  await active(second);
  const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
  await waitFor(() => second.sent.length > 0, { timeoutMs: LONG, what: 'the wake by the second child' });
  assert.equal(storedCount(w.store, id), 1);
  assert.deepEqual(first.sent, []);
  assert.equal(second.isClosed(), false);
});

// ============================================================ how soon it takes over

test('by default the child asks for a free lease every 5 s, so a wake comes within a minute also after a chat that died (45 s takeover)', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const chat = new Lease(openStore(w.file), { holder: 'a chat', renewMs: 600_000 });
  w.s.onCleanup(() => {
    chat.release();
    chat.store.close();
  });
  assert.equal(chat.tryAcquire(), true, 'set-up: a chat holds the lease');
  const turns = async () => { for (let i = 0; i < 25; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  let timersActive = false;
  let stopPromise = null;
  const finishStopWithClock = async (child) => {
    let settled = false;
    const done = (stopPromise ??= child.stop());
    done.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    if (timersActive) {
      while (!settled) {
        t.mock.timers.tick(50);
        await turns();
      }
    }
    await done;
  };
  // Reset mock timers after child.stop() settles (LIFO: registered before start).
  w.s.onCleanup(() => {
    if (timersActive) {
      t.mock.timers.reset();
      timersActive = false;
    }
  });
  // The mailroom waits between its tries with setTimeout: this clock moves only by tick().
  t.mock.timers.enable({ apis: ['setTimeout'] });
  timersActive = true;
  const child = await start(w.s, w.home, w.google, { mailroom: undefined });
  // Advance mock timers during teardown until child.stop() settles, before reset().
  w.s.onCleanup(() => finishStopWithClock(child));
  await turns();
  assert.equal(child.mailroom.state, 'standby');
  chat.release();
  t.mock.timers.tick(4900);
  await turns();
  const early = child.mailroom.state;
  t.mock.timers.tick(200);
  await turns();
  const then = child.mailroom.state;
  // What waits on this clock ends only while it moves.
  let stopped = false;
  stopPromise = child.stop();
  stopPromise.then(() => { stopped = true; });
  for (let i = 0; i < 200 && !stopped; i += 1) {
    t.mock.timers.tick(50);
    await turns();
  }
  assert.equal(early, 'standby', 'not before 5 s');
  assert.equal(then, 'active', 'taken at the try after 5 s');
  assert.ok(stopped, 'the child stopped');
  t.mock.timers.reset();
  timersActive = false;
});

test('on standby the child wakes nobody, though a notice is due; once the lease is free it wakes for the notice that the last chat left', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  assert.equal(w.ctx.lease.tryAcquire(), true, 'set-up: another mailroom holds the lease, and wakes nobody itself');
  const [due] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: Date.now() });
  let asked = 0;
  const child = await start(w.s, w.home, w.google, { ready: async () => { asked += 1; return true; } });
  await sleep(300); // an absence: about 15 rounds
  assert.equal(child.mailroom.state, 'standby');
  assert.deepEqual(child.sent, []);
  assert.equal(asked, 0, 'nor does it ask whether the app runs');
  assert.equal(attempts(w.store, due.id), 0);
  w.ctx.lease.release();
  await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake once the lease is free' });
  await sleep(200); // an absence: about ten more rounds
  assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kq', 1)]]);
});

test('a chat that died without giving the lease back: the child takes over and wakes for a notice that came meanwhile', T, async (t) => {
  const w = await copilotSetUp(t, 'issue177-child-', { chats: { [CHAT_1]: 'kq' } });
  const dead = await w.s.worker({ file: w.file, lease: true, holder: 'a chat', takeoverMs: 600_000, renewMs: 50 });
  assert.equal((await dead.request('tryAcquire')).value, true, 'set-up: a process holds the lease');
  const child = await start(w.s, w.home, w.google, { mailroom: { ...FAST, takeoverMs: 2000, renewMs: 100 } });
  const [id] = await w.publish([{ n: 1, toBot: 'kq', wake: true }]);
  await sleep(200); // an absence: several tries for the lease
  assert.equal(leaseHolder(w.store), 'a chat', 'a live holder keeps it');
  assert.deepEqual(child.sent, []);
  dead.kill('SIGKILL');
  await dead.exited;
  assert.equal(leaseHolder(w.store), 'a chat', 'set-up: it did not give the lease back');
  await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake after the takeover' });
  assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kq', 1)]]);
  assert.equal(storedCount(w.store, id), 1);
});
