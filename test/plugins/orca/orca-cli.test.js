// Tests for the Orca plugin's read-only orca lookups (issue 97, box 39.3):
// plugins/orca/lib/orca-cli.js orcaRunner.
// Requirement: issue 97. The time limit holds for a child that does not stop
//   on SIGTERM: the promise rejects near the limit and the child is gone.
//
// The child is a real shell script in the scratch folder, never the real orca.
// It ignores SIGTERM (kept across exec, so it is one process) and writes its
// pid to a file before the limit can come.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { orcaRunner } from '../../../plugins/orca/lib/orca-cli.js';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { fakeOrcaBin } from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 30_000 };
const ENV = { PATH: '/usr/bin:/bin' };
const LIMIT = 1000;
const NEAR = 4000; // from the start: past the limit, well before the slow child ends

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function stubbornBin(s, seconds) {
  const pidFile = path.join(s.dir, 'pid');
  const bin = path.join(s.dir, 'orca');
  fs.writeFileSync(bin, `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}.part'\nmv '${pidFile}.part' '${pidFile}'\nexec sleep ${seconds}\n`);
  fs.chmodSync(bin, 0o755);
  return { bin, pid: () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : null) };
}

for (const [what, seconds] of [['ends 8 s later', 8], ['would run for minutes', 300]]) {
  test(`a child that does not stop on SIGTERM and ${what}: the lookup rejects near the time limit and the child is gone`, posixOnly, async (t) => {
    const s = scratch(t, 'orca-cli-');
    const child = stubbornBin(s, seconds);
    let pid = null;
    const lookup = orcaRunner({ bin: child.bin, env: ENV, timeoutMs: LIMIT })(['worktree', 'ps'])
      .then(() => 'resolved', () => 'rejected');
    s.onCleanup(() => {
      pid ??= child.pid();
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    });
    const first = await Promise.race([lookup, sleep(NEAR).then(() => 'pending')]);
    pid = child.pid();
    assert.ok(pid, 'set-up: the child ran and wrote its pid');
    assert.equal(first, 'rejected', `the lookup rejects within ${NEAR} ms, with a limit of ${LIMIT} ms`);
    await waitFor(() => !alive(pid), { timeoutMs: 1000, what: 'the child to be gone' });
  });
}

test('a quick child: the lookup resolves with the JSON it printed, and the child got the arguments and --json', posixOnly, async (t) => {
  const s = scratch(t, 'orca-cli-');
  const fake = fakeOrcaBin(s.dir, { stdout: '{"ok":true,"result":{"worktrees":[7]}}\n' });
  const out = await orcaRunner({ bin: fake.bin, env: ENV, timeoutMs: 10_000 })(['bot', 'chats', '--bot', 'a b']);
  assert.deepEqual(out, { ok: true, result: { worktrees: [7] } });
  assert.deepEqual(fake.argv(), ['bot', 'chats', '--bot', 'a b', '--json']);
});
