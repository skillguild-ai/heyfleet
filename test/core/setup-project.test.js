// Independent tests that setup keeps the project it was given.
//
// Requirements:
//   1. `setup` refuses a `--project` value that is not a valid Google Cloud
//      project ID before running gcloud, making any Pub/Sub client/call, or
//      writing anything (first run and rerun); malformed gcloud active project
//      on first run and malformed saved project in `doctor` are also refused
//      before making a Pub/Sub client.
//   2. A malformed `project` saved in `config.json` makes a repeat `setup`
//      (without `--project`) stop in Phase 1 with a plain message naming
//      `--project`; it never falls through to gcloud's active project, makes
//      no Pub/Sub client/call, and leaves `config.json` unchanged. Passing a
//      valid `--project` repairs `config.json` and succeeds.
//   3. Retry advice after a failed topic or subscription change (Phase 1
//      refusal and Phase 2 ALREADY_EXISTS race) keeps the `--project` the user
//      gave so it never points at the saved project instead.
//
// Tested strictly through the public interfaces: setup(), doctor(), and CLI main().

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, doctor, MESSAGES_TOPIC, CONFIG_FILE } from '../../core/setup.js';
import { DIRECTORY_TOPIC } from '../../core/pubsub.js';
import { main } from '../../core/cli.js';
import {
  SKIP,
  world,
  snapshot,
  identityFromFile,
  isGetProject,
  sink,
} from './helpers/setup-fakes.js';
import { assertNoCliOrder, assertNoCliOrders, PLAIN_SETUP_RETRY } from './helpers/cli-diagnostics.js';

const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const run = (w, opts = {}) => setup({ harness: 'codex', ...w.deps(), ...opts });

async function cli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, ...w.deps(extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

function cloneSubToProject(w, fromProject, toProject, subName, overrides = {}) {
  const base = w.google.get(subName, fromProject);
  assert.ok(base, `expected base subscription ${subName} in ${fromProject}`);
  const copy = structuredClone(base);
  copy.name = `projects/${toProject}/subscriptions/${subName}`;
  copy.topic = copy.topic.replace(`projects/${fromProject}/`, `projects/${toProject}/`);
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete copy[k];
    else copy[k] = v;
  }
  w.google.subs.set(copy.name, copy);
}

function assertRetryAdvice(problems, { subName, targetProject, forbiddenProjects = [], expectProjectFlag = true, topicFlags = [] }) {
  const forSub = problems.filter((p) => p.includes(subName));
  assert.ok(forSub.length > 0, `expected retry advice mentioning ${subName}, got: ${JSON.stringify(problems)}`);
  for (const p of forSub) {
    assertNoCliOrder(p, `retry advice for ${subName}`);
    assert.ok(p.includes(subName), `advice must name ${subName}: ${p}`);
    assert.ok(p.includes(targetProject), `advice must name project ${targetProject}: ${p}`);
    assert.match(p, /\bdelet(?:e|ing)\b/i, `advice must mention deleting the subscription: ${p}`);
    assert.match(p, /\b(?:user|you|yourself|Google Cloud Console)\b/i, `deletion must be left to the user (e.g. Google Cloud Console): ${p}`);
    assert.match(p, PLAIN_SETUP_RETRY, `advice must tell how to retry setup in plain words: ${p}`);
    if (subName.startsWith('inbox-')) {
      assert.match(
        p,
        /\blos(?:e|es|ing)\b[^.\n]*\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b|\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b[^.\n]*\blos(?:e|es|t)\b/i,
        `inbox deletion advice must warn that deleting loses waiting inbox messages/mail: ${p}`,
      );
    }
    for (const badProj of forbiddenProjects) {
      assert.ok(!p.includes(badProj), `advice must not leak ${badProj}: ${p}`);
    }
    if (expectProjectFlag) {
      assert.ok(p.includes(targetProject), `retry advice must preserve selected project ${targetProject}: ${p}`);
    }
    for (const [, value] of topicFlags) {
      assert.ok(p.includes(value), `retry advice must preserve selected topic ${value}: ${p}`);
    }
  }
}

// ============================================================ Requirement 1

describe('strict GCP project ID validation before gcloud, Pub/Sub, or writes', { skip: SKIP }, () => {
  const INVALID_PROJECTS = [
    ['slash', 'bad/id'],
    ['uppercase', 'BadProj'],
    ['all-caps', 'EXAMPLE-PROJECT'],
    ['too short (5 chars)', 'a1234'],
    ['too long (31 chars)', `a${'b'.repeat(29)}c`],
    ['starts with digit', '1abcde'],
    ['starts with hyphen', '-abcde'],
    ['ends with hyphen', 'abcdef-'],
    ['internal space', 'bad proj'],
    ['leading space', ' proj-ab'],
    ['trailing space', 'proj-ab '],
    ['trailing newline', 'proj-ab\n'],
    ['underscore', 'bad_id'],
    ['dot', 'bad.id'],
    ['colon', 'proj:id'],
    ['gcloud unset sentinel', '(unset)'],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['number', 123456],
    ['object', { id: 'proj-a' }],
    ['null', null],
  ];

  test('first run refuses invalid --project before running gcloud, creating Pub/Sub client, or writing', async (t) => {
    assert.equal(`a${'b'.repeat(29)}c`.length, 31);
    for (const [label, bad] of INVALID_PROJECTS) {
      await t.test(label, async (st) => {
        const w = world(st);
        w.setGcloud({ project: 'valid-gcloud-proj' });
        const r = await run(w, { project: bad });

        assert.equal(r.ok, false, `expected refusal for ${JSON.stringify(bad)}`);
        assert.ok(!r.incomplete, `must be a Phase 1 refusal, not incomplete: ${JSON.stringify(r)}`);
        assert.deepEqual(r.changes, []);
        assert.ok(
          r.problems.some((p) => p.includes('--project')),
          `expected a plain problem naming --project, got: ${JSON.stringify(r.problems)}`,
        );
        assertNoCliOrders(r.problems, `invalid --project ${label}`);
        assert.deepEqual(w.gcloudRuns(), [], `gcloud must not run for invalid --project ${JSON.stringify(bad)}`);
        assert.deepEqual(w.google.made, [], 'no Pub/Sub client may be created');
        assert.deepEqual(w.google.calls, [], 'no Pub/Sub call may be made');
        assert.equal(fs.existsSync(w.dir('codex')), false, 'harness folder must not be created');
      });
    }
  });

  test('boundary-valid --project IDs (6 chars and 30 chars) are accepted without calling gcloud get-value project', async (t) => {
    const valid30 = `a${'0-123456789'.repeat(2)}abcdefz`;
    assert.equal(valid30.length, 30);

    for (const [label, valid] of [
      ['6 chars ending in digit', 'a12345'],
      ['6 chars with hyphens', 'a-b-c0'],
      ['30 chars max boundary', valid30],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        w.setGcloud({ project: '' });
        const r = await run(w, { project: valid });

        assert.equal(r.ok, true, JSON.stringify(r.problems));
        assert.equal(r.project, valid);
        assert.equal(readJson(path.join(w.dir('codex'), CONFIG_FILE)).project, valid);
        assert.ok(w.google.made.length > 0, 'expected Pub/Sub client to be created');
        assert.ok(w.google.made.every((c) => c.project === valid), `clients: ${JSON.stringify(w.google.made)}`);
        assert.deepEqual(w.gcloudRuns().filter(isGetProject), [], 'must not query gcloud project when --project is given');
      });
    }
  });

  test('repeat setup refuses invalid --project before gcloud or Pub/Sub and never falls back to saved or gcloud project', async (t) => {
    for (const [label, bad] of [
      ['slash', 'bad/id'],
      ['uppercase', 'BadProj'],
      ['too short (5 chars)', 'a1234'],
      ['too long (31 chars)', `a${'b'.repeat(29)}c`],
      ['ends with hyphen', 'abcdef-'],
      ['leading space', ' proj-b'],
      ['empty string', ''],
      ['unset sentinel', '(unset)'],
      ['number', 123456],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        w.setGcloud({ project: 'valid-gcloud-proj' });
        const first = await run(w, { project: 'proj-a' });
        assert.equal(first.ok, true, JSON.stringify(first.problems));

        const beforeSnap = snapshot(w.home);
        const gcloudBefore = w.gcloudRuns().length;
        const madeBefore = w.google.made.length;
        const callsBefore = w.google.calls.length;

        const r = await run(w, { project: bad });
        assert.equal(r.ok, false, `expected refusal for repeat --project ${JSON.stringify(bad)}`);
        assert.ok(!r.incomplete, `must be Phase 1 refusal: ${JSON.stringify(r)}`);
        assert.deepEqual(r.changes, []);
        assert.ok(r.problems.some((p) => p.includes('--project')), JSON.stringify(r.problems));
        assertNoCliOrders(r.problems, `repeat invalid --project ${label}`);
        assert.equal(w.gcloudRuns().length, gcloudBefore, 'gcloud must not run on invalid repeat --project');
        assert.equal(w.google.made.length, madeBefore, 'no new Pub/Sub client may be created');
        assert.equal(w.google.calls.length, callsBefore, 'no new Pub/Sub call may be made');
        assert.deepEqual(snapshot(w.home), beforeSnap, 'home files must remain unchanged');
        assert.equal(readJson(path.join(w.dir('codex'), CONFIG_FILE)).project, 'proj-a');
      });
    }
  });

  test('first run refuses a malformed active project returned by gcloud config get-value project before Pub/Sub or writes', async (t) => {
    for (const [label, bad] of [
      ['slash', 'bad/id'],
      ['uppercase', 'BadProj'],
      ['too short', 'a1234'],
      ['too long', `a${'b'.repeat(29)}c`],
      ['trailing hyphen', 'abcdef-'],
      ['internal space', 'bad proj'],
      ['underscore', 'bad_id'],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        w.setGcloud({ project: bad });
        const r = await run(w);

        assert.equal(r.ok, false, `expected refusal for gcloud project ${JSON.stringify(bad)}`);
        assert.ok(!r.incomplete, `must be Phase 1 refusal: ${JSON.stringify(r)}`);
        assert.deepEqual(r.changes, []);
        assert.ok(r.problems.some((p) => p.includes('--project')), JSON.stringify(r.problems));
        assertNoCliOrders(r.problems, `malformed gcloud project ${label}`);
        assert.ok(w.gcloudRuns().some(isGetProject), 'should have queried gcloud config get-value project');
        assert.deepEqual(w.google.made, [], 'no Pub/Sub client may be created');
        assert.deepEqual(w.google.calls, [], 'no Pub/Sub call may be made');
        assert.equal(fs.existsSync(w.dir('codex')), false, 'harness folder must not be created');
      });
    }
  });

  test('doctor rejects a malformed saved project in config.json without making a Pub/Sub client (with valid contrast)', async (t) => {
    for (const [label, bad] of [
      ['slash', 'bad/id'],
      ['space', 'bad proj'],
      ['uppercase', 'BadProj'],
      ['too short', 'a1234'],
      ['trailing hyphen', 'abcdef-'],
      ['empty', ''],
      ['null', null],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        const first = await run(w, { project: 'proj-a' });
        assert.equal(first.ok, true, JSON.stringify(first.problems));

        const cfgFile = path.join(w.dir('codex'), CONFIG_FILE);
        const cfg = readJson(cfgFile);
        cfg.project = bad;
        writeJson(cfgFile, cfg);

        const madeBefore = w.google.made.length;
        const callsBefore = w.google.calls.length;

        const d = await doctor({ harness: 'codex', ...w.deps() });
        assert.equal(d.ok, false, `expected doctor to fail for saved project ${JSON.stringify(bad)}`);
        assert.ok(d.problems.length > 0, 'doctor should report at least one problem');
        const configCheck = d.harnesses[0]?.checks.find((c) => c.name === 'config');
        assert.ok(configCheck && configCheck.ok === false, `expected failing config check: ${JSON.stringify(d.harnesses[0]?.checks)}`);
        assertNoCliOrder(configCheck.text, `doctor malformed project ${label}`);
        assertNoCliOrders(d.problems, `doctor malformed project problems ${label}`);
        assert.equal(w.google.made.length, madeBefore, 'doctor must not create a Pub/Sub client for malformed project');
        assert.equal(w.google.calls.length, callsBefore, 'doctor must not call Pub/Sub for malformed project');

        // Positive contrast: restoring valid project makes doctor pass and probe Pub/Sub.
        cfg.project = 'proj-a';
        writeJson(cfgFile, cfg);
        const ok = await doctor({ harness: 'codex', ...w.deps() });
        assert.equal(ok.ok, true, JSON.stringify(ok.problems));
        assert.ok(w.google.made.length > madeBefore, 'healthy doctor should probe Pub/Sub');
      });
    }
  });

  test('CLI setup refuses --project bad/id with exit 1 before gcloud/Pub/Sub/writes, and accepts valid boundary ID', async (t) => {
    const w = world(t);
    w.setGcloud({ project: 'valid-gcloud-proj' });

    const refused = await cli(w, ['setup', '--harness', 'codex', '--project', 'bad/id']);
    assert.equal(refused.code, 1, refused.out + refused.err);
    assert.ok(
      refused.errLines.some((l) => l.startsWith('problem: ') && l.includes('--project')),
      `expected problem line naming --project on stderr:\n${refused.err}`,
    );
    assert.deepEqual(w.gcloudRuns(), [], 'CLI must not run gcloud on invalid --project');
    assert.deepEqual(w.google.made, [], 'CLI must not create Pub/Sub client on invalid --project');
    assert.deepEqual(w.google.calls, [], 'CLI must not call Pub/Sub on invalid --project');
    assert.equal(fs.existsSync(w.dir('codex')), false, 'CLI must not write harness folder');

    // Positive contrast: valid 6-char project ID via CLI succeeds.
    const ok = await cli(w, ['setup', '--harness', 'codex', '--project', 'a12345']);
    assert.equal(ok.code, 0, ok.out + ok.err);
    assert.equal(readJson(path.join(w.dir('codex'), CONFIG_FILE)).project, 'a12345');
  });
});

// ============================================================ Requirement 2

describe('malformed saved project in config.json stops repeat setup without falling through to gcloud', { skip: SKIP }, () => {
  const MALFORMED_SAVED = [
    ['space ("bad proj")', 'bad proj'],
    ['slash ("bad/id")', 'bad/id'],
    ['empty string', ''],
    ['null', null],
    ['unset sentinel', '(unset)'],
    ['uppercase', 'BadProj'],
    ['too short', 'a1234'],
    ['trailing hyphen', 'abcdef-'],
    ['number', 123456],
  ];

  test('repeat setup without --project stops in phase 1 and never falls through to a valid gcloud active project', async (t) => {
    for (const [label, bad] of MALFORMED_SAVED) {
      await t.test(label, async (st) => {
        const w = world(st);
        const first = await run(w, { project: 'proj-a' });
        assert.equal(first.ok, true, JSON.stringify(first.problems));

        const cfgFile = path.join(w.dir('codex'), CONFIG_FILE);
        const cfg = readJson(cfgFile);
        cfg.project = bad;
        writeJson(cfgFile, cfg);

        // Configure gcloud with a valid active project to prove setup does NOT fall through to it.
        w.setGcloud({ project: 'gcloud-active-proj' });

        const beforeSnap = snapshot(w.home);
        const gcloudBefore = w.gcloudRuns().length;
        const madeBefore = w.google.made.length;
        const callsBefore = w.google.calls.length;

        const r = await run(w);
        assert.equal(r.ok, false, `expected repeat setup to refuse malformed saved project ${JSON.stringify(bad)}`);
        assert.ok(!r.incomplete, `must be Phase 1 refusal: ${JSON.stringify(r)}`);
        assert.deepEqual(r.changes, []);
        assert.ok(
          r.problems.some((p) => p.includes('--project')),
          `expected plain message naming --project, got: ${JSON.stringify(r.problems)}`,
        );
        assertNoCliOrders(r.problems, `malformed saved project ${label}`);
        assert.deepEqual(
          w.gcloudRuns().slice(gcloudBefore).filter(isGetProject),
          [],
          'must not fall through to gcloud config get-value project',
        );
        assert.equal(w.google.made.length, madeBefore, 'must not create a Pub/Sub client');
        assert.equal(w.google.calls.length, callsBefore, 'must not make any Pub/Sub call');
        assert.deepEqual(snapshot(w.home), beforeSnap, 'must not write or alter any files');
        assert.deepEqual(readJson(cfgFile).project, bad, 'config.json project must remain untouched');
      });
    }
  });

  test('passing a valid --project on repeat setup repairs a malformed saved project in config.json (API and CLI)', async (t) => {
    await t.test('setup() repairs malformed saved project when valid --project is passed', async (st) => {
      const w = world(st);
      const first = await run(w, { project: 'proj-a' });
      assert.equal(first.ok, true, JSON.stringify(first.problems));
      const { id } = identityFromFile(w.dir('codex'));

      const cfgFile = path.join(w.dir('codex'), CONFIG_FILE);
      const cfg = readJson(cfgFile);
      cfg.project = 'bad proj';
      writeJson(cfgFile, cfg);
      w.setGcloud({ project: 'gcloud-other-proj' });

      const repaired = await run(w, { project: 'proj-b' });
      assert.equal(repaired.ok, true, JSON.stringify(repaired.problems));
      assert.equal(repaired.project, 'proj-b');
      assert.equal(readJson(cfgFile).project, 'proj-b');
      assert.ok(w.google.get(`inbox-${id}`, 'proj-b'), 'inbox subscription created in proj-b');
      assert.ok(w.google.get(`dir-${id}`, 'proj-b'), 'dir subscription created in proj-b');
      assert.equal(w.google.get(`inbox-${id}`, 'gcloud-other-proj'), undefined, 'never touched gcloud active project');
    });

    await t.test('CLI setup stops on malformed saved project and repairs when given --project', async (st) => {
      const w = world(st);
      assert.equal((await cli(w, ['setup', '--harness', 'codex', '--project', 'proj-a'])).code, 0);

      const cfgFile = path.join(w.dir('codex'), CONFIG_FILE);
      const cfg = readJson(cfgFile);
      cfg.project = 'bad proj';
      writeJson(cfgFile, cfg);
      w.setGcloud({ project: 'gcloud-other-proj' });

      const stopped = await cli(w, ['setup', '--harness', 'codex']);
      assert.equal(stopped.code, 1, stopped.out + stopped.err);
      assert.ok(
        stopped.errLines.some((l) => l.startsWith('problem: ') && l.includes('--project')),
        `expected problem naming --project on stderr:\n${stopped.err}`,
      );
      assert.equal(readJson(cfgFile).project, 'bad proj');

      const fixed = await cli(w, ['setup', '--harness', 'codex', '--project', 'proj-c']);
      assert.equal(fixed.code, 0, fixed.out + fixed.err);
      assert.equal(readJson(cfgFile).project, 'proj-c');
    });
  });
});

// ============================================================ Requirement 3

describe('retry advice after failed topic/subscription change keeps --project', { skip: SKIP }, () => {
  test('Phase 1 refusal when switching saved proj-a to --project proj-b keeps --project proj-b for mismatched inbox/dir subscriptions', async (t) => {
    const cases = [
      {
        label: 'inbox wrong topic (project switch alone)',
        subPrefix: 'inbox',
        overrides: { topic: 'projects/proj-b/topics/wrong-messages' },
        opts: { project: 'proj-b' },
        topicFlags: [],
      },
      {
        label: 'inbox wrong filter (project switch alone)',
        subPrefix: 'inbox',
        overrides: { filter: 'attributes.to = "wrong-recipient"' },
        opts: { project: 'proj-b' },
        topicFlags: [],
      },
      {
        label: 'inbox expiring policy (project switch alone)',
        subPrefix: 'inbox',
        overrides: { expirationPolicy: { ttl: '2678400s' } },
        opts: { project: 'proj-b' },
        topicFlags: [],
      },
      {
        label: 'dir wrong topic (project switch alone)',
        subPrefix: 'dir',
        overrides: { topic: 'projects/proj-b/topics/wrong-directory' },
        opts: { project: 'proj-b' },
        topicFlags: [],
      },
      {
        label: 'dir expiring policy (project switch alone)',
        subPrefix: 'dir',
        overrides: { expirationPolicy: { ttl: '2678400s' } },
        opts: { project: 'proj-b' },
        topicFlags: [],
      },
      {
        label: 'inbox wrong topic (project switch + --messages-topic and --directory-topic)',
        subPrefix: 'inbox',
        overrides: { topic: 'projects/proj-b/topics/messages' },
        opts: { project: 'proj-b', messagesTopic: 'custom-msg', directoryTopic: 'custom-dir' },
        topicFlags: [['--messages-topic', 'custom-msg'], ['--directory-topic', 'custom-dir']],
      },
      {
        label: 'dir wrong topic (project switch + --messages-topic and --directory-topic)',
        subPrefix: 'dir',
        overrides: { topic: 'projects/proj-b/topics/directory' },
        opts: { project: 'proj-b', messagesTopic: 'custom-msg', directoryTopic: 'custom-dir' },
        topicFlags: [['--messages-topic', 'custom-msg'], ['--directory-topic', 'custom-dir']],
      },
    ];

    for (const c of cases) {
      await t.test(c.label, async (st) => {
        const w = world(st);
        const first = await run(w, { project: 'proj-a' });
        assert.equal(first.ok, true, JSON.stringify(first.problems));
        const { id } = identityFromFile(w.dir('codex'));
        const subName = `${c.subPrefix}-${id}`;

        cloneSubToProject(w, 'proj-a', 'proj-b', subName, c.overrides);

        const beforeSnap = snapshot(w.home);
        const mark = w.google.mark();

        const refused = await run(w, c.opts);
        assert.equal(refused.ok, false, 'expected Phase 1 refusal');
        assert.ok(!refused.incomplete, `must be Phase 1 refusal: ${JSON.stringify(refused)}`);
        assert.deepEqual(refused.changes, []);
        assert.deepEqual(w.google.since(mark).filter((call) => WRITES.includes(call.op)), [], 'no Pub/Sub writes on refusal');
        assert.deepEqual(snapshot(w.home), beforeSnap, 'home files must not change on Phase 1 refusal');
        assert.equal(readJson(path.join(w.dir('codex'), CONFIG_FILE)).project, 'proj-a');

        assertRetryAdvice(refused.problems, {
          subName,
          targetProject: 'proj-b',
          forbiddenProjects: ['proj-a'],
          expectProjectFlag: true,
          topicFlags: c.topicFlags,
        });

        // Positive contrast: deleting the mismatched subscription in proj-b and rerunning succeeds on proj-b.
        w.google.remove(subName, 'proj-b');
        const retried = await run(w, c.opts);
        assert.equal(retried.ok, true, JSON.stringify(retried.problems));
        assert.equal(retried.project, 'proj-b');
        assert.equal(readJson(path.join(w.dir('codex'), CONFIG_FILE)).project, 'proj-b');
      });
    }
  });

  test('Phase 2 ALREADY_EXISTS race on inbox-<id> in proj-b keeps --project proj-b in retry advice', async (t) => {
    const cases = [
      {
        label: 'inbox ALREADY_EXISTS with wrong topic (project switch alone)',
        change: { topic: 'projects/proj-b/topics/wrong-messages' },
        opts: { project: 'proj-b' },
        topicFlags: [],
      },
      {
        label: 'inbox ALREADY_EXISTS with wrong topic (project switch + topic flags)',
        change: { topic: 'projects/proj-b/topics/wrong-messages' },
        opts: { project: 'proj-b', messagesTopic: 'custom-msg', directoryTopic: 'custom-dir' },
        topicFlags: [['--messages-topic', 'custom-msg'], ['--directory-topic', 'custom-dir']],
      },
      {
        label: 'inbox ALREADY_EXISTS with missing filter (project switch + topic flags)',
        change: { filter: undefined },
        opts: { project: 'proj-b', messagesTopic: 'custom-msg', directoryTopic: 'custom-dir' },
        topicFlags: [['--messages-topic', 'custom-msg'], ['--directory-topic', 'custom-dir']],
      },
      {
        label: 'inbox ALREADY_EXISTS with expiring policy (project switch alone)',
        change: { expirationPolicy: { ttl: '2678400s' } },
        opts: { project: 'proj-b' },
        topicFlags: [],
      },
    ];

    for (const c of cases) {
      await t.test(c.label, async (st) => {
        const w = world(st);
        const first = await run(w, { project: 'proj-a' });
        assert.equal(first.ok, true, JSON.stringify(first.problems));
        const { id } = identityFromFile(w.dir('codex'));
        const subName = `inbox-${id}`;

        w.google.conflictOnCreate('inbox-', 0, c.change);

        const raced = await run(w, c.opts);
        assert.equal(raced.ok, false, 'expected Phase 2 failure after ALREADY_EXISTS mismatch');
        assert.equal(raced.incomplete, true, 'Phase 2 failure should set incomplete: true');

        assertRetryAdvice(raced.problems, {
          subName,
          targetProject: 'proj-b',
          forbiddenProjects: ['proj-a'],
          expectProjectFlag: true,
          topicFlags: c.topicFlags,
        });
      });
    }
  });

  test('positive contrast: repeat setup changing topic on saved proj-a WITHOUT --project does not point at another project, while WITH --project it keeps --project', async (t) => {
    const w = world(t);
    const first = await run(w, { project: 'proj-a' });
    assert.equal(first.ok, true, JSON.stringify(first.problems));
    const { id } = identityFromFile(w.dir('codex'));

    // Set gcloud active project to something else to ensure it never leaks into retry advice.
    w.setGcloud({ project: 'gcloud-other-proj' });

    // Without --project: changing only --messages-topic on saved proj-a fails on inbox-<id> in proj-a.
    const withoutProject = await run(w, { messagesTopic: 'alt-messages' });
    assert.equal(withoutProject.ok, false);
    assert.ok(!withoutProject.incomplete);
    assert.deepEqual(withoutProject.changes, []);
    assertRetryAdvice(withoutProject.problems, {
      subName: `inbox-${id}`,
      targetProject: 'proj-a',
      forbiddenProjects: ['gcloud-other-proj', 'proj-b'],
      expectProjectFlag: false,
      topicFlags: [['--messages-topic', 'alt-messages']],
    });
    assertNoCliOrders(withoutProject.problems, 'repeat setup without --project');

    // With --project proj-b: mismatched inbox-<id> in proj-b keeps --project proj-b and --messages-topic alt-messages.
    cloneSubToProject(w, 'proj-a', 'proj-b', `inbox-${id}`, { topic: `projects/proj-b/topics/${MESSAGES_TOPIC}` });
    const withProject = await run(w, { project: 'proj-b', messagesTopic: 'alt-messages', directoryTopic: DIRECTORY_TOPIC });
    assert.equal(withProject.ok, false);
    assert.ok(!withProject.incomplete);
    assert.deepEqual(withProject.changes, []);
    assertRetryAdvice(withProject.problems, {
      subName: `inbox-${id}`,
      targetProject: 'proj-b',
      forbiddenProjects: ['proj-a', 'gcloud-other-proj'],
      expectProjectFlag: true,
      topicFlags: [['--messages-topic', 'alt-messages'], ['--directory-topic', DIRECTORY_TOPIC]],
    });
  });

  test('CLI setup retry advice on failed switch to --project proj-b prints --project proj-b on stderr and leaves config.json on proj-a', async (t) => {
    const w = world(t);
    assert.equal((await cli(w, ['setup', '--harness', 'codex', '--project', 'proj-a'])).code, 0);
    const { id } = identityFromFile(w.dir('codex'));

    cloneSubToProject(w, 'proj-a', 'proj-b', `inbox-${id}`, { topic: 'projects/proj-b/topics/wrong-messages' });

    const refused = await cli(w, ['setup', '--harness', 'codex', '--project', 'proj-b']);
    assert.equal(refused.code, 1, refused.out + refused.err);
    assert.equal(readJson(path.join(w.dir('codex'), CONFIG_FILE)).project, 'proj-a');

    const problemLines = refused.errLines.filter((l) => l.startsWith('problem: '));
    assertRetryAdvice(problemLines, {
      subName: `inbox-${id}`,
      targetProject: 'proj-b',
      forbiddenProjects: ['proj-a'],
      expectProjectFlag: true,
    });
  });
});
