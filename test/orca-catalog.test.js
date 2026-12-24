// Tests for orca-catalog.json, the file at the root of the repository that
// tells Orca's plugin directory where the Orca plugin is and which releases it
// has, and for the pages that say which name the plugin gets from there.
// Only files of this repository are read. No network, no orca command: whether
// a contentHash is the right one, only Orca can say.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from './core/helpers/procs.js';

const CATALOG = 'orca-catalog.json';
const MANIFEST = 'orca-plugin.json';
const PLUGIN_FOLDER = 'plugins/orca';
const OWNER = 'skillguild-ai';
const MAX_RELEASES = 32;
// The execution profiles that Orca's schema of a catalog knew on 2026-12-23.
const PROFILES = ['data', 'declarative', 'sandboxed-ui', 'trusted-worker'];

const readRepo = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const realManifest = JSON.parse(readRepo(`${PLUGIN_FOLDER}/${MANIFEST}`));
const packageVersion = JSON.parse(readRepo('package.json')).version;

function readCatalog() {
  assert.ok(fs.existsSync(path.join(repoRoot, CATALOG)), `${CATALOG} is not at the root of the repository`);
  return JSON.parse(readRepo(CATALOG));
}

// ============================================================ 1. The catalog

const show = (value) => JSON.stringify(value) ?? 'nothing';
const listOf = (value) => (Array.isArray(value) ? value : []);
const twice = (values) => [...new Set(values.filter((value, i) => value !== undefined && values.indexOf(value) !== i))];

const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const isVersion = (value) => typeof value === 'string' && VERSION.test(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isListOf = (value, isItem) => Array.isArray(value) && value.every(isItem);

// Below 0 when a is older than b, 0 when they are equal, above 0 when a is newer.
function compareVersions(a, b) {
  const [left, right] = [a, b].map((version) => version.split('.').map(Number));
  const at = left.findIndex((n, i) => n !== right[i]);
  return at === -1 ? 0 : left[at] - right[at];
}

// What is wrong with source.path: it must lead to the folder of the plugin with
// this id. Each part is looked up by its exact name, because a wrong capital
// letter works on a Mac and fails on Linux.
function pathProblem(folder, id) {
  if (typeof folder !== 'string' || folder === '') return `source.path is ${show(folder)}, not a folder`;
  const parts = folder.split('/');
  if (folder.includes('\\') || parts.some((part) => ['', '.', '..'].includes(part))) {
    return `source.path ${show(folder)} is not a plain path from the root with "/" between its parts`;
  }
  const entryIn = (dir, name) => fs.readdirSync(dir, { withFileTypes: true }).find((entry) => entry.name === name);
  let dir = repoRoot;
  for (const part of parts) {
    if (!entryIn(dir, part)?.isDirectory()) return `source.path ${show(folder)} is no folder of this repository`;
    dir = path.join(dir, part);
  }
  if (!entryIn(dir, MANIFEST)?.isFile()) return `source.path ${show(folder)} has no ${MANIFEST}`;
  let found;
  try {
    found = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
  } catch (err) {
    return `source.path ${show(folder)} has an ${MANIFEST} that cannot be read: ${err.message}`;
  }
  return found?.id === id ? null : `source.path ${show(folder)} holds the plugin ${show(found?.id)}, not ${show(id)}`;
}

// The name that Orca gives a contribution in a release entry, by its kind.
const CONTRIBUTION_NAME = { statusBarItems: (item) => item.text };

// Why the newest entry is not compared with the manifest, or null when it is.
// Only an entry with the version of the manifest is. Orca's directory shows the
// newest version tag by itself (seen on 2026-12-23), so the file gets no entry for
// each release, and an older newest entry is the usual case and no fault.
function whyNotCompared(catalog, manifest) {
  const version = listOf(listOf(catalog?.plugins)[0]?.releases)[0]?.version;
  if (version === manifest.version) return null;
  return `nothing compared: the newest entry of the catalog is ${show(version)} and the manifest is ${show(manifest.version)}; `
    + 'the file needs no entry for each release, because Orca\'s directory shows the newest version tag by itself';
}

// Everything that is wrong with a catalog, as a list of texts. The newest entry
// must fit the manifest when both have the same version. An older one is not
// compared: an entry names a commit, so it can only be written after that commit
// exists, and a change of the capabilities could otherwise never pass.
function catalogProblems(catalog, manifest, newestAllowed) {
  const problems = [];
  const must = (ok, problem) => { if (!ok) problems.push(problem); };
  const mustBe = (what, value, wanted) => must(value === wanted, `${what} is ${show(value)}, not ${show(wanted)}`);
  const mustHold = (what, values, wanted) => {
    const [have, want] = [values, wanted].map((list) => list.map(show).sort());
    must(have.join() === want.join(), `${what}: ${have.join(', ') || 'nothing'}; the manifest has: ${want.join(', ') || 'nothing'}`);
  };

  mustBe('catalogVersion', catalog?.catalogVersion, 2);
  must(isText(catalog?.name), 'the catalog has no name');
  mustBe('owner', catalog?.owner, OWNER);
  const plugins = listOf(catalog?.plugins);
  must(plugins.length === 1, `the catalog has ${plugins.length} plugins, not 1`);
  if (plugins.length === 0) return problems;

  const [plugin] = plugins;
  const source = plugin?.source;
  mustBe('the id of the plugin', plugin?.id, `${catalog.owner}.${manifest.id}`);
  mustBe('source.kind', source?.kind, 'git');
  mustBe('source.url without .git', typeof source?.url === 'string' ? source.url.replace(/\.git$/, '') : source?.url, manifest.repository);
  mustBe('source.ref', source?.ref, 'main');
  const wrongPath = pathProblem(source?.path, manifest.id);
  must(!wrongPath, wrongPath);

  const releases = listOf(plugin?.releases);
  must(releases.length >= 1 && releases.length <= MAX_RELEASES, `the plugin has ${releases.length} releases, not 1 to ${MAX_RELEASES}`);
  releases.forEach((release, i) => {
    const at = `releases[${i}]`;
    must(isVersion(release?.version), `${at}: version ${show(release?.version)} is not x.y.z`);
    must(/^[0-9a-f]{40}$/.test(release?.commit), `${at}: commit ${show(release?.commit)} is not 40 lower-case hex characters`);
    must(/^[0-9a-f]{64}$/.test(release?.contentHash), `${at}: contentHash ${show(release?.contentHash)} is not 64 lower-case hex characters`);
    must(PROFILES.includes(release?.execution), `${at}: execution ${show(release?.execution)} is none of ${PROFILES.join(', ')}`);
    must(isVersion(release?.minimumOrca), `${at}: minimumOrca ${show(release?.minimumOrca)} is not x.y.z`);
    must(isText(release?.name), `${at}: name ${show(release?.name)} is no text`);
    must(isListOf(release?.capabilities, isText), `${at}: capabilities ${show(release?.capabilities)} is not a list of texts`);
    must(isListOf(release?.contributes, (item) => isText(item?.kind) && isText(item?.name)),
      `${at}: contributes ${show(release?.contributes)} is not a list of {kind, name}`);
  });
  for (const field of ['version', 'commit']) {
    for (const value of twice(releases.map((release) => release?.[field]))) problems.push(`two releases have the ${field} ${show(value)}`);
  }
  const versions = releases.map((release) => release?.version).filter(isVersion);
  versions.forEach((version, i) => {
    must(i === 0 || compareVersions(version, versions[i - 1]) <= 0, `${version} stands after the older ${versions[i - 1]}: newest first`);
    must(compareVersions(version, newestAllowed) <= 0, `release ${version} is newer than package.json (${newestAllowed})`);
  });

  const [newest] = releases;
  if (!newest || whyNotCompared(catalog, manifest)) return problems;
  mustBe('newest release: execution', newest.execution, manifest.execution);
  mustBe('newest release: minimumOrca', newest.minimumOrca, manifest.engines.orca.replace(/^>=\s*/, ''));
  mustBe('newest release: name', newest.name, manifest.name);
  mustHold('newest release: capabilities', listOf(newest.capabilities), listOf(manifest.capabilities).map(({ kind }) => kind));
  const contributions = [];
  for (const [kind, items] of Object.entries(manifest.contributes ?? {})) {
    const nameOf = CONTRIBUTION_NAME[kind];
    must(nameOf, `this test does not know how Orca names a contribution of the kind ${show(kind)}: add it to CONTRIBUTION_NAME`);
    if (nameOf) contributions.push(...items.map((item) => [kind, nameOf(item)]));
  }
  mustHold('newest release: contributes', listOf(newest.contributes).map((item) => [item?.kind, item?.name]), contributions);
  return problems;
}

describe('the check of the catalog finds what is broken', () => {
  const hex = (n, length) => n.toString(16).padStart(length, '0');
  const release = (version, n, more = {}) => ({
    version,
    commit: hex(n, 40),
    contentHash: hex(n, 64),
    execution: 'trusted-worker',
    minimumOrca: '1.4.300',
    name: 'Sample',
    contributes: [{ kind: 'statusBarItems', name: 'one' }, { kind: 'statusBarItems', name: 'two' }],
    capabilities: ['workspace:read', 'terminal:send'],
    ...more,
  });

  // A made-up catalog and manifest for a package 0.10.1. The newest entry is
  // older, and would fit. Only the id, the repository and the folder are the
  // real ones, because the folder is looked up in this repository.
  const sample = () => ({
    manifest: {
      id: realManifest.id,
      name: 'Sample',
      version: '0.10.1',
      repository: realManifest.repository,
      execution: 'trusted-worker',
      engines: { orca: '>=1.4.300' },
      capabilities: [{ kind: 'terminal:send' }, { kind: 'workspace:read' }],
      contributes: { statusBarItems: [{ id: 'a', text: 'one', tooltip: 'x' }, { id: 'b', text: 'two' }] },
    },
    catalog: {
      catalogVersion: 2,
      name: 'Sample catalog',
      owner: OWNER,
      plugins: [{
        id: `${OWNER}.${realManifest.id}`,
        source: { kind: 'git', url: realManifest.repository, ref: 'main', path: PLUGIN_FOLDER },
        releases: [
          release('0.10.0', 3),
          release('0.9.0', 2),
          release('0.8.7', 1, { execution: 'declarative', minimumOrca: '1.3.0', name: 'Old', contributes: [], capabilities: [] }),
        ],
      }],
    },
  });

  // `change` breaks a copy of the sample; it gets the parts that a case needs.
  const problemsAfter = (change) => {
    const { catalog, manifest } = sample();
    const [plugin] = catalog.plugins;
    change({ catalog, manifest, plugin, source: plugin.source, releases: plugin.releases, newest: plugin.releases[0] });
    return catalogProblems(catalog, manifest, '0.10.1');
  };
  // The same change, with a newest entry that has the version of the manifest.
  const current = (change) => (parts) => {
    parts.newest.version = parts.manifest.version;
    change(parts);
  };
  const otherCapabilities = ({ newest }) => { newest.capabilities = ['workspace:read', 'agent:read']; };
  const many = (count) => Array.from({ length: count }, (_, i) => release(`0.9.${count - i}`, i + 1));

  for (const [name, change] of [
    ['a newest release that is older than the package', () => {}],
    ['a newest release with the version of the manifest that fits it, and an old one that does not', current(() => {})],
    ['an older newest release with other capabilities', otherCapabilities],
    ['an older newest release with nothing as in the manifest', ({ newest }) => {
      Object.assign(newest, { execution: 'data', minimumOrca: '1.5.0', name: 'Other', capabilities: [], contributes: [{ kind: 'themes', name: 'Dusk' }] });
    }],
    ['an older newest release and a manifest with a kind of contribution that is new here', ({ manifest }) => { manifest.contributes.commands = [{ id: 'c' }]; }],
    ['one release', ({ releases }) => { releases.length = 1; }],
    ['32 releases', ({ plugin }) => { plugin.releases = many(32); }],
    ['an address that ends in .git', ({ source }) => { source.url += '.git'; }],
    ['capabilities and contributions in another order', current(({ newest }) => { newest.capabilities.reverse(); newest.contributes.reverse(); })],
  ]) {
    test(`accepts: ${name}`, () => assert.deepEqual(problemsAfter(change), []));
  }

  // Each copy has one fault, and the check must name that one and no other.
  for (const [name, change, problem] of [
    ['another catalogVersion', ({ catalog }) => { catalog.catalogVersion = 1; }, 'catalogVersion is 1'],
    ['an empty name', ({ catalog }) => { catalog.name = ' '; }, 'the catalog has no name'],
    ['another owner', ({ catalog, plugin }) => { catalog.owner = 'other'; plugin.id = `other.${realManifest.id}`; }, 'owner is "other"'],
    ['no plugin', ({ catalog }) => { catalog.plugins = []; }, '0 plugins'],
    ['two plugins', ({ catalog, plugin }) => { catalog.plugins.push(structuredClone(plugin)); }, '2 plugins'],

    ['an id without the owner', ({ plugin }) => { plugin.id = realManifest.id; }, 'the id of the plugin is'],
    ['the name of a local install as id', ({ plugin }) => { plugin.id = `local.${realManifest.id}`; }, 'the id of the plugin is'],
    ['another kind of source', ({ source }) => { source.kind = 'folder'; }, 'source.kind is "folder"'],
    ['another repository', ({ source }) => { source.url += '-old'; }, 'source.url'],
    ['no address', ({ source }) => { delete source.url; }, 'source.url'],
    ['another branch', ({ source }) => { source.ref = 'next'; }, 'source.ref is "next"'],

    ['no path', ({ source }) => { delete source.path; }, 'source.path is nothing'],
    ['a path to a folder that is not there', ({ source }) => { source.path = 'plugins/missing'; }, 'is no folder of this repository'],
    ['a path with a wrong capital letter', ({ source }) => { source.path = 'plugins/Orca'; }, 'is no folder of this repository'],
    ['a path to the manifest itself', ({ source }) => { source.path += `/${MANIFEST}`; }, 'is no folder of this repository'],
    ['a path to the folder above', ({ source }) => { source.path = 'plugins'; }, `has no ${MANIFEST}`],
    ['a path to another plugin', ({ source }) => { source.path = 'plugins/codex'; }, `has no ${MANIFEST}`],
    ['a path that starts with /', ({ source }) => { source.path = `/${source.path}`; }, 'not a plain path'],
    ['a path that ends with /', ({ source }) => { source.path += '/'; }, 'not a plain path'],
    ['a path that starts with ./', ({ source }) => { source.path = `./${source.path}`; }, 'not a plain path'],
    ['a path with ..', ({ source }) => { source.path = `docs/../${source.path}`; }, 'not a plain path'],
    ['a path with backslashes', ({ source }) => { source.path = source.path.replaceAll('/', '\\'); }, 'not a plain path'],

    ['no release', ({ plugin }) => { plugin.releases = []; }, '0 releases'],
    ['33 releases', ({ plugin }) => { plugin.releases = many(33); }, '33 releases'],
    ['a version with two numbers', ({ releases }) => { releases[2].version = '0.8'; }, 'releases[2]: version "0.8"'],
    ['a version with a v', ({ newest }) => { newest.version = 'v0.10.0'; }, 'releases[0]: version "v0.10.0"'],
    ['a version with a suffix', ({ newest }) => { newest.version = '0.10.0-beta.1'; }, 'releases[0]: version'],
    ['a short commit', ({ newest }) => { newest.commit = newest.commit.slice(0, 7); }, 'releases[0]: commit'],
    ['a commit of 41 characters', ({ releases }) => { releases[1].commit += '0'; }, 'releases[1]: commit'],
    ['a commit in capital letters', ({ newest }) => { newest.commit = 'A'.repeat(40); }, 'releases[0]: commit'],
    ['a short contentHash', ({ releases }) => { releases[1].contentHash = hex(2, 63); }, 'releases[1]: contentHash'],
    ['no contentHash', ({ newest }) => { delete newest.contentHash; }, 'releases[0]: contentHash nothing'],
    ['a version twice', ({ releases }) => { releases[1].version = '0.10.0'; }, 'two releases have the version "0.10.0"'],
    ['a commit twice', ({ releases }) => { releases[2].commit = releases[1].commit; }, 'two releases have the commit'],
    ['the oldest release before the middle one', ({ releases }) => { releases.push(releases.splice(1, 1)[0]); }, '0.9.0 stands after the older 0.8.7'],
    ['a version newer than package.json', ({ newest }) => { newest.version = '0.10.2'; }, 'release 0.10.2 is newer than package.json (0.10.1)'],

    // The shape, in every entry: these are older than the manifest.
    ['an execution profile that Orca does not have', ({ releases }) => { releases[2].execution = 'worker'; }, 'releases[2]: execution "worker" is none of'],
    ['no execution profile', ({ newest }) => { delete newest.execution; }, 'releases[0]: execution nothing'],
    ['a minimumOrca with >=', ({ newest }) => { newest.minimumOrca = '>=1.4.300'; }, 'releases[0]: minimumOrca ">=1.4.300" is not x.y.z'],
    ['no minimumOrca', ({ releases }) => { delete releases[1].minimumOrca; }, 'releases[1]: minimumOrca nothing'],
    ['no plugin name', ({ releases }) => { releases[1].name = ''; }, 'releases[1]: name ""'],
    ['no capabilities', ({ newest }) => { delete newest.capabilities; }, 'releases[0]: capabilities nothing'],
    ['capabilities written as in a manifest', ({ releases }) => { releases[2].capabilities = [{ kind: 'terminal:send' }]; }, 'releases[2]: capabilities'],
    ['no contributes', ({ releases }) => { delete releases[2].contributes; }, 'releases[2]: contributes nothing'],
    ['contributes written as in a manifest', ({ newest }) => { newest.contributes = { statusBarItems: [] }; }, 'releases[0]: contributes'],
    ['a contribution without a name', ({ releases }) => { delete releases[1].contributes[1].name; }, 'releases[1]: contributes'],
    ['a contribution without a kind', ({ releases }) => { delete releases[1].contributes[0].kind; }, 'releases[1]: contributes'],

    // The fit, in a newest entry with the version of the manifest.
    ['another execution profile', current(({ newest }) => { newest.execution = 'declarative'; }), 'newest release: execution'],
    ['an older minimumOrca', current(({ newest }) => { newest.minimumOrca = '1.4.299'; }), 'newest release: minimumOrca is "1.4.299", not "1.4.300"'],
    ['another plugin name', current(({ newest }) => { newest.name = 'Other'; }), 'newest release: name'],
    ['other capabilities', current(otherCapabilities), 'newest release: capabilities'],
    ['a missing capability', current(({ newest }) => { newest.capabilities.pop(); }), 'newest release: capabilities'],
    ['a capability too many', current(({ newest }) => { newest.capabilities.push('agent:read'); }), 'newest release: capabilities'],
    ['an empty list of capabilities', current(({ newest }) => { newest.capabilities = []; }), 'newest release: capabilities: nothing'],
    ['a missing contribution', current(({ newest }) => { newest.contributes.pop(); }), 'newest release: contributes'],
    ['a contribution named by its id', current(({ newest }) => { newest.contributes[0].name = 'a'; }), 'newest release: contributes'],
    ['a contribution of another kind', current(({ newest }) => { newest.contributes[0].kind = 'commands'; }), 'newest release: contributes'],
    ['a manifest that needs a newer Orca', current(({ manifest }) => { manifest.engines.orca = '>=1.5.0'; }), 'not "1.5.0"'],
    ['a manifest with a new capability', current(({ manifest }) => { manifest.capabilities.push({ kind: 'agent:read' }); }), 'newest release: capabilities'],
    ['a manifest with a kind of contribution that is new here', current(({ manifest }) => { manifest.contributes.commands = [{ id: 'c' }]; }), 'the kind "commands"'],
  ]) {
    test(`finds: ${name}`, () => {
      const problems = problemsAfter(change);
      assert.equal(problems.length, 1, problems.join('\n') || 'nothing found');
      assert.ok(problems[0].includes(problem), problems[0]);
    });
  }

  test('finds: the newest release at the end of the list', () => {
    const problems = problemsAfter(({ releases }) => releases.reverse());
    assert.ok(problems.some((problem) => problem.includes('0.10.0 stands after the older 0.9.0')), problems.join('\n') || 'nothing found');
  });

  test('it says why it compared nothing, and only then', () => {
    const { catalog, manifest } = sample();
    const why = whyNotCompared(catalog, manifest);
    for (const part of ['nothing compared', '"0.10.0"', '"0.10.1"']) assert.ok(why?.includes(part), `${part}: ${why}`);
    catalog.plugins[0].releases[0].version = manifest.version;
    assert.equal(whyNotCompared(catalog, manifest), null);
  });

  test('a catalog that is no object, or has no parts, gives problems and no crash', () => {
    const { manifest } = sample();
    for (const broken of [null, [], 'x', {}, { plugins: {} }, { plugins: [null] }, { plugins: [{ releases: [null] }] }]) {
      assert.notDeepEqual(catalogProblems(broken, manifest, '0.10.1'), [], show(broken));
    }
  });
});

describe(`${CATALOG} of this repository`, () => {
  test('it lists the Orca plugin, and its releases have nothing wrong', () => {
    assert.deepEqual(catalogProblems(readCatalog(), realManifest, packageVersion), []);
  });

  // Skipped with the reason when there is nothing to compare: the test above is
  // green then too, and would not say so (2026-12-24).
  test('its newest release fits the manifest of the same version', (t) => {
    const catalog = readCatalog();
    const why = whyNotCompared(catalog, realManifest);
    if (why) return t.skip(why);
    assert.deepEqual(catalogProblems(catalog, realManifest, packageVersion), []);
  });
});

// ============================================================ 2. The pages

// Blanks the comments. The spaces keep the text before and after a comment apart,
// so that the two cannot join into a new comment. Line numbers stay the same.
const withoutComments = (text) => text.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));

// The lines of a Markdown text, each with whether it is code in a fence.
function linesOf(text) {
  let fence = null;
  return withoutComments(text).split('\n').map((line) => {
    const mark = line.match(/^[\s>]*(`{3,}|~{3,})/)?.[1];
    if (!mark) return { line, code: fence !== null };
    if (!fence) fence = mark;
    else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null;
    return { line: '', code: false };
  });
}

// The lines under the heading with this title, up to the next heading of the
// same or a higher level. A comment line in a fence is no heading.
function sectionOf(text, title) {
  const lines = linesOf(text);
  const levelOf = ({ line, code }) => (code ? 0 : line.match(/^(#{1,6})\s/)?.[1].length ?? 0);
  const start = lines.findIndex((l) => levelOf(l) && l.line.replace(/^#+\s+|\s+#*\s*$/g, '') === title);
  assert.notEqual(start, -1, `there is no section "${title}"`);
  const level = levelOf(lines[start]);
  const length = lines.slice(start + 1).findIndex((l) => levelOf(l) && levelOf(l) <= level);
  return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length);
}

const textOf = (lines) => lines.map(({ line }) => line).join('\n');

// The name as a whole: not as a part of a longer name.
const names = (text, name) => new RegExp(`(?<![\\w./-])${RegExp.escape(name)}(?![\\w/-]|\\.\\w)`).test(text);

// A command counts as a whole line of a fence or as a whole code span.
function hasCommand(lines, command) {
  const fenced = lines.filter(({ code }) => code).map(({ line }) => line.replace(/\s#.*$/, ''));
  const spans = [...textOf(lines.filter(({ code }) => !code)).matchAll(/(`+)([^`]+)\1/g)].map((m) => m[2]);
  return [...fenced, ...spans].some((text) => text.trim().replace(/\s+/g, ' ') === command);
}

describe('the check of the pages finds a name and a command only where they are', () => {
  const page = [
    '# Page', '', '## First', 'Take `owner.tool`.', '```sh', '# a comment', 'app install owner.tool   # from the list', '```',
    '### Part of first', 'Use `app remove owner.tool`.', '', '## Second', 'Take owner.tool-kit or my-owner.tool or owner/tool.',
    '<!-- owner.tool -->', '```sh', 'app install owner.tool --yes', '```',
  ].join('\n');

  test('a section ends at the next heading of its level', () => {
    const first = textOf(sectionOf(page, 'First'));
    assert.ok(first.includes('# a comment') && first.includes('Use `app remove'), first);
    assert.ok(!first.includes('owner.tool-kit'), first);
    assert.throws(() => sectionOf(page, 'a comment'), /no section "a comment"/);
    assert.throws(() => sectionOf(page, 'Third'), /no section "Third"/);
  });

  test('a name counts only as a whole, and not in a comment', () => {
    assert.ok(names(textOf(sectionOf(page, 'First')), 'owner.tool'));
    assert.ok(names('It is owner.tool.', 'owner.tool'), 'at the end of a sentence');
    const second = textOf(sectionOf(page, 'Second').filter(({ code }) => !code));
    assert.ok(!names(second, 'owner.tool'), second);
  });

  // What GitHub shows for these texts was checked on 2026-12-23.
  test('a comment hides only its own text, and what is left makes no new comment or heading', () => {
    const shown = (text) => textOf(linesOf(text));
    assert.ok(names(shown('Take <!<!-- x -->-- owner.tool --> here'), 'owner.tool'), 'a name beside a comment');
    assert.ok(!names(shown('Take <!-- one\nowner.tool\ntwo --> here'), 'owner.tool'), 'a name in a comment of three lines');
    assert.throws(() => sectionOf('<!-- x -->## Third', 'Third'), /no section "Third"/);
  });

  test('a command counts only as a whole', () => {
    assert.ok(hasCommand(sectionOf(page, 'First'), 'app install owner.tool'), 'in a fence');
    assert.ok(hasCommand(sectionOf(page, 'First'), 'app remove owner.tool'), 'in a code span');
    assert.ok(!hasCommand(sectionOf(page, 'Second'), 'app install owner.tool'), 'with an option');
  });
});

describe('the pages name the plugin for both ways to install it', () => {
  const README = `${PLUGIN_FOLDER}/README.md`;
  const GUIDE = 'docs/agent-setup.md';
  // Orca puts "local." in front for an install from a folder. The other name is
  // the id in the catalog. While there is no catalog, it is the id that the
  // catalog must have, so that each test here fails for its own reason.
  const localName = `local.${realManifest.id}`;
  const inCatalog = fs.existsSync(path.join(repoRoot, CATALOG)) ? readCatalog().plugins?.[0]?.id : null;
  const catalogName = inCatalog ?? `${OWNER}.${realManifest.id}`;
  const missing = (text) => [localName, catalogName].filter((name) => !names(text, name));

  for (const rel of [README, GUIDE]) {
    test(`${rel} has both names`, () => {
      assert.deepEqual(missing(textOf(linesOf(readRepo(rel)))), [], 'the names that are missing');
    });
  }

  test(`${README}, "Install the plugin", has the command for an install from the directory`, () => {
    const command = `orca plugin install ${catalogName}`;
    assert.ok(hasCommand(sectionOf(readRepo(README), 'Install the plugin'), command), `the command is missing: ${command}`);
  });

  for (const title of ['Update', 'Remove']) {
    test(`${README}, "${title}", has both names`, () => {
      assert.deepEqual(missing(textOf(sectionOf(readRepo(README), title))), [], 'the names that are missing');
    });
  }
});
