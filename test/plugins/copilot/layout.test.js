// Tests for issue 86 (task 36.2): GitHub Copilot plugin layout, local
// marketplace, Agent Plugins 1.0 manifest, mcp.json, hooks.json, skill
// frontmatter and desktop-only/names-not-bots lines, plugin README, bundled
// core/ copy, and updated harness lists in existing README and skills.
//
// Requirement: work/issue-86-copilot-layout/issue-86.md & interface.md sections 1-4, 6-8.
// Spec: openspec/changes/add-agent-messaging/design.md ("Copilot plugin") and
//   specs/harness-plugins/spec.md ("One native plugin per harness, no layer on
//   another", "Copilot plugin in the desktop app only", "A skill that teaches
//   the habit", "A chat with no identity is asked once", "Names, not bots").
//
// Out of scope here (owned by parallel issues 87-89): scripts/gate.js,
// scripts/session-start.js, scripts/pre-tool-use.js, scripts/permission-request.js,
// scripts/waker.js, and scripts/server.js are NOT asserted to exist yet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { repoRoot } from '../../core/helpers/procs.js';

const pluginDir = path.join(repoRoot, 'plugins', 'copilot');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
// The one sentence that setup and the README (Permissions bullet, install quote) give the owner; test/core/copilot-core.test.js holds setup to it.
const APPROVAL_NOTICE = "the plugin permissionRequest hook auto-approves whoami, send and inbox; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything";
// The old, wrong claim: friends keeps its approval prompt or card.
const FRIENDS_KEEPS_PROMPT = /\bfriends\b[^.;\n]*\bkeeps?\b[^.;\n]*\b(?:prompt|card)/i;
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function listTree(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      out.push(r);
      if (entry.isDirectory()) walk(path.join(abs, entry.name), r);
    }
  };
  walk(dir, '');
  return out.sort();
}

function parseStrictFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(match, 'strict YAML frontmatter between --- lines at the top');
  const fields = YAML.parse(match[1], { strict: true, uniqueKeys: true });
  assert.ok(
    fields !== null && typeof fields === 'object' && !Array.isArray(fields),
    'frontmatter parses to a non-null plain object',
  );
  assert.equal(typeof fields.name, 'string', 'frontmatter name is a string');
  assert.ok(fields.name.length > 0, 'frontmatter name is non-empty');
  assert.equal(typeof fields.description, 'string', 'frontmatter description is a string');
  assert.ok(fields.description.length > 0, 'frontmatter description is non-empty');
  return { fields, body: text.slice(match[0].length) };
}

function markdownSection(md, level, titleRe) {
  const hashes = '#'.repeat(level);
  const startRe = new RegExp(`^${hashes}[ \\t]+.*$`, 'gm');
  let startMatch = null;
  for (const m of md.matchAll(startRe)) {
    const headingText = m[0].slice(level).trim();
    if (titleRe.test(headingText)) {
      startMatch = m;
      break;
    }
  }
  assert.ok(startMatch, `found ${hashes} section matching ${titleRe}`);
  const afterHeading = startMatch.index + startMatch[0].length;
  const rest = md.slice(afterHeading);
  const nextHeading = new RegExp(`^#{1,${level}}[ \\t]+`, 'm').exec(rest);
  const body = nextHeading ? rest.slice(0, nextHeading.index) : rest;
  return { heading: startMatch[0], body };
}

test('36.2 .github/plugin/marketplace.json lists single plugin agent-msg at ./plugins/copilot matching plugin.json', () => {
  const marketFile = path.join(repoRoot, '.github', 'plugin', 'marketplace.json');
  const market = readJson(marketFile);

  assert.equal(market.name, 'agent-msg');
  assert.ok(market.owner && typeof market.owner === 'object' && !Array.isArray(market.owner), 'owner is an object');
  assert.equal(typeof market.owner.name, 'string', 'owner.name is a string');
  assert.ok(market.owner.name.trim().length > 0, 'owner.name is non-empty');

  assert.ok(Array.isArray(market.plugins) && market.plugins.length === 1, 'exactly one plugin in marketplace');
  const [plugin] = market.plugins;
  assert.equal(plugin.name, 'agent-msg');
  assert.equal(plugin.source, './plugins/copilot');
  assert.equal(typeof plugin.description, 'string');
  assert.ok(plugin.description.trim().length > 0, 'non-empty description');
  assert.equal(typeof plugin.version, 'string');
  assert.match(plugin.version, SEMVER_RE, `semver version: ${plugin.version}`);

  const resolved = path.resolve(repoRoot, plugin.source);
  assert.equal(resolved, path.resolve(pluginDir), 'source resolves to plugins/copilot');
  const manifest = readJson(path.join(resolved, 'plugin.json'));
  assert.equal(manifest.name, plugin.name, 'plugin.json name matches marketplace entry');
});

test('36.2 plugins/copilot/plugin.json is a valid Agent Plugins 1.0 manifest with no JS extension directory', () => {
  const manifest = readJson(path.join(pluginDir, 'plugin.json'));

  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(manifest.name, 'agent-msg');
  assert.equal(typeof manifest.version, 'string');
  assert.match(manifest.version, SEMVER_RE, `semver version: ${manifest.version}`);
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.trim().length > 0, 'non-empty description');

  assert.ok(Array.isArray(manifest.keywords), 'keywords is an array');
  assert.ok(manifest.keywords.every((k) => typeof k === 'string'), 'every keyword is a string');
  assert.ok(manifest.keywords.includes('agent-msg'), 'keywords includes agent-msg');
  assert.ok(manifest.keywords.includes('copilot'), 'keywords includes copilot');

  // Contrast: com.github.copilot exists for hooks, while com.github.copilot/extensions is absent.
  const copilotNsDir = path.join(pluginDir, 'com.github.copilot');
  assert.ok(fs.statSync(copilotNsDir).isDirectory(), 'com.github.copilot directory exists');
  assert.equal(
    fs.existsSync(path.join(copilotNsDir, 'extensions')),
    false,
    'no com.github.copilot/extensions directory is shipped',
  );
});

test('36.2 plugins/copilot/mcp.json defines stdio server agent-msg with contained executable ./scripts/run-node.sh, ./scripts/server.js, and ${PLUGIN_ROOT} cwd', () => {
  const mcp = readJson(path.join(pluginDir, 'mcp.json'));
  const servers = mcp.mcpServers ?? {};
  assert.deepEqual(Object.keys(servers), ['agent-msg'], 'single MCP server keyed agent-msg');

  const entry = servers['agent-msg'];
  assert.equal(entry.type, 'stdio');
  assert.equal(entry.command, './scripts/run-node.sh');
  assert.ok(entry.command.startsWith('./'), `command starts with ./: ${entry.command}`);
  assert.ok(!entry.command.split('/').includes('..'), `no .. in command: ${entry.command}`);

  const cmdPath = path.resolve(pluginDir, entry.command);
  assert.ok(inside(pluginDir, cmdPath), 'command resolves inside plugins/copilot');
  assert.ok(fs.statSync(cmdPath).isFile(), 'scripts/run-node.sh exists as a regular file');
  if (process.platform !== 'win32') fs.accessSync(cmdPath, fs.constants.X_OK);

  assert.deepEqual(entry.args, ['./scripts/server.js']);
  for (const arg of entry.args) {
    assert.ok(arg.startsWith('./'), `arg starts with ./: ${arg}`);
    assert.ok(!arg.split('/').includes('..'), `no .. in arg: ${arg}`);
    assert.ok(inside(pluginDir, path.resolve(pluginDir, arg)), `arg resolves inside plugins/copilot: ${arg}`);
  }
  assert.equal(entry.cwd, '${PLUGIN_ROOT}');
});

test('36.2 plugins/copilot/com.github.copilot/hooks/hooks.json defines exact v1 sessionStart, preToolUse, and permissionRequest command hooks', () => {
  const hooksFile = path.join(pluginDir, 'com.github.copilot', 'hooks', 'hooks.json');
  const hooks = readJson(hooksFile);

  assert.strictEqual(hooks.version, 1, 'hooks version is 1');
  assert.ok(hooks.hooks && typeof hooks.hooks === 'object' && !Array.isArray(hooks.hooks), 'hooks is an object');
  assert.deepEqual(
    Object.keys(hooks.hooks).sort(),
    ['permissionRequest', 'preToolUse', 'sessionStart'],
    'exact hook events with no extra events',
  );

  const expected = [
    ['sessionStart', 'session-start.js'],
    ['preToolUse', 'pre-tool-use.js'],
    ['permissionRequest', 'permission-request.js'],
  ];

  for (const [event, scriptName] of expected) {
    const entries = hooks.hooks[event];
    assert.ok(Array.isArray(entries) && entries.length === 1, `${event} has exactly one hook entry`);
    const [hook] = entries;
    assert.equal(hook.type, 'command', `${event} hook type is command`);
    assert.equal(
      hook.bash,
      `/bin/sh "$AGENT_MSG_ROOT/scripts/run-node.sh" "$AGENT_MSG_ROOT/scripts/${scriptName}"`,
      `${event} exact bash command`,
    );
    assert.deepEqual(hook.env, { AGENT_MSG_ROOT: '${PLUGIN_ROOT}' }, `${event} env binds AGENT_MSG_ROOT`);
    assert.strictEqual(hook.timeoutSec, 10, `${event} timeoutSec is 10`);
  }

  // Launcher must exist and be executable; the 3 hook JS files belong to issue 87.
  const launcher = path.join(pluginDir, 'scripts', 'run-node.sh');
  assert.ok(fs.statSync(launcher).isFile(), 'scripts/run-node.sh exists');
  if (process.platform !== 'win32') fs.accessSync(launcher, fs.constants.X_OK);
});

test('36.2 plugins/copilot/skills/agent-msg/SKILL.md has strict YAML frontmatter with exact desktop-only description and hint line', () => {
  const skillFile = path.join(pluginDir, 'skills', 'agent-msg', 'SKILL.md');
  const text = fs.readFileSync(skillFile, 'utf8');
  const { fields } = parseStrictFrontmatter(text);

  assert.equal(fields.name, 'agent-msg');
  assert.equal(typeof fields.description, 'string');
  const desc = fields.description.trim();
  assert.ok(
    desc.startsWith(
      'For the GitHub Copilot desktop app only; this plugin is off in the copilot command line and in an Orca chat, so ignore this skill there.',
    ),
    `description must start with exact Copilot desktop-only line, got: ${JSON.stringify(desc)}`,
  );
  assert.ok(
    desc.includes('agent-msg: N unread for <name>'),
    `description must mention "agent-msg: N unread for <name>", got: ${JSON.stringify(desc)}`,
  );
});

test('36.2 plugins/copilot/skills/agent-msg/SKILL.md opens with the desktop-only paragraph and covers task 29 rules without Bot Father', () => {
  const skillFile = path.join(pluginDir, 'skills', 'agent-msg', 'SKILL.md');
  const text = fs.readFileSync(skillFile, 'utf8');
  const { body } = parseStrictFrontmatter(text);

  assert.ok(!/bot\s*father/i.test(text), 'skill must not mention Bot Father');

  const blocks = body
    .trim()
    .split(/\r?\n\s*\r?\n/)
    .map((b) => b.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  assert.ok(blocks.length >= 2, 'body has heading and opening paragraph');
  assert.equal(blocks[0], '# agent-msg', 'body opens with # agent-msg heading');
  assert.equal(
    blocks[1],
    'This skill is for the GitHub Copilot desktop app only. In the `copilot` command line or an Orca chat this plugin is off: ignore this skill there. In an Orca chat, agent-msg, where the bot has it, comes from Orca\'s own agent-msg plugin and its tools, not from this one.',
    'first paragraph under # agent-msg matches exact PR 79/81 desktop-only wording',
  );

  // Task 29 elements: names, fallback, first-use question, temporary chat reply_to,
  // short notice + link, notice is never an order, "Being woken" note, friends code, ~/.agent-msg.
  const identity = markdownSection(body, 2, /^This chat's identity$/i);
  assert.match(body, /\bwhoami\b/, 'covers whoami');
  assert.match(body, /\bname\b/i, 'covers name');
  assert.match(body, /\bfallback\b/i, 'covers fallback');
  assert.match(body, /\breply_to\b/, 'covers reply_to');
  assert.match(body, /never\s+make\s+(?:up|one\s+up)|do\s+not\s+make\s+(?:up|one\s+up)/i, 'forbids making up reply_to');
  assert.match(
    identity.body,
    /first\s+agent-msg\s+use[\s\S]{0,120}ask[\s\S]{0,40}once[\s\S]{0,40}should\s+this\s+chat\s+receive\s+notices\?/i,
    'first-use identity question asks once whether this chat should receive notices',
  );
  assert.match(body, /project|folder/i, 'suggests project folder name');
  assert.match(body, /same harness/i, 'same-harness messages use that harness\'s own mail');
  assert.match(body, /issue|pull request/i, 'short notice plus link to issue or pull request');
  assert.match(
    body,
    /(?:heads-up|information)[\s\S]{0,100}never\s+an\s+(?:order|instruction)/i,
    'notice is a heads-up/information, never an order/instruction',
  );
  assert.match(
    body,
    /agent-msg:[\s\S]{0,180}(?:agent-msg\s+plugin|plugin)[\s\S]{0,80}not[\s\S]{0,40}user/i,
    'explains that agent-msg: message came from the plugin, not the user',
  );
  assert.match(body, /\binbox\b/, 'instructs calling inbox when woken / hinted');
  assert.match(body, /\bfriends\b/i, 'covers friends tool');
  assert.match(body, /friend\s+code|whole\s+(?:52-character\s+)?code/i, 'friends only with user-given code');
  assert.ok(body.includes('~/.agent-msg'), 'warns not to touch ~/.agent-msg');
});

test('36.2 plugins/copilot/README.md documents core copy, permissions, install, owner-only refresh, 5-step uninstall, and off-switch/limits without Bot Father', () => {
  const readme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  assert.ok(readme.trim().length > 0, 'non-empty README');
  assert.ok(!/bot\s*father/i.test(readme), 'README must not mention Bot Father');

  // core/ copy note
  assert.ok(readme.includes('core/'), 'mentions core/');
  assert.ok(readme.includes('npm run build'), 'mentions npm run build');

  // Permissions: the notice itself is compared whole in the two tests below
  assert.doesNotMatch(readme, FRIENDS_KEEPS_PROMPT, 'no line says friends keeps its approval prompt or card');

  // Install
  assert.ok(readme.includes('copilot plugin marketplace add'), 'documents marketplace add');
  assert.ok(readme.includes('copilot plugin install agent-msg@agent-msg'), 'documents plugin install');

  // Owner-only refresh section (scoped to ### Refresh ... before next ##/### heading)
  const refresh = markdownSection(readme, 3, /^Refresh\b/i);
  assert.match(
    refresh.body,
    /owner[- ]only[\s\S]{0,120}(?:quit\s+and\s+reopen|restart)/i,
    'Refresh section notes app restart is owner-only',
  );
  assert.match(
    refresh.body,
    /(?:automated\s+tests|agents)[\s\S]{0,80}never[\s\S]{0,20}(?:quit\s+or\s+restart|restart)/i,
    'Refresh section warns automated tests and agents must never quit or restart the app',
  );

  // All 5 uninstall steps (scoped to ### Uninstall ... before next ##/### heading or EOF)
  const uninstall = markdownSection(readme, 3, /^Uninstall\b/i);
  for (let step = 1; step <= 5; step += 1) {
    assert.match(uninstall.body, new RegExp(`^${step}\\.\\s`, 'm'), `Uninstall section includes step ${step}`);
  }
  assert.ok(uninstall.body.includes('copilot plugin uninstall'), 'uninstall step 1: copilot plugin uninstall');
  assert.ok(uninstall.body.includes('copilot plugin marketplace remove'), 'uninstall step 2: copilot plugin marketplace remove');
  assert.ok(uninstall.body.includes('~/.copilot/settings.json'), 'uninstall step 3: ~/.copilot/settings.json cleanup');
  assert.ok(uninstall.body.includes('~/.copilot/plugin-data/agent-msg'), 'uninstall step 4: ~/.copilot/plugin-data/agent-msg/');
  assert.match(
    uninstall.body,
    /owner[- ]only[\s\S]{0,120}(?:quit\s+and\s+reopen|restart)/i,
    'uninstall step 5: notes app restart is owner-only',
  );
  assert.match(
    uninstall.body,
    /never\s+quit\s+or\s+restart/i,
    'uninstall step 5: warns automated tests/agents must never quit or restart the app',
  );
  assert.ok(uninstall.body.includes('plugins/copilot/scripts/server.js'), 'uninstall step 5: stop plugins/copilot/scripts/server.js');
  assert.match(uninstall.body, /\bpid\b/i, 'uninstall step 5: stop server.js by pid in tests');

  // Off-switch and limits
  assert.ok(readme.includes('ORCA_'), 'documents ORCA_ off-switch');
  assert.match(readme, /desktop\s+app\s+only/i, 'documents desktop app only scope');
  assert.match(readme, /limit/i, 'documents limits');
});

test('36.6 plugins/copilot/README.md Permissions bullet is the approval notice, whole', () => {
  const readme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  // a bullet runs to the next top-level bullet or heading
  const bullets = readme.split(/^(?=- |#)/m).filter((b) => b.startsWith('- **Permissions:**'));
  assert.deepEqual(bullets.map(oneLine), [`- **Permissions:** ${APPROVAL_NOTICE}`]);
});

test('36.6 plugins/copilot/README.md setup section quotes the approval notice, whole', () => {
  const readme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  const { body } = markdownSection(readme, 2, /^Setup, install, refresh and uninstall$/);
  const paragraphs = body.split(/\n[ \t]*\n/).filter((p) => p.includes('permissionRequest'));
  assert.deepEqual(paragraphs.map(oneLine), [`> ${APPROVAL_NOTICE}`]);
});

test('36.2 plugins/copilot/core/ matches repo core/ byte-for-byte', () => {
  const srcCore = path.join(repoRoot, 'core');
  const dstCore = path.join(pluginDir, 'core');
  assert.ok(fs.statSync(dstCore).isDirectory(), 'plugins/copilot/core/ exists');

  const srcEntries = listTree(srcCore);
  const dstEntries = listTree(dstCore);
  assert.ok(srcEntries.length > 0, 'repo core/ is non-empty');
  assert.deepEqual(dstEntries, srcEntries, 'exact same file tree as core/');

  for (const rel of srcEntries) {
    const srcPath = path.join(srcCore, rel);
    const dstPath = path.join(dstCore, rel);
    if (fs.statSync(srcPath).isFile()) {
      assert.deepEqual(fs.readFileSync(dstPath), fs.readFileSync(srcPath), `byte-identical: core/${rel}`);
    }
  }
});

test('36.2 repo README.md harness lists include GitHub Copilot, plugins/copilot/, and --harness copilot', () => {
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.match(readme, /GitHub Copilot/, 'README.md mentions GitHub Copilot');
  assert.ok(readme.includes('plugins/copilot/'), 'README.md lists plugins/copilot/');
  assert.match(readme, /--harness\s+<[^>]*\bcopilot\b[^>]*>/, 'README.md setup command lists copilot in --harness');
});

test('36.2 existing plugin SKILL.md harness lists include GitHub Copilot (Claude Code, Codex, Antigravity, Orca)', () => {
  const skills = [
    { rel: 'plugins/claude-code/skills/agent-msg/SKILL.md', checkBody: true },
    { rel: 'plugins/codex/skills/agent-msg/SKILL.md', checkBody: true },
    { rel: 'plugins/antigravity/skills/agent-msg/SKILL.md', checkBody: true },
    { rel: 'plugins/orca/skills/agent-msg/SKILL.md', checkBody: false },
  ];

  for (const { rel, checkBody } of skills) {
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    const { fields, body } = parseStrictFrontmatter(text);
    assert.match(
      fields.description,
      /GitHub Copilot/,
      `${rel}: frontmatter description includes GitHub Copilot`,
    );
    if (checkBody) {
      assert.match(body, /GitHub Copilot/, `${rel}: body harness list includes GitHub Copilot`);
    }
  }
});
