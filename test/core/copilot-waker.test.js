// Tests for Copilot's waker, core/copilot-waker.js: APP_EXECUTABLE, wakeMessage, wakeRecords,
// clearWake, wakeDue, startWaker, copilotSend. Since 2026-12-28 Copilot keeps
// no hold, only a record of each wake (wakeRecords), whose own notices make it
// owe a retry; the chat's wakes share one retry, due from the earliest that
// still owes one; wakeHold went.
//
// Requirement: docs/design.md "Copilot plugin (2026-12-20)", bullet "Wake road and fallback" (outcomes and
// fallback), and openspec/specs/message-delivery/spec.md "Every notice wakes its chat": the byte that
// says whether the sender expects something (`wake` in the seeds below) makes no difference here. Pattern: plugins/codex/scripts/waker.js, with these
// differences pinned here:
// - the channel for attempts is 'send'; the key of the chat's wake records is
//   copilot-wake-chat:<chat>;
// - copilotSend runs only the exact app executable, with
//   ['session', 'send', chat, message], shell false, 15 s killed with SIGKILL
//   (a child cannot catch it, so a time-out never ends as a success), and
//   refuses a chat id that is empty or starts with '-';
// - lease lost / lease.check() false right before dispatch (after selection
//   commit): stop at once, send nothing, write nothing (claims and the pending
//   record of the committed selection stay, for the next round's sweep to
//   drop with no retry; since 2026-12-28 there is no recovery, decision 15),
//   process no further chats, log one line about the lost lease (no notice
//   body text), resolve;
// - a definite failure releases only this wake's new claims and its record
//   inside lease.commit; if the lease was lost while the send was in flight,
//   whatever the send gave, nothing is written (claims and the pending
//   record stay), no further chat is sent and one line is logged;
// - a lease lost and then taken again by the same Lease object (a new
//   generation, as startMailroom does) counts as lost for the round that
//   began under the old generation. A fake or proxied
//   lease must expose `generation`;
// - the "hint" is the sessionStart hook's claim, which is core
//   claimAnnouncements (there is no per-prompt hint in Copilot).
//
// Notices are stored through receiveBatch in a real store under <repo>/.tmp
// (codexStore from the Codex helpers: the file name is cosmetic); chats take
// their identity with core setChat. send and run are stand-ins: no test runs
// the GitHub Copilot app or any `github` or `copilot` program.
//
// No real time decides a result here (2027-01-01). startWaker's rounds run on
// mocked timers (node:test mock.timers, setTimeout and setInterval), and each
// look follows an explicit event: a tick, a send that ends when the test says
// so, or the round's end, one setImmediate turn later. The intruder Lease
// takes over on its first try: its clock is the stored heartbeat + 1, so it
// does not wait for the real clock to pass the round lease's heartbeat. The
// real SIGTERM-trap children are set out above their test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { claimAnnouncements, attemptCount } from '../../core/notices.js';
import { readAll } from './helpers/read-all.js';
import { issueTicket } from '../../core/chats.js';
import { Lease } from '../../core/lease.js';
import { openStore } from '../../core/store.js';
import { scratch, repoRoot } from './helpers/procs.js';
import { T0, SECOND, MINUTE, HOUR, DAY } from './helpers/messages.js';
import { codexStore, setIdentity, unreadLine } from '../plugins/codex/helpers.js';
import {
  APP, sendRecorder, pausedSend, runRecorder, exitError, spawnError, timeoutError,
  watchLease, snapshot, claimedIds, logRecorder, assertOneLine, assertOneLeaseLine,
} from '../plugins/copilot/waker-helpers.js';

// The module under test, loaded once; a missing module fails each test by name.
const WAKER = pathToFileURL(path.join(repoRoot, 'core', 'copilot-waker.js')).href;
let loaded = null;
let loadError = null;
try {
  loaded = await import(WAKER);
} catch (error) {
  loadError = error;
}
function W() {
  if (loadError) throw loadError;
  return loaded;
}

const realExecFile = promisify(execFile);

// The chat's wake records as kept, through wakeRecords (2026-12-28): each
// record's own notices, the time its send ended, and whether its round is
// still pending; a `launched` mark is shown too, so that one would fail the
// checks, as there is no launch step (decision 15 of the change). Only these
// fields are compared, so that a field
// left out or set to undefined decides nothing.
function kept(store, chat) {
  assert.equal(typeof W().wakeRecords, 'function', 'copilot-waker.js exports wakeRecords');
  return W().wakeRecords(store, chat).map((r) => ({
    ids: [...r.ids].sort(),
    ...(r.at === undefined ? {} : { at: r.at }),
    ...(r.pending ? { pending: true } : {}),
    ...(r.launched ? { launched: true } : {}),
  }));
}
// Only the records that can still cause a retry: those with notices. A record
// with none (an uncertain send) gives no retry, whether or not it is dropped
// at once (2026-12-28).
const retries = (store, chat) => kept(store, chat).filter((r) => r.ids.length > 0);

// Lets the promise callbacks that are already due run, and nothing else: a
// round with a stand-in send and the real store ends in them, with no I/O and
// no timer (setImmediate is not mocked where mock.timers is used here).
const settled = () => new Promise((resolve) => setImmediate(resolve));

// setTimeout and setInterval on a clock that moves only on tick. A case with a
// store holds them before it sets the store up: the store's lease starts its
// renewal timer when it is taken, and node:test puts the real timers back only
// after the after hooks have released that lease, so the timer must be made
// and cleared on the same mocked clock, or a real one stays live (2027-01-01).
const holdTimers = (t) => t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

// The promise steps that are due, over a few setImmediate turns, with no tick:
// it stops as soon as done() is true (2027-01-01).
async function promiseSteps(done) {
  for (let i = 0; i < 3 && !done(); i += 1) await settled();
}

// Another connection to the store file, and a Lease on it that takes the lease
// from a live holder (takeoverMs 0) and keeps it fresh (renewMs 20). Its clock
// is always just after the stored heartbeat, read at call time, so it takes
// over on its first try, whatever the real clock says (2027-01-01, as in
// test/plugins/antigravity/waker-issue98.test.js).
function intruderOn(s, file) {
  const other = openStore(file);
  s.onCleanup(() => other.close());
  const stored = other.db.prepare('SELECT heartbeat FROM lease WHERE one = 1');
  const clock = () => Number(stored.get().heartbeat) + 1;
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20, clock });
  s.onCleanup(() => intruder.release());
  return { other, intruder };
}

const NOW = T0 + 5 * MINUTE; // after the seeded notices arrived, before they expire (T0 + 1 h)
const BIG_HOLD = 600_000;
const FIFTEEN_MINUTES = 15 * 60 * 1000;
const FIVE_MINUTES = 5 * 60 * 1000; // the retry of a wake that nobody read (2026-12-28)
const CHANNEL = 'send';

const fixedLine = (bot, n) =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;

function world(t, prefix = 'issue88-wake-') {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const store = ctx.store;
  const take = (chat, bot, name = 'home') => setIdentity(store, chat, bot, name);
  const wake = (send, opts = {}) => W().wakeDue(store, { lease: ctx.lease, send, now: NOW, log: () => {}, ...opts });
  // What the sessionStart hook does: claim every current notice for the chat.
  const sessionStart = (chat, now = NOW, opts = {}) => claimAnnouncements(store, { chat, now, ...opts });
  const attempts = (messageId, chat, channel = CHANNEL) => attemptCount(store, { messageId, chat, channel });
  const claimed = (chat) => claimedIds(store, chat);
  return { s, home, ctx, store, take, wake, sessionStart, attempts, claimed };
}

const byChat = (a, b) => a.chat.localeCompare(b.chat);
const sorted = (list) => [...list].sort(byChat);
const ids = (...made) => made.map((m) => m.id).sort();

// ============================================================ APP_EXECUTABLE and wakeMessage

test('APP_EXECUTABLE is exactly the GitHub Copilot app\'s own github binary', () => {
  assert.equal(W().APP_EXECUTABLE, APP);
});

test('wakeMessage is the fixed heyfleet line naming the count and the bot, and nothing else', () => {
  for (const [bot, n] of [['kq', 2], ['reviewer-2', 1], ['a', 17]]) {
    assert.equal(W().wakeMessage(bot, n), fixedLine(bot, n));
  }
});

// ============================================================ copilotSend with a stand-in run

test('copilotSend runs the app\'s github once with exactly session send <chat> <message>, shell false and the time limit; exit 0 gives true', async () => {
  const { copilotSend } = W();
  const message = 'heyfleet: 1 unread for kq; "quoted" $HOME `x` *; rm -rf /';
  const r = runRecorder();
  assert.equal(await copilotSend(APP, { run: r.run, timeoutMs: 1234 })('1a2b3c4d-1111-4222-8333-944445555666', message), true);
  assert.equal(r.runs.length, 2, 'one send, then one read of the chat\'s queue');
  assert.deepEqual(r.runs[1].slice(0, 2), [APP, ['session', 'queue', '1a2b3c4d-1111-4222-8333-944445555666', '--json']]);
  const [file, argv, opts] = r.runs[0];
  assert.equal(file, APP);
  assert.deepEqual(argv, ['session', 'send', '1a2b3c4d-1111-4222-8333-944445555666', message]);
  assert.equal(opts.shell, false, 'no shell');
  assert.equal(opts.timeout, 1234);
  assert.equal(opts.killSignal, 'SIGKILL', 'the time limit kills with a signal the child cannot catch');

  const d = runRecorder();
  assert.equal(await copilotSend(APP, { run: d.run })('chat-1', 'm'), true);
  assert.equal(d.runs[0][2].timeout, 15000, 'the default time limit is 15 s');
  assert.equal(d.runs[0][2].shell, false);
  assert.equal(d.runs[0][2].killSignal, 'SIGKILL');
});

// A real child stands in for github: run calls the real promisified execFile
// with process.execPath and a small script, passing copilotSend's options
// through unchanged. The child traps SIGTERM and then exits 0, so a time limit
// that only sends SIGTERM would let it end as a success.
//
// No real time decides this case (2027-01-01; the same way as
// test/plugins/antigravity/waker-issue98.test.js). The child sets its trap,
// then writes a ready file and stays alive on its open stdin, with no timer of
// its own; the one that exits later does so a few event-loop turns after
// SIGTERM. Right after the spawn run holds this process's event loop until
// that file is there, so the kill always comes after the trap is set. The
// time limit is execFile's real one, at 1 ms, and the options are checked
// before the child starts. What copilotSend does before the child is promise
// steps only, so the test lets those run, with no tick, and asserts that the
// child started before it awaits anything of it: a wait on a timer before the
// launch fails that assertion, and nothing awaits the call that waits. A
// real 1 ms timer set right after the spawn fires after execFile's own kill:
// there the test asserts that the kill was SIGKILL.
// setTimeout and setInterval are held on a mocked clock (it does not reach
// execFile's own timer): the answer must not come before the child has
// closed, and must have come one setImmediate turn after, so a delay added
// after the child ended never ends and fails that assertion.

// The real setTimeout, taken at load: the tests of this file mock the global one.
const realSetTimeout = setTimeout;

// Holds this process's event loop until `file` exists, polling synchronously.
// While it holds, no timer of this process can fire. The bound is only a safety
// limit: a child that never gets ready gives the run no result.
function holdLoopUntil(file, what) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 2000; i += 1) {
    if (fs.existsSync(file)) return;
    Atomics.wait(cell, 0, 0, 5);
  }
  throw new Error(`${what}: the child never wrote its ready file ${file}; this run has no result`);
}

// Child code (CommonJS, for node -e). It is static text: the ready file's path
// comes in as the child's first argument. After setting its trap, a child
// stays alive on its stdin pipe and writes the ready file whole (a temp file
// renamed to it), so its existence means it is complete.
const STAY_AND_WRITE_READY = [
  'process.stdin.resume();',
  "const fs = process.getBuiltinModule('node:fs');",
  'const ready = process.argv[1];',
  "fs.writeFileSync(ready + '.tmp', '');",
  "fs.renameSync(ready + '.tmp', ready);",
].join(' ');
const TRAP_EXIT_AT_ONCE = `process.on('SIGTERM', () => process.exit(0)); ${STAY_AND_WRITE_READY}`;
const TRAP_EXIT_TURNS_LATER = `process.on('SIGTERM', () => setImmediate(() => setImmediate(() => process.exit(0)))); ${STAY_AND_WRITE_READY}`;

// A signal as a name: child.kill() gets a number from execFile's time limit;
// no signal at all is SIGTERM.
const signalName = (signal) =>
  typeof signal === 'number' ? Object.keys(os.constants.signals).find((name) => os.constants.signals[name] === signal) : signal ?? 'SIGTERM';

// run for copilotSend: checks the options, then runs `script` in a real Node
// child and holds the loop until it is ready. seen: each call. kills: each
// signal sent to the child, by name. error: an error thrown inside run (the
// test throws it again). marked: the 1 ms timer after the spawn has fired (or
// run threw). closed: the child's 'close' event (or run threw). track(promise):
// the answer to watch, so that `answeredAtClose` says whether it had settled
// when the child closed.
function trapChild(t, dir, script, timeoutMs) {
  const readyFile = path.join(dir, 'child.ready');
  const rec = { seen: [], children: [], kills: [], error: null, answer: null, answeredAtClose: null };
  const deferred = () => {
    let done;
    const promise = new Promise((resolve) => { done = resolve; });
    return { promise, done: () => done() };
  };
  const mark = deferred();
  const close = deferred();
  rec.marked = mark.promise;
  rec.closed = close.promise;
  t.after(() => {
    for (const child of rec.children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  rec.track = (promise) => {
    const answer = { settled: false };
    const settle = () => { answer.settled = true; };
    promise.then(settle, settle);
    rec.answer = answer;
    return promise;
  };
  rec.run = (file, args, options) => {
    rec.seen.push([file, args, options]);
    try {
      assert.equal(options?.timeout, timeoutMs, `the child gets timeout: ${timeoutMs}`);
      assert.equal(options?.killSignal, 'SIGKILL', 'the child gets killSignal: SIGKILL');
      assert.equal(options?.shell, false, 'the child gets shell: false');
      const pending = realExecFile(process.execPath, ['-e', script, readyFile], options);
      pending.catch(() => {}); // copilotSend awaits it; this keeps a failed set-up quiet
      const { child } = pending;
      rec.children.push(child);
      const kill = child.kill.bind(child);
      child.kill = (sig) => {
        rec.kills.push(signalName(sig));
        return kill(sig);
      };
      child.once('close', () => {
        rec.answeredAtClose = rec.answer?.settled ?? null;
        close.done();
      });
      // Set after the spawn, so it fires after execFile's own 1 ms time limit.
      realSetTimeout(mark.done, 1).unref();
      holdLoopUntil(readyFile, 'the surrogate');
      return pending;
    } catch (error) {
      rec.error = error;
      mark.done();
      close.done();
      throw error;
    }
  };
  return rec;
}

test('copilotSend gives \'unknown\' at its time limit even when the child traps SIGTERM and exits 0 (a real surrogate child)', { timeout: 20_000 }, async (t) => {
  const { copilotSend } = W();
  const timeoutMs = 1;
  const cases = [
    ['exits 0 at once on SIGTERM', TRAP_EXIT_AT_ONCE],
    ['exits 0 a few event-loop turns after SIGTERM', TRAP_EXIT_TURNS_LATER],
  ];
  for (const [what, script] of cases) {
    await t.test(what, async (st) => {
      const s = scratch(st, 'issue88-trap-');
      const child = trapChild(st, s.dir, script, timeoutMs);
      holdTimers(st);
      const answer = child.track(copilotSend(APP, { run: child.run, timeoutMs })('chat-1', 'heyfleet: 1 unread for kq'));
      await promiseSteps(() => child.children.length > 0 || child.error !== null);
      if (child.error) throw child.error;
      assert.equal(child.children.length, 1, 'set-up: the child started');
      await child.marked;
      assert.deepEqual(child.kills, ['SIGKILL'], 'the time limit killed the child with SIGKILL, which it cannot trap');
      await child.closed;
      if (child.error) throw child.error;
      assert.equal(child.answeredAtClose, false, 'no answer before the child has ended');
      await settled();
      assert.equal(child.answer.settled, true, 'the answer comes once the child has closed, with no further delay');
      assert.equal(await answer, 'unknown', `${what}: a time-out is never a success`);
      assert.equal(child.seen.length, 1, 'run once');
      assert.equal(child.seen[0][0], APP);
      assert.deepEqual(child.seen[0][1], ['session', 'send', 'chat-1', 'heyfleet: 1 unread for kq']);
      assert.equal(child.children[0].signalCode, 'SIGKILL', 'resolved at the time limit, by its SIGKILL, not when the child chose to exit');
    });
  }
});

test('copilotSend gives false, never throws, on a non-zero exit (exit 1 "not found: session"), a spawn error (ENOENT) or a run that throws at once', async () => {
  const { copilotSend } = W();
  const cases = [
    ['exit 1, not found (an archived chat)', async () => { throw exitError(1, 'not found: session chat-1\n'); }],
    ['exit 1, the app is not running', async () => { throw exitError(1, "GitHub Copilot isn't running. Open the app, then run this command again.\n"); }],
    ['exit 2', async () => { throw exitError(2); }],
    ['spawn error ENOENT', async () => { throw spawnError(); }],
    ['run throws at once', () => { throw new Error('boom'); }],
    ['run rejects with a plain error', async () => { throw new Error('boom'); }],
  ];
  for (const [what, answer] of cases) {
    const r = runRecorder(answer);
    assert.equal(await copilotSend(APP, { run: r.run })('chat-1', 'heyfleet: 1 unread for kq'), false, what);
    assert.equal(r.runs.length, 1, `${what}: it did run`);
  }
});

test('copilotSend gives \'unknown\' when run rejects as an execFile time-out (killed)', async () => {
  const { copilotSend } = W();
  const r = runRecorder(async () => { throw timeoutError(); });
  assert.equal(await copilotSend(APP, { run: r.run, timeoutMs: 50 })('chat-1', 'heyfleet: 1 unread for kq'), 'unknown');
  assert.equal(r.runs.length, 1);
});

test('copilotSend refuses every executable but the exact app path: false, run never called', async () => {
  const { copilotSend } = W();
  const wrong = [
    '/Applications/GitHub Copilot.app/Contents/MacOS/github2', // near: one more character
    '/Applications/GitHub Copilot.app/Contents/MacOS/githu', // near: one less
    '/Applications/GitHub Copilot.app/Contents/MacOS/github ', // trailing space
    '/Applications/GitHub Copilot.app/Contents/MacOS/github/', // trailing slash
    '/Applications/GitHub Copilot.app/Contents/MacOS/GitHub', // case
    '/applications/github copilot.app/contents/macos/github', // case
    '/Applications/GitHub Copilot.app/Contents/Resources/github', // another folder of the app
    '/Applications/GitHub Copilot Beta.app/Contents/MacOS/github', // another app
    '/Users/someone/Applications/GitHub Copilot.app/Contents/MacOS/github', // suffix match
    '/Volumes/x/Applications/GitHub Copilot.app/Contents/MacOS/github', // suffix match
    '//Applications/GitHub Copilot.app/Contents/MacOS/github', // not the same string
    'Applications/GitHub Copilot.app/Contents/MacOS/github', // relative
    './Applications/GitHub Copilot.app/Contents/MacOS/github', // relative
    'github', // bare name
    '~/.local/bin/copilot', // the copilot CLI
    '/Users/someone/.local/bin/copilot', // the copilot CLI
    '/opt/homebrew/bin/github',
    '/Applications/GitHub Copilot.app/Contents/MacOS/../MacOS/github', // /../
    '/Applications/GitHub Copilot.app/Contents/../Contents/MacOS/github', // /../
    '/Applications/GitHub Copilot.app/Contents/MacOS/./github', // /./
    '',
    null,
    undefined,
    42,
    ['/Applications/GitHub Copilot.app/Contents/MacOS/github'],
    { toString: () => APP },
  ];
  for (const executable of wrong) {
    const r = runRecorder();
    let answer;
    await assert.doesNotReject(async () => { answer = await copilotSend(executable, { run: r.run })('chat-1', 'm'); }, String(executable));
    assert.equal(answer, false, `refused: ${JSON.stringify(executable) ?? String(executable)}`);
    assert.deepEqual(r.runs, [], `run not called for ${JSON.stringify(executable) ?? String(executable)}`);
  }
});

test('copilotSend refuses an unsafe chat id (empty, a leading -, not a string): false, run never called; an id with - inside is fine', async () => {
  const { copilotSend } = W();
  for (const chat of ['', '-', '-x', '--help', '-rf', '--', null, undefined, 42]) {
    const r = runRecorder();
    let answer;
    await assert.doesNotReject(async () => { answer = await copilotSend(APP, { run: r.run })(chat, 'm'); }, String(chat));
    assert.equal(answer, false, `refused: ${JSON.stringify(chat) ?? String(chat)}`);
    assert.deepEqual(r.runs, [], `run not called for ${JSON.stringify(chat) ?? String(chat)}`);
  }
  // The contrast.
  for (const chat of ['chat-1', '1a2b3c4d-1111-4222-8333-944445555666', 'x-']) {
    const r = runRecorder();
    assert.equal(await copilotSend(APP, { run: r.run })(chat, 'm'), true, chat);
    assert.deepEqual(r.runs[0][1], ['session', 'send', chat, 'm']);
  }
});

// ============================================================ wakeDue: the send

test('a notice runs github session send for the chat holding the name, no shell, exact args, the fixed line and no notice text', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: 'first secret body' },
    { n: 2, toBot: 'kq', wake: false, body: 'second secret body' },
  ]);
  const r = runRecorder();
  const send = W().copilotSend(APP, { run: r.run });
  assert.deepEqual(await w.wake(send), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(r.runs.length, 2, 'one send, then one read of the chat\'s queue');
  assert.deepEqual(r.runs[1].slice(0, 2), [APP, ['session', 'queue', 'chat-1', '--json']]);
  const [file, argv, opts] = r.runs[0];
  assert.equal(file, APP);
  assert.deepEqual(argv, ['session', 'send', 'chat-1', fixedLine('kq', 2)], 'N counts every unread notice for the chat');
  assert.equal(opts.shell, false);
  assert.equal(opts.timeout, 15000);
  assert.equal(opts.killSignal, 'SIGKILL');
  for (const arg of argv) {
    assert.ok(!arg.includes('first secret body') && !arg.includes('second secret body'), `no notice text: ${arg}`);
  }
});

test('wakeDue gives send(chat, wakeMessage) and counts one attempt per due notice and chat on channel send (not Codex\'s queue); a second round sends nothing', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [a, b] = await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true },
    { n: 2, toBot: 'kq', wake: true },
  ]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.deepEqual(q.calls, [['chat-1', fixedLine('kq', 2)]]);
  assert.equal(w.attempts(a.id, 'chat-1'), 1);
  assert.equal(w.attempts(b.id, 'chat-1'), 1);
  assert.equal(w.attempts(a.id, 'chat-1', 'queue'), 0, 'not on Codex\'s channel');
  // Since 2026-12-28 a wake that nobody read is retried once, 5 minutes after
  // it went out (copilot-waker-again.test.js); until then nothing more.
  assert.deepEqual(await w.wake(q.send, { now: NOW + FIVE_MINUTES - 1 }), [], 'tried once: not again before its retry is due');
  assert.equal(q.calls.length, 1);
  assert.equal(w.attempts(a.id, 'chat-1'), 1);
});

test('two names are each woken once, in their own chats, with their own counts', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  await w.ctx.seed([
    { n: 1, toBot: 'zeta', wake: true },
    { n: 2, toBot: 'alpha', wake: true },
    { n: 3, toBot: 'zeta', wake: true },
  ]);
  const q = sendRecorder(true);
  assert.deepEqual(sorted(await w.wake(q.send)), [
    { bot: 'alpha', chat: 'chat-a', ok: true },
    { bot: 'zeta', chat: 'chat-z', ok: true },
  ]);
  assert.equal(q.calls.length, 2);
  const sent = Object.fromEntries(q.calls);
  assert.equal(sent['chat-a'], fixedLine('alpha', 1));
  assert.equal(sent['chat-z'], fixedLine('zeta', 2));
});

// spec "A notice for information wakes too" and "A notice from before the
// update": both are rows with 0 in the column.
test('a notice for information, or one an older version stored as quiet, wakes as any other: one send, one attempt, claimed and kept for its retry, nothing more before it', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [info] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: false, body: 'merged, all done' }]);
  assert.equal(w.store.db.prepare('SELECT wake FROM messages').get().wake, 0, 'set-up: 0 in the column');
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.deepEqual(q.calls, [['chat-1', fixedLine('kq', 1)]], 'the same fixed line, no notice text');
  assert.equal(w.attempts(info.id, 'chat-1'), 1);
  assert.deepEqual(w.claimed('chat-1'), [info.id]);
  assert.deepEqual(kept(w.store, 'chat-1'), [{ ids: [info.id], at: NOW }], 'its record (2026-12-28)');
  assert.equal(w.sessionStart('chat-1', NOW + 500).hint, null, 'told once: no hint after the wake');
  assert.deepEqual(await w.wake(q.send, { now: NOW + FIVE_MINUTES - 1 }), [], 'one attempt before its retry is due');
  assert.equal(q.calls.length, 1);
});

test('a notice for information and one that expects something come with one wake that counts both, one attempt each', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const made = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: false }, { n: 2, toBot: 'kq', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.deepEqual(q.calls, [['chat-1', fixedLine('kq', 2)]]);
  for (const { id } of made) assert.equal(w.attempts(id, 'chat-1'), 1);
});

// Since the maintainer's rule of 2026-12-28 ("the join goes") a notice for information that
// comes while a wake is outstanding is sent at once, with the count of both.
// Since the same day the two wakes share one retry, due 5 minutes after the
// first send, the earliest, and it counts for the second wake too. Until then
// the shared retry came 5 minutes after the later send, for a while each wake
// had its own, and before that the notice waited for the first wake's retry.
test('a notice for information that comes while a wake is outstanding is sent at once, counted with the first, and the two share one retry, due from the first send', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  const [info] = await w.ctx.seed([{ n: 2, toBot: 'kq', wake: false }], { now: NOW + 1000 });
  assert.deepEqual(await w.wake(q.send, { now: NOW + 2000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'sent at once');
  assert.deepEqual(q.calls[1], ['chat-1', fixedLine('kq', 2)]);
  assert.equal(w.attempts(info.id, 'chat-1'), 1, 'its first try');
  assert.deepEqual(await w.wake(q.send, { now: NOW + FIVE_MINUTES - 1 }), [], 'not before 5 minutes after the first send');
  assert.deepEqual(await w.wake(q.send, { now: NOW + FIVE_MINUTES }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'the shared retry, 5 minutes after the first send');
  assert.deepEqual(q.calls[2], ['chat-1', fixedLine('kq', 2)]);
  assert.deepEqual(await w.wake(q.send, { now: NOW + 2000 + FIVE_MINUTES }), [], 'none 5 minutes after the later send: the retry counted for it');
  assert.deepEqual(await w.wake(q.send, { now: NOW + HOUR - MINUTE }), [], 'nothing more');
  assert.equal(q.calls.length, 3);
});

test('notices routed to no chat are never sent; a chat that takes the name later is woken for them', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq'); // no main/home: kx has no chat at all
  await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const q = sendRecorder(true);
  for (let i = 0; i < 3; i++) assert.deepEqual(await w.wake(q.send, { now: NOW + i * 1000 }), []);
  assert.deepEqual(q.calls, []);
  await w.take('chat-kx', 'kx');
  assert.deepEqual(await w.wake(q.send, { now: NOW + 5000 }), [{ bot: 'kx', chat: 'chat-kx', ok: true }]);
  assert.deepEqual(q.calls, [['chat-kx', fixedLine('kx', 1)]]);
});

test('a chat with no identity (a ticket but no whoami) and a chat whose pair moved away are never sent', async (t) => {
  const w = world(t);
  issueTicket(w.store, { chat: 'chat-anon', now: NOW }); // called a tool, never took a name
  await w.take('chat-old', 'kq');
  await w.take('chat-new', 'kq'); // moves kq/home away from chat-old
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), [{ bot: 'kq', chat: 'chat-new', ok: true }]);
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-new']);
  // The later round gives the retry (since 2026-12-28), to chat-new only.
  assert.deepEqual(await w.wake(q.send, { now: NOW + FIFTEEN_MINUTES + 1 }), [{ bot: 'kq', chat: 'chat-new', ok: true }]);
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-new', 'chat-new']);
});

// ============================================================ the per-chat hold

// Since 2026-12-28 wakeRecords replaces wakeHold: Copilot keeps no hold, only
// a record of each wake that went out, with its own notices and the time its
// send ended.
test('wakeRecords gives a chat\'s wake records, each with its notices and the time its send ended (from now, else from clock), [] for a chat with none', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.take('chat-2', 'ops');
  assert.deepEqual(kept(w.store, 'chat-1'), [], 'none before a wake');
  const [one] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  assert.deepEqual(await w.wake(sendRecorder(true).send), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.deepEqual(kept(w.store, 'chat-1'), [{ ids: [one.id], at: NOW }]);
  assert.deepEqual(kept(w.store, 'chat-2'), [], 'the other chat has none');

  const [two] = await w.ctx.seed([{ n: 2, toBot: 'ops', wake: true }], { now: NOW });
  assert.deepEqual(
    await w.wake(sendRecorder(true).send, { now: undefined, clock: () => NOW + 7 }),
    [{ bot: 'ops', chat: 'chat-2', ok: true }],
  );
  assert.deepEqual(kept(w.store, 'chat-2'), [{ ids: [two.id], at: NOW + 7 }], 'at is the injected clock\'s time');
});

// A row as 0.7.0 wrote it, { chat, at }, is no wake to retry (2026-12-28): it
// reads as nothing, keeps no new notice back and gives no retry.
test('a hold row as 0.7.0 wrote it reads as no record: a new notice is sent at once, and the old row gives no retry', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  w.store.setState('copilot-wake-chat:chat-1', JSON.stringify({ chat: 'chat-1', at: NOW - MINUTE }));
  assert.deepEqual(kept(w.store, 'chat-1'), [], 'read as nothing');
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send, { now: NOW + FIVE_MINUTES }), [], 'no retry for the old row');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: NOW + FIVE_MINUTES });
  assert.deepEqual(await w.wake(q.send, { now: NOW + FIVE_MINUTES + 1000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'a new notice at once');
  assert.deepEqual(kept(w.store, 'chat-1'), [{ ids: [made.id], at: NOW + FIVE_MINUTES + 1000 }], 'only the new wake\'s record');
  assert.equal(q.calls.length, 1);
});

// Since the maintainer's rule of 2026-12-28 ("no reminder waits") the row keeps no new notice
// back; what removing it ends is the outstanding wakes and their retries.
// Until then the test showed a new notice held, then sent once the row went.
// Since the same day the row holds a list of wake records, { chat, wakes },
// and no copilot-wake-again row is written.
test('the wake records are stored under state key copilot-wake-chat:<chat> as { chat, wakes } (not Codex\'s key, no retry row); removing that row ends them', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send, { holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  const row = JSON.parse(w.store.getState('copilot-wake-chat:chat-1'));
  assert.equal(row.chat, 'chat-1', 'the row names its chat');
  assert.equal(Array.isArray(row.wakes) && row.wakes.length, 1, 'one wake record in it');
  assert.equal(w.store.getState('codex-wake-chat:chat-1'), null, 'not Codex\'s key');
  assert.equal(w.store.getState('copilot-wake-again:chat-1'), null, 'no retry row');

  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 500 });
  assert.deepEqual(await w.wake(q.send, { now: NOW + 1000, holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'not held');
  assert.equal(kept(w.store, 'chat-1').length, 2, 'set-up: two records');
  w.store.db.prepare('DELETE FROM state WHERE key = ?').run('copilot-wake-chat:chat-1');
  assert.deepEqual(kept(w.store, 'chat-1'), []);
  assert.deepEqual(await w.wake(q.send, { now: NOW + 1000 + FIVE_MINUTES, holdMs: BIG_HOLD }), [], 'no row: no wake outstanding, no retry');
  assert.equal(q.calls.length, 2);
});

// A retry row that a test build wrote is deleted by the next round
// (2026-12-28), and gives no retry.
test('a copilot-wake-again row left by a test build is deleted by the next round, and gives no retry', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'set-up: the first wake');
  w.store.setState('copilot-wake-again:chat-1', JSON.stringify({ token: 'old', ids: [made.id], at: NOW - FIVE_MINUTES }));
  assert.deepEqual(await w.wake(q.send, { now: NOW + 1000 }), [], 'nothing due');
  assert.equal(w.store.getState('copilot-wake-again:chat-1'), null, 'the old row is gone');
  assert.equal(q.calls.length, 1);
});

// Since the maintainer's rule of 2026-12-28 ("no reminder waits") the row keeps no new notice
// back, so what clearWake ends shows in the retry: none comes after it. Until
// then the test showed a new notice held, then sent at once after clearWake.
// Since the same day clearWake takes no value: it deletes the chat's row, with
// every record in it.
test('clearWake ends one chat\'s wake records and their retries', async (t) => {
  const { clearWake } = W();
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send, { holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(kept(w.store, 'chat-1').length, 1, 'set-up: its record');

  clearWake(w.store, 'chat-1');
  assert.deepEqual(kept(w.store, 'chat-1'), [], 'cleared');
  assert.equal(w.store.getState('copilot-wake-chat:chat-1'), null, 'the row is gone');
  assert.deepEqual(await w.wake(q.send, { now: NOW + FIVE_MINUTES, holdMs: BIG_HOLD }), [], 'cleared: no retry');

  const later = NOW + FIVE_MINUTES + 1000;
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: later - 500 });
  assert.deepEqual(await w.wake(q.send, { now: later, holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'a new notice wakes at once');
  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: later + 500 });
  assert.deepEqual(await w.wake(q.send, { now: later + 1000, holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'and the next one');
  assert.equal(kept(w.store, 'chat-1').length, 2, 'set-up: two records');
  clearWake(w.store, 'chat-1');
  assert.deepEqual(kept(w.store, 'chat-1'), [], 'both records cleared');
  assert.deepEqual(await w.wake(q.send, { now: later + 1000 + FIVE_MINUTES, holdMs: BIG_HOLD }), [], 'no retry for either');
  assert.equal(q.calls.length, 3);
});

test('two chats of one name (kq/home and kq/review) keep their records independently; clearWake of one leaves the other', async (t) => {
  const { clearWake } = W();
  const w = world(t);
  await w.take('chat-home', 'kq');
  await w.take('chat-rev', 'kq', 'review');
  await w.ctx.seed([{ n: 1, toBot: 'kq', toChat: 'review', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send, { holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-rev', ok: true }]);
  assert.deepEqual(kept(w.store, 'chat-home'), []);

  // kq/review's record does not hold back kq/home.
  const [home2] = await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 500 });
  assert.deepEqual(await w.wake(q.send, { now: NOW + 1000, holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-home', ok: true }]);
  assert.deepEqual(q.calls, [['chat-rev', fixedLine('kq', 1)], ['chat-home', fixedLine('kq', 1)]]);

  // Both have a record now; clearing kq/review ends only kq/review's. Since the
  // maintainer's rule of 2026-12-28 ("no reminder waits") neither keeps a
  // new notice back: both chats get a send for theirs. Until then kq/home's
  // hold kept notice 4 back.
  assert.equal(kept(w.store, 'chat-rev').length, 1, 'set-up: kq/review has its record');
  clearWake(w.store, 'chat-rev');
  assert.deepEqual(kept(w.store, 'chat-rev'), [], 'kq/review\'s record ended');
  assert.deepEqual(kept(w.store, 'chat-home'), [{ ids: [home2.id], at: NOW + 1000 }], 'kq/home keeps its record');
  await w.ctx.seed([
    { n: 3, toBot: 'kq', toChat: 'review', wake: true },
    { n: 4, toBot: 'kq', wake: true },
  ], { now: NOW + 1500 });
  assert.deepEqual(sorted(await w.wake(q.send, { now: NOW + 2000, holdMs: BIG_HOLD })), [
    { bot: 'kq', chat: 'chat-home', ok: true },
    { bot: 'kq', chat: 'chat-rev', ok: true },
  ]);
  assert.deepEqual(q.calls.map(([chat]) => chat).slice(0, 2), ['chat-rev', 'chat-home']);
  assert.deepEqual(q.calls.map(([chat]) => chat).slice(2).sort(), ['chat-home', 'chat-rev']);
});

// Since 2026-12-28 the retry of a first wake that went out comes 5 minutes
// after its send (copilot-waker-again.test.js). Until the maintainer's rule of
// 2026-12-28 ("no reminder waits") a hold of 15 minutes, or of holdMs,
// followed that retry; now a notice not yet announced in the chat is sent in
// the next round. Since the same day ("the join goes") notice 2 is sent at
// once too, and since the same day the two wakes share one retry, due 5
// minutes after the first send, which counts for notice 2's wake too; until
// then the shared retry came after the later send, for a while each wake had
// its own, and before that notice 2 waited for it.
test('after the retry, a new notice is sent in the next round: no 15 minutes', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 1000 });
  assert.deepEqual(await w.wake(q.send, { now: NOW + 2000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'notice 2: sent at once');
  assert.deepEqual(q.calls[1], ['chat-1', fixedLine('kq', 2)]);
  const retry = NOW + FIVE_MINUTES;
  await w.wake(q.send, { now: retry });
  assert.deepEqual(q.calls[2], ['chat-1', fixedLine('kq', 2)], 'set-up: the shared retry');
  assert.equal(q.calls.length, 3, 'set-up: one retry for both');
  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: retry + 1000 });
  assert.deepEqual(await w.wake(q.send, { now: retry + 1000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'sent in the next round');
  assert.deepEqual(q.calls[3], ['chat-1', fixedLine('kq', 3)]);
  assert.deepEqual(await w.wake(q.send, { now: retry + 1000 + FIVE_MINUTES - 1 }), [], 'nothing more before notice 3\'s retry');
  assert.equal(q.calls.length, 4);
});

test('with holdMs given, a new notice after the retry is sent in the next round too', async (t) => {
  const w = world(t);
  const holdMs = 60_000;
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send, { holdMs }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  const retry = NOW + FIVE_MINUTES;
  await w.wake(q.send, { now: retry, holdMs });
  assert.equal(q.calls.length, 2, 'set-up: the retry');
  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: retry + 1000 });
  assert.deepEqual(await w.wake(q.send, { now: retry + 1000, holdMs }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.equal(q.calls.length, 3);
});

// ------------------------------------------------------------ a clock that was set back

// A clock set back after the retry, with and without `ready` (which is asked
// only when a wake would be tried now). The set-up makes the first wake 5
// minutes before HELD_AT and its retry at HELD_AT. Until the maintainer's rule
// of 2026-12-28 ("no reminder waits") these tests checked a hold of 15
// minutes from the retry, by the distance either way; now no such hold is
// left, and what stays to check is that a new notice is sent at once at any
// time, that the stored record has its new time, and that the 5 minutes of a
// new first wake's retry count by the distance too. Since the same day
// Copilot keeps no hold, only wake records, and the chat's wakes share one
// retry, due from the earliest that still owes one.
const HELD_AT = NOW + 20 * MINUTE;
const KQ_WOKEN = [{ bot: 'kq', chat: 'chat-1', ok: true }];

async function heldWorld(t, withReady, opts = {}) {
  const w = world(t);
  const q = sendRecorder(true);
  const r = { asked: 0 };
  const ready = withReady ? { ready: async () => { r.asked += 1; return true; } } : {};
  const round = (now, more = {}) => w.wake(q.send, { now, ...ready, ...opts, ...more });
  let n = 0;
  // A notice made at `now` and current for an hour from then.
  const noticeAt = (now, toBot = 'kq') => {
    n += 1;
    return w.ctx.seed([{ n, toBot, wake: true, created: now, expires: now + HOUR }], { now });
  };
  // The retry's own round leaves a record with no notices of its own, which
  // gives no retry and goes at the next sweep (2026-12-28); only records with
  // notices count here.
  const records = (chat = 'chat-1') => retries(w.store, chat);
  await w.take('chat-1', 'kq');
  await noticeAt(HELD_AT - FIVE_MINUTES);
  assert.deepEqual(await round(HELD_AT - FIVE_MINUTES), KQ_WOKEN, 'set-up: woken');
  await round(HELD_AT);
  assert.equal(q.calls.length, 2, 'set-up: the retry');
  assert.deepEqual(records(), [], 'set-up: the retry used the record');
  q.calls.length = 0;
  r.asked = 0;
  return { ...w, q, r, round, noticeAt, records };
}
const READY = [['without ready', false], ['with ready', true]];

test('after a clock was set back by less than 15 minutes, by 15 minutes or by a day, a new notice is sent at once, and its record has the new time', async (t) => {
  for (const [what, withReady] of READY) {
    for (const back of [1, MINUTE, FIFTEEN_MINUTES - 1, FIFTEEN_MINUTES]) {
      await t.test(`${what}: ${back} ms back`, async (st) => {
        const w = await heldWorld(st, withReady);
        const [made] = await w.noticeAt(HELD_AT - back);
        assert.deepEqual(await w.round(HELD_AT - back), KQ_WOKEN, `sent ${back} ms before the retry`);
        assert.equal(w.q.calls.length, 1);
        if (withReady) assert.equal(w.r.asked, 1, 'ready is asked once');
        assert.deepEqual(w.records(), [{ ids: [made.id], at: HELD_AT - back }], 'the new record has the new time');
      });
    }

    await t.test(`${what}: one day, and the new first wake's retry counts from the new time`, async (st) => {
      const w = await heldWorld(st, withReady);
      const back = HELD_AT - DAY;
      const [made] = await w.noticeAt(back);
      assert.deepEqual(await w.round(back), KQ_WOKEN);
      assert.deepEqual(w.records(), [{ ids: [made.id], at: back }]);
      // The next notice is sent at once (since the join went, 2026-12-28),
      // and since the same day the two wakes share one retry, due 5 minutes
      // after the first send, at the new time; until then the shared retry
      // came after the later send, and for a while each wake had its own.
      await w.noticeAt(back + SECOND);
      assert.deepEqual(await w.round(back + SECOND), KQ_WOKEN, 'the next notice: sent at once');
      assert.deepEqual(await w.round(back + FIVE_MINUTES - 1), [], 'no retry before 5 minutes after the first send');
      assert.deepEqual(await w.round(back + FIVE_MINUTES), KQ_WOKEN, 'the shared retry');
      assert.deepEqual(await w.round(back + SECOND + FIVE_MINUTES), [], 'none 5 minutes after the later send: the retry counted for it');
      await w.noticeAt(back + SECOND + FIVE_MINUTES + SECOND);
      assert.deepEqual(await w.round(back + SECOND + FIVE_MINUTES + SECOND), KQ_WOKEN, 'after the retry, sent at once');
      assert.equal(w.q.calls.length, 4);
    });
  }
});

test('with a clock that goes on, a new notice right after the retry is sent at once, with and without ready', async (t) => {
  for (const [what, withReady] of READY) {
    for (const later of [0, 1, FIFTEEN_MINUTES - 1]) {
      await t.test(`${what}: ${later} ms after`, async (st) => {
        const w = await heldWorld(st, withReady);
        await w.noticeAt(HELD_AT + later);
        assert.deepEqual(await w.round(HELD_AT + later), KQ_WOKEN, `sent ${later} ms after the retry`);
      });
    }
  }
});

test('with holdMs given, a new notice after the retry is sent at once by either distance', async (t) => {
  for (const [what, withReady] of READY) {
    await t.test(what, async (st) => {
      const holdMs = MINUTE;
      const w = await heldWorld(st, withReady, { holdMs });
      await w.noticeAt(HELD_AT - holdMs + 1);
      assert.deepEqual(await w.round(HELD_AT - holdMs + 1), KQ_WOKEN);
    });
  }
});

// clearWake, which an inbox call makes, ends the retries of two first wakes
// that went out after the clock was set back (each its own since 2026-12-28;
// until then they shared one). Until the maintainer's rule of 2026-12-28 ("the
// join goes") the second notice waited for the retry and clearWake sent it at
// once.
test('clearWake, which an inbox call makes, ends both retries after the clock was set back', async (t) => {
  for (const [what, withReady] of READY) {
    await t.test(what, async (st) => {
      const w = await heldWorld(st, withReady);
      const back = HELD_AT - 5 * MINUTE;
      await w.noticeAt(back);
      assert.deepEqual(await w.round(back), KQ_WOKEN, 'a first wake at the new time: no hold keeps it back');
      await w.noticeAt(back + SECOND);
      assert.deepEqual(await w.round(back + SECOND), KQ_WOKEN, 'the next notice: sent at once');
      W().clearWake(w.store, 'chat-1');
      assert.deepEqual(await w.round(back + FIVE_MINUTES), [], 'no retry of the first after clearWake');
      assert.deepEqual(await w.round(back + SECOND + FIVE_MINUTES), [], 'nor of the second');
      assert.equal(w.q.calls.length, 2);
    });
  }
});

// Since the maintainer's rule of 2026-12-28 ("no reminder waits", and "the join goes") nothing
// keeps chat-2 back here: neither its record nor its first wake, 3 minutes
// before. Until then chat-2 waited, first for its hold, then for its retry.
test('the clock set back past the hold of one chat only: another chat, whose first wake is nearer, is sent its new notice at once too', async (t) => {
  for (const [what, withReady] of READY) {
    await t.test(what, async (st) => {
      const w = await heldWorld(st, withReady);
      // The record of chat-2, made after the clock went back a first time; less
      // than 5 minutes from `back`, so its retry is not due there either.
      const nearer = HELD_AT - 12 * MINUTE;
      await w.take('chat-2', 'ops');
      await w.noticeAt(nearer, 'ops');
      assert.deepEqual(await w.round(nearer), [{ bot: 'ops', chat: 'chat-2', ok: true }], 'set-up: chat-2 has a first wake too');
      const back = HELD_AT - FIFTEEN_MINUTES;
      await w.noticeAt(back);
      await w.noticeAt(back, 'ops');
      assert.deepEqual(sorted(await w.round(back)), [...KQ_WOKEN, { bot: 'ops', chat: 'chat-2', ok: true }], 'both chats, at once');
    });
  }
});

// ============================================================ the two announcement orders

test('waker before sessionStart: a later sessionStart claim does not hint the notices the wake reserved; a newer notice is hinted', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [a, b] = await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true },
    { n: 2, toBot: 'kq', wake: false },
  ]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.deepEqual(w.claimed('chat-1'), ids(a, b), 'every unread notice for the chat is reserved');

  const first = w.sessionStart('chat-1', NOW + 1000);
  assert.equal(first.claimed, 0, 'nothing to claim: the wake reserved both');
  assert.equal(first.hint, null);

  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: false }], { now: NOW + 1500 });
  const next = w.sessionStart('chat-1', NOW + 2000);
  assert.equal(next.claimed, 1);
  assert.equal(next.hint, unreadLine(3, 'kq'));
});

test('a sessionStart while the send is outstanding finds nothing to claim; a notice that arrives during the send is not taken by that wake', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = pausedSend();
  const round = w.wake(q.send);
  await q.started;
  assert.deepEqual(q.calls, [['chat-1', fixedLine('kq', 1)]]);
  assert.equal(w.sessionStart('chat-1', NOW + 100).claimed, 0, 'reserved before the send');
  const [late] = await w.ctx.seed([{ n: 2, toBot: 'kq', wake: false }], { now: NOW + 150 });
  q.release(true);
  assert.deepEqual(await round, [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.ok(!w.claimed('chat-1').includes(late.id), 'the later notice is not claimed by the wake');
  const next = w.sessionStart('chat-1', NOW + 200);
  assert.equal(next.claimed, 1);
  assert.equal(next.hint, unreadLine(2, 'kq'));
});

test('sessionStart before the waker: its claimed notice is not sent and no record is kept', async (t) => {
  for (const wake of [true, false]) {
    await t.test(wake ? 'something expected' : 'for information', async (st) => {
      const w = world(st);
      await w.take('chat-1', 'kq');
      const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake }]);
      assert.equal(w.sessionStart('chat-1', NOW).claimed, 1, 'set-up: sessionStart hinted the notice');
      assert.equal(w.attempts(made.id, 'chat-1'), 0, 'set-up: no send attempt yet');
      const q = sendRecorder(true);
      for (let i = 1; i <= 2; i++) assert.deepEqual(await w.wake(q.send, { now: NOW + i * 1000 }), [], 'no send dispatched');
      assert.deepEqual(q.calls, [], 'nothing sent');
      assert.deepEqual(kept(w.store, 'chat-1'), [], 'no record (2026-12-28: no hold any more)');
      assert.deepEqual(w.claimed('chat-1'), [made.id]);
    });
  }
});

// The older notice's wake is in flight when the newer one arrives and is
// hinted; then that wake fails and gives its claim back. The newer notice has
// no attempt yet, but its chat was told, so it starts no wake. The round must
// not keep the older notice's claim either: nobody told the chat of that one.
test('the only untried notice was hinted already, and an older one whose wake failed is unclaimed: no wake, no record, and the older one keeps its hint', async (t) => {
  for (const [what, older, newer] of [
    ['both expect something', true, true],
    ['the older one is for information', false, true],
    ['the newer one is for information', true, false],
  ]) {
    await t.test(what, async (st) => {
      const w = world(st);
      await w.take('chat-1', 'kq');
      const [first] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: older }]);
      const failing = pausedSend();
      const round = w.wake(failing.send);
      await Promise.race([failing.started, round.then(() => assert.fail('set-up: no wake was sent for the older notice'))]);
      const [second] = await w.ctx.seed([{ n: 2, toBot: 'kq', wake: newer }], { now: NOW + 100 });
      assert.equal(w.sessionStart('chat-1', NOW + 200).claimed, 1, 'set-up: the newer notice was hinted during the send');
      failing.release(false);
      assert.deepEqual(await round, [{ bot: 'kq', chat: 'chat-1', ok: false }]);
      assert.deepEqual(w.claimed('chat-1'), [second.id], 'set-up: the failure gave the older notice\'s claim back');

      const q = sendRecorder(true);
      for (let i = 1; i <= 2; i++) assert.deepEqual(await w.wake(q.send, { now: NOW + i * 1000 }), []);
      assert.deepEqual(q.calls, [], 'nothing sent');
      assert.deepEqual(kept(w.store, 'chat-1'), [], 'no record (2026-12-28: no hold any more)');
      assert.deepEqual(w.claimed('chat-1'), [second.id], 'the older notice is still unclaimed');
      assert.equal(w.attempts(first.id, 'chat-1'), 1, 'and not tried again');

      const next = w.sessionStart('chat-1', NOW + 3000);
      assert.equal(next.claimed, 1);
      assert.equal(next.hint, unreadLine(2, 'kq'));
    });
  }
});

test('sessionStart claimed one notice; a newer one, also one for information, still wakes the chat', async (t) => {
  for (const wake of [true, false]) {
    await t.test(wake ? 'something expected' : 'for information', async (st) => {
      const w = world(st);
      await w.take('chat-1', 'kq');
      await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
      assert.equal(w.sessionStart('chat-1', NOW).claimed, 1);
      const q = sendRecorder(true);
      assert.deepEqual(await w.wake(q.send, { now: NOW + 500 }), []);
      await w.ctx.seed([{ n: 2, toBot: 'kq', wake }], { now: NOW + 600 });
      assert.deepEqual(await w.wake(q.send, { now: NOW + 1000 }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
      assert.deepEqual(q.calls, [['chat-1', fixedLine('kq', 2)]]);
    });
  }
});

// ============================================================ outcomes

test('exit 0 keeps the claims and the wake\'s record', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [a] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const logged = logRecorder();
  const r = runRecorder();
  assert.deepEqual(await w.wake(W().copilotSend(APP, { run: r.run }), { holdMs: BIG_HOLD, log: logged.log }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
  assert.deepEqual(w.claimed('chat-1'), [a.id]);
  assert.deepEqual(kept(w.store, 'chat-1'), [{ ids: [a.id], at: NOW }], 'its record (2026-12-28)');
  assert.equal(w.attempts(a.id, 'chat-1'), 1);
});

test('a definite failure logs one line and releases only this wake\'s new claims and its record; a claim that existed before stays; the attempt stays at 1, not retried', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [hinted] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: false, body: 'the hinted body' }]);
  assert.equal(w.sessionStart('chat-1', NOW).claimed, 1, 'set-up: the first notice was hinted before');
  const [fresh] = await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true, body: 'the fresh body' }], { now: NOW });

  const logged = logRecorder();
  const q = sendRecorder(false);
  assert.deepEqual(await w.wake(q.send, { now: NOW + 1000, holdMs: BIG_HOLD, log: logged.log }), [{ bot: 'kq', chat: 'chat-1', ok: false }]);
  assert.deepEqual(q.calls, [['chat-1', fixedLine('kq', 2)]]);
  assertOneLine(logged.lines, ['the hinted body', 'the fresh body']);
  assert.deepEqual(w.claimed('chat-1'), [hinted.id], 'the new claim released, the old one kept');
  assert.deepEqual(kept(w.store, 'chat-1'), [], 'the record dropped (2026-12-28)');
  assert.equal(w.attempts(fresh.id, 'chat-1'), 1, 'the attempt row stays at 1');

  // Not retried, even with a send that works and the hold long over.
  const working = sendRecorder(true);
  assert.deepEqual(await w.wake(working.send, { now: NOW + 2000, holdMs: BIG_HOLD }), []);
  assert.deepEqual(await w.wake(working.send, { now: NOW + BIG_HOLD + 5000, holdMs: BIG_HOLD }), []);
  assert.deepEqual(working.calls, []);
  assert.equal(w.attempts(fresh.id, 'chat-1'), 1);

  // The released notice is hinted at the next claim.
  const next = w.sessionStart('chat-1', NOW + 3000);
  assert.equal(next.claimed, 1);
  assert.equal(next.hint, unreadLine(2, 'kq'));

  // The record was dropped: a new notice wakes at once.
  await w.ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: NOW + 3500 });
  assert.deepEqual(await w.wake(working.send, { now: NOW + 4000, holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
});

test('a send that throws (at once or by rejecting) counts as a definite failure: claim released and record dropped, one log line', async (t) => {
  const throwers = [
    ['throws at once', () => { throw new Error('spawn failed'); }],
    ['rejects', async () => { throw new Error('spawn failed'); }],
  ];
  for (const [what, send] of throwers) {
    await t.test(what, async (st) => {
      const w = world(st);
      await w.take('chat-1', 'kq');
      await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
      const logged = logRecorder();
      assert.deepEqual(await w.wake(send, { holdMs: BIG_HOLD, log: logged.log }), [{ bot: 'kq', chat: 'chat-1', ok: false }]);
      assertOneLine(logged.lines);
      assert.deepEqual(w.claimed('chat-1'), []);
      assert.deepEqual(kept(w.store, 'chat-1'), []);
    });
  }
});

test('a definite failure for one chat releases that chat\'s claims and record only', async (t) => {
  const w = world(t);
  await w.take('chat-home', 'kq');
  await w.take('chat-rev', 'kq', 'review');
  const [, rev] = await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: 'the secret body' },
    { n: 2, toBot: 'kq', toChat: 'review', wake: true },
  ]);
  const logged = logRecorder();
  const q = sendRecorder((chat) => chat !== 'chat-home');
  assert.deepEqual(sorted(await w.wake(q.send, { holdMs: BIG_HOLD, log: logged.log })), [
    { bot: 'kq', chat: 'chat-home', ok: false },
    { bot: 'kq', chat: 'chat-rev', ok: true },
  ]);
  assertOneLine(logged.lines, ['the secret body']);
  assert.deepEqual(w.claimed('chat-home'), []);
  assert.deepEqual(w.claimed('chat-rev'), [rev.id]);
  assert.deepEqual(kept(w.store, 'chat-home'), []);
  assert.deepEqual(kept(w.store, 'chat-rev'), [{ ids: [rev.id], at: NOW }]);
});

test('github session send exit 1 "not found: session" (an archived chat): definite failure, claim released and record dropped, never run again for it', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [a] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const r = runRecorder(async () => { throw exitError(1, 'not found: session chat-1\n'); });
  const send = W().copilotSend(APP, { run: r.run });
  const logged = logRecorder();
  assert.deepEqual(await w.wake(send, { holdMs: BIG_HOLD, log: logged.log }), [{ bot: 'kq', chat: 'chat-1', ok: false }]);
  assert.equal(r.runs.length, 1);
  assertOneLine(logged.lines);
  assert.deepEqual(w.claimed('chat-1'), []);
  assert.deepEqual(kept(w.store, 'chat-1'), []);
  for (let i = 1; i <= 3; i++) assert.deepEqual(await w.wake(send, { now: NOW + i * BIG_HOLD, holdMs: BIG_HOLD }), []);
  assert.equal(r.runs.length, 1, 'no spin against the archived chat');
  assert.equal(w.attempts(a.id, 'chat-1'), 1);
});

test('a wrong executable through copilotSend: run never called, a definite failure that releases the claim and drops the record', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const r = runRecorder();
  const send = W().copilotSend('/Users/someone/.local/bin/copilot', { run: r.run });
  const logged = logRecorder();
  assert.deepEqual(await w.wake(send, { holdMs: BIG_HOLD, log: logged.log }), [{ bot: 'kq', chat: 'chat-1', ok: false }]);
  assert.deepEqual(r.runs, []);
  assertOneLine(logged.lines);
  assert.deepEqual(w.claimed('chat-1'), []);
  assert.deepEqual(kept(w.store, 'chat-1'), []);
});

test('a chat id with a leading - that holds a name: copilotSend refuses it, run never called, a definite failure', async (t) => {
  const w = world(t);
  await w.take('-rf', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const r = runRecorder();
  const logged = logRecorder();
  assert.deepEqual(await w.wake(W().copilotSend(APP, { run: r.run }), { log: logged.log }), [{ bot: 'kq', chat: '-rf', ok: false }]);
  assert.deepEqual(r.runs, []);
  assertOneLine(logged.lines);
  assert.deepEqual(w.claimed('-rf'), []);
});

// Since the maintainer's rule of 2026-12-28 ("no reminder waits") an
// uncertain send holds nothing back: a new notice is sent in the next round.
// Until then it was held. Since the same day Copilot keeps no hold, and an
// uncertain send keeps no record that could give a retry.
test('a time-out (\'unknown\') keeps the claims, keeps nothing that gives a retry and logs one line; the notice stays unread for inbox, and a new notice is sent in the next round', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [a] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'the body of notice 1' }]);
  const logged = logRecorder();
  assert.deepEqual(
    await w.wake(async () => 'unknown', { holdMs: BIG_HOLD, log: logged.log }),
    [{ bot: 'kq', chat: 'chat-1', ok: false, unknown: true }],
  );
  assertOneLine(logged.lines, ['the body of notice 1']);
  assert.deepEqual(w.claimed('chat-1'), [a.id], 'the claim is kept');
  assert.deepEqual(retries(w.store, 'chat-1'), [], 'no record with a cause');
  assert.equal(w.sessionStart('chat-1', NOW + 1000).claimed, 0, 'no second hint');

  await w.ctx.seed([{ n: 2, toBot: 'kq', wake: true }], { now: NOW + 1500 });
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send, { now: NOW + 2000, holdMs: BIG_HOLD }), [{ bot: 'kq', chat: 'chat-1', ok: true }], 'not held');
  assert.deepEqual(q.calls, [['chat-1', fixedLine('kq', 2)]], 'one send, counting both');
  assert.deepEqual(readAll(w.store, { chat: 'chat-1', now: NOW + 3000 }).map((x) => x.body), ['the body of notice 1', 'notice 2 body']);
});

test('a killed github session send (time-out) through copilotSend gives the unknown outcome, keeps the claim and gives no retry', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [a] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const r = runRecorder(async () => { throw timeoutError(); });
  const logged = logRecorder();
  assert.deepEqual(
    await w.wake(W().copilotSend(APP, { run: r.run }), { holdMs: BIG_HOLD, log: logged.log }),
    [{ bot: 'kq', chat: 'chat-1', ok: false, unknown: true }],
  );
  assertOneLine(logged.lines);
  assert.deepEqual(w.claimed('chat-1'), [a.id]);
  assert.deepEqual(retries(w.store, 'chat-1'), [], 'no record with a cause (2026-12-28)');
  assert.deepEqual(await w.wake(W().copilotSend(APP, { run: r.run }), { now: NOW + FIVE_MINUTES, holdMs: BIG_HOLD }), [], 'no retry at 5 minutes');
  assert.deepEqual(await w.wake(W().copilotSend(APP, { run: r.run }), { now: NOW + BIG_HOLD + 1, holdMs: BIG_HOLD }), [], 'nor later');
  assert.equal(r.runs.length, 1);
});

// The road that is left when the wake of a notice for information does not work.
test('a definite failure for a notice for information gives its claim back, so the next session start hints it; a time-out keeps it', async (t) => {
  for (const [answer, hint] of [[false, unreadLine(1, 'kq')], ['unknown', null]]) {
    await t.test(String(answer), async (st) => {
      const w = world(st);
      await w.take('chat-1', 'kq');
      const [info] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: false }]);
      const q = sendRecorder(answer);
      const [tried] = await w.wake(q.send);
      assert.equal(tried?.ok, false, 'it was tried');
      assert.equal(w.attempts(info.id, 'chat-1'), 1);
      assert.equal(w.sessionStart('chat-1', NOW + 1000).hint, hint);
      assert.deepEqual(readAll(w.store, { chat: 'chat-1', now: NOW + 2000 }).map((n) => n.messageId), [info.id], 'unread for inbox either way');
    });
  }
});

// ============================================================ the lease

test('a lease another process took over before the round: nothing sent, nothing written, resolves []', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [a] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  assert.equal(intruder.tryAcquire(), true, 'set-up: the intruder takes the lease');
  const before = snapshot(w.store);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), []);
  assert.deepEqual(q.calls, []);
  assert.deepEqual(snapshot(w.store), before, 'no write');
  assert.equal(w.attempts(a.id, 'chat-1'), 0);
});

test('a lease that was never taken: nothing sent, nothing written, resolves []; the holder\'s lease does wake', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const idle = new Lease(w.store, { holder: 'idle' }); // not acquired: the seed lease holds it
  w.s.onCleanup(() => idle.release());
  const before = snapshot(w.store);
  const q = sendRecorder(true);
  assert.deepEqual(await W().wakeDue(w.store, { lease: idle, send: q.send, now: NOW, log: () => {} }), []);
  assert.deepEqual(q.calls, []);
  assert.deepEqual(snapshot(w.store), before, 'no write');
  assert.deepEqual(await w.wake(q.send), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
});

test('lease taken over right after the selection commit, before dispatch: no send, no write after it (claims and the pending record stay), no further chat, one log line, resolves', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const pairs = [[made[0].id, 'chat-a'], [made[1].id, 'chat-z']];
  const tried = () => pairs.filter(([id, chat]) => w.attempts(id, chat) > 0);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  let after = null;
  const lease = watchLease(w.ctx.lease, {
    afterCommit: () => {
      if (after || tried().length === 0) return;
      assert.equal(intruder.tryAcquire(), true, 'set-up: taken over right after the selection commit');
      after = snapshot(w.store);
    },
  });
  const q = sendRecorder(true);
  const logged = logRecorder();
  const result = await W().wakeDue(w.store, { lease, send: q.send, now: NOW, log: logged.log });
  assert.ok(after, 'set-up: a selection commit went through');
  assert.deepEqual(q.calls, [], 'no send');
  assert.deepEqual(result, [], 'resolves with nothing tried');
  assert.deepEqual(snapshot(w.store), after, 'no write after the takeover');
  const [[id, chat]] = tried();
  assert.equal(tried().length, 1, 'the other chat was not processed');
  assert.ok(w.claimed(chat).length > 0, 'the committed selection\'s claims stay');
  // Since 2026-12-28 the selection leaves a pending record, which the next
  // round's sweep drops with no retry (decision 15 of the change).
  assert.deepEqual(kept(w.store, chat), [{ ids: [id], pending: true }], 'and its pending record stays');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
});

test('lease.check() false right before dispatch (commits still possible): stop at once: no send, no release, no further chat, one log line, resolves', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const pairs = [[made[0].id, 'chat-a'], [made[1].id, 'chat-z']];
  const tried = () => pairs.filter(([id, chat]) => w.attempts(id, chat) > 0);
  let after = null;
  let falseChecks = 0;
  const lease = watchLease(w.ctx.lease, {
    afterCommit: () => {
      if (!after && tried().length > 0) after = snapshot(w.store);
    },
    check: (real) => {
      if (tried().length > 0) {
        falseChecks += 1;
        return false;
      }
      return real();
    },
  });
  const q = sendRecorder(true);
  const logged = logRecorder();
  const result = await W().wakeDue(w.store, { lease, send: q.send, now: NOW, log: logged.log });
  assert.ok(after, 'set-up: a selection commit went through');
  assert.ok(falseChecks > 0, 'lease.check() was asked after the selection');
  assert.deepEqual(q.calls, [], 'no send');
  assert.deepEqual(result, []);
  assert.deepEqual(snapshot(w.store), after, 'nothing written after the selection: no release');
  assert.equal(tried().length, 1, 'no further chat processed');
  const [[id, chat]] = tried();
  assert.ok(w.claimed(chat).length > 0, 'claims stay');
  assert.deepEqual(kept(w.store, chat), [{ ids: [id], pending: true }], 'the pending record stays, not launched (2026-12-28)');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
});

// The in-flight loss. Two chats; the
// send to the first is paused. While it is in flight another Lease takes the
// lease over. With reacquire, that Lease gives it up again and the round's own
// Lease object takes it back under a new generation, as startMailroom's one
// Lease does after a loss (core/mailroom.js). Then the send settles with
// `answer`. Whatever the answer: exactly one log line about the lost lease
// (no notice text), nothing written, the first chat's claim and its pending
// record stay (since 2026-12-28; until then its hold), no send to the other
// chat, and the round resolves.
async function lossInFlight(t, answer, { reacquire = false } = {}) {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const idOf = { 'chat-a': made[0].id, 'chat-z': made[1].id };
  const lease = w.ctx.lease;
  const { other, intruder } = intruderOn(w.s, w.ctx.file);
  const q = pausedSend({ later: true });
  const logged = logRecorder();
  const round = W().wakeDue(w.store, { lease, send: q.send, now: NOW, log: logged.log });
  await q.started;
  const first = q.calls[0][0];
  const second = first === 'chat-a' ? 'chat-z' : 'chat-a';
  const generation = lease.generation;
  assert.equal(intruder.tryAcquire(), true, 'set-up: the intruder takes the lease while the send is in flight');
  if (reacquire) {
    intruder.release();
    assert.equal(lease.check(), false, 'set-up: the round\'s Lease sees the takeover');
    assert.equal(lease.tryAcquire(), true, 'set-up: the same Lease object takes the lease again');
    assert.equal(lease.held, true, 'set-up: held again');
    assert.notEqual(lease.generation, generation, 'set-up: under a new generation');
  }
  const before = snapshot(w.store);
  assert.ok(w.claimed(first).includes(idOf[first]), 'set-up: claimed before the send');
  // Since 2026-12-28 there is no launch step (the change's decision 15): the
  // record is pending while the send runs, and stays so after the takeover,
  // for the next round's sweep to drop with no retry.
  const pending = [{ ids: [idOf[first]], pending: true }];
  assert.deepEqual(kept(w.store, first), pending, 'set-up: its record pending while the send runs');
  assert.deepEqual(logged.lines, [], 'set-up: nothing logged before the send settles');
  q.release(answer);
  const result = await round;
  assert.ok(Array.isArray(result), 'resolves with an array');
  assert.ok(!result.some((entry) => entry.chat === second), 'the other chat is not in the result');
  assert.deepEqual(q.calls.map(([chat]) => chat), [first], 'one send only: no further chat');
  assert.deepEqual(snapshot(w.store), before, 'nothing written after the takeover');
  assert.ok(w.claimed(first).includes(idOf[first]), 'the claim stays');
  assert.deepEqual(kept(w.store, first), pending, 'the pending record stays');
  assert.equal(w.attempts(idOf[second], second), 0, 'the other chat was not processed');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
  return { w, other, intruder, first, second };
}

test('lease lost while the send is in flight and the send then fails: one log line, nothing written after the takeover, claims and hold untouched, no further chat, resolves', async (t) => {
  const { other, intruder, second } = await lossInFlight(t, false);

  // The new holder wakes the other chat; the first is not woken again.
  const next = sendRecorder(true);
  const taken = await W().wakeDue(other, { lease: intruder, send: next.send, now: NOW + 1000, log: () => {} });
  assert.deepEqual(taken, [{ bot: second === 'chat-a' ? 'alpha' : 'zeta', chat: second, ok: true }]);
  assert.deepEqual(next.calls.map(([chat]) => chat), [second]);
});

test('lease lost while the send is in flight and the send then times out or succeeds: one log line, nothing written after the takeover, no further chat', async (t) => {
  for (const answer of [true, 'unknown']) {
    await t.test(String(answer), async (st) => {
      await lossInFlight(st, answer);
    });
  }
});

test('lease lost and taken again by the same Lease object (a new generation) while the send is in flight: the old round still writes nothing, sends to no further chat and logs one line, whatever the send gives', async (t) => {
  for (const answer of [false, true, 'unknown']) {
    await t.test(String(answer), async (st) => {
      await lossInFlight(st, answer, { reacquire: true });
    });
  }
});

// Another process can still take the lease between the check after the send and
// the release commit; there only the check inside that transaction sees it.
test('lease taken over between the check after a failed send and the release commit: one log line, claims and record untouched, no further chat, resolves', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const { intruder } = intruderOn(w.s, w.ctx.file);
  const q = sendRecorder(false);
  const logged = logRecorder();
  let before = null;
  const lease = watchLease(w.ctx.lease, {
    check: (real) => {
      const held = real();
      if (q.calls.length > 0 && !before) {
        assert.equal(held, true, 'set-up: still held at the check after the send');
        assert.equal(intruder.tryAcquire(), true, 'set-up: taken over right after that check');
        before = snapshot(w.store);
      }
      return held;
    },
  });
  const result = await W().wakeDue(w.store, { lease, send: q.send, now: NOW, log: logged.log });
  assert.ok(before, 'set-up: the lease was checked after the send');
  assert.ok(Array.isArray(result), 'resolves with an array');
  assert.equal(q.calls.length, 1, 'one send only: no further chat');
  assert.deepEqual(snapshot(w.store), before, 'nothing written after the takeover');
  const [[chat]] = q.calls;
  assert.equal(w.claimed(chat).length, 1, 'the claim stays');
  assert.deepEqual(kept(w.store, chat), [{ ids: w.claimed(chat), pending: true }], 'the pending record stays (2026-12-28; no launch step, decision 15)');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
});

test('lease lost and taken again by the same Lease object after the selection commit, before dispatch: no send, no write, no further chat, one log line, resolves', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'alpha', wake: true, body: 'the alpha secret body' },
    { n: 2, toBot: 'zeta', wake: true, body: 'the zeta secret body' },
  ]);
  const pairs = [[made[0].id, 'chat-a'], [made[1].id, 'chat-z']];
  const tried = () => pairs.filter(([id, chat]) => w.attempts(id, chat) > 0);
  const real = w.ctx.lease;
  const { intruder } = intruderOn(w.s, w.ctx.file);
  let after = null;
  const lease = watchLease(real, {
    afterCommit: () => {
      if (after || tried().length === 0) return;
      const generation = real.generation;
      assert.equal(intruder.tryAcquire(), true, 'set-up: taken over right after the selection commit');
      intruder.release();
      assert.equal(real.check(), false, 'set-up: the round\'s Lease sees the takeover');
      assert.equal(real.tryAcquire(), true, 'set-up: the same Lease object takes the lease again');
      assert.notEqual(real.generation, generation, 'set-up: under a new generation');
      after = snapshot(w.store);
    },
  });
  const q = sendRecorder(true);
  const logged = logRecorder();
  const result = await W().wakeDue(w.store, { lease, send: q.send, now: NOW, log: logged.log });
  assert.ok(after, 'set-up: a selection commit went through');
  assert.deepEqual(q.calls, [], 'no send');
  assert.deepEqual(result, [], 'resolves with nothing tried');
  assert.deepEqual(snapshot(w.store), after, 'no write after the takeover');
  assert.equal(tried().length, 1, 'the other chat was not processed');
  const [[id, chat]] = tried();
  assert.ok(w.claimed(chat).length > 0, 'the committed selection\'s claims stay');
  assert.deepEqual(kept(w.store, chat), [{ ids: [id], pending: true }], 'and its pending record stays, not launched (2026-12-28)');
  assertOneLeaseLine(logged.lines, ['the alpha secret body', 'the zeta secret body']);
});

// ============================================================ fallback routing

test('a notice for a name no chat holds goes to main/home by default, as for main\'s own notice, and to no other chat', async (t) => {
  const w = world(t);
  await w.take('chat-main', 'main');
  await w.take('chat-helper', 'helper');
  await w.take('chat-ops', 'ops');
  await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send), [{ bot: 'main', chat: 'chat-main', ok: true }]);
  assert.deepEqual(q.calls, [['chat-main', fixedLine('main', 1)]]);
});

test('fallback given as a string routes there, and to no other chat; an empty one gives main', async (t) => {
  for (const [label, fallback, bot] of [['a name', 'triage', 'triage'], ['empty', '', 'main']]) {
    await t.test(label, async (st) => {
      const w = world(st);
      await w.take('chat-main', 'main');
      await w.take('chat-triage', 'triage');
      await w.take('chat-ops', 'ops');
      await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
      const q = sendRecorder(true);
      assert.deepEqual(await w.wake(q.send, { fallback }), [{ bot, chat: `chat-${bot}`, ok: true }]);
      assert.deepEqual(q.calls.map(([chat]) => chat), [`chat-${bot}`]);
    });
  }
});

test('fallback given as a function is read each round: a live config change routes the next wake to the new name', async (t) => {
  const w = world(t);
  await w.take('chat-triage', 'triage');
  await w.take('chat-intake', 'intake');
  let current = 'triage';
  const fallback = () => current;
  await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const q = sendRecorder(true);
  assert.deepEqual(await w.wake(q.send, { fallback, holdMs: BIG_HOLD }), [{ bot: 'triage', chat: 'chat-triage', ok: true }]);

  current = 'intake';
  await w.ctx.seed([{ n: 2, toBot: 'ky', wake: true }], { now: NOW + 500 });
  assert.deepEqual(await w.wake(q.send, { now: NOW + 1000, fallback, holdMs: BIG_HOLD }), [{ bot: 'intake', chat: 'chat-intake', ok: true }]);
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-triage', 'chat-intake']);
  assert.ok(q.calls[1][1].startsWith('heyfleet: ') && q.calls[1][1].includes(' unread for intake.'), q.calls[1][1]);
});

// ============================================================ startWaker

test('startWaker runs a round at once, before everyMs has passed', { timeout: 20_000 }, async (t) => {
  holdTimers(t);
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const q = sendRecorder(true);
  const running = W().startWaker({ store: w.store, lease: w.ctx.lease, send: q.send, everyMs: 60_000, clock: () => NOW, log: () => {} });
  // Not awaited: a stop() that waits on the held clock must not hold the run (2027-01-01).
  t.after(() => { running.stop(); });
  await settled(); // no timer has fired: the mocked clock has not moved
  assert.deepEqual(q.calls, [['chat-1', fixedLine('kq', 1)]]);
});

// The rounds are counted by the round's commits (a round with nothing to send
// makes one for the list of chats and one selection for each chat, here three),
// on mocked timers, with a send that ends when the test says so (2027-01-01).
// A notice for ops comes while the send to kq is in flight: no round runs
// during either send, and ops is woken once the send to kq has ended. The
// rounds every everyMs are counted once no send is in flight.
test('startWaker runs rounds every everyMs, never two at once, until stop()', { timeout: 20_000 }, async (t) => {
  holdTimers(t);
  const w = world(t);
  await w.take('chat-kq', 'kq');
  await w.take('chat-ops', 'ops');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  let commits = 0;
  const lease = watchLease(w.ctx.lease, { afterCommit: () => { commits += 1; } });
  let inFlight = 0;
  let maxInFlight = 0;
  const calls = [];
  const ends = []; // one for each send: it ends that send with true
  const send = async (chat, message) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    calls.push([chat, message]);
    await new Promise((resolve) => ends.push(resolve)); // a slow send: rounds every 10 ms would overlap it
    inFlight -= 1;
    return true;
  };
  const running = W().startWaker({ store: w.store, lease, send, everyMs: 10, clock: () => NOW, log: () => {} });
  let stopped = false;
  t.after(() => {
    for (const end of ends) end();
    if (!stopped) running.stop();
  });
  await settled();
  assert.deepEqual(calls.map(([chat]) => chat), ['chat-kq'], 'the first round, run at once, is in the wake of kq');
  const during = commits;
  for (let i = 1; i <= 50; i += 1) {
    t.mock.timers.tick(10);
    await settled();
  }
  assert.equal(commits, during, 'no other round while that send runs: 50 rounds\' worth of ticks');
  assert.equal(calls.length, 1);
  // A notice for ops comes while the send to kq is still in flight.
  await w.ctx.seed([{ n: 2, toBot: 'ops', wake: true }], { now: NOW });
  for (let i = 1; i <= 10; i += 1) {
    t.mock.timers.tick(10);
    await settled();
  }
  assert.equal(commits, during, 'no round for it while the send to kq runs');
  assert.equal(calls.length, 1);
  ends[0]();
  await settled(); // that round goes on: the record of kq, then the wake of ops
  assert.deepEqual(calls.map(([chat]) => chat), ['chat-kq', 'chat-ops'], 'ops is woken once the send to kq has ended');
  const duringOps = commits;
  for (let i = 1; i <= 50; i += 1) {
    t.mock.timers.tick(10);
    await settled();
  }
  assert.equal(commits, duringOps, 'no other round while the send to ops runs');
  assert.equal(calls.length, 2);
  ends[1]();
  await settled(); // that round ends with the record of ops
  for (let i = 1; i <= 3; i += 1) {
    const before = commits;
    t.mock.timers.tick(9);
    await settled();
    assert.equal(commits, before, `no round before everyMs (${i})`);
    t.mock.timers.tick(1);
    await settled();
    assert.equal(commits, before + 3, `a round at everyMs (${i})`);
  }
  assert.deepEqual(calls.map(([chat]) => chat), ['chat-kq', 'chat-ops']);
  assert.equal(maxInFlight, 1, 'never two rounds at once');

  // stop() gives the promise of the round that runs, here none: it must settle
  // in promise steps alone, with no tick. It is followed with no await until
  // it has, so that a stop() put off on the held clock fails an assertion and
  // does not hang the case (2027-01-01).
  let done = false;
  let failed = false;
  let error = null;
  const stopping = running.stop();
  stopped = true;
  stopping.then(() => { done = true; }, (reason) => { done = true; failed = true; error = reason; });
  for (let i = 0; i < 3 && !done; i += 1) await settled();
  assert.equal(done, true, 'stop() settles with no tick when no round runs');
  if (failed) throw error;
  await stopping;
  const at = commits;
  await w.take('chat-late', 'late');
  await w.ctx.seed([{ n: 3, toBot: 'late', wake: true }], { now: NOW });
  for (let i = 1; i <= 50; i += 1) {
    t.mock.timers.tick(10); // 50 rounds' worth
    await settled();
  }
  assert.deepEqual(calls.map(([chat]) => chat), ['chat-kq', 'chat-ops'], 'nothing after stop()');
  assert.equal(commits, at, 'no round after stop()');
});

// Since 2026-12-28 the retry comes 5 minutes after the first wake, not after
// holdMs. Since the maintainer's rule of 2026-12-28 ("the join goes") no
// second notice is stored here: it would be sent at once, not with the retry,
// so the retry counts 1. Since a review on 2026-12-28 the
// rounds are driven by mocked timers (node:test mock.timers) and each check
// follows an explicit event: the round's commits (a round with nothing to send
// makes two, the list of chats and the selection) and the send's own call.
// No real time passes between them; the test's timeout is only containment.
test('startWaker measures the time to the retry with its injected clock', { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  let commits = 0;
  const lease = watchLease(w.ctx.lease, { afterCommit: () => { commits += 1; } });
  let time = NOW;
  const q = sendRecorder(true);
  const running = W().startWaker({ store: w.store, lease, send: q.send, everyMs: 10, clock: () => time, holdMs: 1000, log: () => {} });
  // Not awaited: a stop() that waits on the held clock must not hold the run (2027-01-01).
  t.after(() => { running.stop(); });
  assert.equal(q.calls.length, 1, 'the first round, run at once, made the first wake');
  await settled();
  assert.deepEqual(kept(w.store, 'chat-1').map((r) => r.at), [NOW], 'at is the injected clock\'s time');
  time = NOW + FIVE_MINUTES - 1;
  for (let i = 1; i <= 30; i += 1) {
    const before = commits;
    t.mock.timers.tick(10);
    await settled();
    assert.equal(commits, before + 2, `round ${i} ran and selected nothing`);
  }
  assert.equal(q.calls.length, 1, 'held by the injected clock');
  time = NOW + FIVE_MINUTES;
  t.mock.timers.tick(10);
  assert.equal(q.calls.length, 2, 'the round at the injected 5 minutes sent the retry');
  assert.deepEqual(q.calls[1], ['chat-1', fixedLine('kq', 1)]);
  await settled();
});

test('startWaker gives a round\'s error to onError; a throwing onError stops nothing; stop() ends the rounds', { timeout: 20_000 }, async (t) => {
  let commits = 0;
  const lease = {
    get generation() {
      return 1;
    },
    commit() {
      commits += 1;
      throw new Error('boom');
    },
    check() {
      return true;
    },
  };
  holdTimers(t);
  const s = scratch(t, 'issue88-onerror-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  const errors = [];
  const running = W().startWaker({
    store: ctx.store,
    lease,
    send: async () => true,
    everyMs: 10,
    clock: () => NOW,
    log: () => {},
    onError: (error) => {
      errors.push(error);
      throw new Error('onError fails too');
    },
  });
  let stopped = false;
  t.after(() => { if (!stopped) running.stop(); });
  await settled();
  assert.equal(errors.length, 1, 'the first round, run at once, gave its error');
  for (let i = 2; i <= 3; i += 1) {
    t.mock.timers.tick(10);
    await settled();
    assert.equal(errors.length, i, `round ${i} ran although onError threw`);
  }
  assert.deepEqual(errors.map((error) => error?.message), ['boom', 'boom', 'boom'], 'the round\'s own error');
  running.stop();
  stopped = true;
  await settled();
  const at = commits;
  t.mock.timers.tick(200);
  await settled();
  assert.equal(commits, at, 'no round after stop()');
});

test('startWaker follows a live fallback change through a fallback function', { timeout: 20_000 }, async (t) => {
  holdTimers(t);
  const w = world(t);
  await w.take('chat-triage', 'triage');
  await w.take('chat-ops', 'ops');
  await w.take('chat-intake', 'intake');
  let current = 'triage';
  const q = sendRecorder(true);
  const running = W().startWaker({
    store: w.store, lease: w.ctx.lease, send: q.send, everyMs: 10, clock: () => NOW + 1000,
    fallback: () => current, log: () => {},
  });
  // Not awaited: a stop() that waits on the held clock must not hold the run (2027-01-01).
  t.after(() => { running.stop(); });
  await settled(); // the first round, run at once, found nothing to send
  await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }], { now: NOW });
  t.mock.timers.tick(10);
  await settled();
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-triage']);

  current = 'intake';
  await w.ctx.seed([{ n: 2, toBot: 'ky', wake: true }], { now: NOW + 1000 });
  t.mock.timers.tick(10);
  await settled();
  assert.deepEqual(q.calls.map(([chat]) => chat), ['chat-triage', 'chat-intake']);
  assert.ok(q.calls[1][1].includes(' unread for intake.'), q.calls[1][1]);
});
