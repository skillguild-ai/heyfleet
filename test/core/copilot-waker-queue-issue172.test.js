// Tests that a wake for a Copilot chat that is in a turn comes into
// that turn. core/copilot-waker.js: copilotSend, and wakeDue / startWaker with it.
//
// Requirement: openspec/specs/harness-plugins/spec.md (requirement "Copilot
// plugin in the desktop app only", scenarios "Notice for a chat in a turn" and
// "The line cannot be moved into the turn"). After a `session send` that ended
// with exit 0:
//   1. `session queue <chat> --json` is read once;
//   2. our item is the last one with kind "message" and exactly our text;
//   3. `session queue send-now <chat> <id> --json` moves that one item, once.
// Whatever 1 to 3 give, the answer of the send stays true.
//
// run is a stand-in, or starts Node itself as a harmless child: no test runs
// the GitHub Copilot app or its `github`.
//
// No real time decides a result (2027-01-01). A step that takes time waits on
// an explicit event (underWay: the test ends it). A look for something that
// must not have happened yet, or that must have happened by now, comes after
// idle(): the promise steps that are due, and a few minutes on the mocked
// clock (node:test mock.timers, setTimeout and setInterval), so that a step
// the code under test puts off on a timer of its own shows too. A real child
// must be up after the promise steps alone, with no tick. A test awaits only
// what it has seen is sure to settle, so no break makes it hang. The real
// children are set out above their tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { promisify } from 'node:util';
import * as waker from '../../core/copilot-waker.js';
import { attemptCount } from '../../core/notices.js';
import { scratch } from './helpers/procs.js';
import { T0, MINUTE } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { APP, runRecorder, exitError, spawnError, timeoutError, claimedIds, logRecorder } from '../plugins/copilot/waker-helpers.js';

const { copilotSend, wakeDue, startWaker } = waker;

// wakeRecords is new (2026-12-28), looked up when it is called, so that a
// missing export fails the test that needs it, by name. Only the record's
// notices, the time its send ended and whether it is pending are compared.
const kept = (store, chat) => {
  assert.equal(typeof waker.wakeRecords, 'function', 'copilot-waker.js exports wakeRecords');
  return waker.wakeRecords(store, chat).map((r) => ({
    ids: [...r.ids].sort(), ...(r.at === undefined ? {} : { at: r.at }), ...(r.pending ? { pending: true } : {}),
  }));
};

const realExecFile = promisify(execFile);
const T = { timeout: 30_000 };
const NOW = T0 + 5 * MINUTE;
const CHAT = '1a2b3c4d-1111-4222-8333-944445555666';

const line = (bot, n) =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;
const OURS = line('kq', 1);

const SEND = (message = OURS, chat = CHAT) => ['session', 'send', chat, message];
const READ = (chat = CHAT) => ['session', 'queue', chat, '--json'];
const MOVE = (id, chat = CHAT) => ['session', 'queue', 'send-now', chat, id, '--json'];

const item = (id, text, more = {}) => ({ id, display_text: text, kind: 'message', source: 'user', ...more });
const out = (stdout) => ({ stdout, stderr: '' });
const json = (value) => out(`${JSON.stringify(value, null, 2)}\n`);
const listing = (...items) => json({ items, steering: [] });
const MOVED = json({ outcome: { changed: true, steered: true }, items: [] });

const maxBufferError = () =>
  Object.assign(new RangeError('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });

// A stand-in for the app's program: one answer for each of its three commands
// (a function, called for each run). Any other command is recorded and fails.
function app({ send = async () => out(''), queue = async () => listing(), move = async () => MOVED } = {}) {
  const { runs, run } = runRecorder((file, args, options) => {
    if (args[0] === 'session' && args[1] === 'send') return send(file, args, options);
    if (args[0] === 'session' && args[1] === 'queue' && args[2] === 'send-now') return move(file, args, options);
    if (args[0] === 'session' && args[1] === 'queue') return queue(file, args, options);
    return Promise.reject(exitError(2, `unknown command: ${args.join(' ')}`));
  });
  return { runs, run, args: () => runs.map(([, args]) => args) };
}

// A run under way with a child: kill only records the signal; the child ends
// when the test says so, as a killed one (killed()) or with an answer (end()).
function underWay() {
  const kills = [];
  let resolve;
  let reject;
  const pending = new Promise((yes, no) => { resolve = yes; reject = no; });
  pending.child = { kill: (signal) => { kills.push(signal); return true; } };
  let entered;
  const started = new Promise((yes) => { entered = yes; });
  return {
    kills,
    started,
    run: () => { entered(); return pending; },
    end: resolve,
    killed: () => reject(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null, stdout: '', stderr: '' })),
  };
}

// Waits for `started`; fails at once when the send ends without it.
const before = (sent, started, what) =>
  Promise.race([
    started,
    sent.then((answer) => assert.fail(`the send ended (${JSON.stringify(answer)}) before ${what}`)),
  ]);

const abortListeners = (signal) => getEventListeners(signal, 'abort').length;

// Lets the promise callbacks that are already due run, and nothing else
// (setImmediate is not mocked where mock.timers is used here).
const settled = () => new Promise((resolve) => setImmediate(resolve));

// setTimeout and setInterval on a clock that moves only on tick. A case with a
// store holds them before it sets the store up: the store's lease starts its
// renewal timer when it is taken, and node:test puts the real timers back only
// after the after hooks have released that lease, so the timer must be made
// and cleared on the same mocked clock, or a real one stays live (2027-01-01).
const holdTimers = (t) => t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

// All that the code under test can do by itself now, with no event from the
// test: the promise steps that are due, then, a few times over, a minute on
// the mocked clock (holdTimers first) and the promise steps that those timers
// lead to. Each step of copilotSend may put off the next on a timer of its
// own; the count bounds it, not a clock. With done(), it stops as soon as
// done() is true, so that no tick comes after that: a delay that the code adds
// later then never ends (2027-01-01).
async function idle(t, done = () => false) {
  await settled();
  for (let i = 0; i < 4 && !done(); i += 1) {
    t.mock.timers.tick(MINUTE);
    await settled();
  }
}

// The promise steps that are due, over a few setImmediate turns, with no tick:
// it stops as soon as done() is true. What copilotSend does before a step's
// child starts is promise steps only, so the child must be up after this; a
// wait on a timer before the launch then fails the assertion that follows,
// at once (2027-01-01).
async function promiseSteps(done) {
  for (let i = 0; i < 3 && !done(); i += 1) await settled();
}

// ============================================================ the move

test('after a send that ended well, the chat\'s queue is read once and our one item is moved into the turn by its id, once', async () => {
  const a = app({ queue: async () => listing(item('2', OURS)) });
  assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), true);
  assert.deepEqual(a.args(), [SEND(), READ(), MOVE('2')]);
  assert.deepEqual(a.runs.map(([file]) => file), [APP, APP, APP], 'only the app\'s own program');
});

test('the queue read and the move get the options of the send: no shell, the same time limit, SIGKILL', async () => {
  for (const [given, timeout] of [[{ timeoutMs: 1234 }, 1234], [{}, 15000]]) {
    const a = app({ queue: async () => listing(item('2', OURS)) });
    assert.equal(await copilotSend(APP, { run: a.run, ...given })(CHAT, OURS), true);
    assert.equal(a.runs.length, 3);
    for (const [, args, options] of a.runs) {
      const what = args.slice(0, 3).join(' ');
      assert.equal(options.shell, false, what);
      assert.equal(options.timeout, timeout, what);
      assert.equal(options.killSignal, 'SIGKILL', what);
      assert.deepEqual(options, a.runs[0][2], `${what}: as for the send`);
    }
  }
});

test('the queue is not read before the send has ended, and nothing is moved before the queue is read', async (t) => {
  holdTimers(t);
  const send = underWay();
  const queue = underWay();
  const a = app({ send: send.run, queue: queue.run });
  let answer = 'pending';
  copilotSend(APP, { run: a.run })(CHAT, OURS).then((value) => (answer = value));
  await idle(t);
  assert.deepEqual(a.args(), [SEND()]);
  send.end(out(''));
  await idle(t);
  assert.deepEqual(a.args(), [SEND(), READ()]);
  assert.equal(answer, 'pending', 'the send waits for the queue read');
  queue.end(listing(item('2', OURS)));
  await idle(t);
  assert.equal(answer, true);
  assert.deepEqual(a.args(), [SEND(), READ(), MOVE('2')]);
});

test('a user\'s own messages before and after ours stay in the queue: only our id is named', async () => {
  const a = app({
    queue: async () => listing(
      item('1', 'please also run the tests'),
      item('2', `Why did I get this? "${OURS}"`),
      item('3', OURS),
      item('4', `${OURS} And then stop.`),
      item('5', 'one more thing'),
    ),
  });
  assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), true);
  assert.deepEqual(a.args(), [SEND(), READ(), MOVE('3')]);
});

test('of more than one item with our exact text, only the last in the list is moved, whatever the ids', async () => {
  const lists = [
    [[item('2', OURS), item('3', 'mine'), item('5', OURS), item('7', 'mine too')], '5'],
    [[item('9', OURS), item('3', OURS)], '3'],
    [[item('2', OURS), item('4', OURS, { kind: 'command' })], '2'],
  ];
  for (const [items, id] of lists) {
    const a = app({ queue: async () => listing(...items) });
    assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), true);
    assert.deepEqual(a.args(), [SEND(), READ(), MOVE(id)], JSON.stringify(items.map((i) => i.id)));
  }
});

test('an older wake with another count is not ours: the line just sent is moved, the older one stays', async () => {
  const now = line('kq', 2);
  const a = app({ queue: async () => listing(item('2', OURS), item('3', now), item('4', line('kq', 12))) });
  assert.equal(await copilotSend(APP, { run: a.run })(CHAT, now), true);
  assert.deepEqual(a.args(), [SEND(now), READ(), MOVE('3')]);
});

test('no item with exactly our text and kind message: nothing is moved', async (t) => {
  const cases = [
    ['an empty list (an idle chat)', []],
    ['only the user\'s messages', [item('1', 'hello'), item('2', 'and this')]],
    ['our line with text after it', [item('1', `${OURS} Thanks.`)]],
    ['our line with text before it', [item('1', `See: ${OURS}`)]],
    ['our line with white space around it', [item('1', `${OURS} `), item('2', `\n${OURS}`), item('3', `${OURS}\n`)]],
    ['our line in another case', [item('1', OURS.toUpperCase())]],
    ['a part of our line', [item('1', 'heyfleet: 1 unread for kq.')]],
    ['our line for another name', [item('1', line('kq-2', 1))]],
    ['an empty text', [item('1', '')]],
    ['our text with another kind', [item('1', OURS, { kind: 'command' }), item('2', OURS, { kind: 'Message' }), item('3', OURS, { kind: null })]],
    ['our text with no kind', [{ id: '1', display_text: OURS, source: 'user' }]],
    ['our text in another field', [item('1', 'hello', { text: OURS, prompt: OURS })]],
    ['our text in a list', [item('1', [OURS])]],
  ];
  for (const [what, items] of cases) {
    await t.test(what, async () => {
      const a = app({ queue: async () => listing(...items) });
      assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), true);
      assert.deepEqual(a.args(), [SEND(), READ()]);
    });
  }
});

test('an id is used only when it is a safe argument: a string, not empty, no leading -', async (t) => {
  for (const id of ['', '-', '-2', '--help', 2, 0, null, undefined, true, ['2'], { id: '2' }]) {
    await t.test(`refused: ${JSON.stringify(id) ?? 'undefined'}`, async () => {
      const a = app({ queue: async () => listing(item(id, OURS)) });
      assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), true);
      assert.deepEqual(a.args(), [SEND(), READ()]);
    });
  }
  for (const id of ['0', '17', 'x-', '6f0c-1a', '$HOME; x']) {
    await t.test(`used as it is: ${JSON.stringify(id)}`, async () => {
      const a = app({ queue: async () => listing(item(id, OURS)) });
      assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), true);
      assert.deepEqual(a.args(), [SEND(), READ(), MOVE(id)]);
    });
  }
});

// ============================================================ nothing after the send changes its answer

// Ways a run fails, whichever step it is.
const failures = [
  ['exit 1, not found: live session', async () => { throw exitError(1, `not found: live session ${CHAT}\n`); }],
  ['exit 2 (an app without this command)', async () => { throw exitError(2, 'unknown command\n'); }],
  ['a time-out', async () => { throw timeoutError(); }],
  ['the output limit', async () => { throw maxBufferError(); }],
  ['a spawn error', async () => { throw spawnError(); }],
  ['a throw at once', () => { throw new Error('boom'); }],
  ['a rejection with no reason', () => Promise.reject()],
];

test('a queue read that fails: the send still gives true, nothing is moved, nothing is tried twice', async (t) => {
  const cases = [
    ...failures,
    ['exit 1 with a good list on stdout', async () => {
      throw Object.assign(exitError(1), { stdout: listing(item('2', OURS)).stdout });
    }],
  ];
  for (const [what, queue] of cases) {
    await t.test(what, async () => {
      const a = app({ queue });
      assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), true);
      assert.deepEqual(a.args(), [SEND(), READ()]);
    });
  }
});

test('a queue answer of another shape: the send still gives true and nothing is moved', async (t) => {
  const ours = item('2', OURS);
  const cases = [
    ['no answer at all', undefined],
    ['null for an answer', null],
    ['no stdout', { stderr: '' }],
    ['stdout null', out(null)],
    ['stdout empty', out('')],
    ['no JSON', out('No queued messages.\n')],
    ['JSON cut off', out(listing(ours).stdout.slice(0, -5))],
    ['null', json(null)],
    ['a number', json(7)],
    ['a string', json(OURS)],
    ['a bare list', json([ours])],
    ['no items', json({ queue: [ours] })],
    ['items null', json({ items: null })],
    ['items an object', json({ items: { 0: ours, length: 1 } })],
    ['items one item', json({ items: ours })],
    ['items a string', json({ items: OURS })],
    ['items that are no objects', json({ items: [null, null, 7, OURS, []] })],
  ];
  for (const [what, answer] of cases) {
    await t.test(what, async () => {
      const a = app({ queue: async () => answer });
      assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), true);
      assert.deepEqual(a.args(), [SEND(), READ()]);
    });
  }
});

test('a move that fails or gives any other answer: the send still gives true, and the move is tried once', async (t) => {
  const cases = [
    ...failures,
    ['changed: false', async () => json({ outcome: { changed: false, steered: false } })],
    ['no answer at all', async () => undefined],
    ['no JSON', async () => out('ok')],
    ['null', async () => json(null)],
  ];
  for (const [what, move] of cases) {
    await t.test(what, async () => {
      const a = app({ queue: async () => listing(item('2', OURS)), move });
      assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), true);
      assert.deepEqual(a.args(), [SEND(), READ(), MOVE('2')]);
    });
  }
});

test('a failure after the send prints nothing', async (t) => {
  const printed = [];
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, name, (...args) => printed.push([name, ...args]));
  t.mock.method(process.stderr, 'write', (text) => { printed.push(['stderr', String(text)]); return true; });
  const bad = failures[0][1];
  const first = app({ queue: bad });
  const second = app({ queue: async () => listing(item('2', OURS)), move: bad });
  for (const a of [first, second]) await copilotSend(APP, { run: a.run })(CHAT, OURS);
  t.mock.restoreAll();
  assert.deepEqual([first.args().length, second.args().length], [2, 3], 'set-up: both failures happened');
  assert.deepEqual(printed, []);
});

test('after a send that failed or is uncertain, the queue is not read', async (t) => {
  const killed = Object.assign(new Error('Command failed'), { killed: false, signal: 'SIGTERM', code: null, stdout: '', stderr: '' });
  const cases = [
    ['exit 1', async () => { throw exitError(1, 'not found: session\n'); }, false],
    ['a spawn error', async () => { throw spawnError(); }, false],
    ['a throw at once', () => { throw new Error('boom'); }, false],
    ['a time-out', async () => { throw timeoutError(); }, 'unknown'],
    ['a signal', async () => { throw killed; }, 'unknown'],
    ['the output limit', async () => { throw maxBufferError(); }, 'unknown'],
  ];
  for (const [what, send, answer] of cases) {
    await t.test(what, async () => {
      const a = app({ send, queue: async () => listing(item('2', OURS)) });
      assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS), answer);
      assert.deepEqual(a.args(), [SEND()]);
    });
  }
});

// ============================================================ the abort signal

test('aborted when the send has just ended well: the queue is not read, the answer stays true', async () => {
  const stop = new AbortController();
  let end = null; // ends the send, when the test says so
  const a = app({
    send: () => {
      const ended = new Promise((resolve) => { end = resolve; }).then(() => out(''));
      ended.then(() => stop.abort()); // before the code under test sees the end
      return ended;
    },
    queue: async () => listing(item('2', OURS)),
  });
  const sent = copilotSend(APP, { run: a.run })(CHAT, OURS, { signal: stop.signal });
  await settled();
  assert.equal(typeof end, 'function', 'set-up: the send ran');
  end();
  assert.equal(await sent, true);
  assert.deepEqual(a.args(), [SEND()]);
  assert.equal(abortListeners(stop.signal), 0);
});

test('aborted while the queue is read: its child gets SIGKILL, nothing is moved, and the send gives true only after the child has ended', T, async (t) => {
  holdTimers(t);
  const stop = new AbortController();
  const queue = underWay();
  const a = app({ queue: queue.run });
  let answer = 'pending';
  copilotSend(APP, { run: a.run })(CHAT, OURS, { signal: stop.signal }).then((value) => (answer = value));
  await idle(t, () => a.runs.length >= 2);
  assert.deepEqual(a.args(), [SEND(), READ()], 'set-up: the queue is being read');
  await idle(t);
  assert.deepEqual(queue.kills, [], 'not killed without an abort');
  stop.abort();
  await idle(t);
  assert.deepEqual(queue.kills, ['SIGKILL']);
  assert.equal(answer, 'pending', 'it waits for the end of its child');
  queue.killed();
  await settled();
  assert.equal(answer, true, 'the send gives true once its child has ended, with no further delay');
  assert.deepEqual(a.args(), [SEND(), READ()]);
  assert.equal(abortListeners(stop.signal), 0);
});

test('aborted while the queue is read, but the read still ends well (the kill came too late, or there is no child): nothing is moved', T, async (t) => {
  for (const child of [true, false]) {
    await t.test(child ? 'with a child' : 'with no child', async () => {
      const stop = new AbortController();
      const queue = underWay();
      const a = app({ queue: child ? queue.run : () => queue.run().then((value) => value) });
      const sent = copilotSend(APP, { run: a.run })(CHAT, OURS, { signal: stop.signal });
      await before(sent, queue.started, 'the queue was read');
      stop.abort();
      queue.end(listing(item('2', OURS)));
      assert.equal(await sent, true);
      assert.deepEqual(a.args(), [SEND(), READ()]);
      assert.equal(abortListeners(stop.signal), 0);
    });
  }
});

test('aborted while the item is moved: its child gets SIGKILL, and the send gives true only after the child has ended', T, async (t) => {
  holdTimers(t);
  const stop = new AbortController();
  const move = underWay();
  const a = app({ queue: async () => listing(item('2', OURS)), move: move.run });
  let answer = 'pending';
  copilotSend(APP, { run: a.run })(CHAT, OURS, { signal: stop.signal }).then((value) => (answer = value));
  await idle(t, () => a.runs.length >= 3);
  assert.deepEqual(a.args(), [SEND(), READ(), MOVE('2')], 'set-up: the item is being moved');
  await idle(t);
  assert.deepEqual(move.kills, [], 'not killed without an abort');
  stop.abort();
  await idle(t);
  assert.deepEqual(move.kills, ['SIGKILL']);
  assert.equal(answer, 'pending', 'it waits for the end of its child');
  move.killed();
  await settled();
  assert.equal(answer, true, 'the send gives true once its child has ended, with no further delay');
  assert.deepEqual(a.args(), [SEND(), READ(), MOVE('2')]);
  assert.equal(abortListeners(stop.signal), 0);
});

test('with a signal that is never aborted: the item is moved, and no abort listener stays on the signal, whatever the steps give', async (t) => {
  const fail = failures[0][1];
  const boom = () => { throw new Error('boom'); };
  const good = async () => listing(item('2', OURS));
  const cases = [
    ['all well', { queue: good }, 3],
    ['nothing of ours', {}, 2],
    ['the read fails', { queue: fail }, 2],
    ['the read throws at once', { queue: boom }, 2],
    ['the move fails', { queue: good, move: fail }, 3],
    ['the move throws at once', { queue: good, move: boom }, 3],
  ];
  for (const [what, steps, count] of cases) {
    await t.test(what, async () => {
      const stop = new AbortController();
      const a = app(steps);
      assert.equal(await copilotSend(APP, { run: a.run })(CHAT, OURS, { signal: stop.signal }), true);
      assert.equal(a.runs.length, count);
      assert.equal(abortListeners(stop.signal), 0);
    });
  }
});

// ============================================================ real children

// No real time decides these cases either (2027-01-01; the pattern of
// test/plugins/antigravity/waker-issue98.test.js). The step runs a real Node
// child through the real execFile with the options it was given. The child
// ignores SIGTERM, sets that trap first, then writes a ready file and stays
// alive on its open stdin, with no timer of its own: it never ends by itself.
// Right after the spawn the step holds this process's event loop until that
// file is there, so any kill comes after the trap is set. The options are
// checked before the child starts, so a wrong or missing timeout or killSignal
// fails on an assertion, not by hanging. The steps before the child are
// promise steps only, so the test lets those run, with no tick, and asserts
// that the child started before it awaits anything of it: a wait on a timer
// before the launch fails that assertion, and nothing awaits the call that
// waits (2027-01-01).
//
// The time limit is execFile's real one, at 1 ms. A real 1 ms timer set right
// after the spawn fires after execFile's own kill, and there the test asserts
// which signal that kill sent, before it awaits anything that a wrong signal
// (a SIGTERM that this child ignores) would leave pending; after such a failed
// assertion the test's after hook kills the child. An abort is looked at the
// same way, on the next setImmediate turn. setTimeout and setInterval are held
// on a mocked clock (it does not reach execFile's own timer), and no tick comes
// after the spawn: the send must give no answer before the child has closed,
// and must have given it one setImmediate turn after, so a delay added after
// the child ended never ends and fails that assertion.
// The abort cases use a time limit that no run reaches.

// A time limit that no run of this file reaches (ten times the longest test limit).
const NEVER_MS = 10 * 30_000;
// The real setTimeout, taken at load: the tests below mock the global one.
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
// comes in as the child's first argument. The ready file is written whole (a
// temp file renamed to it), so its existence means it is complete.
const IGNORE_SIGTERM = [
  "process.on('SIGTERM', () => {});",
  'process.stdin.resume();',
  "const fs = process.getBuiltinModule('node:fs');",
  'const ready = process.argv[1];',
  "fs.writeFileSync(ready + '.tmp', '');",
  "fs.renameSync(ready + '.tmp', ready);",
].join(' ');

// A signal as a name: child.kill() gets a name from copilotSend's own kill
// and a number from execFile's time limit; no signal at all is SIGTERM.
const signalName = (signal) =>
  typeof signal === 'number' ? Object.keys(os.constants.signals).find((name) => os.constants.signals[name] === signal) : signal ?? 'SIGTERM';

function assertRunOptions(options, timeoutMs) {
  assert.equal(options?.timeout, timeoutMs, `the child gets timeout: ${timeoutMs}`);
  assert.equal(options?.killSignal, 'SIGKILL', 'the child gets killSignal: SIGKILL');
  assert.equal(options?.shell, false, 'the child gets shell: false');
}

// A step as the real child above, for a copilotSend with time limit timeoutMs.
// kills: each signal sent to it, by name. error: an error thrown inside the
// step (copilotSend turns it into "the line may still wait", so the test
// throws it again). children: the child, once spawned; run returns only once
// it is up with its trap set. marked: the 1 ms timer after the spawn has fired
// (or the step threw). closed: the child's 'close' event (or the step threw).
// track(promise): the answer to watch, so that `answeredAtClose` says whether
// it had settled when the child closed.
function ignoringChild(t, dir, timeoutMs) {
  const readyFile = path.join(dir, 'child.ready');
  const rec = { children: [], kills: [], error: null, answer: null, answeredAtClose: null };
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
    try {
      assertRunOptions(options, timeoutMs);
      const pending = realExecFile(process.execPath, ['-e', IGNORE_SIGTERM, readyFile], options);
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
      holdLoopUntil(readyFile, 'the step');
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

// Asserts that the tracked answer (the send's, or stop()'s) had not settled
// when the child closed, and had one setImmediate turn after. The code's own
// steps after that event are promise steps only, and all promise steps run
// before the next setImmediate turn; a delay on the held clock does not.
async function assertSettlesOnClose(rec, what) {
  await rec.closed;
  if (rec.error) throw rec.error;
  assert.equal(rec.answeredAtClose, false, `${what} gives no answer before its child has ended`);
  await settled();
  assert.equal(rec.answer.settled, true, `${what} settles once the child has closed, with no further delay`);
}

const stepsWith = (step, child) =>
  step === 'queue'
    ? { steps: { queue: child.run }, args: [SEND(), READ()] }
    : { steps: { queue: async () => listing(item('2', OURS)), move: child.run }, args: [SEND(), READ(), MOVE('2')] };

test('a real child that ignores SIGTERM and never ends: the time limit ends the queue read, and the move, and the send gives true', T, async (t) => {
  for (const step of ['queue', 'move']) {
    await t.test(step, async (st) => {
      const s = scratch(st, 'issue172-child-');
      const child = ignoringChild(st, s.dir, 1);
      const { steps, args } = stepsWith(step, child);
      const a = app(steps);
      holdTimers(st);
      const sent = child.track(copilotSend(APP, { run: a.run, timeoutMs: 1 })(CHAT, OURS));
      await promiseSteps(() => child.children.length > 0 || child.error !== null);
      if (child.error) throw child.error;
      assert.equal(child.children.length, 1, `set-up: the ${step} step started its child`);
      await child.marked;
      assert.deepEqual(child.kills, ['SIGKILL'], 'the time limit killed the child, with SIGKILL');
      await assertSettlesOnClose(child, 'the send');
      assert.equal(await sent, true);
      assert.deepEqual(a.args(), args);
      assert.equal(child.children.length, 1);
      assert.equal(child.children[0].signalCode, 'SIGKILL', 'the child has ended, by SIGKILL');
    });
  }
});

test('a real child that ignores SIGTERM: an abort ends the queue read, and the move, long before the time limit, and the child is gone when the send gives true', T, async (t) => {
  for (const step of ['queue', 'move']) {
    await t.test(step, async (st) => {
      const s = scratch(st, 'issue172-child-');
      const child = ignoringChild(st, s.dir, NEVER_MS);
      const { steps, args } = stepsWith(step, child);
      const a = app(steps);
      const stop = new AbortController();
      holdTimers(st);
      const sent = child.track(copilotSend(APP, { run: a.run, timeoutMs: NEVER_MS })(CHAT, OURS, { signal: stop.signal }));
      await promiseSteps(() => child.children.length > 0 || child.error !== null);
      if (child.error) throw child.error;
      assert.equal(child.children.length, 1, `set-up: the ${step} child is up`);
      assert.deepEqual(child.kills, [], 'set-up: not killed before the abort');
      stop.abort();
      await settled();
      assert.deepEqual(child.kills, ['SIGKILL'], 'the abort killed the child, with SIGKILL');
      await assertSettlesOnClose(child, 'the send');
      assert.equal(await sent, true);
      assert.equal(child.children[0].signalCode, 'SIGKILL', 'the child has ended, by SIGKILL');
      assert.deepEqual(a.args(), args);
      assert.equal(abortListeners(stop.signal), 0);
    });
  }
});

// ============================================================ wakeDue

function world(t) {
  const s = scratch(t, 'issue172-wake-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  return {
    s,
    ctx,
    store: ctx.store,
    take: (chat, bot) => setIdentity(ctx.store, chat, bot, 'home'),
    attempts: (made, chat) => attemptCount(ctx.store, { messageId: made.id, chat, channel: 'send' }),
  };
}

test('wakeDue for a chat in a turn: the fixed line is sent and that line alone is moved; the user\'s message and an older wake stay', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  const made = await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: 'first secret body' },
    { n: 2, toBot: 'kq', wake: true, body: 'second secret body' },
  ]);
  const logged = logRecorder();
  const a = app({ queue: async () => listing(item('1', line('kq', 1)), item('2', 'my own message'), item('3', line('kq', 2)), item('4', 'another one')) });
  assert.deepEqual(
    await wakeDue(w.store, { lease: w.ctx.lease, send: copilotSend(APP, { run: a.run }), now: NOW, log: logged.log }),
    [{ bot: 'kq', chat: 'chat-1', ok: true }],
  );
  assert.deepEqual(a.args(), [SEND(line('kq', 2), 'chat-1'), READ('chat-1'), MOVE('3', 'chat-1')]);
  assert.deepEqual(made.map((m) => w.attempts(m, 'chat-1')), [1, 1]);
  assert.deepEqual(logged.lines, []);
});

// Since 2026-12-28 Copilot keeps no hold: what a wake that counts as sent
// keeps is its record (wakeRecords), with its notice and the time it was sent.
test('wakeDue: a wake whose line could not be moved counts as sent: ok, one attempt, claim and record kept, no log line, never sent again', async (t) => {
  const good = async () => listing(item('2', OURS));
  const cases = [
    ['the read fails', { queue: failures[0][1] }, [READ('chat-1')]],
    ['the read times out', { queue: async () => { throw timeoutError(); } }, [READ('chat-1')]],
    ['the read throws at once', { queue: () => { throw new Error('boom'); } }, [READ('chat-1')]],
    ['no JSON', { queue: async () => out('nothing') }, [READ('chat-1')]],
    ['no item of ours', {}, [READ('chat-1')]],
    ['the move fails', { queue: good, move: failures[0][1] }, [READ('chat-1'), MOVE('2', 'chat-1')]],
    ['the move times out', { queue: good, move: async () => { throw timeoutError(); } }, [READ('chat-1'), MOVE('2', 'chat-1')]],
    ['the move changed nothing', { queue: good, move: async () => json({ outcome: { changed: false } }) }, [READ('chat-1'), MOVE('2', 'chat-1')]],
  ];
  for (const [what, steps, after] of cases) {
    await t.test(what, async (st) => {
      const w = world(st);
      await w.take('chat-1', 'kq');
      const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
      const logged = logRecorder();
      const a = app(steps);
      const round = (now) => wakeDue(w.store, { lease: w.ctx.lease, send: copilotSend(APP, { run: a.run }), now, holdMs: MINUTE, log: logged.log });
      assert.deepEqual(await round(NOW), [{ bot: 'kq', chat: 'chat-1', ok: true }]);
      assert.deepEqual(a.args(), [SEND(OURS, 'chat-1'), ...after]);
      assert.equal(w.attempts(made, 'chat-1'), 1);
      assert.deepEqual(claimedIds(w.store, 'chat-1'), [made.id]);
      assert.deepEqual(kept(w.store, 'chat-1'), [{ ids: [made.id], at: NOW }], 'its record');
      assert.deepEqual(await round(NOW + 1000), [], 'not sent again');
      assert.deepEqual(await round(NOW + MINUTE + 1), [], 'nor a minute later');
      assert.equal(a.runs.length, 1 + after.length, 'no second send, read or move');
      assert.equal(w.attempts(made, 'chat-1'), 1);
      assert.deepEqual(logged.lines, []);
    });
  }
});

test('wakeDue: a queue that cannot be read for one chat does not keep the next chat from its wake', async (t) => {
  const w = world(t);
  await w.take('chat-a', 'alpha');
  await w.take('chat-z', 'zeta');
  await w.ctx.seed([{ n: 1, toBot: 'alpha', wake: true }, { n: 2, toBot: 'zeta', wake: true }]);
  const logged = logRecorder();
  const a = app({ queue: failures[0][1] });
  const tried = await wakeDue(w.store, { lease: w.ctx.lease, send: copilotSend(APP, { run: a.run }), now: NOW, log: logged.log });
  assert.deepEqual(tried.map(({ chat, ok }) => [chat, ok]).sort(), [['chat-a', true], ['chat-z', true]]);
  const of = (chat) => a.args().filter((args) => args.includes(chat));
  assert.deepEqual(of('chat-a'), [SEND(line('alpha', 1), 'chat-a'), READ('chat-a')]);
  assert.deepEqual(of('chat-z'), [SEND(line('zeta', 1), 'chat-z'), READ('chat-z')]);
  assert.equal(a.runs.length, 4);
  assert.deepEqual(logged.lines, []);
});

test('startWaker.stop() while the queue is read: the child is killed and has ended before stop() resolves; the wake counts as sent, with no log line', T, async (t) => {
  holdTimers(t);
  const w = world(t);
  await w.take('chat-1', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const child = ignoringChild(t, w.s.dir, NEVER_MS);
  const a = app({ queue: child.run });
  const logged = logRecorder();
  const errors = [];
  const waker = startWaker({
    store: w.store, lease: w.ctx.lease, send: copilotSend(APP, { run: a.run, timeoutMs: NEVER_MS }),
    everyMs: 20, clock: () => NOW, log: logged.log, onError: (error) => errors.push(error),
  });
  // Not awaited: after a failed assertion the round may wait on a step that
  // never ends on the held clock, and it must not hold the run.
  t.after(() => { waker.stop(); });
  // The first round, run at once: the send, then the queue read with its child
  // up, in promise steps alone.
  await promiseSteps(() => child.children.length > 0 || child.error !== null);
  if (child.error) throw child.error;
  assert.deepEqual(a.args(), [SEND(OURS, 'chat-1'), READ('chat-1')], 'set-up: the queue is being read');
  assert.equal(child.children.length, 1, 'set-up: its child is up');
  assert.deepEqual(child.kills, [], 'set-up: not killed before stop()');
  const stopped = child.track(waker.stop());
  await settled();
  assert.deepEqual(child.kills, ['SIGKILL'], 'stop() killed the child, with SIGKILL');
  await assertSettlesOnClose(child, 'stop()');
  await stopped;
  assert.equal(child.children[0].signalCode, 'SIGKILL');
  assert.deepEqual(a.args(), [SEND(OURS, 'chat-1'), READ('chat-1')], 'nothing moved, nothing sent again');
  assert.equal(w.attempts(made, 'chat-1'), 1);
  assert.deepEqual(claimedIds(w.store, 'chat-1'), [made.id]);
  assert.deepEqual(kept(w.store, 'chat-1'), [{ ids: [made.id], at: NOW }], 'its record, as a wake that was sent (2026-12-28)');
  assert.deepEqual(logged.lines, []);
  assert.deepEqual(errors, []);
});
