// Tests of the way Orca's panel reaches Heyfleet: plugins/orca/worker.mjs
// panelHandlers({ home, panelScript, spawn }) -> { state, change }, the child
// plugins/orca/bin/panel.js, and the panel in plugins/orca/orca-plugin.json.
// Written from the requirement and the public interface, not from the code:
// spec chat-views "Where each app shows the choice and the panel" (Orca: the
// panel in Orca's right sidebar, opened with its icon there) and "The panel of
// an app" (no step needs a command that the user types); design.md of the
// change hand-over-jobs-with-trust-per-friend, decision 18 (the panel is a page
// of the plugin). Orca runs the worker on its own Node, which the core does not
// support, so the worker runs bin/panel.js on the Node 26 that setup recorded
// in <home>/.heyfleet/orca/node-path.
//
// Every home here is a temporary one. Only homes that are not set up are given
// to bin/panel.js itself, so that it never asks the real Orca anything.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scratch } from '../../core/helpers/procs.js';
import { pluginDir, orcaDir, listTree } from './helpers.js';

const T = { timeout: 60_000 };
const PANEL_JS = path.join(pluginDir, 'bin', 'panel.js');

async function loadWorker() {
  return import('../../../plugins/orca/worker.mjs');
}

function tempHome(t, prefix) {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { s, home };
}

function writeNodePath(home, value) {
  fs.mkdirSync(orcaDir(home), { recursive: true });
  fs.writeFileSync(path.join(orcaDir(home), 'node-path'), `${value}\n`);
}

// A stand-in for bin/panel.js: answers with what it was asked, its HOME and a
// mark that the wrapper sets, so a test sees which Node ran it and with what.
function echoScript(dir) {
  const file = path.join(dir, 'echo-panel.mjs');
  fs.writeFileSync(
    file,
    [
      "let text = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { text += chunk; });",
      "process.stdin.on('end', () => {",
      '  let request = null;',
      '  try { request = JSON.parse(text); } catch { request = { unparsed: text }; }',
      "  process.stdout.write(JSON.stringify({ echo: request, home: process.env.HOME ?? null, via: process.env.PANEL_TEST_VIA ?? null }) + '\\n');",
      '  process.exit(0);',
      '});',
      '',
    ].join('\n'),
  );
  return file;
}

// A Node 26 that announces itself: a shell script that sets a mark and runs
// the Node of this test. Written to node-path in place of a real Node.
function markedNode(dir) {
  const file = path.join(dir, 'node26');
  fs.writeFileSync(file, `#!/bin/sh\nPANEL_TEST_VIA=node-path exec '${process.execPath}' "$@"\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

// ------------------------------------------------------------ panelHandlers

// Windows cannot start the #!/bin/sh file that markedNode writes (2027-01-01).
const MARKED = { ...T, skip: process.platform === 'win32' ? 'the marked Node is a shell script' : false };

test('panelHandlers: without node-path, state and change answer { setup: false } and run nothing', T, async (t) => {
  const { home } = tempHome(t, 'orca-panel-w-none-');
  const { panelHandlers } = await loadWorker();
  const spawned = [];
  const spawn = (...args) => {
    spawned.push(args);
    throw new Error('nothing may be started without node-path');
  };
  const handlers = panelHandlers({ home, spawn });
  assert.equal(typeof handlers.state, 'function');
  assert.equal(typeof handlers.change, 'function');
  assert.deepEqual(await handlers.state({}), { setup: false });
  assert.deepEqual(await handlers.change({ action: 'copy' }), { setup: false });
  assert.deepEqual(spawned, []);
});

test('panelHandlers: state runs the panel script on the Node of node-path, with HOME the given home, and resolves with its answer', MARKED, async (t) => {
  const { s, home } = tempHome(t, 'orca-panel-w-echo-');
  writeNodePath(home, markedNode(s.dir));
  const { panelHandlers } = await loadWorker();
  const handlers = panelHandlers({ home, panelScript: echoScript(s.dir) });
  const out = await handlers.state({});
  assert.equal(out.via, 'node-path', 'the script ran on the Node that node-path names');
  assert.equal(out.home, home, 'the script\'s HOME is the given home');
  assert.equal(out.echo?.op, 'state');
});

test('panelHandlers: change sends { op: "change", input } and resolves with the answer', MARKED, async (t) => {
  const { s, home } = tempHome(t, 'orca-panel-w-change-');
  writeNodePath(home, markedNode(s.dir));
  const { panelHandlers } = await loadWorker();
  const handlers = panelHandlers({ home, panelScript: echoScript(s.dir) });
  const input = { action: 'jobs', address: 'sam/desk/codex', start: 'at-once' };
  const out = await handlers.change(input);
  assert.deepEqual(out.echo, { op: 'change', input });
  assert.equal(out.via, 'node-path');
});

test('panelHandlers: with node-path the current Node, state runs bin/panel.js and gives its answer: { setup: false } on a home not set up', T, async (t) => {
  const { home } = tempHome(t, 'orca-panel-w-real-');
  writeNodePath(home, process.execPath);
  const before = listTree(home);
  const { panelHandlers } = await loadWorker();
  const out = await panelHandlers({ home }).state({});
  assert.deepEqual(out, { setup: false });
  assert.deepEqual(listTree(home), before, 'nothing is made in the home');
});

// ------------------------------------------------------------ bin/panel.js

function runPanel(home, stdin) {
  const out = spawnSync(process.execPath, [PANEL_JS], {
    input: stdin,
    env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: process.env.TMPDIR ?? '' },
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  return out;
}

const oneJsonLine = (stdout, what) => {
  const lines = stdout.split('\n').filter((line) => line !== '');
  assert.equal(lines.length, 1, `${what}: one line out, got ${JSON.stringify(stdout)}`);
  return JSON.parse(lines[0]);
};

test('bin/panel.js: { op: "state" } on a home not set up writes one JSON line, { setup: false }, and exits 0', T, async (t) => {
  const { home } = tempHome(t, 'orca-panel-bin-state-');
  const out = runPanel(home, JSON.stringify({ op: 'state' }));
  assert.equal(out.error, undefined, `the child ran: ${out.error}`);
  assert.equal(out.status, 0, `exit 0; stderr: ${out.stderr}`);
  assert.deepEqual(oneJsonLine(out.stdout, 'state'), { setup: false });
});

for (const [what, stdin] of [
  ['text that is not JSON', 'not json'],
  ['an unknown op', JSON.stringify({ op: 'nope' })],
  ['a JSON value that is no object', JSON.stringify([1, 2])],
  ['nothing', ''],
]) {
  test(`bin/panel.js: ${what} gives { error } and exits 0`, T, async (t) => {
    const { home } = tempHome(t, 'orca-panel-bin-bad-');
    const out = runPanel(home, stdin);
    assert.equal(out.error, undefined, `the child ran: ${out.error}`);
    assert.equal(out.status, 0, `exit 0; stderr: ${out.stderr}`);
    const answer = oneJsonLine(out.stdout, what);
    assert.deepEqual(Object.keys(answer), ['error']);
    assert.equal(typeof answer.error, 'string');
    assert.ok(answer.error.length > 0);
  });
}

// ------------------------------------------------------------ the manifest

test('orca-plugin.json contributes one panel, Heyfleet, with the flag icon, drawn from src/panel.tsx as components', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'orca-plugin.json'), 'utf8'));
  assert.deepEqual(manifest.contributes.panels, [{ id: 'heyfleet', title: 'Heyfleet', icon: 'flag', entry: 'src/panel.tsx', ui: 'components' }]);
  assert.ok(Array.isArray(manifest.contributes.statusBarItems) && manifest.contributes.statusBarItems.length === 1, 'the status bar item stays');
  assert.equal(manifest.main, 'worker.mjs');
  assert.ok(fs.existsSync(path.join(pluginDir, 'src', 'panel.tsx')), 'src/panel.tsx exists');
});
