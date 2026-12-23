// Tests of the status bar item for a Google login that ran out: plugins/orca/worker.mjs answers the
// mailroom's `status` requests by host.call('statusBar.update', ...).
//
// Requirement: spec message-delivery "A Google login that ran out is shown" (in
//   Orca the status bar item shows it while it lasts, and the plugin asks for no
//   new access). The other forms of the item are in status-worker.test.js.
//
// Orca's host API and the child process are stand-ins, as in worker.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { PROBLEM } from '../../core/helpers/login-issue173.js';
import { pluginDir, within } from './helpers.js';

const T = { timeout: 20_000 };
const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'orca-plugin.json'), 'utf8'));
const item = manifest.contributes.statusBarItems.find((x) => x.id === 'mailroom');
const FAILED = { id: 'mailroom', icon: 'warning', text: 'Google login', tone: 'warning', tooltip: `Heyfleet: ${PROBLEM}` };
const LOGIN = { op: 'status', state: 'login', problem: PROBLEM };
const WELL = { op: 'status', state: 'well', today: 2 };

function assertAsBefore([method, { tooltip, ...rest }]) {
  assert.equal(method, 'statusBar.update');
  assert.deepEqual(rest, { id: 'mailroom', icon: 'flag', text: item.text, tone: 'neutral' });
  assert.doesNotMatch(tooltip, /login/i);
}

// Starts the worker with a child that only the test drives: ask(request) writes
// a request on its standard output and gives the answer from its standard input.
async function world(t, statusBarUpdate) {
  let worker;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 40173, exitCode: null, signalCode: null,
  });
  child.kill = (signal = 'SIGTERM') => {
    if (child.signalCode) return true;
    child.signalCode = signal;
    setImmediate(() => {
      child.emit('exit', null, signal);
      child.emit('close', null, signal);
    });
    return true;
  };
  t.after(async () => {
    if (worker) await within(worker.stop(), 5000, 'stop()').catch(() => {});
  });
  const s = scratch(t, 'issue173-worker-');
  const home = path.join(s.dir, 'home');
  const node = path.join(s.dir, 'node');
  fs.writeFileSync(node, '');
  fs.mkdirSync(path.join(home, '.heyfleet', 'orca'), { recursive: true });
  fs.writeFileSync(path.join(home, '.heyfleet', 'orca', 'node-path'), `${node}\n`);
  const answers = [];
  readline.createInterface({ input: child.stdin }).on('line', (line) => answers.push(JSON.parse(line)));
  const calls = [];
  const logs = [];
  const host = {
    async call(method, params) {
      calls.push([method, params]);
      if (method === 'statusBar.update') return statusBarUpdate(params);
      if (method === 'terminal.close') return {};
      throw new Error(`no stand-in for ${method}`);
    },
  };
  let spawned = 0;
  worker = startWorker({
    host, home, mailroomScript: path.join(s.dir, 'mailroom.js'), log: (line) => logs.push(line),
    spawn: () => {
      spawned += 1;
      return child;
    },
  });
  await waitFor(() => spawned === 1, { what: 'the child' });
  const ask = async (request) => {
    child.stdout.write(`${JSON.stringify(request)}\n`);
    return waitFor(() => answers.find((a) => a.id === request.id), { timeoutMs: 3000, what: `the answer to request ${request.id}` });
  };
  return { ask, calls, logs };
}

test('a failed login is shown on the status bar item; when all is well the manifest\'s text is back; each request is answered', T, async (t) => {
  const w = await world(t, () => ({}));
  assert.deepEqual(await w.ask({ id: 3, ...LOGIN }), { id: 3, ok: true });
  assert.deepEqual(w.calls, [['statusBar.update', FAILED]]);
  assert.deepEqual(await w.ask({ id: 4, ...WELL }), { id: 4, ok: true });
  assert.equal(w.calls.length, 2);
  assertAsBefore(w.calls[1]);
  assert.deepEqual(w.logs, [], 'the lines in the log are the mailroom\'s own');
});

test('a status bar call that throws is answered with ok false and the error, and the next requests are served', T, async (t) => {
  let broken = true;
  const w = await world(t, () => {
    if (broken) throw new Error('no such method: statusBar.update');
    return {};
  });
  assert.deepEqual(await w.ask({ id: 3, ...LOGIN }), { id: 3, ok: false, error: 'no such method: statusBar.update' });
  assert.deepEqual(await w.ask({ id: 4, op: 'close', terminalId: 'term-1' }), { id: 4, ok: true });
  broken = false;
  assert.deepEqual(await w.ask({ id: 5, ...WELL }), { id: 5, ok: true });
  assertAsBefore(w.calls.at(-1));
});

test('the plugin asks Orca for no new access', T, () => {
  assert.deepEqual(manifest.capabilities, [{ kind: 'workspace:read' }, { kind: 'terminal:send' }]);
  assert.equal(typeof item.text, 'string');
  assert.equal(typeof item.tooltip, 'string');
});
