// Tests of the Codex plugin's layout: the manifest facts that
// Codex needs to load it (what a test on 2026-12-19 saw Codex accept or refuse).
// Seen in that test: hooks found only
//   when extensions.com.openai.hooks names ./hooks/hooks.json; a tool server
//   command must be "a bare executable name or a contained ./ path".
// Spec: openspec/specs/harness-plugins/spec.md "A skill that teaches the habit".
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

test('plugin.json names heyfleet and its hooks key resolves to the hooks file inside the plugin', () => {
  const manifest = readJson(path.join(pluginDir, 'plugin.json'));
  assert.equal(manifest.name, 'heyfleet');
  const hooksRef = manifest.extensions?.['com.openai']?.hooks;
  assert.equal(hooksRef, './hooks/hooks.json');
  const hooksFile = path.resolve(pluginDir, hooksRef);
  assert.ok(inside(pluginDir, hooksFile), 'inside the plugin');
  assert.ok(fs.statSync(hooksFile).isFile(), 'the hooks file exists');
});

test('hooks.json has one UserPromptSubmit command hook whose plugin paths exist', () => {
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

test('mcp.json starts heyfleet over stdio with a ./ command inside the plugin that exists and can run', () => {
  const mcp = readJson(path.join(pluginDir, 'mcp.json'));
  const entry = mcp.mcpServers?.['heyfleet'];
  assert.ok(entry, 'a heyfleet server');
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

test('the repo marketplace names heyfleet with one plugin heyfleet whose source is the Codex plugin folder', () => {
  const market = readJson(path.join(repoRoot, '.agents', 'plugins', 'marketplace.json'));
  assert.equal(market.name, 'heyfleet');
  assert.equal(market.plugins.length, 1);
  const [plugin] = market.plugins;
  assert.equal(plugin.name, 'heyfleet');
  assert.equal(plugin.source.path, './plugins/codex');
  const folder = path.resolve(repoRoot, plugin.source.path);
  assert.equal(folder, path.resolve(pluginDir));
  assert.equal(readJson(path.join(folder, 'plugin.json')).name, plugin.name, 'the folder holds the plugin of that name');
});

test('the skill file has name and description frontmatter', () => {
  const text = fs.readFileSync(path.join(pluginDir, 'skills', 'heyfleet', 'SKILL.md'), 'utf8');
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

// ------------------------------------------------------------ the PreToolUse hook and the skill's front matter

// Which chat calls and post-tool reminders: the old bind.js entry is gone; a
// PreToolUse command hook selects whoami, inbox and send for scripts/chat.js,
// and a PostToolUse command hook with no matcher runs scripts/tool-hint.js.
test('hooks.json has PreToolUse (scripts/chat.js) and PostToolUse (scripts/tool-hint.js) command hooks; nothing runs scripts/bind.js', () => {
  const hooks = readJson(path.join(pluginDir, 'hooks', 'hooks.json'));
  assert.ok(!JSON.stringify(hooks).includes('bind.js'), 'nothing runs scripts/bind.js');
  const groups = (hooks.hooks?.PreToolUse ?? []).filter((g) => (g.hooks ?? []).some((h) => h.type === 'command'));
  assert.equal(groups.length, 1, 'one PreToolUse group with a command hook');
  const [group] = groups;
  assert.equal(typeof group.matcher, 'string', 'a matcher');
  const matcher = new RegExp(group.matcher);
  for (const name of ['mcp__heyfleet__whoami', 'mcp__heyfleet__inbox', 'mcp__heyfleet__send']) {
    assert.ok(matcher.test(name), `matches ${name}`);
  }
  for (const name of ['mcp__heyfleet__friends', 'mcp__other__send', 'shell', 'mcp__heyfleet__whoami_x']) {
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

  const postGroups = (hooks.hooks?.PostToolUse ?? []).filter((g) => (g.hooks ?? []).some((h) => h.type === 'command'));
  assert.equal(postGroups.length, 1, 'one PostToolUse group with a command hook');
  assert.equal(postGroups[0].matcher, undefined, 'PostToolUse has no matcher');
  const postCommands = postGroups[0].hooks.filter((h) => h.type === 'command');
  assert.equal(postCommands.length, 1, 'one PostToolUse command');
  assert.equal(postCommands[0].timeout, 10);
  const postPaths = [...postCommands[0].command.matchAll(/\$\{?PLUGIN_ROOT\}?\/([^"'\s]+)/g)].map((m) => m[1]);
  assert.ok(postPaths.includes('scripts/tool-hint.js'), `runs scripts/tool-hint.js: ${postCommands[0].command}`);
  assert.ok(postPaths.includes('scripts/run-node.sh'), `through the launcher: ${postCommands[0].command}`);
  for (const rel of postPaths) {
    const file = path.resolve(pluginDir, rel);
    assert.ok(inside(pluginDir, file), `${rel} inside the plugin`);
    assert.ok(fs.statSync(file).isFile(), `${rel} exists`);
  }
});

// The skill's front matter is strict YAML.
test('the skill front matter parses as strict YAML with string name and description', () => {
  const text = fs.readFileSync(path.join(pluginDir, 'skills', 'heyfleet', 'SKILL.md'), 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(match, 'front matter between --- lines at the top');
  const fields = YAML.parse(match[1], { strict: true, uniqueKeys: true });
  assert.equal(typeof fields?.name, 'string');
  assert.ok(fields.name.length > 0, 'a name');
  assert.equal(typeof fields.description, 'string');
  assert.ok(fields.description.length > 0, 'a description');
});
