// The world of the tests of the Copilot child of the Orca plugin's worker:
// copilot-worker-issue177.test.js and
// copilot-worker-review-issue177.test.js. Not a test file (no .test.js suffix).
//
// Orca's host and spawn are stand-ins, as in worker-reopen.test.js: spawn hands
// back a fake child that ends only when the test says so, or on a signal it
// obeys. No program runs. The set-up and the settings file are in a scratch home.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { pluginDir } from './helpers.js';

export const COPILOT_BIN = path.join(pluginDir, 'bin', 'copilot.js');
export const KEY = 'heyfleet@heyfleet';
export const CHECK = 10; // copilotEveryMs in these tests
export const MANY = 25 * CHECK; // an absence: about 25 looks
export const LONG = 5000;

// A child process stand-in. obeys: the signals that end it. `ended` is true from
// its exit on (or from its failed start), as Node sees it; its streams may stay
// open longer, held by a helper that inherited them.
export function fakeChild(stdio, obeys = ['SIGTERM', 'SIGKILL']) {
  const io = Array.isArray(stdio) ? stdio : ['pipe', 'pipe', 'pipe'];
  const child = new EventEmitter();
  child.stdin = io[0] === 'pipe' ? new PassThrough() : null;
  child.stdout = io[1] === 'pipe' ? new PassThrough() : null;
  child.stderr = io[2] === 'pipe' ? new PassThrough() : null;
  child.pid = 60_000 + Math.floor(Math.random() * 1000);
  child.exitCode = null;
  child.signalCode = null;
  child.ended = false;
  child.kills = [];
  child.killedAt = [];
  child.input = '';
  child.stdin?.on('data', (d) => { child.input += d; });
  child.obeys = obeys;
  // 'exit' only: no 'close', and the streams stay open.
  child.exit = (code = 0, signal = null) => {
    if (child.ended) return;
    child.ended = true;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  // 'exit', if it has not been, then the end of the streams and 'close'.
  let closed = false;
  child.close = (code = 0, signal = null) => {
    if (closed) return;
    closed = true;
    child.exit(code, signal);
    for (const stream of [child.stdout, child.stderr]) stream?.end();
    setImmediate(() => child.emit('close', child.exitCode, child.signalCode));
  };
  // What Node does when the program cannot be started: no pid from the start,
  // then 'error', no 'exit'. close: whether 'close' follows. Call it before
  // spawn hands the child back.
  child.failToStart = (error, { close = true } = {}) => {
    child.pid = undefined;
    setImmediate(() => {
      child.ended = true;
      child.exitCode = -2;
      child.emit('error', error);
      if (!close) return;
      closed = true;
      for (const stream of [child.stdout, child.stderr]) stream?.end();
      setImmediate(() => child.emit('close', -2, null));
    });
  };
  child.kill = (signal = 'SIGTERM') => {
    child.kills.push(signal);
    child.killedAt.push(Date.now());
    if (child.ended || child.pid === undefined) return false; // as Node: nobody to signal
    if (child.obeys.includes(signal)) setImmediate(() => child.close(null, signal));
    return true;
  };
  child.say = (...lines) => child.stderr.write(lines.map((line) => `${line}\n`).join(''));
  return child;
}

export function executable(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return file;
}

// orca: Orca's own set-up is there too. copilot: Copilot is set up and on.
export function world(t, { orca = false, copilot = true } = {}) {
  const s = scratch(t, 'issue177-worker-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const orcaNode = executable(path.join(s.dir, 'node-orca', 'node'));
  const copilotNode = executable(path.join(s.dir, 'node-copilot', 'node'));
  const dir = path.join(home, '.heyfleet', 'copilot');
  const settingsFile = path.join(home, '.copilot', 'settings.json');
  const w = {
    s, home, dir, settingsFile, orcaNode, copilotNode,
    write(name, text) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    },
    remove: (name) => fs.rmSync(path.join(dir, name)),
    settings(value) {
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      const part = `${settingsFile}.part`;
      fs.writeFileSync(part, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      fs.renameSync(part, settingsFile); // never half written
    },
    on: () => w.settings({ theme: 'dark', enabledPlugins: { 'other@somewhere': true, [KEY]: true } }),
    off: () => w.settings({ theme: 'dark', enabledPlugins: { 'other@somewhere': true, [KEY]: false } }),
    setUp() {
      w.write('identity.json', '{}\n');
      w.write('config.json', '{}\n');
      w.write('node-path', `${copilotNode}\n`);
      w.on();
    },
    // What spawn does for each kind; null: a child that obeys its signals.
    onSpawn: { copilot: null, mailroom: null, pass: null },
  };
  if (orca) {
    const file = path.join(home, '.heyfleet', 'orca', 'node-path');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${orcaNode}\n`);
  }
  if (copilot) w.setUp();
  const scripts = {
    mailroom: path.join(s.dir, 'plugin', 'bin', 'mailroom.js'),
    pass: path.join(s.dir, 'plugin', 'bin', 'reopen.js'),
    copilot: path.join(s.dir, 'plugin', 'bin', 'copilot.js'),
  };
  const spawned = [];
  const overlaps = [];
  const spawn = (command, args = [], options = {}) => {
    const kind = args.includes(COPILOT_BIN) ? 'copilot' : (Object.keys(scripts).find((k) => args.includes(scripts[k])) ?? 'other');
    if (kind === 'copilot' && w.of('copilot').some((x) => !x.child.ended)) overlaps.push('a second Copilot child while the first had not ended');
    const child = fakeChild(options.stdio);
    const entry = { kind, command, args, options, child, at: Date.now() };
    spawned.push(entry);
    w.onSpawn[kind]?.(entry); // may throw
    return child;
  };
  const logs = [];
  const workers = [];
  Object.assign(w, {
    scripts, spawned, overlaps, logs,
    of: (kind) => spawned.filter((x) => x.kind === kind),
    copilotLines: () => logs.filter((line) => /copilot/i.test(line)),
    start(opts = {}) {
      const worker = startWorker({
        host: { call: async () => ({}) },
        home,
        mailroomScript: scripts.mailroom,
        reopenScript: scripts.pass,
        copilotScript: scripts.copilot,
        reopenEveryMs: 600_000,
        restartMs: 30,
        copilotEveryMs: CHECK,
        checkEveryMs: 600_000, // Orca's own look for its node-path: nothing for Copilot
        spawn,
        log: (line) => logs.push(line),
        ...opts,
      });
      workers.push(worker);
      return worker;
    },
    childs: (n, what = `${n} Copilot child(ren)`) => waitFor(() => w.of('copilot').length >= n, { timeoutMs: LONG, what }),
  });
  s.onCleanup(async () => {
    t.mock.timers.reset();
    for (const { child } of spawned) child.obeys = ['SIGTERM', 'SIGKILL'];
    const stops = workers.map((worker) => worker.stop());
    for (const { child } of spawned) child.close(null, 'SIGKILL');
    await Promise.all(stops);
    assert.deepEqual(overlaps, [], 'never two Copilot children');
  });
  return w;
}

export const turns = async (n = 25) => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
