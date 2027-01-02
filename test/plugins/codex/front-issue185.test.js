// Opening a Codex chat must not take the front from the app the user works in.
// plugins/codex/scripts/opener.js: behind gives { app, askedAt }, the app in
// front and the time right before the idle question; open takes that as `front`
// and brings the app back. plugins/codex/scripts/waker.js: openWaiting hands
// `front` over; startWaker runs the opening beside its rounds.
// Spec: openspec/specs/harness-plugins/spec.md
//   "A Codex chat that is not loaded is woken too".
//
// The limits, written out here and never read from the code under test: 5 s
// without a key or the mouse before an opening; other refusals are kept 10 s;
// after an opening 3 s of looking, at once and then every 250 ms; exactly at 3 s
// it is over.
//
// No test runs open, lsappinfo, ioreg or codex: `mac` below is a stand-in for a
// Mac with a time of its own, which only `sleep`, the tools and the test move.
// Tests drive the process clock with heldClock (2027-01-01).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openWaiting, startWaker, wakeDue } from '../../../plugins/codex/scripts/waker.js';
import { setChat } from '../../../core/chats.js';
import { scratch } from '../../core/helpers/procs.js';
import { DAY, HOUR, MINUTE, SECOND, T0 } from '../../core/helpers/messages.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch } from '../../core/fixtures/held-watch.js';
import { codexStore, queueRecorder, scriptsDir } from './helpers.js';
import { lines } from './wake-lines.js';

// Saved before any test puts timers on heldClock.
const realSetInterval = globalThis.setInterval;

// Loaded per test, so that a missing module fails each test by name.
const chatOpener = async (options) => (await import(pathToFileURL(path.join(scriptsDir, 'opener.js')).href)).chatOpener(options);

const CHAT = '019b3a51-7d10-7c21-9a01-0a1b2c3d4e5f';
const OTHER = '019b3a52-1f00-7abc-8def-112233445566';
const T = 1_800_000_000_000;
const LOOKING = 3000;
const EVERY = 250;

const CHATGPT = 'com.openai.codex';
const FINDER = 'com.apple.finder';
const EDITOR = 'com.example.editor';
const LOGIN = 'com.apple.loginwindow';
const SAVER = 'com.apple.ScreenSaver.Engine';

const failure = (props) => Object.assign(new Error('Command failed'), props);
const soon = (promise) => promise;

// ------------------------------------------------------------ a Mac to stand in

const ASNS = [[CHATGPT, '0x19ec8eaf'], [FINDER, '0x35035'], [EDITOR, '0x7a07a'], [LOGIN, '0x1001'], [SAVER, '0x99099'], ['com.openai.chat', '0x5b05b'], [null, '0x66066']];
const asnOf = (app) => `ASN:0x0-${ASNS.find(([id]) => id === app)[1]}:`;

const info = (app, front) =>
  `[ NULL ]  ${asnOf(app)} ${front ? '(in front) ' : ''}\n    bundleID=${app === null ? '[ NULL ]' : `"${app}"`}\n    bundle path=[ NULL ] \n    executable path=[ NULL ] \n !cgsConnection\n`;

const ioreg = (value) =>
  `+-o IOHIDSystem  <class IOHIDSystem, registered, matched, active, busy 0>\n    {\n      "IOClass" = "IOHIDSystem"\n      "HIDClickTime" = 500000000\n      "HIDIdleTime" = ${value}\n      "IOMatchCategory" = "IOHID"\n    }\n    \n`;

const QUESTIONS = {
  chatgpt: ['/usr/bin/lsappinfo', ['info', '-only', 'bundleid', CHATGPT]],
  front: ['/usr/bin/lsappinfo', ['front']],
  app: ['/usr/bin/lsappinfo', ['info', '-only', 'bundleid', asnOf(FINDER)]],
  idle: ['/usr/sbin/ioreg', ['-r', '-d', '1', '-c', 'IOHIDSystem']],
};
const ASKED = Object.keys(QUESTIONS); // the order of behind

function kindOf(file, args) {
  const is = ([f, a]) => f === file && JSON.stringify(a) === JSON.stringify(args);
  for (const kind of ['chatgpt', 'front', 'idle']) if (is(QUESTIONS[kind])) return kind;
  if (file === '/usr/bin/lsappinfo' && args.length === 4 && is([file, ['info', '-only', 'bundleid', args[3]]])) return 'app';
  if (file === '/usr/bin/open' && args.length === 2 && args[0] === '-g') return 'link';
  if (file === '/usr/bin/open' && args.length === 2 && args[0] === '-b') return 'back';
  return 'strange';
}

// `front`: the bundle id of the app in front (null: an app without one).
// `idle`: how long ago the last key or mouse input was, in ms.
// say[kind](usual, nth): another answer than the usual one: a text, an Error to
// reject with, or it throws. takes[kind]: how long that tool runs, in
// ms, or a function of nth that gives it.
// hang = [kind, nth]: that call ends only when it is killed (sleep: aborted).
function mac(t, { front = FINDER, idle = 60_000, running = true } = {}) {
  let time = 0; // ms since T
  let off = 0; // how far the clock of the Mac is off
  const events = [];
  const onOpening = [];
  const m = {
    front, running, lastInput: -idle,
    runs: [], kills: [], sleeps: [], say: {}, takes: {}, hang: null, onBack: null,
    get time() { return time; },
    clock: () => T + time + off,
    setClock(ms) { off += ms; },
    at(ms, fn) { events.push({ ms, fn }); },
    advance(ms) {
      assert.ok(Number.isFinite(ms) && ms >= 0, `set-up: a time to pass: ${ms}`);
      const end = time + ms;
      for (;;) {
        events.sort((a, b) => a.ms - b.ms);
        if (events.length === 0 || events[0].ms > end) break;
        const { ms: when, fn } = events.shift();
        time = Math.max(time, when);
        fn();
      }
      time = end;
    },
    // ms after the opening command was started
    afterOpening(ms, fn) { onOpening.push({ ms, fn }); },
    comes: (app) => () => { m.front = app; },
    types: () => { m.lastInput = time; },
    kinds: () => m.runs.map((r) => r.kind),
    of: (kind) => m.runs.filter((r) => r.kind === kind),
    brought: () => m.of('back').map((r) => r.args[1]),
  };
  const usual = {
    chatgpt: () => (m.running ? info(CHATGPT, m.front === CHATGPT) : ''),
    front: () => `${asnOf(m.front)}\n`,
    app: (asn) => {
      const known = ASNS.find(([id]) => asnOf(id) === asn);
      return known ? info(known[0], known[0] === m.front) : '';
    },
    idle: () => ioreg((time - m.lastInput) * 1e6),
    link: () => '',
    back: () => '',
    strange: () => '',
  };
  m.run = (file, args, options) => {
    const kind = kindOf(file, args);
    m.runs.push({ kind, file, args, options, at: time, clock: m.clock() });
    const nth = m.of(kind).length;
    if (m.runs.length > 300) return new Promise(() => {}); // an endless loop: the test gives up
    if (m.hang?.[0] === kind && m.hang[1] === nth) {
      const { promise, reject } = Promise.withResolvers();
      const kill = (signal) => {
        m.kills.push(signal);
        reject(failure({ killed: true, signal, code: null }));
        return true;
      };
      return Object.assign(promise, { child: { kill } });
    }
    if (kind === 'link') for (const { ms, fn } of onOpening.splice(0)) m.at(time + ms, fn);
    const takes = m.takes[kind] ?? 0;
    m.advance(typeof takes === 'function' ? takes(nth) : takes);
    const text = usual[kind](args[3]);
    const value = m.say[kind] ? m.say[kind](text, nth) : text;
    const failed = value instanceof Error;
    if (kind === 'back' && !failed) {
      m.front = args[1];
      m.onBack?.();
    }
    const pending = failed ? Promise.reject(value) : Promise.resolve({ stdout: value, stderr: '' });
    return Object.assign(pending, { child: { kill: (signal) => m.kills.push(signal) } });
  };
  m.sleep = (ms, { signal } = {}) => {
    m.sleeps.push(ms);
    if (m.sleeps.length > 100) return new Promise(() => {}); // as above
    if (m.hang?.[0] === 'sleep' && m.hang[1] === m.sleeps.length) {
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    m.advance(ms);
    return new Promise((resolve) => setImmediate(resolve));
  };
  m.opener = (options) => chatOpener({ run: m.run, clock: m.clock, sleep: m.sleep, platform: 'darwin', ...options });
  t.after(() => assert.deepEqual(m.of('strange'), [], 'only the tools that the opener uses, with their arguments'));
  return m;
}

// What behind gives for a yes: the app, and the time right before the last idle question.
const yes = (m, app = FINDER) => ({ app, askedAt: m.of('idle').at(-1).clock });
// The same for a test that calls open alone: asked at this moment.
const asked = (m, app = FINDER) => ({ app, askedAt: m.clock() });

// Lets everything that can go on without time go on.
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

const FAILURES = [
  ['a non-zero exit, with a clear text', (text) => failure({ code: 1, killed: false, signal: null, stdout: text })],
  ['not there', () => failure({ code: 'ENOENT', syscall: 'spawn' })],
  ['a timeout, with a clear text', (text) => failure({ killed: true, signal: 'SIGKILL', code: null, stdout: text })],
  ['run throws at once', () => { throw new Error('boom'); }],
  ['no stdout', () => undefined],
];

const UNCLEAR_IDLE = [
  ['empty', () => ''],
  ['no HIDIdleTime', (text) => text.replace(/^.*HIDIdleTime.*\n/m, '')],
  ['no number', () => ioreg('')],
  ['a word', () => ioreg('unknown')],
  ['below zero', () => ioreg('-6000000000')],
  ['garbage', () => 'ioreg: error: 60000000000\n'],
];

// ============================================================ behind

test('behind asks the four questions in their order, the idle time last, without a shell and with the time limit, and gives the app in front', async (t) => {
  const m = mac(t);
  const opener = await m.opener();
  assert.deepEqual(await soon(opener.behind({}), 'the answer'), { app: FINDER, askedAt: T });
  assert.deepEqual(m.runs.map(({ file, args }) => [file, args]), Object.values(QUESTIONS));

  const short = mac(t);
  await soon((await short.opener({ timeoutMs: 1234 })).behind({}), 'the answer');
  for (const [runs, limit] of [[m.runs, 10_000], [short.runs, 1234]]) {
    assert.equal(runs.length, 4);
    for (const { kind, options } of runs) {
      assert.equal(options.shell, false, kind);
      assert.equal(options.killSignal, 'SIGKILL', kind);
      assert.equal(options.timeout, limit, kind);
    }
  }
});

test('askedAt is the time right before the idle question, not that of an earlier one or of its answer', async (t) => {
  const m = mac(t);
  m.takes = { chatgpt: 100, front: 200, app: 300, idle: 400 };
  assert.deepEqual(await soon((await m.opener()).behind({}), 'the answer'), { app: FINDER, askedAt: T + 600 });
});

test('behind gives the bundle id of whichever app is in front, also of the login window and the screen saver', async (t) => {
  for (const app of [FINDER, EDITOR, 'com.openai.chat', LOGIN, SAVER]) {
    const m = mac(t, { front: app });
    assert.deepEqual(await soon((await m.opener()).behind({}), 'the answer'), yes(m, app));
    assert.deepEqual(m.of('app').map((r) => r.args[3]), [asnOf(app)], 'asked about the app that `front` named');
  }
});

test('behind gives null when ChatGPT is in front only by the third question, and for an app without a bundle id; both are kept 10 s', async (t) => {
  const cases = [
    ['ChatGPT came to the front between the questions', (m) => { m.say.chatgpt = (text) => { m.front = CHATGPT; return text; }; }],
    ['an app without a bundle id', (m) => { m.front = null; }],
  ];
  for (const [what, change] of cases) {
    const m = mac(t);
    change(m);
    const opener = await m.opener();
    assert.equal(await soon(opener.behind({}), what), null, what);
    const before = m.runs.length;
    assert.ok(before >= 3, `${what}: the third question was asked`);
    m.say = {};
    m.front = FINDER;
    m.advance(9_999);
    assert.equal(await soon(opener.behind({}), what), null, `${what}: kept`);
    assert.equal(m.runs.length, before, `${what}: no tool before 10 s`);
    m.advance(1);
    assert.deepEqual(await soon(opener.behind({}), what), yes(m), `${what}: asked again at 10 s`);
  }
});

const UNCLEAR = {
  chatgpt: [['empty', () => ''], ['garbage', () => 'usage: lsappinfo [options]\n'], ['cut off', (text) => text.slice(0, 20)]],
  front: [
    ['empty', () => ''], ['white space', () => ' \n'], ['no app', () => '[ NULL ]\n'], ['cut off', () => 'ASN:\n'],
    ['garbage', () => 'usage: lsappinfo [options]\n'], ['words around it', (text) => `error: ${text.trim()} not found\n`],
  ],
  app: [
    ['empty', () => ''], ['garbage', () => 'usage: lsappinfo [options]\n'], ['cut off', () => `[ NULL ]  ${asnOf(FINDER)} (in front) \n`],
    ['an empty bundle id', (text) => text.replace(`"${FINDER}"`, '""')],
  ],
  idle: UNCLEAR_IDLE,
};

test('behind gives null for every unclear answer and every failure of each tool, never throws, and asks again only after 10 s', async (t) => {
  for (const kind of ASKED) {
    for (const [how, say] of [...UNCLEAR[kind], ...FAILURES]) {
      const what = `${kind}: ${how}`;
      const m = mac(t);
      m.say[kind] = say;
      // What follows an unclear `front` is clear, so that only `front` can say no.
      if (kind === 'front') m.say.app = () => info(FINDER, true);
      const opener = await m.opener();
      assert.equal(await soon(opener.behind({}), what), null, what);
      assert.equal(m.of(kind).length, 1, `${what}: that tool was asked, once`);
      const before = m.runs.length;
      m.say = {};
      m.advance(9_999);
      assert.equal(await soon(opener.behind({}), what), null, `${what}: kept`);
      assert.equal(m.runs.length, before, `${what}: no tool before 10 s`);
      m.advance(1);
      assert.deepEqual(await soon(opener.behind({}), what), yes(m), `${what}: asked again at 10 s`);
    }
  }
});

test('behind wants 5 s without a key or the mouse: 5 s are enough, a nanosecond less is not', async (t) => {
  for (const [ns, expected] of [
    [0, null], [1_470_869_416, null], [4_999_000_000, null], [4_999_999_999, null],
    [5_000_000_000, FINDER], [5_000_000_001, FINDER], [90_000_000_000_000, FINDER],
  ]) {
    const m = mac(t);
    m.say.idle = () => ioreg(ns);
    assert.deepEqual(await soon((await m.opener()).behind({}), 'the answer'), expected && yes(m, expected), `${ns} ns`);
    assert.equal(m.of('idle').length, 1);
  }
});

test('after typing behind asks again as soon as 5 s of quiet are possible, not before and not 10 s later, whatever againMs is', async (t) => {
  for (const againMs of [undefined, 500, 60_000]) {
    for (const idle of [0, 1, 2000, 4999]) {
      const what = `idle ${idle} ms, againMs ${againMs}`;
      const m = mac(t, { idle });
      const opener = await m.opener(againMs === undefined ? {} : { againMs });
      assert.equal(await soon(opener.behind({}), what), null, what);
      assert.deepEqual(m.kinds(), ASKED, what);
      m.advance(5000 - idle - 1);
      assert.equal(await soon(opener.behind({}), what), null, `${what}: 1 ms too early`);
      assert.equal(m.runs.length, 4, `${what}: no tool before 5 s of quiet are possible`);
      m.advance(1);
      assert.deepEqual(await soon(opener.behind({}), what), yes(m), `${what}: asked again at 5 s of quiet`);
    }
  }
});

test('somebody who types on is asked about again each time a pause of 5 s is possible', async (t) => {
  const m = mac(t, { idle: 1000 });
  const opener = await m.opener();
  assert.equal(await soon(opener.behind({}), 'the answer'), null);
  m.at(3900, m.types);
  m.advance(4000);
  assert.equal(await soon(opener.behind({}), 'the answer'), null, 'typed 100 ms ago');
  assert.equal(m.runs.length, 8, 'asked at 4 s');
  m.advance(4899);
  assert.equal(await soon(opener.behind({}), 'the answer'), null);
  assert.equal(m.runs.length, 8, 'the wait counts from the last input');
  m.advance(1);
  assert.deepEqual(await soon(opener.behind({}), 'the answer'), yes(m));
});

test('the short wait after typing is not used for a later refusal of another kind, nor the long one for typing', async (t) => {
  const m = mac(t, { idle: 0 });
  const opener = await m.opener();
  assert.equal(await soon(opener.behind({}), 'the answer'), null, 'typing');
  m.advance(5000);
  m.front = CHATGPT;
  assert.equal(await soon(opener.behind({}), 'the answer'), null, 'ChatGPT in front');
  let before = m.runs.length;
  m.front = FINDER;
  m.advance(9_999);
  assert.equal(await soon(opener.behind({}), 'the answer'), null);
  assert.equal(m.runs.length, before, '10 s after ChatGPT was in front, not 5');
  m.advance(1);
  m.types();
  assert.equal(await soon(opener.behind({}), 'the answer'), null, 'typing again');
  before = m.runs.length;
  m.advance(4_999);
  assert.equal(await soon(opener.behind({}), 'the answer'), null);
  assert.equal(m.runs.length, before);
  m.advance(1);
  assert.deepEqual(await soon(opener.behind({}), 'the answer'), yes(m), '5 s after typing, not 10');
});

test('a clock that is set back an hour makes neither wait of behind longer', async (t) => {
  for (const [what, options, wait] of [['typing', { idle: 2000 }, 3000], ['ChatGPT in front', { front: CHATGPT }, 10_000]]) {
    const m = mac(t, options);
    const opener = await m.opener();
    assert.equal(await soon(opener.behind({}), what), null, what);
    m.front = FINDER;
    m.setClock(-HOUR);
    m.advance(wait);
    assert.deepEqual(await soon(opener.behind({}), what), yes(m), what);
  }
});

test('an abort at each question of behind kills the tool with SIGKILL, asks nothing more and gives null', async (t) => {
  for (const [i, kind] of ASKED.entries()) {
    const m = mac(t);
    m.hang = [kind, 1];
    const controller = new AbortController();
    const pending = (await m.opener()).behind({ signal: controller.signal });
    await settle();
    assert.deepEqual(m.kinds(), ASKED.slice(0, i + 1), `set-up: ${kind} runs`);
    assert.deepEqual(m.kills, [], `${kind}: not killed before the abort`);
    controller.abort();
    assert.equal(await soon(pending, `${kind}: the end after the abort`), null, kind);
    await settle();
    assert.deepEqual(m.kills, ['SIGKILL'], kind);
    assert.equal(m.runs.length, i + 1, `${kind}: nothing more runs`);
  }
});

// ============================================================ open: ChatGPT and the front

// Opens CHAT, `app` being in front before, `pause` ms after the idle question.
// Gives what open gave.
async function opening(m, { app = FINDER, pause = 0, signal, ...options } = {}) {
  const opener = await m.opener(options);
  const front = asked(m, app);
  m.advance(pause);
  return soon(opener.open(CHAT, { front, signal }), 'the opening to end');
}

// How often it looked whether ChatGPT is in front, and when, from the end of the opening command.
const looks = (m) => m.of('chatgpt').map((r) => r.at - (m.takes.link ?? 0));

function assertLookedToTheEnd(m, what = 'looked') {
  const all = looks(m);
  assert.ok(all.length > 0, `${what}: it looked`);
  assert.ok(all.at(-1) >= LOOKING - EVERY && all.at(-1) <= LOOKING, `${what}: up to 3 s, last look at ${all.at(-1)} ms`);
}

// Spec scenario "ChatGPT stays behind, or a third app comes forward".
test('after the opening it looks at once and then every 250 ms for 3 s; while ChatGPT stays behind nothing is moved', async (t) => {
  const m = mac(t);
  assert.equal(await opening(m), true);
  assert.deepEqual([m.runs[0].file, m.runs[0].args], ['/usr/bin/open', ['-g', `codex://threads/${CHAT}`]]);
  assertLookedToTheEnd(m);
  assert.deepEqual(looks(m), looks(m).map((_, i) => i * EVERY));
  assert.deepEqual([...new Set(m.kinds())], ['link', 'chatgpt'], 'the idle time is asked only when ChatGPT is in front');
  assert.ok(m.time <= LOOKING + EVERY, `over after 3 s: ${m.time}`);
});

// Spec scenario "ChatGPT comes to the front by itself".
test('ChatGPT in front at the first look, in the middle or at the last look: the app from before is brought back once, at once, and the looking ends', async (t) => {
  for (const ms of [0, 100, 250, 1400, 2600]) {
    const what = `in front after ${ms} ms`;
    const m = mac(t, { front: EDITOR });
    m.afterOpening(ms, m.comes(CHATGPT));
    assert.equal(await opening(m, { app: EDITOR }), true, what);
    assert.deepEqual(m.brought(), [EDITOR], what);
    assert.deepEqual(m.kinds().slice(-3), ['chatgpt', 'idle', 'back'], `${what}: nothing after it`);
    assert.equal(m.of('idle').length, 1, what);
    const [back] = m.of('back');
    assert.deepEqual([back.file, back.args], ['/usr/bin/open', ['-b', EDITOR]], what);
    assert.equal(back.at, Math.ceil(ms / EVERY) * EVERY, `${what}: at the next look`);
    assert.equal(m.front, EDITOR, what);
  }
});

test('ChatGPT comes to the front after the 3 s: nothing is moved', async (t) => {
  const m = mac(t);
  m.afterOpening(LOOKING + EVERY + 50, m.comes(CHATGPT));
  assert.equal(await opening(m), true);
  assertLookedToTheEnd(m);
  const before = m.runs.length;
  m.advance(10_000);
  await settle();
  assert.equal(m.front, CHATGPT, 'set-up: it came');
  assert.equal(m.runs.length, before, 'nothing runs after the 3 s');
  assert.deepEqual(m.brought(), []);
});

test('the 3 s count from the end of a slow opening command', async (t) => {
  const m = mac(t);
  m.takes.link = 2000;
  m.afterOpening(4000, m.comes(CHATGPT));
  assert.equal(await opening(m), true);
  assert.equal(looks(m)[0], 0, 'the first look is right after the command');
  assert.deepEqual(m.brought(), [FINDER]);
});

test('brought back once only, also when ChatGPT comes forward again or bringing back fails', async (t) => {
  const again = mac(t);
  again.afterOpening(100, again.comes(CHATGPT));
  again.onBack = () => again.at(again.time + 100, again.comes(CHATGPT));
  assert.equal(await opening(again), true);
  again.advance(5000);
  await settle();
  assert.equal(again.front, CHATGPT, 'set-up: it came again');
  assert.deepEqual(again.brought(), [FINDER]);
  assert.equal(again.kinds().at(-1), 'back', 'it looks no more');

  for (const [how, say] of FAILURES.slice(0, 4)) {
    const m = mac(t);
    m.afterOpening(100, m.comes(CHATGPT));
    m.say.back = say;
    assert.equal(await opening(m), true, `${how}: the chat was opened all the same`);
    assert.deepEqual(m.brought(), [FINDER], how);
    assert.equal(m.kinds().at(-1), 'back', how);
  }
});

// Spec scenario "The user went on in the meantime".
test('somebody used the keyboard or the mouse after the opening: nothing is moved, and the looking ends', async (t) => {
  const cases = [
    ['1 ms after it', { typed: 1, comes: 100 }],
    ['before ChatGPT came', { typed: 500, comes: 600 }],
    ['after ChatGPT came', { typed: 200, comes: 100 }],
    ['late', { typed: 2400, comes: 2600 }],
    ['while the opening command still ran', { typed: 300, comes: 700, link: 800 }],
  ];
  for (const [what, { typed, comes, link = 0 }] of cases) {
    const m = mac(t);
    m.takes.link = link;
    m.afterOpening(typed, m.types);
    m.afterOpening(comes, m.comes(CHATGPT));
    assert.equal(await opening(m), true, what);
    assert.deepEqual(m.brought(), [], what);
    assert.equal(m.of('idle').length, 1, `${what}: asked once`);
    assert.equal(m.kinds().at(-1), 'idle', `${what}: it looks no more`);
  }
});

test('the last input lies 5 s or more before the idle question: the app is brought back, however long the opening took', async (t) => {
  for (const idle of [5000, 5001, 9000]) {
    for (const pause of [0, 1500]) {
      for (const link of [0, 800]) {
        const what = `${idle} ms before, a pause of ${pause} ms, the command took ${link} ms`;
        const m = mac(t, { idle });
        const opener = await m.opener();
        const front = await soon(opener.behind({}), 'the answer');
        m.advance(pause);
        m.takes.link = link;
        m.afterOpening(100, m.comes(CHATGPT));
        assert.equal(await soon(opener.open(CHAT, { front }), 'the opening to end'), true, what);
        assert.deepEqual(m.brought(), [FINDER], what);
      }
    }
  }
});

// Spec scenario "The user went on in the meantime", "also shortly before the
// opening itself": the waker's transaction can wait for a lock in the pause.
test('somebody used the keyboard or the mouse between the idle question and the opening command: nothing is moved', async (t) => {
  const pause = 1500;
  for (const typed of [1, 700, pause - 1, pause]) {
    for (const comes of [0, 100, 2600]) {
      const what = `typed ${typed} ms after the question, ChatGPT in front ${comes} ms after the opening`;
      const m = mac(t);
      const opener = await m.opener();
      const front = await soon(opener.behind({}), 'the answer');
      const before = m.runs.length;
      m.at(typed, m.types);
      m.advance(pause);
      m.afterOpening(comes, m.comes(CHATGPT));
      assert.equal(await soon(opener.open(CHAT, { front }), 'the opening to end'), true, what);
      assert.deepEqual(m.brought(), [], what);
      const kinds = m.kinds().slice(before);
      assert.equal(kinds.filter((kind) => kind === 'idle').length, 1, `${what}: asked once`);
      assert.equal(kinds.at(-1), 'idle', `${what}: it looks no more`);
    }
  }
});

test('somebody typed while the idle question was still being answered: nothing is moved', async (t) => {
  const m = mac(t);
  m.takes.idle = (nth) => (nth === 1 ? 400 : 0);
  m.say.idle = (text, nth) => (nth === 1 ? ioreg(60_000_000_000) : text); // what it saw at its start
  m.at(100, m.types);
  const opener = await m.opener();
  const front = await soon(opener.behind({}), 'the answer');
  assert.deepEqual(front, { app: FINDER, askedAt: T });
  m.afterOpening(0, m.comes(CHATGPT));
  assert.equal(await soon(opener.open(CHAT, { front }), 'the opening to end'), true);
  assert.deepEqual(m.brought(), []);
});

test('a third app comes to the front: nothing is moved, whether somebody typed or not', async (t) => {
  for (const typed of [false, true]) {
    const m = mac(t);
    m.afterOpening(400, m.comes(EDITOR));
    if (typed) m.afterOpening(390, m.types);
    assert.equal(await opening(m), true);
    assertLookedToTheEnd(m);
    assert.deepEqual(m.brought(), []);
    assert.equal(m.front, EDITOR);
  }
});

test('with the login window or the screen saver in front, or no front given, the chat is opened and nothing is brought back', async (t) => {
  for (const app of [LOGIN, SAVER, null, undefined]) {
    const m = mac(t, { front: app ?? FINDER });
    const front = app ? asked(m, app) : app;
    m.afterOpening(100, m.comes(CHATGPT));
    const opener = await m.opener();
    assert.equal(await soon(opener.open(CHAT, { front }), 'the opening to end'), true, String(app));
    assert.equal(m.of('link').length, 1, String(app));
    assert.deepEqual(m.brought(), [], String(app));
  }
  // The contrast: any other app of the same maker is brought back.
  const m = mac(t);
  m.afterOpening(100, m.comes(CHATGPT));
  assert.equal(await opening(m, { app: 'com.apple.TextEdit' }), true);
  assert.deepEqual(m.brought(), ['com.apple.TextEdit']);
});

test('an opening command that failed gives false, is not repeated, and ChatGPT is looked for all the same', async (t) => {
  for (const [how, say] of FAILURES.slice(0, 4)) {
    const flash = mac(t);
    flash.say.link = say;
    flash.afterOpening(600, flash.comes(CHATGPT));
    assert.equal(await opening(flash), false, how);
    assert.deepEqual(flash.brought(), [FINDER], `${how}: the link had arrived`);
    assert.equal(flash.of('link').length, 1, how);

    const still = mac(t);
    still.say.link = say;
    assert.equal(await opening(still), false, how);
    assertLookedToTheEnd(still, how);
    assert.deepEqual(still.brought(), [], how);
    assert.equal(still.of('link').length, 1, how);
  }
});

test('no clear idle time at one look: nothing is moved then, and the next look with a clear one decides', async (t) => {
  for (const [how, unclear] of [...UNCLEAR_IDLE, ...FAILURES]) {
    const quiet = mac(t);
    quiet.afterOpening(0, quiet.comes(CHATGPT));
    quiet.say.idle = (text, nth) => (nth === 1 ? unclear(text) : text);
    assert.equal(await opening(quiet), true, how);
    assert.deepEqual(quiet.kinds(), ['link', 'chatgpt', 'idle', 'chatgpt', 'idle', 'back'], how);
    assert.equal(quiet.of('back')[0].at, EVERY, how);

    const typing = mac(t);
    typing.afterOpening(0, typing.comes(CHATGPT));
    typing.afterOpening(100, typing.types);
    typing.say.idle = quiet.say.idle;
    assert.equal(await opening(typing), true, how);
    assert.deepEqual(typing.kinds(), ['link', 'chatgpt', 'idle', 'chatgpt', 'idle'], how);

    const never = mac(t);
    never.afterOpening(0, never.comes(CHATGPT));
    never.say.idle = unclear;
    assert.equal(await opening(never), true, how);
    assertLookedToTheEnd(never, how);
    assert.deepEqual(never.brought(), [], how);
  }
});

test('no clear answer about ChatGPT at a look: nothing is moved then, and it goes on looking', async (t) => {
  const cases = [...UNCLEAR.chatgpt, ...FAILURES, ['another app in front', () => info(FINDER, true)]];
  for (const [how, unclear] of cases) {
    const once = mac(t);
    once.afterOpening(0, once.comes(CHATGPT));
    once.say.chatgpt = (text, nth) => (nth === 1 ? unclear(text) : text);
    assert.equal(await opening(once), true, how);
    assert.deepEqual(once.brought(), [FINDER], how);
    assert.equal(once.of('back')[0].at, EVERY, `${how}: at the second look`);

    const never = mac(t);
    never.afterOpening(0, never.comes(CHATGPT));
    never.say.chatgpt = unclear;
    assert.equal(await opening(never), true, how);
    assertLookedToTheEnd(never, how);
    assert.deepEqual(never.brought(), [], how);
  }
});

test('slow tools do not make the looking much longer than 3 s', async (t) => {
  const m = mac(t);
  m.takes.chatgpt = 1000;
  assert.equal(await opening(m), true);
  assert.ok(looks(m).length >= 2, 'it looked');
  assert.ok(m.time <= LOOKING + 1000 + EVERY, `over at ${m.time} ms`);
});

test('a tool answers so slowly that the 3 s are over: nothing is brought back; 1 ms inside them the app still is', async (t) => {
  // comes: when ChatGPT is in front; the others: how long a tool runs at a look.
  // Each case ends its questions exactly 3 s after the opening command.
  const cases = [
    ['the idle question at a late look', { comes: 2400, idle: 500 }],
    ['the idle question at the first look', { comes: 0, idle: 3000 }],
    ['the question about ChatGPT at the first look', { comes: 0, chatgpt: (nth) => (nth === 1 ? 3000 : 0) }],
    ['the question about ChatGPT at the second look', { comes: 100, chatgpt: (nth) => (nth === 2 ? 2750 : 0) }],
    ['both', { comes: 100, chatgpt: (nth) => (nth === 2 ? 1500 : 0), idle: 1250 }],
    ['the idle question after a slow opening command', { comes: 3200, link: 800, idle: 500 }],
  ];
  for (const [what, { comes, link = 0, chatgpt = 0, idle }] of cases) {
    for (const [off, brought] of [[0, []], [1, []], [6000, []], [-1, [FINDER]]]) {
      const m = mac(t);
      const slower = (ms) => (ms > 0 ? ms + off : ms); // the last slow tool of a case ends off ms from the 3 s
      m.takes = idle === undefined ? { link, chatgpt: (nth) => slower(chatgpt(nth)) } : { link, chatgpt, idle: slower(idle) };
      m.afterOpening(comes, m.comes(CHATGPT));
      assert.equal(await opening(m), true, what);
      assert.deepEqual(m.brought(), brought, `${what}, ${off} ms from the 3 s`);
      if (off === -1) assert.equal(m.of('back')[0].at, link + LOOKING - 1, `${what}: set-up: just inside`);
      else assert.ok(m.time >= link + LOOKING + off, `${what}: set-up: the 3 s are over`);
      const before = m.runs.length;
      m.advance(10_000);
      await settle();
      assert.equal(m.runs.length, before, `${what}: nothing runs later`);
    }
  }
});

test('a clock that is set back an hour while a slow tool answers does not make the 3 s longer', async (t) => {
  const m = mac(t);
  m.takes.idle = 6000;
  m.afterOpening(2400, m.comes(CHATGPT));
  m.afterOpening(4000, () => m.setClock(-HOUR));
  assert.equal(await opening(m), true);
  assert.equal(m.of('idle').length, 1, 'set-up: asked before the clock was set back');
  assert.deepEqual(m.brought(), []);
});

test('a clock that jumps by an hour while it looks: the looking ends, and input after the opening still counts', async (t) => {
  for (const jump of [-HOUR, HOUR]) {
    const still = mac(t);
    still.afterOpening(600, () => still.setClock(jump));
    assert.equal(await opening(still), true, `${jump}`);
    assert.ok(looks(still).length >= 3, `${jump}: it looked until then`);
    assert.ok(still.time <= LOOKING + EVERY, `${jump}: over at ${still.time} ms`);

    const typing = mac(t);
    typing.afterOpening(600, () => typing.setClock(jump));
    typing.afterOpening(610, typing.types);
    typing.afterOpening(620, typing.comes(CHATGPT));
    assert.equal(await opening(typing), true, `${jump}`);
    assert.ok(looks(typing).length >= 3, `${jump}: it looked until then`);
    assert.deepEqual(typing.brought(), [], `${jump}: somebody typed`);
  }
});

test('every tool of an opening runs without a shell, with SIGKILL and a time limit', async (t) => {
  const m = mac(t);
  m.afterOpening(300, m.comes(CHATGPT));
  assert.equal(await opening(m, { timeoutMs: 1234 }), true);
  assert.deepEqual([...new Set(m.kinds())], ['link', 'chatgpt', 'idle', 'back']);
  assert.equal(m.runs[0].options.timeout, 1234);
  for (const { kind, options } of m.runs) {
    assert.equal(options.shell, false, kind);
    assert.equal(options.killSignal, 'SIGKILL', kind);
    assert.ok(options.timeout > 0 && options.timeout <= 1234, `${kind}: ${options.timeout}`);
  }
});

test('an abort at each stage of an opening kills the running tool with SIGKILL, and nothing more runs', async (t) => {
  const stages = [
    ['link', 1, false, ['link']],
    ['chatgpt', 1, true, ['link', 'chatgpt']],
    ['sleep', 1, true, ['link', 'chatgpt']],
    ['chatgpt', 2, true, ['link', 'chatgpt', 'chatgpt']],
    ['idle', 1, true, ['link', 'chatgpt', 'chatgpt', 'idle']],
    ['back', 1, true, ['link', 'chatgpt', 'chatgpt', 'idle', 'back']],
  ];
  for (const [kind, nth, answer, kinds] of stages) {
    const what = `${kind} ${nth}`;
    const m = mac(t);
    m.afterOpening(100, m.comes(CHATGPT));
    m.hang = [kind, nth];
    const controller = new AbortController();
    const pending = (await m.opener()).open(CHAT, { front: asked(m), signal: controller.signal });
    await settle();
    assert.deepEqual(m.kinds(), kinds, `set-up: at ${what}`);
    if (kind === 'sleep') assert.equal(m.sleeps.length, 1, 'set-up: it sleeps');
    assert.deepEqual(m.kills, [], `${what}: not killed before the abort`);
    controller.abort();
    assert.equal(await soon(pending, `${what}: the end after the abort`), answer, `${what}: whether the opening command succeeded`);
    await settle();
    assert.deepEqual(m.kills, kind === 'sleep' ? [] : ['SIGKILL'], what);
    assert.deepEqual(m.kinds(), kinds, `${what}: nothing more runs`);
  }
});

test('with a signal that is aborted already open runs nothing and gives false', async (t) => {
  const m = mac(t);
  assert.equal(await opening(m, { signal: AbortSignal.abort() }), false);
  assert.deepEqual(m.runs, []);
  assert.deepEqual(m.sleeps, []);
});

test('what an opening saw does not keep the next behind from asking', async (t) => {
  const m = mac(t);
  const opener = await m.opener();
  const front = await soon(opener.behind({}), 'the answer');
  assert.deepEqual(front, yes(m));
  m.afterOpening(100, m.comes(CHATGPT));
  assert.equal(await soon(opener.open(CHAT, { front }), 'the opening to end'), true);
  assert.deepEqual(m.brought(), [FINDER]);
  assert.deepEqual(await soon(opener.behind({}), 'the answer'), yes(m), 'asked at once');
});

test('without clock and sleep it takes the real ones: 250 ms between two looks, and an abort ends the wait', { timeout: 20_000 }, async (t) => {
  const clock = heldClock(t, T);
  const m = mac(t);
  m.say.chatgpt = (text, nth) => info(CHATGPT, nth === 2);
  const opener = await chatOpener({ run: m.run, platform: 'darwin' });
  const pending = opener.open(CHAT, { front: { app: FINDER, askedAt: Date.now() } });
  await clock.runDue();
  assert.deepEqual(m.kinds(), ['link', 'chatgpt'], 'set-up: first look ran and waits');
  await watch(clock, EVERY - 1, (passed) => {
    assert.equal(m.of('chatgpt').length, 1, `no second look at ${passed} ms`);
    assert.deepEqual(m.brought(), [], `nothing brought back at ${passed} ms`);
  });
  await clock.advance(1);
  assert.equal(m.of('chatgpt').length, 2, 'second look ran at 250 ms');
  assert.deepEqual(m.brought(), [FINDER], 'app brought back at 250 ms');
  assert.equal(await clock.finish(pending, 'the opening to end', 0), true);
  assert.deepEqual(m.kinds(), ['link', 'chatgpt', 'chatgpt', 'idle', 'back']);

  const stopped = mac(t);
  const controller = new AbortController();
  const pendingAbort = (await chatOpener({ run: stopped.run, platform: 'darwin' })).open(CHAT, { front: { app: FINDER, askedAt: Date.now() }, signal: controller.signal });
  await clock.runDue();
  assert.deepEqual(stopped.kinds(), ['link', 'chatgpt'], 'set-up: it waits after the first look');
  controller.abort();
  assert.equal(await clock.finish(pendingAbort, 'the end after the abort', 200), true);
  assert.deepEqual(stopped.kinds(), ['link', 'chatgpt']);
  await watch(clock, 300, (passed) => {
    assert.deepEqual(stopped.kinds(), ['link', 'chatgpt'], `no look after abort at ${passed} ms`);
  });
});

// ============================================================ the waker

const NOW = T0 + 5 * MINUTE; // when the line is queued
// Since 2026-12-28 the line's own record (wakeRecords) says what the hold
// said: when it was queued, that it waits for an opening, and when its chat
// was opened for it.
const WAITING = [{ at: NOW, ids: 1, open: true }];
const GIVEN = 30 * SECOND;
const FRONT = { app: FINDER, askedAt: NOW }; // a yes of a stand-in opener

// CHAT holds kq/home and OTHER kq/review since a day; one line waits in CHAT
// since NOW. The queue records its calls.
async function waitingWorld(t, { both = false, hold = false } = {}) {
  const s = scratch(t, 'front-');
  const clock = hold ? heldClock(t, NOW + GIVEN) : null;
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  const { store, lease } = ctx;
  for (const [chat, name] of [[CHAT, 'home'], [OTHER, 'review']]) {
    assert.equal(setChat(store, { chat, bot: 'kq', name, now: T0 - DAY }).status, 'set', `set-up: ${chat}`);
  }
  const q = queueRecorder(true);
  let n = 0;
  const w = {
    s, clock, ctx, store, lease, q,
    notice: (toChat, now = NOW) => {
      n += 1;
      return ctx.seed([{ n, toBot: 'kq', toChat, wake: true, expires: T0 + DAY }], { now });
    },
    queued: () => q.calls.map(([chat]) => chat),
  };
  await w.notice('home');
  if (both) await w.notice('review');
  await wakeDue(store, { lease, queue: q.queue, now: NOW, log: () => {}, opens: true });
  assert.deepEqual(w.queued(), both ? [CHAT, OTHER] : [CHAT], 'set-up: the line is queued');
  return w;
}

test('openWaiting hands the app that behind gave, and its signal, to open; a null opens and marks nothing', async (t) => {
  const w = await waitingWorld(t);
  const { signal } = new AbortController();
  const calls = [];
  let front = null;
  const opener = {
    behind: async (options) => { calls.push(['behind', options.signal === signal]); return front; },
    open: async (chat, options) => { calls.push(['open', chat, options.front === front, options.signal === signal]); return true; },
  };
  const round = (now) => openWaiting(w.store, { lease: w.lease, opener, now, signal, log: () => {} });
  assert.equal(await round(NOW + GIVEN), null);
  assert.deepEqual(lines(w.store, CHAT), WAITING, 'nothing marked as opened');
  front = { app: EDITOR, askedAt: NOW + GIVEN };
  assert.equal(await round(NOW + GIVEN + SECOND), CHAT);
  assert.deepEqual(calls, [['behind', true], ['behind', true], ['open', CHAT, true, true]], 'the object as it is');
});

// The stand-in Mac's time 0 is this moment of the store.
function onMac(w, m, opener, start) {
  const clock = () => start + m.time;
  return () => soon(openWaiting(w.store, { lease: w.lease, opener, clock, log: () => {} }), 'the round');
}

test('a round with the real opener: the idle time is the last question before the link, and ChatGPT is put back behind the app from before', async (t) => {
  const w = await waitingWorld(t);
  const m = mac(t, { front: EDITOR });
  m.afterOpening(300, m.comes(CHATGPT));
  const round = onMac(w, m, await m.opener(), NOW + GIVEN);
  assert.equal(await round(), CHAT);
  assert.deepEqual(m.kinds(), [...ASKED, 'link', 'chatgpt', 'chatgpt', 'chatgpt', 'idle', 'back']);
  assert.deepEqual(m.brought(), [EDITOR]);
  assert.equal(lines(w.store, CHAT)[0].opened, NOW + GIVEN);
});

// The transaction that marks the chat as opened waits for a lock: time passes
// between the questions and the opening command. The user goes to ChatGPT then.
test('somebody goes to ChatGPT while the transaction of a round waits: the chat is opened, and ChatGPT stays in front', async (t) => {
  for (const typed of [true, false]) {
    const w = await waitingWorld(t);
    const m = mac(t, { front: EDITOR });
    const commit = w.lease.commit.bind(w.lease);
    let waited = 0;
    w.lease.commit = (...args) => {
      if (m.of('idle').length === 1 && m.of('link').length === 0) {
        waited += 1;
        m.advance(400);
        if (typed) m.types();
        m.comes(CHATGPT)();
        m.advance(100);
      }
      return commit(...args);
    };
    const round = onMac(w, m, await m.opener(), NOW + GIVEN);
    assert.equal(await round(), CHAT);
    assert.ok(waited > 0, 'set-up: a transaction between the questions and the opening command');
    assert.equal(m.of('link').length, 1);
    // The contrast: ChatGPT came by itself, nobody touched the Mac.
    assert.deepEqual(m.brought(), typed ? [] : [EDITOR], typed ? 'somebody typed' : 'nobody typed');
  }
});

// Spec scenario "Somebody works at the Mac".
test('while somebody types nothing is opened; the chat is opened in the next pause of 5 s', async (t) => {
  const w = await waitingWorld(t);
  const m = mac(t, { idle: 300 });
  const lastTyped = 60_300;
  for (let ms = 700; ms <= lastTyped; ms += 1490) m.at(ms, m.types);
  m.at(lastTyped, m.types);
  const round = onMac(w, m, await m.opener(), NOW + GIVEN);
  while (m.of('link').length === 0 && m.time < 2 * MINUTE) {
    await round();
    if (m.of('link').length === 0) m.advance(SECOND);
  }
  assert.equal(m.of('link').length, 1, 'opened');
  const { at } = m.of('link')[0];
  assert.ok(at >= lastTyped + 5000, `not before 5 s of quiet: ${at}`);
  assert.ok(at <= lastTyped + 5000 + SECOND, `in the first round after them: ${at}`);
  assert.deepEqual(m.of('link')[0].args, ['-g', `codex://threads/${CHAT}`]);
});

// ------------------------------------------------------------ startWaker

// An opener whose calls end only when the test says so: each call of a method in
// `holds` waits in `pending` for answer(value). It ignores its signal, so that
// the test decides the order of the ends.
function heldOpener(...holds) {
  const o = { asked: 0, opened: [], pending: [], live: 0, most: 0 };
  const call = async (name, usual) => {
    o.live += 1;
    o.most = Math.max(o.most, o.live);
    try {
      if (!holds.includes(name)) return usual;
      const { promise, resolve } = Promise.withResolvers();
      o.pending.push(resolve);
      return await promise;
    } finally {
      o.live -= 1;
    }
  };
  o.answer = (value) => o.pending.shift()(value);
  o.opener = {
    behind: () => { o.asked += 1; return call('behind', FRONT); },
    open: (chat) => { o.opened.push(chat); return call('open', true); },
  };
  return o;
}

function started(_t, w, { now = NOW + GIVEN, held, ...options }) {
  const time = { now };
  const errors = [];
  const running = startWaker({
    store: w.store, lease: w.lease, queue: w.q.queue, everyMs: 10, clock: () => time.now, log: () => {}, onError: (e) => errors.push(e), ...options,
  });
  let stopPromise = null;
  const stop = () => {
    if (!stopPromise) stopPromise = running.stop();
    return stopPromise;
  };
  // Registered on w.s so it runs LIFO before lease release, store close, and heldClock reset.
  w.s.onCleanup(async () => {
    held?.pending.splice(0).forEach((resolve) => resolve(null));
    const p = stop();
    if (w.clock) await w.clock.finish(p, 'the waker to stop after the test', 200);
    else await p;
  });
  return { time, errors, running: { stop } };
}

test("while an opening is pending the rounds go on: another chat's notice is queued", { timeout: 30_000 }, async (t) => {
  for (const [step, answer] of [['behind', FRONT], ['open', true]]) {
    await t.test(`${step} is pending`, async (st) => {
      const w = await waitingWorld(st, { hold: true });
      const held = heldOpener(step);
      const { errors } = started(st, w, { held, opener: held.opener });
      await w.clock.until(() => held.pending.length === 1, `${step} to be asked`, 200);
      await w.notice('review', NOW + GIVEN);
      await w.clock.until(() => w.q.calls.length === 2, "the other chat's line to be queued", 200);
      assert.deepEqual(w.queued(), [CHAT, OTHER]);
      assert.equal(held.pending.length, 1, `${step} is still pending`);
      held.answer(answer);
      await w.clock.until(() => held.opened.length === 1 && held.live === 0, 'the opening to end', 200);
      assert.deepEqual(held.opened, [CHAT]);
      assert.deepEqual(errors, []);
    });
  }
});

// Since 2026-12-28 the rounds of this test run on heldClock's mock timers
// (installed before waitingWorld creates the lease, so no real interval leaks).
test('never two openings at the same time: a second waiting chat has its turn after the first', { timeout: 30_000 }, async (t) => {
  for (const [step, answer] of [['behind', FRONT], ['open', true]]) {
    await t.test(`${step} is pending`, async (st) => {
      const w = await waitingWorld(st, { both: true, hold: true });
      const held = heldOpener(step);
      assert.notEqual(globalThis.setInterval, realSetInterval, 'set-up: the fake setInterval is in place');
      const { time, errors } = started(st, w, { held, opener: held.opener });
      await w.clock.runDue(); // the first round runs at the start
      assert.equal(held.pending.length, 1, `${step} is asked`);
      // The second chat may be opened by now; it is still before any retry is
      // due, 5 min after a line was queued or its chat opened (2026-12-28).
      time.now = NOW + 2 * MINUTE;
      await watch(w.clock, 200, (passed) => {
        assert.equal(held.asked, 1, `only one asked at ${passed} ms`);
        assert.equal(held.opened.length, step === 'open' ? 1 : 0, `opening count at ${passed} ms`);
      });
      held.answer(answer);
      await w.clock.runDue();
      assert.equal(held.opened.length, 1, 'the first is opened');
      assert.equal(held.pending.length, 0, 'and has ended');
      time.now = NOW + 3 * MINUTE;
      await w.clock.runDue();
      assert.equal(held.pending.length, 0, 'no round runs before the next tick: the fake timers took over');
      await w.clock.advance(10);
      assert.equal(held.pending.length, 1, 'the second has its turn');
      held.answer(answer);
      await w.clock.runDue();
      assert.equal(held.opened.length, 2, 'the second is opened');
      assert.equal(held.live, 0, 'and has ended');
      assert.deepEqual(held.opened, [CHAT, OTHER]);
      assert.equal(held.most, 1, 'one call at a time');
      assert.deepEqual(errors, []);
    });
  }
});

test('stop() ends only when the running round and the running opening are both over, and nothing runs after it', { timeout: 30_000 }, async (t) => {
  for (const first of ['the round', 'the opening']) {
    await t.test(`${first} ends first`, async (st) => {
      const w = await waitingWorld(st, { hold: true });
      const held = heldOpener('open');
      const lines = [];
      const queue = (chat) => new Promise((resolve) => lines.push({ chat, resolve }));
      const { running, errors } = started(st, w, { held, opener: held.opener, queue });
      w.s.onCleanup(() => lines.forEach(({ resolve }) => resolve(true)));
      await w.clock.until(() => held.pending.length === 1, 'the open to run', 200);
      await w.notice('review', NOW + GIVEN);
      await w.clock.until(() => lines.length === 1, "the other chat's line to be on its way", 200);
      const askedBefore = held.asked;
      const openedBefore = held.opened.length;
      const linesBefore = lines.length;
      let over = false;
      const stopped = Promise.resolve(running.stop()).then(() => { over = true; });
      await watch(w.clock, 50, () => {
        assert.equal(over, false, 'both still run');
      });
      const ends = [() => lines[0].resolve(true), () => held.answer(true)];
      if (first === 'the opening') ends.reverse();
      ends[0]();
      await watch(w.clock, 50, () => {
        assert.equal(over, false, `only ${first} is over`);
      });
      ends[1]();
      await w.clock.runDue();
      assert.equal(over, true, 'stop() ends at once once both are over');
      await w.clock.finish(stopped, 'stop() to end', 0);
      assert.equal(held.asked, askedBefore, 'no late behind immediately after stop');
      assert.equal(held.opened.length, openedBefore, 'no late open immediately after stop');
      assert.equal(lines.length, linesBefore, 'no late queue immediately after stop');
      await watch(w.clock, 100, (passed) => {
        assert.equal(held.asked, askedBefore, `no late behind ${passed} ms after stop`);
        assert.equal(held.opened.length, openedBefore, `no late open ${passed} ms after stop`);
        assert.equal(lines.length, linesBefore, `no late queue ${passed} ms after stop`);
      });
      assert.equal(held.asked, 1);
      assert.deepEqual(held.opened, [CHAT]);
      assert.deepEqual(lines.map(({ chat }) => chat), [OTHER]);
      assert.deepEqual(errors, []);
    });
  }
});

test('no opening begins after stop(), also when a round was still running or the front app was still asked', { timeout: 30_000 }, async (t) => {
  await t.test('a round was running', async (st) => {
    const w = await waitingWorld(st, { hold: true });
    await w.notice('review', NOW + GIVEN);
    const held = heldOpener();
    const lines = [];
    const queue = () => new Promise((resolve) => lines.push(resolve));
    const { time, running, errors } = started(st, w, { held, now: NOW + GIVEN - 1, opener: held.opener, queue });
    w.s.onCleanup(() => lines.forEach((resolve) => resolve(true)));
    await w.clock.until(() => lines.length === 1, 'a line to be on its way', 200);
    time.now = NOW + GIVEN; // from now on CHAT is due
    const askedBefore = held.asked;
    const openedBefore = held.opened.length;
    let over = false;
    const stopped = Promise.resolve(running.stop()).then(() => { over = true; });
    lines[0](true);
    await w.clock.runDue();
    assert.equal(over, true, 'stop() ends at once once the round ends');
    await w.clock.finish(stopped, 'stop() to end', 0);
    assert.equal(held.asked, askedBefore, 'no late behind immediately after stop');
    assert.equal(held.opened.length, openedBefore, 'no late open immediately after stop');
    await watch(w.clock, 100, (passed) => {
      assert.equal(held.asked, askedBefore, `no late behind ${passed} ms after stop`);
      assert.equal(held.opened.length, openedBefore, `no late open ${passed} ms after stop`);
    });
    assert.deepEqual(held.opened, []);
    assert.deepEqual(errors, []);
  });
  await t.test('the front app was asked', async (st) => {
    const w = await waitingWorld(st, { hold: true });
    const held = heldOpener('behind');
    const { running } = started(st, w, { held, opener: held.opener });
    await w.clock.until(() => held.pending.length === 1, 'the front app to be asked', 200);
    const askedBefore = held.asked;
    const openedBefore = held.opened.length;
    let over = false;
    const stopped = Promise.resolve(running.stop()).then(() => { over = true; });
    held.answer(FRONT);
    await w.clock.runDue();
    assert.equal(over, true, 'stop() ends at once once the front app question ends');
    await w.clock.finish(stopped, 'stop() to end', 0);
    assert.equal(held.asked, askedBefore, 'no late behind immediately after stop');
    assert.equal(held.opened.length, openedBefore, 'no late open immediately after stop');
    await watch(w.clock, 100, (passed) => {
      assert.equal(held.asked, askedBefore, `no late behind ${passed} ms after stop`);
      assert.equal(held.opened.length, openedBefore, `no late open ${passed} ms after stop`);
    });
    assert.deepEqual(held.opened, []);
    assert.deepEqual(lines(w.store, CHAT), WAITING, 'not marked: the next mailroom opens it');
  });
});

test('an opener that rejects or throws reaches onError, and the rounds and later openings go on', { timeout: 30_000 }, async (t) => {
  const boom = new Error('boom');
  const cases = [
    ['behind rejects', 'behind', async () => { throw boom; }],
    ['behind throws at once', 'behind', () => { throw boom; }],
    ['open rejects', 'open', async () => { throw boom; }],
  ];
  for (const [what, step, bad] of cases) {
    for (const callbackThrows of [false, true]) {
      await t.test(`${what}${callbackThrows ? ', and so does onError' : ''}`, async (st) => {
        const w = await waitingWorld(st, { hold: true });
        const errors = [];
        const opened = [];
        let broken = true;
        const opener = {
          behind: (options) => (broken && step === 'behind' ? bad(options) : Promise.resolve(FRONT)),
          open: (chat) => { opened.push(chat); return broken && step === 'open' ? bad() : Promise.resolve(true); },
        };
        const onError = (error) => { errors.push(error); if (callbackThrows) throw new Error('the callback fails too'); };
        const { time } = started(st, w, { opener, onError });
        await w.clock.until(() => errors.length > 0, 'the error to reach onError', 200);
        assert.ok(errors.every((error) => error === boom), String(errors));
        broken = false;
        await w.notice('review', NOW + GIVEN);
        await w.clock.until(() => w.q.calls.length === 2, "the other chat's line to be queued", 200);
        // After a broken question CHAT is still to be opened; after a broken open only OTHER is.
        // Before any retry is due, 5 min after a line went out (2026-12-28).
        time.now = NOW + 2 * MINUTE;
        const next = step === 'behind' ? CHAT : OTHER;
        await w.clock.until(() => opened.includes(next), 'a later opening', 200);
      });
    }
  }
});
