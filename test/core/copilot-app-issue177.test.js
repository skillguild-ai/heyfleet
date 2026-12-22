// Tests for issue 177: core/copilot-app.js, APP_EXECUTABLE and copilotReady:
// does the GitHub Copilot app itself run, and has it run long enough?
//
// Requirement: issue 177, box 3 ("The app closed: nothing is sent, nothing
// opens the app"). The app's own `github session send` is what wakes a chat, so
// the answer must be no for everything that is not the running app.
//
// The real /bin/ps is never run: `run` is a stand-in. For the test of the
// default `run`, node:child_process's execFile is replaced before the module is
// loaded, so nothing real can start.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { repoRoot } from './helpers/procs.js';

// Written out here, not imported, so a wrong constant in the module is caught.
const APP = '/Applications/GitHub Copilot.app/Contents/MacOS/github';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// execFile for the default `run`: works with promisify and with a callback.
const defaultRuns = [];
const execFileStandIn = (file, args, options, callback) => {
  defaultRuns.push([file, args, options]);
  const done = typeof options === 'function' ? options : callback;
  setImmediate(() => done?.(null, `   10:00 ${APP}\n`, ''));
  return { kill() {}, on() {}, once() {} };
};
execFileStandIn[promisify.custom] = async (file, args, options) => {
  defaultRuns.push([file, args, options]);
  return { stdout: `   10:00 ${APP}\n`, stderr: '' };
};
childProcess.execFile = execFileStandIn;
syncBuiltinESMExports();

const load = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-app.js')).href);

// A stand-in for run: `answer` is the stdout text, or a function that returns
// (or throws) what run gives.
function ps(answer) {
  const runs = [];
  const p = {
    runs,
    answer,
    run: (file, args, options) => {
      runs.push([file, args, options]);
      if (typeof p.answer === 'function') return p.answer();
      return Promise.resolve({ stdout: p.answer, stderr: '' });
    },
  };
  return p;
}

// ps output: other processes around the given lines, times right-aligned.
const table = (...lines) =>
  [['12-03:04:05', '/sbin/launchd'], ...lines, ['01:02:03', '/usr/libexec/logd']]
    .map(([etime, args]) => `${etime.padStart(11)} ${args}`)
    .join('\n') + '\n';

// The answer of a new copilotReady for this ps output.
async function ask(stdout, options = {}) {
  const { copilotReady } = await load();
  return copilotReady({ run: ps(stdout).run, ...options })();
}

test('APP_EXECUTABLE is the GitHub Copilot app\'s own github binary', async () => {
  assert.equal((await load()).APP_EXECUTABLE, APP);
});

test('copilotReady asks /bin/ps for the elapsed time and command line of this user\'s processes, with a time limit, SIGKILL and no shell; the app running for long gives true', async () => {
  const { copilotReady } = await load();
  const p = ps(table(['10:00', APP]));
  assert.equal(await copilotReady({ run: p.run })(), true);
  assert.equal(p.runs.length, 1);
  const [file, args, options] = p.runs[0];
  assert.equal(file, '/bin/ps');
  assert.deepEqual(args, ['-xww', '-o', 'etime=,args=']);
  assert.ok(Number.isFinite(options?.timeout) && options.timeout > 0 && options.timeout <= 30_000, `a time limit: ${options?.timeout}`);
  assert.equal(options.killSignal, 'SIGKILL');
  assert.ok(!options.shell, 'no shell');
});

test('with no run given, copilotReady runs /bin/ps through execFile', async () => {
  const { copilotReady } = await load();
  defaultRuns.length = 0;
  assert.equal(await copilotReady()(), true, 'the stand-in for execFile says the app has run for 10 minutes');
  assert.deepEqual(defaultRuns.map(([file, args]) => [file, args]), [['/bin/ps', ['-xww', '-o', 'etime=,args=']]]);
});

test('the app must have run for minAgeMs: 20 s by default, and every form of ps\'s elapsed time is read right', async () => {
  assert.equal(await ask(table(['00:19', APP])), false, '19 s, default');
  assert.equal(await ask(table(['00:20', APP])), true, '20 s, default');
  const cases = [
    ['00:00', 0],
    ['00:59', 59 * SECOND],
    ['01:00', MINUTE],
    ['59:59', 59 * MINUTE + 59 * SECOND],
    ['01:00:00', HOUR],
    ['23:59:59', DAY - SECOND],
    ['1-00:00:00', DAY],
    ['01-00:00:00', DAY],
    ['02-03:04:05', 2 * DAY + 3 * HOUR + 4 * MINUTE + 5 * SECOND],
    ['123-00:00:01', 123 * DAY + SECOND],
  ];
  for (const [etime, age] of cases) {
    assert.equal(await ask(table([etime, APP]), { minAgeMs: age }), true, `${etime} is ${age} ms`);
    assert.equal(await ask(table([etime, APP]), { minAgeMs: age + 1 }), false, `${etime} is no more than ${age} ms`);
  }
});

test('only the app itself counts: its path alone, or with an argument that starts with -', async () => {
  for (const args of [APP, `${APP} --hidden`, `${APP} -psn_0_12345`, `${APP} --open-url x session send`]) {
    assert.equal(await ask(table(['10:00', args])), true, args);
  }
  const others = [
    `${APP} session send 1a2b3c4d-1111-4222-8333-944445555666 heyfleet: 1 unread for kb`, // the command line tool
    `${APP} session list --json`,
    `${APP} session`,
    `${APP}-something`,
    `${APP}-helper --type=renderer`,
    `${APP}2`,
    `${APP}/x`,
    `/bin/zsh -c ${APP}`,
    `/bin/zsh -c '${APP}' --hidden`,
    `grep ${APP}`,
    `/usr/bin/open -a ${APP} --hidden`,
    `/Volumes/x${APP}`,
    `/Users/someone${APP} --hidden`,
    '/Applications/GitHub Copilot.app/Contents/MacOS/GitHub',
    '/Applications/GitHub Copilot.app/Contents/Frameworks/GitHub Copilot Helper.app/Contents/MacOS/GitHub Copilot Helper --type=gpu',
    '/Applications/GitHub Copilot Beta.app/Contents/MacOS/github',
    '/Users/someone/Library/Caches/copilot-sdk/cli/1.0.126-4/copilot-runtime',
    'github',
  ];
  for (const args of others) assert.equal(await ask(table(['10:00', args])), false, args);
  assert.equal(await ask(table(...others.map((args) => ['10:00', args]))), false, 'all of them together');
  // The app among them, anywhere in the list.
  assert.equal(await ask(table(...others.map((args) => ['10:00', args]), ['10:00', APP])), true, 'the app last');
  assert.equal(await ask(table(['10:00', APP], ...others.map((args) => ['10:00', args]))), true, 'the app first');
});

test('the age is the app\'s own: an app that has just started is not ready beside an old command line tool or another old process', async () => {
  assert.equal(await ask(table(['10:00', `${APP} session send x y`], ['00:05', APP], ['5-00:00:00', '/bin/zsh'])), false);
});

test('ps that fails, times out, throws or prints nonsense gives false, never a throw', async () => {
  const killed = Object.assign(new Error('Command failed: /bin/ps'), { killed: true, signal: 'SIGKILL', code: null, stdout: '', stderr: '' });
  const partly = Object.assign(new Error('Command failed: /bin/ps'), { code: 1, stdout: table(['10:00', APP]), stderr: '' });
  const answers = [
    ['spawn error', async () => { throw Object.assign(new Error('spawn /bin/ps ENOENT'), { code: 'ENOENT' }); }],
    ['time-out', async () => { throw killed; }],
    ['exit 1, with some output', async () => { throw partly; }],
    ['run throws at once', () => { throw new Error('boom'); }],
    ['no result', async () => undefined],
    ['null', async () => null],
    ['no stdout', async () => ({})],
    ['stdout null', async () => ({ stdout: null })],
    ['nothing', ''],
    ['an empty line', '\n'],
    ['no time', `${APP}\n`],
    ['a time that is none', `          - ${APP}\n`],
    ['words for a time', `ab:cd ${APP}\n`],
    ['a time with no colon', `99999 ${APP}\n`],
    ['bytes', '\u0000\u0001\ufffd\n\ufffd'],
  ];
  const { copilotReady } = await load();
  for (const [what, answer] of answers) {
    let got;
    await assert.doesNotReject(async () => { got = await copilotReady({ run: ps(answer).run })(); }, what);
    assert.equal(got, false, what);
  }
});

test('a no is kept for againMs (10 s by default), whatever the reason; then ps is asked again', async () => {
  const { copilotReady } = await load();
  const reasons = [
    ['the app does not run', table()],
    ['the app is too young', table(['00:03', APP])],
    ['ps failed', async () => { throw new Error('boom'); }],
  ];
  for (const [what, answer] of reasons) {
    for (const [againMs, options] of [[10_000, {}], [500, { againMs: 500 }]]) {
      let now = 1_800_000_000_000;
      const p = ps(answer);
      const ready = copilotReady({ run: p.run, clock: () => now, ...options });
      assert.equal(await ready(), false, what);
      p.answer = table(['10:00', APP]); // from here on ps would say yes
      now += 1;
      assert.equal(await ready(), false, `${what}: kept`);
      now += againMs - 2;
      assert.equal(await ready(), false, `${what}: kept until ${againMs} ms`);
      assert.equal(p.runs.length, 1, `${what}: ps not run again meanwhile`);
      now += 2;
      assert.equal(await ready(), true, `${what}: asked again after ${againMs} ms`);
      assert.equal(p.runs.length, 2);
    }
  }
});

test('a yes is never kept: ps is asked each time, so an app that was just closed is seen at once, and that no is kept in turn', async () => {
  const { copilotReady } = await load();
  let now = 1_800_000_000_000;
  const p = ps(table(['10:00', APP]));
  const ready = copilotReady({ run: p.run, clock: () => now });
  assert.equal(await ready(), true);
  assert.equal(await ready(), true);
  assert.equal(p.runs.length, 2);
  p.answer = table();
  assert.equal(await ready(), false, 'closed');
  p.answer = table(['10:00', APP]);
  assert.equal(await ready(), false, 'the no is kept');
  assert.equal(p.runs.length, 3);
  now += 10_001;
  assert.equal(await ready(), true);
});

test('two copilotReady functions keep their answers apart', async () => {
  const { copilotReady } = await load();
  const no = ps(table());
  const yes = ps(table(['10:00', APP]));
  assert.equal(await copilotReady({ run: no.run })(), false);
  assert.equal(await copilotReady({ run: yes.run })(), true);
});
