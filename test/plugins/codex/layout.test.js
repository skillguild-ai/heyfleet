// Tests for issue 16.1, the Codex plugin's layout: the manifest facts that
// Codex needs to load it (what the spike of task 3 saw Codex accept or refuse).
// Requirement: work/issue-16-codex/interface.md R6.
// Spec: design.md "Codex app spike (task 3, 2026-12-19)": hooks found only
//   when extensions.com.openai.hooks names ./hooks/hooks.json; a tool server
//   command must be "a bare executable name or a contained ./ path";
//   specs/harness-plugins/spec.md "A skill that teaches the habit".
// The hook command and the server command themselves are run in
// hint.test.js and server.test.js; here only what Codex reads to find them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { repoRoot } from '../../core/helpers/procs.js';
import { pluginDir } from './helpers.js';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const inside = (dir, file) => {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

test('R6 plugin.json names agent-msg and its hooks key resolves to the hooks file inside the plugin', () => {
  const manifest = readJson(path.join(pluginDir, 'plugin.json'));
  assert.equal(manifest.name, 'agent-msg');
  const hooksRef = manifest.extensions?.['com.openai']?.hooks;
  assert.equal(hooksRef, './hooks/hooks.json');
  const hooksFile = path.resolve(pluginDir, hooksRef);
  assert.ok(inside(pluginDir, hooksFile), 'inside the plugin');
  assert.ok(fs.statSync(hooksFile).isFile(), 'the hooks file exists');
});

test('R6 hooks.json has one UserPromptSubmit command hook whose plugin paths exist', () => {
  const hooks = readJson(path.join(pluginDir, 'hooks', 'hooks.json'));
  const groups = hooks.hooks?.UserPromptSubmit;
  assert.ok(Array.isArray(groups) && groups.length > 0, 'a UserPromptSubmit entry');
  const commands = groups.flatMap((g) => g.hooks ?? []).filter((h) => h.type === 'command');
  assert.equal(commands.length, 1, 'one command hook');
  const { command } = commands[0];
  assert.equal(typeof command, 'string');
  // Every ${PLUGIN_ROOT}/... path the command names is a file in the plugin.
  const paths = [...command.matchAll(/\$\{?PLUGIN_ROOT\}?\/([^"'\s]+)/g)].map((m) => m[1]);
  assert.ok(paths.length > 0, `the command names a script through PLUGIN_ROOT: ${command}`);
  for (const rel of paths) {
    const file = path.resolve(pluginDir, rel);
    assert.ok(inside(pluginDir, file), `${rel} inside the plugin`);
    assert.ok(fs.statSync(file).isFile(), `${rel} exists`);
  }
});

test('R6 mcp.json starts agent-msg over stdio with a ./ command inside the plugin that exists and can run', () => {
  const mcp = readJson(path.join(pluginDir, 'mcp.json'));
  const entry = mcp.mcpServers?.['agent-msg'];
  assert.ok(entry, 'an agent-msg server');
  assert.equal(entry.type, 'stdio');
  assert.equal(typeof entry.command, 'string');
  assert.ok(entry.command.startsWith('./'), `a contained ./ path: ${entry.command}`);
  assert.ok(!entry.command.split('/').includes('..'), 'no .. in the command');
  const command = path.resolve(pluginDir, entry.command);
  assert.ok(inside(pluginDir, command), 'inside the plugin');
  assert.ok(fs.statSync(command).isFile(), 'the command exists');
  if (process.platform !== 'win32') fs.accessSync(command, fs.constants.X_OK); // throws if not executable
  assert.ok(Array.isArray(entry.args), 'args is a list');
  for (const arg of entry.args) {
    if (arg.startsWith('./')) assert.ok(fs.statSync(path.resolve(pluginDir, arg)).isFile(), `${arg} exists`);
  }
});

test('R6 the repo marketplace names agent-msg with one plugin agent-msg whose source is the Codex plugin folder', () => {
  const market = readJson(path.join(repoRoot, '.agents', 'plugins', 'marketplace.json'));
  assert.equal(market.name, 'agent-msg');
  assert.equal(market.plugins.length, 1);
  const [plugin] = market.plugins;
  assert.equal(plugin.name, 'agent-msg');
  assert.equal(plugin.source.path, './plugins/codex');
  const folder = path.resolve(repoRoot, plugin.source.path);
  assert.equal(folder, path.resolve(pluginDir));
  assert.equal(readJson(path.join(folder, 'plugin.json')).name, plugin.name, 'the folder holds the plugin of that name');
});

test('R6 the skill file has name and description frontmatter', () => {
  const text = fs.readFileSync(path.join(pluginDir, 'skills', 'agent-msg', 'SKILL.md'), 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(match, 'frontmatter between --- lines at the top');
  const fields = Object.fromEntries(
    match[1]
      .split(/\r?\n/)
      .map((line) => /^([A-Za-z_-]+):\s*(.*)$/.exec(line))
      .filter(Boolean)
      .map((m) => [m[1], m[2].trim()]),
  );
  assert.ok(fields.name, 'a name');
  assert.ok(fields.description, 'a description');
  assert.ok(text.slice(match[0].length).trim().length > 0, 'a body after the frontmatter');
});

// ------------------------------------------------------------ review round 1 of PR 39

// Issue 43 (work/issue-43-chat-identity/interface.md "Codex plugin"): the
// PostToolUse entry (scripts/bind.js) is gone; a PreToolUse command hook,
// with a matcher that selects the agent-msg whoami, inbox and send tools,
// runs scripts/chat.js through the launcher. The command itself is run in
// chat.test.js.
test('hooks.json has one PreToolUse command hook whose matcher selects the agent-msg tools and whose script is scripts/chat.js; nothing runs scripts/bind.js', () => {
  const hooks = readJson(path.join(pluginDir, 'hooks', 'hooks.json'));
  assert.equal(hooks.hooks?.PostToolUse, undefined, 'no PostToolUse entry');
  assert.ok(!JSON.stringify(hooks).includes('bind.js'), 'nothing runs scripts/bind.js');
  const groups = (hooks.hooks?.PreToolUse ?? []).filter((g) => (g.hooks ?? []).some((h) => h.type === 'command'));
  assert.equal(groups.length, 1, 'one PreToolUse group with a command hook');
  const [group] = groups;
  assert.equal(typeof group.matcher, 'string', 'a matcher');
  const matcher = new RegExp(group.matcher);
  for (const name of ['mcp__agent-msg__whoami', 'mcp__agent-msg__inbox', 'mcp__agent-msg__send', 'mcp__agent_msg__whoami', 'mcp__agent_msg__send']) {
    assert.ok(matcher.test(name), `matches ${name}`);
  }
  for (const name of ['mcp__agent-msg__friends', 'mcp__other__send', 'shell', 'mcp__agent-msg__whoami_x']) {
    assert.ok(!matcher.test(name), `does not match ${name}`);
  }
  const commands = group.hooks.filter((h) => h.type === 'command');
  assert.equal(commands.length, 1, 'one command');
  assert.equal(commands[0].timeout, 10);
  const paths = [...commands[0].command.matchAll(/\$\{?PLUGIN_ROOT\}?\/([^"'\s]+)/g)].map((m) => m[1]);
  assert.ok(paths.includes('scripts/chat.js'), `runs scripts/chat.js: ${commands[0].command}`);
  assert.ok(paths.includes('scripts/run-node.sh'), `through the launcher: ${commands[0].command}`);
  for (const rel of paths) {
    const file = path.resolve(pluginDir, rel);
    assert.ok(inside(pluginDir, file), `${rel} inside the plugin`);
    assert.ok(fs.statSync(file).isFile(), `${rel} exists`);
  }
});

// interface-round2.md R10: the skill's front matter is strict YAML.
test('R10 the skill front matter parses as strict YAML with string name and description', () => {
  const text = fs.readFileSync(path.join(pluginDir, 'skills', 'agent-msg', 'SKILL.md'), 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(match, 'front matter between --- lines at the top');
  const fields = YAML.parse(match[1], { strict: true, uniqueKeys: true });
  assert.equal(typeof fields?.name, 'string');
  assert.ok(fields.name.length > 0, 'a name');
  assert.equal(typeof fields.description, 'string');
  assert.ok(fields.description.length > 0, 'a description');
});
