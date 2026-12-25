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
// Orca's host API is a stand-in, and so is the mailroom's child process, except
// in the last test. Google is in memory; the notices are real and sealed.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn as spawnProgram } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { main, startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { openStore } from '../../../core/store.js';
import { scratch, sleep, waitFor } from '../../core/helpers/procs.js';
import { LAST_MAIL, split } from '../../core/helpers/answers.js';
import { MINUTE, certs } from '../../core/helpers/messages.js';
import { PROBLEM } from '../../core/helpers/login-issue173.js';
import {
  C, FAST, HOME_S, KB_ID, TOKENS,
  botHome, fakeOrca, fakeOrcaBin, makeBotFolder, messageState, orcaDir, orcaStore, ownChat, pluginDir, psOf, terminals, within,
} from './helpers.js';
import { googleForA, publish } from './copilot-helpers.js';

const T = { timeout: 60_000 };
const POSIX = { ...T, skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false };
const LONG = 20_000; // only an upper limit
const NEVER = 600_000;
const APPS = ['Claude Code', 'Codex', 'Antigravity', 'GitHub Copilot', 'Orca', 'another app'];
const INSTALL = 'npm install -g @skillguild/heyfleet';
const SETUP = 'heyfleet setup --harness orca';
const DOCTOR = 'heyfleet doctor --harness orca';
const STUCK = { state: 'problem' };
const BODY = 'the secret words of the sender';

const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'orca-plugin.json'), 'utf8'));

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
    assert.ok(tooltip.includes(INSTALL) && tooltip.includes(SETUP), tooltip);
  } else if (status.state === 'login') {
    assert.equal(tooltip, `Heyfleet: ${status.problem}`);
  } else if (status.state === 'problem') {
    assert.match(tooltip, /\bno notices\b/i);
    assert.ok(tooltip.includes(DOCTOR), tooltip);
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
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 40173, exitCode: null, signalCode: null, answers: [],
  });
  readline.createInterface({ input: child.stdin }).on('line', (line) => child.answers.push(JSON.parse(line)));
  child.end = (code = 0, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  child.kill = (signal = 'SIGTERM') => {
    setImmediate(() => child.end(null, signal));
    return true;
  };
  return child;
}

// updates: the parameters of each statusBar.update, also of one that fails.
// handlers: the answers of other methods of the host.
// options: more options of startWorker.
function workerWorld(t, { nodePath = true, update = () => ({}), handlers = {}, options = {} } = {}) {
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
    child: (n) => waitFor(() => w.children[n - 1], { what: `child ${n}` }),
  };
  let id = 0;
  w.ask = async (child, request) => {
    id += 1;
    const mine = id;
    child.stdout.write(`${JSON.stringify({ id: mine, ...request })}\n`);
    return waitFor(() => child.answers.find((a) => a.id === mine), { what: `the answer to ${JSON.stringify(request)}` });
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
    restartMs: 20, checkEveryMs: 20, reopenEveryMs: NEVER, copilotEveryMs: NEVER,
    log: (line) => w.logs.push(line),
    spawn: () => {
      const child = fakeChild();
      w.children.push(child);
      return child;
    },
    ...options,
  });
  w.stop = () => within(worker.stop(), 5000, 'stop()');
  t.after(w.stop);
  return w;
}

test('each status has its icon, text, tone and one-sentence tooltip, and is answered', T, async (t) => {
  const w = workerWorld(t);
  const child = await w.child(1);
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

test('an update that Orca never answers holds up no other request: a terminal is still opened', T, async (t) => {
  const bot = '/Users/someone/.orca/bots/kb';
  const w = workerWorld(t, {
    update: () => new Promise(() => {}),
    handlers: {
      'workspace.list': { workspaces: [{ id: 'ws-kb', kind: 'folder', path: bot }] },
      'terminal.create': { terminalId: 'term-1' },
    },
  });
  const child = await w.child(1);
  child.stdout.write(`${JSON.stringify({ id: 100, op: 'status', state: 'well', today: 0 })}\n`);
  await waitFor(() => w.updates.length === 1, { what: 'the update that hangs' });
  const { id, ...answer } = await w.ask(child, { op: 'open', path: bot, title: 'Heyfleet', command: 'true' });
  assert.deepEqual(answer, { ok: true, terminalId: 'term-1' });
  assert.deepEqual(child.answers.map((a) => a.id), [id], 'set-up: the update has no answer yet');
});

test('the op `login` is gone', T, async (t) => {
  const w = workerWorld(t);
  const answer = await w.ask(await w.child(1), { op: 'login', problem: PROBLEM });
  assert.equal(answer.ok, false);
  assert.deepEqual(w.updates, []);
});

test('not set up: the worker itself says so at the start and at each check; calls that fail, at once or later, stop no check, and the mailroom starts once node-path is there', T, async (t) => {
  const fails = [
    () => { throw new Error('no window'); },
    () => Promise.reject(new Error('no window')),
  ];
  const w = workerWorld(t, { nodePath: false, update: (n) => (n <= 4 ? fails[n % 2]() : {}) });
  assert.equal(w.updates.length, 1, 'at the start');
  await waitFor(() => w.updates.length >= 6, { what: 'later checks to say it too' });
  assert.equal(w.children.length, 0);
  w.writeNodePath();
  await w.child(1);
  const count = w.updates.length;
  await sleep(100); // an absence: five checks' time
  assert.equal(w.updates.length, count, 'not said any more');
  for (const params of w.updates) assertForm(params, { state: 'setup' });
  assert.equal(w.logs.length, 1, `one line: ${JSON.stringify(w.logs)}`);
});

test('node-path is gone when the mailroom has ended: the item ends on the setup', T, async (t) => {
  const w = workerWorld(t);
  const child = await w.child(1);
  await w.ask(child, { op: 'status', state: 'notice', app: 'Codex', today: 1 });
  w.removeNodePath();
  child.end(1);
  await waitFor(() => w.updates.at(-1).text === FORMS.setup.text, { what: 'the setup' });
  await sleep(60); // two more checks
  assertForm(w.updates.at(-1), { state: 'setup' });
  assert.equal(w.children.length, 1);
});

test('a mailroom that ends while `From …` is shown: the worker shows that all is well, with the same number; it changes nothing else at the end of one that ran long enough', T, async (t) => {
  const w = workerWorld(t, { options: { steadyMs: 0 } });
  const show = async (n, status) => w.ask(await w.child(n), { op: 'status', ...status });
  await show(1, { state: 'well', today: 7 });
  const [seven] = w.updates;
  await show(1, { state: 'notice', app: 'Codex', today: 7 });
  w.children[0].end(1);
  await w.child(2);
  assert.equal(w.updates.length, 3);
  assert.deepEqual(w.updates[2], seven);

  w.children[1].end(1); // it showed nothing: all is well since the end before
  await show(3, { state: 'login', problem: PROBLEM });
  w.children[2].end(1);
  await show(4, { state: 'well', today: 7 });
  w.children[3].end(1);
  await w.child(5);
  assert.deepEqual(w.updates.slice(3).map((p) => p.text), ['Google login', 'Heyfleet']);
});

// ------------------------------------------------------------ a mailroom that does not run

const texts = (w) => w.updates.map((p) => p.text);
const isStuck = (params) => assertForm(params, STUCK);

test('Damaged settings: a mailroom that ends soon after its start, twice in a row, is shown as a problem, once, whatever its exit was', T, async (t) => {
  for (const end of [[1], [0], [null, 'SIGKILL']]) {
    const w = workerWorld(t);
    (await w.child(1)).end(...end);
    await w.child(2);
    assert.deepEqual(w.updates, [], 'one restart is no problem');
    for (const n of [2, 3, 4, 5]) (await w.child(n)).end(...end);
    await w.child(6);
    assert.deepEqual(texts(w), ['Heyfleet problem']);
    isStuck(w.updates[0]);
  }
});

test('the next status of a mailroom replaces the problem; when that one ends soon too, the problem is back', T, async (t) => {
  const w = workerWorld(t);
  for (const n of [1, 2, 3]) {
    const child = await w.child(n);
    await w.ask(child, { op: 'status', state: 'well', today: 0 });
    child.end(1);
  }
  await w.child(4);
  assert.deepEqual(texts(w), ['Heyfleet', 'Heyfleet', 'Heyfleet problem', 'Heyfleet', 'Heyfleet problem']);
});

test('One restart: `From …` becomes that all is well at the first end, and a problem at the second', T, async (t) => {
  const w = workerWorld(t);
  for (const n of [1, 2]) {
    const child = await w.child(n);
    await w.ask(child, { op: 'status', state: 'notice', app: 'Codex', today: n });
    child.end(1);
    await w.child(n + 1);
    if (n === 1) assert.deepEqual(texts(w), ['From Codex', 'Heyfleet']);
  }
  isStuck(w.updates.at(-1));
});

test('a mailroom that ran for steadyMs or longer is no problem when it ends, however often', T, async (t) => {
  const w = workerWorld(t, { options: { steadyMs: 0 } });
  for (const n of [1, 2, 3, 4]) (await w.child(n)).end(1);
  await w.child(5);
  const after = workerWorld(t, { options: { steadyMs: 100 } });
  (await after.child(1)).end(1);
  const second = await after.child(2);
  await sleep(150);
  second.end(1);
  await after.child(3);
  assert.deepEqual([w.updates, after.updates], [[], []]);
});

test('a mailroom that says that the setup is not finished, and ends: the item stays on the setup', T, async (t) => {
  const w = workerWorld(t);
  for (const n of [1, 2, 3]) {
    const child = await w.child(n);
    await w.ask(child, { op: 'status', state: 'setup' });
    child.end(1);
  }
  await w.child(4);
  assert.deepEqual([...new Set(texts(w))], [FORMS.setup.text]);
});

test('the end of the mailroom when Orca stops the plugin is no problem', T, async (t) => {
  const w = workerWorld(t);
  (await w.child(1)).end(1);
  await w.child(2);
  await w.stop();
  assert.deepEqual(w.updates, []);
});

// Orca's log.
test('The Orca mailroom ends at each start: a line equal to the one before it is logged once, across the starts too; another line, and the first one after it, are logged', T, async (t) => {
  const w = workerWorld(t);
  for (const n of [1, 2, 3, 4]) {
    const child = await w.child(n);
    child.stderr.write('config.json is damaged\n');
    await waitFor(() => child.stderr.readableLength === 0, { what: 'the line to be read' });
    await sleep(20);
    child.end(1);
  }
  const child = await w.child(5);
  assert.deepEqual(w.logs, ['config.json is damaged']);
  child.stderr.write('config.json is damaged\nanother\nanother\nconfig.json is damaged\n');
  await waitFor(() => w.logs.length > 2, { what: 'the other lines' });
  assert.deepEqual(w.logs, ['config.json is damaged', 'another', 'config.json is damaged']);
});

test('the same line is logged again when it did not come for sameLineMs, and not while it goes on coming', T, async (t) => {
  const w = workerWorld(t, { options: { sameLineMs: 1500 } });
  const child = await w.child(1);
  const line = 'config.json is damaged';
  for (let i = 0; i < 7; i += 1) { // 1.8 s in all, longer than sameLineMs
    child.stderr.write(`${line}\n`);
    await sleep(300);
  }
  assert.deepEqual(w.logs, [line]);
  await sleep(1600);
  child.stderr.write(`${line}\n`);
  await waitFor(() => w.logs.length === 2, { what: 'the line again' });
  assert.deepEqual(w.logs, [line, line]);
});

test('the manifest: the item has the flag, and the plugin asks for no new access', T, () => {
  const [item, ...others] = manifest.contributes.statusBarItems;
  assert.deepEqual(others, []);
  assert.deepEqual([item.id, item.icon, item.text], ['mailroom', 'flag', 'Heyfleet']);
  assert.deepEqual(manifest.capabilities, [{ kind: 'workspace:read' }, { kind: 'terminal:send' }]);
});

// ------------------------------------------------------------ with the mailroom

// A home that is set up, with bot kb and its Home Chat.
function homeWorld(t) {
  const s = scratch(t, 'orca-status-mailroom-');
  const home = path.join(s.dir, 'home');
  const { store, file, lease } = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
  lease.release();
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const bin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: `${JSON.stringify({ ok: true, result: { messageId: 'mail-1' } })}\n` });
  const google = googleForA();
  return {
    s, home, kb, store, file, bin, google,
    terminals: terminals(t),
    orca: fakeOrca({ ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]) }).orca,
  };
}

// The worker over main() of the mailroom, in this process: what one writes to
// its pipes the other reads.
async function wholeWay(t, w, update) {
  fs.writeFileSync(path.join(orcaDir(w.home), 'node-path'), `${process.execPath}\n`);
  const updates = [];
  const children = [];
  const worker = startWorker({
    home: w.home,
    restartMs: NEVER, checkEveryMs: NEVER, reopenEveryMs: NEVER, copilotEveryMs: NEVER,
    host: {
      async call(method, params) {
        if (method === 'statusBar.update') {
          updates.push(params);
          return update();
        }
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws-kb', kind: 'folder', path: w.kb.path }] };
        if (method === 'terminal.create') return w.terminals.openTerminal({ path: w.kb.path, title: params.title, command: params.command });
        if (method === 'terminal.close') return w.terminals.closeTerminal(params.terminalId);
        throw new Error(`no stand-in for ${method}`);
      },
    },
    spawn: () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 40174, exitCode: null, signalCode: null,
        kill: () => child.stdin.end(),
      });
      main({
        home: w.home, input: child.stdin, output: child.stdout, orca: w.orca, orcaBin: w.bin.bin, tokens: TOKENS, certs,
        makePubSub: () => w.google.client('orca'),
      }).then(() => 0, () => 1).then((code) => {
        child.exitCode = code;
        child.emit('exit', code, null);
        child.emit('close', code, null);
      });
      children.push(child);
      return child;
    },
  });
  t.after(() => within(worker.stop(), 10_000, 'stop()'));
  assert.equal(children.length, 1, 'set-up: only the mailroom');
  return { updates };
}

describe('with a real notice', { concurrency: true }, () => {
  test('a notice from Google: showStatus gets that all is well, then the app of each new notice; a second delivery changes nothing, and after stop() nothing is shown', POSIX, async (t) => {
    const w = homeWorld(t);
    const shown = [];
    const running = await startOrcaMailroom({
      home: w.home, orcaBin: w.bin.bin, orca: w.orca, openTerminal: w.terminals.openTerminal, closeTerminal: w.terminals.closeTerminal,
      pubsub: w.google.client('orca'), tokens: TOKENS, certs, mailroom: { ...FAST, takeoverMs: NEVER }, wakeEveryMs: 20, botsEveryMs: 50,
      showStatus: (status) => shown.push(status), statusEveryMs: 20, log: () => {},
    });
    t.after(() => within(running.stop(), 10_000, 'stop()'));
    assert.deepEqual(shown, [{ state: 'well', today: 0 }]);

    const first = { n: 1, body: BODY, created: Date.now() - 1000 };
    await publish(w.google, [first]);
    await waitFor(() => shown.length > 1, { timeoutMs: LONG, what: 'the notice to be shown' });
    await publish(w.google, [first]);
    const duplicates = () => w.store.auditLog().filter((r) => r.result === 'duplicate').length;
    await waitFor(() => duplicates() === 1, { timeoutMs: LONG, what: 'the second delivery' });
    await sleep(100); // an absence: five looks
    assert.deepEqual(shown.slice(1), [{ state: 'notice', app: 'Codex', today: 1 }]);
    await publish(w.google, [{ n: 2, from: C, body: BODY }]);
    await waitFor(() => shown.length > 2, { timeoutMs: LONG, what: 'the next notice to be shown' });
    assert.deepEqual(shown.slice(2), [{ state: 'notice', app: 'Orca', today: 2 }]);

    await within(running.stop(), 10_000, 'stop()');
    w.store.audit({ direction: 'in', kind: 'notice', id: 'late', result: 'stored' });
    await sleep(100);
    assert.equal(shown.length, 3, 'nothing after stop()');
  });

  test('from Google to Orca: the item says From Codex, with nothing of the notice', POSIX, async (t) => {
    const w = homeWorld(t);
    await publish(w.google, [{ n: 1, body: BODY }]);
    const { updates } = await wholeWay(t, w, () => ({}));
    const params = await waitFor(() => updates.find((p) => p.text !== 'Heyfleet'), { timeoutMs: LONG, what: 'the notice on the item' });
    assertForm(params, { state: 'notice', app: 'Codex', today: 1 });
    // the text, the sending bot and its machine
    for (const secret of [BODY, 'kb-b', 'mac-b']) assert.ok(!JSON.stringify(updates).includes(secret), secret);
  });

  test('when Orca refuses every update, the notice reaches its bot all the same', POSIX, async (t) => {
    const w = homeWorld(t);
    const [id] = await publish(w.google, [{ n: 1, body: BODY }]);
    const { updates } = await wholeWay(t, w, () => { throw new Error('no window'); });
    const check = openStore(w.file);
    w.s.onCleanup(() => check.close());
    await waitFor(() => messageState(check, id) === 'read', { timeoutMs: LONG, what: 'the notice to be mailed' });
    // 2026-12-25: closing line of Heyfleet stands below the sender's text.
    assert.equal(split(w.bin.body(), LAST_MAIL).text, BODY);
    await waitFor(() => updates.some((p) => p.text === 'From Codex'), { timeoutMs: LONG, what: 'the update that Orca refuses' });
  });

  test('not set up: showStatus is told before startOrcaMailroom fails as it always did', T, async (t) => {
    const s = scratch(t, 'orca-status-setup-');
    const shown = [];
    await assert.rejects(
      startOrcaMailroom({ home: s.dir, orca: fakeOrca().orca, showStatus: (status) => shown.push(status), log: () => {} }),
      { message: 'not set up: run heyfleet setup --harness orca' },
    );
    assert.deepEqual(shown, [{ state: 'setup' }]);
  });

  test('not set up: the real mailroom program sends the worker one line about it before it ends', T, async (t) => {
    const s = scratch(t, 'orca-status-setup-');
    const child = spawnProgram(process.execPath, [path.join(pluginDir, 'bin', 'mailroom.js')], {
      cwd: s.dir, env: { HOME: s.dir, USERPROFILE: s.dir, PATH: '' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const closed = new Promise((resolve) => child.once('close', resolve));
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    assert.equal(await within(closed, LONG, 'the end of the program'), 1);
    assert.equal(stderr, 'heyfleet orca mailroom: not set up: run heyfleet setup --harness orca\n');
    const lines = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines.length, 1, stdout);
    const { id, ...request } = lines[0];
    assert.ok(Number.isInteger(id));
    assert.deepEqual(request, { op: 'status', state: 'setup' });
  });
});
