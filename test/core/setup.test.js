// Tests of setup and doctor, core/setup.js.
// Written from the spec, not from the code:
// - openspec/specs/harness-plugins "Setup and doctor" (scenario "Doctor on a healthy machine")
// - openspec/specs/identity-and-friends "One identity per person, machine and harness"
//   (scenarios "Setup twice", "Setup interrupted", "Signed out", "Two
//   harnesses on one machine") and "Private keys stay inside Heyfleet's code"
// - openspec/specs/message-delivery "Each identity has a lasting inbox in Google"
// - docs/design.md "Google Cloud layout" (inbox-<id> on messages with filter
//   attributes.to = "<id>", dir-<id> on directory, no expiry, seek back 31
//   days, 404 for ~10 s after a create) and "Each plugin" (Antigravity:
//   setup records the Node 26 path and the gcloud folder).
// gcloud is a fake script on a temporary PATH, Pub/Sub a fake client that
// keeps state; the home folder is a scratch folder under <repo>/.tmp.
// Expected values are worked out by hand or from identity.json through
// cardKeys/friendCode (not under test), never from setup or doctor.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import util from 'node:util';
import { readCard } from '../../core/directory.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import * as setupMod from '../../core/setup.js';
import {
  HARNESSES,
  MESSAGES_TOPIC,
  CONFIG_FILE,
  inboxSubscription,
  setup,
  doctor,
} from '../../core/setup.js';
import {
  SKIP,
  OWNER,
  OTHER,
  ROBOT,
  DAY,
  ID26,
  CODE52,
  PROJECT,
  HARNESS_NAMES,
  BASE_CHECKS,
  world,
  identityFromFile,
  snapshot,
  modeOf,
  assertNoSecrets,
  deepText,
  captureOutput,
  isGetValue,
  isGetProject,
  isConfigHelper,
  setLeaseRow,
} from './helpers/setup-fakes.js';
import { assertNoCliOrder, assertNoCliOrders, PLAIN_SETUP_RETRY } from './helpers/cli-diagnostics.js';
import { withoutCheckoutPath } from './helpers/checkout-path.js';

const STEPS = ['identity', 'config', 'store', 'inbox', 'directory', 'card'];
const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];
const filterFor = (id) => `attributes.to = "${id}"`; // docs/design.md, by hand
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const run = (w, opts = {}) => setup({ harness: 'codex', ...w.deps(), ...opts });
const check = (h, name) => h.checks.find((c) => c.name === name);

// Wraps world(t) so `<fakeNode> --version` answers in this process with no
// child, so no deadline decides the result (2027-01-02). Answers only when
// the launch path, cwd, and on-disk fixture still match; forwards original
// arguments unchanged on pass-through. Reuses one wrapper and version map per
// test `t` so repeated calls on the same `t` restore childProcess.execFile
// (with its promisify.custom) cleanly on t.after.
const fakeNodeVersionsByTest = new WeakMap();

function fakeNodeWorld(t) {
  const w = world(t);
  let versions = fakeNodeVersionsByTest.get(t);
  if (!versions) {
    versions = new Map();
    fakeNodeVersionsByTest.set(t, versions);
    const realExecFile = childProcess.execFile;
    const realCustom = realExecFile[util.promisify.custom];
    const lookup = (file, args, options) => {
      if (typeof file !== 'string' || file.length === 0 || file.includes('\0')) return undefined;
      if (!Array.isArray(args) || args.length !== 1 || args[0] !== '--version') return undefined;
      if (file.endsWith('/') || file.endsWith('\\') || file.endsWith(path.sep)) return undefined;
      if (!file.includes('/') && !file.includes('\\') && !file.includes(path.sep)) return undefined;
      if (options !== undefined && options !== null && typeof options !== 'object') return undefined;
      if (options?.shell) return undefined;
      const hasOpts = options && typeof options === 'object';
      if (hasOpts && options.cwd !== undefined && options.cwd !== null) {
        if (typeof options.cwd !== 'string') return undefined;
        try {
          if (!fs.statSync(options.cwd).isDirectory()) return undefined;
        } catch {
          return undefined;
        }
      }
      const base = hasOpts && typeof options.cwd === 'string' ? options.cwd : process.cwd();
      const entry = versions.get(path.resolve(base, file));
      if (!entry) return undefined;
      const targetPath = path.isAbsolute(file) ? file : path.join(base, file);
      try {
        if (!fs.statSync(targetPath).isFile()) return undefined;
        fs.accessSync(targetPath, fs.constants.X_OK);
        if (!fs.readFileSync(targetPath).equals(entry.content)) return undefined;
      } catch {
        return undefined;
      }
      return entry.version;
    };
    function wrappedExecFile(file, args, options, callback) {
      if (typeof args === 'function') return Reflect.apply(realExecFile, this, arguments);
      const cb = typeof options === 'function' ? options : callback;
      const opts = typeof options === 'function' ? undefined : options;
      const version = lookup(file, args, opts);
      if (version !== undefined && typeof cb === 'function') {
        process.nextTick(cb, null, `${version}\n`, '');
        return undefined;
      }
      return Reflect.apply(realExecFile, this, arguments);
    }
    if (typeof realCustom === 'function') {
      wrappedExecFile[util.promisify.custom] = function (file, args, options) {
        const version = lookup(file, args, options);
        if (version !== undefined) {
          return new Promise((resolve) => {
            process.nextTick(resolve, { stdout: `${version}\n`, stderr: '' });
          });
        }
        return Reflect.apply(realCustom, this, arguments);
      };
    }
    childProcess.execFile = wrappedExecFile;
    syncBuiltinESMExports();
    t.after(() => {
      versions.clear();
      fakeNodeVersionsByTest.delete(t);
      childProcess.execFile = realExecFile;
      syncBuiltinESMExports();
    });
  }
  return {
    ...w,
    fakeNode(name, version) {
      const folder = w.fakeNode(name, version);
      const nodeFile = path.resolve(folder, 'node');
      versions.set(nodeFile, { version, content: Buffer.from(`#!/bin/sh\necho ${version}\n`) });
      return folder;
    },
  };
}

// A world with one finished setup of codex (no robot).
async function setUp(t, opts = {}) {
  const w = world(t);
  const r = await run(w, opts);
  assert.equal(r.ok, true, `setup should succeed: ${JSON.stringify(r.problems)}`);
  return { w, r, dir: w.dir(opts.harness ?? 'codex') };
}

// Phase 1 found a problem: nothing written, created or changed.
function assertRefusedBeforeWrites(w, r, { mark = 0, harness = 'codex', firstRun = true } = {}) {
  assert.equal(r.ok, false);
  assert.ok(Array.isArray(r.problems) && r.problems.length > 0, 'at least one problem');
  for (const p of r.problems) assert.equal(typeof p, 'string');
  assert.deepEqual(r.changes, []);
  assert.ok(!r.incomplete, 'a phase-1 refusal is not incomplete');
  if (firstRun) assert.equal(fs.existsSync(w.dir(harness)), false, 'the harness folder is not created');
  const writes = w.google.since(mark).filter((c) => WRITES.includes(c.op));
  assert.deepEqual(writes, [], 'no create, seek or publish');
}

const someProblem = (r, ...parts) =>
  r.problems.some((p) => parts.every((part) => (part instanceof RegExp ? part.test(p) : p.includes(part))));

// ---------------------------------------------------------------- the names

describe('exported names of core/setup.js', () => {
  test('HARNESSES is the frozen list of the five harnesses', () => {
    assert.deepEqual([...HARNESSES], HARNESS_NAMES);
    assert.ok(Object.isFrozen(HARNESSES));
  });

  test('MESSAGES_TOPIC and CONFIG_FILE (no hardcoded personal DEFAULT_PROJECT)', () => {
    assert.equal('DEFAULT_PROJECT' in setupMod, false);
    assert.equal(MESSAGES_TOPIC, 'messages');
    assert.equal(CONFIG_FILE, 'config.json');
  });

  test('inboxSubscription: 16 bytes or 26-char text give inbox-<id text> (docs/design.md layout)', () => {
    // 16 zero bytes in lowercase base32 are 26 'a's; 16 0xff bytes are 25 '7's then '4' (the last 3 bits 111 padded with 00: 11100 = 28).
    assert.equal(inboxSubscription(Buffer.alloc(16)), `inbox-${'a'.repeat(26)}`);
    assert.equal(inboxSubscription(Buffer.alloc(16, 0xff)), `inbox-${'7'.repeat(25)}4`);
    assert.equal(inboxSubscription('a'.repeat(26)), `inbox-${'a'.repeat(26)}`);
  });

  test('inboxSubscription refuses what is not an id', () => {
    assert.equal(inboxSubscription('b'.repeat(26)), `inbox-${'b'.repeat(26)}`); // works for an id
    assert.throws(() => inboxSubscription(Buffer.alloc(15)));
    assert.throws(() => inboxSubscription('A'.repeat(26)));
    assert.throws(() => inboxSubscription(undefined));
  });
});

// ---------------------------------------------------------------- a fresh setup

describe('setup: a fresh run (harness-plugins "Setup and doctor"; message-delivery "lasting inbox")', { skip: SKIP }, () => {
  test('returns ok with the id, friend code and address of the identity it made', async (t) => {
    const { r, dir } = await setUp(t);
    const me = identityFromFile(dir);
    assert.equal(r.ok, true);
    assert.deepEqual(r.problems, []);
    assert.equal(r.harness, 'codex');
    assert.match(r.id, ID26);
    assert.equal(r.id, me.id);
    assert.equal(r.code.length, 52);
    assert.match(r.code, CODE52);
    assert.equal(r.code, me.code, 'the friend code of the identity in identity.json');
    assert.equal(r.address, 'owner/mac-mini/codex');
    assert.equal(r.project, PROJECT);
    assert.equal(r.account, OWNER);
    assert.equal(r.robot, null);
    assert.equal(r.card, 'published');
    assert.equal(r.alreadySetUp, false);
  });

  test('lists every step as a change, in step order', async (t) => {
    const { r } = await setUp(t);
    assert.deepEqual(r.changes, STEPS);
  });

  test('writes identity.json (0600), config.json (0600, the saved values) and store.db', async (t) => {
    const { dir } = await setUp(t);
    assert.equal(modeOf(path.join(dir, 'identity.json')), 0o600);
    assert.equal(modeOf(path.join(dir, 'config.json')), 0o600);
    assert.deepEqual(readJson(path.join(dir, 'config.json')), {
      v: 1,
      harness: 'codex',
      person: 'owner',
      machine: 'mac-mini',
      project: PROJECT,
      account: OWNER,
      robot: null,
      fallback: 'main', // default fallback is 'main'
    });
    assert.ok(fs.statSync(path.join(dir, 'store.db')).isFile());
  });

  test('creates the inbox on messages with exactly attributes.to = "<id>", as the owner', async (t) => {
    const { w, dir } = await setUp(t);
    const { id } = identityFromFile(dir);
    const creates = w.google.ops(w.google.calls, 'createSubscription').filter((c) => c.name === `inbox-${id}`);
    assert.equal(creates.length, 1);
    assert.equal(creates[0].opts.topic, 'messages');
    assert.equal(creates[0].opts.filter, filterFor(id));
    assert.deepEqual(creates[0].client, { project: PROJECT, account: OWNER, impersonate: undefined });
  });

  test('creates dir-<id> on directory with no filter, as the owner, and seeks it back 31 days', async (t) => {
    const { w, dir } = await setUp(t);
    const { id } = identityFromFile(dir);
    const creates = w.google.ops(w.google.calls, 'createSubscription').filter((c) => c.name === `dir-${id}`);
    assert.equal(creates.length, 1);
    assert.equal(creates[0].opts.topic, 'directory');
    assert.equal(creates[0].opts.filter, undefined);
    assert.equal(creates[0].client.impersonate, undefined);
    assert.equal(creates[0].client.account, OWNER);
    const seeks = w.google.ops(w.google.calls, 'seek');
    assert.equal(seeks.length, 1);
    assert.equal(seeks[0].name, `dir-${id}`);
    const time = seeks[0].opts.time instanceof Date ? seeks[0].opts.time.getTime() : seeks[0].opts.time;
    assert.equal(time, w.T - 31 * DAY);
    assert.equal(seeks[0].client.impersonate, undefined);
  });

  test('only two subscriptions are created, and nothing is pulled or acknowledged', async (t) => {
    const { w } = await setUp(t);
    assert.equal(w.google.ops(w.google.calls, 'createSubscription').length, 2);
    assert.equal(w.google.ops(w.google.calls, 'pull').length, 0);
    assert.equal(w.google.ops(w.google.calls, 'acknowledge').length, 0);
  });

  test('publishes one card on directory carrying the address, the account as label and the keys', async (t) => {
    const { w, r, dir } = await setUp(t);
    const me = identityFromFile(dir);
    assert.equal(w.google.published.length, 1);
    const [{ topic, messages, client }] = w.google.published;
    assert.equal(topic, 'directory');
    assert.equal(messages.length, 1);
    assert.deepEqual(client, { project: PROJECT, account: OWNER, impersonate: undefined });
    const card = readCard(messages[0]);
    assert.equal(card.id, me.id);
    assert.equal(card.code, me.code);
    assert.equal(card.code, r.code);
    assert.equal(card.address, 'owner/mac-mini/codex');
    assert.equal(card.account, OWNER);
    for (const k of ['x25519', 'mlkem', 'ed25519', 'mldsa']) {
      assert.ok(Buffer.from(card.keys[k]).equals(Buffer.from(me.keys[k])), `card key ${k}`);
    }
  });

  test('with a robot: the card is published impersonating the robot and labelled with it; subscriptions stay the owner\'s', async (t) => {
    const { w, r, dir } = await setUp(t, { robot: ROBOT });
    assert.equal(r.robot, ROBOT);
    assert.equal(readJson(path.join(dir, 'config.json')).robot, ROBOT);
    assert.equal(w.google.published.length, 1);
    assert.deepEqual(w.google.published[0].client, { project: PROJECT, account: OWNER, impersonate: ROBOT });
    assert.equal(readCard(w.google.published[0].messages[0]).account, ROBOT);
    for (const c of w.google.calls.filter((c) => c.op !== 'publish')) {
      assert.equal(c.client.impersonate, undefined, `${c.op} ${c.name} is made with the owner's login`);
      assert.equal(c.client.account, OWNER);
    }
    const helperRuns = w.gcloudRuns().filter(isConfigHelper);
    assert.ok(helperRuns.some((a) => a.includes(`--impersonate-service-account=${ROBOT}`)), 'the robot token was checked');
  });

  test('runs gcloud only for get-value account/project and config-helper, for the account', async (t) => {
    const { w } = await setUp(t);
    const runs = w.gcloudRuns();
    assert.ok(runs.length > 0);
    for (const argv of runs) assert.ok(isGetValue(argv) || isGetProject(argv) || isConfigHelper(argv), `unexpected gcloud ${argv.join(' ')}`);
    assert.equal(runs.filter(isGetValue).length, 1);
    assert.equal(runs.filter(isGetProject).length, 1);
    const helper = runs.filter(isConfigHelper);
    assert.ok(helper.length >= 1);
    for (const argv of helper) assert.ok(argv.includes(`--account=${OWNER}`));
  });

  test('every Pub/Sub client is made for the project and the account', async (t) => {
    const { w } = await setUp(t);
    assert.ok(w.google.made.length >= 1);
    for (const m of w.google.made) {
      assert.equal(m.project, PROJECT);
      assert.equal(m.account, OWNER);
    }
  });

  test('the store is closed and the lease released: a Lease can be taken right after', async (t) => {
    const { w, dir } = await setUp(t);
    const store = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    const lease = new Lease(store);
    w.s.onCleanup(() => lease.release());
    assert.equal(lease.tryAcquire(), true);
  });
});

// ---------------------------------------------------------------- setup twice

describe('setup: run again (identity-and-friends scenario "Setup twice")', { skip: SKIP }, () => {
  test('the second run reports already set up, with the same id and friend code, and no changes', async (t) => {
    const { w, r: first } = await setUp(t);
    const second = await run(w);
    assert.equal(second.ok, true);
    assert.equal(second.alreadySetUp, true);
    assert.deepEqual(second.changes, []);
    assert.equal(second.id, first.id);
    assert.equal(second.code, first.code);
    assert.equal(second.address, first.address);
    assert.equal(second.card, 'fresh');
  });

  test('the second run creates no subscription and publishes nothing', async (t) => {
    const { w } = await setUp(t);
    const mark = w.google.mark();
    await run(w);
    const later = w.google.since(mark);
    assert.deepEqual(w.google.ops(later, 'createSubscription'), []);
    assert.deepEqual(w.google.ops(later, 'publish'), []);
  });

  test('the second run leaves identity.json and config.json as they were (bytes and mode)', async (t) => {
    const { w, dir } = await setUp(t);
    const files = ['identity.json', 'config.json'].map((f) => path.join(dir, f));
    const before = files.map((f) => [fs.readFileSync(f), modeOf(f)]);
    const names = Object.keys(snapshot(dir, { skipSqliteSidecars: true }));
    await run(w);
    files.forEach((f, i) => {
      assert.ok(fs.readFileSync(f).equals(before[i][0]), `${path.basename(f)} bytes`);
      assert.equal(modeOf(f), before[i][1], `${path.basename(f)} mode`);
    });
    assert.deepEqual(Object.keys(snapshot(dir, { skipSqliteSidecars: true })), names, 'no file added or removed');
  });
});

// ---------------------------------------------------------------- resume

describe('setup: resume after a stop (identity-and-friends scenario "Setup interrupted")', { skip: SKIP }, () => {
  const cases = [
    {
      what: 'the inbox create fails',
      arrange: (g) => g.fail('createSubscription', { prefix: 'inbox-' }),
      doneFirst: ['identity', 'config', 'store'],
      doneAfter: ['inbox', 'directory', 'card'],
    },
    {
      what: 'the directory create fails',
      arrange: (g) => g.fail('createSubscription', { prefix: 'dir-' }),
      doneFirst: ['identity', 'config', 'store', 'inbox'],
      doneAfter: ['directory', 'card'],
    },
    {
      what: 'the card publish fails',
      arrange: (g) => g.fail('publish'),
      doneFirst: ['identity', 'config', 'store', 'inbox', 'directory'],
      doneAfter: ['card'],
    },
  ];

  for (const c of cases) {
    test(`${c.what}: ok false, incomplete, with the steps done so far`, async (t) => {
      const w = world(t);
      c.arrange(w.google);
      const r = await run(w);
      assert.equal(r.ok, false);
      assert.equal(r.incomplete, true, 'every phase-2 stop is incomplete');
      assert.ok(r.problems.length >= 1);
      for (const p of r.problems) assert.equal(typeof p, 'string');
      assert.deepEqual(r.changes, c.doneFirst);
      assertNoSecrets(deepText(r), 'result');
    });

    test(`${c.what}: the next run keeps the same identity and does only what is left`, async (t) => {
      const w = world(t);
      c.arrange(w.google);
      await run(w);
      const identityFile = path.join(w.dir('codex'), 'identity.json');
      const keys = fs.readFileSync(identityFile);
      const me = identityFromFile(w.dir('codex'));
      w.google.clearFailures();
      const r = await run(w);
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.deepEqual(r.changes, c.doneAfter);
      assert.equal(r.id, me.id);
      assert.equal(r.code, me.code);
      assert.equal(r.card, 'published');
      assert.ok(fs.readFileSync(identityFile).equals(keys), 'the keys are kept');
      assert.equal(w.google.published.length, 1);
    });
  }
});

// ---------------------------------------------------------------- checks before writes, first run

describe('setup: checks before writes, first run (identity-and-friends "Signed out"; harness-plugins "writes nothing until every check passes")', { skip: SKIP }, () => {
  test('signed out: says run: gcloud auth login, writes nothing, asks for no token', async (t) => {
    const w = world(t);
    w.setGcloud({ account: '' });
    const r = await run(w);
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'run: gcloud auth login'));
    assert.equal(w.gcloudRuns().filter(isConfigHelper).length, 0, 'the token check needs an account');
  });

  test('no project set in gcloud and no --project: refuses before writes, names --project without ordering gcloud config set project, makes no Pub/Sub client or calls', async (t) => {
    const w = world(t);
    w.setGcloud({ project: '' });
    const r = await run(w);
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, '--project', /project/i), JSON.stringify(r.problems));
    assertNoCliOrders(r.problems, 'no project');
    assert.deepEqual(w.google.made, []);
    assert.deepEqual(w.google.calls, []);
  });

  test('malformed gcloud project stdout (spaces, multiline, or literal (unset)): refuses before writes without ordering gcloud config set project and makes no Pub/Sub client or calls', async (t) => {
    for (const bad of ['my proj', 'proj-a\nproj-b', '   ', '(unset)']) {
      const w = world(t);
      w.setGcloud({ project: bad });
      const r = await run(w);
      assertRefusedBeforeWrites(w, r);
      assert.ok(someProblem(r, '--project', /project/i), JSON.stringify(r.problems));
      assertNoCliOrders(r.problems, `malformed gcloud project ${JSON.stringify(bad)}`);
      assert.deepEqual(w.google.made, []);
      assert.deepEqual(w.google.calls, []);
    }
  });

  test('failing gcloud config get-value project: refuses before writes without ordering gcloud config set project, leaks no secrets, and makes no Pub/Sub client or calls', async (t) => {
    const w = world(t);
    w.setGcloud({ projectExit: true });
    const r = await run(w);
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, '--project', /project/i), JSON.stringify(r.problems));
    assertNoCliOrders(r.problems, 'failing gcloud project lookup');
    assertNoSecrets(deepText(r), 'project lookup failure');
    assert.deepEqual(w.google.made, []);
    assert.deepEqual(w.google.calls, []);
  });

  test('empty, whitespace, (unset) or non-string project option: refuses before writes, skips gcloud get-value project, and never falls through to saved project', async (t) => {
    for (const bad of ['', '   ', 'my proj', 'a\nb', '(unset)', 42, null]) {
      const w = world(t);
      const r = await run(w, { project: bad });
      assertRefusedBeforeWrites(w, r);
      assert.ok(someProblem(r, '--project'), JSON.stringify(r.problems));
      assert.equal(w.gcloudRuns().filter(isGetProject).length, 0);
      assert.deepEqual(w.google.made, []);
      assert.deepEqual(w.google.calls, []);
    }

    // Also verify invalid explicit --project does not fall back to saved prior.project on rerun.
    const { w, dir } = await setUp(t, { project: 'proj-a' });
    const before = snapshot(w.home);
    const mark = w.google.mark();
    const madeBefore = w.google.made.length;
    const r = await run(w, { project: 'bad proj' });
    assertRefusedBeforeWrites(w, r, { mark, firstRun: false });
    assert.deepEqual(snapshot(w.home), before);
    assert.equal(w.google.made.length, madeBefore);
    assert.equal(readJson(path.join(dir, 'config.json')).project, 'proj-a');
  });

  test('malformed saved config.json project (whitespace, embedded space, or (unset)) is rejected by doctor and never sent to Pub/Sub', async (t) => {
    for (const bad of ['   ', 'bad proj', '(unset)']) {
      const { w, dir } = await setUp(t, { project: 'proj-a' });
      const file = path.join(dir, 'config.json');
      const cfg = readJson(file);
      cfg.project = bad;
      fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });

      const madeBefore = w.google.made.length;
      const d = await doctor({ harness: 'codex', ...w.deps() });
      assert.equal(d.ok, false);
      assert.equal(check(d.harnesses[0], 'config').ok, false);
      assert.equal(w.google.made.length, madeBefore, `doctor must not create Pub/Sub client for ${JSON.stringify(bad)}`);

      // On rerun with gcloud unset, setup does not reuse the malformed saved project.
      w.setGcloud({ project: '' });
      const rerunMark = w.google.mark();
      const r = await run(w);
      assertRefusedBeforeWrites(w, r, { mark: rerunMark, firstRun: false });
      assert.equal(w.google.made.length, madeBefore, `setup must not create Pub/Sub client for ${JSON.stringify(bad)}`);
    }
  });

  test('an account without credentials: says run: gcloud auth login, writes nothing', async (t) => {
    const w = world(t);
    w.setGcloud({ helper: 'fail' });
    const r = await run(w);
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'run: gcloud auth login'));
  });

  test('gcloud not on PATH: a problem naming gcloud and install, writes nothing', async (t) => {
    const w = world(t);
    const r = await run(w, { env: { ...w.env, PATH: w.empty } });
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'gcloud', 'install'));
  });

  test('Node 24: a problem naming Node 26, writes nothing', async (t) => {
    const w = world(t);
    const r = await run(w, { nodeVersion: '24.22.0' });
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'Node 26'));
  });

  test('the robot cannot be impersonated: a problem naming the robot, writes nothing', async (t) => {
    const w = world(t);
    w.setGcloud({ impersonate: 'fail' });
    const r = await run(w, { robot: ROBOT });
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, ROBOT));
  });

  test('Pub/Sub refuses (PERMISSION_DENIED): a problem naming Pub/Sub and the project, writes nothing', async (t) => {
    const w = world(t);
    w.google.fail('getSubscription', { code: 'PERMISSION_DENIED' });
    const r = await run(w, { project: 'my-proj-7' });
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'Pub/Sub', 'my-proj-7'));
  });

  test('with no identity yet, Pub/Sub is probed once with heyfleet-setup-check', async (t) => {
    const w = world(t);
    w.google.fail('getSubscription', { code: 'PERMISSION_DENIED' }); // stops after phase 1
    await run(w);
    const gets = w.google.ops(w.google.calls, 'getSubscription');
    assert.deepEqual(gets.map((c) => c.name), ['heyfleet-setup-check']);
    assert.equal(gets[0].client.impersonate, undefined);
  });

  test('every problem is collected: Node 24 and signed out both reported', async (t) => {
    const w = world(t);
    w.setGcloud({ account: '' });
    const r = await run(w, { nodeVersion: '24.0.0' });
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'Node 26'));
    assert.ok(someProblem(r, 'run: gcloud auth login'));
  });

  test('a person option outside [a-z0-9-]{1,32} is a problem, nothing written', async (t) => {
    const w = world(t);
    const r = await run(w, { person: 'Ann Lee' });
    assertRefusedBeforeWrites(w, r);
  });

  test('a machine option of 33 characters is a problem, nothing written', async (t) => {
    const w = world(t);
    const r = await run(w, { machine: 'm'.repeat(33) });
    assertRefusedBeforeWrites(w, r);
  });

  test('a default person that cleans to nothing is a problem, nothing written', async (t) => {
    const w = world(t);
    const r = await run(w, { username: '...' });
    assertRefusedBeforeWrites(w, r);
  });
});

// ---------------------------------------------------------------- checks before writes, rerun

describe('setup: checks before writes on a rerun (message-delivery "checks existing subscriptions and their filters")', { skip: SKIP }, () => {
  // A finished setup, then the change; the rerun must leave every file as it
  // was and make no create, seek or publish call.
  async function rerunRefused(t, change, opts = {}) {
    const { w, dir } = await setUp(t);
    const me = identityFromFile(dir);
    change(w, me, dir);
    const before = snapshot(w.home);
    const mark = w.google.mark();
    const r = await run(w, opts);
    assertRefusedBeforeWrites(w, r, { mark, firstRun: false });
    assert.deepEqual(snapshot(w.home), before, 'every file keeps its bytes and mode');
    assertNoSecrets(deepText(r), 'result', me.seedForms);
    return { r, me };
  }

  test('an existing inbox with the wrong filter: a problem naming inbox-<id> and the filter', async (t) => {
    const { r, me } = await rerunRefused(t, (w, me) =>
      w.google.patch(`inbox-${me.id}`, { filter: 'attributes.to = "someoneelse"' }),
    );
    assert.ok(someProblem(r, `inbox-${me.id}`, 'filter'));
  });

  test('an existing inbox with no filter at all: a problem naming the filter', async (t) => {
    const { r, me } = await rerunRefused(t, (w, me) => w.google.patch(`inbox-${me.id}`, { filter: undefined }));
    assert.ok(someProblem(r, `inbox-${me.id}`, 'filter'));
  });

  test('an existing inbox that expires: a problem naming inbox-<id> and the expiry', async (t) => {
    const { r, me } = await rerunRefused(t, (w, me) =>
      w.google.patch(`inbox-${me.id}`, { expirationPolicy: { ttl: '2678400s' } }),
    );
    assert.ok(someProblem(r, `inbox-${me.id}`, /expir/i));
  });

  test('an existing inbox on another topic: a problem naming inbox-<id> and the topic', async (t) => {
    const { r, me } = await rerunRefused(t, (w, me) =>
      w.google.patch(`inbox-${me.id}`, { topic: `projects/${PROJECT}/topics/directory` }),
    );
    assert.ok(someProblem(r, `inbox-${me.id}`, 'topic'));
  });

  test('an existing dir subscription with a filter: a problem naming dir-<id> and the filter', async (t) => {
    const { r, me } = await rerunRefused(t, (w, me) =>
      w.google.patch(`dir-${me.id}`, { filter: 'attributes.k = "card"' }),
    );
    assert.ok(someProblem(r, `dir-${me.id}`, 'filter'));
  });

  test('an existing dir subscription that expires: a problem naming dir-<id> and the expiry', async (t) => {
    const { r, me } = await rerunRefused(t, (w, me) =>
      w.google.patch(`dir-${me.id}`, { expirationPolicy: { ttl: '2678400s' } }),
    );
    assert.ok(someProblem(r, `dir-${me.id}`, /expir/i));
  });

  test('signed out on a rerun: run: gcloud auth login, every file unchanged', async (t) => {
    const { r } = await rerunRefused(t, (w) => w.setGcloud({ helper: 'fail' }));
    assert.ok(someProblem(r, 'run: gcloud auth login'));
  });

  test('Node 24 on a rerun: Node 26, every file unchanged', async (t) => {
    const { r } = await rerunRefused(t, () => {}, { nodeVersion: '24.22.0' });
    assert.ok(someProblem(r, 'Node 26'));
  });

  test('Pub/Sub refusing on a rerun: Pub/Sub and the project, every file unchanged', async (t) => {
    const { r } = await rerunRefused(t, (w) => w.google.fail('getSubscription', { code: 'PERMISSION_DENIED' }));
    assert.ok(someProblem(r, 'Pub/Sub', PROJECT));
  });

  test('config.json that is not JSON: a problem, the file left as it is', async (t) => {
    await rerunRefused(t, (w, me, dir) => fs.writeFileSync(path.join(dir, 'config.json'), '{ not json'));
  });

  test('a damaged identity.json: a problem, the file left as it is', async (t) => {
    await rerunRefused(t, (w, me, dir) => {
      const file = path.join(dir, 'identity.json');
      fs.chmodSync(file, 0o600);
      fs.writeFileSync(file, '{"v":1,"id":"00"}\n');
    });
  });

  test('a rerun that finds the subscriptions reads them with the owner\'s client', async (t) => {
    const { w, dir } = await setUp(t);
    const { id } = identityFromFile(dir);
    w.google.patch(`inbox-${id}`, { filter: 'attributes.to = "x"' });
    const mark = w.google.mark();
    await run(w);
    const gets = w.google.ops(w.google.since(mark), 'getSubscription');
    assert.ok(gets.some((c) => c.name === `inbox-${id}`));
    assert.ok(gets.some((c) => c.name === `dir-${id}`));
    for (const c of gets) assert.equal(c.client.impersonate, undefined);
  });
});

// ---------------------------------------------------------------- harness, person, machine, saved values

describe('setup: harness, person and machine, saved values (identity-and-friends "address parts")', { skip: SKIP }, () => {
  for (const harness of ['vscode', 'Codex', '', undefined, 42]) {
    test(`harness ${JSON.stringify(harness)}: TypeError before anything else`, async (t) => {
      const w = world(t);
      await assert.rejects(() => setup({ ...w.deps(), harness }), TypeError);
      assert.deepEqual(w.gcloudRuns(), []);
      assert.deepEqual(w.google.calls, []);
      assert.equal(fs.existsSync(path.join(w.home, '.heyfleet')), false);
    });
  }

  test('defaults: username Ann.Lee and hostname Mac-Mini.local give ann-lee/mac-mini', async (t) => {
    const { r, dir } = await setUp(t, { username: 'Ann.Lee', hostname: 'Mac-Mini.local' });
    assert.equal(r.address, 'ann-lee/mac-mini/codex');
    const config = readJson(path.join(dir, 'config.json'));
    assert.equal(config.person, 'ann-lee');
    assert.equal(config.machine, 'mac-mini');
  });

  test('defaults: runs of other characters become one dash, ends trimmed, cut to 32', async (t) => {
    const { r } = await setUp(t, { username: 'A'.repeat(40), hostname: '__My  Mac!!.local' });
    assert.equal(r.address, `${'a'.repeat(32)}/my-mac/codex`);
  });

  test('the account comes from gcloud config get-value account when none is given', async (t) => {
    const w = world(t);
    w.setGcloud({ account: OTHER });
    const r = await run(w);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.account, OTHER);
    assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).account, OTHER);
    assert.equal(w.gcloudRuns().filter(isGetValue).length, 1);
  });

  test('an account given as an option: get-value account is not run', async (t) => {
    const w = world(t);
    const r = await run(w, { account: OTHER });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.account, OTHER);
    assert.equal(w.gcloudRuns().filter(isGetValue).length, 0);
    for (const argv of w.gcloudRuns().filter(isConfigHelper)) assert.ok(argv.includes(`--account=${OTHER}`));
  });

  test('a project given as an option: get-value project is not run', async (t) => {
    const w = world(t);
    w.setGcloud({ project: '' });
    const r = await run(w, { project: 'explicit-proj' });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.project, 'explicit-proj');
    assert.equal(w.gcloudRuns().filter(isGetProject).length, 0);
  });

  test('options win over the saved config', async (t) => {
    const { w, dir } = await setUp(t, { person: 'alice', machine: 'mini', project: 'proj-a' });
    const r = await run(w, { person: 'bob', project: 'proj-b', account: OTHER });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.address, 'bob/mini/codex');
    assert.equal(r.project, 'proj-b');
    assert.equal(r.account, OTHER);
    assert.ok(r.changes.includes('config'));
    assert.deepEqual(readJson(path.join(dir, 'config.json')), {
      v: 1,
      harness: 'codex',
      person: 'bob',
      machine: 'mini',
      project: 'proj-b',
      account: OTHER,
      robot: null,
      fallback: 'main', // kept from the saved config
    });
    assert.equal(modeOf(path.join(dir, 'config.json')), 0o600);
    const last = w.google.made.at(-1);
    assert.equal(last.project, 'proj-b');
    assert.equal(last.account, OTHER);
  });

  test('saved values are used when no option is given, and get-value is then not run', async (t) => {
    const { w, dir } = await setUp(t, {
      person: 'alice',
      machine: 'mini',
      project: 'proj-a',
      account: OTHER,
      robot: ROBOT,
    });
    const config = fs.readFileSync(path.join(dir, 'config.json'));
    const runsBefore = w.gcloudRuns().length;
    const madeBefore = w.google.made.length;
    const r = await run(w, { username: 'zed', hostname: 'elsewhere.local' });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.address, 'alice/mini/codex');
    assert.equal(r.project, 'proj-a');
    assert.equal(r.account, OTHER);
    assert.equal(r.robot, ROBOT);
    assert.equal(r.alreadySetUp, true);
    assert.ok(fs.readFileSync(path.join(dir, 'config.json')).equals(config));
    assert.equal(w.gcloudRuns().slice(runsBefore).filter(isGetValue).length, 0);
    assert.equal(w.gcloudRuns().slice(runsBefore).filter(isGetProject).length, 0);
    for (const m of w.google.made.slice(madeBefore)) {
      assert.equal(m.project, 'proj-a');
      assert.equal(m.account, OTHER);
    }
  });
});

// ---------------------------------------------------------------- two harnesses

describe('setup: two harnesses on one machine (identity-and-friends scenario)', { skip: SKIP }, () => {
  test('claude-code then codex in one home: different ids, keys and friend codes', async (t) => {
    const w = world(t);
    const a = await run(w, { harness: 'claude-code' });
    const b = await run(w, { harness: 'codex' });
    assert.equal(a.ok, true, JSON.stringify(a.problems));
    assert.equal(b.ok, true, JSON.stringify(b.problems));
    assert.notEqual(a.id, b.id);
    assert.notEqual(a.code, b.code);
    assert.equal(a.address, 'owner/mac-mini/claude-code');
    assert.equal(b.address, 'owner/mac-mini/codex');
    const ia = identityFromFile(w.dir('claude-code'));
    const ib = identityFromFile(w.dir('codex'));
    assert.equal(a.id, ia.id);
    assert.equal(b.id, ib.id);
    assert.ok(!Buffer.from(ia.keys.ed25519).equals(Buffer.from(ib.keys.ed25519)));
    assert.ok(w.google.get(`inbox-${a.id}`));
    assert.ok(w.google.get(`inbox-${b.id}`));
  });
});

// ---------------------------------------------------------------- ALREADY_EXISTS then 404

describe('setup: a create that answers ALREADY_EXISTS (docs/design.md: 404 for ~10 s after a create)', { skip: SKIP }, () => {
  test('the inbox then answers 404 a few times, then is found: reused after the retries', async (t) => {
    const w = world(t);
    w.google.conflictOnCreate('inbox-', 3);
    const r = await run(w, { existsWaitMs: 1000, existsPollMs: 10 });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.changes, ['identity', 'config', 'store', 'directory', 'card']);
    const gets = w.google.ops(w.google.calls, 'getSubscription').filter((c) => c.name === `inbox-${r.id}`);
    // One in phase 1 can be absent (no identity yet: a probe instead), then 3 404s and the find.
    assert.ok(gets.length >= 4, `read again until found (${gets.length} reads)`);
    assert.ok(w.sleeps.length >= 3 && w.sleeps.every((ms) => ms === 10), `slept existsPollMs between reads: ${w.sleeps}`);
  });

  test('the inbox is still missing after existsWaitMs: failure, later steps not done', async (t) => {
    const w = world(t);
    w.google.conflictOnCreate('inbox-', Infinity);
    const r = await run(w, { existsWaitMs: 50, existsPollMs: 10 });
    assert.equal(r.ok, false);
    assert.ok(r.problems.length >= 1);
    assert.deepEqual(r.changes, ['identity', 'config', 'store']);
    assert.deepEqual(w.google.published, []);
    const total = w.sleeps.reduce((a, b) => a + b, 0);
    assert.ok(total <= 60, `waited about existsWaitMs, not longer (${total} ms)`);
  });
});

// ---------------------------------------------------------------- the mailroom holds the lease

// An immediate retry must not say already set up with zero cards published: a
// live holder and no card is not ok/'mailroom' but incomplete after leaseWaitMs.
describe('setup: a live mailroom holds the lease and no card was published', { skip: SKIP }, () => {
  test('setup waits leaseWaitMs, then is incomplete, publishes nothing, and the holder keeps its lease', async (t) => {
    const w = world(t);
    w.google.fail('publish');
    const first = await run(w);
    assert.equal(first.ok, false);
    w.google.clearFailures();
    const store = openStore(path.join(w.dir('codex'), 'store.db'));
    w.s.onCleanup(() => store.close());
    const lease = new Lease(store, { renewMs: 60_000 });
    w.s.onCleanup(() => lease.release());
    assert.equal(lease.tryAcquire(), true);
    const mark = w.google.mark();
    const r = await run(w);
    assert.equal(r.ok, false);
    assert.equal(r.incomplete, true);
    assert.ok(someProblem(r, PLAIN_SETUP_RETRY), JSON.stringify(r.problems));
    assertNoCliOrders(r.problems, 'lease timeout');
    assert.notEqual(r.alreadySetUp, true);
    assert.deepEqual(w.google.ops(w.google.since(mark), 'publish'), []);
    assert.equal(lease.check(), true, 'the mailroom keeps its lease');
  });
});

// ---------------------------------------------------------------- antigravity

describe('setup: antigravity records Node 26 and the gcloud folder (docs/design.md "Each plugin")', { skip: SKIP }, () => {
  test('node-path and gcloud-dir hold the paths found on PATH, skipping a Node 24 found first', async (t) => {
    const w = fakeNodeWorld(t);
    const n24 = w.fakeNode('node24', 'v24.22.0');
    const n26 = w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: [n24, n26, w.bin].join(path.delimiter) };
    const r = await run(w, { harness: 'antigravity', env });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const dir = w.dir('antigravity');
    assert.equal(fs.readFileSync(path.join(dir, 'node-path'), 'utf8'), `${path.join(n26, 'node')}\n`);
    assert.equal(fs.readFileSync(path.join(dir, 'gcloud-dir'), 'utf8'), `${w.bin}\n`);
    assert.deepEqual(r.changes, [...STEPS, 'node-path', 'gcloud-dir']);
  });

  test('gcloud given as a path: gcloud-dir is its folder', async (t) => {
    const w = fakeNodeWorld(t);
    const n26 = w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: n26 };
    const r = await run(w, { harness: 'antigravity', env, gcloud: path.join(w.bin, 'gcloud') });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(fs.readFileSync(path.join(w.dir('antigravity'), 'gcloud-dir'), 'utf8'), `${w.bin}\n`);
  });

  test('a second run writes neither file again', async (t) => {
    const w = fakeNodeWorld(t);
    const n26 = w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: [n26, w.bin].join(path.delimiter) };
    await run(w, { harness: 'antigravity', env });
    const r = await run(w, { harness: 'antigravity', env });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.changes, []);
    assert.equal(r.alreadySetUp, true);
  });

  test('no Node 26 on PATH: a problem naming Node 26, nothing written', async (t) => {
    const w = fakeNodeWorld(t);
    const n24 = w.fakeNode('node24', 'v24.22.0');
    const env = { ...w.env, PATH: [n24, w.bin].join(path.delimiter) };
    const r = await run(w, { harness: 'antigravity', env });
    assertRefusedBeforeWrites(w, r, { harness: 'antigravity' });
    assert.ok(someProblem(r, 'Node 26'));
  });

  test('another harness writes neither node-path nor gcloud-dir', async (t) => {
    const w = fakeNodeWorld(t);
    const n26 = w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: [n26, w.bin].join(path.delimiter) };
    const r = await run(w, { harness: 'codex', env });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.changes, STEPS);
    assert.equal(fs.existsSync(path.join(w.dir('codex'), 'node-path')), false);
    assert.equal(fs.existsSync(path.join(w.dir('codex'), 'gcloud-dir')), false);
  });
});

// ---------------------------------------------------------------- doctor: healthy

describe('doctor on a healthy machine (harness-plugins scenario "Doctor on a healthy machine")', { skip: SKIP }, () => {
  test('ok, with the identity, friend code, address and every check ok', async (t) => {
    const { w, r } = await setUp(t);
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    assert.deepEqual(d.problems, []);
    assert.equal(d.harnesses.length, 1);
    const [h] = d.harnesses;
    assert.equal(h.harness, 'codex');
    assert.equal(h.ok, true);
    assert.equal(h.id, r.id);
    assert.equal(h.code, r.code);
    assert.equal(h.address, r.address);
    // Codex doctor includes the hooks trust check.
    assert.deepEqual(h.checks.map((c) => c.name).sort(), [...BASE_CHECKS, 'hooks'].sort());
    for (const c of h.checks) {
      assert.equal(c.ok, true, `${c.name}: ${c.text}`);
      assert.equal(typeof c.text, 'string');
      assert.ok(c.text.length > 0);
    }
  });

  test('the mailroom check says not running when no lease is held', async (t) => {
    const { w } = await setUp(t);
    const d = await doctor({ harness: 'codex', ...w.deps() });
    const m = check(d.harnesses[0], 'mailroom');
    assert.equal(m.ok, true);
    assert.equal(m.text, 'not running');
  });

  test('the mailroom check says running while a Lease is held', async (t) => {
    const { w, dir } = await setUp(t);
    const store = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    const lease = new Lease(store, { renewMs: 60_000 });
    w.s.onCleanup(() => lease.release());
    assert.equal(lease.tryAcquire(), true);
    const d = await doctor({ harness: 'codex', ...w.deps({ now: Date.now }) });
    const m = check(d.harnesses[0], 'mailroom');
    assert.equal(m.ok, true);
    assert.equal(m.text, 'running');
    assert.equal(d.ok, true, JSON.stringify(d.problems));
  });

  // A mailroom that crashed leaves its holder set with an old heartbeat:
  // running only while the heartbeat is less than 45 s old
  // (doctor `mailroom`). The Lease writes its heartbeat with the real clock
  // between `before` and `after`; doctor's `now` is set from those, and the
  // renew timer (60 s) does not fire during the test.
  async function mailroomAt(t, nowFrom) {
    const { w, dir } = await setUp(t);
    const store = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    const lease = new Lease(store, { renewMs: 60_000 });
    w.s.onCleanup(() => lease.release());
    const before = Date.now();
    assert.equal(lease.tryAcquire(), true);
    const after = Date.now();
    const now = nowFrom(before, after);
    const d = await doctor({ harness: 'codex', ...w.deps({ now: () => now }) });
    return { d, m: check(d.harnesses[0], 'mailroom') };
  }

  test('the mailroom check: a holder whose heartbeat is 44 s old is running', async (t) => {
    const { d, m } = await mailroomAt(t, (before) => before + 44_000);
    assert.equal(m.ok, true);
    assert.equal(m.text, 'running');
    assert.equal(d.ok, true, JSON.stringify(d.problems));
  });

  test('the mailroom check: a holder whose heartbeat is 46 s old (crashed) is not running', async (t) => {
    const { d, m } = await mailroomAt(t, (before, after) => after + 46_000);
    assert.equal(m.ok, true, 'the mailroom check is always ok');
    assert.equal(m.text, 'not running');
    assert.equal(d.ok, true, JSON.stringify(d.problems));
  });

  test('without --harness it checks every harness that has a folder', async (t) => {
    const w = world(t);
    await run(w, { harness: 'codex' });
    await run(w, { harness: 'claude-code' });
    const d = await doctor(w.deps());
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    assert.deepEqual(d.harnesses.map((h) => h.harness), ['claude-code', 'codex']);
  });

  test('a saved robot adds the robot check', async (t) => {
    const { w } = await setUp(t, { robot: ROBOT });
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    // Codex doctor includes the hooks trust check.
    assert.deepEqual(d.harnesses[0].checks.map((c) => c.name).sort(), [...BASE_CHECKS, 'hooks', 'robot'].sort());
  });

  // Antigravity also has the gcloud-dir check.
  test('antigravity adds the node-path and gcloud-dir checks, ok when both are right', async (t) => {
    const w = fakeNodeWorld(t);
    const n26 = w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: [n26, w.bin].join(path.delimiter) };
    const r = await run(w, { harness: 'antigravity', env });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const d = await doctor({ harness: 'antigravity', ...w.deps({ env }) });
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    assert.deepEqual(d.harnesses[0].checks.map((c) => c.name).sort(), [...BASE_CHECKS, 'node-path', 'gcloud-dir'].sort());
  });

  test('right after a create that answers 404 for a while: read again, then ok', async (t) => {
    const { w, r } = await setUp(t);
    w.google.hide(`inbox-${r.id}`, 3);
    w.google.hide(`dir-${r.id}`, 2);
    const mark = w.google.mark();
    const sleepsBefore = w.sleeps.length;
    const d = await doctor({ harness: 'codex', ...w.deps({ existsWaitMs: 1000, existsPollMs: 10 }) });
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    const gets = w.google.ops(w.google.since(mark), 'getSubscription');
    assert.equal(gets.filter((c) => c.name === `inbox-${r.id}`).length, 4);
    assert.equal(gets.filter((c) => c.name === `dir-${r.id}`).length, 3);
    assert.ok(w.sleeps.slice(sleepsBefore).every((ms) => ms === 10));
  });

  test('an invalid harness is a TypeError', async (t) => {
    const w = world(t);
    await assert.rejects(() => doctor({ harness: 'vscode', ...w.deps() }), TypeError);
  });
});

// ---------------------------------------------------------------- doctor changes nothing

describe('doctor changes nothing', { skip: SKIP }, () => {
  test('every file keeps its name, bytes and mode, and Pub/Sub sees only gets', async (t) => {
    const { w } = await setUp(t);
    const before = snapshot(w.home, { skipSqliteSidecars: true });
    const mark = w.google.mark();
    await doctor({ harness: 'codex', ...w.deps() });
    await doctor(w.deps());
    assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
    const calls = w.google.since(mark);
    assert.ok(calls.length > 0);
    for (const c of calls) {
      assert.equal(c.op, 'getSubscription');
      assert.equal(c.client.impersonate, undefined);
    }
  });

  test('nothing set up: says not set up in plain words without ordering heyfleet setup; no folder made', async (t) => {
    const w = world(t);
    const d = await doctor(w.deps());
    assert.equal(d.ok, false);
    assert.deepEqual(d.harnesses, []);
    assert.equal(d.problems.length, 1);
    assert.match(d.problems[0], /^not set up\b/i, d.problems[0]);
    assert.match(d.problems[0], PLAIN_SETUP_RETRY, d.problems[0]);
    assertNoCliOrder(d.problems[0], 'doctor nothing set up');
    assert.deepEqual(fs.readdirSync(w.home), [], 'no .heyfleet made');
    assert.deepEqual(w.google.calls, []);
  });

  test('a harness given but not set up: says not set up for codex in plain words without ordering heyfleet setup; no folder made', async (t) => {
    const w = world(t);
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, false);
    assert.ok(
      d.problems.some((p) => /not set up/i.test(p) && /codex/i.test(p) && PLAIN_SETUP_RETRY.test(p)),
      d.problems.join('\n'),
    );
    assertNoCliOrders(d.problems, 'doctor harness not set up');
    assert.deepEqual(fs.readdirSync(w.home), [], 'no .heyfleet made');
  });

  test('store.db missing: doctor does not create it and orders no CLI command', async (t) => {
    const { w, dir } = await setUp(t);
    for (const f of fs.readdirSync(dir).filter((f) => f.startsWith('store.db'))) fs.rmSync(path.join(dir, f));
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, false);
    assertNoCliOrders(d.problems, 'doctor missing store');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('store.db')), []);
  });

  test('identity.json at 0644: reported as readable by others with owner-only 600 advice and no chmod command, left at 0644, the other checks still run', async (t) => {
    const { w, dir } = await setUp(t);
    const file = path.join(dir, 'identity.json');
    fs.chmodSync(file, 0o644);
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, false);
    const h = d.harnesses[0];
    const idCheck = check(h, 'identity');
    assert.equal(idCheck.ok, false);
    assert.ok(idCheck.text.includes('identity.json'), idCheck.text);
    assert.match(idCheck.text, /read(?:able)? by others/i, idCheck.text);
    assert.match(idCheck.text, /\bowner[-\s]*only\b|\bonly\s+(?:the\s+)?(?:owner|you)\b/i, idCheck.text);
    assert.match(idCheck.text, /\b0?600\b/, idCheck.text);
    assert.doesNotMatch(withoutCheckoutPath(idCheck.text), /delet|remov|\brm\b|erase/i, idCheck.text);
    assertNoCliOrder(idCheck.text, 'doctor 0644 identity');
    assert.equal(modeOf(file), 0o644, 'the mode is reported, not fixed');
    assert.ok(check(h, 'inbox'), 'the checks go on');
    assert.equal(check(h, 'inbox').ok, true);
    assert.ok(d.problems.some((p) => p.startsWith('codex: ')));
  });
});

// ---------------------------------------------------------------- doctor finds problems

describe('doctor finds what is missing or wrong (harness-plugins "Setup and doctor")', { skip: SKIP }, () => {
  async function doctorAfter(t, change, extra = {}) {
    const { w, r, dir } = await setUp(t);
    change(w, r, dir);
    const d = await doctor({ harness: 'codex', ...w.deps(extra) });
    assert.equal(d.ok, false);
    assert.equal(d.harnesses[0].ok, false);
    assert.ok(d.problems.length >= 1);
    for (const p of d.problems) assert.ok(p.startsWith('codex: '), `prefixed with the harness: ${p}`);
    return { w, r, d, h: d.harnesses[0] };
  }

  // Setup makes both subscriptions without an expiry, so a missing one did not
  // run out: somebody deleted it.
  function assertDeleted(text) {
    assert.match(text, /missing/i);
    assert.match(text, /deleted/i);
    assert.doesNotMatch(text, /expired/i);
    assert.match(text, PLAIN_SETUP_RETRY, `says to set up again in plain words: ${text}`);
    assertNoCliOrder(text, 'doctor missing subscription');
  }

  test('a missing inbox (it was deleted): read again for existsWaitMs, then reported in plain words without a CLI command', async (t) => {
    const { w, r, h } = await doctorAfter(t, (w, r) => w.google.remove(`inbox-${r.id}`));
    const c = check(h, 'inbox');
    assert.equal(c.ok, false);
    assertDeleted(c.text);
    const gets = w.google.ops(w.google.calls, 'getSubscription').filter((g) => g.name === `inbox-${r.id}`);
    assert.ok(gets.length > 2, 'read again before it counts as missing');
    assert.equal(check(h, 'directory').ok, true);
  });

  test('an inbox with the wrong filter: named', async (t) => {
    const { h } = await doctorAfter(t, (w, r) => w.google.patch(`inbox-${r.id}`, { filter: 'attributes.to = "zz"' }));
    assert.equal(check(h, 'inbox').ok, false);
    assert.match(check(h, 'inbox').text, /filter/);
  });

  test('a directory subscription that expires: named', async (t) => {
    const { h } = await doctorAfter(t, (w, r) => w.google.patch(`dir-${r.id}`, { expirationPolicy: { ttl: '2678400s' } }));
    assert.equal(check(h, 'directory').ok, false);
    assert.match(check(h, 'directory').text, /expir/);
  });

  test('a missing directory subscription: reported', async (t) => {
    const { h } = await doctorAfter(t, (w, r) => w.google.remove(`dir-${r.id}`));
    assert.equal(check(h, 'directory').ok, false);
    assertDeleted(check(h, 'directory').text);
  });

  test('a stale card: reported', async (t) => {
    const { w } = await setUp(t);
    const d = await doctor({ harness: 'codex', ...w.deps({ now: () => w.T + 31 * DAY }) });
    assert.equal(d.ok, false);
    assert.equal(check(d.harnesses[0], 'card').ok, false);
  });

  test('no card in the store (the publish failed): reported', async (t) => {
    const w = world(t);
    w.google.fail('publish');
    await run(w);
    w.google.clearFailures();
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, false);
    assert.equal(check(d.harnesses[0], 'card').ok, false);
    assert.equal(check(d.harnesses[0], 'inbox').ok, true);
  });

  test('gcloud signed out: run: gcloud auth login', async (t) => {
    const { h } = await doctorAfter(t, (w) => w.setGcloud({ helper: 'fail' }));
    assert.equal(check(h, 'gcloud').ok, false);
    assert.ok(check(h, 'gcloud').text.includes('run: gcloud auth login'));
  });

  test('the robot can no longer be impersonated: the robot check fails', async (t) => {
    const { w } = await setUp(t, { robot: ROBOT });
    w.setGcloud({ impersonate: 'fail' });
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, false);
    assert.equal(check(d.harnesses[0], 'robot').ok, false);
    assert.equal(check(d.harnesses[0], 'gcloud').ok, true);
  });

  test('running Node 24: the node check fails', async (t) => {
    const { h } = await doctorAfter(t, () => {}, { nodeVersion: '24.22.0' });
    assert.equal(check(h, 'node').ok, false);
  });

  test('config.json damaged: the config check fails', async (t) => {
    const { h } = await doctorAfter(t, (w, r, dir) => fs.writeFileSync(path.join(dir, 'config.json'), 'nope'));
    assert.equal(check(h, 'config').ok, false);
  });
});

// ---------------------------------------------------------------- no secrets

describe('nothing carries a token, gcloud output or a seed (identity-and-friends "Private keys stay inside")', { skip: SKIP }, () => {
  test('a fresh setup and doctor: no token, gcloud output or seed in output or result', async (t) => {
    const w = world(t);
    const s = await captureOutput(() => run(w, { robot: ROBOT }));
    assert.equal(s.error, undefined, String(s.error));
    const me = identityFromFile(w.dir('codex'));
    const d = await captureOutput(() => doctor({ harness: 'codex', ...w.deps() }));
    for (const x of [s, d]) {
      assert.equal(x.error, undefined, String(x.error));
      assertNoSecrets(x.written, 'output', me.seedForms);
      assertNoSecrets(deepText(x.result), 'result', me.seedForms);
    }
  });

  for (const [what, arrange] of [
    ['signed out', (w) => w.setGcloud({ account: '' })],
    ['an account without credentials', (w) => w.setGcloud({ helper: 'fail' })],
    ['the robot refused', (w) => w.setGcloud({ impersonate: 'fail' })],
    ['Pub/Sub refusing', (w) => w.google.fail('getSubscription', { code: 'PERMISSION_DENIED' })],
  ]) {
    test(`setup with ${what}: no token or gcloud output in output or result`, async (t) => {
      const w = world(t);
      arrange(w);
      const x = await captureOutput(() => run(w, { robot: ROBOT }));
      assert.equal(x.error, undefined, String(x.error));
      assert.equal(x.result.ok, false);
      assertNoSecrets(x.written, 'output');
      assertNoSecrets(deepText(x.result), 'result');
    });
  }

  test('a setup that stops in phase 2 and doctor that finds problems: no token, gcloud output or seed', async (t) => {
    const w = world(t);
    w.google.fail('publish', { code: 'PERMISSION_DENIED' });
    const s = await captureOutput(() => run(w));
    assert.equal(s.error, undefined, String(s.error));
    const me = identityFromFile(w.dir('codex'));
    w.setGcloud({ helper: 'fail' });
    const d = await captureOutput(() => doctor({ harness: 'codex', ...w.deps() }));
    for (const x of [s, d]) {
      assert.equal(x.error, undefined, String(x.error));
      assert.equal(x.result.ok, false);
      assertNoSecrets(x.written, 'output', me.seedForms);
      assertNoSecrets(deepText(x.result), 'result', me.seedForms);
    }
  });
});

// ================================================================ regression tests

// ---------------------------------------------------------------- no success without a card

describe('an immediate retry must not say already set up with no card published', { skip: SKIP }, () => {
  // A run that stopped before the card: identity, subscriptions and store
  // there, an empty card table, no publish record.
  async function stoppedBeforeCard(t) {
    const w = world(t);
    w.google.fail('publish');
    const first = await run(w);
    assert.equal(first.ok, false);
    w.google.clearFailures();
    return { w, dir: w.dir('codex'), file: path.join(w.dir('codex'), 'store.db') };
  }

  test('a crashed holder (lease row with a recent heartbeat, never released): not ok, incomplete, plain setup retry without CLI order, nothing published', async (t) => {
    const { w, file } = await stoppedBeforeCard(t);
    setLeaseRow(file, { holder: 'crashed-mailroom', heartbeat: Date.now() });
    const mark = w.google.mark();
    const sleepsBefore = w.sleeps.length;
    const r = await run(w, { leaseWaitMs: 50, leasePollMs: 10 });
    assert.equal(r.ok, false);
    assert.equal(r.incomplete, true);
    assert.ok(someProblem(r, PLAIN_SETUP_RETRY), JSON.stringify(r.problems));
    assertNoCliOrders(r.problems, 'crashed holder lease timeout');
    assert.notEqual(r.alreadySetUp, true, 'never already set up');
    assert.deepEqual(w.google.ops(w.google.since(mark), 'publish'), []);
    const sleeps = w.sleeps.slice(sleepsBefore);
    assert.ok(sleeps.length >= 1 && sleeps.every((ms) => ms === 10), `slept leasePollMs: ${sleeps}`);
    const total = sleeps.reduce((a, b) => a + b, 0);
    assert.ok(total >= 40 && total <= 60, `waited about leaseWaitMs (${total} ms)`);
  });

  test('a holder whose heartbeat is 46 s old is taken over and the card published', async (t) => {
    const { w, file, dir } = await stoppedBeforeCard(t);
    setLeaseRow(file, { holder: 'crashed-mailroom', heartbeat: Date.now() - 46_000 });
    const mark = w.google.mark();
    const r = await run(w);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.card, 'published');
    assert.deepEqual(r.changes, ['card']);
    const published = w.google.ops(w.google.since(mark), 'publish');
    assert.equal(published.length, 1);
    assert.equal(readCard(published[0].opts.messages[0]).code, identityFromFile(dir).code);
  });

  test('a fresh record and card with a live holder: fresh, without waiting or publishing', async (t) => {
    const { w, dir } = await setUp(t);
    const store = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    const lease = new Lease(store, { renewMs: 60_000 });
    w.s.onCleanup(() => lease.release());
    assert.equal(lease.tryAcquire(), true);
    const mark = w.google.mark();
    const sleepsBefore = w.sleeps.length;
    const r = await run(w);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.card, 'fresh');
    assert.equal(r.alreadySetUp, true);
    assert.deepEqual(w.sleeps.slice(sleepsBefore), [], 'no wait');
    assert.deepEqual(w.google.ops(w.google.since(mark), 'publish'), []);
    assert.equal(lease.check(), true);
  });
});

// ---------------------------------------------------------------- one full subscription check

// Each way an existing subscription can be wrong, and the
// word the problem must use. `inbox` and `dir` give the field values.
const WRONG = [
  {
    what: 'topic in another project',
    word: 'topic',
    inbox: { topic: 'projects/other-project/topics/messages' },
    dir: { topic: 'projects/other-project/topics/directory' },
  },
  { what: 'push delivery', word: 'push', both: { pushConfig: { pushEndpoint: 'https://example.com/push' } } },
  { what: 'detached', word: 'detached', both: { detached: true } },
  {
    what: 'a different filter',
    word: 'filter',
    inbox: { filter: 'attributes.to = "someoneelse"' },
    dir: { filter: 'attributes.k = "card"' },
  },
  { what: 'no expirationPolicy', word: /expir/i, both: { expirationPolicy: undefined } },
  { what: 'a ttl', word: /expir/i, both: { expirationPolicy: { ttl: '2678400s' } } },
  { what: 'an ack deadline of 10', word: 'ack deadline', both: { ackDeadlineSeconds: 10 } },
  { what: "a retention of '600s'", word: 'retention', both: { messageRetentionDuration: '600s' } },
];
const changeFor = (c, kind) => c.both ?? c[kind];
const wordMatch = (text, word) => (word instanceof RegExp ? word.test(text) : text.includes(word));

describe('setup refuses each wrong existing subscription before writing', { skip: SKIP }, () => {
  for (const c of WRONG) {
    for (const kind of ['inbox', 'dir']) {
      test(`setup, existing ${kind}-<id> with ${c.what}: a phase-1 problem naming it, nothing written`, async (t) => {
        const { w, dir } = await setUp(t);
        const me = identityFromFile(dir);
        const name = `${kind}-${me.id}`;
        w.google.patch(name, changeFor(c, kind));
        const before = snapshot(w.home);
        const mark = w.google.mark();
        const r = await run(w);
        assertRefusedBeforeWrites(w, r, { mark, firstRun: false });
        assert.deepEqual(snapshot(w.home), before, 'every file keeps its bytes and mode');
        assert.ok(someProblem(r, name, c.word), JSON.stringify(r.problems));
        assertNoCliOrders(r.problems, `setup wrong ${kind} (${c.what})`);
        if (kind === 'inbox') {
          assert.ok(
            r.problems.some((p) => /\blos(?:e|es|ing)\b[^.\n]*\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b|\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b[^.\n]*\blos(?:e|es|t)\b/i.test(p)),
            `wrong inbox subscription must warn deletion loses waiting inbox mail: ${JSON.stringify(r.problems)}`,
          );
        }
      });
    }
  }

  test('setup after a create of the inbox that answered ALREADY_EXISTS, found in another project\'s topic: incomplete, no seek, no publish', async (t) => {
    const w = world(t);
    w.google.conflictOnCreate('inbox-', 0, { topic: 'projects/other-project/topics/messages' });
    const r = await run(w);
    assert.equal(r.ok, false);
    assert.equal(r.incomplete, true);
    assert.ok(someProblem(r, 'inbox-', 'topic'), JSON.stringify(r.problems));
    assert.deepEqual(w.google.ops(w.google.calls, 'seek'), []);
    assert.deepEqual(w.google.published, []);
  });

  test('setup after a create of dir-<id> that answered ALREADY_EXISTS, found with an ack deadline of 10: incomplete, no seek, no publish', async (t) => {
    const w = world(t);
    w.google.conflictOnCreate('dir-', 0, { ackDeadlineSeconds: 10 });
    const r = await run(w);
    assert.equal(r.ok, false);
    assert.equal(r.incomplete, true);
    assert.ok(someProblem(r, 'dir-', 'ack deadline'), JSON.stringify(r.problems));
    assert.deepEqual(w.google.ops(w.google.calls, 'seek'), []);
    assert.deepEqual(w.google.published, []);
  });

  test('an existing pair in Google\'s shape (pushConfig {}, state ACTIVE) is reused', async (t) => {
    const { w, dir } = await setUp(t);
    const { id } = identityFromFile(dir);
    assert.deepEqual(w.google.get(`inbox-${id}`).pushConfig, {}, 'the fake answers in Google\'s shape');
    const r = await run(w);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.alreadySetUp, true);
  });
});

describe('doctor reports each wrong subscription', { skip: SKIP }, () => {
  for (const c of WRONG) {
    for (const [kind, checkName] of [['inbox', 'inbox'], ['dir', 'directory']]) {
      test(`doctor, ${kind}-<id> with ${c.what}: the ${checkName} check fails naming it`, async (t) => {
        const { w, r } = await setUp(t);
        w.google.patch(`${kind}-${r.id}`, changeFor(c, kind));
        const d = await doctor({ harness: 'codex', ...w.deps() });
        assert.equal(d.ok, false);
        const ch = check(d.harnesses[0], checkName);
        assert.equal(ch.ok, false);
        assert.ok(wordMatch(ch.text, c.word), `${checkName}: ${ch.text}`);
        assert.ok(ch.text.includes(`${kind}-${r.id}`), `doctor names ${kind}-${r.id}: ${ch.text}`);
        assert.ok(ch.text.includes(PROJECT), `doctor names ${PROJECT}: ${ch.text}`);
        assertNoCliOrder(ch.text, `doctor wrong ${kind} (${c.what})`);
        if (kind === 'inbox') {
          assert.match(
            ch.text,
            /\blos(?:e|es|ing)\b[^.\n]*\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b|\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b[^.\n]*\blos(?:e|es|t)\b/i,
            `doctor wrong inbox must warn deletion loses waiting inbox mail: ${ch.text}`,
          );
        }
      });
    }
  }
});

// ---------------------------------------------------------------- the directory is sought once

describe('setup twice must not seek the directory again', { skip: SKIP }, () => {
  test('a repeat setup makes no seek at all', async (t) => {
    const { w } = await setUp(t);
    assert.equal(w.google.ops(w.google.calls, 'seek').length, 1, 'the first run sought once');
    const mark = w.google.mark();
    const r = await run(w);
    assert.equal(r.alreadySetUp, true);
    assert.deepEqual(w.google.ops(w.google.since(mark), 'seek'), []);
  });

  test('a first run whose seek failed, then a retry: the retry seeks, once', async (t) => {
    const w = world(t);
    w.google.fail('seek', { times: 1 });
    const first = await run(w);
    assert.equal(first.ok, false);
    assert.deepEqual(w.google.published, []);
    const mark = w.google.mark();
    const r = await run(w);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const seeks = w.google.ops(w.google.since(mark), 'seek');
    assert.equal(seeks.length, 1);
    assert.equal(seeks[0].name, `dir-${r.id}`);
    const mark2 = w.google.mark();
    await run(w);
    assert.deepEqual(w.google.ops(w.google.since(mark2), 'seek'), [], 'and not again after that');
  });
});

// ---------------------------------------------------------------- what was published is recorded

describe('the last publish is recorded apart from config.json', { skip: SKIP }, () => {
  test('changing only --project (A then B): the second setup publishes in B, not fresh', async (t) => {
    const { w } = await setUp(t, { project: 'proj-a' });
    const mark = w.google.mark();
    const r = await run(w, { project: 'proj-b' });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.card, 'published');
    assert.ok(r.changes.includes('card'));
    const published = w.google.ops(w.google.since(mark), 'publish');
    assert.equal(published.length, 1);
    assert.equal(published[0].client.project, 'proj-b');
    assert.equal(published[0].name, 'directory');
  });

  test('doctor flags a config.json that names another project than the last publish', async (t) => {
    const { w } = await setUp(t, { project: 'proj-a' });
    w.google.fail('publish');
    const r = await run(w, { project: 'proj-b' });
    assert.equal(r.ok, false);
    w.google.clearFailures();
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, false);
    const c = check(d.harnesses[0], 'card');
    assert.equal(c.ok, false);
    assert.ok(c.text.includes('proj-a'), `says what was last published: ${c.text}`);
    assert.match(c.text, PLAIN_SETUP_RETRY, c.text);
    assertNoCliOrder(c.text, 'doctor card project mismatch');
    assert.equal(check(d.harnesses[0], 'inbox').ok, true, 'the subscriptions in proj-b are there');
  });

  test('doctor flags a changed person whose publish failed', async (t) => {
    const { w } = await setUp(t, { person: 'alice' });
    w.google.fail('publish');
    const r = await run(w, { person: 'bob' });
    assert.equal(r.ok, false);
    w.google.clearFailures();
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, false);
    const c = check(d.harnesses[0], 'card');
    assert.equal(c.ok, false);
    assert.ok(c.text.includes('alice/mac-mini/codex'), `says what was last published: ${c.text}`);
    assert.match(c.text, PLAIN_SETUP_RETRY, c.text);
    assertNoCliOrder(c.text, 'doctor card person mismatch');
  });

  test('after the failed publish, the next setup publishes the changed person', async (t) => {
    const { w } = await setUp(t, { person: 'alice' });
    w.google.fail('publish');
    await run(w, { person: 'bob' });
    w.google.clearFailures();
    const mark = w.google.mark();
    const r = await run(w);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.card, 'published');
    const published = w.google.ops(w.google.since(mark), 'publish');
    assert.equal(published.length, 1);
    assert.equal(readCard(published[0].opts.messages[0]).address, 'bob/mac-mini/codex');
  });
});

// ---------------------------------------------------------------- antigravity paths are absolute

describe('antigravity saves absolute paths and doctor checks both', { skip: SKIP }, () => {
  // Runs fn with the process in folder, restoring the old folder after.
  async function inFolder(folder, fn) {
    const old = process.cwd();
    process.chdir(folder);
    try {
      return await fn();
    } finally {
      process.chdir(old);
    }
  }

  test('relative PATH entries: node-path and gcloud-dir hold absolute paths', async (t) => {
    const w = fakeNodeWorld(t);
    w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: ['node26', 'bin'].join(path.delimiter) };
    const { r, cwd } = await inFolder(w.s.dir, async () => ({
      r: await run(w, { harness: 'antigravity', env }),
      cwd: process.cwd(),
    }));
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const nodePath = fs.readFileSync(path.join(w.dir('antigravity'), 'node-path'), 'utf8');
    const gcloudDir = fs.readFileSync(path.join(w.dir('antigravity'), 'gcloud-dir'), 'utf8');
    assert.equal(nodePath, `${path.resolve(cwd, 'node26', 'node')}\n`);
    assert.equal(gcloudDir, `${path.resolve(cwd, 'bin')}\n`);
  });

  test('a relative gcloud option: gcloud-dir holds an absolute path', async (t) => {
    const w = fakeNodeWorld(t);
    const n26 = w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: n26 };
    const { r, cwd } = await inFolder(w.s.dir, async () => ({
      r: await run(w, { harness: 'antigravity', env, gcloud: path.join('bin', 'gcloud') }),
      cwd: process.cwd(),
    }));
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const gcloudDir = fs.readFileSync(path.join(w.dir('antigravity'), 'gcloud-dir'), 'utf8');
    assert.equal(gcloudDir, `${path.resolve(cwd, 'bin')}\n`);
  });

  // A healthy antigravity setup, then the change; doctor must fail the check.
  async function antigravityDoctor(t, change) {
    const w = fakeNodeWorld(t);
    const n26 = w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: [n26, w.bin].join(path.delimiter) };
    const r = await run(w, { harness: 'antigravity', env });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    change(w, w.dir('antigravity'));
    const d = await doctor({ harness: 'antigravity', ...w.deps({ env }) });
    assert.equal(d.ok, false);
    return d.harnesses[0];
  }

  test('doctor fails a relative path in node-path', async (t) => {
    const h = await antigravityDoctor(t, (w, dir) =>
      fs.writeFileSync(path.join(dir, 'node-path'), `${path.relative(process.cwd(), path.join(w.s.dir, 'node26', 'node'))}\n`),
    );
    assert.equal(check(h, 'node-path').ok, false);
  });

  test('doctor fails a relative path in gcloud-dir', async (t) => {
    const h = await antigravityDoctor(t, (w, dir) =>
      fs.writeFileSync(path.join(dir, 'gcloud-dir'), `${path.relative(process.cwd(), w.bin)}\n`),
    );
    assert.equal(check(h, 'gcloud-dir').ok, false);
  });

  test('doctor fails a missing gcloud-dir file', async (t) => {
    const h = await antigravityDoctor(t, (w, dir) => fs.rmSync(path.join(dir, 'gcloud-dir')));
    assert.equal(check(h, 'gcloud-dir').ok, false);
  });

  test('doctor fails a gcloud-dir folder that holds no gcloud', async (t) => {
    const h = await antigravityDoctor(t, (w, dir) => fs.writeFileSync(path.join(dir, 'gcloud-dir'), `${w.empty}\n`));
    assert.equal(check(h, 'gcloud-dir').ok, false);
  });
});

// ---------------------------------------------------------------- a gcloud that cannot be run is not a login problem

describe('a gcloud that cannot be run is not diagnosed as a login problem', { skip: SKIP }, () => {
  // An executable file named gcloud whose interpreter does not exist: any
  // lookup finds it, but it cannot start when run (ENOENT at spawn).
  function cannotStart(w) {
    const file = path.join(w.s.dir, 'badinterp', 'gcloud');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, `#!${path.join(w.s.dir, 'no-such-interpreter')}\n`);
    fs.chmodSync(file, 0o755);
    return file;
  }
  const loginProblem = (texts) => texts.some((p) => p.includes('run: gcloud auth login'));

  test('setup with a gcloud that is found but cannot start: says gcloud could not be run, not run: gcloud auth login', async (t) => {
    const w = world(t);
    const x = await captureOutput(() => run(w, { gcloud: cannotStart(w), account: OWNER }));
    assert.equal(x.error, undefined, String(x.error));
    const r = x.result;
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'gcloud', /could not/i), JSON.stringify(r.problems));
    assert.ok(!loginProblem(r.problems), `not a login problem: ${JSON.stringify(r.problems)}`);
    assertNoSecrets(x.written, 'output');
    assertNoSecrets(deepText(r), 'result');
  });

  test('setup with a robot and a gcloud that cannot start: no login or role problem claimed', async (t) => {
    const w = world(t);
    const r = await run(w, { gcloud: cannotStart(w), account: OWNER, robot: ROBOT });
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'gcloud', /could not/i), JSON.stringify(r.problems));
    assert.ok(!loginProblem(r.problems));
  });

  test('setup on win32 with gcloud.cmd and a ComSpec that does not exist: gcloud could not be run, not a login problem', async (t) => {
    const w = world(t);
    const cmd = path.join(w.s.dir, 'win', 'gcloud.cmd');
    fs.mkdirSync(path.dirname(cmd));
    fs.writeFileSync(cmd, '@echo off\r\n');
    fs.chmodSync(cmd, 0o755); // so a lookup that checks the mode finds it
    const env = { ...w.env, ComSpec: path.join(w.s.dir, 'no-such-cmd.exe') };
    const r = await run(w, { platform: 'win32', gcloud: cmd, account: OWNER, env });
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'gcloud', /could not/i), JSON.stringify(r.problems));
    assert.ok(!loginProblem(r.problems));
  });

  test('doctor with a gcloud that cannot start: the gcloud check says it could not be run, not run: gcloud auth login', async (t) => {
    const { w } = await setUp(t);
    const d = await doctor({ harness: 'codex', ...w.deps({ gcloud: cannotStart(w) }) });
    assert.equal(d.ok, false);
    const c = check(d.harnesses[0], 'gcloud');
    assert.equal(c.ok, false);
    assert.match(c.text, /could not/i);
    assert.ok(!c.text.includes('run: gcloud auth login'), c.text);
  });
});

// ---------------------------------------------------------------- the fallback's name

// `heyfleet setup --harness <h> [--fallback <name>]`:
// config.json gains fallback (default 'main', kept from an existing
// config.json on a repeat run unless the option is given); a name breaking
// [a-z0-9-]{1,32} is a check failure (nothing written). docs/design.md "On each
// machine": config.json holds the fixed name of that harness's fallback.

describe("setup: the fallback's name in config.json", { skip: SKIP }, () => {
  test('fallback given: config.json records it as fallback', async (t) => {
    const { dir } = await setUp(t, { fallback: 'boss' });
    const cfg = readJson(path.join(dir, 'config.json'));
    assert.equal(cfg.fallback, 'boss');
  });

  test('a repeat run without the option keeps the saved name; with the option it changes', async (t) => {
    const { w, dir } = await setUp(t, { fallback: 'boss' });
    const r = await run(w);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(readJson(path.join(dir, 'config.json')).fallback, 'boss', 'kept');
    const r2 = await run(w, { fallback: 'chief' });
    assert.equal(r2.ok, true, JSON.stringify(r2.problems));
    assert.equal(readJson(path.join(dir, 'config.json')).fallback, 'chief', 'changed by the option');
    assert.ok(r2.changes.includes('config'));
  });

  test("a repeat run without the option keeps the default 'main'", async (t) => {
    const { w, dir } = await setUp(t);
    await run(w);
    assert.equal(readJson(path.join(dir, 'config.json')).fallback, 'main');
  });

  for (const name of ['Front-Desk', 'front desk', 'front_desk', 'front/desk', 'a'.repeat(33), '']) {
    test(`fallback ${JSON.stringify(name)} breaks the name rule: a problem, and nothing written`, async (t) => {
      const w = world(t);
      const r = await run(w, { fallback: name });
      assertRefusedBeforeWrites(w, r);
    });
  }

  test('a bad fallback on a repeat run: a problem, and every file keeps its bytes', async (t) => {
    const { w, dir } = await setUp(t, { fallback: 'boss' });
    const before = snapshot(w.home);
    const mark = w.google.mark();
    const r = await run(w, { fallback: 'Not Ok' });
    assertRefusedBeforeWrites(w, r, { mark, firstRun: false });
    assert.deepEqual(snapshot(w.home), before);
    assert.equal(readJson(path.join(dir, 'config.json')).fallback, 'boss');
  });

  test('a name at the edges of the rule is taken', async (t) => {
    const { dir } = await setUp(t, { fallback: 'z9-'.repeat(10) + 'ab' });
    assert.equal(readJson(path.join(dir, 'config.json')).fallback, 'z9-'.repeat(10) + 'ab');
  });
});
