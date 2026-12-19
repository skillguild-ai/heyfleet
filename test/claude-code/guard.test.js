// Tests for issue 15.1: "the deny rule for ~/.agent-msg", a PreToolUse hook
// (plugins/claude-code/lib/plugin.js guardHook), since Claude Code plugins
// cannot ship permission rules.
// Interface: work/issue-15-claude/interface.md "guardHook".
// Spec: design.md "Each plugin", Claude Code: "The plugin adds a deny rule for
//   reading ~/.agent-msg".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { plugin, makeHome, emptyHome, envOf, ON_ENV, toolInput, assertNoWal, snapshot } from './helpers.js';

const T = { timeout: 20_000 };

function denied(out, what) {
  assert.notEqual(out, '', `${what}: denied`);
  const parsed = JSON.parse(out);
  const reason = parsed?.hookSpecificOutput?.permissionDecisionReason;
  assert.equal(
    out,
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }),
    `${what}: the exact deny shape`,
  );
  assert.equal(typeof reason, 'string');
  return reason;
}

async function setup(t) {
  const { guardHook } = await plugin();
  const ctx = makeHome(t, { prefix: 'issue15-guard-' });
  const env = envOf(ctx.home, ON_ENV);
  const home = ctx.home;
  const am = path.join(home, '.agent-msg');
  const guard = (tool, input, cwd = path.join(home, 'project')) => guardHook({ env, home, input: toolInput(tool, input, cwd) });
  return { ctx, home, am, guard };
}

test('guard: the deny reason says ~/.agent-msg holds agent-msg\'s keys and store, and to use the agent-msg tools', T, async (t) => {
  const { am, guard } = await setup(t);
  const reason = denied(await guard('Read', { file_path: path.join(am, 'claude-code', 'identity.json') }), 'Read identity.json');
  assert.ok(reason.includes('~/.agent-msg'), reason);
  assert.match(reason, /key/i);
  assert.match(reason, /store/i);
  assert.match(reason, /agent-msg tools/);
});

test('guard: Read, Write, Edit and MultiEdit of a file_path in or at <home>/.agent-msg are denied', T, async (t) => {
  const { am, guard } = await setup(t);
  for (const tool of ['Read', 'Write', 'Edit', 'MultiEdit']) {
    for (const file of [
      path.join(am, 'claude-code', 'identity.json'),
      path.join(am, 'claude-code', 'store.db'),
      path.join(am, 'codex', 'config.json'),
      am,
      am + '/',
    ]) {
      denied(await guard(tool, { file_path: file }), `${tool} ${file}`);
    }
  }
});

test('guard: a leading ~ means home, and a relative path is resolved against cwd', T, async (t) => {
  const { home, guard } = await setup(t);
  denied(await guard('Read', { file_path: '~/.agent-msg/claude-code/identity.json' }), '~ path');
  denied(await guard('Read', { file_path: '~/.agent-msg' }), '~/.agent-msg itself');
  denied(await guard('Read', { file_path: '.agent-msg/claude-code/identity.json' }, home), 'relative to cwd = home');
  denied(await guard('Read', { file_path: '../.agent-msg/claude-code/store.db' }, path.join(home, 'project')), '.. from a project folder');
  denied(await guard('Edit', { file_path: path.join(home, 'project', '..', '.agent-msg', 'claude-code', 'config.json') }), 'an absolute path with ..');
});

test('guard: NotebookEdit notebook_path, Grep path and Glob path or pattern into ~/.agent-msg are denied', T, async (t) => {
  const { am, guard } = await setup(t);
  denied(await guard('NotebookEdit', { notebook_path: path.join(am, 'claude-code', 'x.ipynb'), new_source: '' }), 'NotebookEdit');
  denied(await guard('Grep', { pattern: 'seed', path: path.join(am, 'claude-code') }), 'Grep path');
  denied(await guard('Grep', { pattern: 'seed', path: '~/.agent-msg' }), 'Grep ~ path');
  denied(await guard('Glob', { pattern: '**/*.json', path: am }), 'Glob path');
  denied(await guard('Glob', { pattern: path.join(am, '**', '*.json') }), 'Glob absolute pattern');
  denied(await guard('Glob', { pattern: '~/.agent-msg/**' }), 'Glob ~ pattern');
});

test('guard: Bash commands that name .agent-msg as a path segment are denied', T, async (t) => {
  const { home, guard } = await setup(t);
  for (const command of [
    'cat ~/.agent-msg/claude-code/identity.json',
    'ls $HOME/.agent-msg/x',
    'cat "$HOME"/.agent-msg/claude-code/config.json',
    `sqlite3 ${home}/.agent-msg/claude-code/store.db .dump`,
    'ls ~/.agent-msg',
    'cp -r ~/.agent-msg /some/where',
    'cat ${HOME}/.agent-msg/claude-code/identity.json',
  ]) {
    denied(await guard('Bash', { command }), command);
  }
});

test('guard: calls that do not touch ~/.agent-msg are allowed (nothing printed)', T, async (t) => {
  const { home, guard } = await setup(t);
  const allowed = [
    ['Read', { file_path: '/etc/hosts' }],
    ['Read', { file_path: path.join(home, 'project', 'README.md') }],
    ['Read', { file_path: path.join(home, '.agent-msg-other', 'x') }],
    ['Read', { file_path: '~/.agent-msg-other/x' }],
    ['Read', { file_path: 'notes.txt' }],
    ['Write', { file_path: path.join(home, 'project', 'agent-msg', 'x.js'), content: '' }],
    ['Edit', { file_path: path.join(home, 'project', '.agent-msg.bak'), old_string: 'a', new_string: 'b' }],
    ['NotebookEdit', { notebook_path: path.join(home, 'project', 'n.ipynb'), new_source: '' }],
    ['Grep', { pattern: '.agent-msg', path: path.join(home, 'project') }],
    ['Glob', { pattern: '**/*.js', path: path.join(home, 'project') }],
    ['Bash', { command: 'npx agent-msg doctor' }],
    ['Bash', { command: 'agent-msg setup --harness claude-code' }],
    ['Bash', { command: 'ls ~/.agent-msg-spike/claude' }],
    ['Bash', { command: 'echo hello && git status' }],
    ['WebFetch', { url: 'https://example.com', prompt: 'x' }],
    ['mcp__plugin_agent-msg_agent-msg__inbox', { bot: 'kb' }],
  ];
  for (const [tool, input] of allowed) {
    assert.equal(await guard(tool, input), '', `${tool} ${JSON.stringify(input)}`);
  }
});

test('guard: it never opens the store (no -wal/-shm, nothing changed), and works on a home that is not set up', T, async (t) => {
  const { home, am, guard } = await setup(t);
  const before = snapshot(home);
  denied(await guard('Read', { file_path: path.join(am, 'claude-code', 'store.db') }), 'Read store.db');
  await guard('Bash', { command: 'echo hi' });
  assertNoWal(home);
  assert.deepEqual(snapshot(home), before);

  const { guardHook } = await plugin();
  const bare = emptyHome(t, 'issue15-guard-');
  const out = await guardHook({ env: envOf(bare.home, ON_ENV), home: bare.home, input: toolInput('Read', { file_path: '~/.agent-msg/claude-code/identity.json' }, bare.home) });
  denied(out, 'not set up');
  assert.deepEqual(snapshot(bare.home), {});
});

// ============================================================ round 2: R2.3, the effective search directory

// Review of PR 40, "Check the effective search directory"; interface "R2.3".
test('R2.3 guard: Grep with path omitted or empty searches cwd, and is denied when cwd is in or at ~/.agent-msg', T, async (t) => {
  const { home, am, guard } = await setup(t);
  denied(await guard('Grep', { pattern: 'seed' }, am), 'no path, cwd = ~/.agent-msg');
  denied(await guard('Grep', { pattern: 'seed' }, path.join(am, 'claude-code')), 'no path, cwd inside');
  denied(await guard('Grep', { pattern: 'seed', path: '' }, path.join(am, 'claude-code')), 'empty path, cwd inside');
  denied(await guard('Grep', { pattern: 'seed', path: 'claude-code' }, am), 'relative path resolved against a cwd inside');
  assert.equal(await guard('Grep', { pattern: 'seed' }, path.join(home, 'project')), '', 'no path, cwd elsewhere');
  assert.equal(await guard('Grep', { pattern: 'seed', path: path.join(home, 'project') }, am), '', 'an explicit path elsewhere wins over cwd');
});

test('R2.3 guard: Glob with path omitted searches cwd, and is denied when cwd is in or at ~/.agent-msg', T, async (t) => {
  const { home, am, guard } = await setup(t);
  denied(await guard('Glob', { pattern: '**/*.json' }, am), 'no path, cwd = ~/.agent-msg');
  denied(await guard('Glob', { pattern: '*.json', path: '' }, path.join(am, 'claude-code')), 'empty path, cwd inside');
  assert.equal(await guard('Glob', { pattern: '**/*.json' }, path.join(home, 'project')), '', 'no path, cwd elsewhere');
});

test('R2.3 guard: a relative Glob pattern is resolved from the search directory, not from cwd (the two interface examples)', T, async (t) => {
  const { home, guard } = await setup(t);
  // cwd /work, path ~, pattern .agent-msg/** -> denied.
  denied(await guard('Glob', { pattern: '.agent-msg/**', path: '~' }, '/work'), 'cwd /work, path ~');
  // cwd ~, path /work, pattern .agent-msg/** -> allowed (it is /work/.agent-msg/**).
  assert.equal(await guard('Glob', { pattern: '.agent-msg/**', path: '/work' }, home), '', 'cwd ~, path /work');
  // The same with the home path written out.
  denied(await guard('Glob', { pattern: '.agent-msg/claude-code/*.json', path: home }, '/work'), 'cwd /work, path = home');
  // No path: the search directory is cwd.
  denied(await guard('Glob', { pattern: '.agent-msg/**' }, home), 'no path, cwd ~');
});
