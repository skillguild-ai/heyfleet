// Tests of the heyfleet command, core/cli.js (`main(argv, deps)`
// and the file run as `node core/cli.js ...`).
// Written from the command's contract (usage, exit
// codes 0/1/2, the lines on stdout and stderr; nothing printed carries a
// token, gcloud's output or a seed) and the spec: harness-plugins "Setup and
// doctor" (prints the friend code; doctor says "ok"), identity-and-friends
// "Setup twice" ("already set up" with the same friend code) and "Signed out"
// ("run: gcloud auth login"). Fakes as in setup.test.js; expected ids and
// codes come from identity.json through cardKeys/friendCode.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../../core/cli.js';
import {
  SKIP,
  OTHER,
  ROBOT,
  HARNESS_NAMES,
  BASE_CHECKS,
  world,
  identityFromFile,
  assertNoSecrets,
  isGetValue,
  sink,
  setLeaseRow,
} from './helpers/setup-fakes.js';
import { assertNoCliOrder, PLAIN_SETUP_RETRY } from './helpers/cli-diagnostics.js';
import { scratch, repoRoot } from './helpers/procs.js';

const CLI = path.join(repoRoot, 'core', 'cli.js');
const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];

// Runs main with captured stdout/stderr and the world's fakes.
async function cli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, ...w.deps(extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

const lastLine = (text) => text.split('\n').filter((l) => l.trim() !== '').at(-1);

function assertUsage(w, res) {
  assert.equal(res.code, 2);
  for (const h of HARNESS_NAMES) assert.ok(res.err.includes(h), `usage names ${h}`);
  assert.equal(fs.existsSync(path.join(w.home, '.heyfleet')), false, 'nothing written');
  assert.deepEqual(w.google.calls.filter((c) => WRITES.includes(c.op)), []);
}

// ---------------------------------------------------------------- usage errors

describe('heyfleet: usage errors exit 2 with a usage text naming the five harnesses', { skip: SKIP }, () => {
  for (const argv of [
    [],
    ['bogus'],
    ['setup'],
    ['setup', '--harness'],
    ['setup', '--harness', 'vscode'],
    ['setup', '--harness', 'codex', '--colour', 'red'],
    ['doctor', '--nope'],
  ]) {
    test(`${JSON.stringify(argv)}`, async (t) => {
      const w = world(t);
      const res = await cli(w, argv);
      assertUsage(w, res);
      assert.deepEqual(w.gcloudRuns(), [], 'gcloud not run');
    });
  }
});

// ---------------------------------------------------------------- setup

describe('heyfleet setup (harness-plugins "prints the friend code"; identity-and-friends "Setup twice", "Signed out")', { skip: SKIP }, () => {
  test('ok: exit 0, and id, address and friend code lines', async (t) => {
    const w = world(t);
    const res = await cli(w, ['setup', '--harness', 'codex']);
    assert.equal(res.code, 0, res.err);
    const me = identityFromFile(w.dir('codex'));
    assert.ok(res.outLines.includes(`id: ${me.id}`), res.out);
    assert.ok(res.outLines.includes('address: owner/mac-mini/codex'), res.out);
    assert.ok(res.outLines.includes(`friend code: ${me.code}`), res.out);
    assert.ok(!res.outLines.includes('already set up'));
  });

  test('the options --person --machine --account --robot --project are passed on', async (t) => {
    const w = world(t);
    const res = await cli(w, [
      'setup', '--harness', 'claude-code', '--person', 'alice', '--machine', 'mini',
      '--account', OTHER, '--robot', ROBOT, '--project', 'proj-a',
    ]);
    assert.equal(res.code, 0, res.err);
    assert.ok(res.outLines.includes('address: alice/mini/claude-code'), res.out);
    const config = JSON.parse(fs.readFileSync(path.join(w.dir('claude-code'), 'config.json'), 'utf8'));
    assert.deepEqual(config, {
      v: 1,
      harness: 'claude-code',
      person: 'alice',
      machine: 'mini',
      project: 'proj-a',
      account: OTHER,
      robot: ROBOT,
      fallback: 'main', // default fallback is 'main'
    });
    assert.equal(w.gcloudRuns().filter(isGetValue).length, 0);
  });

  // --fallback <name> records fallback in config.json.
  test('the option --fallback is passed on to config.json as fallback', async (t) => {
    const w = world(t);
    const res = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'boss']);
    assert.equal(res.code, 0, res.err);
    const config = JSON.parse(fs.readFileSync(path.join(w.dir('codex'), 'config.json'), 'utf8'));
    assert.equal(config.fallback, 'boss');
  });

  // A name breaking the name rule is a check failure: exit 1, a problem: line, nothing written.
  test('--fallback with a bad name: exit 1, a problem: line, nothing written', async (t) => {
    const w = world(t);
    const res = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'Not Ok']);
    assert.equal(res.code, 1, res.err);
    assert.ok(res.errLines.some((l) => l.startsWith('problem: ')), res.err);
    assert.equal(fs.existsSync(w.dir('codex')), false);
  });

  test('a second run: exit 0, already set up, the same friend code', async (t) => {
    const w = world(t);
    const first = await cli(w, ['setup', '--harness', 'codex']);
    assert.equal(first.code, 0, first.err);
    const me = identityFromFile(w.dir('codex'));
    const second = await cli(w, ['setup', '--harness', 'codex']);
    assert.equal(second.code, 0, second.err);
    assert.ok(second.outLines.includes('already set up'), second.out);
    assert.ok(second.outLines.includes(`friend code: ${me.code}`), second.out);
  });

  test('signed out: exit 1, a problem: line saying run: gcloud auth login, nothing written', async (t) => {
    const w = world(t);
    w.setGcloud({ account: '' });
    const res = await cli(w, ['setup', '--harness', 'codex']);
    assert.equal(res.code, 1);
    assert.ok(
      res.errLines.some((l) => l.startsWith('problem: ') && l.includes('run: gcloud auth login')),
      res.err,
    );
    assert.equal(fs.existsSync(w.dir('codex')), false);
  });

  test('a failure in phase 2 (publish refused): exit 1 with a problem: line and no CLI order', async (t) => {
    const w = world(t);
    w.google.fail('publish', { code: 'PERMISSION_DENIED' });
    const res = await cli(w, ['setup', '--harness', 'codex']);
    assert.equal(res.code, 1);
    assert.ok(res.errLines.some((l) => l.startsWith('problem: ')), res.err);
    assertNoCliOrder(res.out + res.err, 'cli setup phase-2 publish refused');
  });

  test('non-TTY setup default-fallback note names main and --fallback without ordering a heyfleet setup command', async (t) => {
    const w = world(t);
    const res = await cli(w, ['setup', '--harness', 'codex'], { stdin: { isTTY: false } });
    assert.equal(res.code, 0, res.err);
    assert.ok(res.outLines.includes('fallback: main'), res.out);
    assert.ok(res.out.includes('--fallback'), res.out);
    assertNoCliOrder(res.out + res.err, 'cli setup default-fallback note');
  });
});

// ---------------------------------------------------------------- doctor

describe('heyfleet doctor (harness-plugins scenario "Doctor on a healthy machine")', { skip: SKIP }, () => {
  test('healthy: exit 0, a codex: line, one line per check, and ok at the end', async (t) => {
    const w = world(t);
    assert.equal((await cli(w, ['setup', '--harness', 'codex'])).code, 0);
    const res = await cli(w, ['doctor']);
    assert.equal(res.code, 0, res.out + res.err);
    assert.ok(res.outLines.includes('codex:'), res.out);
    for (const name of BASE_CHECKS) {
      assert.ok(res.outLines.some((l) => l.startsWith(`  ${name}: `)), `a line for ${name}`);
    }
    assert.equal(lastLine(res.out), 'ok');
  });

  test('--harness codex checks codex', async (t) => {
    const w = world(t);
    assert.equal((await cli(w, ['setup', '--harness', 'codex'])).code, 0);
    const res = await cli(w, ['doctor', '--harness', 'codex']);
    assert.equal(res.code, 0, res.out + res.err);
    assert.ok(res.outLines.includes('codex:'), res.out);
  });

  test('a problem found (inbox missing): exit 1, and <n> problem(s) at the end', async (t) => {
    const w = world(t);
    assert.equal((await cli(w, ['setup', '--harness', 'codex'])).code, 0);
    const { id } = identityFromFile(w.dir('codex'));
    w.google.remove(`inbox-${id}`);
    const res = await cli(w, ['doctor']);
    assert.equal(res.code, 1);
    const m = /^(\d+) problem/.exec(lastLine(res.out) ?? '');
    assert.ok(m, `ends with the count of problems: ${lastLine(res.out)}`);
    assert.ok(Number(m[1]) >= 1);
    assertNoCliOrder(res.out + res.err, 'cli doctor missing inbox');
  });

  test('gcloud signed out: exit 1, run: gcloud auth login printed', async (t) => {
    const w = world(t);
    assert.equal((await cli(w, ['setup', '--harness', 'codex'])).code, 0);
    w.setGcloud({ helper: 'fail' });
    const res = await cli(w, ['doctor']);
    assert.equal(res.code, 1);
    assert.ok((res.out + res.err).includes('run: gcloud auth login'));
  });

  test('nothing set up: exit 1, says not set up in plain words without ordering heyfleet setup, nothing made', async (t) => {
    const w = world(t);
    const res = await cli(w, ['doctor']);
    assert.equal(res.code, 1);
    const combined = res.out + res.err;
    assert.match(combined, /not set up/i, combined);
    assert.match(combined, PLAIN_SETUP_RETRY, combined);
    assertNoCliOrder(combined, 'cli doctor nothing set up');
    assert.deepEqual(fs.readdirSync(w.home), []);
  });
});

// ---------------------------------------------------------------- no secrets

describe('heyfleet prints no token, gcloud output or seed (identity-and-friends "Private keys stay inside")', { skip: SKIP }, () => {
  test('setup, setup again, doctor, and their failures', async (t) => {
    const w = world(t);
    const texts = [];
    const keep = (res) => texts.push(res.out, res.err);
    keep(await cli(w, ['setup', '--harness', 'codex', '--robot', ROBOT]));
    keep(await cli(w, ['setup', '--harness', 'codex']));
    keep(await cli(w, ['doctor']));
    w.setGcloud({ helper: 'fail' });
    keep(await cli(w, ['setup', '--harness', 'codex']));
    keep(await cli(w, ['doctor']));
    w.setGcloud({ impersonate: 'fail' });
    keep(await cli(w, ['doctor']));
    const me = identityFromFile(w.dir('codex'));
    for (const text of texts) assertNoSecrets(text, 'heyfleet output', me.seedForms);
  });
});

// ---------------------------------------------------------------- the file itself

describe('node core/cli.js runs as a program', { skip: SKIP }, () => {
  test('no argument: exit code 2 and the usage on stderr', () => {
    const res = spawnSync(process.execPath, [CLI], { encoding: 'utf8', timeout: 20_000 });
    assert.equal(res.status, 2, res.stderr);
    for (const h of HARNESS_NAMES) assert.ok(res.stderr.includes(h), `usage names ${h}`);
  });

  test('setup with an unknown harness: exit code 2', () => {
    const res = spawnSync(process.execPath, [CLI, 'setup', '--harness', 'vscode'], { encoding: 'utf8', timeout: 20_000 });
    assert.equal(res.status, 2, res.stderr);
  });

  test('doctor with HOME in a scratch folder and nothing set up: exit code 1, nothing made', (t) => {
    const s = scratch(t, 'issue12-cli-');
    const home = path.join(s.dir, 'home');
    const empty = path.join(s.dir, 'empty-bin');
    fs.mkdirSync(home);
    fs.mkdirSync(empty);
    const res = spawnSync(process.execPath, [CLI, 'doctor'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { HOME: home, PATH: empty },
    });
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const combined = res.stdout + res.stderr;
    assert.match(combined, /not set up/i, combined);
    assert.match(combined, PLAIN_SETUP_RETRY, combined);
    assertNoCliOrder(combined, 'spawned cli doctor nothing set up');
    assert.deepEqual(fs.readdirSync(home), []);
  });
});

// ================================================================ options given twice, and no success without a card

describe('an option given twice is a usage error', { skip: SKIP }, () => {
  for (const argv of [
    ['setup', '--harness', 'codex', '--harness', 'orca'],
    ['setup', '--harness', 'codex', '--harness', 'codex'],
    ['setup', '--harness', 'codex', '--person', 'a', '--person', 'b'],
    ['setup', '--harness', 'codex', '--project', 'p-1', '--project', 'p-2'],
    ['doctor', '--harness', 'codex', '--harness', 'orca'],
  ]) {
    test(`${JSON.stringify(argv)}: exit 2, usage, nothing written or run`, async (t) => {
      const w = world(t);
      const res = await cli(w, argv);
      assertUsage(w, res);
      assert.deepEqual(fs.readdirSync(w.home), [], 'nothing written');
      assert.deepEqual(w.gcloudRuns(), [], 'gcloud not run');
      assert.deepEqual(w.google.calls, [], 'Pub/Sub not called');
    });
  }
});

describe('the CLI never says already set up when no card was published', { skip: SKIP }, () => {
  test('a crashed holder and an empty card table: exit 1, a problem: line with plain setup-retry advice and no CLI order, no already set up', async (t) => {
    const w = world(t);
    w.google.fail('publish');
    assert.equal((await cli(w, ['setup', '--harness', 'codex'])).code, 1);
    w.google.clearFailures();
    setLeaseRow(path.join(w.dir('codex'), 'store.db'), { holder: 'crashed-mailroom', heartbeat: Date.now() });
    const res = await cli(w, ['setup', '--harness', 'codex'], { leaseWaitMs: 50, leasePollMs: 10 });
    assert.equal(res.code, 1, res.out + res.err);
    assert.ok(!res.outLines.includes('already set up'), res.out);
    assert.ok(res.errLines.some((l) => l.startsWith('problem: ') && PLAIN_SETUP_RETRY.test(l)), res.err);
    assertNoCliOrder(res.out + res.err, 'cli setup lease timeout');
    assert.deepEqual(w.google.published, []);
  });
});
