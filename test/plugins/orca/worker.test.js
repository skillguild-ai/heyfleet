// Tests for the Orca plugin's worker: plugins/orca/worker.mjs
// startWorker({ host, home, mailroomScript, spawn, restartMs, checkEveryMs, log }).
// Requirement:
//   the worker reads <home>/.heyfleet/orca/node-path; when it is missing
//      it starts nothing and logs one line (not one per check); when present
//      it spawns that node with the mailroom script; it answers the child's
//      `open` request by finding the folder workspace whose path equals the
//      request's path (workspace.list) and calling terminal.create with that
//      workspaceId and the command; `close` calls terminal.close; a path with
//      no folder workspace gets ok false. A child that exits is started again
//      after restartMs. stop() kills the child and starts no other.
//   Child protocol: one JSON object per line on the child's stdout; the worker
//   answers one JSON line on the child's stdin with the same id.
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom";
//   docs/design.md the Orca row of the wake table (the worker sends the mail from
//   a background terminal it opens itself, terminal.create and terminal.close).
//
// Orca's host API is a stand-in (`host.call`), and so is spawn: it hands back
// a fake child whose stdout the test writes requests to and whose stdin the
// test reads answers from.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { within } from './helpers.js';

// A child process stand-in: the worker writes answers to child.stdin; the
// test writes requests to child.stdout.
function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 40000 + Math.floor(Math.random() * 1000);
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.answers = [];
  let buffer = '';
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.trim() !== '') child.answers.push(JSON.parse(line));
    }
  });
  child.exit = (code = 0, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  child.kill = (signal = 'SIGTERM') => {
    child.kills.push(signal);
    setImmediate(() => child.exit(null, signal));
    return true;
  };
  child.request = (object) => child.stdout.write(JSON.stringify(object) + '\n');
  child.answerTo = (id, what = `the answer to request ${id}`) =>
    waitFor(() => child.answers.find((a) => a.id === id), { timeoutMs: 3000, what });
  return child;
}

function world(t, { nodePath = true, handlers = {} } = {}) {
  const s = scratch(t, 'orca-worker-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const node = path.join(s.dir, 'node26', 'node');
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.writeFileSync(node, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(node, 0o755);
  const nodePathFile = path.join(home, '.heyfleet', 'orca', 'node-path');
  const writeNodePath = () => {
    fs.mkdirSync(path.dirname(nodePathFile), { recursive: true });
    fs.writeFileSync(nodePathFile, `${node}\n`);
  };
  if (nodePath) writeNodePath();
  const mailroomScript = path.join(s.dir, 'plugin', 'bin', 'mailroom.js');
  const spawned = []; // { command, args, options, child, at }
  const spawn = (command, args = [], options = {}) => {
    const child = fakeChild();
    spawned.push({ command, args, options, child, at: Date.now() });
    return child;
  };
  const hostCalls = [];
  const host = {
    async call(method, params) {
      hostCalls.push({ method, params });
      const h = handlers[method];
      if (!h) throw new Error(`no stand-in for ${method}`);
      return typeof h === 'function' ? h(params) : structuredClone(h);
    },
  };
  const logs = [];
  const workers = [];
  const start = (opts = {}) => {
    const worker = startWorker({ host, home, mailroomScript, spawn, restartMs: 100, checkEveryMs: 20, log: (line) => logs.push(line), ...opts });
    workers.push(worker);
    return worker;
  };
  t.after(async () => {
    for (const w of workers) await within(w.stop(), 5000, 'stop()').catch(() => {});
    for (const { child } of spawned) child.exit(null, 'SIGKILL');
  });
  return { s, home, node, nodePathFile, writeNodePath, mailroomScript, spawned, hostCalls, host, logs, start };
}

const BOT = '/Users/someone/.orca/bots/kq';
const WORKSPACES = {
  workspaces: [
    { id: 'ws-tree', kind: 'worktree', path: BOT, name: 'kq worktree' },
    { id: 'ws-other', kind: 'folder', path: '/Users/someone/.orca/bots/ops', name: 'ops' },
    { id: 'ws-kq', kind: 'folder', path: BOT, name: 'kq' },
    { id: 'ws-sub', kind: 'folder', path: `${BOT}/sub`, name: 'sub' },
  ],
};

// ------------------------------------------------------------ node-path

test('node-path missing: nothing is started and one line is logged, not one per check; once it appears, that node runs the mailroom script', { timeout: 20_000 }, async (t) => {
  const w = world(t, { nodePath: false });
  w.start({ checkEveryMs: 20 });
  await sleep(300); // an absence: about 15 checks' worth
  assert.equal(w.spawned.length, 0, 'nothing started');
  assert.equal(w.logs.length, 1, `one line logged: ${JSON.stringify(w.logs)}`);
  assert.equal(typeof w.logs[0], 'string');
  assert.ok(!w.logs[0].trim().includes('\n'), 'one line');

  w.writeNodePath();
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 5000, what: 'the child to start once node-path is there' });
  assert.equal(w.spawned[0].command, w.node, 'the node of node-path');
  assert.ok(w.spawned[0].args.includes(w.mailroomScript), `the mailroom script: ${JSON.stringify(w.spawned[0].args)}`);
});

test('node-path present: the worker spawns that node with the mailroom script at once, one child', { timeout: 20_000 }, async (t) => {
  const w = world(t);
  w.start();
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 3000, what: 'the child to start' });
  assert.equal(w.spawned[0].command, w.node);
  assert.ok(w.spawned[0].args.includes(w.mailroomScript));
  await sleep(200); // an absence: no second child while the first runs
  assert.equal(w.spawned.length, 1, 'one child');
});

// ------------------------------------------------------------ the child's requests

test('open: the folder workspace whose path equals the request\'s path, then terminal.create with its id and the command; the answer carries the terminal id', { timeout: 20_000 }, async (t) => {
  const w = world(t, { handlers: { 'workspace.list': WORKSPACES, 'terminal.create': { terminalId: 'term-77' } } });
  w.start();
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 3000, what: 'the child' });
  const child = w.spawned[0].child;
  const command = `'/x/orca' orchestration send --to bot:abc --body-file '/x/mail/1.txt' --json > '/x/mail/1.out'`;
  child.request({ id: 1, op: 'open', path: BOT, title: 'Heyfleet', command });
  assert.deepEqual(await child.answerTo(1), { id: 1, ok: true, terminalId: 'term-77' });
  const create = w.hostCalls.filter((c) => c.method === 'terminal.create');
  assert.equal(create.length, 1);
  assert.equal(create[0].params.workspaceId, 'ws-kq', 'the folder workspace, not the worktree');
  assert.equal(create[0].params.command, command, 'the command as given');
  assert.equal(create[0].params.title, 'Heyfleet');
  assert.ok(w.hostCalls.some((c) => c.method === 'workspace.list'), 'workspace.list was called');
});

test('open with no title: the terminal gets the name of the product', { timeout: 20_000 }, async (t) => {
  const w = world(t, { handlers: { 'workspace.list': WORKSPACES, 'terminal.create': { terminalId: 'term-78' } } });
  w.start();
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 3000, what: 'the child' });
  const child = w.spawned[0].child;
  child.request({ id: 1, op: 'open', path: BOT, command: 'true' });
  assert.deepEqual(await child.answerTo(1), { id: 1, ok: true, terminalId: 'term-78' });
  assert.deepEqual(w.hostCalls.filter((c) => c.method === 'terminal.create').map((c) => c.params.title), ['Heyfleet']);
});

test('open for a path with no folder workspace: ok false with an error, and no terminal is made', { timeout: 20_000 }, async (t) => {
  const w = world(t, { handlers: { 'workspace.list': WORKSPACES, 'terminal.create': { terminalId: 'never' } } });
  w.start();
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 3000, what: 'the child' });
  const child = w.spawned[0].child;
  child.request({ id: 1, op: 'open', path: '/Users/someone/.orca/bots/nobody', title: 'Heyfleet', command: 'true' });
  child.request({ id: 3, op: 'open', path: '/Users/someone/.orca/bots', title: 'Heyfleet', command: 'true' });
  for (const id of [1, 3]) {
    const a = await child.answerTo(id);
    assert.equal(a.ok, false, `request ${id}: ${JSON.stringify(a)}`);
    assert.equal(typeof a.error, 'string');
  }
  assert.deepEqual(w.hostCalls.filter((c) => c.method === 'terminal.create'), []);
});

test('open when terminal.create fails: ok false with an error', { timeout: 20_000 }, async (t) => {
  const w = world(t, {
    handlers: {
      'workspace.list': WORKSPACES,
      'terminal.create': () => {
        throw new Error('permission terminal:send not granted');
      },
    },
  });
  w.start();
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 3000, what: 'the child' });
  const child = w.spawned[0].child;
  child.request({ id: 5, op: 'open', path: BOT, title: 'Heyfleet', command: 'true' });
  const a = await child.answerTo(5);
  assert.equal(a.ok, false);
  assert.equal(typeof a.error, 'string');
});

test('close: terminal.close with the terminal id; the answer is ok true with the same id', { timeout: 20_000 }, async (t) => {
  const w = world(t, { handlers: { 'workspace.list': WORKSPACES, 'terminal.close': {} } });
  w.start();
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 3000, what: 'the child' });
  const child = w.spawned[0].child;
  child.request({ id: 2, op: 'close', terminalId: 'term-77' });
  assert.deepEqual(await child.answerTo(2), { id: 2, ok: true });
  const close = w.hostCalls.filter((c) => c.method === 'terminal.close');
  assert.equal(close.length, 1);
  assert.equal(close[0].params.terminalId, 'term-77');
});

test('close when terminal.close fails: ok false', { timeout: 20_000 }, async (t) => {
  const w = world(t, { handlers: { 'terminal.close': () => { throw new Error('no such terminal'); } } });
  w.start();
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 3000, what: 'the child' });
  const child = w.spawned[0].child;
  child.request({ id: 9, op: 'close', terminalId: 'term-gone' });
  const a = await child.answerTo(9);
  assert.equal(a.ok, false);
});

// ------------------------------------------------------------ restart and stop

test('a child that exits is started again after restartMs, not before', { timeout: 20_000 }, async (t) => {
  const w = world(t);
  w.start({ restartMs: 300 });
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 3000, what: 'the first child' });
  const exitedAt = Date.now();
  w.spawned[0].child.exit(1, null);
  await waitFor(() => w.spawned.length >= 2, { timeoutMs: 5000, what: 'the second child' });
  const gap = w.spawned[1].at - exitedAt;
  assert.ok(gap >= 250, `restarted after restartMs (${gap} ms)`);
  assert.equal(w.spawned[1].command, w.node);
  assert.ok(w.spawned[1].args.includes(w.mailroomScript));
  assert.equal(w.spawned.length, 2, 'one new child per exit');
});

test('stop() kills the child and starts no other', { timeout: 20_000 }, async (t) => {
  const w = world(t);
  const worker = w.start({ restartMs: 50 });
  await waitFor(() => w.spawned.length >= 1, { timeoutMs: 3000, what: 'the child' });
  const child = w.spawned[0].child;
  await within(worker.stop(), 5000, 'stop()');
  assert.ok(child.kills.length >= 1, 'the child was killed');
  child.exit(null, 'SIGTERM'); // in case the kill stand-in has not run yet
  await sleep(400); // an absence: 8 x restartMs
  assert.equal(w.spawned.length, 1, 'no other child');
});
