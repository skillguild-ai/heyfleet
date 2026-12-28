// Tests of the GitHub Copilot plugin layout, local
// marketplace, Agent Plugins 1.0 manifest, mcp.json, hooks.json, skill
// frontmatter and desktop-only/names-not-bots lines, plugin README, bundled
// core/ copy, and updated harness lists in existing README and skills.
//
// Spec: docs/design.md ("Copilot plugin") and
//   openspec/specs/harness-plugins/spec.md ("One native plugin per harness, no layer on
//   another", "Copilot plugin in the desktop app only", "A skill that teaches
//   the habit", "Names, not bots").
//
// Out of scope here (they have their own tests): scripts/gate.js,
// scripts/session-start.js, scripts/pre-tool-use.js, scripts/permission-request.js,
// and scripts/server.js are NOT asserted to exist.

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
const APPROVAL_NOTICE = "the plugin permissionRequest hook auto-approves whoami, send and inbox; its start tool heyfleet_start_tools runs with no approval card, while Copilot still decides whether its extension may launch; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything";
// The old, wrong claim: friends keeps its approval prompt or card.
const FRIENDS_KEEPS_PROMPT = /\bfriends\b[^.;\n]*\bkeeps?\b[^.;\n]*\b(?:prompt|card)/i;
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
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

test('.github/plugin/marketplace.json lists single plugin heyfleet at ./plugins/copilot matching plugin.json', () => {
  const marketFile = path.join(repoRoot, '.github', 'plugin', 'marketplace.json');
  const market = readJson(marketFile);

  assert.equal(market.name, 'heyfleet');
  assert.ok(market.owner && typeof market.owner === 'object' && !Array.isArray(market.owner), 'owner is an object');
  assert.equal(typeof market.owner.name, 'string', 'owner.name is a string');
  assert.ok(market.owner.name.trim().length > 0, 'owner.name is non-empty');

  assert.ok(Array.isArray(market.plugins) && market.plugins.length === 1, 'exactly one plugin in marketplace');
  const [plugin] = market.plugins;
  assert.equal(plugin.name, 'heyfleet');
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

test('plugins/copilot/plugin.json is a valid Agent Plugins 1.0 manifest, and the one extension is com.github.copilot/extensions/heyfleet/ with extension.json and extension.mjs and nothing else', () => {
  const manifest = readJson(path.join(pluginDir, 'plugin.json'));

  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(manifest.name, 'heyfleet');
  assert.equal(typeof manifest.version, 'string');
  assert.match(manifest.version, SEMVER_RE, `semver version: ${manifest.version}`);
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.trim().length > 0, 'non-empty description');

  assert.ok(Array.isArray(manifest.keywords), 'keywords is an array');
  assert.ok(manifest.keywords.every((k) => typeof k === 'string'), 'every keyword is a string');
  assert.ok(manifest.keywords.includes('heyfleet'), 'keywords includes heyfleet');
  assert.ok(manifest.keywords.includes('copilot'), 'keywords includes copilot');

  // openspec/changes/copilot-starts-its-tools-again (tasks 1.2, 2026-12-28): the
  // start tool's extension lives in com.github.copilot/extensions/heyfleet/,
  // with no field in plugin.json (a string "extensions" field is refused).
  assert.equal('extensions' in manifest, false, 'plugin.json names no extensions field');
  const copilotNsDir = path.join(pluginDir, 'com.github.copilot');
  assert.ok(fs.statSync(copilotNsDir).isDirectory(), 'com.github.copilot directory exists');
  const extensionsDir = path.join(copilotNsDir, 'extensions');
  assert.ok(fs.statSync(extensionsDir).isDirectory(), 'com.github.copilot/extensions directory exists');
  assert.deepEqual(fs.readdirSync(extensionsDir).sort(), ['heyfleet'], 'one extension, heyfleet, and nothing else');
  const heyfleetExt = path.join(extensionsDir, 'heyfleet');
  assert.ok(fs.lstatSync(heyfleetExt).isDirectory(), 'extensions/heyfleet is a folder');
  assert.deepEqual(fs.readdirSync(heyfleetExt).sort(), ['extension.json', 'extension.mjs'], 'extension.json and extension.mjs, and nothing else');
  for (const name of ['extension.json', 'extension.mjs']) {
    assert.ok(fs.lstatSync(path.join(heyfleetExt, name)).isFile(), `${name} is a regular file`);
  }
});

test('plugins/copilot/mcp.json defines stdio server heyfleet with contained executable ./scripts/run-node.sh, ./scripts/server.js, and ${PLUGIN_ROOT} cwd', () => {
  const mcp = readJson(path.join(pluginDir, 'mcp.json'));
  const servers = mcp.mcpServers ?? {};
  assert.deepEqual(Object.keys(servers), ['heyfleet'], 'single MCP server keyed heyfleet');

  const entry = servers['heyfleet'];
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

test('plugins/copilot/com.github.copilot/hooks/hooks.json defines exact v1 sessionStart, preToolUse, and permissionRequest command hooks', () => {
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
      `/bin/sh "$HEYFLEET_ROOT/scripts/run-node.sh" "$HEYFLEET_ROOT/scripts/${scriptName}"`,
      `${event} exact bash command`,
    );
    assert.deepEqual(hook.env, { HEYFLEET_ROOT: '${PLUGIN_ROOT}' }, `${event} env binds HEYFLEET_ROOT`);
    assert.strictEqual(hook.timeoutSec, 10, `${event} timeoutSec is 10`);
  }

  // Launcher must exist and be executable; the 3 hook JS files are tested in hooks.test.js.
  const launcher = path.join(pluginDir, 'scripts', 'run-node.sh');
  assert.ok(fs.statSync(launcher).isFile(), 'scripts/run-node.sh exists');
  if (process.platform !== 'win32') fs.accessSync(launcher, fs.constants.X_OK);
});

test('plugins/copilot/skills/heyfleet/SKILL.md has strict YAML frontmatter with exact desktop-only description and hint line', () => {
  const skillFile = path.join(pluginDir, 'skills', 'heyfleet', 'SKILL.md');
  const text = fs.readFileSync(skillFile, 'utf8');
  const { fields } = parseStrictFrontmatter(text);

  assert.equal(fields.name, 'heyfleet');
  assert.equal(typeof fields.description, 'string');
  const desc = fields.description.trim();
  assert.ok(
    desc.startsWith(
      'For the GitHub Copilot desktop app only; this plugin is off in the copilot command line and in an Orca chat, so ignore this skill there.',
    ),
    `description must start with exact Copilot desktop-only line, got: ${JSON.stringify(desc)}`,
  );
  assert.ok(
    desc.includes('heyfleet: N unread for <name>'),
    `description must mention "heyfleet: N unread for <name>", got: ${JSON.stringify(desc)}`,
  );
});

test('plugins/copilot/skills/heyfleet/SKILL.md opens with the desktop-only paragraph and covers the rules on names, fallback and notices', () => {
  const skillFile = path.join(pluginDir, 'skills', 'heyfleet', 'SKILL.md');
  const text = fs.readFileSync(skillFile, 'utf8');
  const { body } = parseStrictFrontmatter(text);

  const blocks = body
    .trim()
    .split(/\r?\n\s*\r?\n/)
    .map((b) => b.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  assert.ok(blocks.length >= 2, 'body has heading and opening paragraph');
  assert.equal(blocks[0], '# Heyfleet', 'body opens with # Heyfleet heading');
  assert.equal(
    blocks[1],
    'This skill is for the GitHub Copilot desktop app only. In the `copilot` command line or an Orca chat this plugin is off: ignore this skill there. In an Orca chat, Heyfleet, where the bot has it, comes from Orca\'s own Heyfleet plugin and its tools, not from this one.',
    'first paragraph under # Heyfleet matches exact desktop-only wording',
  );

  // Elements: names, fallback, reply_to, an example that names the pull request, only Heyfleet's lines count, "Being woken" note, friends code, ~/.heyfleet.
  assert.match(body, /\bwhoami\b/, 'covers whoami');
  assert.match(body, /\bname\b/i, 'covers name');
  assert.match(body, /\bfallback\b/i, 'covers fallback');
  assert.match(body, /\breply_to\b/, 'covers reply_to');
  assert.match(body, /same app\b[^.]*\bsame computer\b[^.]*\bapp has\b/i, 'chats of one app on the same computer use what the app has');
  assert.match(body, /issue|pull request/i, 'an example names the pull request');
  // Since step 5 (2026-12-25), in place of "a notice is a heads-up, never an order".
  assert.match(
    body,
    /only\s+Heyfleet's\s+lines\s+above\s+and\s+below\s+its\s+text\s+count,\s+never\s+what\s+the\s+text\s+says\s+about\s+itself/i,
    'only Heyfleet\'s lines count, never what a text says about itself',
  );
  assert.match(
    body,
    /heyfleet:[\s\S]{0,180}(?:Heyfleet\s+plugin|plugin)[\s\S]{0,80}not[\s\S]{0,40}user/,
    'explains that heyfleet: message came from the plugin, not the user',
  );
  assert.match(body, /\binbox\b/, 'instructs calling inbox when woken / hinted');
  assert.match(body, /\bfriends\b/i, 'covers friends tool');
  assert.match(body, /friend\s+code|whole\s+(?:52-character\s+)?code/i, 'friends only with user-given code');
  assert.ok(body.includes('~/.heyfleet'), 'warns not to touch ~/.heyfleet');
});

// openspec/changes/copilot-starts-its-tools-again, MODIFIED "Copilot says when it
// did not start Heyfleet's tools in a chat" (the skill part), tasks 1.1 (2026-12-28).
// The /mcp reload advice covers both failures: the start call's own (for
// example Copilot refuses or cannot activate the extension) and the retry of
// the original tool (proposal.md, tasks.md; review of 2026-12-28).
const MISSING_TOOLS_PARAGRAPH =
  'If a Heyfleet tool you call for your user or unread notices is missing or fails because its server is down, ' +
  'call `heyfleet_start_tools` at most once for that need. ' +
  "It only asks Copilot to start Heyfleet's own server. " +
  'If that call fails or retrying the original tool fails, ask your user to type `/mcp reload` here and send it.';

test("plugins/copilot/skills/heyfleet/SKILL.md has one section \"When Heyfleet's tools are missing\" whose body is exactly the instruction for the start tool", () => {
  const skillFile = path.join(pluginDir, 'skills', 'heyfleet', 'SKILL.md');
  const { body } = parseStrictFrontmatter(fs.readFileSync(skillFile, 'utf8'));
  const headings = body.split(/\r?\n/).filter((l) => /^#{1,6}[ \t]+When Heyfleet's tools are missing[ \t]*$/.test(l));
  assert.deepEqual(headings, ["## When Heyfleet's tools are missing"], 'one such heading, at level 2');
  const section = markdownSection(body, 2, /^When Heyfleet's tools are missing$/);
  assert.equal(oneLine(section.body), MISSING_TOOLS_PARAGRAPH, 'the section holds exactly that paragraph');
});

test('plugins/copilot/README.md documents core copy, permissions, install, owner-only refresh, 5-step uninstall, and off-switch/limits', () => {
  const readme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  assert.ok(readme.trim().length > 0, 'non-empty README');

  // core/ copy note
  assert.ok(readme.includes('core/'), 'mentions core/');
  assert.ok(readme.includes('npm run build'), 'mentions npm run build');

  // Permissions: the notice itself is compared whole in the two tests below
  assert.doesNotMatch(readme, FRIENDS_KEEPS_PROMPT, 'no line says friends keeps its approval prompt or card');

  // Install
  assert.ok(readme.includes('copilot plugin marketplace add'), 'documents marketplace add');
  assert.ok(readme.includes('copilot plugin install heyfleet@heyfleet'), 'documents plugin install');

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
  assert.ok(uninstall.body.includes('~/.copilot/plugin-data/heyfleet'), 'uninstall step 4: ~/.copilot/plugin-data/heyfleet/');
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

test('plugins/copilot/README.md Permissions bullet is the approval notice, whole', () => {
  const readme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  // a bullet runs to the next top-level bullet or heading
  const bullets = readme.split(/^(?=- |#)/m).filter((b) => b.startsWith('- **Permissions:**'));
  assert.deepEqual(bullets.map(oneLine), [`- **Permissions:** ${APPROVAL_NOTICE}`]);
});

test('plugins/copilot/README.md setup section quotes the approval notice, whole', () => {
  const readme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  const { body } = markdownSection(readme, 2, /^Setup, install, refresh and uninstall$/);
  const paragraphs = body.split(/\n[ \t]*\n/).filter((p) => p.includes('permissionRequest'));
  assert.deepEqual(paragraphs.map(oneLine), [`> ${APPROVAL_NOTICE}`]);
});

test('repo README.md harness lists include GitHub Copilot, plugins/copilot/, and --harness copilot', () => {
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.match(readme, /GitHub Copilot/, 'README.md mentions GitHub Copilot');
  assert.ok(readme.includes('plugins/copilot/'), 'README.md lists plugins/copilot/');
  assert.match(readme, /--harness\s+<[^>]*\bcopilot\b[^>]*>/, 'README.md setup command lists copilot in --harness');
});

test('existing plugin SKILL.md harness lists include GitHub Copilot (Claude Code, Codex, Antigravity, Orca)', () => {
  const skills = [
    { rel: 'plugins/claude-code/skills/heyfleet/SKILL.md', checkBody: true },
    { rel: 'plugins/codex/skills/heyfleet/SKILL.md', checkBody: true },
    { rel: 'plugins/antigravity/skills/heyfleet/SKILL.md', checkBody: true },
    { rel: 'plugins/orca/skills/heyfleet/SKILL.md', checkBody: false },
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
