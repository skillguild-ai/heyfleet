import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { repoRoot } from './core/helpers/procs.js';

const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(repoRoot, ...parts), 'utf8'));

function assertPublishOnlyWorkflow(yamlText) {
  const doc = YAML.parse(yamlText, { strict: true, uniqueKeys: true });
  assert.deepEqual(Object.keys(doc.on ?? {}), ['release'], 'triggers only on release');
  assert.deepEqual(doc.on.release?.types, ['published'], 'triggers only on published releases');
  assert.deepEqual(doc.permissions, { contents: 'read' }, 'top-level permissions stay contents: read');

  const jobNames = Object.keys(doc.jobs ?? {});
  assert.deepEqual(jobNames, ['publish'], 'publish.yml has only the publish job (separate from CI)');

  const job = doc.jobs.publish;
  assert.equal(job['runs-on'], 'ubuntu-latest', 'publish runs strictly on GitHub-hosted ubuntu-latest');
  assert.equal(job.needs, undefined, 'publish job has no CI dependency inside publish.yml');
  assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' }, 'publish job permissions');

  const steps = job.steps ?? [];
  assert.equal(steps.length, 4, 'exactly 4 steps: checkout, setup-node, tag check, npm publish');

  assert.match(String(steps[0].uses ?? ''), /^actions\/checkout@[0-9a-f]{40}$/, 'pinned actions/checkout');
  assert.equal(steps[0].run, undefined);

  assert.match(String(steps[1].uses ?? ''), /^actions\/setup-node@[0-9a-f]{40}$/, 'pinned actions/setup-node');
  assert.equal(steps[1].with?.['registry-url'], 'https://registry.npmjs.org');
  assert.equal(steps[1].run, undefined);

  const tagRun = String(steps[2].run ?? '');
  assert.equal(steps[2].uses, undefined);
  assert.match(tagRun, /want="v\$\(node -p "require\('\.\/package\.json'\)\.version"\)"/);
  assert.match(tagRun, /exit 1/);

  const publishRun = String(steps[3].run ?? '');
  assert.equal(steps[3].uses, undefined);
  assert.match(publishRun, /\bnpm publish --tag next\b/);
  assert.match(publishRun, /\bnpm publish\b/);
  assert.ok(!publishRun.includes('--provenance'), 'omit --provenance while repo is private');

  const forbidden = /\b(?:npm\s+(?:ci|install|test|run)|node\s+--test|openspec|scripts\/build\.js)\b/;
  for (const step of steps) {
    if (step.run !== undefined) {
      assert.doesNotMatch(String(step.run), forbidden, `unexpected build/test/install command in step: ${step.run}`);
    }
  }
}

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

test('publish workflow is standalone OIDC publish-only on ubuntu-latest with pinned actions and tag check', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'publish.yml'), 'utf8');
  assertPublishOnlyWorkflow(workflow);

  // Verify the workflow check itself rejects added build/test steps, extra jobs, self-hosted runners, or --provenance.
  const base = YAML.parse(workflow);
  const mutate = (fn) => {
    const copy = structuredClone(base);
    fn(copy);
    return YAML.stringify(copy);
  };
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => d.jobs.publish.steps.push({ run: 'npm run build' }))));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.steps[2].run += '\nnode --test'; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => {
    d.jobs.test = { 'runs-on': 'ubuntu-latest', steps: [{ run: 'npm test' }] };
    d.jobs.publish['runs-on'] = 'my-runner';
  })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish['runs-on'] = 'self-hosted'; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.steps[3].run = 'npm publish --provenance'; })));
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
