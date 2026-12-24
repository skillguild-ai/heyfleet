// Tests of a stop of the Orca mailroom: when it stops, it ends the
// delivery that is under way and waits for it, as the wakers of Codex and
// Copilot do.
//
// Requirement: a delivery that is
//   under way does not go on without the mailroom:
//   - plugins/orca/lib/deliver.js deliverMail({ signal }), STOP_MS;
//   - plugins/orca/lib/orca-cli.js: orcaRunner's (args, { signal });
//   - plugins/orca/lib/waker.js wakeDue({ signal }), startWaker().stop();
//   - plugins/orca/bin/mailroom.js stop(), and as a child process SIGTERM and
//     the end of standard input;
//   - plugins/orca/worker.mjs stop();
//   - the child's pipes all close
//     at once (its worker or Orca died); no write transaction of the
//     round once it is aborted.
//   A send that was ended is uncertain: its claim and its attempt stay, the
//   notice stays unread, one line is logged, and the next notice is not tried.
// Spec: docs/design.md, the normative rules under the wake table (at most once
//   per chat); openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom"
//   (scenario "Orca send result unreadable").
//
// Nothing here runs the real orca, gcloud or Google. Terminals are shells in a
// process group of their own (helpers terminals), ended when the test ends.
// Where a test holds a wait to STOP_MS, the clock of this process is moved by
// the test, never ahead of the real time: it stands still when the machine does.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
// As a namespace, so the missing STOP_MS fails its own test and not the file.
import * as deliverLib from '../../../plugins/orca/lib/deliver.js';
import { orcaRunner } from '../../../plugins/orca/lib/orca-cli.js';
import { wakeDue, startWaker } from '../../../plugins/orca/lib/waker.js';
import { startOrcaMailroom, main as mailroomMain } from '../../../plugins/orca/bin/mailroom.js';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { setChat } from '../../../core/chats.js';
import { attemptCount } from '../../../core/notices.js';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { scratch, sleep, waitFor } from '../../core/helpers/procs.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import {
  A, KB_ID, OPS_ID, OWN_S, HOME_S, FAST, TOKENS, pluginDir,
  makeBotFolder, psOf, botHome, ownChat, fakeOrcaBin, terminals, orcaStore, orcaDir, holdHome,
  announcedRows, messageState, leaseHolder, listTree, within, ORCA_COMMAND,
} from './helpers.js';
import { snapshot, watchLease, logRecorder, assertOneLine } from '../copilot/waker-helpers.js';

const { deliverMail } = deliverLib;
const POSIX = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };
const STOP = 2000; // STOP_MS
const MARGIN = 500; // on the clock that the test moves
const SOON = 10_000; // well over STOP_MS, well under a send's time limit
const LIMIT = 25_000; // the time limit given to a send that the test ends itself
const TEXT = 'done, see PR #147';
const OK = JSON.stringify({ ok: true, result: { messageId: 'msg-147' } }) + '\n';
const REFUSED = JSON.stringify({ ok: false, error: { code: 'runtime_error', message: 'no chat' } }) + '\n';
const DELIVERED = { outcome: 'delivered', messageId: 'msg-147' };

const pick = (r) =>
  Object.fromEntries(['outcome', 'messageId', 'errorCode'].filter((k) => r?.[k] !== undefined).map((k) => [k, r[k]]));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function trackUnhandled(t) {
  const errors = [];
  const on = (reason) => errors.push(reason);
  process.on('unhandledRejection', on);
  t.after(() => process.off('unhandledRejection', on));
  return errors;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// What a promise gave so far, without waiting for it.
function follow(promise) {
  const seen = { settled: false };
  Promise.resolve(promise).then(
    (value) => Object.assign(seen, { settled: true, value }),
    (error) => Object.assign(seen, { settled: true, error }),
  );
  return seen;
}

// ------------------------------------------------------------ deliverMail

// A bot folder, a mail folder and a fake orca. mail(options) starts one delivery.
function deliverWorld(t, orcaOptions = { stdout: OK }) {
  const term = terminals(t); // before scratch: the shells end before their folder goes
  const s = scratch(t, 'issue147-deliver-');
  const botFolder = path.join(s.dir, 'home', '.orca', 'bots', 'kb');
  fs.mkdirSync(botFolder, { recursive: true });
  const dir = path.join(s.dir, 'mail');
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), orcaOptions);
  const mail = (options) =>
    deliverMail({
      orcaBin: fake.bin, botId: KB_ID, chatId: null, text: TEXT, path: botFolder, dir,
      openTerminal: term.openTerminal, closeTerminal: term.closeTerminal, timeoutMs: LIMIT, pollMs: 10, ...options,
    });
  return { s, dir, fake, term, mail };
}

const runCommand = (command) => spawnSync('/bin/sh', ['-c', command], { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: 20_000 });

test('deliver.js exports STOP_MS = 2000', () => {
  assert.equal(deliverLib.STOP_MS, 2000);
});

test('deliverMail with a signal aborted before it starts: failed, no terminal opened, no file left', POSIX, async (t) => {
  const w = deliverWorld(t);
  const result = await within(w.mail({ signal: AbortSignal.abort() }), SOON, 'the delivery');
  assert.deepEqual(pick(result), { outcome: 'failed' });
  assert.deepEqual(w.term.opened, [], 'no terminal');
  assert.deepEqual(w.term.closed, []);
  assert.equal(w.fake.ran(), false, 'nothing sent');
  assert.deepEqual(listTree(w.dir), [], 'no file left');
});

test('deliverMail aborted while the send runs: uncertain soon, its terminal closed once, its files removed', POSIX, async (t) => {
  const w = deliverWorld(t, { stdout: OK, sleepSeconds: 60 });
  const controller = new AbortController();
  const sending = w.mail({ signal: controller.signal });
  await waitFor(() => w.fake.ran(), { timeoutMs: 15_000, what: 'the send to run' });
  controller.abort();
  assert.deepEqual(pick(await within(sending, SOON, 'the delivery to end after the abort')), { outcome: 'uncertain' });
  assert.deepEqual(w.term.closed, [w.term.opened[0].terminalId], 'its terminal is closed, once');
  assert.equal(w.term.opened.length, 1);
  assert.deepEqual(listTree(w.dir), [], 'no file left');
});

for (const [name, orcaOptions, expected] of [
  ['delivered', { stdout: OK, code: 0 }, DELIVERED],
  ['refused', { stdout: REFUSED, code: 1 }, { outcome: 'refused', errorCode: 'runtime_error' }],
]) {
  test(`deliverMail aborted when the result is there already but was not looked at yet: ${name}, as usual`, POSIX, async (t) => {
    const w = deliverWorld(t, orcaOptions);
    const controller = new AbortController();
    const opened = [];
    const closed = [];
    const sending = w.mail({
      signal: controller.signal,
      openTerminal: async ({ command }) => {
        opened.push(command);
        return { terminalId: 'term-1' };
      },
      closeTerminal: async (id) => { closed.push(id); },
      pollMs: 20_000, // it looks once, then not again before the test has ended
    });
    await waitFor(() => opened.length === 1, { what: 'the terminal to open' });
    await sleep(100); // past its first look
    runCommand(opened[0]);
    assert.equal(w.fake.ran(), true, 'set-up: the send ran to its end');
    controller.abort();
    assert.deepEqual(pick(await within(sending, SOON, 'the delivery to end after the abort')), expected);
    assert.deepEqual(closed, ['term-1'], 'its terminal is closed, once');
    assert.deepEqual(listTree(w.dir), [], 'no file left');
  });
}

test('deliverMail aborted while openTerminal has not answered; the terminal id comes soon after: that terminal is closed, uncertain, no file left', POSIX, async (t) => {
  const w = deliverWorld(t);
  const controller = new AbortController();
  const open = deferred();
  const asked = [];
  const closed = [];
  const sending = w.mail({
    signal: controller.signal,
    openTerminal: (options) => {
      asked.push(options);
      return open.promise;
    },
    closeTerminal: async (id) => { closed.push(id); },
  });
  await waitFor(() => asked.length === 1, { what: 'openTerminal to be asked' });
  controller.abort();
  await sleep(50);
  open.resolve({ terminalId: 'term-late' });
  assert.deepEqual(pick(await within(sending, SOON, 'the delivery to end after the abort')), { outcome: 'uncertain' });
  assert.deepEqual(closed, ['term-late'], 'the terminal that opened is closed, once');
  assert.deepEqual(listTree(w.dir), [], 'no file left');
});

test('deliverMail with a signal that is not aborted delivers as today, and an abort after its end does nothing', POSIX, async (t) => {
  const w = deliverWorld(t);
  const unhandled = trackUnhandled(t);
  const controller = new AbortController();
  assert.deepEqual(pick(await within(w.mail({ signal: controller.signal }), 20_000, 'the delivery')), DELIVERED);
  assert.deepEqual(w.term.closed, ['term-1']);
  controller.abort();
  await sleep(100);
  assert.deepEqual(w.term.closed, ['term-1'], 'not closed again');
  assert.deepEqual(unhandled, []);
});

// The clock of this process (Date and setTimeout) moved by the test only, and
// never faster than the real time, so also a wait that runs on real time ends
// in its number of these milliseconds. elapses(seen, ms) moves it until `seen`
// is settled, at most by ms.
const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
function heldClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  return {
    async until(condition, what) {
      for (let i = 0; i < 1500 && !condition(); i += 1) await realSleep(10);
      assert.ok(condition(), `set-up: ${what}`);
    },
    async elapses(seen, ms) {
      for (let passed = 0; passed < ms && !seen.settled; passed += 20) {
        await realSleep(22);
        t.mock.timers.tick(20);
      }
      await realSleep(30);
    },
  };
}
const never = () => new Promise(() => {});

function assertEnded(w, seen, expected, what) {
  assert.ok(seen.settled, `${what}: it ends within STOP_MS (${STOP} ms) and a small margin`);
  assert.equal(seen.error, undefined, 'it resolves');
  assert.deepEqual(pick(seen.value), expected);
  assert.deepEqual(listTree(w.dir), [], 'no file left');
}

test('deliverMail aborted while openTerminal never answers: uncertain within STOP_MS, nothing closed', POSIX, async (t) => {
  const w = deliverWorld(t);
  const clock = heldClock(t);
  const controller = new AbortController();
  let asked = 0;
  const closed = [];
  const seen = follow(w.mail({
    signal: controller.signal,
    openTerminal: () => {
      asked += 1;
      return never();
    },
    closeTerminal: async (id) => { closed.push(id); },
    timeoutMs: 60_000,
  }));
  await clock.until(() => asked === 1, 'openTerminal was asked');
  controller.abort();
  await clock.elapses(seen, STOP + MARGIN);
  assertEnded(w, seen, { outcome: 'uncertain' }, 'an open with no answer');
  assert.deepEqual(closed, []);
});

test('deliverMail aborted while the send runs, and closeTerminal never answers: uncertain within STOP_MS', POSIX, async (t) => {
  const w = deliverWorld(t);
  const clock = heldClock(t);
  const controller = new AbortController();
  let opened = 0;
  const closed = [];
  const seen = follow(w.mail({
    signal: controller.signal,
    openTerminal: async () => {
      opened += 1;
      return { terminalId: 'term-1' }; // the send never gives a result
    },
    closeTerminal: (id) => {
      closed.push(id);
      return never();
    },
    timeoutMs: 60_000,
  }));
  await clock.until(() => opened === 1, 'the terminal opened');
  await realSleep(50);
  controller.abort();
  await clock.elapses(seen, STOP + MARGIN);
  assertEnded(w, seen, { outcome: 'uncertain' }, 'a close with no answer');
  assert.deepEqual(closed, ['term-1'], 'the close was asked for, once');
});

test('deliverMail aborted while openTerminal has not answered; the id comes 1 s later and closeTerminal never answers: both together end within STOP_MS', POSIX, async (t) => {
  const w = deliverWorld(t);
  const clock = heldClock(t);
  const controller = new AbortController();
  const open = deferred();
  let asked = 0;
  const closed = [];
  const seen = follow(w.mail({
    signal: controller.signal,
    openTerminal: () => {
      asked += 1;
      return open.promise;
    },
    closeTerminal: (id) => {
      closed.push(id);
      return never();
    },
    timeoutMs: 60_000,
  }));
  await clock.until(() => asked === 1, 'openTerminal was asked');
  controller.abort();
  await clock.elapses(seen, 1000);
  assert.equal(seen.settled, false, 'after 1 s it still waits for the terminal id');
  open.resolve({ terminalId: 'term-late' });
  await clock.elapses(seen, STOP - 1000 + MARGIN);
  assertEnded(w, seen, { outcome: 'uncertain' }, 'an open and a close, one after the other');
  assert.deepEqual(closed, ['term-late']);
});

test('deliverMail aborted while the terminal of a finished send is being closed, and the close never answers: ends within STOP_MS, and the outcome stands', POSIX, async (t) => {
  const w = deliverWorld(t);
  const clock = heldClock(t);
  const controller = new AbortController();
  const closed = [];
  const seen = follow(w.mail({
    signal: controller.signal,
    openTerminal: async ({ command }) => {
      runCommand(command);
      return { terminalId: 'term-1' };
    },
    closeTerminal: (id) => {
      closed.push(id);
      return never();
    },
    timeoutMs: 60_000,
  }));
  await clock.until(() => closed.length === 1, 'the send ended and its terminal is being closed');
  assert.equal(seen.settled, false, 'set-up: it waits for the close');
  controller.abort();
  await clock.elapses(seen, STOP + MARGIN);
  assertEnded(w, seen, DELIVERED, 'a close with no answer');
  assert.deepEqual(closed, ['term-1'], 'closed once');
});

// ------------------------------------------------------------ orcaRunner

// A fake orca that ignores SIGTERM, writes its pid, and would run for a minute.
function stubbornOrca(s) {
  const pidFile = path.join(s.dir, 'pid');
  const bin = path.join(s.dir, 'orca');
  fs.writeFileSync(bin, `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}.part'\nmv '${pidFile}.part' '${pidFile}'\nexec sleep 60\n`);
  fs.chmodSync(bin, 0o755);
  const pid = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : null);
  s.onCleanup(() => {
    if (pid() && alive(pid())) process.kill(pid(), 'SIGKILL');
  });
  return { bin, pid };
}
const ENV = { PATH: '/usr/bin:/bin' };

test('a lookup aborted while its child runs: the child, which ignores SIGTERM, is killed, and the lookup rejects soon', POSIX, async (t) => {
  const s = scratch(t, 'issue147-cli-');
  const orca = stubbornOrca(s);
  const controller = new AbortController();
  const lookup = follow(orcaRunner({ bin: orca.bin, env: ENV, timeoutMs: LIMIT })(['worktree', 'ps'], { signal: controller.signal }));
  const pid = await waitFor(orca.pid, { timeoutMs: 15_000, what: 'the child to run' });
  assert.equal(lookup.settled, false, 'set-up: the lookup waits for its child');
  controller.abort();
  await waitFor(() => lookup.settled, { timeoutMs: SOON, what: 'the lookup to end after the abort' });
  assert.ok(lookup.error instanceof Error, 'it rejects');
  await waitFor(() => !alive(pid), { timeoutMs: 5000, what: 'the child to be gone' });
});

test('a lookup whose signal is aborted before the call rejects and starts no child', POSIX, async (t) => {
  const s = scratch(t, 'issue147-cli-');
  const fake = fakeOrcaBin(s.dir, { stdout: '{"ok":true}\n' });
  const run = orcaRunner({ bin: fake.bin, env: ENV, timeoutMs: LIMIT });
  await assert.rejects(within(run(['worktree', 'ps'], { signal: AbortSignal.abort() }), SOON, 'the lookup'));
  await sleep(300); // an absence
  assert.equal(fake.ran(), false, 'no child ran');
});

test('a lookup with a signal that is not aborted, or with none, resolves with the JSON as today', POSIX, async (t) => {
  const s = scratch(t, 'issue147-cli-');
  const fake = fakeOrcaBin(s.dir, { stdout: '{"ok":true,"result":7}\n' });
  const run = orcaRunner({ bin: fake.bin, env: ENV, timeoutMs: LIMIT });
  const controller = new AbortController();
  for (const options of [[], [{}], [{ signal: controller.signal }]]) {
    assert.deepEqual(await run(['worktree', 'ps'], ...options), { ok: true, result: 7 });
  }
  assert.deepEqual(fake.argv(), ['worktree', 'ps', '--json']);
});

// ------------------------------------------------------------ wakeDue

const NOTICES = [
  { n: 1, toBot: 'kb', wake: true, body: 'kb first secret' },
  { n: 2, toBot: 'kb', wake: true, body: 'kb second secret' },
  { n: 3, toBot: 'ops', wake: true, body: 'ops first secret' },
];
const BODIES = NOTICES.map((x) => x.body);
const bot = (name, id) => ({ name, id, path: `/Users/someone/.orca/bots/${name}` });
const BOTS = new Map([['kb', bot('kb', KB_ID)], ['ops', bot('ops', OPS_ID)]]);

// Two notices for kb's Home Chat, which comes first, and one for ops's.
async function wakeWorld(t, { base = T0 } = {}) {
  const s = scratch(t, 'issue147-wake-');
  const ctx = orcaStore(s, path.join(s.dir, 'home'), { base });
  holdHome(ctx.store, 'kb');
  holdHome(ctx.store, 'ops');
  const made = await ctx.seed(NOTICES, { now: base + 1000 });
  return { ...ctx, made };
}
const attempts = (store, id, chat = 'orca-home:kb') => attemptCount(store, { messageId: id, chat, channel: 'orca-mail' });

// The first notice's send was ended: its claim and attempt stay, and nothing
// else in the store was touched.
function assertOnlyFirstClaimed(store, made) {
  const [first, ...rest] = made;
  assert.deepEqual(announcedRows(store), [{ message_id: first.id, chat_id: 'orca-home:kb' }], 'its claim stays, and no other was made');
  assert.equal(attempts(store, first.id), 1, 'its one attempt stays');
  for (const m of made) assert.equal(messageState(store, m.id), 'unread', `${m.body} stays unread`);
  for (const m of rest) for (const chat of ['orca-home:kb', 'orca-home:ops']) assert.equal(attempts(store, m.id, chat), 0, `${m.body} was not tried`);
}

// The real lease, with a count of its commits (write transactions).
function countCommits(lease) {
  const counted = { commits: 0 };
  counted.lease = watchLease(lease, { afterCommit: () => { counted.commits += 1; } });
  return counted;
}

test('wakeDue with a signal aborted before it starts claims and sends nothing, and makes no commit', async (t) => {
  const w = await wakeWorld(t);
  const before = snapshot(w.store);
  const logged = logRecorder();
  let calls = 0;
  const deliver = async () => {
    calls += 1;
    return DELIVERED;
  };
  const counted = countCommits(w.lease);
  const result = await wakeDue(w.store, { lease: counted.lease, bots: BOTS, deliver, now: T0 + 5 * MINUTE, log: logged.log, signal: AbortSignal.abort() });
  assert.equal(counted.commits, 0, 'no write transaction');
  assert.deepEqual(result, []);
  assert.equal(calls, 0, 'nothing sent');
  assert.deepEqual(snapshot(w.store), before, 'nothing claimed or written');
  assert.deepEqual(logged.lines, []);
});

for (const [name, answer, check] of [
  ['uncertain', { outcome: 'uncertain' }, (w, logged) => {
    assertOnlyFirstClaimed(w.store, w.made);
    assertOneLine(logged.lines, BODIES);
  }],
  ['delivered', DELIVERED, (w, logged) => {
    assert.equal(messageState(w.store, w.made[0].id), 'read', 'the outcome stands: read');
    assert.deepEqual(logged.lines, []);
  }],
  ['refused', { outcome: 'refused', errorCode: 'runtime_error' }, (w, logged) => {
    assert.equal(messageState(w.store, w.made[0].id), 'unread');
    assert.deepEqual(announcedRows(w.store), [], 'the outcome stands: its claim is released');
    assertOneLine(logged.lines, BODIES);
  }],
]) {
  test(`wakeDue aborted during a delivery that ends ${name}: that one is recorded, and nothing more is claimed or sent, for this chat or the next`, async (t) => {
    const w = await wakeWorld(t);
    const logged = logRecorder();
    const controller = new AbortController();
    const calls = [];
    const deliver = async (args) => {
      calls.push(args);
      controller.abort();
      return answer;
    };
    const result = await wakeDue(w.store, { lease: w.lease, bots: BOTS, deliver, now: T0 + 5 * MINUTE, log: logged.log, signal: controller.signal });
    assert.equal(calls.length, 1, 'one send');
    assert.deepEqual(result, [{ bot: 'kb', chat: 'orca-home:kb', messageId: w.made[0].id, outcome: name }]);
    check(w, logged);
    for (const m of w.made.slice(1)) {
      assert.equal(messageState(w.store, m.id), 'unread', `${m.body} stays unread`);
      assert.equal(attempts(w.store, m.id) + attempts(w.store, m.id, 'orca-home:ops'), 0, `${m.body} was not tried`);
      assert.equal(announcedRows(w.store).some((r) => r.message_id === m.id), false, `${m.body} is not claimed`);
    }
  });
}

test('wakeDue gives deliver the signal when it has one, and only then', async (t) => {
  for (const signal of [new AbortController().signal, undefined]) {
    const w = await wakeWorld(t);
    const calls = [];
    const deliver = async (args) => {
      calls.push(args);
      return DELIVERED;
    };
    await wakeDue(w.store, { lease: w.lease, bots: BOTS, deliver, now: T0 + 5 * MINUTE, log: () => {}, ...(signal ? { signal } : {}) });
    assert.equal(calls.length, 3, 'all three are sent');
    for (const args of calls) {
      if (signal) assert.equal(args.signal, signal, 'the same signal');
      else assert.equal('signal' in args, false, 'no signal field');
    }
  }
});

// ------------------------------------------------------------ startWaker

const chatIds = (store) => store.db.prepare('SELECT chat_id FROM chats ORDER BY chat_id').all().map((r) => r.chat_id);

// A waker over the three notices, on the real clock, with a round every 10 ms.
async function runWaker(t, options) {
  const w = await wakeWorld(t, { base: Date.now() - MINUTE });
  const logged = logRecorder();
  const waker = startWaker({ store: w.store, lease: w.lease, everyMs: 10, getBots: async () => BOTS, log: logged.log, onError: () => {}, ...options });
  t.after(() => { waker.stop(); });
  return { ...w, waker, logged };
}

// stop() called; its promise, and what it gave so far.
function stopping(waker) {
  const promise = waker.stop();
  assert.equal(typeof promise?.then, 'function', 'stop() gives a promise');
  return { promise, seen: follow(promise) };
}

test('startWaker.stop() during a delivery aborts its signal and waits for the round; the claim and the attempt stay, one line is logged, nothing more is sent', { timeout: 30_000 }, async (t) => {
  const gate = deferred();
  t.after(() => gate.resolve({ outcome: 'uncertain' }));
  const calls = [];
  let asked = 0;
  const w = await runWaker(t, {
    getBots: async () => {
      asked += 1;
      return BOTS;
    },
    deliver: (args) => {
      calls.push(args);
      return gate.promise;
    },
  });
  await waitFor(() => calls.length === 1, { what: 'the first send' });
  assert.ok(calls[0].signal instanceof AbortSignal, 'deliver has a signal');
  assert.equal(calls[0].signal.aborted, false, 'which is not aborted yet');
  const askedBefore = asked;

  const { promise, seen } = stopping(w.waker);
  assert.equal(calls[0].signal.aborted, true, 'stop() aborts it');
  await sleep(200);
  assert.equal(seen.settled, false, 'stop() waits while the round has not ended');
  gate.resolve({ outcome: 'uncertain' });
  await within(promise, 5000, 'stop() to end with the round');

  // What the round wrote and logged is there when stop() has ended.
  assertOnlyFirstClaimed(w.store, w.made);
  assertOneLine(w.logged.lines, BODIES);
  const after = snapshot(w.store);
  await sleep(200); // an absence: 20 rounds
  assert.equal(calls.length, 1, 'one send in all');
  assert.equal(asked, askedBefore, 'no new round');
  assert.deepEqual(snapshot(w.store), after, 'nothing written after stop()');
});

test('startWaker.stop() while the bots are being read: getBots has a signal, which stop() aborts; the round claims and sends nothing', { timeout: 30_000 }, async (t) => {
  const gate = deferred();
  t.after(() => gate.resolve(BOTS));
  const asked = [];
  let sent = 0;
  const w = await runWaker(t, {
    getBots: (options) => {
      asked.push(options);
      return gate.promise;
    },
    deliver: async () => {
      sent += 1;
      return DELIVERED;
    },
  });
  await waitFor(() => asked.length === 1, { what: 'getBots to be called' });
  assert.ok(asked[0]?.signal instanceof AbortSignal, 'getBots({ signal })');
  assert.equal(asked[0].signal.aborted, false);
  const { promise } = stopping(w.waker);
  assert.equal(asked[0].signal.aborted, true, 'stop() aborts it');
  await sleep(100);
  gate.resolve(BOTS); // the list came all the same
  await within(promise, 5000, 'stop() to end with the round');
  assert.equal(sent, 0, 'nothing sent');
  assert.deepEqual(announcedRows(w.store), [], 'nothing claimed');
  assert.equal(asked.length, 1, 'no new round');
});

for (const stop of [true, false]) {
  const what = stop
    ? 'startWaker: a list that getBots still gives after stop() changes no row, and the round makes no commit'
    : 'the contrast: without stop() the same list changes the rows';
  test(what, { timeout: 30_000 }, async (t) => {
    const gate = deferred();
    t.after(() => gate.resolve(null));
    const w = await wakeWorld(t, { base: Date.now() - MINUTE });
    setChat(w.store, { chat: OWN_S, bot: 'old', name: 'review' });
    const counted = countCommits(w.lease);
    const asked = [];
    const errors = [];
    const waker = startWaker({
      store: w.store, lease: counted.lease, everyMs: 10, log: () => {}, onError: (e) => errors.push(e.message),
      getBots: () => {
        asked.push(1);
        return gate.promise;
      },
      gone: (name) => name === 'old',
      deliver: async () => ({ outcome: 'uncertain' }),
    });
    t.after(() => { waker.stop(); });
    await waitFor(() => asked.length === 1, { what: 'getBots to be called' });
    const before = snapshot(w.store);
    // A home to add (new), a home to take (ops) and a named chat to take (old).
    const list = new Map([['kb', bot('kb', KB_ID)], ['new', bot('new', OPS_ID)]]);
    if (!stop) {
      gate.resolve(list);
      await waitFor(() => chatIds(w.store).join() === 'orca-home:kb,orca-home:new', { what: 'the rows to follow the list' });
      return;
    }
    const { promise } = stopping(waker);
    gate.resolve(list);
    await within(promise, 5000, 'stop() to end with the round');
    assert.deepEqual(snapshot(w.store), before, 'no home row added or taken, no named row taken, nothing claimed');
    assert.equal(counted.commits, 0, 'no write transaction');
    assert.deepEqual(errors, []);
  });
}

test('startWaker.stop() with no round running ends at once, also a second time, and no round comes after it', { timeout: 30_000 }, async (t) => {
  let asked = 0;
  const w = await runWaker(t, {
    everyMs: 100,
    getBots: async () => {
      asked += 1;
      return BOTS;
    },
    deliver: async () => DELIVERED,
  });
  await waitFor(() => w.made.every((m) => messageState(w.store, m.id) === 'read'), { what: 'all three to be delivered' });
  await within(stopping(w.waker).promise, 5000, 'stop()');
  const askedBefore = asked;
  await within(stopping(w.waker).promise, 5000, 'a second stop()');
  await sleep(400);
  assert.equal(asked, askedBefore, 'no new round');
});

test('startWaker.stop() never rejects: also when the round fails and onError throws', { timeout: 30_000 }, async (t) => {
  const gate = deferred();
  t.after(() => gate.resolve(BOTS));
  const unhandled = trackUnhandled(t);
  let asked = 0;
  const w = await runWaker(t, {
    getBots: () => {
      asked += 1;
      return gate.promise;
    },
    deliver: async () => DELIVERED,
    onError: () => {
      throw new Error('the callback broke');
    },
  });
  await waitFor(() => asked === 1, { what: 'getBots to be called' });
  const { promise } = stopping(w.waker);
  gate.reject(new Error('aborted'));
  await within(promise, 5000, 'stop()');
  await sleep(50);
  assert.deepEqual(unhandled, []);
});

// ------------------------------------------------------------ the mailroom, in this process

// startOrcaMailroom over a store in which two notices for kb wait.
async function mailroom(t, { sleepSeconds = 0, orca, openTerminal, closeTerminal } = {}) {
  const term = terminals(t);
  const s = scratch(t, 'issue147-stop-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const made = await ctx.seed(NOTICES.slice(0, 2), { now: base + 1000 });
  ctx.lease.release();
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: OK, sleepSeconds });
  const ps = psOf([botHome(kb.path, 'kb', [ownChat(HOME_S), ownChat(OWN_S)])]);
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const logged = logRecorder();
  const errors = [];
  const unhandled = trackUnhandled(t);
  const running = await startOrcaMailroom({
    home,
    orcaBin: fake.bin,
    orca: orca ?? (async () => structuredClone(ps)),
    openTerminal: openTerminal ?? term.openTerminal,
    closeTerminal: closeTerminal ? (id) => closeTerminal(id, { term, check }) : term.closeTerminal,
    pubsub: google.client('orca'), tokens: TOKENS, certs, mailroom: { ...FAST, onError: (e) => errors.push(e.message) },
    wakeEveryMs: 20, botsEveryMs: 50, deliverTimeoutMs: LIMIT, log: logged.log,
  });
  let stopped = null;
  const stop = () => (stopped ??= running.stop());
  t.after(() => within(stop(), SOON, 'stop()').catch(() => {}));
  return {
    check, fake, term, made, logged, errors, unhandled, stop,
    mailDir: path.join(orcaDir(home), 'mail'),
    holdsLease: () => waitFor(() => leaseHolder(check) !== null, { timeoutMs: 10_000, what: 'the mailroom to take the lease' }),
  };
}

// After stop() has ended: nothing changes, throws or is logged any more.
async function assertQuiet(w) {
  const rows = snapshot(w.check);
  const lines = [...w.logged.lines];
  await sleep(500);
  assert.deepEqual(snapshot(w.check), rows, 'no row changes after stop()');
  assert.deepEqual(w.logged.lines, lines, 'nothing is logged after stop()');
  assert.deepEqual(w.errors, [], 'no mailroom error');
  assert.deepEqual(w.unhandled, [], 'nothing thrown');
}

test('stop() of the mailroom during a send ends the send and waits for it with the lease still held; then the lease is free, the claim kept, one line logged, and nothing more happens', POSIX, async (t) => {
  const holders = [];
  const w = await mailroom(t, {
    sleepSeconds: 60,
    closeTerminal: async (id, { term, check }) => {
      holders.push(leaseHolder(check));
      await term.closeTerminal(id);
      await sleep(100);
      holders.push(leaseHolder(check));
    },
  });
  await waitFor(() => w.fake.ran(), { timeoutMs: 20_000, what: 'the send to run' });
  const holder = leaseHolder(w.check);
  assert.notEqual(holder, null, 'set-up: the mailroom holds the lease');

  await within(w.stop(), SOON, 'stop()');
  assert.deepEqual(w.term.closed, ['term-1'], 'the terminal of the send is closed when stop() has ended');
  assert.deepEqual(holders, [holder, holder], 'while the round was ending, the lease was still held');
  assert.equal(leaseHolder(w.check), null, 'then it is free');
  assertOnlyFirstClaimed(w.check, w.made);
  assertOneLine(w.logged.lines, BODIES);
  assert.deepEqual(listTree(w.mailDir), [], 'no file left in the mail folder');
  assert.equal(w.term.opened.length, 1, 'one terminal in all');
  await assertQuiet(w);
});

test('stop() of the mailroom while a terminal never opens: it ends all the same, the claim is kept, and a terminal that opens after it changes nothing', POSIX, async (t) => {
  const open = deferred();
  const asked = [];
  const w = await mailroom(t, {
    openTerminal: (options) => {
      asked.push(options);
      return open.promise;
    },
    closeTerminal: async () => {},
  });
  await waitFor(() => asked.length === 1, { timeoutMs: 20_000, what: 'a terminal to be asked for' });
  await within(w.stop(), SOON, 'stop()');
  assert.equal(leaseHolder(w.check), null, 'the lease is free');
  assertOnlyFirstClaimed(w.check, w.made);
  assertOneLine(w.logged.lines, BODIES);
  assert.deepEqual(listTree(w.mailDir), [], 'no file left in the mail folder');
  open.resolve({ terminalId: 'term-late' });
  await assertQuiet(w);
  assert.equal(asked.length, 1);
});

test('stop() of the mailroom while Orca\'s list is being read ends that lookup by its signal; nothing is claimed or sent', POSIX, async (t) => {
  const signals = [];
  const release = deferred();
  t.after(() => release.reject(new Error('the test ended')));
  const w = await mailroom(t, {
    // As orcaRunner: it answers only when its signal is aborted, by rejecting.
    orca: (args, { signal } = {}) => {
      signals.push(signal);
      return new Promise((resolve, reject) => {
        release.promise.catch(reject);
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  });
  await w.holdsLease();
  await waitFor(() => signals.length === 1, { what: 'Orca to be asked' });
  assert.ok(signals[0] instanceof AbortSignal, 'the lookup has a signal');
  await within(w.stop(), SOON, 'stop()');
  assert.equal(signals[0].aborted, true, 'which is aborted');
  assert.equal(leaseHolder(w.check), null, 'the lease is free');
  assert.deepEqual(announcedRows(w.check), [], 'nothing claimed');
  assert.deepEqual(w.term.opened, [], 'nothing sent');
  await assertQuiet(w);
});

// ------------------------------------------------------------ the mailroom as a child process

// A home with kb, two waiting notices, and on PATH a fake orca (its send says
// that it runs and then waits, at least a minute or until finishSend(), after
// which it says delivered) and a gcloud that fails.
async function childWorld(t) {
  const term = terminals(t);
  const s = scratch(t, 'issue147-child-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const made = await ctx.seed(NOTICES.slice(0, 2), { now: Date.now() });
  ctx.lease.release();
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const bin = path.join(s.dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ps.json'), JSON.stringify(psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])])));
  fs.writeFileSync(path.join(bin, 'ok.json'), OK);
  const script = (name, lines) => {
    fs.writeFileSync(path.join(bin, name), ['#!/bin/sh', ...lines, ''].join('\n'));
    fs.chmodSync(path.join(bin, name), 0o755);
  };
  script(ORCA_COMMAND, [
    `d='${bin}'`,
    'case "$1" in',
    '  worktree) cat "$d/ps.json"; exit 0 ;;',
    '  orchestration)',
    '    echo run >> "$d/sends"',
    '    i=0',
    '    while [ ! -f "$d/finish" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i + 1)); done',
    '    [ -f "$d/finish" ] && cat "$d/ok.json"',
    '    exit 0 ;;',
    'esac',
    'echo \'{"ok":false,"error":{"code":"unknown"}}\'',
    'exit 1',
  ]);
  script('gcloud', ['echo "gcloud: not in this test" >&2', 'exit 1']);
  const sends = () => (fs.existsSync(path.join(bin, 'sends')) ? fs.readFileSync(path.join(bin, 'sends'), 'utf8').split('\n').filter(Boolean).length : 0);
  return {
    s, home, kb, made, check, term, sends,
    finishSend: () => fs.writeFileSync(path.join(bin, 'finish'), ''),
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TZ: 'UTC' },
    mailDir: path.join(orcaDir(home), 'mail'),
  };
}

// The real bin/mailroom.js as a child. onRequest(request, answer) plays the
// worker: it sees each request and may answer it. What the child says for the
// status bar item (op `status`, since 2026-12-23) is no part of a send, and it
// waits for no answer: it is left out here.
function startChild(t, w, onRequest) {
  const child = spawn(process.execPath, [path.join(pluginDir, 'bin', 'mailroom.js')], { cwd: w.s.dir, env: w.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = { child, requests: [], stderr: '' };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { out.stderr += d; });
  child.stdin.on('error', () => {}); // an answer to a child that has gone
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  w.s.onCleanup(() => child.kill('SIGKILL')); // before its home goes; nothing when it has ended
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const request = JSON.parse(line);
    if (request.op === 'status') return;
    out.requests.push(request);
    onRequest(request, (reply) => {
      if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.write(JSON.stringify({ id: request.id, ...reply }) + '\n');
    });
  });
  out.asked = (op) => waitFor(() => out.requests.find((r) => r.op === op), { timeoutMs: 25_000, what: `an ${op} request from the child` }).catch((error) => {
    error.message += `\nstderr: ${out.stderr.slice(0, 2000)}`;
    throw error;
  });
  out.exit = () => within(closed, 20_000, 'the child to exit by itself');
  return out;
}

// What the child leaves behind when it ended a send and exited by itself.
function assertChildLeft(w, exit, stderr = '(not read)') {
  assert.deepEqual(exit, { code: 0, signal: null }, `it exits by itself, well: ${stderr.slice(0, 2000)}`);
  assert.equal(leaseHolder(w.check), null, 'the lease is released');
  assertOnlyFirstClaimed(w.check, w.made);
  assert.deepEqual(listTree(w.mailDir), [], 'nothing left in the mail folder');
}

function assertChildEnded(w, stderr, exit) {
  assertChildLeft(w, exit, stderr);
  const lines = stderr.split('\n').filter((line) => line.trim() !== '');
  assert.equal(lines.filter((line) => line.includes(w.made[0].id)).length, 1, `one line about the notice whose send was ended: ${stderr}`);
  assert.equal(lines.filter((line) => line.includes(w.made[1].id)).length, 0, 'none about the next notice');
  for (const body of BODIES) assert.ok(!stderr.includes(body), 'no notice text in the log');
  assert.doesNotMatch(stderr, /database is (not open|closed)|not open/i, 'nothing about a closed database');
}

// The worker's part while it runs: terminals open and close, each is answered.
const playWorker = (w) => async (request, answer) => {
  if (request.op === 'open') answer({ ok: true, ...(await w.term.openTerminal(request)) });
  if (request.op === 'close') {
    await w.term.closeTerminal(request.terminalId);
    answer({ ok: true });
  }
};

test('the mailroom child on SIGTERM during a send: it has the terminal closed, releases the lease, keeps the claim and exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, playWorker(w));
  await run.asked('open');
  await waitFor(() => w.sends() === 1, { timeoutMs: 20_000, what: 'the send to run' });
  run.child.kill('SIGTERM');
  const exit = await run.exit();
  assertChildEnded(w, run.stderr, exit);
  assert.deepEqual(run.requests.map((r) => [r.op, r.terminalId]), [['open', undefined], ['close', 'term-1']], 'one terminal, opened and closed');
  assert.equal(w.sends(), 1, 'sent once');
});

test('the mailroom child on SIGTERM before its open is answered: the terminal that opens then is closed, and it exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, (request, answer) => {
    if (request.op === 'close') answer({ ok: true });
  });
  const open = await run.asked('open');
  run.child.kill('SIGTERM');
  await sleep(100);
  run.child.stdin.write(JSON.stringify({ id: open.id, ok: true, terminalId: 'term-late' }) + '\n');
  const exit = await run.exit();
  assertChildEnded(w, run.stderr, exit);
  assert.deepEqual(run.requests.map((r) => [r.op, r.terminalId]), [['open', undefined], ['close', 'term-late']]);
});

test('the mailroom child when its standard input ends during a send, so no answer can come any more: it releases the lease, keeps the claim and exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, playWorker(w));
  await run.asked('open');
  await waitFor(() => w.sends() === 1, { timeoutMs: 20_000, what: 'the send to run' });
  run.child.stdin.end();
  const exit = await run.exit();
  assertChildEnded(w, run.stderr, exit);
  assert.equal(w.sends(), 1, 'sent once');
});

test('the mailroom child when its standard input ends before its open is answered: it releases the lease, keeps the claim and exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, () => {});
  await run.asked('open');
  run.child.stdin.end();
  const exit = await run.exit();
  assertChildEnded(w, run.stderr, exit);
  assert.equal(run.requests.filter((r) => r.op === 'open').length, 1, 'no second terminal');
});

// Closes the parent's ends of the child's pipes in one turn, as the end of the
// worker's process does: the child's input ends, and what it writes then has
// no reader.
function closePipes(child, names) {
  for (const name of names) child[name].destroy();
}

test('the mailroom child when all its pipes close at once during a send: it releases the lease, keeps the claim, leaves no file and exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, playWorker(w));
  await run.asked('open');
  await waitFor(() => w.sends() === 1, { timeoutMs: 20_000, what: 'the send to run' });
  await sleep(300); // past the answer to open, so the child knows its terminal
  closePipes(run.child, ['stdin', 'stdout', 'stderr']);
  assertChildLeft(w, await run.exit());
  assert.equal(w.sends(), 1, 'sent once');
});

test('the mailroom child when all its pipes close at once before its open is answered: the claim is kept (never "failed"), the lease is released, no file is left, and it exits 0', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, () => {});
  await run.asked('open');
  closePipes(run.child, ['stdin', 'stdout', 'stderr']);
  assertChildLeft(w, await run.exit());
  assert.equal(run.requests.length, 1, 'the open was its only request');
});

for (const during of ['a send', 'an open that is not answered']) {
  test(`the mailroom child when only its standard input and output close, during ${during}: the same, and its one log line comes on standard error`, POSIX, async (t) => {
    const w = await childWorld(t);
    const run = startChild(t, w, during === 'a send' ? playWorker(w) : () => {});
    await run.asked('open');
    if (during === 'a send') {
      await waitFor(() => w.sends() === 1, { timeoutMs: 20_000, what: 'the send to run' });
      await sleep(300); // past the answer to open, so the child knows its terminal
    }
    closePipes(run.child, ['stdin', 'stdout']);
    const exit = await run.exit();
    assertChildEnded(w, run.stderr, exit);
    assert.doesNotMatch(run.stderr, /EPIPE/, 'a pipe with no reader is no error to tell');
  });
}

// The two closes need not arrive together: here the child's input stays open,
// so only a write that fails tells it that its worker is gone.
test('the mailroom child whose standard output has lost its reader while its input is still open: once a write fails it stops and exits 0 by itself, the notice of the ended send reads as read, and the next one is not tried', POSIX, async (t) => {
  const w = await childWorld(t);
  const run = startChild(t, w, playWorker(w));
  await run.asked('open');
  await waitFor(() => w.sends() === 1, { timeoutMs: 20_000, what: 'the send to run' });
  await sleep(300); // past the answer to open, so the child knows its terminal
  closePipes(run.child, ['stdout']);
  w.finishSend(); // the child then asks for the close of its terminal
  const exit = await run.exit();
  assert.deepEqual(exit, { code: 0, signal: null }, `it exits by itself, well: ${run.stderr.slice(0, 2000)}`);
  assert.equal(run.child.stdin.writableEnded, false, 'set-up: the test never ended its input');
  assert.equal(leaseHolder(w.check), null, 'the lease is released');
  assert.deepEqual(listTree(w.mailDir), [], 'nothing left in the mail folder');

  const [first, second] = w.made;
  assert.equal(messageState(w.check, first.id), 'read', 'Orca had accepted the first mail');
  assert.equal(w.sends(), 1, 'the second was not sent');
  assert.equal(messageState(w.check, second.id), 'unread');
  assert.equal(attempts(w.check, second.id), 0, 'it has no attempt, so the next mailroom sends it');
  assert.equal(announcedRows(w.check).some((r) => r.message_id === second.id), false, 'and no claim');
});

// ------------------------------------------------------------ the worker's channel, in this process

// main() of bin/mailroom.js over an input and an output of the test, which
// plays the worker. writes holds every chunk that main wrote to its output.
async function mainWorld(t, { sleepSeconds }) {
  const term = terminals(t);
  const s = scratch(t, 'issue147-main-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const made = await ctx.seed(NOTICES.slice(0, 2), { now: Date.now() });
  ctx.lease.release();
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: OK, sleepSeconds });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const input = new PassThrough();
  const output = new PassThrough();
  const writes = [];
  const write = output.write.bind(output);
  output.write = (chunk, ...rest) => {
    writes.push(String(chunk));
    return write(chunk, ...rest);
  };
  const requests = () => writes.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const ended = follow(mailroomMain({
    home, input, output, orcaBin: fake.bin, tokens: TOKENS, certs,
    orca: async () => psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]),
    makePubSub: () => google.client('orca'),
  }));
  t.after(async () => {
    t.mock.timers.reset();
    input.end();
    await waitFor(() => ended.settled, { timeoutMs: SOON, what: 'main to end' }).catch(() => {});
  });
  // The worker opens the terminal that is asked for.
  const open = await waitFor(() => requests().find((r) => r.op === 'open'), { timeoutMs: 20_000, what: 'an open request' });
  input.write(JSON.stringify({ id: open.id, ok: true, ...(await term.openTerminal(open)) }) + '\n');
  return {
    check, made, fake, writes, requests, ended,
    mailDir: path.join(orcaDir(home), 'mail'),
    closeChannel() {
      input.end();
      output.destroy();
    },
  };
}
const AT_ONCE = 1500; // well under STOP_MS, on the clock that the test moves

test('the worker\'s channel, once closed, fails a close at once and writes nothing: the mailroom ends without waiting STOP_MS for it', POSIX, async (t) => {
  const w = await mainWorld(t, { sleepSeconds: 60 });
  await waitFor(() => w.fake.ran(), { timeoutMs: 15_000, what: 'the send to run' });
  await sleep(300); // past the answer to open
  const written = w.writes.length;
  const clock = heldClock(t);
  w.closeChannel();
  await clock.elapses(w.ended, AT_ONCE);
  assert.equal(w.writes.length, written, 'nothing is written to a closed channel');
  assert.ok(w.ended.settled, 'the mailroom ends soon');
  assert.equal(w.ended.error, undefined);
  assert.equal(leaseHolder(w.check), null, 'the lease is released');
  assertOnlyFirstClaimed(w.check, w.made);
  assert.deepEqual(listTree(w.mailDir), [], 'nothing left in the mail folder');
});

test('a close request that waits for its answer when the worker\'s channel closes fails at once: the mailroom ends without waiting STOP_MS, and the outcome of the send stands', POSIX, async (t) => {
  const w = await mainWorld(t, { sleepSeconds: 0 });
  await waitFor(() => w.requests().some((r) => r.op === 'close'), { timeoutMs: 20_000, what: 'the close request after the send' });
  const clock = heldClock(t);
  w.closeChannel();
  await clock.elapses(w.ended, AT_ONCE);
  assert.ok(w.ended.settled, 'the mailroom ends soon');
  assert.equal(w.ended.error, undefined);
  assert.equal(leaseHolder(w.check), null, 'the lease is released');
  assert.equal(messageState(w.check, w.made[0].id), 'read', 'the send had been accepted: read');
  assert.equal(messageState(w.check, w.made[1].id), 'unread', 'the next notice is not tried');
  assert.equal(attempts(w.check, w.made[1].id), 0);
  assert.deepEqual(listTree(w.mailDir), [], 'nothing left in the mail folder');
});

// ------------------------------------------------------------ the worker

// startWorker over a child stand-in that does not end by itself on SIGTERM.
function workerWorld(t, host) {
  const s = scratch(t, 'issue147-worker-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(orcaDir(home), { recursive: true });
  fs.writeFileSync(path.join(orcaDir(home), 'node-path'), `${process.execPath}\n`);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 4242, exitCode: null, signalCode: null, kills: [],
  });
  let written = '';
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', (d) => { written += d; });
  child.kill = (signal = 'SIGTERM') => {
    child.kills.push(signal);
    if (signal === 'SIGKILL') child.end(null, signal);
    return true;
  };
  child.end = (code, signal) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  child.answer = (id) => written.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((a) => a.id === id);
  let spawned = 0;
  const worker = startWorker({
    host, home, restartMs: 50,
    spawn: () => {
      spawned += 1;
      return child;
    },
  });
  t.after(async () => {
    child.end(null, 'SIGKILL');
    await worker.stop();
  });
  return { child, worker, spawned: () => spawned };
}

test('the worker\'s stop() leaves the child\'s standard input open until the child has closed, so its open and close are still answered', { timeout: 30_000 }, async (t) => {
  const BOT = '/Users/someone/.orca/bots/kb';
  const calls = [];
  const opening = deferred();
  const w = workerWorld(t, {
    async call(method, params) {
      calls.push([method, params.terminalId]);
      if (method === 'workspace.list') return { workspaces: [{ id: 'ws-kb', kind: 'folder', path: BOT }] };
      if (method === 'terminal.create') return opening.promise;
      return {};
    },
  });
  w.child.stdout.write(JSON.stringify({ id: 1, op: 'open', path: BOT, title: 'Heyfleet', command: 'true' }) + '\n');
  await waitFor(() => calls.some(([m]) => m === 'terminal.create'), { what: 'the worker to open the terminal' });

  const { promise, seen } = stopping(w.worker);
  await waitFor(() => w.child.kills.length > 0, { what: 'the child to be told to stop' });
  assert.deepEqual(w.child.kills, ['SIGTERM']);
  assert.equal(w.child.stdin.writableEnded, false, 'its standard input stays open');
  opening.resolve({ terminalId: 'term-9' });
  assert.deepEqual(await waitFor(() => w.child.answer(1), { what: 'the answer to open' }), { id: 1, ok: true, terminalId: 'term-9' });
  w.child.stdout.write(JSON.stringify({ id: 2, op: 'close', terminalId: 'term-9' }) + '\n');
  assert.deepEqual(await waitFor(() => w.child.answer(2), { what: 'the answer to close' }), { id: 2, ok: true });
  assert.deepEqual(calls.at(-1), ['terminal.close', 'term-9']);
  assert.equal(w.child.stdin.writableEnded, false, 'still open');
  assert.equal(seen.settled, false, 'stop() waits for the child');
  w.child.end(0, null);
  await within(promise, 5000, 'stop()');
  assert.deepEqual(w.child.kills, ['SIGTERM'], 'no kill was needed');
  await sleep(200);
  assert.equal(w.spawned(), 1, 'no other child');
});

test('the worker\'s stop() still kills a child that does not end, after 6 s and not before', { timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = workerWorld(t, { call: async () => ({}) });
  const seen = follow(w.worker.stop());
  await realSleep(50);
  assert.deepEqual(w.child.kills, ['SIGTERM']);
  t.mock.timers.tick(5999);
  await realSleep(20);
  assert.deepEqual(w.child.kills, ['SIGTERM'], 'not before 6 s');
  assert.equal(seen.settled, false);
  t.mock.timers.tick(1);
  await realSleep(50);
  assert.deepEqual(w.child.kills, ['SIGTERM', 'SIGKILL']);
  assert.equal(seen.settled, true, 'and stop() ends');
});

test('the worker and the real mailroom child: stop() during a send has Orca close its terminal, and the child exits by itself', POSIX, async (t) => {
  const w = await childWorld(t);
  fs.writeFileSync(path.join(orcaDir(w.home), 'node-path'), `${process.execPath}\n`);
  const children = [];
  const logs = [];
  const worker = startWorker({
    home: w.home,
    host: {
      async call(method, params) {
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws-kb', kind: 'folder', path: w.kb.path }] };
        if (method === 'terminal.create') return w.term.openTerminal({ path: w.kb.path, title: params.title, command: params.command });
        if (method === 'terminal.close') return w.term.closeTerminal(params.terminalId);
        throw new Error(`no stand-in for ${method}`);
      },
    },
    // The real child, on the scratch home and with the fake orca and gcloud.
    spawn: (node, args, options) => {
      const child = spawn(node, args, { ...options, env: w.env });
      child.gone = new Promise((resolve) => child.once('close', resolve));
      children.push(child);
      w.s.onCleanup(() => child.kill('SIGKILL')); // before its home goes; nothing when it has ended
      return child;
    },
    log: (line) => logs.push(line),
  });
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await child.gone;
    }
    await worker.stop();
  });
  await waitFor(() => w.sends() === 1, { timeoutMs: 30_000, what: 'the send to run' });
  await within(worker.stop(), 20_000, 'the worker to stop');
  assert.deepEqual(w.term.closed, ['term-1'], 'Orca closed the terminal of the send');
  assert.equal(children.length, 1, 'one child in all');
  assertChildEnded(w, logs.join('\n'), { code: children[0].exitCode, signal: children[0].signalCode });
});
