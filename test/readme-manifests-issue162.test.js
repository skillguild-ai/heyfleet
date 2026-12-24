// Tests that the READMEs let a stranger
// install and use heyfleet: the package and manifest fields, the build that
// keeps them, and the links in the READMEs. Written from the public
// interface of scripts/build.js only. No network.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { build } from '../scripts/build.js';
import { repoRoot, scratch } from './core/helpers/procs.js';

const REPO_URL = 'https://github.com/skillguild-ai/heyfleet';
const MANIFESTS = [
  'plugins/claude-code/.claude-plugin/plugin.json',
  'plugins/codex/plugin.json',
  'plugins/copilot/plugin.json',
  'plugins/antigravity/plugin.json',
  'plugins/orca/orca-plugin.json',
];

const readRepo = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

// ============================================================ 1. Fields

describe('package.json and the five plugin manifests say where the project lives', () => {
  test('package.json has homepage, bugs.url and keywords', () => {
    const pkg = JSON.parse(readRepo('package.json'));
    assert.equal(pkg.homepage, `${REPO_URL}#readme`, 'homepage');
    assert.equal(typeof pkg.bugs, 'object', 'bugs is an object');
    assert.equal(pkg.bugs?.url, `${REPO_URL}/issues`, 'bugs.url');
    assert.ok(Array.isArray(pkg.keywords), 'keywords is an array');
    for (const word of pkg.keywords) {
      assert.equal(typeof word, 'string', `keyword ${JSON.stringify(word)} is a string`);
      assert.notEqual(word.trim(), '', 'no keyword is empty');
    }
    assert.equal(new Set(pkg.keywords).size, pkg.keywords.length, 'keywords are distinct');
    assert.ok(pkg.keywords.includes('heyfleet'), 'keywords include heyfleet');
  });

  for (const rel of MANIFESTS) {
    test(`${rel} has homepage and repository as plain strings`, () => {
      const manifest = JSON.parse(readRepo(rel));
      assert.equal(manifest.homepage, REPO_URL, 'homepage');
      assert.equal(manifest.repository, REPO_URL, 'repository');
    });
  }
});

// What a stranger reads before the install, from 2026-12-23: which apps talk to
// each other, where the plugin is on, and what leaves the computer.
describe('the texts that a stranger reads first', () => {
  test('the Claude Code marketplace names the five apps, and says in a sentence of its own that the plugin is on only in the Claude desktop app', () => {
    const { description } = JSON.parse(readRepo('.claude-plugin/marketplace.json')).plugins[0];
    for (const app of ['Claude Code', 'Codex', 'Orca', 'Antigravity', 'GitHub Copilot']) {
      assert.ok(description.includes(app), `${app} is missing: ${description}`);
    }
    const sentences = description.split(/(?<=[.!?])\s+/);
    const own = sentences.filter((s) => /\bonly\b/i.test(s) && s.includes('Claude desktop app'));
    assert.equal(own.length, 1, `one sentence on the Claude desktop app: ${description}`);
    assert.doesNotMatch(own[0], /[()]|Codex|Orca|Antigravity|Copilot/, 'the sentence is about that alone');
  });

  test('the page of each plugin links to the page on privacy', () => {
    const without = ['orca', 'copilot', 'codex', 'antigravity', 'claude-code'].map((name) => `plugins/${name}/README.md`)
      .filter((rel) => !readRepo(rel).includes(`](${REPO_URL}/blob/main/PRIVACY.md)`));
    assert.deepEqual(without, []);
  });

  test('no text of the Orca manifest says "on your Mac": Orca runs on other computers too', () => {
    assert.doesNotMatch(readRepo('plugins/orca/orca-plugin.json'), /on your Mac/i);
  });
});

// ============================================================ 2. Build

// A root for build() that holds the real package.json and the real manifests,
// byte for byte except for the two versions given. Returns the manifest texts.
function makeBuildRoot(dir, { packageVersion, manifestVersion }) {
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  put('package.json', withVersion('package.json', readRepo('package.json'), packageVersion));
  put('core/index.js', 'export const core = 1;\n');
  const written = {};
  for (const rel of MANIFESTS) {
    written[rel] = withVersion(rel, readRepo(rel), manifestVersion);
    put(rel, written[rel]);
  }
  return written;
}

// The same text with another top-level version, and nothing else changed.
function withVersion(rel, text, version) {
  const old = JSON.parse(text).version;
  const next = text.replace(`"version": ${JSON.stringify(old)}`, `"version": ${JSON.stringify(version)}`);
  assert.equal(JSON.parse(next).version, version, `${rel}: the fixture has version ${version}`);
  return next;
}

describe('npm run build keeps the new fields', () => {
  for (const [name, manifestVersion] of [
    ['when it changes the version, only the version changes', '0.0.1'],
    ['when the version is right already, nothing changes', '98.7.6'],
  ]) {
    test(name, (t) => {
      const { dir } = scratch(t, 'issue162-');
      const before = makeBuildRoot(dir, { packageVersion: '98.7.6', manifestVersion });
      const packageBefore = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');

      build(dir);

      assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), packageBefore, 'package.json is untouched');
      for (const rel of MANIFESTS) {
        const text = fs.readFileSync(path.join(dir, rel), 'utf8');
        const manifest = JSON.parse(text);
        assert.equal(manifest.version, '98.7.6', `${rel}: version`);
        assert.equal(manifest.homepage, REPO_URL, `${rel}: homepage`);
        assert.equal(manifest.repository, REPO_URL, `${rel}: repository`);
        assert.equal(text, withVersion(rel, before[rel], '98.7.6'), `${rel}: only the version may differ`);
        assert.equal(text, `${JSON.stringify(manifest, null, 2)}\n`, `${rel}: 2-space JSON with a final newline`);
      }
    });
  }
});

// ============================================================ 3. Links

const blank = (text) => text.replace(/[^\n]/g, ' ');

// Blanks fenced code blocks, line by line. Line numbers stay the same.
function maskFences(text) {
  let fence = null;
  return text.split('\n').map((line) => {
    if (fence) {
      const close = line.match(/^[\s>]*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      return '';
    }
    const open = line.match(/^(?:\s|>|[-*+]\s|\d+[.)]\s)*(`{3,}(?!.*`)|~{3,})/);
    if (!open) return line;
    fence = open[1];
    return '';
  }).join('\n');
}

// A code span: a run of backticks up to the next run of the same length, in one paragraph.
const CODE_SPAN = /(?<![\\`])(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?)(?<!`)\1(?!`)/g;

// Blanks everything that GitHub does not read as Markdown: fences, code spans, comments.
const maskCode = (text) => maskFences(text).replace(CODE_SPAN, blank).replace(/<!--[\s\S]*?-->/g, blank);

// GitHub's slug of one heading: its shown text in lower case, without
// punctuation other than - and _, and each space as a hyphen. An HTML tag
// becomes \u0001 first, so that the text on its two sides cannot join into a new
// tag; the last line takes that mark out with the punctuation.
function slugOf(heading) {
  const spans = [];
  const shown = heading
    .replace(CODE_SPAN, (_, ticks, code) => `\u0000${spans.push(code) - 1}\u0000`)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, '\u0001')
    .replace(/&(?:[a-z]+|#\d+);/gi, '')
    .replace(/(?<![\p{L}\p{N}_\\])(_{1,3})(?=\S)(.*?\S)\1(?![\p{L}\p{N}_])/gu, '$2')
    .replace(/\u0000(\d+)\u0000/g, (_, n) => spans[n]);
  return shown.trim().toLowerCase().replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\- ]/gu, '').replaceAll(' ', '-');
}

// The anchors of a Markdown text; a repeated heading gets -1, -2 and so on.
function anchorsOf(text) {
  const raw = maskFences(text).split('\n');
  const masked = maskCode(text).split('\n');
  const anchors = new Set();
  const add = (heading) => {
    const slug = slugOf(heading);
    let anchor = slug;
    for (let n = 1; anchors.has(anchor); n++) anchor = `${slug}-${n}`;
    anchors.add(anchor);
  };
  raw.forEach((line, i) => {
    if (masked[i].trim() === '' && !/^ {0,3}`/.test(line)) return; // in a comment
    const atx = line.match(/^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/);
    if (atx) add(atx[1]);
    else if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(raw[i + 1] ?? '') && !/^\s*(?:[-*+>|#]|\d+[.)]\s)/.test(line)) add(line);
  });
  return anchors;
}

// Every link target in a Markdown text, with its line: inline links and
// images, reference definitions, HTML href and src, and addresses of this
// repo's files that stand in the text as they are.
function linksOf(text) {
  const links = [];
  let rest = maskCode(text);
  const take = (pattern) => {
    rest = rest.replace(pattern, (match, ...args) => {
      const offset = args.find((arg) => typeof arg === 'number');
      const target = args.slice(0, args.indexOf(offset)).find((arg) => arg !== undefined) ?? '';
      links.push({ target, line: rest.slice(0, offset).split('\n').length });
      return blank(match);
    });
  };
  const title = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))`;
  const bare = String.raw`(?:[^\s()\\<]|\\.|\((?:[^\s()\\]|\\.)*\))(?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))*`;
  take(new RegExp(String.raw`(?<!\\)\]\(\s*(?:<([^<>\n]*)>|(${bare}))?(?:\s+${title})?\s*\)`, 'g'));
  take(/^[ \t>]*\[(?!\^)(?:[^\]\\]|\\.)+\]:[ \t]*\n?[ \t]*(?:<([^<>\n]*)>|(\S+))/gm);
  take(/<(?:a|img)\b[^>]*?\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi);
  take(new RegExp(String.raw`(${REPO_URL}/(?:blob|tree)/main/[^\s<>()"'\]|]*[^\s<>()"'\]|.,;:!?*])`, 'g'));
  return links.sort((a, b) => a.line - b.line);
}

// What is wrong with the links of one Markdown file. `files` maps each path in
// the repo (forward slashes, exact case) to a function that gives its text.
function brokenLinks(file, files) {
  const folders = new Set(['.']);
  for (const name of files.keys()) {
    for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) folders.add(dir);
  }
  const problemWith = (target) => {
    const plain = target.replace(/\\([!-/:-@[-`{-~])/g, '$1').replaceAll('&amp;', '&');
    const onGitHub = plain.match(new RegExp(`^${REPO_URL}/(?:blob|tree)/main(?:/|(?=[?#]|$))(.*)$`, 'i'));
    if (!onGitHub && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(plain)) return null; // another site
    const [, rawPath, rawAnchor] = (onGitHub ? onGitHub[1] : plain).match(/^([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/s);
    let wanted;
    let anchor;
    try {
      wanted = decodeURIComponent(rawPath);
      anchor = decodeURIComponent(rawAnchor ?? '');
    } catch {
      return 'is not a valid address';
    }
    let found = file;
    if (onGitHub || wanted !== '') {
      const from = onGitHub || wanted.startsWith('/') ? '.' : path.posix.dirname(file);
      const full = path.posix.join(from, wanted);
      if (full === '..' || full.startsWith('../')) return 'leads out of the repo';
      found = full.replace(/^\/+|\/+$/g, '') || '.';
      if (!folders.has(found) && !(files.has(found) && !full.endsWith('/'))) return `no ${found} in the repo`;
      if (folders.has(found)) found = path.posix.join(found, 'README.md'); // the page GitHub shows for a folder
    }
    if (anchor === '' || !/\.(?:md|markdown)$/i.test(found) || !files.has(found)) return null;
    return anchorsOf(files.get(found)()).has(anchor) ? null : `no heading #${anchor} in ${found}`;
  };
  return linksOf(files.get(file)()).flatMap(({ target, line }) => {
    const problem = problemWith(target);
    return problem ? [`${file}:${line}: ${target}: ${problem}`] : [];
  });
}

// The files of this repo as git sees them: tracked, or new and not ignored.
// A copy of the repo without its own .git gives all files but the usual ignored ones.
function repoFiles() {
  let names;
  if (fs.existsSync(path.join(repoRoot, '.git'))) {
    const res = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 26 });
    assert.equal(res.status, 0, `git ls-files: ${res.error?.message ?? res.stderr}`);
    names = res.stdout.split('\0').filter((name) => name && fs.existsSync(path.join(repoRoot, name)));
  } else {
    names = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
        if (['node_modules', '.tmp', '.git'].includes(entry.name)) continue;
        const name = path.posix.join(dir, entry.name);
        if (entry.isDirectory()) walk(name);
        else names.push(name);
      }
    };
    walk('.');
  }
  return new Map(names.map((name) => [name, () => readRepo(name)]));
}

const sample = (texts) => new Map(Object.entries(texts).map(([name, text]) => [name, () => text]));

describe('the link checker finds what is broken and leaves the rest', () => {
  const guide = ['# Guide', '', '## Set up & install', '', '## Again', '## Again', '', '```sh', '# not a heading', '```', ''].join('\n');

  test('a small text: a broken link and a broken anchor are found, a link in a code fence is ignored', () => {
    const files = sample({
      'docs/guide.md': guide,
      'README.md': [
        '# Sample',
        '[good](docs/guide.md) and [good anchor](docs/guide.md#set-up--install)',
        '[broken link](docs/missing.md)',
        '[broken anchor](docs/guide.md#no-such-part)',
        '```md',
        '[in a fence](docs/in-a-fence.md)',
        '```',
        'Code: `[in a span](docs/in-a-span.md)`.',
        '[last](docs/last.md)',
      ].join('\n'),
    });
    assert.deepEqual(brokenLinks('README.md', files), [
      'README.md:3: docs/missing.md: no docs/missing.md in the repo',
      'README.md:4: docs/guide.md#no-such-part: no heading #no-such-part in docs/guide.md',
      'README.md:9: docs/last.md: no docs/last.md in the repo',
    ]);
  });

  // One link each, in plugins/x/README.md. `broken` is what the message must say.
  for (const [name, text, broken] of [
    ['a relative path up', '[a](../../docs/guide.md)', null],
    ['a path that only exists from the root', '[a](docs/guide.md)', 'no plugins/x/docs/guide.md'],
    ['a path from the repo root', '[a](/docs/guide.md)', null],
    ['a folder', '[a](../../docs/)', null],
    ['a path out of the repo', '[a](../../../other/README.md)', 'out of the repo'],
    ['a wrong capital letter', '[a](../../docs/Guide.md)', 'no docs/Guide.md'],
    ['a title', '[a](missing.md "A title")', 'no plugins/x/missing.md'],
    ['a good link with a title', '[a](../../docs/guide.md "A title")', null],
    ['angle brackets and a space', '[a](<my file.md>)', 'no plugins/x/my file.md'],
    ['an encoded space', '[a](my%20file.md)', 'no plugins/x/my file.md'],
    ['an image', '![a](shot.png)', 'no plugins/x/shot.png'],
    ['the link around an image', '[![a](https://example.com/a.png)](missing.md)', 'no plugins/x/missing.md'],
    ['the image in a link', '[![a](shot.png)](https://example.com/)', 'no plugins/x/shot.png'],
    ['a code span as link text', '[`a`](missing.md)', 'no plugins/x/missing.md'],
    ['a reference definition', 'See [a][id].\n\n[id]: missing.md "T"', 'no plugins/x/missing.md'],
    ['a good reference definition', 'See [a][id].\n\n[id]: ../../docs/guide.md#guide', null],
    ['an HTML image', '<img alt="a" src="shot.png">', 'no plugins/x/shot.png'],
    ['a good in-page anchor', '# Top part\n[a](#top-part)', null],
    ['a broken in-page anchor', '# Top part\n[a](#top)', 'no heading #top in plugins/x/README.md'],
    ['a comment line in a fence is no heading', '[a](../../docs/guide.md#not-a-heading)', 'no heading #not-a-heading'],
    ['the second of two equal headings', '[a](../../docs/guide.md#again-1)', null],
    ['a third equal heading that is not there', '[a](../../docs/guide.md#again-2)', 'no heading #again-2'],
    ['an anchor to the README of a folder', '[a](../../docs/#guide)', null],
    ['a good link to this repo on GitHub', `[a](${REPO_URL}/blob/main/docs/guide.md#guide)`, null],
    ['a broken link to this repo on GitHub', `[a](${REPO_URL}/blob/main/docs/missing.md)`, 'no docs/missing.md'],
    ['a broken folder of this repo on GitHub', `[a](${REPO_URL}/tree/main/missing)`, 'no missing in the repo'],
    ['a broken anchor of this repo on GitHub', `[a](${REPO_URL}/blob/main/docs/guide.md#nope)`, 'no heading #nope'],
    ['a bare address of this repo on GitHub', `See ${REPO_URL}/blob/main/docs/missing.md.`, 'no docs/missing.md in'],
    ['a good bare address with a full stop', `See ${REPO_URL}/blob/main/docs/guide.md.`, null],
    ['another page of this repo on GitHub', `[a](${REPO_URL}/issues)`, null],
    ['another site', '[a](https://example.com/missing.md#x) <mailto:a@example.com>', null],
    ['a tilde fence with a shorter fence in it', '~~~~\n~~~\n[a](missing.md)\n~~~~', null],
    ['a fence in a list', '1. Do:\n\n   ```sh\n   [a](missing.md)\n   ```', null],
    ['a link after a fence in a list', '1. Do:\n\n   ```sh\n   x\n   ```\n\n   [a](missing.md)', 'no plugins/x/missing.md'],
    ['a code span with two backticks', '``a ` [a](missing.md)``', null],
    ['a link between two code spans', '`a` [a](missing.md) `b`', 'no plugins/x/missing.md'],
    ['an HTML comment', '<!-- [a](missing.md) -->', null],
  ]) {
    test(`${broken ? 'finds' : 'accepts'}: ${name}`, () => {
      const found = brokenLinks('plugins/x/README.md', sample({ 'docs/guide.md': guide, 'plugins/x/README.md': text }));
      assert.equal(found.length, broken ? 1 : 0, found.join('\n') || 'nothing found');
      if (broken) assert.ok(found[0].includes(broken), found[0]);
    });
  }

  test('anchors follow the slug rule of GitHub', () => {
    for (const [heading, anchor] of [
      ['## Install, test, remove (needs a yes; task 16.2)', 'install-test-remove-needs-a-yes-task-162'],
      ['## The `npm run build` step', 'the-npm-run-build-step'],
      ['## `heyfleet setup`', 'heyfleet-setup'],
      ['## Read [the guide](docs/guide.md) first', 'read-the-guide-first'],
      ['## **Bold** and _slanted_ and snake_case', 'bold-and-slanted-and-snake_case'],
      ["## What's next? ##", 'whats-next'],
      ['## Step 1 - Google', 'step-1---google'],
      ['Underlined\n==========', 'underlined'],
      // Tags. The anchors are those that GitHub gave on 2026-12-23.
      ['## <a id="x"></a> Alpha beta', '-alpha-beta'],
      ['## Gamma <b>delta</b>', 'gamma-delta'],
      ['## Eps <a id="y"></a>', 'eps-'],
      ['## Zeta <<b>i>eta', 'zeta-ieta'],
      ['## Theta &<b></b>amp; iota', 'theta-amp-iota'],
    ]) {
      assert.deepEqual([...anchorsOf(heading)], [anchor], heading);
    }
  });
});

describe('the READMEs of this repo', () => {
  const plugins = MANIFESTS.map((rel) => rel.split('/')[1]);
  const readmes = ['README.md', 'core/README.md', ...fs
    .readdirSync(path.join(repoRoot, 'plugins'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(repoRoot, 'plugins', entry.name, 'README.md')))
    .map((entry) => `plugins/${entry.name}/README.md`)];

  test('every plugin has a README', () => {
    for (const name of plugins) assert.ok(readmes.includes(`plugins/${name}/README.md`), `plugins/${name}/README.md`);
  });

  for (const readme of readmes) {
    test(`no link in ${readme} leads to a file or heading that is not in the repo`, () => {
      assert.deepEqual(brokenLinks(readme, repoFiles()), []);
    });
  }
});
