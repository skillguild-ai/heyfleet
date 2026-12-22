import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import YAML from 'yaml';
import { repoRoot, scratch } from './core/helpers/procs.js';

const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(repoRoot, ...parts), 'utf8'));
const workflowPath = path.join(repoRoot, '.github', 'workflows', 'publish.yml');
const GATE_NAME = 'The release commit is on main and passed the test workflow';

// The comment lines (and blank lines) at the top of the file, before the first YAML line.
function headerComment(yamlText) {
  const out = [];
  for (const line of yamlText.split('\n')) {
    if (/^\s*#/.test(line) || line.trim() === '') out.push(line);
    else break;
  }
  return out.join('\n');
}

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
  assert.deepEqual(
    job.permissions,
    { contents: 'read', actions: 'read', 'id-token': 'write' },
    'publish job permissions: contents read, actions read (to list test runs), id-token write',
  );
  for (const [scope, level] of Object.entries(job.permissions ?? {})) {
    if (scope !== 'id-token') assert.equal(level, 'read', `publish job permission ${scope} is read-only`);
  }
  assert.match(headerComment(yamlText), /\bactions: read\b/, 'the comment at the top of the file names actions: read');

  const steps = job.steps ?? [];
  assert.equal(steps.length, 5, 'exactly 5 steps: checkout, setup-node, tag check, main/test gate, npm publish');

  assert.match(String(steps[0].uses ?? ''), /^actions\/checkout@[0-9a-f]{40}$/, 'pinned actions/checkout');
  assert.equal(steps[0].run, undefined);
  assert.equal(steps[0].with?.['fetch-depth'], 0, 'checkout fetches full history (fetch-depth: 0)');

  assert.match(String(steps[1].uses ?? ''), /^actions\/setup-node@[0-9a-f]{40}$/, 'pinned actions/setup-node');
  assert.equal(steps[1].with?.['registry-url'], 'https://registry.npmjs.org');
  assert.equal(steps[1].run, undefined);

  const tagRun = String(steps[2].run ?? '');
  assert.equal(steps[2].uses, undefined);
  assert.match(tagRun, /want="v\$\(node -p "require\('\.\/package\.json'\)\.version"\)"/);
  assert.match(tagRun, /exit 1/);

  const gate = steps[3];
  assert.equal(gate.name, GATE_NAME, 'the gate step sits after the tag check and before npm publish');
  assert.equal(gate.uses, undefined, 'the gate is a run step');
  assert.equal(gate.env?.GH_TOKEN, '${{ github.token }}', 'the gate gets GH_TOKEN from github.token');
  assert.equal(gate.env?.REPO, '${{ github.repository }}', 'the gate gets REPO from github.repository');
  assert.ok(String(gate.run ?? '').trim().length > 0, 'the gate has a run script');

  const publishRun = String(steps[4].run ?? '');
  assert.equal(steps[4].uses, undefined);
  assert.equal(steps[4].env?.PRERELEASE, '${{ github.event.release.prerelease }}');
  assert.match(publishRun, /\bnpm publish --ignore-scripts --tag next\b/);
  const publishCalls = publishRun.match(/\bnpm publish\b[^;\n]*/g) ?? [];
  assert.ok(publishCalls.length >= 2, 'npm publish on both branches (release and prerelease)');
  for (const call of publishCalls) {
    assert.match(call, /\bnpm publish --ignore-scripts\b/, `npm publish runs with --ignore-scripts: ${call}`);
  }
  assert.ok(!publishRun.includes('--provenance'), 'omit --provenance while repo is private');

  // The gate is mandatory: with GitHub's default step controls a failed step
  // stops the job, so no later step runs. Nothing may change that: no
  // continue-on-error (which lets the job go on after a failed check) and no
  // if: (which skips the gate, or runs publish after a failed or skipped gate),
  // on the job or on any step.
  for (const key of ['continue-on-error', 'if']) {
    assert.ok(!Object.hasOwn(job, key), `the publish job has no ${key}: ${JSON.stringify(job[key])}`);
    steps.forEach((step, i) => {
      assert.ok(!Object.hasOwn(step, key),
        `step ${i} (${step.name ?? step.uses ?? 'run'}) has no ${key}: ${JSON.stringify(step[key])}`);
    });
  }
  const publishAt = steps.findIndex((st) => /\bnpm publish\b/.test(String(st.run ?? '')));
  assert.equal(publishAt, steps.length - 1, 'npm publish is the last step');
  assert.ok(steps.findIndex((st) => st.name === GATE_NAME) < publishAt, 'npm publish runs only after the gate');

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

// ---- Running a step's real run text with fake git, gh and npm ----

// One shared fake (CommonJS, so it is not read as ESM under the repo's
// "type": "module"). It logs each call to calls.jsonl and answers from config.json.
const FAKE_CJS = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.FAKE_DIR;
const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const [cmd, ...args] = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ cmd, args }) + '\n');
const fail = (msg) => { process.stderr.write('fake ' + cmd + ': ' + msg + ': ' + JSON.stringify(args) + '\n'); process.exit(2); };
if (cmd === 'git') {
  if (args[0] === 'rev-parse') {
    if (!args.includes('HEAD')) fail('unexpected rev-parse');
    process.stdout.write(cfg.sha + '\n');
    process.exit(0);
  }
  if (args[0] === 'fetch') process.exit(cfg.fetchExit ?? 0);
  if (args[0] === 'merge-base' && args[1] === '--is-ancestor') process.exit(cfg.ancestorExit ?? 0);
  fail('unexpected command');
} else if (cmd === 'gh') {
  if (args[0] !== 'api' || args.length !== 2) fail('expected gh api <path>');
  process.stdout.write(cfg.ghOut ?? '');
  process.exit(cfg.ghExit ?? 0);
} else if (cmd === 'npm') {
  process.exit(cfg.npmExit ?? 1);
}
fail('unknown fake');
`;

const SHA = 'c0ffee1234567890abcdef1234567890abcdef12';
const OTHER_SHA = 'b'.repeat(40);
const REPO = 'example-owner/example-repo';

const runOf = (over = {}) => ({
  head_sha: SHA, event: 'push', head_branch: 'main', status: 'completed', conclusion: 'success', ...over,
});
const answer = (runs) => JSON.stringify({ total_count: runs.length, workflow_runs: runs });

function workflowSteps() {
  const doc = YAML.parse(fs.readFileSync(workflowPath, 'utf8'));
  return doc?.jobs?.publish?.steps ?? [];
}

function stepRun(pick, what) {
  const step = workflowSteps().find(pick);
  assert.ok(step, `publish.yml has ${what}`);
  const run = String(step.run ?? '');
  assert.ok(run.trim(), `${what} has a run script`);
  assert.ok(!run.includes('${{'), `${what}'s run script takes GitHub values only through env, so it runs as written`);
  return run;
}

// The tests that run a step's shell text need Bash, a colon-joined PATH of
// shebang fakes and a process-group kill, none of which Windows has. They follow
// the repo's POSIX-only convention; the YAML checks run on every platform.
const SHELL_SKIP = process.platform === 'win32'
  ? 'runs the step through bash with shebang fakes on a colon-joined PATH and kills its process group (POSIX only)'
  : false;
const shell = { skip: SHELL_SKIP };

// Runs `bash -e <file>` on runText, as GitHub does, with fakes first on PATH.
// Resolves with { code, out, calls }. The whole process group is killed after 15 s.
// A launch failure rejects, so the test fails instead of hanging.
async function runWithFakes(t, runText, cfg, extraEnv = {}) {
  const s = scratch(t, 'issue119-');
  const bin = path.join(s.dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(s.dir, 'fake.cjs'), FAKE_CJS);
  fs.writeFileSync(path.join(s.dir, 'config.json'), JSON.stringify({ sha: SHA, ...cfg }));
  fs.writeFileSync(path.join(s.dir, 'calls.jsonl'), '');
  for (const name of ['git', 'gh', 'npm']) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${path.join(s.dir, 'fake.cjs')}" ${name} "$@"\n`);
    fs.chmodSync(file, 0o755);
  }
  const script = path.join(s.dir, 'step.sh');
  fs.writeFileSync(script, runText);
  const env = {
    PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: s.dir,
    FAKE_DIR: s.dir,
    ...extraEnv,
  };
  const child = spawn('bash', ['--noprofile', '--norc', '-e', script], {
    cwd: s.dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
  t.after(killGroup);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const timer = setTimeout(killGroup, 15000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (c, sig) => resolve(c ?? `signal ${sig}`));
    });
  } finally {
    clearTimeout(timer);
  }
  const calls = fs.readFileSync(path.join(s.dir, 'calls.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { code, out, calls };
}

const gateRun = () => stepRun((st) => st.name === GATE_NAME, `the step "${GATE_NAME}"`);
const runGate = (t, cfg) => runWithFakes(t, gateRun(), cfg, { GH_TOKEN: 'fake-token', REPO });

// A gate that decides "no" says why. When git or gh itself fails, a non-zero
// exit is enough (the tool prints its own error).
function assertStopped(r, why, { message = true } = {}) {
  assert.notEqual(r.code, 0, `the gate stops (${why}). Output: ${r.out}`);
  if (message) assert.ok(r.out.trim().length > 0, `the gate prints a plain message (${why})`);
  assert.deepEqual(r.calls.filter((c) => c.cmd === 'npm'), [], 'the gate never calls npm');
}

// ---- Tests ----

test('package.json is configured for public @skillguild/heyfleet npm publishing', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.name, '@skillguild/heyfleet');
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.notEqual(pkg.version, '0.0.0');
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.equal(pkg.repository?.url, 'git+https://github.com/skillguild-ai/heyfleet.git');
  assert.equal(pkg.bin?.['heyfleet'], 'core/cli.js');
  assert.ok(Array.isArray(pkg.files));
  for (const required of ['core/', 'plugins/', '.claude-plugin/', '.agents/', '.github/plugin/', 'README.md']) {
    assert.ok(pkg.files.includes(required), `files includes ${required}`);
  }
  for (const excluded of ['test/', 'spikes/', 'openspec/', 'scripts/']) {
    assert.ok(!pkg.files.includes(excluded), `files excludes ${excluded}`);
  }
});

test('publish workflow is standalone OIDC publish-only on ubuntu-latest with pinned actions, tag check and main/test gate', () => {
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assertPublishOnlyWorkflow(workflow);

  // Verify the workflow check itself rejects each weakening. YAML.stringify drops
  // comments, so each mutated copy gets the original top comment back.
  const header = headerComment(workflow);
  const base = YAML.parse(workflow);
  const mutate = (fn) => {
    const copy = structuredClone(base);
    fn(copy);
    return `${header}\n${YAML.stringify(copy)}`;
  };
  const PUBLISH = 4;
  assert.doesNotThrow(() => assertPublishOnlyWorkflow(mutate(() => {})), 'an unchanged round trip passes');

  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => d.jobs.publish.steps.push({ run: 'npm run build' }))));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.steps[2].run += '\nnode --test'; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.steps[3].run += '\nnpm ci'; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => {
    d.jobs.test = { 'runs-on': 'ubuntu-latest', steps: [{ run: 'npm test' }] };
    d.jobs.publish['runs-on'] = 'my-runner';
  })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish['runs-on'] = 'self-hosted'; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => {
    d.jobs.publish.steps[PUBLISH].run = 'npm publish --ignore-scripts --provenance';
  })));

  // --ignore-scripts on both branches. Each mutation must really change the text.
  const publishText = base.jobs.publish.steps[PUBLISH].run;
  for (const weaker of [
    publishText.replace('npm publish --ignore-scripts --tag next', 'npm publish --tag next'),
    publishText.replace(/npm publish --ignore-scripts(?! --tag)/, 'npm publish'),
  ]) {
    assert.notEqual(weaker, publishText, 'mutation applied (--ignore-scripts removed from one branch)');
    assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.steps[PUBLISH].run = weaker; })));
  }

  // The gate: present, before npm publish, with its env.
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.steps.splice(3, 1); })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => {
    const [gate] = d.jobs.publish.steps.splice(3, 1);
    d.jobs.publish.steps.push(gate);
  })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => {
    const st = d.jobs.publish.steps;
    [st[2], st[3]] = [st[3], st[2]];
  })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { delete d.jobs.publish.steps[3].env.GH_TOKEN; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.steps[3].env.REPO = 'someone/else'; })));

  // Checkout with full history.
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { delete d.jobs.publish.steps[0].with; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.steps[0].with['fetch-depth'] = 1; })));

  // Permissions: no write but id-token.
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.permissions.actions = 'write'; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.permissions.contents = 'write'; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.jobs.publish.permissions.packages = 'write'; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { delete d.jobs.publish.permissions.actions; })));
  assert.throws(() => assertPublishOnlyWorkflow(mutate((d) => { d.permissions.actions = 'read'; })));

  // The top comment names actions: read.
  const unnamed = header.replaceAll('actions: read', 'actions access') + workflow.slice(header.length);
  assert.notEqual(unnamed, workflow, 'mutation applied (top comment)');
  assert.throws(() => assertPublishOnlyWorkflow(unnamed));
});

test('publish workflow makes the gate mandatory: no step control lets publish run past a failed or skipped gate', () => {
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  const header = headerComment(workflow);
  const base = YAML.parse(workflow);
  const mutate = (fn) => {
    const copy = structuredClone(base);
    fn(copy);
    return `${header}\n${YAML.stringify(copy)}`;
  };
  const job = (d) => d.jobs.publish;
  const gateOf = (d) => job(d).steps.find((st) => st.name === GATE_NAME);
  const publishOf = (d) => job(d).steps.find((st) => /\bnpm publish\b/.test(String(st.run ?? '')));
  const tagOf = (d) => job(d).steps[2];

  assert.doesNotThrow(() => assertPublishOnlyWorkflow(mutate(() => {})), 'an unchanged round trip passes');

  const weakenings = [
    // Ignore the gate's failure.
    ['continue-on-error: true on the gate step', (d) => { gateOf(d)['continue-on-error'] = true; }],
    ['continue-on-error as an expression on the gate step', (d) => { gateOf(d)['continue-on-error'] = '${{ true }}'; }],
    ['continue-on-error: true on the publish job', (d) => { job(d)['continue-on-error'] = true; }],
    ['continue-on-error: true on the tag check step', (d) => { tagOf(d)['continue-on-error'] = true; }],
    // Skip the gate.
    ['if: false on the gate step', (d) => { gateOf(d).if = false; }],
    ['if: an expression on the gate step', (d) => { gateOf(d).if = "github.event.release.tag_name != ''"; }],
    ['if: on the publish job', (d) => { job(d).if = "github.repository == 'skillguild-ai/heyfleet'"; }],
    // Publish regardless of the gate's result.
    ['if: always() on the publish step', (d) => { publishOf(d).if = 'always()'; }],
    ['if: ${{ !cancelled() }} on the publish step', (d) => { publishOf(d).if = '${{ !cancelled() }}'; }],
    ['if: failure() || success() on the publish step', (d) => { publishOf(d).if = 'failure() || success()'; }],
    ['continue-on-error: true on the publish step', (d) => { publishOf(d)['continue-on-error'] = true; }],
    // Publish before the gate.
    ['npm publish moved before the gate', (d) => {
      const st = job(d).steps;
      const [pub] = st.splice(st.indexOf(publishOf(d)), 1);
      st.splice(st.indexOf(gateOf(d)), 0, pub);
    }],
  ];
  for (const [why, fn] of weakenings) {
    const text = mutate(fn);
    assert.notEqual(text, mutate(() => {}), `mutation applied (${why})`);
    assert.throws(() => assertPublishOnlyWorkflow(text), `the workflow check rejects ${why}`);
  }
});

test('npm publish runs with --ignore-scripts on both the release and the prerelease branch', shell, async (t) => {
  const run = stepRun((st) => /\bnpm publish\b/.test(String(st.run ?? '')), 'the npm publish step');
  for (const [prerelease, want] of [
    ['true', ['publish', '--ignore-scripts', '--tag', 'next']],
    ['false', ['publish', '--ignore-scripts']],
  ]) {
    await t.test(`PRERELEASE=${prerelease}`, async (tt) => {
      const r = await runWithFakes(tt, run, { npmExit: 0 }, { PRERELEASE: prerelease });
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(r.calls.filter((c) => c.cmd === 'npm').map((c) => c.args), [want]);
    });
  }
});

test('gate passes for a commit on main with a successful push run of the test workflow, and asks git and gh the right things', shell, async (t) => {
  const r = await runGate(t, { ancestorExit: 0, ghOut: answer([runOf()]) });
  assert.equal(r.code, 0, `the gate passes. Output: ${r.out}`);
  assert.deepEqual(r.calls.filter((c) => c.cmd === 'npm'), [], 'the gate never calls npm');

  const git = r.calls.filter((c) => c.cmd === 'git');
  const fetchAt = git.findIndex((c) => c.args[0] === 'fetch');
  const ancestorAt = git.findIndex((c) => c.args[0] === 'merge-base');
  assert.ok(fetchAt >= 0, 'the gate runs git fetch');
  assert.ok(ancestorAt > fetchAt, 'git fetch comes before the ancestry check');
  // The fetch updates the remote-tracking branch from main; the check compares
  // against that full ref, which a same-named tag cannot shadow.
  assert.ok(git[fetchAt].args.some((a) => /^\+?refs\/heads\/main:refs\/remotes\/origin\/main$/.test(a)),
    `git fetch takes refs/heads/main into refs/remotes/origin/main: ${JSON.stringify(git[fetchAt].args)}`);
  assert.deepEqual(git[ancestorAt].args, ['merge-base', '--is-ancestor', SHA, 'refs/remotes/origin/main'],
    'the ancestry check is on the commit from git rev-parse HEAD against refs/remotes/origin/main');

  const gh = r.calls.filter((c) => c.cmd === 'gh');
  assert.ok(gh.length >= 1, 'the gate asks gh api for the test workflow runs');
  for (const call of gh) {
    assert.equal(call.args.length, 2);
    const [, apiPath] = call.args;
    assert.ok(apiPath.startsWith(`repos/${REPO}/actions/workflows/test.yml/runs?`), `gh api path: ${apiPath}`);
    const query = new URLSearchParams(apiPath.slice(apiPath.indexOf('?') + 1));
    assert.equal(query.get('head_sha'), SHA, `gh api path names head_sha=<release commit>: ${apiPath}`);
  }
});

test('gate passes when a successful push run sits among runs that do not count', shell, async (t) => {
  const r = await runGate(t, {
    ancestorExit: 0,
    ghOut: answer([
      runOf({ conclusion: 'failure' }),
      runOf({ event: 'pull_request', head_branch: 'feature' }),
      runOf({ head_sha: OTHER_SHA }),
      runOf(),
    ]),
  });
  assert.equal(r.code, 0, `the gate passes. Output: ${r.out}`);
});

test('gate stops when the release commit is not on main', shell, async (t) => {
  const r = await runGate(t, { ancestorExit: 1, ghOut: answer([runOf()]) });
  assertStopped(r, 'not an ancestor of origin/main');
  assert.match(r.out, /main/i, 'the message says the commit is not on main');
});

test('gate stops when the ancestry check itself fails', shell, async (t) => {
  const r = await runGate(t, { ancestorExit: 128, ghOut: answer([runOf()]) });
  assertStopped(r, 'git merge-base exits 128', { message: false });
});

test('gate stops when git fetch fails', shell, async (t) => {
  const r = await runGate(t, { fetchExit: 1, ancestorExit: 0, ghOut: answer([runOf()]) });
  assertStopped(r, 'git fetch exits 1', { message: false });
});

test('gate stops when the test workflow has no successful push run on this exact commit', shell, async (t) => {
  const cases = [
    ['no run at all', []],
    ['only a failed run', [runOf({ conclusion: 'failure' })]],
    ['only a cancelled run', [runOf({ conclusion: 'cancelled' })]],
    ['only an in-progress run', [runOf({ status: 'in_progress', conclusion: null })]],
    ['only a run whose status is not completed, whatever its conclusion says', [runOf({ status: 'queued' })]],
    ['only a pull_request run', [runOf({ event: 'pull_request', head_branch: 'feature' })]],
    ['only a successful run for another commit', [runOf({ head_sha: OTHER_SHA })]],
  ];
  for (const [why, runs] of cases) {
    await t.test(why, async (tt) => {
      const r = await runGate(tt, { ancestorExit: 0, ghOut: answer(runs) });
      assertStopped(r, why);
      assert.match(r.out, /test/i, 'the message says there is no successful test run');
    });
  }
});

test('gate stops when gh api fails or answers with something that is not the runs JSON', shell, async (t) => {
  const cases = [
    ['gh api exits 1', { ghExit: 1, ghOut: answer([runOf()]) }],
    ['gh api prints junk', { ghOut: 'this is not json\n' }],
    ['gh api prints an empty object', { ghOut: '{}' }],
  ];
  for (const [why, cfg] of cases) {
    await t.test(why, async (tt) => {
      const r = await runGate(tt, { ancestorExit: 0, ...cfg });
      assertStopped(r, why, { message: false });
    });
  }
});

test('gate says in plain words that it could not read the test runs when gh api answers empty or unreadable', shell, async (t) => {
  const cases = [
    ['an empty answer', ''],
    ['a whitespace-only answer', '  \n\t\n'],
    ['text that is not JSON', 'this is not json'],
    ['truncated JSON', '{"workflow_runs": ['],
    ['an empty object', '{}'],
    ['null', 'null'],
    ['an array', '[]'],
    ['workflow_runs that is not an array', '{"workflow_runs": {}}'],
  ];
  for (const [why, ghOut] of cases) {
    await t.test(why, async (tt) => {
      const r = await runGate(tt, { ancestorExit: 0, ghOut });
      assertStopped(r, why);
      assert.match(r.out, /test workflow/i, `the message names the test workflow (${why}). Output: ${r.out}`);
      assert.doesNotMatch(r.out, /^\s+at /m, `no stack trace (${why}). Output: ${r.out}`);
      assert.doesNotMatch(r.out, /SyntaxError|TypeError/, `no JavaScript error name (${why}). Output: ${r.out}`);
    });
  }
});

test('shipped package files carry no personal project id or legacy qiragu owner', () => {
  const pkg = readJson('package.json');
  const shipped = ['package.json', ...pkg.files.flatMap(walkFiles)];
  const legacyProject = ['my', 'gcp', 'project'].join('-');
  const hits = [];
  for (const rel of shipped) {
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    if (text.includes(legacyProject) || text.includes('qiragu')) {
      hits.push(rel);
    }
  }
  assert.deepEqual(hits, []);
});
