// Runs Orca's own checks on the panel: `orca plugin test` with the panel tests
// of test/plugins/orca/panel-ui/, and `orca plugin check` (Orca's offline
// check), on a copy of plugins/orca in a fresh temporary folder. Spec
// chat-views "The panel of an app" and "Where each app shows the choice and
// the panel" (Orca); issue "Done means": the panel passes Orca's offline
// check. Skipped where Orca's command is not found (as on a runner without
// Orca).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findOrca } from '../../../plugins/orca/lib/orca-cli.js';
import { pluginDir } from './helpers.js';

const UI_TESTS = path.join(path.dirname(new URL(import.meta.url).pathname), 'panel-ui');
const LIMIT_MS = 240_000;

// Without NODE_TEST_CONTEXT: node --test sets it for its children, and a test
// runner that inherits it reports to this one and exits 0 whatever its tests gave.
// HOME is an empty temporary home: the check and panel-ui/worker.test.ts run
// the plugin's worker, which must not find the user's own ~/.heyfleet and
// start a mailroom on it. worker.test.ts runs only when HEYFLEET_PANEL_TEST_HOME
// is set, and sets HOME to it for the worker: `orca plugin test` gives its
// runner a HOME of its own (seen in Orca 1.4.326, 2026-12-29).
function run(bin, args, cwd, home) {
  const { NODE_TEST_CONTEXT: _context, ...rest } = process.env;
  const env = { ...rest, HOME: home, HEYFLEET_PANEL_TEST_HOME: home };
  const out = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: LIMIT_MS, killSignal: 'SIGKILL', env });
  return { ...out, shown: `$ orca ${args.join(' ')}\nexit ${out.status} ${out.signal ?? ''}\n${out.stdout}\n${out.stderr}` };
}

test('the panel passes Orca\'s test kit and Orca\'s offline check', { timeout: 2 * LIMIT_MS + 30_000 }, (t) => {
  const bin = findOrca({ env: process.env, home: os.homedir() });
  if (!bin) {
    t.skip('Orca\'s command `orca` is not found here, so Orca\'s own checks of the panel cannot run');
    return;
  }
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heyfleet-orca-panel-'));
  t.after(() => fs.rmSync(scratchDir, { recursive: true, force: true }));
  const copy = path.join(scratchDir, 'heyfleet');
  const home = path.join(scratchDir, 'home');
  fs.mkdirSync(home);
  fs.cpSync(pluginDir, copy, { recursive: true, dereference: true });
  fs.mkdirSync(path.join(copy, 'src'), { recursive: true });
  const tests = fs.readdirSync(UI_TESTS).filter((name) => /\.test\.tsx?$/.test(name));
  assert.ok(tests.includes('panel.test.tsx') && tests.includes('worker.test.ts'), `the panel and worker tests are copied: ${tests}`);
  for (const name of tests) fs.copyFileSync(path.join(UI_TESTS, name), path.join(copy, 'src', name));

  const tested = run(bin, ['plugin', 'test', copy], copy, home);
  assert.equal(tested.status, 0, tested.shown);
  const checked = run(bin, ['plugin', 'check', copy], copy, home);
  assert.equal(checked.status, 0, checked.shown);
  assert.doesNotMatch(checked.stdout, /No components panels/, `the check drew the panel:\n${checked.shown}`);
});
