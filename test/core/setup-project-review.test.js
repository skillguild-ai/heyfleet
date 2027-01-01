// Independent tests of the project that setup keeps and doctor checks:
//   1. Every retry advice printed by `setup` keeps the `--project` the user
//      gave (and any topic flags), including:
//      (a) interrupted `config.json` write (renameSync ENOSPC),
//      (b) Phase 2 directory `ALREADY_EXISTS` mismatch,
//      (c) Phase 2 denied inbox `createSubscription` (`PERMISSION_DENIED`),
//      with a positive contrast when `--project` is omitted on saved `proj-a`.
//   2. `doctor` reports an unsupported saved Google Cloud project ID (including
//      legacy domain-scoped `example.com:legacy-id`) plainly as unsupported
//      without claiming project is missing, with zero Pub/Sub clients/calls,
//      contrasted against omitted/empty `project` (missing) and valid `proj-a`.
//
// Tested strictly through the public interfaces: setup(), doctor(), and CLI main().

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, doctor, CONFIG_FILE } from '../../core/setup.js';
import { main } from '../../core/cli.js';
import {
  SKIP,
  OWNER,
  world,
  identityFromFile,
  sink,
} from './helpers/setup-fakes.js';
import {
  assertNoCliOrder,
  assertNoCliOrders,
  assertProjectToken,
  assertSetupRetryAction,
  assertUserOnlyDeletion,
  assertWaitingMailWarning,
  hasServiceToken,
} from './helpers/cli-diagnostics.js';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const run = (w, opts = {}) => setup({ harness: 'codex', ...w.deps(), ...opts });
const check = (h, name) => h.checks.find((c) => c.name === name);

async function cli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, ...w.deps(extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

// Verify plain-word retry advice in stderr text or a `problems` array:
// names no CLI command (`heyfleet setup`, `gcloud ...`, `run setup`),
// verifies app name, exact whole-token project ID (when expected), and exact
// whole-token topic names inside the isolated retry action clause itself,
// requires user-only deletion plus waiting-mail warning when deletion is
// advised, and never leaks forbidden/old/gcloud projects.
function assertPlainRetryAdvice(
  source,
  {
    harness = 'codex',
    project,
    expectProject = project !== undefined,
    permissionProject = project,
    topicFlags = [],
    forbiddenProjects = [],
    subName,
    requireDelete = false,
    requirePermission = false,
  },
) {
  const lines = Array.isArray(source)
    ? source
    : String(source).split('\n').filter((l) => l.startsWith('problem: '));
  assert.ok(
    lines.length > 0,
    `expected at least one problem line, got:\n${Array.isArray(source) ? JSON.stringify(source) : source}`,
  );
  assertNoCliOrders(lines, 'setup retry advice');
  const targets = subName !== undefined ? lines.filter((l) => l.includes(subName)) : lines;
  assert.ok(
    targets.length > 0,
    `expected problem line mentioning ${subName}, got:\n${lines.join('\n')}`,
  );
  for (const line of targets) {
    const label = subName !== undefined ? `setup retry advice (${subName})` : 'setup retry advice';
    assertSetupRetryAction(
      line,
      {
        harness,
        project,
        expectProject,
        topicFlags,
        forbiddenProjects,
      },
      label,
    );
    if (requireDelete) {
      assertUserOnlyDeletion(line, label);
      assertWaitingMailWarning(line, label);
    }
    if (requirePermission) {
      assert.ok(hasServiceToken(line, 'pubsub.googleapis.com'), `403 advice must name pubsub.googleapis.com:\n${line}`);
      assert.ok(line.includes('Pub/Sub Editor'), `403 advice must name Pub/Sub Editor:\n${line}`);
      assert.ok(line.includes('roles/pubsub.editor'), `403 advice must name roles/pubsub.editor:\n${line}`);
      if (permissionProject !== undefined) {
        assertProjectToken(line, permissionProject, `${label} permission step`);
      }
    }
  }
}

function assertFinalStateOnProject(
  w,
  id,
  {
    project,
    messagesTopic = 'messages',
    directoryTopic = 'directory',
    forbiddenProjects = [],
    madeBefore,
    publishedBefore,
    expectCardPublish = true,
  },
) {
  const cfg = readJson(path.join(w.dir('codex'), CONFIG_FILE));
  assert.equal(cfg.project, project);
  if (messagesTopic === 'messages') {
    assert.equal(cfg.messagesTopic, undefined);
  } else {
    assert.equal(cfg.messagesTopic, messagesTopic);
  }
  if (directoryTopic === 'directory') {
    assert.equal(cfg.directoryTopic, undefined);
  } else {
    assert.equal(cfg.directoryTopic, directoryTopic);
  }

  const newClients = w.google.made.slice(madeBefore);
  assert.ok(newClients.length > 0, 'expected retry to create Pub/Sub clients');
  for (const client of newClients) {
    assert.equal(client.project, project, `unexpected Pub/Sub client project: ${JSON.stringify(client)}`);
  }

  const inbox = w.google.get(`inbox-${id}`, project);
  const dir = w.google.get(`dir-${id}`, project);
  assert.ok(inbox, `expected inbox-${id} in ${project}`);
  assert.ok(dir, `expected dir-${id} in ${project}`);
  assert.equal(inbox.topic, `projects/${project}/topics/${messagesTopic}`);
  assert.equal(dir.topic, `projects/${project}/topics/${directoryTopic}`);

  const newPublishes = w.google.published.slice(publishedBefore);
  if (expectCardPublish) {
    assert.ok(newPublishes.length >= 1, `expected card publish in ${project}`);
    assert.equal(newPublishes.at(-1).client.project, project);
    assert.equal(newPublishes.at(-1).topic, directoryTopic);
  } else {
    assert.equal(newPublishes.length, 0, `card should remain fresh on ${project}/${directoryTopic} without republishing`);
  }

  for (const badProj of forbiddenProjects) {
    assert.equal(
      newClients.some((c) => c.project === badProj),
      false,
      `retry must not create Pub/Sub client in ${badProj}`,
    );
  }
}

// ============================================================ Requirement 1

describe('every setup retry advice keeps --project (and topic flags) and executes cleanly', { skip: SKIP }, () => {
  test('1(a) interrupted config.json write (ENOSPC on renameSync) keeps --project and topic flags in CLI retry advice and retrying completes on proj-b', async (t) => {
    const cases = [
      {
        label: '--project proj-b only',
        argv: ['setup', '--harness', 'codex', '--project', 'proj-b'],
        topicFlags: [],
        messagesTopic: 'messages',
        directoryTopic: 'directory',
      },
      {
        label: '--project proj-b --messages-topic msg-custom',
        argv: ['setup', '--harness', 'codex', '--project', 'proj-b', '--messages-topic', 'msg-custom'],
        topicFlags: [['--messages-topic', 'msg-custom']],
        messagesTopic: 'msg-custom',
        directoryTopic: 'directory',
      },
      {
        label: '--project proj-b --directory-topic dir-custom',
        argv: ['setup', '--harness', 'codex', '--project', 'proj-b', '--directory-topic', 'dir-custom'],
        topicFlags: [['--directory-topic', 'dir-custom']],
        messagesTopic: 'messages',
        directoryTopic: 'dir-custom',
      },
      {
        label: '--project proj-b --messages-topic msg-custom --directory-topic dir-custom',
        argv: [
          'setup', '--harness', 'codex', '--project', 'proj-b',
          '--messages-topic', 'msg-custom', '--directory-topic', 'dir-custom',
        ],
        topicFlags: [['--messages-topic', 'msg-custom'], ['--directory-topic', 'dir-custom']],
        messagesTopic: 'msg-custom',
        directoryTopic: 'dir-custom',
      },
    ];

    for (const c of cases) {
      await t.test(c.label, async (st) => {
        const w = world(st);
        w.setGcloud({ project: 'gcloud-other-proj' });

        const first = await cli(w, ['setup', '--harness', 'codex', '--project', 'proj-a']);
        assert.equal(first.code, 0, first.out + first.err);
        const { id } = identityFromFile(w.dir('codex'));
        const cfgFile = path.join(w.dir('codex'), CONFIG_FILE);

        const realRenameSync = fs.renameSync;
        let failRename = true;
        st.mock.method(fs, 'renameSync', (from, to) => {
          if (failRename && path.basename(String(to)) === CONFIG_FILE) {
            const err = new Error('ENOSPC: no space left on device, rename');
            err.code = 'ENOSPC';
            throw err;
          }
          return realRenameSync.call(fs, from, to);
        });

        let failed;
        try {
          failed = await cli(w, c.argv);
        } finally {
          failRename = false;
        }

        assert.equal(failed.code, 1, `expected CLI failure:\n${failed.out}\n${failed.err}`);
        assert.equal(readJson(cfgFile).project, 'proj-a', 'config.json must still hold proj-a after failed rename');

        assertPlainRetryAdvice(failed.err, {
          project: 'proj-b',
          topicFlags: c.topicFlags,
          forbiddenProjects: ['proj-a', 'gcloud-other-proj'],
        });

        const madeBefore = w.google.made.length;
        const publishedBefore = w.google.published.length;
        const retried = await cli(w, c.argv);
        assert.equal(retried.code, 0, `retrying ${JSON.stringify(c.argv)} failed:\n${retried.out}\n${retried.err}`);

        assertFinalStateOnProject(w, id, {
          project: 'proj-b',
          messagesTopic: c.messagesTopic,
          directoryTopic: c.directoryTopic,
          forbiddenProjects: ['proj-a', 'gcloud-other-proj'],
          madeBefore,
          publishedBefore,
        });
      });
    }
  });

  test('1(a) setup() API interrupted config.json write returns ok: false, incomplete: true with retry command keeping --project and topics', async (t) => {
    const w = world(t);
    w.setGcloud({ project: 'gcloud-other-proj' });

    const first = await run(w, { project: 'proj-a' });
    assert.equal(first.ok, true, JSON.stringify(first.problems));
    const { id } = identityFromFile(w.dir('codex'));
    const cfgFile = path.join(w.dir('codex'), CONFIG_FILE);

    const realRenameSync = fs.renameSync;
    let failRename = true;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (failRename && path.basename(String(to)) === CONFIG_FILE) {
        const err = new Error('ENOSPC: no space left on device, rename');
        err.code = 'ENOSPC';
        throw err;
      }
      return realRenameSync.call(fs, from, to);
    });

    let failed;
    try {
      failed = await run(w, { project: 'proj-b', messagesTopic: 'msg-custom', directoryTopic: 'dir-custom' });
    } finally {
      failRename = false;
    }

    assert.equal(failed.ok, false);
    assert.equal(failed.incomplete, true);
    assert.equal(readJson(cfgFile).project, 'proj-a');

    assertPlainRetryAdvice(failed.problems, {
      project: 'proj-b',
      topicFlags: [['--messages-topic', 'msg-custom'], ['--directory-topic', 'dir-custom']],
      forbiddenProjects: ['proj-a', 'gcloud-other-proj'],
    });

    const madeBefore = w.google.made.length;
    const publishedBefore = w.google.published.length;
    const retried = await run(w, { project: 'proj-b', messagesTopic: 'msg-custom', directoryTopic: 'dir-custom' });
    assert.equal(retried.ok, true, JSON.stringify(retried.problems));
    assertFinalStateOnProject(w, id, {
      project: 'proj-b',
      messagesTopic: 'msg-custom',
      directoryTopic: 'dir-custom',
      forbiddenProjects: ['proj-a', 'gcloud-other-proj'],
      madeBefore,
      publishedBefore,
    });
  });

  test('1(b) Phase 2 directory ALREADY_EXISTS mismatch keeps --project (and topic flags) in retry advice and retrying succeeds after deleting bad dir-<id>', async (t) => {
    const cases = [
      {
        label: 'CLI --project proj-b',
        via: 'cli',
        argv: ['setup', '--harness', 'codex', '--project', 'proj-b'],
        topicFlags: [],
        messagesTopic: 'messages',
        directoryTopic: 'directory',
      },
      {
        label: 'CLI --project proj-b --directory-topic dir-custom',
        via: 'cli',
        argv: ['setup', '--harness', 'codex', '--project', 'proj-b', '--directory-topic', 'dir-custom'],
        topicFlags: [['--directory-topic', 'dir-custom']],
        messagesTopic: 'messages',
        directoryTopic: 'dir-custom',
      },
      {
        label: 'setup() API --project proj-b --messages-topic msg-custom --directory-topic dir-custom',
        via: 'api',
        opts: { project: 'proj-b', messagesTopic: 'msg-custom', directoryTopic: 'dir-custom' },
        topicFlags: [['--messages-topic', 'msg-custom'], ['--directory-topic', 'dir-custom']],
        messagesTopic: 'msg-custom',
        directoryTopic: 'dir-custom',
      },
    ];

    for (const c of cases) {
      await t.test(c.label, async (st) => {
        const w = world(st);
        w.setGcloud({ project: 'gcloud-other-proj' });

        const first = await run(w, { project: 'proj-a' });
        assert.equal(first.ok, true, JSON.stringify(first.problems));
        const { id } = identityFromFile(w.dir('codex'));

        w.google.conflictOnCreate('dir-', 0, { topic: 'projects/proj-b/topics/wrong-directory' });

        let advice;
        if (c.via === 'cli') {
          const failed = await cli(w, c.argv);
          assert.equal(failed.code, 1, failed.out + failed.err);
          advice = failed.err;
        } else {
          const failed = await run(w, c.opts);
          assert.equal(failed.ok, false);
          assert.equal(failed.incomplete, true);
          advice = failed.problems;
        }

        assertPlainRetryAdvice(advice, {
          project: 'proj-b',
          topicFlags: c.topicFlags,
          forbiddenProjects: ['proj-a', 'gcloud-other-proj'],
          subName: `dir-${id}`,
          requireDelete: true,
        });

        // Remove the bad dir-<id> in proj-b, then retry with the same selected options.
        w.google.remove(`dir-${id}`, 'proj-b');
        const madeBefore = w.google.made.length;
        const publishedBefore = w.google.published.length;

        if (c.via === 'cli') {
          const retried = await cli(w, c.argv);
          assert.equal(retried.code, 0, `retrying ${JSON.stringify(c.argv)} failed:\n${retried.out}\n${retried.err}`);
        } else {
          const retried = await run(w, c.opts);
          assert.equal(retried.ok, true, JSON.stringify(retried.problems));
        }
        assertFinalStateOnProject(w, id, {
          project: 'proj-b',
          messagesTopic: c.messagesTopic,
          directoryTopic: c.directoryTopic,
          forbiddenProjects: ['proj-a', 'gcloud-other-proj'],
          madeBefore,
          publishedBefore,
        });
      });
    }
  });

  test('1(c) Phase 2 denied inbox createSubscription (PERMISSION_DENIED) keeps --project (and topic flags) in retry advice and retrying succeeds', async (t) => {
    const cases = [
      {
        label: 'CLI --project proj-b',
        via: 'cli',
        argv: ['setup', '--harness', 'codex', '--project', 'proj-b'],
        topicFlags: [],
        messagesTopic: 'messages',
        directoryTopic: 'directory',
      },
      {
        label: 'CLI --project proj-b --messages-topic msg-custom',
        via: 'cli',
        argv: ['setup', '--harness', 'codex', '--project', 'proj-b', '--messages-topic', 'msg-custom'],
        topicFlags: [['--messages-topic', 'msg-custom']],
        messagesTopic: 'msg-custom',
        directoryTopic: 'directory',
      },
      {
        label: 'setup() API --project proj-b --messages-topic msg-custom',
        via: 'api',
        opts: { project: 'proj-b', messagesTopic: 'msg-custom' },
        topicFlags: [['--messages-topic', 'msg-custom']],
        messagesTopic: 'msg-custom',
        directoryTopic: 'directory',
      },
    ];

    for (const c of cases) {
      await t.test(c.label, async (st) => {
        const w = world(st);
        w.setGcloud({ project: 'gcloud-other-proj' });

        const first = await run(w, { project: 'proj-a' });
        assert.equal(first.ok, true, JSON.stringify(first.problems));
        const { id } = identityFromFile(w.dir('codex'));

        w.google.fail('createSubscription', { prefix: 'inbox-', code: 'PERMISSION_DENIED', times: 1 });

        let advice;
        if (c.via === 'cli') {
          const failed = await cli(w, c.argv);
          assert.equal(failed.code, 1, failed.out + failed.err);
          advice = failed.err;
        } else {
          const failed = await run(w, c.opts);
          assert.equal(failed.ok, false);
          assert.equal(failed.incomplete, true);
          advice = failed.problems;
        }

        assertPlainRetryAdvice(advice, {
          project: 'proj-b',
          topicFlags: c.topicFlags,
          forbiddenProjects: ['proj-a', 'gcloud-other-proj'],
          requirePermission: true,
        });

        w.google.clearFailures();
        const madeBefore = w.google.made.length;
        const publishedBefore = w.google.published.length;

        if (c.via === 'cli') {
          const retried = await cli(w, c.argv);
          assert.equal(retried.code, 0, `retrying ${JSON.stringify(c.argv)} failed:\n${retried.out}\n${retried.err}`);
        } else {
          const retried = await run(w, c.opts);
          assert.equal(retried.ok, true, JSON.stringify(retried.problems));
        }
        assertFinalStateOnProject(w, id, {
          project: 'proj-b',
          messagesTopic: c.messagesTopic,
          directoryTopic: c.directoryTopic,
          forbiddenProjects: ['proj-a', 'gcloud-other-proj'],
          madeBefore,
          publishedBefore,
        });
      });
    }
  });

  test('positive contrast: Phase 2 failure on saved proj-a WITHOUT --project retries onto saved proj-a and never gcloud active project', async (t) => {
    await t.test('denied inbox create while changing --messages-topic on saved proj-a', async (st) => {
      const w = world(st);
      const first = await cli(w, ['setup', '--harness', 'codex', '--project', 'proj-a']);
      assert.equal(first.code, 0, first.out + first.err);
      const { id } = identityFromFile(w.dir('codex'));

      // Point gcloud at an unrelated active project to prove retry stays on saved proj-a.
      w.setGcloud({ project: 'gcloud-unrelated-proj' });
      // Remove existing inbox-<id> in proj-a so Phase 1 passes and Phase 2 attempts to create it.
      w.google.remove(`inbox-${id}`, 'proj-a');
      w.google.fail('createSubscription', { prefix: 'inbox-', code: 'PERMISSION_DENIED', times: 1 });

      const failed = await cli(w, ['setup', '--harness', 'codex', '--messages-topic', 'msg-custom']);
      assert.equal(failed.code, 1, failed.out + failed.err);

      assertPlainRetryAdvice(failed.err, {
        expectProject: false,
        permissionProject: 'proj-a',
        topicFlags: [['--messages-topic', 'msg-custom']],
        forbiddenProjects: ['gcloud-unrelated-proj'],
        requirePermission: true,
      });

      w.google.clearFailures();
      const madeBefore = w.google.made.length;
      const publishedBefore = w.google.published.length;

      const retried = await cli(w, ['setup', '--harness', 'codex', '--messages-topic', 'msg-custom']);
      assert.equal(retried.code, 0, `retry failed:\n${retried.out}\n${retried.err}`);

      assertFinalStateOnProject(w, id, {
        project: 'proj-a',
        messagesTopic: 'msg-custom',
        directoryTopic: 'directory',
        forbiddenProjects: ['gcloud-unrelated-proj'],
        madeBefore,
        publishedBefore,
        expectCardPublish: false,
      });
      assert.equal(w.google.get(`inbox-${id}`, 'gcloud-unrelated-proj'), undefined);
    });

    await t.test('interrupted config.json write while changing --messages-topic on saved proj-a', async (st) => {
      const w = world(st);
      const first = await cli(w, ['setup', '--harness', 'codex', '--project', 'proj-a']);
      assert.equal(first.code, 0, first.out + first.err);
      const { id } = identityFromFile(w.dir('codex'));

      w.setGcloud({ project: 'gcloud-unrelated-proj' });
      w.google.remove(`inbox-${id}`, 'proj-a');

      const realRenameSync = fs.renameSync;
      let failRename = true;
      st.mock.method(fs, 'renameSync', (from, to) => {
        if (failRename && path.basename(String(to)) === CONFIG_FILE) {
          const err = new Error('ENOSPC: no space left on device, rename');
          err.code = 'ENOSPC';
          throw err;
        }
        return realRenameSync.call(fs, from, to);
      });

      let failed;
      try {
        failed = await cli(w, ['setup', '--harness', 'codex', '--messages-topic', 'msg-custom']);
      } finally {
        failRename = false;
      }

      assert.equal(failed.code, 1, failed.out + failed.err);
      assertPlainRetryAdvice(failed.err, {
        topicFlags: [['--messages-topic', 'msg-custom']],
        forbiddenProjects: ['gcloud-unrelated-proj'],
      });

      const madeBefore = w.google.made.length;
      const publishedBefore = w.google.published.length;
      const retried = await cli(w, ['setup', '--harness', 'codex', '--messages-topic', 'msg-custom']);
      assert.equal(retried.code, 0, retried.out + retried.err);
      assertFinalStateOnProject(w, id, {
        project: 'proj-a',
        messagesTopic: 'msg-custom',
        directoryTopic: 'directory',
        forbiddenProjects: ['gcloud-unrelated-proj'],
        madeBefore,
        publishedBefore,
        expectCardPublish: false,
      });
      assert.equal(w.google.get(`inbox-${id}`, 'gcloud-unrelated-proj'), undefined);
    });
  });
});

// ============================================================ Requirement 2

describe('doctor distinguishes unsupported saved project IDs from missing project', { skip: SKIP }, () => {
  const UNSUPPORTED_PROJECTS = [
    ['legacy domain-scoped ID', 'example.com:legacy-id'],
    ['slash', 'bad/id'],
    ['uppercase', 'BadProj'],
    ['too short (5 chars)', 'a1234'],
    ['trailing hyphen', 'abcdef-'],
  ];

  test('unsupported saved project ID with account present fails config check as unsupported (not missing) with zero Pub/Sub calls', async (t) => {
    for (const [label, badProject] of UNSUPPORTED_PROJECTS) {
      await t.test(label, async (st) => {
        const w = world(st);
        const first = await run(w, { project: 'proj-a' });
        assert.equal(first.ok, true, JSON.stringify(first.problems));

        const cfgFile = path.join(w.dir('codex'), CONFIG_FILE);
        const cfg = readJson(cfgFile);
        assert.equal(cfg.account, OWNER);
        cfg.project = badProject;
        writeJson(cfgFile, cfg);

        const madeBefore = w.google.made.length;
        const callsBefore = w.google.calls.length;

        const d = await doctor({ harness: 'codex', ...w.deps() });
        assert.equal(d.ok, false, `doctor must fail for saved project ${JSON.stringify(badProject)}`);
        assert.equal(w.google.made.length, madeBefore, 'doctor must create zero Pub/Sub clients');
        assert.equal(w.google.calls.length, callsBefore, 'doctor must make zero Pub/Sub calls');

        const cfgCheck = check(d.harnesses[0], 'config');
        assert.ok(cfgCheck, `expected config check in ${JSON.stringify(d.harnesses[0]?.checks)}`);
        assert.equal(cfgCheck.ok, false, `config check must fail: ${JSON.stringify(cfgCheck)}`);
        assert.match(
          cfgCheck.text,
          /not (?:a )?supported|unsupported/i,
          `config check must say saved project ID is not supported, got: ${JSON.stringify(cfgCheck.text)}`,
        );
        assert.match(
          cfgCheck.text,
          /project/i,
          `config check must name project, got: ${JSON.stringify(cfgCheck.text)}`,
        );
        assert.doesNotMatch(
          cfgCheck.text,
          /has no project|\bno project\b|\bmissing\b/i,
          `config check must not claim project is missing, got: ${JSON.stringify(cfgCheck.text)}`,
        );
        assertNoCliOrder(cfgCheck.text, `doctor unsupported project ${label}`);
      });
    }
  });

  test('CLI doctor reports legacy domain-scoped project ID as unsupported (not missing) with exit 1 and zero Pub/Sub calls', async (t) => {
    const w = world(t);
    assert.equal((await cli(w, ['setup', '--harness', 'codex', '--project', 'proj-a'])).code, 0);

    const cfgFile = path.join(w.dir('codex'), CONFIG_FILE);
    const cfg = readJson(cfgFile);
    cfg.project = 'example.com:legacy-id';
    writeJson(cfgFile, cfg);

    const madeBefore = w.google.made.length;
    const callsBefore = w.google.calls.length;

    const res = await cli(w, ['doctor', '--harness', 'codex']);
    assert.equal(res.code, 1, res.out + res.err);
    assert.equal(w.google.made.length, madeBefore, 'CLI doctor must create zero Pub/Sub clients');
    assert.equal(w.google.calls.length, callsBefore, 'CLI doctor must make zero Pub/Sub calls');

    const configLine = res.outLines.find((l) => l.startsWith('  config: '));
    assert.ok(configLine, `expected "  config: ..." line in doctor stdout:\n${res.out}`);
    assert.match(configLine, /not (?:a )?supported|unsupported/i, configLine);
    assert.doesNotMatch(configLine, /has no project|\bno project\b|\bmissing\b/i, configLine);
    assertNoCliOrder(configLine, 'CLI doctor unsupported project');
  });

  test('positive contrast: omitted or empty project still reports missing, and valid proj-a passes doctor', async (t) => {
    for (const [label, mutate] of [
      ['omitted project key', (cfg) => { delete cfg.project; }],
      ['empty string project', (cfg) => { cfg.project = ''; }],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        const first = await run(w, { project: 'proj-a' });
        assert.equal(first.ok, true, JSON.stringify(first.problems));

        const cfgFile = path.join(w.dir('codex'), CONFIG_FILE);
        const cfg = readJson(cfgFile);
        mutate(cfg);
        writeJson(cfgFile, cfg);

        const madeBefore = w.google.made.length;
        const callsBefore = w.google.calls.length;

        const d = await doctor({ harness: 'codex', ...w.deps() });
        assert.equal(d.ok, false);
        assert.equal(w.google.made.length, madeBefore, 'doctor must create zero Pub/Sub clients');
        assert.equal(w.google.calls.length, callsBefore, 'doctor must make zero Pub/Sub calls');

        const cfgCheck = check(d.harnesses[0], 'config');
        assert.ok(cfgCheck && cfgCheck.ok === false, `expected failing config check: ${JSON.stringify(cfgCheck)}`);
        assert.match(
          cfgCheck.text,
          /has no project|\bno project\b|\bmissing\b/i,
          `omitted/empty project must report as missing, got: ${JSON.stringify(cfgCheck.text)}`,
        );
        assertNoCliOrder(cfgCheck.text, `doctor missing project ${label}`);

        // Positive contrast: restoring valid proj-a makes doctor pass and probe Pub/Sub.
        cfg.project = 'proj-a';
        writeJson(cfgFile, cfg);
        const ok = await doctor({ harness: 'codex', ...w.deps() });
        assert.equal(ok.ok, true, JSON.stringify(ok.problems));
        assert.equal(check(ok.harnesses[0], 'config').ok, true);
        assert.ok(w.google.made.length > madeBefore, 'healthy doctor should probe Pub/Sub');
      });
    }
  });
});
