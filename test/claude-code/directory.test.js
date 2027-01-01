// The Claude Code plugin is ready for Claude's plugin directory (2026-12-23):
// the manifest fields a person sees there, the icon, the privacy policy, the
// hosts the plugin reaches, and no top-level folder with the name in OLD, below:
// claude.ai does not install a plugin that has one, says
// https://claude.com/docs/plugins/platform-support, and `claude plugin validate`
// notes it.
// This file is scanned by its own test, so the old folder stands here only in
// pieces.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PLUGIN_DIR, repoRoot } from './helpers.js';

const PLUGIN = 'plugins/claude-code';
const OLD = 'bin';
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const manifest = JSON.parse(read(`${PLUGIN}/.claude-plugin/plugin.json`));
const pkg = JSON.parse(read('package.json'));

// The files of the repo as git sees them (tracked, or new and not ignored),
// with forward slashes and in exact case, as GitHub serves them.
function repoFiles() {
  const res = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(res.status, 0, `git ls-files: ${res.error ?? res.stderr}`);
  return [...new Set(res.stdout.split('\0'))].filter((file) => file && fs.existsSync(path.join(repoRoot, file)));
}

test('directory: the manifest shows the name Heyfleet and the author skillguild-ai, with no mail address', () => {
  assert.equal(manifest.name, 'heyfleet', 'the name that commands use stays lower case');
  assert.equal(manifest.displayName, 'Heyfleet');
  assert.equal(manifest.author?.name, 'skillguild-ai');
  assert.ok(!('email' in manifest.author), 'no author.email');
  assert.doesNotMatch(JSON.stringify(manifest), /@/, 'no mail address in any field');
});

test('directory: the icon is a whole PNG of 512x512 inside the plugin folder', () => {
  assert.equal(manifest.icon, './.claude-plugin/icon.png');
  const file = path.join(PLUGIN_DIR, manifest.icon);
  const rel = path.relative(fs.realpathSync(PLUGIN_DIR), fs.realpathSync(file));
  assert.ok(!rel.startsWith('..') && !path.isAbsolute(rel), `the icon is no link out of the plugin folder: ${rel}`);
  const png = fs.readFileSync(file);
  assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a', 'the PNG signature');
  assert.equal(png.toString('latin1', 12, 16), 'IHDR', 'the first chunk');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [512, 512], 'width and height');
  assert.equal(png.toString('latin1', png.length - 8, png.length - 4), 'IEND', 'the last chunk: the file is not cut off');
});

test('directory: the links of the manifest lead to the README of the plugin, PRIVACY.md and the issues page', () => {
  const files = repoFiles();
  for (const [field, file] of [['documentationUrl', `${PLUGIN}/README.md`], ['privacyPolicyUrl', 'PRIVACY.md']]) {
    assert.equal(manifest[field], `${manifest.homepage}/blob/main/${file}`, field);
    assert.ok(files.includes(file), `${field}: ${file} is in the repo`);
    assert.notEqual(read(file).trim(), '', `${file} has a text`);
  }
  assert.equal(manifest.supportUrl, pkg.bugs.url, 'supportUrl');
});

test('directory: the root README links to PRIVACY.md, and the npm package carries it', () => {
  const targets = [...read('README.md').matchAll(/\]\(([^)\s#]+)/g)].map((m) => m[1].replace(/^\.\//, ''));
  assert.ok(targets.includes('PRIVACY.md') || targets.includes(`${manifest.homepage}/blob/main/PRIVACY.md`), 'README.md links to PRIVACY.md');
  assert.ok(pkg.files.includes('PRIVACY.md'), 'files of package.json names PRIVACY.md');
});

test(`directory: the plugin has no \`${OLD}\` folder, and each file that a hook or .mcp.json starts is there`, () => {
  assert.ok(!fs.readdirSync(PLUGIN_DIR).includes(OLD), `${PLUGIN} has no ${OLD} folder: claude.ai does not install a plugin with one (https://claude.com/docs/plugins/platform-support)`);
  const files = repoFiles();
  const hooks = Object.values(JSON.parse(read(`${PLUGIN}/hooks/hooks.json`)).hooks).flat().flatMap((group) => group.hooks);
  const servers = Object.values(JSON.parse(read(`${PLUGIN}/.mcp.json`)).mcpServers);
  const started = [...hooks.map((hook) => hook.command), ...servers.map((server) => [server.command, ...server.args].join(' '))];
  for (const command of started) {
    const file = /\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s"]+)/.exec(command)?.[1];
    assert.ok(file, `starts a file of the plugin: ${command}`);
    assert.ok(files.includes(`${PLUGIN}/${file}`), `${PLUGIN}/${file} is there, for: ${command}`);
  }
});

// ------------------------------------------------------------ the old folder

// The Orca plugin has a folder of the same name, with a server.js in it. So a
// short path counts only where this plugin must be meant: in its own folder and
// tests, and anywhere for a file name that the Orca plugin does not have. The
// same holds for the bare name with a word such as "folder" beside it: elsewhere
// it can be a general sentence. In this plugin's own texts, name the folder of
// the Orca plugin by its path. A slash behind the name is not needed: two texts
// without one had passed (2026-12-23).
const PATH_INTO_OLD = /([^\s'"`(]*?)(?<!\w)bin(?![\w-]|\.\w)(?:([\\/]+)([\w-]*))?/g;
const NAMED_FOLDER = /(?<![\w\\/.-])bin['"`*]*\s+(?:folder|directory|dir)\b|\b(?:folder|directory|dir)\s+(?:(?:named|called)\s+)?['"`*]*bin(?![\w\\/-]|\.\w)|\bin\s+`bin`(?!\s+(?:of|in)\s+`?package\.json)/;
const OLD_AS_ARGUMENT = /(?:claude-code['"`]|PLUGIN_DIR)\s*,\s*['"`]bin\b/;
const ONLY_HERE = ['chat', 'guard', 'prompt', 'stdin', 'waiter'];

function pointsToOld(file, line) {
  if (!line.includes('bin')) return false;
  if (OLD_AS_ARGUMENT.test(line)) return true;
  const own = file.startsWith(`${PLUGIN}/`) || file.startsWith('test/claude-code/');
  if (own && NAMED_FOLDER.test(line)) return true;
  return [...line.matchAll(PATH_INTO_OLD)].some(([, before, slash, name]) =>
    /(?:claude-code|CLAUDE_PLUGIN_ROOT\}?)[\\/]+$/.test(before)
    || ((before || slash) && /^(?:\.{1,2}[\\/])*$/.test(before) && (own || ONLY_HERE.includes(name))));
}

test('directory: nothing outside the archive points to the old folder of the plugin', () => {
  const found = repoFiles()
    .filter((file) => !file.startsWith('openspec/changes/archive/'))
    .flatMap((file) => read(file).split('\n').flatMap((line, i) => (pointsToOld(file, line) ? [`${file}:${i + 1}: ${line.trim().slice(0, 160)}`] : [])));
  assert.equal(found.length, 0, `${found.length} found:\n${found.join('\n')}\n`);
});

test('directory: the search for the old folder tells this plugin from the Orca plugin and from system folders', () => {
  const old = (...parts) => parts.join(['bin', ''].join('/'));
  const own = `${PLUGIN}/README.md`;
  for (const [file, line] of [
    ['docs/a.md', old(`see ${PLUGIN}/`, 'server.js')], ['docs/a.md', old('(Claude Code `', 'chat.js`)')], [own, old('(`', 'server.js`)')],
    ['test/claude-code/a.test.js', old("import '../", "x.js'")], ['a.json', old('"node \\"${CLAUDE_PLUGIN_ROOT}/', 'server.js\\""')],
    ['a.js', ["'claude-code', '", "')"].join('bin')],
    // With no slash behind it (2026-12-23: two such texts had passed).
    ['docs/design.md', `The entry points are in \`${PLUGIN}/${OLD}\`.`], ['docs/a.md', `see ${PLUGIN}/${OLD}`], ['a.json', `"\${CLAUDE_PLUGIN_ROOT}/${OLD}"`],
    [own, `the \`${OLD}\` folder of this plugin`], [own, `The ${OLD} directory holds the hooks`], [own, `the folder \`${OLD}\``],
    [own, `The programs are in \`${OLD}\`.`], [own, `[programs](./${OLD})`], ['test/claude-code/a.test.js', `// runs what is in the ${OLD} folder`],
    ['test/claude-code/a.test.js', `new URL('../../${PLUGIN}/${OLD}', here)`],
  ]) assert.ok(pointsToOld(file, line), `found in ${file}: ${line}`);
  for (const [file, line] of [
    ['docs/a.md', old('`', 'server.js` of Orca')], [own, old('plugins/orca/', 'server.js')], [own, old('#!/', 'sh')], [own, old('/usr/', 'env')],
    ['docs/a.md', old('`<plugin folder>/', 'server.js`')], [own, '`scripts/server.js`'], ['a.js', ["'orca', '", "')"].join('bin')],
    ['docs/design.md', `claude.ai does not install a plugin with a \`${OLD}/\` folder`], ['docs/a.md', `the \`${OLD}\` folder of a plugin`],
    ['docs/a.md', `plugins/orca/${OLD}`], [own, `the server in \`plugins/orca/${OLD}\`.`], [own, `the \`../orca/${OLD}\` folder`],
    [own, `the /usr/${OLD} folder`], [own, `PATH=/usr/${OLD}:/${OLD}`], [own, `"${OLD}": { "heyfleet": "core/cli.js" }`],
    [own, `the command in \`${OLD}\` of package.json`], [own, `the ${OLD}ary folder`], [own, `a folder ${OLD}aries`], [own, `./${OLD}.js`],
    ['docs/a.md', `${PLUGIN}/${OLD}ary`], ['docs/a.md', `${PLUGIN}/${OLD}.js`], ['test/claude-code/a.test.js', `for (const ${OLD} of ['chat'])`],
  ]) assert.ok(!pointsToOld(file, line), `passes in ${file}: ${line}`);
});

// ------------------------------------------------------------ the hosts

test('directory: network.hosts names the two hosts that the code calls and the four that gcloud reaches', () => {
  assert.deepEqual([...(manifest.network?.hosts ?? [])].sort(), [
    'dl.google.com', 'iamcredentials.googleapis.com', 'oauth2.googleapis.com', 'pubsub.googleapis.com', 'sts.googleapis.com', 'www.googleapis.com',
  ]);
});

// Every web address in the code counts as called, unless it stands in a comment
// or in one of these exact constant lines, which are never fetched (the token
// issuer comparison and the docs/agent-setup.md text returned by notSetUpText).
// Any other address fails here until its host is listed or someone looks at it.
const NOT_CALLED = [
  "export const GOOGLE_ISSUER = 'https://accounts.google.com';",
  "export const AGENT_SETUP_URL = 'https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md';",
];
const hostsIn = (text) => NOT_CALLED.reduce((out, line) => out.replace(line, ''), text).split('\n')
  .map((line) => line.replace(/(?:^|\s)\/\/\s.*$/, ''))
  .flatMap((line) => [...line.matchAll(/(?:https?|wss?):\/\/([^\s\/'"`?#]+)/g)].map((m) => m[1]));

test('directory: each host whose address stands in the code of the plugin is in network.hosts', () => {
  const found = repoFiles()
    .filter((file) => file.endsWith('.js') && (file.startsWith('core/') || file.startsWith(`${PLUGIN}/`)))
    .flatMap((file) => hostsIn(read(file)).map((host) => ({ file, host })));
  assert.ok(found.some(({ host }) => host === 'pubsub.googleapis.com'), 'the search finds the host of Pub/Sub');
  const listed = manifest.network?.hosts ?? [];
  const missing = found.filter(({ host }) => !listed.includes(host)).map(({ file, host }) => `${file}: ${host}`);
  assert.deepEqual(missing, [], 'the code holds an address whose host is not in network.hosts of the plugin manifest (and not in PRIVACY.md, perhaps)');
});
