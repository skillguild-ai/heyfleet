// The name of the product is written Heyfleet where people read it, and
// heyfleet where it is typed or read by a program (2026-12-23). The texts for
// people are searched for a name in the wrong form; the display names, and the
// names that programs read, are held one by one. In a code span both forms can be
// right, because the pages also quote there what an app shows (`Set up Heyfleet`):
// a capital is wrong in it only where the name has the shape of something typed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot, scratch } from './core/helpers/procs.js';
import { mcpStreams, mcpClient } from './core/helpers/mcp-client.js';
import { hintText } from '../core/notices.js';
import { TOOL_DEFINITIONS } from '../core/tool-server.js';
import { startOrcaToolServer } from '../plugins/orca/bin/server.js';
import { wakeMessage as copilotWake } from '../core/copilot-waker.js';
import { wakeMessage as codexWake } from '../plugins/codex/scripts/waker.js';
import { RENEW_LINE } from '../plugins/claude-code/lib/plugin.js';

const HARNESSES = ['antigravity', 'claude-code', 'codex', 'copilot', 'orca'];
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const json = (rel) => JSON.parse(read(rel));
const skillOf = (harness) => `plugins/${harness}/skills/heyfleet/SKILL.md`;

// ------------------------------------------------------------ the search

const blank = (text) => text.replace(/[^\n]/g, ' ');

const SPAN = /(?<!`)(`+)(?!`)(?:(?!\n[ \t>]*\n)[\s\S])*?(?<!`)\1(?!`)/g; // a code span, also over a line end
const CODE_BLOCK = /^[ \t>]*(`{3,}|~{3,})([^\n]*)\n[\s\S]*?^[ \t>]*\1[`~]*[ \t]*$/gm; // a code block
// What a program reads or a person types, in the order in which it is taken out
// of the prose. The name in it must be lower case; in a span only in a
// TYPED_SHAPE; in a ` ```text ` fence only the displayed version label inside
// a `[heyfleet notice — ...]` header line may use capital H.
const TYPED = [
  /(?<=^---\n(?:.*\n)*?)name: .*/, // the front matter of a skill
  CODE_BLOCK,
  SPAN,
  /\[heyfleet (?:notice|report)(?![^\]\n]*\]\()/gi, // the start of a notice or a report, but no link
  /(?<=\])\([^()\s]*\)/g, // the target of a link
  /https?:\/\/[^\s<>()"'`]+/g,
  /[\w~.@/-]*[@/.]heyfleet(?!\w)[\w@/-]*|(?<![\w-])heyfleet[@/][\w.-]+/gi, // a path, a package, heyfleet@heyfleet
  /\w*[\p{L}\d]_+heyfleet\w*|heyfleet_+[\p{L}\d]\w*/giu, // mcp__heyfleet__whoami, but not _Heyfleet_ in italics
  /(?<![\w-])heyfleet-orca(?!\w)/gi, // the tool server in Orca
  /(?<=["“])heyfleet:(?= (?:N|\d+) unread|["”])/gi, // the start of a line that the plugins write into a chat
];
const COMMANDS = [...read('core/cli.js').matchAll(/^ {2}heyfleet (\w+)/gm)].map((m) => m[1]); // from its usage text
const TYPED_SHAPE = new RegExp([
  String.raw`(?<=[@/.:_-])heyfleet`, // joined to what stands before it
  String.raw`heyfleet(?=[@/_-]|\.[\p{L}\d]|:(?!\s))`, // or behind it; "Heyfleet: " can be a title that an app shows
  String.raw`heyfleet(?=:\s+\S+\s+unread)`, // but not in the line that the plugins write into a chat
  String.raw`(?<=\[)heyfleet(?=[\s>]+(?:notice|report))`,
  String.raw`heyfleet(?=[\s>]+(?:${COMMANDS.join('|')})(?![\p{L}\d]))`,
].join('|'), 'giu');

// The displayed version label inside a `[heyfleet notice — ...]` header line
// in a `text` fence: the only capital-H Heyfleet allowed inside a code block.
const NOTICE_VERSION_LABEL =
  /(?<=\[heyfleet notice — [^\n\]]*, )Heyfleet(?=(?: (?:(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})(?:-(?:test|alpha|beta|rc)\.[1-9]\d{0,3})? \(unverified\)|version not recorded)|: no valid version received)(?:,|\]))/g;

// The names in the wrong form: { index, name, want }.
function wrongNames(text) {
  let prose = text.replace(/<!--[\s\S]*?-->/g, blank);
  const wrong = [];
  for (const pattern of TYPED) {
    prose = prose.replace(pattern, (match, ...args) => {
      const start = args.find((arg) => typeof arg === 'number');
      const shaped = new Set([...match.matchAll(TYPED_SHAPE)].map((m) => m.index));
      const textBlock = pattern === CODE_BLOCK && /^\s*text\s*$/i.test(args[1] ?? '');
      const noticeVersion = textBlock ? new Set([...match.matchAll(NOTICE_VERSION_LABEL)].map((m) => m.index)) : new Set();
      for (const { 0: name, index } of match.matchAll(/heyfleet/gi)) {
        const shown =
          (pattern === SPAN && name === 'Heyfleet' && !shaped.has(index)) ||
          (textBlock && name === 'Heyfleet' && noticeVersion.has(index));
        if (!shown && !['heyfleet', 'HEYFLEET'].includes(name)) wrong.push({ index: start + index, name, want: 'heyfleet' });
      }
      return blank(match);
    });
  }
  for (const { 0: name, index } of prose.matchAll(/(?<![\p{L}\d])heyfleet(?![\p{L}\d])/giu)) {
    if (name !== 'Heyfleet') wrong.push({ index, name, want: 'Heyfleet, or put it in a code span' });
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

function report(where, text, search = wrongNames) {
  return search(text).map(({ index, name, want }) => {
    const around = text.slice(Math.max(0, index - 40), index + 50).replace(/\s+/g, ' ').trim();
    return `${where}:${text.slice(0, index).split('\n').length}: ${name}: write ${want}: … ${around} …`;
  });
}
const none = (found) => assert.equal(found.length, 0, `${found.length} found:\n${found.join('\n')}\n`);

const PAGES = ['README.md', 'PRIVACY.md', 'docs/agent-setup.md', 'core/README.md', ...HARNESSES.flatMap((harness) => [`plugins/${harness}/README.md`, skillOf(harness)])];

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
    none(report(file, read(file)));
  });
}

test('product name: the descriptions in the manifests write Heyfleet for people', () => {
  const files = manifests();
  for (const file of ['package.json', '.claude-plugin/marketplace.json', '.github/plugin/marketplace.json', 'plugins/claude-code/hooks/hooks.json',
    'plugins/claude-code/.claude-plugin/plugin.json', 'plugins/codex/plugin.json', 'plugins/copilot/plugin.json', 'plugins/antigravity/plugin.json']) {
    assert.ok(files.includes(file), `${file} is searched`);
  }
  none(files.flatMap((file) => report(file, descriptionsOf(read(file)))));
});

// ------------------------------------------------------------ the search in the programs

// Where the name in a program is typed, read by a program, or stands in a line for
// a log (2026-12-23). Everything else is in a sentence for people. The search goes by
// what stands around the name, without reading the code as code. So it does not see:
// a sentence behind a command's word ("the heyfleet setup is old"), a line given to a
// log or print function on the same line, one that begins as a log line does
// ("heyfleet says: x"), or a name put together from parts.
const PROGRAM_SHAPES = [
  new RegExp(String.raw`(?<![\w-])heyfleet (?:${COMMANDS.join('|')})(?!\w)`, 'g'),
  /heyfleet(?= command\b)/g, // the command itself, as in "there is no heyfleet command yet"
  /(?<=^[^'"`\n]*\b\w*[lL]og\(.*)heyfleet/gm, // log('… its heyfleet plugin is off')
  /(?<=['"`]|\/\^)heyfleet(?: (?:[\w-]+|\$\{\w+\})){0,3}:/g, // 'heyfleet: …', 'heyfleet tool server: …'
  /(?<=\bfrom(?::| =) ['"])heyfleet [\w ]+(?=['"])/g, // the start of such a line, given on its own
  /(?<=\bSymbol\(['"])heyfleet [\w -]+(?=['"]\))/g,
  /(?<=[`'"]\[)heyfleet (?:notice|report)(?= — )/g, // the first line of a notice or a report
  /(?<!\btitle\b.*)(?<=(['"`]))heyfleet(?=\1)/g, // an id, but not a title that an app shows
];
const PROGRAM_NAME = /(?<![\w.@/*-])heyfleet(?![\w@/-]|\.[\p{L}\d])/giu;

// The code with its comments blanked, each at its place.
const codeOf = (text) => text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, blank).replace(/(?:^|(?<=\s))\/\/.*$|^[ \t]*#(?!\w).*$/gm, blank);

function wrongInCode(text) {
  let code = codeOf(text);
  const wrong = [...code.matchAll(TYPED_SHAPE)].filter(({ 0: name }) => name === 'Heyfleet').map(({ index, 0: name }) => ({ index, name, want: 'heyfleet' }));
  for (const shape of PROGRAM_SHAPES) code = code.replace(shape, blank);
  for (const { 0: name, index } of code.matchAll(PROGRAM_NAME)) if (name !== 'Heyfleet') wrong.push({ index, name, want: 'Heyfleet' });
  return wrong.sort((a, b) => a.index - b.index);
}

// The programs, without the copies of core that the build puts into the plugins.
function programs() {
  const res = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'core', 'plugins', 'scripts'], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ls-files: ${res.error ?? res.stderr}`);
  return [...new Set(res.stdout.split('\0'))].filter((file) => /\.(?:m?js|sh)$/.test(file) && !/^plugins\/[^/]+\/core\//.test(file) && fs.existsSync(path.join(repoRoot, file)));
}

test('product name: what the programs say writes Heyfleet for people', () => {
  const files = programs();
  for (const file of ['core/setup.js', 'core/tools.js', 'plugins/claude-code/lib/plugin.js', 'plugins/codex/scripts/waker.js', 'plugins/antigravity/sidecars/mailroom/waker.js',
    'plugins/antigravity/hooks/pre-invocation.js', 'plugins/copilot/scripts/server.js', 'plugins/orca/bin/mailroom.js', 'plugins/orca/lib/deliver.js', 'plugins/orca/worker.mjs']) {
    assert.ok(files.includes(file), `${file} is searched`);
  }
  none(files.flatMap((file) => report(file, read(file), wrongInCode)));
});

// A code span on a page can quote such a sentence, and the search of the pages lets
// the small name through there. It stands before another word only in a command, in
// the first line of a notice or a report, and in a log line (2026-12-23). A log line is
// known by its start: the span begins with the name, then come one to three words and
// a colon. So a short sentence of that shape passes too ("heyfleet says: x").
const QUOTED = new RegExp(String.raw`(?<![\w.@/[-])heyfleet(?= (?!(?:${COMMANDS.join('|')})(?!\w))[a-z])(?!(?<=\`heyfleet)(?:\s+[A-Za-z-]+){1,3}:)`, 'g');
const wrongQuotes = (text) => [...text.matchAll(QUOTED)].map(({ 0: name, index }) => ({ index, name, want: 'Heyfleet' }));

test('product name: a page that quotes what the programs say quotes Heyfleet', () => {
  none(PAGES.flatMap((file) => report(file, read(file), wrongQuotes)));
});

test('product name: the search for quotes tells a sentence from a log line and a command', () => {
  for (const text of [
    '`heyfleet needs Node 26 or newer`', '`heyfleet needs Node 26: install it`', '`heyfleet has already reported that nobody read it within 30 minutes: no second report comes`',
    '`was not read, as far as heyfleet knows: "x"`', '`heyfleet: 2 unread for shop. This comes from the heyfleet plugin: read it`', "`--subject 'heyfleet notice'`",
  ]) assert.equal(wrongQuotes(text).length, 1, `one wrong name: ${text}`);
  for (const text of [
    '`heyfleet tool server: config.json could not be read`', '`heyfleet mailroom: notices do not travel`', '`heyfleet Copilot mailroom: x`', '`heyfleet antigravity mailroom: x`',
    '`heyfleet setup --harness codex`', '`heyfleet: 2 unread for shop`', '`[heyfleet notice — from sam`', '`Heyfleet needs Node 26 or newer`',
  ]) assert.deepEqual(wrongQuotes(text), [], `nothing wrong: ${text}`);
});

test('product name: the search in the programs tells a sentence from what is typed or logged', () => {
  const names = (text) => wrongInCode(text).map(({ name }) => name);
  for (const text of [
    "const A = 'This is from heyfleet itself.';", '`${hint}. This comes from the heyfleet plugin.`', "'heyfleet: daily check; it comes from the heyfleet plugin'",
    '`this is Node ${v}; heyfleet needs Node 26`', '`heyfleet has already reported it ${when}; no more`', '`as far as heyfleet knows: "${x}"`', "'~/.heyfleet holds the heyfleet keys'",
    "SUBJECT = 'heyfleet notice';", "open({ title: 'heyfleet', command })", "title: given ? message.title : 'heyfleet',", "'the HeyFleet app'", 'echo "heyfleet is off"',
    "'it is only from heyfleet.'", "'it is only from heyfleet.\\n'", '`it is only from heyfleet.`', "'no heyfleet command yet, and no heyfleet plugin'", "'the heyfleet commands'",
    "say('Heyfleet is on; heyfleet is off')", "say('run Heyfleet setup --harness codex')", "'~/.Heyfleet/x'", "'mcp__Heyfleet__whoami'", "'@skillguild/Heyfleet'",
  ]) assert.equal(names(text).length, 1, `one wrong name: ${text}`);
  for (const text of [
    "const A = 'This is from Heyfleet itself.';", '// of heyfleet itself', 'x(); // the heyfleet hooks', '/* the heyfleet hooks\n   of heyfleet */', '# the heyfleet hooks',
    '`run heyfleet setup --harness ${h}`', '`heyfleet ${command} failed: ${e}`', "'heyfleet connect failed: run heyfleet connect again'", "'heyfleet: 2 unread'", '/^heyfleet: (\\d+) unread/', '`heyfleet tool server: ${e}`',
    "log('heyfleet: its heyfleet plugin is off')", "copilotLog(`its heyfleet plugin`)", "from: 'heyfleet mailroom'", "from = 'heyfleet tool server'", "Symbol('heyfleet outbox defer')",
    '`[heyfleet notice — ${x}]`', "name: 'heyfleet',", "'heyfleet/1 accept'", "'heyfleet@heyfleet:'", "'not heyfleet/1'", '/^mcp__.*heyfleet.*__(whoami)$/', 'heyfleetDir(h)', "'HEYFLEET_FORMAT'",
    "'remove mcp(heyfleet_heyfleet/friends) from it'", "path.join(home, '.heyfleet', 'x')", "'local.heyfleet'", "'the file heyfleet.log'",
    '`not set up: this app still needs heyfleet setup --harness ${h} (and, if there is no heyfleet command yet, npm install -g @skillguild/heyfleet)`',
  ]) assert.deepEqual(names(text), [], `nothing wrong: ${text}`);
  assert.deepEqual(report('a.js', "// heyfleet\nsay('the heyfleet hooks');", wrongInCode), ["a.js:2: heyfleet: write Heyfleet: … // heyfleet say('the heyfleet hooks'); …"]);
});

// Each app shows these in its list of tools.
test('product name: the descriptions of the tools, in core and as the Orca tool server lists them, write Heyfleet for people', async (t) => {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startOrcaToolServer({ home: scratch(t, 'product-name-').dir, env: {}, orca: async () => ({ ok: false }), input, output });
  let listed;
  try {
    await client.initialize();
    listed = (await client.request('tools/list')).result.tools;
  } finally {
    client.end();
    await server.closed;
  }
  const lists = { 'core/tool-server.js': TOOL_DEFINITIONS, 'plugins/orca/bin/server.js': listed };
  none(Object.entries(lists).flatMap(([file, tools]) => tools.flatMap(({ name, description }) => report(`${file}, ${name}`, description))));
  for (const [file, tools] of Object.entries(lists)) assert.match(tools.find(({ name }) => name === 'whoami').description, /\bHeyfleet\b/, `${file}: whoami names the product`);
});

test('product name: the search tells a name that people read from one that programs read', () => {
  const names = (text) => wrongNames(text).map(({ name }) => name);
  for (const text of [
    '# heyfleet', 'heyfleet carries notices.', 'Use this, not heyfleet.', "heyfleet's files", '- **heyfleet:** first', 'heyfleet: the inbox hint',
    '> Send a heyfleet notice to sam/macbook/codex/shop.', '"Read your heyfleet inbox."', '[heyfleet plugin for Orca](../orca/README.md)',
    '[a heyfleet notice](#x)', '[heyfleet notice](#x)', 'the HeyFleet app', 'HEYFLEET is here', '`a` heyfleet `b`', '```sh\nx\n```\nheyfleet\n```sh\ny\n```',
    '---\nname: heyfleet\ndescription: Send heyfleet notices\n---\n', 'an open ` tick\n\nheyfleet `x`',
    '_heyfleet_', 'the hook heyfleet-hint', 'the file heyfleet.log', '`HeyFleet`',
  ]) assert.equal(names(text).length, 1, `one wrong name: ${text}`);
  for (const text of [
    'Run `Heyfleet doctor`.', '```sh\nHeyfleet doctor\n```', '1. Do:\n   ```sh\n   Heyfleet doctor\n   ```', '`[Heyfleet\nnotice`',
    '`Heyfleet\nsetup --harness codex`', '`~/.Heyfleet`', '`@skillguild/Heyfleet`', '`Heyfleet@heyfleet`', '`Heyfleet-orca`', '`Heyfleet.log`', '`Heyfleet:`',
    '`Heyfleet: 2 unread for shop`', '`Heyfleet: N unread for <name>`', '`mcp__Heyfleet__whoami`', 'mcp__Heyfleet__whoami', 'Heyfleet_heyfleet',
    '[a](plugins/Heyfleet/a.md)', 'https://github.com/skillguild-ai/Heyfleet', '~/.Heyfleet', 'Heyfleet@heyfleet', '@skillguild/Heyfleet',
    '"Heyfleet: N unread for <name>"', '"[Heyfleet notice"', '---\nname: Heyfleet\ndescription: x\n---\n',
    '```text\nHeyfleet tool server: notices do not travel\n```',
    '```text\nHeyfleet: daily check that keeps this chat listening\n```',
  ]) assert.deepEqual(names(text), ['Heyfleet'], `a capital where a program reads: ${text}`);
  for (const text of [
    '# Heyfleet for Codex', 'Send a Heyfleet notice, by Heyfleet.', "Heyfleet's files", '**Heyfleet:** first', 'Run `heyfleet doctor`.', '```sh\nheyfleet doctor\n```',
    '`Heyfleet`', '`Set up Heyfleet`', '`Set up Heyfleet.`', '`Heyfleet: Google login`', '``Added plugin `Heyfleet` ``', '_Heyfleet_', 'mcp__heyfleet__whoami',
    '``Added plugin `heyfleet` ``', '`[heyfleet notice —\nfrom sam`', '[Heyfleet](plugins/heyfleet/a.md#heyfleet)', 'See https://github.com/skillguild-ai/heyfleet.',
    'in ~/.heyfleet, @skillguild/heyfleet, heyfleet@heyfleet, local.heyfleet and heyfleet-orca', '`$HEYFLEET_ROOT`',
    'when you see "heyfleet: N unread for <name>"', 'headed \\"[heyfleet notice\\" or "[heyfleet report"', '`displayName: "Heyfleet"`',
    '---\nname: heyfleet\ndescription: Send Heyfleet notices\n---\n',
    '```text\n[heyfleet notice — message 3f2a, from sam/macbook/codex/shop, Heyfleet 0.7.0 (unverified), sent 2026-12-28 08:00]\n[heyfleet notice — message 3f2b, from sam/macbook/codex/shop, Heyfleet: no valid version received, sent 2026-12-28 08:00]\n[heyfleet notice — message 3f2c, from sam/macbook/codex/shop, Heyfleet version not recorded, sent 2026-12-28 08:00]\n```',
  ]) assert.deepEqual(names(text), [], `nothing wrong: ${text}`);
  assert.deepEqual(report('a.md', 'One.\nThe file heyfleet.log'), ['a.md:2: heyfleet: write Heyfleet, or put it in a code span: … One. The file heyfleet.log …']);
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
