// Test for review round 1 of PR 68 (issue 65), finding 6, worker side: stop()
// sends SIGTERM to a running pass, then SIGKILL if it has not closed within
// 6 s, and resolves only after the pass closed.
//
// Review: work/review-pr-68/review.md finding 6. Interface:
//   work/issue-65-reopen/interface-r1.md "Worker".
//
// spawn is a stand-in, as in worker-reopen.test.js; the pass's fake child
// ignores SIGTERM and closes only on SIGKILL.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { scratch, waitFor, repoRoot } from '../../core/helpers/procs.js';
import { within } from './helpers.js';

const WORKER = path.join(repoRoot, 'plugins', 'orca', 'worker.mjs');

function fakeChild(stdio, { ignoresTerm = false } = {}) {
  const io = Array.isArray(stdio) ? stdio : ['pipe', 'pipe', 'pipe'];
  const child = new EventEmitter();
  child.stdin = io[0] === 'ignore' ? null : new PassThrough();
  child.stdout = io[1] === 'ignore' ? null : new PassThrough();
  child.stderr = io[2] === 'ignore' ? null : new PassThrough();
  child.pid = 60000 + Math.floor(Math.random() * 1000);
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.closed = false;
  child.close = (code, signal) => {
    if (child.closed) return;
    child.closed = true;
    child.closedAt = Date.now();
    child.exitCode = code;
    child.signalCode = signal;
    for (const s of [child.stdin, child.stdout, child.stderr]) if (s && !s.writableEnded) s.end();
    child.emit('exit', code, signal);
    setImmediate(() => child.emit('close', code, signal));
  };
  child.kill = (signal = 'SIGTERM') => {
    child.kills.push(signal);
    if (signal === 'SIGTERM' && ignoresTerm) return true;
    setImmediate(() => child.close(null, signal));
    return true;
  };
  return child;
}

test('stop() with a pass that ignores SIGTERM: SIGTERM, then SIGKILL about 6 s later; stop() resolves only after the pass closed', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue65-r1-worker-');
  const home = path.join(s.dir, 'home');
  const node = path.join(s.dir, 'node26', 'node');
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.writeFileSync(node, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(node, 0o755);
  fs.mkdirSync(path.join(home, '.agent-msg', 'orca'), { recursive: true });
  fs.writeFileSync(path.join(home, '.agent-msg', 'orca', 'node-path'), `${node}\n`);
  const mailroomScript = path.join(s.dir, 'plugin', 'bin', 'mailroom.js');
  const reopenScript = path.join(s.dir, 'plugin', 'bin', 'reopen.js');
  const spawned = [];
  const spawn = (command, args = [], options = {}) => {
    const isPass = args.includes(reopenScript);
    const child = fakeChild(options.stdio, { ignoresTerm: isPass });
    spawned.push({ command, args, child, isPass });
    return child;
  };
  const { startWorker } = await import(pathToFileURL(WORKER).href);
  const worker = startWorker({ host: { call: async () => ({}) }, home, mailroomScript, reopenScript, spawn, reopenEveryMs: 100, restartMs: 100, checkEveryMs: 20, log: () => {} });
  t.after(async () => {
    await within(worker.stop(), 10_000, 'stop()').catch(() => {});
    for (const { child } of spawned) child.close(null, 'SIGKILL');
  });

  const pass = (await waitFor(() => spawned.find((x) => x.isPass), { timeoutMs: 3000, what: 'a pass' })).child;
  const t0 = Date.now();
  await within(worker.stop(), 12_000, 'stop()');
  const stoppedAt = Date.now();
  assert.deepEqual(pass.kills, ['SIGTERM', 'SIGKILL'], 'SIGTERM, then SIGKILL');
  assert.equal(pass.closed, true, 'the pass closed before stop() resolved');
  assert.ok(stoppedAt >= pass.closedAt, 'stop() resolved after the close');
  const ms = stoppedAt - t0;
  assert.ok(ms >= 5500 && ms < 10_000, `SIGKILL about 6 s after SIGTERM (${ms} ms)`);
  assert.equal(spawned.filter((x) => x.isPass).length, 1, 'no other pass');
});
