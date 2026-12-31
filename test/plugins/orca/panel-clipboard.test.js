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
// on PATH; they call /bin/cat and /bin/sleep by their full paths.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scratch } from '../../core/helpers/procs.js';

const T = { timeout: 30_000, skip: process.platform === 'win32' ? 'the stub commands are shell scripts' : false };

async function systemCopyOf() {
  const panel = await import('../../../plugins/orca/lib/panel.js');
  assert.equal(typeof panel.systemCopy, 'function', 'plugins/orca/lib/panel.js exports systemCopy');
  return panel.systemCopy;
}

// A folder with one stub command `name` whose body is `lines`.
function stubs(t, name, lines) {
  const s = scratch(t, 'orca-clip-');
  const bin = path.join(s.dir, 'bin');
  fs.mkdirSync(bin);
  const file = (n) => path.join(s.dir, n);
  const script = typeof lines === 'function' ? lines(file) : lines;
  fs.writeFileSync(path.join(bin, name), ['#!/bin/sh', ...script, ''].join('\n'));
  fs.chmodSync(path.join(bin, name), 0o755);
  return { s, bin, file, env: { PATH: bin } };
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
const readPid = (file) => Number(fs.readFileSync(file, 'utf8').trim());

test('linux: xclip -selection clipboard gets the value on its standard input, and the promise resolves', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { file, env } = stubs(t, 'xclip', (f) => [`printf '%s\\n' "$@" > '${f('args')}'`, `/bin/cat > '${f('out')}'`]);
  const value = 'OWNCODEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  await systemCopy(value, { platform: 'linux', env });
  assert.equal(fs.readFileSync(file('out'), 'utf8'), value);
  assert.deepEqual(fs.readFileSync(file('args'), 'utf8').split('\n').filter(Boolean), ['-selection', 'clipboard']);
});

test('darwin: pbcopy gets the value on its standard input, and the promise resolves', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { file, env } = stubs(t, 'pbcopy', (f) => [`/bin/cat > '${f('out')}'`]);
  await systemCopy('a friend code', { platform: 'darwin', env });
  assert.equal(fs.readFileSync(file('out'), 'utf8'), 'a friend code');
});

test('a helper that the command leaves behind, holding standard output and error open, is not waited for', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { s, file, env } = stubs(t, 'xclip', (f) => [
    `/bin/cat > '${f('out')}'`,
    '/bin/sleep 10 &',
    `echo $! > '${f('pid')}'`,
    'exit 0',
  ]);
  s.onCleanup(() => {
    if (fs.existsSync(file('pid'))) killQuietly(readPid(file('pid')));
  });
  const started = Date.now();
  await systemCopy('the code', { platform: 'linux', env, timeoutMs: 5000 });
  const took = Date.now() - started;
  assert.ok(took < 2000, `resolved in ${took} ms, not after the helper`);
  assert.equal(fs.readFileSync(file('out'), 'utf8'), 'the code');
});

test('a command that exits 1 rejects', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { env } = stubs(t, 'xclip', ['/bin/cat > /dev/null', 'exit 1']);
  await assert.rejects(systemCopy('the code', { platform: 'linux', env }));
});

test('a command that exits 0 before it read a large value settles, with no unhandled error', T, async (t) => {
  const systemCopy = await systemCopyOf();
  const { env } = stubs(t, 'xclip', ['exit 0']);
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
  await delay(300); // a late error of the standard input stream would show here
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
  const { s, file, env } = stubs(t, 'xclip', (f) => [`echo $$ > '${f('pid')}'`, 'exec /bin/sleep 10']);
  s.onCleanup(() => {
    if (fs.existsSync(file('pid'))) killQuietly(readPid(file('pid')));
  });
  const started = Date.now();
  await assert.rejects(systemCopy('the code', { platform: 'linux', env, timeoutMs: 300 }));
  const took = Date.now() - started;
  assert.ok(took < 1500, `rejected in ${took} ms`);
  const pid = readPid(file('pid'));
  let gone = false;
  for (let i = 0; i < 20 && !gone; i += 1) {
    gone = !alive(pid);
    if (!gone) await delay(50);
  }
  assert.equal(gone, true, 'the command was killed');
});
