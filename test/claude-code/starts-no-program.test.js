// The Claude Code plugin never opens, shows or brings forward the Claude app or
// a chat: every road that does so from outside takes the user's screen.
// Spec: openspec/specs/harness-plugins/spec.md "The Claude Code home chat keeps
//   listening". Only the Orca plugin reopens a stopped home chat.
//
// The plugin keeps this because its own files start no program at all
// (2026-12-24). So this test reads their text. The shared copy in core/ is not
// read: it runs gcloud. But the plugin must not take a way to do more from there:
// three of its files open or wake another app, or run the one that does, and
// `runCommand` of core/gcloud-tokens.js starts any program that it is given.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_DIR, scratch } from './helpers.js';

const OWN_FOLDERS = ['lib', 'scripts'];

// Each form of an import names its module in quotes, so the quoted name is enough.
// `runCommand` counts wherever it is named: its module is also the one that gives
// the plugin its tokens, so taking in that module is no fault.
const FORBIDDEN = [
  [/(['"`])(?:node:)?child_process(?:\/[^'"`]*)?\1/, 'can start a program'],
  [/(['"`])(?:[^'"`\n]*\/)?copilot-(?:app|server|waker)\.js\1/, 'takes in a file of core/ that opens or wakes another app'],
  [/\brunCommand\b/, 'names runCommand of core/, which starts any program'],
];
const problemsOf = (text) => FORBIDDEN.filter(([found]) => found.test(text)).map(([, problem]) => problem);

// Every file under these folders of `root`, at any depth.
const filesOf = (root) => OWN_FOLDERS.flatMap((folder) =>
  fs.readdirSync(path.join(root, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.join(entry.parentPath, entry.name)));
const problemsIn = (root) => filesOf(root).flatMap((file) =>
  problemsOf(fs.readFileSync(file, 'utf8')).map((problem) => `${path.relative(root, file)} ${problem}`));

test('no file of the Claude Code plugin itself can start a program or takes in what opens another app', () => {
  const files = filesOf(PLUGIN_DIR).map((file) => path.relative(PLUGIN_DIR, file));
  for (const file of ['lib/plugin.js', 'scripts/server.js', 'scripts/waiter.js']) assert.ok(files.includes(path.normalize(file)), `${file} is read`);
  assert.deepEqual(problemsIn(PLUGIN_DIR), []);
});

test('the check finds each way to take these in, and leaves other texts alone', () => {
  for (const text of [
    "import { spawn } from 'node:child_process';",
    'import { execFile } from "child_process";',
    "import {\n  spawn as start,\n} from 'node:child_process';",
    "import * as cp from 'node:child_process';",
    "import 'node:child_process';",
    "export { exec } from 'node:child_process';",
    "const { exec } = await import('node:child_process');",
    'const cp = await import(`child_process`);',
    "const cp = createRequire(import.meta.url)('child_process');",
    "const cp = process.getBuiltinModule('node:child_process');",
  ]) assert.deepEqual(problemsOf(text), ['can start a program'], text);
  for (const text of [
    "import { copilotSend } from '../core/copilot-waker.js';",
    "import { APP_EXECUTABLE } from '../../core/copilot-app.js';",
    "const { startCopilotServer } = await import('../core/copilot-server.js');",
    "export * from '../core/copilot-waker.js';",
  ]) assert.deepEqual(problemsOf(text), ['takes in a file of core/ that opens or wakes another app'], text);
  for (const text of [
    "import { runCommand } from '../core/gcloud-tokens.js';",
    "import { createTokenHelper, runCommand as run } from '../core/gcloud-tokens.js';",
    "const { runCommand: run } = await import('../core/gcloud-tokens.js');",
    "import * as tokens from '../core/gcloud-tokens.js';\ntokens.runCommand('open', ['-a', 'Claude']);",
    "tokens['runCommand']('open', ['-a', 'Claude']);",
  ]) assert.deepEqual(problemsOf(text), ['names runCommand of core/, which starts any program'], text);
  for (const text of [
    "import { openStore } from '../core/store.js';",
    "import { createTokenHelper } from '../core/gcloud-tokens.js';",
    "const { createTokenHelper } = await import('../core/gcloud-tokens.js');",
    '// No child_process here: this plugin starts no program.',
  ]) assert.deepEqual(problemsOf(text), [], text);
});

test('the check reads a new file by itself, in a subfolder too', (t) => {
  const { dir } = scratch(t, 'starts-no-program-');
  for (const folder of ['lib/deep/er', 'scripts', 'core']) fs.mkdirSync(path.join(dir, folder), { recursive: true });
  const bad = "import { spawn } from 'node:child_process';\n";
  for (const file of ['lib/deep/er/new.js', 'scripts/new.mjs', 'core/gcloud-tokens.js']) fs.writeFileSync(path.join(dir, file), bad);
  fs.writeFileSync(path.join(dir, 'lib/plugin.js'), "import fs from 'node:fs';\n");
  assert.deepEqual(problemsIn(dir).sort(), ['lib/deep/er/new.js', 'scripts/new.mjs'].map((file) => `${path.normalize(file)} can start a program`));
});
