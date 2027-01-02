// Tests of the panel's clipboard: plugins/orca/lib/panel.js
// systemCopy(value, { platform, env, timeoutMs }) -> a promise. The button
// "Copy friend code" of the panel copies this identity's friend code (spec
// chat-views "The panel of an app": a button that copies its friend code). It
// runs pbcopy on darwin, `xclip -selection clipboard` on linux and clip on
// win32, found on env.PATH, writes the value to its standard input and
// resolves when the command exits 0. It rejects when the command is missing,
// exits with another code, or has not exited in time (then it is killed). It
// does not wait for a helper that keeps standard output or error open, and a
// command that exits before it read its input never gives an unhandled error.
//
// The commands are stub shell scripts in a temporary folder, the only folder
// on PATH; they read paths from env and call /bin/cat by its full path. No real
// timer decides a verdict: heldClock holds setTimeout/Date, and controlled
// spawn exposes OS exit/close events, kill calls, and extra pipe fds for
// readiness/gating (2027-01-01).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { scratch } from '../../core/helpers/procs.js';
import { heldClock } from '../../core/fixtures/held-clock.js';

const T = { timeout: 30_000, skip: process.platform === 'win32' ? 'the stub commands are shell scripts' : false };
const BASE_NOW = 1_700_000_000_000;

async function systemCopyOf() {
  const panel = await import('../../../plugins/orca/lib/panel.js');
  assert.equal(typeof panel.systemCopy, 'function', 'plugins/orca/lib/panel.js exports systemCopy');
  return panel.systemCopy;
}

// A folder with one static stub command `name` whose body is `lines`, with
// dynamic paths passed via env (never interpolated into the script body).
function stubs(t, name, lines, { extraEnv = {} } = {}) {
  const s = scratch(t, 'orca-clip-');
  const clock = heldClock(t, BASE_NOW);
  const bin = path.join(s.dir, 'bin');
  fs.mkdirSync(bin);
  const file = (n) => path.join(s.dir, n);
  fs.writeFileSync(path.join(bin, name), ['#!/bin/sh', ...lines, ''].join('\n'));
  fs.chmodSync(path.join(bin, name), 0o755);
  return { s, clock, bin, file, env: { PATH: bin, ...extraEnv } };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const killQuietly = (pid) => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
};

function readLine(stream, label) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        cleanup();
        resolve(buf.slice(0, idx));
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`ended before ${label} line`));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
}

// Patches child_process.spawn (and syncs ESM bindings) to record requested
// stdio, kill calls, and real OS exit/close events. With extraFds: true,
// appends fd 3 (ready) and fd 4 (gate) pipes while preserving fds 0, 1, and 2.
function controlSpawn(t, { extraFds = false } = {}) {
  const origSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = function controlledSpawn(command, args, options) {
    const requestedOptions = { ...(options ?? {}) };
    const spawnOptions = extraFds
      ? {
          ...requestedOptions,
          stdio: [
            requestedOptions.stdio?.[0] ?? 'pipe',
            requestedOptions.stdio?.[1] ?? 'ignore',
            requestedOptions.stdio?.[2] ?? 'ignore',
            'pipe',
            'pipe',
          ],
        }
      : requestedOptions;
    const child = origSpawn.call(this, command, args, spawnOptions);
    const kills = [];
    const origKill = child.kill.bind(child);
    child.kill = (sig) => {
      kills.push(sig ?? 'SIGTERM');
      return origKill(sig);
    };
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('error', () => resolve({ code: null, signal: null }));
    });
    const closed = new Promise((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
      child.once('error', () => resolve({ code: null, signal: null }));
    });
    const entry = { command, args: [...(args ?? [])], requestedOptions, child, kills, exited, closed };
    spawned.push(entry);
    return child;
  };
  syncBuiltinESMExports();
  t.after(async () => {
    cp.spawn = origSpawn;
    syncBuiltinESMExports();
    for (const entry of spawned) {
      if (entry.child.exitCode === null && entry.child.signalCode === null) {
        try {
          entry.child.kill('SIGKILL');
        } catch {
          // already gone
        }
        await entry.exited;
      }
      entry.child.stdio?.[3]?.destroy();
      entry.child.stdio?.[4]?.destroy();
    }
  });
  return spawned;
}

test('linux: xclip -selection clipboard gets the value on its standard input, and the promise resolves', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { file, env } = stubs(t, 'xclip', [
    'printf \'%s\\n\' "$@" > "$TEST_ARGS_FILE"',
    '/bin/cat > "$TEST_OUT_FILE"',
  ]);
  const value = 'OWNCODEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  await systemCopy(value, { platform: 'linux', env: { ...env, TEST_ARGS_FILE: file('args'), TEST_OUT_FILE: file('out') } });
  assert.equal(fs.readFileSync(file('out'), 'utf8'), value);
  assert.deepEqual(fs.readFileSync(file('args'), 'utf8').split('\n').filter(Boolean), ['-selection', 'clipboard']);
});

test('darwin: pbcopy gets the value on its standard input, and the promise resolves', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { file, env } = stubs(t, 'pbcopy', ['/bin/cat > "$TEST_OUT_FILE"']);
  await systemCopy('a friend code', { platform: 'darwin', env: { ...env, TEST_OUT_FILE: file('out') } });
  assert.equal(fs.readFileSync(file('out'), 'utf8'), 'a friend code');
});

test('a helper that the command leaves behind, holding standard output and error open, is not waited for', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { s, clock, file, env } = stubs(t, 'xclip', [
    '/bin/cat > "$TEST_OUT_FILE"',
    '/bin/cat <&4 >/dev/null &',
    'printf \'%s\\n\' "$!" >&3',
    'exit 0',
  ]);
  const spawned = controlSpawn(t, { extraFds: true });
  let helperPid = null;
  s.onCleanup(() => {
    if (helperPid) killQuietly(helperPid);
  });

  let settled = false;
  let resolved = false;
  const copy = systemCopy('the code', {
    platform: 'linux',
    env: { ...env, TEST_OUT_FILE: file('out') },
    timeoutMs: 5000,
  }).then(
    () => {
      settled = true;
      resolved = true;
    },
    () => {
      settled = true;
    },
  );

  assert.equal(spawned.length, 1, 'spawn was called once');
  const entry = spawned[0];
  assert.equal(entry.requestedOptions.stdio[1], 'ignore', 'stdout is ignored so helper cannot hold it');
  assert.equal(entry.requestedOptions.stdio[2], 'ignore', 'stderr is ignored so helper cannot hold it');

  helperPid = Number((await readLine(entry.child.stdio[3], 'helper pid')).trim());
  assert.ok(helperPid > 0, 'set-up: background helper started');
  await entry.exited;
  await clock.runDue();

  assert.equal(settled, true, 'settled right after command exited without waiting for the helper');
  assert.equal(resolved, true, 'resolved successfully');
  assert.equal(alive(helperPid), true, 'set-up: helper is still running when systemCopy settled');
  await copy;
  assert.equal(fs.readFileSync(file('out'), 'utf8'), 'the code');
  killQuietly(helperPid);
});

test('a command that exits 1 rejects', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { env } = stubs(t, 'xclip', ['/bin/cat > /dev/null', 'exit 1']);
  await assert.rejects(systemCopy('the code', { platform: 'linux', env }));
});

test('a command that exits 0 before it read a large value settles, with no unhandled error', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { clock, env } = stubs(t, 'xclip', ['exit 0']);
  const spawned = controlSpawn(t);
  const unhandled = [];
  const onError = (error) => unhandled.push(error);
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onError);
  t.after(() => {
    process.off('uncaughtException', onError);
    process.off('unhandledRejection', onError);
  });
  const value = 'x'.repeat(1024 * 1024);
  let settled = false;
  await systemCopy(value, { platform: 'linux', env, timeoutMs: 5000 }).then(
    () => { settled = true; },
    () => { settled = true; },
  );
  assert.equal(settled, true, 'the promise settled');
  assert.equal(spawned.length, 1);
  await spawned[0].closed;
  await clock.runDue();
  await clock.advance(300); // full original window for any late stdin stream error
  assert.deepEqual(unhandled.map(String), []);
});

test('no such command on PATH rejects', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { env } = stubs(t, 'other-command', ['exit 0']);
  await assert.rejects(systemCopy('the code', { platform: 'linux', env }));
  await assert.rejects(systemCopy('the code', { platform: 'darwin', env }));
});

test('a command that has not exited within timeoutMs rejects soon after, and is killed', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { s, clock, env } = stubs(t, 'xclip', [
    'printf \'%s\\n\' "$$" >&3',
    'exec /bin/cat <&4 >/dev/null',
  ]);
  const spawned = controlSpawn(t, { extraFds: true });
  let pid = null;
  s.onCleanup(() => {
    if (pid) killQuietly(pid);
  });

  let settled = false;
  let rejected = false;
  const copy = systemCopy('the code', { platform: 'linux', env, timeoutMs: 300 }).then(
    () => { settled = true; },
    () => {
      settled = true;
      rejected = true;
    },
  );

  assert.equal(spawned.length, 1, 'spawn was called once');
  const entry = spawned[0];
  pid = Number((await readLine(entry.child.stdio[3], 'child pid')).trim());
  assert.ok(pid > 0, 'set-up: command started');
  assert.equal(alive(pid), true, 'set-up: command is alive before timeout');
  assert.equal(settled, false, 'pending at t = 0');

  await clock.advance(299);
  assert.equal(settled, false, 'still pending at timeoutMs - 1 (299 ms)');
  assert.equal(alive(pid), true, 'still alive at timeoutMs - 1 (299 ms)');

  await clock.advance(1);
  assert.equal(settled, true, 'settled right at timeoutMs (300 ms)');
  assert.equal(rejected, true, 'rejected at timeoutMs');
  assert.deepEqual(entry.kills, ['SIGKILL'], 'command was killed with SIGKILL');
  const exit = await entry.exited;
  assert.equal(exit.signal, 'SIGKILL', 'kernel reported SIGKILL exit');
  assert.equal(alive(pid), false, 'the command was killed');
  await copy;
});
