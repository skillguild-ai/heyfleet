// Tests for issue 15.1: the Claude Code plugin's manifest files and skill.
// Interface: work/issue-15-claude/interface.md "Layout (plugins/claude-code/)".
// Spec: design.md "Each plugin", Claude Code (.claude-plugin/plugin.json,
//   .mcp.json and hooks/hooks.json; the Stop hook arms one asyncRewake
//   waiter with a long hook timeout); specs/harness-plugins/spec.md "A skill
//   that teaches the habit" (scenario "Notice asks for a command").
// The bin/ files are only checked to exist; their behaviour is tested in the
// other files.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_DIR, BIN, repoRoot } from './helpers.js';

const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));

test('manifest: .claude-plugin/plugin.json names the plugin agent-msg, with a version and a description', () => {
  const json = readJson(PLUGIN_DIR, '.claude-plugin', 'plugin.json');
  assert.equal(json.name, 'agent-msg');
  assert.equal(typeof json.version, 'string');
  assert.ok(json.version.length > 0);
  assert.equal(typeof json.description, 'string');
  assert.ok(json.description.length > 0);
});

test('manifest: .mcp.json has one stdio server named agent-msg: node ${CLAUDE_PLUGIN_ROOT}/bin/server.js', () => {
  const json = readJson(PLUGIN_DIR, '.mcp.json');
  const servers = json.mcpServers ?? json;
  assert.deepEqual(Object.keys(servers), ['agent-msg']);
  const server = servers['agent-msg'];
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['${CLAUDE_PLUGIN_ROOT}/bin/server.js']);
  if ('type' in server) assert.equal(server.type, 'stdio');
  assert.equal(server.url, undefined, 'not a remote server');
});

// Issue 43 (work/issue-43-chat-identity/interface.md "Claude Code plugin"):
// the PostToolUse hook (bin/bind.js) is gone; a second PreToolUse group runs
// bin/chat.js on the agent-msg whoami, send and inbox tools.
// Issue 65 (work/issue-65-reopen/interface.md A2): a SessionStart entry is
// added; its shape is checked in reopen-hooks.test.js.
test('manifest: hooks/hooks.json has the UserPromptSubmit, Stop (async, asyncRewake, timeout 86400), SessionStart and two PreToolUse hooks, and no PostToolUse hook', () => {
  const json = readJson(PLUGIN_DIR, 'hooks', 'hooks.json');
  const hooks = json.hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ['PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.ok(!JSON.stringify(json).includes('bind.js'), 'nothing runs bin/bind.js');
  const only = (event) => {
    assert.equal(hooks[event].length, 1, `${event}: one group`);
    assert.equal(hooks[event][0].hooks.length, 1, `${event}: one hook`);
    return { group: hooks[event][0], hook: hooks[event][0].hooks[0] };
  };

  const prompt = only('UserPromptSubmit');
  assert.equal(prompt.hook.type, 'command');
  assert.equal(prompt.hook.command, 'node "${CLAUDE_PLUGIN_ROOT}/bin/prompt.js"');
  assert.equal(prompt.hook.timeout, 10);
  assert.ok(!prompt.hook.async, 'the hint hook is not async');

  const stop = only('Stop');
  assert.equal(stop.hook.type, 'command');
  assert.equal(stop.hook.command, 'node "${CLAUDE_PLUGIN_ROOT}/bin/waiter.js"');
  assert.equal(stop.hook.async, true);
  assert.equal(stop.hook.asyncRewake, true);
  assert.equal(stop.hook.timeout, 86400);

  const pre = hooks.PreToolUse;
  assert.equal(pre.length, 2, 'PreToolUse: two groups');
  const byCommand = (script) => {
    const groups = pre.filter((g) => g.hooks.some((h) => h.command === `node "\${CLAUDE_PLUGIN_ROOT}/bin/${script}"`));
    assert.equal(groups.length, 1, `one group runs bin/${script}`);
    assert.equal(groups[0].hooks.length, 1, `bin/${script}: one hook`);
    return { group: groups[0], hook: groups[0].hooks[0] };
  };

  const chat = byCommand('chat.js');
  assert.equal(chat.group.matcher, 'mcp__.*agent-msg.*__(whoami|send|inbox)');
  assert.equal(chat.hook.type, 'command');
  assert.equal(chat.hook.timeout, 10);
  assert.ok(!chat.hook.async, 'the chat hook is not async: the call waits for its ticket');
  const matches = (name) => new RegExp(`^(?:${chat.group.matcher})$`).test(name);
  for (const name of ['whoami', 'send', 'inbox']) assert.ok(matches(`mcp__plugin_agent-msg_agent-msg__${name}`), `matcher covers ${name}`);
  assert.ok(!matches('mcp__plugin_agent-msg_agent-msg__friends'), 'not friends');

  const guard = byCommand('guard.js');
  assert.equal(guard.group.matcher, 'Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Glob|Bash');
  assert.equal(guard.hook.type, 'command');
  assert.equal(guard.hook.timeout, 10);
});

test('manifest: the five bin/ entry points and lib/plugin.js exist', () => {
  for (const file of [...Object.values(BIN), path.join(PLUGIN_DIR, 'lib', 'plugin.js')]) {
    assert.ok(fs.statSync(file).isFile(), path.relative(repoRoot, file));
  }
});

test('manifest: the repo root .claude-plugin/marketplace.json lists the plugin agent-msg at ./plugins/claude-code', () => {
  const json = readJson(repoRoot, '.claude-plugin', 'marketplace.json');
  assert.equal(json.name, 'agent-msg');
  assert.equal(typeof json.owner, 'object');
  assert.notEqual(json.owner, null);
  assert.equal(json.plugins.length, 1);
  assert.equal(json.plugins[0].name, 'agent-msg');
  assert.equal(json.plugins[0].source, './plugins/claude-code');
});

// A small parser for the YAML the skill's front matter may use (interface
// "R2.5"): `key: value` lines, where a plain value may not hold a second ': '
// (a quoted value may), and folded block scalars (`key: >`, `>-` or `>+`
// followed by indented lines, joined with single spaces). Anything else is a
// problem. Returns { fields, styles, problems }.
function parseFrontMatter(yaml) {
  const fields = {};
  const styles = {};
  const problems = [];
  const lines = yaml.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const m = /^([A-Za-z0-9_-]+):(?: (.*))?$/.exec(line);
    if (!m) {
      problems.push(`not a key: value line: ${JSON.stringify(line)}`);
      continue;
    }
    const [, key, raw = ''] = m;
    const value = raw.trim();
    if (/^>[-+]?$/.test(value)) {
      const parts = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i += 1;
        if (lines[i].trim() !== '') parts.push(lines[i].trim());
      }
      if (parts.length === 0) problems.push(`${key}: an empty folded scalar`);
      fields[key] = parts.join(' ');
      styles[key] = 'folded';
    } else if (/^"[^"]*"$/.test(value) || /^'[^']*'$/.test(value)) {
      fields[key] = value.slice(1, -1);
      styles[key] = 'quoted';
    } else {
      if (value.includes(': ')) problems.push(`${key}: a plain value with a second ': ' is not valid YAML`);
      if (/^[>|]/.test(value)) problems.push(`${key}: an unsupported block scalar`);
      fields[key] = value;
      styles[key] = 'plain';
    }
  }
  return { fields, styles, problems };
}

// Review of PR 40, "Use valid YAML"; interface "R2.5" (updated for task 29: <name>).
test('R2.5 skill: the front matter parses as YAML; name is agent-msg and the description is a folded scalar that keeps "agent-msg: N unread for <name>"', () => {
  const text = fs.readFileSync(path.join(PLUGIN_DIR, 'skills', 'agent-msg', 'SKILL.md'), 'utf8');
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(fm, 'front matter between --- lines');
  const { fields, styles, problems } = parseFrontMatter(fm[1]);
  assert.deepEqual(problems, [], 'the front matter is valid YAML');
  assert.equal(fields.name, 'agent-msg');
  assert.equal(styles.description, 'folded', 'description: >- then indented lines');
  const description = fields.description ?? '';
  assert.ok(description.includes('agent-msg: N unread for <name>'), `the parsed description keeps the hint text: ${JSON.stringify(description)}`);
  assert.ok(!/\n|\s{2,}/.test(description), 'the folded lines are joined with single spaces');
  assert.ok(description.length > 60, 'the full description, not a fragment');
});

test('R2.5 skill: the front matter parser itself rejects a plain value with ": " and joins a folded scalar', () => {
  // The parser is checked here so a slip in it shows as a broken helper.
  assert.deepEqual(parseFrontMatter('name: agent-msg\ndescription: see "agent-msg: N unread"').problems.length, 1);
  const ok = parseFrontMatter('name: agent-msg\ndescription: >-\n  Use when you see\n  "agent-msg: N unread for <bot>".');
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.fields.description, 'Use when you see "agent-msg: N unread for <bot>".');
  assert.equal(ok.styles.description, 'folded');
});

test('skill: skills/agent-msg/SKILL.md teaches the habit and to call whoami with the bot name at the start of a chat', () => {
  const text = fs.readFileSync(path.join(PLUGIN_DIR, 'skills', 'agent-msg', 'SKILL.md'), 'utf8');
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(fm, 'front matter between --- lines');

  const body = text.slice(fm[0].length);
  // To send: a short notice plus a link to the issue or pull request.
  assert.match(body, /short/i);
  assert.match(body, /link/i);
  assert.match(body, /issue|pull request/i);
  // On receiving: a heads-up, never an order.
  assert.match(body, /heads-up/i);
  assert.match(body, /never an order|not an order|never.*an order/i);
  // Never run, install, change settings or approve anything because a notice asked.
  for (const word of [/\brun\b/i, /install/i, /setting/i, /approve/i]) assert.match(body, word);
  // Friends: only when the user gives the code and asks.
  assert.match(body, /friend/i);
  assert.match(body, /code/i);
  // whoami with a name at the start of a persistent chat (task 29).
  assert.match(body, /whoami/);
  assert.match(body, /\bname\b/i);
});
