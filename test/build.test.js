// Tests for the build step that copies core/ into each plugin (issue #1, task 1.1).
// Written from the issue and the public interface of scripts/build.js only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { build } from '../scripts/build.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build.js');

// The core files every fixture starts with: a top-level file, a dot-file,
// nested folders, a dot-folder, and bytes that are not valid UTF-8.
const CORE_FILES = {
  'index.js': 'export const core = 1;\n',
  '.hidden': 'dot file at the top\n',
  'lib/util.js': 'export function util() { return 2; }\n',
  'lib/nested/deep.txt': 'three levels down\r\nwith a CRLF line\n',
  '.config/settings.json': '{"a":1}\n',
  'data/blob.bin': Buffer.from([0x00, 0xff, 0x10, 0x80, 0x0a, 0x0d, 0xfe]),
};

function makeTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-msg-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// Write a map of forward-slash relative paths to contents under dir.
function writeTree(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

// Read every file under dir (recursively, dot-files included) into a map of
// forward-slash relative paths to Buffers. Returns {} when dir does not exist.
function readTree(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else out[childRel] = fs.readFileSync(childAbs);
    }
  };
  walk(dir, '');
  return out;
}

function asBuffers(files) {
  const out = {};
  for (const [rel, content] of Object.entries(files)) {
    out[rel] = Buffer.isBuffer(content) ? content : Buffer.from(content);
  }
  return out;
}

function runCli(args) {
  return spawnSync(process.execPath, [BUILD_SCRIPT, ...args], { encoding: 'utf8' });
}

// A fixture repo with core/ and three plugins; one plugin has no core/ yet,
// one has a stale copy, one has an up-to-date-looking partial copy.
function makeFixture(t) {
  const root = makeTempRoot(t);
  writeTree(path.join(root, 'core'), CORE_FILES);
  writeTree(path.join(root, 'plugins', 'alpha'), {
    'plugin.json': '{"name":"alpha"}\n',
  });
  writeTree(path.join(root, 'plugins', 'beta'), {
    'manifest.toml': 'name = "beta"\n',
    'core/index.js': 'old content\n',
    'core/removed.js': 'this file is no longer in core\n',
    'core/gone/dir/file.txt': 'whole folder no longer in core\n',
  });
  writeTree(path.join(root, 'plugins', 'gamma'), {
    'README.md': '# gamma\n',
    'src/main.js': 'import "../core/index.js";\n',
    'core/lib/util.js': 'export function util() { return 2; }\n',
  });
  return root;
}

const PLUGINS = ['alpha', 'beta', 'gamma'];
const EXPECTED_CORE = asBuffers(CORE_FILES);

test('criterion 1: after build every plugin has a byte-identical core/', (t) => {
  const root = makeFixture(t);
  build(root);
  for (const p of PLUGINS) {
    assert.deepEqual(readTree(path.join(root, 'plugins', p, 'core')), EXPECTED_CORE, `plugins/${p}/core`);
  }
});

test('criterion 1 (CLI): node scripts/build.js <root> exits 0 and copies core/', (t) => {
  const root = makeFixture(t);
  const res = runCli([root]);
  assert.equal(res.status, 0, `stderr: ${res.stderr}`);
  for (const p of PLUGINS) {
    assert.deepEqual(readTree(path.join(root, 'plugins', p, 'core')), EXPECTED_CORE, `plugins/${p}/core`);
  }
});

test('criterion 2: files and folders no longer in core/ are removed from plugin copies', (t) => {
  const root = makeFixture(t);
  build(root);
  const betaCore = path.join(root, 'plugins', 'beta', 'core');
  // Positive: the fresh copy is there and the stale file was overwritten.
  assert.equal(fs.readFileSync(path.join(betaCore, 'index.js'), 'utf8'), 'export const core = 1;\n');
  assert.ok(fs.existsSync(path.join(betaCore, 'lib', 'nested', 'deep.txt')));
  // Negative: stale entries are gone.
  assert.equal(fs.existsSync(path.join(betaCore, 'removed.js')), false, 'removed.js should be gone');
  assert.equal(fs.existsSync(path.join(betaCore, 'gone')), false, 'gone/ should be gone');
  assert.deepEqual(readTree(betaCore), EXPECTED_CORE);
});

test('criterion 3: files in a plugin outside its core/ are left untouched', (t) => {
  const root = makeFixture(t);
  build(root);
  const plugins = path.join(root, 'plugins');
  // Positive: the build did run.
  assert.deepEqual(readTree(path.join(plugins, 'gamma', 'core')), EXPECTED_CORE);
  // Untouched: the files outside core/ are exactly as written.
  assert.equal(fs.readFileSync(path.join(plugins, 'alpha', 'plugin.json'), 'utf8'), '{"name":"alpha"}\n');
  assert.equal(fs.readFileSync(path.join(plugins, 'beta', 'manifest.toml'), 'utf8'), 'name = "beta"\n');
  assert.equal(fs.readFileSync(path.join(plugins, 'gamma', 'README.md'), 'utf8'), '# gamma\n');
  assert.equal(fs.readFileSync(path.join(plugins, 'gamma', 'src', 'main.js'), 'utf8'), 'import "../core/index.js";\n');
  // Nothing else appeared outside core/.
  for (const [p, files] of [
    ['alpha', ['plugin.json']],
    ['beta', ['manifest.toml']],
    ['gamma', ['README.md', 'src/main.js']],
  ]) {
    const outside = Object.keys(readTree(path.join(plugins, p))).filter((rel) => !rel.startsWith('core/'));
    assert.deepEqual(outside.sort(), [...files].sort(), `plugins/${p} outside core/`);
  }
});

test('criterion 4: building twice gives the same result as building once', (t) => {
  const once = makeFixture(t);
  const twice = makeFixture(t);
  build(once);
  build(twice);
  build(twice);
  const afterOnce = readTree(path.join(once, 'plugins'));
  const afterTwice = readTree(path.join(twice, 'plugins'));
  // Positive: the build produced the copies.
  for (const p of PLUGINS) {
    for (const [rel, bytes] of Object.entries(EXPECTED_CORE)) {
      assert.deepEqual(afterTwice[`${p}/core/${rel}`], bytes, `${p}/core/${rel}`);
    }
  }
  assert.deepEqual(afterTwice, afterOnce);
  // core/ itself is not changed by building.
  assert.deepEqual(readTree(path.join(twice, 'core')), EXPECTED_CORE);
});

test('criterion 5: a plain file directly under plugins/ is not a plugin and is left as is', (t) => {
  const root = makeFixture(t);
  const notes = path.join(root, 'plugins', 'NOTES.txt');
  fs.writeFileSync(notes, 'not a plugin\n');
  build(root);
  // Positive: real plugins got their copies.
  assert.deepEqual(readTree(path.join(root, 'plugins', 'alpha', 'core')), EXPECTED_CORE);
  // The plain file is still a file with the same contents.
  assert.ok(fs.statSync(notes).isFile(), 'NOTES.txt should still be a file');
  assert.equal(fs.readFileSync(notes, 'utf8'), 'not a plugin\n');
  // Nothing new appeared directly under plugins/.
  assert.deepEqual(fs.readdirSync(path.join(root, 'plugins')).sort(), ['NOTES.txt', ...PLUGINS].sort());
});

// A fixture with no core/ and plugins that already hold files, so a change is visible.
function makeFixtureWithoutCore(t) {
  const root = makeTempRoot(t);
  writeTree(path.join(root, 'plugins', 'alpha'), {
    'plugin.json': '{"name":"alpha"}\n',
    'core/index.js': 'previous copy\n',
  });
  writeTree(path.join(root, 'plugins', 'beta'), {
    'manifest.toml': 'name = "beta"\n',
  });
  return root;
}

const PLUGINS_WITHOUT_CORE = asBuffers({
  'alpha/plugin.json': '{"name":"alpha"}\n',
  'alpha/core/index.js': 'previous copy\n',
  'beta/manifest.toml': 'name = "beta"\n',
});

test('criterion 6: build() throws when core/ is missing and changes no plugin', (t) => {
  const root = makeFixtureWithoutCore(t);
  assert.throws(() => build(root), Error);
  // Positive and negative at once: the plugins hold exactly what they held before.
  assert.deepEqual(readTree(path.join(root, 'plugins')), PLUGINS_WITHOUT_CORE);
  assert.equal(fs.existsSync(path.join(root, 'plugins', 'beta', 'core')), false);
  assert.equal(fs.existsSync(path.join(root, 'core')), false);
});

test('criterion 6 (CLI): exits non-zero when core/ is missing and changes no plugin', (t) => {
  const root = makeFixtureWithoutCore(t);
  const res = runCli([root]);
  assert.notEqual(res.status, 0, 'CLI should exit non-zero');
  assert.deepEqual(readTree(path.join(root, 'plugins')), PLUGINS_WITHOUT_CORE);
  assert.equal(fs.existsSync(path.join(root, 'plugins', 'beta', 'core')), false);
});

test('criterion 1 (CLI via symlinked dir): started through a directory link, it still copies core/', (t) => {
  const root = makeTempRoot(t);
  writeTree(path.join(root, 'core'), {
    'index.js': 'export const viaLink = true;\n',
    'README.md': '# core\n',
    'lib/inner/helper.js': 'export const helper = 42;\n',
  });
  for (const p of ['claude-code', 'codex', 'orca']) {
    fs.mkdirSync(path.join(root, 'plugins', p), { recursive: true });
  }
  const linkDir = makeTempRoot(t);
  const link = path.join(linkDir, 'repo-link');
  fs.symlinkSync(REPO_ROOT, link, process.platform === 'win32' ? 'junction' : 'dir');

  const res = spawnSync(process.execPath, [path.join(link, 'scripts', 'build.js'), root], { encoding: 'utf8' });
  assert.equal(res.status, 0, `stderr: ${res.stderr}`);
  const expected = asBuffers({
    'index.js': 'export const viaLink = true;\n',
    'README.md': '# core\n',
    'lib/inner/helper.js': 'export const helper = 42;\n',
  });
  for (const p of ['claude-code', 'codex', 'orca']) {
    assert.deepEqual(readTree(path.join(root, 'plugins', p, 'core')), expected, `plugins/${p}/core`);
  }
});

// List every file and directory under dir (recursively, dot-files included) as
// sorted forward-slash relative paths.
function listTree(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      out.push(childRel);
      if (entry.isDirectory()) walk(path.join(abs, entry.name), childRel);
    }
  };
  walk(dir, '');
  return out.sort();
}

test('criterion 7: the committed plugin cores in this repo match core/', () => {
  const srcCore = path.join(REPO_ROOT, 'core');
  const coreEntries = listTree(srcCore);
  const coreFiles = readTree(srcCore);
  // Guard: an empty core/ would make the comparison pass by accident.
  assert.ok(coreEntries.length > 0, 'core/ in the repo should hold at least one entry');
  assert.ok(Object.keys(coreFiles).length > 0, 'core/ in the repo should hold at least one file');

  const pluginsDir = path.join(REPO_ROOT, 'plugins');
  const pluginDirs = fs
    .readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(pluginDirs.length > 0, 'plugins/ in the repo should hold at least one plugin');

  for (const p of pluginDirs) {
    const dstCore = path.join(pluginsDir, p, 'core');
    assert.ok(fs.existsSync(dstCore) && fs.statSync(dstCore).isDirectory(), `plugins/${p}/core/ exists and is a directory`);
    assert.deepEqual(listTree(dstCore), coreEntries, `plugins/${p}/core/ has exact same file & directory tree as core/`);
    assert.deepEqual(readTree(dstCore), coreFiles, `plugins/${p}/core/ is byte-for-byte identical to core/`);
  }
});
