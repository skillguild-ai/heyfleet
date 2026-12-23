// The name of the product is written Heyfleet where people read it, and
// heyfleet where it is typed or read by a program (2026-12-23). The texts for
// people are searched for a name in the wrong form; the display names, and the
// names that programs read, are held one by one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot } from './core/helpers/procs.js';
import { hintText } from '../core/notices.js';
import { wakeMessage as copilotWake } from '../core/copilot-waker.js';
import { wakeMessage as codexWake } from '../plugins/codex/scripts/waker.js';
import { RENEW_LINE } from '../plugins/claude-code/lib/plugin.js';

const HARNESSES = ['antigravity', 'claude-code', 'codex', 'copilot', 'orca'];
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const json = (rel) => JSON.parse(read(rel));
const skillOf = (harness) => `plugins/${harness}/skills/heyfleet/SKILL.md`;

// ------------------------------------------------------------ the search

const blank = (text) => text.replace(/[^\n]/g, ' ');

// What a program reads or a person types, in the order in which it is taken out
// of the prose. The name in it must be lower case.
const TYPED = [
  /(?<=^---\n(?:.*\n)*?)name: .*/, // the front matter of a skill
  /^[ \t>]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t>]*\1[`~]*[ \t]*$/gm, // a code block
  /(?<!`)(`+)(?!`)(?:(?!\n[ \t>]*\n)[\s\S])*?(?<!`)\1(?!`)/g, // a code span, also over a line end
  /\[heyfleet (?:notice|report)(?![^\]\n]*\]\()/gi, // the start of a notice or a report, but no link
  /(?<=\])\([^()\s]*\)/g, // the target of a link
  /https?:\/\/[^\s<>()"'`]+/g,
  /[\w~.@/-]*[@/.]heyfleet(?!\w)[\w@/-]*|(?<![\w-])heyfleet[@/][\w.-]+/gi, // a path, a package, heyfleet@heyfleet
  /(?<![\w-])heyfleet-orca(?!\w)/gi, // the tool server in Orca
  /(?<=["“])heyfleet:(?= (?:N|\d+) unread|["”])/gi, // the start of a line that the plugins write into a chat
];
// Right in both forms: the field that holds the display name, and what Orca's
// status bar shows, which is not the matter of this test.
const EITHER = /displayName\W{1,5}Heyfleet|[Hh]eyfleet: Google login/g;

// The names in the wrong form: { index, name, want }.
function wrongNames(text) {
  let prose = text.replace(/<!--[\s\S]*?-->/g, blank);
  const typed = [];
  for (const pattern of TYPED) {
    prose = prose.replace(pattern, (match, ...args) => {
      typed.push({ index: args.find((arg) => typeof arg === 'number'), text: match.replace(EITHER, blank) });
      return blank(match);
    });
  }
  const wrong = [...prose.matchAll(/(?<!\w)heyfleet(?!\w)/gi)]
    .filter((m) => m[0] !== 'Heyfleet').map((m) => ({ index: m.index, name: m[0], want: 'Heyfleet' }));
  for (const part of typed) {
    for (const m of part.text.matchAll(/heyfleet/gi)) {
      if (!['heyfleet', 'HEYFLEET'].includes(m[0])) wrong.push({ index: part.index + m.index, name: m[0], want: 'heyfleet' });
    }
  }
  return wrong.sort((a, b) => a.index - b.index);
}

// Only the descriptions of a JSON file, each at its place.
function descriptionsOf(text) {
  let out = '';
  for (const m of text.matchAll(/("\w*description"\s*:\s*")((?:[^"\\]|\\.)*)"/gi)) {
    out += blank(text.slice(out.length, m.index + m[1].length)) + m[2];
  }
  return out;
}

function report(file) {
  const text = file.endsWith('.json') ? descriptionsOf(read(file)) : read(file);
  return wrongNames(text).map(({ index, name, want }) => {
    const around = text.slice(Math.max(0, index - 40), index + 50).replace(/\s+/g, ' ').trim();
    return `${file}:${text.slice(0, index).split('\n').length}: ${name}, not ${want}: … ${around} …`;
  });
}

const PAGES = ['README.md', 'PRIVACY.md', 'docs/agent-setup.md', ...HARNESSES.flatMap((harness) => [`plugins/${harness}/README.md`, skillOf(harness)])];

// Every JSON file with a description, but those of the Orca plugin itself, which
// change on their own.
function manifests() {
  const res = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '*.json'], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ls-files: ${res.error ?? res.stderr}`);
  return [...new Set(res.stdout.split('\0'))].filter((file) => file && fs.existsSync(path.join(repoRoot, file))
    && !/^(?:test|openspec)\/|^(?:package-lock|orca-catalog)\.json$|^plugins\/orca\/orca-plugin\.json$/.test(file)
    && descriptionsOf(read(file)).trim() !== '');
}

for (const file of PAGES) {
  test(`product name: ${file} writes Heyfleet for people and heyfleet for programs`, () => {
    const found = report(file);
    assert.equal(found.length, 0, `${found.length} found:\n${found.join('\n')}\n`);
  });
}

test('product name: the descriptions in the manifests write Heyfleet for people', () => {
  const files = manifests();
  for (const file of ['package.json', '.claude-plugin/marketplace.json', '.github/plugin/marketplace.json', 'plugins/claude-code/hooks/hooks.json',
    'plugins/claude-code/.claude-plugin/plugin.json', 'plugins/codex/plugin.json', 'plugins/copilot/plugin.json', 'plugins/antigravity/plugin.json']) {
    assert.ok(files.includes(file), `${file} is searched`);
  }
  const found = files.flatMap(report);
  assert.equal(found.length, 0, `${found.length} found:\n${found.join('\n')}\n`);
});

test('product name: the search tells a name that people read from one that programs read', () => {
  const names = (text) => wrongNames(text).map(({ name }) => name);
  for (const text of [
    '# heyfleet', 'heyfleet carries notices.', 'Use this, not heyfleet.', "heyfleet's files", '- **heyfleet:** first', 'heyfleet: the inbox hint',
    '> Send a heyfleet notice to sam/macbook/codex/shop.', '"Read your heyfleet inbox."', '[heyfleet plugin for Orca](../orca/README.md)',
    '[a heyfleet notice](#x)', '[heyfleet notice](#x)', 'the HeyFleet app', 'HEYFLEET is here', '`a` heyfleet `b`', '```sh\nx\n```\nheyfleet\n```sh\ny\n```',
    '---\nname: heyfleet\ndescription: Send heyfleet notices\n---\n', 'an open ` tick\n\nheyfleet `x`',
  ]) assert.equal(names(text).length, 1, `one wrong name: ${text}`);
  for (const text of [
    'Run `Heyfleet doctor`.', '```sh\nHeyfleet doctor\n```', '1. Do:\n   ```sh\n   Heyfleet doctor\n   ```', '``Added plugin `Heyfleet` ``', '`[Heyfleet\nnotice`',
    '[a](plugins/Heyfleet/a.md)', 'https://github.com/skillguild-ai/Heyfleet', '~/.Heyfleet', 'Heyfleet@heyfleet', '@skillguild/Heyfleet',
    '"Heyfleet: N unread for <name>"', '"[Heyfleet notice"', '---\nname: Heyfleet\ndescription: x\n---\n',
  ]) assert.deepEqual(names(text), ['Heyfleet'], `a capital where a program reads: ${text}`);
  for (const text of [
    '# Heyfleet for Codex', 'Send a Heyfleet notice, by Heyfleet.', "Heyfleet's files", '**Heyfleet:** first', 'Run `heyfleet doctor`.', '```sh\nheyfleet doctor\n```',
    '``Added plugin `heyfleet` ``', '`[heyfleet notice —\nfrom sam`', '[Heyfleet](plugins/heyfleet/a.md#heyfleet)', 'See https://github.com/skillguild-ai/heyfleet.',
    'in ~/.heyfleet, @skillguild/heyfleet, heyfleet@heyfleet, local.heyfleet and heyfleet-orca', '`$HEYFLEET_ROOT`',
    'when you see "heyfleet: N unread for <name>"', 'headed \\"[heyfleet notice\\" or "[heyfleet report"', '`displayName: "Heyfleet"`',
    '---\nname: heyfleet\ndescription: Send Heyfleet notices\n---\n',
  ]) assert.deepEqual(names(text), [], `nothing wrong: ${text}`);
  assert.equal(descriptionsOf('{\n"name": "heyfleet",\n"shortDescription": "a \\"b\\" heyfleet" }').trim(), 'a \\"b\\" heyfleet');
});

// ------------------------------------------------------------ the names, one by one

test('product name: each app that has a display name shows Heyfleet, and the Copilot manifest, whose schema refuses the field, has none', () => {
  assert.deepEqual({
    'claude-code': json('plugins/claude-code/.claude-plugin/plugin.json').displayName,
    antigravity: json('plugins/antigravity/plugin.json').displayName,
    codex: json('plugins/codex/plugin.json').extensions['com.openai'].interface.displayName,
    marketplace: json('.agents/plugins/marketplace.json').interface.displayName,
  }, { 'claude-code': 'Heyfleet', antigravity: 'Heyfleet', codex: 'Heyfleet', marketplace: 'Heyfleet' });
  assert.doesNotMatch(read('plugins/copilot/plugin.json'), /displayName/);
});

test('product name: what programs read stays heyfleet: command, ids, tool servers, skills', () => {
  assert.deepEqual(json('package.json').bin, { heyfleet: 'core/cli.js' });
  for (const rel of ['plugins/claude-code/.claude-plugin/plugin.json', 'plugins/antigravity/plugin.json', 'plugins/codex/plugin.json', 'plugins/copilot/plugin.json']) {
    assert.equal(json(rel).name, 'heyfleet', rel);
  }
  for (const rel of ['.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json', '.github/plugin/marketplace.json']) {
    const { name, plugins } = json(rel);
    assert.deepEqual([name, ...plugins.map((plugin) => plugin.name)], ['heyfleet', 'heyfleet'], rel);
  }
  for (const rel of ['plugins/claude-code/.mcp.json', 'plugins/antigravity/mcp_config.json', 'plugins/codex/mcp.json', 'plugins/copilot/mcp.json']) {
    assert.deepEqual(Object.keys(json(rel).mcpServers), ['heyfleet'], rel);
  }
  for (const harness of HARNESSES) {
    assert.deepEqual(fs.readdirSync(path.join(repoRoot, 'plugins', harness, 'skills')), ['heyfleet'], `the skill folder of ${harness}`);
    assert.match(read(skillOf(harness)), /^---\nname: heyfleet\n/, skillOf(harness));
  }
});

test('product name: the lines that the plugins write into a chat still start with heyfleet:', () => {
  assert.equal(hintText('shop', 2), 'heyfleet: 2 unread for shop');
  for (const line of [codexWake('shop', 2), copilotWake('shop', 2)]) assert.ok(line.startsWith('heyfleet: 2 unread for shop. '), line);
  assert.match(RENEW_LINE, /^heyfleet: /);
});

test('product name: AGENTS.md holds the rule for both forms in one or two lines', () => {
  const lines = read('AGENTS.md').split('\n');
  assert.ok(lines.some((line, i) => {
    const two = `${line}\n${lines[i + 1] ?? ''}`;
    return /(?<!\w)Heyfleet(?!\w)/.test(two) && /(?<!\w)heyfleet(?!\w)/.test(two);
  }), 'a line, or two that follow each other, with both Heyfleet and heyfleet');
});
