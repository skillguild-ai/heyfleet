// Tests for the Orca plugin's read-only orca lookups:
// plugins/orca/lib/orca-cli.js orcaRunner.
// Requirement: the time limit holds for a child that does not stop
//   on SIGTERM: the promise rejects near the limit and the child is gone.
//
// The child is a real shell script in the scratch folder, never the real orca.
// It ignores SIGTERM, prints its pid to stderr, and blocks on stdin. The test
// controls child_process.execFile so no real timer or child timeout decides a
// verdict: it verifies the options passed to execFile and kills the real child
// with the configured killSignal when the test fires the deadline (2027-01-01).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { orcaRunner } from '../../../plugins/orca/lib/orca-cli.js';
import { scratch } from '../../core/helpers/procs.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { fakeOrcaBin } from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 30_000 };
const ENV = { PATH: '/usr/bin:/bin' };
const LIMIT = 1000;
const NEAR = 4000;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function readLine(stream, label, child) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      cleanup();
      fn(value);
    };
    const onData = (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) finish(resolve, buf.slice(0, idx));
    };
    const onEnd = () => finish(reject, new Error(`ended before ${label} line`));
    const onClose = () => finish(reject, new Error(`stderr closed before ${label} line`));
    const onError = (err) => finish(reject, err);
    const onChildError = (err) => finish(reject, new Error(`child failed to start before ${label} line: ${err.message}`, { cause: err }));
    const onChildExit = (code, signal) => finish(reject, new Error(`child exited (code ${code}, signal ${signal}) before ${label} line`));
    const onChildClose = (code, signal) => finish(reject, new Error(`child closed (code ${code}, signal ${signal}) before ${label} line`));
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      stream.off('close', onClose);
      child?.off('error', onChildError);
      child?.off('exit', onChildExit);
      child?.off('close', onChildClose);
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
    stream.once('close', onClose);
    child?.once('error', onChildError);
    child?.once('exit', onChildExit);
    child?.once('close', onChildClose);
  });
}

// Patches child_process.execFile (and syncs ESM bindings) so the test records
// the requested options, disables real OS timeouts (timeout: 0), tracks child
// close events, and always kills any surviving child and restores execFile.
function controlExecFile(t) {
  const origExecFile = cp.execFile;
  const calls = [];
  cp.execFile = function controlledExecFile(file, args, options, callback) {
    let actualArgs = args;
    let actualOptions = options;
    let actualCallback = callback;
    if (typeof actualArgs === 'function') {
      actualCallback = actualArgs;
      actualArgs = [];
      actualOptions = {};
    } else if (typeof actualOptions === 'function') {
      actualCallback = actualOptions;
      actualOptions = {};
    }
    if (actualArgs && !Array.isArray(actualArgs)) {
      actualOptions = actualArgs;
      actualArgs = [];
    }
    const recordedOptions = { ...(actualOptions ?? {}) };
    const safeOptions = { ...recordedOptions, timeout: 0 };
    const child = origExecFile.call(this, file, actualArgs ?? [], safeOptions, actualCallback);
    const closed = new Promise((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
      child.once('error', () => resolve({ code: null, signal: null }));
    });
    const entry = { file, args: [...(actualArgs ?? [])], options: recordedOptions, child, closed };
    calls.push(entry);
    return child;
  };
  syncBuiltinESMExports();
  t.after(async () => {
    cp.execFile = origExecFile;
    syncBuiltinESMExports();
    for (const entry of calls) {
      if (entry.child.pid && entry.child.exitCode === null && entry.child.signalCode === null) {
        try {
          entry.child.kill('SIGKILL');
        } catch {
          // already gone
        }
        await entry.closed;
      }
    }
  });
  return calls;
}

// Static script with zero interpolation: ignores SIGTERM, prints $$ to stderr,
// and blocks reading stdin until killed.
function stubbornBin(s) {
  const bin = path.join(s.dir, 'orca');
  fs.writeFileSync(bin, '#!/bin/sh\ntrap \'\' TERM\necho $$ >&2\nexec /bin/cat >/dev/null\n');
  fs.chmodSync(bin, 0o755);
  return { bin };
}

for (const what of ['ends 8 s later', 'would run for minutes']) {
  test(`a child that does not stop on SIGTERM and ${what}: the lookup rejects near the time limit and the child is gone`, posixOnly, async (t) => {
    const s = scratch(t, 'orca-cli-');
    const clock = heldClock(t, 0);
    const calls = controlExecFile(t);
    const child = stubbornBin(s);
    let settled = false;
    const lookup = orcaRunner({ bin: child.bin, env: ENV, timeoutMs: LIMIT })(['worktree', 'ps']).then(
      () => {
        settled = true;
        return 'resolved';
      },
      () => {
        settled = true;
        return 'rejected';
      },
    );

    assert.equal(calls.length, 1, 'execFile was called once');
    const call = calls[0];
    assert.equal(call.options.timeout, LIMIT, 'execFile received the configured timeout');
    assert.equal(call.options.killSignal, 'SIGKILL', 'execFile kills with SIGKILL on timeout');
    assert.equal(call.options.shell, false, 'execFile runs without a shell');

    const pid = Number((await readLine(call.child.stderr, 'child pid', call.child)).trim());
    assert.ok(pid > 0, 'set-up: the child ran and wrote its pid');
    assert.equal(alive(pid), true, 'set-up: the child is alive before the deadline');
    assert.equal(settled, false, 'lookup is still pending before the deadline');

    // Advance to the configured timeout before killing so the total window matches NEAR (2027-01-01).
    await clock.advance(LIMIT);
    assert.equal(settled, false, 'lookup is still pending at the timeout before kill');

    // Fire the simulated execFile timeout using the configured killSignal.
    call.child.kill(call.options.killSignal ?? 'SIGTERM');
    const closed = await call.closed;
    await clock.until(
      () => settled,
      `lookup to reject within ${NEAR} ms total (${NEAR - LIMIT} ms after kill)`,
      NEAR - LIMIT,
    );
    const outcome = await lookup;

    assert.equal(outcome, 'rejected', `the lookup rejects at the limit of ${LIMIT} ms`);
    assert.equal(closed.signal, 'SIGKILL', 'the child was stopped by SIGKILL');
    assert.equal(alive(pid), false, 'the child is gone');
  });
}

test('a quick child: the lookup resolves with the JSON it printed, and the child got the arguments and --json', posixOnly, async (t) => {
  const s = scratch(t, 'orca-cli-');
  const calls = controlExecFile(t);
  const fake = fakeOrcaBin(s.dir, { stdout: '{"ok":true,"result":{"worktrees":[7]}}\n' });
  const out = await orcaRunner({ bin: fake.bin, env: ENV, timeoutMs: 10_000 })(['bot', 'chats', '--bot', 'a b']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.timeout, 10_000);
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(out, { ok: true, result: { worktrees: [7] } });
  assert.deepEqual(fake.argv(), ['bot', 'chats', '--bot', 'a b', '--json']);
});
