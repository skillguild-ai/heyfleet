// Tests for issue 179, the opener of the Codex plugin:
// plugins/codex/scripts/opener.js chatOpener({ run, clock, againMs, timeoutMs,
// platform }) -> { behind({ signal }), open(chat, { signal }) } or null.
// Requirement: work/issue-179/interface.md "plugins/codex/scripts/opener.js".
// Spec: openspec/changes/wake-unloaded-codex-chat/specs/harness-plugins/spec.md
//   "A Codex chat that is not loaded is woken too": the documented link in the
//   background, never ChatGPT to the front, nothing opened while ChatGPT is in
//   front, does not run or gives no clear answer, and only for a UUID.
//
// `run` is always a stand-in: no test runs the real open or lsappinfo. Where a
// real child is needed (the time limit and the kill), it is this test's own
// node. The answers of lsappinfo are the ones seen on the owner's Mac, written
// out in the interface.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { scriptsDir, within } from './helpers.js';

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

// A stand-in for promisified execFile. `reply`: the text on stdout, an Error to
// reject with, or a function that gives (or throws) either.
function fakeRun(reply = '') {
  const runs = [];
  const state = { reply };
  const run = (file, args, options) => {
    runs.push({ file, args, options });
    const value = typeof state.reply === 'function' ? state.reply(file, args) : state.reply;
    return value instanceof Error ? Promise.reject(value) : Promise.resolve({ stdout: value, stderr: '' });
  };
  return { runs, run, say: (next) => { state.reply = next; } };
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

async function setUp(reply, { now = T, ...options } = {}) {
  const fake = fakeRun(reply);
  const time = { now };
  const opener = await chatOpener({ run: fake.run, clock: () => time.now, platform: 'darwin', ...options });
  return { ...fake, time, opener };
}

function assertOptions(options, timeout) {
  assert.equal(options.shell, false, 'no shell');
  assert.equal(options.killSignal, 'SIGKILL', 'a child cannot trap the kill');
  assert.equal(options.timeout, timeout, 'the time limit');
}

// ------------------------------------------------------------ the platform

test('179 chatOpener is null where the platform is not darwin, and runs nothing', async () => {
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

test('179 behind asks lsappinfo by its full path with exactly the arguments, no shell, SIGKILL and a time limit', async () => {
  const w = await setUp(BEHIND);
  assert.equal(await w.opener.behind({}), true);
  assert.equal(w.runs.length, 1);
  assert.equal(w.runs[0].file, '/usr/bin/lsappinfo');
  assert.deepEqual(w.runs[0].args, ['info', '-only', 'bundleid', 'com.openai.codex']);
  assertOptions(w.runs[0].options, 10_000);

  const short = await setUp(BEHIND, { timeoutMs: 1234 });
  await short.opener.behind({});
  assertOptions(short.runs[0].options, 1234);
});

test('179 behind is true only when ChatGPT runs and is not in front; every other answer is false', async () => {
  assert.equal(await (await setUp(BEHIND)).opener.behind({}), true, 'runs, not in front');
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
  for (const [what, text] of no) assert.equal(await (await setUp(text)).opener.behind({}), false, what);
});

test('179 behind gives false, never throws, when lsappinfo fails, times out, gives no text or run throws', async () => {
  const cases = [
    ['non-zero exit', failure({ code: 1, killed: false, signal: null, stdout: BEHIND })],
    ['not there', failure({ code: 'ENOENT', syscall: 'spawn /usr/bin/lsappinfo' })],
    ['timeout', failure({ killed: true, signal: 'SIGKILL', code: null, stdout: BEHIND })],
    ['run throws at once', () => { throw new Error('boom'); }],
    ['no stdout', () => undefined],
  ];
  for (const [what, reply] of cases) assert.equal(await (await setUp(reply)).opener.behind({}), false, what);
});

test('179 behind keeps a false for againMs without running the tool again; a true is asked anew each time', async () => {
  for (const [what, first] of [['in front', FRONT], ['does not run', ''], ['failed', failure({ code: 1 })]]) {
    const w = await setUp(first);
    assert.equal(await w.opener.behind({}), false, what);
    w.say(BEHIND);
    w.time.now = T + 9_999;
    assert.equal(await w.opener.behind({}), false, `${what}: kept just before 10 s`);
    assert.equal(w.runs.length, 1, `${what}: the tool did not run again`);
    w.time.now = T + 10_000;
    assert.equal(await w.opener.behind({}), true, `${what}: asked again at 10 s`);
    assert.equal(w.runs.length, 2);
    // ChatGPT comes to the front right after: the true must not be kept.
    w.say(FRONT);
    assert.equal(await w.opener.behind({}), false, `${what}: a true is not kept`);
    assert.equal(w.runs.length, 3);
  }

  const custom = await setUp(FRONT, { againMs: 500 });
  assert.equal(await custom.opener.behind({}), false);
  custom.say(BEHIND);
  custom.time.now = T + 499;
  assert.equal(await custom.opener.behind({}), false);
  custom.time.now = T + 500;
  assert.equal(await custom.opener.behind({}), true, 'againMs is the option\'s');
});

// ------------------------------------------------------------ open

test('179 open runs /usr/bin/open -g codex://threads/<chat> once, no shell, SIGKILL, a time limit, and gives true', async () => {
  const w = await setUp('');
  assert.equal(await w.opener.open(CHAT, {}), true);
  assert.equal(w.runs.length, 1);
  assert.equal(w.runs[0].file, '/usr/bin/open');
  assert.deepEqual(w.runs[0].args, ['-g', `codex://threads/${CHAT}`], 'in the background (-g), the link and nothing else');
  assertOptions(w.runs[0].options, 10_000);

  const short = await setUp('', { timeoutMs: 1234 });
  assert.equal(await short.opener.open(CHAT, {}), true);
  assertOptions(short.runs[0].options, 1234);
});

test('179 open gives false and runs nothing for anything that is not a UUID', async () => {
  const w = await setUp('');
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

test('179 open gives false, never throws, on a failure, a timeout or a throwing run, and does not try again by itself', async () => {
  const cases = [
    ['non-zero exit', failure({ code: 1, killed: false, signal: null })],
    ['not there', failure({ code: 'ENOENT', syscall: 'spawn /usr/bin/open' })],
    ['timeout', failure({ killed: true, signal: 'SIGKILL', code: null })],
    ['run throws at once', () => { throw new Error('boom'); }],
  ];
  for (const [what, reply] of cases) {
    const w = await setUp(reply);
    assert.equal(await w.opener.open(CHAT, {}), false, what);
    assert.equal(w.runs.length, 1, `${what}: run once`);
  }
});

test('179 a front app that was in front does not make open refuse: the two are asked apart', async () => {
  const w = await setUp((file) => (file === '/usr/bin/open' ? '' : FRONT));
  assert.equal(await w.opener.behind({}), false);
  assert.equal(await w.opener.open(CHAT, {}), true);
  assert.deepEqual(w.runs.map((r) => r.file), ['/usr/bin/lsappinfo', '/usr/bin/open']);
});

// ------------------------------------------------------------ the signal

const CALLS = [
  ['behind', (opener, options) => opener.behind(options)],
  ['open', (opener, options) => opener.open(CHAT, options)],
];

test('179 when the signal aborts, the running child is killed with SIGKILL and the answer is false', { timeout: 20_000 }, async (t) => {
  for (const [what, call] of CALLS) {
    await t.test(what, async () => {
      const hang = hangingRun();
      const opener = await chatOpener({ run: hang.run, clock: () => T, platform: 'darwin' });
      const controller = new AbortController();
      const pending = call(opener, { signal: controller.signal });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(hang.runs.length, 1, 'set-up: the child runs');
      assert.deepEqual(hang.kills, [], 'not killed before the abort');
      controller.abort();
      assert.equal(await within(pending, 2000, `${what} to settle after the abort`), false);
      assert.deepEqual(hang.kills, ['SIGKILL']);
    });
  }
});

test('179 with a signal that is aborted already nothing is left running and the answer is false', { timeout: 20_000 }, async (t) => {
  for (const [what, call] of CALLS) {
    await t.test(what, async () => {
      const hang = hangingRun();
      const opener = await chatOpener({ run: hang.run, clock: () => T, platform: 'darwin' });
      assert.equal(await within(call(opener, { signal: AbortSignal.abort() }), 2000, `${what} to settle`), false);
      assert.equal(hang.kills.length, hang.runs.length, 'each child that started was killed');
    });
  }
});

test('179 behind with a signal that is aborted already runs no tool, and that false is not kept', async () => {
  const w = await setUp(BEHIND);
  assert.equal(await w.opener.behind({ signal: AbortSignal.abort() }), false);
  assert.deepEqual(w.runs, [], 'no tool runs');
  assert.equal(await w.opener.behind({ signal: new AbortController().signal }), true, 'the next question asks the tool, at the same time');
  assert.equal(w.runs.length, 1);
});

test('179 an abort after the child ended kills nothing', async (t) => {
  for (const [what, call] of CALLS) {
    await t.test(what, async () => {
      const kills = [];
      const run = () => Object.assign(Promise.resolve({ stdout: BEHIND, stderr: '' }), { child: { kill: (signal) => kills.push(signal) } });
      const opener = await chatOpener({ run, clock: () => T, platform: 'darwin' });
      const controller = new AbortController();
      assert.equal(await call(opener, { signal: controller.signal }), true);
      controller.abort();
      assert.deepEqual(kills, []);
    });
  }
});

// A real child (this test's own node, never open or lsappinfo) that ignores SIGTERM.
const STUBBORN = "process.on('SIGTERM', () => {}); process.stdout.write('up'); setInterval(() => {}, 1000);";

function stubbornRun(t) {
  const children = [];
  t.after(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const up = Promise.withResolvers();
  const run = (file, args, options) => {
    const pending = realExecFile(process.execPath, ['-e', STUBBORN], options);
    children.push(pending.child);
    pending.child.stdout.once('data', () => up.resolve());
    return pending;
  };
  return { children, run, up: up.promise };
}

test('179 a real child that ignores SIGTERM is ended by the time limit, and by the abort', { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
  for (const [what, call] of CALLS) {
    await t.test(`${what}: the time limit`, async (st) => {
      const real = stubbornRun(st);
      const opener = await chatOpener({ run: real.run, clock: () => T, platform: 'darwin', timeoutMs: 500 });
      assert.equal(await within(call(opener, {}), 2500, `${what} to give up`), false);
      assert.equal(real.children[0].signalCode, 'SIGKILL');
    });
    await t.test(`${what}: the abort`, async (st) => {
      const real = stubbornRun(st);
      const opener = await chatOpener({ run: real.run, clock: () => T, platform: 'darwin', timeoutMs: 50_000 });
      const controller = new AbortController();
      const pending = call(opener, { signal: controller.signal });
      await within(real.up, 5000, 'the child to be up');
      controller.abort();
      assert.equal(await within(pending, 2000, `${what} to stop`), false);
      assert.equal(real.children[0].signalCode, 'SIGKILL');
    });
  }
});
