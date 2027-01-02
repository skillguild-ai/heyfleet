// Tests of Orca's status bar item from the mailroom to Orca's host API:
// plugins/orca/worker.mjs (the op `status`, and what the worker shows by itself)
// and plugins/orca/bin/mailroom.js (showStatus of startOrcaMailroom, and main()).
// What there is to say is tested in status.test.js.
//
// Requirement: spec harness-plugins "The Orca status bar item says what is going
//   on" (2026-12-23: the item showed the same word all day, and said that all is
//   well while Heyfleet did not run), and message-delivery "A mailroom that
//   fails says so once" (the line of a mailroom that ends at each start).
//
// Time and cleanup (2026-12-31): no real time decides any result here. Every
// test except the last (which spawns the real mailroom program) drives Date,
// setTimeout and setInterval on its own mock clock, passes `now` into
// startWorker, and waits on explicit stream or child-process events rather than
// sleeping or polling. Every fixture stops its worker/mailroom and awaits all
// child processes inside `finally` before scratch() removes its folder, so
// cleanup never races an active mailroom or terminal.
//
// Orca's host API is a stand-in, and so is the mailroom's child process, except
// in the last test. Google is in memory; the notices are real and sealed.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn as spawnProgram } from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { main, startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { openStore } from '../../../core/store.js';
import { LOGIN_PROBLEM } from '../../../core/login.js';
import { LAST_MAIL, split } from '../../core/helpers/answers.js';
import { FORBIDDEN_CLI } from '../../core/helpers/not-set-up.js';
import { scratch } from '../../core/helpers/procs.js';
import { MINUTE, certs } from '../../core/helpers/messages.js';
import { PROBLEM } from '../../core/helpers/login-issue173.js';
import {
  C, FAST, HOME_S, KQ_ID, TOKENS,
  botHome, fakeOrca, fakeOrcaBin, makeBotFolder, messageState, orcaDir, orcaStore, ownChat, pluginDir, psOf,
  sendLineArgs,
} from './helpers.js';
import { googleForA, publish } from './copilot-helpers.js';

const T = { timeout: 60_000 };
const POSIX = { ...T, skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false };
const LONG = 20_000; // only a real-time safety limit on OS events
const NEVER = 600_000;
const RESTART_MS = 20;
const CHECK_EVERY_MS = 20;
// Local midday, well away from midnight in every time zone.
const START = new Date(2026, 11, 31, 12, 0, 0, 0).getTime();
// Mock-clock upper limit for stop(); above worker's 6 s SIGKILL fallback plus
// main()'s 5 s stop limit so a broken signal path still fails fast on an
// assertion instead of hanging.
const STOP_LIMIT_MS = 15_000;
const APPS = ['Claude Code', 'Codex', 'Antigravity', 'GitHub Copilot', 'Orca', 'another app'];
const STUCK = { state: 'problem' };
const BODY = 'the secret words of the sender';

const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'orca-plugin.json'), 'utf8'));

// Real timers captured before any test enables Node's mock timers, used only
// for event-loop turns and real-time safety limits on OS events.
const realSetImmediate = setImmediate;
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const TURNS = 6;

const realWithin = (promise, ms, what) => {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => realClearTimeout(timer)),
    new Promise((_, reject) => {
      timer = realSetTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
    }),
  ]);
};

// Puts Date, setTimeout and setInterval on a clock that only the test moves
// (restored when the test ends).
function ownClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: START });
  const clock = {
    passed: 0,
    async settle() {
      for (let i = 0; i < TURNS; i += 1) await turn();
    },
    async tick(ms) {
      clock.passed += ms; // first: timer callbacks run inside tick() and may read it
      t.mock.timers.tick(ms);
      await clock.settle();
    },
    async until(done, limitMs, { stepMs = 20, afterSettle = null } = {}) {
      await clock.settle();
      if (afterSettle) await afterSettle();
      await clock.settle();
      let moved = 0;
      while (!done() && moved < limitMs) {
        const step = Math.min(stepMs, limitMs - moved);
        moved += step;
        await clock.tick(step);
        if (afterSettle) {
          await afterSettle();
          await clock.settle();
        }
      }
      return Boolean(done());
    },
  };
  return clock;
}

// ------------------------------------------------------------ what an update must say

const FORMS = {
  setup: { icon: 'wrench', text: 'Set up Heyfleet', tone: 'accent' },
  problem: { icon: 'warning', text: 'Heyfleet problem', tone: 'warning' },
  login: { icon: 'warning', text: 'Google login', tone: 'warning' },
  well: { icon: 'flag', text: 'Heyfleet', tone: 'neutral' },
};

// The number in good English: 0 may be a word, and only one is singular.
function assertNumber(tooltip, today) {
  if (today === 0) assert.match(tooltip, /\b(0|no|none)\b/i);
  else if (today === 1) assert.match(tooltip, /\b(1|one|first)\b/i);
  else assert.match(tooltip, new RegExp(`\\b${today}\\b`));
  assert.doesNotMatch(tooltip, /\b(1|one) notices\b/i);
  if (today > 1) assert.doesNotMatch(tooltip, new RegExp(`\\b${today} notice\\b`, 'i'));
}

function assertForm(params, status) {
  const { tooltip, ...rest } = params;
  const form = status.state === 'notice' ? { icon: 'flag', text: `From ${status.app}`, tone: 'accent' } : FORMS[status.state];
  assert.deepEqual(rest, { id: 'mailroom', ...form });
  assert.ok(rest.text.length <= 64, rest.text);
  assert.equal(typeof tooltip, 'string');
  assert.ok(tooltip.length > 0 && tooltip.length <= 256, `${tooltip.length} characters`);
  assert.doesNotMatch(tooltip, /\n|[.!?]\s+\S/, `one sentence: ${tooltip}`);
  if (status.state === 'setup') {
    assert.match(tooltip, /\bnot set up\b/i, tooltip);
    assert.match(tooltip, /\bHeyfleet panel\b/i, tooltip);
    assert.match(tooltip, /\bask an Orca bot\b.*\bset up\b/i, tooltip);
    assert.doesNotMatch(tooltip, FORBIDDEN_CLI, tooltip);
  } else if (status.state === 'login') {
    assert.equal(tooltip, `Heyfleet: ${status.problem}`);
    assert.ok(tooltip.includes('gcloud auth login'), `Google login tooltip keeps gcloud auth login: ${tooltip}`);
  } else if (status.state === 'problem') {
    assert.match(tooltip, /\bno notices\b/i, tooltip);
    assert.match(tooltip, /\bask an Orca bot\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, tooltip);
    assert.match(tooltip, /\bquit Orca and open it again\b/i, tooltip);
    assert.doesNotMatch(tooltip, FORBIDDEN_CLI, tooltip);
  } else {
    assertNumber(tooltip, status.today);
    assert.match(tooltip, /\btoday\b/);
    if (status.state === 'notice') {
      assert.ok(tooltip.includes(status.app), tooltip);
      // With none today, it came in just before midnight.
      assert.match(tooltip, status.today === 0 ? /\bjust before midnight\b/ : /\bjust come in\b/);
      assert.doesNotMatch(tooltip, status.today === 0 ? /\bjust come in\b/ : /\bmidnight\b/);
    } else assert.match(tooltip, /Heyfleet.*\bon\b/);
  }
}

// ------------------------------------------------------------ the worker

function fakeChild() {
  const waiters = new Map();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 40173, exitCode: null, signalCode: null, answers: [],
  });
  readline.createInterface({ input: child.stdin }).on('line', (line) => {
    const answer = JSON.parse(line);
    child.answers.push(answer);
    const resolve = waiters.get(answer.id);
    if (resolve) {
      waiters.delete(answer.id);
      resolve(answer);
    }
  });
  child.waitAnswer = (id) => {
    const found = child.answers.find((a) => a.id === id);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => waiters.set(id, resolve));
  };
  child.end = (code = 0, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  child.kill = (signal = 'SIGTERM') => {
    realSetImmediate(() => child.end(null, signal));
    return true;
  };
  return child;
}

// Runs fn with a scratch worker on `clock`, and always stops the worker inside
// `finally` before scratch()'s t.after removes the folder.
// updates: the parameters of each statusBar.update, also of one that fails.
// handlers: the answers of other methods of the host.
// options: more options of startWorker.
async function withWorker(t, clock, { nodePath = true, update = () => ({}), handlers = {}, options = {} } = {}, fn) {
  const s = scratch(t, 'orca-status-worker-');
  const home = path.join(s.dir, 'home');
  const node = path.join(s.dir, 'node');
  const nodePathFile = path.join(orcaDir(home), 'node-path');
  fs.mkdirSync(orcaDir(home), { recursive: true });
  fs.writeFileSync(node, '');
  const w = {
    updates: [], logs: [], children: [],
    writeNodePath: () => fs.writeFileSync(nodePathFile, `${node}\n`),
    removeNodePath: () => fs.rmSync(nodePathFile),
    child(n) {
      const proc = w.children[n - 1];
      assert.ok(proc, `expected child ${n} to have started (have ${w.children.length})`);
      return proc;
    },
  };
  let id = 0;
  w.ask = (child, request) => {
    id += 1;
    const mine = id;
    const answer = child.waitAnswer(mine);
    child.stdout.write(`${JSON.stringify({ id: mine, ...request })}\n`);
    return realWithin(answer, LONG, `the answer to ${JSON.stringify(request)}`);
  };
  if (nodePath) w.writeNodePath();
  const worker = startWorker({
    home,
    host: {
      call(method, params) { // not async: a failing update throws at once
        if (Object.hasOwn(handlers, method)) return handlers[method];
        if (method !== 'statusBar.update') throw new Error(`no stand-in for ${method}`);
        w.updates.push(params);
        return update(w.updates.length);
      },
    },
    mailroomScript: path.join(s.dir, 'mailroom.js'),
    restartMs: RESTART_MS, checkEveryMs: CHECK_EVERY_MS, reopenEveryMs: NEVER, copilotEveryMs: NEVER,
    now: () => clock.passed,
    log: (line) => w.logs.push(line),
    spawn: () => {
      const child = fakeChild();
      w.children.push(child);
      return child;
    },
    ...options,
  });
  let stoppedOnce = null;
  w.stop = () => {
    stoppedOnce ??= (async () => {
      let done = false;
      let err = null;
      worker.stop().then(() => { done = true; }, (e) => { err = e; done = true; });
      const finished = await clock.until(() => done, STOP_LIMIT_MS, { stepMs: 20 });
      assert.equal(finished, true, 'worker.stop() did not finish');
      if (err) throw err;
    })();
    return stoppedOnce;
  };
  try {
    await fn(w);
  } finally {
    await w.stop();
  }
}

test('each status has its icon, text, tone and one-sentence tooltip, and is answered', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, {}, async (w) => {
    const child = w.child(1);
    const statuses = [
      { state: 'setup' },
      STUCK,
      { state: 'login', problem: PROBLEM },
      ...APPS.map((app, i) => ({ state: 'notice', app, today: i })), // 0: it came in just before midnight
      ...[0, 1, 2, 1234].map((today) => ({ state: 'well', today })),
    ];
    for (const [i, status] of statuses.entries()) {
      assert.equal((await w.ask(child, { op: 'status', ...status })).ok, true);
      assert.equal(w.updates.length, i + 1, 'one call for each');
      assertForm(w.updates[i], status);
    }
    assert.deepEqual(w.logs, []);
  });
});

test('Google login exception stays unchanged: core/login.js LOGIN_PROBLEM and Orca login tooltip still name gcloud auth login', T, async (t) => {
  assert.equal(LOGIN_PROBLEM, PROBLEM);
  assert.ok(LOGIN_PROBLEM.includes('gcloud auth login'), LOGIN_PROBLEM);
  const clock = ownClock(t);
  await withWorker(t, clock, {}, async (w) => {
    const child = w.child(1);
    assert.equal((await w.ask(child, { op: 'status', state: 'login', problem: LOGIN_PROBLEM })).ok, true);
    assert.equal(w.updates.length, 1);
    assertForm(w.updates[0], { state: 'login', problem: LOGIN_PROBLEM });
  });
});

test('an update that Orca never answers holds up no other request: a terminal is still opened', T, async (t) => {
  const clock = ownClock(t);
  const bot = '/Users/someone/.orca/bots/kq';
  let markUpdateSeen;
  const updateSeen = new Promise((resolve) => { markUpdateSeen = resolve; });
  await withWorker(t, clock, {
    update: () => {
      markUpdateSeen();
      return new Promise(() => {});
    },
    handlers: {
      'workspace.list': { workspaces: [{ id: 'ws-kq', kind: 'folder', path: bot }] },
      'terminal.create': { terminalId: 'term-1' },
    },
  }, async (w) => {
    const child = w.child(1);
    child.stdout.write(`${JSON.stringify({ id: 100, op: 'status', state: 'well', today: 0 })}\n`);
    await realWithin(updateSeen, LONG, 'the update that hangs');
    const { id, ...answer } = await w.ask(child, { op: 'open', path: bot, title: 'Heyfleet', command: 'true' });
    assert.deepEqual(answer, { ok: true, terminalId: 'term-1' });
    assert.deepEqual(child.answers.map((a) => a.id), [id], 'set-up: the update has no answer yet');
  });
});

test('the op `login` is gone', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, {}, async (w) => {
    const answer = await w.ask(w.child(1), { op: 'login', problem: PROBLEM });
    assert.equal(answer.ok, false);
    assert.deepEqual(w.updates, []);
  });
});

test('not set up: the worker itself says so at the start and at each check; calls that fail, at once or later, stop no check, and the mailroom starts once node-path is there', T, async (t) => {
  const clock = ownClock(t);
  const fails = [
    () => { throw new Error('no window'); },
    () => Promise.reject(new Error('no window')),
  ];
  await withWorker(t, clock, { nodePath: false, update: (n) => (n <= 4 ? fails[n % 2]() : {}) }, async (w) => {
    assert.equal(w.updates.length, 1, 'at the start');
    for (let i = 0; i < 5; i += 1) await clock.tick(CHECK_EVERY_MS);
    assert.equal(w.updates.length, 6, 'later checks say it too');
    assert.equal(w.children.length, 0);
    w.writeNodePath();
    await clock.tick(CHECK_EVERY_MS);
    assert.equal(w.children.length, 1, 'the mailroom started once node-path is there');
    const count = w.updates.length;
    for (let i = 0; i < 5; i += 1) await clock.tick(CHECK_EVERY_MS); // an absence: five checks' time
    assert.equal(w.updates.length, count, 'not said any more');
    for (const params of w.updates) assertForm(params, { state: 'setup' });
    assert.equal(w.logs.length, 1, `one line: ${JSON.stringify(w.logs)}`);
    assert.match(w.logs[0], /\bnot set up\b/i, w.logs[0]);
    assert.match(w.logs[0], /\bOrca\b/, w.logs[0]);
    assert.doesNotMatch(w.logs[0], FORBIDDEN_CLI, `worker not-set-up log must not order a CLI command: ${w.logs[0]}`);
  });
});

test('node-path is gone when the mailroom has ended: the item ends on the setup', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, {}, async (w) => {
    const child = w.child(1);
    await w.ask(child, { op: 'status', state: 'notice', app: 'Codex', today: 1 });
    w.removeNodePath();
    child.end(1);
    await clock.tick(RESTART_MS);
    assertForm(w.updates.at(-1), { state: 'setup' });
    await clock.tick(CHECK_EVERY_MS);
    await clock.tick(CHECK_EVERY_MS); // two more checks
    assertForm(w.updates.at(-1), { state: 'setup' });
    assert.equal(w.children.length, 1);
  });
});

test('a mailroom that ends while `From …` is shown: the worker shows that all is well, with the same number; it changes nothing else at the end of one that ran long enough', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, { options: { steadyMs: 0 } }, async (w) => {
    const show = (n, status) => w.ask(w.child(n), { op: 'status', ...status });
    await show(1, { state: 'well', today: 7 });
    const [seven] = w.updates;
    await show(1, { state: 'notice', app: 'Codex', today: 7 });
    w.child(1).end(1);
    await clock.tick(RESTART_MS);
    w.child(2);
    assert.equal(w.updates.length, 3);
    assert.deepEqual(w.updates[2], seven);

    w.child(2).end(1); // it showed nothing: all is well since the end before
    await clock.tick(RESTART_MS);
    await show(3, { state: 'login', problem: PROBLEM });
    w.child(3).end(1);
    await clock.tick(RESTART_MS);
    await show(4, { state: 'well', today: 7 });
    w.child(4).end(1);
    await clock.tick(RESTART_MS);
    w.child(5);
    assert.deepEqual(w.updates.slice(3).map((p) => p.text), ['Google login', 'Heyfleet']);
  });
});

// ------------------------------------------------------------ a mailroom that does not run

const texts = (w) => w.updates.map((p) => p.text);
const isStuck = (params) => assertForm(params, STUCK);

test('Damaged settings: a mailroom that ends soon after its start, twice in a row, is shown as a problem, once, whatever its exit was', T, async (t) => {
  const clock = ownClock(t);
  for (const end of [[1], [0], [null, 'SIGKILL']]) {
    await withWorker(t, clock, {}, async (w) => {
      w.child(1).end(...end);
      await clock.tick(RESTART_MS);
      w.child(2);
      assert.deepEqual(w.updates, [], 'one restart is no problem');
      for (const n of [2, 3, 4, 5]) {
        w.child(n).end(...end);
        await clock.tick(RESTART_MS);
      }
      w.child(6);
      assert.deepEqual(texts(w), ['Heyfleet problem']);
      isStuck(w.updates[0]);
    });
  }
});

test('the next status of a mailroom replaces the problem; when that one ends soon too, the problem is back', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, {}, async (w) => {
    for (const n of [1, 2, 3]) {
      const child = w.child(n);
      await w.ask(child, { op: 'status', state: 'well', today: 0 });
      child.end(1);
      await clock.tick(RESTART_MS);
    }
    w.child(4);
    assert.deepEqual(texts(w), ['Heyfleet', 'Heyfleet', 'Heyfleet problem', 'Heyfleet', 'Heyfleet problem']);
  });
});

test('One restart: `From …` becomes that all is well at the first end, and a problem at the second', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, {}, async (w) => {
    for (const n of [1, 2]) {
      const child = w.child(n);
      await w.ask(child, { op: 'status', state: 'notice', app: 'Codex', today: n });
      child.end(1);
      await clock.tick(RESTART_MS);
      w.child(n + 1);
      if (n === 1) assert.deepEqual(texts(w), ['From Codex', 'Heyfleet']);
    }
    isStuck(w.updates.at(-1));
  });
});

test('a mailroom that ran for steadyMs or longer is no problem when it ends, however often', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, { options: { steadyMs: 0 } }, async (w) => {
    for (const n of [1, 2, 3, 4]) {
      w.child(n).end(1);
      await clock.tick(RESTART_MS);
    }
    w.child(5);
    assert.deepEqual(w.updates, []);
  });

  // Exact steadyMs boundary and strictly longer runs driven by injected `now`
  // (2026-12-31): running for steadyMs or longer resets the counter and shows
  // no problem; ending at steadyMs - 1 twice in a row triggers Heyfleet problem.
  const steadyMs = 10_000;
  await withWorker(t, clock, { options: { steadyMs } }, async (after) => {
    after.child(1).end(1);
    await clock.tick(RESTART_MS);
    const second = after.child(2);
    await clock.tick(steadyMs);
    second.end(1);
    await clock.tick(RESTART_MS);
    const third = after.child(3);
    await clock.tick(steadyMs + 1);
    third.end(1);
    await clock.tick(RESTART_MS);
    const fourth = after.child(4);
    await clock.tick(steadyMs + 500);
    fourth.end(1);
    await clock.tick(RESTART_MS);
    after.child(5);
    assert.deepEqual(after.updates, [], 'running for steadyMs or longer is no problem');
  });

  await withWorker(t, clock, { options: { steadyMs } }, async (short) => {
    await clock.tick(steadyMs - 1);
    short.child(1).end(1);
    await clock.tick(RESTART_MS);
    assert.deepEqual(short.updates, [], 'one early end is no problem');
    await clock.tick(steadyMs - 1);
    short.child(2).end(1);
    await clock.tick(RESTART_MS);
    short.child(3);
    assert.deepEqual(texts(short), ['Heyfleet problem'], 'two ends at steadyMs - 1 trigger a problem');
    isStuck(short.updates[0]);
  });
});

test('a mailroom that says that the setup is not finished, and ends: the item stays on the setup', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, {}, async (w) => {
    for (const n of [1, 2, 3]) {
      const child = w.child(n);
      await w.ask(child, { op: 'status', state: 'setup' });
      child.end(1);
      await clock.tick(RESTART_MS);
    }
    w.child(4);
    assert.deepEqual([...new Set(texts(w))], [FORMS.setup.text]);
  });
});

test('the end of the mailroom when Orca stops the plugin is no problem', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, {}, async (w) => {
    w.child(1).end(1);
    await clock.tick(RESTART_MS);
    w.child(2);
    await w.stop();
    assert.deepEqual(w.updates, []);
  });
});

// Orca's log.
test('The Orca mailroom ends at each start: a line equal to the one before it is logged once, across the starts too; another line, and the first one after it, are logged', T, async (t) => {
  const clock = ownClock(t);
  await withWorker(t, clock, {}, async (w) => {
    for (const n of [1, 2, 3, 4]) {
      const child = w.child(n);
      child.stderr.write('config.json is damaged\n');
      await clock.settle();
      assert.equal(child.stderr.readableLength, 0, 'the line was read');
      child.end(1);
      await clock.tick(RESTART_MS);
    }
    const child = w.child(5);
    assert.deepEqual(w.logs, ['config.json is damaged']);
    child.stderr.write('config.json is damaged\nanother\nanother\nconfig.json is damaged\n');
    await clock.settle();
    assert.deepEqual(w.logs, ['config.json is damaged', 'another', 'config.json is damaged']);
  });
});

test('the same line is logged again when it did not come for sameLineMs, and not while it goes on coming', T, async (t) => {
  const clock = ownClock(t);
  const sameLineMs = 1500;
  await withWorker(t, clock, { options: { sameLineMs } }, async (w) => {
    const child = w.child(1);
    const line = 'config.json is damaged';
    for (let i = 0; i < 7; i += 1) { // 1.8 s in all, longer than sameLineMs
      child.stderr.write(`${line}\n`);
      await clock.settle();
      if (i < 6) await clock.tick(300);
    }
    assert.deepEqual(w.logs, [line]);
    // Exact sameLineMs - 1 boundary: still suppressed, and refreshes the window.
    await clock.tick(sameLineMs - 1);
    child.stderr.write(`${line}\n`);
    await clock.settle();
    assert.deepEqual(w.logs, [line], 'sameLineMs - 1 ms after the previous repeat is still suppressed');
    // Exact sameLineMs boundary: logged again.
    await clock.tick(sameLineMs);
    child.stderr.write(`${line}\n`);
    await clock.settle();
    assert.deepEqual(w.logs, [line, line]);
    // Strictly longer than sameLineMs: logged again (2026-12-31).
    await clock.tick(sameLineMs + 1);
    child.stderr.write(`${line}\n`);
    await clock.settle();
    assert.deepEqual(w.logs, [line, line, line], 'more than sameLineMs after the previous repeat is logged again');
  });
});

test('the manifest: the item has the flag, and the plugin asks for no new access', T, () => {
  const [item, ...others] = manifest.contributes.statusBarItems;
  assert.deepEqual(others, []);
  assert.deepEqual([item.id, item.icon, item.text], ['mailroom', 'flag', 'Heyfleet']);
  assert.deepEqual(manifest.capabilities, [{ kind: 'workspace:read' }, { kind: 'terminal:send' }]);
});

// ------------------------------------------------------------ with the mailroom

// Runs each deliverMail send line in a real shell in its own process group,
// passing its values as positional parameters of a fixed script (helpers
// sendLineArgs) and refusing any other line (2027-01-02). Tracks OS exit and
// optional fd-3 ready events (zero polling), and exposes closeAll() so tests
// always reap every process before scratch() removes the directory.
function spawnTerminals() {
  const opened = []; // { terminalId, path, title, command }
  const closed = []; // terminalId
  const procs = [];
  const byId = new Map();
  const pendingCloses = new Set();
  let n = 0;

  const killGroup = async (proc) => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      pendingCloses.add(proc.exited);
      try {
        await realWithin(proc.exited, LONG, 'terminal process exit');
      } finally {
        pendingCloses.delete(proc.exited);
      }
    }
  };

  return {
    opened,
    closed,
    procs,
    async drainPendingCloses() {
      while (pendingCloses.size > 0) {
        await Promise.all([...pendingCloses]);
      }
    },
    waitExited(index) {
      const proc = procs[index - 1];
      assert.ok(proc, `set-up: terminal ${index} was opened`);
      return realWithin(proc.exited, LONG, `terminal ${index} to exit`);
    },
    waitReady(index) {
      const proc = procs[index - 1];
      assert.ok(proc, `set-up: terminal ${index} was opened`);
      return realWithin(proc.ready, LONG, `terminal ${index} to start`);
    },
    async openTerminal({ path: cwd, title, command } = {}) {
      n += 1;
      const terminalId = `term-${n}`;
      opened.push({ terminalId, path: cwd, title, command });
      const proc = spawnProgram('/bin/sh', sendLineArgs(command), {
        cwd,
        env: { PATH: '/usr/bin:/bin', HOME: cwd },
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      });
      proc.exited = new Promise((resolve) => proc.once('exit', resolve));
      proc.ready = new Promise((resolve, reject) => {
        proc.stdio[3].once('data', () => {
          proc.stdio[3].destroy();
          resolve();
        });
        proc.once('exit', (code, signal) => {
          proc.stdio[3].destroy();
          reject(new Error(`terminal exited before ready (code=${code}, signal=${signal})`));
        });
      });
      proc.ready.catch(() => {});
      proc.once('error', () => {});
      procs.push(proc);
      byId.set(terminalId, proc);
      return { terminalId };
    },
    async closeTerminal(terminalId) {
      closed.push(terminalId);
      const proc = byId.get(terminalId);
      if (proc) await killGroup(proc);
    },
    async closeAll() {
      for (const proc of procs) await killGroup(proc);
    },
  };
}

// A fake orca executable that announces on fd 3 once running and stays alive
// until killed, so graceful shutdown can be tested mid-delivery (2026-12-31).
function hangingOrcaBin(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'orca');
  fs.writeFileSync(
    bin,
    [
      '#!/bin/sh',
      'echo ready >&3',
      'exec tail -f /dev/null',
      '',
    ].join('\n'),
  );
  fs.chmodSync(bin, 0o755);
  return { bin };
}

// A home that is set up, with bot kq and its Home Chat. All spawned terminal
// processes are killed and awaited inside `finally` before scratch() removes
// the directory.
async function withHome(t, clock, { makeBin } = {}, fn) {
  const s = scratch(t, 'orca-status-mailroom-');
  const home = path.join(s.dir, 'home');
  const { store, file, lease } = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
  lease.release();
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const binDir = path.join(s.dir, 'fake-orca');
  const bin = makeBin
    ? makeBin(binDir)
    : fakeOrcaBin(binDir, { stdout: `${JSON.stringify({ ok: true, result: { messageId: 'mail-1' } })}\n` });
  const google = googleForA();
  const terms = spawnTerminals();
  const w = {
    s, home, kq, store, file, bin, google,
    terminals: terms,
    orca: fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]) }).orca,
  };
  try {
    await fn(w);
  } finally {
    await terms.closeAll();
  }
}

// The worker over main() of the mailroom, in this process: what one writes to
// its pipes the other reads. On SIGTERM, aborts main()'s signal without closing
// the pipes (matching real SIGTERM so in-flight closeTerminal calls succeed);
// on SIGKILL, falls back to ending stdin so even an unresponsive mailroom still
// terminates cleanly. Always stops the worker inside `finally`.
async function withWholeWay(w, clock, update, fn) {
  fs.writeFileSync(path.join(orcaDir(w.home), 'node-path'), `${process.execPath}\n`);
  const updates = [];
  const children = [];
  const signals = [];
  const worker = startWorker({
    home: w.home,
    restartMs: NEVER, checkEveryMs: NEVER, reopenEveryMs: NEVER, copilotEveryMs: NEVER,
    now: () => clock.passed,
    host: {
      async call(method, params) {
        if (method === 'statusBar.update') {
          updates.push(params);
          return update();
        }
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws-kq', kind: 'folder', path: w.kq.path }] };
        if (method === 'terminal.create') return w.terminals.openTerminal({ path: w.kq.path, title: params.title, command: params.command });
        if (method === 'terminal.close') return w.terminals.closeTerminal(params.terminalId);
        throw new Error(`no stand-in for ${method}`);
      },
    },
    spawn: () => {
      const stopSignal = new AbortController();
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 40174, exitCode: null, signalCode: null,
        kill(sig = 'SIGTERM') {
          signals.push(sig);
          if (sig === 'SIGTERM') {
            stopSignal.abort();
          } else {
            child.stdin.end();
          }
          return true;
        },
      });
      main({
        home: w.home, input: child.stdin, output: child.stdout, orca: w.orca, orcaBin: w.bin.bin, tokens: TOKENS, certs,
        makePubSub: () => w.google.client('orca'),
        signal: stopSignal.signal,
      }).then(() => 0, () => 1).then((code) => {
        child.stdin.end();
        child.stdout.end();
        child.exitCode = code;
        child.emit('exit', code, null);
        child.emit('close', code, null);
      });
      children.push(child);
      return child;
    },
  });
  const mailDir = path.join(orcaDir(w.home), 'mail');
  // Captured synchronously in worker.stop().then(...) before any extra ticks
  // or close drains run, so shutdown ordering is observed at the exact moment
  // worker.stop() fulfills (2026-12-31).
  const captureStopState = () => ({
    childExitCode: children[0]?.exitCode ?? null,
    childSignalCode: children[0]?.signalCode ?? null,
    closedTerminals: [...w.terminals.closed],
    terminalExited: w.terminals.procs.map((p) => p.exitCode !== null || p.signalCode !== null),
    mailEntries: fs.existsSync(mailDir) ? fs.readdirSync(mailDir) : [],
  });

  let stoppedOnce = null;
  const stop = () => {
    stoppedOnce ??= (async () => {
      let done = false;
      let err = null;
      let atStop = null;
      worker.stop().then(
        () => {
          atStop = captureStopState();
          done = true;
        },
        (e) => {
          atStop = captureStopState();
          err = e;
          done = true;
        },
      );
      const finished = await clock.until(() => done, STOP_LIMIT_MS, {
        stepMs: 20,
        afterSettle: () => w.terminals.drainPendingCloses(),
      });
      assert.equal(finished, true, 'worker.stop() did not finish');
      if (err) throw err;
      return atStop;
    })();
    return stoppedOnce;
  };

  try {
    assert.equal(children.length, 1, 'set-up: only the mailroom');
    await fn({ updates, signals, stop });
  } finally {
    await stop();
    // Even if a broken worker.stop() resolves early, finish reaping the
    // in-process mailroom and any closing terminals before scratch() runs
    // (2026-12-31).
    await clock.until(
      () => children.every((c) => c.exitCode !== null || c.signalCode !== null),
      STOP_LIMIT_MS,
      { stepMs: 20, afterSettle: () => w.terminals.drainPendingCloses() },
    );
    await w.terminals.drainPendingCloses();
  }
}

describe('with a real notice', () => {
  test('a notice from Google: showStatus gets that all is well, then the app of each new notice; a second delivery changes nothing, and after stop() nothing is shown', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, {}, async (w) => {
      const shown = [];
      const running = await startOrcaMailroom({
        home: w.home, orcaBin: w.bin.bin, orca: w.orca, openTerminal: w.terminals.openTerminal, closeTerminal: w.terminals.closeTerminal,
        pubsub: w.google.client('orca'), tokens: TOKENS, certs, mailroom: { ...FAST, takeoverMs: NEVER }, wakeEveryMs: 20, botsEveryMs: 50,
        showStatus: (status) => shown.push(status), statusEveryMs: 20, log: () => {},
      });
      let stoppedOnce = null;
      const stopRunning = () => {
        stoppedOnce ??= (async () => {
          let done = false;
          let err = null;
          running.stop().then(() => { done = true; }, (e) => { err = e; done = true; });
          const finished = await clock.until(() => done, STOP_LIMIT_MS, {
            stepMs: 20,
            afterSettle: () => w.terminals.drainPendingCloses(),
          });
          assert.equal(finished, true, 'running.stop() did not finish');
          if (err) throw err;
        })();
        return stoppedOnce;
      };
      try {
        assert.deepEqual(shown, [{ state: 'well', today: 0 }]);

        const first = { n: 1, body: BODY, created: Date.now() - 1000 };
        await publish(w.google, [first]);
        assert.equal(await clock.until(() => shown.length > 1, 2000), true, 'the notice to be shown');
        await publish(w.google, [first]);
        const duplicates = () => w.store.auditLog().filter((r) => r.result === 'duplicate').length;
        assert.equal(await clock.until(() => duplicates() === 1, 2000), true, 'the second delivery');
        for (let i = 0; i < 5; i += 1) await clock.tick(20); // an absence: five looks
        assert.deepEqual(shown.slice(1), [{ state: 'notice', app: 'Codex', today: 1 }]);
        await publish(w.google, [{ n: 2, from: C, body: BODY }]);
        assert.equal(await clock.until(() => shown.length > 2, 2000), true, 'the next notice to be shown');
        assert.deepEqual(shown.slice(2), [{ state: 'notice', app: 'Orca', today: 2 }]);

        await stopRunning();
        w.store.audit({ direction: 'in', kind: 'notice', id: 'late', result: 'stored' });
        for (let i = 0; i < 5; i += 1) await clock.tick(20);
        assert.equal(shown.length, 3, 'nothing after stop()');
      } finally {
        await stopRunning();
      }
    });
  });

  test('from Google to Orca: the item says From Codex, with nothing of the notice', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, {}, async (w) => {
      await publish(w.google, [{ n: 1, body: BODY }]);
      await withWholeWay(w, clock, () => ({}), async ({ updates }) => {
        assert.equal(await clock.until(() => updates.some((p) => p.text !== 'Heyfleet'), 5000), true, 'the notice on the item');
        const params = updates.find((p) => p.text !== 'Heyfleet');
        assertForm(params, { state: 'notice', app: 'Codex', today: 1 });
        // the text, the sending bot and its machine
        for (const secret of [BODY, 'kq-b', 'mac-b']) assert.ok(!JSON.stringify(updates).includes(secret), secret);
      });
    });
  });

  test('when Orca refuses every update, the notice reaches its bot all the same', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, {}, async (w) => {
      const [id] = await publish(w.google, [{ n: 1, body: BODY }]);
      await withWholeWay(w, clock, () => { throw new Error('no window'); }, async ({ updates }) => {
        const check = openStore(w.file);
        try {
          assert.equal(await clock.until(() => w.terminals.opened.length >= 1, 5000), true, 'a terminal was opened for the notice');
          await w.terminals.waitExited(1);
          assert.equal(await clock.until(() => messageState(check, id) === 'read', 5000), true, 'the notice to be mailed');
          assert.equal(split(w.bin.body(), LAST_MAIL).text, BODY);
          assert.equal(await clock.until(() => updates.some((p) => p.text === 'From Codex'), 5000), true, 'the update that Orca refuses');
        } finally {
          check.close();
        }
      });
    });
  });

  test('stopping the worker while a delivery terminal is running signals main() and closes the terminal over the open pipe before stop() resolves', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, { makeBin: hangingOrcaBin }, async (w) => {
      await publish(w.google, [{ n: 1, body: BODY }]);
      await withWholeWay(w, clock, () => ({}), async ({ signals, stop }) => {
        assert.equal(await clock.until(() => w.terminals.opened.length >= 1, 5000), true, 'a delivery terminal was opened');
        await w.terminals.waitReady(1);
        const proc = w.terminals.procs[0];
        assert.equal(proc.exitCode, null, 'set-up: terminal is still running before stop()');
        assert.equal(proc.signalCode, null, 'set-up: terminal is still running before stop()');
        assert.deepEqual(w.terminals.closed, []);

        const atStop = await stop();

        assert.deepEqual(signals, ['SIGTERM'], 'main() stopped on SIGTERM without needing SIGKILL');
        assert.equal(atStop.childExitCode, 0, 'mailroom exited cleanly before worker.stop() resolved');
        assert.equal(atStop.childSignalCode, null, 'mailroom exited without a signal before worker.stop() resolved');
        assert.deepEqual(atStop.closedTerminals, ['term-1'], 'deliverMail closed the terminal over the still-open worker pipe before worker.stop() resolved');
        assert.deepEqual(atStop.terminalExited, [true], 'terminal process exited before worker.stop() resolved');
        assert.deepEqual(atStop.mailEntries, [], 'deliverMail removed its run folder before worker.stop() resolved');
      });
    });
  });

  // Tracks listeners added to a shared EventEmitter (process or process.stdin)
  // during one test so assertions can verify zero leaks and `finally` can still
  // remove any leaked listeners before subsequent tests run (2026-12-31).
  function trackNewListeners(emitter, event) {
    const before = new Set(emitter.rawListeners(event));
    const beforeCount = emitter.listenerCount(event);
    return {
      beforeCount,
      added: () => emitter.rawListeners(event).filter((fn) => !before.has(fn)),
      cleanup() {
        for (const fn of emitter.rawListeners(event)) {
          if (!before.has(fn)) emitter.off(event, fn);
        }
      },
    };
  }

  // Stub worker channel for tests that omit `deps.input` (using process.stdin),
  // avoiding readline/workerChannel attaching its own listeners to process.stdin.
  // Retains the whenClosed callback and exposes close() so cleanup can end
  // main() independently of SIGTERM, AbortSignal, and input EOF (2026-12-31).
  function stubChannel(onWhenClosed) {
    let closed = false;
    let onClose = null;
    return {
      whenClosed(fn) {
        onClose = fn;
        if (closed) {
          onClose = null;
          fn();
          return;
        }
        onWhenClosed?.(fn);
      },
      close() {
        closed = true;
        const fn = onClose;
        onClose = null;
        fn?.();
      },
      openTerminal: async () => ({ terminalId: null }),
      closeTerminal: async () => {},
      showStatus() {},
    };
  }

  // Stops a main() invocation across every independent shutdown path within
  // STOP_LIMIT_MS without ever blocking on an unbounded `await done`, and
  // always restores process/stdin listeners even if teardown fails (2026-12-31).
  async function teardownMain({ clock, done, isEnded, bodyFailed, channel, stop, input, sigterm, stdinEnd }) {
    try {
      let stopped = isEnded();
      if (!stopped) {
        channel?.close?.();
        stop?.abort();
        input?.end();
        if (sigterm) {
          for (const fn of sigterm.added()) fn();
        }
        stopped = await clock.until(isEnded, STOP_LIMIT_MS, { stepMs: 20 });
      }
      if (stopped) {
        await done.catch(() => {});
      } else if (!bodyFailed) {
        assert.fail('teardown could not stop main() within STOP_LIMIT_MS');
      }
    } finally {
      sigterm?.cleanup();
      stdinEnd?.cleanup();
    }
  }

  test('main() stops promptly when given an already-aborted signal', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, {}, async (w) => {
      const input = new PassThrough();
      const output = new PassThrough();
      const stop = new AbortController();
      stop.abort();
      let ended = false;
      let err = null;
      let bodyOk = false;
      const done = main({
        home: w.home, input, output, orca: w.orca, orcaBin: w.bin.bin, tokens: TOKENS, certs,
        makePubSub: () => w.google.client('orca'),
        signal: stop.signal,
      }).then(() => { ended = true; }, (e) => { err = e; ended = true; });
      try {
        const finished = await clock.until(() => ended, 1000, { stepMs: 20 });
        assert.equal(finished, true, 'main() stopped promptly on an already-aborted signal');
        assert.equal(err, null);
        bodyOk = true;
      } finally {
        await teardownMain({ clock, done, isEnded: () => ended, bodyFailed: !bodyOk, stop, input });
      }
    });
  });

  // Listener cleanup across all competing shutdown sources of main() (2026-12-31):
  // whichever shutdown path wins, main() leaves zero SIGTERM, input end, or
  // AbortSignal abort listeners behind.
  test('main() removes shutdown listeners on normal input EOF', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, {}, async (w) => {
      const sigterm = trackNewListeners(process, 'SIGTERM');
      const input = new PassThrough();
      const output = new PassThrough();
      const stop = new AbortController();
      let ended = false;
      let err = null;
      let bodyOk = false;
      const done = main({
        home: w.home, input, output, orca: w.orca, orcaBin: w.bin.bin, tokens: TOKENS, certs,
        makePubSub: () => w.google.client('orca'),
        signal: stop.signal,
      }).then(() => { ended = true; }, (e) => { err = e; ended = true; });
      try {
        assert.equal(
          await clock.until(() => getEventListeners(stop.signal, 'abort').length === 1, 2000, { stepMs: 20 }),
          true,
          'set-up: main() registered its abort listener',
        );
        input.end();
        assert.equal(await clock.until(() => ended, STOP_LIMIT_MS, { stepMs: 20 }), true, 'main() stopped on input EOF');
        assert.equal(err, null);
        assert.deepEqual(
          {
            sigterm: process.listenerCount('SIGTERM') - sigterm.beforeCount,
            inputEnd: input.listenerCount('end'),
            abort: getEventListeners(stop.signal, 'abort').length,
          },
          { sigterm: 0, inputEnd: 0, abort: 0 },
          'normal EOF leaves no shutdown listeners behind',
        );
        bodyOk = true;
      } finally {
        await teardownMain({ clock, done, isEnded: () => ended, bodyFailed: !bodyOk, stop, input, sigterm });
      }
    });
  });

  test('main() removes shutdown listeners on SIGTERM', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, {}, async (w) => {
      const sigterm = trackNewListeners(process, 'SIGTERM');
      const stdinEnd = trackNewListeners(process.stdin, 'end');
      const output = new PassThrough();
      const stop = new AbortController();
      const channel = stubChannel();
      let ended = false;
      let err = null;
      let bodyOk = false;
      const done = main({
        home: w.home, output, orca: w.orca, orcaBin: w.bin.bin, tokens: TOKENS, certs,
        makePubSub: () => w.google.client('orca'),
        channel,
        signal: stop.signal,
      }).then(() => { ended = true; }, (e) => { err = e; ended = true; });
      try {
        assert.equal(
          await clock.until(() => sigterm.added().length === 1 && getEventListeners(stop.signal, 'abort').length === 1, 2000, { stepMs: 20 }),
          true,
          'set-up: main() registered SIGTERM and abort listeners',
        );
        // Invoke only main()'s newly registered raw listener (not process.emit)
        // so any pre-existing SIGTERM handlers owned by the test runner are untouched.
        sigterm.added()[0]();
        assert.equal(await clock.until(() => ended, STOP_LIMIT_MS, { stepMs: 20 }), true, 'main() stopped on SIGTERM');
        assert.equal(err, null);
        assert.deepEqual(
          {
            sigterm: process.listenerCount('SIGTERM') - sigterm.beforeCount,
            stdinEnd: process.stdin.listenerCount('end') - stdinEnd.beforeCount,
            abort: getEventListeners(stop.signal, 'abort').length,
          },
          { sigterm: 0, stdinEnd: 0, abort: 0 },
          'SIGTERM leaves no shutdown listeners behind',
        );
        bodyOk = true;
      } finally {
        await teardownMain({ clock, done, isEnded: () => ended, bodyFailed: !bodyOk, channel, stop, sigterm, stdinEnd });
      }
    });
  });

  test('main() removes shutdown listeners on an already-aborted signal without injected input', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, {}, async (w) => {
      const sigterm = trackNewListeners(process, 'SIGTERM');
      const stdinEnd = trackNewListeners(process.stdin, 'end');
      const output = new PassThrough();
      const stop = new AbortController();
      const channel = stubChannel();
      stop.abort();
      let ended = false;
      let err = null;
      let bodyOk = false;
      const done = main({
        home: w.home, output, orca: w.orca, orcaBin: w.bin.bin, tokens: TOKENS, certs,
        makePubSub: () => w.google.client('orca'),
        channel,
        signal: stop.signal,
      }).then(() => { ended = true; }, (e) => { err = e; ended = true; });
      try {
        assert.equal(await clock.until(() => ended, 1000, { stepMs: 20 }), true, 'main() stopped promptly on already-aborted signal');
        assert.equal(err, null);
        assert.deepEqual(
          {
            sigterm: process.listenerCount('SIGTERM') - sigterm.beforeCount,
            stdinEnd: process.stdin.listenerCount('end') - stdinEnd.beforeCount,
            abort: getEventListeners(stop.signal, 'abort').length,
          },
          { sigterm: 0, stdinEnd: 0, abort: 0 },
          'already-aborted signal leaves no shutdown listeners behind',
        );
        bodyOk = true;
      } finally {
        await teardownMain({ clock, done, isEnded: () => ended, bodyFailed: !bodyOk, channel, stop, sigterm, stdinEnd });
      }
    });
  });

  test('main() removes shutdown listeners when signal aborts after startup without injected input', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, {}, async (w) => {
      const sigterm = trackNewListeners(process, 'SIGTERM');
      const stdinEnd = trackNewListeners(process.stdin, 'end');
      const output = new PassThrough();
      const stop = new AbortController();
      const channel = stubChannel();
      let ended = false;
      let err = null;
      let bodyOk = false;
      const done = main({
        home: w.home, output, orca: w.orca, orcaBin: w.bin.bin, tokens: TOKENS, certs,
        makePubSub: () => w.google.client('orca'),
        channel,
        signal: stop.signal,
      }).then(() => { ended = true; }, (e) => { err = e; ended = true; });
      try {
        assert.equal(
          await clock.until(() => sigterm.added().length === 1 && getEventListeners(stop.signal, 'abort').length === 1, 2000, { stepMs: 20 }),
          true,
          'set-up: main() registered SIGTERM and abort listeners',
        );
        stop.abort();
        assert.equal(await clock.until(() => ended, STOP_LIMIT_MS, { stepMs: 20 }), true, 'main() stopped on later signal abort');
        assert.equal(err, null);
        assert.deepEqual(
          {
            sigterm: process.listenerCount('SIGTERM') - sigterm.beforeCount,
            stdinEnd: process.stdin.listenerCount('end') - stdinEnd.beforeCount,
            abort: getEventListeners(stop.signal, 'abort').length,
          },
          { sigterm: 0, stdinEnd: 0, abort: 0 },
          'later signal abort leaves no shutdown listeners behind',
        );
        bodyOk = true;
      } finally {
        await teardownMain({ clock, done, isEnded: () => ended, bodyFailed: !bodyOk, channel, stop, sigterm, stdinEnd });
      }
    });
  });

  test('main() removes shutdown listeners when channel.whenClosed fires synchronously', POSIX, async (t) => {
    const clock = ownClock(t);
    await withHome(t, clock, {}, async (w) => {
      const runCase = async ({ injectInput }) => {
        const sigterm = trackNewListeners(process, 'SIGTERM');
        const stdinEnd = trackNewListeners(process.stdin, 'end');
        const input = injectInput ? new PassThrough() : undefined;
        const output = new PassThrough();
        const stop = new AbortController();
        const channel = stubChannel((fn) => fn());
        let ended = false;
        let err = null;
        let bodyOk = false;
        const done = main({
          home: w.home,
          ...(input ? { input } : {}),
          output,
          orca: w.orca,
          orcaBin: w.bin.bin,
          tokens: TOKENS,
          certs,
          makePubSub: () => w.google.client('orca'),
          channel,
          signal: stop.signal,
        }).then(() => { ended = true; }, (e) => { err = e; ended = true; });
        try {
          assert.equal(await clock.until(() => ended, STOP_LIMIT_MS, { stepMs: 20 }), true, 'main() stopped on synchronous channel.whenClosed');
          assert.equal(err, null);
          const counts = {
            sigterm: process.listenerCount('SIGTERM') - sigterm.beforeCount,
            end: input ? input.listenerCount('end') : process.stdin.listenerCount('end') - stdinEnd.beforeCount,
            abort: getEventListeners(stop.signal, 'abort').length,
          };
          bodyOk = true;
          return counts;
        } finally {
          await teardownMain({ clock, done, isEnded: () => ended, bodyFailed: !bodyOk, channel, stop, input, sigterm, stdinEnd });
        }
      };

      const withoutInput = await runCase({ injectInput: false });
      const withInput = await runCase({ injectInput: true });
      assert.deepEqual(
        { withoutInput, withInput },
        {
          withoutInput: { sigterm: 0, end: 0, abort: 0 },
          withInput: { sigterm: 0, end: 0, abort: 0 },
        },
        'synchronous channel.whenClosed leaves no shutdown listeners behind',
      );
    });
  });

  test('not set up: showStatus is told before startOrcaMailroom fails with plain not-set-up message (no CLI command)', T, async (t) => {
    const s = scratch(t, 'orca-status-setup-');
    const shown = [];
    await assert.rejects(
      startOrcaMailroom({ home: s.dir, orca: fakeOrca().orca, showStatus: (status) => shown.push(status), log: () => {} }),
      (error) => {
        assert.match(error.message, /\bnot set up\b/i, error.message);
        assert.doesNotMatch(error.message, FORBIDDEN_CLI, error.message);
        return true;
      },
    );
    assert.deepEqual(shown, [{ state: 'setup' }]);
  });

  test('not set up: the real mailroom program sends the worker one line about it before it ends, with plain stderr (no CLI command)', T, async (t) => {
    const s = scratch(t, 'orca-status-setup-');
    const child = spawnProgram(process.execPath, [path.join(pluginDir, 'bin', 'mailroom.js')], {
      cwd: s.dir, env: { HOME: s.dir, USERPROFILE: s.dir, PATH: '' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const closed = new Promise((resolve) => child.once('close', resolve));
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    try {
      assert.equal(await realWithin(closed, LONG, 'the end of the program'), 1);
      assert.ok(stderr.startsWith('heyfleet orca mailroom: ') && stderr.endsWith('\n'), JSON.stringify(stderr));
      assert.match(stderr, /\bnot set up\b/i, stderr);
      assert.doesNotMatch(stderr, FORBIDDEN_CLI, stderr);
      const lines = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.equal(lines.length, 1, stdout);
      const { id, ...request } = lines[0];
      assert.ok(Number.isInteger(id));
      assert.deepEqual(request, { op: 'status', state: 'setup' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await realWithin(closed, LONG, 'child cleanup');
    }
  });
});
