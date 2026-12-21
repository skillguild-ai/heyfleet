import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from './core/helpers/procs.js';

const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(repoRoot, ...parts), 'utf8'));

function walkFiles(rel) {
  const full = path.join(repoRoot, rel);
  if (!fs.existsSync(full)) return [];
  const stat = fs.statSync(full);
  if (stat.isFile()) return [rel];
  const out = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    out.push(...walkFiles(path.join(rel, entry.name)));
  }
  return out;
}

test('package.json is configured for public @skillguild/agent-msg npm publishing', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.name, '@skillguild/agent-msg');
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.notEqual(pkg.version, '0.0.0');
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.equal(pkg.repository?.url, 'git+https://github.com/skillguild-ai/agent-msg.git');
  assert.equal(pkg.bin?.['agent-msg'], 'core/cli.js');
  assert.ok(Array.isArray(pkg.files));
  for (const required of ['core/', 'plugins/', '.claude-plugin/', '.agents/', '.github/plugin/', 'README.md']) {
    assert.ok(pkg.files.includes(required), `files includes ${required}`);
  }
  for (const excluded of ['test/', 'spikes/', 'openspec/', 'scripts/']) {
    assert.ok(!pkg.files.includes(excluded), `files excludes ${excluded}`);
  }
});

test('publish workflow uses npm trusted publishing with pinned actions, tests and tag check', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'publish.yml'), 'utf8');
  const uncommented = workflow.replace(/^\s*#.*$/gm, '');
  assert.match(uncommented, /release:\s*\n\s*types:\s*\[published\]/);
  assert.match(uncommented, /id-token:\s*write/);
  assert.match(uncommented, /actions\/checkout@[0-9a-f]{40}/);
  assert.match(uncommented, /actions\/setup-node@[0-9a-f]{40}/);
  assert.match(uncommented, /npm test/);
  assert.match(uncommented, /npm run spec:validate/);
  assert.match(uncommented, /want="v\$\(node -p "require\('\.\/package\.json'\)\.version"\)"/);
  assert.ok(!uncommented.includes('--provenance'), 'omit --provenance while repo is private');
});

test('shipped package files carry no personal project id or legacy qiragu owner', () => {
  const pkg = readJson('package.json');
  const shipped = ['package.json', ...pkg.files.flatMap(walkFiles)];
  const hits = [];
  for (const rel of shipped) {
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    if (text.includes('my-gcp-project') || text.includes('qiragu')) {
      hits.push(rel);
    }
  }
  assert.deepEqual(hits, []);
});
