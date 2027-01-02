// Tests of the opener of the Codex plugin:
// plugins/codex/scripts/opener.js chatOpener({ run, clock, againMs, timeoutMs,
// platform }) -> { behind({ signal }), open(chat, { signal }) } or null.
// Changed on 2026-12-22: behind gives { app, askedAt } (the bundle id of the app
// in front, and when it asked for the idle time), or null for a no, and asks
// three more questions; open looks for up to 3 s afterwards. The tests of what is
// new there: front-issue185.test.js.
// Spec: openspec/specs/harness-plugins/spec.md
//   "A Codex chat that is not loaded is woken too": the documented link in the
//   background, never ChatGPT to the front, nothing opened while ChatGPT is in
//   front, does not run or gives no clear answer, and only for a UUID.
//
// `run` is always a stand-in: no test runs the real open or lsappinfo. Where a
// real child is needed (the time limit and the kill), it is this test's own
// node. The answers of lsappinfo are the ones seen on a real Mac, written
// out here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { scriptsDir } from './helpers.js';

const realExecFile = promisify(execFile);

// Loaded per test, so that a missing module fails each test by name.
const chatOpener = async (options) => (await import(pathToFileURL(path.join(scriptsDir, 'opener.js')).href)).chatOpener(options);

const CHAT = '019b3a51-7d10-7c21-9a01-0a1b2c3d4e5f';
const T = 1_800_000_000_000;

const answer = ({ front = false, bundle = 'com.openai.codex', bundlePath = '[ NULL ]' } = {}) =>
  `[ NULL ]  ASN:0x0-0x19ec8eaf: ${front ? '(in front) ' : ''}\n    bundleID="${bundle}"\n    bundle path=${bundlePath} \n    executable path=[ NULL ] \n !cgsConnection\n`;
const BEHIND = answer();
const FRONT = answer({ front: true });

const failure = (props) => Object.assign(new Error('Command failed'), props);

const FINDER = 'com.apple.finder';
const FINDER_ASN = 'ASN:0x0-0x35035:';
const yesAt = (askedAt) => ({ app: FINDER, askedAt }); // what behind gives for a yes
const isLink = (file, args) => file === '/usr/bin/open' && args[0] === '-g';
const isQuestion = (file, args) => file === '/usr/bin/lsappinfo' && args.at(-1) === 'com.openai.codex';

// The answers of a Mac where ChatGPT is behind Finder and nobody has used the
// keyboard or the mouse for a minute.
function usual(file, args) {
  if (file === '/usr/sbin/ioreg') return '      "HIDIdleTime" = 60000000000\n';
  if (file !== '/usr/bin/lsappinfo') return '';
  if (args[0] === 'front') return `${FINDER_ASN}\n`;
  return isQuestion(file, args) ? BEHIND : answer({ front: true, bundle: FINDER });
}

// A stand-in for promisified execFile. `reply`: the text on stdout or an Error
// to reject with, for the call that `about` names (the question whether ChatGPT
// is behind, unless given); the other tools answer as usual. Or a function that
// gives (or throws) either, for every tool.
function fakeRun(reply = '', about = isQuestion) {
  const runs = [];
  const state = { reply };
  const run = (file, args, options) => {
    runs.push({ file, args, options });
    let value;
    if (typeof state.reply === 'function') value = state.reply(file, args);
    else value = about(file, args) ? state.reply : usual(file, args);
    return value instanceof Error ? Promise.reject(value) : Promise.resolve({ stdout: value, stderr: '' });
  };
  return { runs, run, say: (next) => { state.reply = next; } };
}

const links = (runs) => runs.filter((r) => r.file === '/usr/bin/open');

// A clock that only the opener's own waiting, or the test, moves.
function heldTime(now = T) {
  const time = { now };
  const sleep = async (ms) => {
    time.now += ms;
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { time, clock: () => time.now, sleep };
}

// Pure event-loop settlement check for in-memory promises (no real timer).
async function settledNow(promise, what) {
  let settled = false;
  const wrapped = Promise.resolve(promise).finally(() => { settled = true; });
  for (let i = 0; i < 4 && !settled; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, true, `${what}: did not settle on event-loop turns`);
  return wrapped;
}

// A run that ends only when its child is killed, as execFile's promise does.
function hangingRun() {
  const runs = [];
  const kills = [];
  const run = (file, args, options) => {
    runs.push({ file, args, options });
    let reject;
    const pending = new Promise((_, no) => { reject = no; });
    pending.child = {
      kill(signal) {
        kills.push(signal);
        reject(failure({ killed: true, signal, code: null }));
        return true;
      },
    };
    return pending;
  };
  return { runs, kills, run };
}

async function setUp(reply, { now = T, about, ...options } = {}) {
  const fake = fakeRun(reply, about);
  const { time, clock, sleep } = heldTime(now);
  const opener = await chatOpener({ run: fake.run, clock, sleep, platform: 'darwin', ...options });
  return { ...fake, time, opener };
}

function assertOptions(options, timeout) {
  assert.equal(options.shell, false, 'no shell');
  assert.equal(options.killSignal, 'SIGKILL', 'a child cannot trap the kill');
  assert.equal(options.timeout, timeout, 'the time limit');
}

// ------------------------------------------------------------ the platform

test('chatOpener is null where the platform is not darwin, and runs nothing', async () => {
  for (const platform of ['linux', 'win32']) {
    const fake = fakeRun(BEHIND);
    assert.equal(await chatOpener({ run: fake.run, clock: () => T, platform }), null, platform);
    assert.deepEqual(fake.runs, [], platform);
  }
  const fake = fakeRun(BEHIND);
  const opener = await chatOpener({ run: fake.run, clock: () => T, platform: 'darwin' });
  assert.equal(typeof opener.behind, 'function');
  assert.equal(typeof opener.open, 'function');
  assert.deepEqual(fake.runs, [], 'making the opener runs nothing');
});

// ------------------------------------------------------------ behind

test('behind asks lsappinfo by its full path with exactly the arguments, no shell, SIGKILL and a time limit', async () => {
  const w = await setUp(BEHIND);
  assert.deepEqual(await w.opener.behind({}), yesAt(T));
  assert.equal(w.runs.length, 4, 'this question and three more');
  assert.equal(w.runs[0].file, '/usr/bin/lsappinfo');
  assert.deepEqual(w.runs[0].args, ['info', '-only', 'bundleid', 'com.openai.codex']);
  assertOptions(w.runs[0].options, 10_000);

  const short = await setUp(BEHIND, { timeoutMs: 1234 });
  await short.opener.behind({});
  assertOptions(short.runs[0].options, 1234);
});

test('behind gives the app in front only when ChatGPT runs and is not in front; for every other answer null', async () => {
  assert.deepEqual(await (await setUp(BEHIND)).opener.behind({}), yesAt(T), 'runs, not in front');
  const no = [
    ['in front', FRONT],
    ['does not run: empty output', ''],
    ['only white space', ' \n'],
    ['another bundle', answer({ bundle: 'com.apple.finder' })],
    ['a bundle that starts with the name', answer({ bundle: 'com.openai.codex.helper' })],
    ['a bundle that ends with the name', answer({ bundle: 'org.com.openai.codex' })],
    ['another bundle whose path holds the name', answer({ bundle: 'com.apple.finder', bundlePath: '"/x/com.openai.codex"' })],
    ['cut off before the bundle', '[ NULL ]  ASN:0x0-0x19ec8eaf: \n'],
    ['garbage', 'usage: lsappinfo [options]\n'],
    ['a JSON text', '{"front":false}'],
  ];
  for (const [what, text] of no) assert.equal(await (await setUp(text)).opener.behind({}), null, what);
});

test('behind gives null, never throws, when lsappinfo fails, times out, gives no text or run throws', async () => {
  const cases = [
    ['non-zero exit', failure({ code: 1, killed: false, signal: null, stdout: BEHIND })],
    ['not there', failure({ code: 'ENOENT', syscall: 'spawn /usr/bin/lsappinfo' })],
    ['timeout', failure({ killed: true, signal: 'SIGKILL', code: null, stdout: BEHIND })],
    ['run throws at once', () => { throw new Error('boom'); }],
    ['no stdout', () => undefined],
  ];
  for (const [what, reply] of cases) assert.equal(await (await setUp(reply)).opener.behind({}), null, what);
});

test('behind keeps a null for againMs without running the tool again; a yes is asked anew each time', async () => {
  for (const [what, first] of [['in front', FRONT], ['does not run', ''], ['failed', failure({ code: 1 })]]) {
    const w = await setUp(first);
    assert.equal(await w.opener.behind({}), null, what);
    w.say(BEHIND);
    w.time.now = T + 9_999;
    assert.equal(await w.opener.behind({}), null, `${what}: kept just before 10 s`);
    assert.equal(w.runs.length, 1, `${what}: the tool did not run again`);
    w.time.now = T + 10_000;
    assert.deepEqual(await w.opener.behind({}), yesAt(T + 10_000), `${what}: asked again at 10 s`);
    assert.equal(w.runs.length, 5, 'all four questions');
    // ChatGPT comes to the front right after: the yes must not be kept.
    w.say(FRONT);
    assert.equal(await w.opener.behind({}), null, `${what}: a yes is not kept`);
    assert.equal(w.runs.length, 6);
  }

  const custom = await setUp(FRONT, { againMs: 500 });
  assert.equal(await custom.opener.behind({}), null);
  custom.say(BEHIND);
  custom.time.now = T + 499;
  assert.equal(await custom.opener.behind({}), null);
  custom.time.now = T + 500;
  assert.deepEqual(await custom.opener.behind({}), yesAt(T + 500), 'againMs is the option\'s');
});

// ------------------------------------------------------------ open

test('open runs /usr/bin/open -g codex://threads/<chat> once, no shell, SIGKILL, a time limit, and gives true', async () => {
  const w = await setUp('', { about: isLink });
  assert.equal(await w.opener.open(CHAT, {}), true);
  assert.equal(links(w.runs).length, 1);
  assert.equal(w.runs[0].file, '/usr/bin/open');
  assert.deepEqual(w.runs[0].args, ['-g', `codex://threads/${CHAT}`], 'in the background (-g), the link and nothing else');
  assertOptions(w.runs[0].options, 10_000);

  const short = await setUp('', { about: isLink, timeoutMs: 1234 });
  assert.equal(await short.opener.open(CHAT, {}), true);
  assertOptions(short.runs[0].options, 1234);
});

test('open gives false and runs nothing for anything that is not a UUID', async () => {
  const w = await setUp('', { about: isLink });
  const no = [
    'chat-1', '', ' ', '-a', '--args',
    `${CHAT}\n`, ` ${CHAT}`, `${CHAT} `, `x${CHAT}`, `${CHAT}0`,
    `${CHAT}?prompt=x`, `${CHAT}/../new`, `${CHAT}\n${CHAT}`, `{${CHAT}}`, `urn:uuid:${CHAT}`,
    CHAT.slice(0, -1), CHAT.replace('a', 'g'), CHAT.replaceAll('-', ''), CHAT.replaceAll('-', '_'),
    `codex://threads/${CHAT}`, `$(touch x)`,
    null, undefined, 5, {}, [CHAT], { toString: () => CHAT },
  ];
  for (const chat of no) {
    assert.equal(await w.opener.open(chat, {}), false, JSON.stringify(chat) ?? String(chat));
    assert.deepEqual(w.runs, [], `nothing runs for ${JSON.stringify(chat) ?? String(chat)}`);
  }
  assert.equal(await w.opener.open(CHAT, {}), true, 'the contrast');
});

test('open gives false, never throws, on a failure, a timeout or a throwing run, and does not try again by itself', async () => {
  const cases = [
    ['non-zero exit', failure({ code: 1, killed: false, signal: null })],
    ['not there', failure({ code: 'ENOENT', syscall: 'spawn /usr/bin/open' })],
    ['timeout', failure({ killed: true, signal: 'SIGKILL', code: null })],
    ['run throws at once', () => { throw new Error('boom'); }],
  ];
  for (const [what, reply] of cases) {
    const w = await setUp(reply, { about: isLink });
    assert.equal(await w.opener.open(CHAT, {}), false, what);
    assert.equal(w.runs[0].file, '/usr/bin/open', what);
    assert.equal(links(w.runs).length, 1, `${what}: run once`);
  }
});

test('a front app that was in front does not make open refuse: the two are asked apart', async () => {
  const w = await setUp((file) => (file === '/usr/bin/open' ? '' : FRONT));
  assert.equal(await w.opener.behind({}), null);
  assert.equal(await w.opener.open(CHAT, {}), true);
  assert.deepEqual(w.runs.slice(0, 2).map((r) => r.file), ['/usr/bin/lsappinfo', '/usr/bin/open']);
  assert.equal(links(w.runs).length, 1);
});

// ------------------------------------------------------------ the signal

// The call, its no and its yes.
const CALLS = [
  ['behind', (opener, options) => opener.behind(options), null, yesAt(T)],
  ['open', (opener, options) => opener.open(CHAT, options), false, true],
];

test('when the signal aborts, the running child is killed with SIGKILL and the answer is a no', { timeout: 20_000 }, async (t) => {
  for (const [what, call, no] of CALLS) {
    await t.test(what, async () => {
      const hang = hangingRun();
      const { clock, sleep } = heldTime();
      const opener = await chatOpener({ run: hang.run, clock, sleep, platform: 'darwin' });
      const controller = new AbortController();
      const pending = call(opener, { signal: controller.signal });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(hang.runs.length, 1, 'set-up: the child runs');
      assert.deepEqual(hang.kills, [], 'not killed before the abort');
      controller.abort();
      assert.equal(await settledNow(pending, `${what} to settle after the abort`), no);
      assert.deepEqual(hang.kills, ['SIGKILL']);
    });
  }
});

test('with a signal that is aborted already nothing is left running and the answer is a no', { timeout: 20_000 }, async (t) => {
  for (const [what, call, no] of CALLS) {
    await t.test(what, async () => {
      const hang = hangingRun();
      const { clock, sleep } = heldTime();
      const opener = await chatOpener({ run: hang.run, clock, sleep, platform: 'darwin' });
      assert.equal(await settledNow(call(opener, { signal: AbortSignal.abort() }), `${what} to settle`), no);
      assert.equal(hang.kills.length, hang.runs.length, 'each child that started was killed');
    });
  }
});

test('behind with a signal that is aborted already runs no tool, and that null is not kept', async () => {
  const w = await setUp(BEHIND);
  assert.equal(await w.opener.behind({ signal: AbortSignal.abort() }), null);
  assert.deepEqual(w.runs, [], 'no tool runs');
  assert.deepEqual(await w.opener.behind({ signal: new AbortController().signal }), yesAt(T), 'the next question asks the tool, at the same time');
  assert.equal(w.runs.length, 4);
});

test('an abort after the child ended kills nothing', async (t) => {
  for (const [what, call, , yes] of CALLS) {
    await t.test(what, async () => {
      const kills = [];
      const run = (file, args) => Object.assign(Promise.resolve({ stdout: usual(file, args), stderr: '' }), { child: { kill: (signal) => kills.push(signal) } });
      const { clock, sleep } = heldTime();
      const opener = await chatOpener({ run, clock, sleep, platform: 'darwin' });
      const controller = new AbortController();
      assert.deepEqual(await call(opener, { signal: controller.signal }), yes);
      controller.abort();
      assert.deepEqual(kills, []);
    });
  }
});

// A real child (this test's own node, never open or lsappinfo) that ignores
// SIGTERM, in place of the first tool; what open asks after it answers as usual.
// MessageChannel keeps the child alive without a timer.
const STUBBORN = "process.on('SIGTERM', () => {}); new (require('node:worker_threads').MessageChannel)().port1.on('message', () => {}); process.stdout.write('up');";

function stubbornRun(t) {
  const children = [];
  const rawKills = [];
  const exits = [];
  const killCalls = [];
  t.after(async () => {
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child.exitCode === null && child.signalCode === null) rawKills[i]('SIGKILL');
      await exits[i];
    }
  });
  const up = Promise.withResolvers();
  up.promise.catch(() => {});
  let ready = false;
  const run = (file, args, options) => {
    if (children.length > 0) return Promise.resolve({ stdout: usual(file, args), stderr: '' });
    const pending = realExecFile(process.execPath, ['-e', STUBBORN], options);
    const { child } = pending;
    const rawKill = child.kill.bind(child);
    child.kill = function kill(signal, ...rest) {
      killCalls.push(signal);
      return Reflect.apply(rawKill, this, [signal, ...rest]);
    };
    children.push(child);
    rawKills.push(rawKill);
    exits.push(new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal }))));
    child.once('exit', (code, signal) => {
      if (!ready) up.reject(new Error(`child exited before ready (code=${code}, signal=${signal})`));
    });
    child.once('error', (error) => {
      if (!ready) up.reject(error);
    });
    child.stdout.once('data', () => {
      ready = true;
      up.resolve();
    });
    return pending;
  };
  return { children, killCalls, run, up: up.promise };
}

test('a real child that ignores SIGTERM is ended by the time limit, and by the abort', { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
  for (const [what, call, no] of CALLS) {
    await t.test(`${what}: the time limit`, async (st) => {
      // Real execFile timeout / killSignal: 'SIGKILL' on a real Node child is
      // the literal contract under test here; only the test's own 60 s safety
      // timeout bounds the wait so machine load cannot decide the result.
      const real = stubbornRun(st);
      const { clock, sleep } = heldTime();
      const opener = await chatOpener({ run: real.run, clock, sleep, platform: 'darwin', timeoutMs: 500 });
      assert.equal(await call(opener, {}), no);
      assert.equal(real.children[0].signalCode, 'SIGKILL');
    });
    await t.test(`${what}: the abort`, async (st) => {
      // timeoutMs: 0 disables the competing execFile deadline so only the
      // abort can kill the child; bounded only by the 60 s safety timeout.
      const real = stubbornRun(st);
      const { clock, sleep } = heldTime();
      const opener = await chatOpener({ run: real.run, clock, sleep, platform: 'darwin', timeoutMs: 0 });
      const controller = new AbortController();
      const pending = call(opener, { signal: controller.signal });
      await real.up;
      assert.deepEqual(real.killCalls, [], 'no kill before abort');
      controller.abort();
      assert.ok(real.killCalls.includes('SIGKILL'), 'abort requested SIGKILL');
      assert.equal(await pending, no);
      assert.equal(real.children[0].signalCode, 'SIGKILL');
    });
  }
});
